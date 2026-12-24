# ADR 0040: 编程小助手上下文守卫三态化与过界自动接续

日期：2026-11-03
状态：已接受（2026-11-04 修订：缺省档翻转为自动接续，见决策 1 末条；2026-12-04 修订：配置声明静态化、用户配置改经框架按名绑定送达、配置面取自声明，见决策 8；2026-12-05 修订：manifest 新增 `attachSummary` 配置初值，见决策 9；2026-12-12 修订：过界瞬间只清队列，撤销继续权移到 StepFinish，见决策 10）

## 背景与问题

ADR-0032 决策 2 末条预留：「上下文阈值自动接续（coder 的 ContextRotationTriggerFeature 同构）与 adaptive 轮换策略为后续独立决策；本 ADR 期间上下文提醒沿用 context-guard 既有提示。」

此前编程小助手的上下文守卫（context-guard badge）只有两态（关闭 / 自动打断）：过界后依赖人工精简或人工批准继续。coder 已有完整的过界自动接续（过界 → 工具结果落地后打断 → 服务端 thread-rotation 执行线程接力），编程小助手作为线程宿主却用不上。本 ADR 关闭该预留：守卫升级为三态，第三档「自动接续」复用 coder 的接力链路。

## 决策

### 1. badge 三态：关闭 / 自动打断 / 自动接续

- **循环点击**：关闭 → 自动打断 → 自动接续 → 关闭；控制载荷从布尔 `armed` 换为 `{mode, strategy}`；
- **allowRotation 是装配能力声明**：编程小助手（线程宿主）装配传 `true`；agent-studio 不声明（会话非线程宿主，无接力事务可走）→ badge 两态循环、配置初值 `rotate` 被钳制为 `interrupt`。**（2026-12-04 修订：badge 与控制面仍按能力两态，manifest 恒为三态静态声明，不随装配能力裁剪——见决策 8。）**
- interrupt 态保险丝语义保持：触发不翻转手动选择；触发后拦截机器唤醒直到人工输入，人工输入即视为批准继续，本次越界期间不再拦截；用量回落阈值下方后再次越界重新触发。
- 缺省档（2026-11-04 修订）：新对话无快照、配置层未显式声明 mode 时的初值随装配能力取值——线程宿主（allowRotation: true，编程小助手）默认「自动接续」，非线程宿主默认「自动打断」；会话内切换仍经快照随会话持久化。coder / memo 的 ContextRotationTriggerFeature 零配置零影响。**（2026-12-04 修订：本条的「配置层显式 mode 优先级」改由决策 8 的按名绑定送达实现；旧布尔 `enabled` 兼容读取已被取代——存量值由一次性配置迁移处理，迁移后新代码不识别、不兼容。）**

### 2. rotate 态 = coder 同构的接力链路，coder/memo 零改动

过界 → 工具结果落地后打断本轮（与 interrupt 共用触发时机）→ 本轮完全结束（CallFinish）时上报 `/protoclaw/context_guard_event`（载荷携带会话级策略）→ 服务端 thread-rotation 执行线程接力（挡板 → 变换 → successor → head 接续推进）。coder 的 `ContextRotationTriggerFeature`（无控制面版本）与 memo 链路保持原样。

### 3. 策略判定链：会话级优先

thread-rotation 的策略解析变为：**事件载荷中的会话级策略（三枚举值之一）> APP 级判定链（resourcePolicy 用户覆盖 > metadata 作者默认）> 组合语义（未声明，memo 形态）**。非枚举载荷值视为未携带，回落 APP 级判定链。策略每次接力现读，改选择对下一次接力即时生效。

### 4. mode / strategy 会话级持久化与继承

`{mode, strategy}` 经 feature 快照持久化（`captureState` / `restoreState`）+ `declareContinuity` 接续转移（model-selection 同款机制）：同会话重启恢复、线程接力继承、分支继承（框架默认语义）；trip 事实、越界事件闩锁、拦截状态是一次性尽职数据，不迁移，successor 全新一轮。

### 5. 失败语义：人工输入节流，不自动重试

接力事务失败（变换 / 存储 / successor 就绪）时：线程落 `rotation_failed` 信号、挡板显式收敛回旧 head、过界 runtime 退役（coder 同语义——留着只会接收注定超限的投递）。下一次人工输入重启 runtime 后的**首次过界观测**会再次上报重试：重试节奏由人工输入节流，不存在无人值守的自动重试循环。失败后不可能「拦在旧 runtime 等人工输入」——接力尝试先停 runtime，旧 runtime 不再存活。

### 6. 提示收敛：接续过程提示只保留顶栏一个

