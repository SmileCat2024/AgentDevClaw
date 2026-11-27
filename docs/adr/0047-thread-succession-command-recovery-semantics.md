# ADR 0047: 线程接续的指令恢复语义

日期：2026-11-11
状态：已接受（阶段 1-5 已实施：消费判定闸与原子换头（`commitSessionSuccession`）、Viewer 持久接收队列与两层去重、claim/ack 确认协议与 fencing 身份链、入口旁路收口（HTTP / CLI / ACP 契约）、真实宿主往返验收与两仓库全量回归；各阶段实施记录见「实施顺序与范围」内标注，遗留边界在各阶段「已知边界」中显式记录）

## 背景与问题

线程接续（换棒）时，上一棒的 Inbox 指令需要判定"哪些该转交新 head"。两天内两个方向相反的生产修复：

- de4d5d03（11-05，修丢）：`delivered` 是终态且只表示"已交给 runtime"，接续发生在轮次产出终态事件前，指令永久滞留。修复引入 `requeueUnfinishedCommands`——换 head 前回收"已投递但事件流里没有 turn.completed"的指令。
- 9e71b99a（11-06，修重）："没有 completed"不等于"没有消费"。改为：该棒任一 turn 事件的 `sourceRef` / `consumedSourceRefs` 出现指令的 commandId 即视为已消费，不重放。

代码中可直接观察到根因：接续回收用 WorkThread Inbox 的 `delivered` 状态与独立 Board 的轮次事件共同判断输入是否消费；但 `delivered` 只表示 Viewer user-turn 请求被接受，事件上报是 best-effort、Board 只保留有界窗口，且退役 head 的迟到事件可能不被记录。于是没有消费引用有两种解释：输入未进入旧 runtime，或消费事实未被留存。de4d5d03 与 9e71b99a 分别暴露了把缺少完成事件解释为未完成、以及已消费引用用于防止重放的取舍；当前实现仍不能从不完整事件流证明输入未消费。

## 决策

### 1. 两层承诺——确认框架立场，不推翻

框架 Inbox 明确不承诺 LLM 副作用 exactly-once；命令身份持久化、幂等入队和可追踪投递状态，与 successor 核对现实的恢复策略分别处理不同层次的问题。Claw 采纳这一边界，同时要求接续回收不得超出现有证据作出消费判定：

- **命令接收层**：稳定 commandId / 幂等键和持久 Inbox 防止重复入箱；这是记录命令意图，不证明 runtime 已接收或执行。
- **runtime 投递与消费层**：可恢复投递和消费确认是两个独立保证。HTTP 接受只代表投递端接受请求；消费回执要有可恢复、去重且与接续可排序的持久协议。未建立该协议前，不把 `delivered` 或事件缺失解释为消费/未消费结论。
- **业务执行层**：不承诺 LLM 副作用 exactly-once。turn.completed 只代表轮次结束，不代表指令意图达成；副作用可能发生在轮次中途。消费或业务结果不确定时，由 successor 核对现实后决定继续、补做或报告无法核实。

### 2. 回收判定：只认正向消费证据，不从事件缺席推断未消费

接续时对每条退役 head 上 `delivered` 的普通指令作三分判定：

1. **已消费**：可靠关联的执行事实明确包含该 `commandId`（`sourceRef` 或 `consumedSourceRefs`）→ 不作为新输入重放。轮次完成、失败、取消本身都不是消费证明；消费引用才是。
2. **可证明未消费**：只有存在独立于 best-effort 事件窗口的权威证据，证明该命令从未进入旧 runtime 的输入队列/会话上下文，才可作为原指令重投。当前 board 事件中“没找到引用”，无论窗口为空、非空或水位看似未满，都不构成该证明。
3. **无法判定**：凡已 delivered 而没有可验证的消费证明、也没有权威未消费证明的命令，一律显式待核对；包括 board 读取失败、无事件、部分事件、裁剪、上报失败、迟到事件拒收、runtime/服务崩溃及任何来源不完整的情况。不得自动原样重放，也不得当作已完成或静默遗忘。

因此当前 board 事件只能提供“看见消费”的正向线索，不能为“没有消费”提供完备性证明。除非另有可靠完整性契约，9e71b99a 的正向识别仍可用于防重，但其反面不能推出可重投。事件窗口水位或事件条数不能证明某个 commandId 的事件没有丢失。

待核对必须是线程持久数据中的一等事实，含稳定 commandId、原指令内容/必要元数据、来源 head、判定原因与处置状态；不得只写入 `lastReason`（该字段是单一原因槽，不提供可查询待办集合或生命周期），也不得依赖临时内存、被裁剪的 board 或默认会播种的恢复指令。尚未完成消费分类的 `delivered` 命令与 unresolved 记录同受保护：在明确结清前不得被 Inbox 的终态裁剪删除；当前 `pruneCommands` 的 200 条上限不得丢弃它们。

新 head 的恢复不得依赖模型主动调用查询工具。自动接续提交时，未决清单必须作为持久化 successor 输入原子附带或以等价机制强制进入后继首轮上下文；手动免播 R3 时不得擅自启动模型轮次，但未决项必须在用户/调度方可见的线程状态和 API 中明确呈现，并可继续追踪。每项处置须通过有 commandId 的明确结果写回线程记录；新 head 查询能力是补充，不是唯一发现路径。待核对项只有在明确处置并持久化后才能结清，线程归档、重启、再次接续或通知失败不得使其消失。

自动接续通知必须取换头事务内**全部仍未结清项**，包含更早会话遗留，而非只取本次新建项；已处置项不重新通知。历史 transcript、trim 保留策略及摘要模型忠实度不能替代这项发现保障。框架 `composeNotice` 接收该完整 open 集合，事务返回的 `unresolved` 仍只表示本次新建项；手动免播仍不自动启动。此保证不授权启动扫描仅因存在 open 项就唤起 idle／failed／waiting_input 或人为暂停的会话。

这实现的是**不确定性不丢失、避免盲目重放**，不是业务副作用“不丢不重”：successor 可能无法核实外部现实，或核实本身不完整；该限制必须向调度方显式呈现，不能把模型核对当作形式保证。

### 3. 状态归属与事务边界

- **框架负责权威数据与原子状态转移。** Inbox 命令、head、接续挡板和命令投递状态都由 WorkThread 持久化；凡需要跨重启保留、参与重试/归档/接续并能被调度方查询的恢复事实，必须由同一权威模型持有。`advanceHead` 是接续提交点，必须对应一笔活动 `pendingSuccession`；没有挡板时返回 `handoff_not_started`，不得直接改写 head。`rotation_failed` 只要挡板尚存即可沿恢复路径提交。当前 Claw 先将命令改回 `pending`、再调用 `advanceHead` 是两个独立写入；补偿回滚不能消除崩溃窗口，不能作为最终正确性方案。框架应提供单一事务操作，在验证 expected head / revision、更新命令恢复判定、推进 head、清挡板时原子提交；任一步失败则整个状态不变。具体字段与迁移在实施设计中确定，不直接依赖 Claw 对 `core.store` 的内部写入。
- **应用层负责恢复策略与外部现实核验。** Claw 选择哪些输入需要 successor 核对、组织面向 Coder/其他宿主的处置流程，并将 unresolved 状态呈现给调度方；不在 Claw 另建与 Inbox 竞争的权威 ledger。框架提供持久、可寻址的 unresolved 命令事实及原始内容/来源；现有 `continuationPolicy` 只在 begin 时构造播种文本，不能假定它能读取之后才产生的不确定项。自动接续须在提交时把未决清单持久附加到 successor 首轮输入或提供不依赖模型选择的等价强制注入；手动免播接续则不得自动启动首轮，但须在 API/UI 状态上明确标记待核对并持续可见。恢复读取工具不能作为唯一发现通道。
- **事件证据只允许单向裁决。** 有可靠命令身份关联的消费记录可证明已消费；board 缺失事件不能证明未消费。只有将来存在带完整性保证的接收/消费确认协议，才可把其正向确认作为更强证据。当前 board 的水位、条数和“同一棒有其他事件”均不提供这种完整性保证。退役 Session transcript 的证据能力已核实（2026-11-11）：`Message` 仅有 `source`/`tag` 身份槽、无 sourceRef 字段；消费主路径（`agent.ts` 的 `addUserMessage` 调用点）与 busy 注入路径落用户消息时均不携带 commandId；真实 coder 会话快照全部消息零 sourceRef，全文唯一出现点是 `runtime.lastCallOutcome.sourceRef`（单槽、仅最后一轮存活）。因此 transcript 当前不构成正向消费证据，「transcript 缺少引用」永远不能推出未消费。若阶段 3 选择把「已进入执行上下文」确认落在消息持久化上（消费时将 commandId 盖入消息并随快照落盘），可作为确认协议的候选载体，但属新增契约，不是既有事实。
- **接续副作用必须可重试。** 投递、恢复指令构造及通知均可能在事务提交后失败；应由持久状态和幂等操作使服务重启/重复触发收敛，而不是用跨文件补偿伪造原子性。`closed` 是线程终态，关闭后 `setHold` 拒绝并保持终态快照不变；归档/解档等宿主流程必须通过线程生命周期接口完成，不得把终态线程重新当作可调度线程。

