# ADR 0035：正常输入与输入租约解耦——composer 单一 user-turn 通道

- 日期：2026-10-29
- 状态：Proposed
- 关联：[ADR-0031 后台工作与领域 Shell](0031-background-work-and-domain-shell.md)（sourceRef 输入身份）、[ADR-0032 编程小助手线程驱动](0032-programming-helper-thread-driven.md)（线程输入域）、[docs/reference/frontend-rendering-patterns.md](../reference/frontend-rendering-patterns.md)（输入面渲染契约）

## 背景与问题

前端存在两套几乎同构的消息提交编排：`persistent-input.js` 的 `submitQueuedInput`（POST `/user-turn`）与 `input-helpers.js` 的 `submitInput`（POST `/input` + requestId）。这不是一次设计的产物，而是历史叠加：

1. 2026-05-11 公开发布（`f9164f1f`）：只有回答式输入——agent 挂 input request，用户作答，提交 `/input` 回填。
2. 2026-05-24（`71400615`）：为支持 calling 期间排队发言，新增常驻输入框与 `/user-turn` 通道。原路径未退役。
3. 2026-07-04（`bd77df2d`）：两路径随 app-main.js 拆分固化为两个模块文件。此后每个横切功能（图片、会话引用、线程路由）都双写两遍。

概念错位的根源在宿主侧：`run-prebuilt-agent.js` 的 `runInputLoop` 在 agent 空闲时**常驻挂起一个文本 input lease** 等待输入（`getUserInputEvent`）。用户的"正常发言"在空闲时实际是**回填这个挂着 lease 的提问请求**；只有 agent 忙时（lease 不在场）才走真正的 user-turn 排队通道。同一个用户行为在两套协议间按 agent 状态自动翻转，工单 036 的 composer 常驻化让翻转在视觉上无缝，用户无法感知——但代码里它始终是两份。

事故实证（2026-10-28，三层连续缺陷）：线程域图片方言不匹配（服务端 400 "text must be non-empty"）之后，前端两个入口的线程直投分支各漏一处图片桶清理（缩略图滞留、残留图重复带出）。三层缺陷全部发生在双写拷贝区。

## 决策

### 1. 输入通道语义三分，各归其位

| 通道 | 语义 | 承载 |
|---|---|---|
| `/user-turn`（经 server `deliverUserInput` 网关） | 对话轮次：真人主动发言 | 空闲直投、calling 排队、线程域路由；图片、会话引用、能力激活随行 |
| lease 应答（`/input` + requestId） | 对挂起请求的回应 | choice 选择（`ask_user_choice` 工具，call 中挂起）、rollback / compact 操作决策（宿主 actions 回填） |
| viewer 邮箱（queue-input） | 排队与机器通报 | reminder / resume kind、消费循环（`passiveMailboxLoop`） |

**正常输入只走 user-turn**。lease 协议专职请求应答，不再被宿主 inputLoop 挪用为空闲期的正常输入通道。

### 2. composer 不再按 lease 翻转端点

输入面九级优先级矩阵中第 7 级 `requests` 模式退役：composer 恒为 persistent 形态、恒经 `submitQueuedInput` 提交。空闲、排队、线程三态的**端点与协议仲裁**由 server 网关与 viewer 完成（前端不感知协议切换）；线程域的即时拦截判定（交接窗口改投 Thread Inbox 的即时暂存反馈）仍在前端 `submitQueuedInput` 内，server input-gateway 是兜底真相，两者不冲突。`submitInput` 的文本提交编排（`_submitInputInner`）随之退役。

requests 渲染管道上挂着两条与"回答请求"无关的伴生反馈，随模式退役迁移到 persistent 渲染主干（前端内搬移，协议不动）：**输入动作失败提示**（rollback / compact 执行失败原因随下一次 lease actions 广播，`_notifyLeaseActionError` 原在 `renderRequestComposer` 内触发）改为 lease 到达即查；**草稿回填**（宿主 `setNextDraftInput` 经下一轮 lease `initialValue` 回传的 rollback 草稿，`user-input/index.ts` `initialValue: request.initialValue ?? nextDraftInput`）改为 persistent composer 按 requestId 去重回填，仅当前无草稿时写入，不覆盖用户已输入内容。（草稿回填一项已被文末 2026-11-26 修订取代：预填归页面，不再经 lease 回传。）

