# Coder 自适应接续策略：三选一配置与产品层验证

日期：2026-10-18
状态：已实施（本文档为实施记录）

## 背景与目标

coder 是线程宿主（ADR-0025），上下文过阈值时经 `ContextRotationTriggerFeature` → `thread-rotation.rotate()` 自动接力。原实现硬编码「trim + 追加摘要」组合策略（框架 `TrimTranscriptWithSummaryTransformation`）。

本次引入自适应接续策略并在 coder 上作为产品层验证，同时保留纯 trim 与纯摘要，三选一在智能编码空间设置窗的 Coder 策略分页配置（UI 形态照进程模式页的 `ph-pm-card` 单选卡片，未新增控件）。

## 设计定案（拷问收敛结果）

| 决策点 | 定案 |
|---|---|
| 实现归属（Q1） | 产品层编排（Claw `server/context-continuity/adaptive-rotation.js`）；引擎原语在框架侧；验证后视结果下沉框架官方变换 |
| 纯 trim 语义（Q2） | trim 系保留最近的工具调用与结果，不追求「纯粹」（2026-11-23 修订为按批计，见文末） |
| 默认与去留（Q3） | 默认 = 自适应；组合模式退出 coder 自动接力路径，代码保留（手动精简页、编程小助手仍用） |
| 口径与次数（Q4） | 字符总量比（content + toolCalls JSON，对称计量器）+ 一次性阶梯（摘要追加后不复测） |
| 失败语义（Q5） | 升级档摘要 LLM 失败 → rotation_failed，不引入隐式降级（与组合模式同语义） |

### 自适应阶梯

1. 进程内按「trim + 最近五批工具调用」跑框架引擎（`buildTrimmedSeedMessages`，纯函数、零 LLM 成本）得试探 seed；
2. ratio = 试探 seed 字符总量 ÷ 原始消息字符总量：
   - ratio ≤ 0.4 → **trim 档**（`exportHistoryOnlyHandoffPackage`，内部重跑同策略 trim，确定性同结果）
   - 0.4 < ratio ≤ 0.8 → **trim+追加摘要档**（框架官方 `runTrimTranscriptWithSummary` + `writeTrimWithSummaryHandoffPackage`，不另写组合逻辑）
   - ratio > 0.8 → **纯摘要档**（`exportSummarizedHandoffPackage` 九段式，试探 seed 弃用；不保留任何消息——保留最近五批工具调用是 trim 系特征）
3. 非有限 ratio 视为 0（空上下文归 trim 档）；试探策略与 trim 系落盘策略同面（含 continuity 装饰），「测一套、写一套」分叉不存在。

参数 5 批 / 0.4 / 0.8 为常量（`ADAPTIVE_DEFAULTS` 与 `ROTATION_KEEP_RECENT_TOOL_BATCHES`），不进配置页。

## 声明驱动的策略面（试验不波及其他宿主）

- 配置项：`PERMISSION_ITEMS.contextRotationStrategy`（枚举 adaptive / trim / summary），coder `metadata.json` permissions 声明 + `permissionDefaults: { contextRotationStrategy: "adaptive" }`，`resource_policy` 存储（与 maxLiveRuntimes 同链路）。
- 生效值判定链（与通知设置同构）：用户覆盖（resourcePolicy）> 作者默认（metadata permissionDefaults）> 'adaptive'。
- 未声明该权限项的线程宿主（如 memo）→ 解析为 null → 维持组合语义，行为不变。
- 策略在 `rotate()` 时现读（`resolveRotationStrategy` 由 server.js 注入），改配置对下一次接力即时生效，无需重启。
- 解析器异常 → 告警 + 回退组合语义（不因配置读取失败挂掉接力）。

## 改动清单

**框架仓（AgentDev，开发态 junction build 即生效）**

- `packages/core/src/core/continuity/transforms/trim-transcript.ts`：`normalizeExportPolicy` 新增 `keepRecentToolCalls`（保最近 N 个工具调用对：assistant 调用消息 + 按 toolCallId 配对的 tool 结果，其余照常折叠；默认 null 不影响既有调用方；`Infinity` 全量保护）。与 `keepRecentSkillInvokes`（技能专用）并存，未做泛化合并。
- 框架单测：`trim-transcript.test.ts` 新增 3 用例（保护最近 N 对、边界 N=1、与技能保护正交），32 用例全绿。

