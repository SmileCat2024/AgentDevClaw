# ADR-0056: 面板插件的依赖共享与隔离契约——React 实例身份、样式边界与 SDK 分层

日期：2026-11-24
状态：Proposed（契约已决策；宿主侧改动待实施——2026-11-24 已先行落地第 2、4 步，范围见 §4 与实施步骤；SDK 主体等第一个外部面板插件出现后从真实需求抽取）
关联：[ADR-0044](0044-frontend-panel-plugins-and-effect-ownership.md)（面板插件协议第四维度；本篇修订其不做清单"宿主不提供构建链"一条，
"不做插件间 provide/inject"不改判）、[ADR-0045](0045-external-plugin-package-and-workspace-assembly.md)（单 tgz 三面与资产 URL）、
[ADR-0046](0046-plugin-management-product-system.md)（面板协议 minor 冻结承诺：本篇新增字段均缺省兼容）、
[ADR-0052](0052-plugin-model-and-mental-model.md)（面板对象模型与资产 URL 寻址）、
[ADR-0053](0053-structural-advantage-as-architecture-commitments.md)（共享 React 入口属"契约冻结"类承诺）、
[ADR-0055](0055-plugin-server-host-process-isolation.md)（宿主能力面的前例，本篇后续会师点）

## 背景

产品对面板插件的承诺是"解 tgz 即用，不依赖 npm，不假设联网"——桌面壳场景下用户机器可能根本没有
Node 包管理环境。这个承诺目前靠作者自觉维持，宿主没有任何机器校验。随着 workspace-files 成为第一个
React 面板、以及面板插件化的推进，以下六个事实决定了契约必须显式化：

1. **内置 React 面板的依赖处理已是"插件形态"但不是"对外契约"。** `scripts/build-react-panels.mjs`
   把 React 系列 external 并重写到 `/src/react-panels-dist/shared/react.js?v=^19.3.1`，其余依赖
   （xlsx 875 KB、docx-preview 148 KB、jszip 95 KB）内联进单文件，末尾校验裸 React 导入残留即抛错。
   这套机制只服务 Claw 内置面板，外部插件作者无从复用，共享 URL 的路径与版本语义也未对外承诺。
2. **外部插件面板已自带 React 并验证可用。** agentero 的 `client/index.js`（2.1 MB 单文件）含完整
   React，经 `/protoclaw/feature-assets/<pkg>/<ver>/` 动态 import，ADR-0055 记录其端到端回归通过。
   宿主页面本体不含 React；多 React root 并存（React 17+ 事件委托挂各自 root）互不干扰。
3. **面板样式全局，无任何隔离。** 前端零 Shadow DOM；面板自己 `document.head.append(style)`
   （`workspace-files/index.tsx` 中），并借用宿主全局类 `gen-ui-surface-tab*`
   （`public/styles/generative-ui.css` 的 `gen-ui-surface-tab*` 规则段，面板 `style.css` 头注明言
   "复用全局体系"）。agentero 向 `document.head` 注入 3 处 `<style>`。所有面板共用同一全局命名空间，
   冲突没有机制可拦。
4. **共享 React 产物是 development 构建。** `shared/react-dom-client.js` 开头即 `scheduler.development`，
   1.11 MB 未压缩，构建脚本无 `define NODE_ENV=production`、无 `minify`。
5. **manifest 面板声明无 UI 运行时依赖与隔离模式字段。** `normalizePanelDeclaration`（`plugin-ui.js`）
   只有 id / entry / scope / label / description / icon / order / when.surfaces；`requirements` 仅展示。
6. **0044 不做清单"宿主不提供构建链"已被事实突破。** workspace-files 引入 React 与 esbuild 构建链，
   该条需改判。

## 决策

### 1. 依赖两分类：工具类可选共享，单例类二选一无中间态

判据是一条：**该库是否持有模块级可变状态且被多个模块隐式共享。**

- **工具类**（无模块级状态：xlsx、dayjs、highlight.js 等）——宿主可选提供，插件可选使用（external 到
  宿主 URL 或 bundle 进单文件皆合法）。多带一份只有体积代价，无正确性问题。
- **单例类**（模块级状态：React 本体、react-dom、react-router、状态库、CSS-in-JS 等）——每个面板
  **二选一**：`shared`（React 及所有依赖 React 的包一并 external 到宿主共享 URL）或 `bundled`
  （全部 bundle，面板自成一体）。不允许"React external 但 react-router bundle"这类部分共享——
  react-router 内部 hooks 会调到自带的另一份 React，等同于两份实例。

"统一可选共享"对单例类被否决（见"被否决的方案"）：它会制造"各自能跑、组合时才炸"的中间态。