- rotate 触发**零新增 toast**：接续过程由顶栏「上下文接力中…」既有线程提示承载；
- interrupt trip 的打断 toast 保留（trip 记录携带触发时的 `mode` 快照，rotate trip 不弹）；
- 会话控制面板最上方新增接续策略选择器（自适应 / 纯精简 / 纯摘要，与 coder 面板同标签），仅守卫可用且 allowRotation 的会话显示，写经 `context_guard_control {strategy}`，应答回填 badge 缓存；
- ~~全局系统 feature 配置（system-feature-config 内联副本）同步三态声明，旧布尔值（`enabled: true/false`）兼容读取。~~ **（2026-12-04 修订取代：内联副本与 `enabled` 兼容均已删除，配置面改取守卫自声明，见决策 8。）**

### 7. 会话面板的接续增强开关（2026-11-23 修订）

策略三选一之外，纯精简与纯摘要各加一个会话级开关，面板只在选中对应策略时呈现：纯精简可选「附带摘要」（复用组合变换，等价于既有 appendSummary 路径）；纯摘要可选「附带最近用户输入」（摘要包写 `appendix`，runtime 经 `HandoffSeedFeature.appendix` 以 system reminder 注入，不改 seed 骨架、不计 seed 账目）。

档位标签统一为「自适应 / 精简优先 / 摘要优先」（枚举值 `adaptive` / `trim` / `summary` 不变）。两个开关与 `{mode, strategy}` 同层：随 feature 快照持久化、随 `declareContinuity` 迁移，`context_guard_control` 与 `context_guard_event` 双向携带，手动恢复（`resumeRotation`）按请求携带值执行。`attachSummary` 只在 `strategy='trim'`、`attachRecentUserInput` 只在 `strategy='summary'` 下被消费，自适应档忽略两者。

### 8. 配置声明与送达（2026-12-04 修订）

修复计划：[2026-12-04-context-guard-config-binding](../plans/2026-12-04-context-guard-config-binding.md)。起因是一次真实失效：配置界面能选「接近上限时」与「接续策略」，实际行为恒为「自适应」。

四条约定在本守卫上的落点：

1. **配置键 = feature 运行时名**。配置队列顶层按 featureName 分桶，这个 featureName 就是 `AgentFeature.name`。守卫的键名是 `context-guard`；旧配置面内联清单里的 `contextGuard` 是 2026-07 诞生时的驼峰，2026-08-24 装配改读 `merged['context-guard']` 后两侧分叉，守卫从此回落缺省档。
2. **用户可配字段只经框架按名绑定送达**。`mode` / `strategy` 不再经构造参数：框架 `initSingleFeature` 按运行时名从 `config.features` 取出同名配置放进 `ctx.featureConfig`，守卫在 `onInitiate` 里读它。构造参数（`ContextGuardConfig`）只保留装配事实：`allowRotation`、`contextLength`、`compressRatio`、`agentId`、`sessionId`、`serverOrigin`。~~`attachSummary` / `attachRecentUserInput` 是会话级开关，只经控制面与快照流转。~~ **（2026-12-05 修订：`attachSummary` 部分被决策 9 取代——它现在也是配置项，作为新对话的初值；`attachRecentUserInput` 仍是纯会话级开关。）**
3. **配置声明是静态声明**。`getFeatureManifest()` 恒为三态（`mode` + `strategy` + `attachSummary`，第三项见决策 9），不再按 `allowRotation` 裁剪；装配能力只约束运行时行为（构造初值、`onInitiate` 配置应用、`setMode`、`restoreState` 四处把 `rotate` 钳制为 `interrupt`），并在声明文案里说明。这样通用配置面（无参构造）也能拿到完整的三态声明。
4. **配置面只取 feature 自声明**。`/protoclaw/system_feature_manifests` 的条目来源按**实例形态**识别（类语法或 `prototype` 自有属性不可写 → 无参构造 → 实例 `name` + `getFeatureManifest().settings.properties`），不再按类名 `/Feature$/` 过滤——`declareContinuity` 包装后导出类是 `ContinuityAware`，按类名过滤认不出守卫，历史上因此维护了一份手抄副本。普通函数导出一律不调用（八个来源里有 160 个普通函数导出，带 `new` 即执行其函数体）。

初始化时序保证：`ensureFeatureTools()` 幂等且 `onInitiate` 只执行一次；恢复路径与新会话路径都在运行时就绪前先执行它，所以面板能查到状态时初值已是配置值。恢复场景下 `declareContinuity` 包装器在 `onInitiate` 之后重放快照缓冲，快照值不会被配置初值覆盖（快照是会话级选择，优先于配置）。

### 9. `attachSummary` 升级为配置项（2026-12-05 修订）

工单：[2026-12-05 自适应接续两档化与「精简优先附带摘要」配置项](../plans/2026-12-05-adaptive-rotation-two-tier.md)。此前「精简优先附带摘要」只能在会话控制面板里逐会话切换，新对话永远是关闭态——想要默认带摘要的用户每个新会话都要点一次。

