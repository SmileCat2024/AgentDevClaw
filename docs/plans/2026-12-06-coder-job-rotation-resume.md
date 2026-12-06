# Coder 工单接续：换会话不中断工单（ADR-0063 2026-12-06 修订）

日期：2026-12-06

依据：用户裁决（2026-12-06）——上下文到阈值时后台还有工作或待执行的唤醒，是常规工况，不是异常；接续照常进行，被打断的工作重做即可，派发方不需要感知有过接续。工单轮没正常收尾、运行时停了、通知没送达，才是真异常，转「需核对」。合理性按「无人值守能不能跑通」衡量。本计划把这条裁决写成可执行的改动。分工：主 agent 负责调研、规划与验收，Coder 负责实施。

状态：两轮修复均已通过主 agent 验收（2026-12-06，记录见第 9 节）；服务尚未重启，改动待重启生效。

## 1. 现状与问题

### 1.1 检查点是什么

它不是工作进度，是一串随机编号，作用是「让新会话接着干这张工单」的通行证。做到哪儿了靠接续摘要，每次接续都会生成，和检查点无关。检查点只在一个时刻发放：接续时停掉旧会话之前，宿主向旧会话要一次（`server/coder-job-executor.js` 的 `checkpointAndRetire` → `scripts/coder-job-execution.js` 的 `checkpoint()`）。

拿到检查点：账本记下它，换头提交把它带上，后继会话被授予同一张工单的新执行代号，收到「继续此前的任务」。

没拿到：工单转「需核对」（原因 `execution_runtime_stopped`），换头记录不绑工单，新会话除了接续摘要什么都收不到，永久停在原地；这条线程此后拒收新工单和追加指令，只能人工结清。

### 1.2 一次自动接续的真实顺序

1. 守卫观察到用量越线：`local-features/context-guard/src/index.ts` 的 `observeUsage` 立刻调用 `callArbiter.interruptActive(reason, { cause: 'context_rotation' })`。这一步**同步清空排队中的轮次**（`server/call-arbiter.js` 的 `clearQueued`），包括属于工单的唤醒轮。
2. 步骤边界：`agent.interrupt('context_rotation')`。当前轮以「被接续打断」收场；如果这一轮属于工单，执行授权进入 `pausedForRotation`。
3. 本轮完全结束后，守卫通知宿主换会话。
4. 宿主停旧会话（`server/thread-control/thread-rotation.js` 的 `rotate()` → `stopManagedAgent(..., { forSuccession: true })` → `retireRuntime` → `checkpointAndRetire`），向旧会话要检查点。

### 1.3 现在的发放条件与后果

`checkpoint()` 目前要求旧会话完全安静：没有在跑的后台命令（`hasLiveBackground()`）、没有待执行的唤醒（`agent.collectPendingWakeups().length`）、仲裁器空闲，并且执行授权还活着。任何一条不满足就不出检查点，工单转「需核对」。

正式账本里带工单的接续共 8 次，其中 2 次因此卡死（工单 `e824b1cd`、`38d83522`）。主 agent 用真实 Agent、真实仲裁器、真实账本和真实换头提交（只替换模型回复）实测出下面五种情形，全部以「需核对」收场：

| # | 越线那一刻的现场 | 为什么没出检查点 |
|---|---|---|
| 1 | 工单主轮还在跑，后台命令也在跑 | `hasLiveBackground()` 为真，被拒 |
| 2 | 工单在等后台结果，后台的唤醒轮正在跑（工单 `e824b1cd` 的实际情形） | 同上 |
| 3 | 有待执行的唤醒 | `collectPendingWakeups()` 非空，被拒 |
| 4 | 工单主轮还在跑，后台任务刚结束，它的唤醒轮在排队 | 守卫清队列时把唤醒轮清掉；`enqueueOwned` 的完成回调把「没跑就被清掉」一律当成工单没被准入（`job_turn_not_admitted`），执行授权提前结束；随后要检查点得到 `coder_job_wrong_execution` |
| 5 | 工单在等后台结果，唤醒轮排在一个普通轮次后面还没开跑 | 同第 4 种 |
| 6 | 越线之后、宿主停旧会话之前的间隙里，工单恰好做完并登记了结果 | 宿主只看到账本里工单还是执行中，要检查点被拒（授权已结束）；`retireExecutionRuntime` 把工单标成「需核对」，已经登记的结果作废 |

第 4、5 种的根源：`interruptActive` 只给**正在跑**的轮次记打断原因（`_drainInterrupts` 里的 `envelope.interruptedBy = cause`），被清出队列的轮次不带原因，执行端无法区分「被接续清掉」和「被用户清掉」。

现在就正确、必须保持的两种情形：后台全空时接续能续上并跑完；工单的最后一条回复刚好越线时，这一轮同样被接续打断，新会话续跑后完成。

## 2. 目标语义

**换会话这个动作本身，永远不让工单变成「需核对」。** 停旧会话时，工单只有两种合法去向：

- 工单还没做完：后继会话带着同一张工单继续执行，派发方只收到最终结果。
- 工单已经做完：结果正常发布。

「需核对」只留给真异常，这些路径的行为不变：运行时失联或无法核实身份、工单轮失败或被外部打断（手动停止等）、手动换头、取消未确认、报告没能落账。

### 不在本次范围

- 「需核对」状态本身的处置与清理，以及现存的需核对工单和线程。
- 手动停止 Coder 导致的「需核对」。
- 工单何时算做完的判定：`onCallFinished` 里「仍有属于本执行授权的后台工作或待执行唤醒就不发布结果」保持原样。它只决定工单何时算做完，不再是接续的前置条件。
- 接续在停旧会话之前就失败的情形（`rotation_failed` 及其恢复），沿用现有行为。

## 3. 改动契约

实现方式由 Coder 决定，以下是必须成立的可观察行为。括号里是建议做法，不是唯一做法；另选做法时在第 7 节写明理由。

### 3.1 运行时（`scripts/coder-job-execution.js`）

**(1) `checkpoint()`：检查点只证明「工单自己的轮次已经停下」，不再证明「会话安静」。**