### 2. React 实例身份：声明即承诺，挂载时校验

manifest 面板声明新增字段 `react`：

```
ui.panels[].react: 'bundled' | 'shared'     // 缺省 'bundled'
```

缺省 `bundled` 是向后兼容选择：现有外部 React 面板（agentero）均为自带，共享 URL 从未对外承诺，
存量包零改动。

`react` 与 §4 的 `isolation` 都挂在面板声明上：外部包写在 manifest `ui.panels[]`，内置面板写在
0044 §4 的面板注册对象上，宿主把两者合流为同一归一化声明后再消费。

声明 `shared` 的面板，其 `entry` 模块**必须**导出探针：

```
export const __clawSharedDeps = { react: React };   // 值为该模块实际持有的 React 对象
```

宿主在调用 `mountBody` 前比较 `__clawSharedDeps.react === 宿主共享实例`（同一 URL 的 ES module 在页面
内只求值一次，走共享 URL 的所有面板拿到的是同一对象；自带的拿到 bundle 内部的另一份）。不相等即
拒绝挂载，错误说明"声明 shared 但检测到自带实例，请检查构建配置是否将 react 设为 external"。这是
fail-fast：把"到组件组合那一刻才炸"提前到"打开面板那一刻"。探针取对象形式，将来其他单例类依赖可
复用同一探针。

**不用 `$$typeof` 判定**：React 元素标记是 `Symbol.for('react.element')`，全局符号注册表对所有版本
一致，区分不了实例。

**版本是实例身份的一部分。** 共享 URL 按 major 分段（形态见 §5）；宿主升 React major 时新旧 major
并存（见 §5 冻结承诺），面板只声明 `shared`、取宿主默认 major。多 major 并存时面板显式选 major 的
字段形态，等真实需求出现再加（见"后续会师"）。

### 3. 隔离的边界：组合能力，不是显示能力

`bundled` 面板照常被宿主挂进容器、正常渲染、正常参与事件分发与 feature-comms 通道；它放弃的**只是
React 组件组合能力**——不能把组件作为 children 传给其他面板或宿主，也不能接收其他面板传入的组件。

`shared` 面板之间因持有同一实例而**具备**组合能力，但本篇**不提供**组合机制：0044 不做清单"不做
插件间 provide/inject，UI 是加法世界，插件彼此隔离"不改判。本篇只保证一件事——将来若提供组合机制，
`shared` 面板是可参与的集合，`bundled` 面板被显式排除，而不是到那时再逐个排查谁用了哪份 React。

跨实例 portal（`createPortal` 到另一面板的 DOM 节点）技术上可行，但事件沿 React 树冒泡而非 DOM 树，
行为不可预期，不在契约内、不承诺。

### 4. 样式边界：shadow 隔离 opt-in，组件自带样式，主题靠变量穿透

manifest 面板声明新增字段 `isolation`：

```
ui.panels[].isolation: 'legacy' | 'shadow'   // 缺省 'legacy'
```

缺省 `legacy` 即现状（容器型面板全权接管 `bodyEl`，样式全局）。现有 agentero 等不改 manifest
行为不变——这是选 opt-in 而非一刀切的决定性理由：一刀切会让所有向 `document.head` 注入样式的存量
面板整面板裸掉。

声明 `shadow` 的面板，宿主在调用 `mountBody` 前准备好 shadow root，传给面板的 `bodyEl` 就是这个
shadow root。宿主自有容器样式（`.feature-panel-body` 等）在 shadow host 外层，不受影响。

shadow host 用哪个元素（2026-11-24 实施时明确）：无现场形态的容器面板（外部插件面板的常态）由宿主在
`.feature-panel-body` 内新建一个包装元素作 shadow host，随面板卸载一并移除。`.feature-panel-body` 由
全部面板共用，而 shadow root 挂上后无法单独摘除——挂在共用容器上，之后渲染进该容器的所有面板内容
都不可见。现场实例面板（ADR-0057）每次挂载本来就有独占的容器节点，其 shadow 化尚未实施，届时以
该节点为 shadow host。

清单声明与实现模块的合流点：清单里的 `react` / `isolation` 随面板声明下发，成为懒面板占位的 meta；
实现模块注册并替换占位时沿用占位上的值。任一处声明即生效。

呈现声明在替换占位时同样合流。侧栏按钮的文字与图标、自定义排序、面板标题与界面过滤读的都是替换后的
面板对象，所以实现模块只提供行为时不必在模块里再写一遍声明：

