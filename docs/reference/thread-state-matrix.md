# Coder 线程状态矩阵与测试体系

> 活文档。线程（WorkThread）是接续编排、归档事务、调度投递、重启收敛四个子系统的交汇点，本文件把「状态 × 事件」的每个格子钉死，作为测试建设的锚——测试按格子 ID 对齐，禁止无格补测、禁止格子无锚漂移。
>
> 权威实现：框架状态机在 `AgentDev/packages/core/src/core/workthread/core.ts`（状态机内核 + 锚点转换表，ADR-0021）；Claw 装配层在 `server/thread-control/`。本文只记录语义与覆盖索引，不复制实现。

## 1. 状态轴

| 轴 | 取值 | 权威载体 | 说明 |
|---|---|---|---|
| A1 status | `open` / `rotating` / `rotation_failed` / `closed` | `WorkThreadRecord.status` | `closed` 为硬终态（K3） |
| A2 hold | `false` / `true` | `WorkThreadRecord.hold` | 伴随字段门禁（K9），归档 seal 先落 hold |
| A3 挡板 | `absent` / `fresh`(<5min) / `stale`(≥5min) | `WorkThreadRecord.pendingSuccession` | freshness 判定 `isHandoffActive`：**只看 startedAt 与 HANDOFF_STALE_MS(5min)，不看 status** |
| A4 指令 | `pending` / `delivered` / `failed` / `cancelled` | `WorkThreadCommand.status` | cancelled 是意图终态，永不覆写 |
| A5 归档 | `active` / `archived` | Claw `ThreadArchiveIndex` | 独立于 status 的轴；`archived` 隐含 `hold=true`（seal 事务落下） |
| A6 runtime | head 在 / head 不在 | server 内存注册表 | 非持久态；调度入口的唤起闸依赖它 |
| A7 lifeState | `executing` / `pending-commands` / `idle`（+failed 标志） | Claw `synthesizeThreadLifeState` | A1+A4+A6 的合成投影，仅用于路由守卫与 UI |

指令 kind 补充轴（`user_message` / `system_continuation` / …）：`system_continuation` 由接续编排播种（R3），对投递门禁无特赦——挡板期间同样 pending。

挡板语义的三个谓词（ADR-0077 D6，不可合并）：框架 `isHandoffActive` 看 `pendingSuccession.startedAt` 是否在 5 分钟内（投递门禁与单飞保护，不看 status）；Claw `isHandoffBarrierActive` / 前端 `_handoffActive` 看 `status === 'rotating'`（接续工作流窗口，摘要调用可超 5 分钟，挂载入口在整个窗口内都必须拒绝 activate）。

宿主输入账本行（补充轴，接入账本的线程）：`pending` / `consumed` / `cancelled`，权威载体 `server/manual-stop-ledger.js` 的 `stop_inputs`。它与 A4 是两本账：框架 `reconcileCommandJournal` 只做「账本 → 线程记录」（账本已取消则记录取消；已投递但需要重新提供则回到 pending），反方向「记录已终态 → 账本」由宿主对账完成（E4 投递后、E6 取消归档与启动，见 M4-VOID-LEDGER）。账本按入箱顺序放行领取：队首需要提供而未提供给当前代 runtime 时返回 `not-offered`，其后所有输入都领取不到。

## 2. 事件轴

| 事件 | 入口 | 说明 |
|---|---|---|
| E1 begin | `core.beginSessionHandoff` | 接续开始：竖挡板 + status→rotating + R3 播种，同笔原子。`seedContinuation=false` 免播（Claw 手动接续路径：精简/摘要变换后新 head 停住，不自动续跑；自动接续 thread-rotation 缺省播种）；免播时 continuationPolicy 不参与 |
| E2 fail | `core.failSessionHandoff` | 接续失败落账：→rotation_failed，**挡板保留**（供 resume 查 stage） |
| E2b abort | `core.abortSessionHandoff` | 显式中止交接（失败收口 / 归档 seal / 启动收敛）：清挡板，rotating→open、rotation_failed 保持状态，落 `handoff_aborted` 事件（ADR-0077）；复合写入用同步助手 `abortSessionHandoffInRecord` |
| E3 complete | `core.advanceHead` | 提交点：head CAS 推进 + 清挡板 + 回 open |
| E4 deliver | `core.deliverPendingCommands` | 投递 pending 指令（K20 逐条重读） |
| E5 append | `core.appendCommand` | 新指令入箱（幂等键去重） |
| E6 archive / unarchive | Claw `thread-lifecycle.js` | 归档 seal 事务 / 恢复 |
| E7 close | `core.closeThread` | 无守卫终态化（Claw 归档不走此路，走 hold 语义） |
| E8 restart | Claw `convergeInterruptedSuccessions` | server 重启收敛（状态判定）：监听前按索引摘要只读交接未终结的线程，就绪后后台全量补跑 |
| E8b sweep | Claw `convergePhantomRotating` | 运行期幽灵挡板扫描（rotation-registry 事实判定，15s 周期）：rotating + 本进程无编排在办 → 立即收敛（reason=phantom_rotation_sweep） |

## 3. 核心矩阵

格子 ID：`M<事件>[-<子场景>]-<状态签名>`（O=open, R=rotating, RF=rotation_failed, C=closed；F=fresh挡板, S=stale挡板, ∅=无挡板, *=任意）。**空白格 = 不可能组合或无需锁定**。

### 3.1 E1 begin（守卫序：closed → hold → rotating+fresh(R8) → head_mismatch）

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M1-O-∅ | open, hold=F, 无挡板, head=from | ✓ →rotating + 挡板fresh + R3 播种（同笔原子；策略抛错=整体失败不留半套挡板） | 框架 core.test 825/840/851；Claw succession T002 |
| M1-O-H | open, hold=T | ✗ `thread_held`（K9） | 框架 750 |
| M1-R-F | rotating, 挡板fresh | ✗ `handoff_in_progress`（R8 单飞） | 框架 797；Claw rotation「begin gate rejects」 |
| M1-R-S | rotating, 挡板stale | ✓ 覆写重开（stale 视为无交接，恢复重走） | 框架 811 |
| **M1-RF-F** | **rotation_failed, 挡板fresh** | **✓ 覆写**（R8 只拦 `status==='rotating'`，**F2 锁定：反直觉，严禁顺手修正**） | 框架 958（RF→rotating）；Claw `thread-state-matrix` G1 |
| M1-RF-S | rotation_failed, 挡板stale | ✓ 覆写 | 同上 |
| M1-RF-∅ | rotation_failed, 挡板被懒清/abort | ✓ 正常 begin | 框架（隐含）；作业面入口 `test/thread-rotation-resume.test.js`（手动恢复重做接力：head 换代、status 回 open） |
| M1-C-* | closed | ✗ `thread_closed`（硬终态） | 框架 391/401 |
| M1-*-MM | head ≠ fromSessionId | ✗ `head_mismatch` | 框架 356/381 |
| M1-R3 | begin 播种幂等键 `succession:<tid>:<from>` | 同一移交易重走不重复播种；跨移交易（head 换代后再接续）新播一条；`seedContinuation=false` 的 begin（Claw 手动接续）不占用也不产生播种 | 框架 825；R3 语义 |

