# 调研报告：EventBus 远程命令监听的公共组件化方案（不改/少改各扩展包）

> 前置文档：`docs/research-remote-command-paths.md`（P1-P10 全景路径调研，SDK 0.84.1）
> 本文聚焦其遗留问题：**EventBus 派发路径（design D1 路径 2）的公共组件化**——6 个命令分布 4 个包，逐包加 `pi.events.on("pi-events:remote-command")` 监听器侵入性大，能否抽公共组件让各包零改/少改。
> 调研对象：`_codegraph_links/dist`（pi SDK 0.84.1 编译产物）、pi-feishu / pi-journal / pi-context-manager / pi-scheduler / pi-smart-compact / pi-shared-utils 源码。
> 角色约束：只读调研，未修改任何代码。所有结论附文件路径+行号。

---

## 0. 结论速览

| # | 调研问题 | 判定 | 一句话 |
|---|---------|------|--------|
| Q1 | 命令注册表 API：能否枚举命令+handler 直接调用 | ⚠️ 半 | `pi.getCommands()` 可枚举命令**名**（不含 handler）——`SlashCommandInfo` 是有意投影，handler 被剥离；ExtensionAPI 无 `executeCommand` |
| Q2 | EventBus 跨扩展互通 | ✅ | 全部扩展共享同一 bus 实例（`loadExtensionsInternal` 单例传入），`emit`/`on` 签名简单，handler 有错误保护，订阅随扩展失效自动清理 |
| Q3 | 命令 handler 可调用性 | ⚠️ | 签名 `(args: string, ctx: ExtensionCommandContext) => Promise<void>`，内部执行路径存在（`_tryExecuteExtensionCommand`）但 runner 不暴露给扩展——程序化调用无官方通道 |
| Q4 | 工具代跑（P3）兜底 | ⚠️ | 6 命令中 3 个有工具版；`/record`、`/smart-compact-config`、`/feishu-follow` 无工具但有**更优替代**（配置直写/包内直调） |
| Q5 | 公共组件形态 | ✅ | 推荐 **C 方案：pi-feishu 内置 dispatcher（其他包 0 行先行）**，B 方案（共享 listener 库，1~3 行/包）补齐剩余命令 |

**推荐排序：C（pi-feishu 内置统一 dispatcher，杂收配置直写）→ B（共享 listener 库，一行接入）→ A（逐包监听，现状设计）→ P8（上游 `pi.executeCommand()` PR，长期正解）**

---

## 1. SDK 证据链（Q1/Q2/Q3 源码查证）

### Q1. 命令注册表：能枚举名字，拿不到 handler — ⚠️ 半可行

**ExtensionAPI 上确实有命令枚举 API**：

- `getCommands(): SlashCommandInfo[]` — `_codegraph_links/dist/core/extensions/types.d.ts:952`（注释原文："Get available slash commands in the current session."）
- `SlashCommandInfo` 定义 — `_codegraph_links/dist/core/slash-commands.d.ts:3-9`：

```ts
export interface SlashCommandInfo {
    name: string;
    description?: string;
    source: SlashCommandSource;  // "extension" | "prompt" | "skill"
    sourceInfo: SourceInfo;
}
```

**handler 被有意剥离**——`getCommands()` 的实现在 `agent-session.js:1824-1843`（`_bindExtensionCore` 内）：

```js
const getCommands = () => {
    const extensionCommands = runner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        description: command.description,
        source: "extension",
        sourceInfo: command.sourceInfo,
    }));   // ← 投影：ResolvedCommand → SlashCommandInfo，handler 字段被丢弃
    ...
};
```

含 handler 的 `RegisteredCommand`（`types.d.ts:851-857`）与 `runner.getCommand(name)`（`runner.js:447-450`，返回含 handler 的 `ResolvedCommand`）都是 **ExtensionRunner 内部成员，不在 ExtensionAPI 暴露面**。扩展无法拿到 runner 实例。

**结论：`pi.getCommands()` 可用于白名单校验/命令发现（`sourceInfo` 还能定位到扩展文件），但不能直接调 handler。**

### Q2. EventBus 跨扩展互通 — ✅ 完全可行

