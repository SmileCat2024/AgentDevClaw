# ADR 0078: 接续的前端反馈契约——手动统一 toast、自动失败可见、线程宿主左栏单条目

日期：2026-12-24
状态：已接受（已实施）

## 背景与问题

服务端接续编排在 ADR-0077 收敛为单点（`succession-orchestrator`），但前端反馈层仍是各触发入口各写一份，智能编码空间（programming-helper）内出现三处不一致：

1. **手动接续的 toast 不一致**：右键「总结历史」/`/summary`/`/trim` 在 `workspace-actions.js` 里自写 loading/success/error toast；右键「精简历史」走精简页，`trim-page.js` 没有 `ClawToast`，失败靠 `alert`（且 `manualHandoff` 错误被跳过），成功无提示。
2. **自动接续失败完全静默**：自动接续的过程提示只留顶栏（ADR-0040 决策 6），但失败后线程落 `rotation_failed`、顶栏提示直接消失，既无 toast、无顶栏失败态，左栏也只有灯灭；用户只看到「回复停在中断处」。
3. **线程宿主左栏单条目规则只覆盖编程小助手**：`runtime-status.js` 的 `isThreadSuccession` 写死 `hostAgentId === 'programming-helper'`，创意工坊（同时声明 `threadHost` 与 `sessionOps`）手动接续时左栏同时出现线程条目与「正在生成摘要会话…」操作占位行。

## 决策

### D1 手动接续 toast 单点：`createCompactedResumeSession` → `host.feedback`

- 新增 `public/src/modules/succession-feedback.js` 的 `createManualSuccessionFeedback(operationId, kind)`，按 `kind`（`summary` / `trim`）给出同一套文案：加载（「正在总结会话历史…」/「正在精简会话…」）、成功（「会话总结完成」/「精简完成」；归档失败改报错误并附原因）、失败（「总结失败」/「精简失败」+ 原始错误；`handoff_check_paused` → 「接续结果尚未确认」，`handoff_interrupted` → 「接续因服务重启中断」）。
- `compact-resume.js` 的 `createCompactedResumeSession` 在提交前调用 `host.feedback(operationId, kind)` 的 `begin`，成功 `settle(result)`，异常 `fail(error)`；`app-main.js` 的 `createCompactResumeHost` 注入该反馈。
- 所有手动入口（右键总结、`/summary`、`/trim`、精简页）不再自写 toast/alert：`workspace-actions.js` 的 `compact_session_menu` 分支与 `trim-page.js` 的提交结果反馈全部移除（精简页保留提交前的表单校验 alert）。
- 页面刷新后从账本恢复的手动接续（`restoreManualHandoff` 重放 sessionStorage 意图）走同一套反馈：恢复路径的 `run` 经 `host.feedback` 句柄自己驱动 `begin / settle / fail`（`thread-store.js` 注入该工厂）；提交路径的反馈仍由 `compact-resume` 驱动，两条路同一 toast id（operationId 相同），恢复后的失败不再只有顶栏。
- 旧「轻量继续」动作（`compacted_resume_session`，非线程会话语义、自带专属 toast）传 `feedback: false`，不消费统一反馈。

### D2 自动接续失败可见（过程仍零 toast）

- 服务端在**所有**把线程落成 `rotation_failed` 的失败落盘路径发布线程事实帧 `thread.handoff-failed`（payload 带 `reason / stage / error`，与 `handoff-started` / `head-advanced` 同纪律），发布入口唯一：`server/thread-control/handoff-failed-event.js` 的 `publishHandoffFailed(publish, threadId, ...)`（发布通道由调用方传入，装配层把 `publishThreadEvent` 作为 DI 注入）。五条路径：`thread-integration.js` 的 `failSessionSuccession` 与 `applySessionSuccession` 的失败收敛分支、`thread-routes.js` 的 `/head` 路由提交失败收敛、`thread-routes.js` 的 CLI 端点 `/handoff-failed`、`thread-succession.js` 重启中断与幽灵挡板清扫（`convergeInterruptedThread`）。K3 守卫拒绝（无挡板 / 已 closed）等状态未变的情形不发布。
- `thread-store.js` 订阅该事件并触发 `refreshThreads(true)`；`refreshThreads` 在提交新线程事实时比较前后摘要：线程从非 `rotation_failed` 变成 `rotation_failed` 即提示一次失败 toast（id `thread-handoff-failed-<threadId>`，标题「上下文接续失败」，描述含 `lastLifecycleEvent` 的错误/阶段与重试提示「继续发送消息会重启运行时并重新尝试接续」）。同一失败不重复提示；线程离开失败态时收起该 toast。
- 手动接续的失败由 D1 的操作反馈承担，不重复提示：`manual-thread-handoff.js` 在终局失败时记下线程级通知标记，`thread-store` 检测失败转换时若账本仍在轮询（`isManualHandoffRunning`）或标记已存在（`consumeManualHandoffFailureNotice`）即跳过。等待表面（非编程小助手的 `awaitSurface`）的失败仍由 `_reconcileConversationWithThreadHead` 用同一 toast id 提示，检测处跳过。
- 过程提示仍遵守 ADR-0040 决策 6：自动接续进行中只留顶栏「上下文接力中…」，不新增过程 toast；成功仍不打扰。

### D3 顶栏失败态持续显示

- `thread-store.updateThreadHeaderIndicator` 在「当前查看的是线程 head 且线程 `status === 'rotation_failed'`（未归档）」时显示持续性的「上下文接续失败」提示（class `thread-header-indicator failed`，静态错误色），直到线程离开失败态（重试成功 / 新一轮接续）或离开该对话。手动账本的阶段文案（失败阶段同为「上下文接续失败」）优先于此分支。
- 左栏维持既有设计：运行条目只用状态灯标记接续过程，不新增失败徽标（失败由顶栏 + toast 承载；coder 自有列表的失败标记不变）。

### D4 线程接续左栏单条目规则泛化到所有线程宿主

- `runtime-status.js` 的 `isThreadSuccession` 去掉 `hostAgentId === 'programming-helper'` 限定：任一线程宿主，`trim`/`summary` 操作且 `sourceSessionId` 等于该宿主某线程的 head 时，不再投影 `operation-pending` 占位行，只保留线程条目（含琥珀灯）。degraded 失败态仍保留为可发现的操作行。

## 影响与不变量

- 手动接续：所有入口（含刷新后恢复的接续）的 toast 时机与措辞一致（进入加载 → 成功/失败/未确认/中断/归档失败）；失败同时保留账本驱动的顶栏阶段文案。
- 自动接续：失败新增一次 toast 与持续性顶栏提示；过程、成功行为不变。
- 左栏：线程宿主（编程小助手 / 创意工坊 / coder / memo）共用单条目规则；非线程会话、degraded 失败占位不变。
- 服务端：新增 `thread.handoff-failed` 线程事件帧，全部 `rotation_failed` 落盘路径经一个发布入口发帧；既有线程状态机、失败收口与生命周期事件不变。

## 不做的事

- 不改自动接续的「过程零 toast / 成功零 toast」口径（ADR-0040 决策 6）。
- 不在左栏新增失败徽标。
- 不重做精简页与总结入口的表单/确认交互（只统一结果反馈）。
- 不改跨工作区统一账本（手动账本仍只服务编程小助手；其他线程宿主经 `compact_and_resume` 走同一编排与同一前端反馈）。
