# 调研报告：飞书网关远程触发 pi 命令的技术路径

> 调研范围：`@earendil-works/pi-coding-agent` **0.84.1**（全局 `C:/Users/Administrator/AppData/Roaming/npm/node_modules/...`）与 **0.78.0**（`~/.pi/agent/extensions/subagent/node_modules/...`）两份 SDK 源码对照；官方 docs/；pi-intercom 源码；CHANGELOG。
> 角色约束：只读调研，未修改任何代码。所有结论附文件路径+行号。

---

## 0. 结论速览

| # | 路径 | 判定 | 一句话 |
|---|------|------|--------|
| P1 | ctx API 白名单直调（compact 等） | ✅ | `ctx.compact()` 等 ExtensionContext 方法已存在，事件回调里可直调 |
| P2 | 自有扩展命令重构为可导出函数 | ✅ | catlain 生态命令（journal 等）抽函数 + EventBus/直调 |
| P3 | AI 中介（注入提示让 AI 调工具） | ⚠️ | 零改动兜底，非确定性 |
| P4 | RPC 副进程执行命令 | ⚠️ | 协议支持扩展命令，但只作用于子进程会话 |
| P5 | 实验性 PiClient/RemoteSession | ❌(⏳) | 0.84.1 server 未接线 CLI，unix-only，等上游转正 |
| P6 | 外部写 session.jsonl | ❌ | 无文件 watcher，运行中进程不感知 |
| P7 | 终端按键注入（tmux send-keys 等） | ⚠️ | 唯一全量等价路径，但强环境依赖 |
| P8 | 上游 PR `pi.executeCommand()` | ✅ | 长期正解，暴露成本极低 |
| P9 | input 事件 transform 触发命令 | ❌ | 命令解析在 input 事件**之前** |
| P10 | setEditorText/pasteToEditor + 提交 | ❌ | UI API 只填不提交，无 submit 方法 |

**推荐排序：P1+P2 组合（短期零上游依赖）→ P8（中期上游 PR）→ P3（即时兜底）→ P7（WSL2+tmux 特定场景全量方案）**

---

## 1. ExtensionAPI 全量方法清单（0.84.1）

来源：`dist/core/extensions/types.d.ts`（ExtensionAPI 定义区）+ `docs/extensions.md`。

### 1.1 通信类
| 方法 | 语义 | 关键细节 |
|------|------|---------|
| `sendMessage(message, options)` | 注入 **custom message**（customType/content/display/details） | options: `triggerTurn?: boolean`、`deliverAs?: "steer"\|"followUp"\|"nextTurn"`。底层 `sendCustomMessage` **不经过 prompt() 管线**（agent-session.js:1068-1098），无命令解析 |
| `sendUserMessage(content, options)` | 注入 **user message**，总是触发回合 | 底层调 `prompt(text, {expandPromptTemplates: false, source: "extension"})`（agent-session.js:1106-1135，L1114 注释原文："skip command handling and template expansion"）——**这就是斜杠命令变纯文本的根因** |
| `appendEntry(entry)` | 追加持久化 entry | 仅写会话文件 |

### 1.2 查询/控制类
| 方法 | 语义 |
|------|------|
| `getCommands()` | 返回 `SlashCommandInfo[]`（name/description/source/sourceInfo，slash-commands.d.ts:3-8）——**只读元数据，无 handler 引用** |
| `getAllTools()/getActiveTools()/setActiveTools()` | 工具集查询/开关 |
| `setModel(model)`、`getThinkingLevel()/setThinkingLevel()` | 模型/思考级别控制（远程 /model、/thinking 等价物） |
| `exec(...)` | 子进程执行 |
| `getSessionName()/setSessionName()`、`setLabel()` | 会话元数据 |
| `registerProvider()/unregisterProvider()` | 自定义 provider |

### 1.3 事件（`pi.on(event, handler)`，共 24 种）
`project_trust`、`resources_discover`、`session_start`、`session_info_changed`、`session_shutdown`、`agent_start`、`agent_end`、`agent_settled`、`agent_error`、`turn_aborted`、`session_before_switch`、`session_before_compact`、`session_compact`、`provider_request`、`message_start`、`message_end`、`before_tool_call`、`after_tool_call`、`tool_result`、`custom_entry`、`custom_message`、`notification`、`input`、`user_bash`