- 删除两处对 `hasLiveBackground()` 与 `agent.collectPendingWakeups().length` 的要求。
- 保留：授权必须是本次执行、未在取消中（否则 `coder_job_wrong_execution`，不变）；工单自己的轮次都已收场；授权处于「被接续打断」（`pausedForRotation`）或「等后台结果」（`waitingForWakeup`）。
- 与工单无关的轮次和排队项不构成拒绝理由，它们随旧会话一起停掉。
- 工单正在登记最终结果时（`finishing`），等登记完成再答复；答复是不出检查点，因为授权已经结束，由宿主按 3.3 去收结论。
- 保持「先 `arbiter.close()` 撤销本进程的准入，再 `persist()`，最后返回检查点」的顺序。
- 错误码 `coder_job_not_quiescent` 的语义已经变了，改名或保留都可以；代码注释必须与新语义一致，不保留声称「停稳证明」的说法。

**(2) `enqueueOwned()` 的完成回调：被接续清出队列的工单唤醒轮，不算「没被准入」。**

- 轮次是随接续被清掉时（轮次记录上 `interruptedBy === 'context_rotation'`），只摘掉归属记录，不结束执行授权。
- 其他原因被清掉（用户清空队列、会话关闭）时维持现状：`job_turn_not_admitted`。

**(3) 续跑指令（`start({ resume: true })` 的正文）。**

加一句说明：上一个会话启动的后台命令已经随会话停止，需要的结果请重新运行取得。措辞自定。

### 3.2 仲裁器（`server/call-arbiter.js`）

`interruptActive(reason, { cause })` 清空队列时，把 `cause` 记到被清掉的轮次上（`interruptedBy`），写法与 `_drainInterrupts` 给当前轮记原因一致。不传 `cause` 时行为不变。

这是共享模块。主 agent 已核对过读 `interruptedBy` 的调用方：`server/manual-stop-ledger.js` 和 `server/routes/app-notification.js` 读的是真正跑过的轮次的结局，被清掉的排队轮次不经过那条路径。实施时再核对一次，有影响就写进报告。只增字段，不改既有字段和状态机。

### 3.3 宿主（`server/coder-job-executor.js`）

`checkpointAndRetire`：检查点被拒后，先把旧会话手里尚未对账的结论收进账本，再决定工单是否转「需核对」。

- 向旧会话 `inspect` 一次；有结论（`fact`）就按 `reconcile` 里既有的写法和校验落账（结果、取消、中断），然后向旧会话确认，再重读执行槽。
- 落账后工单已不在执行中：按「运行时已停止」退役即可，不标「需核对」。结果是完成就正常发布。
- 落账后工单仍在执行中，或没有结论：维持现状（`execution_runtime_stopped`）。
- 真异常路径不变：运行时失联、身份对不上、取消中的处理与现在相同。

### 3.4 ADR-0063（`docs/adr/0063-coder-durable-job-delivery.md`）

- 新增「修订 2026-12-06」条目，写明：撤销 12-05 修订中的停稳条件及其理由；被接续清掉的工单唤醒轮不再结束执行授权；工单在停旧会话前已结束的，宿主先收结论。链接到本文件。
- 12-05 修订条目保留为历史，句末加一句指向 12-06 修订。
- 正文改动三处：
  - 「正常接续要求协同暂停、持久检查点以及旧执行者和相关后台工作已停稳的证据」改为只要求工单轮已协同暂停并有持久检查点。
  - 「自动上下文接续在当前步骤结束后冻结旧会话，确认无存活后台工作或待唤醒事项并保存检查点」改为：冻结旧会话并保存检查点，不要求后台工作或待唤醒事项已经停稳；被打断的后台工作和被清出的唤醒轮随旧会话丢弃，由后继会话重做，派发方不感知接续；工单在停旧会话前已结束的，宿主先收下结论。
  - 「手动换头、运行时失联或不能证明停稳时不发放续跑授权」中的「不能证明停稳」改为「工单轮未能协同暂停」；「自动换代仍要检查整个会话是否停稳」改为：这条判定只决定工单何时算做完，不构成接续的前置条件。

## 4. 测试

**先写测试，再改产品代码。** 新测试在未修复的代码上必须因「工单被丢下」而失败（不是导入错误或超时），修复后通过；两次结果都写进报告。

### 4.1 新增 `test/coder-job-rotation-resume.test.js`（文件名可调）

写法参考 `test/coder-job-shell-ownership.test.js`（真实 `Agent`、真实 `CallArbiter`、真实账本）和 `test/t007-helpers.js`（真实线程控制面与 `commitThreadHead`）。只替换模型回复（按调用顺序出脚本的 `llm.chat`）和 `hasLiveBackground`。主 agent 的装配可作只读参考：`%TEMP%\claw-diag\rig2.mjs`，不要修改它。

驱动方式：让某一轮停在「模型正在出结果」的状态（`llm.chat` 返回一个由测试放开的 Promise）；越线照守卫的做法，先 `arbiter.interruptActive(reason, { cause: 'context_rotation' })`，再 `agent.interrupt('context_rotation')`，然后放开被拦住的轮次；等它以「被接续打断」收场后，按生产顺序换会话：`core.beginSessionHandoff` → `executor.retireRuntime(old, { forSuccession: true })` → 起新会话 → `commitThreadHead({ ..., coderJobHandoff, allowJobResume: true })` → `scan` 与 `tick`。

覆盖第 1.3 节的六种情形，外加两个必须保持通过的对照：后台全空、最后一条回复刚好越线。另加两种直接调用 `checkpoint()` 的单元用例：有待执行的唤醒（注入 `collectPendingWakeups`）；登记最终结果的过程中收到检查点请求（`registerReport` 停在测试放开的 Promise 上）。仓库里目前没有任何测试调用过 `checkpoint()`。

每个用例断言的契约，不断言检查点内容、指令文案和内部调用顺序：

- 换会话后，工单不是「需核对」也不是失败。
- 工单仍在执行中时，新会话持有同一张工单的执行代号。
- 跑完后工单是已完成，并且 `ledger.pendingAcceptance(派发方)` 里有这张工单。
- 第 6 种情形（工单已在旧会话做完）直接断言已完成并送达。

### 4.2 `test/call-arbiter.test.js`

`interruptActive` 带 `cause` 时，被清掉的排队轮次带 `interruptedBy`；不带 `cause` 时不带该字段。

