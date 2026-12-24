# ADR 索引 — 架构决策记录

架构决策记录（ADR）沉淀"为什么这样设计"与关键取舍。改动相关领域前先读对应篇，避免与既定决策冲突。决策内容、修订记录与实施进展以**各篇正文为唯一权威**，本索引只维护领域定位与状态速查。

状态约定：未标注 = 已接受并实施（当前代码的权威依据）；例外才标注——**Proposed**（已决策、未实施或未完全实施，不能据此假设代码现状）、**Archived**（已退役）、**实施中**（Proposed 但主体已在落地）。

维护约定：新增 ADR 时登记到对应分组，一句话领域即可；不要把修订内容或实施细节复制进索引。

## 会话与连续性

- [0002 Session Continuity as Transformation](0002-session-continuity-as-transformation.md) — 会话接续 = 快照变换的框架化原则（Session / Transformation / WorkThread 三层）
- [0013 实时消息视图按版本同步](0013-message-poll-probe-tail.md) — 版本化读取、增量合并与恢复
- [0014 会话导航事务](0014-session-navigation-transaction.md) — 导航生命周期的统一封装（Proposed）
- [0019 轮次挂起语义](0019-turn-suspension-semantics.md) — suspended 与 pending-work 事实层
- [0021 状态机统一内核 state-kernel](0021-state-machine-unified-kernel.md) — 框架 core 纯函数转换求值器（Proposed）
- [0023 工具调用历史改写](0023-tool-call-history-rewrite.md) — 工具自声明生效调用、框架零语义判断、双视图与单轨快照
- [0026 Session 视图统一](0026-session-view-identity-and-data-sources.md) — Session 身份为锚，Runtime 为运行态数据源，Thread 为连续性与输入控制投影
- [0032 编程小助手线程驱动](0032-programming-helper-thread-driven.md) — 对话身份从 Session 提升为 Thread，目录/项目对话一并覆盖
- [0033 会话崩溃恢复](0033-session-journal-persistence.md) — journal 为唯一权威 + checkpoint 回退（Proposed）
- [0035 正常输入与输入租约解耦](0035-input-channel-decoupling.md) — composer 单一 user-turn 通道，lease 专职请求应答（Proposed）
- [0036 会话索引存储迁移 SQLite](0036-session-index-sqlite-storage.md) — node:sqlite 替换 index.json 单文件（Proposed，实施中）
- [0039 归档对话只读浏览](0039-archived-session-readonly-browsing.md) — 启动与浏览分离，只读浏览唯一实现与视图冻结
- [0040 上下文守卫三态与过界自动接续](0040-context-guard-tri-state-auto-rotation.md) — badge 三态 + coder 同构接力链路复用，关闭 0032 预留条目
- [0041 标题属于 Session，生成策略属于应用](0041-title-generation-as-app-capability.md) — 标题状态结构化、OS 提供能力与应用自持策略、接续继承去前缀（Accepted）
- [0042 IM 渠道线程化](0042-im-channel-thread-binding.md) — 线路绑定与接线员均线程化，平台连接归门户，轮次结果事件回流（Proposed）
- [0047 线程接续指令恢复语义](0047-thread-succession-command-recovery-semantics.md) — 分离命令接收、runtime 消费与业务执行承诺；持久确认、原子换头、待核对事实及入口收口（已接受）
- [0048 会话标注跨接续的锚位语义](0048-annotation-anchor-semantics-across-continuation.md) — turn 编号空间按会话界定：trim/branch live 导入，summary 系降级 dormant（不参与本会话匹配，防碰撞误高亮）
- [0062 会话列表只读索引读模型](0062-session-list-index-only-read-model.md) — 读路径不重算、不回退、不写；全部 agent 统一只读索引，不完整与过时记录由离线对账任务修（启动后首次读取 + runtime 结束触发），读路径守卫与写入点清单门禁
- [0064 聊天页面的寿命由对话访问决定](0064-chat-host-conversation-lifetime.md) — 导航独占页面身份，Session 正文原子换代，Runtime 可缺席（本地编程小助手已实施）
- [0074 上下文内容的三生命周期与连续性边界](0074-context-content-lifecycles-and-continuity-boundary.md) — 基座 / 本轮投影 / 连续性各一个触发条件；基座阶段每 context 一次、构造顺序归框架；CallStart 契约为本轮投影、checkpoint 边界前移；接续包单一 schema 并与 continuity 协议下沉框架；回退、压缩、分支按轮次切分上下文共用同一 checkpoint 锚点；先拆基座再挪边界（Accepted）
- [0077 接续生命周期的收口](0077-session-succession-lifecycle-convergence.md) — 框架补「中止交接」公开转换；Claw 四个接续入口收成单点编排、失败收口唯一；摘要重试循环收一份；旧 handoff 路由标兼容层（Accepted，实施中）
- [0078 接续的前端反馈契约](0078-succession-feedback-contract.md) — 手动接续 toast 单点（createCompactedResumeSession → host.feedback）、自动接续失败经 thread.handoff-failed 可见（toast + 顶栏失败态）、线程宿主左栏单条目规则泛化（Accepted）

