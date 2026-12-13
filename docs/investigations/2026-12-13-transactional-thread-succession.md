# 事务化接续：接续失败回到原状，成功才关闭旧 runtime

日期：2026-12-13。状态：收敛模型已落盘并通过 12 个场景；设计**待裁决**（需要修订 [ADR-0040](../adr/0040-context-guard-tri-state-auto-rotation.md) 决策 5），生产流程没有因本记录改变。本次调查确认的两项实现缺陷——作废的恢复指令没有同步到宿主输入账本、接续失败后遗留未提交的后继会话——登记在[裁决清单](2026-11-17-tla-product-decision-register.md)的 B7、B8，修复状态以清单为准。

## 先读结论

1. **“接续把自己杀死”是流程顺序造成的。** 现在的接续一开始就关闭旧 runtime，然后才生成摘要。摘要这一步会失败；失败时进程已经关了，系统也不会把它开回来。
2. **“失败后卡死”是一项回归缺陷。** 接续失败后，框架会把一条已经不成立的内部恢复指令作废。线程输入从 2026-12-02 起多记了一本宿主输入账本，而作废这件事没有同步到账本，那条指令在账本里永远排在队首，后面的输入全部领不走。
3. **“成功才关闭”可以收敛，但必须把两件事拆开。** 撤销旧 runtime 的执行权，和关闭它的进程。前者必须和换当前会话放在同一笔里；后者才能挪到成功之后。只挪关闭、不撤销执行权，换头之后旧 runtime 仍能领到输入。
4. **收敛的前提是六条顺序规则同时成立。** 少任何一条，模型都会给出反例：旧会话被改写、出现未提交却可见的后继、冻结残留、无人值守反复接续等。
5. **“失败后最终能恢复”只在对故障次数有界的假设下成立**，并且依赖两条对环境的假设。
6. **“半成品后继”在现有数据里确实存在。** 只读扫描发现 6 个由接续创建、但从未成为任何线程当前会话的对话，全部未归档、在列表中可见。

## 一、问题还原

以下均为当天实测，时间按 2026-12-13。

**接续失败时旧 runtime 已经关闭。** 创意工坊一个会话上下文超限，守卫发起接续。`server/thread-control/thread-rotation.js` 先调用 `stopManagedAgent(…, { waitForPersistence: true, forSuccession: true })` 关闭旧 runtime（这一步同时是保存屏障：保存确认之后才读快照），然后才做变换。变换需要 `system` 角色的模型预设，创意工坊没有配置，抛出 `No model preset resolved for in-process summary … role=system`。失败路径再退役一次旧 runtime，线程落 `rotation_failed`。此时旧 runtime 已退出、后继没有建立，用户看到的就是“把自己杀死”。

**失败后线程卡死。** 接续开始时，框架会往线程里放一条恢复指令（幂等键 `succession:<线程>:<源会话>`），意思是“前面的内容已压缩，请继续”。接续失败后当前会话没有变，这条指令的前提不成立，框架把它作废（`AgentDev/packages/core/src/core/workthread/core.ts` 963–979，原因 `succession_precondition_violated`；对应状态矩阵 M4-R3-VOID）。

线程输入从提交 `4f69fb23`（2026-12-02 23:08）起接入宿主输入账本（`server/manual-stop-ledger.js`）。修复前，账本里一条输入只有三条取消路径：归档封存；取消归档或启动对账（只认线程记录里状态为 `cancelled` 的指令，见 `server/thread-control/thread-lifecycle.js` 当时的 `reconcileCancelled`）；轮次以 `owner_revoked` 结束。**作废（FAILED）不在其中。** 于是那条恢复指令在账本里停在 `pending`，而且从未提供给任何一代 runtime（`offered_epoch` 为空）。账本按先后顺序领取，队首领取条件不满足时一律返回 `not-offered`，后面的输入全部被挡住，也没有任何触发点会清除它。这一项已修复，见第九节切片 1。