### 4.3 既有测试不得弱化

`test/coder-job-*.test.js`、`test/coder-job-workthread-handoff.test.js`、`test/coder-job-delivery.test.js` 等保持通过。真异常路径（运行时失联、工单轮失败、手动换头没有检查点、挂起时被停止、取消）的断言一条都不能放松。如果有断言编码了旧规则（要求后台有工作时拒绝检查点），可以改，但在报告里逐条列出并写明依据。

## 5. 工作方式与边界

- 直接在 `D:\code\AgentDevClaw` 工作区修改（分支 `main`，派发时工作区干净）。不提交、不推送、不建分支，不清理或覆盖不属于本任务的改动。
- 允许修改：`scripts/coder-job-execution.js`、`server/call-arbiter.js`、`server/coder-job-executor.js`、`docs/adr/0063-coder-durable-job-delivery.md`、本文件的状态行与第 7 节、`test/` 下新增或相关的测试文件。其他文件确有必要时，先在报告里说明理由。
- 不改：`local-features/`（本次不需要重新构建）、账本 schema 与 `server/coder-job-ledger.js`、`server/coder-job-dispatch.js` 及其面向派发方的文案、前端。
- Coder 自己的会话也运行在这些文件上：每次编辑后文件都要保持语法正确（`node --check`），否则自己的会话一旦接续，新进程起不来。
- 测试时长沿用仓库预算：单用例 100 毫秒以内，参考同类文件给整个用例 `{ timeout: 4000 }`；`after` 或 `finally` 里放开所有被拦住的模型调用并关闭仲裁器，失败路径也要能收尾。

## 6. 验证与报告

依次运行并记录结果：

```bash
npm run test:file -- test/coder-job-rotation-resume.test.js
npm run test:file -- test/call-arbiter.test.js
npm run test:core
npm run check:cycles
npx eslint scripts/coder-job-execution.js server/call-arbiter.js server/coder-job-executor.js test/coder-job-rotation-resume.test.js
```

`test:core` 的基线（派发前主 agent 实测）：7416 条，7411 通过，0 失败，5 跳过。

最终报告列出：改动文件与每个文件的要点；新测试在未修复代码上的失败结果和修复后的通过结果；上面每条命令的结果；3.2 的调用方核对结论；改动过的既有断言；没验证到的部分和已知风险。同时把状态行改为「已实现，待验收」，并在下面填写实施记录。

## 7. 实施记录（Coder 填写）

实施日期：2026-12-06。工作区 `D:\code\AgentDevClaw`（`main`，起点 `0e900f55`），未提交、未推送、未建分支。

### 7.1 改动文件与要点

| 文件 | 要点 |
|---|---|
| `scripts/coder-job-execution.js` | (1) `checkpoint()` 删掉 `hasLiveBackground()`、`collectPendingWakeups()`、`arbiter.getStatus().status !== 'idle'` 三道会话安静条件；只保留「授权是本次、不在取消中」「工单自己的轮次都已收场」「处于 `pausedForRotation` 或 `waitingForWakeup`」。错误码改名 `coder_job_not_quiescent` → `coder_job_turns_not_stopped`，注释改为「只证明工单自己的轮次已经停下」。保持 `arbiter.close()` → `persist()` → 返回检查点的顺序。(2) `enqueueOwned()` 完成回调：轮次 `interruptedBy === 'context_rotation'` 时只摘掉归属记录，不结束授权；其他原因维持 `job_turn_not_admitted`。(3) 续跑正文加一句「上一个会话启动的后台命令已经随会话停止，需要的结果请重新运行取得」。(4) `finishing` 期间收到检查点时改用 `finishingWrite` 等待结果登记落账（见 7.5）。 |
| `server/call-arbiter.js` | `clearQueued(reason, { retainReminders, cause })`：被清掉的轮次也记 `envelope.interruptedBy = cause`，写法与 `_drainInterrupts` 一致；`interruptActive` 把 `cause` 透传下去。不传 `cause` 时行为不变（不加字段）。 |
| `server/coder-job-executor.js` | 把 `reconcileObserved()` 里落账「结论」的分支提取为 `settleFact()`（同一份校验与写法，行为不变）。新增 `collectConclusion(runtime, binding)`：向旧会话 `inspect` 一次，身份对得上且有 `fact` 就落账、随后确认、重读执行槽。`checkpointAndRetire()` 在检查点被拒（或没有记录成功）后先调用它，再按原逻辑退役。 |
| `docs/adr/0063-coder-durable-job-delivery.md` | 新增「修订 2026-12-06」条目；12-05 条目句末注明其停稳条件已被撤销；正文三处按 3.4 改（「只要求工单轮已协同暂停并有持久检查点」「不要求后台或待唤醒事项停稳，打断的工作与清出的唤醒轮由后继重做」「『不能证明停稳』改为『工单轮未能协同暂停』」；「自动换代仍要检查整个会话是否停稳」改为「这条判定只决定工单何时算做完，不构成接续的前置条件」）。 |
| `test/coder-job-rotation-resume.test.js` | 新增，10 个用例（六种情形 + 两个对照 + 两个直接调用 `checkpoint()` 的单元用例）。 |
| `test/call-arbiter.test.js` | 新增 1 个用例：带 `cause` 时被清掉的排队轮次带 `interruptedBy`，不带 `cause` 时不带该字段。 |
| `test/coder-job-supplements.test.js` | 改 1 条断言（见 7.4）。 |

### 7.2 新测试：修复前失败、修复后通过

命令 `npm run test:file -- test/coder-job-rotation-resume.test.js`。

未修复代码上的结果：`tests 10 / pass 2 / fail 8`。两个对照组通过；其余 8 条全部失败，且失败原因都是「工单被丢下」，不是导入错误或超时：

| 用例 | 修复前的失败信息 |
|---|---|
| 情形 1 | `换会话不该让工单停下来等人（实际：uncertain（execution_runtime_stopped）（interrupted））` |
| 情形 2 | 同上 |
| 情形 3 | 同上 |
| 情形 4 | 同上 |
| 情形 5 | 同上 |
| 情形 6 | `已经做完的工单不能作废（实际：uncertain（execution_runtime_stopped）（interrupted））` |
| checkpoint 单元（有待执行的唤醒） | `待执行的唤醒不构成拒绝理由（实际：coder_job_not_quiescent）` |
| checkpoint 单元（登记结果过程中） | `登记还没落账时不能提前答复`（旧代码在 `finishing` 期间立即返回，没等登记落账） |

