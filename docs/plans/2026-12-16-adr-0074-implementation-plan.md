# ADR-0074 实施计划

- 日期：2026-12-16
- 来源：[ADR-0074](../adr/0074-context-content-lifecycles-and-continuity-boundary.md)
- 分工：编程小助手负责调研、规划与验收；实现由 Coder 执行。

## 进度

- 阶段一（D1–D5）：已完成。框架侧 AgentDev `3f03a98`；Claw 侧 `d5381e69`。
- 阶段二（D6、D10）：已完成。框架侧 AgentDev `c4cb340`；Claw 侧 `f48656c7`。
- 阶段三（D7、D8）：已完成。框架侧 AgentDev `cfadde1`；Claw 侧 `1bdedca7`。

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