**这是回归，不是线程一贯的行为。** 编程小助手历史上有 9 条线程出现过接续失败，其中 8 条之后恢复正常：它们的作废指令在账本里没有行，无物可堵。12 月 3 日之后撞上“接续失败并留下作废指令”的，只有创意工坊当天 16:21 和 19:30 两次，两次都堵。对账钩子的引入提交是 `3735b1ae`（2026-12-03 14:48）。

## 二、现有设计靠“先关”满足的约束

把关闭挪到成功之后，不能只是调换两行代码。“先关”同时替设计满足了下面这些条件，新流程必须逐条另有办法满足。

| 必须成立的条件 | 出处 | 现设计怎么满足 | 新流程怎么满足 |
|---|---|---|---|
| 做变换之前，旧会话的最后状态已确认落盘，之后不再被改写 | ADR-0047 的 11-26 补记；`thread-rotation.js` 头注；`test/thread-rotation-save-barrier.test.js` | 关闭即保存并确认 | 新增“冻结并保存确认”，不关闭 |
| 接续期间旧会话不再收到输入 | 状态矩阵 M4-R-F；`local-features/context-guard/src/index.ts` | 收件箱立挡板；runtime 已关，天然收不到 | 挡板照旧；runtime 进入冻结 |
| 换头之后旧 runtime 不得再领取或执行 | `RetirementRecovery.tla`；裁决清单 B5；`specs/tla/PROTOCOL-GAPS.md` 第三节 | 只靠关进程 | 提交事务内撤销旧一代的执行权 |
| 重试只能由人工输入触发 | ADR-0040 决策 5；`context-guard/src/index.ts` 关于一次性保险丝的注释 | runtime 已不在，必须有人打开会话才重启 | 失败时重新武装一次，并继续拦机器唤醒直到人工输入 |
| 失败不丢工作：待发消息仍归当前会话 | `thread-rotation.js` 失败路径；ADR-0047 第二节 | 已满足 | 不变 |
| 换头是一笔事务：推进当前会话、指令分类、清挡板同笔完成 | 状态矩阵 M3；框架 `commitSessionSuccession` | 已满足 | 不变，把“撤销旧代执行权”并进去 |
| 恢复指令不能对没换头的会话宣读 | 状态矩阵 M4-R3-VOID | 已满足 | 不变；另需补“作废要同步到账本”（B7） |
| 账本与线程记录对同一条指令的结论一致 | 状态矩阵 3.6（只有归档一节明文） | 缺失，即本次卡死 | 必须补，两种流程都要 |

“只挪关闭、不撤销执行权”在现有模型和现有代码上都有反例：

- `node specs/tla/check-retirement-recovery.mjs`：`manual-window`（提交后再关）与 `stop-failure`（停止失败）都违反“换头后旧 runtime 不得领取”，`automatic-stop-first`（提交前先关）通过。
- `REQUIRE_RETIRED_RUNTIME_FENCE=1 node --test specs/tla/retirement-recovery-replay.test.mjs` 在当前代码上退出码 1：换头已提交后，旧 runtime 的注册身份照样领到属于旧一代的指令。也就是说，现在唯一能拦住旧 runtime 的动作就是关闭进程。

## 三、数据核查：未提交的后继会话

后继会话的记录在拉起它的 runtime 之前就已写入（`server/routes/session-handoff-helpers.js`：`createPrebuiltSession` 在前，`startManagedAgent` 在后）。之后任何一步失败，`thread-succession.js`、`thread-rotation.js`、`thread-integration.js` 三处都没有清理分支。

只读扫描 2147 条线程、7 个工作空间的会话索引，共 6 个由接续创建（`metadata.resumeMode === 'compacted'`）、来源会话在某条线程链里、自身却从未进入任何线程链的会话，全部未归档。把每个会话的快照与接续包原件（`handoff.seedMessages`）逐条比对，分出“后继创建之后新产生的消息”后，实际是 5 个失败遗留、1 个正常使用的对话：