修复后：`tests 10 / pass 10 / fail 0`，连续重复运行 3 次均全绿。

`test/call-arbiter.test.js`：新增用例在未修复代码上失败（`interruptedBy` 为 `undefined`），修复后该文件 `tests 60 / pass 60 / fail 0`。

### 7.3 第 6 节验证命令结果

| 命令 | 结果 |
|---|---|
| `npm run test:file -- test/coder-job-rotation-resume.test.js` | 10 / 10 通过 |
| `npm run test:file -- test/call-arbiter.test.js` | 60 / 60 通过 |
| `npm run test:core` | 7427 条，7422 通过，0 失败，5 跳过，退出码 0（基线 7416/7411/0/5，多出的 11 条是本次新增用例：10 + 1）。在全部改动落定后复跑一次，结果相同 |
| `npm run check:cycles` | 扫描 416 个源文件，值级循环 0 个（基线豁免 0，新增 0）；3 条「相对导入无法解析或指向扫描域外」为既有警告，与本次无关 |
| `npx eslint scripts/coder-job-execution.js server/call-arbiter.js server/coder-job-executor.js test/coder-job-rotation-resume.test.js` | 0 error；2 条 warning，均为 `server/call-arbiter.js` 第 690 / 792 行的存量 `try { … } catch {}`（`consumeContinuationRequest` 的吞错写法，不在本次改动行内）。本次新加的空块警告已消除 |
| 相关既有文件逐项复跑 | `coder-job-ledger` 33/33、`coder-job-dispatch` 23/23、`coder-job-workthread-handoff` 18/18、`coder-job-supplements` 6/6、`coder-job-shell-ownership` 2/2、`coder-job-execution-interrupt` 7/7、`coder-job-delivery` 9/9 |

### 7.4 3.2 的调用方核对结论

读 `interruptedBy` 的生产代码共三处，都只处理「真正跑过的轮次」，被清出队列的排队项不经过它们：

- `server/manual-stop-ledger.js:411`：`finishTurn(scope, target, outcome)` 里按 `outcome.interruptedBy === 'owner_revoked'` 作废租赁输入。被清掉的轮次从未申请过段（`permitSegment` 没被调用），`_kick()` 的落账分支不会执行，`finishTurn` 根本收不到它们。
- `server/routes/app-notification.js:234/243`：判定「接续打断不是完成」，数据来自 `call.finish` 事件或 runtime 快照 `lastOutcome`。`clearQueued()` 不触发 `callFinished`，所以被清掉的轮次不会产生这类事件。
- `scripts/coder-job-execution.js`：本次新增的消费者，属预期改动。

另外核对了两处 `waitForCompletion()` 的调用方：`scripts/run-prebuilt-agent.js` 的输入循环与 `scripts/runtime-passive-mailbox.js` 都只用它做串行等待，不读返回值字段。给被清掉的轮次补 `interruptedBy` 是纯增量，不改既有字段与状态机。

### 7.5 计划没写到的情况与取舍

1. **`checkpoint()` 的第二道安静检查**：原代码在 `arbiter.close()` 之后又检查一次 `hasLiveBackground()` / `collectPendingWakeups()`，返回同一个错误码。按第 2 节语义一并删除——`close()` 之后本进程已无准入，后台工作与待唤醒清单都随会话丢弃。保留 `closed` 检查（会话已关，不再发检查点）。
2. **`arbiter.getStatus().status !== 'idle'`**：计划没有逐条点名这一项，但它和另外两项同属「会话安静」条件，且会让「与工单无关的普通轮次在跑」成为拒绝理由，与「与工单无关的轮次不构成拒绝理由」冲突，因此一并删除。
3. **错误码改名**：选 `coder_job_turns_not_stopped`。全仓只有本文件产生该码，宿主侧只判 `proof.ok`，没有其他消费者。
4. **`finishing` 期间等登记完成**：计划要求「等登记完成再答复」。用一个模块内 `finishingWrite` promise 承载这次写入（不在 `grant` 上加字段），答复仍是不出检查点。同时把 `registerReport` 包进 `async` 立即调用，使「同步抛错」和「reject」走同一条 `job_report_not_persisted` 路径。
5. **3.3「落账后工单已不在执行中：按运行时已停止退役即可」**：没有额外分支，仍调用 `retireExecutionRuntime({reason:'execution_runtime_stopped'})`。该函数在槽里已无 running/uncertain 时只写一条 `jobId` 为空的 fence 并推进 target 身份，不会把工单标成 uncertain，正符合「退役但不标需核对」。
6. **`collectConclusion` 读不到运行时**：保持原行为，不落结论、交给 `retireExecutionRuntime` 沿用 `execution_runtime_stopped`（真异常路径：运行时失联不构成结论）。`inspect` 抛错或结论形状不一致时 `onError` 上报（与 `scan()` / `tick()` 的错误口径一致），退役动作照常进行——不因读不到结论而中断退役。
7. **描述「结论」落账的复用**：把 `reconcileObserved()` 内的分支提取成 `settleFact()` 而不是复制一份，避免两处校验漂移；`reconcile` 的行为与原实现逐字一致（`coder-job-workthread-handoff` 18/18、`coder-job-delivery` 9/9 通过印证）。

### 7.6 改动过的既有断言

只有一条：`test/coder-job-supplements.test.js` 的 `a resumed first turn text never carries batched supplements` 用 `assert.equal` 锁死了续跑正文全文。3.1(3) 明确要求在这段正文里加一句话，因此改为只锁本用例真正关心的契约（以「继续此前的任务。」开头、以「原指令：base instruction」结尾、不含批次追加指令）。依据：计划 §3.1(3) 与服务级契约「不断言指令文案」（§4.1）。没有为迁就实现放松任何真异常路径的断言；`coder-job-execution-interrupt`、`coder-job-workthread-handoff`、`coder-job-delivery` 等文件中关于运行时失联、工单轮失败、手动换头无检查点、挂起被停止、取消的断言均原样通过。