### 3.2 E2 fail（守卫：closed 硬拒；无挡板 = 迟到者无立卷资格）

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M2-R-F | rotating, 挡板存在 | ✓ →rotation_failed，**挡板保留**，stage 补写 | 框架 720；Claw rotation「marks rotation_failed」 |
| **M2-RF-F** | **rotation_failed, 挡板仍在（重复 fail）** | ✓ 再落一条 handoff_failed 事件，stage 可改写（**F2 锁定**） | 框架 921 |
| M2-O-F | open + 挡板（构造态） | ✓ 落卷 rotation_failed（守卫**不查 status**，F2 锁定勘误锚） | 框架 942 |
| M2-*-∅ | 无挡板 | no-op（已成功推进/从未开始，迟到失败者无资格） | 框架 880/893 |
| M2-C-* | closed | no-op 零写入（K3/C8：迟到失败不得覆写终态） | 框架 869 |

### 3.2b E2b abort（守卫：closed 终态拒绝；无挡板 = 无操作）

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M2b-R-F | rotating, 挡板存在 | ✓ 挡板清 + →open + `handoff_aborted` 事件（stage/reason/error） | 框架 workthread-core「abortSessionHandoff」；Claw succession「abortPendingSuccession」 |
| M2b-RF-F | rotation_failed, 挡板存在 | ✓ 挡板清，**status 保持 rotation_failed**（与 M4-RF-S 同语义）；事件照落 | 框架 workthread-core；Claw thread-state-matrix G2/G3 |
| M2b-*-∅ | 无挡板 | no-op（不改状态、不落事件） | 框架 workthread-core |
| M2b-C-* | closed | 拒绝（终态保护），记录不变 | 框架 workthread-core |

### 3.3 E3 complete（守卫：closed → hold → active handoff → head CAS → already_head → duplicate_session）

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M3-R-F-OK | rotating, successor READY，且存在活动接续挡板 | ✓ →open + head 推进 + 链追加 + 清挡板 + staged 指令投新 head | Claw succession T002「READY committed」 |
| M3-GATE | successor 未 READY | ✗ 提交拒绝 → fail 落账（stage=successor_ready）+ 挡板收敛，旧 head 权威 | Claw succession T002「not-READY rejected」「old head authoritative」 |
| M3-NO-HANDOFF | open / rotation_failed 无 pendingSuccession | ✗ `handoff_not_started`，head 与链不变 | AgentDev core model properties；直接换头不属于合法接续流程 |
| M3-RACE | 并发提交 head 竞速输家 | void（非失败落账），赢家提交为准 | Claw succession T002「losing race is a void」 |
| M3-OPEN-RECOVERY | 自动提交，存在任意前代未结清 unresolved（本次可无新增） | 按事务内全部 open 项生成当前后继通知，与换头同笔持久；已结清不带入、手动免播不启动，返回 unresolved 仍为本次新增 | 框架 `workthread-succession-commit` carry/mixed/rollback；Claw `specs/tla/unresolved-discovery-replay.test.mjs` 真实变换与后继请求 |
| M3-*-H | hold=T | ✗ `thread_held`（hold 同样门禁完成） | 框架 764/780 |
| M3-MM | head CAS 失败 | ✗ `head_mismatch` | 框架 356 |

### 3.4 E4 deliver（入口序：closed → hold → 挡板；循环内 K20 逐条重读四门禁）

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M4-O-∅ | open, 无挡板, head 在 | ✓ 投递 | 框架 669；consumer FIFO |
| M4-C-* | closed | ✗ `thread_closed` 停 | 框架 600 |
| M4-*-H | hold=T | ✗ `thread_held` 停 | 框架 623 |
| **M4-R-F** | **rotating, 挡板fresh** | ✗ `handoff_in_progress`，指令保持 pending 等接续后导向新 head | 框架 610/669；consumer「no-op 不退避」 |
| **M4-RF-F** | **rotation_failed, 挡板fresh** | ✗ **同样挡投递**（`isHandoffActive` 不看 status——失败事实还在窗口内，优先重试接续而非往旧 head 投） | Claw `thread-state-matrix` G2 |
| M4-R-S | rotating, 挡板stale | 懒清理（→open）后照常投 | 框架 644 |
| **M4-RF-S** | **rotation_failed, 挡板stale** | 懒清理（**status 保持 rotation_failed**，F2 锁定）后照常投旧 head | 框架 972；Claw `thread-state-matrix` G2 |
| M4-K20-head | 循环中 head 换代 | `head_changed` 停（剩余 pending 交下个触发点，不盲投旧棒） | 框架（K20 语义） |
| M4-K20-cancel | 循环中指令被 cancel | 跳过该条，不覆写终态 | 框架 831；Claw lifecycle「cancels pending appended concurrently」 |
| **M4-R3-VOID** | **R3 唤醒指令（幂等键 `succession:<tid>:<from>`）待投且 head 仍 == 播种 from** | 作废：`succession_precondition_violated`（FAILED 不可重试）——措辞前提「上下文已精简接续」在 head 未推进时为假，不得宣读给从未精简的旧 head（wt-58471cd9 事故链）；普通 pending 指令照常投。FAILED 不占幂等键，重试接续（同 from 再 begin）重新播种 | 框架 workthread-core「voids the seeded succession instruction」；Claw succession「after READY-gate failure」 |
| **M4-VOID-LEDGER** | **指令已被裁决终态（作废 FAILED / 取消），账本行仍 pending** | 投递后对账按指令 ID 取消该账本行（记录原因与时间），队列里其余输入不动。不做这一步时该行占住队首，其后已提供给 runtime 的输入全部 `not-offered`，界面记为已送达而运行时收不到（2026-12-13 创意工坊卡死）。对账在 consumer 投递后、显式 deliver 端点、取消归档与服务启动时执行；账本已有消费证据的取消项以证据为准回写 `delivered` | Claw `thread-ledger-settled-reconcile`；`thread-archive-cancellation` M6-RECOVER |