- `label` / `icon` / `order` / `description` 以清单为准——运行期的声明更新也是写回这里。
- `title` 只在模块没有自带时沿用清单的：模块的 `title` 可以是随状态变化的函数。
- `when` 逐字段取值：模块声明的字段优先，没声明的沿用清单。

三条配套规则：

- **面板样式必须注入自己的 shadow root**，不得写 `document.head`。SDK 出来前由作者自律；出来后由
  `host.injectStyle(css)` 收口（见 §7）。向 `document.head` 注入样式的第三方库（如 agentero）
  在 shadow 面板内必须改注入目标。
- **主题只经 CSS 自定义属性穿透。** 自定义属性（`--text-primary` 等）自动从宿主元素继承进 shadow
  tree，是唯一天然跨边界的样式通道。面板样式一律 `var(--...)`，不写颜色字面量；宿主在 `:root` 与
  `body[data-theme]` 定义变量——这是 Claw 现状（`base.css` 的 `:root` 块；workspace-files `style.css`
  已使用 `var()`），暗色亮色切换对所有 shadow 面板同时生效，零额外成本。
- **事件委托改用 `composedPath()`。** `action-dispatcher.js` 的 document 级监听下，shadow 内
  事件冒泡到 document 时 `target` 被重定向为 shadow host；按 `data-action` 分发须遍历
  `event.composedPath()` 查找，兼容 shadow 内外。

多个 shadow root 通过 `adoptedStyleSheets` 引用同一 `CSSStyleSheet` 对象，不复制文本——这是 SDK
共享组件携带样式的载体（§7）。`.hidden`、`.sr-only` 一类全局工具类不会自动进 shadow，由共享样式表
统一提供。

宿主自有 UI 不进 shadow，全局 CSS 现状不变。本篇是**止损线**（新面板不再向全局命名空间加东西），
不是宿主存量样式的修复器；后者是独立工程。

### 5. 共享 React 入口升格为契约，并修 production 构建

现有 `/src/react-panels-dist/shared/react.js?v=^19.3.1` 从构建副产品升格为公开契约：

- **路径稳定**：`/claw-shared/react@<major>/{react,react-dom,react-jsx-runtime,react-dom-client}.js`，
  按 major 分段目录，目录内文件名固定。它位于宿主静态空间，不在 ADR-0052 §7 的 feature-assets 空间
  （后者是插件包资产）。
- **内容不可变**：同一 major 目录内，宿主只做向后兼容的 minor / patch 升级，面板无需重验。
- **major 冻结**：宿主升级 React major 时，旧 major 目录至少保留一个大版本周期（ADR-0053 "契约冻结"
  类承诺），让存量 `shared` 面板在重验前继续可用。
- **构建切 production**：`build-react-panels.mjs` 的 shared build 增加
  `define: { 'process.env.NODE_ENV': '"production"' }` 与 `minify: true`。development 构建对外承诺
  "共享省体积"名不副实（1.11 MB），且带运行时校验开销。

### 6. "免 npm"从口头约定升级为可校验契约

- **面板 entry 产物不得含裸 npm 说明符 import**（静态 `from 'pkg'` 与动态 `import('pkg')` 皆算；以
  `./`、`/`、`http(s)://` 开头的不算）。校验两点：打包阶段（SDK 构建 CLI，主防线，让"忘记配置"的
  结果是正确的 external）+ 导入阶段（服务端静态扫描 `client/` 产物，兜底）。导入阶段发现裸说明符
  **拒绝导入**而非警告——这种错误只在浏览器运行时暴露为白屏，用户无法自助诊断，必须在安装时拦住。
- **`requirements` 从展示元数据升级为导入时校验**：node 版本、平台、`external` 前置（如 LibreOffice，
  `CLAW_SOFFICE_PATH` 可指定）。不满足即拒绝并明确告知缺什么。此项与其他各节无依赖，独立可做。
- 运行时外链资源（`fetch('https://…')`、外链字体 / CSS）本篇不强制，但应在 `requirements` 声明。

### 7. SDK 分层与实施顺序

SDK 内容按成熟度分三层推进：

**现在即做，全是宿主内部改动，不依赖 SDK**：§5 共享 React 构建切 production 与 URL 分段；§2 / §4
两个 manifest 字段进 `normalizePanelDeclaration`（缺省兼容）；§4 `action-dispatcher` 改
`composedPath`；§4 `debug-panel-host` 对 `isolation: 'shadow'` 面板 attachShadow；workspace-files
迁 shadow（样式注入改 shadow root、把借用的 `gen-ui-surface-tab*` 页签样式搬进面板自己的
`style.css`——短期接受一份重复，以 SDK 共享组件为未来权威源；`window.hljs` 改为面板自带
highlight.js，消除隐式宿主依赖）。