### 7.7 未验证到的部分与已知风险

- **未做真实进程级端到端验证**：新测试用真实 `Agent` / `CallArbiter` / 账本 / WorkThread 换头提交，但 Coder runtime 是进程内对象而非 `run-prebuilt-agent.js` 子进程；`control()` 走直接调用而非 IPC。畸形 IPC 回执（超时、字段缺失）路径未覆盖，`collectConclusion` 对 `inspect` 抛错的处理只有单元级保证（回退到原 `execution_runtime_stopped`）。
- **未镜像主 agent 的独立复现命令**：仓库外的 `%TEMP%\claw-diag\relay-resume2.test.mjs` 未运行（按计划只作只读参考）。验收请以主 agent 那套作为独立对照。
- **未重启 Claw 服务**：改动含服务端文件，需重启后生效；按计划未自行重启。
- **`interruptedBy` 新语义的观察面**：前端 `desktop-notify.js` 只对 `callFinished` 事件消费，被清出的排队轮次不产生该事件，无影响；但若将来有代码把 `waitForCompletion()` 的返回值当作「是否真正执行过」的依据，会看到 `status='cancelled'` 且带 `interruptedBy` 的轮次。已在 `clearQueued` 处写注释说明该字段的来源。
- **情形 6 的 `finishing` 竞态**：用例构造的是「结果已登记、宿主尚未收账」，没有覆盖「宿主 `inspect` 与登记写入同时发生」的时序；`finishingWrite` 等的是登记 promise，理论上覆盖该窗口，但未单独构造并发用例。

## 8. 补充修订：越线之后，旧会话不再为工单开新轮次

日期：2026-12-06。状态：已实现并通过验收（见第 9 节）。

### 8.1 遗漏的情形

第 3 节的修复让「越线那一刻已经在跑或在排队的工单轮」都能正确收场，但漏了一条路径：**越线之后才到达的工单唤醒**。

一次自动接续里，守卫打断的是「当时正在跑的那一轮」，它不一定是工单自己的轮次。工单在等后台结果时，正在跑的可能是一个无关的普通轮次。实测（真实 Agent、真实仲裁器）：被打断的即使是普通轮次，也以「被接续打断」收场；但工单执行逻辑只在**工单自己的轮次**收场时才得知越线（`onCallFinished` 开头就对不属于工单的轮次直接返回）。于是工单的授权仍停在「等后台结果」，没有进入「被接续打断」。

从越线到宿主停掉旧会话之间还有一段时间：正在执行的工具不会被中途打断，宿主要等本轮完全结束才收到接续通知。这段时间里后台任务跑完、唤醒工单，唤醒会被照常接受，在旧会话里再开一轮。这一轮无论跑完与否，工单都会落进「需核对」：

- 它跑完时宿主已经开始换会话，最终报告被拒收（`server/coder-job-executor.js` 的 `registerReport` 见线程进入接续就拒收，这是为了防止旧会话的迟到报告改写已落账的结论），执行端按「报告没能落账」结束授权（`job_report_not_persisted`）。
- 宿主随后要检查点被拒，`collectConclusion` 收下的正是这条「需核对」结论，新会话拿不到工单。

主 agent 用仓库外的独立复现命令（`%TEMP%\claw-diag\relay-resume3.test.mjs`，装配在 `rig2.mjs`；只读参考，不要修改）在第一轮修复后的代码上实测，三种时序全部以同一结果收场，第 4 条是必须保持通过的对照：

| # | 时序 | 当前结果 |
|---|---|---|
| A | 普通轮次被越线打断、还在收尾时，最后一个后台任务跑完、唤醒到达 | `uncertain（job_report_not_persisted）`，新会话没有工单 |
| B | 普通轮次已收尾、宿主还没停旧会话时，唤醒到达 | 同上 |
| C | 越线是在普通轮次的回复里观察到的（生产里的实际时刻），之后唤醒到达 | 同上 |
| 对照 | 工单的最后一条回复越线、之后才换会话 | 已完成并送达（第一轮修复已覆盖，保持） |

### 8.2 目标语义

**守卫越线之后，旧会话不再为工单开任何新轮次。** 越线之后到达的后台唤醒随旧会话一起丢弃，由后继会话重做（续跑指令已经写明「上一个会话启动的后台命令已经随会话停止，需要的结果请重新运行取得」）。工单在后继会话里继续，派发方只收到最终结果。

越线那一刻已经在跑的工单轮，行为不变：被接续打断就暂停、等检查点；照常做完就正常登记结果。

### 8.3 改动契约

实现方式由 Coder 决定，以下是必须成立的可观察行为。标注「建议做法」的只是其中一种做法，不是唯一做法；另选做法时在 8.7 写明理由。

**(1) 运行时（`scripts/coder-job-execution.js`）**

- 本会话的守卫越线之后，`deliverWakeup` 不再为当前工单排入新轮次，按现有的「不属于当前执行」方式拒收，与工单已被接续打断时的做法一致。
- 「越线了」这个事实不能依赖被打断的那一轮属于工单，也不能依赖它怎么收场——被打断的可能是普通轮次。建议做法：仲裁器发出打断时给出一个可订阅的通知，工单执行逻辑订阅它，看到 `cause === 'context_rotation'` 就给当前授权打上「接续进行中」的标记，`deliverWakeup` 据此拒收。另一种做法是在任意轮次以「被接续打断」收场时打标记；但那样「普通轮次还在收尾时到达的唤醒」会先被排进队列、之后才在准入时失败，旧会话里多出一个失败的工单轮，不如前一种干净。
- 这个标记只用来拒收新唤醒。它不改变越线时已在跑的工单轮的收场方式，也不是 `checkpoint()` 的新前置条件：现有的三个条件（授权是本次、工单自己的轮次已收场、处于「被接续打断」或「等后台结果」）已经足够。
- 没有守卫越线的手动换头不变。

**(2) 仲裁器（`server/call-arbiter.js`，仅当采用订阅做法时）**

`interruptActive(reason, { cause })` 发出通知时带上 `cause`。不传 `cause` 的调用行为不变。只增不改：不改既有字段、事件和状态机。