| 工作空间 | 失败遗留 | 成因 | 创建后新产生的消息 | 不是遗留的 |
|---|---|---|---|---|
| 编程小助手 | 2 | 后继 runtime 未就绪（`successor_runtime_not_ready`，12-07）；服务重启收敛（`commit_not_reached restart_convergence`，10-29） | 1 个无，1 个只有 5 条系统摘要 | 1（11-03）：创建后有 8 条用户输入，是用户接着使用的对话 |
| Coder | 3 | 后继 runtime 未就绪（11-05）；线程归档时接续仍在途、后继在归档之后才创建（10-11，2 个） | 2 个无，1 个只有 3 条系统摘要 | — |
| 创意工坊、memo、agent-studio、feature-creator、flow-workspace | 0 | — | — | — |

5 个遗留里都没有在后继中新输入的用户消息。这直接违反“后继要么是已提交的当前会话，要么不存在”，登记为 B8。存量属于用户数据，本次没有处理。

判定遗留不能只看形状，也不能数消息条数或轮次号：后继的 runtime 一启动就把接续包内容写进快照，带入的消息可以有一百多条，带入的用户消息也可能带轮次号。可靠做法是与接续包原件比对；接续包读不到或前缀对不上时按“无法判断”处理，不删除。

## 四、收敛后的流程

**准备阶段（旧 runtime 还在，但被冻结）**

1. 立挡板，同现在。
2. 通知旧 runtime 进入接续冻结：停止给它派新输入、等它手上的输入处理完、拒绝一切新输入（人工和机器都拒）、保存当前会话并回报已落盘。收到落盘确认之后才读快照。保存失败就在这里中止，此时什么都没有关。

**生成阶段**

3. 生成摘要或精简，建立后继会话，拉起后继 runtime，等它就绪。

**提交阶段（一笔事务）**

4. 撤销旧一代的执行权、推进当前会话、指令分类、清挡板。

**成功收尾**

5. 关闭旧会话；进程里没有别的会话则退出。关不掉只算资源没回收：显示“旧执行尚未隔离”并后台重试，不再影响正确性。

**失败中止（任何一步失败）**

6. 丢弃后继、解冻旧 runtime、记失败、撤挡板；待发消息保留，仍归当前会话。
7. 作废恢复指令，并同步到账本。
8. 通知旧 runtime 解冻，重新武装一次过界触发，继续拦机器唤醒直到人工输入。

“回到原状”指运行时和消息通道恢复可用。线程记录上的 `rotation_failed` 是刻意保留的提示标志（状态矩阵 F2），不影响线程接活，建议保留。

## 五、必须同时成立的六条顺序规则

每一条对应 `SuccessionTransaction.tla` 里一个去掉该规则的对照场景。

| 规则 | 违反时的反例（场景名） |
|---|---|
| 关闭可以挪到成功之后，撤销执行权不能挪，必须和换当前会话同一笔完成 | `no-fence-commit-then-close`：换头后旧 runtime 仍消费了输入（违反 `NoConsumeAfterCommit`） |
| 冻结要等旧 runtime 手上的输入处理完，才能保存确认 | `freeze-without-drain`：保存确认后旧会话又被改写，那条输入会丢（违反 `NoConsumeAfterSave`） |
| 失败中止要么一步做完，要么固定为“丢弃后继 → 解冻 → 撤挡板” | `abort-barrier-first`：撤挡板后出现未提交却可见的后继（违反 `NoSuccessorWithoutCommit`） |
| 服务重启收尾时同样要解冻、丢弃未提交的后继 | `recover-keeps-successor`：未提交的后继残留；`remote-freeze-crash-no-unfreeze`：远程 runtime 的冻结态残留（违反 `NoStuckFreeze`） |
| 失败后的下一次接续只能由人工输入触发 | `retry-auto`：无人值守反复接续（违反 `RetryHumanThrottled`） |
| 关闭失败不破坏正确性，只留下“尚未隔离”的信号 | `tx-stop-fails` 通过：关闭失败后安全性与活性都成立，信号在场（`CloseSignalConsistent`） |