**契约先定，实现等消费者**：§2 React 实例校验代码——等第一个声明 `shared` 的外部面板出现时实现
并以它验证。

**等第一个外部面板插件，从真实需求抽最小集**：共享组件库（自带样式 + `adoptedStyleSheets`）、
external 构建配置、`host.injectStyle`、打包 CLI 的裸说明符校验。只有一个面板时做这些既是纯成本，
又无真实需求校准接口。

契约先于载体：本篇先行定稿，SDK 各层按上述节奏落地。

## 对上层的影响

- **ADR-0044 不做清单**："宿主不提供构建链，容器型面板渲染栈自选，预编译产物自带"改判为——宿主提供
  共享 React 入口与实例契约（§2 §5）；构建工具由 SDK 承载（§7，后续）。"不做插件间 provide/inject"
  不改判（§3）。"不在本 ADR 承诺 host API 对第三方的契约稳定性"不变——本篇只冻结共享 React 入口。
- **ADR-0046 面板协议 minor 冻结**：新增字段 `react` / `isolation` 均有缺省值且缺省等于现状，存量包
  零改动；探针 `__clawSharedDeps` 仅 `shared` 面板需要。
- **ADR-0053 契约冻结**：共享 React URL 按 major 冻结，是本篇新增的显式承诺。
- **ADR-0052 §7 URL 空间**：共享依赖 URL 在宿主静态空间 `/claw-shared/`，与插件包资产空间
  `/protoclaw/feature-assets/` 并列，不混用。

## 被否决的方案

- **所有依赖统一"可选共享"**（含 React）：对单例类制造"各自能跑、组合时才炸"的中间态，且无法在
  安装时判定谁和谁能组合。否决，改为单例类二选一。
- **强制共享 React、禁止自带**：剥夺插件"完整性、独立性、可靠性"的正当选择，agentero 等存量自带
  面板需返工。否决。
- **样式隔离一刀切**：存量向 `document.head` 注入样式的面板整面板裸掉。否决，改 opt-in。
- **SDK 先行**：无消费者时设计接口，大概率返工。否决，改分层推进。
- **用 `$$typeof` 判 React 实例**：全局 Symbol 不区分版本。否决。
- **导入阶段发现裸说明符只警告**：用户在浏览器白屏前无感知。否决，拒绝导入。

## 后续会师（不在本篇范围）

- **宿主能力面**：面板数据面在 plugin-host 子进程内拿不到 session 索引、项目表等宿主事实
  （ADR-0055 收权），`resolveSessionRuntimeDirectory`、office 转 PDF 等需以"宿主代查、只下发已授权
  根"的命名接口开放。需单独 ADR，沿 ADR-0055"新增能力必须显式注册为命名接口"的纪律。
- **共享组件库 API 与主题 token 清单**：哪些组件进 SDK、变量命名规范。
- **插件间组合机制**（若未来需要）及 `shared` 面板显式选 major 的字段形态。
- **宿主自有 UI 的存量样式治理**：与本篇并列的独立工程。

## 实施步骤

每步一个可验证单元，顺序即依赖顺序：

1. 共享 React 构建切 production、URL 按 major 分段（§5）。验证：产物体积下降；workspace-files 面板
   功能不变；`build-meta.json` 记录 major。
2. 面板声明归一化（manifest `ui.panels[]` 与内置注册对象的合流处）新增 `react` / `isolation` 字段，
   缺省 `bundled` / `legacy`（§2 §4）。验证：agentero 等存量包解析结果与改前一致。
3. `action-dispatcher` 改 `composedPath` 分发（§4）。验证：shadow 内外 `data-action` 点击均正确分发。
4. `debug-panel-host` 对 `isolation: 'shadow'` 面板 `attachShadow`，`bodyEl` 传 shadow root（§4）。
   验证：声明 shadow 的测试面板拿到 `ShadowRoot`；`legacy` 面板行为不变。
   （2026-11-24 已实施，限无现场形态的容器面板；第 2 步的声明字段同时打通了下发与合流；呈现声明的合流
   也已完成，见 §4。）
5. workspace-files 迁 shadow（§4 §7）：样式注入改 shadow root、搬页签样式、自带 highlight.js。
   验证：渲染、主题切换、页签拖拽、事件分发、scenes 暂存与接回均正常。
6. 导入阶段裸说明符扫描 + `requirements` 校验（§6）。验证：含裸 `import 'xlsx'` 的构造 tgz 被拒并
   给出可读原因；node 版本不满足的包被拒。
7. （等消费者）第一个声明 `shared` 的外部面板：实现实例校验（§2），从其需求抽 SDK 最小集（§7）。
