# 自适应接续两档化与「精简优先附带摘要」配置项：工单

> 2026-12-05。两件事一次做完：自适应接续从三档收成两档；上下文守卫（`context-guard`）的配置声明新增「精简优先附带摘要」。
> Coder 实施，派发方验收；验收记录（第 4 节）由派发方填写，Coder 不要改本文件。
> 关联：[ADR-0040](../adr/0040-context-guard-tri-state-auto-rotation.md)、[2026-10-18 Coder 自适应接续](2026-10-18-coder-adaptive-rotation.md)、[2026-12-04 守卫配置接回按名绑定](2026-12-04-context-guard-config-binding.md)。

## 1. 需求（已与用户确认）

1. **自适应两档。** 试探比（裁剪后字符量 ÷ 原始字符量）不超过 0.4 走「精简加追加摘要」，超过 0.4 走「纯摘要」；取消纯精简档。自适应是共享逻辑，所有声明它的工作空间一并生效。
2. **新增配置项。** 守卫 manifest 增加 `attachSummary`（界面名称「精简优先附带摘要」），决定新对话里「精简优先」默认带不带摘要；默认不带摘要。

要解决的问题：纯精简档接续之后，新会话对被裁掉的那部分旧内容一无所知。自适应的两种结果都带摘要后，这个口子不再出现。

## 2. 现状（2026-12-05 核实；行号对应 HEAD `0805e836`，改前以实际文件为准）

- 定档与编排都在 `server/context-continuity/adaptive-rotation.js`：`ADAPTIVE_DEFAULTS = { appendSummaryRatio: 0.4, pureSummaryRatio: 0.8 }`；`decideAdaptiveTier` 返回 `trim` / `trim-summary` / `summary`；`runAdaptiveRotationHandoff` 三分派，`executors` 是测试缝。全仓唯一调用点是 `server/routes/session-handoff-helpers.js` 的 adaptive 分支（88–106 行），该分支不透传 `llm`，所以经线程接力进入的自适应没有模型注入缝。
- 守卫配置声明在 `local-features/context-guard/src/index.ts` 的 `getFeatureManifest()`（267–303 行），只有 `mode`、`strategy` 两项；`onInitiate`（312–330 行）只读这两项。`attachSummary` 目前只是会话级开关：构造初值 `false`，经控制面与快照流转，`restoreState`（596 行）回放快照值。
- 配置编辑器 `public/src/modules/feature-config-editor.js` 已支持 `type: 'boolean'`（复选框，`readInputValue` 回读布尔值）与 `showWhen`。`attachShowWhen`（473–497 行）只看单级依赖的值：某个字段依赖的控件所在行被隐藏时，这个字段不会跟着隐藏。
- 描述旧阶梯的界面文案只有两处（`public/src` 下按 `40%|80%|逐级|trim 档|纯摘要` 检索）：`public/src/modules/ph-settings.js` 626–628 行（Coder 策略的自适应卡片）、`public/src/panel-plugins/session-controls.js` 266 行（会话控制面板的自适应卡片）。没有测试断言这两段描述文本。
- 开工时工作区：分支 `main`，HEAD `0805e836`，除本文件外干净。

## 3. 工单

### 3.1 A 部分：自适应两档

**A1 `server/context-continuity/adaptive-rotation.js`**

- `ADAPTIVE_DEFAULTS`：删除 `appendSummaryRatio`，`pureSummaryRatio` 改为 `0.4`。常量名保留（语义仍是「超过它走纯摘要」）。
- `decideAdaptiveTier(ratio, { pureSummaryRatio })`：`value > pureSummaryRatio` 返回 `summary`，否则返回 `trim-summary`。非有限值仍视为 0，落到低档；边界值归低档的约定不变。
- `runAdaptiveRotationHandoff`：删除 `tier === 'trim'` 分支、`executors.exportHistoryOnly` 测试缝，以及 `exportHistoryOnlyHandoffPackage` 的 import（该函数在 `session-handoff-helpers.js` 的显式精简路径上仍在用，只从本模块移除）。`trim-summary`、`summary` 两个分支、试探、比例计算、日志行都不动。
- 注释同步：文件头的阶梯说明（改为两档、「两条 handoff 产物路径」）、`decideAdaptiveTier` 的边界说明、`runAdaptiveRotationHandoff` 的 JSDoc（「两分派」「两档执行器注入」）、124–125 行关于试探策略与产物策略同面的说明。