### 3.5 E5 append

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M5-O-* | open（含挡板期） | ✓ 入箱；挡板期保持 pending，接续完成导向新 head | 框架 424；Claw `thread-state-matrix` G4 |
| M5-C-* | closed | ✗ `thread_closed` | 框架 448；Claw routes 116 |
| M5-IDEM | 同幂等键 | no-op 返回既有指令 | 框架 424/513 |
| M5-KIND | 未知 kind | ✗ 400（封闭词表，无静默降级） | 框架 460 |

### 3.6 E6 archive / unarchive

归档在 WorkThread 写锁内先记下归档意图，入口开始拒收。对接入宿主输入账本的线程，SQLite 在同一笔事务中封存新输入和新轮次的准入，并取消尚未确认消费的 Inbox 指令。领取或投递不等于消费；确认和归档谁先提交，谁决定指令去留。已开始的轮次仍可收尾。归档不是手动停止：其他来源的邮箱输入不会被这次取消，未结清工单结果与待核对事项也不被清除。

线程记录随后投影账本判定，同时置 `hold`、清交接挡板并记录归档事件。尚未入账的旧 `pending` 一并取消；旧 `delivered` 没有可靠消费证据时保留，不倒推是否执行。运行时停止按既有清理协议执行。宿主启动或取消归档前补完未完成的归档；取消归档先恢复线程与看板，再去掉归档标记、解除账本封存。启动时只按线程记录里明确的终态（取消、作废）修复账本里仍待处理的指令，不按时间猜测该取消哪些输入。

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M6-OK | open, 无挡板 | 标记先落（期间新 send 拒）→ 账本封存并裁决取消 → 线程记录 `hold=T` + 投影取消结果 + archived 事件 | Claw lifecycle「seals atomically」；`thread-archive-cancellation` |
| **M6-R-F** | **rotating, 挡板存在** | seal 内：挡板清 + status→open + `handoff_aborted` 事件（stage=archived）；pending 照常取消 | Claw lifecycle（converge in one write） |
| **M6-RF-F** | **rotation_failed, 挡板存在** | 挡板清 + **status 保持 rotation_failed**（与 M4-RF-S 懒清理同语义）；事件照落 | Claw `thread-state-matrix` G3 |
| M6-IF | 已投递或已领取的指令 | 已确认消费的不取消；已领取未确认的取消并拒绝迟到确认；其他来源的直接邮箱输入保留 | `thread-archive-cancellation` |
| M6-RECOVER | 归档落盘中断，或旧线程记录与账本不一致 | 重启补完同一笔归档；账本里仍待处理、线程记录已终态（取消或作废）的指令按 ID 对账取消，不影响后来受理的指令 | `thread-archive-cancellation`；`thread-ledger-settled-reconcile` |
| M6-C | closed | ✗ `thread_closed`（Claw 层拒绝归档终态） | lifecycle 75 |
| M6-PARTIAL | runtime 停止失败 | cleanup `partial` + failures 落账（不回滚归档） | Claw lifecycle「partial cleanup」 |
| M6-UNARCH | unarchive | setHold(false) 恢复可调度；cancelled 指令**不复活**；不自动拉 runtime | Claw lifecycle「unarchive restores」 |
| M6-ARCHIVED | archived 线程收新指令 | ✗ 409 `thread_archived`（标记先于 seal 生效） | life-state routes；dispatch-recovery |

### 3.7 E8 restart（`convergeInterruptedSuccessions`：状态判定非时间判定——**挡板非空即 interrupted**）

两种范围。`indexed` 用于监听前的启动收敛：只读线程索引摘要显示交接未终结的线程记录，健康线程不触记录文件。`all` 是缺省范围，逐条读记录，在服务就绪 5 秒后于后台补跑：线程记录与索引不是同一笔写入，崩溃可能让记录新于索引，这部分残留只能由全量范围看到。

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M8-R-F | rotating, 挡板fresh（崩溃残留） | 失败事实先落（fail + stage）→ 挡板收敛（abort）→ 旧 head 权威 | succession「fresh interrupted converged」 |
| M8-HEAD-GONE | 挡板在 + 旧 head 会话已失 | pending 指令显式 `failed`（lastReason=head_session_missing），**永不投向未知目标** | succession「unusable old head」 |
| M8-STAGE | 挡板带 stage | stage 透传落账 | succession「stage carried through」 |
| **M8-RF-F** | **rotation_failed, 挡板仍在（已失败已落账）** | **同样收敛**：再落一条 handoff_failed（reason=restart_convergence）+ 清挡板 + status 保持 RF。重启使 fresh 挡板失效——投递恢复 | G5 |
| M8-∅ | 无挡板（含纯 open / RF-∅） | 不动 | succession「untouched」（仅 RF-∅ 外加 open 隐含） |
| M8-C-* | closed | 跳过 | 实现锚 334 行 |
| M8-IDX-∅ | indexed 范围，摘要无交接（open，无交接起点与阶段） | 预筛跳过，不读记录文件；全量范围仍读 | succession「indexed scope reads only」 |
| M8-IDX-RF | indexed 范围，rotation_failed（挡板在或已清） | 一律读记录：靠记录里的挡板区分已收敛的失败态与失败后崩溃的残留，后者同样收敛 | succession「indexed scope reads only」 |
| M8-IDX-STALE | 记录有挡板，索引摘要仍是健康态（记录新于索引） | indexed 不动；全量范围收敛 | succession「indexed scope trusts the index summary」 |
| M8-ACTIVE-* | 本进程有在办登记（rotation-registry） | 两种范围都跳过：有编排在办就不是崩溃残留。后台全量在服务运行期执行，靠这一条不误清真实接续 | succession「registry-active rotation untouched」 |

### 3.7b E8b sweep（`convergePhantomRotating`：rotation-registry 事实判定——**rotating + 无在办登记即幽灵**）