### 4. 旁路收口

任何能向线程成员会话直投、推进 head 或唤醒旧 runtime 的生产入口，都必须服从线程 Inbox、head 与归档/挡板门禁；管理入口不得静默绕过接续事务。当前 input-gateway 对能解析到线程宿主且匹配当前 head 的输入已有服务端路由到 Inbox 的防线；这不覆盖直接调用底层 `submitUserTurn`、目标解析失败或其他会话寻址入口。实施前按实际目标解析方式逐项盘点并给出拒绝、迁移或保留理由：

- `POST /protoclaw/threads/:threadId/head` 原直接调用 `core.advanceHead`，绕过 successor READY 门、命令恢复判定及接续事件发布。阶段 1 已前置消费判定闸（与接续编排共用 `createRetiredCommandGate` 权威实现，判定不过返回 409 稳定 code，head 不动）；successor READY 门、原子事务编排与接续事件发布已由阶段 4 折入完整编排（见「实施顺序与范围」阶段 4 记录），并发 CAS 契约保持。
- 前端 `getActiveThreadInputTarget` 校验失败会回到当前视图常规 user-turn 路径。线程宿主会话不得因此直投旧 Session；服务端须依据目标 session 的线程归属强制走 Inbox 或明确拒绝，不把一致性保障寄托于前端状态。
- Remote Claw embedded-connector 当前按映射的 `localSessionId` 激活/启动该会话 runtime 后直调 `submitUserTurn`，不解析线程 head。应在投递前解析线程归属：线程成员输入转为 threadId 寻址并经 Inbox；历史 head、归档线程和接续挡板按同一门禁拒绝或排队，不得复活旧 head。
- IM 门户自身路径使用 CallArbiter；qqbot 声明 `threadHost: true`。需区分门户自有会话与外部 WorkThread：自有路径保留其门户串行语义，外部线程目标须经 Inbox；不得把 `threadHost` 声明误解为每个内部 Call 都应重新入同一线程。
- work-group、memo、后台通知、ACP、CLI 及 runtime restart-resume 的路径需逐项核实是否寻址线程、是否属于用户命令或内部唤醒、是否可触达退役 head，并为每类定义不变量和负向测试。未完成盘点前不得宣称线程输入入口已封闭。

### 5. 正确性所需的投递/消费协议

当前 `delivered` 只记录 Viewer user-turn 请求被接受，没有与 WorkThread 命令状态原子关联的持久消费回执。框架 Bridge 未把幂等键传到 Viewer；Viewer 的 `sourceRef` 目前是关联元数据而非去重键，排队输入保存在进程内 session 状态。因而“Viewer 接受、WorkThread 标记 delivered”之间的崩溃会使重试缺少接收端去重保护；Viewer 重启也可能丢失已接受但尚未消费的排队输入。不能仅在 Claw 回收函数内增补规则解决这些问题；框架协议设计与必要实现属于本决策实施范围。

协议至少要区分并持久表达：

- **已提交**：WorkThread Inbox 持有稳定 commandId 和完整命令载荷；提交幂等。
- **runtime 已接收待处理**：接收端以 commandId 去重，并在确认前持久接管输入；确认丢失后重试同一 ID 不会重复入队。当前 Viewer 的内存队列尚不满足持久接管。
- **已进入执行上下文**：runtime 对命令给出可关联的消费确认，含 head/session 身份；该确认区别于轮次终态与业务完成。
- **尚未接收或待恢复**：有权威协议证据证明 runtime 未接收，或已接收但仍在持久待处理队列且可安全转交，才允许重新调度；无法证明时进入持久 unresolved，不原样重放。

投递确认需有持久 outbox/重试、接收端幂等、确认去重与乱序处理，并与 head generation / 接续提交建立 fencing 和线性化顺序，防止迟到旧 head 请求或回执污染新 head。服务崩溃发生在任何确认边界时，恢复都必须从持久状态收敛。该协议保证命令的接收/调度事实可追踪，不承诺模型意图完成或外部副作用 exactly-once。

具体框架 API、存储 schema、旧记录迁移和外部调用方兼容策略由实施设计细化；实施设计不得降低以上语义。当前没有确认协议前，任何未被可靠消费确认覆盖的 `delivered` 命令都必须保留为 unresolved，不能声称系统已达到自动不丢不重。

### 6. 运行期队列注入与用户打断语义

本节补齐接收协议与运行期调度之间的边界。ADR-0047 的 claim/ack 安全边界不能退化成“每个 drain 只能注入一条消息”；同样，用户打断不能把 UI 清空气泡、停止当前 call、取消 Viewer 队列和取消 Thread Inbox 命令混成一个无身份的 `clearQueue` 动作。

#### 6.1 单 lease、批量 drain

一次 drain 在一个安全注入边界内，按 FIFO 处理当时可见的全部排队输入；durable WorkThread 命令仍严格串行执行 `claim → 写入 Context → 保存带 commandId 的 session snapshot → ack`，前一条完成确认前不得 claim 下一条。**单 lease 的并发安全边界不等于单消息的 drain 边界。**

因此，成功 ack 一条命令后，drain 应继续 claim 下一条，直到队列为空、遇到快照/ack/网络错误，或收到关闭信号。任一条的快照或 ack 失败时停止本批；该条及其后继不得被静默标为已消费，后继留在队列等待下一次可靠触发。不得跳过队首 durable 命令去消费后面的 legacy 输入。reminder 的 system 消息语义、resume 的消费即弃语义、无身份 legacy 输入的既有 dequeue 语义均保持不变。

这只改变注入批次，不改变模型调用边界：同一批输入按顺序写入当前 Context，模型在后续 step 看到已排序的内容；不为每条排队消息启动并发或独立模型调用。

#### 6.2 用户打断是有取消截点的复合操作

输入框的用户打断同时表达两个动作：

1. 请求当前 `CallArbiter` active envelope 在既有安全检查点收口；不从外部直接改写 envelope，不启动 continuation，不抢断正在执行的 `onCall` 内部代码。
2. 取消打断截点之前尚未消费的排队输入：包括 Arbiter 的 queued/deferred envelope、Viewer 尚未 claim 的输入，以及 Thread Inbox 中仍为 `pending` 的命令。

