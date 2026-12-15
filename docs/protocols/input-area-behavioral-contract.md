# 输入区行为契约（重构基线）

本文档把聊天输入区（`#user-input-container` 及其附属组件）从现有实现中反推出**产品行为需求**，作为重构的验收基线：重构前后，本文档描述的所有可观察行为保持不变。

本文回答两个问题：

1. **契约**——输入区在什么条件下显示什么、用户操作触发什么、什么事件刷新什么（§3–§9、§13）。
2. **耦合现状**——今天有哪些独立的行为组件被物理捆进了输入区模块（§10 耦合盘点）。重构时逐项解耦，但每项的可观察行为仍是契约。

## 0. 范围与边界

**在范围内**：主前端（端口 14200）聊天视图的 `#user-input-container` 槽位及其全部子组件，含 persistent 常驻条、input lease 请求卡、choice 选择卡、回退对话框、队列气泡、meta bar（计时胶囊/压力 chip）、模型与思考强度选择器、语音输入、slash 浮层、图片附件、会话草稿。

**不在范围内**（独立系统，仅标注边界）：

- workspace surface / IM 门户的表单输入。
- DebugHub Viewer（端口 2026）。
- `#workspace-tabs-bar`、`#chat-nav-timeline`：位于 chat 容器上方，由主视图渲染管理，不属于输入区。

## 1. 术语

- **sessionKey**：会话身份键（当前实现为 `getRuntimeContextKey()`）。草稿、语音、recap、模式签名都以它关联会话。契约要求：同一运行会话的 key 稳定，切换会话必变，且同步可取（不依赖异步缓存）。
- **input lease**：runtime 主动请求输入的槽位。worker 侧不变量：一个 agent 实例同时最多持有一个 lease；渲染器同样防御性单取 `requests[0]`。
- **delivery**：`POST /user-turn` 回执的投递结果：`input`（转交给文本输入槽）、`queued`（进入运行时邮箱）、`thread_queued`（由 Thread Inbox 接收）、`consumed`（该输入已消费，不再次回显）。历史直投值 `direct`、`delivered` 按 `input` 呈现。托管独立会话读回已取消的提交时，Claw 返回 HTTP `409`、`legacyCode: 'command_cancelled'` 和原 `inputId`；同键换内容返回 HTTP `409` 与 `legacyCode: 'input_conflict'`。两者均不可用原键重试解决。
- **interrupting 粘性态**：打断请求发出后的过渡态，直到同 call 终态（call.finish / callActive:false）才解除；期间任何中间轮询状态都不得把 UI 恢复成 idle。

## 2. 数据契约（与输入区直接交互的 API）

| API | 方法 | 用途 | 关键语义 |
|---|---|---|---|
| `GET /api/agents/:id/input-requests` | GET | 拉 input lease | 返回数组；单 lease 不变量由 worker 保证，渲染器防御性单取第一个 |
| `POST /api/agents/:id/input` | POST | 响应请求卡 | body: `{ requestId, input, response: { kind: 'text'\|'action'\|'choices', ... } }`；必须带幂等键 |
| `POST /api/agents/:id/user-turn` | POST | 常驻条提交 | body: `{ text, images?, source, capabilityActivations?, operationId, sessionId? }`；接收回执 `{ success: true, delivery, ... }`，取值见 §1 |
| `GET /api/agents/:id/queued-inputs` | GET | 真实排队队列 | 每轮 poll（SSE 通道在线时消费事件快照）同步，是排队气泡的真相源；气泡展示按 §5.4 的过滤规则由快照推导，不是逐项直出 |
| `POST /api/agents/:id/manual-stop` | POST | 停止指定轮次 | 请求携带 `operationId` 和观察到的 `target`；重试复用两者，`query: true` 只查回执。受理、执行端接手、原轮结局分别记录，见 [ADR-0065](../adr/0065-runtime-status-and-interrupt-semantics.md) |
| `POST /protoclaw/images/upload` | POST | 附件上传 | base64 → `{ path, mediaType, url }` |
| `POST /protoclaw/speech_to_text` | POST | ASR | 5xx/429 退避重试 2 次；4xx 直接报错 |
| `GET /protoclaw/speech_model_config` | GET | ASR 配置检查 | |
| `POST /protoclaw/feature-comms/request` | POST | 模型/思考热切换 | model-selection Feature 请求面（ADR-0034）：四元组 `model-selection/selection`，selectModel / clearThinkingOverride |
| `GET /protoclaw/model_config?agentId=` | GET | preset 列表 | 按会话命名空间（远程会话取远程自己的列表） |
| `GET /protoclaw/commands` | GET | slash 清单 | 唤起时拉取一次，按 agentId/runtimeId/sessionId 三元组 |
| `POST /protoclaw/capability_invoke` | POST | slash invoke 执行 | 控制动作，不构造 user-turn |
| `POST /protoclaw/generate_recap` | POST | 离开摘要 | **当前已禁用**，链路保留 |

所有写类请求携带 `x-idempotency-key`（ADR-0011，远程代理闸强制）。

**inputRequests 单元形状**：`{ requestId, mode?, placeholder?, initialValue?, actions?: [{ id, label, variant?, data? }], questions?（mode==='choices' 时） }`。