- **manifest 新增 `attachSummary`**：`type: 'boolean'`、`default: false`、`title: '精简优先附带摘要'`、`showWhen: { property: 'strategy', values: ['trim'] }`。分区 `properties` 顺序为 `mode`、`strategy`、`attachSummary`（依赖先于被依赖者）。
- **它是新对话的初值来源**：经框架按名绑定在 `onInitiate` 送达（与 `mode` / `strategy` 同一规则：布尔值才覆盖初值，非布尔值忽略）。默认不带摘要。
- **优先级不变**：快照是会话级选择，由 `declareContinuity` 包装器在 `onInitiate` 之后重放，优先于配置；会话内切换（控制面 `set`）只影响当前会话，不改配置。
- **`attachRecentUserInput` 不加配置项**：它仍是纯会话级开关，只经控制面与快照流转（本轮不做，见工单「不在范围内」）。
- **配置编辑器的 `showWhen` 改为传递求值**：依赖控件所在行隐藏时，依赖它的字段一并隐藏（`attachSummary` 依赖 `strategy`，`strategy` 又依赖 `mode`）；此前只按依赖值单级判定，`mode` 改离「自动接续」后 `strategy` 行隐藏而 `attachSummary` 行仍显示。可见性判定抽成同模块导出纯函数 `resolveShowWhenVisibility`。

### 10. 过界瞬间不撤销继续权（2026-12-12 修订）

决策 2 的「工具结果落地后打断」在 2026-12-04 到 2026-12-12 之间失效。守卫与仲裁器的调用约定如下。

- **起因**：`26e41c1b`（ADR-0066）让 `CallArbiter.interruptActive` 立刻撤销本轮继续权，在途执行段随之中止。守卫按 2026-10-10 的设计在过界瞬间调用它，本意只是退回排队消息。结果是过界那一步已发出的工具调用全部不执行，结果写成 `Interrupted by user`。按 `context-handoffs` 接续包及其源会话快照统计，2026-12-04 至 2026-12-12 的 185 次带工具调用的自动接续里有 182 次如此。
- **过界瞬间只清队列**：守卫调用 `clearQueued(reason, { cause })`。当时排队的消息立即退回，rotate 态给它们带上 `context_rotation`。
- **StepFinish 才撤销继续权**：本步的工具调用执行完、结果写入上下文后，守卫调用 `interruptActive(reason, { cause })`。这次调用撤销本轮继续权、退回过界之后才排进来的消息，并发出 `interrupted` 通知。订阅这个通知的宿主因此晚一个工具阶段得知接续，仍早于轮次收尾。没有仲裁器的装配（plain agent）沿用 `agent.interrupt(cause)`。
- **回归测试**：`test/context-guard-trip-lets-tools-finish.test.js` 用真实 Agent、真实 `CallArbiter` 和真实守卫 feature，断言过界那一步的工具调用执行完、本轮以接续原因取消、过界后到达的消息不再开新轮次。

## 影响

- ADR-0032 决策 2 末条预留正式关闭；该 ADR 其余决策不变。
- 手动接续入口（`/trim` `/summary` 与精简页）不受影响：策略选择器只驱动自动接续，不兼作手动接续参数。
- 远程旧版 runtime 的 `{armed}` 布尔状态回报由前端映射为两态基线（rotate 能力未知按无处理）。
- 2026-11-23 修订新增两个会话级增强开关（决策 7）：涉及 `local-features/context-guard/src/index.ts`、`server/routes/agent-lifecycle.js`、`server/routes/session.js`、`server/thread-control/thread-rotation.js`、`server/thread-control/thread-routes.js`、`server/routes/session-handoff-helpers.js`、`server/context-continuity/summarized-handoff.js`、`server/shared/handoff-payload.js`、`scripts/run-prebuilt-agent.js`、`public/src/modules/context-guard-toggle.js`、`public/src/panel-plugins/session-controls.js`。
- 2026-12-12 修订（决策 10）：涉及 `local-features/context-guard/src/index.ts`、`local-features/context-guard/test/smoke.test.ts`、`test/context-guard-trip-lets-tools-finish.test.js`、`test/coder-job-rotation-resume.test.js`（头注释）。
- 涉及：`local-features/context-guard/src/index.ts`、`server/thread-control/thread-rotation.js`、`server/routes/session.js`（事件策略载荷）、`server/routes/agent-lifecycle.js`（控制载荷）、`public/src/modules/context-guard-toggle.js` / `runtime-status.js` / `session-controls-panel.js` / `chat-context-bar.js`、`prebuilt-agents/official/programming-helper/agent.js`、`prebuilt-agents/official/agent-studio/agent.js`、`server/routes/system-feature-config.js`。
