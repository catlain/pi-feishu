# 调研报告：统一远程命令公共能力 — 命令注册包装器机制设计

> 前置文档：`docs/research-remote-command-paths.md`（P1-P10 路径全景）、`docs/research-remote-command-listener.md`（EventBus 组件化 A/B/C 方案）。
> 本文聚焦：**「命令注册包装器」方案假设的逐项验证与机制设计** — 目标是未来加命令零代码、统一流程。
> 调研对象：SDK 0.84.1（`_codegraph_links/dist`）、pi-feishu / pi-journal / pi-context-manager / pi-scheduler / pi-smart-compact / pi-usage-stats / pi-shared-utils 源码。
> 角色约束：只读调研，未修改任何代码。所有结论附文件路径+行号。

---

## 0. 结论速览

| # | 待验证问题 | 判定 | 一句话 |
|---|-----------|------|--------|
| Q1 | handler 的 ctx 从哪来 | ✅ | 注册时（factory）无 ctx，但**事件回调第二参数就是 ctx**（`ExtensionHandler<E,R> = (event, ctx)`）；包装器用「事件捕获 + 本地执行捕获」双通道供给，16 个现存命令的 ctx 用法**全部落在 ExtensionContext 范围** |
| Q2 | 包装器放 shared-utils 的形态 | ✅ | 子路径 `@pi-atelier/shared-utils/remote-command`（零 SDK 依赖，结构类型）；注册表必须放 `globalThis[Symbol.for(...)]`（jiti `moduleCache: false` 硬约束） |
| Q3 | 逐包替换成本 | ✅ | 15 处 `pi.registerCommand` 调用点 × 1 行机械替换 + 每包 1 行 import；仅 pi-scheduler 需新增 shared-utils 依赖 |
| Q4 | pi-feishu 侧改造 + 回执协议 | ✅ | dispatchId 复用 `pending.id`；新增 result 反向频道监听 → outbox 回执「已执行/失败」；超时（默认 10s）降级为「未收到回执」 |
| Q5 | 未接入命令的兜底 | ✅ | 超时降级语义（明确文案「目标扩展可能未接入远程能力」）；行为向后兼容现状「已派发」 |
| Q6 | 安全分层 | ✅ | 包装器=能力层（能被远程执行）≠ 白名单=授权层（被允许远程执行），分层成立；网关+会话双闸不变 |

**方案假设整体成立**，且比任务描述更简：**EventBus 本身就是分发注册表**——globalThis 注册表仅承担「能力发现/诊断」的辅助角色，执行通道完全靠 listener 匹配。

---

## 1. 任务理解

把 pi-feishu 的远程命令执行从「每命令一套执行逻辑」（现状：ctx-direct 直调 / 未来规划的 import 直调、settings 直写）改造为**统一流程**：

- pi-shared-utils 提供 `registerRemoteCommand(pi, name, def)` 包装函数，内部同时完成：① 正常 `pi.registerCommand`（本地终端可用）② EventBus 监听 `pi-events:remote-command`，收到自己名下的命令 → 直接调 handler
- 各扩展把现有 `pi.registerCommand(...)` **机械替换**为包装器调用（签名兼容，每处 1 行）
- 之后任何命令天然可远程执行；pi-feishu 只需 emit，白名单纯配置，未来加命令零代码
- 回执从「已派发」升级为「已执行/失败」

验证重点：ctx 供给、包装器形态、替换成本、回执协议、特例路径取舍、兜底语义、安全分层。

---

## 2. 核心机制验证

### 2.1 Q1：handler 的 ctx 从哪来 — ✅ 双通道捕获，类型全兼容

**事实链（SDK 源码）**：

1. **注册时没有 ctx**。扩展 factory 签名是 `(pi: ExtensionAPI) => void`，`pi.registerCommand(name, options)` 只是登记（`_codegraph_links/dist/core/extensions/loader.js:223-230`：`extension.commands.set(name, {...options})`）。ctx 是**执行时**由 runner 构造传入。
2. **本地执行时**：用户敲 `/cmd` → `_tryExecuteExtensionCommand`（`agent-session.js:924-947`）→ `runner.createCommandContext()` 构造 `ExtensionCommandContext` → `command.handler(args, ctx)`。
3. **事件回调自带 ctx**（包装器的 ctx 来源）：`ExtensionHandler<E, R> = (event: E, ctx: ExtensionContext) => ...`（`types.d.ts:846`）；`runner.emit()` 每次事件用 `createContext()` 现场构造 ctx 传给所有 handler（`runner.js:572-578`）。
4. **ctx 是动态视图，缓存一次长期有效**：`createContext()` 全部成员是 getter，"Context values are resolved at call time"（`runner.js:462-537`，注释原文），ctx 对象持有 runner 引用，同一 session 生命周期内捕获一次即可；session 替换/reload 后旧 ctx 抛 stale 错误（`loader.js:146-149` invalidate 语义），但此时扩展 factory 重跑、重新注册自愈。
5. **EventBus handler 不带 ctx**：`on(channel, handler: (data: unknown) => void)`（`event-bus.d.ts:1-7` + `loader.js:339-343` 绑定实现）——远程命令到达时包装器**必须用自己捕获的 ctx**，这就是设计的核心点。

