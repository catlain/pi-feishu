/**
 * 网关生命周期命令 — /feishu-gateway on|off|status 的实现（极简版）
 *
 * on：幂等预检——锁有效时提示已运行（含 PID/启动时长）并直接返回，不重复拉起；
 *     预检漏过的竞态窗口由网关进程侧单例护栏兜底（main.ts 读锁拒绝启动）。
 * off：默认锁快路径（读锁 → 杀单 pid → 清锁，毫秒级无子进程派生）；
 *     --force 深度扫描全杀（含历史残留多实例，刻意不读锁——错误恢复不依赖
 *     可能已损坏的状态）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as childProcess from "node:child_process";
import type { ClaimEntry } from "../types";
import { isAlive, GATEWAY_LOG_PATH } from "../claim";
import { readLock, isLockValid, clearLock, isProcessAlive } from "./lifecycle";
import {
	validateIntervalSec,
	getPollIntervalSec,
	setPollIntervalSec,
} from "./interval-config";
import { readWatermark, watermarkPath } from "./poller-core";
import * as os from "node:os";

/** 命令 ctx 的最小结构 */
export type GatewayCommandCtx = {
	ui: { notify: (msg: string, type?: "info" | "error" | "warning") => void };
};

/** 扫描命令（win32: PowerShell CIM CSV / 其他: ps） */
function scanCommand(): { cmd: string; timeoutMs: number } {
	if (process.platform === "win32") {
		return {
			cmd: "powershell -NoProfile -Command \"Get-CimInstance Win32_Process -Filter \\\"name='node.exe'\\\" | Select-Object ProcessId,CommandLine | ConvertTo-Csv -NoTypeInformation\"",
			timeoutMs: 15_000,
		};
	}
	return { cmd: "ps -eo pid,args", timeoutMs: 8_000 };
}

/** 解析扫描输出 → 全部网关进程 PID（排除自身；不区分新旧，off 全杀） */
export function parseGatewayPids(
	out: string,
	selfPid: number = process.pid,
): number[] {
	const pids: number[] = [];
	for (const line of out.split("\n")) {
		if (!/pi-feishu-gateway(\.js)?/.test(line)) continue;
		const pid = /^"(\d+)"/.exec(line.trim())?.[1];
		if (!pid || Number(pid) === selfPid) continue;
		pids.push(Number(pid));
	}
	return pids;
}

/** 同步扫描全部网关进程 PID（off 命令专用；扫描失败返回空） */
function findGatewayPids(): number[] {
	const { cmd, timeoutMs } = scanCommand();
	try {
		const out = childProcess
			.execSync(cmd, { encoding: "utf-8", timeout: timeoutMs, windowsHide: true })
			.toString();
		return parseGatewayPids(out);
	} catch {
		return [];
	}
}

/** 相对启动时长（on 预检展示；readLock 对缺 startedAt 的历史锁兜底 Date.now()，极端时显示「刚刚」） */
function formatUptime(startedAt: number): string {
	const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
	if (sec < 60) return "刚刚";
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min} 分钟前`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr} 小时前`;
	return `${Math.floor(hr / 24)} 天前`;
}

export function gatewayOn(
	ctx: GatewayCommandCtx,
	hasCredentials: boolean,
): void {
	if (!hasCredentials) {
		ctx.ui.notify("⚠️ 缺少飞书凭证，无法启动网关", "warning");
		return;
	}
	// 幂等预检：锁有效 → 已有网关在跑，维持现状不重复拉起（D1）。
	// 读锁而非进程扫描：on 是幂等查询，~1ms 文件读在正常态信息已够，
	// 扫描 ~200ms 且 execSync 冻结会话事件循环，不为 1% 锁失效场景付 100% 成本。
	const lock = readLock();
	if (lock && isProcessAlive(lock.pid)) {
		ctx.ui.notify(
			`网关已在运行（PID ${lock.pid}，启动于 ${formatUptime(lock.startedAt)}），维持现状`,
			"info",
		);
		return;
	}
	// 派生 detach 孤儿进程：直接跑 bin 启动器（node + jiti）。
	// stdio 重定向（D1）：stdout/stderr 追加到 gateway.log，SDK 默认 console 日志在进程层面被捕获（零注入）；
	// windowsHide：不建新控制台（弹窗治理）
	fs.mkdirSync(path.dirname(GATEWAY_LOG_PATH), { recursive: true });
	const out = fs.openSync(GATEWAY_LOG_PATH, "a");
	const err = fs.openSync(GATEWAY_LOG_PATH, "a");
	const launcher = path.resolve(__dirname, "../../bin/pi-feishu-gateway.js");
	const child = childProcess.spawn(process.execPath, [launcher], {
		detached: true,
		stdio: ["ignore", out, err],
		windowsHide: true,
	});
	child.on("spawn", () => {
		fs.closeSync(out);
		fs.closeSync(err);
	});
	child.on("error", () => {
		try { fs.closeSync(out); } catch { /* 已关 */ }
		try { fs.closeSync(err); } catch { /* 已关 */ }
	});
	child.unref();
	ctx.ui.notify(`✅ 网关已启动（PID ${child.pid}），日志: ${GATEWAY_LOG_PATH}`, "info");
}

