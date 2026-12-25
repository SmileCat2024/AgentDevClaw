# docs/ — 文档地图

按"你想做什么"导航。各目录的用途约定与写文档规范见文末。

## 了解产品与架构

- [产品总览](reference/agentdev-claw-product-overview.md) — AgentDev + Claw 产品全貌
- [开发上下文索引](reference/dev-context-index.md) — AgentDev 框架与 Claw 的跨仓库连接关系速查
- [领域词汇表](reference/glossary.md) — 工程开发术语 + Avoid 负面清单（运行时协议术语见根 `CONTEXT.md`）
- [架构图](architecture/) — 系统架构可视化产物（浏览器打开 html；visual-check 验证件为本地产物）

## 改代码前

- [AGENT.md](../AGENT.md) — agent 认知地图（入口，含 ADR 导航与协作纪律）
- [前端渲染机制与常见陷阱](reference/frontend-rendering-patterns.md) — 涉及前端 UI / workspace 切换必读（活文档）
- [线程状态矩阵与测试体系](reference/thread-state-matrix.md) — 改 WorkThread 状态机、接续、归档、投递、重启收敛前必读；测试按矩阵格子对齐（活文档）
- [前端设计系统](reference/design-system.md) — 修改样式 / 新增 UI 控件前必读：配方清单、节奏表、场景参照系（活文档）
- [Runtime input lease 协议](protocols/runtime-input-lease-protocol.md)
- [Runtime 线程事件上报与回执协商](protocols/thread-event-reporting.md) — `POST /protoclaw/thread_events` 的事件契约、`Prefer: return=minimal` 轻量回执与新旧版本混跑兼容
- [输入区行为契约](protocols/input-area-behavioral-contract.md)
- [工作空间内 Agent 声明与会话绑定](protocols/workspace-agents.md) — 多 Agent 命名与装配、固定会话绑定、欢迎页名称来源
- [Claw 模型共享](protocols/model-relay.md) — 同端口连接远端 Claw、管理共享 Key、调用原生模型接口与可选的按需图片托管
- [CLI 调用 Schema](protocols/cli-calling-schema.md)
- [Claw 服务生命周期契约](protocols/service-lifecycle.md)
- [工具调用与结果的渲染约定](protocols/tool-rendering.md) — Feature 模板的推荐结构、宿主分工和官方样例
- [Feature-Panel 通信基座接入指引](protocols/feature-communication.md) — feature-comms 通道：声明 / 发布 / 订阅 / onHostRequest（ADR-0018）
- [对话图片附件：入库与寻址契约](protocols/image-attachments.md) — 图片先入受管目录再引用；工具产图的做法、各环境寻址与公网部署注意项
- [Feature 元数据（v1，已被 ADR-0017 取代）](protocols/feature-metadata.md)

## 查设计决策