取消必须由服务端持久事实线性化。打断截点之前已入队的输入属于本次取消；截点之后才入队的输入不属于本次取消，必须保留并在当前 call 收口后按 FIFO 执行。前端清除本地排队气泡只是乐观投影，不是取消事实；输入请求与打断请求并发时，以服务端实际提交顺序裁决。

#### 6.3 claim/ack 与 cancel 的竞态裁决

对已 claim 但尚未 ack 的 durable 命令，命令身份只能沿以下单向路径收口：

```
claimed
  ├─ ack 先提交 → consumed
  └─ cancel 先提交 → cancelled
```

ack 先提交时，命令已经消费：Viewer 队列移除、消费引用保留，随后用户打断只停止当前 call，不回滚、不重排、不重放该命令。cancel 先提交时，命令进入显式 cancelled 事实；迟到 ack 必须幂等识别为已取消，不得把命令复活为 consumed，runtime 也不得为该命令启动新的模型/工具执行。两者均以稳定 `commandId`（及 Thread/head fencing 身份）裁决，不能只靠数组位置或 UI 状态。

因此，Viewer 不得在用户打断时无条件执行 `session.queuedInputs = []` 作为完整语义：未 claim 项可以取消，已 claim 项必须经过 commandId/lease 状态裁决；取消、ack 或其迟到回执的结果必须可追踪，不能只从内存队列删除。仅当 ack 已完成、命令已进入持久 session snapshot 并完成消费确认时，才不得因用户打断回滚或重放。若 cancel 先胜但 runtime 已将载荷短暂写入 Context 或快照，该残留只能作为取消/恢复审计事实，不得被当作已消费，也不得驱动新的模型或工具执行。当前 call 被打断与输入命令是否已消费是两个独立事实。

#### 6.4 手动打断与自动接续不得共用无语义清队列开关

用户手动打断的语义是“停止当前执行，并取消截点前尚未消费的输入”。自动上下文接续的语义是“结束旧 head，并把可恢复输入交给 successor”；它不能直接复用用户打断的 `clearQueue=true`，否则会把本应转交/待核对的命令误取消。自动接续、归档和用户手动打断必须由各自的原因与状态转换决定命令去留；只有明确属于用户取消范围的 pending/未 claim 输入才能取消。

本节定义的是运行期行为契约，不把尚未完成的取消截点、claim/cancel 原子收口或跨 Viewer/Runtime/WorkThread 的状态同步宣称为已实施。实现完成前，已有“不确定性不丢失、已消费不盲目重放”的 ADR-0047 保守边界继续有效。

## 实施顺序与范围

阶段按降低风险与尽早建立可见性的价值排序；协议建设与待核对落地并非严格串行依赖。未有完整消费确认协议时，先将无法证明的命令持久保留为待核对是安全的保守行为。