## 六、场景矩阵与重跑

模型：[SuccessionTransaction.tla](../../specs/tla/SuccessionTransaction.tla)。检查的八条不变量中，六条对应上文各条件，另两条是类型正确和“已提交的当前会话不被改回”。两条活性性质是“积压输入最终送达”和“被冻结且未被撤销的 runtime 最终解冻”。

```bash
node specs/tla/check-succession-transaction.mjs
```

| 场景 | 配置要点 | 声明结果 |
|---|---|---|
| `tx-happy` | 正常流程 | 完整探索通过 |
| `tx-bounded-faults` | 失败一次、崩溃一次（远程 runtime 冻结态可残留） | 通过，含两条活性 |
| `tx-stop-fails` | 关闭失败 | 通过，含两条活性 |
| `tx-abort-ordered` | 分步中止 | 通过，含两条活性 |
| `no-fence-commit-then-close` | 不冻结、提交时不撤销执行权 | 反例 `NoConsumeAfterCommit` |
| `abort-barrier-first` | 先撤挡板后收尾 | 反例 `NoSuccessorWithoutCommit` |
| `retry-auto` | 自动重试 | 反例 `RetryHumanThrottled` |
| `remote-freeze-crash-no-unfreeze` | 重启时不解冻 | 反例 `NoStuckFreeze` |
| `freeze-without-drain` | 冻结不等在途输入 | 反例 `NoConsumeAfterSave` |
| `recover-keeps-successor` | 重启时保留未提交后继 | 反例 `NoSuccessorWithoutCommit` |
| `lease-never-settles` | 拿掉“在途输入终会处理完” | 活性反例 |
| `host-never-wakes-head` | 拿掉“重启后有东西唤起 runtime” | 活性反例 |

2026-12-13 实跑 12 个场景全部符合声明。指定反例被找到只说明规则与不变量的关系成立，不等于生产实现已被证明。

## 七、活性成立的范围

“积压输入最终送达”只在有界故障下成立：失败一次、崩溃一次、关闭失败一次。持续失败或持续崩溃不在证明范围内，与 2026-11-18 调查 D12 的结论一致。

它还依赖两条对环境的假设，各自有一个拿掉假设后的活性反例：

- **旧 runtime 手上的输入终会处理完。** 不成立时，冻结会一直等下去（`lease-never-settles`）。所以真实实现里冻结等待需要超时或强制结清。
- **服务崩溃重启后，有东西唤起不在位的 runtime。** 这是宿主现有投递路径的行为；不成立时，重启后队列里的输入永远无人处理（`host-never-wakes-head`）。

这两条是模型用公平性条件显式声明的成立前提，不是从协议推导出来的结论；拿掉任何一条，主场景的活性即失败。修改模型时不要把它们并入协议自身的弱公平条件，否则“协议缺陷”与“环境不满足前提”两类失败无法区分。

## 八、与既有决策的关系

- **ADR-0040 决策 5** 明文否决了“失败后留在旧 runtime 等人工输入”，理由是旧 runtime 留着只会收到注定超限的输入，以及重试节奏应由人工输入控制。新流程用冻结、拦机器唤醒、失败时重新武装满足这两条理由，但这是修订一条已接受的决策，需要裁决（D15）。
- **裁决清单 B5 / D5**（旧执行未隔离时是否允许继续工作）：新流程把“隔离”定义为提交事务内撤销执行权，关闭降为收尾。`PROTOCOL-GAPS.md` 第三节挂着的“退役完成与 head 提交之间的隔离保证”由此有了候选答案。
- **状态矩阵四条 F2 锁定不动。** `rotation_failed` 仍是提示标志，挡板语义不变。
- **ADR-0047 第二节**对失败的约定是“head 与命令状态保持原样”。新流程在线程记录这一侧与它一致，补上的是运行时和账本两侧。

