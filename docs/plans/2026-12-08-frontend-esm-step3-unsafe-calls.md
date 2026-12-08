# 前端 ESM 收敛：会成环的调用怎么处理（步骤 3 设计）

配套[计划书](2026-11-18-frontend-esm-convergence-remaining.md)的步骤 3 和[执行清单](2026-12-08-frontend-esm-convergence-inventory.md)第 5 节。数据对应提交 `74b34690`，来自静态分析，没有逐条试改。

## 结论

步骤 3 里有 85 条调用关系（349 处、79 个键、50 个调用方）直接改成 `import` 会造出新循环，或让现有的循环变大。它们不需要逐条重新设计：其中 228 处（65%）落在六组函数上，每组用一个办法解决，剩下 121 处再按簇处理。

施工顺序因此是：先做这六组（它们是结构性改动），再统一按文件替换其余调用。反过来做的话，同一个文件要改两遍：第一遍改它不成环的调用，第二遍再回来改成环的。

## 为什么会成环

一条调用会成环，是因为提供方已经有一条静态 import 的路径绕回调用方。查每个调用方的反向引用，原因集中在三处。

**一、外壳回调。** `app-ui.js` 为了画界面，import 了许多下层模块的渲染函数，例如 `chat-renderer.js` 的 `render`、`debug-logs.js` 的 `renderLogsPanel`。这些模块改完状态后，又回头调用 `app-ui.js` 的 `renderCurrentMainView()` 请它重画。`app-ui.js` 只被入口文件 `kernel-entry.js` 引入，没有任何业务模块 import 它，所以下层模块只要不 import 它就没有循环。50 个调用方里，22 个的相关反向边里有 `app-ui.js`，其中 9 个只有这一条。

**二、定义在枢纽文件里的普通函数。** 一批只读状态或只做纯计算的函数定义在 `app-ui.js` 和 `app-main.js` 里，例如 `isChatSurfaceActive`、`getCurrentAgentRecord`、`upsertConnectedAgent`、`toEpochMs`。枢纽 import 的下层模块要用它们，只能回头调用。把函数搬到下层模块，调用方向就顺了。

**三、现有循环内部的互相引用。** C1（18 个文件）和 C2（8 个文件）的成员互相 import，编号见清单第 1 节。循环外的模块调用它们的成员，例如 `runtime-status.js` 调 `sidebar-operations.js`，或者成员跨簇调用，例如 `ctx-menu-items.js` 调 `workspace-actions.js`，都会把循环并大。这一类才需要逐簇看，约占 35%。

其中有一条边的影响最大：`agent-snapshot-loader-host.js`（C1 成员）import 了 `sidebar-render.js` 的宿主工厂，并在加载时调用。P4 计划文档已经记下这条边是收敛的前提。`sidebar-render.js` 的 63 处调用全都因为它成环。

## 六组函数和两种办法

| 组 | 被调用的键（处数） | 现在定义在 | 办法 |
|---|---|---|---|
| A 请求重画 | `renderCurrentMainView`（98） | `app-ui.js` | 接缝 |
| B 界面模式 | `isChatSurfaceActive`（30）、`shouldRenderWorkspaceSurface`（16）、`setPreferredUnitMode`（10）、`ensureUnitMode`（1） | `app-ui.js` | 下沉 |
| C Agent 记录 | `app-ui.js`：`getRuntimeAwareAgentRecord`（6）、`upsertConnectedAgent`（4）、`getRuntimeAwareAgentName`（1）。`app-main.js`：`_getSessionInputCacheKey`（6）、`getCurrentAgentRecord`（2）、`getCurrentHostAgentRecord`（2）、`isRuntimeItemActive`（2）、`toEpochMs`（2）、`isAgentActive`（1）、`groupConnectedAgents`（1） | `app-ui.js`、`app-main.js` | 下沉 |
| D 右键菜单 | `closeCtxMenu`（24）、`showCtxMenu`（3） | `app-ui.js` | 下沉 |
| E 动作分发 | `runWorkspaceAction`（15） | `modules/workspace-actions.js` | 接缝 |
| F 日志筛选 | `updateLogFilter`（4） | `app-ui.js` | 下沉 |