**动作过滤契约**：请求卡 footer 不渲染 `rollback_to_call` / `compact_from_call` 动作——这两个动作由消息行的"编辑此轮"按钮与回退对话框消费。

## 3. 显示模式矩阵

输入槽位（`#user-input-container`）按优先级从上到下判定唯一模式：

| 优先级 | 条件 | 模式 | 显示 |
|---|---|---|---|
| 1 | 非 chat surface（workspace/IM 等） | `hidden` | 无 |
| 2 | `readOnlyMode`（远程只读/workspace 只读） | `readonly` | 禁用 textarea，opacity 0.5、not-allowed 光标；远程会话用专属只读 placeholder |
| 3 | 回退对话框打开 | 冻结 | 对话框渲染于 `#choice-input-container`（与选择卡同一交互面），常驻 composer 隐藏但保留节点，重渲染 no-op |
| 4 | 会话内压缩 in-flight（且为发起 runtime） | 压缩状态卡 | spinner + "压缩中/已用时 Xs" 计时，禁输入；仅对发起 runtime 生效 |
| 5 | choice 请求未 reject | 选择卡 | 专用 `#choice-input-container` 显示键盘问答卡；常驻 composer 隐藏但保留节点 |
| 6 | 有本地排队输入（乐观态） | `persistent` | 即使有请求也显示常驻条（排队中不弹请求卡） |
| 7 | 有非 choice 请求 | 请求卡 | 单 lease 渲染 |
| 8 | 选中 runtime（calling 或 idle） | `persistent` | 常驻条 |
| 9 | 都不满足 | `hidden` | 容器清空 |

跨模式补充规则：

- 请求卡是**单 lease**：渲染器防御性只取 `requests[0]`，多 lease 视为 worker 侧违例（渲染器仍防御单取，防止陈旧轮询响应把一个聊天面变成多个答题口）。
- choice 请求优先于普通请求卡：choice 未处理时普通输入卡不渲染（本地 reject 后立即恢复）。
- 只读模式是**明确的只读提示面**，不渲染可交互输入框。
- 模式判定读取多个全局状态（chat surface 激活性、readOnlyMode、当前 runtime、inputRequests、本地排队乐观态、runtime calling 态）；**"什么状态决定什么模式"是契约，判定代码结构不是**。

## 4. 组件清单（物理捆绑现状）

以下组件今天全部捆在输入区（主要在 `persistent-input.js` 796 行 + `input-render.js` 331 行）里，各自的可观察行为是契约，物理归属不是。§10 给出解耦地图。

| # | 组件 | 现所在模块 | 触发/刷新源 |
|---|---|---|---|
| 1 | 文本 composer（textarea + 自动增高 ≤200px + placeholder i18n） | input-render / persistent-input | 签名变化整块重建 |
| 2 | 发送/停止/打断 三态按钮 | persistent-input | runtime calling 状态 + 乐观态 + 提交中重入保护 |
| 3 | 队列气泡栈（排队 + 线程暂存两种变体） | persistent-input | 每轮 poll 拉 `queued-inputs` + 本地乐观 + 打断清空 |
| 4 | 计时胶囊（倒计时） | persistent-input | **模块加载即启动的 1s `setInterval`**；运行时快照确认起始时间 |
| 5 | 图片附件（粘贴/选择/预览/静默上传） | persistent-input | onpaste/onchange + 上传 promise |
| 6 | 模型选择器 | input-model-switcher | 按会话命名空间拉 preset，热切换 |
| 7 | 思考强度选择器 | input-model-switcher | 协议档位表 + 本地乐观缓存 |
| 8 | 语音按钮 + ASR 生命周期 | voice-input | 见 §6.7 |
| 9 | slash 浮层 | slash-menu（document 级，逻辑解耦） | 共享 `.user-input-textarea` class 契约 |
| 10 | 上下文压力 chip | persistent-input（数据源在 chat-context-bar） | 每轮 poll 由上下文栏计算回写 |
| 11 | recap 提示 | recap-hint（已禁用） | 链路保留 |
| 12 | 会话草稿缓存 | **voice-input.js**（错位） | oninput 写入 / 重建回填 |
| 13 | 焦点与光标保持 | input-render | 重建前后记录/恢复 |
| 14 | 打断粘性状态机 | persistent-input + runtime-status 通知栏联动 | interrupt 请求发出 → 粘性到 call 终态 |
| 15 | 线程寻址输入 | persistent-input | 对话有 threadId 即走 `submitThreadInput`（服务端网关判接受性） |
| 16 | follow-latest 视口联动 | 提交成功后强制开启 | chat-viewport mutation 通知 |
| 17 | 侧栏 agent 列表副作用 | persistent-input 提交/打断后调 `renderAgentList()` | 乐观 calling 标记 |
| 18 | 桌面通知权限申请 | persistent-input 提交时申请；desktop-notify 拥有状态 | 首次发送（用户手势内） |
| 19 | 通知状态栏联动 | interruptAgent 直接操作 `#notification-status` DOM | 跨模块 DOM 直改 |

物理捆绑 ≠ 契约。重构应把上表每行拆成独立组件/领域，只保持 §5–§9 的可观察行为。

## 5. 组件显示需求

### 5.1 常驻输入条（persistent）

