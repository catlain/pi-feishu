/**
 * 网关路由 — 网关侧入站决策（纯函数，可测）
 * 复用 events.ts 的解析与白名单原语，双闸 invariant 单点执行。
 */

import type { ClaimEntry } from "../types";
import { DEFAULT_REMOTE_COMMAND_BLOCKLIST } from "../types";
import { isWhitelisted, parseCommand } from "../events";
import {
	parseRemoteCommand,
	isRemoteCommandBlocked,
	buildRemoteCommandPending,
	appendRemoteCmdTrace,
} from "../remote-command";
import type { PendingCommand } from "../pending";
import { lookupAnchor } from "./anchors";

export interface GatewayRouteDeps {
	/** 该群全部 claim（心跳判活由调用方或本函数完成） */
	claims: ClaimEntry[];
	whitelist: string[];
	/** 远程命令黑名单（feishu.remoteCommandBlocklist，替换式）；缺省用默认表 */
	blocklist?: string[];
	/** 写入目标会话的 pending 文件 */
	writePending: (sessionId: string, data: PendingCommand) => void;
	/** 回复群消息 */
	/** 回复；anchorSessionId 非空时该提示语也记为该会话的锦点（用户引用「已转交」可续聊） */
	reply: (text: string, anchorSessionId?: string) => void;
}

export type GatewayRouteAction =
	| "ignored"          // 未 @bot / 自环 / 白名单拒绝 / 空文本
	| "handled_list"     // list 由网关回复
	| "routed"           // 写 pending + 回执
	| "handled_blocked"   // 远程命令黑名单拦截（⛔ 回执，不写 pending）
	| "not_found_reply"; // 目标不在线，网关回复在线列表

/** 路由决策结果（纯决策，无副作用；WS 分流与 Poller 合并均复用此判定，T2.2）
 * - transfer：写 pending 转交目标会话（Poller 侧按目标分组合并）
 * - command：网关直接回复（list / 不在线 / 多匹配），时效敏感，WS 实时处理
 * - ignored：不处理 */
export type RouteResolution =
	| { kind: "ignored" }
	| { kind: "command"; reason: "list" | "not_found" | "ambiguous" | "blocked"; name?: string; anchorOffline?: boolean }
	| { kind: "transfer"; targetSessionId: string; targetSessionName: string; answerSpec?: string; commandText?: string }
	| { kind: "remote-command"; targetSessionId: string; targetSessionName: string; name: string; args: string };
/** not_found / ambiguous 时匹配的会话名（回执用，取首词） */
function firstWord(text: string): string {
	const t = text.trim();
	const i = t.search(/\s/);
	return i < 0 ? t : t.slice(0, i);
}

/** 路由判定（纯函数）：从 gatewayRoute 提取的决策核心，双处复用不新造规则 */
export function resolveRoute(
	parsed: {
		mentionedBot: boolean;
		senderOpenId: string | null;
		isSelfMessage: boolean;
		text: string;
		parentId?: string | null;
	},
	deps: Pick<GatewayRouteDeps, "claims" | "whitelist"> & Partial<Pick<GatewayRouteDeps, "blocklist">>,
): RouteResolution {
	if (parsed.isSelfMessage) return { kind: "ignored" };
	if (!isWhitelisted(parsed.senderOpenId, deps.whitelist)) return { kind: "ignored" };

	const text = parsed.text.trim();

	// ── 引用回复路由优先（D3）：免 @ 免名字直达 ──
	if (parsed.parentId) {
		const anchorSid = lookupAnchor(parsed.parentId);
		if (anchorSid) {
			const target = deps.claims.find((e) => e.sessionId === anchorSid);
			if (!target) return { kind: "command", reason: "not_found", anchorOffline: true };
			// 远程命令优先于 awr（/xxx 不是代答语法）
			const rc = parseRemoteCommand(text);
			if (rc) {
				if (isRemoteCommandBlocked(rc.name, deps.blocklist ?? []))
					return { kind: "command", reason: "blocked", name: rc.name };
				return {
					kind: "remote-command",
					targetSessionId: target.sessionId,
					targetSessionName: target.sessionName,
					name: rc.name,
					args: rc.args,
				};
			}
			// awr 代答：answerSpec 提取（与名字路由同语法）
			const answerMatch = /^(?:awr|answer|代答)\s+(.+)$/.exec(text);
			if (answerMatch) {
				return { kind: "transfer", targetSessionId: target.sessionId, targetSessionName: target.sessionName, answerSpec: answerMatch[1].trim() };
			}
			return { kind: "transfer", targetSessionId: target.sessionId, targetSessionName: target.sessionName };
		}
		// 未命中的引用消息：仅当明确 @bot 才走名字路由，否则静默忽略
		if (!parsed.mentionedBot) return { kind: "ignored" };
	}

	if (!parsed.mentionedBot) return { kind: "ignored" };
	if (!text) return { kind: "ignored" };

	const live = deps.claims;

	// 裸命令单会话：/xxx 开头且仅一个会话在线时免名字直达（spec 场景）
	if (text.startsWith("/")) {
		const rc = parseRemoteCommand(text);
		if (rc) {
			if (isRemoteCommandBlocked(rc.name, deps.blocklist ?? []))
				return { kind: "command", reason: "blocked", name: rc.name };
			if (live.length === 1) {
				return {
					kind: "remote-command",
					targetSessionId: live[0].sessionId,
					targetSessionName: live[0].sessionName,
					name: rc.name,
					args: rc.args,
				};
			}
			// 多会话：首词当会话名尝试（/journal 风格解析前先按名字路由）
		}
	}

	if (text === "list" || text === "list 会话") {
		return { kind: "command", reason: "list" };
	}

	const cmd = parseCommand(text);
	if (!cmd) return { kind: "ignored" };

	// 精确匹配 → 唯一前缀匹配
	let target = live.find((e) => e.sessionName === cmd.sessionName);
	if (!target) {
		const candidates = live.filter(
			(e) => e.sessionName.startsWith(`${cmd.sessionName}-`),
		);
		if (candidates.length === 1) target = candidates[0];
		else if (candidates.length > 1) return { kind: "command", reason: "ambiguous" };
	}
	if (!target) return { kind: "command", reason: "not_found" };

	const answerMatch = /^(?:awr|answer|代答)\s+(.+)$/.exec(cmd.command);
	if (answerMatch) {
		return { kind: "transfer", targetSessionId: target.sessionId, targetSessionName: target.sessionName, answerSpec: answerMatch[1].trim() };
	}

	// 目标命中后的远程命令派发（首词已解析为会话名，命令在 cmd.command）
	const rc = parseRemoteCommand(cmd.command);
	if (rc) {
		if (isRemoteCommandBlocked(rc.name, deps.blocklist ?? []))
			return { kind: "command", reason: "blocked", name: rc.name };
		return {
			kind: "remote-command",
			targetSessionId: target.sessionId,
			targetSessionName: target.sessionName,
			name: rc.name,
			args: rc.args,
		};
	}
	return { kind: "transfer", targetSessionId: target.sessionId, targetSessionName: target.sessionName, commandText: cmd.command };
}

