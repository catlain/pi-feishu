# 调研报告：远程命令统一机制 — 上游 SDK 扩展 vs 零侵入方案 vs TUI 增强包先例（第四轮）

> 前置文档：`docs/research-remote-command-paths.md`（P1-P10）、`docs/research-remote-command-listener.md`（A/B/C 方案）、`docs/research-unified-remote-command.md`（第三轮包装器方案，**其「每命令 1 行替换」前提已被本轮用户要求否决**）。
> 本轮新约束：① 上游 SDK 扩展做成**泛用能力**才考虑；② 其余方案**零侵入**——不动其他包和命令源码，连 1 行替换都不要；③ 重点研究 TUI 优化类包（tool-display / context 面板 / smart-compact）的「跨扩展增强」模式作参照。
> 调研对象：SDK 0.84.1（`_codegraph_links/dist`，与全局 npm `@earendil-works/pi-coding-agent` 0.84.1 同源，`package.json:3` 已核对）、SDK 0.78.0（`extensions/subagent/node_modules` 对照）、pi-tool-display 0.5.0（`~/.pi/agent/npm/node_modules/pi-tool-display`）、pi-smart-compact、pi-context-manager、pi-usage-stats、pi-feishu、mcp-lite。
> 角色约束：只读调研，未修改任何代码。所有结论附文件路径+行号。

---

## ⚠️ 版本警告（必读）

- 本报告证据基座为 **SDK 0.84.1**（pi.cmd → AppData npm 0.84.1，`pi.cmd` 末行指向该安装；系统提示文档路径同源）。
- shepherd 规则曾提示「当前会话运行 0.99.0」——**与本机可验证证据矛盾**（全局唯一 pi 入口指向 0.84.1，`~/.pi` 下未发现其他 pi-coding-agent 安装）。若后续确认实际运行版本 >0.84.1，涉及 `getAllTools`/事件枚举的结论需按新源码复核（0.84→0.99 间上游持续迭代远程能力，见 §A.4）。
- 无网络访问工具，GitHub issues/PR 接受度基于本地 CHANGELOG + 官方文档推断，**标注为推断**。

---

## 0. 结论速览

| # | 问题 | 判定 | 一句话 |
|---|------|------|--------|
| A1 | SDK 层加 `executeCommand(name, args)` 的能力范围 | ✅ | 内部机制就绪（`_tryExecuteExtensionCommand`），覆盖**全部扩展命令**、Promise 回执天然成立；**内置命令不覆盖**（TUI 层硬编码），但 compact/setModel 已有 ctx API 等价物 |
| A2 | 泛用性 | ✅ | pi-feishu / RPC server / 实验性 PiClient / pi-intercom / 扩展测试五类消费方；RPC prompt 已是官方接受的「程序化执行扩展命令」语义先例，executeCommand 是其细粒度收敛 |
| A3 | 上游接受度 | ⚠️ 推断 | CHANGELOG 无此计划；但 #7344 系列显示上游重投「远程控制」方向、#1720 显示响应扩展 API 需求的先例；PR 成本 <50 行——值得提，不能等 |
| B1 | 事件层拦截命令执行 | ❌ | 无 command_before/after 事件；`_tryExecuteExtensionCommand` 直调 handler 不 emit 任何事件；input 事件在命令解析之后（P9，勿重复验证） |
| B2 | 同名命令覆盖/劫持 | ❌ | 命令同名 → invocationName 加 `:2` 后缀**共存**（runner.js:410-430），`/name` 永远解析到先注册者——与工具层「后注册覆盖」语义**不对称** |
| B3 | monkey-patch 其他扩展的 registerCommand | ❌ | ExtensionAPI 对象 per-extension（loader.js:399-417），改自己的方法影响不了别人 |
| B4 | globalThis 槽位协商死结 | ❌ 死结成立 | 零侵入 = 目标扩展不改代码 = 永远不监听 EventBus/不调槽位 API。tool-display 的解法也是「自愿接入」（见 C.4），并非零侵入 |
| **B6** | **原型补丁捕获 AgentSession/ExtensionRunner 实例** | **⚠️ 可行（新发现）** | SDK 公开导出两个类（index.d.ts:3,8），runner.getCommand 返回**含 handler** 的命令（区别于 API 投影）——原型补丁捕获实例后可零侵入执行全部扩展命令，tool-display 的 UserMessageComponent 原型补丁是生产可用的同族先例 |
| C1 | tool-display 如何跨扩展增强 | ⚠️ 三层拆解 | 真正生效的只有「**同名 registerTool 覆盖内置工具**」（SDK 明确支持）；「getAllTools 扫描原地装饰」在 0.78/0.84 上**实际无效**（投影副本）；MCP 工具的美化渲染其实来自 **mcp-lite 自带 renderCall**（index.ts:54-55），不是 tool-display 装饰的 |
| C2 | smart-compact 接管 /compact 的机制 | ✅ 关键先例 | **事件接管**：监听 `session_before_compact`，返回 `{compaction: result}` 覆盖内置压缩结果，失败返回 `{}` 回退——SDK 官方设计的返回值覆盖 hook（index.ts:61-166） |
| C3 | /context 面板机制 | — | `ctx.ui.custom((tui,theme,kb,done)=>...)` 自有命令 TUI（context.ts:39），不跨扩展，不适用本任务 |