- 定义 — `_codegraph_links/dist/core/event-bus.d.ts:1-7`：

```ts
export interface EventBus {
    emit(channel: string, data: unknown): void;                    // 同步、无返回值（fire-and-forget）
    on(channel: string, handler: (data: unknown) => void): () => void;  // 返回取消订阅函数
}
```

- 实现 — `event-bus.js:1-27`：基于 Node `EventEmitter`；`on` 包装 safeHandler（async + try/catch，handler 抛错只 console.error，不影响 emit 方和其他监听者）；返回 `off` 取消函数。
- **单例共享**：`loader.js:432`（`loadExtensionsInternal`）`resolvedEventBus = eventBus ?? createEventBus()` —— 同一会话所有扩展工厂收到**同一个 bus 实例**。pi-journal 的 `pi.events.on` 能收到 pi-feishu 的 `emit`，反之亦然。✅ 跨扩展互通。
- **扩展 API 绑定**：`loader.js:331-343` —— `pi.events.emit` / `pi.events.on` 都先 `runtime.assertActive()`；`on` 的取消函数经 `trackEventBusSubscription` 包装，**扩展失效（session 替换/reload）时自动退订**（`loader.js:169-177` invalidate 遍历 unsubscribers）。
- **emit 无回执**：返回 void，监听者是否存在、执行成败、结果如何均不可知——pi-feishu 现状注释「是否有监听者无法同步得知，回执写『已派发』」（`pending-dispatch.ts:100-107`）即此限制。异步结果回执只能由监听方主动写 outbox/文件。

**风险点**：`assertActive()`——若 pi-feishu 持有旧 `pi` 引用在 session 切换后 emit，会抛 "stale" 错误（`loader.js:146-149`）。现架构 pending 轮询在事件循环内持活跃 pi，风险可控，但 dispatcher 设计需注意**不要缓存 pi 跨会话**。

### Q3. 命令 handler 的可调用性 — ⚠️ 有内部通道，无官方通道

- **handler 签名** — `types.d.ts:851-857`：

```ts
export interface RegisteredCommand {
    name: string;
    sourceInfo: SourceInfo;
    description?: string;
    getArgumentCompletions?: (argumentPrefix: string) => ...;
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}
```

- **用户敲 `/cmd` 的执行路径**（`agent-session.js:924-947` `_tryExecuteExtensionCommand`）：

```js
const command = this._extensionRunner.getCommand(commandName);   // 含 handler
if (!command) return false;
const ctx = this._extensionRunner.createCommandContext();        // 构造 ExtensionCommandContext
await command.handler(args, ctx);
```

调用本身安全（`createCommandContext` 的 getter 均内置 `assertActive` 守卫，`runner.js:566-598`），**但 `_extensionRunner` 是 AgentSession 私有成员，ExtensionAPI 无任何方法触达**。前置报告 P8（上游 `pi.executeCommand()` PR）正是为此——内部机制已就绪，暴露成本 <50 行。

- **程序化输入的官方通道全部不触发命令 handler**（复核确认）：
  - `pi.sendUserMessage` → `prompt(text, {expandPromptTemplates: false})`（`agent-session.js:1128-1134`，注释原文 "skip command handling"）❌
  - `pi.sendMessage`（custom message）→ 不进 prompt() 管线 ❌
  - `steer()/followUp()` → `_throwIfExtensionCommand` 显式抛错（`agent-session.js:1048-1055`，报错文案明示 "Use prompt() or execute the command when not streaming"——而 prompt() 不暴露给扩展）❌
  - `ExtensionUIContext`（`types.d.ts:68-192` 全表）无 submit/pressEnter ❌

### 对 Q1 最理想路径的最终判定

「枚举命令名+handler → dispatch 直接调 handler」在**当前 SDK 版本不可行**（handler 不可触达）。但 `pi.getCommands()` 仍有实用价值：**运行时校验白名单命令是否真实存在 + 提取 description/sourceInfo 做远程命令列表同步**（比静态白名单更可靠的发现机制）。

---

## 2. 6 命令 × 4 包的实现形态（Q4/Q5 应用侧证据）

### 2.1 命令可达性矩阵