**A2 只改注释，逻辑不动**

- `server/routes/session-handoff-helpers.js` 86–87 行（「复用下方三条既有产物路径」）与 285 行（「（trim / trim-summary / summary）」）。
- `server/thread-control/thread-rotation.js` 188–191 行（`adaptive.tier` 的取值列表改为 `trim-summary` / `summary`）。

**A3 测试**

`test/adaptive-rotation.test.js`：

- 边界用例：`0` 与 `0.4` 归 `trim-summary`；`0.400001`、`0.8`、`1` 归 `summary`。
- 非有限值用例：三种非有限值都归 `trim-summary`，标题里的「trim tier」同步改。
- 分派用例组（标题「三档复用既有产物路径」改为「两档…」）：
  - `stubExecutors()` 删除 `exportHistoryOnly` 与 `calls.history`。
  - 「tool-heavy context (low ratio)」：档位 `trim-summary`，`ratio < 0.4`，`trimWithSummary` 与 `writeTrimWithSummary` 各 1 次，`summarized` 0 次。
  - 「the tier ratio uses the batch policy…」：按批留之后比例升过 0.4，档位改为 `summary`，`summarized` 1 次、`trimWithSummary` 0 次；注释同步。
  - 「middle band…」用例的阈值参数改为 `{ pureSummaryRatio: 2 }`，断言不变，标题改为与低档相符。
  - 「ratio above the pure-summary threshold…」不变。
  - 「empty context (ratio 0)」：档位 `trim-summary`，`trimWithSummary` 1 次；标题改为「落到低档」。

`test/coder-rotation-e2e.test.js`（每条改法后附原因，按此执行）：

- 文件头注释（1–21 行）：把「trim 档本身零 LLM」的描述改成与两档一致——显式「精简优先」仍零模型调用；自适应两档都要调摘要模型。
- **场景 A（214–275 行）改为「会话级策略载荷 trim + tool-heavy 上下文 → 全链成功」**：调用改为 `rotationService.handleContextGuard(AGENT_ID, sessionId, 'trim')`（第三个参数是会话级策略载荷，优先于 APP 级判定链，见 `test/thread-rotation.test.js` 的「session strategy payload wins」用例）。`describe` / `it` 标题与 257–259 行关于 `endKind` 的注释同步（声明即实际，`endKind` 记 `trim`）。其余断言不动。
  - 原因：这一场景原先靠「自适应 + tool-heavy 定档到纯精简」取得零模型的全链成功。纯精简档取消后，自适应两档都要调摘要模型，而线程接力这条全链路没有模型注入缝，零模型的全链成功只能经显式「精简优先」取得。
- **场景 B（277–310 行）**：夹具不变，注释改为「长对话主体使试探比超过 0.4，落在纯摘要档」。断言预期不变——两档都要摘要模型，没有模型预设时同样失败。
- 场景 C、E 不动。
- **场景 D（339–416 行）**：两个用例的夹具都从 `buildMixedMessages()` 换成 `buildToolHeavyMessages()`（试探比低于 0.4，落在精简加摘要档），注释同步。第一个用例的比例断言改为 `ratio < 0.4`；`handoff.policy.keepRecentToolCalls` 对 tool-heavy 夹具仍是 6（最近五批的调用是 `fix-1-1`、`fix-1-2`、`fix-2-1`、`fix-3-1`、`fix-4-1`、`fix-5-1`），把这组 id 写明，不再借用 `MIXED_RETAINED_TOOL_IDS`。其余断言不动。第二个用例（模型失败重试 3 次后抛出）只换夹具。
  - 原因：mixed 夹具的试探比在 0.5–0.8 之间，现在落在纯摘要档。纯摘要路径（`exportSummarizedHandoffPackage` → `runInProcessSummary`）只走模型预设解析，不接受注入的 `llm`，在本文件「无模型预设」的装配下必然失败。纯摘要档的定档由 `test/adaptive-rotation.test.js` 覆盖。
- 换档后若有断言失败，先查明原因再改；不得为了变绿放宽或删除断言。

