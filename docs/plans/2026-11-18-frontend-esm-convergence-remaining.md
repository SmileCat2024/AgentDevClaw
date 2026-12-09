# 前端 ESM 收敛的剩余工作（P4 之后）

承接 [2026-11-17 的 P4 计划](2026-11-17-frontend-esm-p4-active-domain-zero.md)。P4 把活跃域的文件改成了原生模块（ESM），但没有拆桥：模块之间仍通过挂在 `window` 上的桥键取用彼此的函数和状态。本文记录从「文件是模块」到「依赖走模块」之间还剩什么、按什么顺序做、每件事怎么验收。

> 2026-12-08 按提交 `74b34690` 的实测重写了现状、执行顺序和验收，11-18 的原文见 git 历史。桥键、调用关系、循环和测试替身的逐项名单在配套的[执行清单](2026-12-08-frontend-esm-convergence-inventory.md)（下称「清单」）；测试与门禁的基线数字是另外测的，写在「现状」一表里。

## 先看这一节

- **当前落点（2026-12-09）**：浏览器验收恢复（步骤 0）、循环检查覆盖前端（步骤 1）、零引用桥键清理（步骤 2）均已完成。以 `9bb3d104` 为准，剩余 385 个桥键均有生产引用；其中原生模块之间经桥取用的关系有 519 条、2,095 处。
- **后续顺序**：步骤 3 模块间调用改成直接引用（主体工程）→ 步骤 4 `app-core.js` 剩余的跨域注册搬回各域 → 步骤 5 `claw-host.js` 转成模块 → 步骤 6 定稿。步骤 3 尚未启动，开始前用最新代码重跑审计；下文的原始执行清单仍是历史快照。
- **已定的规则（2026-12-08）**：前端模块之间不允许新增循环引用，例外逐条登记并配测试，见「已定事项」。

## 名词

- **桥键**：经 `KernelState.defineKey` 在 `window` 上注册的名字（实现在 `public/src/modules/kernel-state.js`）。读写它会转发到所属模块内部的状态或函数。
- **原生模块**：由 `<script type="module">` 加载、用 `import` / `export` 的文件。**classic 脚本**：仍靠全局共享、按标签顺序加载的文件。
- **循环依赖**：模块 A 引用 B，B 又直接或间接引用回 A。
- **调用关系**：一个模块经桥键取用另一个模块的函数或状态，按「调用方文件 → 提供方文件」计一条；同一对文件之间的多处引用算 1 条、多处。
- **测试替身**：测试里用 `window.键 = 假函数或假数据` 顶替真实实现。
- **守卫式引用**：写成「存在才调用」的引用，例如 `typeof window.键 === 'function'`。

## 现状（2026-12-08 实测，提交 `74b34690`）

| 指标 | 当前值 | 说明 |
|---|---|---|
| 桥键 | 628 个，分属 110 个域 | 其中 130 个来自 7 处循环注册。运行期口径 630 / 624 是 11-18 的实测，本次没有重测 |
| 桥键的生产引用 | 约 2,460 处 | 约 86% 在原生模块，14% 在 classic 脚本 |
| 桥键按消费方分 | 被其它模块引用 366；只被 classic 脚本引用 19；只被注册文件自己调用 3；只被内联事件属性引用 1；零引用 239 | 首测时工具的内联事件通道失效，记成 365 / 19 / 3 / 241；修正后 2 个键从零引用移出 |
| 模块间调用关系 | 520 条、2,104 处，涉及 129 个消费方文件 | 单独改成 `import` 不成环的 435 条（1,755 处、321 个键）；会成环或让现有循环变大的 85 条（349 处、79 个键） |
| 静态 `import` 循环 | 6 个、34 个文件 | 最大的两个是 18 个文件和 8 个文件。其中 2 个是 P4 明确接受的，条件是环两侧只在函数体内引用对方（见 `test/p2-thread-store-graph.test.js` 头注）。没有任何规则禁止前端出现循环：`check:cycles` 不扫前端，ESLint 也没有相关规则 |
| `app-core.js` 里的跨域注册 | 46 条、8 个域 | 其中 30 条已无人引用 |
| 页面加载时执行的引用 | 55 处 | 模块顶层 31 处，写在顶层立即执行函数里 24 处（近似识别） |
| 守卫式引用 | 366 处、75 个文件 | |
| 测试替身 | `window.键 = …` 614 处、135 个测试文件 | 其中约 355 处是函数替身 |
| `index.html` 标签 | 项目 classic 脚本 7 条，模块入口 14 条 | classic 7 条：`kernel-state`、`claw-host`、`right-panel-registry`、`action-dispatcher`、`desktop-notify`、`desktop-open`、`home-dashboard` |
| 单元测试 | `test:core` 7504 项：7497 通过、4 跳过 | 全量跑时有 3 项超时（`coder-job-ledger`、`coder-monitor-routes`、`runtime-proxy-update`），单独重跑都通过 |
| 浏览器回归 | 18 个脚本，不在 `npm test` 里 | 基线上 3 个通过、14 个失败，另有 1 个需要参数，见步骤 0 |
| 桥债门禁 | 文本计数 508 / 116，基线 511 / 117 | 循环注册整处只算 1 次，所以 628 个键只数出 508 |
| 全局暴露台账 | 42 个文件：state 41 条、behavior 166 条 | `check:frontend-globals` 通过 |