export function gatewayOff(ctx: GatewayCommandCtx, force = false): void {
	if (force) {
		// --force 深度扫描兜底（D3）：不读锁——锁可能已损坏/被覆盖，
		// 这是幽灵进程（竞态双开/锁外残留）唯一收场手段。
		const pids = findGatewayPids();
		const killed: number[] = [];
		for (const pid of pids) {
			try {
				process.kill(pid);
				killed.push(pid);
			} catch {
				// 已死或无权限，跳过
			}
		}
		clearLock();
		ctx.ui.notify(
			killed.length > 0
				? `网关已停止（深度扫描 ${killed.length} 个进程：${killed.join("、")}）`
				: "深度扫描：未发现网关进程",
			"info",
		);
		return;
	}
	// 默认快路径（D2）：读锁 → 杀单 pid → 清锁（~1ms，无子进程派生）。
	// 网关无 SIGTERM handler 不自清锁（Windows kill 即强杀），off 明确停了它 → 顺手清。
	const lock = readLock();
	if (!lock || !isProcessAlive(lock.pid)) {
		if (lock) clearLock(); // 残留锁（pid 已死）：顺手清掉，保持磁盘与语义一致
		ctx.ui.notify(
			"网关未运行（如怀疑残留多实例，用 /feishu-gateway off --force 深度扫描）",
			"info",
		);
		return;
	}
	try {
		process.kill(lock.pid);
		ctx.ui.notify(`网关已停止（PID ${lock.pid}）`, "info");
	} catch {
		ctx.ui.notify(`网关进程已不存在（PID ${lock.pid}，锁已清理）`, "info");
	}
	clearLock();
}

export function gatewayStatus(
	ctx: GatewayCommandCtx,
	claims: ClaimEntry[],
): void {
	const lock = readLock();
	const running = isLockValid();
	const wm = readWatermark(watermarkPath(path.dirname(GATEWAY_LOG_PATH)));
	ctx.ui.notify(
		`网关状态: ${running ? `✅ 运行中（PID ${lock?.pid}）` : "未运行"}\n` +
			`轮询: 间隔 ${getPollIntervalSec(os.homedir())}s（改：/feishu-gateway interval <秒>，热生效）、水位 ${wm ? `pos=${wm.position}（${new Date(wm.createTimeMs).toLocaleString()}）` : "无（首启用时间窗重叠）"}\n` +
			`follow 会话:\n${claims
				.map((e) => {
					const age = Math.round(
						(Date.now() - (e.heartbeat ?? e.claimedAt)) / 1000,
					);
					return `- ${e.sessionName}（${isAlive(e) ? "存活" : "离线"}，心跳 ${age}s 前）`;
				})
				.join("\n") || "- （无）"}`,
		"info",
	);
}

/** /feishu-gateway interval <秒>（T3.1）：10~600 校验 + 持久化，热生效（网关每 tick 重读） */
export function gatewayInterval(
	ctx: GatewayCommandCtx,
	arg: string,
): void {
	const sec = Number(arg);
	const err = validateIntervalSec(sec);
	if (err || !Number.isFinite(sec)) {
		ctx.ui.notify(
			`⚠️ 用法: /feishu-gateway interval <秒>（10~600）。当前: ${getPollIntervalSec(os.homedir())}s`,
			"warning",
		);
		return;
	}
	try {
		setPollIntervalSec(Math.round(sec));
		ctx.ui.notify(
			`✅ 轮询间隔已设为 ${Math.round(sec)}s（写入全局 settings.json，网关下一轮热生效，重启保持）`,
			"info",
		);
	} catch (e) {
		ctx.ui.notify(
			`❌ 写入失败: ${e instanceof Error ? e.message : String(e)}`,
			"error",
		);
	}
}
