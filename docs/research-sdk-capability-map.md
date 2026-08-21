# 调研报告：pi 官方扩展能力全景（SDK API 面）与远程命令执行纯官方路径评估

> 前置文档（本轮不重复调研，仅引用结论）：
> - `docs/research-remote-command-paths.md`（P1-P10 路径全景）
> - `docs/research-remote-command-listener.md`（EventBus A/B/C 方案）
> - `docs/research-unified-remote-command.md`（包装器方案，已被「不改各命令所在包源码」约束否决）
> - `docs/research-remote-command-zero-intrusion.md`（零侵入方案，B.6 原型补丁已被 spike 证伪：jiti/ESM 模块实例隔离，补丁永不触发）
>
> 调研对象：**SDK 0.84.1**（`C:/Users/Administrator/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/`，package.json:3 已核对；`_codegraph_links/dist` 为同一 dist 的软链，行号互通）。
> 官方文档：docs/ 目录全量（extensions.md 1350 行、rpc.md、sdk.md、prompt-templates.md、environment-variables.md、skills.md）。
> 任务约束：① 不修改各命令所在包源码；② 只用 pi 官方提供的扩展能力；③ 只读调研。
> 角色约束：只读，未修改任何代码。所有结论附 文件:行号 或文档章节。

---

## 0. 结论速览

| # | 候选官方能力 | 能否支撑「pi-feishu 在不修改其他包的前提下执行任意扩展命令」 | 一句话 |
|---|------------|------------------------------------------------------|--------|
| C1 | `pi.getCommands()` | ❌（仅枚举） | 返回 `SlashCommandInfo[]` 投影，**handler 被有意剥离**（agent-session.js:1824-1843），只够白名单校验/发现 |
| C2 | `pi.sendUserMessage()` | ❌（0.84.1 实现） | 内部强制 `expandPromptTemplates: false` 跳过命令解析（agent-session.js:1128-1134）；**官方 extensions.md 的 reload 示例宣称可排命令，与 0.84.1 实现矛盾**（见 §2.3 文档偏差） |
| C3 | `pi.sendMessage()`（custom message） | ❌ | 不进 prompt() 管线，直接构造 custom role 消息（agent-session.js:1068-1098），无命令语义 |
| C4 | `pi.events`（EventBus） | ❌（单方） | fire-and-forget 无回执；目标扩展不监听则死寂——「自愿接入」= 侵入，被约束否决 |
| C5 | `session_before_compact` 返回值覆盖 | ❌（仅 compact 域） | 唯一的「返回值改写核心行为」事件 hook 家族，但只覆盖压缩动作，无命令 hook（types.d.ts 全事件表） |
| C6 | RPC server（`pi --mode rpc` 的 `prompt` 命令） | ⚠️ 语义完备但是**替代运行模式** | 官方明文 "Extension commands execute immediately"（rpc.md §prompt）；需另起 `pi --mode rpc` 子进程，非本会话进程内嵌；RPC 模式与 TUI 模式互斥（同一进程只能一种 mode） |
| C7 | SDK `AgentSession.prompt()`（`createAgentSession` 嵌入） | ⚠️ 官方一等公民但**进程外** | sdk.md 明文扩展命令立即执行；但拿到 `AgentSession` 引用 = 自建新会话进程，不是「当前 TUI 会话」；ExtensionAPI 不暴露 prompt() |
| C8 | `input` 事件拦截/改写 | ❌（时序在命令之后） | input 事件在扩展命令检查**之后**触发（agent-session.js:806-824 + extensions.md Processing order），命令早已 return |
| C9 | 内置命令事件等价物 | ⚠️ 部分 | compact/setModel/setThinkingLevel/setActiveTools 有 ctx API 等价物；22 个内置 TUI 命令无事件（见 §4 内置命令全表） |
| C10 | `wrapRegisteredTool` / `wrapRegisteredTools`（SDK 公开导出） | ❌（工具域） | 公开导出的包装工厂（wrapper.d.ts:14,19）但只包工具不包命令；且需要 runner 实例作参数（扩展拿不到自己的 runner） |
| C11 | prompt templates / skills 触发 | ❌（同一闸门） | `/skill:name`、`/template` 展开同样在 prompt() 的 `expandPromptTemplates` 分支内（agent-session.js:826-829），sendUserMessage 一样跳过 |
| C12 | `pi.registerShortcut` / `registerFlag` / `getFlag` | ❌（本地输入域） | 键盘快捷键只响应真实终端按键；CLI flag 只在进程启动时解析 |
| C13 | `ctx.ui.setEditorText` / `pasteToEditor` | ❌（半通道） | 能把 `/journal` 填进输入框，但提交需要按键；`onTerminalInput` 只读监听不可合成（types.d.ts ExtensionUIContext） |
| C14 | `pi.appendEntry` / `setLabel` / `setSessionName` | ❌（无触发语义） | 纯状态持久化，不触发任何命令执行 |

