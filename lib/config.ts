/**
 * 配置读取 — shared-utils 三层合并（feishu section）
 */

import { getEffectiveConfig } from "@pi-atelier/shared-utils";
import type { FeishuConfig } from "./types";
import { DEFAULT_REMOTE_COMMAND_BLOCKLIST } from "./types";

export const FEISHU_CONFIG_DEFAULTS: FeishuConfig = {
	chatId: "",
	whitelist: [],
	/** 凭证可直接配在 settings（替代环境变量；环境变量优先） */
	appId: "",
	appSecret: "",
};

export function getFeishuConfig(cwd?: string): FeishuConfig {
	const { config } = getEffectiveConfig<FeishuConfig>(
		"feishu",
		FEISHU_CONFIG_DEFAULTS,
		cwd ?? process.cwd(),
	);
	return {
		...FEISHU_CONFIG_DEFAULTS,
		...config,
	whitelist: Array.isArray(config.whitelist) ? config.whitelist : [],
		remoteCommandBlocklist: Array.isArray(config.remoteCommandBlocklist)
			? config.remoteCommandBlocklist.map((s) => normalizeCommandName(s))
			: [...DEFAULT_REMOTE_COMMAND_BLOCKLIST],
	};
}

/** 命令名规范化：去前置斜杠/空白、转小写（黑名单双侧同源比较用） */
export function normalizeCommandName(raw: string): string {
	return raw.trim().replace(/^\/+/, "").toLowerCase();
}