## 和 11-18 版相比，什么变了

| 11-18 版的记载 | 现在的实际情况 |
|---|---|
| `index.html` 项目 classic 标签 21 条 | 7 条。其中工作群的标签随工作群在 11-30 退役（`d4f452a2`）消失 |
| `claw-host` 被 `resources-viewer` 阻断 | 阻断不存在了：`resources-viewer.js` 已删除，剩下的 classic 脚本没有在解析期调用 `ClawHost` 的。只核了解析期调用，没有实际试过把它当模块加载 |
| 测试基线 6652 项，3 个已知平台失败 | 7504 项。那 3 个已不再失败，全量跑时另有 3 项偶发超时 |
| 台账 51 文件 / state 110 / behavior 387 | 42 文件 / state 41 / behavior 166 |
| `app-core` 域桥键 105 个 | 104 个，其中 65 个已无人引用 |
| 验收第 5 条「`check-import-cycles` 零新增环」 | 该检查不扫 `public/src`，这一条对前端是空检查 |
| 夹具在 `test/helpers/p2-classic-hosts.js`，回放函数叫 `replayAppMainOverrides` | 文件是 `test/p2-classic-hosts.js`，回放函数现名 `replayProviderOverrides`（第 237 行；第 168 行的注释还是旧名） |
| 每批必跑两个浏览器回归 | 两个在基线上都失败 |

## 决定做法的六个事实

1. **桥现在是模块之间的调用通道，不是遗留的兼容层。** 约 2,460 处引用里 86% 来自已经迁成模块的文件，引用最多的三个文件（`app-main.js` 193 处、`sidebar-render.js` 126 处、`app-ui.js` 122 处）都是模块。撤桥的主体工作是把模块之间的 `window.函数()` 改成 `import`。
2. **失败大多不报错。** 三类：测试替身（614 处里约 355 处是函数替身，改成直接引用后不再传进模块，测试不变红）；守卫式引用（366 处，键撤掉后判断为假，功能消失）；浏览器回归（不在 `npm test` 里，而且基线是红的）。
3. **循环只挡住一小部分。** 520 条调用关系里 435 条单独改不成环；会成环的只有 85 条（349 处），处数最多的 7 个消费方文件占其中 201 处。这 85 条里，44 条（226 处）是下层回头调 `app-ui.js`、`app-main.js` 这两个上层枢纽，无论循环规则怎么定都要重排；规则真正影响的是其余 41 条（123 处）。P4 对循环是逐个判断的：`thread-store-domain ↔ workspace-actions`、`persistent-input ↔ input-composer` 两个环被接受，条件是两侧只在函数体内引用对方；`sidebar-render → project-data` 和 `workspace-surface-host` 两处选择绕开，原因分别是会让侧栏渲染并入那个 18 个文件的循环、会在求值期取值并把 `app-ui` 整张图拖进 7 个测试文件（3.8 秒涨到 8.2 秒）。
4. **状态键只读，提供方多数已导出。** 366 个被其它模块引用的键里 340 个是函数、26 个是状态；其它模块对状态只有读 254 处、写 1 处。提供方已导出同名符号的 292 个，只差加 `export` 的 34 个（27 个在 `app-main.js`），定义在闭包或宿主对象里的 39 个。
5. **两道门禁看不到前端的问题。** `check:cycles` 不扫 `public/src`，脚本头注释还写着前端「没有静态 import 图」，实际有 6 个循环。桥债门禁按文本计数，循环注册整处只算 1 次，往已有的循环里加键门禁发现不了。
6. **浏览器回归在基线上是红的。** 18 个脚本只有 3 个通过，见步骤 0。

## 执行步骤

### 步骤 0：恢复浏览器回归（最先做）

浏览器回归是每批验收里发现「测试替身空了但没报错」的主要手段，现在不能用。12-08 在干净的 `74b34690` 上实跑 18 个脚本，只有 3 个通过；定性后 11 个修好（其中两个必跑脚本已随 `b8c07956` 提交）、1 个要先起隔离实例才能运行（脚本本身没改）、3 个建议退役、零个待修。逐脚本结论：

