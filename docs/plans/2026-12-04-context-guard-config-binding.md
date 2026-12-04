# 上下文守卫配置接回按名绑定：修复计划与工单

> 2026-12-04。修复「编程小助手接续策略配置不生效」，并清掉它暴露出的配置链路债务。
> 分两个工单**串行**执行：工单 1 改代码链路，工单 2 迁移存量配置（依赖工单 1 验收通过）。
> 关联：[ADR-0040](../adr/0040-context-guard-tri-state-auto-rotation.md)、[ADR-0054](../adr/0054-static-assembly-as-manifest.md)、[配置队列总纲](../tickets/00-feature-config-queue-overview.md)。

## 1. 问题

编程小助手装配了上下文守卫（`context-guard`）。配置界面可以选「接近上限时」与「接续策略」，但无论选什么，会话控制面板显示的策略始终是「自适应」，实际自动接续也按自适应执行。

## 2. 根因

三处，均在守卫的配置声明、配置面条目来源与用户配置送达方式上。装配工厂按「键名 = 运行时名」读取的做法符合配置队列约定，不需要改。

1. **键名分叉**。配置界面的条目来自 `server/routes/system-feature-config.js` 里一份手工维护的内联清单 `CONTEXT_GUARD_MANIFEST`，键名是 2026-07 诞生时的驼峰 `contextGuard`。装配工厂读的是 `merged['context-guard']`（键名 = feature 运行时名，配置队列的既定约定，2026-08-24 `3a3a8aa8` 改成）。两侧从那时起对不上，守卫回落缺省档。
2. **feature 自声明进不了配置面**。配置界面靠「导出类名以 `Feature` 结尾」识别 feature、无参构造后取 `getFeatureManifest()`。守卫在 2026-11-03 三态化时套了 `declareContinuity` 包装，导出类名变成 `ContinuityAware`，扫描认不出它，于是只能维护手抄副本。
3. **配置声明随构造参数变形**。守卫的 `getFeatureManifest()` 按 `allowRotation` 裁剪（未开放接续能力时只有 `mode` 一项）。通用线是无参构造，拿到的永远是两态，出不了策略项，手抄副本因此一直删不掉。

此外，守卫的用户配置（`mode` / `strategy`）是在装配工厂里手写取键后当构造参数传入的，没有走框架的按名绑定。键名对不上时框架无从知晓，静默失效。

## 3. 本次确立的约定

四条，随工单写入 ADR（见 5.3）。

1. **配置键 = feature 运行时名**。配置队列「顶层按 featureName 分桶」，这个 featureName 就是 `AgentFeature.name`。
2. **用户可配字段只经框架按名绑定送达**。框架初始化 feature 时按其运行时名从 `config.features` 取出同名配置，放进 `ctx.featureConfig`（`AgentDev/packages/core/src/core/agent.ts` 的 `initSingleFeature`）；feature 在 `onInitiate(ctx)` 里读它。装配工厂的构造参数只传**装配事实**（会话身份、路径、焊死的能力开关、宿主种子）。不在工厂里手写「读某个键」来传用户配置。
3. **配置声明是静态声明**。`getFeatureManifest()` 的内容不随构造参数变化；装配能力只约束运行时行为（未开放的能力在运行时钳制），并在声明文案里说明。
4. **配置面只取 feature 自声明，不维护副本**；识别 feature 按**实例形态**，不按类名。只构造类（类语法，或 `prototype` 属性不可写），普通函数导出一律不调用。

## 4. 不采用的做法

执行时不要走以下任一方向：

- 让装配改读旧键 `contextGuard`——会使装配偏离「配置键 = 运行时名」的约定。
- 新造一条「从静态装配清单取配置面条目」的通道——已有通道（barrel 扫描）改好识别规则即可复用。
- 迁移只在读取时做兼容投影、不落盘——配置界面读的是层文件原文，会出现「界面显示未设置、运行时却在用旧键」的再一次分裂。
- 保留 `enabled` 布尔兼容分支——由一次性迁移取代（工单 2），迁移后新代码不识别、不兼容。
- 配置面扫描「遍历全部函数导出并 `new`」——会执行普通函数。2026-12-04 实测：八个来源里有 160 个普通函数导出（`@agentdevjs/core` 的 `createLogger` / `loadConfig` / `scanFilesAndSkills` / `installConsoleBridge` 等），带 `new` 调用即执行其函数体。

