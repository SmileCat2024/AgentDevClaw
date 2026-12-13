# 命令回执边界：TLA+ / TLC 试验

面向产品确认的历次发现总表见 [产品确认与裁决清单](../../docs/investigations/2026-11-17-tla-product-decision-register.md)：按用户入口、业务影响、证据和待决定事项区分当前缺陷、历史修复与模糊边界。

顺序扩展的协议验证见 [协议缺口验证](PROTOCOL-GAPS.md)：消费事实与接续证据、取消截点、退役恢复、上下文去重和待核对活性。各项以文档中的实际完成状态为准。

深化验证入口见 [回执与接续协议深化检查](DEEP-MODELS.md)：独立 Viewer 回执与接续投递窗口模型、13 个场景（含活性和模型变异）、真实 500 条历史边界回放。运行 `node specs/tla/check-deep-models.mjs`；原始基准模型与以下命令保持独立。

宿主投递面模型见 [HostDeliveryPlane.tla](HostDeliveryPlane.tla)：Thread Inbox 指令从 pending 到 delivered 的最后一跳——双真相源（宿主注册表条目 vs viewer 采纳身份）、投递触发票、换头与 runtime 退出干扰预算。8 场景（修复前后死锁对照、活性假设边界、变异辨别力），运行 `node specs/tla/check-host-delivery.mjs`。发现与裁决事项见 [2026-11-18 宿主投递面调查](../../docs/investigations/2026-11-18-host-delivery-deadlock-and-liveness.md)。

换棒时已投递指令的处置规则对照见 [SuccessionRule.tla](SuccessionRule.tla)：单条指令、单个退役棒，对照三种规则——只看看板轮次事件、看板加保存记录正向补全、保存记录为准。第三种是拟议规则，尚未实施，也未获产品裁决。模型覆盖投递、进入上下文、保存、事件迟到与丢失、截断归档、整体恢复、崩溃、停机失败、换棒提交、未结清通知重复、转交、处置，以及规则升级后对存量记录的重新核对；18 个场景（9 个通过项，9 个预期反例探针，其中 2 个活性），运行 `node specs/tla/check-succession-rule.mjs`。场景全部符合预期只说明规则在模型假设下自洽，不等于生产实现已被证明。

事务化接续的拟议模型见 [SuccessionTransaction.tla](SuccessionTransaction.tla)：把“撤销旧 runtime 的执行权”与“关闭它的进程”拆开——冻结并保存确认但不关闭，提交事务内撤销执行权，成功之后才关闭，失败则丢弃后继、解冻、回到原状。12 个场景：4 个完整探索（含有界故障下的活性），6 个各去掉一条顺序规则并命中对应不变量，2 个各拿掉一条环境假设并使活性失败。运行 `node specs/tla/check-succession-transaction.mjs`。这是拟议设计，未实施，待产品裁决；与现有“提交前先关”设计的关系、数据核查和裁决事项见[2026-12-13 收敛记录](../../docs/investigations/2026-12-13-transactional-thread-succession.md)。

聊天宿主连续性见 [ChatHostContinuity.tla](ChatHostContinuity.tla) 与 [重构计划和实验结果](../../docs/plans/2026-11-30-chat-host-continuity.md)。模型区分当前打开的对话、已展示的 Session、已观察的 head 和运行时目录，检查视图安全性与有条件收敛。运行 `node specs/tla/check-chat-host-continuity.mjs`。草稿结算的细化模型见 [ThreadDraftReceipt.tla](ThreadDraftReceipt.tla)：提交即取走草稿、准备期间换头、成功回执不改草稿、失败恢复不覆盖新内容；运行 `node specs/tla/check-thread-draft-receipt.mjs`。它不建模服务端命令消费回执。手动接续的持久对账见 [ManualHandoffRecovery.tla](ManualHandoffRecovery.tla)，运行 `node specs/tla/check-manual-handoff-recovery.mjs`。该模型将保留操作、立挡板、写入受理、换头与回执落盘分别建模；接口用例另行验证实际读写和故障收敛。页面重载后的对话恢复见 [ConversationRestore.tla](ConversationRestore.tla)，运行 `node specs/tla/check-conversation-restore.mjs`：启动时读取权威期间用户离开、默认落地与恢复的先后、只有权威确认结束才放弃目标。接续反馈按访问归属见 [HandoffVisitPresentation.tla](HandoffVisitPresentation.tla)，运行 `node specs/tla/check-handoff-visit-presentation.mjs`：已结算的结果不跨访问重现，进行中与未确认的操作被新访问接管。