**ctx 供给设计（双通道）**：

- **通道 A（事件捕获）**：包装器内部挂 `pi.on("session_start")` + `pi.on("agent_start")` 各一个轻量 handler，缓存事件 ctx。生产先例 ×2：
  - pi-feishu `lib/extension.ts:66-72`：`trackCtx` 挂 agent_start/message_end/agent_end/session_start 四事件维护 `liveCtx`（isIdle 判断用）
  - pi-scheduler `index.ts:206-207` + `246-247`：`cachedUi = ctx.ui`（session_start 捕获；before_agent_start 懒恢复是 **/reload 防御**——"如果 session_start 未触发"，注释原文）。包装器采用同款双事件防御。
- **通道 B（本地执行捕获）**：包装器包装 handler 本体，用户本地敲命令时 runner 传入**真正的 ExtensionCommandContext**，顺带缓存（优先级高于通道 A）。

**类型兼容性审计（16 命令全表）**：

`ExtensionCommandContext extends ExtensionContext`，仅多 7 个"用户主动命令才安全"的成员：`getSystemPromptOptions/waitForIdle/newSession/fork/navigateTree/switchSession/reload`（`types.d.ts:248-290`）。逐命令核对 handler 实际使用的 ctx 成员：

| 包:命令 | ctx 成员使用 | 位置 | 在 ExtensionContext 内？ |
|---------|-------------|------|------------------------|
| journal | `ctx.ui.notify` ×3 | pi-journal/index.ts:107-121 | ✅（另用闭包 `pi.appendEntry`，非 ctx） |
| record | `ctx.ui.notify` ×2 | pi-context-manager/commands.ts:11-33 | ✅ |
| context-clean | `ctx.ui.notify` ×5 | pi-context-manager/commands.ts:36-83 | ✅ |
| distill-config | `ctx.ui.notify` ×5 | pi-context-manager/commands.ts:85-164 | ✅ |
| aging-config | `ctx.ui.notify`（经 notify 助手） | pi-context-manager/commands.ts:167-197 | ✅ |
| processor-config | `ctx.ui.notify` ×4 | pi-context-manager/commands.ts:203-234 | ✅ |
| context | TUI 面板 | pi-context-manager/context.ts:28-30 | ⚠️ TUI 面板命令，不建议接入（见 §9 风险 2） |
| loop | `ctx.cwd` + `ctx.ui.notify` ×2 | pi-scheduler/index.ts:47-65 | ✅ |
| remind | `ctx.ui.notify` ×2 | pi-scheduler/index.ts:68-87 | ✅ |
| tasks | `ctx.ui.notify` + `openTasksPanel(ctx)` | pi-scheduler/index.ts:89-116 | ⚠️ 面板见风险 2 |
| smart-compact | `ctx.compact()`（含 typeof 防御） | pi-smart-compact/index.ts:29-38 | ✅ |
| smart-compact-config | `ctx.ui.notify` ×3 | pi-smart-compact/index.ts:44-58 | ✅ |
| feishu-follow | `ctx.ui.notify`（on/off/status 内） | pi-feishu/lib/extension.ts:71-87（session-follow.ts:63-158） | ✅ 全部 `ui.notify` |
| feishu-name | `ctx.ui.notify` | pi-feishu/lib/extension.ts:91-103 | ✅ |
| feishu-gateway | 转发 ctx 给 gatewayOn/Off/Status | pi-feishu/lib/extension.ts:106-116 | ✅（gateway/commands.ts 内部同 notify 模式） |
| usage | `ctx.ui.notify` ×1 | pi-usage-stats/index.ts:106-113 | ✅ |

**结论：16 命令无一使用 CommandCtx 独有成员**，传 ExtensionContext 结构性完全兼容。包装器需 `ctx as ExtensionCommandContext` 一次 cast（TS 类型面），并做防御：若未来某命令用了 `waitForIdle` 等会得到 undefined → 包装器 try/catch 捕获后以失败回执暴露，不会静默。

### 2.2 Q2：包装器在 shared-utils 的形态 — ✅ 子路径 + globalThis 注册表