其中 **`input` 事件**（types.d.ts InputEvent/InputEventResult）：
- `InputEvent { text, images, source: "interactive"|"rpc"|"extension", streamingBehavior? }`
- `InputEventResult { action: "handled" }`（吞掉）或 `{ action: "transform", text, images }`（改写）
- 触发位置在 `AgentSession.prompt()` 内部、**命令解析之后**（agent-session.js:807-819 在 L799 命令分支之后）——transform 无法把文本变成命令执行（见 P9）

### 1.4 ctx（ExtensionContext，事件/命令回调获得；types.d.ts:209-280）
`ui`（ExtensionUIContext）、`mode: "tui"|"rpc"|"json"|"print"`（types.d.ts:208）、`cwd`、`sessionManager`（**只读**，ReadonlySessionManager 仅 13 个 get 类方法）、`modelRegistry`、`model`、`scopedModels`、`thinkingLevel`、
`isIdle()`、`isProjectTrusted()`、`signal`、`abort()`、`hasPendingMessages()`、`shutdown()`、`getContextUsage()`、
**`compact(options?)`** ✅（types.d.ts:233——"Trigger compaction without awaiting completion"，0.78/0.84 均有）、`getSystemPrompt()`

### 1.5 ExtensionCommandContext（仅命令 handler 的 ctx；types.d.ts:254+）
额外含会话控制：`waitForIdle()`、`newSession()`、`fork()`、`navigateTree()`、`switchSession()`、`reload()`、`getSystemPromptOptions()`。
**注意**：这些只在"用户敲命令触发 handler"时可用——远程触发场景拿不到（除非 P8 落地）。

### 1.6 ❌ 不存在的能力
- **无 `executeCommand` / `runCommand` / `prompt` / `submit`**——ExtensionAPI 无法触发命令系统
- ExtensionUIContext（types.d.ts:68-192 全表核对）**无 submit/pressEnter**；`pasteToEditor`/`setEditorText` 只填充编辑器不提交
- CHANGELOG 全量 grep 无 executeCommand/invokeCommand 相关条目（上游无此计划）

### 1.7 版本差异（0.78.0 → 0.84.1）
| 能力 | 0.78 | 0.84 |
|------|------|------|
| sendUserMessage / input 事件 / ctx.compact / getCommands | ✅ | ✅ |
| RPC prompt 执行扩展命令 | ✅ | ✅ |
| `./rpc-entry` 包导出 | ❌ | ✅ |
| PiClient/RemoteSession 实验性 | ❌ | ✅（CHANGELOG #7344 系列） |
| `agent_settled` 事件、RPC get_entries/get_tree | ❌ | ✅ |

---

## 2. 命令执行管线（本调研最核心的源码事实）

`AgentSession.prompt(text, options)`（agent-session.js:792-920）执行顺序：

```
1. expandPromptTemplates !== false 且 text 以 "/" 开头
   → _tryExecuteExtensionCommand(text)（agent-session.js:924-947）
     → 解析 /name args → extensionRunner.getCommand(name) → command.handler(args, ctx)
     → 命中即执行并 return ✅
2. input 事件（emitInput，source 来自 options.source ?? "interactive"）
   → handled 则 return；transform 则改写文本
3. expandPromptTemplates 时：skill 展开（/skill:name）+ prompt template 展开
4. streaming 则按 streamingBehavior 入队（steer/followUp）；否则 run
```

**三条入口的差异**：

| 入口 | expandPromptTemplates | 扩展命令是否执行 |
|------|----------------------|----------------|
| TUI 用户输入（interactive-mode.js:2445+ `session.prompt(text)`） | true（默认） | ✅ |
| **RPC `prompt` 命令**（rpc-mode.js:298-319 `session.prompt(msg, {source:"rpc"})`） | true（默认） | ✅ **官方文档明示**（docs/rpc.md L57-59："If the message is an extension command (e.g., /mycommand), it executes immediately even during streaming"） |
| **扩展 `sendUserMessage`**（agent-session.js:1114） | **false（硬编码）** | ❌ ← pi-feishu 现状卡点 |
| 扩展 `sendMessage` | 不进 prompt() | ❌ |

