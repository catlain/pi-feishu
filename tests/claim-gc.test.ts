/**
 * gateway-claim-gc — gcDeadClaims 单测（自 claim.test.ts 拆分）
 * 覆盖：死条目回收/存活不变/空键删/merge 并发保留/不复活 D2/边界 60s
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { addClaim, gcDeadClaims, getChatClaims, readClaims, touchHeartbeat, writeClaims, GC_GRACE_MS } from "../lib/claim";
import { deadEntry, aliveEntry } from "./helpers/claim-fixtures";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-claim-gc-"));
const claimPath = path.join(tmpDir, "claim.json");

beforeEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
	fs.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("gcDeadClaims 垃圾回收", () => {
	const NOW = 1_000_000;
	const dead = (id: string, name: string) => deadEntry(id, name, NOW);
	const alive = (id: string, name: string, hb = NOW - 1000) => aliveEntry(id, name, NOW, hb);
	const fixedClock = { now: () => NOW };

	it("1.2 死条目被回收、存活条目与 heartbeat 不变、返回回收数量", () => {
		addClaim("c1", dead("s1", "a"), claimPath);
		addClaim("c1", alive("s2", "b", NOW - 54321), claimPath);
		expect(gcDeadClaims("c1", claimPath, { ...fixedClock, graceMs: 0 })).toBe(1);
		const list = getChatClaims("c1", claimPath);
		expect(list).toHaveLength(1);
		expect(list[0]).toEqual(alive("s2", "b", NOW - 54321));
	});

	it("1.3 空 chat 键被删除，不留空数组", () => {
		addClaim("c1", dead("s1", "a"), claimPath);
		gcDeadClaims("c1", claimPath, { ...fixedClock, graceMs: 0 });
		expect(readClaims(claimPath)).toEqual({});
	});

	it("1.2 其他 chat 键不受影响；无死条目时不写文件返回 0", () => {
		addClaim("c1", dead("s1", "a"), claimPath);
		addClaim("c2", alive("s2", "b"), claimPath);
		addClaim("c2", dead("s3", "c"), claimPath);
		expect(gcDeadClaims("c1", claimPath, { ...fixedClock, graceMs: 0 })).toBe(1);
		expect(getChatClaims("c2", claimPath)).toHaveLength(2);
		// c2 无变化时再次 GC 本 chat，不动 c2
		expect(gcDeadClaims("c2", claimPath, { ...fixedClock, graceMs: 0 })).toBe(1);
		expect(getChatClaims("c2", claimPath).map((e) => e.sessionId)).toEqual(["s2"]);
	});

	it("2.1 快照后另一进程 addClaim 新条目 → 写回后保留（merge）", () => {
		addClaim("c1", dead("s1", "a"), claimPath);
		let readCount = 0;
		const read = (p: string) => {
			readCount++;
			// 第一次读 = 快照；第二次读（写回前重读）模拟并发新写入
			if (readCount === 2) {
				const cur = readClaims(p);
				cur.c1 = [...(cur.c1 ?? []), alive("s9", "new")];
				writeClaims(cur, p);
			}
			return readClaims(p);
		};
		expect(gcDeadClaims("c1", claimPath, { ...fixedClock, read, graceMs: 0 })).toBe(1);
		const ids = getChatClaims("c1", claimPath).map((e) => e.sessionId);
		expect(ids).toEqual(["s9"]);
	});

	it("2.2 快照后另一进程 touchHeartbeat 更新 → 写回后新心跳保留（merge）", () => {
		addClaim("c1", dead("s1", "a"), claimPath);
		addClaim("c1", alive("s2", "b", NOW - 5000), claimPath);
		let readCount = 0;
		const read = (p: string) => {
			readCount++;
			if (readCount === 2) {
				const cur = readClaims(p);
				const e = cur.c1!.find((x) => x.sessionId === "s2")!;
				e.heartbeat = 777_777;
				writeClaims(cur, p);
			}
			return readClaims(p);
		};
		gcDeadClaims("c1", claimPath, { ...fixedClock, read, graceMs: 0 });
		expect(getChatClaims("c1", claimPath).find((e) => e.sessionId === "s2")!.heartbeat).toBe(777_777);
	});

	it("2.3 touchHeartbeat 不复活已删条目（D2）", () => {
		addClaim("c1", dead("s1", "a"), claimPath);
		gcDeadClaims("c1", claimPath, { ...fixedClock, graceMs: 0 });
		expect(touchHeartbeat("c1", "s1", claimPath)).toBe(false);
		expect(readClaims(claimPath)).toEqual({});
	});

	it("2.4 无快照键返回 0；活条目不被误删（边界：heartbeat 恰好 60s）", () => {
		addClaim("c1", alive("s2", "b", NOW - 60_000), claimPath);
		expect(gcDeadClaims("c1", claimPath, { ...fixedClock, graceMs: 0 })).toBe(0);
		expect(getChatClaims("c1", claimPath)).toHaveLength(1);
	});
});

describe("GC 宽限期（2026-09-25 心跳分裂事故修复）", () => {
	const NOW = 1_000_000;
	it("宽限内死条目（超 TTL 未超 5min）不被 GC——睡眠唤醒竞速防护", () => {
		addClaim("c1", { sessionId: "s1", sessionName: "a", claimedAt: NOW - 400_000, heartbeat: NOW - 61_000 }, claimPath);
		expect(gcDeadClaims("c1", claimPath, { now: () => NOW })).toBe(0);
		expect(getChatClaims("c1", claimPath)).toHaveLength(1);
	});
	it("超宽限死条目被 GC（默认 graceMs）", () => {
		addClaim("c1", { sessionId: "s1", sessionName: "a", claimedAt: NOW - 500_000, heartbeat: NOW - GC_GRACE_MS - 1_000 }, claimPath);
		expect(gcDeadClaims("c1", claimPath, { now: () => NOW })).toBe(1);
		expect(getChatClaims("c1", claimPath)).toHaveLength(0);
	});
	it("宽限内死条目仍 isAlive=false（仲裁语义不变，仅 GC 延迟）", async () => {
		const { isAlive } = await import("../lib/claim");
		const e = { sessionId: "s1", sessionName: "a", claimedAt: NOW - 400_000, heartbeat: NOW - 61_000 };
		expect(isAlive(e, NOW)).toBe(false);
	});
});
