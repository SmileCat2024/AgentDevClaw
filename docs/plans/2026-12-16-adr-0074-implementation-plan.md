# ADR-0074 实施计划

- 日期：2026-12-16
- 来源：[ADR-0074](../adr/0074-context-content-lifecycles-and-continuity-boundary.md)
- 分工：编程小助手负责调研、规划与验收；实现由 Coder 执行。

## 进度

- 阶段一（D1–D5）：已完成。框架侧 AgentDev `3f03a98`；Claw 侧 `d5381e69`。
- 阶段二（D6、D10）：已完成。框架侧 AgentDev `c4cb340`；Claw 侧 `f48656c7`。
- 阶段三（D7、D8）：已完成。框架侧 AgentDev `cfadde1`；Claw 侧 `1bdedca7`。
- 收敛清理（阶段三之后的审查修正）：已完成，见文末「收敛清理」。

## 顺序（ADR D9）

1. 阶段一：基座阶段与构造序列（D1–D5）
2. 阶段二：边界与锚点（D6、D10）
3. 阶段三：接续包单一 schema 与 continuity 协议下沉（D7、D8）

阶段二依赖阶段一（不变量 2 以不变量 1 成立为前提）；阶段三与前两阶段在数据结构上有交集，安排在最后。

## 阶段一：基座阶段与构造序列（D1–D5）

交付：

- 框架新增基座阶段（新生命周期钩子，feature 可声明参与），每个 context 构造时执行一次，新会话与接续同构。
- 构造顺序由框架持有：app 系统提示词 →（接续时）状态导入 → 基座阶段 →（接续时）种子 → 构造完成（宿主可落盘一次）。种子安放与轮次编号起点归框架构造步骤。
- `preInjectCallStart` 退役，替换为框架构造入口（幂等）。
- `isFirstCall` 从 `CallStart` 契约退场（保留一个版本过渡）；框架与 Claw 内一次性注入方迁入基座阶段。
- 迁移的注入方：框架 `memory-feature`、`handoff-seed`（种子逻辑归框架构造）；Claw `agent-dev` 工作区说明、`feature-dev` 工作区状态、`context-compaction-mirror` 首调禁用工具。
- 非一次性注入的 `isFirstCall` 用法（如 `todo` 的首调不注入提醒）改由状态条件表达，不简单删除。

拆分：框架票（AgentDev）→ Claw 票（AgentDevClaw），串行。

## 阶段二：边界与锚点（D6、D10）

交付：

- `executeCall`：checkpoint 边界与运行态快照移到激活派发与 `CallStart` 之前。
- 插话路径：先捕获锚点再派发。
- 「从此处压缩」：按 checkpoint 的 `callIndex` 定位，删除自行扫描消息与 `restore` 覆盖的路径。
- 分支：按 `callIndex` 匹配 checkpoint，删除 `messagesLength` 匹配；状态与切片取自同一 checkpoint。

拆分：框架票 → Claw 票，串行；D6 与 D10 必须同批落地。

## 阶段三：接续包与 continuity 协议（D7、D8）

交付：

- 接续包单一 schema：跨过去的对话内容（种子）、自声明 feature 状态（附 mode）、身份连续（源会话 id、轮次编号）；宿主簿记独立段。
- 版本不符直接拒绝；纯文本兜底与多命名回退链退役；存量形态只在单一入口兼容读取。
- continuity 协议（描述符校验、协议适配器）与包 schema 下沉框架。

拆分：框架票 → Claw 票，串行。

## 验收

每阶段由两条证据验收：实现改动与 ADR 不变量一致；相关测试、构建通过。

阶段一重点验证：

- 新会话与接续的基座内容各恰好一份（不再依赖 `injected` 标志与 `isFirstCall` 防重）。
- 构造顺序符合 D3；构造幂等。
- 回退到首轮后基座内容不重复、不丢失（接续种子的重放路径随基座拆开消失）。

## 收敛清理

三阶段提交之后对两仓库做了一次审查，修正了实现与决策之间的偏差，并清掉了迁移留下的历史兼容。清理后的状态是本文各项的最终形态。

正确性修正：

- 存量分支注入文件：ADR-0074 之前写出的分支注入文件不带 `schemaVersion`（只有 `mode` / `sourceSessionId` / `featureContinuity`），严格校验会拒绝它，升级后首次打开的分支 runtime 启动失败。`normalizeHandoffPackage` 按形态识别这类文件（无版本号且带 `featureContinuity`），补上 v1 版本号后走传统入口；无版本号且没有该容器的对象仍被拒绝。
- 协议适配器的注册方式：框架注册表是进程内的，状态导出发生在 server 进程、导入发生在 runtime 进程。原先靠模块导入副作用注册，prebuilt / one-shot 进程从不导入该模块，导入侧静默走透传。现改为显式函数 `registerClawContinuityProtocols()`，由 `server.js` 与三个 runtime 入口（`run-prebuilt-agent.js` / `run-one-shot-agent.js` / `run-plain-agent.js`）在启动时调用。
- 旧 v1 摘要包的 `compactOutput.sessionTitle` 随容器被消费而丢失：框架传统入口把它带出到 `bookkeeping.sessionTitle`。
- 分支锚点保留规则：以轮首边界为切点时保留 callIndex 严格小于该边界的全部锚点。原按运行态 `callIndex` 过滤，切在插话轮之后会丢掉插话锚点（N.5），分支里的插话无法回退。

历史兼容与别名退役：

- 框架：删除 `SuccessorSeed` 类型别名与 `HANDOFF_SCHEMA_VERSION` 常量（统一用 `ContinuityPackage` / `CONTINUITY_PACKAGE_SCHEMA_VERSION`）；删除 `preInjectCallStart` 废弃入口。
- Claw：删除自有的 `exportFeatureContinuity`，trim / summary / 分支三处写入端统一用框架 `exportContinuityStates`；`continuity-participant` 删除旧字段 `__claw_continuity__` 的读兼容，只保留 Claw 协议命名空间常量；删除不再保护任何工具的 continuity 工具策略（`applyContinuityToolPolicy`）；`feature-dev` 的工作区状态注入迁入 `ContextConstruct` 基座阶段。

仍按决策保留的过渡项：`isFirstCall` 在框架 `CallStart` 契约中保留一个版本的废弃期（D5），Claw 内已无使用者；`parseLegacyContinuityPackage` 是 v1 包的唯一传统入口，长期只服务存量包的读取。