**总判定**：零侵入约束下，B 方向对「执行其他扩展的命令」在**公开 API 面**上无通用通道（死结成立，§B.5 论证）；生态内所谓「跨扩展增强」实际都依赖 SDK 提供的官方机制（工具覆盖语义 / 事件返回值覆盖 / 自愿协议），命令恰恰三项都没有——**但本轮新发现了原型补丁通道（B.6，§B.6）**：SDK 公开导出 AgentSession/ExtensionRunner 类，捕获实例后可零侵入拿到含 handler 的命令并真上下文执行。可行组合 = **三层演进：dispatcher 杂收（立即）+ B.6 原型补丁通道（短期主线）+ A 方向上游 PR（长期正解）**，推荐矩阵见 §5。

---

## A. 上游 SDK 扩展方向：`pi.commands` / `executeCommand` 泛用能力评估

### A.1 能力范围（它能实现什么）

**核心通道已存在，只差暴露**。扩展命令的执行路径（第一轮 P8 + 本轮复核）：

```
_tryExecuteExtensionCommand(text)                    // agent-session.js:924-947
  → 解析 "/name args"
  → this._extensionRunner.getCommand(commandName)    // runner.js:441-443，按 invocationName 匹配
  → this._extensionRunner.createCommandContext()     // 构造 ExtensionCommandContext
  → await command.handler(args, ctx)
```

在 ExtensionAPI 暴露 `executeCommand(text | {name, args})` 等价方法：

| 能力 | 评估 | 依据 |
|------|------|------|
| 执行**全部扩展命令** | ✅ | runner 持有所有 extension.commands（`getAllRegisteredTools`/`getRegisteredCommands` 同构）；handler + ctx 供给链完整 |
| **回执** | ✅ 优于 EventBus 反向频道 | `command.handler` 返回 `Promise<void>`，await 即得完成信号；抛错自然传播——第三轮方案要靠 result 频道 + 超时模拟的东西，这里是一个原生 Promise |
| ctx 正确性 | ✅ 优于事件捕获 | `createCommandContext()` 构造的是**真正的 ExtensionCommandContext**（含 waitForIdle/newSession 等 7 个命令专属成员）——第三轮风险 1（ctx 类型降级）直接消失 |
| 覆盖**内置命令**（/compact /model 等） | ❌ | 内置命令硬编码在 TUI 层（interactive-mode.js:2294-2478 的 onSubmit if 链），不进 extensionRunner——executeCommand 天然覆盖不了；但内置命令远程有意义的子集已有 ctx API 等价物（compact/setModel/setThinkingLevel/setActiveTools，第一轮 P1 清单），**不构成缺口** |
| 拿命令执行结果文本 | ⚠️ 部分 | handler 签名 `Promise<void>`，产物走 `pi.appendEntry`/notify 副作用；如需返回文本需扩展签名（如 handler 返回 string 时透传）——v2 语义，不阻塞 PR |

