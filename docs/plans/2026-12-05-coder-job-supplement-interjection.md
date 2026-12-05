# Coder 工单追加指令：实施计划（ADR-0063 2026-12-05 第二批修订）

日期：2026-12-05

依据：[ADR-0063](../adr/0063-coder-durable-job-delivery.md)「修订 2026-12-05（第二批）」及 §1「追加指令」四条。本计划把它写成可执行的改动。分工：主 agent 负责规划与验收，Coder 负责实施；分两个工单串行，前一个验收通过后再派发下一个。

状态：已实现（2026-12-06），本地验收通过，未部署到正式实例，经过与结果见第 7 节。第 1、2 节描述的是实施前的状况。文中的文件与符号是写作时的位置，以实际代码为准。

## 1. 现状与问题

事实（均为代码阅读结论）：

- 工单轮不消费排队输入。`scripts/coder-job-execution.js` 的 `enqueueOwned` 给工单的首轮和 Shell 唤醒后继轮固定带 `consumeQueuedInputs: false`；`server/call-arbiter.js` 把这个选项透传给框架调用；框架（`AgentDev/packages/core/src/core/agent/react-loop.ts` 的 `drainQueuedInputs`）在该选项下不注入。输入留在会话输入队列，等这一轮结束或工单挂起后才执行。
- 后续派发成为独立工单。`server/coder-job-dispatch.js` 的 `submit` 只校验目标是否为 Coder 线程、双方线程是否可用、传输与受理开关，然后调用 `ledger.submit`，不看目标线程上是否已有工单。`server/coder-job-ledger.js` 按受理顺序取最早的排队工单发放，`server/coder-job-executor.js` 只在 runtime 空闲（没有活动授权、没有待确认事实、仲裁器空闲）时领取。
- 回执不区分去向。工单已开始执行和排在别的工单后面，两种情况的 `send` 回执文字相同。

后果：

1. 工单执行期间追加的要求要等整张工单结束才进入会话，做不到及时插话。用户在 Coder 会话里直接输入同样要等。
2. 前一张工单转为「需核对」时，排在后面的工单既不启动也不取消；派发方还在等它，而 `coder_shell` 没有取消入口。
3. `watch <threadId>` 默认跟踪最近一张工单，派发方补发后等的是后一张，前一张的结果要显式指定才能跟踪。

判断：关闭工单轮的输入消费，是为了隔离 Shell 唤醒和报告来源。报告来源隔离并不依赖它。工单结果只取自有轮次的最后一条回复（`onCallFinished` 里的 `envelope.result`），步骤边界并入的输入既不新开轮次，也不获得结果发布权。可以恢复消费，同时保留「只有自有轮次能发布结果」。

## 2. 目标语义

向自己派发的、尚未结束的工单再次发送指令，等于给这张工单追加指令。它尽快进入 Coder 的会话，工单仍然只有一个结果。

| 发起线程在该目标上最近一张自有工单的状态 | 再次 `send` 的结果 |
|---|---|
| 待领取（`queued`） | 追加指令，随工单开始时一起下发 |
| 执行中（`running`）且没有取消请求 | 追加指令，经会话输入队列并入 |
| 执行中且已请求取消 | 新工单，排队 |
| 已结束（完成、失败、取消） | 新工单，照常受理 |
| 「需核对」（`uncertain`） | 拒绝受理（`coder_target_needs_review`），不变 |

只并入发起线程自己派发的工单。别的发起线程的工单在执行时，本方指令照常作为新工单排队。

「及时」的边界是步骤边界：当前工具调用返回后并入，不抢占正在执行的工具。工单挂起等待后台工作时没有活动轮次，追加指令开启一轮普通对话。

## 3. 契约

### 3.1 账本（`server/coder-job-ledger.js`）

**数据。** schema 升到 v9，新增表 `job_supplements`。列：自增序号、`supplement_id`（唯一）、`job_id`（外键到 `jobs`）、`recipient_thread_id`、`request_key`、`target_thread_id`、`instruction`、`mode`（`batch` 或 `input`）。唯一约束 `(recipient_thread_id, request_key)`。只增不改既有表，迁移幂等，列名与时间戳等写法沿用 `jobs` 表。

不记录追加指令的消费状态。执行中追加的指令，投递事实只存在于线程指令记录里，账本不另记一份。

**`appendSupplement({ recipientThreadId, requestKey, targetThreadId, instruction })`**，单事务（`BEGIN IMMEDIATE`）：