## 5. 工单 1：代码链路

**目标**：配置界面里守卫的条目键名为 `context-guard`、内容取自守卫自声明的静态 manifest；守卫的用户配置经 `ctx.featureConfig` 送达；删掉内联清单与 `enabled` 兼容。

**允许修改**：5.1 列出的文件、对应测试、5.3 列出的文档。
**约束**：在 `D:\code\AgentDevClaw` 当前分支（main）直接工作；不提交、不推送、不建分支；不覆盖、不清理他人改动（开工前工作区只有一个未跟踪文件 `docs/plans/2026-12-04-context-guard-config-binding.md`，即本计划，不要改动它；HEAD `3c1588a3`）；不读写真实用户数据目录（测试用隔离数据根，沿用 `test/ph-context-guard-assembly.test.js` 的 `AGENTDEV_DATA_DIR` 注入方式）。

### 5.1 改动清单

**A. 守卫 feature — `local-features/context-guard/src/index.ts`（`ContextGuardFeatureInner`）**

- `ContextGuardConfig` 只保留装配事实：`allowRotation`、`contextLength`、`compressRatio`、`agentId`、`sessionId`、`serverOrigin`。删除 `enabled` / `mode` / `strategy`（用户配置，改经 `onInitiate` 送达）与 `attachSummary` / `attachRecentUserInput`（会话级开关，只经控制面与快照流转；改动后无任何调用方再经构造参数传入）。同步更新字段注释。
- 构造函数：`mode` 初值只取缺省档（`allowRotation ? 'rotate' : 'interrupt'`），`strategy` 初值 `'adaptive'`，`attachSummary` / `attachRecentUserInput` 初值 `false`。删除 `enabled` 兼容与 `configuredMode` 逻辑。
- `onInitiate(ctx)`：读取 `ctx.featureConfig`（类型是 `unknown`，仅当它是非 null 非数组的对象时处理），合法的 `mode` / `strategy` 覆盖初值；`rotate` 在 `allowRotation` 为假时钳制为 `interrupt`（与 `setMode`、`restoreState` 同一规则）；非法或缺省字段保持初值。日志行放在应用配置之后，报告生效值。
- `getFeatureManifest()`：改为静态声明，不再依赖 `this.allowRotation`。内容以现有 `allowRotation: true` 分支为准：`mode`（关闭 / 自动打断 / 自动接续，`default: 'rotate'`）+ `strategy`（自适应 / 精简优先 / 摘要优先，`default: 'adaptive'`，`showWhen` mode=rotate），描述文案沿用现有文本（已含「装配未开放接续能力时按自动打断处理」）。
- 类头注释与 `setMode` 注释里「配置层显式 mode 优先于缺省档」等表述同步更新：配置是初值来源，经框架按名绑定在 `onInitiate` 送达；快照是会话级选择，优先于配置。
- `ContextGuardStatus.allowRotation` 保留（前端 badge 两态循环与面板策略行显隐依赖它）。`setMode`、`restoreState`、`onHostRequest` 的能力钳制与校验不变。

初始化时序（实现依据，无需另加保护）：框架 `ensureFeatureTools()` 幂等，`onInitiate` 只执行一次。恢复路径 `restoreSessionSnapshot`、新会话路径的 `preInjectCallStart` 与 `createSessionSnapshot`（`saveSession` 内部调用）都先执行 `ensureFeatureTools()`，且都在运行时就绪之前完成，所以面板能查到状态时初值已是配置值。恢复场景下 `declareContinuity` 包装器在 `onInitiate` 前后用已恢复的快照缓冲重放，快照值不会被配置初值覆盖。

**B. 装配工厂**