**协议层零新增**：viewer `submitUserTurn` 已内置三段式路由——choice lease 挂起时 409（`input_mode_conflict`）；文本 lease 挂起时自动转换为该 lease 的应答（`delivery: 'input'`，`createTextInputResponse` 保留 images / capabilityActivations / metadata / sourceRef 全字段）；无 lease 时入邮箱排队（`delivery: 'queued'`）。本决策只是把前端的通道选择从 `/input` 切到 `/user-turn`，对宿主 inputLoop 完全透明（它收到的应答形态不变）。

### 3. lease 协议保留，三个既有消费者不动

- **宿主 `runInputLoop`**：零改动，照常在空闲时挂文本 lease。空闲发言经 `/user-turn` 由 viewer 回填给它，行为等价。这是**终态定性**：空闲常驻 lease 不是待治理的欠账——mailbox 路线会同时失去 actions 通道（rollback / compact）、`setNextDraftInput` 草稿回传（已被文末 2026-11-26 修订移除）与 `/exit` 会话关闭语义，属结构性不可替代；三段式路由落地后常驻 lease 对前端完全透明，不再产生外部复杂度。后续不再规划 inputLoop 退役。
- **choice 卡**（`choice-input.js` 独立渲染面）：不动。`UserInputFeature` 工具面只有 `ask_user_choice`，它已是"提问归属工具卡"的正确形态。
- **rollback / compact 操作**：继续以 actions 挂在空闲 lease 上（`getNextTurnActions`），前端 `rollback-dialog` 经 `submitInputAction` 走 `/input` 回填。这是合法的请求应答语义（宿主请求用户决策），不迁移到独立 IPC。

### 4. choice 挂起时的 409 兜底

choice lease 挂起期间提交 user-turn 会被 viewer 拒绝（409 `input_mode_conflict`）。矩阵第 5 级 choice 模式优先接管输入面，正常路径下用户没有发言入口，409 只出现在弹出竞态窗口；前端将 409 转为"请先完成选择"提示，不静默失败。choice 接管时 composer 仅隐藏不销毁，竞态窗口用户已敲的文本与附件原地保留，choice 完成后可继续编辑发送。

## 不做清单（显式边界）

- 不改框架（AgentDev）、宿主（`run-prebuilt-agent.js`）、server 协议——三段式路由已存在。
- 不建设"文本提问工具卡"——`UserInputFeature` 没有文本提问工具，choice 卡已覆盖全部工具提问。
- 不迁移 rollback 到独立通道——lease actions 是合法请求语义，迁移是复杂度转移而非减少。
- 不动 `.protoclaw-boot.mjs` 引导路径（`getUserInput` 一次性引导输入）。
- 不做双端点共享编排的"适配器统一"——被本方案取代：单通道后无从共享。

## 依据与实施入口

- viewer 三段式路由：`AgentDev/packages/viewer/src/viewer-worker.ts` `submitUserTurn`（choice 409 / lease 回填 / 邮箱排队）。
- 宿主 inputLoop 与 actions：`scripts/run-prebuilt-agent.js` `runInputLoop` / `getNextTurnActions` / `runtime-summary.js` `handleInputResponse`。
- server 网关：`server.js` `/api/agents/:agentId/user-turn` → `deliverUserInput`（线程域路由已在 ADR-0032 语境落地）。
- 前端退役面：`public/src/modules/input-composer.js`（`resolveInputSurfaceMode` 第 7 级、`readInputSurfaceModeState` 的 `hasRequests` 状态源、`applyComposerMode` requests 分支与 lease footer——footer 因动作过滤契约恒空，无功能损失）、`input-render.js` requests 分支（签名函数、渲染分支、`renderRequestComposer`）、`input-helpers.js` `_submitInputInner` 与 `_submitInputViaThread`（仅被前者调用）、`voice-input.js` requests 提交分支与 `_shouldPreserveVoiceInputForRender` 的 `'requests'` 枚举项（`submitInputAction` / rollback 查询纯函数保留）。
- 测试迁移：`test/frontend-input-composer.test.js`、`test/frontend-input-convergence.test.js` 的 requests 模式断言；行为锁定新增"composer 恒 persistent 端点"。

## 被否决的替代方案