1. **实施前止静默**：Board 读取失败或必要恢复状态不可读取时，接续不得当作“没有待恢复命令”继续推进；明确返回可重试失败并保留旧 head 权威。此处选择暂时牺牲换头可用性，避免在无法读取恢复依据时静默遗忘或可能重放；不能把瞬时读失败伪装成命令已消费/未消费，也不能只写 best-effort 告警后继续。对持久损坏的 Board，须提供运维可执行的隔离/重建流程；重建导致证据缺失时相关命令统一标为 unresolved 后再允许接续，不能永久卡死或静默跳过。**已实施（Claw 侧消费判定闸，边界按「待判定集合」条件化）**：权威实现为 `createRetiredCommandGate` 工厂，`applySessionSuccession` 提交点与 `POST /threads/:threadId/head` 端点共用（端点不再旁路判定，409 稳定 code）。判定顺序：先计算退役棒窗口内 delivered 且非接续的待判定集合——集合为空则无需证据、放行（board 装配或文件缺失都不阻断：board 文件惰性创建，缺失是普通线程的合法态）；集合非空时证据成为必要，逐条要求可靠消费引用，全部可判定才放行，否则抛稳定 code（status 409）交失败链路收敛 `rotation_failed`、清挡板、旧 head 保持权威，证据补齐后重走 begin→apply 可恢复。三类失败 code：`getState` 抛错或 board 装配缺失 → `board_state_unreadable`；board 无状态（框架 `board.getState` 把「文件存在但解析失败」与「无文件」一律吞成 null）或保留窗口里看不到退役棒的任何事件（整棒被裁剪 / 上报失败）→ `recovery_evidence_incomplete`；窗口可见但存在缺消费引用的指令 → `recovery_evidence_ambiguous`（决策 2 的阶段 1 落地：缺引用不构成未消费证明，不得自动重放——原「无引用即重投」的过渡行为已移除，de4d5d03 的重投场景由阶段 2 的 unresolved 处置承接，在此之前一律失败收敛而非重放或滞留）。负向测试覆盖三类 code、board 装配缺失且无待判定指令的放行、端点级 409 拦截与放行；变异证据：改回静默跳过则失败收敛用例失败、改成无条件拦截则六个依赖无待判定路径的用例失败、移除缺引用拦截则判定闸用例失败。**阶段 2b 已整体退役该判定闸**：缺引用 / 证据缺失不再失败收敛阻塞换头，改由框架原子事务转 unresolved 持久承接（`commitSessionSuccession`）；瞬时读取失败（unreadable）仍保留「拒绝换头、可重试、旧 head 权威」语义（code `evidence_unreadable`）。`board.getState` 的类型化完整性信号（区分损坏与不存在）与隔离/重建流程已在阶段 2a 落地（`readStateDetailed` 三态 + `quarantineBoard`）。
2. **原子换头与待核对事实**：框架 API 原子处理 expected head、命令证据分类、待核对项保留、head 推进和挡板清除。任何未完成分类或处置的 `delivered` 命令及 unresolved 记录均不可被 Inbox 终态裁剪（当前 `pruneCommands` 按最近 200 条裁剪 delivered/failed/cancelled）；状态变更后须留存可审计投递历史。自动接续在后继首轮输入中强制附带待核对清单；手动 `seedContinuation=false` 不自动触发新轮，但调度 API/UI 必须明确显示 unresolved 及其处置状态。框架 Board 须提供证据完整性信号：文件存在但不可解析须与「无证据」区分（现行 `getState` 两者都返回 null，持久损坏伪装成空证据继续换头），并配套隔离/重建的运维流程；重建导致的证据缺失按未分类进入待核对，不得静默放行。**已实施框架面（AgentDev packages/core，阶段 2a）**：`WorkThread.commitSessionSuccession`——head 推进、挡板清除、退役棒指令消费分类（`classifyRetiredCommands`，语义与宿主判定闸同源：候选 = delivered 且非接续且投递时间落在退役棒存续窗；消费证明 = 该棒 turn.* 事件的 sourceRef/consumedSourceRefs）、unresolved 持久化在同一次 `store.update` 内完成（单文件原子写 + per-thread 串行锁 + expectedRevision CAS），任一环节失败整体丢弃 draft。无法判定的指令不失败、不重放、不静默滞留：以完整载荷快照（text/images/metadata/capabilityActivations/originSourceRef）转为 `unresolvedCommands` 一等事实落线程记录本体，原因分流为稳定 code（`evidence_missing` / `evidence_corrupt` / `no_events_for_bar` / `no_positive_reference`）。证据经宿主以类型化快照 `SuccessionEvidence` 在事务外注入（锚点层不 import 看板模块）；读取与提交间的迟到事件只可能把「无法判定」升级为「已消费」（正向引用只增不减），错过迟到引用最多多建一条可显式处置的 unresolved，不反向误判。崩溃窗口幂等：事务提交已清除挡板，直接重试同参数被 `handoff_not_started` 拒绝；若已建立另一笔接续，仍受 head / revision 等守卫约束。unresolved 与换头事实均已持久，不依赖重试补建。处置 API `resolveUnresolved`（consumed / discard / reissue 都是显式决定；reissue 是 de4d5d03 重投路径的显式化，幂等键默认换新 `reissue-<unresolvedId>` 避免命中旧 delivered 的入箱去重；closed 线程拒绝 reissue、允许 consumed/discard 作归档后清理）与查询 API `listUnresolved`。裁剪豁免已机器化：`pruneCommands` 不裁被 open unresolved 引用的命令与当前 head 棒（未经接续分类）的 delivered；已处置 unresolved 记录按 200 条上限裁剪（`pruneResolvedUnresolved`，open 永不裁）。Board 完整性信号 `readStateDetailed`（ok / missing / corrupt 三态，`getState` 保持 null 吞的既有契约）与运维隔离 `quarantineBoard`（corrupt 改名 `<name>.corrupt-<ts>.json` 保留证物，隔离后按 missing 惰性重建，证据缺失走 unresolved）。审计：`unresolved_created` / `unresolved_resolved` 进线程 lifecycleEvents。测试：`test/workthread/workthread-succession-commit.test.ts` 24 用例（分类四原因、CAS 原子回滚、事务体失败整体丢弃、崩溃窗口幂等、处置三动作与幂等冲突、裁剪豁免三方向、看板三态与隔离证物、unreadable 拒绝换头与恢复重试、bar 契约违规、深拷贝隔离、prune 数据异常保守豁免）；变异证据：移除 CAS 透传则原子性用例失败、移除 open unresolved 裁剪豁免则豁免用例失败、reissue 沿用旧幂等键则重投用例失败（duplicate 落空）、移除 unreadable 拦截则拒绝换头用例失败、prune 异常分支回退旧行为则保守豁免用例失败。回归：workthread 全量 124/124、core 全量 1552/1553（唯一失败为预存 skills-loader 符号链接用例，与本工作无关）。Claw 侧消费切换与强制发现（阶段 2b，已实施）：`applySessionSuccession` / `commitSuccession` 增加与 begin 对称的 `seedContinuation` 参数——自动接续（默认 true）在 commit 产生 unresolved 时以 `composeUnresolvedNotice` 构造清单文本、`appendUnresolvedNotice` 追加 `system_continuation` 指令随投递进入新 head 首轮（强制发现，不依赖模型主动查询）；手动路径（compact/trim/summary，`seedContinuation=false`）不追加通知（免播语义：停在精简产物上等真实输入），未决事实经新端点 `GET /threads/:id/unresolved`（open 优先，`includeResolved` 附处置历史）与 `POST /threads/:id/unresolved/:unresolvedId/resolve`（consumed/reissue/discard；reissue 后 `tryDeliver` 触发投递，投递失败不回滚处置）可见可处置。`POST /threads/:id/head` 端点同切原子事务（响应携带 unresolved 清单），宿主判定闸（`createRetiredCommandGate`）删除。证据构建 `buildSuccessionEvidence`：`readStateDetailed` 优先，框架过旧或装配缺 board 时降级 `getState`（null 按 missing，保守方向）；IO 抛错返回 `unreadable`，由框架 commit 入口拒绝换头（409 `evidence_unreadable`，可重试，不建 unresolved）。阶段 2a 审查修正同步落地：`unreadable` 与结构性缺失（missing/corrupt）语义分离；`pruneCommands` 在 chain 数据异常（head 条目缺失）时保守豁免全部 delivered；reissue 幂等键固定 `reissue-<unresolvedId>`（不提供自定义键，消除 duplicate 静默落空面）；unresolved 快照与 reissue 指令对 metadata 深拷贝（structuredClone）；退役棒不在 sessionChain 时抛 `invalid_retired_bar`（不再按无限窗口扩大候选集）；重复处置幂等分支返回既有 reissue 指令（对账句柄不因重试丢失）。测试：Claw 侧原子提交主用例（四指令分类 + unresolved 持久 + 通知指令进入首轮 + reissue 处置闭环）、窗口无事件（no_events_for_bar）/装配缺失（evidence_missing）转 unresolved、unreadable 失败收敛、无待判定放行、端点级四用例（换头携带清单 / 处置闭环含幂等 / unreadable 409 / 无待判定放行）；两仓库回归绿（AgentDev workthread 124/124、Claw 接续域 138/138）。
3. **框架投递协议**：贯通稳定 commandId 幂等键、Viewer 接收端去重、可恢复接收队列与消费确认；按提交、接收、确认各边界注入崩溃，定义重复/迟到回执行为。阶段 2 的有歧义命令可先保守进入 unresolved；协议到位后，新命令按可靠确认分类，旧命令不得仅凭新协议追认历史未发生的事实。**阶段 3 未完成（当前实现为阶段性 best-effort 接收队列，未满足原定「可恢复消费确认」目标）**：接收端持久接管——`ViewerWorker` 构造选项 `queuedInputStoreDir`（缺省 undefined = 内存队列旧行为，兼容不落盘宿主），启用后 per-agent 文件 `<dir>/queued-inputs/<safe(agentId)>.json`（`{version, items, consumedSourceRefs}`）原子写（tmp+rename），损坏文件隔离 `.corrupt` 取证后按空重置（不炸 worker），会话建立时恢复队列——「已接收未消费」不再因 ViewerWorker 重启丢失。接收端 sourceRef 两层去重：队列内命中返回既有排队项（`duplicate: true` + 既有 id，不重复入队）；已消费命中（持久 `consumedSourceRefs`，500 条上限）返回 `delivery: 'consumed'` 幂等成功，不重新执行。**去重是有界窗口而非无条件承诺**（阶段 3 审查裁定）：超窗旧引用重投、或损坏文件隔离后按空恢复的重投，都会重新入队。Inbox 状态机是重投防线的关键一层（delivered 命令不自动重投，显式 `reissue` 处置除外——该保证的适用范围是 Inbox 自身的重试与恢复路径，即 delivery-consumer / bridge 的重投判定；系统其他入口对同一命令的重新提交不在此保证内）；接收端窗口只覆盖「标记 delivered 前崩溃 → 常规重试间隔内重投」的窗口，非审计账本（审计在 Inbox commands 本体）。去重检查位于 inputLease 直接应答**之前**（重复投递遇活动 lease 不得绕过两层去重被再次转交）。无 sourceRef 输入（前端直发）不去重，行为不变。消费收口（阶段 3 三轮审查定稿语义——**队列移除与投递尝试的 best-effort 去重，不是消费确认协议**）：dequeue 端点与 inputLease 转交都是「移除预写成功 → 转交/响应 → 成功后补记引用」三段。res.end()（HTTP 响应写出）与 forwardInputResponse（本地 socket write）成功都**不构成 runtime 侧确认**——它们只证明投递尝试已发出。**预写只从磁盘 items 移除、不记消费引用**（预记引用会在「预写成功+转交失败+补救写失败」窗口挡住重投形成丢且不可重发：去重命中 consumed 不重新入队）；转交/响应成功后由 recordConsumedRef 补记（失败仅告警——重投会重新入队，可见的重复优于静默丢失）。崩溃窗口归属分层：**阶段 3b 必须补齐的确认协议（当前未实施）**：阶段 3b 必须是一套覆盖所有执行入口的可恢复确认协议，而非只改 dequeue：线程命令使用独立稳定 `commandId`（不改变 `sourceRef` 的关联用途），必须经持久 Inbox/Viewer 队列；Viewer claim 只建立持久 lease（绑定 commandId、leaseId、threadId、head generation/revision、sessionId、runtimeInstanceId 与到期时间），不删除输入。lease 过期或 runtime 重启后可再次领取；旧 generation 的迟到 lease/ack 必须拒绝。框架把专用输入身份盖入持久化用户 Message；加入 Context 后，在任何模型/工具执行前，先保存包含该消息及可恢复运行状态的 session snapshot，再向 Viewer ack。Viewer 仅在完整 lease 身份匹配时原子移除队列项并记录确认，重复 ack 幂等。ack 前崩溃可重领；若快照已含 commandId，则不得再次追加同一输入，应只补 ack，并按持久运行状态恢复；旧快照无身份只表示“没有确认证据”，不得推断未消费。该协议必须统一覆盖普通 Agent call、busy ReAct drain、passive mailbox/CallArbiter 与文本 input lease 直投；带 commandId 的线程命令不得绕过持久队列直答活动 lease。普通无 commandId 输入保留现有 lease/邮箱行为；choices lease 互斥不变，reminder/resume 仍不冒充用户命令。若现有 snapshot 不足以判断已确认输入是否有可恢复执行现场，须扩展框架快照/恢复契约，不能仅凭 board `running` 或 `kind='resume'` 宣称完成。该协议证明「输入已持久进入上下文并有可恢复的待执行状态」，不证明模型已完成处理或外部副作用 exactly-once；执行期间崩溃导致的外部现实不确定仍进入 unresolved。实施须覆盖 busy 注入、idle/passive mailbox、runtime 进程死亡、Viewer 重启、迟到/重复 ack 与 pending-turn 恢复，并以真实 session store + Viewer 文件构成的重启联测验收。dequeue 预写失败返回 503（输入保留内存与磁盘，runtime 下轮再取）；lease 路径预写失败不转交（fall through 存储 lease）；lease 转交失败用内存全量覆盖磁盘恢复未消费态（补救也失败时磁盘 items 已无该项但引用未记 → 重投可重新入队，不存在丢且不可重发窗口）。接收边界同规则：enqueue 写盘失败回滚内存并返回 persistent_store_unavailable（retryable），投递方重试，不静默 success。文件名用 encodeURIComponent 单射编码（防 agentId 归一化碰撞）。用户 interrupt 清空持久队列但不记消费（显式放弃，同 commandId 重投是新意图；中断优先于存储，写盘失败仅告警——重启后恢复被放弃项是显式接受的窄风险）。**已实施（阶段 3b，AgentDev packages/core + viewer）**：claim/ack 确认协议——带 commandId 的线程命令投递改为 claim 建立持久 lease（绑定 commandId / leaseId / threadId / headGeneration / sessionId / runtimeInstanceId 与到期时间，不删除输入）→ 框架把输入身份盖入持久化用户 Message → 加入 Context 后、任何模型/工具执行前保存含该消息的 session snapshot → 向 Viewer ack；Viewer 仅在完整 lease 身份匹配时原子移除队列项并记录确认，重复 ack 幂等，旧 generation 的迟到 lease/ack 拒绝；ack 前崩溃可重领，快照已含 commandId 时恢复不重复追加、只补 ack。覆盖面统一：普通 Agent call、busy ReAct drain（React runner 经 Agent 传入的 facade 读取 runtime 身份发起 durable claim——facade 此前不暴露 agentId 与线程身份，busy 注入在入口即返回，已修）、passive mailbox / CallArbiter、文本 input lease 直投；无 commandId 的普通输入保留 lease / 邮箱既有行为，choices 互斥不变。真实宿主身份链（阶段 5 联测发现缺口后补齐，协议此前从未真实可用）：spawn env（`PROTOCLAW_THREAD_ID` / `PROTOCLAW_HEAD_GENERATION`，仅 head 会话注入）→ Agent 构造器 runtimeIdentity → **BasicAgent 构造器白名单此前丢弃 `runtimeInputIdentity`**（所有继承 BasicAgent 的预制 runtime 从未携带身份，已修）→ DebugHub 注册映射 `workSessionId`（RegisterAgentMsg 契约字段名；UDS 顶层展开与 claw HTTP 中继两条通道一致）→ Viewer 会话身份落地（顶层字段读取 + metadata 兜底）→ claim / lease fencing 校验。successor 时序缺口由宿主采纳通道补齐：READY 门要求 successor 在换头提交前拉起，而身份注入条件是 spawn 时已是 head，两者天然错位——换头事务提交后、补投递前，宿主经 `requestRuntimeAck` 向新 head runtime 发 `adopt-thread-head`，runtime 更新身份并向 Viewer 重注册（agent.ts `adoptThreadHeadIdentity` + debug-hub `reregisterAgentFor`），失败则指令保持 retryable-pending，重启路径 spawn 自带身份天然收敛。测试：packages/core 身份链 7 用例（`debug-hub-register-identity` 4：UDS 顶层契约字段名 / 无身份语义 / 单 agent 重注册 / 首注册路径；`basic-agent-identity` 2：白名单透传；`claw-debug-client-registration` 1）、packages/viewer 持久队列与 claim/ack 18 用例（重启恢复、队列内去重、lease 去重前置、真实 dequeue 幂等含重启后、写盘失败拒绝接收与输入保留、lease 预写后转交失败的重投恢复、崩溃终态重启重投、淘汰窗口有界、无 storeDir 兼容、无 sourceRef 不去重、interrupt 清空重投、损坏隔离、顶层注册身份契约）；真实宿主往返证据见阶段 5 记录。**已知边界**：转交成功与引用补记之间存在「投递方重试 → 重新入队 → 重复执行」窗口（窄、可见、turn 事件留痕）——带 commandId 的线程命令该窗口已由 claim/ack 消除（ack 前不删项、快照含 commandId 不重放）；无 commandId 的普通输入（前端直发）保留该窗口，彻底消除需为其引入可恢复确认协议，阶段 3 的验收层次对普通输入仍如实定为「持久接收队列 + 限定窗口接收端去重 + 明确记录的重复风险」；出现需要完备确认协议的场景时head generation fencing 的两层保证（阶段 3 审查裁定修正表述）：投递路由经 `resolveSessionViewerId` 要求 runtime 存活**且** selectedSessionId 匹配目标会话——换头后旧 runtime 不匹配返回 null，bridge 返回 `runtime_not_accepting`（retryable），指令保持 pending，由 delivery-consumer 既有触发点（apply 后 / runtime ready / gateway append 后）投递给新 head 的 viewerAgentId。这两层是「runtime 单实例（宿主 thread-controller 保证同 agentId 唯一 runtime 进程）+ 会话绑定匹配（路由层）」；**head-generation token 未实装**，属已知边界：若未来出现「同一会话被多个 runtime 实例绑定」的宿主形态（如远程多实例），需在 commit 时发 token、投递时校验失效，届时单独决策。崩溃边界：提交边界（appendCommand 幂等键，既有测试）、接收边界（持久接管 + 写盘失败拒绝接收 + 两层去重）、确认边界（移除预写 + 成功后补记引用）各有验证。bridge 对 `duplicate` / `consumed` 结果按 success 语义处理（accepted 不变，Inbox 的 delivered 标记时机不受影响）。测试：`packages/viewer/test/viewer-worker-queued-persistence.test.ts` 14 用例（重启恢复、队列内去重、lease 去重前置、真实 dequeue 路径的已消费幂等含重启后、enqueue 写盘失败拒绝接收、消费写盘失败输入保留含重启恢复、lease 预写后转交失败的重投恢复、lease/dequeue 两路径崩溃终态的重启重投恢复、淘汰窗口有界语义、无 storeDir 兼容、无 sourceRef 不去重、真实 handleInterrupt 清空重投、损坏隔离）；变异证据：移除去重块则 3 用例失败、移除 enqueue 回滚则写失败用例失败、dequeue 改回先移除则消费写失败用例失败、预写改记引用则 lease 转交用例失败。回归：viewer 全量与基线一致（3 失败文件 7 用例均为预存 host-request / tcp-transport 鉴权问题，零新增失败）、Claw 接续域 74/74、core 与 viewer 包 build 完成、tsc 通过。
4. **入口与宿主闭环**：完成 §4 入口盘点和旁路收口，定义 HTTP、ACP、CLI、Coder 监视/通知的 unresolved 返回契约及归档、关闭、重启时的处置行为。退役 Session transcript 的证据能力已核实为「当前不具备」（核实记录见 §3）；若阶段 3 落消息级身份盖戳，可回补该证据源。**已实施（阶段 4）**：(1) 手动换头端点 `POST /threads/:id/head` 走完整编排——successor READY 门 → `commitSessionSuccession` 原子事务（消费分类 + unresolved 落库）→ `adoptThreadHeadIdentity` 身份采纳 → 补投递 → 接续事件发布，响应携带 unresolved 清单与投递事实；该端点此前缺 `buildSuccessionEvidence` import，运行时 `ReferenceError` 被 catch 统一回 500，相关用例从未真正跑通，已修并以端点级测试锁定。(2) input-gateway 对能解析到线程宿主的会话输入按线程归属强制路由 Inbox、历史 head 直投拒绝——前端 `getActiveThreadInputTarget` 校验失败回退常规路径时，服务端仍是权威门禁（`frontend-thread-input-isolation` 行为级测试）。(3) Remote Claw embedded-connector：线程成员输入转 threadId 寻址经 Inbox 投递，归属解析失败 fail-closed 拒绝、不复活旧 head，归档线程同门禁（`remote-claw-thread-routing` 往返测试）。(4) CLI `claw threads advance` text 模式呈现 unresolved 清单与 delivery 事实（`writeThreadPayload` 此前丢弃响应中这两个字段，操作者手动换头后看不到待处置指令，已修），json 模式完整 payload 透传，两模式契约测试经变异验证（恢复吞没行为则用例红）。(5) ACP 输入走 `POST /threads/:id/commands`，同受网关与门禁覆盖（archived / closed / deleting 拒绝、runtimeWake 重启处置），unresolved 可见性经事件流（自动路径 `system_continuation` 播种转事件）；runtimeWake 与 unresolved HTTP 契约（409 稳定 code、resolve 三动作）均有行为级测试。
5. **扩大验收**：除线程接续外，明确检查无接续情况下 runtime 死亡/Viewer 重启后 delivered 命令的命运。此 ADR 的决策对象是“接续时的恢复与换头”，不宣称单独解决所有运行期投递滞留；发现的通用投递可靠性缺口必须纳入投递协议阶段，或单独决策但不得被接续修复掩盖。**已实施（阶段 5）**：(1) 无接续场景 delivered 归属定论——DELIVERED 是有意终态：框架 `deliverPendingCommands` 只投 PENDING（非 PENDING 跳过、落盘只覆写 PENDING）；ack 在快照保存之后，ack 后 runtime 死亡消息已在 Session 快照内、新 runtime 恢复可见；ack 前死亡则 Viewer 队列条目滞留旧 agentId 名下，重启恢复 / 启动装配 / 网关三处均不对账（已核实），恢复路径是接续换头的消费分类转 unresolved；已知缺口：滞留水位告警只盯 pending，delivered 滞留无告警面（后续项）。(2) 真实宿主往返验收（`test/thread-succession-roundtrip.mjs`，隔离实例 + 真 server.js + 黑洞模型端点，不进默认套件）——锚点先于 spawn 的身份对齐、忙时排队、换头分类（已消费 / 转 unresolved）、successor 身份采纳、重启持久、归档收尾（inflight drain）10 步全过。联测抓到 4 个真实缺陷并已修：BasicAgent 构造器白名单丢弃 `runtimeInputIdentity`（身份从未离开 runtime，见决策 3）、UDS 注册字段名错配（`sessionId` vs 契约 `workSessionId`）、successor 身份时序缺口（采纳通道）、测试自身双线程误建（fencing 正确拒绝）。(3) 阶段 5 独立 Coder 审查（两仓库真实 dist wire 闭环探针）发现 10 项缺陷，全部修复并配回归测试（关键项经变异验证）：**P0-1** bridge 对机器通报（reminder / system_continuation）附加 commandIdentity 被 Viewer 契约拒收（invalid_input 不可重试 → 通知指令标 failed，自动接续的恢复指令与 unresolved 清单到不了新 head）——改为仅用户意图类（user_message / external）携带 fencing 身份；**P0-2** 宿主 spawn 身份与框架 wire 派生双口径（legacy 多棒线程派生 N vs 宿主自写 `|| 1`，指令被 fencing 永久拒收）——宿主统一经 `thread-integration.resolveHeadGeneration` 透传框架派生，不自写 fallback；**P1-3** Viewer `handleRequestInput` 队首转交会把带身份命令直答活动租约（绕过 claim/ack：无持久 lease、无身份校验、无回执盖戳）——带 commandIdentity 的队首项不转交，留给 claim 路径；**P1-4/P1-5** 手动换头端点事件形状修正（`thread.head-advanced` 携 kind/agentId/fromSessionId/toSessionId/reason，前端 thread-store 要求 from/to 同场）＋退役旧 head runtime（`stopManagedAgent`，先于补投递，对齐自动接力语义——旧 runtime 滞留会以自洽身份继续 claim 队列、事后执行已分类 unresolved 的指令）；**P2-6** ack 幂等（ack 成功写持久消费集，重复 ack 命中幂等成功而非 409；已消费重投提交面命中 `delivery: 'consumed'` 不重新入队）；**P2-7** 终态线程拒绝换头先于 successor 唤起（不产生注定被 commit 拒绝的无主 runtime）；**P2-8** 回执幂等口径 = 命令身份三元组（commandId/threadId/headGeneration），leaseId 是领取实例标识不纳入比较（重启重新 claim 必然换新，纳入会让「快照已含 → 只补 ack」失效、同一命令重复执行）；**P2-9** delivered 缺 deliveredAt 语义从「窗口外静默跳过 / 可裁」改为「无法归属」——分类层转 unresolved（稳定 code `unattributable`）、`pruneCommands` 保守豁免（恢复依据不可逆丢失）；此语义修正同步更新了 3 处沿用旧假设的存量用例（框架 workthread-core、Claw 复刻用例、thread-lifecycle-e2e B3）的输入形态为真实投递形态（带 deliveredAt）。回归：两仓库全量绿（AgentDev 1575/1576，唯一失败为本机符号链接权限环境性问题；Claw 全量含本轮新增 8 条回归用例全过）、真实宿主往返复跑通过、import 环 0 新增。