启动收敛被整体跳过（listThreads 瞬时失败等）或单线程收敛失败时，崩溃残留的 rotating 记录没有任何后续收敛触发点（投递被 handoff_in_progress 挡、唤醒按 rotating 跳过、前端不设本地时间窗）。运行期兜底的判定权威是进程内在办登记（`rotation-registry.js`：begin 由 beginSessionSuccession 咽喉落，end 由 commitSuccession / failSuccession 的 finally 收）：

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M8B-ACTIVE | rotating, 登记在册（真实接续，含远超 TTL 的慢接续） | **不动**——事实判定无 TTL 误杀窗口 | succession「registry-active never swept」 |
| M8B-PHANTOM | rotating, 无在办登记（挡板即使 fresh） | 立即收敛（reason=phantom_rotation_sweep，无 5 分钟等待）：RF 落账 + 清挡板 + pending 保留 → 投递门禁解除 | succession「converged immediately」 |
| M8B-∅ | 非 rotating 摘要 | 预筛跳过，零记录级开销 | succession「summary pre-filter」 |
| M8B-PAIR | begin ↔ commit/fail 咽喉配对 | 挡板立起→登记；终局 finally→注销（记录级收敛写盘失败也先释放登记） | succession「choke points pair」；rotation-registry 单元 |
| M8B-RF | rotation_failed + 挡板残留（fail 落账后、abort 前崩溃） | **不在 sweep 范围**（属 E8 启动收敛；避免与并发重试 begin 竞态误清） | E8 M8-RF-F |

### 3.8 调度视角（HTTP `/protoclaw/threads/:id/commands` + input；coder dispatch / `claw threads` / ACP 消费面）

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M8D-RUNTIME-OUT | head runtime 不在 | 唤起闸 ensureHeadRuntime：唤起成功→投递；**唤起失败→仍入箱 + 响应带 runtimeWake 失败事实**（调用方不误读为正常暂存） | dispatch-recovery 全套 |
| M8D-R-F | rotating 挡板期 dispatch | 指令 ✓ 入箱保持 pending（M5-O-*），投递被挡（M4-R-F）；接续完成后自动导向新 head | Claw `thread-state-matrix` G4（调度链路） |
| M8D-RF | rotation_failed 挡板期 dispatch | 入箱 ✓；投递视挡板 freshness（M4-RF-F/RF-S） | Claw `thread-state-matrix` G2 联动 |
| M8D-ARCHIVED | archived | ✗ 409 `thread_archived` | life-state / dispatch-recovery |
| M8D-EXEC | executing（runtime 忙） | 入箱 ✓（排队语义，不拒） | routes 54 语义；前端 await surface |
| M8D-RESTART | server 重启后 dispatch 到既有线程 | t007 读回链：记录/head/链/Inbox/board 可读可继续服务 | t007 |

### 3.9 lifeState 合成（A1+A4+A6 → 路由守卫/UI）

优先级 `executing > pending-commands > idle`；`closed` 过滤值；`rotation_failed` → failed 标志（不改变可调度性）。覆盖：life-state.test Q4/Q5；前端 badge/await surface 系列。

### 3.10 执行关联事实（ADR-0031，不新增线程状态）

提交回执、投递成功与执行完成是不同事实。`sourceRef` 关联触发指令，`consumedSourceRefs` 记录 busy 时并入当前轮的指令；两者都随失败、取消保留。挂起轮的 `pendingWakeups` 是当时等待快照，不能据任意 `turn.completed` 或 idle 推断业务完成。

接续回收按 ADR-0047 判定（阶段 2b 已实施原子事务语义）：退役棒窗口内 delivered 且非接续的指令，经框架 `commitSessionSuccession` 在 head 推进同一事务内分类——有可靠消费引用（**证据来源两处**：该棒看板 turn.* 事件的 `sourceRef` / `consumedSourceRefs`，以及换头提交前由宿主从退役会话已落盘快照补全的消费引用，见下）则确认已消费；无法判定的指令以完整载荷转 `unresolvedCommands` 一等事实持久（原因稳定 code：`evidence_missing` / `evidence_corrupt` / `no_events_for_bar` / `no_positive_reference`），不阻塞换头、不自动重放、不静默滞留。窗口内无待判定指令时无需证据、正常推进。瞬时读取失败（`unreadable`）例外：commit 拒绝换头（409 `evidence_unreadable`，可重试），收敛 `rotation_failed`、清挡板、旧 head 权威，读取恢复后重走 begin→apply 恢复；结构性缺失（missing / corrupt，含 `quarantineBoard` 隔离后的重建）由 unresolved 承接。自动接续在 commit 产生 unresolved 时以 `system_continuation` 通知指令把清单强制附进新 head 首轮；手动免播路径经 `GET /threads/:id/unresolved` 查询与 `POST .../resolve` 处置（consumed / reissue / discard 均为显式决定，reissue 以 `reissue-<unresolvedId>` 幂等键重新入箱并触发投递）。`POST /threads/:id/head` 端点同走原子事务（响应携带 unresolved 清单）。接续编排入口：`applySessionSuccession` / `commitSuccession`（`seedContinuation` 与 begin 对称）；证据构建 `buildSuccessionEvidence`（`readStateDetailed` 优先，降级 `getState`，IO 抛错 → unreadable），随后经 `augmentEvidenceWithRetiredSnapshot` 快照证据补全（ADR-0047 实施修订）：仅看板 integrity === 'ok' 时，把退役会话已落盘快照里的本棒消费引用——`runtime.context.messages[]` 中按 `inputReceipt.sessionId` 过滤（经 seed 继承的更早一棒消息不算）的用户消息回执 commandId，并上 `runtime.lastCallOutcome` 的 `sourceRef` / `consumedSourceRefs`——以一条归属退役棒的轮次事件条目（type 按 `lastCallOutcome.status` 映射，缺省 `turn.completed`；`derivedFrom: 'session_snapshot'` 审计标记）追加进证据；看板原始条目不被改写，loader 未装配 / 返回 null / 抛错不影响换头，missing / corrupt 不以快照放行。背景：忙时追加的用户输入，其消费引用只随「轮次结束事件」进看板，而该事件排在 runtime 串行上报链（先逐条上报本轮消息）的末尾；上下文守卫在轮次结束时直接触发接续，换头提交先于结束事件落看板——已进入上下文的指令会被判 `no_positive_reference`，head 推进后迟到的结束事件被看板丢弃（`no_thread_for_session`），无法自愈；快照由换头前的持久化屏障（rotate 路径 `stopManagedAgent` waitForPersistence）保证已落盘，不依赖上报链时序。