- **双端点共享编排（适配器）**：保留 requests 端点，抽取公共提交逻辑注入端点差异。只减拷贝，概念错位仍在；模式翻转、双 UI 反馈、双测试面全部保留。被"单通道"取代。
- **回答走 user-turn + 服务端自动关联 requestId**：消灭 lease 回填语义，但要求框架重设计 UserInputFeature 回填路径与等待态并发语义，跨两仓库，收益不抵风险。
- **宿主 inputLoop 退役，全走邮箱消费**：`passiveMailboxLoop` 确能承载空闲输入，但会同时失去 lease 的 actions 通道（rollback）、`setNextDraftInput` 草稿回填与 `/exit` 会话关闭语义，复杂度从前端转移到宿主，不是净减少。

## 后果

- 双提交编排消灭：`_submitInputInner` 约 260 行退役，横切功能（图片、引用、线程）不再双写；2026-10-28 事故类别（双写漏改）整体消失。
- 模式翻转及其附属复杂度消失（端点切换、绑定切换、placeholder 切换、焦点/IME 保持的翻转边界）。
- 空闲发言的服务端路径变化（`/input` 回填 → `/user-turn` 转 lease 回填）：对 inputLoop 透明，但排查输入问题时需知道新路径。
- requests 渲染管道上的两条伴生反馈（输入动作失败 toast、lease `initialValue` 草稿回填）迁移到 persistent 渲染主干，语义不变；lease 广播（`input-requests` 事件与 `inputRequests` 快照）继续作为其载体。
- `inputRequests` 快照数据保留（rollback 按钮可见性、choice 卡渲染仍消费），仅 composer 不再据此切模式。

## 验收条件

- 场景回归全绿：空闲直投发言、calling 排队、choice 问答、rollback / compact 操作（含失败提示与草稿回填）、图片（两入口合并后的唯一入口）、语音输入（persistent 路径）、线程域（PH / coder）、memo 唯一活动线程。
- 空闲发言（lease 回填路径）的反馈等价性逐项锁定：乐观回显、action button 切 calling 态、立即轮询触发（`submitQueuedInput` else 链已覆盖，断言测试固化）；输入动作失败 toast 与 rollback 草稿回填在 persistent 渲染主干可达。
- `submitInput` 文本路径、requests 模式分支删除后全库无残留引用（`submitInputAction` 除外）。
- 既有 requests 断言测试完成迁移；新增行为锁定：空闲态（lease 挂起）提交走 `/user-turn` 且收到 `delivery: 'input'` 回执。
- choice 挂起竞态窗口的 409 呈现为可理解提示，且用户已敲文本未丢失。

## 代价与实施

前端中型重构，以删除为主。分阶段实施计划见 [docs/plans/2026-10-29-input-channel-decoupling.md](../plans/2026-10-29-input-channel-decoupling.md)：① composer 端点统一与测试迁移（行为切换）；② requests 模式与翻转逻辑退役（删除）；③ 观察窗口后清理残骸。

## 修订（2026-11-26）：回退预填归页面

第 2 节把「草稿回填」列为 lease 的伴生反馈：宿主在回退后调用 `setNextDraftInput` 保管被回退消息的原文，经下一轮 lease 的 `initialValue` 回传，前端按 requestId 去重回填。这条回传路径在线程对话（[ADR-0032](0032-programming-helper-thread-driven.md)、[ADR-0047](0047-thread-succession-command-recovery-semantics.md)）里不成立，已造成缺陷——被回退消息的原文在输入框里反复出现，用户删掉、改发别的话之后仍会回来：

- 线程对话里用户的发言作为线程指令另起一轮，不应答空闲 lease；每轮调用启动时宿主撤销当前 lease（`run-prebuilt-agent.js` 的 `SessionLifecycle.start` 挂的 `callStarted` 钩子）。
- 框架 `UserInputFeature` 只在请求被正常应答时清空预填，请求被撤销时保留。原文因此随每一个新 lease 反复回传。
- 前端只按 requestId 去重，而每个新 lease 的 requestId 都是新的。

修订决策：

- **回退预填归页面。** 预填是输入框的状态，输入框只存在于页面。页面提交回退时自己把原文写入常驻输入框当前绑定的草稿位（`input-composer.js` 的 `prefillSessionInputDraft`，不覆盖已有输入），不再把原文随回退动作交给宿主；宿主不再调用 `setNextDraftInput`，回退只做状态回退与落盘。预填因此是一份普通草稿：删除或发送后，没有第二个来源能把它送回。
- 页面不再消费 lease 的 `initialValue`；按 requestId 去重的单值标记一并删除。
- 第 3 节「终态定性」所列空闲 lease 的三项用途中，「`setNextDraftInput` 草稿回传」不再成立，剩 actions 通道（rollback / compact）与 `/exit` 会话关闭两项；「被否决的替代方案」里的同一论据同步减去这一项。本修订不改变第 3 节的结论。