1. 校验方式与 `dispatchRequest` 相同。
2. 判重。同 `(recipient_thread_id, request_key)` 的追加指令已存在时，目标与内容一致返回 `{ duplicate: true, supplementId, jobId, mode }`，不一致拒绝 `request_conflict`；该键已被工单占用时也拒绝 `request_conflict`。
3. 取该发起线程在该目标上最近一张工单（历史上可能有多张未结束的，仍取最近一张）。它处于 `queued`，或处于 `running` 且 `cancellation_reason` 为空，才可以追加；否则返回 `null`，由调用方按新工单受理。
4. 写入。`mode` 按工单当时的状态定：`queued` 为 `batch`，`running` 为 `input`。返回 `{ supplementId, jobId, mode }`。

**`batchedSupplements(jobId)`。** 返回该工单 `mode = 'batch'` 的追加指令，按序号升序，形如 `[{ supplementId, instruction }]`。

**`lookupSubmission(input)`。** 查完工单后查追加指令。命中时返回追加回执，使原键重试得到原回执，不会变成新工单。

挂起判定（`undelivered`）、`listForPanel`、执行槽与结局相关的查询都不涉及追加指令，不改。

### 3.2 派发（`server/coder-job-dispatch.js`）

`submit` 在持有收件线程与目标线程写锁的区段内，顺序改为：

1. 既有校验（目标、可用性、传输、受理开关、旧路径判定）不变。
2. 请求没有带 `priorJobId` 时，先调 `ledger.appendSupplement(...)`。带 `priorJobId` 表示显式重新施工，始终新建工单。
3. 命中追加：
   - `mode === 'input'` 时，在同一个锁区段内给目标线程追加一条线程指令，写法与 `appendLegacy` 一致：`appendCommand(target, createCommandRecord({ threadId, kind: 'user_message', text, source: 'coder_shell', idempotencyKey: 'coder-supplement:<supplementId>' }))`。幂等键由追加指令编号派生，不用请求键：框架给线程指令保留了 `reissue-` 前缀，请求键直接用作线程指令的键时，以这个前缀开头的请求会在账本提交之后被拒绝。
   - 返回 `{ appended: { supplementId, jobId, mode, duplicate } }`。
4. 未命中：照旧 `ledger.submit(input)`。

追加指令进入会话，依靠线程指令既有的投递与恢复链路：写入线程记录，投递给 head runtime，进入会话输入队列；重启后由未完成指令唤醒 head。`mode === 'input'` 的受理写入线程指令后触发一次投递。投递入口是必填依赖 `deliver`，由 `server.js` 装配时注入 `threadIntegration.tryDeliver(threadId)`：它与线程指令路由入箱后的即时投递是同一个入口，经投递消费面（失败退避、滞留水位告警），不抛错。

**持久性与重试。** 执行中的追加指令分两步落盘：账本事务先提交，线程指令随后写入线程记录，线程记录在锁区段返回后才落盘，两步不在同一次写入内完成。受理事实以账本为准，线程指令是投递载体。同键重试读回执时分两种情况：

- 回执不是执行中的追加指令（工单、随工单下发的追加指令），照旧直接返回。
- 回执是执行中的追加指令：进入持有两个线程写锁的区段，目标线程记录里没有带这个派生键的指令时补写并投递，有则不做任何事。查找按派生键、不限状态：框架的 `appendCommand` 只对 `pending` 与 `delivered` 判重，同键指令处于终态时会再追加一条，不能靠它判断是否已存在。

补写只针对还能写入的线程：目标线程记录是 `closed` 或正在删除时不补写；目标线程已不存在时直接返回原回执。重试始终返回原回执，不新建工单、不重新受理。

指令正文带固定抬头，让 Coder 知道这是对当前工单的补充：

```text
【追加指令｜工单 <jobId>】来自派发方的补充要求，与你正在执行的工单属于同一件事，一并完成，不需要单独回复确认。
<instruction>
```

### 3.3 执行器（`server/coder-job-executor.js`）

`startExecution` 在不是续跑（`resume` 为假）时，给 runtime 的 `start` 控制消息带上 `supplements: ledger.batchedSupplements(grant.job.jobId)`。

续跑不带。续跑以已验证的检查点为前提，检查点只能由已启动的执行产生，批次追加指令已经在接续前的对话里；执行中追加的指令是线程指令，按线程指令的恢复语义到达新 head。

领取与追加的先后由目标线程的写锁串行化，两种结果都正确：追加先提交，工单仍是 `queued`，定为 `batch`；领取先提交，工单已是 `running`，定为 `input`。

### 3.4 运行时（`scripts/coder-job-execution.js`）