| 格 | 前置 | 预期 | 覆盖 |
|---|---|---|---|
| M8D-EXEC-REF | M8D-EXEC，当前轮执行中追加指令 | 追加指令可并入同轮，终态携带其 `consumedSourceRefs`，不要求独立 turn | Claw `thread-association-chain` busy-time；框架 `turn-source-association` |
| M8D-SUSPEND-REF | 执行轮挂起，后续 reminder 入箱 | 原轮保留等待快照；新指令以 `originSourceRef` 保留通知事件身份，metadata 保留工作引用，重放事件不重复入箱 | Claw `thread-association-chain` suspended、`input-gateway-queue` notice identity；框架 `association-chain` |
| M8D-ROTATE-REF | 已投递指令执行中被接力打断 | 旧 head 有可靠 `sourceRef` / `consumedSourceRefs` 的输入已消费，不得重放到新 head；没有关联引用的 delivered 输入不因此自动成为未消费，须按 ADR-0047 保持待核对，除非存在独立权威未消费证明 | Claw `thread-association-chain` succession interrupt、`thread-control` 接续回收、`coder-monitor` M8D-ROTATE-REF |
| M8D-PENDING-REF | pending 指令穿过 head 换代 | 投递到新 head，仍以原 commandId 关联事件 | 框架 `association-chain` succession |
| M8D-UNCERTAIN-REF | 退役棒存在 delivered 指令，但没有可靠消费证明，也没有权威未消费证明；包括整棒/部分事件缺失、裁剪、上报失败、board 读取失败、崩溃及迟到事件被拒、无法归属时间窗（deliveredAt 缺失，分类 reason=`unattributable`，prune 同口径保守豁免） | 不自动重放、不标为完成、不静默删除；未分类 delivered 与 unresolved 均不可被 Inbox 终态裁剪；持久可寻址事实保留 commandId、原始内容/必要元数据、来源 head、原因和处置状态。自动接续首轮强制携带待核对清单（system_continuation 通知指令，与换头同事务入箱——commit 后崩溃不存在通知永不补建的窗口）；手动免播 R3 不启动新轮。只有明确处置（consumed / reissue / discard）后结清，归档/重启/再次接续/通知失败或容量治理不能抹除未结项。**已实施（ADR-0047 阶段 2a+2b）**：框架 `commitSessionSuccession` 原子事务（分类 + head 推进 + unresolved 持久化 + 通知入箱 + CAS），`resolveUnresolved` / `listUnresolved` 处置与查询（`reissue-` 幂等键保留前缀 + 损坏态防御），Claw 侧自动路径 `composeNotice` 强制发现与 `/threads/:id/unresolved` 端点面；board 读取瞬时失败（unreadable）拒绝换头可重试，结构性缺失（missing/corrupt）转 unresolved，`readStateDetailed` 三态完整性 + `quarantineBoard` 隔离重建。**快照证据补全（ADR-0047 实施修订，2026-11-26）**：换头提交前由宿主把退役会话已落盘快照里的本棒消费引用并入证据（§3.10 段落详述边界：只补 ok、回执按会话过滤、快照读取问题不影响换头、已有未结清记录不被自动结清）；`applySessionSuccession` 与手动换头端点共用同一补全函数。**调度面呈现（阶段 4 已实施）**：CLI `claw threads advance` text 模式呈现 unresolved 清单与 delivery 事实、json 模式完整 payload（契约测试 + 变异验证）；HTTP 面（`GET /threads/:id/unresolved`、advance 响应携带清单、resolve 三动作）有行为级契约测试；ACP 输入走 `POST /threads/:id/commands` 同受网关与门禁（archived / closed / deleting 拒绝、runtimeWake 重启处置），unresolved 经事件流可见（自动路径 `system_continuation` 播种转事件） | AgentDev `workthread-succession-commit.test.ts` 27 用例（含变异证据）；Claw `thread-control` 原子提交/证据三态/处置闭环/通知入箱事务性、`thread-routes-command-fields` 端点级用例、`threads-cli` advance 双模式契约、`frontend-thread-input-isolation` / `remote-claw-thread-routing` 旁路负向、`thread-succession-snapshot-evidence` 快照证据补全 8 用例（S0 未装配读取器只靠看板的缺陷复现；S1 已进上下文不误判、首轮无通知；S2 更早一轮轮次事件整段缺失时按消息回执判定——turn.started 自带的指令编号也是正向证据，该轮必须一条事件都没有回执才是唯一证据；S3 无任何证据仍转未结清；S4 missing/corrupt 不以快照放行；S5 快照读取抛错/不存在退回仅看板证据且换头不炸（warn 留痕）；S6 seed 继承的上一棒消息经会话过滤不算本棒消费，迟到投递窗口语义不变；S7 生产读取器 loadSessionSnapshot 在自动接续与手动换头端点双入口生效） |

### 3.11 Coder 监视链路（M9，ADR-0031）

本节覆盖容器与存量旧派发线程的监视链路，消费 §3.10 的执行关联事实，不新增线程状态。本地持久化派发的接续和交付验证见 [ADR-0063 的实验记录](../investigations/2026-11-30-coder-job-delivery-model.md)。旧链路的权威实现为 `coder-shell.ts`（提交与目标选择）、`thread-routes.js`（事件窗口）、`coder-monitor.ts`（关联与终态）、`coder-shell-feature.ts`（通知、连续性与面板装配）及 `bg-panel.js`（呈现）。

**线程状态测试不能替代 HTTP → 监视 → 通知 → 面板的组合测试。** 空窗口必须与非空窗口遵守同一响应契约。历史漏检：路由测试曾将缺少 `baseOffset` 的空响应固化为预期，消费端测试却始终手写完整响应，两端分别通过而组合失败。

#### 状态轴与判据