**位置与导出**：
- 新文件 `pi-shared-utils/src/remote-command.ts`（约 120 行 + 测试），子路径导入 `@pi-atelier/shared-utils/remote-command` —— package.json exports 已支持通配（`"./*": "./src/*.ts"`，pi-shared-utils/package.json:10-13），零改动。
- **零 SDK 依赖**：ExtensionAPI 作结构类型参数（`pi: { registerCommand(...); events: { on; emit }; on(...) }`），与 `tool-output` 子路径同款做法（DEPENDENCY-RULES.md「shared-utils barrel export」的轻量子路径先例），不进 barrel export（`src/index.ts` 不 re-export，避免拉 SDK peer 型类型）。
- CJS 扩展 import ESM shared-utils：jiti 互操作已验证可行（AGENTS.md「CJS/ESM 兼容性」结论；pi-feishu/pi-journal 等 CJS 包已在生产 `import "@pi-atelier/shared-utils"`）。

**globalThis 注册表（硬依据）**：
- SDK loader 用 jiti 加载扩展且 **`moduleCache: false`**（`loader.js:358-359`）——扩展重载时模块重新解析，**模块级变量会分裂**。注册表必须放 `globalThis`。
- 键用 **`Symbol.for("pi-atelier.remote-commands")`**（非 `Symbol()`——多个 shared-utils 模块副本各自 `Symbol()` 会得到不同键；`Symbol.for` 跨副本共享同一注册表）。生产先例：`@pi-atelier/rpiv-ask-user` v3 的 symbol 槽位（pi-feishu/lib/ask-user-api.ts:4-6 注释原文："跨实例一致性由包内共享同一 symbol 槽位保证……天然规避 first-loader-wins"）。
- **注册表的真实作用收敛为「能力发现/诊断」**：执行通道完全靠 EventBus listener 匹配（EventBus 是 session 单例，`loader.js:432` `eventBus ?? createEventBus()` 同会话共享；listener 随扩展 invalidate 自动退订，`loader.js:169-177`）。即使注册表因 session 切换短暂过期（条目指向已失效 handler），调用会抛 stale 错误 → 回执 `ok:false`，自愈不静默。

**多扩展同名命令**：SDK 语义是 invocationName 加序号后缀（`runner.js:402-430`：`counts>1` 时变 `name:2` 形式），不冲突报错。包装器场景下每个扩展的 listener 只匹配自己 factory 注册的命令（per-pi 命令表，见 §3），同名互不干扰——与 SDK 语义一致，无需额外处理。

**per-factory 共享 listener（避免每命令一个 listener）**：用 `WeakMap<pi, SessionState>` 判重——同一 factory 内首次调用 `registerRemoteCommand` 时挂 listener + ctx 捕获 handler，后续调用只登记命令表。WeakMap 键随 pi 失效可 GC；不同 shared-utils 模块副本各有 WeakMap 但 EventBus 共享，分发正确性不受影响。

### 2.3 与架构约束的对齐（docs/agent/DEPENDENCY-RULES.md）

| 规则 | 要求 | 包装器方案 |
|------|------|-----------|
| DR-1 | shared-utils 无内部依赖 | ✅ remote-command.ts 零依赖（结构类型） |
| DR-2 | 业务包不互相依赖 | ✅ 各包只依赖 shared-utils，不 import pi-feishu |
| DR-5 | 业务通信走 SDK 事件，不直接 import | ✅ 正是 EventBus 频道通信 |
| DR-4 | shared-utils 内部依赖 github: 协议 | 不涉及（新文件无依赖） |

**方案同时消解了前置报告 C 方案的「dispatcher 内联目标包知识」问题**——pi-feishu 不再需要知道 journal 的导出函数、smart-compact 的 settings section 名。

---

## 3. 包装器设计（伪代码）

### 3.1 shared-utils 侧：`src/remote-command.ts`