### A.2 与 RPC 的收敛对比（「是否同一个上游能力」）

RPC server 已有两套程序化命令执行（本轮复核）：

1. **`prompt` 命令**（rpc-mode.js:298-319）→ `session.prompt(msg, {source:"rpc"})` → 走**完整 prompt 管线**（input 事件 → skill/template 展开 → 命令解析）——官方文档明示扩展命令立即执行（docs/rpc.md）。这是「绕一大圈执行命令」的实现。
2. **独立命令** `compact`（rpc-mode.js:416-418）：`const result = await session.compact(command.customInstructions)` ——**直接调 AgentSession 方法并返回 result**。这是「细粒度原语 + 回执」的先例：RPC 的 compact 不是模拟按键，而是程序化 API 调用带结果返回。

**收敛判断**：`executeCommand` 是把 RPC prompt 已被官方接受的语义（"extension commands execute immediately"）提炼为细粒度原语——与 RPC 独立命令（compact/set_model）的设计哲学一致。上游若实现，RPC prompt 的命令分支、未来 PiClient 的 submit、pi-feishu 的远程派发可共享同一底层，**三处收敛为一个能力**。这是「泛用」的核心论据。

### A.3 泛用性（除了 pi-feishu 还有谁会用）

| 消费方 | 场景 | 现状卡点 |
|--------|------|---------|
| **pi-feishu** | 远程命令派发（本任务） | EventBus 无回执/目标扩展未接入 |
| **RPC server** | `prompt` 已可用，但绕全管线（input 事件、模板展开都会触发） | 语义过重；executeCommand 提供精确原语 |
| **PiClient/RemoteSession**（实验性） | submit → handle.prompt | 同 RPC，未来转正后受益 |
| **pi-intercom** | 跨会话协调（index.ts:876-901 custom message） | 与 pi-feishu 同卡点：注入的文本不执行命令 |
| **扩展开发/测试** | 无 TUI 环境下测试命令 handler | 目前只能手敲；executeCommand 后可脚本化回归 |

≥3 个真实消费方 + 官方语义先例 → **泛用性成立**。

### A.4 上游接受度（推断，无网络验证）

本地 CHANGELOG 证据（AppData npm 包 CHANGELOG.md）：

- **无 executeCommand 计划**：全量 grep 无 executeCommand/invokeCommand 条目（第一轮已验证，本轮引用）。
- **上游正重投「远程控制」方向**：0.84 系列 #7344/#7348/#7371/#7409/#7708（CHANGELOG.md:117,122）——PiClient、CBOR 协议、RemoteSession 持续迭代中（#7708 仍在改 API）。远程程序化控制是上游当前投入的赛道，executeCommand 属于该方向的自然延伸。
- **响应扩展 API 需求的先例**：#1720（CHANGELOG.md:2559,2570）——`pi.registerTool()` 动态注册即刻生效（曾需 /reload），上游为扩展 API 完善做过专门修复；registerCommand/executeCommand 类诉求有被接受的模式。
- **PR 成本**：<50 行 + 测试（`_tryExecuteExtensionCommand` 已就绪，只需在 `_bindExtensionCore`（agent-session.js:1845 区域）暴露一个包装方法，与 `getCommands`/`sendUserMessage` 同层）。

**判定**：值得主动提 issue/PR（附第一轮 P8 证据链），但不能作为短期依赖——上游节奏不可控，且 0.84→当前版本间 API 演进活跃（版本警告）。

---

## B. 零侵入扩展机制盘点（不动其他包源码）

### B.1 事件层拦截 — ❌

- 0.84.1 事件枚举共 24 种（第一轮全表），**无 command_before/command_after/command_executed 事件**。
- `_tryExecuteExtensionCommand`（agent-session.js:924-947）直调 handler，**不 emit 任何事件**——命令执行在扩展事件体系中是不可见的。
- `input` 事件在命令解析**之后**（agent-session.js:797-830，P9 已否决）。

### B.2 命令别名/重定向 — ❌ 不存在

ExtensionAPI 无命令别名、重定向、unregister 机制（types.d.ts ExtensionAPI 全表，第一轮 §1）。SDK 唯一的「重定向」是**同名共存加后缀**：

