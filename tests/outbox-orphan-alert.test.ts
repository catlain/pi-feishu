/**
 * 心跳分裂事故修复（2026-09-25）— drainer 孤儿告警：
 * outbox 活跃但 claim 无条目 → drainAll 打 WARN（68 分钟无人知晓的根源）
 * 事故档案：.pi/plans/subagent-pv-explorer-20260925-123749.md（Quant 仓）
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { drainAll } from "../lib/gateway/outbox-drainer";
import type { OutboxEntry } from "../lib/types";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-orphan-"));

beforeEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function seedOutbox(sessionId: string): void {
	fs.mkdirSync(tmpDir, { recursive: true });
	const entry: OutboxEntry = {
		id: "e1",
		kind: "reply",
		text: "hello",
		createdAt: Date.now(),
		expectAck: false,
	};
	fs.writeFileSync(
		path.join(tmpDir, sessionId + ".json"),
		JSON.stringify([entry]),
		"utf-8",
	);
}

describe("drainer 孤儿告警", () => {
	it("outbox 活跃但 claim 无条目 → 打 WARN", async () => {
		seedOutbox("s1");
		const logs: string[] = [];
		await drainAll(
			{
				sendEntry: async () => ({ sent: true, messageId: "m1" }),
				log: (m) => logs.push(m),
			},
			tmpDir,
			Date.now(),
			(sessionId) => sessionId !== "s1", // s1 无 claim
		);
		expect(logs.some((m) => m.includes("[WARN]") && m.includes("s1"))).toBe(true);
	});

	it("claim 正常时不告警", async () => {
		seedOutbox("s1");
		const logs: string[] = [];
		await drainAll(
			{ sendEntry: async () => ({ sent: true }), log: (m) => logs.push(m) },
			tmpDir,
			Date.now(),
			() => true,
		);
		expect(logs.some((m) => m.includes("[WARN]"))).toBe(false);
	});

	it("多孤儿只告警一次（防刷屏）", async () => {
		seedOutbox("s1");
		seedOutbox("s2");
		const logs: string[] = [];
		await drainAll(
			{ sendEntry: async () => ({ sent: true }), log: (m) => logs.push(m) },
			tmpDir,
			Date.now(),
			() => false,
		);
		expect(logs.filter((m) => m.includes("[WARN]")).length).toBe(1);
	});
});
