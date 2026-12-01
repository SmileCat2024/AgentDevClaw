# Tickets 索引

## 批次 1：AgentDev 下游暴露面改进（P0）（2026-08-21）

来源：2026-08-21 grill 会话（Round 1，Q1–Q4 全部确认）。
上游调研：AgentDev 框架四条暴露通道（npm 导出 / ViewerWorker API / 通知与事件流 /
debugger MCP）对照 Claw 侧实际消费的缺口检查。

## 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | 范围 | **只做 P0**：类型整理 + 导出补齐，零运行时行为变化。P1（hook 观测通道）、P2（debugger MCP 扩面）暂缓 |
| Q2 | 导出判据 | **"已被公共面引用"才导出**，不按"将来可能有用"。快照类型族（HookInspectorSnapshot / AgentOverviewSnapshot / TodoPlanSnapshot / Notification / API 响应类型）暂缓，等第一个真实 TS 消费者出现 |
| Q3 | 同名冲突修法 | 通知版（types.ts）重命名为 **`AgentRuntimeStateSnapshot`** 并导出；持久化版（session-store.ts）保持 `AgentRuntimeSnapshot` 原名。`UsageInfo` 双定义合并方向由依赖方向锁定：权威定义放 usage.ts，types.ts re-export |
| Q4 | 报告佐证修正 | 承认混淆：Claw 直接改写会话文件 `runtime.usageStats`（session-token-refresh.js）是**数据所有权问题**，类型导出解决不了；本次只解决"读"的类型契约，写越权单独记债（见 004） |

原则性决策已固化为 [ADR-0001](../adr/0001-agentdev-export-surface-governance.md)。

## 本批 tickets

执行顺序：**001 → 002 → 003 线性串行**（001/002 同改 `types.ts` + `index.ts`，
禁止并行；003 核查的是终态导出面，必须在 001/002 之后）。004 为债务记录，
不参与调度。

| 票 | 仓库 | 内容 |
|----|------|------|
| [001](001-agentdev-usage-type-consolidation-and-export.md) | AgentDev | UsageInfo 双定义合并 + usage 类型族导出 |
| [002](002-agentdev-split-runtime-state-snapshot.md) | AgentDev | 通知版 AgentRuntimeSnapshot 拆分重命名并导出 |
| [003](003-agentdev-export-reference-closure-types.md) | AgentDev | 已导出类型的引用闭包核查与补齐（FeatureCheckpoint 等） |
| [004](004-claw-usagestats-session-write-debt.md) | AgentDevClaw | 越权写路径债务记录（不排期，不修复） |

## 术语区分（本次讨论 crystallize）

- **AgentRuntimeStateSnapshot**（新名，原 types.ts 内部 `AgentRuntimeSnapshot`）：
  实时运行时状态，由通知系统驱动，经 `/api/agents/:id/notification` 的 `runtime`
  字段与 overview 合并返回。字段：stage / callActive / charCount / lastOutcome 等。
- **AgentRuntimeSnapshot**（session-store.ts，维持原名）：可序列化持久化快照，
  出现在会话文件 `runtime` 字段与 `AgentSessionSnapshot` 中。字段：
  initialized / callIndex / context / featureStates / usageStats / lastCallOutcome。
- **读契约 vs 写路径**：类型导出只覆盖"下游如何正确读框架数据"；
  "下游能否直接写框架持久化数据"是独立的数据所有权问题，两者不得混同。

## 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| Hook 执行观测进 DebugHub（P1） | 通道形态（环形缓冲大小 / 推送粒度 / 节流）取决于第一个真实消费者；当前唯一需求方 studio runtime 仅 console 打印，形态定了易返工 | 出现需要跨进程消费 hook 调用历史（耗时 / decision）的真实场景 |
| debugger MCP 扩面（P2） | 依赖 P1 数据先到位；当前诊断盲区可由 query_logs 部分覆盖 | P1 落地后 |
| 快照类型族导出 | 零 TS 消费者，导出即公共契约 | 第一个 TS 消费者出现（如 Claw server 层 TS 化、外部 plain agent 开发者需要） |
| `UsageInfo`（types.ts 版）双定义之外的文档漂移（dev-context-index.md 的 EnrichedMessage） | Q1=a 范围外 | 下次更新该文档时顺带修正 |

## 验收与发布注意（全批次通用）

- AgentDev 侧：`npm run build` + 框架测试全绿；导出面冒烟测试（type-level import
  断言，tsc 不会因"漏导出"报错）由 003 统一创建。
- Claw 侧验证：本机 junction（`npm run agentdev:local`）下，在任一 TS 文件
  `import type { ... } from 'agentdev'` 能解析即生效；无需运行时验证。
- 发布：新增导出 + 重命名（零破坏）按 semver 应 bump minor；走现有
  agentdev:local / agentdev:published 机制，package-lock 保持 registry 解析。

---

## 批次 2：Session Continuity 与 WorkThread 框架化（2026-08-21）

来源：2026-08-21 grill 会话（第二轮 Q1–Q6 全部确认）。上游调研：Claw 上下文
接续协议（context-continuity 三模块 + handoff 编排 + seed feature）与
2026-08-20 WorkThread 设计（server/thread-control/ 七模块）的耦合点评估——
结论为数据层与消费层近零耦合可下沉、控制面核心机制通用、宿主接线
（integration/rotation/gateway/路由/前端）为 Claw 产品本体不迁移。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | 变换抽象边界 | **两层**：窄契约 `transform(sourceSnapshot, policy) → SuccessorSeed` 为核心；宽边界编排（successor 创建/接力收口）作为框架可替换默认实现 |
| Q2 | Session 一等公民程度 | **分阶段**：本批只做变换所需契约级消费面（快照契约），列表/分支/归档管理留宿主；对象级上收为远期方向不堵死 |
| Q3 | 摘要变换 LLM 基座 | **进程内注入**：框架提供 `transformContext.llm` 注入点；mirror 子进程降级为 Claw 实现细节（008 切换后删除） |
| Q4 | WorkThread 职责纯度 | **拆开 + 可选看板**：框架 WorkThread = 连续性锚点 + 接续编排状态（rotating/rotation_failed）；执行调度看板（idle/running/waiting_input/failed、executionEvents、resume、mode）为平行可选模块 WorkThreadBoard，永不反写锚点状态 |
| Q5 | WorkThread 创建时机 | **显式 opt-in**：`workThread.start({ sessionRef })` 唯一创建入口，支持认既有会话为 root；Claw coder 自动建线程是宿主策略非框架语义 |
| Q6 | 命名 | 框架概念定名 **WorkThread**；codex exec 契约 `thread.started`（thread=会话）原样保留永不改义；Claw HTTP/CLI 对外名不动 |

原则性决策已固化为 [ADR-0002](../adr/0002-session-continuity-as-transformation.md)。

### 本批 tickets

执行顺序：**005 → (006 ∥ 007) → 008**。006/007 分别依赖 005 契约与
WorkThread 命名，互不依赖可并行；008 是 Claw 侧一次性消费切换，依赖前两者
全量落地。