- 显示条件：chat surface 激活 + 选中 runtime + 非 readonly + 无 pending 请求（或有本地排队输入）。
- 组成：textarea（placeholder i18n、Enter 提交、高度自动增长上限 200px）+ 工具栏（attach / 模型 / 思考 / 语音 / 发送-停止）。
- 发送-停止按钮三态：send（空闲）/ stop（calling 或提交乐观态）/ stop+busy（打断中，粘性）。
- 无 runtime 选中时不渲染。

### 5.2 请求卡（requests 模式）

- 同款工具栏（复制粘贴的两份模板之一，重构可合一），textarea id=`input-<requestId>`。
- footer 渲染请求 actions（过滤 rollback/compact 两个内部动作）。
- 50ms 后自动聚焦、光标到末尾、无草稿时回填 `initialValue`。
- 每张卡绑定渲染时 runtime；提交以绑定 runtimeId 为目标。
- 文本租约与运行态互不替代：后台唤醒时可能仍有等待真人输入的文本租约。请求卡与常驻条共用发送/打断/正在停止按钮；运行中空输入点击打断，有文本或附件时仍按绑定端点提交。不能因请求卡在场就固定显示发送。

### 5.3 选择卡（choice）

- 使用独立于 `#user-input-container` 的 `#choice-input-container` 渲染；显示期间隐藏常驻 composer，关闭后恢复。
- 逐题问答：题号进度、≤4 选项 + 可选自定义输入、上下文背景侧栏（收起/展开）、进度提示。
- 键盘：↑↓ 选选项、←→ 切题、Enter 确认、Esc 跳过并打断；textarea 内光标不处边缘时方向键归文本编辑（智能边界）。
- 临时收起为 mini 按钮（显示进度 n/m），点击展开；点击容器空白处也折叠。
- "跳过并打断"：本地立即标记 rejected + 恢复普通输入面（不等网络），后台发 interrupt。
- 状态（已选、自定义文本、折叠态、题号）按 requestId 存续，跨重绘保留。

### 5.4 队列气泡栈

- **viewer 排队气泡**（call 间排队）与**线程暂存气泡**（Thread Inbox pending）同栈渲染、样式变体区分语义。
- 双源：本地乐观气泡（发送后立即出现）+ 后端真实队列同步（每轮 poll），后端是真相。
- 文本截断 80 字符，title 全文。

"后端是真相"指气泡的**最终集合与正文**以后端快照为准（本地乐观气泡只是等待首帧快照确认的锚点，有 TTL 兜底，不是第二个事实源）。快照里的项未必都值得画成气泡：以下两条规则（及其边界裁决）是真相源之上的**展示过滤**，由同一份快照推导，不引入第二个队列事实源。两条规则都只作用于 viewer 排队气泡，线程暂存气泡不受影响。快照项转气泡文本与"待发送计数"用同一个过滤谓词，被过滤掉的项不会只在其中一处出现。

- **(a) 已领取的命令不进气泡。** 队列项带 `inputLease` 即已被运行时领取、正在执行，不再属于"等待领取"，因此不画气泡、不计数（既有行为，语义见 [ADR-0047](../adr/0047-thread-succession-command-recovery-semantics.md) 的排队气泡投影补记）。依据：claim 只在项上标记 `inputLease`、不移除队列项，ack 要等含该消息的会话快照落盘，所以快照在 claim→ack 窗口内仍含该项（ADR-0047 claim/ack 状态机语义）。空闲发送时这个窗口可达数百毫秒，照实渲染就是"消息发出去之前先卡一下"的观感。项仍在快照中这一事实不受过滤影响：乐观锚点照常确认，迟到回执照常不重复入队。
- **(b) 正由临时消息行代表的命令不进气泡。** 队列项尚未被领取、仍在等待领取，但前端有一行临时消息行按命令 ID 绑定到这条命令，则不画气泡。判定只看"当前是否有临时行绑定这条命令 ID"，按 `commandIdentity.commandId` 精确对账、不按正文——同文的另一条输入不会误压自己的气泡（`sse-client.js` 的 `isQueuedItemPendingDisplay` 与 `chat-renderer.js` 的 `threadEchoRepresentsCommand`）。在队列项仍等待领取这一前提下，临时行只在"前端记录运行时未在执行"时保留，运行时转为执行时它被撤除、代表关系随之解除（见下条），所以 (b) 的作用域与"运行时空闲"天然重合，不需要额外条件。成因：线程命令一律先入 Viewer 队列再被运行时领取，空闲发送的这条命令在领取前会短暂出现在快照里，同时临时行已经上屏；两条呈现路径若各自渲染，视觉上是"消息行 → 气泡 → 消息行"。按命令身份去重是不依赖"路径猜测"的判据：回执带回命令 ID 之前收到的队列帧可能已把这条命令画成过气泡，绑定完成后同轮投影立即重画撤销（`persistent-input.js` 的线程分支在回执返回后立即 `bindCommandId`）。直投回显不绑定命令 ID，不在此规则内；临时行本身的规则见 §6.1 第 7 条。
- **两条规则的边界由运行时状态翻转裁决。** 队列快照仍含这条命令、而前端记录运行时正在执行时，临时行让位（撤除），命令不再属于 (b)、按普通等待项重新画成气泡——执行中的输入本就该排在当前轮次之后由气泡呈现。快照里已没有这条命令时不做让位判断：那是运行时已持久确认，等权威消息替换。裁决在事件与轮询两条队列同步路径上共用同一份"按运行时的最近一次队列观察"：通道断开后不会读到停帧的事件缓存，陈旧的一帧"已领取"不能永久续期一条已作废的命令。