| 脚本 | 结论 | 根因（改动前 → 改动后） |
|---|---|---|
| `git-hover` | 通过（未动） | — |
| `sidebar-layout` | 通过（未动） | — |
| `workspace-files` | 通过（未动） | — |
| `p2-production-boot` | 修好（必跑，已提交 `b8c07956`） | 首页小组件三接口缺 mock；版本化同步的 `?from=` 游标让整串 URL 比对漏计；D2 断言与运行时视图缓存恢复竞态 |
| `bg-panel` | 修好（必跑，已提交 `b8c07956`） | `MESSAGES.timestamps` 写成 `{}`，契约要求与 messages 等长数组；缺三接口与 `PUT /api/feature-ui/layout` |
| `input-wakeup` | 修好 | 夹具装载已删除的 `markdown-bootstrap.js`；已迁 ESM 的 `persistent-input` / `input-composer` / `runtime-status` 被当 classic 执行；手动停止协议换成 `/manual-stop` + `stopTarget`；`/user-turn` 回执要求 `delivery` |
| `markdown` | 修好 | 夹具的 classic 标签引用已删除的 `markdown-bootstrap.js`（`7f4c2e63` 并入 `markdown-utils`）；`markdown-utils` 求值期需要 vendor `marked` |
| `plan-panel` | 修好 | 同 `markdown`：classic 标签引用已删除文件，改真实模块装载 |
| `runtime-mode-menu` | 修好 | 夹具缺 vendor `marked` → `markdown-utils` 顶部 `new marked.Renderer()` 抛错 → 静态 import 链整条断 → `pointerover` 委托未注册，菜单永不出现。另删掉夹具伪造的 `escapeHtml` 桥键（与该模块自己的 `defineKey` 冲突） |
| `time-format` | 修好 | `time-format-host` 现在是 `session-list-render` 的静态 import 边，门控它会让 `document.readyState` 永远停在 `loading`，原等待判据永不满足；改用夹具自设的同步标记 |
| `welcome` | 修好 | 同 `input-wakeup`（已删除文件 + ESM 当 classic）；`buildComposerCard` 已私有（改用 `ensurePersistentComposerCard`）；`_runCapsuleStartAt` / `_runCapsuleStartConfirmed` 不再是桥键（改用 `__testInputState`）；补 `createPollCoordinatorHost` / `createRuntimeSwitchHost` 宿主面 |
| `chat-follow-collapse` | 修好 | `timestamps: {}` 形状过期（且不能写 `[]`，会顶掉派生默认值）；缺首页三接口 mock |
| `ph-project` | 修好 | 共用夹具把模块当 classic 装载；第 132 行引用 `markdown-bootstrap`；classic 顶层同名 `isPhStyleWorkspaceAgent` 抢占窗口属性 → app-core 的 `defineKey` 抛「Cannot redefine property」→ app-core 整段求值中断、`createP2Bootstrap*` 桥键连锁缺席；`allAgents` 种子写在 `defineKey` 之前被覆盖；`close()` 未关会话库导致 Windows EBUSY |
| `poll-coordinator` | 修好 | 从 `app-main.js` 切片构造 adapter，切片锚点 `// Message sequence baselines` 已随抽取消失，`indexOf` 返回 `-1` 切到文件尾（含 `export`）；`auth-client` 已迁 ESM 却用 classic 装载，`await undefined` 让认证闸形同失效；缺 `action-dispatcher`（`window.ClawFW.actions` owner） |
| `message-sync` | 通过（需参数，未改） | 夹具本身没过期，只是必须先起隔离实例。运行方式见下 |
| `p2-debug-deep` | 建议退役 | 它钉「classic 相 `#rail-hooks` / `#rail-inspector` 已可见可点、模块未求值」。`387d0e2b`（ADR-0044 P2）删掉 `index.html` 的 15 个手写 rail 按钮，改由 `debug-panel-host.syncRailButtons()` 在模块相派生；debug 三件与 app-ui 都已迁 ESM（`2bf6ef91` 等），这个窗口已不存在。替代覆盖：`test/p2-debug-deep.test.js`（第 6–8 行明写「不存在『按钮可点、模块未求值』的窗口」）、`frontend-panel-lifecycle.test.js`、`frontend-rail-panels-golden.test.js` |
| `p2-debug-rail-early` | 建议退役 | 同上，它等 `#rail-logs` 在 classic 相已可见。同一提交删掉了手写 rail 按钮，现由注册表派生。替代覆盖同上 |
| `p2-thread-store-classic-timing` | 建议退役 | 它钉「刷新引擎与三条同步调度留在 classic 原位」。`7c3720e5`（P4 第四批）已把 `thread-store.js` 迁 ESM，`index.html:542-544` 明写「classic 标签删除，由 p4-entry 装载」，这个前提已被推翻。替代覆盖：`test/p2-thread-store-graph.test.js` 与 thread-store 相关单测 |

退役的三条只提出建议，脚本保持原样未删改，由维护者决定。

**`message-sync` 的运行方式**（它是唯一需要外部服务的脚本，不带参数只打印用法）：

```bash
# 1. 起隔离实例（独立数据目录 / 端口 / Viewer 管道，不占用正式服务）
node scripts/isolated-claw.mjs start --data-dir /c/Users/<you>/AppData/Local/Temp/claw-iso-msync

# 2. 把该数据目录作为唯一参数传入（脚本自己读 .claw-isolated-instance.json 取端口与 UDS）
node test/message-sync-browser-check.mjs "C:/Users/<you>/AppData/Local/Temp/claw-iso-msync"

# 3. 停实例
node scripts/isolated-claw.mjs stop --data-dir C:/Users/<you>/AppData/Local/Temp/claw-iso-msync
```