## 后果与正确性边界

- 该决策要求不完整的 board 观察不得作为未消费证明，并规定待核对事实可恢复、可发现、可处置；自动投递正确性须由持久确认协议与原子接续实现，successor 核对不构成外部副作用 exactly-once 保证。
- 故障语义需区分：接续事务失败时 head 与命令状态保持原样；事务成功后投递/通知失败时，持久待办仍可由后续触发点重试；尚未核实的消费状态不得被标为已完成或删除。若现实无法核实，需保留 unresolved 并返回可见的阻塞/人工介入结果。未结清记录不得因时间或容量策略自动过期；记录容量治理只能作用于已明确结清的历史，并保留必要审计引用。达到自动恢复承诺的前提，是持久确认协议与原子换头均已实施并通过崩溃/并发验收；此前只承诺显式保留不确定性，不宣称自动不丢不重。
- 兼容边界：保留现有 commandId、幂等入箱、`pending`/`delivered`/`failed`/`cancelled` 对旧调用方的可见语义；`delivered` 仍是“投递端接受”的历史状态，不提升为执行确认。新增待核对状态不得让旧消费者把它误当 pending 自动重放；未分类 delivered 与 unresolved 均不得被终态裁剪删除，状态更新也不得抹去首次投递的审计事实。字段迁移、旧记录默认解释及 API/UI 投影必须在实施设计中锁定。
- 责任分层：框架持有 Inbox 与 head/挡板的原子状态事实及可寻址待办；Claw 持有宿主策略、现实核验流程和调度方呈现。若实现证明现有框架写入面无法保证这些原子不变量，应扩展框架契约，而非在 Claw 直接改内部 store 或另建第二真相。
- 验收必须覆盖事故回归（de4d5d03、9e71b99a）、正向消费证据/缺失证据边界、接收与标记间崩溃后重试不重复入队、Viewer 重启后的排队恢复、board 查询失败不得推进 head、持久损坏 Board 的重建与 unresolved 收敛、部分裁剪、事务崩溃注入、重复接续/重启/重复通知、自动首轮强制携带 unresolved、手动免播时调度方可见且不自动启动轮次、归档与 >200 条终态裁剪、旧投递审计留存、无接续运行期 runtime 失联、旧 API 消费者及真实宿主调度反馈。每个生产旁路均须有负向测试证明不能绕过 Inbox/head/归档门禁；HTTP、ACP、CLI 的 unresolved 结果必须有契约测试。测试需证明旧路径在目标语义下仍成立，并对移除任一正确性约束的变异明确失败。