本行为起自 8280767c（2026-12-04，线程发送即时回显）。这条规则连同 §6.1 第 7 条的临时行，取代了 a8900ca4（2026-10-29）对线程路径的排除：当时线程投递经 bridge 转 viewer user-turn，前端无法区分直投与忙时排队，为免与排队气泡重复，线程路径干脆不做回显。现在改由命令身份对账解决——临时行只代表自己那条命令，(b) 只压它自己的气泡，重复呈现的分辨依据从"路径猜测"变成"命令身份"。

### 5.5 meta bar（输入卡上方元信息条）

- **计时胶囊**：runtime calling 期间显示"已运行 X"；空闲且有上次结束时间时显示"上次对话 X 前"；仅 chat surface 显示。运行起始时间以运行时快照确认（快照未达时本地兜底，首个有效快照可回拨纠正，防旧值回拨）；1s 定时器刷新（模块加载即启动的 `setInterval`）。
- **上下文压力 chip**：上下文用量 ≥ 压缩阈值 100% 时出现在输入卡顶部，回落自动消失。数据源是上下文栏每轮 poll 的计算，无独立状态机。
- **recap 提示**（当前禁用）：链路保留，行为=不显示。

### 5.6 模型 / 思考强度选择器

**模型按钮**：

- 文案显示当前生效 preset 名；优先级：overview 快照 `presetName` > agent 配置默认；合成名 `__default__` 时显示 overview 的实际 modelName。
- 下拉列表按会话命名空间拉取（缓存按会话身份失效）；项显示名称、视觉支持图标、上下文长度（K）。
- 切换：loading → success（显示实际切到的模型名）/ error toast；成功后清思考强度覆盖、刷新 preset、同步上下文栏。
- 寻址用宿主 agent id（非 viewer 子 UUID），携带 sessionId/runtimeId。

**思考强度按钮**：

- 当前模型不支持思考 → 按钮禁用（半透明 + "不支持思考" + title 提示），点击无响应。
- preset 列表未加载时显示中性文案"思考强度"并异步回源（不得误报"不支持思考"，不得无限 fetch 循环）。
- 档位表按协议（openai/anthropic）区分；首项"默认（预设）"清除覆盖。
- 当前值来源优先级：本地乐观缓存 > overview 快照 > preset 默认。
- preset 缓存按会话身份失效（远程会话取远程自己的列表）。

### 5.7 语音按钮

见 §6.7。

### 5.8 slash 浮层

独立组件（document 级监听，与输入框解耦，移除该模块系统照常工作），与 composer 仅共享 `.user-input-textarea` class 契约。行为见 §6.9。

## 6. 交互行为契约

### 6.1 发送（常驻输入框）