实测输出 `{"result":"pass","patchBytes":225,"snapshotBytes":18340}`，退出码 0。

**共性根因（后续批次可复用）**：13 个里 12 个的失败都不是产品缺陷，而是夹具没跟上三项演进——①`7f4c2e63` 删除 `markdown-bootstrap.js`，且 `markdown-utils` 求值期强依赖 vendor `marked`；②大批模块迁 ESM 后被夹具仍以 classic `<script src>` 装载（浏览器静默跳过或报 `Unexpected token 'export'`），同时 classic 顶层同名声明会抢占 `defineKey` 要用的窗口属性；③输入面与右侧栏的 import 图会拉起应用 bootstrap 的大半，宿主工厂必须补。另有两类：首页三接口 mock（已抽成共用夹具 `test/claw-home-dashboard-mocks.mjs`）与 `timestamps` 形状。

做法：

1. 先修两个必跑脚本（已完成，`b8c07956`）。
2. 其余 13 个按根因分组处理，结论记入上表；夹具过期的改夹具并优先装载真实 `index.html` 或真实模块入口，产品行为确实变了的改断言。
3. 修夹具时不改产品代码。

验收：定为「修好」的脚本各连跑两次退出码 0 且无 `pageerror`；原本通过的三个与两个必跑脚本在全部改完后各再跑一次仍通过；改过的共用夹具跑 `npm run test:core` 无失败；`node --check` 对改动脚本通过。

### 步骤 1：让检查能看见前端（不改业务代码）

依据：「已定事项」里的循环规则。

- **循环检查扩到前端。** `scripts/check-import-cycles.mjs` 第 27 行的 `SCAN_ROOTS` 加 `public/src`，第 29 行的 `SCAN_IGNORE_DIRS` 加预构建产物目录 `react-panels-dist`；React 面板源码里引入样式文件的那条 `import` 不计入。用 `--update-baseline` 把现有的 6 个循环（34 个文件）登记进 `.import-cycles-baseline.json`（现在是空的）。
- **可行性已经试算过。** 用这个脚本现有的解析和找环逻辑对 `public/src` 做只读试算，找到的正是清单第 1 节的 6 个循环。
- **确认门禁真的生效。** 临时把一条不安全的调用改成 `import`（例如 `sidebar-render.js` 对 `sidebar-operations.js` 的调用），确认 `npm run check:cycles` 报新增，再撤回。
- **更正过期的说法。** 脚本头注释（第 12–14 行）和 `AGENT.md` 第 307 行「`public/src` 无静态 import 图，不适用」。
- **例外的登记方式。** 重排明显不自然的循环可以逐条放行，每条按下面四步登记：
  1. 确认环的两侧都只在函数体内引用对方，模块加载阶段不引用。
  2. 配一个从生产入口求值整图的测试，样板是 `test/p2-thread-store-graph.test.js`。
  3. 运行 `npm run check:cycles -- --update-baseline` 把新的环写进基线。这个命令会用当前的循环整体替换基线，所以先跑一次不带参数的检查，确认「新增」里只有要登记的这一个、没有夹带别的。
  4. 提交说明写明涉及的模块、原因和对应的测试文件。

门禁按环的成员集合识别循环：成员有增减或两个环合并，都算新循环。

桥债门禁的漏数问题放到步骤 2 处理（把循环注册展开），这里不动门禁本身。脚本用正则解析 `import`，不是语法树，这是既有行为。

### 步骤 2：清掉没人引用的桥键（239 个，风险低）

这些键在 `public/` 下已经没有任何生产代码引用。按处理方式分四类（清单第 2 节有逐键名单）：

| 处理方式 | 键数 | 做法 |
|---|---:|---|
| 直接删 | 164 | 删注册行。实现已经没有任何调用方的，连同实现和只测它的测试一起删（见「待商榷」C） |
| 先改测试 | 47 | 测试改成经真实模块读写，再删 |
| 搬初值 | 10 | 初值写进所属域的状态模块，再删 `app-core.js` 里的注册行 |
| 搬初值并改测试 | 20 | 两样都做 |

清单按同一口径记的是 241 个。差额的 2 个键被内联事件属性使用，不在处理范围里，见本节「删之前核对内联事件里有没有用到」一条。