## 九、实施切片

切片 1 已实现，其余未实施。按依赖顺序：

1. **作废指令同步账本**（B7，纯缺陷修复，不依赖新流程）。**已实现（2026-12-13）。** 线程记录里已终态的指令（取消、作废）在四个时点按指令 ID 同步到账本：每次投递之后（`delivery-consumer.js` 的投递后对账，经 `thread-integration.js` 的 `setCommandReconciler` 由 `server.js` 装配到 `thread-lifecycle.js` 的 `reconcileSettledCommands`）、显式投递端点（`thread-routes.js`）、取消归档、服务启动。服务重启时启动对账自行修复存量。回归测试 `test/thread-ledger-settled-reconcile.test.js` 走框架真实的作废路径；状态矩阵格 M4-VOID-LEDGER。
2. **失败时丢弃未提交的后继**（B8，不依赖新流程）。
3. **提交时撤销旧一代执行权**：新的持久事实。接收队列的领取、宿主账本的领取、直投入口、runtime 自身四处都要认。涉及框架仓库的 Viewer 队列与 Claw 账本，兼修 B5。
4. **冻结并保存确认、关闭后移、失败后重新武装**：现在保存与关闭是同一个动作（`scripts/run-prebuilt-agent.js` 的 `session.remove()`：保存、释放资源、从进程里删掉会话、回报 `session-exited`），需要拆出“只保存并确认”的原语；守卫的过界触发是一次性的，需要加“失败时重新武装一次”；机器输入要在“提供”这一步就扣住——被拦下的已领取消息，执行器只是暂缓，不确认也不释放（`server/call-arbiter.js:480`），账本每次都会先领到它。
5. **同步文档**：修订 ADR-0040 决策 5；状态矩阵增加“旧 runtime 状态”和“账本结论”两根轴并建新格；`RetirementRecovery.tla` 的“提交前必须已关闭”改为“提交前必须已撤销执行权”。

切片 3 之前，B8 可以独立落地。

## 十、模型没有覆盖的

- **宿主输入账本。** 本次卡死的直接原因不在 `SuccessionTransaction.tla` 里。它属于现有的宿主投递模型（`HostDeliveryPlane.tla`）的范围，本次没有扩展。
- 每次只建模了一条输入、一次失败、一次崩溃。
- 恢复指令的作废过程本身。
- 新旧两代共用一个进程（同项目的会话可以共享 runtime 进程）。
- 人工输入能否越过前面被拦下的机器消息。

## 证据范围与重跑索引

- 模型与场景：`specs/tla/SuccessionTransaction.tla`、`specs/tla/check-succession-transaction.mjs`；逐场景配置与日志在 `specs/tla/artifacts/SuccessionTransaction-*/`。
- 现有设计的对照：`node specs/tla/check-retirement-recovery.mjs`（五场景全部符合声明）；`REQUIRE_RETIRED_RUNTIME_FENCE=1 node --test specs/tla/retirement-recovery-replay.test.mjs`（严格隔离探针退出码 1）。
- 存量遗留后继的扫描是一次性只读脚本，未入库；判定口径见第三节。
- 卡死现场的账本行是直接读取用户数据目录里的 `manual-stop.db` 得到的，读取时没有写入。
- 模型是手写有限抽象，不是生产正确性证明；真实实现需要在切片落地时配套回放测试。

相关文档：

- [现有失败语义 ADR-0047](../adr/0047-thread-succession-command-recovery-semantics.md)
- [守卫三态与自动接续 ADR-0040](../adr/0040-context-guard-tri-state-auto-rotation.md)
- [线程状态矩阵](../reference/thread-state-matrix.md)
- [协议缺口验证](../../specs/tla/PROTOCOL-GAPS.md)
- [宿主投递面调查（2026-11-18）](2026-11-18-host-delivery-deadlock-and-liveness.md)