合计 228 处，涉及 50 个调用方中的 42 个（有的调用方横跨几组）。

### 接缝

接缝是一个不 import 任何项目模块的小模块。以「请求重画」为例：它导出 `requestMainViewRender(...)` 和 `registerMainViewRenderer(fn)` 两个函数。`app-ui.js` 求值时把自己的 `renderCurrentMainView` 登记进去，所有调用方改为 import `requestMainViewRender`。依赖方向变成「调用方 → 接缝 ← `app-ui.js`」，没有循环。

- 接缝原样转发参数。`renderCurrentMainView` 的调用写法只有三种：120 处不传参，2 处转发参数，1 处传一个参数。
- 没有登记就调用会直接抛错，不会静默跳过。
- 测试经 `registerMainViewRenderer(替身)` 注入，不再写 `window.renderCurrentMainView = ...`。
- `window.renderCurrentMainView` 本身在步骤 3 结束时仍要保留。调度界面的普通脚本 `dispatch-ui.js`（点开才加载）有 3 处把它写在按钮的内联事件属性里，这类调用没法改成 import，只认 `window` 上的这个名字。`app-ui.js` 登记进接缝的那个函数要同时留在这个键上。

接缝和桥的区别有三点：依赖写在 import 里，循环检查能扫到；一个接缝只管一件事；没登记时报错。它是计划书步骤 3c 列过的「由上层把宿主工厂传进来」的一种写法。

### 下沉

把函数连同它依赖的状态搬到下层模块，枢纽文件和原来的调用方都从新模块 import。

- **新模块只能依赖状态模块和 `app-core.js` 这类底层提供方**，不能 import C1–C6 的任何成员，否则调用方会被并进那个循环。
- **函数里靠 `window.键` 取的默认参数改成 import**，例如 `agent = window.getCurrentAgentRecord()`。
- **附带动作改成订阅。** `setPreferredUnitMode` 现在直接调用 `chat-viewport.js` 的函数来记忆和恢复滚动位置，还会刷新面板数据。下沉后由新模块提供订阅接口，`chat-viewport.js` 和 `app-ui.js` 各自求值时登记。
- **搬家不改行为。** 搬之前要有覆盖这个函数的测试，没有就先补。

各组要留意的地方：

- **B 组**：`ensureUnitMode` 用到 `project-data.js`（C1 成员）的 `canEnterWorkspaceChat`，下沉前要先看这个判断能不能一起搬。其余依赖是 `render-entry-state.js` 的 `currentWorkspaceTab` 和 `app-core.js` 的 `getCurrentUnitUi`、`isTablessHostSurface`、`hasPendingSessionNavigation`。
- **C 组**：`isAgentActive` 和 `isRuntimeItemActive` 还调用桥键 `getActiveThreadInputTarget`，`_getSessionInputCacheKey` 还用 `readConversationVisit` 和 `getRuntimeContextKey`，要确认它们都在下层。`getCurrentAgentRecord` 是全仓被调用最多的键（140 处、18 个文件），搬下去以后其中原本安全的调用也一起变简单。
- **D 组**：`renderCtxItems`、`showCtxMenu`、`closeCtxMenu` 和目标状态 `_ctxTarget` 都在 `app-ui.js`（第 2383–2438 行），整体搬成一个只依赖 `dom-refs.js` 的模块。`ctx-menu-items.js` 回调 `closeCtxMenu` 20 次。
- **E 组**：`runWorkspaceAction` 按 `action.type` 分发导航动作，`workspace-actions.js` 自己 import 了 C2 的三个成员（`ctx-menu-items.js`、`session-list-render.js`、`session-ui.js`）和 C4 的 `thread-store-domain.js`。用接缝还是改它的 import，没有细看，见「没有验证的部分」。
- **F 组**：`updateLogFilter` 只改日志面板自己的筛选状态并触发重画，搬进 `debug-logs.js`。重画走 A 组的接缝。