- **测试面**：67 个要先改测试的键，被 50 个测试文件经 `window.键` 使用，共 188 处，其中赋值 77 处。
- **搬初值的 30 个键按域分 6 个提交**：`render-entry` 12、`session-view-storage` 6、`orchestration` 6、`agent-store` 4、`i18n-environment` 1、`panel-layout-state` 1。每个域单独提交，因为这会改变初始化的位置。搬完后 `app-core.js` 的跨域注册从 46 条降到 16 条。写法照 `modules/agent-store-state.js`：`export let` 加导出的 setter。
- **15 个域的全部桥键都已无人引用**（共 33 个键，名单在清单第 2 节末尾），这些域的 `KernelState.claim(...)` 调用可以整个删掉。清单列的是 16 个域、34 个键，其中 `sidebar-pin-color` 要去掉：它唯一的键被内联事件属性使用（见下）。
- **循环注册先只从键列表里删掉没人用的项，不展开。** 7 处循环注册共 130 个键，其中 52 个零引用。展开留到步骤 3 之后：那时这批键里被模块引用的部分已经改成 import，剩下要显式注册的会少得多，同一段注册代码不用改写两遍。另外桥债门禁按文本计数，循环里的一次调用只算一次，展开会让计数凭空多出约 70。
- **每批下调桥债基线**：`KERNEL_BRIDGE_UPDATE_BASELINE=1 node --test test/kernel-bridge-debt-gate.test.js`，提交说明里写明删了哪些键。
- **删之前核对内联事件里有没有用到。** 内联事件属性（`onclick="fn()"`）里的函数名在事件触发时从 `window` 上取。它写在字符串里，只有分析工具的内联事件通道能数到。这条通道起初因为正则的反向引用写错，没有数到任何引用，所以开工时的清单把这类键都算成了零引用（已修复，`test/frontend-bridge-audit-inline.test.js` 钉住）。按修复后的工具，全前端只有 3 个键经内联事件使用：
  - `onSidebarPinPointerDown`（`sidebar-pin-color.js` 注册，`sidebar-render.js` 的侧栏图钉按钮使用）和 `onPhSessionDragStart`（注册和使用都在 `session-list-render.js`）。这两个键此外没有任何引用，**不删注册**，和只被普通脚本使用的键一样留到步骤 3 之后处理。
  - `renderCurrentMainView`，调度界面的普通脚本 `dispatch-ui.js` 里有 3 处，见步骤 3 的设计文档。
  - 已处理的 82 个键逐个复核过，没有这类引用。按变量名动态访问（`window[变量]`）在生产代码里是 0。

**完成记录（2026-12-09，`9bb3d104`）**：步骤 2 分批注销 240 个无生产引用的桥键。上表是开工时的分组；施工期间合入的阅读位置重构（`8945158d`）让桥键总数净减 3，并改变了零引用清单。最终桥键总数从 628 降到 385，无生产引用的桥键为 0；两个供内联事件使用的入口保留。桥债基线为 317 次注册、101 次认领（注册数含文本命中，循环只算一次，不等于桥键数）。

验收：`test:core` 7,543 通过、0 失败、0 取消、5 跳过。循环检查无新增，前端全局暴露无新增状态，lint 与桥债门禁通过。首屏启动、后台面板、项目界面和输入唤醒回归通过；隔离服务上的消息同步回归通过。建议退役的浏览器脚本保留。

### 步骤 3：模块之间的调用改成直接引用（主体工程）

范围是 129 个消费方文件里的 520 条调用关系、2,104 处。按引用形态拆开（365 个键、2,102 处）：函数调用 1,503 处，把函数当值传递或判断是否存在的读取 598 处，状态写入 1 处。

改法有三种，都有现成的例子：

- 函数调用 `window.fn(a)` 改成从提供方 `import { fn }` 后写 `fn(a)`；把函数当值传递的写法同样直接用 `fn`。
- 状态读取 `window.state` 改成从状态模块 `import { state }`（可变绑定，读到的总是当前值）；写入调用该模块导出的 setter。
- 提供方没导出的先导出：34 个补 `export`；39 个定义在闭包或宿主对象里的（多是宿主对象的方法），导出该函数或宿主对象。逐个名单在清单第 5 节「引用形态与提供方的导出情况」。

分三段。施工顺序是先 3c、后 3a，3b 随每一批一起做。先做 3c，是因为它包含结构性改动（新建接缝、把函数搬到别的模块），做完以后有一部分原本会成环的调用会变成安全的，并入 3a；反过来先做 3a 的话，同一个文件要改两遍。

**3a. 不碰循环的部分：435 条、1,755 处、321 个键。** 129 个消费方文件里有 79 个的全部调用关系都在这一类。按「引用处多、提供方已导出」的键先做。两种顺序的贪心都把这 435 条全部接受，说明它们大体可以按任意顺序改；每批仍以当批的检查结果为准。

**3b. 测试替身随批次一起改：614 处、135 个文件。**

- 状态注入（数组、对象和其它，约 259 处）改用真实模块导出的 setter。
- 函数替身（约 355 处）在撤桥后无法再经 `window` 顶替，逐个用例三选一：让真实函数跑；改用宿主工厂注入（P2–P4 的既有做法，模块求值期取 `createXHost()`）；用例测的行为已经不存在的，删掉。
- 现有的回放机制 `replayProviderOverrides` 靠桥的 setter 把夹具赋值写回模块。键一旦离开桥它就失效，而且不报错，这是静默失败的主要来源。
- 第一批（不超过 30 处）的任务是把这套做法跑通并写成一页操作说明，后面各批照做。替身最多的测试文件：`p2-w1-4-session-dialogs.test.js`（44 处）、`frontend-panel-lifecycle.test.js`（37）、`frontend-input-convergence.test.js`（24）、`frontend-ph-search-locate.test.js`（22）。