**总判定**：在「只改 pi-feishu（或新增 pi-feishu 自有的桥接扩展）、不改其他包」的硬约束下，**当前 0.84.1 的官方扩展 API 面不存在任何单条纯官方通道**能让本会话内的扩展去执行其他扩展注册的命令。命令执行的唯一官方入口 `AgentSession.prompt()` 及其 `/cmd` 解析被 SDK 封装在 ExtensionAPI 之外（runner 私有 + API 投影剥离 handler）。**最接近官方的可行路径是 C6/C7（RPC/SDK 的 prompt 语义），但它们都需要另起进程，作用域从「本会话」变为「新会话」**。

---

## 1. 官方扩展能力全景（能力清单）

### 1.1 ExtensionAPI 全方法/属性（types.d.ts ExtensionAPI 接口，约 :899-987 行区间）

| 方法/属性 | 用途 | 远程命令相关性 |
|-----------|------|--------------|
| `on(event, handler)` ×31 个重载 | 订阅 31 种事件（见 §1.2） | input 事件时序在命令后（C8） |
| `registerTool(tool)` | 注册 LLM 可调用工具 | 工具代跑（P3 兜底，前置报告） |
| `registerCommand(name, options)` | 注册 `/cmd` 命令，返回 void；`options.handler(args, ctx)` | 只能注册自己的，不能调别人的 |
| `registerShortcut(key, options)` | 注册键盘快捷键 | ❌ 本地按键域 |
| `registerFlag(name, options)` / `getFlag(name)` | 注册/读取 CLI flag | flag 是启动期解析，运行期 getFlag 只读 |
| `registerMessageRenderer` / `registerEntryRenderer` / `registerMarkdownTransformer` | 渲染定制 | 无执行语义 |
| `sendMessage(message, options?)` | 发送 custom role 消息；options: `triggerTurn` / `deliverAs: steer\|followUp\|nextTurn` | C3：不进命令解析 |
| `sendUserMessage(content, options?)` | 发送 user 消息；`deliverAs: steer\|followUp` | C2：跳过命令（0.84.1） |
| `appendEntry(customType, data?)` | 会话持久化（不进 LLM） | 无触发 |
| `setSessionName` / `getSessionName` / `setLabel` | 元数据 | 无 |
| `exec(command, args, options)` | 执行 shell 命令 | shell 域，非 pi 命令域 |
| `getActiveTools` / `getAllTools` / `setActiveTools` | 工具集控制 | 工具域 |
| `getCommands(): SlashCommandInfo[]` | 枚举命令（无 handler） | C1 |
| `setModel(model)` / `getThinkingLevel` / `setThinkingLevel` | 模型控制 | C9 等价物 |
| `registerProvider` / `unregisterProvider` | provider 注册 | 无关 |
| `events: EventBus` | `emit(channel, data)` / `on(channel, handler)` 跨扩展总线 | C4 |