- **提交**：拒绝 / 已入箱 pending / 已投递 delivered / 指令 failed 或 cancelled；`--dispatch-only` 不登记观察。回执不是业务结果。
- **读取**：首读或已初始化；board 未创建 / 空窗口 / 有事件 / 裁剪后窗口；成功 / 404 / 网络或协议错误。HTTP 空窗口也必须返回 `events: []、baseOffset: 0、cursor: 0`；`cursor = baseOffset + 保留事件总数`，不是本次切片长度。
- **关联执行**：pending / executing / suspended / rotating / completed / cancelled；身份是 threadId + commandId，唤醒还须匹配 source + workId + session，接力须匹配 sessionChain + system_continuation。idle、旧轮结果、无关失败均不能代替本次结果。
- **观察**：活跃 / 已终止 / 已销毁；终止原因区分业务失败、阻塞、失联。首读失败立即显式结束；初始化后连续三次读失败才结束，成功重置计数。空窗口与协议缺字段分别属于正常读取与协议错误，不靠重试混淆两者。
- **通知**：queued / inflight / delivered / unsent。业务终态与通知送达独立：未交付事实仍占 pending；补取不重派，重复观察不重复通知。
- **连续性**：首次启动无意图 / 有旧意图但无观察资源 / 显式重建。恢复意图不是恢复连接；失效提示只发一次，但尚未重建的意图不能因再次保存而丢失。
- **面板**：可选、只读、按通道四元组隔离；事件发布与 list 快照互为对账来源。断线不改业务状态。观察重建后的版本必须能替代旧投影；迟到旧版本不能覆盖新结果。

事件包括 send/watch、轮次开始/完成/失败/取消、reminder 入箱、head 推进、读失败/恢复、通知交付/补取、capture/restore/dispose、SSE/list 到达和会话切换。只枚举有不同行为的等价类，不对所有轴做无意义笛卡尔积；格中并列取值须参数化覆盖。

#### 测试层级

- **R** `test/coder-monitor-routes.test.js`：真实 WorkThread/Store/Board + 真实路由 + Feature/工具/监视器/BackgroundAccess + 面板发布。替换 runtime 执行、HTTP 传输和通知收件器，不手写正常事件响应。删除场景在 `core.getThread` 读接缝返回不存在；裁剪场景播种隔离的持久化窗口，再经真实 Board 追加触发裁剪；均不读写真实用户数据。
- **M** `local-features/capability-shell/test/coder-monitor-matrix.test.ts`：真实监视器与 BackgroundAccess，注入事件序列、可控读闸门和 mock timers，验证分支、交错与通知结算。
- **F** `local-features/capability-shell/test/coder-monitor-feature-matrix.test.ts`：真实工具和 Feature 生命周期，验证协议拒绝、待命、恢复与面板发布。
- **U** `test/frontend-bg-panel.test.js`：真实前端 JS 在 VM 中消费事件与列表；不启动浏览器，不冒充浏览器验收。
- 既有 `coder-monitor-http.test.ts` 只证明 HTTP 传输和显式收件会话；既有 `thread-association-chain.test.js` 证明 Agent/仲裁器到 Board 的生产端身份。二者不能替代 R。

| 格 | 前置 / 事件 | 必须证明的结果（含禁止行为） | 测试层 |
|---|---|---|---|
| M9-EMPTY | send 首次观察在首条事件之前或之后 | 空窗口契约完整，submitted/executing，不误失联；随后取得真实完成报告 | R |
| M9-DISPATCH | dispatch-only 后显式 watch | 提交时无观察/面板项，watch 补建，不新增指令 | R |
| M9-IDEMPOTENT | 同键重发 + 重复 watch | Inbox、runtime 投递、观察各一份，终态通知不重复 | R |
| M9-PENDING | 投递暂缓后恢复 | pending 不是完成；deliver 后同 commandId 关联结果 | R |
| M9-WATCH-LATEST | 同线程多次派发后裸 watch | 每线程只观察最新 coder_shell 指令；--command 仍可精确观察历史，不重放全部旧报告 | R、adapter |
| M9-RESULT-TURN | 同一轮有过程说明和最终报告 | --turn 取该轮最后一条回复；不把第一条过程说明当交付报告 | R、adapter |
| M9-TERMINAL | 关联 turn.completed / failed / cancelled | 分别 completed / failed / cancelled；保留结果或错误，非监视失联 | R |
| M9-BUSY | 指令并入另一轮 consumedSourceRefs | 真实 Board 透传身份，按本次指令落定，不要求独立 turn | R |
| M9-SUSPEND | 挂起→进度唤醒仍挂起→最终唤醒 | 中间无完成通知；taskIds/workIds 关联到本次最终报告 | R、M |
| M9-ROTATE | 执行中取消或挂起→接力换 head | 真实链与接续指令带到后继；不把中断或接力中间态当完成 | R、M |
| M9-PENDING-ROTATE | 接力挡板期间 send pending | head 推进后仍关联原 commandId，不提前失联 | R |
| M9-CLOSED | 观察中归档 / 关闭 / 删除 | 明确 thread_archived / thread_closed / thread_deleted，均不伪报成功 | R |
| M9-WINDOW | 初次与增量读取裁剪窗口 | 保留身份可重放；读过边界等于 baseOffset 可继续；越过未读区 association_lost | R、M |
| M9-REWIND | 已读 cursor 后 board 流回退 | 显式 association_lost，不能静默回退游标继续假监视 | R、M |
| M9-PROTOCOL | 传输缺事件数组 / cursor / baseOffset / thread | 提交保留；首读 monitor_unreachable + monitor_lost，明确协议错误，不重派 | F |
| M9-READ-ERROR | 首读失败；初始化后 1/2/3 次失败及中间成功 | 首读立即失联；后续不足三次保持观察，成功重置，第三次终止且只通知一次 | M |
| M9-UNRELATED | 同线程旧轮、其他命令完成/失败/取消 | 不推进目标、不取无关报告，不产生假终态 | M |
| M9-WAKE-IDENTITY | reminder 的 source/workId/session/kind 不匹配 | 任一身份不匹配均不完成原等待；正确 taskIds/workIds 才能关联 | M |
| M9-WAKE-MISSING | suspended 缺 pendingWakeups | association_lost，不能永等或伪完成 | M |
| M9-REPORT | 报告跨读取分段、同 session 不同 turn、无报告 | 只取关联 session+turn；缺报告明确补取，不混入旧回复 | M |
| M9-PARTITIONS | 同一挂起/接力事件序列的全部相邻分段 | 单批与任意 poll 分段结果一致，且终态只一次 | M |
| M9-RUNTIME | 无 runtime 且未完成；正常长工具；接力窗口 | 直接缺失报 runtime_unavailable；正常长工具和接力无误报；已证完成优先 | M |
| M9-COMMAND | 指令 failed / cancelled | failed / cancelled，不当作 monitor_lost；含 lastReason | M |
| M9-CONCURRENT | 同身份并发 observe，读仍在途 | 合并一次读取、一个 pending、一条终态；不同身份互不串联 | M |
| M9-NOTICE | 终态通知 queued / inflight / delivered / unsent→补取 | 未送达保留 pending 和连续性意图；送达或补取后释放，不丢、不重复发送业务 | M |
| M9-REBUILD | 可恢复失联且通知已送达或补取 | 显式 watch 重建，版本连续、不留 endedAt，不新增业务指令 | M、F |
| M9-DISPOSE | 读在途销毁；销毁后迟到响应 | abort/释放 provider 和计时资源，无迟到投影/新通知，不停止业务 | M、F |
| M9-STANDBY | send；watch 活跃或已完成；下一轮 CallStart | send 不主动待命；watch 活跃仅一次，完成不空等，旧意图不影响新输入 | F |
| M9-RESTORE | 无意图启动；旧意图恢复；提示后再 capture/restore；重新 watch | 首次无误报，旧连接不假恢复；意图跨再次接续保留，重建收敛为活跃/完成 | F |
| M9-PANEL-FAIL | 面板关闭、未装配、发布失败 | 执行/监视/通知继续，list 可取真实结果，无业务控制按钮 | F、U |
| M9-UI-STATES | 各智能体状态的事件与列表 | 状态文案、颜色类、活跃徽标正确，失联不等于业务失败，智能体无 kill/report | U |
| M9-UI-ORDER | SSE 新事件与迟到 list、旧 revision，重建新版本 | 新状态不倒退；重新观察替代旧失联卡；同版本幂等应用 | U |
| M9-UI-ISOLATION | 通道断开/重连、来源消失、会话切换、关闭重开 | 断线只改连接提示；对账修复成员；关闭继续缓存，跨会话不串台 | U |