| 命令 | 所在包 | 核心逻辑位置 | 状态存储 | ctx 依赖 | 工具版 | 包外直调可行性 |
|------|--------|--------------|---------|---------|--------|----------------|
| /journal | pi-journal | `generateReport(timeRange)`，**已导出 `doJournalReport`**（index.ts:176） | 无状态 | 仅 `ui.notify` 提示；输出走 `pi.appendEntry` | ✅ `journal` 工具（同函数） | ✅ 动态 import 纯函数 |
| /record | pi-context-manager | `setRecording(bool)`（recording.ts:14-17） | **模块内存变量**（`let recording`，不落盘） | 仅 `ui.notify` | ❌ | ❌ 双实例状态分裂 |
| /loop /remind /tasks | pi-scheduler | 闭包内 `engine.create/cancel/list`（index.ts:40-116） | **factory 闭包** | `ctx.cwd`（loop.md）+ `ui.notify` | ✅ `schedule` 工具（同一 engine 实例） | ❌ 闭包不可达 |
| /smart-compact-config | pi-smart-compact | `setSmartCompactConfig` = `patchSettingsSection("smartCompact", …)`（config.ts:22-26） | **settings.json**（每次读盘） | 仅 `ui.notify` | ❌ | ✅ shared-utils 直写，立即生效 |
| /smart-compact | pi-smart-compact | `forceRun=true` + `ctx.compact()`（index.ts:28-36） | forceRun 内存变量 | `ctx.compact` | — | ⚠️ 近似等价 ctx-direct `/compact` |
| /feishu-follow | pi-feishu 自身 | `follow.on(ctx)/off(ctx)`（session-follow.ts:74-147） | claim 文件 + 进程内 | CommandCtx | ❌ | ✅ 包内直调 |

### 2.2 关键证据

**① journal 纯函数已导出** — `pi-journal/index.ts:108-158, 176`：命令 handler 与 `journal` 工具共用 `generateReport`，且 `export { generateReport as doJournalReport }`。命令 handler 额外做的事只有：`ctx.ui.notify` 提示（可省/可换 outbox 回执）+ `pi.appendEntry('assistant', report)` 注入会话（dispatcher 可用自己的 pi 调用，语义不变）。

**② record 的状态是内存变量** — `pi-context-manager/recording.ts:8-17`：`let recording = false` 模块级变量，不持久化（重启即复位）。pi-feishu 若动态 import 此模块且解析到**不同文件副本**，操作的是另一个实例的变量——录制开关行为分裂（记忆 `fork-dual-module-instance` 同源问题）。

**③ smart-compact-config 的状态在共享文件** — `pi-smart-compact/config.ts:17-26` 用 shared-utils 的 `getSettingsSection`/`patchSettingsSection` 读写 settings.json 的 `smartCompact` section；且 `session_before_compact` handler **每次压缩前都重新读盘**（index.ts:61 `const config = getSmartCompactConfig()`；shared-utils `settings.ts:36-44` 确认 `getSettingsSection` 每次调 `readFull()`）——**外部直写配置立即生效，零协调成本**。pi-feishu 已依赖 `@pi-atelier/shared-utils ^1.0.0`（package.json:9-12），无新依赖。

**④ /smart-compact 可归约为 /compact** — pi-smart-compact 在 `session_before_compact` 事件里自动接管（enabled 时），因此远程 `/smart-compact` ≈ `ctx-direct /compact`（compact 触发事件 → 接管链路自然走通）。差异仅剩 disabled 时的 forceRun 一次性强制（远程场景意义低）。

**⑤ scheduler engine 不可达** — `pi-scheduler/index.ts` engine 在 factory 闭包内创建（index.ts:30-33 `createUpdateUI(() => cachedUi, () => engine)`），无模块级导出。命令与工具共用同一 engine 实例（AI 代跑等价性好），但包外无法触达。

### 2.3 跨包 import 的既有先例（C 方案技术基础）

**pi-feishu 已在生产使用跨包动态 import** — `lib/ask-user-api.ts`（依赖 `@pi-atelier/rpiv-ask-user ^3.0.0`）：