**3c. 会成环的部分：85 条、349 处、79 个键。** 29 条会造出全新的循环，其余会让现有的某个循环变大。处数最多的 7 个消费方文件占 201 处：`sidebar-render.js` 63 处、`ctx-menu-items.js` 37、`chat-viewport.js` 27、`runtime-status.js` 25、`assembly-actions.js` 21、`i18n-environment-state.js` 14、`ph-project-actions.js` 14；其余 148 处分散在 43 个文件。其中 44 条（226 处）的目标是上层枢纽 `app-ui.js`（206 处）或 `app-main.js`（20 处），例如 `renderCurrentMainView`。这类必须重新安排方向，否则枢纽的整张依赖图会被拖进 42 个调用方模块和它们的测试。其余 41 条（123 处）同样要重新安排方向。

这 349 处不需要逐条重新设计：228 处落在六组函数上，每组一个办法，剩下 121 处按簇处理。

| 组 | 被调用的函数（处数） | 办法 |
| --- | --- | --- |
| 请求重画 | `renderCurrentMainView`（98） | 接缝 |
| 界面模式 | `isChatSurfaceActive`（30）、`shouldRenderWorkspaceSurface`（16）、`setPreferredUnitMode`（10）、`ensureUnitMode`（1） | 下沉 |
| Agent 记录 | `getCurrentAgentRecord`、`upsertConnectedAgent`、`toEpochMs` 等 10 个（27） | 下沉 |
| 右键菜单 | `closeCtxMenu`（24）、`showCtxMenu`（3） | 下沉 |
| 动作分发 | `runWorkspaceAction`（15） | 接缝 |
| 日志筛选 | `updateLogFilter`（4） | 下沉 |

两种办法都沿用 P4 的手法。下沉是把函数连同它依赖的状态搬到下层模块，枢纽文件和原来的调用方都从新模块引用。接缝是「由上层把宿主工厂传给下层」的一种写法：一个不引用任何项目模块的小模块，上层求值时把自己的函数登记进去，调用方改为引用接缝导出的函数；没有登记就调用会报错。接缝和桥的区别是依赖写在 `import` 里、循环检查能扫到，一个接缝只管一件事。剩下 121 处里最大的一簇是 `sidebar-render.js` 的 54 处，要先解开 `agent-snapshot-loader-host.js` 对它的反向引用。每组要留意的地方、各簇的处理思路见配套文档[会成环的调用怎么处理](2026-12-08-frontend-esm-step3-unsafe-calls.md)，逐条名单在清单第 5 节。个别重排明显不自然的，按步骤 1 的例外登记方式处理。

三类特殊引用：

- **页面加载时执行的 55 处**（清单第 6 节）。31 处模块顶层引用里 24 处是在求值期取宿主工厂（`window.createXHost()`），单独改都安全，但改完必须在加载阶段就能取到值；只有 3 处单独改会成环（`ctx-menu-items.js:1122`、`thread-store.js:277` 两处）。这类批次必跑浏览器启动回归。
- **守卫式引用 366 处**（清单第 7 节）。改完后逐处判断守卫的原因：提供方是懒加载的 classic 脚本（IM、调度界面）就保留守卫和桥调用；只是防加载顺序就去掉守卫。每批检索确认没有留下 `typeof window.<已撤的键>`。
- **22 个键不按常规批次处理**（清单第 9 节）。19 个只被 classic 脚本引用，留给已停用的功能域和保留项，不动；3 个只被注册文件自己调用，各自在文件内改成直接引用，单独提交。

3c 的六组各一个工单，每个做三件事：建接缝或新模块并搬函数；把这一组的调用全部改成 `import`；把测试里对应的替身改成经接缝或新模块注入。六组做完后处理剩下的 121 处，然后 3a 按批做，每批不超过 30 处、独立提交，约 59 批。单批流程：

1. 从清单取一批，全部属于「单独改安全」，记下涉及的键、提供方和测试文件。
2. 改之前跑这些测试文件，记下通过数。
3. 改提供方（补 `export`）→ 改消费方 → 改测试替身。
4. 按「每批验收」一节验收。
5. 提交说明写明：批次号、涉及的键、处数、替身改了几处、循环检查结果。

3c 的工单另有两条验收：每建一个接缝或新模块，用 `npm run check:cycles` 确认它没有带来新循环，提交说明写明它只依赖哪些模块；对接缝做一次变异抽查，删掉登记那一步，确认有测试变红。

### 步骤 4：`app-core.js` 剩余的跨域注册搬回各域