实施时核对 `deliver` 抛错时调用方的处理（`scripts/run-prebuilt-agent.js` 第 389–390 行附近）：今天工单被接续打断后到达的唤醒走的就是这条拒收路径，确认没有新增的报错面；有影响写进报告。

### 8.4 测试

**先写测试，再改产品代码。** 新用例在未修改的代码上必须因「工单被丢下」而失败（不是导入错误或超时），修复后通过；两次结果都写进 8.7。

在 `test/coder-job-rotation-resume.test.js` 里补 4 个用例。写法和断言沿用该文件已有的契约断言，不断言检查点内容、指令文案和内部调用顺序：

- 时序 A、B、C 各一个（见 8.1 的表），驱动方式沿用第 4.1 节。时序 C 要体现生产顺序：越线发生在那一轮的模型回复里，即脚本化的 `llm.chat` 在返回回复之前调用 `interruptActive(reason, { cause: 'context_rotation' })` 和 `agent.interrupt('context_rotation')`，不要等这一轮结束后再越线。
- 时序 A、B、C 的契约断言：换会话之后工单不是「需核对」也不是失败；新会话持有同一张工单的执行代号；跑完后工单已完成并进入 `pendingAcceptance(派发方)`；越线之后旧会话没有再为工单开出新轮次（`callFinished` 里没有越线后才开跑的工单轮）。
- 一个直接调用 `deliverWakeup` 的单元用例：仲裁器收到过 `context_rotation` 打断之后，`deliverWakeup` 拒收；不带这个 `cause` 的打断不改变它的行为。

该文件已有的 10 个用例，以及「手动换头没有检查点」等真异常断言，保持通过，不得放松。

### 8.5 工作方式与边界

- 第一轮修复还在工作区里、未提交（6 个已改文件加 2 个新文件），必须保留，在其基础上继续。工作区里可能有其他会话的无关改动，不要清理、不要还原，也不要改动本节范围以外的文件。
- 允许修改：`scripts/coder-job-execution.js`、`server/call-arbiter.js`、`test/coder-job-rotation-resume.test.js`、本文件的状态行与 8.7。ADR-0063 如需补一句，限于「越线之后到达的唤醒由后继会话重做」。其他文件确有必要时，先在报告里说明理由。
- 不改：`local-features/`、`server/coder-job-executor.js`、账本、前端。
- Coder 自己的会话也运行在这些文件上：每次编辑后文件都要保持语法正确，否则自己的会话一旦接续，新进程起不来。
- 控制自己的上下文：全量测试的输出重定向到文件，只读汇总行。测试时长沿用仓库预算，失败路径也要能收尾。

### 8.6 验证与报告

依次运行并记录结果：

```bash
npm run test:file -- test/coder-job-rotation-resume.test.js
npm run test:file -- test/call-arbiter.test.js
npm run test:core
npm run check:cycles
npx eslint scripts/coder-job-execution.js server/call-arbiter.js test/coder-job-rotation-resume.test.js
```

`test:core` 基线同第 6 节（第一轮修复后为 7427 条、7422 通过、0 失败、5 跳过）。

最终报告列出：改动文件与每个文件的要点；新用例在未修改代码上的失败结果和修复后的通过结果；上面每条命令的结果；`deliver` 抛错路径的核对结论；改动过的既有断言；没验证到的部分和已知风险。同时把状态行改为「补充修订已实现，待验收」，并在 8.7 填写实施记录。

### 8.7 实施记录（Coder 填写）

实施日期：2026-12-06。工作区 `D:\code\AgentDevClaw`（`main`，第一轮修复的未提交改动原样保留）。未提交、未推送、未建分支。

#### 8.7.1 改动文件与要点

| 文件 | 要点 |
|---|---|
| `server/call-arbiter.js` | 新增第三个通知面 `interrupted`：`interruptActive()` 在记完打断事件、清完队列之后发一次 `_emit('interrupted', { reason, cause })`。`_listeners` 增加该键，`on()` 的 JSDoc 补上语义（这是「本进程刚下过一次打断」的 notice，不是轮次结局；只增不改，轮次事件与状态机不变）。`close()`、`stopTurn()`、段边界 catch 里既有的 `interruptActive` 调用照常发这条通知，`cause` 缺省为 `null`。 |
| `scripts/coder-job-execution.js` | 订阅 `arbiter.on('interrupted')`，`cause === 'context_rotation'` 时置 `rotationPending = true`（模块内闭包变量，不挂在 grant 上）。`deliverWakeup()` 的准入检查加一项 `rotationPending`，命中时抛既有的 `Shell wakeup does not belong to a current Coder execution`——与「工单已被接续打断」走同一条拒收路径。其余行为不变：`rotationPending` 不改越线时已在跑的工单轮的收场方式，也不是 `checkpoint()` 的新前置条件。 |
| `test/coder-job-rotation-resume.test.js` | 新增 4 个用例（时序 A/B/C + `deliverWakeup` 单元）。为这些用例补了观测面：`callStarted` 记下「这一轮开跑时越线了没有」，rig 增加 `tripOnNextReply()`（生产顺序：越线发生在那一轮的模型回复里）、`tryWakeByShell()`、`beginHandoff()`、`holdNextTurn().started()`。**既有「情形 6」用例按新语义重写**（见 8.7.4）。 |
| `docs/adr/0063-coder-durable-job-delivery.md` | 按 8.5 授权范围只补一句：修订条目与正文 §1「自动上下文接续」段各加「越线之后到达的唤醒随旧会话丢弃，由后继会话重做 / 同样如此」。 |
| 本文件 | 状态行改为「补充修订已实现，待验收」；本节。 |

未改动：`server/coder-job-executor.js`（8.5 明确不改；3.3 的 `collectConclusion` 在第一轮已到位，本轮不需要它）、`local-features/`、账本、前端、`server/coder-job-dispatch.js`。

#### 8.7.2 新用例：未修改代码上失败、修复后通过

命令 `npm run test:file -- test/coder-job-rotation-resume.test.js`。

**未修改代码上的结果：`tests 14 / pass 10 / fail 4`。** 4 条新用例全部失败，失败原因都是「工单被丢下」，不是导入错误、超时或异步泄漏（日志里 `asynchronous activity after the test ended` 计数为 0）：