function applyResolution(
	deps: GatewayRouteDeps,
	parsed: { senderOpenId: string | null; text: string },
	resolution: RouteResolution,
	now: number,
): GatewayRouteAction {
	const blocklist = deps.blocklist ?? DEFAULT_REMOTE_COMMAND_BLOCKLIST;
	switch (resolution.kind) {
		case "ignored":
			return "ignored";
		case "command": {
			if (resolution.reason === "list") {
				const live = deps.claims;
				deps.reply(
					`[pi] 在线会话:\n${live.map((e) => `- ${e.sessionName}`).join("\n") || "-（无）"}`,
				);
				return "handled_list";
			}
			if (resolution.reason === "blocked") {
				appendRemoteCmdTrace("gateway-blocked", {
					name: resolution.name,
					sender: parsed.senderOpenId,
				});
				deps.reply(
					`⛔ /${resolution.name} 已被远程命令黑名单阻止（可配 settings.json feishu.remoteCommandBlocklist）`,
				);
				return "handled_blocked";
			}
			const live = deps.claims;
			if (resolution.reason === "ambiguous") {
				deps.reply(
					`[pi] "${firstWord(parsed.text)}" 匹配到多个会话，请用完整名或更长前缀:\n${live.map((e) => `- ${e.sessionName}`).join("\n")}`,
				);
				return "not_found_reply";
			}
			deps.reply(
				resolution.anchorOffline
					? `[pi] 该会话已离线。当前在线:\n${live.map((e) => `- ${e.sessionName}`).join("\n") || "-（无）"}`
					: `[pi] 会话 "${firstWord(parsed.text)}" 不在线。当前在线:\n${live.map((e) => `- ${e.sessionName}`).join("\n") || "-（无）"}`,
			);
			return "not_found_reply";
		}
		case "remote-command": {
			const rc = parseRemoteCommand(`/${resolution.name} ${resolution.args}`)!;
			const pending = buildRemoteCommandPending(rc, parsed.senderOpenId ?? "unknown", now);
			appendRemoteCmdTrace("gateway-dispatch", {
				id: pending.id,
				name: resolution.name,
				target: resolution.targetSessionName,
				sender: parsed.senderOpenId,
			});
			deps.writePending(resolution.targetSessionId, pending);
			deps.reply(
				`已转交 ${resolution.targetSessionName} 执行命令 /${resolution.name}`,
				resolution.targetSessionId,
			);
			return "routed";
		}
		case "transfer": {
			if (resolution.answerSpec !== undefined) {
				const answerSpec = resolution.answerSpec;
				deps.writePending(resolution.targetSessionId, {
					command: parsed.text,
					senderOpenId: parsed.senderOpenId ?? "unknown",
					arrivedAt: now,
					id: `pf-${now}-${Math.random().toString(36).slice(2, 8)}`,
					kind: "ask-user-answer",
					answerSpec,
					// 单数字旧格式双写 answerIndex（过渡期兼容，读迁移即删）
					...( /^\d+$/.test(answerSpec) ? { answerIndex: Number(answerSpec) } : {} ),
				});
				deps.reply(`已转交 ${resolution.targetSessionName} 代答 ${answerSpec}`, resolution.targetSessionId);
			} else {
				const commandText = resolution.commandText ?? parsed.text;
				deps.writePending(resolution.targetSessionId, {
					command: commandText || "（空指令，请继续）",
					senderOpenId: parsed.senderOpenId ?? "unknown",
					arrivedAt: now,
					id: `pf-${now}-${Math.random().toString(36).slice(2, 8)}`,
				});
				deps.reply(`已转交 ${resolution.targetSessionName}`, resolution.targetSessionId);
			}
			return "routed";
		}
	}
}

/** 网关侧路由决策（复用 events.ts 原语，会话侧 routeInbound 的网关版） */
export function gatewayRoute(
	deps: GatewayRouteDeps,
	parsed: {
		mentionedBot: boolean;
		senderOpenId: string | null;
		isSelfMessage: boolean;
		text: string;
		/** 引用回复目标消息 id（锦点路由优先；非回复消息为 null） */
		parentId?: string | null;
	},
	now: number = Date.now(),
): GatewayRouteAction {
	const resolution = resolveRoute(parsed, deps);
	return applyResolution(deps, { senderOpenId: parsed.senderOpenId, text: parsed.text }, resolution, now);
}