- **动态 `import(pkg)`，包名经变量传入**（tsc 不静态拉入目标包 .ts 源码，规避 peer 型版本不一致）
- **容错降级**：依赖缺失/导出不完整 → 返回 null 不抛错
- **双实例一致性由目标包的 globalThis symbol 槽位保证**（rpiv-ask-user v3 设计注释原文："跨实例一致性由包内共享同一 symbol 槽位保证……天然规避 first-loader-wins"）

该模式可直接复用于 journal：`import("pi-journal")` → `doJournalReport`（无状态纯函数，双实例无害）。

**EventBus 生产先例** — pi-feishu 已监听 `rpiv:ask-user:prompt` 频道（extension.ts:127-129 `pi.events.on(...)`），rpiv-ask-user 的 emit → pi-feishu 的 on 跨包工作正常。**「目标扩展监听 EventBus 频道」机制已被生产验证**，A/B 方案无机制风险。

### 2.4 Q4 判定：工具代跑（P3）兜底可行性 — ⚠️ 部分可用

| 命令 | 工具代跑 | 说明 |
|------|---------|------|
| /journal | ✅ `journal` 工具 | 参数完全对应（timeRange）；结果由 AI 转述而非 appendEntry 原文 |
| /loop /remind /tasks | ✅ `schedule` 工具 | create/list/cancel 覆盖三命令核心；**同一 engine 实例**，与命令等价 |
| /record | ❌ | 无工具版；`payload_analyze` 只读分析不控开关 |
| /smart-compact-config | ❌ | 无工具版（但有更优的配置直写路径，不需要 AI） |
| /feishu-follow | ❌ | 无工具版（包内直调即可，不需要 AI） |

P3 固有限制（前置报告）：非确定性、耗模型调用、延迟数秒、忙时 steer 语义——仅作兜底。**但 schedule/journal 工具的存在意味着 record 之外的命令都有确定性或半确定性替代**。

---

## 3. 公共组件形态评估（Q5）

### 方案 A：逐包 EventBus 监听（现状 design D1 路径 2 的完整落地）

各目标包在 factory 内加监听器（示意 ~10-20 行）：
```ts
pi.events.on("pi-events:remote-command", async (data) => {
    const { command, args } = data as { command: string; args: string };
    if (command !== "record") return;                    // 各包只认自己的命令
    const on = setRecording(!isRecording());             // 同实例内存操作 ✅
    pi.events.emit("pi-events:remote-command-result", { command, ok: true, text: `录制已${on ? "开启" : "关闭"}` });
});
```
- **侵入面**：4 包 × 10~20 行 + 4 次发版；回执约定需 4 处重复实现
- ✅ 状态操作天然安全（同实例）｜机制已生产验证
- ❌ 样板重复 4 处（违反抽象优先原则）；发版周期长；回执格式漂移风险

### 方案 B：共享 listener 库（pi-shared-utils 新增 remote-command.ts）

库提供标准接入 + 统一回执：
```ts
// pi-shared-utils/src/remote-command.ts（~60 行，零 SDK 依赖：EventBus 作结构类型参数）
export function registerRemoteCommandHandler(
    pi: { events: { on: Function; emit: Function } },
    handlers: Record<string, (args: string) => Promise<string>>,
): () => void   // 返回退订函数；内部监听 remote-command 频道，命中后执行并 emit 回执频道
```
```ts
// 各包 factory 内一行接入
registerRemoteCommandHandler(pi, {
    record: async () => { const on = setRecording(!isRecording()); return `录制已${on ? "开启" : "关闭"}`; },
});
```
- **侵入面**：pi-shared-utils +1 文件 + 发版；4 包 × 1~3 行 + 4 次发版（**包还是要改**，只是从样板降到一行）
- ✅ 样板归一、回执频道统一（`remote-command-result`）、未来新包接入成本低
- ❌ 仍需逐包发版；shared-utils 版本矩阵协调（各包 dependency 需 ≥ 新版本）
- **回执机制说明**：EventBus `emit` 同步发起、handler 异步执行且**不被 await**（event-bus.js:9-14），emit 方拿不到结果——回执只能走**反向频道**（handler 返回文本 → 库 emit result 频道 → pi-feishu 监听聚合写 outbox）。库的价值正在于把这个约定标准化。

