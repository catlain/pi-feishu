/**
 * notify 桥接测试（change: feishu-notify-bridge）
 * 覆盖：桥挂载与降级 / 窗口开关时序 / 多条 notify 合并转发 / 递归防护 /
 * dispatch 集成（开关窗在 await 前后翻转）
 */

import { describe, it, expect, vi } from "vitest";
import { NotifyBridge, type NotifyBridgeDeps } from "../lib/notify-bridge";
import { dispatchRemoteCommand } from "../lib/remote-command";
import type { HandlerState } from "../lib/handlers";
import type { PendingCommand } from "../lib/pending";

function makeDeps(overrides: Partial<NotifyBridgeDeps> = {}) {
	const appended: Array<{ sessionId: string; msg: any }> = [];
	const deps = {
		append: (sessionId: string, msg: any) => appended.push({ sessionId, msg }),
		getSelfSessionId: () => "sid-1",
		getSessionName: () => "alpha-abc",
		isActive: () => true,
		log: vi.fn(),
		...overrides,
	};
	return { deps, appended };
}

function makeCtx() {
	const calls: Array<[string, string | undefined]> = [];
	return {
		calls,
		ui: {
			notify: (msg: string, level?: string) => calls.push([msg, level]),
		},
	};
}

describe("NotifyBridge", () => {
	it("挂桥成功：本地显示照旧，窗口内 notify 被转发", () => {
		const { deps, appended } = makeDeps();
		const bridge = new NotifyBridge(deps);
		const ctx = makeCtx();
		bridge.attach(ctx as any);
		expect(bridge.isAttached()).toBe(true);

		bridge.startWindow();
		ctx.ui.notify("hello", "info");
		ctx.ui.notify("world", "info");
		bridge.endWindow();

		expect(ctx.calls).toHaveLength(2); // 本地照旧
		expect(appended).toHaveLength(1); // 合并为一条
		expect(appended[0].msg.text).toContain("hello\n\nworld");
		expect(appended[0].msg.kind).toBe("reply");
	});

	it("窗口外 notify 不转发", () => {
		const { deps, appended } = makeDeps();
		const bridge = new NotifyBridge(deps);
		const ctx = makeCtx();
		bridge.attach(ctx as any);

		ctx.ui.notify("outside", "info");
		expect(appended).toHaveLength(0);
	});

	it("挂桥降级：ctx 无 ui 时不抛错、标记未挂桥", () => {
		const { deps } = makeDeps();
		const bridge = new NotifyBridge(deps);
		expect(() => bridge.attach(null as any)).not.toThrow();
		expect(() => bridge.attach({} as any)).not.toThrow();
		expect(bridge.isAttached()).toBe(false);
	});

	it("防重复包裹：重复 attach 不二次包裹（本地 notify 只调一次）", () => {
		const { deps } = makeDeps();
		const bridge = new NotifyBridge(deps);
		const ctx = makeCtx();
		bridge.attach(ctx as any);
		bridge.attach(ctx as any);

		bridge.startWindow();
		ctx.ui.notify("once", "info");
		bridge.endWindow();
		expect(ctx.calls).toHaveLength(1);
	});

	it("递归防护：转发走 append（outbox），不回调 notify", () => {
		const { deps, appended } = makeDeps();
		const bridge = new NotifyBridge(deps);
		const ctx = makeCtx();
		bridge.attach(ctx as any);

		bridge.startWindow();
		ctx.ui.notify("msg", "info");
		bridge.endWindow();
		// append 内部不触发 notify（REST 通道）→ ctx.calls 不增长
		expect(appended).toHaveLength(1);
		expect(ctx.calls).toHaveLength(1);
	});

	it("isActive 为 false 时窗口内不转发", () => {
		const { deps, appended } = makeDeps({ isActive: () => false });
		const bridge = new NotifyBridge(deps);
		const ctx = makeCtx();
		bridge.attach(ctx as any);

		bridge.startWindow();
		ctx.ui.notify("ignored", "info");
		bridge.endWindow();
		expect(appended).toHaveLength(0);
	});

	it("空窗口：无 notify 时 endWindow 不追加 outbox", () => {
		const { deps, appended } = makeDeps();
		const bridge = new NotifyBridge(deps);
		bridge.startWindow();
		bridge.endWindow();
		expect(appended).toHaveLength(0);
	});

	it("窗口时序：notify 在窗口关闭后不再计入（不泄漏）", () => {
		const { deps, appended } = makeDeps();
		const bridge = new NotifyBridge(deps);
		const ctx = makeCtx();
		bridge.attach(ctx as any);

		bridge.startWindow();
		ctx.ui.notify("in-window", "info");
		bridge.endWindow();
		ctx.ui.notify("after-window", "info");

		expect(appended).toHaveLength(1);
		expect(appended[0].msg.text).toContain("in-window");
		expect(appended[0].msg.text).not.toContain("after-window");
	});
});

describe("dispatchRemoteCommand 集成", () => {
	it("sendUserMessage 前后翻转窗口：执行中的 notify 转发，执行后不转发", async () => {
		const { deps, appended } = makeDeps();
		const bridge = new NotifyBridge(deps);
		const ctx = makeCtx();
		bridge.attach(ctx as any);

		const events: string[] = [];
		const pi: any = {
			sendUserMessage: async (text: string) => {
				events.push("send:start");
				ctx.ui.notify("命令输出：匹配 3 条", "info"); // 命令 handler 内的 notify
				events.push("send:end");
			},
		};
		const state: HandlerState = {
			selfSessionId: "sid-1",
			sessionName: () => "alpha-abc",
			config: { remoteCommandBlocklist: [] } as any,
			botOpenId: () => null,
			liveCtx: () => ({ isIdle: () => true }),
			appendOutboxFn: ((sid: string, msg: any) => {
				appended.push({ sessionId: sid, msg });
				return { ...msg, id: "ob-test", createdAt: Date.now() };
			}) as any,
			active: () => true,
			notifyBridge: bridge,
		};
		const pending: PendingCommand = {
			command: "/search-cmd opsx",
			senderOpenId: "ou-1",
			arrivedAt: Date.now(),
			id: "pf-test",
			kind: "command",
			name: "search-cmd",
			args: "opsx",
		};

		await dispatchRemoteCommand(pi, state, pending, () => {});
		expect(events).toEqual(["send:start", "send:end"]);

		ctx.ui.notify("窗口已关", "info"); // 关窗后不再转发
		const forwarded = appended.filter((a) => a.msg.text.includes("命令输出"));
		expect(forwarded).toHaveLength(1);
		expect(appended.every((a) => !a.msg.text.includes("窗口已关"))).toBe(true);
	});
});