**RPC 的 steer / follow_up 命令明确不执行扩展命令**（rpc.md："Extension commands are not allowed (use prompt instead)"）。

**内置命令（约 25 个）硬编码在 TUI 层**：interactive-mode.js:2294-2478 `setupEditorSubmitHandler` 的 onSubmit 逐个 if 匹配（/settings /model /compact /new /fork /clone /tree /export /import /share /copy /name /session /changelog /hotkeys /trust /login /logout /resume /quit /reload /debug /scoped-models /arminsayshi /dementedelves + `!` bash 前缀）。**它们不进 AgentSession**——RPC prompt 发 `/compact` 会变成纯文本发给 LLM；RPC 用**独立命令**覆盖（rpc-types.d.ts：`compact`、`set_model`、`export_html`、`new_session` 等）。

---

## 3. 候选路径逐项评估

### P1. ctx API 白名单直调 — ✅ 推荐（短期）

**做法**：pi-feishu 收到远程命令 → 查白名单 → 调用等价 ctx/pi API：
- `/compact [指令]` → `ctx.compact({ customInstructions })`
- abort、shutdown、setModel、setThinkingLevel、setActiveTools 同理

**依据**：ExtensionContext.compact（types.d.ts:233，两版本均有）；pi-feishu 已有 ctx 捕获机制（lib/handlers.ts `state.liveCtx()`，模式同 pi-intercom index.ts L941）。

**覆盖**：内置命令中远程有意义的子集。UI 选择器类命令（/model 的交互界面）无法呈现，但 `setModel` 可直接指定。
**风险**：低。compact 是 fire-and-forget（"without awaiting completion"），完成情况需监听 `session_compact` 事件回执。
**改动量**：小（pi-feishu 命令路由表 + 白名单映射，约几十行）。

### P2. 自有扩展命令重构为可导出函数 — ✅ 推荐（catlain 生态）

**做法**：pi-journal 等把命令逻辑抽成导出函数（命令 handler 与函数共用实现），pi-feishu 直接 import 调用；或经 `pi.events`（EventBus：`emit(channel, data)`/`on(channel, handler)`，event-bus.d.ts:1-8）约定频道。

**依据**：项目已有先例——pi-workflow 就是"纯库 + 其他扩展用它注册工具"的架构（AGENTS.md 扩展索引）；pi-journal 的 journal 命令与 journal 工具本就共用核心逻辑。
**覆盖**：catlain 自有包（journal/smart-compact/roadmap…）。**第三方扩展命令不适用**（handler 在其闭包内，`getCommands()` 不暴露）。
**风险**：中低——跨包 import 依赖管理（pi-journal 已发 npm，pi-feishu 可声明依赖）；命令逻辑对 ctx 的依赖需参数化。
**改动量**：中——每个目标命令一次小重构（journal ≈ 半天内）。

### P3. AI 中介（现有 sendMessage + 让 AI 调工具） — ⚠️ 即时可用

**做法**：注入"请调用 journal 工具生成今天的日报"——pi-journal/roadmap/memory 等都同时注册了**工具**（AGENTS.md 扩展功能索引），工具是 LLM 可调用的。

**风险**：非确定性（LLM 可能跑偏/追问）、消耗模型调用、延迟数秒、忙时 steer 语义。
**改动量**：零（现有 injectFeishuCommand 的 prompt 工程变体）。
**定位**：兜底路径，适合 P1/P2 未覆盖且目标命令有工具版时。

### P4. RPC 副进程执行 — ⚠️ 条件可行（通用性最强，但语义不等价）

**做法**：会话侧/网关侧 spawn `pi --mode rpc`（新会话）→ 发 `{"type":"prompt","message":"/journal today"}` → 扩展命令在子进程执行 → 从 stdout JSONL 事件流收结果。用官方客户端 `dist/modes/rpc/rpc-client.js` 或 `./rpc-entry` 导出。

