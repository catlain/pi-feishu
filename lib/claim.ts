/**
 * claim.json 仲裁 — 以 chat_id 为 key 的会话认领文件
 * 原子写入 = tmp + rename（roadmap store.ts 同款模式）
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { ClaimEntry, ClaimFile } from "./types";

export const CLAIM_DIR = path.join(os.homedir(), ".pi", "agent", "feishu-bridge");
export const CLAIM_PATH = path.join(CLAIM_DIR, "claim.json");
export const PENDING_DIR = path.join(CLAIM_DIR, "pending");
export const GATEWAY_LOCK_PATH = path.join(CLAIM_DIR, "gateway.lock");
export const GATEWAY_LOG_PATH = path.join(CLAIM_DIR, "gateway.log");

/** 心跳判活：heartbeat 距今超过 TTL（默认 60s）视为离线 */
export const HEARTBEAT_TTL_MS = 60_000;

/** GC 宽限期：判活 TTL 不变，但 GC 只回收心跳距今超过宽限（默认 5min）的条目。
 * 心跳分裂事故教训（2026-09-25）：睡眠→计时器冻结→判活 TTL 过期→GC 先于心跳自愈删除 claim
 * →心跳不可自愈→出站 68 分钟无人知晓。宽限期让心跳自愈（session-follow 重走 registerClaim）
 * 在 GC 之前赢得竞速（心跳间隔 30s，自愈窗口 5min >> 竞速窗口）。 */
export const GC_GRACE_MS = 300_000;

export function isAlive(
	entry: ClaimEntry,
	now: number = Date.now(),
	ttl: number = HEARTBEAT_TTL_MS,
): boolean {
	const hb = entry.heartbeat ?? entry.claimedAt;
	return now - hb <= ttl;
}

/**
 * GC：清理本 chatId 下心跳距今超过宽限期（GC_GRACE_MS，默认 5min）的死条目，返回回收数量。
 * 注意与 isAlive 语义分离：isAlive 仍按 60s TTL 判活（仲裁/主会话选择不变），
 * GC 只在超过 5min 宽限后才物理删除（睡眠唤醒竞速防护，见 GC_GRACE_MS 注释）。
 * 写回前重读文件 merge（diff 键 sessionId）：保留快照之后其他进程
 * 新写入/更新的条目与其他 chat 键，仅应用"删除本 chat 死条目"差异；
 * tmp+rename 原子写回，空 chat 删键（D3）。死条目不可复活（D2）。
 */
export function gcDeadClaims(
	chatId: string,
	filePath = CLAIM_PATH,
	deps: {
		now?: () => number;
		read?: (p: string) => ClaimFile;
		write?: (c: ClaimFile, p: string) => void;
		/** GC 宽限覆盖（测试用；缺省 GC_GRACE_MS） */
		graceMs?: number;
	} = {},
): number {
	const read = deps.read ?? readClaims;
	const write = deps.write ?? writeClaims;
	const now = deps.now ?? Date.now;
	const grace = deps.graceMs ?? GC_GRACE_MS;
	const snapshot = read(filePath);
	const list = snapshot[chatId];
	if (!list) return 0;
	const dead = new Set(
		list.filter((e) => !isAlive(e, now()) && now() - (e.heartbeat ?? e.claimedAt) > grace).map(
			(e) => e.sessionId,
		),
	);
	if (dead.size === 0) return 0;
	// 写回前重读：合并快照期间的并发写入，只删死 sessionId
	const fresh = read(filePath);
	const freshList = (fresh[chatId] ?? []).filter(
		(e) => !dead.has(e.sessionId),
	);
	if (freshList.length === 0) delete fresh[chatId];
	else fresh[chatId] = freshList;
	write(fresh, filePath);
	return dead.size; // 快照中识别的死条目数（并发先删时实际删除数可能更小）
}

/**
 * 名字是否被"他人+存活"会话占用（gateway-claim-gc D4：离线条目不阻塞复用）。
 * registerClaim 与 rename 的冲突检测统一走这里，避免谓词三处重复。
 */