- `enqueueOwned` 去掉 `consumeQueuedInputs: false`，保留 `deferOnDenied: false`。首轮与 Shell 唤醒后继轮都恢复步骤边界消费。
- `start` 接受可选的 `supplements`：数组，每项 `{ supplementId, instruction }`，`instruction` 非空；缺省为空数组。形状不对返回 `coder_job_invalid_grant`。
- 首轮文本。没有追加指令时保持现状（原指令，或续跑提示加原指令）。有批次追加指令时，在原文本后追加：

```text
追加指令（与上面的指令属于同一张工单，一并完成，不需要单独回复确认）：
1. <第一条>
2. <第二条>
```

- 控制消息的处理入口（`coder-job-control-request`，从 `scripts/run-prebuilt-agent.js` 的工单装配处找起）要把 `supplements` 透传给 `start`；现在若按字段白名单转发，补上这一项。
- `onCallFinished`、`cancel`、`checkpoint`、`deliverWakeup` 不改。结果仍然只取自有轮次的最后一条回复。

### 3.5 工具（`local-features/capability-shell/src/`）

- `coder-job-shell.ts`：`submit` 的返回类型增加 `{ appended: { supplementId, jobId, mode, duplicate } }` 分支。IPC 操作不变，仍只有 `submit`。
- `coder-shell.ts` 的 `send`：
  - 命中追加时输出追加回执：追加指令编号、所属工单号、生效方式（「工单执行中，将在下一个步骤边界并入」或「工单尚未开始，将随工单一起下发」）、结果随该工单通知且不另开工单。
  - 默认派发（不带 `--dispatch-only`）时，用所属工单号登记等待，与普通派发一致；带 `--dispatch-only` 时不登记，说明结果仍会自动通知。
  - `watch`、`result`、`list` 不改。`watch <threadId>` 默认跟踪最近一张工单；追加不产生新工单，所以仍跟踪所属工单。
  - `help` 与 `send` 的用法说明补一句：目标线程上有本会话尚未结束的工单时，这条指令作为它的追加指令。
- `coder-shell-feature.ts`：等待登记按工单号复用现有机制，追加回执用所属工单号登记；`settleJobs` 的对账口径不变。

### 3.6 技能文档

`local-features/capability-shell/skills/claw-coder-dispatch/SKILL.md`：

- 「3. 发送任务」的幂等键说明：工单执行中或尚未开始时追加要求，用新键向同一线程发送，指令作为追加指令尽快并入，不另开工单。
- 「5. 检查结果，必要时继续追问」里「结果需要修改时……使用新幂等键」一句保持，并说明它适用于工单已经结束的情况。
- 「不确定指令是否提交成功」的同键重试表补一行：追加指令同键重试返回原回执，不重复追加。
- 命令速查里 `send` 一行同步。

`local-features/dist/` 与 `desktop/target/` 下的副本是构建产物，不手改。

## 4. 实施顺序

同一条 Coder 线程，两个工单串行。

- **工单一：服务端与运行时。** 3.1–3.4，以及 5.1 与 5.3。
- **工单二：工具与技能文档。** 3.5–3.6，以及 5.2。工单一验收通过后派发。

两个工单之间保持线上兼容：IPC 仍只有 `submit` 一个操作，由服务端决定是工单还是追加指令。构建后的新工具连到尚未重启的旧服务端时，只会收到旧形状的回执，照常工作。反过来，新服务端配上尚未更新的工具时，工具不认识追加回执。所以两部分都完成并验收之前，不重启正式 Claw 服务。

## 5. 测试与验收

### 5.1 服务端（`test/`，`node:test`）

- 账本：第 2 节五种状态下的追加判定；同键同内容返回原回执；同键异内容、键已被工单占用返回冲突；`batchedSupplements` 的顺序与过滤；`lookupSubmission` 命中追加指令；升级到 v9 后旧数据可读，重复打开幂等；自有工单在排队、另一发起线程的工单占着执行槽并转为「需核对」时，追加被拒绝。
- 派发：工单执行中追加，账本有记录且目标线程多出一条线程指令，并用注入的投递入口对目标线程触发一次投递；工单待领取时追加，不写线程指令也不触发投递；同键重试不重复写；账本已受理而线程指令缺失时，同键重试补回指令并触发投递；线程指令以终态存在时重试不追加第二条；请求键以 `reissue-` 开头时照常受理；带 `priorJobId` 时不追加；目标「需核对」时仍被拒绝。
- 执行器：非续跑的 `start` 带批次追加指令，续跑不带。
- 运行时：工单轮入队时不再带 `consumeQueuedInputs: false`；有追加指令时首轮文本的拼装；`supplements` 形状不对被拒绝；续跑文本不带批次追加指令。
- 归属：在 `test/coder-job-shell-ownership.test.js` 或新建测试中补一例——工单轮两个步骤之间排入一条输入，断言它在步骤边界被并入，且工单结果仍取自有轮次的最后一条回复。现有夹具驱动不了真实的步骤边界注入时，说明原因并改用能驱动的夹具。