**Claw 仓**

- `server/context-continuity/adaptive-rotation.js`（新）：阶梯常量、`measureMessagesCharTotal`（对称计量器）、`decideAdaptiveTier`（纯函数）、`runAdaptiveRotationHandoff`（试探 + 三分派，三档全部复用既有产物路径，不落盘不改产物 schema；executors 参数为测试缝）。
- `server/context-continuity/session-handoff-helpers.js`：`exportContextHandoffForSession` 新增 `adaptive` 分支 → `runAdaptiveRotationHandoff`；结果附 `adaptive: { tier, ratio }` 供血缘与看板回看。
- `server/thread-control/thread-rotation.js`：`resolveRotationStrategy` 注入（依赖由 server.js 提供）+ `buildRotationHandoffOptions` 四路分派（adaptive / trim / summary / null→组合）。
- `server.js`：装配 `resolveRotationStrategy`（discoverAgents 作者默认 + readWorkspaceResourcePolicies 用户覆盖）。
- `server/shared/permission-registry.js`：`contextRotationStrategy` 枚举项。
- `prebuilt-agents/official/coder/metadata.json`：permissions 声明 + permissionDefaults。
- `public/src/modules/ph-model-config.js`：Coder 策略分页渲染三张策略卡（`ph-pm-card` + `ph-pm-radio`，形态照进程模式页）+ `phSetCoderRotationStrategy` 保存。
- 测试：`test/adaptive-rotation.test.js`（新，10 用例：阶梯边界、对称计量、三档分派、枚举校验）、`test/thread-rotation.test.js`（+6 用例：四路分派、解析失败回退、未注入保持组合）、`test/frontend-process-mode.test.js`（+4 用例：卡片渲染、作者默认链、保存 payload、非法值拦截）。

## 边界与不做

- 触发阈值与 context-guard 一次性锁定语义不动。
- memo / plain agent 宿主的同构推广不动（变换接口保持宿主无关，验证后统一下沉）。
- 手动精简页（统一精简页面）与编程小助手会话的接续策略不动，仍走组合 / 纯 trim / 纯摘要既有入口。

## 验证

- 框架仓 `packages/core` trim-transcript 32 用例全绿 + core build 通过。
- Claw 仓 `test:core` 全量通过（含新增 20 用例）。
- 前端卡片渲染 / 保存链路经 sandbox 测试覆盖（含用户覆盖压过作者默认的判定链断言）。
- 未验证项：真实 LLM 升级档摘要的端到端接力（需运行期观察 adaptive 日志 `[adaptive_rotation] tier=... ratio=...` 与 handoff meta）。

## 修订（2026-11-23）：工具保护面改按批计，纯精简上界 0.4

本轮只动 Claw 产品层的定档参数与策略装配，框架引擎和三个官方变换不变。

**保护面按批计。** 原策略以「调用」为单位保留最近 5 次工具调用：一次并行读多个文件时，最后一批会按调用数被切掉一部分，接续后读到一半的调查无法拼回。改为按批（一条 assistant 消息连同其工具调用为一批，批内调用与结果一起保留）：

- 策略字段 `keepRecentToolBatches`，默认 5 批（常量 `ROTATION_KEEP_RECENT_TOOL_BATCHES`，定义在 `handoff-package.js`）。
- `resolveTrimToolBatchPolicy` 从会话末尾倒数 N 条带工具调用的 assistant 消息，统计这些批一共包含多少调用，换算成框架既有的 `keepRecentToolCalls` 预算写进 policy。框架侧不需要新字段，落盘 handoff 里仍是调用数预算。
- 不含工具调用的 assistant 消息不占批数。

**纯精简档准入 0.5 → 0.4。** `ADAPTIVE_DEFAULTS.appendSummaryRatio` 下调。字符比是「裁剪后字符 ÷ 原始字符」，比值越小说明裁剪越彻底；上界下调把一部分原本留在零 LLM 成本档的会话推向带摘要的追加档，用一次摘要调用换取调查结论的留存。0.4 作为起步值，参数仍不进配置页。