| 用例 | 未修改代码上的失败信息 |
|---|---|
| 时序 A | `换会话不该让工单停下来等人（实际：uncertain（job_report_not_persisted）（interrupted））` |
| 时序 B | `越线之后旧会话不该再为工单开新轮次（实际：[{"source":"shell","afterTrip":true,"status":"completed","interruptedBy":null}]）` |
| 时序 C | 同上 |
| `deliverWakeup` 单元 | `Missing expected exception: 接续开始之后不该再为工单开新轮次（实际排入了 1 个唤醒轮）` |

时序 A 先撞在「工单已成需核对」上，B、C 先撞在「越线之后又开了一轮」上——两者同根：越线后到达的唤醒仍被准入，那一轮的报告在换会话中被拒收。单元用例直接命中准入检查。

**修复后：`tests 14 / pass 14 / fail 0`**，连续重复运行 3 次均全绿。

「未修改代码」的取法：把本轮的两处产品改动（`_emit('interrupted', …)` 与 `rotationPending` 订阅 + 准入项）临时撤掉、第一轮修复保持不动，跑该文件得到上表，随后原样恢复并确认 `node --check` 与 14/14 通过。

`test/call-arbiter.test.js`：`tests 60 / pass 60 / fail 0`。本轮未在该文件新增用例——订阅面由时序用例的真实装配覆盖；若需要单独锁 `interrupted` 事件的载荷形状，可在该文件补一条（本轮未做，见 8.7.7）。

#### 8.7.3 第 8.6 节验证命令结果

| 命令 | 结果 |
|---|---|
| `npm run test:file -- test/coder-job-rotation-resume.test.js` | 14 / 14 通过（连续 3 次） |
| `npm run test:file -- test/call-arbiter.test.js` | 60 / 60 通过 |
| `npm run test:core` | 最终一次（全部改动落定后）：`7444 条 / 7439 通过 / 0 失败 / 0 取消 / 5 跳过`，退出码 0。此前两次受工作区里并发会话的未提交改动影响出现过失败项，归属见 8.7.6 |
| `npm run check:cycles` | 扫描 417 个源文件，值级循环 0 个（基线豁免 0，新增 0）；3 条「相对导入无法解析或指向扫描域外」为既有警告 |
| `npx eslint scripts/coder-job-execution.js server/call-arbiter.js test/coder-job-rotation-resume.test.js` | 0 error；2 条 warning，均为 `server/call-arbiter.js` 第 701 / 803 行的存量 `try { … } catch {}`（`consumeContinuationRequest` 的吞错写法，不在本次改动行内）。本轮新增代码无警告 |

相关既有文件逐项复跑：`coder-job-execution-interrupt` 7/7、`coder-job-shell-ownership` 2/2、`coder-job-supplements` 6/6、`coder-job-workthread-handoff` 18/18、`coder-job-delivery` 9/9、`coder-job-ledger` 33/33、`coder-job-dispatch` 23/23。

#### 8.7.4 `deliver` 抛错路径的核对结论

生产链路：`prebuilt-agents/official/coder/agent.js` 把 `config.runtime.coderShellWakeup` 交给 `ShellFeature`；`scripts/run-prebuilt-agent.js:388-391` 的 `deliver: event => this.coderJobExecution.deliverWakeup(event)` 是唯一定义点。Shell 侧（框架 `AgentDev/packages/shell-feature/src/index.ts` 的 `ensureAccess`）把它作为 `BackgroundAccess.deliver` 传入。

`AgentDev/packages/core/src/core/background-access.ts` 的 `_flush()` 对投递器抛错的处理是 `catch { for (const n of group) n.state = 'unsent'; continue; }`——把该批通知标记为未送达事实，不向会话抛错、不重试风暴；`consumeUndelivered()` / `bg_status` 是补取路径，`hasUndelivered()` 让未送达的终态任务不被 `trimDone()` 裁掉。

这条路径今天**已经在跑**：工单被接续打断（`pausedForRotation`）或已取消时到达的唤醒走的就是同一个 `throw`，因此本轮没有引入新的报错面，只是把「接续已开始」并进了同一个拒收条件。

唯一的可见差异是语义：这类唤醒在旧会话里记为「未送达」而不是「已通知」。旧会话马上被停掉，未送达事实随进程消失；需要的结果由后继会话重新运行取得（续跑指令已写明）。没有调用方把 `deliverWakeup` 的失败当成工单级异常，`run-prebuilt-agent.js` 也未在该路径上加日志或分支。

#### 8.7.5 改动过的既有断言

只有一条：`test/coder-job-rotation-resume.test.js` 的**情形 6**（第一轮修复写的用例，本轮按新语义重写）。

- 原写法：工单在等后台结果 → 普通轮次在跑时越线 → 普通轮次收尾后后台收尾、唤醒送进旧会话 → 断言唤醒在旧会话里跑起来并登记了结果（`fact.kind === 'result'`），再换会话断言结果被收下发布。
- 为什么要改：8.2 的目标语义正是「越线之后旧会话不再为工单开任何新轮次」。原用例的中间步骤**要求**唤醒在旧会话里跑起来，与本轮契约直接冲突——保留它就等于要求旧行为。
- 改成：后台在**越线之前**就跑完、唤醒在越线前被正常接受，工单自己的唤醒轮登记结果后，宿主才收到接续通知（越线）并去停旧会话；仍断言「结论还没对账时账本仍是执行中」「旧会话手里拿着已登记的结果」「换会话后工单已完成并送达派发方」。用例名也相应从「越线之后…恰好做完」改为「停旧会话之前工单已经做完并登记结果」。
- 依据：计划 §8.2 与 §8.4（「越线之后旧会话没有再为工单开出新轮次」）。新语义下「越线之后工单才做完」已不可能发生，该场景的正确结局（后继会话重做并完成）由时序 A/B/C 覆盖。

其余既有断言一条未放松：`coder-job-execution-interrupt`（运行时失联、挂起被停止、取消）、`coder-job-workthread-handoff`（手动换头无检查点）、`coder-job-delivery`、`coder-job-supplements`、`call-arbiter` 全部原样通过。

#### 8.7.6 `test:core` 的失败归属与并发环境说明

本轮 `test:core` 共跑 4 次。前三次出现过失败项，原因都不是本轮改动；最后一次全绿：