### 1.2 全部可监听事件（31 个 `on()` 重载，types.d.ts）

**会话/资源域（10）**：`project_trust`、`resources_discover`（可返回 skillPaths/promptPaths/themePaths）、`session_start`、`session_info_changed`、`session_before_switch`（可 cancel）、`session_before_fork`（可 cancel）、`session_before_compact`（**可 cancel / 返回 compaction 覆盖**）、`session_compact`、`session_before_tree`（可 cancel / 覆盖 summary）、`session_tree`、`session_shutdown`
（注：计 11 个，session 域）

**Agent 循环域（11）**：`context`（**返回 messages 改写 LLM 消息**）、`before_provider_headers`（原地改 headers）、`before_provider_request`（**返回值替换 payload**）、`after_provider_response`、`before_agent_start`（**返回 message 注入 + systemPrompt 替换**）、`agent_start`、`agent_end`、`agent_settled`、`turn_start`、`turn_end`、`message_start/update/end`（message_end **可返回替换消息**）
（计 13 个）

**工具域（3）**：`tool_execution_start/update/end`、`tool_call`（**可 block，input 可原地改**）、`tool_result`（**可改结果**）
（计 6 个）

**其他（4）**：`model_select`、`thinking_level_select`、`user_bash`（**可替换 operations/result**）、`input`（**continue/transform/handled**）

**「返回值改写核心行为」的完整家族**（任务书点名排查项）：
1. `session_before_compact` → `{ cancel?, compaction? }`——smart-compact 接管 /compact 的机制
2. `context` → `{ messages? }`——改写每次 LLM 调用的消息列表
3. `before_provider_request` → 返回任意值替换 provider payload
4. `before_agent_start` → `{ message?, systemPrompt? }`——注消息/换系统提示词
5. `message_end` → `{ message? }`——替换已终结消息
6. `tool_result` → `{ content?, details?, isError?, usage? }`——改工具结果
7. `tool_call` → `{ block?, reason?, terminate? }` + input 原地改——拦截工具
8. `user_bash` → `{ operations?, result? }`——接管 bash 执行
9. `input` → `continue / transform / handled`——拦截用户输入
10. `session_before_tree` → `{ cancel?, summary?, customInstructions?, ... }`
11. `before_provider_headers` → 原地 mutate headers
12. `resources_discover` → 贡献资源路径
13. `project_trust` → `{ trusted, remember? }`

**关键结论：这 13 个改写点中没有任何一个是命令执行 hook**——命令执行（`_tryExecuteExtensionCommand`）不 emit 任何事件，也不接受任何返回值注入。这是 SDK 的结构性缺口，不是文档遗漏。

### 1.3 事件回调第二参数 ctx（ExtensionContext，types.d.ts :190-260 区间）

`ui`（select/confirm/input/notify/onTerminalInput/setStatus/setWidget/setFooter/setHeader/setTitle/custom/pasteToEditor/setEditorText/getEditorText/editor/addAutocompleteProvider/setEditorComponent/theme 系列/getToolsExpanded）、`mode`、`hasUI`、`cwd`、`sessionManager`（只读）、`modelRegistry`、`model`、`scopedModels`、`thinkingLevel`、`isIdle()`、`isProjectTrusted()`、`signal`、`abort()`、`hasPendingMessages()`、`shutdown()`、`getContextUsage()`、`compact(options)`、`getSystemPrompt()`。

命令 handler 专属（ExtensionCommandContext 多 7 个）：`getSystemPromptOptions()`、`waitForIdle()`、`newSession()`、`fork()`、`navigateTree()`、`switchSession()`、`reload()`。

### 1.4 SDK 公开导出（index.d.ts 全量归类）

