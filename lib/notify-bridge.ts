/**
 * notify 桥接（feishu-notify-bridge）
 *
 * 远程命令执行期间（dispatchRemoteCommand 的 await 窗口），
 * 窗口内产生的 ctx.ui.notify 除本地显示外额外聚合转发飞书群（走 outbox）。
 *
 * 设计要点（见 openspec/changes/feishu-notify-bridge/design.md）：
 * - D1: session_start 每次重挂（reload/restart 自动重建）；挂桥 try/catch 降级
 * - D2: 窗口 = await pi.sendUserMessage 前后布尔翻转，无超时
 * - D3: 转发走 outbox（REST），不碰 notify → 无递归风险
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface NotifyBridgeDeps {
	/** outbox 追加（与 handlers.replyReceipt 同通道） */
	append: (sessionId: string, msg: { kind: string; text: string; expectAck: boolean }) => void;
	getSelfSessionId: () => string;
	getSessionName: () => string;
	/** 出站激活（follow on）才转发 */
	isActive: () => boolean;
	log: (msg: string) => void;
}

/** 已挂桥标记（防重复包裹） */
const BRIDGE_FLAG = "_pfNotifyBridged";

export class NotifyBridge {
	private open = false;
	private buffer: string[] = [];
	private wrapped = false;

	constructor(private deps: NotifyBridgeDeps) {}

	/** session_start 挂桥：包裹 ctx.ui.notify，本地显示照旧 */
	attach(ctx: ExtensionContext | null): void {
		try {
			const ui = (ctx as any)?.ui;
			if (!ui || typeof ui.notify !== "function" || ui[BRIDGE_FLAG]) return;
			const original = ui.notify.bind(ui);
			const bridge = this;
			ui.notify = function patched(msg: string, level?: string) {
				// 本地显示照旧
				original(msg, level);
				// 窗口内才聚合转发
				try {
					if (bridge.open && bridge.deps.isActive()) bridge.buffer.push(msg);
				} catch {
					// 转发失败不影响本地
				}
			};
			ui[BRIDGE_FLAG] = true;
			this.wrapped = true;
		} catch (e) {
			// 挂桥失败降级：本地功能不受影响，仅远程输出不可见
			this.deps.log(`[pi-feishu] notify 桥挂载失败（已降级）: ${e}`);
			this.wrapped = false;
		}
	}

	/** 是否已成功挂桥 */
	isAttached(): boolean {
		return this.wrapped;
	}

	/** 开窗：dispatchRemoteCommand await 前 */
	startWindow(): void {
		this.buffer = [];
		this.open = true;
	}

	/** 关窗：await 后；窗口内有内容则聚合转发 outbox（一条消息） */
	endWindow(): void {
		this.open = false;
		if (this.buffer.length === 0) return;
		if (!this.deps.isActive()) {
			this.buffer = [];
			return;
		}
		const text = `[pi:${this.deps.getSessionName()}] ${this.buffer.join("\n\n")}`;
		this.buffer = [];
		try {
			this.deps.append(this.deps.getSelfSessionId(), {
				kind: "reply",
				text,
				expectAck: false,
			});
		} catch (e) {
			this.deps.log(`[pi-feishu] notify 桥转发失败: ${e}`);
		}
	}
}