**同步面。** `thread-rotation.js` 的 trim 档下发 `keepRecentToolBatches`，adaptive 档不再预置工具预算（由编排层统一换算，避免声明档与试探档两套口径）；Coder 策略卡片文案改为「最近五批工具调用（含配对结果）」与 40%；`test/adaptive-rotation.test.js` 增加批预算用例（同批多工具、五批边界、未声明时不改写策略），`test/coder-rotation-e2e.test.js` 的 fixture 改为含同批多工具的六批调用，断言调用与结果成对重放。

**已知边界。** 一批内若没有任何带 id 的调用，不计入批数；单批调用数超过 2000 时，框架的调用数归一化会截到 2000，实际保留批数可能少于 5。两者在真实会话中都不出现。

**增强开关（2026-11-23，同批落地）。** 策略之外，纯精简与纯摘要各有一个会话级开关，由会话控制面板按当前选中的策略呈现：

- 纯精简 + `attachSummary`：裁剪结果末尾追加一份摘要。执行面直接复用组合变换（`appendSummary` 路径，`TrimTranscriptWithSummaryTransformation`），不新增变换。
- 纯摘要 + `attachRecentUserInput`：摘要包附带用户最近输入的原文（`appendix`，最多 3 条、2000 字符），runtime 经 `HandoffSeedFeature` 的 `appendix` 通道以 system reminder 注入——不改 seed 骨架、不计入 seed 账目、不占 turn 编号空间（ADR-0048 的锚位语义不受影响）。
- 两个开关是会话级事实：`ContextGuardFeature` 的 `captureState` / `restoreState` 迁移它们，`context_guard_event` 与 `context_guard_control` 双向携带，手动恢复按请求携带值执行。
- 产物字段只在启用时出现（`handoff.appendix`），未启用时包形态与之前逐字节一致。

**未纳入本轮。** 按工具名倾斜的保留预算（read 多留、执行类少留）需要框架提供按名分配的预算能力，本次不做。

## 修订（2026-12-05）：自适应取消纯精简档，收成两档

**新阶梯。** 试探 trim 后按同一字符比两分派：`ratio ≤ 0.4` 走「精简加追加摘要」（框架官方组合变换），`ratio > 0.4` 走「纯摘要」（summarized-nine-section，试探 seed 弃用）。边界值归低档、非有限值按 0 处理落低档的约定不变。纯精简档（`exportHistoryOnlyHandoffPackage`）从自适应编排中移除；显式「精简优先」策略仍然走它。

**原因。** 纯精简接续之后，新会话对被裁掉的那部分旧内容一无所知。两档都带摘要后，这个口子不再出现。

**参数变化。** `ADAPTIVE_DEFAULTS` 删掉 `appendSummaryRatio`，`pureSummaryRatio` 由 0.8 改为 0.4（常量名保留，语义仍是「超过它走纯摘要」）。阶梯参数仍不进配置页。

**影响。**

- 原先落在纯精简档、也就是工具输出占比高的会话（试探比 ≤ 0.4），现在落到精简加摘要档，多一次摘要模型调用。这是本轮明确的代价：用一次调用换调查结论的留存。
- 「摘要模型失败即 `rotation_failed`、不隐式降级」的语义现在覆盖自适应的全部档位——此前纯精简档不调模型，因此不受该语义影响。
- 需要零模型调用时显式选「精简优先」（会话控制面板或配置声明的 `strategy: 'trim'`）。

**范围。** 所有声明 `adaptive` 的工作空间一并生效（定档与编排是共享逻辑，`server/context-continuity/adaptive-rotation.js`）。APP 级策略枚举三选一不变。

**同步面。**

- 测试：`test/adaptive-rotation.test.js` 边界与非有限值用例改判两档、分派用例组标题与断言同步、`stubExecutors` 去掉 `exportHistoryOnly`；`test/coder-rotation-e2e.test.js` 场景 A 改为会话级策略载荷 `trim` 取得零模型的全链成功、场景 B 注明落在纯摘要档、场景 D 夹具换成 tool-heavy（断言 `ratio < 0.4`）；`test/thread-rotation.test.js` 的 `adaptive.tier` 夹具与断言改为 `trim-summary`。
- 界面文案：`public/src/panel-plugins/session-controls.js` 与 `public/src/modules/ph-settings.js` 的自适应卡片描述改为两档口径。
- 工单：[2026-12-05 自适应接续两档化与「精简优先附带摘要」配置项](2026-12-05-adaptive-rotation-two-tier.md)。