- **类**：`AgentSession`、`ExtensionRunner`、`SessionManager`、`SettingsManager`、`ModelRegistry`、`ModelRuntime`、`DefaultPackageManager`、`DefaultResourceLoader`、`InteractiveMode`、`RpcClient`
- **工厂**：`createAgentSession`、`createAgentSessionRuntime`、`createEventBus`、`runRpcMode`、`runPrintMode`、`createReadTool` 等 8 个工具工厂、`wrapRegisteredTool(s)`
- **注意**：这些导出服务于 SDK 嵌入者（自建进程），ExtensionAPI 运行时内无法借它们触达当前会话的 runner（B.6 已证伪模块实例收敛）。

---

## 2. 命令执行官方管线（唯一入口的完整解剖）

### 2.1 执行链（源码级）

```
用户敲 /journal today（TUI）
  → interactive-mode.js:2449-2453  this.session.prompt(text, { streamingBehavior: "steer" })
      （idle 时经 onInputCallback → 外层同样调 prompt()）
  → agent-session.js:792  prompt(text, options)
      expandPromptTemplates = options?.expandPromptTemplates ?? true   (:793)
  → agent-session.js:799-806  if (expandPromptTemplates && text.startsWith("/"))
      → _tryExecuteExtensionCommand(text)                              (:924-947)
          commandName/args 解析 → runner.getCommand(name)（含 handler）
          → ctx = runner.createCommandContext()（真 ExtensionCommandContext）
          → await command.handler(args, ctx)
          → return true（命中即 return，后续管线全部短路）
  → （未命中命令）input 事件（:806-824，source 默认 "interactive"）
  → （:826-829）skill/template 展开（同受 expandPromptTemplates 门控）
  → streaming 则 _queueSteer/_queueFollowUp；否则构造 user message → before_agent_start → _runAgentPrompt
```

**三个关键门控事实**：

1. **命令检查只受 `expandPromptTemplates` 控制**（agent-session.js:799），且是 prompt() 内联逻辑，无独立 API。
2. **input 事件在命令检查之后**（:806-824 在 :799-806 之后）——文档 extensions.md §Input Events "Processing order" 明文："Extension commands (/cmd) checked first - if found, handler runs and input event is skipped"。命令命中时 input 事件根本不触发。
3. **steer()/followUp() 公开方法对已注册扩展命令显式抛错**（:988-989, :1005-1006 → `_throwIfExtensionCommand` :1048-1055，报错原文："Extension command /X cannot be queued. Use prompt() or execute the command when not streaming."）——SDK 明知这个缺口并主动封堵，侧面印证「prompt() 才是命令入口」是设计意图。

### 2.2 steer/followUp 队列交付不重解析命令（新证据）

队列消息的交付在 **pi-agent-core 的 agent-loop 内部**直接注入，不回到 prompt()：

```
_codegraph_links/pi-agent-core/dist/agent-loop.js:96-105
  // Process pending messages (inject before next assistant response)
  for (const message of pendingMessages) {
      await emit({ type: "message_start", message });
      currentContext.messages.push(message);   ← 直接进 LLM 上下文
  }
```

外层循环（:155-161）：`const followUpMessages = await config.getFollowUpMessages?.(); if (followUpMessages.length > 0) { pendingMessages = followUpMessages; continue; }`——followUp 到达即作为下一轮 user message 注入。**全程无 `/cmd` 解析、无 input 事件、无展开**。

AgentSession 侧 `_handlePostAgentRun`（agent-session.js:758-782）在 agent_end 后仅决定是否续跑（返回 `this.agent.hasQueuedMessages()`），队列文本永远不会重新进 prompt()。

**结论**：任何通过 steer/followUp/sendUserMessage(deliverAs) 排队的 `/cmd` 文本，最终都作为字面 user message 发给 LLM，不会执行。

### 2.3 文档与实现的偏差（重要发现）

官方 extensions.md「ExtensionCommandContext → ctx.reload()」章节给出了这样的示例：

```typescript
pi.registerTool({
  name: "reload_runtime", ...
  async execute() {
    pi.sendUserMessage("/reload-runtime", { deliverAs: "followUp" });
    return { content: [{ type: "text", text: "Queued /reload-runtime as a follow-up command." }] };
  },
});
```