- `prebuilt-agents/official/programming-helper/agent.js` 的 `staticFeatureManifest` 中 `name: 'context-guard'` 条目：`create` 的解构去掉 `merged`，构造参数只留 `config.contextGuard`（宿主注入的阈值种子）、`runtimeIdentity`、`allowRotation: true`。条目注释同步改写（不再提「manifest 决定初值」经构造参数，说明用户配置经框架按名绑定送达）。
- `prebuilt-agents/official/agent-studio/agent.js` 的 `new ContextGuardFeature({...})`：删除 `systemFeatureConfig['context-guard']` 的手写展开，只留 `config.contextGuard`（宿主种子）。该文件 `super()` 已把全局层合并进 `features`，框架会按名送达。注释同步更新。
- **保持原名、不要改**的两处同名不同义字段：宿主种子 `config.contextGuard`（`run-prebuilt-agent.js` 注入，`coder` / `memo` / `programming-helper` / `agent-studio` 的 agent.js 都在用）；接续事件载荷里的 `contextGuard` 字段（`reportRotationEvent` 的请求体，`contextGuard.blocked`）。
- **不要动**这两个文件里的其他 feature（`ForceContinuation`、`SkillFeature`、`StylizedOutput` 等有同类的手写取键，属另一批债务，不在本工单）。也不要动 `scripts/run-prebuilt-agent.js`。

**C. 配置面 — `server/routes/system-feature-config.js`（`/protoclaw/system_feature_manifests`）**

- 删除 `CONTEXT_GUARD_MANIFEST` 常量与 `if (!seen.has('contextGuard'))` 兜底段。
- 识别规则改为按实例形态，抽成一个收集函数，供三类来源共用（生态包 + Claw local-features barrel 的固定 `importPaths`，与 Claw `features/` 包的显式列表 `stylized-output`、`force-continuation`——这两段循环当前各写一遍且规则不一）。规则：
  1. 导出是函数，且是类：`String(val).trimStart().startsWith('class')`，或 `prototype` 自有属性不可写。不满足则跳过，不调用。
  2. 构造前预筛：`typeof val.prototype?.getFeatureManifest === 'function'` 才继续，否则跳过、不构造。自声明必须是原型方法（框架 `Feature` 的声明在原型上，`declareContinuity` 包装类经原型继承同样满足）；写成构造函数里实例字段的不识别，也不为此放宽到构造每一个类。不预筛时八个来源会无参构造 57 个类，其中 46 个与 feature 配置无关、15 个构造抛错。
  3. `new val()`，抛错则跳过。
  4. 实例的 `name` 是非空字符串、`getFeatureManifest` 是函数、调用结果（抛错则跳过）的 `settings.properties` 是至少有一个键的对象。满足才纳入，键名用 `instance.name`。
  - 去重仍按运行时名先到先得；每条返回形态不变（`{ featureName, manifest }`）。
- 删除已注释掉的 `StepRotatingModel` 段：它是死代码，其存在理由（「类名不满足 `/Feature$/` 过滤」）随本次修改消失。**不要恢复它的加载**（它已从编程小助手卸载）。
- 「已装配项合并」段（`collectScopeMountManifests` / `collectUnmountedOptionalNames`）不动。
- 影响面（2026-12-04 实测，八个来源）：按上述规则，相对现行结果只是 `contextGuard` 条目消失、`context-guard` 出现（取守卫自身 manifest），其余 9 条（`lsp` / `skill` / `shell` / `audio-feedback` / `memory` / `mcp` / `github` / `stylized-output` / `force-continuation`）不变。配置编辑器按 `${featureName}__${sec.id}` 生成导航键，不依赖 section id 的具体取值。

### 5.2 测试要求

**feature 层 — `local-features/context-guard/test/smoke.test.ts`**

- 新增：`onInitiate` 经 `featureConfig` 应用配置的用例——合法 `mode` / `strategy` 生效；未开放能力时 `rotate` 钳制为 `interrupt`；非法值被忽略、保持初值；`featureConfig` 缺失、为 `null` 或不是对象时保持初值。
- 新增：`restoreState` 先于 `onInitiate` 时，`onInitiate` 的配置初值不覆盖已恢复的快照值（走包装类真实路径）。
- 改写：manifest 用例断言静态声明——无参构造与 `allowRotation: true` 构造的 manifest 深相等；属性恰为 `mode`、`strategy`。
- 改写/删除：所有以构造参数传 `mode` / `enabled` 的用例（「legacy enabled boolean maps to modes…」「enabled:false starts disarmed」「rotate requires assembly capability…」中的构造期断言）。行为覆盖不得降低：关闭态不触发、能力钳制这些行为仍要有用例，只是改为经 `featureConfig` 或控制面表达。

**配置面 — 新文件 `test/system-feature-manifests.test.js`**（现有 `test/system-feature-config.test.js` 很轻，不往里加重量级导入）