`test/thread-rotation.test.js` 371–387 行：注释「实际可能定档到 trim / trim-summary / summary」改为两档；夹具里的 `adaptive: { tier: 'trim', ratio: 0.013 }` 改为 `tier: 'trim-summary'`，断言与失败提示同步。这一用例是「自适应的实际档位写进 `endKind`」现在的唯一覆盖。

### 3.2 B 部分：配置项

**B1 `local-features/context-guard/src/index.ts`（`ContextGuardFeatureInner`）**

- `getFeatureManifest()`：`properties` 新增 `attachSummary`；分区的 `properties` 顺序为 `mode`、`strategy`、`attachSummary`。

  ```ts
  attachSummary: {
    type: 'boolean',
    title: '精简优先附带摘要',
    description: '仅接续策略为「精简优先」时生效：新对话默认在裁剪结果末尾追加一份摘要，接续后不必重读调查过程，每次接力多一次模型调用。这是新对话的初值，会话控制面板里可以单独切换。',
    default: false,
    showWhen: { property: 'strategy', values: ['trim'] },
  },
  ```

- `strategy` 的 `description` 改为：「自动接续时如何整理上下文：自适应按需在精简加摘要与纯摘要之间选择；精简优先只裁剪旧内容，默认不额外调用模型；摘要优先压成一份摘要。可在会话内切换，下一次接续生效。」
- `onInitiate`：在现有读取之后加一行——`record.attachSummary` 是布尔值时才覆盖初值（与 `mode` / `strategy` 同一规则：非法或缺省字段保持初值）。日志对象里加 `attachSummary: this.attachSummary`。
- 注释同步：类头注释（40–43 行，现写「attachSummary / attachRecentUserInput 是会话级开关，只经控制面与快照流转」）、`onInitiate` 的 JSDoc、`ContextGuardStatus.attachSummary` 的注释（69 行）。写清三层关系：配置是新对话的初值；快照是会话级选择，由 `declareContinuity` 包装器在 `onInitiate` 之后重放，优先于配置；会话内切换只影响当前会话。
- `ContextGuardConfig`、`restoreState`、控制面校验都不动。**不要**给 `attachRecentUserInput` 加配置项。

**B2 `prebuilt-agents/official/programming-helper/agent.js`** 306 行注释：用户可配字段改为「mode / strategy / attachSummary」。逻辑不动（按名绑定由框架完成）。

**B3 测试**

- `local-features/context-guard/test/smoke.test.ts`：
  - 「declares the manifest statically…」（432 行）：属性键恰为 `mode`、`strategy`、`attachSummary`，顺序一致；`attachSummary` 的 `type` 是 `boolean`、`default` 是 `false`、`showWhen` 是 `{ property: 'strategy', values: ['trim'] }`；无参构造与 `allowRotation: true` 构造的 manifest 仍深相等。
  - 「onInitiate applies the user config…」（208 行）：加 `attachSummary: true` 生效的断言。
  - 「onInitiate ignores illegal values…」（237 行）：加非布尔值（如字符串 `'true'`、数字 `1`）被忽略、保持 `false` 的断言。
  - 「restored snapshot wins over the config initial value…」（251 行）：扩展到 `attachSummary`——配置为 `true`、快照为 `false` 时恢复为 `false`；反向也覆盖一次。
- `test/system-feature-manifests.test.js` 82–88 行：标题与断言改为三个属性；加 `attachSummary` 的形态断言。
- `test/ph-context-guard-assembly.test.js`：`GUARD_OVERRIDES` 加 `attachSummary: true`；「装配工厂产出…」用例加断言 `getStatus().attachSummary === false`（构造期不落用户配置）；「框架按名绑定 + 守卫 onInitiate…」用例加断言 `status.attachSummary === true`。这条链路经过真实的配置队列、清单工厂、框架绑定与守卫 `onInitiate`。
- 守卫的 feature 测试经 `npm run test:features` 运行；定向跑法：`npm run build:local-features` 后 `node --test local-features/dist/context-guard/test/smoke.test.js`。

**B4 `public/src/modules/feature-config-editor.js` 的 `attachShowWhen`（473–497 行）：条件显示改为传递求值**

