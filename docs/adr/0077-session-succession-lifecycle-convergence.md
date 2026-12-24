# ADR 0077: 接续生命周期的收口——框架中止转换与 Claw 单点编排

日期：2026-12-23
状态：已接受（已实施）

## 背景与问题

上下文接续（换棒）的**协议与状态机**归框架：`@agentdevjs/core` 的 WorkThread 锚点定义了交接挡板 `pendingSuccession`、状态机 `open / rotating / rotation_failed / closed`，以及 `beginSessionHandoff` / `failSessionHandoff` / `advanceHead · commitSessionSuccession` 三个原子转换（ADR-0002、ADR-0047）。Claw 没有重写这些状态机，但出现了两处结构性问题：

1. **框架只下沉了原子动作，没有提供「一笔接续的生命周期」入口。** 谁先立挡板、何时停旧 runtime、何时读快照、何时建 successor 并等 READY、失败怎么收口、崩溃残留怎么判，全部留在产品层。Claw 因此有四个入口各自编排同一段六步流程：
   - 手动总结/精简（编程小助手本地线程）：`manual-handoff-operations.js` 的 `execute`；
   - 手动总结/精简（其他工作空间/远程）：`session.js` 的 `compact_and_resume`（同步分支与 detached 分支）；
   - 自动接续（context guard / context-rotation-trigger）：`thread-rotation.js` 的 `rotate`；
   - 失败恢复：`resume-rotation` → 再次进入 `rotate`。
2. **失败后清挡板没有公开出口，Claw 伸手改框架存储。** 框架转换表按 F2 用例锁定：`failSessionHandoff` 只落 `rotation_failed`，**挡板保留**，等待 `HANDOFF_STALE_MS`（5 分钟）的 `handoff_stale` 惰性清除。Claw 不接受等待 TTL，在 `thread-succession.js` 的 `abortPendingSuccession` 直接 `core.store.update` 手改 `pendingSuccession = null` / `status = 'open'`，并自造框架词汇表里没有落盘转换的 `handoff_aborted` 事件；`thread-lifecycle.js` 的归档 seal 事务里也有同样一份手写。这与 ADR-0047 第 3 节「不直接依赖 Claw 对 `core.store` 的内部写入」相悖。

按 ADR-0028 的分层判据，宿主够不着而必须在产品层补的，是下沉信号。本决策据此收口。

## 决策

### D1 框架新增「中止交接」公开转换

WorkThread 锚点转换表新增事件 `handoff_aborted`：

- 守卫：存在 `pendingSuccession`（无挡板 → rejected，调用方处置为 no-op；closed 被终态保护拒绝）；
- 目标：条件目标——`status === 'rotating'` 回落 `open`，其余（`rotation_failed`）保持原状态，与 `handoff_stale` 同形；
- 效果：清除 `pendingSuccession`，落盘一条 `handoff_aborted` 生命周期事件，携带 `status / stage / reason / error?`。

公开入口两个，同一实现：

- `core.abortSessionHandoff(threadId, { stage?, reason?, error? })`：自带 `store.update`，返回提交后的记录；
- `core.abortSessionHandoffInRecord(draft, { ... })`：同步作用于调用方已持有的 `store.update` draft，供宿主把「清挡板」嵌进自己的复合事务（Claw 归档 seal 必须在同一笔写内完成挡板清除 + 归档标记 + 指令裁决）。

既有 `failSessionHandoff` 的「保留挡板」语义不变（F2 锁定不被推翻）；`handoff_stale` 保留为未知残留的最后兜底。

### D2 Claw 不再直接写框架存储清挡板

`thread-succession.js` 的 `abortPendingSuccession` 改为调用 `core.abortSessionHandoff`（保留原函数名与签名供既有调用方）；`thread-lifecycle.js` 的归档 seal 改为在同一笔 `core.store.update` 内调用 `core.abortSessionHandoffInRecord`。Claw 侧自造的 `handoff_aborted` 事件字段与框架事件一致，事件流水与消费方（coder-monitor / coder-shell 读 `stage`）不受影响。

### D3 Claw 侧收成单点编排服务

新增 `server/thread-control/succession-orchestrator.js` 的 `createSuccessionOrchestrator`，把「一笔接续」的编排固定为一段：