- [ADR 索引](adr/README.md) — 架构决策记录：分组索引、领域定位与状态（编号递增；改动相关领域前先读对应篇，各篇正文为唯一权威）
- [创意工坊工作空间](adr/0070-creative-workshop-workspace.md) · [引擎接入与协作](adr/0071-creative-workshop-engines.md) · [产出记录与封面](adr/0073-creative-workshop-output-record.md)（Accepted，已实施）— PhotoCraft 做图、Remotion 做片；[实施与验证计划](plans/2026-12-12-creative-workshop.md)；[链路说明](reference/creative-workshop-link-map.md)（活文档）— 能力托管、共享设置、Agent 的各条链路、PhotoCraft 的连接形态与界面对应关系
- [Claw 系统诊断](adr/0069-claw-system-diagnostics.md)（Proposed）— 实时资源与启动回看、Feature 与面板归因、本机有界留证
- [对话运行状态与停止语义](adr/0065-runtime-status-and-interrupt-semantics.md)（Accepted）— 状态条以执行端快照为准（已实施）；托管会话手动停止绑定整轮、统一裁决取消
- [轮次继续权的撤销与生命周期契约](adr/0066-turn-authority-revocation-lifecycle.md)（Proposed）— 一轮一个继续权与接手 / 收口两个整轮级生命周期位置；撤销沿归属传播，工具终止声明与钩子预算为配套契约
- [模型选择 Feature 化](adr/0034-feature-owned-model-selection.md)（Accepted，已实施）— 选择意图与运行模型分层；选择为链级当前状态（接续/分支继承源当前值、回滚不撤销）、恢复失败回退全局默认、远程降级不可操作、凭证刷新经 feature-comms 请求面收编（决策 6a），以及框架生命周期改造约束；[文件级实施方案](plans/2026-10-28-model-selection-feature-implementation.md)
- [后台接入与领域 Shell 分层](adr/0031-background-work-and-domain-shell.md) — 通用后台接入、Bash 与领域命令解释器；Coder 工单派发和交付已改用 [ADR-0063](adr/0063-coder-durable-job-delivery.md)
- [外部插件包与工作空间装配模型](adr/0045-external-plugin-package-and-workspace-assembly.md)（Accepted，P1–P3 已实施）— Plugin/feature 两层、单 tgz 三面（工具/UI/数据）、仓库导入与工作空间装配分离、呈现配置权威、三态处置（装配/禁用/卸载）；agentero 已出仓至 `D:\code\adv-plugin`；[实施计划 P1–P4](plans/2026-11-08-external-plugin-package-ui-binding.md)
- [插件管理产品体系](adr/0046-plugin-management-product-system.md)（Accepted）— 两级装配（工作空间/对话）+ 默认装配源（global 层 $mount 经 `defaultMounts: true` opt-in 声明生效，2026-11-19 修订退役全局级装配；scope 降级为装配建议）、配置三层（插件参数/面板偏好 panelPrefs/呈现配置，按面寻址与分层原则）、版本钉精确版、ClawHost 面板协议 minor 冻结承诺、保守优先通用原则、Studio 过渡与插件化工作空间愿景；[产品蓝图](plans/2026-11-08-plugin-management-product-blueprint.md)
- [运行中对话生命周期一致性](plans/2026-10-28-session-lifecycle-consistency.md) — 关闭与最终保存确认、归档/删除的启动互斥、分支完整快照边界及验证记录
- [plans/](plans/) — 设计与执行计划（[应用配置与用户数据边界收敛](plans/2026-09-25-app-config-and-data-boundaries.md)、[桌面打包前置与只读化验证](plans/2026-09-26-desktop-packaging-prerequisites.md)、[Feature 安装与激活分离](plans/2026-09-26-feature-install-activation-split.md)、[轮次挂起语义实施计划](plans/2026-09-27-turn-suspension-semantics.md)（ADR-0019）、[状态机统一内核实施计划](plans/2026-10-06-state-kernel-implementation.md)（ADR-0021）、[Agent Studio Feature-First 重构](plans/2026-10-07-agent-studio-feature-first-refactor.md)（ADR-0022）、[工具调用历史改写实施计划](plans/2026-10-07-tool-call-history-rewrite.md)（ADR-0023）、[APP 型工作空间单对话实施计划](plans/2026-10-10-app-workspace-eternal-thread.md)（ADR-0024）、[coder 升格独立工作空间实施计划](plans/2026-10-11-coder-workspace-promotion.md)（ADR-0025）、[工具摩擦治理与本地 feature 增补归属记录](plans/2026-10-08-tool-friction-and-local-feature-attribution.md)、SSE 改造、compact/trim、IM 渠道转接、CLI 重设计、dsh 差异化战略、[前端 classic-script 全局共享模式 ESM 渐进拆解](plans/2026-11-16-frontend-esm-strangler-migration.md) 等；含悬置域 Flow 系列与 ACP 适配器设计）

## 排查问题