## 剩下的 121 处

- **`sidebar-render.js` 调进 C1、C2 的成员和各个加载器**，54 处。先解掉 `agent-snapshot-loader-host.js` 那条反向边：宿主改由 `sidebar-render.js` 在求值时注入，`agent-snapshot-loader-host.js` 不再 import 它。解掉以后重新判一遍，这 54 处里有一部分会自动变成安全。
- **`runtime-status.js`**，23 处：19 处调 C1、C2 的成员（`sidebar-operations.js`、`project-data.js`、`template-engine.js`、`session-mutation.js` 属 C1，`sidebar-pin-color.js` 属 C2），4 处调 `sidebar-render.js` 的 `renderAgentList`。其中 `getPathLeaf`、`getToolDisplayName`、`SIDEBAR_TODO_COLORS` 是纯函数和常量，可以下沉。
- **切换语言后逐个刷新界面**：`i18n-environment-state.js` 13 处（`renderAgentList`、`renderBrandCard`、`renderFeaturePanel`、`syncRailButtons`、`updateCurrentAgentChrome`、通知状态 5 处）。改成订阅「语言已切换」，由各界面自己登记刷新函数。
- **`app-ui.js` 其余被下层回调的函数** 9 处：`renderWorkspaceSurface` 2、`_cascadeCentralWidth` 2，`renderFWDetail`、`renderFWList`、`renderAssemblyWorkbenchStageFlow`、`resetRuntimeBackedSurfaceState`、`createWorkspaceSurfaceHost` 各 1。逐个看是搬回各自的界面模块，还是走接缝。
- **聊天区互相回调** 12 处：`lazy-tool-content.js` 调 `chat-renderer.js` 7 处，`chat-process-visibility.js` 调 `chat-renderer.js` 2 处，`chat-row-visibility.js` 调 `chat-viewport.js` 3 处。`chat-viewport.js` 和 `chat-renderer.js` 互为反向引用。
- **输入区互相回调** 5 处：`p2-w2-3b-rollback-domain.js` 调 `input-render.js` 1 处，`input-actions.js` 调 `chat-renderer.js` 和 `persistent-input.js` 各 1 处，`reference-drop-targets.js` 调 `persistent-input.js` 2 处。
- **其余零散** 5 处：`dom-refs.js` 3 处（调 `p2-w2-10-workspace-docset.js` 和 `chat-process-visibility.js`），`i18n.js` 和 `debug-overview.js` 各 1 处。

## 施工顺序

1. **六组各一个工单，共 6 个结构性提交。** 每个工单做三件事：建接缝或新模块并搬函数；把这一组的调用全部改成 import；把测试里对应的替身改成经接缝或新模块注入。每个单独验收。
2. **剩下的 121 处按簇处理。** 每簇先调查、定方向，再派工。`sidebar-render.js` 那一簇排在最前。
3. **最后做纯机械替换**：原定的 435 条，加上前面各步解锁的调用，按文件分批，每批不超过 30 处。

每批验收沿用计划书的 6 条。另加两条：

- 每建一个接缝或新模块，用 `npm run check:cycles` 确认它没有带来新循环，并在提交说明里写明它只依赖哪些模块。
- 对接缝做一次变异抽查：把登记那一步删掉，确认有测试变红。

## 没有验证的部分

- 全部是静态分析，没有逐条试改。六组的处数和分组是准的，每一组能不能按设想的办法做完，要等动手时确认。
- 接缝里的登记是模块级状态。测试之间是否隔离（每个用例一份模块实例，还是同一进程共用）没有确认；如果是共用，夹具里要在每个用例后重置。
- `runWorkspaceAction` 用接缝还是改 `workspace-actions.js` 的 import，没有细看它的分发逻辑。
- 新模块的名字没有定，按仓库既有命名（`*-state`、`*-host`）来。