### 5.2 feature（`local-features/capability-shell/test/`）

- `coder-job-shell.test.ts`：`submit` 透传追加回执。
- `coder-shell.test.ts`：`send` 对追加回执的渲染，默认派发与 `--dispatch-only` 两种。

### 5.3 模型检查

`specs/tla/check-coder-job-*.mjs` 全部重跑，应全部通过。本计划不要求新增或修改模型：工单与执行的状态迁移没有变化，追加指令是没有结算状态的输入。实施中发现某个模型与「工单轮消费排队输入」冲突时，先报告，再决定是否改模型。

### 5.4 验收命令

```bash
npm run test:core
npm run test:features
node specs/tla/check-coder-job-delivery.mjs
node specs/tla/check-coder-job-ledger-txn.mjs
node specs/tla/check-coder-job-execution-handoff.mjs
node specs/tla/check-coder-job-thread-fence.mjs
node specs/tla/check-coder-job-followup.mjs
node specs/tla/check-coder-job-thread-deletion.mjs
node specs/tla/check-coder-job-outcome.mjs
node specs/tla/check-coder-job-outcome-delivery.mjs
node specs/tla/check-coder-job-report-origin.mjs
git diff --check
```

验收由主 agent 执行：对照本计划第 3 节与 ADR 修订逐项审查 diff，亲自跑上面的命令，确认没有第 6 节第 4 条范围内的改动。验收通过后由主 agent 去掉 ADR 中的「待实施」标记，并在第 7 节补实施记录。

服务端改动要重启 Claw 服务才生效。重启会打断所有运行中的会话，是否重启以及何时重启由用户决定。

## 6. 约束

- 不重启正式 Claw 服务，不读写 `~/.agentdev/AgentDevClaw/` 下的真实数据。需要运行实例时用隔离实例，做法见 `.agentdev/skills/claw-test-isolation/SKILL.md`。
- 不提交，不推送；不清理或覆盖工作区里其他会话的改动。
- 不手改 `local-features/dist/` 与 `desktop/target/` 下的副本，`dist` 由构建产生。
- 不扩大范围。以下事项需要单独裁决，发现问题先报告，不顺手实现：
  1. 工单取消入口。账本有取消请求，`coder_shell` 没有对应动词。
  2. 「需核对」占槽时，其他发起线程排在后面的工单如何处置。现状是不启动、不取消，人工结清后执行。
  3. `priorJobId` 的工具入口。账本支持，`coder_shell` 的提交参数不传。
  4. ADR-0063 §1 的「Coder 挂起等待后台工作时……收到普通停止请求也会结束当前工单授权并发布中断结果」，与 ADR-0066 12-04 裁决（挂起态按停止不动工单）不一致。`scripts/coder-job-execution.js` 的 `onUserInterrupt` 实现的是前者，但没有生产调用点。
  5. 追加指令在工单结束之后才进入会话的更强处理。现状按 ADR：作为普通对话执行，不另行通知。
  6. 回执告知新工单排在第几位。

## 7. 实施记录

2026-12-06 实现完成，本地验收通过。未部署到正式实例，未提交。编码由 Coder 承担，审查与验收由主 agent 执行。

### 7.1 工单

| 范围 | 线程 | 工单 | 结果 |
|---|---|---|---|
| 服务端与运行时（3.1–3.4、5.1、5.3） | `wt-3eb88bcf-d611-43e8-bcb4-3e52fc16ad99` | `7401e3fb-71c7-48fa-ade9-5f321aeab5ef` | 实现与自测完成；Coder 在跑整套验收时因自动上下文接续中断，验收由主 agent 完成，派发入口退回三处 |
| 派发入口修正（7.2 第 1 条） | `wt-d5d9b7fc-dea0-4bc1-9d95-a699551eaea7` | `e2195e23-aca6-4383-8910-b1e0f4db2672` | 完成 |
| 工具与技能文档（3.5、3.6、5.2） | `wt-d5d9b7fc-dea0-4bc1-9d95-a699551eaea7` | `38d83522-1ffa-40e0-957f-ba8bca0fc771` | 6 个文件改完；Coder 在验证前因自动上下文接续中断，验证由主 agent 完成 |