| 票 | 仓库 | 内容 |
|----|------|------|
| [005](005-agentdev-continuity-contract.md) | AgentDev | Continuity 契约层（Transformation 窄契约 / SuccessorSeed / llm 注入接口） |
| [006](006-agentdev-official-transforms-foundation.md) | AgentDev | 官方变换与基座下沉（trim 引擎 / handoff-seed feature / continuity 协议中性化 / summary 新实现） |
| [007](007-agentdev-workthread-core.md) | AgentDev | WorkThread 核心（锚点+接续编排）+ 可选看板 WorkThreadBoard + 职责拆分 |
| [008](008-claw-consume-framework-continuity.md) | AgentDevClaw | 消费切换与瘦身（import 切换 / 接线保留 / mirror 删除 / CLAUDE.md 更新） |

### 术语区分（本次讨论 crystallize）

- **Session**：第一等单位，可恢复、可审计的对话与状态载体。事件流契约中
  codex 术语 thread 指的也是它（`thread.started` = 会话开始），永不改义。
- **Transformation（变换）**：session → SuccessorSeed 的接续变换，绝对自由的
  框架扩展点。trim / summary / trim&summary 是官方参考实现，不是内建策略。
- **SuccessorSeed**：变换产物，下一个 session 的种子数据（seedMessages +
  featureContinuity + 重要文件/技能元信息），以现行 handoff JSON v1 为蓝本。
- **WorkThread**：框架对「Session + 接续变换」的封装——sessionChain 线性链
  （每条边记录一次变换）、head 承接、交接挡板（pendingSuccession）、指令
  暂存 Inbox。连续性锚点，非调度器、非工单、不含执行状态。
- **WorkThreadBoard（看板）**：平行可选模块——执行状态机、executionEvents
  审计、resume。与 WorkThread 经 id 关联，永不反写锚点状态。

### 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| 组合子机制（`compose(trim, summary)` 通用组合） | trim&summary 现状是官方单实现硬编码混合，无第二个真实组合需求 | 第一个真实自定义组合变换出现 |
| Session 对象级上收（列表/分支/归档进框架） | 变换契约不需要会话管理权；Claw 会话体系约 2000 行迁移工程量大 | 出现第二宿主需要框架级会话管理，或 Claw 主动启动上收 |
| 双基座（进程内 llm + 子进程 mirror 并存） | mirror 的动机全是 Claw 装配问题，非变换本体需要 | 官方 summary 实现验证中发现注入式 llm 无法覆盖的场景（如必须完整 agent 环境的变换） |
| WorkThreadBoard 是否随 008 同期接线 | 看板语义（昨日刚推翻重构）仍在演化，不阻塞核心切换 | 008 执行时按当时 Claw 调度字段现状定 |
| 多宿主进程共用 WorkThread store 的并发定义 | 当前单宿主前提 | 第二宿主出现 |

### 验收与发布注意（全批次通用）