export function isNameTaken(
	chatId: string,
	name: string,
	selfSessionId: string,
	filePath = CLAIM_PATH,
): boolean {
	return getChatClaims(chatId, filePath).some(
		(e) => e.sessionId !== selfSessionId && e.sessionName === name && isAlive(e),
	);
}

/** 原子更新某会话的心跳（读-改-写整文件，tmp+rename） */
export function touchHeartbeat(
	chatId: string,
	sessionId: string,
	filePath = CLAIM_PATH,
): boolean {
	const claims = readClaims(filePath);
	const list = claims[chatId];
	if (!list) return false;
	const idx = list.findIndex((e) => e.sessionId === sessionId);
	if (idx < 0) return false;
	list[idx] = { ...list[idx], heartbeat: Date.now() };
	claims[chatId] = list;
	writeClaims(claims, filePath);
	return true;
}

export function readClaims(filePath = CLAIM_PATH): ClaimFile {
	try {
		const raw = fs.readFileSync(filePath, "utf-8");
		const data = JSON.parse(raw) as ClaimFile;
		if (data && typeof data === "object") return data;
	} catch {
		// 不存在或损坏 → 视为空
	}
	return {};
}

export function writeClaims(claims: ClaimFile, filePath = CLAIM_PATH): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp`;
	fs.writeFileSync(tmpPath, JSON.stringify(claims, null, 2) + "\n", "utf-8");
	fs.renameSync(tmpPath, filePath);
}

/** 某群的 claim 列表 */
export function getChatClaims(chatId: string, filePath = CLAIM_PATH): ClaimEntry[] {
	return readClaims(filePath)[chatId] ?? [];
}

/** 注册 claim（同 sessionId 已存在时替换，claimedAt 保留原值不变则由调用方决定） */
export function addClaim(
	chatId: string,
	entry: ClaimEntry,
	filePath = CLAIM_PATH,
): void {
	const claims = readClaims(filePath);
	const list = claims[chatId] ?? [];
	const idx = list.findIndex((e) => e.sessionId === entry.sessionId);
	if (idx >= 0) list[idx] = entry;
	else list.push(entry);
	claims[chatId] = list;
	writeClaims(claims, filePath);
}

/** 移除 claim，返回是否移除成功 */
export function removeClaim(
	chatId: string,
	sessionId: string,
	filePath = CLAIM_PATH,
): boolean {
	const claims = readClaims(filePath);
	const list = claims[chatId];
	if (!list) return false;
	const idx = list.findIndex((e) => e.sessionId === sessionId);
	if (idx < 0) return false;
	list.splice(idx, 1);
	if (list.length === 0) delete claims[chatId];
	else claims[chatId] = list;
	writeClaims(claims, filePath);
	return true;
}

/** 按 sessionId 查找 claim（跨群） */
export function findClaimBySession(
	sessionId: string,
	filePath = CLAIM_PATH,
): { chatId: string; entry: ClaimEntry } | null {
	const claims = readClaims(filePath);
	for (const [chatId, list] of Object.entries(claims)) {
		const entry = list.find((e) => e.sessionId === sessionId);
		if (entry) return { chatId, entry };
	}
	return null;
}

/** 主会话仲裁：claim 数组中最早 claim 且存活的（isAlive 由调用方提供） */
export function pickPrimarySession(
	chatId: string,
	isAlive: (sessionId: string) => boolean,
	filePath = CLAIM_PATH,
): ClaimEntry | null {
	const list = getChatClaims(chatId, filePath)
		.filter((e) => isAlive(e.sessionId))
		.sort((a, b) => a.claimedAt - b.claimedAt);
	return list[0] ?? null;
}

/** 名字匹配的存活会话 */
export function findByName(
	chatId: string,
	name: string,
	isAlive: (sessionId: string) => boolean,
	filePath = CLAIM_PATH,
): ClaimEntry | null {
	return (
		getChatClaims(chatId, filePath).find(
			(e) => e.sessionName === name && isAlive(e.sessionId),
		) ?? null
	);
}