```ts
/**
 * @pi-atelier/shared-utils/remote-command — 统一远程命令包装器
 * 频道契约（与 pi-feishu 共同遵守，见 §5.1）：
 *   dispatch: "pi-events:remote-command"      RemoteCommandDispatch
 *   result:  "pi-events:remote-command-result" RemoteCommandResult
 */

export const REMOTE_CMD_CHANNEL = "pi-events:remote-command";
export const REMOTE_RESULT_CHANNEL = "pi-events:remote-command-result";

/** 结构类型：不依赖 SDK，CJS/ESM 均可 import */
interface PiLike {
	registerCommand(name: string, def: Record<string, unknown>): void;
	on(event: string, handler: (e: unknown, ctx: unknown) => void): void;
	events: {
		emit(channel: string, data: unknown): void;
		on(channel: string, handler: (data: unknown) => void): () => void;
	};
}

interface RemoteCommandDef {
	description?: string;
	getArgumentCompletions?: (prefix: string) => unknown;
	handler: (args: string, ctx: any) => Promise<void> | void;
	/** 可选：远程执行定制（默认 true；"cancel-only" 等语义留给 v2） */
	remote?: boolean;
}

/** 能力注册表（globalThis + Symbol.for：跨模块副本、跨重载存活；仅诊断用） */
const REGISTRY_KEY = Symbol.for("pi-atelier.remote-commands");
function getRegistry(): Map<string, { at: number }> {
	(globalThis as any)[REGISTRY_KEY] ??= new Map();
	return (globalThis as any)[REGISTRY_KEY];
}

/** per-factory 状态（WeakMap 键 = pi 对象，session 切换后可 GC） */
interface SessionState {
	commands: Map<string, RemoteCommandDef>;
	eventCtx: unknown | null;    // 通道 A：事件捕获（ExtensionContext）
	commandCtx: unknown | null;  // 通道 B：本地执行捕获（真 CommandCtx，优先）
}
const sessions = new WeakMap<object, SessionState>();

export function registerRemoteCommand(
	pi: PiLike,
	name: string,
	def: RemoteCommandDef,
): void {
	let s = sessions.get(pi);
	if (!s) {
		s = { commands: new Map(), eventCtx: null, commandCtx: null };
		sessions.set(pi, s);
		ensureListener(pi, s);
	}
	s.commands.set(name, def);
	getRegistry().set(name, { at: Date.now() }); // 能力发现（诊断）

	// ① 正常注册命令（本地终端可用）+ 通道 B：本地执行时捕获真 CommandCtx
	pi.registerCommand(name, {
		...def,
		handler: async (args: string, ctx: any) => {
			s.commandCtx = ctx;
			return def.handler(args, ctx);
		},
	});
}

function ensureListener(pi: PiLike, s: SessionState): void {
	// 通道 A：事件捕获 ctx（session_start 主源 + agent_start /reload 防御）
	// —— pi-scheduler index.ts:206/247 与 pi-feishu extension.ts:68-72 同款双事件模式
	pi.on("session_start", (_e, ctx) => { s.eventCtx = ctx; });
	pi.on("agent_start", (_e, ctx) => { s.eventCtx = ctx; });

	// ② EventBus 远程命令分发（每 factory 一个 listener，匹配自己名下的命令）
	pi.events.on(REMOTE_CMD_CHANNEL, async (data: unknown) => {
		const d = data as { command?: string; args?: string; dispatchId?: string };
		if (!d?.command) return;
		const def = s.commands.get(d.command);
		if (!def || def.remote === false) return; // 非本 factory 的命令：静默让行

		const ctx = s.commandCtx ?? s.eventCtx;
		const t0 = Date.now();
		const emitResult = (r: object) =>
			pi.events.emit(REMOTE_RESULT_CHANNEL, {
				dispatchId: d.dispatchId, command: d.command, ...r,
				durationMs: Date.now() - t0,
			});
		if (!ctx) {
			emitResult({ ok: false, error: "会话上下文未就绪（ctx 未捕获）" });
			return;
		}
		try {
			await def.handler(d.args ?? "", ctx); // 本扩展实例闭包 + 捕获 ctx，无双实例问题
			emitResult({ ok: true });
		} catch (err) {
			emitResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	});
}

/** 诊断 API：列出当前进程注册过的远程能力命令（条目可能随 session 切换过期，以回执为准） */
export function getRemoteCapableCommands(): string[] {
	return [...getRegistry().keys()];
}
```

**关键设计点**：
1. `handler` 闭包与 `pi` 都是**本扩展 factory 的实例**——监听器在本 factory 内，天然规避双实例（记忆 `fork-dual-module-instance` 同源结论的正向利用）。
2. listener 随 `runtime.invalidate` 自动退订（`loader.js:169-177` `trackEventBusSubscription`）；session 切换后 factory 重跑 → 重新注册 → 新 listener + 新 ctx 捕获，**自愈**。
3. `emitResult` 的 try/catch 兜住 stale ctx（抛错 → 失败回执，不静默）。
4. 与 pi-usage-stats `wrapCommand`（lib/wrap-command.ts:33-50）的区别：wrapCommand 只包本地统计且**参数顺序有 bug**（见 §9 风险 3）；本包装器签名与 SDK 对齐 `(args, ctx)`。

### 3.2 各扩展侧：机械替换

```ts
// 替换前（pi-journal/index.ts:104）
pi.registerCommand('journal', { description, handler });
// 替换后（1 行改动 + 文件头 1 行 import）
registerRemoteCommand(pi, 'journal', { description, handler });
```