以上测试层的锚点需带格子 ID；`test/coder-monitor-matrix-contract.test.js` 校验本表与测试 ID 的双向对应、路径存在。该检查只阻止漏挂锚和文档漂移，**不证明断言正确**；断言须检查目标状态、通知/pending、派发次数，跨层格不得以手写成功响应替代真实生产者。

## 4. F2 反直觉锁定清单（改动状态机前必读，严禁"顺手修正"）

| # | 行为 | 锚 |
|---|---|---|
| F2-1 | rotation_failed + fresh 挡板上 begin **放行覆写**（R8 单飞只拦 rotating） | core.ts 142-143；框架测试 958 |
| F2-2 | fail 守卫不查 status（open+挡板构造态也落卷 RF） | core.ts 144-145；框架测试 942 |
| F2-3 | 挡板清理后 rotation_failed **status 保持**（不回 open） | core.ts 150-151；框架测试 972 |
| F2-4 | RF 上重复 fail 允许（再落事件，stage 可改写） | 框架测试 921 |

这四条是刻意的失败路径宽松性：失败态的恢复优先级高于单飞纪律（M1-RF-F 覆写即"立即重试接续"）。

## 5. 测试体系与覆盖索引

| 层 | 文件 | 覆盖格子群 |
|---|---|---|
| 框架 | `AgentDev/packages/core/test/workthread/workthread-core.test.ts` | M1/M2/M4/M5 全格 + F2 全部 + K20 |
| 框架 | `workthread-store/board/bridge/differential` | 持久化/看板/桥/差分 |
| Claw | `test/thread-succession.test.js` | M3 全部、M8-R-F/HEAD-GONE/STAGE/∅ |
| Claw | `test/thread-rotation.test.js` | E1 入口（guard 事件→编排）、策略分派 |
| Claw | `test/thread-lifecycle.test.js` | M6-OK/IF/PARTIAL/UNARCH |
| Claw | `test/thread-life-state.test.js` | §3.9 合成、M6-ARCHIVED 守卫 |
| Claw | `test/thread-dispatch-recovery.test.js` | M8D-RUNTIME-OUT 全套 |
| Claw | `test/t007-thread-restart-recovery.test.js` | M8D-RESTART 读回链 |
| Claw | `test/thread-archive-cancellation.test.js` | M6 与执行轮打断 |
| Claw | `test/thread-ledger-settled-reconcile.test.js` | M4-VOID-LEDGER、M6-RECOVER 的账本行对账（作废 / 取消的指令不占队首） |
| Claw | `test/coder-rotation-e2e.test.js` | 策略三档端到端（guard 入口→handoff→提交） |

### 性质测试：操作过程与恢复边界

最后更新：2026-11-16。依据 ADR-0047 的既定规则，不以当前实现输出作为正确性定义。以下文件均在相邻框架仓库 `AgentDev/packages/core/test/workthread/`，沿用 Vitest + fast-check。

| 性质 / 矩阵锚点 | 输入与动作 | 必须观察到的结果 | 文件 |
|---|---|---|---|
| 门禁与准确投递（M3-NO-HANDOFF、M4、M5-IDEM） | 生成 append / hold / begin / advance / deliver / close / reload 序列，逐步对照独立状态模型 | 错误码与持久状态一致；每次真实 Bridge 提交的 sessionId、commandId、headGeneration 和载荷正确；被门禁拒绝时零提交；意外异常不得当作成功 | `workthread-model-properties.test.ts` |
| 合法多代过程（M1-R3、M4-R3-VOID、M8D-PENDING-REF、M8D-UNCERTAIN-REF） | 每个样本完成多次合法接续，组合手动免播 / 自动播种、投递失败恢复、接续失败与精确 stale 边界、显式处置、重载 | 链只有一个 head；暂存指令投向新 head；恢复指令不得向未完成接续的旧 head 宣告成功；待核对原指令不自动重放，重新提交使用新身份且重复处置不多建命令 | `workthread-lifecycle-properties.test.ts` |
| 在途投递（M4-K20-head、M4-K20-cancel） | 用 Promise 闸门暂停第一条真实 Bridge 提交，期间 hold / close / cancel-next / begin / commit，再释放响应 | 已发请求可能迟到完成，但后续指令不能越过新门禁或继续投旧 head；取消事实不被迟到响应覆写；下次触发只投剩余 pending；无消费证据的迟到接收不能冒充消费完成 | `workthread-delivery-interleavings.test.ts` |
| 事务竞争与处置去重（M3-RACE、M5-IDEM） | 多个合法提交竞争同一 from；同一待核对项并发 reissue；close 与 reissue 的两个提交顺序 | 换头仅一赢家，返回记录与独立磁盘读回一致，无半套链/未决事实；reissue 仅派生一条命令；close 先行拒绝 reissue，reissue 先行则派生 pending 随 close 取消 | `workthread-recovery-properties.test.ts` |
| 恢复与历史裁剪（M3、M8D-UNCERTAIN-REF） | 事务体抛错；真实持久写完成后注入响应丢失；未结项跨多次接续、hold、重载与超额历史裁剪 | 事务体失败整条记录不变；丢响应后重载保留换头/未决/通知，再次提交拒绝且不重复建事实；裁剪实际发生时未结项完整保留，明确结清后原命令可随历史裁剪释放 | `workthread-recovery-properties.test.ts` |
| 证据单向裁决（M8D-ROTATE-REF、M8D-UNCERTAIN-REF） | 构造已知候选与部分可靠引用，混入其他会话、无关事件、相似但不相等的引用；重排、重复、拆分引用和整体平移时间窗 | 只确认同棒可靠引用对应的命令；增加证据只增加已消费集合；等价证据排列和时间平移不改变分类 | `workthread-succession-properties.test.ts` |