第 4 节原定两个工单在同一条线程上串行。第一张工单中断后，它所在的线程留有「需核对」工单，不能再接收派发，后两张因此改用新线程。

### 7.2 与计划的偏差

1. **派发入口的投递与恢复（3.2）。** 第一版实现有三处问题：追加指令写入线程后，投递触发绕过投递消费面并吞掉错误；请求键被直接用作线程指令的幂等键，而框架给线程指令保留了 `reissue-` 前缀，以它开头的请求键会让指令写不进线程；受理分两步落盘，两步之间中断后，同键重试只返回原回执，指令不再进入会话。修正后的做法：
   - 投递入口是必填依赖 `deliver`，由 `server.js` 装配时注入 `threadIntegration.tryDeliver`，走线程指令路由使用的同一个消费面。它约定不抛错；注入会抛错的实现时，受理持久化之后 `submit` 会抛出，同键重试返回原回执。
   - 线程指令的幂等键由追加指令编号派生，形如 `coder-supplement:<supplementId>`。
   - 读到执行中追加指令的回执时，按派生键查线程上任意状态的指令，缺失且线程可写时补写并触发一次投递，回执不变；目标线程已关闭或处于删除中时不补写，已不存在时直接返回原回执。
   - 框架的 `appendCommand` 只对 `pending`、`delivered` 两种状态判重，同键指令到终态后会再追加一条，所以补写前必须自己查任意状态。

   ADR-0063 §1 已补入这条恢复规则。
2. **「需核对」拒绝的测试（5.1）。** 第一版只覆盖自有工单自己转为「需核对」。实际要拦的是自有工单在排队、别的发起线程的工单占着执行槽并转为「需核对」，已补上这一例。

3.5、3.6 节按计划实现，没有偏差。`coder-shell-feature.ts` 未改：等待登记用所属工单号复用了现有的 `holdJob`。追加回执从服务端到工具的转发链路（`server/coder-job-dispatch.js` 的 IPC 处理函数与 `scripts/coder-job-dispatch-client.js`）原样透传，不需要改动。

### 7.3 验收

主 agent 对照第 3 节与 ADR 修订逐项审查 diff，并亲自运行下列检查。改动只落在约定文件内。

| 检查 | 结果 |
|---|---|
| `test/` 下 coder-job 系列 10 个文件 | 103 项通过 |
| `test/` 整套，并行度 8 | 7400 项：7395 通过、0 失败、0 取消、5 跳过，退出码 0。工具层改动前后各跑一次，结果相同 |
| `npm run test:features` | 786 项：785 通过、0 失败、1 跳过，退出码 0 |
| `npm run build:local-features` | 退出码 0 |
| 9 个模型检查（5.4） | 全部通过 |
| `git diff --check`、`npm run check:cycles` | 通过 |
| 改动文件的 eslint | 新增与修改的行没有问题 |

两条验收条件需要说明：

- **官方命令 `npm run test:core` 没有取得通过结果。** 它把全部测试文件并行运行。验收期间机器被其他程序持续占用，两次运行都只有超时类失败，没有行为断言失败，超时用例单独运行均通过：第一次（服务端部分修正前）失败 1 项、取消 1 项，第二次（修正后）失败 4 项、取消 5 项，其中多数在与本次改动无关的区域。表中整套测试改用 `node --test --test-concurrency=8 "test/*.test.js"`，测试内容和各用例的超时上限不变，只降低同时运行的文件数。机器空闲时应以官方命令原样补跑一次。
- **eslint 对 `coder-shell.ts` 与 `coder-shell.test.ts` 报出 4 个错误和 1 个警告**，都在本次未改动的行上，属于原有问题，未处理。

未做的验证：真实实例上的端到端验证。服务端改动要重启 Claw 服务才生效，重启会打断运行中的会话，是否重启以及何时重启由用户决定。

### 7.4 实施中发现、未处理

**长工单在自动上下文接续时被中断。** 三次派发中有两次在 Coder 会话上下文过阈值时中断，中断原因分别为 `job_turn_not_admitted` 和 `execution_runtime_stopped`。工单转为「需核对」并占住线程的执行槽，该线程在人工结清之前不能接收新派发。两次中断都发生在代码改完之后，中断前没有完成验证和报告；工作区里的改动完整，验收未受影响。按现行规则，工单执行到上下文阈值而无法确认停稳时就会转到「需核对」，长工单容易触发。

第 6 节列出的六项仍待单独裁决。
