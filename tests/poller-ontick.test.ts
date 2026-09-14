/**
 * gateway-claim-gc 3.2 — startPoller onTick 挂接测试：
 * 每 tick 触发 GC、死条目被回收、存活条目不丢、异常静默容忍不阻断拉取。
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startPoller } from "../lib/gateway/poller";
import { gcDeadClaims } from "../lib/claim";

describe("startPoller onTick", () => {
	it("每 tick 触发 onTick：死条目被回收、存活条目不丢；onTick 异常不阻断拉取", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-poll-gc-"));
		const claimPath = path.join(tmp, "claim.json");
		const NOW = 1_000_000;
		fs.writeFileSync(
			claimPath,
			JSON.stringify({
				c1: [
					{ sessionId: "dead1", sessionName: "a", claimedAt: 0, heartbeat: NOW - 61_000 },
					{ sessionId: "live1", sessionName: "b", claimedAt: 1, heartbeat: NOW - 1000 },
				],
			}),
		);
		let ticks = 0;
		let failOnce = true;
		let sleeps = 0;
		const poller = startPoller({
			client: { request: async () => ({ data: {} }) },
			chatId: "c1",
			dataDir: tmp,
			intervalSec: 1,
			onItems: () => {},
			log: () => {},
			// 首拍立即返回触发第二拍；之后永挂冻结循环，由真实 50ms 等待凑足两拍
		sleep: () => (++sleeps === 1 ? Promise.resolve() : new Promise<void>(() => {})),
			now: () => NOW,
			onTick: () => {
				ticks++;
				if (failOnce) {
					failOnce = false;
					throw new Error("boom"); // 异常静默容忍（下一拍重试）
				}
				gcDeadClaims("c1", claimPath, { now: () => NOW });
			},
		});
		await new Promise((r) => setTimeout(r, 50));
		poller.stop();
		expect(ticks).toBeGreaterThanOrEqual(2); // 首拍抛异常后仍继续
		const list = (JSON.parse(fs.readFileSync(claimPath, "utf-8")) as { c1: { sessionId: string }[] }).c1;
		expect(list.map((e) => e.sessionId)).toEqual(["live1"]);
		fs.rmSync(tmp, { recursive: true, force: true });
	});
});