## 2026-11-11 宿主创建链复审补记

真实往返验收覆盖了“会话已经锚定为线程后重启 runtime”的身份注入路径，但没有覆盖普通新建会话的首次启动顺序。Claw 的创建链先启动 runtime、后执行 `onSessionCreated` 创建 WorkThread；因此首次 spawn 查不到线程身份。ADR-0047 加入 Viewer fencing 后，这种 runtime 会拒绝领取其新线程命令，Inbox 中的输入会一直 pending。问题归属是 Claw 宿主生命周期编排；框架 fencing 行为符合契约。

修复落在 Claw 的 `thread-integration.onSessionCreated`：线程创建后向已运行 runtime 发送身份采纳并等待确认；失败时新建会话事务回滚。无活动 runtime 的导入/分支路径不需重注册，后续 spawn 会从已存在的线程记录注入身份。回归验收：`test/thread-succession-timing.test.js` 4/4（跨层时序矩阵 G1/G2 等窗口，真实 ViewerWorker HTTP 面参与）、Claw 全量 `npm run test:core` 5917 项 0 失败。

## 2026-11-11 空闲消费触发补记（交互延迟）

阶段 3b 之后，带 `commandIdentity` 的线程指令被显式排除在 Viewer 的 lease 直答与队首转交之外（正确性要求：直答会绕过持久 lease、身份校验与回执盖戳）。随之而来的副作用是：**空闲会话的用户输入只能等 runtime 的 passive mailbox 轮询（`PASSIVE_MAILBOX_POLL_INTERVAL_MS = 1000`）消费**，交互场景下消息在队列停留 0.5–1 s，表现为输入框上方排队气泡短暂闪现后消息才上屏。改动前（框架 `6ede208` 之前）该路径走 lease 直答，毫秒级，因此观感变化来自消费模型的切换而非链路变慢。