签名完全兼容：参数只多前置 `pi`，`def` 形状不变，handler 本体零改动。

---

## 4. 逐包替换成本表

| 包 | 命令 | 调用点（文件:行） | shared-utils 依赖 | 改动量 | 备注 |
|----|------|-------------------|-------------------|--------|------|
| pi-journal | journal | index.ts:104 | ✅ ^1.0.0 | 1 行 + import | ctx 全兼容 |
| pi-context-manager | record | commands.ts:9 | ✅ ^1.1.1 | 1 行 + import（5 处共用） | |
| | context-clean | commands.ts:36 | | 1 行 | |
| | distill-config | commands.ts:85 | | 1 行 | |
| | aging-config | commands.ts:167 | | 1 行 | |
| | processor-config | commands.ts:203 | | 1 行 | |
| | context | context.ts:28 | | **不接入** | TUI 交互面板，远程无意义（§9 风险 2） |
| pi-scheduler | loop | index.ts:40 | ❌ **需新增** | 1 行 + import + package.json | 闭包 engine 天然可达（listener 在同 factory） |
| | remind | index.ts:68 | | 1 行 | |
| | tasks | index.ts:89 | | 1 行（可选 `remote` 标注） | 无参打开 TUI 面板；cancel 子命令远程有效 |
| pi-smart-compact | smart-compact | index.ts:27 | ✅ ^1.0.0 | 1 行 + import | `ctx.compact` 在 ExtensionContext 上 ✅ |
| | smart-compact-config | index.ts:42 | | 1 行 | handler 内部本就是 settings 直写 |
| pi-feishu | feishu-follow | extension.ts:69 | ✅ ^1.0.0 | 1 行 + import | 自举：远程控制自身 follow 状态 |
| | feishu-name | extension.ts:89 | | 1 行 | |
| | feishu-gateway | extension.ts:106 | | 1 行 | |
| pi-usage-stats | usage | index.ts:106 | ❌ | 可选接入 | wrap-command.ts 是休眠代码（仅测试引用） |

**汇总**：14 处机械替换 + 5 个 import 行 + pi-scheduler 补依赖 + shared-utils 新增 1 文件（~120 行 + 测试）。四个已依赖 shared-utils 的包（journal/context-manager/smart-compact/feishu）升级版本号即可（`^1.0.0` → 需 ≥ 包装器版本）。

---

## 5. pi-feishu 侧改造与回执协议设计

### 5.1 事件契约（跨模块契约，双方共同遵守）

```ts
/** dispatch 载荷（pi-feishu emit；现状已有雏形 pending-dispatch.ts:107-112，新增 dispatchId/dispatchedAt 两字段） */
interface RemoteCommandDispatch {
	command: string;      // 命令名（不含 /）
	args: string;         // 原始参数串
	dispatchId: string;   // 回执关联 id —— 复用 pending.id（"pf-{ts}-{rand}"，gateway/remote-command.ts:157 生成）
	sessionId: string;    // 目标会话 id（诊断）
	senderOpenId: string; // 发送者（审计）
	dispatchedAt: number; // 派发时间戳（超时判定基准）
}

/** result 载荷（包装器 emit 回） */
interface RemoteCommandResult {
	dispatchId: string;   // 与 dispatch 关联
	command: string;
	ok: boolean;
	text?: string;       // v2 可选：handler 返回 string 时作为回执文本（如 journal 报告摘要）
	error?: string;      // 失败原因（截断 200 字符，同 errSummary 惯例）
	durationMs?: number; // 执行耗时
}
```

**为什么 EventBus emit 无返回值还能有回执**：EventBus 是 fire-and-forget（`event-bus.js:6-8` emit 同步返回 void，handler 异步不被 await）——回执只能走**反向频道**，由包装器主动 emit result。这与前置报告 B 方案结论一致，本方案把约定标准化进 shared-utils 常量。

### 5.2 pi-feishu 改动点（3 处，约 +60 行）

1. **`lib/pending-dispatch.ts` eventbus 分支**（现状 105-118 行）：emit 时带 `dispatchId: pending.id` + 登记 `inFlight: Map<dispatchId, {name, args, display, at}>`；删除「是否有监听者无法同步得知，回执写已派发」的即时回执（改为回执统一由 result/超时驱动）。ctx-direct 分支保留不动。
2. **`lib/extension.ts` 新增 result 监听**（与现有 `pi.events.on("rpiv:ask-user:prompt")` 同层，extension.ts:127-129 先例）：
	```ts
	pi.events.on(REMOTE_RESULT_CHANNEL, (data) => {
		const r = data as RemoteCommandResult;
		const flight = inFlight.take(r.dispatchId);
		if (!flight) return; // 非本会话派发或已超时结案
		reply(r.ok
			? `✅ 已执行 ${flight.display}${r.durationMs ? `（${r.durationMs}ms）` : ""}${r.text ? `\n${r.text}` : ""}`
			: `❌ 执行 ${flight.display} 失败: ${r.error}`);
	});
	```