### 方案 C：pi-feishu 内置 dispatcher 杂收（推荐主体）

pi-feishu 新增 `lib/remote-dispatch.ts`（~100-150 行），按命令特性分类处理，**其他包零改动**：

| 命令 | C 方案处理 | 依据 |
|------|-----------|------|
| feishu-follow | 包内直调 `follow.on(ctx)/off(ctx)`（ctx 用 `state.liveCtx()`，dispatcher 同包） | §2.1 |
| smart-compact-config | `patchSettingsSection("smartCompact", { enabled })` 直写 + outbox 回执 | §2.2③ |
| journal | 动态 `import("pi-journal")` → `doJournalReport(args)`（askUserApi 同款容错）→ 报告 appendEntry + outbox 摘要 | §2.2① |
| smart-compact | 路由到现有 ctx-direct compact | §2.2④ |
| record / loop / tasks | 维持 EventBus emit（「已派发」语义），目标包后续按 B 接入或等 P8 | §2.2②⑤ |
- **侵入面**：仅 pi-feishu 1 包改 3 个文件（pending-dispatch.ts 路由分支 + 新 dispatcher + config.ts 白名单 exec 标注扩展），**无外包发版依赖，立即可做**
- ✅ 6 命令中 4 个（journal/smart-compact-config/feishu-follow/smart-compact）+ 已有 compact 共 5 个真实执行
- ❌ record/loop/tasks 在目标包接入前无真实执行（回执只能写「已派发」）；dispatcher 内联少量目标包知识

### 方案 D：P8 上游 `pi.executeCommand()`（长期正解）

前置报告已论证（`_tryExecuteExtensionCommand` 内部机制就绪，暴露成本 <50 行）。落地后 dispatcher 全部命令一行替换为原生执行，A/B/C 全部退役。**C 方案应把「命令 → 处理器」做成表驱动**，为 P8 替换留好开关。

### 推荐排序与总侵入面对比

**推荐：C 先行 → B 补齐 → P8 收尾**

| 方案 | 改动文件数 | 改动行数 | 需发版的包 | 真实执行命令数 |
|------|-----------|---------|------------|---------------|
| A 纯逐包 | 4 包 4 文件 + pi-feishu 路由 | ~60-80 行 | 5 个 | 7/8（需 4 包全发版后） |
| B 纯共享库 | 4 包 4 文件 + shared-utils + pi-feishu 路由 | ~30 行 | 5 个 | 7/8（需 4 包全发版后） |
| **C+B 组合** | pi-feishu 3 文件（即时）+ shared-utils 1 文件 + 2 包 2 文件（可延后） | **pi-feishu ~150 行先行；后续 +~70 行** | **1 个（后续 +3 个）** | **5/8 即时；7/8 随 B 落地** |

C 部分零外包依赖可当天落地；B 部分把「必须改包」的范围从 4 包缩到 2 包（scheduler 一处注册覆盖 loop/remind/tasks 三命令），每包从 10-20 行降到 1-3 行。

---

## 4. 与既有 P1/P2/P3 设计的衔接

- **P1（ctx 直调）**：已覆盖 `/compact`；本调研发现 `/smart-compact` 可归并入 P1（§2.2④），P1 覆盖面 1 → 2。
- **P2（自有命令重构为可导出函数）**：C 方案是 P2 的**消费侧变体**——调研发现 6 命令中 2 个（journal/smart-compact-config）**无需重构**（函数已导出 / 状态已在共享文件），P2 的「每命令小重构」实际只需对 record/scheduler 做（而这正是 B 用 EventBus 规避的——不动状态位置，改走包内监听）。
- **P3（AI 工具代跑）**：维持兜底定位。C+B 落地后仅过渡期 record/loop/tasks 可能走 P3（schedule 工具代跑等价性好）。
- **P8**：C 的表驱动设计 + B 的频道约定都是 P8 落地后的可退场组件，无沉没成本。
- **回执链路**：B 库的 result 反向频道与 pi-feishu 现有 outbox 模式对接，dispatcher 监听聚合后写 outbox，与「ctx 直调完成 → outbox 回执」的既有链（pending-dispatch.ts）形态一致。

