# 前端 ESM 步骤 2：状态键撤桥后的测试注入写法

配套[计划书](2026-11-18-frontend-esm-convergence-remaining.md)的步骤 2（清掉没人引用的桥键）与步骤 3b 的测试改造。这套写法已经在 `agent-store` 域的 4 个键上验证过，后续各批照做。

## 结论

**用例经夹具的集中入口注入和读取状态。** 用例写 `await c.injectState(域名, 键名, 值)`、读 `await c.readState(域名, 键名)`，不直接调用模块实例上的 setter。

测试改法有三条要求：调用处看得出在往哪个模块注入或读取；键或 setter 不存在时必须报错；「模块装了没有、该现在写还是等装载后写」的判断集中在一处。后两条都要求夹具持有一张**域名 → 模块 → 键 → 导出名**的表。如果让用例直接调模块导出的 setter，每个用例就得自己知道模块路径、自己判断模块装了没有，装载顺序又散回各用例，读错名字也只会得到 `undefined`。

## 为什么不能再用 `window.键 = 值`

状态键撤桥前，夹具的回放通道是：

1. 用例在 classic 相或用例体里写 `window.键 = 值`（`window` 就是沙箱全局）；
2. `app-core.js` 的 `KernelState.defineKey('域', '键', 初值)` 把这个名字注册成 window 访问器；
3. 状态 owner 模块 `claim` 时，访问器的 setter 把值转发进模块的可变绑定。

键一旦离开桥，第 2 步的访问器不存在了。用例的 `window.键 = 值` 退化成**在沙箱上新建一个普通属性**，第 3 步的转发也不存在，owner 模块读到的还是自己的初值。整个过程**不报错**——这正是计划书点名的「静默失败的主要来源」。

另外两条失效路径，改这批键时也一并确认过：

- `test/p2-classic-hosts.js` 的 `replayProviderOverrides` 只在「提供方域（app-core / app-main）求值完、其余域尚未装载」的那一刻回放**提供方自己注册的**键（判据是静态扫描它源码里的 `KernelState.defineKey('域', '键'` 字面键）。注册行删掉后，这个键不再进 `owned` 集合，回放自然跳过，同样不报错。
- 浏览器夹具 `test/sidebar-layout-browser-fixture.mjs` 里手写了一批 `KernelState.defineKey('agent-store', …)` 来模拟 app-core 的注册。这类**测试侧复刻的生产注册清单**要和产品注册行同步删除，否则夹具会为一个生产已不注册的键造访问器，把「撤桥了」这件事在浏览器路径上掩盖掉。

## 集中入口长什么样

`test/p2-classic-hosts.js` 持有映射表（纯名字映射，不持状态）：

```js
export const ESM_STATE_DOMAINS = {
  'agent-store': {
    module: 'public/src/modules/agent-store-state.js',
    keys: {
      expandedProjectIds: { read: 'expandedProjectIds', write: 'setExpandedProjectIds' },
      lastAgentListRefreshAt: { read: 'lastAgentListRefreshAt', write: 'setLastAgentListRefreshAt' },
      lastCallStateRefreshAt: { read: 'lastCallStateRefreshAt', write: 'setLastCallStateRefreshAt' },
      loadAgentsInFlight: { read: 'loadAgentsInFlight', write: 'setLoadAgentsInFlight' },
    },
  },
};
```

`test/helpers/p2-esm-case.js` 的用例对象暴露两个方法，内部都是「查表 → 按需装载 → 调导出」：

```js
await c.injectState('agent-store', 'loadAgentsInFlight', pending); // 写：调模块导出的 setter
await c.readState('agent-store', 'loadAgentsInFlight');            // 读：取模块的可变绑定
```

三条要求各自的落点：