```js
// runner.js:410-430（本轮复核）
let invocationName = (counts.get(command.name) ?? 0) > 1 ? `${command.name}:${occurrence}` : command.name;
```

**含义**：pi-feishu 注册同名 `journal` 命令不会覆盖 pi-journal 的——两个都存在（`journal` + `journal:2`），`/journal` 按 invocationName 匹配到**先注册者**（runner.js:441-443）。同名注册既不能劫持也不能链式转发（拿不到原 handler）。**命令层没有工具层的覆盖语义**（对比 §C.1：工具是 `Map.set` 后写覆盖，agent-session.js:1961-1967）——这是 SDK 层面的结构性不对称。

### B.3 wrapCommand 先例的真相 — 无共享通道

pi-usage-stats 的 `wrapCommand`（lib/wrap-command.ts:33-50）**拿不到其他命令的 handler**——它是「请目标扩展**自愿**用它替换 `pi.registerCommand` 调用」的包装器，README:33 原文：「pi 的已注册命令执行时不触发 input 事件……因此需要扩展主动用 wrapCommand 包装」。休眠状态（仅测试引用，第三轮风险 3 已记录其参数顺序 bug）。**它与第三轮方案同构**（自愿替换注册调用），非零侵入通道。

### B.4 monkey-patch 通道 — ❌ 被架构封死

tool-display 改写 `pi.registerTool` 拦截注册的把戏（tool-overrides.ts:2037-2074）对命令**不可复制**：`loadExtension` 对每个扩展调 `createExtensionAPI(extension, ...)` 创建**独立 api 对象**（loader.js:399-417，本轮复核）——改自己对象上的 `registerCommand` 方法，其他扩展的调用不经过它。

### B.5 死结论证（globalThis 槽位协商为何破不了）

零侵入的含义是：**目标扩展不改一行代码**。那么：

1. 目标扩展不会监听新 EventBus 频道（监听器要写代码）；
2. 目标扩展不会调用 globalThis 槽位上的注册 API（调用要写代码）；
3. pi-feishu 能触达的目标状态只剩**对方已经暴露的共享媒介**：
   - **settings.json**（smart-compact-config 模式：每次压缩前重读盘，直写即生效，第二轮 §2.2③）
   - **导出的纯函数**（journal `doJournalReport`，index.ts:176，双实例无害）
   - **已注册的工具**（journal/schedule 工具，AI 中介 P3）
   - **ctx API 等价物**（compact 等，P1 已实装）
   - **子进程 RPC**（P4，语义不等价）/ **终端按键注入**（P7，环境依赖）

命令 handler 本身**不可触达**（三重封死）：`getCommands()` 投影剥离 handler（agent-session.js:1824-1843）→ runner 实例 ExtensionAPI 不可达 → 同名注册不覆盖。**这不是工程技巧能绕的，是 SDK 的封装边界。**

**结论**：B 方向的「零侵入」在**公开 API 面**上只能做「按命令特性杂收」的 dispatcher（第二轮 C 方案），不存在通用执行通道——**但** B.6 的原型补丁通道在「SDK 类导出」前提下打开了第二条路（见下）。

### B.6 新发现：SDK 类导出 + 原型补丁捕获实例 — ⚠️ 可行但有条件

本轮验证到三个此前三轮未发现的事实组合：

1. **`AgentSession` 与 `ExtensionRunner` 是公开导出**（index.d.ts:3,8：`export { AgentSession, ... }`、`export { ... ExtensionRunner, ... }`）。tool-display 正是靠同族技术工作的：patch SDK 导出的 `UserMessageComponent.prototype` 改内置 TUI 渲染（user-message-box-native.ts:16-18 → user-message-box-patch.ts:27-34），**生产可用**——证明扩展经 jiti 导入的 SDK 类与 pi 核心进程是**同一模块实例**（原型补丁生效的必要条件）。
2. **runner 侧 `getCommand(name)` 返回含 handler 的完整命令**（runner.js:441-443 → resolveRegisteredCommands:402-430：`{...command, invocationName}`，而 command 来自 `extension.commands.values()`，注册时存 `{name, sourceInfo, ...options}` 含 handler，loader.js:223-230）——**与 ExtensionAPI.getCommands 的投影（剥 handler）不同源**。
3. **`session.extensionRunner` 是公开 getter**（agent-session.js:2683-2684），`runner.createCommandContext()` 构造真正的 ExtensionCommandContext。