- 现状问题：字段只看依赖控件的值。新字段依赖 `strategy`，而 `strategy` 自己依赖 `mode`。当 `strategy` 已选「精简优先」、用户把「接近上限时」改离「自动接续」时，`strategy` 行隐藏，`attachSummary` 行却还显示。按代码阅读判断，未在界面上实测。
- 要求：依赖控件所在的行处于隐藏状态时，依赖它的字段一并隐藏；依赖行重新显示后，字段按依赖值重新决定。单级依赖的行为保持不变。
- 建议做法（可自行选更简单的等价实现）：把逐控件绑定的 `update` 换成一个共用的 `refresh`，按 `watchMap` 的插入顺序遍历（依赖先于被依赖者，与分区属性顺序一致），对每个控件取 `ctrl.closest('[data-showwhen]')` 判断其所在行是否 `display: none`，再决定字段显示；每个控件 `change` 时调用 `refresh`，绑定完成后调用一次。改动限定在这个函数内。
- 测试：在 `test/feature-config-editor-labels.test.js`（已有 `createFeatureConfigEditor` 的装载路线）补用例，manifest 用 `mode`（select）→ `strategy`（select，依赖 `mode=rotate`）→ `attachSummary`（boolean，依赖 `strategy=trim`）：
  1. `mode=rotate`、`strategy=trim`：两行都显示；
  2. 把 `mode` 改为 `interrupt`：`strategy` 行与 `attachSummary` 行都隐藏；
  3. 改回 `rotate`：`strategy` 行显示，`attachSummary` 行按 `strategy` 的值决定；
  4. 初次渲染时 `mode=interrupt`、`strategy=trim`：两行都隐藏。
- 若该文件的夹具提供不了可操作事件的 DOM，说明原因，并改用最小可行方案（例如把可见性判定抽成同模块导出的纯函数并补单测），在报告里写明取舍。不要为此引入新的 DOM 依赖。

### 3.3 C 部分：文案与文档

**C1 界面文案**

- `public/src/panel-plugins/session-controls.js` 266 行，自适应卡片描述：
  - 中文：`先试探精简效果，再决定精简加摘要还是纯摘要`
  - 英文：`Probe the trim yield first, then trim with a summary or summarize outright`
- `public/src/modules/ph-settings.js` 626–628 行，Coder 策略的自适应卡片：
  - 中文：`默认。先精简并保留最近五批工具调用（同批调用及其结果一起留），再按压缩效果定档：裁剪后不超过 40% 用精简加追加摘要，超过 40% 只保留摘要。`
  - 英文：`Default. Trim first, keeping the last five tool-call batches (all calls in a batch and their results); the yield picks the tier: at or below 40% keeps the trim with an appended summary, above 40% keeps the summary only.`
- 两处的「精简优先」「摘要优先」卡片不动：Coder 没有附带摘要开关，「不生成摘要，无额外模型开销」仍然准确。

**C2 文档**

- `AGENT.md` 202 行：「试探 trim 定档三路分派」改为「试探 trim 定档两路分派（精简加摘要 / 纯摘要）」。
- `docs/plans/2026-10-18-coder-adaptive-rotation.md`：文末追加「修订（2026-12-05）：自适应取消纯精简档，收成两档」一节，写法参照文末 2026-11-23 的修订节。正文里的旧阶梯保留，作为当时的记录。内容：新阶梯；原因（第 1 节的问题）；参数变化（`pureSummaryRatio: 0.4`，`appendSummaryRatio` 删除，仍不进配置页）；影响（原先落在纯精简档、也就是工具输出占比高的会话，现在多一次摘要模型调用；「摘要模型失败即 `rotation_failed`、不隐式降级」现在覆盖自适应的全部档位；需要零模型调用时显式选「精简优先」）；范围（所有声明 `adaptive` 的工作空间）；同步面（A3 的测试改法、C1 的文案、本工单链接）。
- `docs/adr/0040-context-guard-tri-state-auto-rotation.md`：
  - 状态行追加「2026-12-05 修订：manifest 新增 `attachSummary` 配置初值，见决策 9」。
  - 决策 8 第 2 条「`attachSummary` / `attachRecentUserInput` 是会话级开关，只经控制面与快照流转」处，用加粗修订注标注 `attachSummary` 部分被决策 9 取代（写法参照文内 2026-12-04 的修订注）。
  - 新增「决策 9」：manifest 新增 `attachSummary`（`boolean`、`default: false`、`showWhen` strategy=trim），是新对话的初值来源，经框架按名绑定在 `onInitiate` 送达，非布尔值忽略；优先级不变（快照优先于配置，会话内切换只影响当前会话）；`attachRecentUserInput` 不加配置项，仍是纯会话级开关；配置编辑器的 `showWhen` 改为传递求值。链接本工单。