**依据**：RPC prompt 执行扩展命令（§2 表格）；RPC 模式加载全部扩展（rpc-mode.js:541 `session.extensionRunner.getRegisteredCommands()`）；内置命令走 RPC 独立命令（compact/set_model 等）。
**限制**：
1. **只作用于子进程会话**——`/compact` 压的是子进程的上下文，不是用户 TUI 会话。对"生成报告类"命令（/journal）等价性好；对"改变当前会话状态"的命令**不等价**。
2. **禁止 `--session` 绑定同一 session 文件**：双进程并发写 JSONL → leaf 指针分叉损坏；且 TUI 无文件 watcher 不会同步（§P6）。
3. **双扩展实例风险**（记忆 `fork-dual-module-instance`、`feishu-sdk-pitfalls` WS 互踢）：子进程会再起 pi-feishu WS 长连接互踢、shepherd/scheduler 双跑。**必须**用 `ctx.mode === "rpc"`（types.d.ts:208）守卫 pi-feishu 在 RPC 模式下跳过 WS/轮询。
**改动量**：中-大（RPC 客户端集成 + 全扩展模式守卫改造）。

### P5. 实验性 PiClient/RemoteSession — ❌ 当前版本（⏳ 未来官方方向）

**事实**：
- 0.84 新增 `@earendil-works/pi-client`（transport 中立 CBOR 客户端）+ `@earendil-works/pi-coding-agent/client`（`RemoteSession.open(client, sessionId)` + `submit(text)` → `handle.prompt/steer`，remote-session.js:107-117）+ `pi-protocol`（CHANGELOG #7344/#7348/#7371/#7409；#7708 仍在改 API——活跃开发中）
- 实验性 CLI `pi server --listen unix:<path> [--auth-token]` 已**定义**（dist/cli/experimental/commands/server.js），**但 `experimentalCli` 未被 main.js/cli.js 任何地方 import**（全 dist grep 仅其自身目录）——0.84.1 用户不可达
- TransportAddress 仅 `unix` 格式（transport-address.d.ts）；Windows 原生 Node unix socket 支持存疑
- **TUI 进程不内嵌 PiServer**（interactive-mode.js 无 createServer/listen）——即使 server 命令可用，架构也是"server 持有会话、客户端 attach"，与"TUI 是主会话"模式冲突，更适合远程优先部署

**结论**：跟踪上游，转正后可作为网关直连方案。submit 的命令解析语义需届时验证（大概率同 RPC prompt）。

### P6. 外部写 session.jsonl — ❌

session-manager.js 无任何 fs.watch/watchFile/chokidar（grep 无匹配）；SessionManager append-only，仅在启动/resume/switch 时读文件。**外部写入 steer entry 没有任何消费者**；还会污染文件。死路。

### P7. 终端按键注入 — ⚠️ 环境依赖（唯一全量等价路径）

**做法**：网关/会话侧扩展 exec 注入按键到 TUI 所在终端：
- WSL2 + tmux：`tmux send-keys -t <pane> "/journal" Enter` —— 与用户逐键输入完全等价，**覆盖内置+扩展+skill 全部命令**，且现有 agent_end→飞书播报反馈回路自然生效
- Windows 原生：PowerShell SendInput / Windows API —— 需窗口焦点，脆弱

**依据**：pi 官方支持 tmux 环境（docs/tmux.md 讲键协议配置，extended-keys 需要 tmux ≥3.5）；无官方注入 API（ExtensionUIContext 只有 `onTerminalInput` 监听，types.d.ts:82）。
**风险**：焦点劫持、多窗口 pane 定位、安全性（等于远程键盘）、tmux 键协议差异。
**改动量**：小-中（网关侧命令执行器）。
**定位**：WSL2+tmux 工作流下的全量方案；Windows 原生不推荐。

### P8. 上游 PR：`pi.executeCommand(text)` — ✅ 长期正解

**依据**：`_tryExecuteExtensionCommand` 已有完整实现（agent-session.js:924-947：解析 → `extensionRunner.getCommand` → `handler(args, ctx)`），在 ExtensionAPI 暴露一个等价方法成本极低；RPC prompt 已证明该语义被官方接受（"extension commands execute immediately"）。
**覆盖**：全部扩展命令。内置命令仍不覆盖（TUI 层），但 compact 已有 ctx.compact()，其余内置命令远程场景意义低。
**上游现状**：仓库 `github.com/earendil-works/pi`（早期为 badlogic/pi-mono）；CHANGELOG 无相关计划（grep 验证）——需主动提 issue/PR。
**改动量**：上游小 PR（预计 <50 行 + 测试）；下游 pi-feishu 路由一行。

