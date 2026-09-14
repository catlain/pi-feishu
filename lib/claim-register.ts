/**
 * claim 注册（含同名竞态防护）— 从 session-follow.ts 提取
 */

import {
	addClaim,
	getChatClaims,
	isAlive,
} from "./claim";
import { generateSessionName } from "./naming";

/** 写入后回读校验：几乎同时 follow 的同名竞态让位追加后缀。
 * 返回最终占用且已写入 claim 文件的会话名。 */
export function registerClaim(
	chatId: string,
	selfSessionId: string,
	desired: string,
): string {
	const register = (name: string): string => {
		// 名字占用检测只看存活会话：离线（心跳超 TTL）条目不阻塞复用
		const taken = getChatClaims(chatId)
			.filter((e) => e.sessionId !== selfSessionId && isAlive(e))
			.map((e) => e.sessionName);
		return generateSessionName(name, taken);
	};
	let name = register(desired);
	addClaim(chatId, { sessionId: selfSessionId, sessionName: name, claimedAt: Date.now(), heartbeat: Date.now() });
	const rival = getChatClaims(chatId).find(
		(e) => e.sessionId !== selfSessionId && e.sessionName === name && isAlive(e),
	);
	if (rival) {
		name = register(name);
		addClaim(chatId, { sessionId: selfSessionId, sessionName: name, claimedAt: Date.now(), heartbeat: Date.now() });
	}
	return name;
}