并明文建议 "Use a command as the reload entrypoint, then expose a tool that queues that command as a follow-up user message"。

**按 0.84.1 实现（agent-session.js:1106-1134），这个官方示例不会执行命令**：sendUserMessage 强制 `expandPromptTemplates: false` → 命令检查跳过 → streaming 时 `_queueFollowUp("/reload-runtime")` 原文排队 → agent-loop.js:96-105 字面注入 LLM。"/reload-runtime" 会作为普通用户消息出现在对话里，命令不会运行。

**判定**：这是**文档超前于实现**（描述的语义是「工具希望触发命令」的合理设计，但 0.84.1 的 sendUserMessage 注释明写 "skip command handling and template expansion"，agent-session.js:1128）。对 pi-feishu 的含义：**不能依赖文档示例描述的 sendUserMessage 排命令行为**；若未来版本将 sendUserMessage 改为保留命令解析（或新增 executeCommand），这是最可能的官方演进点——建议持续关注 CHANGELOG（历史上 #483 新增 sendUserMessage，#1720 曾为扩展 API 专门修复，上游对扩展 API 需求有响应先例）。

---

## 3. 候选能力逐项深潜与评估矩阵

### 3.1 输入注入四通道（steer/triggerTurn/prompt 之外的盘点）

| 通道 | 官方 API | 命令语义 | 证据 |
|------|---------|---------|------|
| user 消息 | `pi.sendUserMessage(content, {deliverAs})` | ❌ 跳过命令+展开 | agent-session.js:1128-1134 |
| custom 消息 | `pi.sendMessage(message, {triggerTurn, deliverAs})` | ❌ 不进 prompt()；`triggerTurn` 走 `_runAgentPrompt(appMessage)` 直发 custom role；`nextTurn` 挂 pending 列表；非 trigger 时仅入会话+发 message_start/end 事件 | agent-session.js:1068-1098（sendCustomMessage 全文已读） |
| steer/followUp | 仅 SDK 层（AgentSession.steer/followUp），ExtensionAPI **未暴露** | ❌ 已注册命令抛错 | agent-session.js:986-1011, :1048-1055 |
| input 事件改写 | `on("input")` → transform | ❌ 时序在命令检查后；transform 只改后续展开的文本 | agent-session.js:806-824 + extensions.md Processing order |

**补充**：`before_agent_start` 返回 `{message}` 可注入 custom 消息进当轮（agent-session.js:885-898），同样无命令语义。`ctx.ui.setEditorText("/journal")` 能预填输入框但 ExtensionUIContext 全表无 submit/pressEnter API；`onTerminalInput` handler 只能改写**已到达**的真实按键数据（返回 {consume, data}），不能合成输入（types.d.ts TerminalInputHandler）。`pasteToEditor` 有 paste 处理（大内容折叠）但同样不提交。

### 3.2 RPC 能否被本会话扩展「进程内嵌」利用

- RPC 是 `pi --mode rpc` 的**替代运行模式**（stdin/stdout JSONL，rpc.md §Starting RPC Mode；args.d.ts `Mode = "text" | "json" | "rpc"`）。InteractiveMode 与 runRpcMode 互斥，TUI 会话进程内**没有** RPC server 监听可连。
- `RpcClient` 虽是公开导出（index.d.ts modes 导出行），但它连接的必须是另一个 `pi --mode rpc` 进程。
- RPC 的 `prompt` 命令**官方支持扩展命令立即执行**（rpc.md §prompt 原文 "Extension commands: If the message is an extension command (e.g., /mycommand), it executes immediately even during streaming"；实现 rpc-mode.js:298-319 → session.prompt(msg, {source:"rpc"})，expandPromptTemplates 默认 true）。RPC 的 `get_commands` 也返回扩展命令清单并注明可通过 prompt 调用（rpc.md §get_commands）。
- **结论**：语义完备但物理上是「另起进程 + 新会话」。对本任务的「当前 TUI 会话内执行 /journal」不等价；若放宽为「在某个 pi 会话内执行」（会话可以是为远程控制专门常驻的 RPC 会话），则 C6 是**官方度最高的完整方案**——但这改变问题定义（新会话 ≠ 用户正在看的会话），且 pi-feishu 现架构（pending 文件 + 会话内轮询）就是为绑定既有会话设计的。