### P9. input 事件 transform — ❌（作为命令触发器）

命令解析（L799）在 input 事件（L810）**之前**，transform 后的文本只走 skill/template 展开不会再命令解析。agent-session.js:797-830。
（变体：目标扩展自己监听 input 事件拦截 `source==="extension"` 的注入文本并执行——本质是 P2 的 input 事件版，P2 的直调更简单。）

### P10. setEditorText/pasteToEditor + 提交 — ❌

ExtensionUIContext 全表核对（types.d.ts:68-192）：`pasteToEditor`（触发 paste 折叠处理）、`setEditorText`/`getEditorText`（填充/读取）——**无任何 submit/pressEnter API**。

---

## 4. pi-intercom 的做法（对照参考）

pi-intercom/index.ts:876-901 `sendIncomingMessage`：`pi.sendMessage({customType:"intercom_message", content: 格式化文本}, {triggerTurn:true} | {deliverAs:"steer"})`——**custom message 路径，同样不执行斜杠命令**（sendCustomMessage 不进 prompt()，agent-session.js:1068-1098）。它的跨会话基础设施是自研 broker（unix socket），与 pi 核心 remote 体系无关。即：**intercom 与 pi-feishu 面临同一限制，均未解决命令执行**。

## 5. pi CLI 非交互参数核对

main.js（全局 0.84.1）：`--mode rpc|json`、`--print/-p`、`--session/--continue/--resume/--session-id`（互斥校验，L230-250）、`--no-session`、`--session-dir`、`--provider/--model/--thinking/--api-key/--models`、`--name/-n`。**无 `-c <command>` 之类执行命令的参数**；`pi server`/`pi client` 实验命令未接线（§P5）。

## 6. 推荐路线（分层组合）

1. **短期（零上游依赖，覆盖 ~90% 实际需求）**：P1 + P2
   - pi-feishu 命令路由表：`/compact→ctx.compact()`、`/model→setModel` 等（P1）
   - 自有包命令逻辑抽导出函数供直调/EventBus（P2）
2. **中期**：P8 上游 PR `pi.executeCommand()`（附本报告证据：_tryExecuteExtensionCommand 已就绪 + RPC prompt 语义先例）
3. **即时兜底**：P3（有工具版的命令走 AI 中介）
4. **特定环境全量方案**：P7（WSL2+tmux 下 send-keys，等价度 100%）
5. **观望**：P5 实验性 remote 体系转正后重估

## 7. 关键文件索引

| 文件 | 作用 |
|------|------|
| `dist/core/agent-session.js:792-947` | prompt() 管线 + _tryExecuteExtensionCommand（命令执行核心） |
| `dist/core/agent-session.js:1068-1135` | sendCustomMessage / sendUserMessage（expandPromptTemplates:false 根因） |
| `dist/modes/interactive/interactive-mode.js:2294-2478` | 内置命令硬编码表（TUI 层） |
| `dist/modes/rpc/rpc-mode.js:290-563` | RPC 命令分发（prompt→session.prompt(source:"rpc")、get_commands、compact） |
| `dist/core/extensions/types.d.ts` | ExtensionAPI/Context/UIContext 全量定义 |
| `dist/core/slash-commands.d.ts` | SlashCommandInfo（无 handler） |
| `dist/core/event-bus.d.ts` | EventBus emit/on |
| `dist/core/session-manager.d.ts/js` | 只读接口 + 无 watcher |
| `dist/client/remote-session.js:107-117` | RemoteSession.submit → handle.prompt（实验性） |
| `dist/cli/experimental/` | 未接线的 server/client 实验命令 |
| `docs/rpc.md` L43-80 | RPC prompt 执行扩展命令的官方文档 |
| `pi-feishu/lib/handlers.ts:40-61` | injectFeishuCommand 现状（sendMessage 纯文本注入） |
| `pi-intercom/index.ts:876-901` | intercom 注入方式（同为 custom message） |