**拒绝前置也属于契约。** `commitSessionSuccession` 未 begin 时应报 `handoff_not_started`，且独立读盘确认没有改写记录。原子提交测试夹具必须先建立正式挡板；提交成功后原挡板已清，直接重试先命中 `handoff_not_started`，不保证先返回 `head_mismatch`。若期间已经建立另一笔接续，仍须遵守 head / revision 等守卫。命名回归锚点：`workthread-succession-commit.test.ts`。

**防止空跑与诊断要求。** 生命周期生成器直接构造能推进的过程，断言每个样本完成全部换代，不能用关闭后大量拒绝代替有效探索；关键交错和两个提交方向用显式 examples 保证到达。Bridge 观察点同时验证成功投递和门禁下零投递。性质失败保留 fast-check 输出的 seed、path 与缩减反例；不关闭 shrinking，不以增加超时/重试掩盖失败。

**测试层次与剩余边界。** 生命周期与在途测试执行真实 Core/Store/Bridge，替换 runtime 传输；恢复测试为聚焦事务和裁剪，部分夹具经 Store 播种已投递事实与超额历史，不声称这些夹具本身验证了投递协议。响应丢失是在完整 Store 更新之后抛错，重载是重新创建 Core/Store，不是真实进程强杀、断电或文件写到一半的恢复。并发验证限同一个 Store 的串行锁，不证明跨进程写安全。这些测试不证明 Viewer 接收端去重、claim/ack 与 cancel 的全链路竞争、用户停止的持久取消截点，亦不承诺模型或外部副作用恰好执行一次。记录与 index 摘要之间的崩溃窗口、归档与未决处置的组合不在本组新增覆盖内，需要相应层的独立验证。

复跑入口（从相应仓库根目录执行）：

```bash
# AgentDev：性质与相关状态机回归
npm --prefix packages/core test -- test/workthread
npm --prefix packages/core run typecheck
npm --prefix packages/core run build
# 上述 typecheck 只检查生产源码；修改过的性质测试另作定向类型检查
cd packages/core
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler --strict --skipLibCheck --experimentalDecorators --esModuleInterop test/workthread/workthread-model-properties.test.ts test/workthread/workthread-succession-properties.test.ts test/workthread/workthread-lifecycle-properties.test.ts test/workthread/workthread-delivery-interleavings.test.ts test/workthread/workthread-recovery-properties.test.ts
cd ../..

# AgentDevClaw：消费新 core dist 的装配、路由、生命周期与 CLI 回归
node --test test/thread-control.test.js test/thread-routes-command-fields.test.js test/thread-succession.test.js test/thread-succession-snapshot-evidence.test.js test/thread-state-matrix.test.js test/thread-lifecycle.test.js test/thread-delivery-consumer.test.js test/thread-dispatch-recovery.test.js test/threads-cli.test.js
```

### 已补齐的历史缺口

以下 G 编号保留作历史索引，均由 `test/thread-state-matrix.test.js` 锁定；不再表示当前缺测：

- G1 = M1-RF-F/S 在 Claw 编排层（接续失败后立即重试：begin 覆写成功流转）
- G2 = M4-RF-F / M4-RF-S 在 Claw 投递消费层（失败态挡板：fresh 挡投 / stale 懒清后投旧 head）
- G3 = M6-RF-F（rotation_failed 中归档：挡板清 status 保持）
- G4 = M8D-R-F 端到端（挡板期 dispatch 指令 → 接续完成 → 指令+R3 播种导向新 head，全程不丢不重）
- G5 = M8-RF-F（重启收敛扫描对已失败挡板的再收敛）

### 监视链路验证入口与边界

```bash
npm run build:local-features
node --test test/coder-monitor-matrix-contract.test.js test/coder-monitor-routes.test.js test/frontend-bg-panel.test.js local-features/dist/capability-shell/test/coder-monitor*.test.js local-features/dist/capability-shell/test/coder-shell.test.js
```

扩大验证时同时运行 `test/thread-state-matrix.test.js`、`test/thread-association-chain.test.js`、`test/coder-acp-routes.test.js`、`test/thread-dispatch-recovery.test.js` 及 thread 生命周期、通知队列相关测试。单独运行矩阵锚点检查不算行为验收。

这些测试不调用真实模型，不覆盖真实进程崩溃、网络代理、浏览器 DOM 布局或在线服务重启。线上冒烟仍须确认新线程在首条执行事件之前能够建立监视、任务完成后收到通知且面板落定；隔离测试通过不能替代该项验收。

## 6. 维护约定

1. 新增状态轴取值或事件：先在本文建格（预期行为 + 实现锚点），再写测试，用例名携带格子 ID。
2. 发现行为与矩阵格不符：先判实现 bug 还是矩阵过时——F2 清单内的差异按实现 bug 处理（框架锁定），清单外先对齐语义再动代码。
3. 严禁删除 F2 锁定格的测试；重构状态机（如再迁移 state-kernel）必须保持差分测试等价。
4. 本文记录的行号是语义锚点（找代码用的路标），不是契约；契约是行为描述本身。
5. 接续失败后的运行时处置（何时关闭旧 runtime、未提交的后继如何处置）有一组拟议改造，尚未实施、尚未裁决，见[2026-12-13 收敛记录](../investigations/2026-12-13-transactional-thread-succession.md)。其中任何一项落地前，按第 1 条先在本文建格。作废指令同步宿主输入账本不依赖这组改造，已按 M4-VOID-LEDGER 落地。