- `guide/会话与上下文/上下文接续与精简.md`：
  - 27 行「自适应」改为：先试探精简效果，再在「精简加摘要」与「纯摘要」之间选择——裁剪后不超过原体积的 40% 用精简加摘要，超过 40% 用纯摘要；无论哪一档，接续结果都带摘要。
  - 31 行之后补一小段：「附带摘要」可以设成默认——在设置里找到上下文守卫的配置，接续策略选「精简优先」后出现「精简优先附带摘要」开关，它决定新对话的初值；会话面板里的开关只影响当前会话，优先于这个初值。**入口与分区名称先在代码里核实**（设置菜单里这项功能的叫法、守卫在配置面的显示名、分区标题），按界面实际文案写，不要凭印象。
- `guide/会话与上下文/上下文管理.md` 34 行末句改为：「默认的接续策略「自适应」同样以精简为先：先裁掉早期的工具活动，再按裁剪效果决定是精简加一份摘要、还是整段改成摘要。」

### 3.4 不在范围内

- `attachRecentUserInput`（「摘要优先附带最近用户输入」）的配置项。
- 策略枚举（三选一不变）、权限项 `contextRotationStrategy`、Coder 的 `ContextRotationTriggerFeature`。
- 手动精简 / 总结页面、memo 与 plain agent 宿主、未声明策略时的组合语义、框架仓库 AgentDev。
- 阶梯参数进配置页；`docs/release-notes/`（发版时编写）；`docs/plans/2026-12-04-context-guard-config-binding.md` 的验收记录（历史记录）。

### 3.5 约束

- 在 `D:\code\AgentDevClaw` 当前分支 `main` 直接工作。不提交、不推送、不建分支、不 stash、不使用 worktree。全部改动保留在工作区。
- 只修改 3.1–3.3 列出的文件。发现必须改清单之外的文件时，停在那一项，在报告里说明原因与建议，不要自行扩大范围。
- 不重启 Claw 服务、不杀进程：服务上有其他会话在运行。
- 不读写真实用户数据目录（`~/.agentdev/AgentDevClaw`）。测试沿用各文件已有的隔离数据根写法。
- 不要对含 `node_modules` 的目录树做递归删除（`rm -rf`、`git clean -fdx`、`git worktree remove --force`）：开发态的 `@agentdevjs/*` 是指向框架仓库的 junction，会穿透删除。
- 保留文件原有换行符（仓库里多数文件是 CRLF）。
- 注释与文档字符串用中文，沿用所在文件的风格，解释原因而不只是描述改动。
- 日志走既有通道（`adaptive-rotation.js` 的 `createClawLogger`、feature 的 `this.logger`），不新增 `console.log`。
- 测试用 `node:test` + `node:assert/strict`；不写真实 `sleep`；单文件墙钟控制在 1.5 秒内（子进程与真实 IO 放宽到 2 秒）。

### 3.6 验收命令与完成定义

按顺序执行，报告每条的真实结果（通过数 / 失败数 / 跳过数）：

```bash
npm run build:local-features
npm run test:file -- test/adaptive-rotation.test.js test/coder-rotation-e2e.test.js test/thread-rotation.test.js test/system-feature-manifests.test.js test/ph-context-guard-assembly.test.js test/feature-config-editor-labels.test.js test/frontend-session-controls-panel.test.js
npm run test:features
npm run test:core
npm run lint
npm run check:cycles
git diff --check
git status --short
```

完成定义：3.1–3.3 全部落地；相关测试按 A3 / B3 / B4 更新且全部通过；`test:core` 与 `test:features` 失败数为 0（存在与本工单无关的既有失败时，如实列出并给出判断依据，不得写成通过）；`lint` 无新增报错；`git status --short` 只多出 3.1–3.3 列出的文件与本工单；工作区保留全部改动、未提交。