| 要求 | 落点 |
|---|---|
| 调用处一眼看得出在往哪个模块注入或读取状态 | 域与键名是两个参数，形如 `injectState('agent-store', 'loadAgentsInFlight', …)`；调用处不出现模块路径、不出现 setter 名 |
| 键或 setter 不存在时必须抛错 | `resolveStateDomain` 对未知域 / 未知键抛错；`writeDomainState` 对缺席的 setter 抛错；`readDomainState` 用 `'x' in namespace` 判导出是否存在（导出的当前值本身可能是 `undefined`，不能拿值判断） |
| 装载顺序判断集中在一处 | `injectState` / `readState` 内部 `await loadModuleInCase(module)` 按需装载，用例不需要知道「现在写还是等装载后写」 |

## 需要知道的三件事

**一、各用例拿到的是不是同一份模块实例。** 是。`withP2EsmCase` 的一个 case 就是一张 ESM 图：`p2-esm-graph.js` 用 `registerHooks` 给 `public/` 下每个解析结果追加同一个 case query，所以

- 同一 case 内 `c.injectState(...)` 装载的 `agent-store-state.js`，与用例之后 `c.load('public/src/modules/agent-store-state.js')`、以及图内任何模块静态 import 的，是**同一份实例**（`moduleCache` 按文件路径去重，静态依赖解析到同一个 URL）；
- 不同 case 之间是不同实例，模块级状态天然不跨用例。

因此「写进去的值」和「被测模块读到的值」是同一份，不需要额外的同步动作。直接往沙箱塞同名属性的写法（如 `Object.assign(ctx, { 键: 值 })`、`sandbox.键 = 值`）没有这个性质——属性与模块状态是两份，且写的时候不报错。夹具自身需要这个键在沙箱上按裸名可见时，用下面「两条通道」里的访问器通道，不要手写普通属性。

**二、用例之间要不要复位、怎么复位。** 不需要显式复位。一个 case = 一张图，`endCaseGraph` 之后整图丢弃，下一个 case 重新实例化，模块的 `export let` 回到声明初值。这也是为什么本批没有引入任何 `resetState()` 之类的接口：复位就是换图。

需要留意的是**同一 case 内的先后关系**：`injectState` 是写，`readState` 是读，用例若先断言初值再写入，顺序要自己排对（和原来写完再断言的习惯一致）。有一个例外：`frontend-agent-store-state-bridge.test.js` 的最后一个用例按生产路径 import 真实装载器宿主（地址不带 case query），会把 owner 绑到该用例的 window 上，所以它必须排在文件最后，文件里有注释标明。

**三、用例在模块装载前赋值怎么办。** 集中入口直接把这件事吸收了：`injectState` 会先装载模块再写。这里有一个语义差异需要说明，它决定「什么时候写」不再影响结果：

- 撤桥前，写在 claim 之前会被 `claim` 的初值吸收逻辑覆盖（哑存储里的值经 `impl.set` 推给模块，后写的赢），写在 claim 之后经 setter 转发；
- 撤桥后没有 claim 参与，`injectState` 先装载模块、再调 setter，写进去就是最终值——**不存在「先写后被初值覆盖」的窗口**。

因此用例不需要再区分「classic 相写」和「用例体写」。

## 两条通道：`injectState` / `readState` 与沙箱访问器

测试访问域状态有两条通道，分工按「有没有可以改成显式注入的调用处」来定。

**一、用例体直接读写 → `injectState` / `readState`（首选）。** 用例自己的代码要置现场值、或要断言状态，一律走集中入口：调用处看得出域和键，名字错了抛错，装载时序由入口统一处理。

**二、沙箱里的切片按裸名读写 → 访问器通道（`bindStateDomain`）。** 大量用例把生产代码切片后当普通脚本跑（`ctx.run` / `loadSource` / 脚本字符串），切片里就是 `currentMessages = …`、`renderInputRequests(currentInputRequests)` 这种裸标识符读写。这些调用点在**被切片的生产代码里**，测试没法把它们改写成显式注入。这类键离开桥以后，沙箱上的裸写会静默落到一个普通属性上、裸读取到的还是模块初值。