边界与已知影响：

- 不改框架。`UserInputFeature.setNextDraftInput` 与 lease `initialValue` 协议保留。
- 框架自带调试页（DebugHub Viewer，端口 2026）的输入卡从 lease `initialValue` 取预填文字。它面对的宿主由 Claw 托管，宿主停止调用后该页面回退不再预填。这一条按代码推断，未实测；该影响已接受。
- 预填与未发送草稿同一生命周期：页内内存，不跨页面刷新。

回归锁定：`test/frontend-input-convergence.test.js`（确认回退 → 请求体只含轮次号、原文写入草稿位 → 删除并发送 → 后续 lease 不再回填）、`test/frontend-rollback-runtime.test.js`（提交被拒绝时不预填）、`test/frontend-input-composer.test.js`（不覆盖已有输入、写入输入框绑定的槽位）、`test/rollback-semantics.test.js`（宿主不得调用 `setNextDraftInput`）。

## 修订（2026-12-16）：回退预填扩为完整草稿

2026-11-26 修订把预填定为「被回退消息的原文」写入草稿位，实际实现只写回正文文本：发送时随消息走的技能 pill、图片、会话 / 主题 / 文件引用都不回填。同一条输入在发送失败时能整体恢复（`recoverSubmission`），回退时却只剩文本，两条触发路径两套实现。

修订决策：

- **回退预填还原的是被回退那轮的完整草稿**：正文、技能 pill、图片、会话 / 主题 / 文件引用。数据来源全部是对话记录里的结构化事实（`msg.content` / `msg.images` / 紧邻 user 行的系统行 tag），不从正文解析命令，也不另存一份发送快照。
- **每一项在还原时刻重新判定有效性**——发送时合法不等于回退时仍合法。技能按当前命令清单解析，已不存在的不还原；图片以库引用重建（内容寻址、只增不删，同主机永久有效，不重传），按缩略图同一地址预取一次判定在当前主机是否可达，跨主机或已被清理的不还原；引用按形状放回各自选择器。被丢弃的项以一条 toast 列出，不静默。
- 正文里发送时拼进去的 pill 短名前缀按本轮激活过的技能集合剥掉（集合来自 tag，不是命令解析）；用户正文恰以 `/xxx` 开头而 xxx 不在本轮激活集合里的原样保留。
- 「仅当该会话当前没有草稿」扩展为整体跳过：输入框有现值、草稿槽位非空、或已挂任何附件，三者任一成立即不还原，不做部分合并。
- 写回实现与发送失败恢复合流：回退侧入口 `restoreRollbackDraft` 把库引用转成图片桶条目后，交给 `persistent-input.js` 的 `restoreDraftToComposer`（发送失败恢复走同一函数）；两条触发路径共用同一份逻辑。回退侧「记录 → 草稿」的捕获与闸门在 `rollback-draft-restore.js`，chips 的结构化读取抽成叶模块 `user-row-chips.js` 供渲染与还原共用。composer 模块在回退被接受后才按需装载——聊天渲染图不因此带上 composer 的模块级计时器与宿主面。

边界与已知影响：

- invoke 型命令不在此列：它们不进消息、没有可回退的轮次，也不产生可还原的草稿。
- 图片引用是实例内的。「图片库只增不删」仍是当前策略而非契约，将来若引入清理策略，需同步为引用补有效性校验。
- 跨主机（远程连接目标变化）的图片转存留待「上传与发送分家」独立处理，本次跳过并告知用户。
- 预填与未发送草稿同一生命周期：页内内存，不跨页面刷新（不变）。
- 回退只还原输入框这一侧。本轮写进上下文的提醒行（技能激活、引用提醒等）不随回退清理：框架 checkpoint 的边界捕获在本轮注入之后，残留会进入下一次发送的模型上下文。修复归框架，见[修复规格](../plans/2026-12-16-rollback-injected-context-pollution.md)。

回归锁定：`test/frontend-rollback-runtime.test.js`（完整草稿还原与缺失说明、输入框非空整体跳过、前缀剥离只认激活集合）、`test/p2-w1-5-slash-menu.test.js`（pill 解析与剥前缀的纯函数契约）。