## 运行时与执行环境

- [0005 工具终止语义](0005-tool-termination-as-result.md) — 中断即结果
- [0009 模型热切换框架 API](0009-model-hotswap-framework-api.md) — 资产归应用层，状态由 agent 自持
- [0024 APP 型工作空间](0024-app-workspace-eternal-thread-model.md) — 业务单对话、WorkThread 可选连续性与接续硬切换视图（memo 是首个实体）
- [0025 coder 升格独立工作空间](0025-coder-workspace-promotion.md) — 无人值守编码 APP 独立化，会话身份投影机制退役
- [0029 模型调用超时治理](0029-model-call-timeout-governance.md) — 首段 / chunk idle / transform 预算三段治理与逃生门
- [0037 Runtime 执行环境统一](0037-runtime-execution-environment-unification.md) — 平台-runtime 分离，本地/容器/远程同一架构，执行后端 seam（Proposed，主体已实施、收口中）
- [0065 对话运行状态与停止语义](0065-runtime-status-and-interrupt-semantics.md) — 执行端持有状态、版本化同步（已实施）；托管会话手动停止绑定整轮、统一裁决取消
- [0066 轮次继续权的撤销与 Feature 生命周期契约](0066-turn-authority-revocation-lifecycle.md) — 一轮一个继续权、单向撤销；接手 / 收口两个整轮级生命周期位置；归属声明、工具终止声明与钩子预算三条配套契约（Proposed）
- [0070 创意工坊工作空间](0070-creative-workshop-workspace.md) — 会话主导，组织归属与工作目录分开，引擎连接全工坊共享，项目可覆盖默认工作目录，产物以磁盘为准（Accepted）
- [0071 创意工坊的引擎接入与协作](0071-creative-workshop-engines.md) — PhotoCraft 无头编辑与桌面交接、Remotion 工程预览与独立导出、同一对话跨工具创作与可编辑交付（Accepted；2026-12-14 修订：引擎下载不再需要人确认）

## Feature 体系与装配

- [0007 Capability Registry 控制面](0007-capability-registry-as-control-plane.md) — 能力声明、entryPoints 契约与负面清单（bind / reactive / watch-state 永不提供）
- [0017 Feature Manifest v2 与宿主 Registry](0017-feature-manifest-and-registry.md) — 包元数据契约与宿主侧 Feature Registry
- [0018 Feature-Panel 通信基座](0018-feature-panel-communication-transport.md) — feature-comms 通道：事件 SSE 镜像 + 定向请求
- [0020 Feature 配置累加型多值字段的跨层叠加](0020-feature-config-accumulated-fields.md)
- [0022 Agent Studio Feature-First 模式](0022-agent-studio-feature-first-model.md) — feature 一级实体、目录降级为运行环境、会话多对多绑定
- [0034 模型选择 Feature 化](0034-feature-owned-model-selection.md) — Feature 持有选择与恢复策略，Agent 持有实际模型
- [0038 资源读取协议](0038-resource-fetch-protocol.md) — runtime 持有资产的跨边界只读资源面 `/res/`
- [0045 外部插件包与工作空间装配](0045-external-plugin-package-and-workspace-assembly.md) — Plugin/feature 两层、单 tgz 三面、仓库导入与工作空间装配分离、呈现配置权威（Accepted，P1–P3 已实施；scope 语义经 0046 修订为装配建议）
- [0046 插件管理产品体系](0046-plugin-management-product-system.md) — 两级装配（工作空间/对话）+ 默认装配源（global 层 $mount 经 `defaultMounts: true` opt-in 声明生效，2026-11-19 修订退役全局级装配）、配置三层（插件参数/面板偏好 panelPrefs/呈现配置，按面寻址）、版本钉精确版、面板协议 minor 冻结承诺、保守优先通用原则、Studio 过渡与插件化工作空间愿景
- [0052 插件体系的管理模型与用户心智模型](0052-plugin-model-and-mental-model.md) — 对象模型（包/feature/面板/数据面/内置能力）、仓库三层（官方/用户/空间私有）、一包多 feature 契约（features[] + settings.features + $mount.disabledFeatures）、配置与状态全景（包声明/配置层/$mount/ui-prefs/解出物/运行时）、生命周期矩阵、内置能力边界、资产与 URL 空间维度、三个入口的信息架构与不变量（Accepted，实现推进中）
- [0053 结构性优势即架构承诺](0053-structural-advantage-as-architecture-commitments.md) — 结构性优势的判据（能力正确性依赖不可搬运的宿主承诺）、五类承诺（状态所有权/生命周期所有权/契约冻结/治理不变量/数据关系资产）、维护规则、移植与绕过检验（Proposed）
- [0054 静态装配清单化](0054-static-assembly-as-manifest.md) — 装配全面清单驱动：静态 `use()` 装配转 `staticFeatureManifest` 导出、构造函数侧 helper 消费、fail-fast 取代静默覆盖、商店 base 改清单直读（Accepted，main/coder 先行、其余 agent 增量迁移）
- [0055 插件数据面子进程化](0055-plugin-server-host-process-isolation.md) — 数据面迁入统一 plugin-host 子进程：宿主薄代理收口（digest/配置合成/路由匹配）、契约零改动、IPC 白名单消息协议、remount 预启原子切换（Accepted）
- [0075 Feature 运行时环境不调用包管理器](0075-feature-runtime-environment-without-package-manager.md) — 插件运行时依赖只认宿主 `@agentdevjs/*` 与包内自带；环境纯本地解包 + 宿主包目录链接，hash 只由插件 tgz 决定，宿主升级不重建，兼容性显式校验，临时目录构建后原子落位（Accepted）
- [0049 会话操作事实与会话菜单的应用声明面](0049-session-ops-fact-and-menu-declaration.md) — sessionOps 升 metadata 事实、菜单=事实选族+ui.sessionMenu 贡献项、claw:/plugin: 动作绑定、ui.appPlugins 第一面（Accepted，P1+P2 已实施）