做法：`test/p2-classic-hosts.js` 的 `applyStateDomainAccessors(owner, 域, target)` 在 `target`（沙箱全局）上给该域每个键装 getter / setter，`get` 走 `readDomainState`、`set` 走 `writeDomainState`；键名、读名、写名全部取自 `ESM_STATE_DOMAINS`，没有第二份映射。导出或 setter 缺席直接抛错。

- **接入是自动的。** `p2-esm-case.js` 在每次模块装载后检查「哪些状态域 owner 已进入本 case 的图」（`p2-esm-graph.js` 的 `caseLoadedPaths()`），给进图的域接上访问器；用例走完再校验一遍「进图却未接」并抛错。因为自动接，用例不需要显式调用 `bindStateDomain`，也不会出现「模块装了、访问器没接」的静默分叉。`session-ui-context` 那类不经 `p2-esm-case` 的自建沙箱，自己调 `applyStateDomainAccessors` 并断言每个键都有 getter。
- **装载前写入照旧进模块。** classic 相（owner 尚未进图）写到沙箱上的值此时只是普通属性；接访问器时先用 setter 把它写进模块、再换装访问器，等价于桥接期 `claim` 吸收早写。沙箱自带的默认值（`createFrontendSandbox` 预置的 `[]` / `{}`）不算夹具写入，不会顶掉模块声明的初值。
- **测试体不依赖访问器。** 用例自己的断言用 `readState` / 模块命名空间，裸名只出现在被切成脚本的生产代码片段里。

**断言「键不在 window 上」时用 `hasBridgeAccessor`。** 访问器通道装出来的也是 get/set 描述符，`'键' in sandbox` 甚至描述符检查都分不出它和产品桥。`p2-classic-hosts` 的 `hasBridgeAccessor(target, 键)` 只认 `defineKey` 造的产品访问器（通道装的经 `isStateAccessorBound` 记账排除）。

## 示例：`agent-store` 域的 4 个键是怎么改的

产品侧：

- `public/src/modules/agent-store-state.js`：`loadAgentsInFlight = null`、`lastAgentListRefreshAt = 0`、`lastCallStateRefreshAt = 0`、`expandedProjectIds = new Set()` 写进声明；`KernelState.claim('agent-store', …)` 的 get / set 分支里删掉这 4 个键（其余 3 个仍在桥上）；导出 setter 保留不变。
- `public/src/app-core.js`：删掉这 4 条 `KernelState.defineKey('agent-store', …)` 注册行。跨域注册从 46 条降到 42 条。

测试侧（全部改为经集中入口，读改 `readState`，写改 `injectState`）：

| 文件 | 原来 | 现在 |
|---|---|---|
| `frontend-agent-store-state-bridge.test.js` | `window.expandedProjectIds = …`、`window.loadAgentsInFlight = …`、`window.lastAgentListRefreshAt` 读 | 拆成「仍上桥的 3 键」与「已撤桥的 4 键」两组用例；撤桥键改经模块导出读写，并新增一条断言「这 4 个键不再出现在 window 上」 |
| `frontend-agent-snapshot-loader.test.js` | `c.window.loadAgentsInFlight` 读 2 处 | `await c.readState('agent-store', 'loadAgentsInFlight')` |
| `frontend-sidebar-close-delete.test.js` | `h.ctx.loadAgentsInFlight = inFlight.promise` | `await activeCase.c.injectState('agent-store', 'loadAgentsInFlight', inFlight.promise)` |
| `frontend-sidebar-runtime-stop.test.js` | `c.window.loadAgentsInFlight = inFlight.promise` | `await c.injectState('agent-store', 'loadAgentsInFlight', inFlight.promise)` |
| `frontend-sidebar-freshness.test.js` | `loadAgentsInFlight: null` / `h.ctx.loadAgentsInFlight = null` 2 处 | `await h.p2case.injectState(…)`（harness 返回值新增 `p2case` 字段，就是 `c`） |
| `ph-project-frontend-projection.test.js` | `Object.assign(..., { loadAgentsInFlight: null })` 2 处 | 同一处先 `await c.injectState(…)`，再从 `Object.assign` 里摘掉该键 |
| `frontend-msg-probe.test.js`、`frontend-poll-session-consistency.test.js` | 沙箱脚本里裸写 `lastAgentListRefreshAt = Date.now()` | 脚本之前 `await c.injectState('agent-store', 'lastAgentListRefreshAt', Date.now())`，脚本里删掉该行 |
| `sidebar-layout-browser-fixture.mjs` | 手写 3 条 `KernelState.defineKey('agent-store', …)` | 删除（生产不再注册这三个键） |