### 3.3 SDK 嵌入（C7）

sdk.md §Prompting and Message Queueing 明文："Extension commands (e.g., /mycommand): Execute immediately, even during streaming. They manage their own LLM interaction via pi.sendMessage()." —— SDK 嵌入者拿到 `session` 后 `await session.prompt("/journal today")` 即官方执行通道（带 Promise 回执，preflightResult 可拿接受/拒绝信号）。

但 ExtensionAPI 不暴露 session/prompt；扩展在自己的会话进程内拿到的 `pi` 是 loader 创建的投影对象（loader.js:399-417 per-extension API），其中 `sendUserMessage` 被刻意改写参数（agent-session.js:1855-1862）。「扩展 import SDK 自己 new AgentSession」= 新进程/新会话（且 B.6 spike 已证 git 包模块实例隔离，连类型上的 AgentSession 都与宿主不同副本）。

### 3.4 评估矩阵（按官方度 × 可行性排序）

| 排名 | 方案 | 官方度 | 本会话内执行 | 零他包改动 | 回执质量 | 判定 |
|------|------|--------|------------|-----------|---------|------|
| 1 | **等待/推动上游**：`pi.executeCommand`（前置报告 P8）或 sendUserMessage 恢复命令语义（§2.3 文档偏差暗示方向） | ★★★ | ✅（落地后） | ✅ | Promise 原生 | 长期正解，不可依赖时间表 |
| 2 | **RPC 常驻会话**（C6）：为远程控制专门跑 `pi --mode rpc`，飞书命令发给它 | ★★★ | ❌（新会话） | ✅ | response JSON | 语义完备；若业务接受「远程命令跑在专用会话」即可用 |
| 3 | **SDK 子进程**（C7）：`createAgentSession` 嵌入或 `pi -p` | ★★★ | ❌（新进程新会话） | ✅ | Promise/文本 | 同 2，实现更重 |
| 4 | **dispatcher 杂收**（前置报告第二轮 C 方案）：ctx 等价物 + settings 直写 + 导出纯函数 + AI 工具代跑 | ★★（全官方 API，但内联目标包知识） | ✅ | ✅ | 分路径各异 | 现实最优落地路径（部分命令真实执行，部分降级） |
| 5 | EventBus 自愿协议 | ★★★ | ✅ | ❌ 需目标包接入 | 反向频道 | 已被约束否决 |
| 6 | input 事件 / sendUserMessage / sendMessage / 原型补丁 | — | ❌ | — | — | 本报告逐项证伪 |

---

## 4. 内置命令的事件等价物全表（TUI onSubmit 硬编码清单）

源码：interactive-mode.js:2293-2436（setupEditorSubmitHandler 的 if 链）。22 个内置命令 + bash 直通：