### 3.7 最终报告

作为线程回复给出，包含：改动文件清单与每处改动的意图；关键取舍（场景 A / D 的改法、编辑器传递显示的实现方式、指南里入口名称的核实结果）；每条验收命令的结果；未验证项；注意到的风险。验收以 diff 与测试复跑为准，不以完成报告为准。

## 4. 验收记录

**结论：通过**（2026-12-05，派发方）。Coder 的改动与 3.1–3.3 一致，全部留在工作区、未提交；定向测试与 feature 测试全部通过；全量测试有 3 项失败，复跑后确认是运行环境里 `tar` 的实现不同造成的，与本次改动无关（4.3）。配置编辑器的显隐联动另外在真实浏览器里验证通过（4.4）。改动要重启 Claw 服务后才生效，重启后的目视确认还没有做（4.5）。

### 4.1 验收方式

Coder 线程 `wt-2d1eb42f-0df0-4aee-bd15-fbd6e157f5d2` 在最后的全量测试阶段中断，没有交出最终报告（原因见 4.5 第 2 条）。所以验收没有可依据的完成报告，做法是：逐文件核对 diff；由派发方复跑 3.6 的全部命令。

复跑经一个独立进程进行，它剥离了连接正式服务的环境变量，把每一步的输出和退出码落盘。这样做的原因是会话的命令环境会终止超过约 5 秒的 Shell 命令（4.5 第 2 条）。

### 4.2 命令结果

| 命令 | 结果 |
|---|---|
| `npm run build:local-features` | 退出码 0。产物 `local-features/dist/context-guard/src/index.js` 含 `attachSummary` |
| 7 个定向测试文件（3.6 第 2 条） | 80 项：80 通过，0 失败 |
| `npm run test:features` | 781 项：780 通过，0 失败，1 跳过。退出码 0 |
| `npm run test:core` | 7352 项：7344 通过，3 失败，5 跳过。退出码 1，失败归类见 4.3 |
| `npm run lint`（`eslint .`） | 退出码 1：2089 个错误、5894 个警告，分布在 59 个文件。59 个文件都不在本次改动范围内：`public/src/react-panels-dist/` 下的两个构建产物占 1404 个错误，其余分布在既有的测试文件和少量与本次无关的源文件（如 `public/src/modules/markdown-utils.js`）。对本次改动的 15 个源码文件单独运行 ESLint：0 个错误、4 个警告，4 个警告都在没有改动的行上（`prebuilt-agents/official/programming-helper/agent.js` 3 个，`server/routes/session-handoff-helpers.js` 1 个） |
| `npm run check:cycles` | 退出码 0 |
| `npm run check:frontend-globals` | 退出码 0 |
| `git diff --check` | 退出码 0 |
| `git status --short` | 20 个改动文件（337 行新增、133 行删除）都在 3.1–3.3 的清单内，未跟踪文件只有本工单。Coder 留在仓库根目录与 `test/` 下的 38 个临时文件已移入回收站 |

### 4.3 全量测试的 3 项失败

- **失败项**：`test/studio-repository-block.test.js` 的「只聚合用户仓库：tgz 入仓后出现包条目」「文件集不变时命中缓存（packages 同一引用），新增 tgz 后重扫」，`test/user-feature-mount.test.js` 的「collectScopeMountManifests 合并 repository 项 settings 并返回 extras 全集」。三处报错相同：`tar: Option --force-local is not supported`。
- **原因**：这两个测试的夹具用 `tar --force-local` 打包。`--force-local` 是 GNU tar 的选项。独立运行器从 PowerShell 环境启动，`tar` 解析到 Windows 自带的 `C:\Windows\System32\tar.exe`（bsdtar），它不支持这个选项。会话的 Bash 环境里 `tar` 是 Git 自带的 GNU tar 1.35，`test/studio-repository-block.test.js` 在 Bash 里单独运行时 3 项全过。
- **依据**：把 Git 的 `usr\bin` 放到 PATH 最前面后重跑这两个文件，分别是 3/3、37/37 通过，退出码都是 0；`cmd.exe` 在同一环境里把 `tar` 解析到 `C:\Program Files\Git\usr\bin\tar.exe`。失败点是测试夹具里的 tar 调用；本次改动没有触及这两个文件，也没有触及任何 tar 调用。
- **判断**：环境问题，与本次改动无关。它是既有的遗留：产品代码已经改用纯 Node 的 tgz 读写来避免这个问题（见 `server/shared/tgz-archive.js` 头注），这两个夹具没有跟着改。