1. 建立挡板（`beginSessionSuccession`；已由调用方受理时跳过）；
2. 停旧 head runtime（`stopManagedAgent`，停放参数由调用方给出）；
3. 生成接续产物并建 successor（`compactAndResumeCurrentSession`）；
4. successor 就绪证据（`result.agent != null`）交共享提交点 `commitSuccession`；
5. 提交成功后的收尾（归档原会话 / 投递 / 回调）。

失败唯一收口：任一步抛错或提交点拒绝，统一经 `failSuccession`（阶段取错误 code，缺省 `compact_or_successor`）落 `rotation_failed`，按调用方声明退役旧 runtime / 失败 successor，然后向调用方透传原始错误。调用方只负责自己的传输层：手动账本的受理与账本、同步路由的响应形状与 `sessionDelta`、detached 任务的日志、`rotate` 的线程前置校验与投递、`resumeRotation` 的 head runtime 唤醒。

四个入口改造：

- 手动账本 `execute` → `orchestrator.runManualSuccession`（admission 已由账本前置完成）；
- `compact_and_resume` 同步分支 → 同一入口；
- `compact_and_resume` detached 分支 → 同一入口（后台任务只负责调用与错误回传）；
- `thread-rotation.rotate` → `orchestrator.runAutoSuccession`。

共享提交点 `commitSuccession` / `failSuccession`、`thread-succession.js` 的恢复收敛与在办登记保持原职责。

### D4 摘要生成的重试循环只剩一份

`context-continuity/attempt-loop.js` 提供 `runAttempts`：次数钳制（1–5）、每次独立 AbortController 与时限、caller signal 立即中止全部尝试、逐次失败告警、全部失败后抛最后一次错误。`inprocess-summary.js` 与 `trim-appended-summary.js` 改用它，只保留各自的「一次尝试」与被测文案（`<Label> attempt n/m timed out after Xms`、日志标签）。

### D5 旧 handoff 路由标为兼容层

`/protoclaw/context_handoffs/export` 与 `/protoclaw/context_handoffs/compacted_resume` 在仓内已无前端调用方，仅存于远程转发契约（ADR-0011 / R2-02）与测试。二者保留并显式标注为兼容层，新增调用方不得接入；下一轮远程协议评审时再决定去留。

### D6 三处「挡板」判定是不同的问句，不合并

调查确认以下三个谓词回答的不是同一个问题，合并会引入缺陷：

| 谓词 | 位置 | 问句 | 规则 |
|---|---|---|---|
| `isHandoffActive(record)` | 框架 WorkThread | 挡板是否仍新鲜（投递门禁、单飞保护） | `pendingSuccession.startedAt` 距今 < 5 分钟，不看 status |
| `isHandoffBarrierActive(cls)` | Claw `target-resolution.js` | 是否处于接续工作流窗口内（挂载入口拒绝 activate） | `status === 'rotating'` |
| `_handoffActive(thread)` | 前端 `thread-store.js` | 同上，用于顶栏提示与等待表面 | `status === 'rotating'` |

摘要调用最长可跑 3 × 10 分钟，远超 5 分钟；若把挂载门禁改成框架的 TTL 规则，接续进行到第 6 分钟起 `activate` 就能给退役中的 head 启 runtime，复活历史事故。因此保留现状，明确文档化，禁止后续以「统一判定」为由改动。

## 影响与不变量

- 状态机：新增 `handoff_aborted` 转换；既有 `handoff_started / handoff_failed / handoff_completed / handoff_stale / closed` 转换与 F2 锁定行为不变。
- 失败语义：失败后旧 head 仍是权威、挡板即时收敛、pending 指令恢复投递判定——与改造前一致；变化只在「谁来写」而不是「写成什么」。
- 事件流水字段：`handoff_aborted` 事件含 `type / status / at / stage / reason`（+ `error?`），与 Claw 既有消费方（coder-monitor、coder-shell、线程状态矩阵测试）契约一致。
- 重启收敛、幽灵扫描、在办登记、READY 门、身份门不变。
- 文档：`docs/reference/thread-state-matrix.md` 增加中止转换的事件行与矩阵格。

## 不做的事

- 不把「接续编排」整体下沉进框架：停 runtime、摘要模型装配、会话文件与索引都是宿主资产（ADR-0028 资产归应用层），框架只负责持久事实与状态转换；编排收口在 Claw 单点服务。
- 不改变失败重试策略、超时预算与最终失败后的用户可见行为。