由此存在一条零侵入执行通道（技术上等价于把 A 方案在本地模拟）：

```
pi-feishu factory 加载时：
  import { AgentSession } from "@earendil-works/pi-coding-agent"
  patch AgentSession.prototype.<任一被调用方法>  // 捕获 this = 真实 session 实例
远程派发时：
  runner = session.extensionRunner                  // 公开 getter
  cmd = runner.getCommand("journal")               // 含 handler（区别于 API 投影）
  ctx = runner.createCommandContext()               // 真命令上下文
  await cmd.handler(args, ctx)                      // 原生 Promise 回执
```

捕获姿势候选（多重探测，任一命中即可）：patch `extensionRunner` getter 的描述符 / `hasExtensionHandlers`（agent-session.js:2677，事件分发高频调用）/ 直接 wrap `AgentSession.prototype._tryExecuteExtensionCommand`（私有名，版本最敏感）。

**风险清单**：
- **模块实例收敛前提**：npm 安装的包已验证（tool-display 生产可用）；pi-feishu 是 git 路径包，运行时解析路径不同——**必须做 P0 spike**：`session instanceof AgentSession` 断言，失败则禁用通道降级 dispatcher（记忆 `fork-dual-module-instance` 提示过双实例风险）。
- **版本敏感**：捕获用的方法名、`_tryExecuteExtensionCommand` 私有名跨版本可能变（版本警告：0.84→0.99 活跃演进）。缓解：只用公开方法（getter/hasExtensionHandlers/getCommand/createCommandContext）+ feature-detect + 降级。
- **架构气味**：monkey-patch SDK 内部 = 与上游解耦性差，A 方案落地后应立即切换（一行 swap：`pi.executeCommand(text)`）。

**定性**：这是 tool-display 已在生产使用的同族技术（原型补丁）应用于「命令执行」而非「渲染」——比 B.1-B.4 的死结通道强（全命令覆盖 + 原生回执 + 零他包改动），比 A 方案弱（版本脆弱、非官方）。

---

## C. TUI 优化类包的实现模式（用户点名重点）

### C.0 包清单与结论表

| 包 | 「增强已有东西」的对象 | 实际机制 | 对本任务的可迁移性 |
|---|---|---|---|
| pi-tool-display 0.5.0 | 内置工具的渲染 | **同名 registerTool 覆盖**（SDK 官方语义） | ⭐ 核心参照，但命令层无同款语义（B.2） |
| pi-tool-display | MCP 工具渲染 | getAllTools 扫描原地装饰（0.78/0.84 投影，**实际无效**）；真正生效的 MCP 美化来自 mcp-lite 自带 renderCall（index.ts:54-55） | ⚠️ 版本断点警示 |
| pi-tool-display | 内置 TUI 组件（用户消息框） | **原型补丁**：patch SDK 导出的 `UserMessageComponent.prototype.render`（user-message-box-native.ts:16-18） | ⭐⭐ B.6 通道的直接先例 |
| pi-tool-display | 注册时机问题 | globalThis Symbol.for 槽位 + pendingDecorations 队列 + `tool-display-api-consumer` 自愿接入包（tool-overrides.ts:147-149,1474-1489；tool-display-api-consumer.d.ts） | 第三轮方案的同构（自愿接入 = 侵入） |
| pi-smart-compact | 内置 /compact 压缩行为 | **事件接管**：`session_before_compact` 返回 `{compaction: result}` 覆盖，失败返回 `{}` 回退（index.ts:61-166） | ⭐ SDK 官方 hook，但仅此一个返回值覆盖点 |
| pi-context-manager /context | 无（自有命令） | `ctx.ui.custom((tui,theme,kb,done)=>...)` 自有 TUI 面板（context.ts:39-124） | 不适用（不跨扩展） |
| pi-usage-stats wrapCommand | 其他扩展命令 | 自愿 import 包装器，休眠（lib/wrap-command.ts:33-50；README:33 自述命令不触发 input 事件） | 第三轮方案同构，已否决 |
| mcp-lite | 无（自带 renderCall/renderResult，index.ts:51-56） | — | 反例：目标包自带渲染时，外部装饰器无从插手 |

