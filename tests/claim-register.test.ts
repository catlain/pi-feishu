/**
 * gateway-claim-gc 4.1/4.2 — 名字占用检测加 isAlive 过滤：
 * 死条目名可复用、活条目名仍加后缀；改名到离线名成功、在线名仍拒绝。
 *
 * registerClaim/rename 内部使用默认 CLAIM_PATH（真实全局文件），
 * 这里 vi.mock 把默认路径重定向到临时文件，避免污染全局 claim.json。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-claim-reg-"));
const claimPath = path.join(tmpDir, "claim.json");

type ClaimModule = typeof import("../lib/claim");

vi.mock("../lib/claim", async (importOriginal) => {
	const mod = await importOriginal<ClaimModule>();
	return {
		...mod,
		getChatClaims: (chatId: string) => mod.getChatClaims(chatId, claimPath),
		addClaim: (chatId: string, entry: unknown) => mod.addClaim(chatId, entry as never, claimPath),
		// isNameTaken 默认走 CLAIM_PATH，同样重定向到临时文件
		isNameTaken: (chatId: string, name: string, self: string) => mod.isNameTaken(chatId, name, self, claimPath),
	};
});

import { addClaim, getChatClaims } from "../lib/claim";
import { deadEntry, aliveEntry } from "./helpers/claim-fixtures";
import { registerClaim } from "../lib/claim-register";
import { createFollowController } from "../lib/session-follow";

// 确定性命名：保留「全部带后缀」设计，让 taken 冲突分支可观测
vi.mock("../lib/naming", () => ({
	generateSessionName: (base: string, taken: string[]) => {
		let n = `${base}-test`;
		while (taken.includes(n)) n = `${n}-x`;
		return n;
	},
}));

// 统一用共享 fixture：deadEntry/aliveEntry（now 取当前时间）
const ghost = (name: string) => deadEntry("ghost-" + name, name, Date.now());
const live = (name: string) => aliveEntry("live-" + name, name, Date.now(), Date.now());

beforeEach(() => {
	fs.rmSync(claimPath, { force: true });
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("registerClaim isAlive 过滤", () => {
	it("死条目占用的名字可复用（不再追加双重后缀）", () => {
		// 死条目已占用 "alpha-test"（确定性 mock 的产出形式）
		addClaim("c1", ghost("alpha-test"));
		const name = registerClaim("c1", "self-1", "alpha");
		expect(name).toBe("alpha-test"); // 死名不计入 taken → 直接复用
	});

	it("存活会话占用的名字仍让位追加后缀", () => {
		addClaim("c1", live("beta-test"));
		const name = registerClaim("c1", "self-2", "beta");
		expect(name).toBe("beta-test-x"); // 活名计入 taken → 补段
	});
});

describe("rename isAlive 过滤", () => {
	function makeController(selfSessionId: string) {
		const notifies: string[] = [];
		const ctrl = createFollowController(
			{} as never,
			{
				config: { chatId: "c1" } as never,
				log: () => {},
				state: {} as never,
				setOutboundActive: () => {},
				getSelfSessionId: () => selfSessionId,
			},
		);
		const ctx = { ui: { notify: (msg: string) => notifies.push(msg) } };
		return { ctrl, ctx, notifies };
	}

	it("改名到离线会话名成功", () => {
		addClaim("c1", ghost("alpha"));
		const { ctrl, ctx, notifies } = makeController("self-3");
		ctrl.rename(ctx, "alpha");
		expect(notifies[0]).toContain("已改");
	});

	it("改名到在线会话名仍被拒绝", () => {
		addClaim("c1", live("beta"));
		const { ctrl, ctx, notifies } = makeController("self-4");
		ctrl.rename(ctx, "beta");
		expect(notifies[0]).toContain("已被占用");
	});
});