- 起临时 express 实例请求 `/protoclaw/system_feature_manifests`（不带 agentId，写法参照 `system-feature-config.test.js` 的 `getShellAvailability`）：结果含 `context-guard`、不含 `contextGuard`；`context-guard` 的 manifest 与 `new ContextGuardFeature().getFeatureManifest()` 深相等（证明是 feature 自声明而非副本），属性为 `mode` + `strategy`，`mode` 三选。
- 防漏护栏：对编程小助手 `staticFeatureManifest` 的每个条目，用中性 ctx 调 `create`（ctx 形态同 `server/routes/feature-store.js` 的 `collectBaseFeatures`），凡实例 manifest 的 `settings.properties` 非空，其 `name` 必须出现在配置面结果里。先摸底再写；`create` 在中性 ctx 下抛错的条目在报告里列出；若发现无法纳入的例外，同样列出并说明，不要为了让断言通过而放宽。
- 预筛单元用例：`selectFeatureClasses` 的输入含普通类、原型上声明的类、实例字段声明的类、普通函数、箭头函数与标量时，只选中原型声明的那一个，且预筛阶段不构造、不调用任何导出。

**装配层 — `test/ph-context-guard-assembly.test.js`**

- 会话注入验证：以 `runtime.config.featureOverrides['context-guard'] = { mode: 'interrupt', strategy: 'trim' }` 实例化编程小助手后，`agent.config.features['context-guard']` 等于注入值（证明合并配置以运行时名为键交给了基类）。
- 按名绑定验证：用框架 `BasicAgent` 建探针——`new BasicAgent({ features: agent.config.features })`，挂上编程小助手清单里 `context-guard` 条目的工厂产出的实例（`create` 传与装配一致的 ctx），`await probe.ensureFeatureTools()` 后断言 `getStatus()` 的 `mode` / `strategy` 等于注入值。这条链路经过真实的配置队列组装、真实的清单工厂、真实的框架绑定与真实的守卫 `onInitiate`；用 `BasicAgent` 而不是编程小助手本类，是为了不初始化它的全部 feature（有网络与扫描副作用，超出单文件时长预算）。
- 源码锚点：`programming-helper/agent.js` 与 `agent-studio/agent.js` 不再出现 `merged['context-guard']`、`systemFeatureConfig['context-guard']`；守卫 `ContextGuardConfig` 接口体不含 `enabled` / `mode` / `strategy` / `attachSummary` / `attachRecentUserInput` 字段。
- 现有「缺省档」用例（无配置时 `rotate` / `adaptive`）保留，注释里「构造期未传 mode / enabled」的表述同步更新。文件头注释「无 onInitiate / 网络副作用」按新增用例的实际情况修订。

### 5.3 文档

- `docs/adr/0040-context-guard-tri-state-auto-rotation.md`：状态行追加「2026-12-04 修订」；决策 1 中「manifest 不含自动接续档与策略项」改为「badge 与控制面仍按能力两态，manifest 恒为三态静态声明」；决策 1 末条与决策 6 中「旧布尔 `enabled` 兼容读取」「system-feature-config 内联副本」标注被本次修订取代；新增「决策 8：配置声明与送达」，写清第 3 节的四条约定在守卫上的落点，并链接本计划。
- `docs/adr/0054-static-assembly-as-manifest.md`：追加一条修订，说明 `create(ctx)` 里 `merged` 的使用边界——用户可配字段不经工厂手写取键，由框架按运行时名经 `ctx.featureConfig` 送达；工厂只传装配事实。
- `docs/README.md` 若对 ADR-0040 的摘要含被修订内容，同步更新。

### 5.4 不在范围内

- 存量配置文件里旧键 `contextGuard` 与旧布尔 `enabled` 的迁移（工单 2）。
- agent-studio 迁移到静态装配清单（ADR-0054 增量迁移，另议）。
- 其他 feature 的手写取键、`features/` 包并入 local-features（ADR-0017 决策 8）。
- 存量会话快照里钉住的旧策略值：`{mode, strategy}` 随会话快照持久化，旧会话恢复后以快照为准，这是既定语义，不迁移。

### 5.5 验收命令与完成定义

依次执行并报告每条的真实结果（通过数 / 失败数）：