| 内置命令 | ExtensionAPI/ctx 等价物 | 远程可用性 |
|---------|------------------------|-----------|
| /compact | `ctx.compact({customInstructions, onComplete, onError})`（ExtensionContext 层，全事件回调可用） | ✅ pi-feishu 已实装（ctx-direct） |
| /model /scoped-models | `pi.setModel(model)`（返回 Promise<boolean>） | ✅（需 modelRegistry 解析目标） |
| thinking（Ctrl+T 系） | `pi.setThinkingLevel(level)` | ✅ |
| /tools | `pi.setActiveTools(names)` / `getActiveTools()` / `getAllTools()` | ✅ |
| /name | `pi.setSessionName(name)` | ✅ |
| /new /resume | `ctx.newSession()` / `ctx.switchSession(path)`——**CommandCtx 专属** | ⚠️ 需命令 ctx（pi-feishu 自有命令内可用） |
| /fork /clone | `ctx.fork(entryId, {position})`——CommandCtx 专属 | ⚠️ 同上 |
| /tree | `ctx.navigateTree(targetId, opts)`——CommandCtx 专属 | ⚠️ 同上 |
| /reload | `ctx.reload()`——CommandCtx 专属；触发 session_shutdown→session_start(reason:reload)→resources_discover(reload) | ⚠️ 同上（注意 reload 后旧 pi 失效） |
| /quit | `ctx.shutdown()`（ExtensionContext 层，deferred 到 idle） | ✅ |
| /session /settings /hotkeys /changelog /debug /trust /export /import /share /copy /login /logout /arminsayshi /dementedelves | 无 API 等价物（纯 TUI 交互） | ❌（远程无意义或不可达） |
| `!` / `!!` bash | `user_bash` 事件可拦截改写，但**触发**仍需用户输入；扩展侧 `pi.exec()` 是独立 shell 通道（结果不进会话） | ⚠️ pi.exec 可满足「跑 shell」但非「跑 pi 命令」 |

**注意**：CommandCtx 专属的 5 个成员（newSession/fork/navigateTree/switchSession/reload）在 pi-feishu **自有命令的 handler ctx** 或 ReplacedSessionContext 中可用——即「远程命令的执行者若是 pi-feishu 自己注册的命令」可间接使用（例如白名单里放一个 `/feishu-exec` 透传命令，但其 handler 里依然只能做 ExtensionContext 域内的事，调不到别的包的命令）。

---

## 5. 结论与排序

### 5.1 总结论

**0.84.1 的官方扩展能力面上，「在本会话内执行其他扩展的命令」没有纯官方通道。** 命令执行被 SDK 封装为单一入口（`AgentSession.prompt()` 的 `expandPromptTemplates` 分支 → `_tryExecuteExtensionCommand`），该入口：

- 不在 ExtensionAPI 上（无 `executeCommand`/`run*` 类方法，types.d.ts 全表已核对）；
- 不接受事件注入（命令执行无事件 hook，也无返回值改写点）；
- 对扩展可见的三个输入通道（sendUserMessage/sendMessage/steer-followUp）全部被刻意绕开或封堵命令语义；
- 唯一能到达它的官方方式是「用户键盘输入」（TUI onSubmit → session.prompt）或「进程外控制」（RPC prompt 命令 / SDK 嵌入）。

这不是文档遗漏，而是封装边界：**SDK 把「命令执行」视为用户意图（键盘）或宿主意图（SDK/RPC 进程所有者）的专属能力，不视为扩展间通信能力。**（steer() 对命令抛错的报错文案 "Use prompt() or execute the command when not streaming" 本身就指出了正确入口是 prompt()——而 prompt() 恰恰不暴露给扩展。）

### 5.2 对 pi-feishu 的行动建议（按优先级）

1. **短期落地（零依赖、全官方 API）**：沿用前置报告第二轮 C 方案 dispatcher 杂收——内置命令走 ctx 等价物（§4 表）、配置型走 settings 直写、纯函数型走动态 import、其余走 EventBus emit + 超时降级。这是当前约束下唯一能在「本会话内」真实执行部分命令的官方路径组合。
2. **中期选项（需产品决策）**：评估「专用 RPC 常驻会话」——`pi --mode rpc` 子进程作为飞书远程命令的执行体（官方度最高、全命令覆盖、response 回执），代价是命令不在用户当前会话执行、结果需回传。适合 /journal 这类「产出报告」型命令（报告本来就只需回群）。
3. **长期正解（上游）**：提交 `pi.executeCommand(text)` PR（前置报告 P8 证据链 + 本报告 §2 管线解剖 + §2.3 文档偏差佐证「官方也认为工具应该能触发命令」）；同时盯 CHANGELOG，若 sendUserMessage 恢复命令语义（文档示例描述的行为），pi-feishu 一行切换。
4. **不建议**：任何形式的 monkey-patch / 同名劫持 / 队列注入期望（均已逐项证伪，见 §3）。