3. **超时扫描**（挂在现有 pending 轮询循环内，session-follow.ts:104-112 的 pollTimer）：每次 tick 检查 `inFlight` 中 `at > 10s` 的项 → 结案并回执中性文案：
	`⏳ ${display} 已派发，但未收到执行回执（目标扩展可能未接入远程能力，或执行超时）`
	超时可后续在白名单条目加 `timeoutMs` 字段配置（journal 采集可能超过 10s，见 §9 风险 6）。

**回执链全貌（两级确认）**：网关「已转交 {会话名} 执行 /xxx」（gateway/remote-command.ts:156-166，写 pending 时即时回）→ 会话侧「✅ 已执行 / ❌ 失败 / ⏳ 未回执」（本节新增，经 outbox 由网关发出）。

### 5.3 特例路径取舍（Q4）

| 路径 | 现状 | 建议 | 理由 |
|------|------|------|------|
| ctx-direct（`/compact`） | ✅ 已实装（pending-dispatch.ts:121-158） | **保留** | compact 是**内置命令**，无扩展 handler，永远不会有包装器；ctx.compact() 是唯一等价路径 |
| import-直调 journal | 未实装（前置报告 C 方案建议） | **废弃，不实装** | 包装器路径完全覆盖（handler 内部本就调 `generateReport` + `pi.appendEntry`，同实例零改造） |
| 直写 settings（smart-compact-config） | 未实装（同上） | **废弃，不实装** | 包装器路径覆盖：handler 内部本就是 `setSmartCompactConfig`（settings 直写） |
| EventBus emit「已派发」 | ✅ 现状主路径 | **升级为回执协议** | 即本文 §5.2 |
| dispatch 表驱动（C 方案预留 P8 退场开关） | 设计预留 | 继续保留形态 | 未来上游 `pi.executeCommand()` PR 落地后，pi-feishu 仅替换 emit 一处；包装器整体退场无沉没成本 |

**统一性 vs 特例优化的权衡结论**：统一后 pi-feishu 只剩「ctx-direct（内置命令）+ eventbus（扩展命令）」两条语义清晰的路径，且选择依据是**命令归属**（内置 vs 扩展）而非逐命令优化——白名单 `exec` 字段继续承担这个标注（config.ts:21-30）。

---

## 6. 兜底语义：未接入包装器的命令（Q5）

| 场景 | 行为 | 依据 |
|------|------|------|
| 白名单外命令 | 网关拒（cmd_rejected）+ 会话侧再拒（双闸） | gateway/remote-command.ts:80-81 + pending-dispatch.ts:96-104，不变 |
| 白名单内 + 目标扩展未接包装器（如旧版本包） | emit 后**无监听者响应**（EventEmitter 无监听 emit 静默，event-bus.js:6-8）→ 10s 超时 → 「⏳ 已派发，但未收到执行回执（目标扩展可能未接入远程能力）」 | §5.2 超时扫描 |
| 白名单内 + 接入但 ctx 未捕获 | 立即失败回执「会话上下文未就绪」 | 包装器 §3.1 emitResult | 
| 接入但 handler 执行抛错（含 stale ctx） | 失败回执 + 错误摘要 | 包装器 try/catch |
| 命令名在 SDK 注册表有同名后缀形式（`name:2`） | 不受影响——远程匹配按裸名，各 factory listener 只认自己注册的名字 | runner.js:402-430 |

**向后兼容**：各包未升级期间，行为等同现状「已派发」（超时文案中性，不误报失败）——pi-feishu 可**先行发版**，无需等待各包接入。

---

## 7. 安全分层确认（Q6）

**分层成立：包装器注册（能力）≠ 白名单放行（授权）。**

- 能力层：包装器让命令**可被远程执行**（挂 listener）
- 授权层：白名单（`feishu.remoteCommands`，config.ts:33-43）决定命令**被允许远程执行**——默认拒绝，替换式配置
- 双闸不变：网关侧（resolveRemoteBranch 查白名单，gateway/remote-command.ts:63-80）+ 会话侧（executeRemoteCommand 再验，pending-dispatch.ts:96-104）
- 新增命令流程：扩展侧替换注册（能力）→ 用户在 settings.json 白名单加名字（授权）→ 零代码生效