```bash
npm run build:local-features
npm run test:features
npm run test:file -- test/ph-context-guard-assembly.test.js test/system-feature-manifests.test.js test/system-feature-config.test.js
npm run test:core
npm run lint
npm run check:cycles
git diff --check
```

完成定义：5.1 的 A / B / C 全部落地；5.2 的测试齐备且全绿；5.3 文档更新；`test:core` 与 `test:features` 失败数为 0（若存在与本工单无关的既有失败，如实列出并给出判断依据，不得写成通过）；`lint` 无新增报错；无范围外文件改动；工作区保留全部改动、未提交。

**最终报告需列出**：改动文件清单与每处改动的意图；关键取舍（尤其防漏护栏摸底结果与例外）；每条验收命令的结果；未验证项；你注意到的风险。验收以 diff 与测试复跑为准，不以完成报告为准。

## 6. 工单 2：存量配置迁移

> 工单 1 验收通过后再派发。本节是派发时的规格。

**目标**：把配置层文件里的旧键 `contextGuard` 改名为 `context-guard`，清掉旧布尔 `enabled`，使存量设置在工单 1 之后继续生效。

### 6.1 迁移规则（逐文件、幂等）

扫描范围：全局层 `GLOBAL_LAYER_PATH` + `workspaces/*/feature-config/*.json`。路径常量从 `server/shared/feature-config-layers.js` 取，**不要出现 `feature-setup.json` 字面量**（`test/system-feature-config-single-reader.test.js` 按白名单守住）。

对每个文件，仅当顶层存在 `contextGuard` 键时处理：

- 值不是普通对象：不动该文件，告警（人工处理）。
- 值是普通对象 `old`：记 `next` = 本文件已有的 `'context-guard'`（若为普通对象）的拷贝；`old.mode` / `old.strategy` 为合法枚举且 `next` 未显式给出时写入 `next`；删除 `contextGuard` 键；`next` 非空则写回 `'context-guard'`，否则连 `'context-guard'` 键也不留。
- **`enabled` 一律丢弃**。理由：它在配置界面上不可见（内联清单从未声明该字段），而现行代码对合并后对象的解释是「显式 `mode` 优先于 `enabled`」；自 2026-08-24 键名分叉起旧布尔没有生效，实际行为一直是缺省档。迁移的目标是让界面呈现的值生效，不引入看不见的行为变化。只写过 `enabled:false`、从未写过 `mode` 的层迁移后回落缺省档，用户可在配置界面显式选「关闭」。

对本机数据（2026-12-04 只读核对，共 14 个层文件、命中 3 个）的预期结果：

| 层文件 | 迁移前 | 迁移后 |
|---|---|---|
| 全局层 | `contextGuard: {enabled:true, mode:'rotate'}` | `context-guard: {mode:'rotate'}` |
| 编程小助手 agent 层 | `contextGuard: {enabled:false, strategy:'trim'}` | `context-guard: {strategy:'trim'}` |
| 编程小助手某目录层 | `contextGuard: {enabled:false}` | 该键移除 |

合并后编程小助手在该目录 = 自动接续 + 精简优先，与配置界面当前呈现一致。

### 6.2 实现

- 新模块 `server/routes/context-guard-config-migration.js`，导出 `runContextGuardConfigMigration({ userDataRoot, dryRun } = {})`：`userDataRoot` 可注入（测试隔离，形态同 `coder-identity-retirement.js`）；`dryRun` 为真时只返回计划不写盘。返回值列出每个文件的处理结果（迁移 / 跳过及原因）与前后片段。
- 服务启动时执行一次：`server.js` 里放在 `runCoderIdentityRetirement()` 之后、`runStudioFeatureMigration()` 附近；失败只告警、不阻断启动、下次启动重试（形态同 `migrateLegacyCodexSlotName`）。
- 写入前把原文件按相对路径备份到数据根下 `retired/context-guard-config-<日期>/`，已存在的备份不覆盖；写盘用 tmp + rename 原子写，格式 `JSON.stringify(obj, null, 2)`（与 `feature-config.js` 的层写入口一致），保留文件其余内容。
- 幂等：没有旧键时不产生任何写入、不新增备份。

### 6.3 测试 — `test/context-guard-config-migration.test.js`

