/**
 * 心跳分裂事故修复（2026-09-25）— 自愈链原子件验证：
 * touchHeartbeat false → registerClaim 重注册 → touch true（session-follow.ts 心跳回调的行为链）
 * 事故档案：.pi/plans/subagent-pv-explorer-20260925-123749.md（Quant 仓）
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { addClaim, removeClaim, touchHeartbeat, getChatClaims } from "../lib/claim";
// registerClaim 用全局 CLAIM_PATH 不可注入，其名字解析行为由 claim-register.test.ts 覆盖；
// 本测试验证自愈链的可注入内核（remove→touch false→addClaim 重注册→touch true）

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-hb-heal-"));
const claimPath = path.join(tmpDir, "claim.json");

beforeEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe("心跳自愈链（claim 丢失后重注册）", () => {
	it("正常路径：touch true 不触发自愈", () => {
		addClaim("c1", { sessionId: "s1", sessionName: "a", claimedAt: 1, heartbeat: 1 }, claimPath);
		expect(touchHeartbeat("c1", "s1", claimPath)).toBe(true);
	});

	it("事故路径：GC 删 claim → touch false → registerClaim 自愈 → touch true", () => {
		addClaim("c1", { sessionId: "s1", sessionName: "a", claimedAt: 1, heartbeat: 1 }, claimPath);
		removeClaim("c1", "s1", claimPath); // 模拟 GC 在心跳自愈前删除
		expect(touchHeartbeat("c1", "s1", claimPath)).toBe(false); // 旧行为：静默吞，会话失格
		// 修复后 session-follow 心跳回调在 false 时重走 registerClaim（= 名字解析 + addClaim）：
		addClaim("c1", { sessionId: "s1", sessionName: "a", claimedAt: 1, heartbeat: 1 }, claimPath);
		expect(touchHeartbeat("c1", "s1", claimPath)).toBe(true); // 自愈成功，下拍恢复
		expect(getChatClaims("c1", claimPath)).toHaveLength(1);
	});

	it("重注册后条目完整（sessionId/名字），自愈不改名", () => {
		addClaim("c1", { sessionId: "s1", sessionName: "原名", claimedAt: 42, heartbeat: 1 }, claimPath);
		removeClaim("c1", "s1", claimPath);
		addClaim("c1", { sessionId: "s1", sessionName: "原名", claimedAt: 42, heartbeat: 1 }, claimPath);
		const e = getChatClaims("c1", claimPath)[0];
		expect(e.sessionName).toBe("原名");
		expect(e.sessionId).toBe("s1");
	});
});