处置只缩短“发现”的延迟，不改消费协议：Viewer 作为队列事实的唯一持有方，在输入**入队落盘成功之后**经 runtime 的 UDS 连接下发 `queued-input-available` 帧（仅 `{type, agentId}`，不携带队列数据）；DebugHub 分发至宿主注册的回调，宿主把该信号接到 passive loop 的 `poke()`，提前唤醒间隔等待。

信号**保持到被消费或超窗**（`SIGNAL_HOLD_MS = 3000`），其间循环以 50 ms 短间隔重试：唤醒后本轮可能因 CallArbiter 仍在上一轮收尾而无法领取，若此时即作废信号，指令仍要等满一个轮询周期（1 s）——用户看到的“空闲”与 arbiter 的实际状态不一致，正是首轮修复后仍有可见延迟的原因。领取无果或队列已空时清除信号、回退常规轮询，不长时间忙转。

边界：帧不是第二事实来源，领取仍走完整 claim/ack 协议；信号重复到达时 claim 返回空、无副作用。实测（隔离实例、真实 server + 真实 runtime、空闲会话发送）接收→上屏间隔 39 ms；改动前同口径为 552 / 1011 ms。取样限制：隔离实例无可用模型凭证，发送后模型调用即报错，只测得首轮计时，后续轮次无法在同一实例内重复取样。测试：框架侧 `debug-hub-queued-notify`（分发与 per-agent/全局优先级、rejection 不外溢、注销）、`viewer-worker-queued-notify`（落盘后发帧、纯信号字段、lease 直答路径不通知、write 失败不影响入队事实）；Claw 侧 `runtime-passive-mailbox` 的 poke 用例（提前唤醒、忙时忽略、信号跨忙窗口存活并在 arbiter 空闲后立即消费、队列空后停止加速轮询），其中「信号跨忙窗口存活」经变异验证——回退为唤醒即作废则该用例失败。

## 2026-11-12 排队气泡投影补记（claim→ack 窗口）

上补记解决了「发现」延迟（claim 提前），但用户侧「气泡闪一下」并未随之消失——两者成因不同。durable 命令的生命周期是入队（事件 E1）→ claim（**只在项上标记 `inputLease`，不移除**）→ 消费执行 → 含该消息的会话快照落盘 → ack（移除，事件 E2）。气泡由队列快照驱动（SSE `queued-inputs` 帧 / fetch 对账），因此 **claim→ack 窗口内快照仍含该项**：Claw 中继的 trailing 合并窗口（250 ms）在 E1 到期时现拉快照，真实会话的 ack 要等会话快照落盘，该窗口超过 250 ms（用户可复现的气泡闪现本身即是证据——若 ack 早于窗口到期，非空快照会被合并吞掉、气泡不会出现），快照非空 → 前端渲染排队气泡，直到 E2 窗口到期的空快照将其移除。可见时长 ≈ T_ack，与 claim 快慢无关——这正是消费提速后气泡仍闪现的原因；隔离实例测不到（会话小、实测驻留 ≈70 ms < 合并窗口）。

处置是**前端投影如实化**，协议与状态机零改动：快照已携带 claim 事实（`inputLease` 是 `claimCommandInput` 的既有产物），前端把「已 claim（执行中）」与「待领取」区分——带 `inputLease` 的项不进排队气泡文本与待发计数（`sse-client.js` `reconcileQueuedTexts` 展示过滤 + `handleQueuedInputsEvent` 计数、`persistent-input.js` SSE 缓存 / fetch / 会话重绑三处计数）。**锚点确认与已观察记录不受过滤影响**：项在快照中即「服务端已收到」的事实，claim 中的项照常确认乐观锚点、照常抑制迟到 POST 回执的乐观气泡（防止引入 10 s TTL 残留的新缺陷）。真排队语义原样保留：忙时连发多条，未被领取的项照常显示；队首被领取后从气泡消失——它已进入执行。测试：`frontend-sse-client.test.js` 三用例（claim 项不渲染 / claim 快照仍确认锚点 / claim 项不复活迟到回执），前两类契约分别经变异验证（移除展示过滤、确认集排除 claim 项）确认可捕获。

## 2026-11-16 宿主关闭与线程恢复补记

线程恢复判定依据是持久工作事实：有 `pending` 命令时唤醒 head runtime 并由 runtime-ready 补投；没有 `pending`、但看板仍为 `running` 时，说明回合可能在进程消失前尚未结束，启动扫描唤醒 runtime 并提交 `kind='resume'` 的空 continuation。`delivered` 的命令不会被当作 pending 重投；按 claim/ack 契约，ack 前先保存含命令的 Session 快照，恢复应从该快照继续。