- [investigations/](investigations/) — 问题调查、分析与复盘（含 postmortem）
- [TLA+ 历次发现：产品确认与裁决清单](investigations/2026-11-17-tla-product-decision-register.md) — 当前缺陷、已修复历史与模糊边界，按用户入口、业务影响及产品决定组织
- [audits/](audits/) — 对抗性审查与审计报告
- [Coder 工单交付的性质与 TLA+ 实验](investigations/2026-11-30-coder-job-delivery-model.md) — 工单身份、两端换代、持久接管与忙轮活性反例
- [消息同步的版本正确性与断线恢复实验](investigations/2026-12-02-message-sync-contract.md) — 跨版本增量、并发交错、漏通知与上游发布恢复
- [对话运行状态：性质、TLA+ 模型与代码反例](investigations/2026-12-02-runtime-status-contract.md) — 执行事实、停止归属、旧状态隔离与两段链路恢复
- [手动停止：统一取消截点、消费确认与恢复](investigations/2026-12-02-stop-admission-contract.md) — 跨队列取消与快照恢复反例、TLA+ 模型及实施验收
- [对话打开时的身份：竞态反例与回归验证](investigations/2026-12-11-conversation-entry-identity.md) — 线程列表后到时的草稿与引用归属、TLA+ 对照和浏览器复跑
- [Coder ACP 排障](reference/coder-acp-troubleshooting.md)
- [远程 Claw 模型加载失败：共享端自签 HTTPS 证书](investigations/2026-12-25-remote-claw-self-signed-https.md) — 使用端拉目录失败的判据、临时处置与换正式证书后的收尾

## 工单与发布历史

- [tickets/](tickets/) — 工单记录（`remote-access/` 子目录为远程访问系列）
- [release-notes/](release-notes/) — 版本发布说明

## 本地文档（不入库）

- `cases/` — 50 用例反思与框架校准研究
- `stress/` — 压力测试素材
- `design-proposals/` — 探索性设计草案

## 写文档的约定

### 类型与去向

| 类型 | 去向 | 命名 |
|---|---|---|
| 架构决策 | `adr/` | `NNNN-主题.md`（编号递增，含状态标记） |
| 设计 / 执行计划 / 战略 | `plans/` | `YYYY-MM-DD-主题.md`；同主题系列共用前缀（如 `sse-migration-*`） |
| 问题调查 / 分析 / 复盘 | `investigations/` | `YYYY-MM-DD-主题.md`（postmortem 用 `postmortem-YYYY-MM-DD-主题.md`） |
| 审查 / 审计报告 | `audits/` | `YYYY-MM-DD-主题.md` |
| 发布说明 | `release-notes/` | `vX.Y.Z.md` |
| 协议契约 / 行为规范 | `protocols/` | 自由命名 |
| 长期参考 / 活文档 | `reference/` | 自由命名 |

根级只放本地图（README.md），不放任何文档。

### 文档生命周期（过时处理）

- **被取代**：新方案经 ADR 或新文档裁决后，旧文档**不删**，头部加引用块声明"状态：已被 X 取代"，正文保留作当时行为的参考（例：`protocols/feature-metadata.md`）。
- **活文档**：持续积累的参考（如 frontend-rendering-patterns）头部标注"活文档"性质与"最后更新"日期；每次增补时刷新。
- **域悬置 / 功能下线**：相关设计与计划移入 `plans/` 留档（历史决策有价值，位置归类即可），入口文档不再指向它；AGENT.md 保留一句悬置说明。
- **发现过时内容**：直接修正到与当前代码一致；无法确认时在对应段落标记"待核实"，不要凭记忆改写。

### 入库

`adr/` `tickets/` `plans/` `investigations/` `audits/` `release-notes/` 目录经 gitignore 白名单自动入库；`reference/` `protocols/` 逐文件 `git add -f`；`cases/` `stress/` `design-proposals/` 与 visual-check 验证件保持本地。

### 引用与断链

统一用 `docs/<路径>.md` 形式引用（从仓库根视角）；同目录互引可用相对路径。移动文件时同步更新全库引用。断链扫描两条都要跑：

```bash
# 1. docs/ 前缀引用
grep -rhoE "docs/[A-Za-z0-9._/-]+\.md" --include="*.md" AGENT.md README.md CONTEXT.md docs/ | sort -u
# 2. 相对引用（逐文件检查目标存在）
for f in AGENT.md README.md CONTEXT.md docs/*.md docs/*/*.md; do
  dir=$(dirname "$f")
  grep -oE '\]\([^)#]+\.md' "$f" | sed -E 's/\]\(//' | grep -vE "^docs/|^http|^/"
  | while read ref; do [ ! -f "$dir/$ref" ] && echo "$f -> $ref"; done
done
```

扫描结果应收敛到零，或明确确认的例外（如计划文本中对未来产出的引用）。