**信任域说明**：EventBus 是进程内通道，同 session 所有扩展共享（loader.js:432）。理论上任何扩展都能 emit 伪造 dispatch——但同进程扩展本就互信（可 require 彼此、可读文件），风险不变式成立；回执频道同理。`senderOpenId/sessionId` 字段仅作审计，不作为鉴权依据。

---

## 8. 数据流脊柱与调用链（交叉验证）

### 8.1 远程命令全链路（改造后）

```
飞书群消息 "@bot /journal today"
  → 网关 WS（lib/gateway/ws-keeper.ts）→ 路由 resolveRemoteBranch（gateway/remote-command.ts:63-114）
     [白名单闸门 ① + 目标会话解析]
  → writePending(targetSessionId, {kind:"remote-command", id, remoteName, remoteArgs, ...})
     [gateway/remote-command.ts:150-166；网关即时回执「已转交」]
  → 目标会话 pi-feishu pollTimer（~2s，session-follow.ts:104-112）
  → consumePending → dispatchPending → executeRemoteCommand（pending-dispatch.ts:59-118）
     [白名单闸门 ② + dispatchId 登记 inFlight]
  → pi.events.emit("pi-events:remote-command", dispatch)   ←— EventBus（session 单例）
  → pi-journal factory 内包装器 listener（闭包 handler + 捕获 ctx）
  → generateReport(timeRange) → pi.appendEntry('assistant', report)   [报告进会话文件]
  → pi.events.emit("pi-events:remote-command-result", {dispatchId, ok:true, durationMs})
  → pi-feishu result 监听（extension.ts）→ inFlight.take(dispatchId)
  → appendOutbox(sessionId, {kind:"reply", text:"✅ 已执行 /journal today（…ms）"})
  → 网关 outbox-drainer → 飞书群
```

**权威边界**：命令执行状态的单一真相源在**目标扩展的 factory 闭包**（engine/recording/forceRun 等状态不经文件、不经跨包 import）；回执关联的真相源是 `dispatchId`（pending.id，网关生成、会话侧透传、包装器回带）。

### 8.2 影响面量化（包装器引入后）

- 直接修改：shared-utils +1 文件；4 包各 1-6 处替换；pi-feishu 3 处（§5.2）
- 依赖 shared-utils 新版本的包：journal / context-manager / smart-compact / feishu（升版本）+ scheduler（新增）
- 不受影响：pi-roadmap / pi-memory / pi-session-analyzer / pi-shepherd 等未列命令的包；SDK 零改动；网关进程零改动（网关只写 pending 不感知执行方式）

---

## 9. 风险清单

| # | 风险 | 等级 | 缓解 |
|---|------|------|------|
| 1 | **ctx 类型降级**：远程路径传 ExtensionContext 而非 ExtensionCommandContext，未来命令若用 waitForIdle/newSession 等会 undefined | 🟡 中 | 当前 16 命令全表审计无使用（§2.1）；包装器 try/catch 捕获后失败回执暴露；文档注明「远程 ctx 不含会话控制成员，需要则命令内自行防御」 |
| 2 | **TUI 面板命令远程无意义**：/tasks 无参 openTasksPanel、/context 面板在远程场景打开交互 UI（或 cachedUi null 异常） | 🟡 中 | /context 不接入；/tasks 接入但文档建议远程用 `/tasks cancel <id>`；v2 可加 `remote:false`/`remote:"args-only"` 选项 |
| 3 | **pi-usage-stats wrapCommand 参数顺序 bug**：handler 签名 `(ctx, args)` 与 SDK `(args, ctx)` 相反（lib/wrap-command.ts:24,44；测试 mock 同序未暴露，wrap-command.test.ts:42）| 🟢 低 | 休眠代码（无业务包引用）。若统一则修复对齐，或废弃 wrapCommand 改用统一包装器 |
| 4 | **shared-utils 版本矩阵**：已发布旧版包不带包装器；多版本嵌套共存时各自 listener 挂同一 bus（正确），但注册表 Symbol.for 共享、能力发现可能看到旧条目 | 🟢 低 | 渐进接入 + 超时降级兼容（§6）；注册表仅诊断，执行以回执为准 |
| 5 | **EventBus 无鉴权**：同 session 任意扩展可伪造 dispatch/result | 🟢 低 | 进程内信任域不变式（§7）；dispatchId 由网关生成，伪造 result 需猜测 id（非安全边界，仅降低误触） |
| 6 | **长命令超时误判**：journal 采集可能 >10s，超时回执后 result 又到 | 🟡 中 | 超时结案后 result 到达时 inFlight.take 返回 null 静默丢弃（不二次回执）；超时可配置（白名单条目 timeoutMs）；文案中性（「未收到回执」非「失败」） |
| 7 | **扩展重载窗口**：/reload 后 factory 重跑前，旧 listener 已退订（loader.js:169-177）新 listener 未挂——此窗口 dispatch 无人响应 → 超时降级 | 🟢 低 | 窗口极短（重载完成即恢复）；行为收敛到超时语义 |
| 8 | **白名单配置漂移**：网关与会话侧读同一 settings 但时序不同 | 🟢 低 | 现有双闸已覆盖（pending-dispatch.ts:96-104 会话侧再验），不变 |
| 9 | **回执文本能力缺口**：journal 报告只进会话（appendEntry），群里只有「✅ 已执行」 | 🟢 低 | v2：handler 返回 string → 包装器作为 text 回执（RemoteCommandResult.text 已预留） |