1. Enter（无修饰键、非组字、非长按重复）与点击发送共用一个提交入口。Ctrl+Enter / Shift+Enter 保留换行；斜杠菜单有可选项时，第一次 Enter 选择命令。Enter 不停止 Agent。
2. 正文、图片、引用和待发送技能任一存在即可发言。只发图片或引用时，`text` 用 `' '` 占位。
3. 提交时立即取走发起对话的正文、图片、引用和已选技能。输入框可继续写下一条，按钮在提交期间显示发送中，不接受重复提交或停止。桌面通知仍在用户手势内申请。
4. 附件准备和投递只读本次取走的内容。技能短名只拼进请求正文，`capabilityActivations` 随同一条消息投递，消费消息的运行时负责激活。线程按 `threadId` 投递，准备期间换头不取消发送；主动离开发起对话时，如果请求尚未发出，就取消本次投递。独立 Session 走带幂等键和 `operationId` 的 `/user-turn`，会话身份已知时同时携带发起时的 `sessionId`。托管会话的重投以 [ADR-0065](../adr/0065-runtime-status-and-interrupt-semantics.md#独立会话的输入重投) 为准。
5. 成功回执不写输入框、草稿缓存或附件。线程已接收但未送达时提示已暂存；独立 Session 的 `/user-turn` 须同时返回 HTTP 成功、`success: true` 和已知的 `delivery`，才按结果展示排队或直投反馈。仅有 HTTP 2xx 不算已接收。发起视图仍有效时才更新该视图的跟随和回显。线程路径在回执之前就已上屏的临时行不属于回执反馈，规则见第 7 条。
6. 确认未发送时，只向原对话的空草稿归还整条消息。原对话已有新草稿时保留新草稿，提供手动取回的入口。网络中断或响应无法确认是否送达时，不自动归还或重发；提示核对记录，仍可手动取回。
7. **线程路径的即时回显（临时行）**。仅线程寻址发送（按 `threadId` 投递）有临时行；独立 Session 的 `/user-turn` 直投回显保持既有行为（按正文与附件对账），不在此规则内，但其呈现与临时行共用同一构建函数，自 8280767c 起同样与正式行一致（此前更淡、无复制图标）。本行为起自 8280767c（2026-12-04），取代 a8900ca4（2026-10-29）对线程路径的排除，缘由见 §5.4。
   - **挂载时机**：在发起线程输入请求之前挂载，前提是 chat surface 处于活动态、存在可接收的运行时，且前端记录它当前未在执行。运行时在执行、或线程尚无运行时（等待表面，输入进 Thread Inbox 暂存）时不挂载，呈现与引入回显前一致。挂载自身失败只清理半成品、恢复空会话占位并记录，不得进入提交链（否则这次发送会按"已发出但结果未知"收尾，而请求实际未发出）。
   - **呈现**：与正式 user 行同结构、同内容——Markdown 正文、图片缩略图、技能/会话/主题三类 chips、角色徽标、复制图标、时间分隔线预画（按保守余量预判是否出线）；行类名仍是 `message-row user`。不新增文案、样式或效果，回显不比正式行淡。"编辑此轮"不画：它按 transcript 下标回退，临时行没有权威下标。复制图标取临时行自己呈现的正文。正式行的 chips 由紧邻其前的系统消息 tag 派生（技能激活行用框架已有的 `{ kind: 'skill-activation', skill }` 标签，Claw 不改写入端；三类 tag 契约与位置归属规则见 [frontend-rendering-patterns.md §2a](../reference/frontend-rendering-patterns.md)），临时行与正式行共用同一批渲染函数与同一顺序（技能 → 会话 → 主题），保证替换时观感不跳变。
   - **权威性**：只存在于 DOM，不写 `currentMessages`、不进渲染签名、不进模型上下文。全量重建不会把它物化成消息行：欢迎态下临时行可见期间欢迎页不重建，它一直留在容器里（见本条「与欢迎页的关系」）；上下文键变化则视为切换对话，直接撤除；同一对话内若有全量重写把它冲掉，残留登记在下一次对账时按连接状态清理。增量追加也不把它当作已有历史行。
   - **收敛**：只认权威消息的命令身份——用户消息的 `inputReceipt.commandId` 等于临时行绑定的命令 ID（线程来源消息也可由 `source === 'thread'` 且 `sourceRef` 等于该命令 ID 表达同一身份）。正文或图片相同不算确认；发送钩子改写正文后，仍按命令身份收敛。
   - **撤除**：未送达、仅进 Inbox 暂存、被拒、回执缺 `commandId`、发起视图已失效（切走对话、上下文键变化），以及等待领取期间运行状态转为执行（让位给排队气泡，见 §5.4）时撤除。撤除交回既有错误提示与排队投影，不留下冒充对话的残留行。
   - **有界生命周期**：命令 ID 绑定后给 8 秒宽限，每次观察到此命令仍被运行时持有（`inputLease`）则续期；命令离开队列后不再续期。到期先按权威消息复查，仍未到达且已不被持有即判作废并移除；移除时若它的气泡正被压住（§5.4 (b)），队列投影按最新快照重画，仍在等待的命令重新出气泡。这段"不在队列、不在消息里"的窗口是合法的：命令离开队列表示运行时已持久确认，而权威用户消息要等 onAdmitted 上报与 CallStart 钩子跑完才推送（典型 <1s，尾部数秒）。宽限期只覆盖这段不可见窗口——没有更早的信号能说明"这条命令还会不会变成消息"，所以用队列事实加到期复查来界定。到期仍被持有说明这一轮尚未终结（如准入被拒后延迟、等待用户决定），继续宽限；宽限耗尽仍未成为消息，说明这一轮在推送之前就结束了（准入期间停止、钩子抛错、准入被拒）。
   - **与欢迎页的关系**：临时行可见期间欢迎页不重建；最后一条临时行撤除且会话仍无对话消息时恢复欢迎页。

### 6.2 请求卡提交（`POST /input`，kind: text）

- 携带渲染时绑定的 `requestId` + runtimeId（`kind: 'text'`，含 images payload）。
- 成功：乐观清空 inputRequests 并重建输入面；follow-latest 窗口开启；乐观标记 calling；侧栏刷新；后台 poll。
- 卡片绑定渲染时 runtime：提交过程中切换会话，成功结果绝不写进新会话视图。
- 提交失败且当前会话属活跃线程：兜底落 Thread Inbox（带图片时不兜底，保留输入重试）。
- 全部失败：归还 slash 激活，输入保留供重试。

### 6.3 动作按钮（kind: action）

- 请求卡 footer 按钮 → `kind: 'action'` 提交；成功后乐观清空 + follow-latest + calling 标记，同请求卡。

### 6.4 打断（stop 按钮）

- 停止针对点击时所见的原轮。请求在途或已受理且原轮尚未结束时，中间的 `callActive:true` 不解除停止中的按钮状态。未受理、结果未确认或原轮已结束时，解除乐观状态，继续按运行时事实显示，不把断线显示为已停止。
- 发送前在当前标签页保存操作 ID、原运行时地址和目标。显式拒绝显示未受理；断线、无可用回执或受理未确认则保留原操作。刷新后自动只查询原回执，不重新提交；暂时查不到时可点「查询回执」。对同一目标显式重试未确认的停止复用原操作 ID；原操作确认后，另一次明确的停止才使用新 ID。
- 找回的回执分别显示宿主受理及取消条数、执行端是否确认接手、原轮实际结局。队列以宿主账本和队列同步结果为准，不由点击或回执查询清空。
- 打断优先于语音状态：录音中点停止 = 打断 Agent，不改写为"停止录音并发送"。

### 6.5 键盘

- Enter 提交 / Ctrl+Enter、Shift+Enter 换行（persistent 与请求卡一致）。
- slash 菜单激活（有可选项）时：Enter/↑/↓/Tab/Esc 归菜单（capture 拦截）；空态/关闭时归输入框（`/` 文本当普通消息发送，发送路径对 slash 零感知）。
- 选择卡：↑↓ 选项、←→ 切题、Enter 确认、Esc 跳过并打断（智能边界见 §5.3）。

### 6.6 图片附件

- 入口：粘贴图片、文件选择。>10MB 拒绝（console 提示）。
- 选择后立即本地 data URL 预览 + 静默后台上传（用户无感知）；发送前等待全部上传完成，消息携带服务端 path。
- 预览跨重建恢复；可单个移除；提交时移出编辑区。
- Thread Inbox 不支持图片：快路径显式报错（保留输入与图片）；槽位路径带图片时不兜底。

### 6.7 语音输入

- 麦克风按钮 → toggle：录音中再点 = 停止；停止中/转写中忽略新启动。
- 未配置 ASR → alert 引导设置；非安全上下文 → 明确提示（SSH 端口转发场景引导 localhost）。
- 录音中：按钮 recording 态 + 开始/停止音效（Web Audio 预解码低延迟，首次回退 HTMLAudio）。
- 录音中点发送/Enter = 停止录音，转写完成后自动发送（意图跨重绘保留）。
- 转写中：发送按钮禁用（voice-disabled）、语音按钮转圈；Enter/点击发送不再触发提交或打断。
- ASR 失败：5xx/429 指数退避重试 2 次；4xx 直接报错；alert 提示。
- 转写结果插入光标位置并写入草稿缓存。
- **跨会话行为**：转写完成时会话已切 → 结果暂存，切回该会话时注入光标位置；录音中已点发送的自动发送跨会话直接 POST 原 agent（拼接原会话草稿文本），失败回滚到草稿 + error toast。
- 渲染重建边界：同会话 persistent↔requests 重绘保留录音（按钮引用重绑）；会话切换/离开输入面才取消录音。
- 录音期间切换会话（权限弹窗期）→ 立即释放麦克风放弃录音。

### 6.8 队列气泡

- 双源同栈：**线程暂存**（交接窗口/非 head 暂存）+ **viewer 排队**（call 间排队），样式变体区分。
- 本地乐观（发送后 delivery=queued）+ 后端真实队列同步（每轮 poll，in-flight 去重）双源，后端是真相。
- 快照到气泡不是逐项直出：已领取（`inputLease`）的命令、以及正由临时消息行代表且运行时未在执行的那条命令不进气泡，规则与依据见 §5.4。
- 停止后同步宿主队列；新入队与不属于取消范围的输入不因页面刷新或重试清空。

### 6.9 模型/思考强度切换

见 §5.6 显示契约。交互补充：切换成功后清思考强度覆盖缓存、刷新 preset 列表、同步上下文栏；失败仅 error toast，按钮显示不变。

### 6.10 slash 命令

- 触发：任一 `.user-input-textarea` 内容以 `/` 开头 → 浮层（宿主命令 + 会话命令动态拉取）。
- 键盘归属：菜单有可选项时 Enter/↑/↓/Tab/Esc 归菜单（capture 拦截）；空态/关闭时归输入框。
- invoke 型：执行控制动作，绝不构造 user-turn；prompt 型挂 pill 随消息流动（`capabilityActivations` 随 user-turn 提交，失败归还）。
- 输入框被重建时浮层跟随当前 live textarea。

### 6.11 选择卡交互（choice request）

- 逐题问答：进度 n/m、选项上限 4 + 可选自定义输入、上下文背景侧栏（收起/展开）、键盘（↑↓ 选项、←→ 切题、Enter 确认/下一题、Esc 跳过并打断）、临时收起为 mini 按钮（显示进度 n/m）、点击容器空白折叠。
- "跳过并打断"：立即恢复普通输入面（不等网络），后台发 interrupt。
- 提交：逐题记忆，最后一题提交 `kind: 'choices'` + 汇总文本；目标 runtime 绑定渲染时的 lease。
- 自定义输入 Enter 确认、Shift+Enter 换行。

### 6.12 回退对话框与压缩

- 消息行"编辑此轮"按钮显隐 = 存在 rollback 请求 + 该轮可回退（runtime 提供 availableCallIndices 时按其过滤；handoff seed 消息永不可回退）。
- 对话框渲染于 `#choice-input-container` 独立交互面（与选择卡同款），打开时常驻 composer 隐藏但保留节点、输入面渲染冻结（`_rollbackDialogOpen`），关闭后恢复。
- "回退到此轮" → 动作提交（只带轮次号）。被接受后，被回退那轮的完整草稿由页面从对话记录里捕获并写回 composer：正文（剥掉发送时拼进去的 pill 短名前缀）、技能 pill、图片（以图片库引用重建，不重传）、会话 / 主题 / 文件引用；每一项在还原时刻重新判定有效性，失效的不还原并以一条 toast 列出。输入框已有内容或已挂附件时整体跳过，不做部分合并。不随动作交给运行时，见 ADR-0035 的 2026-11-26 与 2026-12-16 修订。"从此处压缩" → 进入会话内压缩状态（压缩状态卡 + 计时，禁输入，仅对发起 runtime 生效），完成后自动恢复输入。

## 7. 状态保持与恢复契约

| 状态 | 契约 |
|---|---|
| 未发送草稿 | 按 sessionKey 缓存；跨重建和切换按归属恢复；提交时取走原草稿；oninput 实时写 |
| 焦点与光标 | 重建前焦点在输入 textarea 内 → 重建后恢复焦点+光标位置；不抢占他处焦点 |
| 语音意图 | 录音中点发送的自动发送意图跨重建/重绘保留；跨会话自动发送指向原 agent |
| 语音结果 | 会话切换期间完成的转写暂存，切回注入 |
| 图片附件 | 预览跨重建恢复；提交时移出编辑区 |
| 排队气泡 | 本地乐观 + 后端真实双源，后端同步是真相；气泡集合按 §5.4 的展示过滤从快照推导 |
| 线程即时回显 | 只存在于 DOM（不写 `currentMessages`），按命令身份收敛，有界生命周期（§6.1 第 7 条） |
| 选择卡状态 | 跨重绘按 requestId 保留 |
| 打断粘性态 | 请求发出后到 call 终态前不可恢复 |
| 计时起始 | 快照未到用本地时间兜底，首个快照回拨纠正，确认后只接受更新值 |

## 8. 刷新触发源（重构必须保持"事件→显示"映射）

输入面显示由以下事件驱动（当前实现为 19 处手动调用 + 签名比对去重；重构可收敛为单一状态映射，但事件覆盖面不得减少）：

| 事件源 | 触发什么 |
|---|---|
| poll 每周期 | inputRequests JSON 变化 → 重渲染输入面；队列同步（拉 `queued-inputs`）；计时胶囊（1s 独立定时器）；压力 chip（随上下文栏） |
| 会话切换/加载 | 输入面随会话视图整体重渲染；草稿按新 sessionKey 恢复 |
| 主视图渲染 | 每次都附带输入面重渲染（容器空态/模式对齐） |
| runtime calling 状态翻转 | 按钮三态 + 输入面模式翻转时重渲染 |
| 提交成功（三条路径） | 乐观清空 inputRequests + 重建 + follow-latest + calling 标记 |
| 选择卡交互（选项/收起/展开/拒绝/切题） | 重渲染选择卡 |
| 回退对话框关闭 | 恢复输入面 |
| generative-ui input 型 action 提交 | 乐观清空请求 |
| 打断发起/失败 | 按钮粘性态 + 通知状态栏过渡态 + 队列清空 |
| 队列后端同步 | 气泡增量更新（签名比对） |
| 会话可见性恢复（tab 前台） | 强制刷新 calling 状态与通知状态（后台节流可能错过状态迁移） |

## 9. 错误与降级路径（契约）

| 场景 | 行为 |
|---|---|
| 常驻输入框发送失败或未确认 | 保留后续草稿；原草稿的归还与手动取回见 §6.1 |
| 槽位投递失败且属活跃线程 | 兜底落 Thread Inbox（带图片时不兜底，保留输入） |
| Thread Inbox 不支持图片 | 显式报错（快路径 throw / 槽位路径拒绝兜底），绝不静默丢弃附件 |
| 打断请求失败 | 回滚 interrupting 态 + error toast；成功请求无超时回滚（必须等 call 终态，防"假恢复"） |
| ASR 失败 | 5xx/429 退避重试 2 次；4xx 直接报错；alert 提示 |
| 语音模型未配置 | alert 引导设置 |
| 麦克风不可用/非安全上下文 | 明确提示（含 SSH 端口转发场景引导） |
| 附件上传失败 | 预览保留（本地 data URL）；发送时不携带未成功的图片 |
| preset 加载失败 | 模型下拉不渲染；思考强度显示中性文案（不误报"不支持思考"）；不陷入无限 fetch |
| 模型/思考切换失败 | loading → error toast，按钮显示不变 |
| 语音跨会话自动发送失败 | 文本回滚草稿缓存 + error toast |
| slash 会话清单拉取失败 | 仅会话命令缺席，宿主命令可用，下次唤起重试 |

## 10. 耦合盘点（重构解耦地图）

当前输入区物理上捆绑了以下领域（各行的**可观察行为**是契约，物理归属不是）：

| 捆进来的东西 | 当前宿主 | 数据/状态真相在 | 与 composer 的真实关系 |
|---|---|---|---|
| 文本输入 composer | input-render / persistent-input | DOM + 草稿缓存 | 本体 |
| 发送/停止/打断按钮 | persistent-input | runtime calling 状态 + 本地乐观 | Agent 生命周期控制，非输入 |
| 队列气泡栈 | persistent-input | 本地乐观 + 后端 `queued-inputs` | 排队语义，非输入 |
| 计时胶囊 + 1s 定时器 | persistent-input（模块加载即启动） | 运行时快照 callStartedAt | 运行状态展示，非输入 |
| 图片附件 + 后台上传 | persistent-input | 模块内 `_pendingImages` | 消息组装，非输入 |
| 模型选择器 | input-model-switcher | overview 快照 + preset 缓存 | 模型热切换，非输入 |
| 思考强度选择器 | input-model-switcher | 乐观缓存 > overview > preset | 模型热切换，非输入 |
| 语音输入完整生命周期 | voice-input | voice-input | 独立域，恰好挂在工具栏 |
| 会话草稿缓存 | **voice-input.js**（错位） | voice-input | 纯 composer 状态 |
| slash 浮层 | slash-menu（document 级，已解耦） | slash-menu | 仅共享 textarea class 契约 |
| 上下文压力 chip | persistent-input（渲染）| chat-context-bar（计算） | 数据源在上下文栏域 |
| recap 提示 | recap-hint（已禁用） | recap-hint | 禁用状态 |
| 焦点/光标保持 | input-render | DOM | 重建的对抗性补丁 |
| 打断粘性状态机 | persistent-input + runtime-status | runtime-status | 通知栏直改 DOM |
| Thread Inbox 路由 | 提交路径内联 | thread-store | 提交路由语义 |
| follow-latest 视口联动 | 提交成功回调 | chat-viewport | 副作用联动 |
| 侧栏 agent 列表刷新 | persistent-input 提交/打断后 | sidebar-render | 跨域副作用 |
| 桌面通知权限申请 | persistent-input 提交时 | desktop-notify | 用户手势依赖 |

解耦方向（重构时）：composer 本体只保留"文本输入 + 草稿 + 发送意图"；其余各自成为独立组件，通过明确的契约（事件/订阅）接入，而不是共享一个 796 行模块的隐式全局。

## 11. 非契约（实现细节，可自由改动）

- 整块 `innerHTML` 重建 + 签名比对的渲染方式（重构目标即消灭它；但消灭后 §7 的恢复契约必须等价成立——理想情况是"无需恢复"）。
- 19 处 `renderInputRequests` 手动调用点与手动 `lastRenderedInputSignature = ''` reset 协议。
- inline `onclick` 与 window 全局函数导出。
- 两份复制粘贴的 toolbar 模板与重复 DOM id。
- 50ms/30ms/150ms setTimeout 节奏、150ms 下拉关闭动画。
- 队列气泡签名字符串格式、签名比对机制本身。
- 草稿缓存住在 voice-input.js 的物理位置。
- `getRuntimeContextKey` 作 sessionKey 的实现（保持"会话身份稳定可缓存"契约即可）。
- 事件→显示的映射实现（只要 §8 的事件覆盖与显示结果不变）。

## 12. 已知怪癖（不得恶化，允许改善）

1. "已发送文本不残留、不复活"是硬契约（当前靠 live 元素重查 + sessionKey 校验实现）。
2. 录音边界是 sessionKey 而非 DOM：同会话重建保留，跨会话取消。
3. 打断粘性：请求发出后任何中间轮询不得把按钮恢复成 send；失败才回滚。
4. 排队气泡"本地乐观 + 后端真相"双源，同步以后端为准；气泡是从快照推导的投影，已领取的项与正由临时行代表的项不出气泡（§5.4）。
5. slash 键盘归属是 capture 拦截，优先级高于输入框键盘处理。
6. stale check 只信同步设置的 `currentRuntimeAgentId`；`allAgents` 派生值会暂态错位。

## 13. 验收清单

- [ ] 七种模式（hidden/readonly/compacting/choice/requests/persistent + 回退对话框接管）显示条件与 §3 矩阵一致
- [ ] Enter / Ctrl+Enter / Shift+Enter 语义；请求卡与 persistent 条行为一致
- [ ] 发送三态按钮（send/stop/interrupting）状态机正确，中间阶段不伪装 idle
- [ ] 提交三 delivery（direct/queued/thread_queued）+ 请求卡 `/input` 行为不变
- [ ] 图片附件全流程 + Thread Inbox 拒绝语义
- [ ] 语音全流程（录音/停止/转写/自动发送/跨会话暂存注入/重试）
- [ ] 草稿跨重建、跨会话保持与清理；已发送文本不复活
- [ ] 焦点与光标恢复（不抢占他处焦点）
- [ ] 队列气泡双源同步与样式区分；已领取与临时行代表的命令不进气泡（§5.4）
- [ ] 线程发送临时行：挂载时机、与正式行同构呈现、命令身份收敛、撤除与 8 秒有界生命周期、欢迎页不重建（§6.1 第 7 条）
- [ ] 计时胶囊两形态 + 刷新回拨纠正
- [ ] 模型/思考强度选择器显示优先级与禁用逻辑
- [ ] slash 键盘归属规则
- [ ] 选择卡键盘导航、折叠/展开、跳过并打断
- [ ] 回退对话框冻结输入面；"从此处压缩"状态卡与自动恢复
- [ ] 上下文压力 chip 出现/消失
- [ ] 会话切换：草稿不串、语音暂存注入、跨会话自动发送指向原 agent
- [ ] 所有错误路径（toast/归还激活/输入保留）行为不变
- [ ] 打断粘性态不被中间轮询破坏