步骤 2 搬走的是没有消费方的 30 条，这一步搬剩下有消费方的 16 条：`render-entry` 1、`session-view-storage` 4、`orchestration` 2、`agent-store` 3、`call-interrupt` 4、`i18n-environment` 1、`agent-loader` 1。做法与步骤 2 的搬初值相同，每个域单独提交并跑浏览器回归。

放在步骤 3 之后是为了每一步只动一类东西，技术上并不依赖步骤 3。想早点解除「`app-core` 必须最先求值」这条约束（`test/p2-classic-hosts.js` 第 47 行），可以提到步骤 2 之后做。`call-interrupt`、`agent-loader` 两个域要先确认有没有自己的状态模块，没有的要先建。

### 步骤 5：`claw-host.js` 转成模块

阻断条件已经消失：原阻断文件 `resources-viewer.js` 随工作群退役删除，剩下的 classic 脚本没有一个在解析期调用 `ClawHost`。这一步与步骤 3、4 互不依赖。

- `claw-host.js` 有 1,882 行，内部对桥键的引用有 33 处、涉及 16 个键，改成从提供方 `import`。
- 转成模块后让 `window.ClawPanels` 的使用方改成直接引用，删掉 `right-panel-registry.js` 这个转发壳。`ClawPanels` 在转发壳之外出现在 8 个文件的 31 行，其中 9 行是注释；用得最多的是 `debug-panel-host.js`（13 行）。测试里有 20 个文件提到 `ClawPanels` 或 `ClawHost`，19 个文件提到 `right-panel-registry.js`，要一起改。
- 新的模块入口登记进 `index.html` 的装载清单，过 `test/frontend-script-tags-gate.test.js`；`test/p2-classic-hosts.js` 里的 classic 装载清单同步修改。

### 步骤 6：定稿与收尾

- **永久 classic 清单。** 步骤 5 做完后 `index.html` 的项目 classic 标签剩 5 条：`kernel-state`、`action-dispatcher`、`desktop-notify`、`desktop-open`，加属于已停用功能域的 `home-dashboard`。另有 5 个文件不进 `index.html`、点开才加载：`im-ui.js`、`im-actions.js`、`dispatch-ui.js`、`dispatch-actions.js`、`flow-editor.js`。把 `test/frontend-script-tags-gate.test.js` 第 41 行的 `SUSPENDED_TAGS` 扩成「已停用」和「保留」两类，每条附判据。
- **死代码。** `dispatch-ui.js` 里调度控制台删除后走不到的表单渲染路径；步骤 2 删键后留下的无调用实现；提到已删除的 `resources-viewer` 的 6 处注释（`app-ui.js` 第 1733、2513、2534 行，`debug-panel-host.js` 第 1402 行，`lazy-domains.js` 第 67 行，`test/frontend-rail-customize.test.js` 第 774 行）。
- **基线和文档。** 桥债基线降到终值；`check:frontend-globals --update-baseline` 修剪台账；按真实形态核对 `AGENT.md`「系统总览」一节和 `docs/reference/frontend-rendering-patterns.md`。

## 每批验收

1. `node --check` 检查本批改动的文件。
2. 相关测试文件全绿，`npm run test:core` 没有新增失败。出现超时项时单独重跑该文件，通过才算数。
3. 浏览器回归：`node test/p2-production-boot-browser-check.mjs` 和 `node test/bg-panel-browser-check.mjs` 退出码 0 且没有页面错误。改了测试替身、加载时执行的引用，或搬了初值的批次必跑。步骤 0 完成之前，这一条暂时换成：改动前后两个脚本的失败清单不得变长。
4. `npm run check:cycles` 零新增（步骤 1 之后才对前端生效）；`npm run check:frontend-globals` 没有新增 state；桥债门禁通过，删键的批次基线已下调。
5. 变异抽查至少 2 项，其中一项是注释掉本批加的一条 `import`，确认有测试变红。改过函数替身的用例再加一项：把替身换成会抛错的桩，确认用例真的走到了它。
6. 残留检查：检索本批涉及的键，生产代码里不再有 `window.<键>`，守卫式写法也算。

## 完成定义

1. 原生模块里对桥键的引用归零，仍然需要桥的只有 classic 脚本消费的键。
2. `app-core.js` 里的跨域注册归零。
3. `check:cycles` 覆盖 `public/src`，循环基线里只有步骤 1 登记的 6 个存量和按例外登记的条目，每个例外有对应的测试。
4. `index.html` 的项目 classic 标签等于步骤 6 的清单（5 条）。
5. 测试里的桥键替身只剩保留项；两项浏览器回归通过。
6. `test:core` 没有新增失败。

## 风险与对策