### C.1 同名覆盖模式（tool-display 的主机制）——命令层无此语义

tool-display 对内置工具（read/grep/bash/edit/write/ls/find）的增强链路：

```
registerIfOwned(toolName, register)            // tool-overrides.ts:1623-1636，所有权检查
  → tryGetAllTools(pi) 查当前 sourceInfo.source !== "builtin" 则跳过  // 1624-1644：避免覆盖第三方同名工具
  → registerRuntimeTool(pi, {name: "read", ...内置工厂委托, renderCall, renderResult})  // 206-208
    → pi.registerTool(tool)                    // 写入自己扩展的 tools Map
      → _refreshToolRegistry：内置先 set、扩展后 Map.set **覆盖**  // agent-session.js:1961-1967
  → execute 委托 SDK 工厂：getBuiltInTools(ctx.cwd)[toolName].execute(...)  // tool-overrides.ts:1630-1646
```

要点：
1. **覆盖语义是 SDK 给的**：`definitionRegistry.set(tool.definition.name, ...)` 后写者胜（agent-session.js:1961-1967）——且只对「内置 vs 扩展」有意义；扩展间同名同样后写胜，但会破坏原工具，所以 tool-display 做了所有权检查。
2. **链式转发靠自己重建**：覆盖者拿不到被覆盖者的 handler/execute（内置工厂除外——SDK 导出 createReadTool 等，tool-display 直接 import 委托）。**命令层完全无对应物**：命令同名不加覆盖加后缀（B.2），也无「命令工厂」可 import。

### C.2 事件接管模式（smart-compact 接管 /compact）——最接近用户需求的先例

用户问「smart-compact 接管 /compact 是怎么做到的」——答案：**它不接管命令，接管的是压缩这个动作的结果**：

```
用户敲 /compact
  → ctx.compact()（命令 handler，SDK 内置）
    → AgentSession 内部压缩流程 emit "session_before_compact"
      → smart-compact 的 handler 执行自己的两阶段压缩
        → 返回 { compaction: result }  → SDK 用返回值替换内置压缩结果
        → 失败/禁用返回 {}                 → SDK 回退内置压缩
```

源码：pi-smart-compact/index.ts:61-166（事件 handler 与返回值构造），160-165（失败返回 `{}` 回退）。此外：
- `/smart-compact` 命令（index.ts:27-38）只是设置 forceRun 标志后调 `ctx.compact()`——复用内置命令入口，靠事件里的标志位区分。
- 配置热更新（第三轮 §2.2③）：每次压缩前重读 settings.json → 远程改配置 = 直写文件，零侵入。

**适用边界**：SDK 必须提供「返回值可覆盖内部行为」的事件 hook。0.84.1 仅 `session_before_compact`（与 before_agent_start 的 context/thinking 等少数几个）属于此类；**命令执行无任何 hook**（B.1）——所以此模式无法直接搬到「执行 /journal」。

### C.3 原型补丁模式（tool-display 的 TUI 组件替换）——B.6 通道先例

tool-display 替换内置用户消息框渲染：patch `UserMessageComponent.prototype.render`（从 SDK import 的导出类，user-message-box-native.ts:16-18；补丁实现 user-message-box-patch.ts:27-34；带版本号/owner 登记 `__piUserMessagePatchVersion`，可叠加多 patch、可卸载）。

成立前提：**扩展 import 的 SDK 类与核心进程是同一模块实例**（否则 patch 的是副本）。npm 包已验证（生产可用）；git 包 pi-feishu 需 P0 spike。这是 B.6 的直接技术先例——把同样的技术从「改渲染」用于「捕获 session 实例 + 调 runner 公开方法」。

### C.4 自愿协议模式（globalThis 槽位）——「死结」的生态解法即侵入

