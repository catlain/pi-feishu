/**
 * claim 测试共享 fixture：死/活条目工厂。
 * 61_000 等偏移用 HEARTBEAT_TTL_MS 表达，避免魔法数散落三处。
 */

import type { ClaimEntry } from "../../lib/types";
import { HEARTBEAT_TTL_MS } from "../../lib/claim";

/** 死条目：心跳超 TTL（now - TTL - 1s） */
export function deadEntry(sessionId: string, sessionName: string, now: number): ClaimEntry {
	return { sessionId, sessionName, claimedAt: now - 200_000, heartbeat: now - HEARTBEAT_TTL_MS - 1_000 };
}

/** 活条目：新鲜心跳（now - 1s） */
export function aliveEntry(sessionId: string, sessionName: string, now: number, heartbeat = now - 1_000): ClaimEntry {
	return { sessionId, sessionName, claimedAt: now - 10_000, heartbeat };
}