**`injectState` 刻意不返回值。** 写进 `loadAgentsInFlight` 的正是「在飞请求」这类 promise；如果 `injectState` 把注入值回传，`async` 方法会 await 它，用例就拿不到控制权（表现为用例超时）。要读回写入的值用 `readState`。

## 后续各批的清单

1. 先跑一遍本批涉及的测试文件，记下通过数（撤桥后这些数不能减少）。
2. 产品侧：初值搬进 owner 模块声明，删 `app-core.js` 的注册行与 claim 分支。**一次只做一个域**（计划书按域分提交，因为这会改变初始化的位置）。
3. 测试侧：`grep` 出该域各键在 `test/` 下的全部写法——`window.键`、裸 `键 =`、`Object.assign(沙箱, { 键: … })`、以及脚本字符串里的裸赋值，四种都要查。用例自己的代码改成 `injectState` / `readState`；落在**被切片的生产代码**里的裸名读写没有可改写的调用处，由访问器通道承接（见上文「两条通道」），此时只把夹具侧的现场值经 `injectState` 写进模块。
4. 浏览器夹具里手写复刻生产注册清单的地方（`KernelState.defineKey(...)`）同步删除。
5. 用 `KERNEL_BRIDGE_UPDATE_BASELINE=1 node --test test/kernel-bridge-debt-gate.test.js` 下调基线。
6. 变异抽查：把搬过去的一个初值改错，确认有测试变红；往一个不存在的键注入，确认抛错。
7. 确认注入真的到达了被测代码：把 `writeDomainState` 里的 `setter(value)` 那一行临时去掉，注入了非初值的用例应当有测试变红，做完还原。全部仍然通过时逐个确认原因，只有两种可以接受：注入的就是初值（如 `null`），或这个值只是搭环境用、断言并不依赖它。

新增域时只改 `ESM_STATE_DOMAINS` 一处，用例侧不引入新 API。

### 初值若依赖浏览器全局，必须容错（i18n-environment 实测）

`currentTheme` 撤桥前由 app-core 注册：

```js
window.KernelState.defineKey('i18n-environment', 'currentTheme', localStorage.getItem('agentdev-theme') || 'dark');
```

初值搬进 owner 模块时若照抄成 `export let` / `state.x = localStorage.getItem(...)`，模块就多了一条**求值期**的浏览器全局依赖。生产里没问题（浏览器恒有 localStorage），但 Node 测试里主 realm 未必有——`loadModuleOnce(..., { installGlobals: false })` 这类宿主只绑 `window` / `document`，模块一求值就抛 `ReferenceError: localStorage is not defined`，整条 import 链连同依赖它的用例一起挂掉。

本批实测影响面：34 个装载 `i18n-environment-state.js` 的测试文件全部失败（`frontend-feature-ui-registry` 26 例、`p2-w1-2-panel-bootstrap` 8 例等），`test:core` 从全绿变成 25 失败。

**做法**：按 `app-core.js` 里 `loadChatProcessVisibility()` 的既有模式包一层 try/catch 再取值。

```js
function readPersistedTheme() {
  try {
    return localStorage.getItem('agentdev-theme') || 'dark';
  } catch (error) {
    return 'dark';
  }
}
```