Coder 工单协议的实验见 [CoderJobDelivery.tla](CoderJobDelivery.tla) 与[性质和反例](../../docs/investigations/2026-11-30-coder-job-delivery-model.md)。运行 `node specs/tla/check-coder-job-delivery.mjs`：验证权威工单、两端换代、结果接管与通知交接，不依赖旧监视器或实时通知。运行 `node specs/tla/check-coder-job-ledger-txn.mjs`：验证 [J1 事务模型](CoderJobLedgerTxn.tla) 在提交前后中断、回执丢失及旧读竞争下的提交规则，含续办的授予、归还与结算。J2 运行 `node specs/tla/check-coder-job-execution-handoff.mjs`（[执行授权](CoderJobExecutionHandoff.tla)，含换头失败后放弃封存）及 `node specs/tla/check-coder-job-thread-fence.mjs`（[空槽封存](CoderJobThreadFence.tla)）。J3 运行 `node specs/tla/check-coder-job-followup.mjs`（[续办授权与交接](CoderJobFollowup.tla)）：账本记为处理完成的前提是通知到达过会话输入。删除守卫运行 `node specs/tla/check-coder-job-thread-deletion.mjs`（[线程删除](CoderJobThreadDeletion.tla)）：欠通知的线程不能删除，删除之后不能再打开通知通道。

工单中断结果见 [CoderJobOutcome.tla](CoderJobOutcome.tla)：运行 `node specs/tla/check-coder-job-outcome.mjs`，检查结果不可覆盖、人工核对不触发二次通知、接续不提前结账，以及归档后旧执行可收敛。[CoderJobOutcomeDelivery.tla](CoderJobOutcomeDelivery.tla) 检查通知入队后普通停止不丢弃、回执不明不自动重投；运行 `node specs/tla/check-coder-job-outcome-delivery.mjs`。末跳模型检验有限重试域的安全性，不承诺模型必定读到通知。[CoderJobReportOrigin.tla](CoderJobReportOrigin.tla) 检查工单报告只能来自授权轮、属于工单的 Shell 唤醒能推进工单；运行 `node specs/tla/check-coder-job-report-origin.mjs`。

消息同步见 [MessageSync.tla](MessageSync.tla) 与[版本正确性与断线恢复实验](../../docs/investigations/2026-12-02-message-sync-contract.md)。运行 `node specs/tla/check-message-sync.mjs` 检查读写交错、漏通知与视图归属；配套性质实验验证跨版本增量，真实代码回放核对 Runtime 发布、Viewer 与浏览器的具体缺口。

