# 接续生命周期收口实施计划

日期：2026-12-23
关联：[ADR-0077](../adr/0077-session-succession-lifecycle-convergence.md)

## 目标

1. 框架补上「中止交接」公开转换，Claw 不再直接写框架存储清挡板。
2. Claw 四个接续入口收成一个编排服务，失败收口唯一。
3. 摘要生成的重试循环只剩一份。
4. 旧 handoff 路由标注兼容层，挡板判定的三处差异写进文档。

## 范围

### 框架（`D:\code\AgentDev`，`packages/core`）

| 文件 | 改动 |
|---|---|
| `src/core/workthread/core.ts` | 锚点转换表新增 `handoff_aborted`；`AnchorEvent` 增字段；新增 `WorkThread.abortSessionHandoff(threadId, opts)` 与同步助手 `abortSessionHandoffInRecord(record, opts)` |
| `test/workthread/workthread-core.test.ts` | 新增中止转换用例：rotating 清挡板回 open、rotation_failed 清挡板保留状态、无挡板 no-op、closed 拒绝、in-record 助手可嵌入复合写入 |
| 构建 | 框架仓库 `npm run build`，Claw 开发态 junction 即时生效 |

### Claw

| 文件 | 改动 |
|---|---|
| `server/thread-control/thread-succession.js` | `abortPendingSuccession` 改为调用框架 `core.abortSessionHandoff`，不再 `core.store.update` 手写、不再自造事件 |
| `server/thread-control/thread-lifecycle.js` | 归档 seal 的挡板清除改调 `core.abortSessionHandoffInRecord`，保留同笔原子写 |
| `server/thread-control/succession-orchestrator.js` | 新增：`createSuccessionOrchestrator` 统一「挡板 → 停 runtime → 生成 → 建 successor → READY 提交 → 收尾」；失败唯一经 `failSuccession` |
| `server/routes/session.js` | 手动账本 `execute`、`compact_and_resume` 同步与 detached 两分支改用编排服务；旧路由（`export`、`compacted_resume`）标注兼容层 |
| `server/thread-control/thread-rotation.js` | `rotate()` 改用编排服务，保留线程前置校验、策略解析、投递 |
| `server.js` | 构造编排服务并注入 `session.js` 与 `thread-rotation.js` |
| `server/context-continuity/attempt-loop.js` | 新增共享重试循环 |
| `server/context-continuity/inprocess-summary.js`、`trim-appended-summary.js` | 改用 `runAttempts` |
| `docs/reference/thread-state-matrix.md` | 增 E2b（中止交接）事件与矩阵格；三处挡板判定差异补注 |

### 测试

- 框架：`packages/core` WorkThread 套件。
- Claw：`test/thread-succession.test.js`、`test/thread-rotation-resume.test.js`、`test/coder-rotation-e2e.test.js`、`test/session-archive-contract.test.js`、`test/target-resolution.test.js`、`test/input-gateway-queue.test.js`、`test/t007-successor-identity.test.js` 等受影响套件；源码断言类用例按新结构更新。

## 实施顺序

1. 框架转换 + in-record 助手 + 框架测试 + 构建。
2. Claw 两处挡板清除改用框架 API，跑 thread-control 相关测试。
3. 编排服务与四个入口改造。
4. 重试循环抽公共 helper。
5. 文档（ADR、计划、状态矩阵、ADR 索引）与测试收口。

## 验收

- 状态机矩阵中 M2b（中止）格子有实现与测试锚。
- Claw 的 `server/thread-control` 下不再有直接修改 `pendingSuccession` / 写 `handoff_aborted` 的代码（归档 seal 经 `abortSessionHandoffInRecord`，失败收敛经 `abortSessionHandoff`）。
- 接续编排只有 `succession-orchestrator.js` 一处定义六步顺序；只有它调用 `compactAndResumeCurrentSession`。
- 重试循环只在 `attempt-loop.js` 一处定义。
- 框架 core 测试与 Claw 受影响测试全过。

## 实施记录（2026-12-23）

- 框架：`packages/core` 新增中止转换与两个公开方法；`workthread-core.test.ts` 新增 5 个用例（78 通过）；`typecheck` 与 `build` 通过。
- Claw：新增 `succession-orchestrator.js`、`attempt-loop.js`、`test/succession-orchestrator.test.js`；`compact_and_resume` 两分支、手动账本 `execute`、`thread-rotation.rotate` 改用统一编排。
- 受影响套件 21 个文件、367 项通过；另 `test/continuity-e2e-server.test.js`、`test/thread-pending-stall-deadlock-repro.test.js`、`test/t007-thread-restart-recovery.test.js`、`test/session-extraction.test.js`、`test/thread-rotation*.test.js` 等已逐项跑过通过。
- 已知无关失败：`test/server-smoke.test.js` 的「setupGitRoutes should register 12 git endpoints」期望 12 实得 13，属既有路由数量漂移，与本次改动无关；本次未改 git 路由。