隔离数据根；用例覆盖：6.1 表格三种形态；仅有 `enabled:true`；仅有 `enabled:false`（断言键被移除，并在用例说明里写明这是有意为之）；同文件已有 `'context-guard'` 时新键优先；`contextGuard` 为非对象时跳过并告警；备份内容等于原文件且不覆盖已有备份；二次运行无变更、无新增备份；`dryRun` 不写盘。

### 6.4 验收

`npm run test:file -- test/context-guard-config-migration.test.js`、`npm run test:core`、`npm run lint`、`npm run check:cycles`、`git diff --check`；验收方先对真实数据跑 `dryRun` 并把预览交给用户确认，实际迁移在用户下次重启服务时发生。

## 7. 验收记录（2026-12-04）

### 7.1 工单 1

| 对照项 | 结果 |
|---|---|
| 改动范围 | 8 个文件修改、1 个新测试文件，无范围外文件 |
| 定向测试 | `npm run test:file -- test/ph-context-guard-assembly.test.js test/system-feature-manifests.test.js test/system-feature-config.test.js`：22 通过、0 失败 |
| `npm run test:features` | 781 项，0 失败，1 跳过 |
| 配置面条目 | 共 10 条；守卫条目键名由 `contextGuard` 变为 `context-guard`，字段恰为 `mode` / `strategy` |
| 扫描规则（5.1 C）实测 | 八个来源共 72 个类导出，预筛后构造 11 个 feature 类，11 成功、0 抛错；条目与每条 manifest 同加预筛前逐条一致 |
| 真实运行时端到端 | 隔离实例（真实 server.js 与 runtime 子进程，无模型调用）19 项全部通过，含：旧键原样写入不生效、新键写入后新会话的守卫状态随之变化 |
| 界面保存路径 | 界面改选「接近上限时」后，编程小助手层写入 `context-guard`，界面新建会话的服务端守卫状态同步 |

`test:core` 的中间几轮出现过与改动无关的失败：git 路由 1 条（`ECONNRESET`）、端口恢复 1 条（`TIME_WAIT` 残留）、线程路由 3 条（同一时段另一会话正在修改 `server/thread-control/` 下的文件）。涉及的文件均不在改动范围内，单独重跑各 3 次全部通过。最终一轮全量见 7.2。

### 7.2 工单 2

| 对照项 | 结果 |
|---|---|
| 改动范围 | 新增 `server/routes/context-guard-config-migration.js` 与 `test/context-guard-config-migration.test.js`；`server.js` 新增一处启动调用 |
| 定向测试 | 迁移模块 14 通过、全局配置单读者守卫 4 通过，0 失败 |
| 正式数据预演 | 扫描 14 个层文件，命中 3 个，跳过 0；迁移前后内容与 6.1 表格逐项一致 |
| 正式数据迁移 | 已执行，早于服务重启（6.4 所述的重启时迁移因此成为空操作）：3 个文件迁移，备份 3 份于 `retired/context-guard-config-20261204/`；备份等于迁移前内容，其余配置项逐键一致；二次预演 migrated = 0 |
| 合并结果 | `resolveScopeConfig({ agentId: 'programming-helper', dir: 'D:/code/AgentDevClaw' })` 得 `context-guard = { mode: 'rotate', strategy: 'trim' }`，旧键不存在，无告警 |
| 最终全量 `npm run test:core` | 7324 项，通过 7319，失败 0，跳过 5（既有的 4 个 ffmpeg 探针与 1 个 symlink 权限用例）；前端全局暴露门禁通过 |

### 7.3 剩余事项

- 生效条件：重启 Claw 服务。存量会话快照里的旧策略值不迁移：旧会话保持各自的值，新开对话或在面板改选后按配置走。
- Agent Studio 的配置界面会出现「自动接续」「接续策略」两个选项，选择不生效（与其现状相同）。
- 同类遗留（未改）：编程小助手工厂对 skill、force-continuation、stylized-output 的手写展开，见 ADR-0054 决策 7。
- 迁移模块写盘带末尾换行，`feature-config.js` 的层写入口不带；两者 JSON 等价。
- 前端既有问题（未改，不在本计划范围）：界面新建对话时，前端对同一新运行时连续切换两次，第二次使第一轮数据加载的结果作废。功能名单只在右侧停在某些面板（如「功能」）时才由轮询补回；停在「会话控制」时守卫徽标与「上下文接续」区块不出现，刷新页面恢复。服务端状态不受影响。两次切换的具体调用方未确认。