对话运行状态的[契约、落地边界和基线反例](../../docs/investigations/2026-12-02-runtime-status-contract.md)：运行 `node specs/tla/check-runtime-status.mjs <execution|sync|binding|stop>`，分别检查[执行事实](RuntimeExecution.tla)、[两段同步](RuntimeStatusSync.tla)、[执行者及连接归属](RuntimeBinding.tla)和[定向停止与回执](RuntimeStop.tla)。停止模型的取消截点只覆盖单个有序队列；跨层取消的反例见[取消截点实验](PROTOCOL-GAPS.md#二取消截点与跨层取消)。[手动停止候选协议](../../docs/investigations/2026-12-02-stop-admission-contract.md)区分两类证据：`node specs/tla/check-runtime-status.mjs stop-admission` 检查[单次停止](StopAdmission.tla)；`node specs/tla/check-runtime-status.mjs stop-protocol` 运行[组合参考模型](StopProtocol.tla)，完整探索尚未验完。基线严格回放预期因契约断言失败，不能作为生产正确性的证明。

独立会话输入重投见 [SessionInputReplay.tla](SessionInputReplay.tla)。运行 `node specs/tla/check-session-input-replay.mjs` 检查同一会话内的提交键唯一性、停止后不复活、回读不受新输入门禁影响和不同载荷不覆盖原记录。丢键、先检查新输入门禁、覆盖原载荷是预期失败的对照。模型假定会话归属已确定、账本事务是原子的；[入口测试](../../test/session-input-replay.test.js)另行检查真实传输与账本回读。

看板读缓存的写入失效见 [BoardReadCache.tla](BoardReadCache.tla)：`WorkThreadBoard` 的一次看板写入与读缓存条目交错之后，缓存里会不会留下与文件不一致的条目，对照修复前的做法与三种候选做法。运行 `node specs/tla/check-board-read-cache.mjs`（12 个场景：7 个应当出反例，5 个完整探索）；真实代码回放运行 `node --test specs/tla/board-read-cache-replay.test.mjs`，在相邻 AgentDev 构建出的 `WorkThreadBoard` 上重演四个读写窗口。场景表、与真实实现的映射和模型边界见下文「看板读缓存」。

本试验检查“领取命令 → 写入内存 Context → 保存 Session 快照 → ack”与保存失败、取消、runtime 重启的交错。它是诊断工具，不是新的产品契约，也不代表整个命令系统已获证明。生产实现未因本试验改变。

本地新建、分支和「从这段继续」的左栏交接见 [ConversationCreation.tla](ConversationCreation.tla)，运行 `node specs/tla/check-conversation-creation.mjs`。检查单笔创建的唯一性、连续性、目标分组、启动判定、切走不抢焦点、旧读不回退和最终收敛。假定请求最终返回、启动有确定结果、探测有进展；不覆盖后续关闭、归档、断网或服务重启。反例组须命中指定不变量，不计入正确规则的完整探索。对应[入口与投影性质测试](../../test/conversation-creation-properties.test.js)还检查了同目录并发创建互不占用对方的行。

对话打开时的身份见 [ConversationEntryIdentity.tla](ConversationEntryIdentity.tla)。运行 `node specs/tla/check-conversation-entry-identity.mjs`，检查已具备明确目标时，导航不等待全量线程列表，且列表与运行时就绪的先后不改变编辑状态归属。修复前定键、只补新建、等待全量列表均保留为反例；实现回放及范围见[调查记录](../../docs/investigations/2026-12-11-conversation-entry-identity.md)。

## 基准与前置条件

首次验证基准（2026-11-16）：

- AgentDevClaw：`b5507f7ee73f58832fa42f10c909a0cccc096070`
- AgentDev：`47a8c5f7c014cac0ff87052cc181288d33ddf12d`
- Java 21；官方 TLA+ Tools 1.7.4（TLC 2.19）。

模型运行入口只依赖 Java 与 `tla2tools.jar`，不依赖 npm 安装。当前容器默认 jar 位于 `~/.local/share/tlaplus/1.7.4/tla2tools.jar`；其他机器通过 `TLA2TOOLS_JAR` 指定。脚本固定 seed/fingerprint、单 worker、1 GB 堆、60 秒上限；超时或解析错误算运行失败，不算模型通过。

实现回放消费相邻 AgentDev 的 core/viewer 构建产物。根依赖为本地链接时，先在相邻仓库执行：

```bash
npm install --ignore-scripts --no-audit --no-fund
npm --prefix packages/core run build
npm --prefix packages/viewer run build
```

不要用陈旧 dist 或无关 registry 版本解释首次结果。后续修改代码时须重新构建并复核反例，不把旧行为永久固化成正确性要求。

## 运行

在 Claw 根目录：

```bash
# 四份配置：两份完成有限状态探索，两份应给出指定反例。
node specs/tla/check-receipt-boundary.mjs

# 实现观察回放：确认当前实现是否仍能复现两条路径。
AGENTDEV_VIEWER_HTTP_BIND=127.0.0.1 node --test specs/tla/receipt-boundary-replay.test.mjs

# 严格契约检查：首次基准上应失败，不是环境错误。
REQUIRE_RECEIPT_DURABILITY=1 AGENTDEV_VIEWER_HTTP_BIND=127.0.0.1 \
  node --test --test-name-pattern='TLC durability trace' specs/tla/receipt-boundary-replay.test.mjs
```

模型日志、完整反例、实际模型副本和提交信息保存在 `specs/tla/artifacts/run-*/`，目录不入 Git。驱动器返回 0 只表示“预期通过与预期反例均成功重现”，**不表示生产可靠性检查全绿**。直接运行 `ReceiptBoundary-durability.cfg` 得到退出码 12；严格实现回放得到退出码 1。

回放使用真实 Agent、CallArbiter、Viewer 队列/claim/ack 和空闲邮箱模块；SessionStore 为可注入失败的内存记录器，模型客户端只捕获发送内容。Viewer 不调用 `start()`，不监听端口或 UDS；队列写入独立临时目录并在用例后清理。取消路径调用 Viewer 的实际取消原语，不声称覆盖 HTTP/UDS 中断传播。邮箱恢复后的 resume 使用收集器截住，专门观察 ack 发生时的持久化前提，不执行真实后续业务。

## 四份配置各自声明什么

| 配置 | 性质与首次结果 | 解释 |
|---|---|---|
| observations | 类型、命令去向不消失、消费与取消不重叠；258 个可达状态，完成 | 仅证明模型内这些有限安全性质 |
| durability | 增加 `AckRequiresSnapshot`；反例 | 保存失败后 Context 残留，被邮箱当成已保存事实而直接 ack |
| always-save | 取消 Context 直接 ack 捷径；254 个可达状态，完成 | 对照实验，只改变模型，不是已实施或获批准的生产修复 |
| cancel-policy | 关闭保存失败动作，检查取消残留不再送往模型；反例 | 保存成功 → 取消 → ack 拒绝 → 下一普通请求仍携残留；需裁决语义与隔离方式 |

`ReceiptBoundary.tla` 不包含任务正文，仅以命令 ID 集合代表有身份的消息。`CommandCount=2`，一条保存失败路径、一次进程恢复、一次后续普通调用；runtime/head 身份固定，不检查换代 fencing、旧回执、ack 响应丢失、去重历史裁剪、跨进程写锁、Viewer 文件损坏或断电持久性。允许 stuttering（状态不变），本次不检查最终完成等活性或死锁性质。模型保留“快照已完成 / 未完成”的区别，不建模磁盘字节写到一半。

## 动作与真实实现的映射

| 模型动作 | 实现依据 |
|---|---|
| Claim | `AgentDev/packages/viewer/src/viewer-worker.ts::claimCommandInput`；`scripts/runtime-passive-mailbox.js` 的 Context 回执捷径 |
| AppendContext / SaveSnapshot | `AgentDev/packages/core/src/core/agent.ts::executeCall`：追加带身份消息后保存，再 ack |
| SaveFails | Agent catch 保留 Context；CallArbiter 结束失败 envelope；宿主 `callFinished` 的补存也可能失败或尚未完成 |
| AckAccepted | Viewer `acknowledgeCommandInput`，成功原子移除队列并保存消费引用；Viewer 信任消费方已完成保存 |
| CancelQueued / AckRejected | Viewer `cancelDurableQueuedInputs` 与 ack 不匹配拒绝；回放直接驱动真实原语 |
| OrdinaryCall / RunModel | Agent 后续调用复用 `persistentContext`，真实模型请求序列化仍含残留用户文本 |
| Restart | 仅抽象为 Context 从最后成功快照恢复，不是实际子进程崩溃实验 |

要求来源：ADR-0047 §5、§6.1、§6.3。最新 fast-check 测试范围见 `docs/reference/thread-state-matrix.md` 的“性质测试：操作过程与恢复边界”；其中明确不覆盖 Viewer claim/ack 与 cancel 全链竞争。本试验补充该跨层接缝，不替代现有性质测试。

调查结论、争议与定向回归结果见 [试验报告](../../docs/investigations/2026-11-16-tla-receipt-boundary-experiment.md)。

## 看板读缓存

[BoardReadCache.tla](BoardReadCache.tla) 检查 `WorkThreadBoard` 读缓存的写入失效。读缓存按文件 mtime+size 失效；一次看板写入是先读后写，经临时文件加改名替换文件。写入与一次读取交错时，读方可能在写完之后才把读取期间得到的内容放回缓存，而此后没有任何路径再去碰这条条目。模型对照修复前的做法与三种候选做法，回答「写完之后缓存里还会不会留下与文件不一致的条目」。

```bash
# 模型：12 个场景，应当出反例的出反例，应当完整探索的完整探索
node specs/tla/check-board-read-cache.mjs

# 实现回放：在相邻 AgentDev 构建出的真实 WorkThreadBoard 上重演四个读写窗口
node --test specs/tla/board-read-cache-replay.test.mjs
```

### 场景

规模固定：没有外部修改方时是两个读方、两次写入；带外部修改方时交错数增长很快，缩到一个读方、两次写入、一次外部修改，才能在 60 秒上限内完整探索。TLC 遇到第一个被违反的不变式就停，所以应当出反例的场景只检查应当被击穿的那一条，应当完整探索的场景检查该方案下应当成立的全部不变式。「状态数」是 TLC 生成的状态；出反例的场景探索停在反例处。

| 场景 | 方案 | 检查的不变式 | 结果 | 状态数 | 反例的形态 |
|---|---|---|---|---|---|
| baseline-stale | 修复前：写后摘条目，读取不校验 | NoStaleEntrySurvivesWrite | 反例 | 2686 | 读方在写入完成后把写入前的内容放回缓存，条目一直留着 |
| baseline-safe | 同上 | TypeOK、NoBadRead | 完整探索 | 20337 | |
| restat-only-stale | 读完文件再查一次文件戳 | NoStaleEntrySurvivesWrite | 反例 | 7353 | 复核的物理完成与读方续体之间还能让出，写入的改名落在其间 |
| restat-only-safe | 同上 | TypeOK、NoBadRead、EntryTruthfullyLabeled | 完整探索 | 56679 | |
| inflight-flag-stale | 写入进行中置标志 | NoStaleEntrySurvivesWrite | 反例 | 2889 | 读取起点早于写入、放回晚于写入完成的读方看不到标志 |
| inflight-flag-safe | 同上 | TypeOK、NoBadRead | 完整探索 | 22059 | |
| generation | 写入代际校验（采用） | TypeOK、NoBadRead、NoStaleEntrySurvivesWrite | 完整探索 | 32588 | |
| generation-label-probe | 同上 | EntryTruthfullyLabeled | 反例 | 2499 | 改名已物理完成而写方续体未执行时，条目短暂落后于文件；续体一执行就摘掉 |
| generation-external | 同上，加外部修改方 | TypeOK、NoBadRead、NoOwnWriteLeavesStaleEntry | 完整探索 | 8399 | |
| generation-external-unconditional | 同上 | NoStaleEntrySurvivesWrite | 反例 | 319 | 外部修改留下失效条目，本类观察不到 |
| mutation-no-drop | 写后只推进代际，不摘条目 | NoStaleEntrySurvivesWrite | 反例 | 561 | 写方续体之前就已放回的条目没人摘 |
| mutation-no-bump | 写后只摘条目，不推进代际 | NoStaleEntrySurvivesWrite | 反例 | 2686 | 晚到的读方照旧放回 |

四条不变式的含义：

- NoBadRead：读到的内容在读取期间上过盘。所有方案都应成立。
- NoStaleEntrySurvivesWrite：写方续体执行完之后，缓存里要么没有条目，要么条目的戳就是文件当前的戳。没有外部修改方时，失效条目只可能来自本类写入。
- NoOwnWriteLeavesStaleEntry：有外部修改方时的修复目标，只对「入缓存之后完成过本类写入」的条目提同样要求。
- EntryTruthfullyLabeled：任何时刻条目装的内容都是它认定的那个戳对应的。

写入代际校验下前三条都成立。第四条被它击穿一次，属预期：写方续体执行之前，条目只能短暂落后于文件；这条条目命中不了，续体一执行就摘掉。写后「摘条目」与「推进代际」缺一不可，两个变异场景各出一条反例。

### 动作与真实实现的映射

| 模型动作 | 实现（`AgentDev/packages/core/src/core/workthread/board.ts`） |
|---|---|
| StartRead：同步记下写入代际 | `getState`、`readSummary`、`readStateDetailed` 在首个 `await` 之前取 `_writeGen` |
| StatPhys / StatCont | `stat` 的物理完成与续体。文件不在时摘条目，返回 null 或 missing；戳对得上就命中 |
| ReadPhys / ReadCont / StoreResult | `readFile` 的物理完成与续体。`_storeIfUnchanged` 比对代际后才放缓存，比对与放之间不让出 |
| RenamePhys | `atomicWriteJson` 里的改名。文件在这一步换成新内容 |
| WriteCont 里的 SettleWrite | 改名之后的续体 `_settleWrite`，同一段同步代码里摘条目、推进代际 |
| 写方的内部读 | `mutate` 开头的 `getState` |
| ExtWrite | 不经本类的文件改写 |

### 实现回放

[board-read-cache-replay.test.mjs](board-read-cache-replay.test.mjs) 用同样的两步拆法驱动真实的 `WorkThreadBoard`：文件调用照常执行，续体扣住，按给定顺序放行。判定基准是磁盘上的看板文件。「收尾之后不留失效条目」从公开返回值上观察不到，回放直接读缓存对象，所以 `WorkThreadBoard` 的缓存字段改名时回放要同步更新。

模型里读方与写方同时起步，baseline-stale、restat-only-stale、inflight-flag-stale 三条反例在真实代码上是同一形态。回放因此按真实代码上的四个窗口重演，每个窗口都断言读取返回磁盘当前内容、写入收尾之后缓存里没有与文件不一致的条目：

| 窗口 | 调度 | 能认出的破坏 |
|---|---|---|
| 1 | 读方读完写入前的内容，续体排在写方收尾之后 | 读取不校验（修复前）；写后不推进代际；写后不摘条目 |
| 2 | 读方查过写入前的文件戳、读到写入后的内容，续体排在收尾之后 | 同窗口 1 |
| 3 | 改名已落地、写方续体未执行。期间三次读取都返回磁盘当前内容，第三次命中摘要条目 | 写后不摘条目 |
| 4 | 读方在写完临时文件之后、改名落地之前读完 | 收尾提前到改名之前；写后不摘条目 |

回放在修复前的构建上失败于窗口 1、2，报「摘要缓存里留着一条与磁盘不一致的条目」；在修复后的构建上全部通过（四个窗口加一项观察点自检）。窗口 3、4 修复前后都通过，它们钉住的是「收尾必须在改名落地之后」和「收尾期间读到的仍是磁盘内容」。

### 边界

- 前提：文件戳与内容版本一一对应。这是 mtime+size 失效口径自身的假设；粗粒度时间戳或伪造 mtime 造成的戳复用不建模。
- 不建模：读文件失败与解析失败、写入失败、外部删除文件、批量读取的目录预筛。两份缓存（完整状态与摘要）同戳、一同失效，合并为一个变量。
- 一个写方，并假定实现按线程加锁串行。按这条假定核对实现时发现创建看板（`ensureInit`）原先不在串行链上：`reopenBoard` 或 `resume` 与一次运行时事件同时初始化同一个不存在的看板，会互写同一个临时文件。创建步骤已改为与写盘共用同一条链。
- 外部修改留下的失效条目，模型不要求立刻消失：本类观察不到外部修改，条目等下一次读取按文件戳自愈。外部删除文件插在一次读取或隔离进行当中时的行为（返回 missing 还是报错）未定，不在模型与回放的范围内。
- 这是诊断工具，不是产品契约。模型通过不等于生产实现已被证明。