tool-display 为解决「装饰请求先于提供者加载」的时序问题，设计了 globalThis Symbol.for 槽位 + pending 队列：
- `Symbol.for("pi-tool-display.api.v1")`（tool-overrides.ts:147,1565）
- `Symbol.for("pi-tool-display.pendingDecorations.v1")`（148,1474-1489）
- 官方消费方包 `pi-tool-display/tool-display-api-consumer`（package.json exports；导出 `decorateMcpToolForDisplay` 等，tool-display-api-consumer.d.ts）

本质：**提供方发布能力，消费方自愿 import 调用**——与 EventBus 频道协商同构，都需要目标包写接入代码。**零侵入约束下此路不通**（B.5 死结）。mcp-lite 未接入该协议（extensions/mcp-lite/index.ts 无 pi-tool-display 引用）——它的 MCP 工具渲染是自己实现的 renderMcpCall/renderResult（index.ts:51-56）。

### C.5 模式总结与迁移判定

| 模式 | 机制本质 | SDK 是否提供「命令版」对应物 |
|---|---|---|
| 同名覆盖 | 注册表 Map.set 后写胜 | ❌ 命令加后缀共存（runner.js:410-430） |
| 事件接管 | 事件返回值覆盖内部行为 | ❌ 无命令相关事件（B.1） |
| 原型补丁 | SDK 导出类 + 共享模块实例 | ✅ AgentSession/ExtensionRunner 均导出（B.6） |
| 自愿协议 | globalThis 槽位/消费方包 | ✅ 可建但目标包需接入 = 侵入 |

**用户点名的三个包给出的最终答案**：tool-display 能跨扩展工作，靠的是 SDK 官方覆盖语义（工具）+ 原型补丁（TUI 组件）；smart-compact 能接管 /compact，靠的是 SDK 官方事件 hook；两者都未绕过 SDK 封装。**命令执行在 SDK 里既无覆盖语义也无事件 hook，唯一未被封死的口子就是原型补丁（B.6）**——而它的合法化版本就是 A 方案的 executeCommand。

---

## 5. 最终方案推荐矩阵

### 5.1 方案对比

| 方案 | 他包改动 | 命令覆盖 | 回执质量 | 实现成本 | 版本鲁棒性 | 判定 |
|---|---|---|---|---|---|---|
| **第三轮包装器**（每包 1 行替换） | ❌ 5 包×N 命令 | 接入者全覆盖 | 真实（result 频道） | 中 | ✅ 好 | **已否决**（侵入） |
| **B.6 原型补丁通道** | ✅ 零 | ✅ 全部扩展命令 | ✅ 原生 Promise | 小（~100 行 + spike） | ⚠️ 版本敏感（feature-detect + 降级） | ⭐ **推荐主线（短期）** |
| **C dispatcher 杂收**（第二轮 C 方案） | ✅ 零 | 5/8 即时命令 + 文件直写型 | 真实回执 | 小（设计已有） | ✅ 好 | ⭐ **并行保留**（降级层） |
| **ctx API 等价** | ✅ 零 | compact/setModel 等 | 事件回执 | 已实装 | ✅ 好 | 已有（并入 dispatcher） |
| **A 上游 executeCommand** | ✅ 零（上游） | ✅ 全部扩展命令 | ✅ 原生 | 上游 <50 行 | ✅ 最好 | ⭐ **长期正解（提 PR）** |
| B.3/B.4 猴补丁 API 对象 | ✅ 零 | ❌ 不可达 | — | — | — | 已否决 |
| EventBus 自愿频道 | ❌ 需目标包接入 | 接入者 | 频道回执 | 中 | ✅ | 已否决（= 第三轮） |
| RPC 子进程 / tmux 注入 | ✅ 零 | 全量（另会话/按键） | 代理信号 | 中 | ⚠️ 环境依赖 | 兠底备选 |

### 5.2 推荐组合（三层演进）