### 4.4 配置编辑器的浏览器验证

B4 的 DOM 接线没有自动化覆盖：测试夹具没有 DOM 树，自动化只覆盖了纯函数 `resolveShowWhenVisibility`。派发方为此起了一个临时静态服务（验收后已删除），从磁盘提供真实的 `public/src` 模块，并用含 `attachSummary` 的清单响应编辑器的数据请求；在 Chromium 里按用户路径操作（点开自定义下拉，再点选项）。

| 场景 | 预期 | 结果 |
|---|---|---|
| 初次渲染：「接近上限时」为自动接续，「接续策略」为精简优先 | 「接续策略」行与「精简优先附带摘要」行都显示，复选框未勾选，文案正常 | 符合 |
| 「接近上限时」改为自动打断 | 两行都隐藏 | 符合 |
| 改回自动接续 | 两行重现 | 符合 |
| 「接续策略」改为摘要优先，再改回精简优先 | 「精简优先附带摘要」先隐藏，再重现 | 符合 |
| 初次渲染：「接近上限时」为自动打断 | 只显示「接近上限时」行 | 符合 |
| 点「接续策略」行的重置按钮（会重建这一行） | 重建后该行为「自适应」，「精简优先附带摘要」隐藏；在重建出来的下拉上改选精简优先，该行重现；没有重建的「接近上限时」行改为自动打断、再改回，两行随之隐藏、恢复 | 符合 |

保存请求与页面状态：

- 每次操作恰好发出一个 `PUT /protoclaw/feature_config/layer`。
- 勾选新开关时发出的是布尔值 `attachSummary: true`。
- 点重置时发出的内容不含被重置的键，其余键保留。
- 页面控制台 0 个错误。

验证页没有加载应用的样式表，所以这次只验证了 DOM 行为和请求内容，不包括视觉效果。

### 4.5 未验证项与遗留问题

1. **没有在正式服务上验证。** 改动涉及服务端模块、守卫的构建产物和前端脚本，要重启 Claw 服务才生效；任务期间没有重启。重启后建议到设置里目视确认「精简优先附带摘要」开关，并实际走一次自适应接续。
2. **会话的命令环境会终止超过约 5 秒的 Shell 命令。** 缺陷在框架仓库 `AgentDev/packages/shell-feature/src/bg-process-host.ts`：每条指令都挂一个 5 秒后终止托管进程的定时器（`COMMAND_TIMEOUT_MS`），收到回执时只兑现等待者、没有清除定时器（`waiters.shift()?.resolve(line)`），定时器到点后托管进程被终止，它登记的全部命令进程随之终止。前台和后台命令都受影响，工具还可能把被终止的命令报成退出码 0。这两行代码来自框架仓库 2026-12-04 19:37 的提交 `481855d`，当前框架 HEAD `bda65f7` 仍然带着它。Coder 的整轮测试因此反复中途退出，它改成逐文件扫描后，在验证阶段因模型请求超限（413）中断。修复位置在框架仓库（收到回执时清除对应定时器），修完需要重新构建并重启服务。
3. **`npm run lint` 的全仓结果不是全绿**（2089 个既有错误），不能直接当门禁用。判断「没有新增报错」时，对改动的文件单独运行更可靠。
4. **两个测试夹具依赖 GNU tar**（4.3）。在 `tar` 解析到 bsdtar 的环境里（例如从 PowerShell 或 cmd 运行测试）会失败。
5. **`attachShowWhen` 读取复选框取值的方式有既有的隐患。** `readValue` 写的是 `ctrl.value || (ctrl.checked ? 'true' : 'false')`，复选框的 `value` 默认是 `'on'`，所以读到的永远是 `'on'` 而不是勾选状态。改动前就是这个写法，本次没有引入也没有修改；目前没有字段的 `showWhen` 依赖布尔字段，所以不影响现在的行为。以后如果要写「依赖某个开关」的 `showWhen`，需要先改这里。