---

## 10. 实施顺序建议

1. **shared-utils**：新增 `src/remote-command.ts` + 测试（vitest，mock PiLike 验证：双通道 ctx 捕获 / dispatchId 回执 / 同名让行 / remote:false / 超时由调用方测）；发版 1.2.0
2. **pi-feishu**（可先行，与 1 无序依赖）：dispatchId + inFlight + result 监听 + 超时扫描（§5.2）；未接入包自动走超时降级，行为兼容
3. **各扩展渐进**（任意节奏）：journal → context-manager（5 命令）→ smart-compact → scheduler（补依赖）→ feishu 自身 3 命令；每包 1 行/命令 + import + 发版
4. **白名单配置**：用户在 settings.json `feishu.remoteCommands` 按需放行（默认表现有的 8 条不变）
5. **可选收尾**：修复或废弃 pi-usage-stats wrapCommand；上游 P8（pi.executeCommand PR）落地后包装器整体退场

---

## 11. 关键文件清单

**SDK 侧（机制依据）**
- `_codegraph_links/dist/core/extensions/types.d.ts:846,851-857,903` — ExtensionHandler(ctx 第二参)/RegisteredCommand/registerCommand 签名
- `_codegraph_links/dist/core/extensions/types.d.ts:208-290` — ExtensionContext 与 ExtensionCommandContext 差集（7 个会话控制成员）
- `_codegraph_links/dist/core/extensions/runner.js:402-443,462-538,566-598` — 同名后缀语义/createContext 动态 getter/createCommandContext
- `_codegraph_links/dist/core/extensions/loader.js:146-177,223-230,331-343,358-360,432` — invalidate 退订/registerCommand 实现/events 绑定/jiti moduleCache:false/bus 单例
- `_codegraph_links/dist/core/event-bus.js:1-27` — fire-and-forget + safeHandler
- `_codegraph_links/dist/core/agent-session.js:924-947` — _tryExecuteExtensionCommand（本地执行 ctx 构造）

**包装器落点**
- `pi-shared-utils/src/remote-command.ts`（新建，~120 行）— 包装器 + 频道常量 + 诊断 API
- `pi-shared-utils/package.json:10-13` — exports 通配已支持子路径

**替换目标（14 处调用点）**
- `pi-journal/index.ts:104` — journal
- `pi-context-manager/commands.ts:9,36,85,167,203` — record/context-clean/distill-config/aging-config/processor-config
- `pi-scheduler/index.ts:40,68,89` — loop/remind/tasks（package.json 需补 shared-utils）
- `pi-smart-compact/index.ts:27,42` — smart-compact/smart-compact-config
- `pi-feishu/lib/extension.ts:69,89,106` — feishu-follow/feishu-name/feishu-gateway

**pi-feishu 改造点**
- `pi-feishu/lib/pending-dispatch.ts:105-118` — eventbus 分支加 dispatchId/inFlight
- `pi-feishu/lib/extension.ts:127-129 旁` — 新增 result 监听
- `pi-feishu/lib/session-follow.ts:104-112` — pollTimer 挂超时扫描
- `pi-feishu/lib/gateway/remote-command.ts:150-166` — pending.id 生成处（dispatchId 源头，零改动）
- `pi-feishu/lib/config.ts:21-43` — 白名单与 exec 标注（保留）

**先例参考**
- `pi-feishu/lib/extension.ts:66-72` — trackCtx 事件捕获 ctx 先例
- `pi-scheduler/index.ts:24,206-207,246-247` — cachedUi 捕获 + /reload 防御双事件先例
- `pi-feishu/lib/ask-user-api.ts:4-6` — globalThis symbol 槽位跨实例一致性先例
- `pi-usage-stats/lib/wrap-command.ts` — 包装器形态先例（含参数顺序 bug）
- `pi-feishu/lib/outbox.ts` — 回执出站通道（appendOutbox/expectAck）