```
第 1 层（立即）：dispatcher 杂收——文件直写型（smart-compact-config）+ 纯函数型（journal doJournalReport）+ ctx 等价型（compact）+ AI 工具型（schedule）
              ——零风险，设计已在第二轮 §2.2，直接实施
第 2 层（主推）：B.6 原型补丁通道——P0 spike 验证模块实例收敛（session instanceof AgentSession）
              成功 → 接管全部扩展命令（getCommand + createCommandContext + handler await）
              失败/版本不匹配 → 降级回第 1 层，并在白名单标 unknown
第 3 层（正解）：A 上游 PR——提 issue 附证据链（_tryExecuteExtensionCommand 就绪 + RPC prompt 语义先例 + ≥3 消费方）
              落地后 pi-feishu 一行切换 pi.executeCommand(text)，B.6 代码退役
```

与第三轮包装器方案的对比：
- 第三轮把「接入成本」摊给 5 个包（每命令 1 行），换来确定性回执——被用户否决。
- 本轮组合把接入成本收进 pi-feishu 单包（原型补丁 + 降级层），他包零改动；回执质量等同（B.6 是原生 Promise）；代价是 B.6 的版本敏感——用 feature-detect + 三层降级对冲，且 A 方案落地后有确定性的升级路径。
- smart-compact-config 型命令（settings 直写）在两个方案中行为一致；journal 型命令（B.6）回执从「频道回调」变为「await」——更简单。

---

## 关键文件清单

- `_codegraph_links/dist/index.d.ts:3,8` — SDK 公开导出 AgentSession/ExtensionRunner（B.6 通道前提）
- `_codegraph_links/dist/core/extensions/loader.js:206-345,399-417` — per-extension API 创建；423-430 registerCommand 存储；295-298 getAllTools 委托 runtime
- `_codegraph_links/dist/core/extensions/runner.js:402-430,441-443` — 命令解析（含 handler、后缀共存）、getCommand
- `_codegraph_links/dist/core/agent-session.js:924-947` — _tryExecuteExtensionCommand（A 方案就绪通道）；1824-1843 getCommands 投影；1940-2016 工具注册表（同名覆盖）；2683-2684 extensionRunner getter；613-621 getAllTools 投影（0.84）
- `_codegraph_links/dist/modes/rpc/rpc-mode.js:298-319,416-418` — RPC prompt 命令执行 + compact 独立命令回执先例
- `_codegraph_links/dist/modes/interactive/interactive-mode.js:2294-2478` — 内置命令 TUI 硬编码（A 方案覆盖不了内置命令的根因）
- `~/.pi/agent/npm/node_modules/pi-tool-display/src/tool-overrides.ts:147-149,1579-1699,2037-2105` — 四层机制（同名覆盖/扫描/拦截器/全局槽位）
- `~/.pi/agent/npm/node_modules/pi-tool-display/src/user-message-box-native.ts:16-18` + `user-message-box-patch.ts:27-34` — 原型补丁先例（B.6 同族技术）
- `~/.pi/agent/npm/node_modules/pi-tool-display/tool-display-api-consumer.d.ts` — 自愿协议消费方契约
- `pi-smart-compact/index.ts:27-38,61-166` — 事件接管 + 失败回退 + forceRun 标志复用
- `pi-context-manager/context.ts:24-124` — ctx.ui.custom 自有 TUI 面板
- `pi-usage-stats/lib/wrap-command.ts:33-50` + `README.md:33` — 休眠自愿包装器（第三轮同构）
- `~/.pi/agent/extensions/mcp-lite/index.ts:51-56` — MCP 工具自带渲染（外部装饰器无从插手的反例）
- `pi-feishu/lib/remote/pending-dispatch.ts` — 现行双路径派发（B.6 将接入的挂载点）
- `extensions/subagent/node_modules/.../agent-session.js:524-531` — 0.78 对照：getAllTools 投影一致

## 与后续方案的接口

- P0 spike（必做）：pi-feishu 运行时断言 `capturedSession instanceof AgentSession`（import 自 SDK）——决定 B.6 通道开闭。
- B.6 实施注意：捕获方法多重探测（extensionRunner getter / hasExtensionHandlers）；只用公开方法名；严格 feature-detect + 降级 dispatcher；白名单增加 `executor: "prototype" | "dispatcher"` 字段便于运维区分。
- A 方案 PR 文案素材：本报告 §A.2 收敛论证 + §A.3 消费方清单 + 第一轮 P8 证据链。