---

## 5. 实施注意（踩坑预防）

1. **不要缓存 `pi` 跨会话**：`pi.events.emit/on` 均先 `assertActive()`（loader.js:331-343），session 替换/reload 后旧引用抛 stale 错误（loader.js:146-177 invalidate 退订全部 EventBus 订阅）。dispatcher 必须始终用当前活跃 `pi`（pending 轮询现状已如此）。
2. **EventBus 订阅随扩展失效自动清理**：`trackEventBusSubscription` 包装（loader.js:177-188）——B 库在各包 factory 内注册即可，无需自行管理生命周期。
3. **journal 动态 import 的双实例无害性**：`doJournalReport` 是无状态纯函数，双副本只重复加载不分裂行为；但**不要**对 record/scheduler 尝试同样手法（内存状态/闭包 engine 会分裂，§2.2②⑤）。
4. **feishu-follow 直调的 ctx 适配**：`follow.on(ctx: CommandCtx)` 声明需要 CommandCtx，实施时确认 session-follow.ts:74-147 实际使用的 ctx 成员（大概率仅 `ui.notify`），用 `state.liveCtx()` 满足；若用到 CommandCtx 独有成员（waitForIdle/newSession 等）需兜底。
5. **白名单 exec 标注**：config.ts 的 `RemoteExecPath` 目前仅 `"ctx-direct" | "eventbus"`，C 方案建议在 dispatcher 内按命令名分流（不改配置面）；若要配置化需扩展枚举（如 `"internal"`）。

---

## 6. 关键文件清单

**SDK 侧（证据源）**
- `_codegraph_links/dist/core/extensions/types.d.ts:851-952` — RegisteredCommand（handler 签名）/ ExtensionAPI（getCommands:952、events）
- `_codegraph_links/dist/core/slash-commands.d.ts:3-9` — SlashCommandInfo（无 handler）
- `_codegraph_links/dist/core/agent-session.js:792-947` — prompt() 命令分支 + `_tryExecuteExtensionCommand`（getCommand→handler 内部路径）
- `_codegraph_links/dist/core/agent-session.js:1824-1843` — getCommands() 实现（handler 投影剥离处）
- `_codegraph_links/dist/core/agent-session.js:1048-1055, 1128-1134` — steer/followUp 抛错 + sendUserMessage expandPromptTemplates:false
- `_codegraph_links/dist/core/event-bus.d.ts` / `event-bus.js` — EventBus 签名与实现（safeHandler、无回执）
- `_codegraph_links/dist/core/extensions/loader.js:133-200, 331-343, 421-467` — runtime、events 绑定、bus 单例共享
- `_codegraph_links/dist/core/extensions/runner.js:447-466, 566-598` — getCommand/createCommandContext（内部通道）

**应用侧（改动候选）**
- `pi-feishu/lib/pending-dispatch.ts` — 现状 dispatch 双路径（executeRemoteCommand / execCtxDirect）
- `pi-feishu/lib/config.ts:21-30` — 默认远程命令白名单（7 eventbus + 1 ctx-direct）
- `pi-feishu/lib/extension.ts:69-87, 127-129` — feishu-follow 命令、EventBus 监听先例（rpiv:ask-user:prompt）
- `pi-feishu/lib/ask-user-api.ts` — 跨包动态 import 容错模式（C 方案 journal 复用此模式）
- `pi-feishu/lib/session-follow.ts:74-147` — follow.on/off 控制器（feishu-follow 直调目标）
- `pi-journal/index.ts:108-158, 176` — journal 命令/工具 + `doJournalReport` 导出
- `pi-context-manager/commands.ts:9-36` + `recording.ts:8-26` — /record 命令与内存状态
- `pi-scheduler/index.ts:40-116（命令）, 119-190（schedule 工具）` — 闭包 engine
- `pi-smart-compact/config.ts:17-26` + `index.ts:42-58, 61` — smartCompact section 读写 + 每次压缩重读配置
- `pi-shared-utils/src/settings.ts:36-44` — getSettingsSection（每次读盘）
- `pi-feishu/package.json:9-12` — 已依赖 shared-utils/rpiv-ask-user（跨包先例）