`ReferenceError` 在模块作用域下是可捕获的运行时异常（`localStorage` 解析失败即抛），所以同一段代码同时覆盖「主 realm 没有这个全局」和「浏览器禁用存储导致访问抛错」两种情况，二者都退到默认值——与撤桥前 app-core 在同类环境下会崩相比，这是**更强**的行为，不是削弱。

后续各批检查清单加一条：**搬初值时先看表达式里有没有浏览器全局**（`localStorage` / `sessionStorage` / `document` / `window.xxx`）。有的话，要么走上面的容错取值，要么初值是纯字面量（对象 / 数组 / 数字 / null 这类，本批其余 25 个键都属于此类，无此问题）。

### 第 7 条的实测发现（第二批补充）

做完第 7 条的变异抽查后，有两类"注入不改也能通过"的情况反复出现，判断时按这两类归档：

1. **注入的就是初值。** 模块声明初值与用例注入值相同（数组 / 对象 / 数字都可能），去掉 `setter(value)` 结果一样。这类用例本身没有错——它们要的就是默认状态——但**不能拿它们当注入通道有效的证据**。每批至少要有一个注入非初值的用例。
2. **值只用来搭环境。** 注入后用例的断言实际只依赖同批的另一个键或 DOM 状态，注入值本身没被读到。这种情况按第 7 条要逐个写明，并考虑补一条直接断言状态被读到的用例。

另外，`readDomainState` 用 `'x' in namespace` 而不是判值，这一点值得单独钉住：`export let x` 在第一次赋值前就是 `undefined`，判值会把它误报成"导出丢了"。这条契约现在由 `test/p2-esm-state-injection-contract.test.js` 覆盖。

### 读「同步置上、异步清除」的状态不能在断言点 await（orchestration 实测）

撤桥前 `c.read('键')` 走 window 访问器，**同步**取当前值；`readState` 则是 `async`（内部要先 `await loadModuleInCase`）。把原来的同步读直接换成 `await c.readState(...)`，会给事件循环让出一个微任务——如果被测代码在同一段同步路径里先置值、再由 fetch 的 `.then` 清除它，清除就会插在 `await` 与断言之间，断言读到的已不是原先那个时点。

`_chatLoadingSession` 正是这种形状：`selectWorkspaceSurface` 同步 `beginLoading()` 置 `true`，`_loadAwaitSurfaceMessages` 的 `.then` 里 `clearChatLoadingSession()` 清成 `false`。把它改成 `await c.readState` 后断言变红，但这是**测试时点漂移**，不是产品回归。

做法：需要在同步断言点读时，在用例开头 `await c.load(owner 模块)` 拿到命名空间，之后**直接读可变绑定**（`orch._chatLoadingSession`）。这仍是真实模块的同一个实例，只是绕开了 `readState` 内部的 await。判断某个读能不能改成 `readState` 的提问方式是：**这个值在断言点之后还会被异步改动吗？** 会，就必须同步读；不会（配置、快照、初值），`readState` 更清楚。

## 已知边界

- 表里只登记**状态键**（`export let` + setter 的写法）。函数型替身（`window.fn = 假函数`）不走这条通道，处理办法见计划书步骤 3b：让真实函数跑、改用宿主工厂注入，或删掉所测行为已不存在的用例。
- `injectState` 只保证值写进了模块，不保证被测代码用了它。注入的值只是搭环境用时，写入路径即使坏了测试也不会变红，要靠上面清单第 7 条的变异抽查发现。
- 访问器通道只覆盖 `ESM_STATE_DOMAINS` 登记过的状态键。切片里读写**函数型**桥键（`window.fn`）仍走产品桥，不在这条通道范围。
- `injectState` 写入的是模块的可变绑定，**不校验值的形状**。用例写错类型仍会失败在断言处，不在注入处——这与原来的 `window.键 = 值` 一致，未加额外防御。
- 按变量名动态访问（`window[变量]`）不在本表覆盖范围内。审计已确认生产代码里没有这种写法，测试侧改完本批后也为 0。
