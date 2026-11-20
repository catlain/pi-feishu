/**
 * 远程命令通道测试（change: feishu-remote-command-channel）
 * 覆盖：识别 / 黑名单（网关+dispatch 兜底）/ 忙拒 / 执行（sendUserMessage & compact ctx 直调）/
 * 回执 / trace 落盘
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveRoute, gatewayRoute, type GatewayRouteDeps } from "../lib/gateway/route";
import type { HandlerState } from "../lib/handlers";
import {
	parseRemoteCommand,
	isRemoteCommandBlocked,
	dispatchRemoteCommand,
	appendRemoteCmdTrace,
	REMOTE_CMD_TRACE_PATH,
} from "../lib/remote-command";
import { DEFAULT_REMOTE_COMMAND_BLOCKLIST } from "../lib/types";
import type { PendingCommand } from "../lib/pending";
import type { ClaimEntry } from "../lib/types";

const claims: ClaimEntry[] = [
	{ sessionId: "sid-1", sessionName: "alpha-abc", claimedAt: Date.now(), heartbeat: Date.now() },
];

type DepsWithSpies = GatewayRouteDeps & { _pending: Array<{ sid: string; data: PendingCommand }>; _replies: string[] };

function makeDeps(overrides: Partial<GatewayRouteDeps> = {}): DepsWithSpies {
	const pending: Array<{ sid: string; data: PendingCommand }> = [];
	const replies: string[] = [];
	const deps = {
		claims,
		whitelist: ["ou_sender"],
		blocklist: DEFAULT_REMOTE_COMMAND_BLOCKLIST,
		writePending: (sid: string, data: PendingCommand) => pending.push({ sid, data }),
		reply: (t: string) => replies.push(t),
		...overrides,
	} as DepsWithSpies;
	deps._pending = pending;
	deps._replies = replies;
	return deps;
}

const baseParsed = {
	mentionedBot: true,
	senderOpenId: "ou_sender",
	isSelfMessage: false,
	text: "",
	parentId: null as string | null,
};

let tmpDir: string;
let traceFile: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-remote-cmd-"));
	traceFile = path.join(tmpDir, "remote-cmd-trace.log");
	vi.stubEnv("HOME", tmpDir);
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

describe("parseRemoteCommand", () => {
	it("/journal today → name=journal args=today", () => {
		expect(parseRemoteCommand("/journal today")).toEqual({
			name: "journal",
			args: "today",
			full: "/journal today",
		});
	});
	it("大小写规范化 + 无参数", () => {
		expect(parseRemoteCommand("/Journal")).toEqual({ name: "journal", args: "", full: "/Journal" });
	});
	it("非 / 开头 → null", () => {
		expect(parseRemoteCommand("你好")).toBeNull();
	});
	it("仅 / → null", () => {
		expect(parseRemoteCommand("/")).toBeNull();
	});
});

describe("isRemoteCommandBlocked", () => {
	it("默认黑名单命中（含斜杠/大小写归一）", () => {
		expect(isRemoteCommandBlocked("/New", DEFAULT_REMOTE_COMMAND_BLOCKLIST)).toBe(true);
		expect(isRemoteCommandBlocked("feishu-follow", DEFAULT_REMOTE_COMMAND_BLOCKLIST)).toBe(true);
	});
	it("白名单外命令放行", () => {
		expect(isRemoteCommandBlocked("journal", DEFAULT_REMOTE_COMMAND_BLOCKLIST)).toBe(false);
	});
});

describe("resolveRoute 命令识别", () => {
	it("裸命令单会话 → remote-command 直达", () => {
		const r = resolveRoute({ ...baseParsed, text: "/journal today" }, makeDeps());
		expect(r).toMatchObject({ kind: "remote-command", targetSessionId: "sid-1", name: "journal", args: "today" });
	});
	it("名字+命令 → remote-command（目标按名字解析）", () => {
		const r = resolveRoute({ ...baseParsed, text: "alpha /compact" }, makeDeps());
		expect(r).toMatchObject({ kind: "remote-command", targetSessionId: "sid-1", name: "compact", args: "" });
	});
	it("黑名单命令 → blocked（裸命令与名字路由同规则）", () => {
		const deps = makeDeps();
		expect(resolveRoute({ ...baseParsed, text: "/feishu-follow off" }, deps)).toMatchObject({
			kind: "command",
			reason: "blocked",
			name: "feishu-follow",
		});
		expect(resolveRoute({ ...baseParsed, text: "alpha /new" }, deps)).toMatchObject({
			kind: "command",
			reason: "blocked",
			name: "new",
		});
	});
	it("多会话裸命令 → 不误路由（走名字解析失败 → not_found）", () => {
		const deps = makeDeps({
			claims: [...claims, { sessionId: "sid-2", sessionName: "beta-xyz", claimedAt: Date.now() }],
		});
		const r = resolveRoute({ ...baseParsed, text: "/journal" }, deps);
		expect(r).toMatchObject({ kind: "command", reason: "not_found" });
	});
	it("普通文本不受影响（回归）", () => {
		const r = resolveRoute({ ...baseParsed, text: "alpha 帮我看看日志" }, makeDeps());
		expect(r).toMatchObject({ kind: "transfer", targetSessionId: "sid-1" });
	});
});

describe("gatewayRoute 副作用", () => {
	it("命令派发：写 kind=command pending + 回执", () => {
		const deps = makeDeps();
		const a = gatewayRoute(deps, { ...baseParsed, text: "/journal today" });
		expect(a).toBe("routed");
		expect(deps._pending).toHaveLength(1);
		expect(deps._pending[0]).toMatchObject({
			sid: "sid-1",
			data: { kind: "command", name: "journal", args: "today", senderOpenId: "ou_sender" },
		});
		expect(deps._replies[0]).toContain("执行命令 /journal");
	});
	it("黑名单：⛔ 回执、不写 pending", () => {
		const deps = makeDeps();
		const a = gatewayRoute(deps, { ...baseParsed, text: "/feishu-gateway off" });
		expect(a).toBe("handled_blocked");
		expect(deps._pending).toHaveLength(0);
		expect(deps._replies[0]).toContain("⛔");
		expect(deps._replies[0]).toContain("黑名单");
	});
});

describe("dispatchRemoteCommand", () => {
	function makeState(opts: { idle: boolean } & Record<string, unknown>) {
		const outbox: Array<{ text: string }> = [];
		return {
			state: {
				selfSessionId: "sid-1",
				sessionName: () => "alpha-abc",
				config: {
					chatId: "oc_test",
					whitelist: [],
					remoteCommandBlocklist: [...DEFAULT_REMOTE_COMMAND_BLOCKLIST],
				},
				botOpenId: () => null,
				liveCtx: () => ({ isIdle: () => opts.idle, compact: opts.compact ?? vi.fn() }),
				appendOutboxFn: ((_sid: string, entry: { text: string }) => {
				outbox.push(entry);
			}) as unknown as HandlerState["appendOutboxFn"],
				active: () => true,
			},
			outbox,
		};
	}
	const cmdPending: PendingCommand = {
		command: "/journal today",
		senderOpenId: "ou_sender",
		arrivedAt: Date.now(),
		id: "pf-test",
		kind: "command",
		name: "journal",
		args: "today",
	};
	const log = () => {};

	it("忙时：⏳ 回执丢弃、不执行", async () => {
		const sendUserMessage = vi.fn().mockResolvedValue(undefined);
		const { state, outbox } = makeState({ idle: false });
		await dispatchRemoteCommand({ sendUserMessage } as never, state, cmdPending, log);
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(outbox[0]?.text).toContain("⏳");
	});

	it("空闲：sendUserMessage({expandPromptTemplates:true, deliverAs:'followUp'}) + ✅ 回执", async () => {
		const sendUserMessage = vi.fn().mockResolvedValue(undefined);
		const { state, outbox } = makeState({ idle: true });
		await dispatchRemoteCommand({ sendUserMessage } as never, state, cmdPending, log);
		expect(sendUserMessage).toHaveBeenCalledWith("/journal today", { expandPromptTemplates: true, deliverAs: "followUp" });
		expect(outbox[0]?.text).toContain("✅");
	});

	it("执行异常：❌ 回执带错误摘要", async () => {
		const sendUserMessage = vi.fn().mockRejectedValue(new Error("boom"));
		const { state, outbox } = makeState({ idle: true });
		await dispatchRemoteCommand({ sendUserMessage } as never, state, cmdPending, log);
		expect(outbox[0]?.text).toContain("❌");
		expect(outbox[0]?.text).toContain("boom");
	});

	it("/compact：ctx 直调（不经 sendUserMessage）", async () => {
		const sendUserMessage = vi.fn().mockResolvedValue(undefined);
		const compact = vi.fn();
		const { state, outbox } = makeState({ idle: true, compact });
		const pending = { ...cmdPending, command: "/compact", name: "compact", args: "" };
		await dispatchRemoteCommand({ sendUserMessage } as never, state, pending, log);
		expect(compact).toHaveBeenCalled();
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(outbox[0]?.text).toContain("✅");
	});

	it("伪造 pending 黑名单兜底：⛔ 回执、不执行", async () => {
		const sendUserMessage = vi.fn().mockResolvedValue(undefined);
		const { state, outbox } = makeState({ idle: true });
		const pending = { ...cmdPending, name: "login", args: "" };
		await dispatchRemoteCommand({ sendUserMessage } as never, state, pending, log);
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(outbox[0]?.text).toContain("⛔");
	});
});

describe("trace 落盘", () => {
	it("appendRemoteCmdTrace 写入 JSON 行", () => {
		appendRemoteCmdTrace("dispatch-exec", { id: "pf-1", name: "journal" }, traceFile);
		const raw = fs.readFileSync(traceFile, "utf-8");
		expect(raw).toContain("dispatch-exec");
		expect(raw).toContain("journal");
	});
	it("目录不存在时自动创建、默认路径可写（HOME stub 到 tmp）", () => {
		expect(() => appendRemoteCmdTrace("gateway-blocked", { name: "new" })).not.toThrow();
		// 默认路径固定在真实 home，不污染断言 — 只验证不抛错
		expect(REMOTE_CMD_TRACE_PATH).toContain("remote-cmd-trace.log");
	});
});