## 远程与外部协议

- [0004 ACP 适配器外置](0004-acp-adapter-external-stdio-process.md) — 独立 stdio 进程，只做协议转换，执行权威留在 server
- [0008 远程 Claw 连接架构](0008-remote-claw-connection-architecture.md) — 平台间远程模型（ADR-0037 后实质退役，存量冻结待处置）
- [0011 ProtoClaw 远程写适配](0011-protoclaw-remote-write-adaptation.md)
- [0012 远程会话历史统一呈现](0012-remote-session-history-unified-presentation.md)
- [0068 同端口 HTTP/HTTPS 并存监听](0068-same-port-http-https-listener.md) — 显式启用、共用 PORT、原生首字节分流（内部 server listen 内部 IPC 以保超时语义，该端点拒绝一切业务流量）、证书按需生成且不静默换证、会话 Cookie 按入口分名、升级鉴权与有界停机

- [0076 远程 Claw 模型共享与按需媒体托管](0076-model-relay-media-hosting.md) — 远程模型适配器按需补传，共享端按 Key 隔离并还原图片（Accepted，已实施）

## 前端呈现

- [0010 侧栏统一投影](0010-sidebar-unified-projection.md) — 工作空间 → 项目目录 → 运行中会话；连接不产生侧栏层级
- [0015 内嵌浏览器 viewer](0015-embedded-browser-viewer.md) — 浏览器所有权翻转（Archived，调查完成暂不实施）
- [0043 home 门户小组件契约](0043-home-portal-widgets.md) — 工作空间向首页提供只读 widget 的模块协议与隔离边界；2026-12-21 实施为首页桌面：桌面壳只管摆放、提供方自治模块、Claw 系统组件走 primitive 层（含应用入口），布局是数据存 ui-prefs（已实施）
- [0044 右栏面板插件化与效果归属](0044-frontend-panel-plugins-and-effect-ownership.md) — panels 进插件协议、装载/按钮/生命周期注册表派生、host.effect 撤销面（Proposed）
- [0050 工作空间条目操作面与侧栏会话条目呈现策略](0050-workspace-entry-operations-and-sidebar-session-visibility.md) — 右键/⋯ 同源操作面（事实选族+贡献项）、sidebarSessions 声明/覆盖/合流三层、呈现层过滤
- [0051 前端 ESM 绞杀者迁移](0051-frontend-esm-strangler-migration.md) — classic-script 全局共享模式渐进拆解为原生 ESM：绞杀者模式 + window 访问器兼容桥、内核域先行、不引入构建器（实施中）
- [0056 面板插件的依赖共享与隔离契约](0056-panel-plugin-dependency-sharing-and-isolation-contract.md) — 依赖两分类（工具类可选共享 / 单例类 shared|bundled 二选一）、React 实例挂载校验、shadow 隔离 opt-in + 组件自带样式 + 主题变量穿透、共享 React 入口按 major 冻结、裸说明符导入拒绝、SDK 三层推进（Proposed）
- [0057 面板打开请求协议](0057-panel-open-request-protocol.md) — 发送方经宿主单一入口按类型投递打开请求：类型认领（`opens`）、请求形状（type / identity / target / params）、`onNavigate` 投递保证与多现场选择钩子；附带决定文件读取接口先接受本地绝对路径、权限模型后补（Accepted）
- [0058 浮动插件组件](0058-floating-plugin-components.md) — 面板里的节点交给宿主 `host.floats` 后由页面级浮层持有：按住拖动、位置记忆、拖回右栏或按钮放回（同一节点回原位）、刷新后经 `restore` 重建、插件卸载按 owner 收回；节点自带样式（Accepted）
- [0059 界面单元的归属级别](0059-ui-unit-binding-levels.md) — 单元 / 实例 / 位置三个名词；归属级别三档（全局预留、工作空间、对话）与对话级的两种形态；实例身份由壳层计算；作者、壳层、工作空间三方分工（实施中）
- [0060 界面实例的生命周期与状态归属](0060-ui-instance-lifecycle-and-state-ownership.md) — 实例寿命等于归属范围的寿命、换位置不销毁、四种销毁原因；配置 / 实例记录 / 几何 / 单元内部状态四类各归其主；布局记录随工作空间存服务端（实施中）
- [0061 界面扩展位置与不变量](0061-ui-extension-positions-and-invariants.md) — 所有界面扩展经有名字、有契约的位置：四条不变量、位置契约必答四件事、布局是数据、容器类位置；位置目录、贡献组合方式、对话流内界面等留白（Proposed）
- [0067 右栏开关状态按页面归属，宽度全局共享](0067-panel-open-state-per-page-and-shared-width.md) — 是否打开与打开哪个面板按页面记录（内存 + 刷新种子），右栏宽度是跨工作空间共用的全局几何存浏览器本地，屏幕上的面板是同步对账的投影；页面切换无缝（已实施）

