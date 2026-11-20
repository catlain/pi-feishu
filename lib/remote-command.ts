/**
 * 远程命令通道核心 — 解析 / 黑名单 / 执行 / 回执 / trace
 * 网关侧识别与 dispatch 侧执行共用同一套原语（D3：入口与执行点同源同规则）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { normalizeCommandName } from "./config";
import { safeIsIdle, type HandlerState } from "./handlers";
import type { PendingCommand } from "./pending";

/** trace 落盘文件（CLAIM_DIR 下与 gateway.log 同目录） */
export const REMOTE_CMD_TRACE_PATH = path.join(
	os.homedir(),
	".pi",
	"agent",
	"feishu-bridge",
	"remote-cmd-trace.log",
);

/** 全事件 trace 落盘（T3.2）：识别/拒绝/执行/回执/兜底 */
export function appendRemoteCmdTrace(
	event: string,
	detail: Record<string, unknown>,
	file: string = REMOTE_CMD_TRACE_PATH,
): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(
			file,
			`[${new Date().toISOString()}] ${event} ${JSON.stringify(detail)}\n`,
			"utf-8",
		);
	} catch {
		// trace 失败不影响主链路
	}
}

/** 远程命令解析：文本以 `/` 开头才命中，返回规范化 name + 原文 args；否则 null */
export function parseRemoteCommand(text: string): {
	name: string;
	args: string;
	full: string;
} | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return null;
	const spaceIdx = trimmed.search(/\s/);
	const head = spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx);
	const args = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx).trim();
	const name = normalizeCommandName(head);
	if (!name) return null; // 只有 "/"，不是命令
	return { name, args, full: trimmed };
}

/** 黑名单判定（双侧同源：网关识别 + dispatch 兜底都用此函数） */
export function isRemoteCommandBlocked(
	name: string,
	blocklist: string[],
): boolean {
	const normalized = normalizeCommandName(name);
	return blocklist.some((b) => normalizeCommandName(b) === normalized);
}

/** 写命令 pending 的公共形状（网关 / poller-inject 共用） */
export function buildRemoteCommandPending(
	parsed: { name: string; args: string; full: string },
	senderOpenId: string,
	now: number,
): PendingCommand {
	return {
		command: parsed.full,
		senderOpenId,
		arrivedAt: now,
		id: `pf-${now}-${Math.random().toString(36).slice(2, 8)}`,
		kind: "command",
		name: parsed.name,
		args: parsed.args,
	};
}

/** dispatch 侧回执（outbox，网关发送） */
function replyReceipt(state: HandlerState, text: string): void {
	const append = state.appendOutboxFn;
	if (!append) return;
	append(state.selfSessionId, {
		kind: "reply",
		text: `[pi:${state.sessionName()}] ${text}`,
		expectAck: false,
	});
}

/**
 * dispatch 执行（T3.1）：
 * - 黑名单兜底（伪造 pending 防护，D3）
 * - 忙时拒绝（isIdle 为 false → ⏳ 丢弃，不排队，D2）
 * - 空闲：sendUserMessage({expandPromptTemplates:true})；/compact 走 ctx 直调特例（D1）
 * - 执行结果 ✅/❌ 回执
 */
export async function dispatchRemoteCommand(
	pi: ExtensionAPI,
	state: HandlerState,
	pending: PendingCommand,
	log: (msg: string) => void,
): Promise<void> {
	const name = normalizeCommandName(pending.name ?? "");
	const args = pending.args ?? "";
	const full = name ? `/${name}${args ? ` ${args}` : ""}` : pending.command;

	// 黑名单兜底（伪造 pending）
	if (isRemoteCommandBlocked(name, state.config.remoteCommandBlocklist ?? [])) {
		appendRemoteCmdTrace("dispatch-blocked", { id: pending.id, name });
		log(`[pi-feishu] 远程命令黑名单兜底拒绝: /${name}`);
		replyReceipt(state, `⛔ /${name} 已被远程命令黑名单阻止`);
		return;
	}

	// 忙时拒绝（不排队）
	const idle = safeIsIdle(state.liveCtx());
	if (!idle) {
		appendRemoteCmdTrace("dispatch-busy", { id: pending.id, name });
		log(`[pi-feishu] 会话忙，远程命令已丢弃: /${name}`);
		replyReceipt(state, "⏳ 会话忙，请稍后重发");
		return;
	}

	// /compact 内置命令特例：ctx 直调（liveCtx 已实证）
	if (name === "compact") {
		appendRemoteCmdTrace("dispatch-exec", { id: pending.id, name, via: "ctx" });
		const ctx = state.liveCtx() as { compact?: (opts?: unknown) => unknown } | null;
		try {
			ctx?.compact?.();
			log(`[pi-feishu] 远程命令已执行(ctx): /compact`);
			replyReceipt(state, "✅ 已执行");
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			appendRemoteCmdTrace("dispatch-error", { id: pending.id, name, error: msg });
			replyReceipt(state, `❌ 执行失败: ${msg.slice(0, 120)}`);
		}
		return;
	}

	// 常规通道：sendUserMessage + expandPromptTemplates（pi 1.2.0+ 要求忙时显式 deliverAs；
	// followUp = 会话忙时排队到当前 run 后执行，不打断；闲时直接触发新回合）
	appendRemoteCmdTrace("dispatch-exec", { id: pending.id, name, via: "sendUserMessage" });
	try {
		state.notifyBridge?.startWindow();
		await pi.sendUserMessage(full, { expandPromptTemplates: true, deliverAs: "followUp" });
		log(`[pi-feishu] 远程命令已执行: /${name}`);
		replyReceipt(state, "✅ 已执行");
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		appendRemoteCmdTrace("dispatch-error", { id: pending.id, name, error: msg });
		replyReceipt(state, `❌ 执行失败: ${msg.slice(0, 120)}`);
	} finally {
		state.notifyBridge?.endWindow();
	}
}