**宿主整体正常关闭是可恢复中断，不是用户停止对话。** `runtime.stopped` 只表示执行载体已停止，不是工作意图的终态证据。宿主关闭会在发 SIGTERM 前给 runtime 标注 `host_shutdown`；退出回调不因此把线程看板从 `running` 改成 `idle`。用户显式停止会话仍按 C1 收敛到 `idle`，意外强杀没有退出回调、也保留 `running`。三条路径因此汇入同一个 C2 恢复判定，而不是另建一套宿主重启队列。

验收矩阵必须区分：①运行中整机优雅关闭→`running` 持久保留→启动后唤醒并续跑；②运行中整机强杀→`running` 保留→启动后唤醒并续跑；③用户显式停止→`idle`→启动扫描不续跑；④整机关闭时仍有 `pending` 命令→只唤醒并由 runtime-ready 补投，不额外合成空 continuation。回归覆盖 `test/runtime-stop-intent.test.js` 与 `test/thread-lifecycle-e2e.test.js` D8/D9；D3 / D5 分别锁定显式停止与进程中断的对照语义。

## 2026-11-26 快照证据补全补记（实施修订）

**证据窗口在实践中表现的规模（2026-11-24 / 11-26 两次现场取证）**：2026-11-26 全量扫描 1886 条线程，共 52 条未结清记录，原因全部是 `no_positive_reference`；按下文同一证据规则（退役会话快照里属于该棒的消息回执，并上 `lastCallOutcome` 的引用）逐条回查，51 条可证明指令早已进入上下文，只有 1 条（一句「请继续」）找不到消费证据。存量未结清记录几乎全是证据窗口时序造成的误判，不是真实的消费不确定性。

**根因（取证结论，本补记的动机）**：忙时追加的用户输入（turn N.5）已进入退役会话上下文——快照里它是带 `inputReceipt` 的用户消息，`runtime.lastCallOutcome` 也带着它的 `sourceRef` / `consumedSourceRefs`——但它的消费引用只随「轮次结束事件」进看板，而该事件排在 runtime 串行上报链（`scripts/run-prebuilt-agent.js` 的 `_postCallSyncChain`：先逐条上报本轮消息，最后才报轮次事件）的末尾。上下文守卫在轮次结束时直接触发接续，换头提交先于结束事件落看板：分类只看到 `turn.started`，已消费的指令被判 `no_positive_reference`，未结清通知把指令原文强制注入新 head 首轮。head 推进后迟到的结束事件被看板丢弃（`no_thread_for_session`），误判再无自愈机会。这与 §3 的 2026-11-11 核实结论不矛盾：那次核实的对象是未盖戳时代的 Message 字段；claim → 写入 Context → 保存带 commandId 的 session snapshot → ack 链路落地后（§6.1），带 `inputReceipt` 的用户消息随快照落盘，退役会话快照由此具备了正向消费证据能力。

**证据补全的做法**：`applySessionSuccession` 在 `buildSuccessionEvidence` 之后、`commitSessionSuccession` 之前，经晚绑定装配点 `setRetiredSessionSnapshotLoader(fn)`（与 `setHeadIdentityAdopter` 同模式，组合根 server.js 注入 `loadSessionSnapshot`）读取退役会话已落盘快照，把本棒消费事实并入证据（`augmentEvidenceWithRetiredSnapshot`）。本棒引用 = `runtime.context.messages[]` 中 `role === 'user'` 且 `inputReceipt.sessionId` 等于退役会话 id 的 `inputReceipt.commandId`（经 seed 继承的更早一棒消息按会话过滤排除），并上 `runtime.lastCallOutcome` 的 `sourceRef` / `consumedSourceRefs`（只取非空字符串）。仅当看板证据 `integrity === 'ok'` 且快照有引用时，向 `evidence.events` 追加一条归属退役棒的轮次事件条目：type 按 `lastCallOutcome.status` 映射（completed/failed/cancelled/continued → 同名 turn.*，缺省 `turn.completed`），引用随 `sourceRef` / `consumedSourceRefs` 携带，附 `derivedFrom: 'session_snapshot'` 审计标记；看板原始条目不被改写。框架 `classifyRetiredCommands` 对该条目的消费与看板轮次事件同权（结构兼容形状）。`lastCallOutcome` 只覆盖最后一轮，更早一轮的结束事件同样可能迟到——消息回执是全棒完整的证据源，两者都并入。手动换头端点 `POST /threads/:id/head` 直接调 `commitSessionSuccession`（不经 `applySessionSuccession`），与它共用同一补全函数，证据口径同一。

**边界**：只补 `integrity === 'ok'`——看板 missing / corrupt 维持既定语义（结构性缺失统一转未结清，不以快照放行；unreadable 仍由 commit 拒绝换头）。loader 未装配、返回 null 都原样返回看板证据；读取抛错记一条 warn 日志（带 agentId 与退役会话 id，说明退回仅看板证据）后同样退回，均不得影响换头——退回意味着本次换头放弃快照证据，warn 是排查此后未结清误判的唯一线索。**这不是自动处置**：补全只影响本次换头的分类结果，此前已经落库的未结清记录不会被自动结清；它们仍走显式处置（consumed / reissue / discard）收口。每次换头多读一次快照文件，可接受，不引入常驻缓存。不改 runtime 上报链顺序（`_postCallSyncChain` 的事件顺序有其他消费方依赖）。

**各换头入口的提交前退役核对**：自动接续 `thread-rotation.rotate` 在 commit 前 `stopManagedAgent(..., { waitForPersistence: true })`；手动精简/摘要两路径（`server/routes/session.js`，detached 与同步）在挡板立起后停旧 runtime（hosted session 停机路径必经 close-and-save 持久化确认，失败即抛错阻断）再提交——两者提交时快照已落盘。手动换头端点 `POST /threads/:id/head` 的退役发生在 commit 之后（旧 runtime 提交时可能仍在运行），提交时读到的是最后一次持久化的快照：正常手动换头发生在轮次结束后，快照已含末轮消费事实；轮次进行中发起的换头其末轮增量可能缺失，此时末轮引用退回看板证据口径，属已知窗口，不放宽为等待（等持久化会拖长端点延迟，且该端点语义是「立即换头」）。

**验收**：`test/thread-succession-snapshot-evidence.test.js` 8 用例——S0 缺陷复现（未装配读取器、只靠看板：忙时输入误判未结清、通知带原文进新 head 首轮）；S1 忙时输入已进上下文（回执 + lastCallOutcome）不建未结清、新 head 首轮无通知；S2 更早一轮的轮次事件整段不在看板（上报失败或被看板窗口裁掉）、末轮结果也不覆盖它时按消息回执判定——「轮次开始」事件自带的指令编号也是正向证据，所以更早一轮必须在看板里一条事件都没有，回执才是唯一证据；S3 既无看板引用也无回执的指令仍转未结清；S4 看板 missing / corrupt 不以快照放行；S5 快照读取抛错 / 不存在时换头照常、结果与只有看板证据一致；S6 经接续材料继承的更早一棒消息不证明本棒消费——投递终态迟到的指令（同 `thread-succession-timing` 的 G2 场景）其消息经 seed 继承进当前棒快照、回执记的是上一棒会话，按 `inputReceipt.sessionId` 过滤排除后仍转未结清，迟到投递窗口的既有语义不变；S7 生产装配的真实读取器 `loadSessionSnapshot` 从真实落盘位置读到快照时，自动接续与手动换头端点 `POST /threads/:id/head` 都不再把已进上下文的忙时输入判未结清。