- [0072 创意工坊的两级首页与设置归位](0072-creative-workshop-two-level-home.md) — 工坊首页与项目页各回答一个问题、按归属决定每层放什么、「默认」是一张项目卡片、引擎下载独立窗口、设置并入工作空间设置窗口且改动即保存、安装与下载都不设确认点（Accepted；2026-12-14 修订 D5、D7）
- [0073 创意工坊的产出记录与封面](0073-creative-workshop-output-record.md) — 官方工具成功后自动记下产出的位置（不存副本、不约束 Agent），按项目卡片归，项目页的作品与卡片封面都由这本记录得出，封面可固定（Accepted）

## 工程治理

- [0001 AgentDev 导出面治理](0001-agentdev-export-surface-governance.md) — Runtime 双类型拆分与按引用导出
- [0003 AgentDev 包结构破坏性拆分](0003-agentdev-package-split-no-umbrella.md) — 无伞包、core 零重依赖；生态 feature 唯一权威源码在 `AgentDev/packages/`
- [0006 本地显式资源寻址优先](0006-local-explicit-resource-targeting-first.md)
- [0016 用户数据存储分区治理](0016-user-data-storage-partitioning.md) — 分区约定与 feature 持久资产收敛（会话分区键经 2026-11-16 修订为 sessionBundle 声明驱动）
- [0027 Agent OS 治理面](0027-agent-os-consent-governance-and-runtime-quota.md) — 同意模型与 per-workspace runtime 并发配额（`maxLiveThreads`，限同时运行的 runtime 进程数）
- [0028 凭证失效恢复与分层判据](0028-credential-recovery-and-layering-criteria.md) — llm auth 错误语义、恢复编排、框架/应用分层判据（LLM 实例=参数快照）
- [0030 OS 通知投递面](0030-os-notification-delivery-and-app-adoption.md) — 统一出口、通知权限项与应用承接
- [0031 后台工作薄接入与领域 Shell](0031-background-work-and-domain-shell.md) — 执行关联、BackgroundAccess、Coder 非阻塞监视、just-bash 领域 Shell 基座
- [0063 Coder 工单与持久结果交付](0063-coder-durable-job-delivery.md) — Coder 工单账本、执行授权与结果交付；中断后正常接单，确认旧执行退出后开工
- [0069 Claw 系统诊断](0069-claw-system-diagnostics.md) — 宿主留证、系统页资源监视与启动回看、现有面板承接执行诊断（Proposed）