1. `7429 / 7423 / 1 失败 / 5 跳过`。唯一失败是 `test/session-index-write-sites.test.js` 的「旁路写入」门禁，指向 `server/shared/thread-conversation-search-store.js` 的 8 处裸 SQL。该文件在本轮开始时**不存在于 HEAD**（`git cat-file -e HEAD:server/shared/thread-conversation-search-store.js` 报「exists on disk, but not in HEAD」），属工作区里其他会话的未提交改动；同批还有 `server/routes/thread-conversation-search.js`、`test/thread-conversation-search.test.js` 的修改与新增的 `test/thread-conversation-search-store.test.js`。按任务边界不清理、不还原、不修。
2. `7443 / 7436 / 2 失败 / 5 跳过`。两条都落在那个并发会话的新文件与其门禁上，`isolated-claw` 的 `stop` 用例这次已通过。
3. `7444 / 7438 / 0 失败 / 1 取消 / 5 跳过`。唯一非零来自 `test/coder-job-shell-ownership.test.js` 的 `a mixed Shell batch during a busy ordinary turn delivers only the owned reply to the ledger` 报 `test timed out after 4000ms`（`cancelled 1`，不是断言失败）。该文件单独复跑 3 次全部 2/2 通过。这一次全量耗时约 151 秒（前两次约 51 秒与 70 秒），期间还有别的会话在同一工作区跑测试，判断是负载导致的 4 秒预算超时；按仓库纪律没有调大预算。
4. 最终（全部改动落定后）：`7444 / 7439 / 0 失败 / 0 取消 / 5 跳过`，退出码 0。并发会话那一批门禁失败此时已不在结果里（对方在自己的工作区推进了），与本次改动无关的失败清零。

条数基线：第一轮修复后为 7427，本轮新增 4 条（14 减 10）；并发会话的新测试文件又带来若干条，所以最终计数（7444）不能对基线直接做差。属于本轮的增量是 `+4`。

#### 8.7.7 未验证到的部分与已知风险

- **未做真实进程级端到端验证**：新用例用真实 `Agent` / `CallArbiter` / 账本 / WorkThread 换头提交，但 `deliverWakeup` 由测试直接调用，而不是经 `run-prebuilt-agent.js` 的子进程 IPC 与真实 `ShellFeature` 后台任务跑完触发。`BackgroundAccess._flush()` 的未送达滞留与 `bg_status` 补取只在读代码层面核对过，没有在真实 Shell 任务上观察到。
- **`interrupted` 是新增的通知面**：目前只有 `coder-job-execution.js` 订阅。`interruptActive()` 的每个调用点（守卫越线、手动停止、用户清队、`close()`、段边界 catch）都会发这条通知，`cause` 缺省 `null`。本轮没有其他消费者；将来若有人订阅，需要知道它对每一次打断都触发（包括会话关闭），不是只对越线。`call-arbiter.test.js` 也还没有单独锁它的载荷形状。
- **「手动换头不变」只由设计保证**：无越线的换会话流程里不会出现 `cause === 'context_rotation'`，所以 `rotationPending` 不置位。用例只覆盖了「不带该 cause 的打断不改变 `deliverWakeup` 行为」（单元用例用 `cause: 'user'` 验证），没有单独构造一次完整的无越线手动换头。
- **时序 A 的收尾窗口**：用例让普通轮次的模型调用在途时越线，然后立刻唤醒。真实环境里越线（StepFinish 打断）到唤醒到达之间的窗口由工具执行时长决定，测试用 `holdNextTurn` 把这个窗口放大到确定可控；没有验证极窄窗口（唤醒与打断同一 tick 到达）。
- **情形 6 的覆盖收窄**：重写后不再覆盖「结果已登记、宿主 `inspect` 与登记写入并发」的时序（第一轮 7.7 已记过这项未覆盖，本轮维持）。
- **未重启 Claw 服务**：改动含 `server/call-arbiter.js` 与 `scripts/coder-job-execution.js`，需重启对应 runtime 后生效；按计划未自行重启。
- **`test:core` 的稳定性受同工作区并发会话影响**：4 次里有 3 次带上过与本次改动无关的失败项（其他会话的未提交新文件、机器负载导致的 4 秒预算超时），详见 8.7.6。最后一次为全绿（7444/7439/0/5，退出码 0），但那一次恰好没有并发干扰；验收时建议在只有本轮改动的环境再复跑一次。

## 9. 验收记录（主 agent）

验收日期：2026-12-06。结论：两轮修复均通过验收；服务尚未重启，改动生效待重启。

- **独立复现**：仓库外三套复现命令（真实 Agent、真实仲裁器、真实账本、真实换头提交，只替换模型回复），共 16 个场景，在最终代码上全部通过。第一套 5 个、第二套 7 个在第一轮修复前分别有 3 个、5 个失败；第三套 4 个在补充修订前有 3 个失败。第二套的「情形 6」与仓库测试里的同名用例一样，按补充修订的语义改为「越线之前工单已做完」。
- **仓库测试**：`test/coder-job-rotation-resume.test.js` 与 `test/call-arbiter.test.js` 共 74 条全部通过；新增用例和改动过的既有断言逐条审阅过，断言对的是约定，不是实现细节。
- **全量 `test:core`**：7444 条，7439 通过，0 失败，0 取消，5 跳过，退出码 0。相对基线 7416 条多出 28 条：两轮修复新增 15 条（11 + 4），工作区里另一项无关改动（会话搜索）新增 13 条。
- **规范与依赖**：ESLint 0 个错误，5 条警告都是改动前就有的；`check:cycles` 值级循环 0 个。
- **改动范围**：与第 3 节、第 8 节一致，没有范围之外的文件。
- **本文档的一处事故**：补充修订的实施记录写入时误用了整文件写入，第 1 至 7 节被凭记忆重建。主 agent 用此前读到的原文逐行比对，改回两处走样：第 4.1 节的参数名 `allowJobResume` 被写成 `allowResume`，第 6 节的代码块丢了 `bash` 标记。其余与原文一致。
- **未验证**：真实进程上的端到端接续，需要重启后观察；仓库新增测试在未修复代码上的失败结果采信实施记录，没有独立重跑，但与独立复现在修复前的失败结果一致。