---

## 6. 关键文件清单

**SDK 类型与实现（能力面证据）**
- `AppData/.../pi-coding-agent/dist/core/extensions/types.d.ts`（1115 行）— ExtensionAPI 全方法、31 事件全表、13 个返回值改写点、ExtensionContext/CommandContext 差集、ToolDefinition
- `AppData/.../pi-coding-agent/dist/index.d.ts` — SDK 公开导出面（AgentSession/ExtensionRunner/InteractiveMode/RpcClient/wrapRegisteredTool 等具名导出）
- `AppData/.../pi-coding-agent/dist/core/agent-session.js:792-919` — prompt() 完整实现（命令检查/input 事件/展开/排队）
- `AppData/.../pi-coding-agent/dist/core/agent-session.js:924-947` — _tryExecuteExtensionCommand（命令执行唯一内部通道）
- `AppData/.../pi-coding-agent/dist/core/agent-session.js:986-1055` — steer/followUp/_throwIfExtensionCommand（命令封堵）
- `AppData/.../pi-coding-agent/dist/core/agent-session.js:1068-1098` — sendCustomMessage（triggerTurn/deliverAs 语义）
- `AppData/.../pi-coding-agent/dist/core/agent-session.js:1106-1134` — sendUserMessage（expandPromptTemplates:false 硬编码）
- `AppData/.../pi-coding-agent/dist/core/agent-session.js:758-782` — _handlePostAgentRun（队列续跑决策）
- `_codegraph_links/pi-agent-core/dist/agent-loop.js:82-105,155-161` — steer/followUp 队列在 agent 内直接注入（不重解析命令）
- `AppData/.../pi-coding-agent/dist/modes/interactive/interactive-mode.js:2293-2488` — TUI onSubmit 内置命令 if 链 + streaming/compaction 分支
- `AppData/.../pi-coding-agent/dist/core/event-bus.d.ts` — EventBus/EventBusController（仅多 clear()）
- `AppData/.../pi-coding-agent/dist/core/extensions/wrapper.d.ts:14,19` — wrapRegisteredTool(s) 签名（需 runner 实例）
- `AppData/.../pi-coding-agent/dist/cli/args.d.ts` — CLI 参数面（Mode = text|json|rpc；无 server/send 类注入 flag）

**官方文档（语义证据）**
- `docs/extensions.md` — 事件生命周期图、input Processing order、ctx.reload() 章节的 sendUserMessage 排命令示例（与 0.84.1 实现偏差，§2.3）
- `docs/rpc.md` — RPC prompt 命令的扩展命令执行语义 + get_commands + extension UI protocol；"Note for Node.js users: use AgentSession directly"
- `docs/sdk.md` — AgentSession.prompt() 命令语义、PromptOptions、createAgentSession/Runtime/InteractiveMode/runRpcMode 嵌入面
- `docs/prompt-templates.md` — 模板在编辑器 `/name` 提交时展开（同一 prompt() 闸门）
- `docs/environment-variables.md` — PI_* 变量面（无远程触发相关能力）
- `CHANGELOG.md:3786`（#483 sendUserMessage 引入）、`:4001`（expandSlashCommands→expandPromptTemplates 改名史）

**与后续方案的接口**
- 本报告 §3.4 评估矩阵可直接作为方案设计阶段的选型依据；§2 管线解剖可作为上游 PR 的证据链素材；§4 表可作为内置命令远程白名单的能力对照表。
- 若采纳「RPC 常驻会话」选项，需另行调研：RPC 会话与飞书群的绑定模型、会话文件隔离、pi-feishu 网关直连子进程的进程管理（可参考记忆 `msys-ps-process-check`/`taskkill-implosion` 的进程管理经验）。