- AgentDev 侧：`npm run build` + 框架测试全绿；本批全部走框架 dist 路径
  （src/core + src/features），**无双路径纪律负担**（不新增 packages/* tgz）。
- Claw 侧验证：本机 junction 下全量 `npm test` + coder 接力端到端 +
  PH 纯会话零影响对照；切换后必须整服重启（框架 dist 变更语义）。
- 发布：新增公共面按 semver bump minor；WorkThread store 数据目录由宿主
  传入（Claw 现行 `~/.agentdev/AgentDevClaw/threads/` 不迁移）。

---

## 批次 3：库结构原子重构（009–012，未开工）

来源：2026-08-21 grill 会话（第二轮 R1–R5 全部确认）。上游调研：agentdev
单包全量捆绑诊断（无 exports 字段 / tsup bundle 全部 / 重依赖全量携带）、
9 对双路径 feature、BasicAgent 反向依赖 4 个 feature、sharp 与
better-sqlite3 的全库唯一引用点、MCP 在 core 的 type-only 耦合、Claw 27 处
import 零深路径。前置认知：批次 2 的 continuity 契约与 WorkThread 正在进
主包——框架的根本差异点不应埋进全量桶。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| 切换方式 | 破坏性切换 | **无伞包、无兼容层、无并存版本**：框架发包 + 15 tgz 重发 + Claw 切换在同一原子批次完成 |
| 包名 | `agentdev` 退役 | npm deprecated 指向新包；新名 `@agentdev/core` / `@agentdev/llm` / `@agentdev/viewer` / `@agentdev/mcp` / `@agentdev/feature-*` |
| core 纪律 | 零重依赖 | 零原生依赖、零重 SDK、零 feature 包反向依赖；LLM 与 MCP 只留契约类型；CI 断言 |
| BasicAgent | 纯基类化 | 内置装配全部移除（SubAgent / MCP / Skill / OpencodeBasic），装配权归还宿主；ExplorerAgent 同步；接受破坏性变更 |
| 原生依赖归位 | 随能力域走 | sharp → visual 包；better-sqlite3 → audit 包（viewer 不背 sqlite） |
| 双路径 | 收敛 packages/* | 9 对全部移出 `src/features`，框架 dist 不再 bundle 生态 feature |
| 版本 | 0.1.0 起步 | 0.x 保留破坏自由；接续协议与 WorkThread 稳定后再 1.0 |
| 时机 | 008 之后 | **即时生效项**：007 WorkThread 落位即按 core 域纪律（`src/core/workthread/`，不 import features/llm/viewer） |

原则性决策已固化为 [ADR-0003](../adr/0003-agentdev-package-split-no-umbrella.md)。

### 本批 tickets

执行顺序：**009 → 010 → 011 → 012**。009（BasicAgent 纯基类化）可与批次 2
并行，不触碰 continuity / WorkThread 文件；010–012 构成原子批次，不对外
发布任何中间态。

| 票 | 仓库 | 内容 |
|----|------|------|
| [009](009-agentdev-basicagent-pure-base.md) | AgentDev | BasicAgent / ExplorerAgent 纯基类化（移除全部内置装配） |
| [010](010-agentdev-package-split-core-llm-viewer-mcp.md) | AgentDev | workspace 化 + core/llm/viewer/mcp 四包拆分 + 双路径收敛 + agentdev 退役 |
| [011](011-ecosystem-peer-switch-tgz-republish.md) | AgentDev → Claw | 15 个生态包 peer 依赖切换 + tgz 重发 + integrity 更新 |
| [012](012-claw-switch-new-packages.md) | AgentDevClaw | Claw 全量切换新包（import / 模板 / junction 脚本 / 文档 / 悬置代码处置） |

### 术语区分（本次讨论 crystallize）

- **伞包（umbrella package）**：只 re-export 子包、不实现功能的门面包，
  用于多包拆分后的迁移兼容。**本批明确 rejected**——它制造永久过渡态与
  双链路，与"链路唯一"原则冲突。_langchain 的 `langchain` 伞包是其生态
  迁移策略，不适用于本产品。_
- **core 纪律**：`@agentdev/core` 的三条不可违反约束——零原生依赖、零重
  SDK、零 feature 包反向依赖。core 是框架差异点（接续协议、WorkThread）
  的宿主，必须可被第三方单独依赖。
- **原子批次**：批次内允许多 PR 分步合入（框架先、Claw 后），但不对外
  发布任何"新旧并存可用"的版本——npm 上不出现伞包过渡版，Claw 不存在
  双依赖窗口。

### 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| DebugHub 协议类与 viewer 的最终切线 | 以 logging 契约实际 require 图为准（010 执行时定） | 010 实施中 |
| 轻量内置 feature 白名单的逐包验证 | 白名单已定（lsp/todo/user-input/skill/subagent/file-history/opencode-basic/output-guard），但每个都需验证零原生零重 SDK | 010 实施中，不达标者移出 |
| 悬置代码处置（下线 vs 迁移） | Claw 内部事务，不属框架分层决策 | 012 执行时 Claw 自行定夺 |
| `@agentdev/core` 1.0 | WorkThread / continuity 仍在快速演化，现在承诺 semver 稳定会频繁 major | 两者稳定后 |

### 验收与发布注意（全批次通用）

- AgentDev 侧：workspace 四包各自独立 install + 测试绿；CI 断言 core 依赖
  清单零原生零重 SDK；`agentdev` npm deprecated 生效。
- Claw 侧：`grep "from 'agentdev'"` 零残留；`npm test` 全绿；PH / qqbot /
  agent-studio 冒烟；junction 预检脚本在新 scope 路径下工作。
- 发布：**一次性原子切换**，无 semver 渐进；本机联动（agentdev:local →
  新包 junction）机制由 012 重写。

---

## 批次 4：coder 运行质量修正（013–015）（2026-08-21）

来源：2026-08-21 coder 会话质量审计（会话 79761-146c84 与 80590-8e766c
双会话证据链）+ thread 配置链路核查。上游调研：debugger MCP 事件流、
线程存储、guard/rotation 接线源码、两侧 grep 事实。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | read 去重短路 | **彻底移除**（013）：正确性优先于 token 优化；三独立样本实测踩坑。readDedupState 双职责只移除去重，先读后写保护保留 |
| Q2 | guard→rotation 判定基准 | **会话归属**（已落地 993dd7f）：事件响应钩子去 agentId 白名单；THREAD_HOST_AGENT_IDS 收窄为环境存在性开关（创建 + 路由闸）。与 007/008 分层对齐：框架管锚点事实，宿主管环境策略与事件编排 |
| Q3 | coder 的 guard 启用 | **装配层强制 enabled:true**（已落地 e0a3f2d）：线程宿主的 guard 是 rotation 唯一触发器，不受全局面板误关闭影响；阈值等参数仍可配置 |
| Q4 | request_summary_compaction 去留 | **B 卸载**（015，2026-08-21 拍板）：coder 上下文管理收敛为 guard→rotation 单一路径；判定用唯一权威集合 THREAD_HOST_AGENT_IDS，PH 等非宿主挂载保持现状 |

### 本批 tickets

执行顺序：**013（加急，007 合入后立即）→ 014（依赖 007 合入）**；
015 独立小票随时可做。013 与 007 改动面不重叠但共享 AgentDev 工作树，
串行执行避免覆盖。

| 票 | 仓库 | 内容 |
|----|------|------|
| [013](013-agentdev-remove-read-dedup-stub.md) | AgentDev | 移除 read 的 file_unchanged 去重短路（加急；写保护保留） |
| [014](014-claw-workthread-alignment-patch.md) | AgentDevClaw | 007 落地后：判定语义与随迁测试对齐补丁 |
| [015](015-claw-coder-context-discipline.md) | AgentDevClaw | request_summary_compaction 去留与 system.md 上下文纪律 |

### 术语区分（本次讨论 crystallize）

- **线程环境判定 vs 环境存在性开关**：前者是事件响应事实——"该会话是否
  为某活跃线程的 head"（findThreadByHeadSession，993dd7f 起为事件钩子唯一
  基准）；后者是宿主策略——"哪些工作空间的新会话自动建立线程"
  （THREAD_HOST_AGENT_IDS，仅 onSessionCreated 与 input-gateway 消费）。
  框架 WorkThread（007）只拥有前者的事实查询，不拥有后者的策略。

### 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| turn cancel 后的自动恢复（8e766c 靠人工"继续"救活） | 恢复机制本身验证良好；自动重发涉及误中断场景边界，未收敛 | 再次发生无人值守下的意外中断，或调度层提出明确需求 |
| skill 双轨制（指令内联 vs SKILL 规范权威漂移） | 属工作流治理，涉及 grill 派发模板改动，需单独一轮收敛 | 下一批 grill 会话 |
| DEBUG 日志残留（hasActiveAgents / hasPendingMessages） | 小清理，不值得独立票 | 顺带任意一张触线票处理 |

### 验收与发布注意（全批次通用）

- 013/014 触框架 dist 的须整服重启验证；015 只需重启 coder runtime。
- 013 验收含行为冒烟：二次 read 全量返回 + 先读后写保护双方向不回退。

---

## 批次 5：工作群临时屏蔽（016）（2026-08-21）

来源：2026-08-21 grill 会话（第一轮 Q1–Q4 一次收敛）。事实调研：
HIDDEN_PREBUILT_AGENT_IDS 现成机制（悬置空间同款）、metadata `enabled`
字段语义边界（只影响身份注册不影响列表可见性）、前端空分组自动隐藏。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | 屏蔽手段 | **仅 `HIDDEN_PREBUILT_AGENT_IDS` 加 `work-group`**（服务端 1 行）；不用 metadata `enabled:false`（身份禁用语义，超出"隐藏曝光"意图，且恢复要记两处） |
| Q2 | runtime 与数据 | 群聊数据保留不动；执行时先停运行中的 work-group runtime（避免幽灵进程） |
| Q3 | 首页 Dashboard 入口 | **保持现状不处理**（用户拍板"其他地方首页啥的都不管"，死入口可接受） |
| Q4 | 恢复机制 | 常量硬编码即可，不加配置开关；恢复 = 删 1 行 + 整服重启 |

### 本批 tickets

| 票 | 仓库 | 内容 |
|----|------|------|
| [016](016-claw-hide-work-group-workspace.md) | AgentDevClaw | HIDDEN_PREBUILT_AGENT_IDS 加入 work-group（左侧列表条目 + 分类分组隐藏，前端零改动） |

### 验收与发布注意

- 修改属 server 侧常量，须**整服重启**生效（重启单个 agent 无效）。
- 测试断言同步固化（shared-modules.test.js）。
- 已知连带效果：IM 可路由目标中 work-group"管理员会话"同步消失，执行前
  确认无绑定该目标的 IM 线路。

---

## 批次 6：coder 工作空间 ACP v1 对外接入（017–020）（2026-08-21）

来源：2026-08-21 grill 会话（Q1–Q27 全部确认）。上游调研：ACP 规范与
TypeScript SDK（`D:\GithubDownload\agent-client-protocol` /
`typescript-sdk`）、官方 Codex 适配 `D:\GithubDownload\codex-acp` 三层结构、
Claw thread 事件链路 / ViewerWorker interrupt 协议 / WorkThreadBoard 裁剪
行为源码核查。完整设计见
[coder-acp-adapter-design.md](../plans/coder-acp-adapter-design.md)。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| 范围 | 协议版本与传输 | **ACP v1 稳定版 + 仅 stdio**，仅 client→agent 方向；v2 / HTTP / WS 不做 |
| Q1 | 承载形态 | **独立 adapter 进程 + 本机 HTTP 复用 Claw server**；不混入 server.js、不直接实例化 CoderAgent、不走 ViewerWorker API |
| Q2/Q7 | 会话映射 | 每次 `session/new` 新建 coder session + thread；ACP session ID 独立管理，thread ID 不外泄为协议标识 |
| Q3 | 前置条件 | Claw server 必须已运行；未运行返回明确 ACP error（-32000），不自动拉起 |
| Q5 | 方法集 | 仅 initialize / session/new / session/prompt / session/cancel；load / resume / close / 权限 / MCP / modes 全部拒绝 |
| Q9 | 并发 | 一 session 一 active prompt，并发返回 SESSION_BUSY；不做 steering |
| Q21 | session 创建响应 | server 新增**原子编排路由**直接返回 { clawSessionId, threadId, viewerAgentId }，不做 headSessionId 反查 |
| Q26 | 事件游标缺陷 | **框架权威修复**（board 绝对游标，017）；server 侧补偿层 rejected |
| Q27 | prompt 归因 | 基线排除 + 首个终态事件判定；UI 并发输入误归因文档化接受；command-id 透传列为后续框架改进 |
| 事件粒度 | 流式 | 接受整段消息粒度（`agent_message_chunk` 承载完整消息），不伪 token 流 |

架构原则性决策已固化为 [ADR-0004](../adr/0004-acp-adapter-external-stdio-process.md)。

### 本批 tickets

执行顺序：**017 ∥ 018 → 019 → (020 ∥ 021)**。017（框架）与 018（server 路由）互不
依赖可并行；019 联调依赖两者合入（017 是事件正确性硬前置）；020 文档收尾与
021 adapter 诊断能力可并行。

| 票 | 仓库 | 内容 |
|----|------|------|
| [017](017-agentdev-workthread-board-monotonic-cursor.md) | AgentDev | WorkThreadBoard 单调游标（baseOffset + 绝对 cursor + 持久化 + clamp 兼容） |
| [018](018-claw-acp-server-routes.md) | AgentDevClaw | ACP 支撑路由（原子创建 + 回滚阶梯 + 精确中断 + events 附加字段） |
| [019](019-claw-coder-acp-adapter.md) | AgentDevClaw | ACP stdio adapter 本体（五模块 + 方法集 + 事件映射 + 双层取消 + 测试） |
| [020](020-claw-acp-cli-and-docs.md) | AgentDevClaw | `claw acp coder` CLI + agents/README 与 CLAUDE.md 文档 |
| [021](021-claw-acp-adapter-observability.md) | AgentDevClaw | ACP adapter 结构化 trace、脱敏内容调试与第三方黑盒 client 排障 |

### 术语区分（本次讨论 crystallize）

- **ACP Session vs Claw Session vs WorkThread**：ACP session 是 client 视角
  的协议会话（adapter 内存对象，ID 独立生成）；Claw session 是持久化的工作
  空间会话；WorkThread 是连续性锚点。三者一对一映射但 ID 域互不通用，
  thread ID 永不外泄为协议标识。
- **ACP Adapter vs coder runtime**：adapter 是协议端点进程（零框架依赖、
  零 Agent 实例化）；runtime 是唯一执行体（CallArbiter → CoderAgent）。
  adapter 崩溃不影响 runtime，反之亦然。
- **协议取消 vs 运行时中断**：前者是 `session/cancel` 通知与
  `$/cancel_request`（ctx.signal）汇入的 adapter 状态机；后者是
  ViewerWorker `interrupt-agent`（clearQueue）→ CallArbiter 的 runtime 链
  路。一次协议取消触发恰好一次运行时中断，两者不混同。
- **基线排除（baseline exclusion）**：prompt 归因判定术语——投递前记录
  { cursor, knownEventIds, maxTurn }，只认「命令接受后出现且不在基线中」的
  事件。
- **绝对游标 vs 数组游标**：前者 = baseOffset + 数组长度（跨裁剪单调，
  017 语义）；后者 = 裁剪后数组长度（现状缺陷，跨裁剪会丢事件）。

### 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| session/load / resume / close | Claw 会话持久化与 ACP resume 语义无直接等价物，需独立设计 | 第一个需要恢复/显式关闭 ACP 会话的真实 client 需求 |
| requestPermission | coder 工具审批语义未定型 | 工具交互权限模型定稿 |
| MCP 配置（非空 mcpServers） | 会话级 MCP 与 Claw 全局 MCP 配置的映射未设计 | 映射设计收敛 |
| token 级流式 | runtime 在 callFinished 批量写 item 事件，无实时发射点 | 框架级事件桥（实时 item.* 发射）落地 |
| prompt 精确归因（command-id 透传） | 需改框架 mailbox → user-turn → 事件映射三层 | v1 出现误归因实例，或框架透传改造排期 |
| image / embeddedContext / additionalDirectories 输入 | coder 无对应输入路径 | coder 对应能力出现 |
| steering（prompt 注入进行中 turn） | 当前无 steering 协议设计 | 出现真实需求并单独收敛语义 |

### 验收与发布注意（全批次通用）

- 017 框架 dist 变更、018 server 路由变更 → **整服重启**验证；019/020 的
  adapter 与 CLI 改动只需新起子进程。
- adapter 纪律机械可验：进程内无 `@agentdev/` import；stdout 每行可
  JSON.parse（wire 测试断言）。
- 全部测试不依赖真实模型；Claw HTTP 以本地 mock 替身。
- `@agentclientprotocol/sdk` 从 registry 锁精确版本；升级视为协议面变更，
  重跑 wire 测试。

---

## 批次 7：工具终止语义与执行中可见性（023–025）（2026-08-23）

来源：2026-08-23 grill 会话（Q1–Q11 全部确认）。上游调研：Claude Code
（`D:\GithubDownload\claude-code-source-code`）、opencode（`D:\GithubDownload\opencode`）、
codex（`D:\GithubDownload\codex`）三家的超时/中断/输出处理对照，及 VS Code 终端架构
（xterm.js + node-pty）问询。范围：前两层（Layer 1 终止语义 + Layer 2 执行中可见性）；
PTY 持久终端（Layer 3）明确不在本批。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | 超时归属 | **框架统一契约**：Tool 声明 `timeout: { defaultMs, maxMs, fromArg? }`，executor 统一计时，超时经合并 AbortSignal 通知工具；shell-feature 删内部 race。未声明工具行为不变 |
| Q2 | 结果表达 | `ToolExecResult` 增加可选 `interrupted: { reason: 'timeout' \| 'user' }`，`success: true`；序列化与 session-events 双透传 |
| Q3 | settle/drain | **1s**（用户拍板，自 codex 2s 收紧）；超窗降级为现状路径 |
| Q4 | 元数据标注 | `<shell_metadata>` 末尾块，仅终止态出现（正常完成保持干净输出）；reason 区分 timeout（可重试）/ user（勿重试） |
| Q5 | 进度通道 | 复用 notification 系统（`tool.progress`，category `state`）；session-events **不加**中途事件 |
| Q6 | 前端呈现 | bash.render call 态扩展：`(已运行 Ns · 超时 Xm)` + 尾部 5 行限高直接可见；完成态不保留 tail |
| Q7 | powershell | 同步改，bash/powershell 抽共享核心（render 模板本就共用） |
| Q8 | 配置面板 | `defaultTimeoutMs`/`maxTimeoutMs` 进 feature-setup manifest，默认 120s / 上限 600s |
| Q9 | 打断响应性 | 接受最多 1s 延迟换输出保留；user 终止后 react-loop 仍退出（timeout 不退出，模型自行决策） |
| Q10 | 前端拉取 | `/notification` 纳入主 poll（1s）；`startedAt` 本地走秒插值 |
| Q11 | 实施切分 | **分两批连续交付**：Layer 1（023+024）验证稳定后 Layer 2（025） |

原则性决策已固化为 [ADR-0005](../adr/0005-tool-termination-as-result.md)。

### 本批 tickets

执行顺序：**023 → 024 → 025** 严格串行（协议 → 声明方消费 → 呈现）。

| 票 | 仓库 | 内容 |
|----|------|------|
| [023](023-agentdev-tool-termination-protocol.md) | AgentDev | 框架终止协议：超时契约 + signal 合并 + settle 窗口 + `interrupted` 字段 + `tool.progress` schema |
| [024](024-agentdev-shell-termination-and-metadata.md) | AgentDev | shell-feature 终止收集 + `<shell_metadata>` + 共享核心 + manifest 配置（Layer 1） |
| [025](025-claw-tool-progress-ui.md) | AgentDev → AgentDevClaw | 进度发射 + 卡片呈现 + 主 poll 接线 + 配置面板验证（Layer 2） |

### 术语区分（本次讨论 crystallize）

见根目录 [CONTEXT.md](../../CONTEXT.md)：**工具终止**（reason: timeout / user，
不称"中断"）、**部分输出**、**settle 窗口**、**进度信号**（不进上下文）、
**超时契约**。

### 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| 超时转后台任务（Claude Code 路线） | 依赖整套后台任务管理；本批先把"终止即结果"做对 | Layer 3 PTY 落地后，或出现"长任务不想被杀"的真实需求 |
| PTY 持久终端（Layer 3：人机协同交替输入） | 独立大件；架构已定（opencode 范本 = xterm.js + node-pty + WebSocket + ring buffer replay，VS Code 同构），PTY 会话建议独立子进程持有 | 本批验收后单独立批 |
| session-events 中途 progress 事件 | 不节流审计流加 tail 会让无头 jsonl 爆炸；终态 `interrupted` 已覆盖审计 | 无头 CLI 出现实时输出的真实消费者 |
| 子代理 / dispatch 场景进度可见 | 现状亦不可见，无回归；审计由 `interrupted` 字段覆盖 | 前端出现查看子代理执行的界面需求 |
| 其他工具（read/grep/lsp…）声明超时与进度 | 框架契约就绪后按需声明，零框架改动 | 各工具出现真实长任务场景 |

### 验收与发布注意（全批次通用）

- 023 触框架 core dist、024/025 触 shell-feature dist 与前端静态文件 →
  全部需**整服重启**验证；建议每票合入后重启冒烟，023+024 为 Layer 1 验收单元
  （三态场景：正常完成 / 超时 / 用户打断）。
- AgentDev 侧 `npm run build`（单包提速可 `cd packages/<name> && npm run build`）；
  Claw 侧 `npm test` 全绿 + 编程小助手手工冒烟。
- 本批零新依赖、零 Claw server 路由变更（复用现有 `/notification` 端点）。

---

## 批次 8：本地显式资源寻址协议标准化（026–032）（2026-08-22）

来源：2026-08-22 grill-with-docs 会话。背景是 current agent 语义已从 AgentDev
框架服务端、ViewerWorker、DebugHub IPC 和 debugger MCP 中彻底移除；本批只把 Claw
现有本地协议整理为显式资源寻址和可关联错误契约，为未来能力扩展提供稳定本地基线。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | 本批范围 | **只做本地协议标准化**；不实现 SSH、隧道、远程 Catalog、跨主机路由、中继、WebSocket 或远程专用服务 |
| Q2 | 执行归属 | 现有本地 Agent 继续由本地 Claw/ViewerWorker 执行；本批不改变执行链 |
| Q3 | 身份边界 | `agentId`、`sessionId`、`runtimeId`、`parentId` 与页面焦点分离；缺少目标不静默 fallback |
| Q4 | 操作边界 | Runtime-scoped 与 Host-scoped 操作分开记录和校验，不用页面焦点推断 Host 目标 |
| Q5 | 交付方式 | 每张票可独立测试、逐步提交；本地旧链路保持兼容 |
| Q6 | 远期传输 | 未来传输层只能作为目标解析后的实现细节，不反向污染业务 Feature |

原则性决策已固化为 [ADR-0006](../adr/0006-local-explicit-resource-targeting-first.md)。

### 本批 tickets

执行顺序：**026 → (027 ∥ 028) → 029 → 030 → 031 → 032**。026 是身份术语前置；027
是纯前端重命名，可与 028 并行；029 依赖身份模型与本地目标解析器；030 在寻址审计后整理
Runtime/Host 边界；031 统一关联元数据和错误契约；032 做最终本地回归矩阵。

| 票 | 仓库 | 内容 |
|----|------|------|
| [026](026-claw-resource-identity-contract.md) | AgentDevClaw | Agent / Session / Runtime 本地资源身份契约 |
| [027](027-claw-rename-focus-state.md) | AgentDevClaw | 页面焦点状态重命名为 `focusedAgentId` |
| [028](028-claw-local-request-target-resolver.md) | AgentDevClaw | 本地请求目标解析器与代表性调用点接入 |
| [029](029-claw-explicit-runtime-addressing-audit.md) | AgentDevClaw + AgentDev | Runtime 接口显式寻址审计与隐式 fallback 清理 |
| [030](030-claw-runtime-host-operation-boundaries.md) | AgentDevClaw | Runtime 操作与宿主操作边界整理 |
| [031](031-claw-operation-metadata-and-error-contract.md) | AgentDevClaw + AgentDev | 操作关联元数据与本地失败错误契约 |
| [032](032-claw-local-protocol-regression-matrix.md) | AgentDevClaw + AgentDev | 本地显式寻址协议回归矩阵 |

### 术语区分

见根目录 [CONTEXT.md](../../CONTEXT.md)：逻辑 Agent、工作会话、运行时实例、页面焦点、
Runtime-scoped 操作、Host-scoped 操作、显式资源寻址、操作关联元数据和结果未知。

### 明确暂缓项

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| SSH / 隧道 / 连接配置 | Phase 0 严格不包含传输实现 | 批次 8 全票完成且本地回归矩阵全绿 |
| 远程 Agent Catalog | 需要先有经过本地验证的目标模型 | 批次 8 完成后单独发起新批次 |
| 业务状态镜像 / snapshot relay | 本批不引入跨执行端状态副本 | 出现明确的实时同步需求并单独完成设计 |
| 自动重试 / 离线队列 | 写操作结果未知与幂等语义尚未在本地闭环验证 | 031 完成后基于真实需求另行收敛 |

### 验收与发布注意

- 本批所有测试均为本地测试，不连接互联网、不启动 SSH、不依赖远程服务器。
- 026–031 的每张票都必须保持本地成功路径兼容；032 作为最终回归验收。
- AgentDev 框架 dist 触点变更后按现有规则构建并整服重启；不得在本批引入新的远程运行时。

---

## 批次 9：远程访问 Phase 3 —— 远程会话历史与工作流（R1-09 / R2-01 / R2-02）（2026-08-30）

来源：2026-08-30 grill-with-docs 会话（Round 1 Q1–Q8 全部批准，含一次基于 Phase 2 现状的 Q3 推翻重立）。
上游调研：session.js 21 个 protoclaw 路由盘点（Phase 3 端点 100% 在 protoclaw 域，ADR-0011 套路直接适用）、
checkpoint/rollback 确认为 runtime continuation 机制（经 input 链路，Phase 2 已覆盖）、
Phase 2 已落地的 remote-forward 共享 helper 与 6 端点接入模式、
前端 15 个会话端点消费模块清单。票目录：[remote-access/](remote-access/)。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | R1-09 与 Phase 3 顺序 | **先完整施工 R1-09**（其施工项 A 的 `focusedAgentId` host 级收敛是 Phase 3 会话端点寻址的硬前置） |
| Q2 | 切片 | **R2-01 = 读 + activate + 管理操作**（发现→打开→管理闭环）；**R2-02 = branch / trim / compact / summary**（重操作独立验证） |
| Q3 | 转发模式 | **照 Phase 2 现状：逐路由薄分支（8-12 行）+ remote-forward 共享 helper**；族级中间件 rejected（21 路由 body/query 重写规则异质，规则表不赢显式性） |
| Q4 | 历史会话呈现 | **同一 workspace surface 会话列表混合排序**，无来源分区无徽标；侧栏保持纯运行时（ADR-0010 延伸） |
| Q5 | activate 语义 | **与本地一致直接激活**，无远程确认层；副作用由 ADR-0011 三分类失败契约兜底 |
| Q6 | 危险操作矩阵 | **R2-01 全部开放**（delete/archive/改名/todo），delete 复用既有二次确认 UI |
| Q7 | /api/logs（远程 403） | **推迟 Phase 4**（ViewerWorker 域传输路径与主线不同，Phase 3 验收不依赖） |
| Q8 | 列表规模 | **照本地全量 index 模型**，分页暂缓 |

原则性决策已固化为 [ADR-0012](../adr/0012-remote-session-history-unified-presentation.md)（统一呈现与激活语义）。

### 本批 tickets

执行顺序：**R1-09 → R2-01 → R2-02** 严格串行（R1-09 施工项 A 是 R2-01 寻址前置；R2-01 定型模式与幂等闸是 R2-02 前置）。

| 票 | 内容 | 状态 |
|----|------|------|
| [R1-09](remote-access/R1-09-header-info-convergence.md) | 远程会话顶部信息收敛（sessionMeta 权威模型 + focusedAgentId host 级收敛） | 已合入（A–E: 87cf825 等；F 项测试 cb80eb1）；双机冒烟待执行 |
| [R2-01](remote-access/R2-01-session-history-open-manage.md) | 远程会话历史：发现、打开与管理（十端点转发 + 幂等闸补齐 + 前端列表统一） | 已合入（36ad806，实际 12 端点含 create 补齐）；跟进：M2 无 runtime 时历史不可见 / M3 前端搜索未接远程 |
| [R2-02](remote-access/R2-02-session-write-workflows.md) | 远程会话写工作流：分支与上下文精简（六端点转发 + checkpoint 验收） | 已合入（e0933a3）；审核 M1 文案回归已修（0b51489） |

2026-08-30 施工与独立审核记录：三票经 worktree 并行/串行施工合入（cb80eb1 / 36ad806 / 40f896d / e0933a3），
独立审核判定"有条件收口"，M1 已修复（0b51489）；M2（无运行中 runtime 时远程历史不可见，设计层缺口）、
M3（前端搜索未接远程转发，服务端已就绪）记跟进票；双机冒烟待人工执行后回填。

### 术语区分

见根目录 [CONTEXT.md](../../CONTEXT.md)：**会话激活（session activation）**——本批新固化；
与既有"运行时实例""工作会话""只读远程视图"的关系以该文件为准。

### 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| /api/logs 远程日志 | ViewerWorker/DebugHub 域，需独立传输路径设计；运维域归 Phase 4 | Phase 4 立项 |
| 会话列表分页 | 两端同产品形态同量级，链路一致优先 | 单目录数百会话、真实体感卡顿 |
| 远程激活确认层 | 违背本地/远程一致原则 | 接入稀缺共享主机，按连接级 capability 加确认 |
| capability 域 slash 命令远程矩阵 | 独立票，不阻塞会话主线 | R2-02 后按需立项 |
| session-controls-panel 模型轮换远程回源 | 遗留观察项（不在五端点清单） | 实测暴露问题时随 R2 线处理 |
| 远程语音模型配置 | 语音 ASR 已定本地链路语义 | 出现"远程会话用远程语音模型"真实需求 |
| 远程独有工作空间全虚拟合成 | 同代码库部署下无真实场景 | 异构部署需求真实出现 |

### 验收与发布注意（全批次通用）

- 三票均为 Claw 侧改动（server 路由 + 前端静态文件）→ **整服重启**验证。
- 服务端转发测试照 `test/remote-write.test.js` harness；前端 vm 沙箱测试照 `frontend-core-helpers.test.js` 模式（overrides 经 `ctx.run` 赋值）。
- 双机冒烟是各票验收的一部分（本地双实例可替代）；mock 测试不能替代物理链路验收。
- 远程端必须运行同等代码版本（R2-01 之后 = 两端都含 Phase 2 + 对应票改动），版本漂移走既有握手告警。

## 批次 10：Capability-Scoped Shell（033–034）（2026-08-31）

来源：2026-08-31 grill 会话（设计树两轮全部确认）。上游调研：Capability-Scoped
Shell 技术选型（sh-syntax AST 残缺弃用、bwrap 移出 v1、execa 不引入）与
coder 子代理散装 bash 调度的收编需求。定位裁决：**非沙箱**——无环境隔离，
边界 = 解析验收 + 动词白名单 + 参数校验的确定性拒绝；claw CLI 为对外契约
原样保留，内部 agent 调度走内部链路。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| Q1 | v1 范围 | 基座 + coder_shell；github_shell 属 v2 |
| Q2 | 工具形态 | 每 shell 一个 bash 形态工具，保留 pipeline 表达；动词发现靠拒绝报文 |
| Q3 | 挂载 | 仅 main 身份；coder 不自派工单 |
| Q4 | 策略存放 | TS 声明式常量 + manifest 启停覆盖；变更走代码 + 测试 |
| Q5 | 读写分级 | 全放行 + 分级标注 + 全量审计；确认闸 manifest 开关默认关 |
| Q6 | 阻塞语义 | 阻塞 = adapter 实现语义；CLI 时间 flag 阉割；超时归框架 Tool.timeout |
| Q7 | 动词表 | create/send/watch/list/show/archive/unarchive/deliver；advance/resume 不入表 |
| Q8 | 技能处置 | 重写 workspace-coder-dispatch 内部示例，纪律不变量保留 |
| Q9 | bash 旁路 | 不拦截；收口靠技能不再喂旧链路，不打运行时补丁 |
| Q10 | 审计深度 | v1 落统一日志契约（capability 命名空间），Web UI v2，字段按可呈现设计 |
| Q11 | 验收线 | main 经 coder_shell 走完真实调度循环；CLI 对外回归不受影响 |

### 本批 tickets

执行顺序：**033 → 034 线性串行**（034 挂载 033 基座，033 未合入 034 不得开工）；
035 为 034 的事故驱动跟进票（真实派发暴露的会话断层与 glob 误伤）。

| 票 | 仓库 | 内容 |
|----|------|------|
| [033](033-claw-capability-shell-foundation.md) | AgentDevClaw | capability-shell 基座：管线四道检查点 + 领域策略声明类型 |
| [034](034-claw-coder-shell-verbs-and-skill.md) | AgentDevClaw | coder_shell 动词表 + threads adapter + 调度技能重写 |
| [035](035-coder-shell-session-verb-and-quoted-glob.md) | AgentDevClaw | new-session 动词（补会话创建断层）+ create 会话预校验 + 引号内 glob 放行 |

### 明确暂缓项（决策树已关闭的分支及重开条件）

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| bwrap 受限执行段 | 定位裁决：非沙箱，边界靠管线；第二领域 shell（github_shell）真实引入 jq/grep 时再评估 | github_shell 立项 |
| sh-syntax 完整 AST | 实测其 JS AST 残缺（仅位置信息）；fork Go 映射层需维护 Go 工具链 | 需要命令改写/自动补全等完整 AST 场景 |
| Web UI 判定明细呈现 | v1 落结构化事件即可，UI 呈现有前端管线成本 | v2 随 github_shell 立项 |
| 变更动词确认闸默认开 | 无人值守派发流程被打断，验收环节已有人盯 | 误派发真实发生 |
| OpenTelemetry | 统一日志契约 + DebugHub 已覆盖 v1 审计需求 | 跨进程链路分析真实需求出现 |
| advance/resume 动词 | 高风险低频，rotation_failed 人工介入符合技能故障表 | 内部链路稳定运行后按需评估 |

### 验收与发布注意（全批次通用）

- 两票均为 Claw 侧改动（local-features + 预制 agent 装配 + 技能文档）。
- 033/034 测试进 local-features 体系（node:test + assert/strict，纯函数管线 +
  动词判定用例锁死）；改 local-features/dist 后重启对应 agent 即生效。
- 端到端验收需整服重启后真实调度循环（034 验收标准）。

---

## 批次 11：输入区 Composer 常驻化（036）（2026-09-01）

来源：输入区现状调查（19 处重建触发点、四层对抗性补丁、双模板重复）
+ 行为契约反推。行为契约文档 [input-area-behavioral-contract.md](../protocols/input-area-behavioral-contract.md)
为唯一验收基线。

### 本批 tickets

| 票 | 仓库 | 内容 |
|----|------|------|
| [036](036-claw-input-composer-persistent-dom.md) | AgentDevClaw | Composer 常驻 DOM（同会话模式翻转不重建）+ 双模板合一 + 草稿缓存迁移出 voice-input + 失效 hack 清理 |
| [037](037-claw-input-trigger-convergence.md) | AgentDevClaw | 触发权收敛：19 处手动调用点 → 单一状态驱动渲染，行为契约 §8 映射不变 |

执行顺序：036 → 037（037 依赖 036 合入后的常驻 composer 与幂等渲染基础）。

### 明确暂缓项

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| 19 处 renderInputRequests 调用点收敛 | 036 保持外部 API 不变，收敛是独立重构 | 036/037 合入且浏览器冒烟通过 |
| choice 卡 / 回退对话框重写 | 内部实现未受重建模型伤害 | 036 合入后冒烟暴露问题 |
| meta bar（计时胶囊/压力 chip）迁出 persistent-input | 展示域耦合，行为无痛点 | composer 常驻化稳定后 |

### 验收与发布注意

- 改动全在 public/src 静态文件 → 整服重启生效。
- vm 沙箱测试照既有 frontend-* 模式；浏览器手工冒烟在合入后执行。

---

## 批次 12：OS 通知投递面与 memo 定时提醒（038–039）（2026-10-17）

来源：2026-10-17 grill 会话（通知理解两轮校准 + 定时器归属裁决 + 产品切片收口）。
原则性决策已固化为 [ADR-0030](../adr/0030-os-notification-delivery-and-app-adoption.md)。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| 定时器归属 | 业务在 feature | **模型 A（APP 自治）**：提醒业务（循环规则、文案、完成态）住 memo feature，自持持久定时器；OS 不建定时器服务，只担保通知投递与权限 |
| 到点投递 | LLM 在环位置 | 登记时 agent 打标 `direct \| agent`：direct 到点直弹登记文案零 LLM 成本；agent 到点唤醒活动线程生成后弹。走不走 LLM 是每次登记的 APP 决策，不是架构固定 |
| 提醒归属 | APP 级资产 | 提醒对线程零绑定，投递时解析 APP 当前唯一活动线程（activeThreadId）；换代后打到新线程，提醒生死只由用户显式操作决定 |
| 常驻深度 | IM 同款上限 | boot 自启 + 过期即发补偿；crash respawn 挂账为进程治理独立立项（全仓库无先例，不随本批新建） |
| 权限粒度 | 按类型加项 | `notifications.finish / reminder / input` 布尔项族进 PERMISSION_ITEMS；三层判定链（覆盖 > metadata permissionDefaults > false）；编程小助手 finish 默认开、coder 默认关（升级期收紧，发布说明告知） |
| 完成语义 | call.finish | 每轮结束即完成，与线程归档等看板域事实无关 |
| 设置承接 | editingSurface 首落地 | 智能编码空间设置面板新增"通知"页签集中配置自身与 coder；全局工作空间面板通知项只读审计；APP 设置页由各 APP 声明渲染 |

### 本批 tickets

执行顺序：**038 → 039 严格串行**（039 依赖 038 的投递端点与权限闸；038 的完成通知迁移即通道验收用例）。

| 票 | 仓库 | 内容 |
|----|------|------|
| [038](038-claw-notification-foundation.md) | AgentDevClaw | 通知基座：权限项族 + 统一投递出口（SSE app-notification 帧 + 主动投递端点）+ 完成/choice 通知迁移 + 设置承接面（已合入；server 重启后待冒烟） |
| [039](039-claw-memo-reminders.md) | AgentDevClaw | memo 定时提醒：scheduled-trigger 机制件 + memo-reminders feature（APP 资产 + activeThreadId 投递解析 + 悬空降级）+ 装配与 boot 自启 + 首页提醒列表（已合入；整服重启后待冒烟） |

### 明确暂缓项

| 项 | 暂缓理由 | 重开条件 |
|----|---------|---------|
| crash respawn / 进程监督 | 全仓库无先例的新机制，唯一消费者是产品姿态而非功能（提醒刚性由 server 出口 + 过期补偿担保） | coder 长任务等场景立项进程治理课题 |
| qqbot on-boot 迁移到通用自启机制 | 避免本批范围膨胀 | 通用机制第二次消费者出现 |
| IM 渠道推送路由 | 通道形态未定，数据面留扩展缝 | memo 提醒稳定后按需立项 |
| 通知中心 / 全局历史 / 离线补投 | ADR-0030 不做清单钉死 | 真实需求出现（在线投递语义是显式接受） |
| snooze / 首页登记表单 | MVP 管理面收窄到对话内 + 列表 | 用户反馈诉求 |
| scheduled-trigger 上提 AgentDev 框架 | 无跨仓库消费者（分层判据 ADR-0028） | 框架级契约诉求出现 |

### 验收与发布注意

- 038 全部 + 039 的 server / 前端改动 → **整服重启**验证；039 的 local-features 改动重启 memo runtime 生效。
- 发布说明必须告知：coder 完成通知默认收紧为关（用户可在设置 → 通知改回）。
- 手工冒烟清单（调度方补验）：设置面板"通知"页签与开关读写；编程小助手完成弹 / coder 默认不弹；memo 对话登记提醒 → direct 到点弹、agent 到点唤醒、首页列表完成/删除、boot 后过期补发。

---

## 批次 13：编程小助手目录对话与项目对话并存（041–047）（2026-10-22）

状态：已完成（041–047 全部实施并验收归档；047 验收记录见 [工单](047-ph-project-coexistence-acceptance.md)）。040 已用于工作空间内 Agent 与欢迎页，不属于本批。
共同契约与完整范围见 [目录对话与项目对话并存](2026-10-22-ph-project-coexistence.md)；领域术语见 [CONTEXT.md](../../CONTEXT.md)。

### 已确认决策

- 现有目录对话长期支持，新增独立项目；归属互斥，不是升级迁移。不批量改写历史、目录配置或调度引用。
- 同目录可以有目录对话与多个项目，各自组织对话、各自配置，但共享工作文件。项目配置不继承目录层。
- 目录与项目双选择器：目录可二级展开，右侧选择默认目录对话或同目录项目。新建项目默认当前目录，也可显式选择其他目录或 Claw 分配的专属工作目录。支持同目录空闲会话在默认集合与项目间、项目间单条或批量转移，后续配置跟随目标归属。
- ACP、CLI、桌面右键、调度、群聊继续现有边界，本期不增加项目对接。不因同路径有项目改变旧目录入口。
- 项目内创建、保存、恢复、分支及精简必须完整传递归属；共享进程按 Session 实例解析配置，不强制拆进程或关闭 shared-global 的项目配置。
- 项目改名不改身份；改绑后已有对话后续运行使用新目录，不搬工作文件；归档与永久删除分离，外部目录始终保留。

### 本批 tickets

| 票 | 交付 | 前置 |
|---|---|---|
| [041](041-ph-project-store-and-api.md) | 独立项目存储、基本 API 与托管目录分配 | 无 |
| [042](042-ph-project-session-lifecycle.md) | 项目 Session 归属、派生与运行时身份传递 | 041 |
| [043](043-ph-project-feature-config.md) | 项目 Feature 配置读写与同进程实例隔离 | 042 |
| [044](044-ph-project-projection-and-directory-isolation.md) | 列表/搜索/child 投影、旧目录集合操作隔离 | 043 |
| [045](045-ph-project-selector-and-chat-ui.md) | 分组选择器、项目对话与配置 UI | 044 |
| [046](046-ph-project-rebind-and-retirement.md) | 改绑实例失效、归档/恢复与明确删除 | 045 |
| [047](047-ph-project-coexistence-acceptance.md) | 双路径端到端回归及发布文档 | 046 |

执行顺序：**041 → 042 → 043 → 044 → 045 → 046 → 047 串行**，有文件交集不并行。每票带定向测试；整批链路齐备再发布项目入口，不把分票提交误认为自动原子生效。

### 暂缓与验收

Thread 化、跨目录对话转移、外围项目入口、远程项目管理、项目层 $mount 均不在本批。旧目录设计与目录逻辑不整体退役；同目录对话只由用户显式整理，不运行历史批量迁移。

验收同时检查两条路径：旧目录用户无需迁移、外围目录操作正常；新增项目内完整工作流可用，D/A/B 同目录列表和配置互不串用、删除不串组、存活实例改绑后使用新目录。测试使用隔离用户数据根，不执行用户真实迁移、不重启正式服务。前端/server 生效需按实际改动整服重启，运行时装配变化需重建对应实例。

---

## 批次 14：编程小助手线程驱动（048–052）（2026-10-24）

来源：2026-10-24 grill 会话（三轮裁决全部确认 + 历史存档演示目验）。上游脉络：2026-10-21 两阶段计划（先项目化、再线程化）的第一阶段即批次 13。原则性决策固化于 [ADR-0032](../adr/0032-programming-helper-thread-driven.md)；完整范围与各票验收标准见 [编程小助手线程驱动](2026-10-24-ph-thread-driven.md)。

### 已确认决策

| # | 决策 | 结论 |
|---|------|------|
| 迁移策略 | 机制先行、迁移第二步 | 机制批上线后新会话即刻线程化；存量迁移独立批次，终态全量（含已归档）；血缘口径 index 元数据接续边 + 分支边，one-shot 派生会话与无索引孤儿排除；歧义人工确认、宁可多建不猜错合并；备份 + 预览 + 幂等重跑 |
| 接续触发 | 只做手动 | `/trim` `/summary` 与精简配置页保留，行为改为对话内 succession 事务（不导航不换条目）；自动阈值接续与 adaptive 策略为后话；applies 谓词从「线程宿主即隐藏」改为按自动接续装配/APP 声明区分 |
| 历史呈现 | 时间锚用户语言 | 不出现「第 N 代」；「历史 · N」入口 → 按时间倒序存档列表（每次精简前的完整对话原貌，时间 + 触发方式 + 规模）；只读；「从这段继续」= 分支新线程并标注来源（概念演示已目验） |
| 前端形态 | 对话锚 | 列表行 = Thread；混合渲染期 Session 行为「没有历史的对话」自然特例；接续等待复用既有表面 + 换头数据源重绑（滚动 / 草稿 / 焦点保留）；输入改线程寻址；侧栏零改动 |
| 移动语义 | 整链移动 | 「移动对话」= head + 全部历史代归属转移；执行中拒绝与空闲判定扩展到线程 |
| 治理 | 配额不声明 | 不声明 maxLiveThreads（缺省不限额）；搜索 Thread 聚合独立后续票（052） |

### 本批 tickets

| 票 | 交付 | 前置 |
|---|---|---|
| [048](048-ph-thread-host-declaration.md) | threadHost 声明与服务端线程域接线（建线、删除守卫、输入网关、SSE 事件、谓词调整、外围回归） | 无 |
| [049](049-ph-inplace-succession-ui.md) | 对话内接续体验（精简页提交改造、接续等待表面、换头数据源重绑、输入线程寻址） | 048 |
| [050](050-ph-conversation-list-and-history.md) | 列表对话聚合与服务端投影、历史存档入口与只读查看、分支标注、整链移动 | 049 |
| [051](051-ph-legacy-migration.md) | 存量迁移（血缘聚合脚本、预览清单、幂等执行、歧义人工确认） | 050 |
| [052](052-ph-search-thread-aggregation.md) | 搜索对话聚合（结果聚合、跨代去重、归档状态、版本定位） | 051，可缓 |

执行顺序：**048 → 049 → 050 → 051 串行**（公共文件交集不并行；051 在 050 验收后立即执行，混合渲染期不得悬置）。052 独立后续按需排期。真实浏览器验证是 049 / 050 验收的一部分；051 真实用户数据迁移前必须预览清单获用户确认。

### 暂缓与验收

自动接续与 adaptive 策略、跨 Session 拼接单流、任务看板、消息存储格式改动、coder / memo 行为改动、ADR-0026 未尽实施项重构、跨目录对话转移、外围入口项目化对接均不在本批。

验收同时检查：新会话行为（建线 / 接续 / 输入 / 列表）；混合渲染两形态并存；迁移幂等与备份回滚；批次 13 交付物（双选择器、会话移动、配置隔离、改绑 / 归档 / 删除）在线程域全部回归；coder / memo 零变化；远程投影身份透传。测试使用隔离用户数据根。

## Coder 工单与持久结果交付（2026-11-30）

[实施工单](2026-11-30-coder-durable-job-delivery.md)（本地 `standard` 保持原操作，持久派发与接续已在隔离实例验证；兼容修订未部署）：账本 → 执行授权 → 结果接管和续办 → 入口切换。设计依据为 [ADR-0063](../adr/0063-coder-durable-job-delivery.md)。