| 风险 | 表现 | 对策 |
|---|---|---|
| 测试替身失效 | 改成直接引用后，`window.键 = 假函数` 不再传进模块，测试不报错也不变红 | 替身随批次一起改；首批把做法跑通；变异抽查加「换成会抛错的桩」一项 |
| 守卫式引用静默跳过 | 366 处「存在才调用」，键撤掉后功能消失但不报错 | 每批检索本批涉及的键；保留守卫的写明原因 |
| 加载顺序变化 | 55 处在加载阶段执行的引用，改成 `import` 后可能读到未初始化的值 | 逐处核对；这类批次必跑浏览器启动回归 |
| 循环依赖 | 改成 `import` 后出现新的循环，或现有循环变大 | 步骤 1 先把循环检查扩到前端，每批检查零新增 |
| 夹具与前端脱节 | 浏览器回归在基线上大面积失败，验收形同空转 | 步骤 0 先修回归；修好之前用「失败清单不得变长」过渡 |
| 时序回归 | 搬动注册后 `app-core` 与各域认领的先后变化 | 每个域单独提交并跑浏览器回归，不合并多个域 |
| 全量测试的超时抖动 | `test:core` 全量跑时有 3 项偶发超时 | 单独重跑该文件，通过才算数 |

## 已定事项

**前端模块之间不允许新增循环引用（2026-12-08 决定）。**

- 会成环的 85 条调用关系（349 处）都重新安排方向。其中 44 条（226 处）是下层回头调上层枢纽 `app-ui.js`、`app-main.js`，不重排的话枢纽的整张依赖图会被拖进 42 个调用方模块和它们的测试。
- 个别重排明显不自然的，逐条登记为例外，登记方式见步骤 1。
- 现有的 6 个循环作为存量登记；要不要逐步消除另议，见「待商榷」B。
- 没有选「有条件允许」（环两侧只在函数体内互相引用即可放行）的原因：那条路线下循环只增不减，全部改完后 140 个文件连成一个；「加载阶段不引用」没有自动检查；而两条路线的工作量只差 123 处。

## 待商榷

A 已于 2026-12-08 决定，见「已定事项」。以下各项尚未决定。

**B. 现有的 6 个循环登记为存量之后，要不要逐步消除。** 倾向先只拦新增，消除另立项。

**C. 零引用键的实现，连同只测它的测试一起删，还是保留。** 倾向删：实现已经没有生产调用方。个别有意保留的工具函数，保留测试并改成直接引用。

**D. 函数替身（约 355 处）的替代做法。** 倾向第一批跑通之后再定，候选是 3b 列的三种。

**E. 批次大小。** 每批 30 处对应 3a 约 59 批。对「纯函数调用、没有替身、不在加载期」的批次要不要放大到 60–100 处。倾向前 5 批保持 30 处，有了数据再定。

**F. 浏览器回归。** 两件事：修好之后要不要挂成一个 npm script（倾向挂，不再靠记性）；懒加载的 IM 和调度界面没有回归脚本，补还是接受（倾向接受不补，靠相关的单元测试）。

**G. 桥债门禁的漏数。** 步骤 2 的做法是把 7 处循环注册展开成 78 行逐键注册；另一种是改门禁按语法树计数。倾向展开：不改门禁本身，而且 `app-core.js` 已经是这个约定。

**H. 审计脚本要不要入库。** 生成本次清单的两个脚本现在放在系统临时目录，不入库的话清单没法重新生成。倾向整理后放进 `scripts/`。

**I. 两处小项。** `__clawAuthReady` 这类「装载时点即契约」的键要不要也撤；`window.ClawFW._coderModelPresets` 不在桥键口径内，要不要纳入收尾。

## 度量方法与口径

- **扫描对象**：`public/` 下 250 个 JS 文件（237 个原生模块、13 个 classic 脚本），`test/` 下 674 个测试文件。按语法树解析。
- **桥键**：`KernelState.defineKey(domain, key, init)` 注册的 `key`。7 处循环注册按被遍历的对象展开。
- **引用**：对 `window.键` 和不带 `window.` 的裸写法的读、写、调用都算。裸写法在模块里同样解析到 `window` 属性。
- **零引用**：`public/` 下没有任何生产代码引用，含 `index.html` 里的内联脚本和 JS 文件里的内联事件写法。
- **提供方**：认领该域的模块；没有模块认领的，取注册所在的文件。
- **循环安全**：在现有静态 `import` 图上单独加一条调用关系，用门禁脚本同款的找环算法比对；成员集合出现新结果就算不安全。
- **静态图**：门禁脚本口径是 254 个文件、1,121 条相对值 `import`（含 ts 和 tsx）；桥分析只看 JS，是 236 个节点、1,116 条边。
- **覆盖不到的**：运行期按字符串拼接的属性名访问；测试是否真的依赖某个替身；「写在顶层立即执行函数里」的 24 处是近似识别。
- 每一步动手前按上面的口径重新核对，以代码为准。

## 不做的事

- 不转化已停用的功能域（`im-*`、`dispatch-*`、`flow-editor`、`home-dashboard`）。它们随各自的重做或退役处理。
- 不为收敛改动任何对外行为；`desktop-open`、`desktop-notify` 的「装载时点即契约」性质不因收敛而改变。
- 不引入新框架，不做与本目标无关的重构。
