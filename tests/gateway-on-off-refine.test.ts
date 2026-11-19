import { describe, expect, it, vi, beforeEach } from "vitest";

// lifecycle 全 mock：锁读写/判活可注入（feishu-gateway-on-off-refine：on 预检 + off 快路径）
const { readLock, isLockValid, clearLock, isProcessAlive } = vi.hoisted(() => ({
	readLock: vi.fn(),
	isLockValid: vi.fn(),
	clearLock: vi.fn(),
	isProcessAlive: vi.fn(),
}));
vi.mock("../lib/gateway/lifecycle", () => ({
	readLock,
	isLockValid,
	clearLock,
	isProcessAlive,
}));

// child_process：spawn（on 派生）+ execSync（force 扫描）双 mock
const { spawn, execSync } = vi.hoisted(() => ({ spawn: vi.fn(), execSync: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn, execSync }));

// fs：on 路径的日志文件句柄不落盘
vi.mock("node:fs", () => ({
	mkdirSync: vi.fn(),
	openSync: vi.fn(() => 1),
	closeSync: vi.fn(),
}));

import { gatewayOn, gatewayOff } from "../lib/gateway/commands";

function makeCtx() {
	const notify = vi.fn();
	return { ui: { notify } };
}

describe("gatewayOn 幂等预检", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("锁有效 → 不派生进程，通知含 PID/启动时长/维持现状", () => {
		readLock.mockReturnValue({
			pid: 1234,
			startedAt: Date.now() - 3 * 3600 * 1000 - 5 * 60 * 1000,
		});
		isProcessAlive.mockReturnValue(true);
		const ctx = makeCtx();
		gatewayOn(ctx, true);
		expect(spawn).not.toHaveBeenCalled();
		const msg = ctx.ui.notify.mock.calls[0][0];
		expect(msg).toContain("PID 1234");
		expect(msg).toMatch(/3 小时前/);
		expect(msg).toContain("维持现状");
	});

	it("锁缺失 → 正常派生新网关进程，通知新 PID", () => {
		readLock.mockReturnValue(null);
		isProcessAlive.mockReturnValue(false);
		spawn.mockReturnValue({ pid: 5678, on: vi.fn(), unref: vi.fn() });
		const ctx = makeCtx();
		gatewayOn(ctx, true);
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(ctx.ui.notify.mock.calls[0][0]).toContain("5678");
	});

	it("残留锁（pid 已死）→ 预检放行，派生新进程（锁由网关侧覆盖）", () => {
		readLock.mockReturnValue({ pid: 999, startedAt: Date.now() });
		isProcessAlive.mockReturnValue(false);
		spawn.mockReturnValue({ pid: 5679, on: vi.fn(), unref: vi.fn() });
		const ctx = makeCtx();
		gatewayOn(ctx, true);
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(ctx.ui.notify.mock.calls[0][0]).toContain("5679");
	});

	it("缺凭证 → 警告返回，不读锁不派生", () => {
		const ctx = makeCtx();
		gatewayOn(ctx, false);
		expect(readLock).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("缺少飞书凭证"),
			"warning",
		);
	});
});

describe("gatewayOff 默认锁快路径", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("有效锁 → 杀锁内 pid + 清锁 + 通知，全程无子进程派生", () => {
		readLock.mockReturnValue({ pid: 1234, startedAt: Date.now() });
		isProcessAlive.mockReturnValue(true);
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const ctx = makeCtx();
		gatewayOff(ctx);
		expect(killSpy).toHaveBeenCalledWith(1234);
		expect(clearLock).toHaveBeenCalled();
		expect(execSync).not.toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls[0][0]).toContain("PID 1234");
		killSpy.mockRestore();
	});

	it("锁缺失 → 不杀任何进程，通知提示 --force", () => {
		readLock.mockReturnValue(null);
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const ctx = makeCtx();
		gatewayOff(ctx);
		expect(killSpy).not.toHaveBeenCalled();
		expect(execSync).not.toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls[0][0]).toContain("--force");
		killSpy.mockRestore();
	});

	it("残留锁（pid 已死）→ 顺手清残留锁，不杀进程，提示 --force", () => {
		readLock.mockReturnValue({ pid: 999, startedAt: Date.now() });
		isProcessAlive.mockReturnValue(false);
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const ctx = makeCtx();
		gatewayOff(ctx);
		expect(killSpy).not.toHaveBeenCalled();
		expect(clearLock).toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls[0][0]).toContain("--force");
		killSpy.mockRestore();
	});
});

describe("gatewayOff --force 深度扫描", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("不读锁 → 扫描全杀 + 清锁 + 通知进程数（幽灵进程收场）", () => {
		execSync.mockReturnValue(
			'"ProcessId","CommandLine"\n' +
				'"24076","""C:\\Program Files\\nodejs\\node.exe"" bin/pi-feishu-gateway.js"\n' +
				'"29020","""C:\\Program Files\\nodejs\\node.exe"" C:\\x\\pi-feishu-gateway.js"\n' +
				'"1234","""node.exe"" vite"\n',
		);
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const ctx = makeCtx();
		gatewayOff(ctx, true);
		expect(readLock).not.toHaveBeenCalled(); // 错误恢复路径不依赖可能已损坏的锁
		expect(killSpy).toHaveBeenCalledWith(24076);
		expect(killSpy).toHaveBeenCalledWith(29020);
		expect(killSpy).not.toHaveBeenCalledWith(1234);
		expect(clearLock).toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls[0][0]).toContain("深度扫描 2 个进程");
		killSpy.mockRestore();
	});

	it("扫描无网关进程 → 通知未发现 + 清锁", () => {
		execSync.mockReturnValue('"ProcessId","CommandLine"\n"1234","""node.exe"" vite"\n');
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const ctx = makeCtx();
		gatewayOff(ctx, true);
		expect(killSpy).not.toHaveBeenCalled();
		expect(clearLock).toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls[0][0]).toContain("未发现网关进程");
		killSpy.mockRestore();
	});
});
