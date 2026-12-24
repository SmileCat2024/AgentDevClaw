# 首屏请求瘦身：静态资源打包与首屏数据请求整理（2026-12-20）

承接 [首屏加载专项（2026-11-18）](2026-11-18-first-paint-loading.md)。上一轮把悬置域脚本移出首屏并让
`modulepreload` 自动注入，同时测出 HTTP/1.1 下首屏时间主要由**请求数**决定（请求数 ÷ 6 并发 × RTT），
预加载提示只改变排队、不减少请求。本轮针对请求数本身做两件事：

1. 首屏静态资源打包：把 ESM 模块图、自写样式、基础 classic 脚本与 vendor 合并为少量文件。
2. 首屏数据请求整理：去掉首屏内的重复请求，把非关键请求挪到首屏可用之后。

## 基线（改动前，源码树实测）

隔离实例（空数据目录、headless Chromium）首次打开工作台共 303 个请求，其中 280 个是静态资源：

| 类别 | 数量 | 体积 |
|---|---|---|
| HTML 文档 | 1 | 9 KB gzip |
| 自写样式 | 16 | 764 KB 原 / 170 KB gzip |
| vendor 样式（4 套） | 4 | 61 KB 原 / 10 KB gzip |
| ESM 模块 | 239 | 3.88 MB 原 / 逐文件 gzip 合计 1,278 KB |
| classic 脚本（无 `defer`，首屏解析期执行） | 7 | 154 KB 原 / 31 KB gzip |
| vendor 脚本（`defer`） | 5 | 509 KB 原 / 149 KB gzip |
| 数据 / 接口请求 | 21 | |
| SSE 长连接 | 2 | |
| 字体外的图片与音频 | 6 + 2 | 首屏即取的 agent 图标与语音提示音 |

静态资源均为 `Cache-Control: no-cache` + ETag：首次加载全量下载，二次打开仍会重发全部条件请求。

## 首屏静态资源打包

实现：`server/shared/frontend-bundle.js`（构建、产物服务、桌面发布树预构建共用一份实现），
`server.js` 在静态直出之前挂载打包产物路由；`scripts/pack-desktop.mjs` 在发布树组装阶段预构建。

### 产物形态

| 产物 | 合并内容 | 源码树产物（原 / gzip） |
|---|---|---|
| `public/src/__bundle_main.js` | `index.html` 全部 module 入口及其静态依赖（虚拟入口按标签文档顺序 import） | 1.68 MB / 480 KB |
| `public/__claw_bundle/classic.js` | 7 个无 `defer` 的 classic 脚本（保持非模块脚本语义） | 158 KB / 50 KB |
| `public/__claw_bundle/vendor.js` | `marked`、`hljs`、`katex`、`auto-render`、`diff2html` | 521 KB / 152 KB |
| `public/__claw_bundle/app.css` | 16 个自写样式 | 530 KB / 90 KB |
| `public/__claw_bundle/vendor.css` | `katex`、`diff2html` 样式（带 `id` 的换肤样式表不合并） | 42 KB / 6 KB |
| `public/src/plugins/...`、`public/src/panel-plugins/...` | 动态装载的插件 / 面板入口，沿用源码 URL，按需加载 | — |

合并后文档、脚本与样式表只剩 8 个请求（1 个 HTML + 3 个脚本 + 4 个样式表），另有 6 个 agent 图标
图片。两套带 `id` 的 vendor
样式表（`github-markdown-css`、`hljs-theme-css`）被 `i18n-environment-state` 在运行时切换主题，保留为
独立文件；`vendor.css` 内 katex 相对字体地址改写到了合并产物目录下。

### 打包约束

- **不启用 esbuild 代码分割**。首屏模块图依赖 `index.html` 中标签文档顺序的求值约定：多个入口通过
  `window` 桥互相提供工厂函数（例如 `poll-coordinator-host.js` 求值期调用 `window.createPollCoordinatorHost()`，
  该函数由 `app-main.js` 在稍后的入口里挂到 `window`）。代码分割会把共享 chunk 的 import 提升到入口体
  之前，实测出现 `window.createPollCoordinatorHost is not a function`。因此改为单一主包，虚拟入口按标签
  文档顺序 import 全部入口。
- **插件与面板入口共享主包的模块实例**：这些入口单独输出，但彼此不重复求值状态模块。主包把入口对
  外依赖的绑定暴露在 `window.__clawSharedModules["<相对路径>"]`，插件入口对主图的导入改写为从该注册表
  取值（插件内部相对导入保持不动）。否则 `KernelState.defineKey` 会重复注册并抛错。
- **`react-panels-dist` 外部化**：rich-ui 的 React 面板包保留为按 URL 动态装载，不进首屏主包。
- **运行期基址**：`lazy-domains.js` 原先用 `new URL('./', import.meta.url)` 定位懒域脚本；打包后
  `import.meta.url` 指向主包地址，改为从 `document.baseURI` 取站点基址。
- 动态 import 的字面量相对路径由打包器内联为按需初始化的模块；非字面量路径（插件清单、面板 URL）保持
  运行时解析，原 URL 由打包产物路由直接命中。

### 两种运行形态

- **源码工作树**：首个 HTML 请求时在内存构建并缓存，TTL 后按 `public/` 的 size:mtime 签名校验决定是否
  重建；失败时对该签名不重试，页面回落到 `modulepreload` / 静态直出。服务就绪后先预热一次，把构建成本
  从第一个页面请求里挪走。源码形态保留 linked sourcemap。
- **桌面发布树**：`pack:desktop` 在 staging 内预构建到 `public/__claw_bundle/`，同时写出
  `manifest.json` 与 `index.bundle.html`；运行期只读这些文件。发布树经过依赖瘦身后没有 esbuild，
  因此构建只发生在打包机；桌面服务合包把 esbuild 标为 external，不让服务器合包把 esbuild 代码内联。
- **开关与回落**：`CLAW_FRONTEND_BUNDLE=0` 关闭打包，回落到 `modulepreload` 注入（桌面发布树读
  `index.preload.html`）或原始 `index.html`。发布冒烟按开关校验对应 HTML，并逐一请求 `manifest.json`
  中的全部产物，确认返回字节与落盘文件一致。

## 首屏数据请求整理

| 改动 | 位置 | 效果 |
|---|---|---|
| 就绪探测复用 `/api/agents` 快照 | `viewer-bootstrap.js` + `startup-readiness.js` / `transport.js` / `sidebar-render.js` / `agent-snapshot-loader.js` | `waitViewer` 的成功响应交给 `loadAgents` 首次读取，同一 URL 首屏内不再串行请求两次 |
| 权威快照落定记下刷新时刻 | `agent-snapshot-loader.js` 调 `markAgentRefresh` | 首轮轮询不再立刻重复 `get_connected_agents` 与 `/api/agents` |
| `ui-prefs` 共享读取 | `ui-prefs-client.js` + `rail-customize.js` / `panel-layout-store.js` | 两个消费方合并同 URL 的并发读取，短 TTL 复用；写入成功调用 `invalidateUiPrefs`，失效前发出的旧响应不写回缓存 |
| 非关键请求延后到首屏可用之后 | `application-startup.js` / `application-startup-host.js` + `app-info.js` / `feature-ui-registry.js` / `voice-input.js` | `/protoclaw/app_info`、`/api/feature-ui/declarations`（及其轮询）与语音提示音预取经 `requestIdleCallback` 调度，不再在模块求值期或首屏关键路径上发出 |
| 动态面板声明显式启动 | `feature-ui-registry.js` 的 `start()` / `stop()` | 模块导入只定义函数，不发起请求；提供启动与停止入口 |

## 结果（改动后实测）

### 请求数与体积

同一隔离方式（空数据目录、headless Chromium、HAR 抓包）首次打开工作台：

| 指标 | 改动前 | 改动后 |
|---|---|---|
| 总请求数 | 303 | **36** |
| HTML 文档 | 1 | 1 |
| 脚本 | 251（239 ESM + 5 vendor + 7 classic） | 3（主包 + classic + vendor） |
| 样式表 | 20 | 4（2 个换肤 vendor 样式 + 合并 vendor 样式 + 合并自写样式） |
| agent 图标图片 | 6 | 6 |
| 数据 / 接口请求 | 21 | 18（其中 `app_info`、`feature-ui/declarations` 为延后发出的请求） |
| 语音提示音预取 | 2（首屏即取） | 2（延后到首屏可用之后） |
| SSE 长连接 | 2 | 2 |
| 文档、脚本、样式与图片小计 | 278 | 14 |

脚本与样式的传输体积（gzip）从约 1.64 MB 降到约 0.78 MB（主包 480 KB + vendor 152 KB + 自写样式
90 KB + classic 50 KB + vendor 样式 6 KB），体积下降来自跨文件冗余去除与压缩，请求数下降是主要收益。

首屏数据请求的实测顺序（相对导航起点）：

| 时机 | 请求 |
|---|---|
| 启动关键路径 | `ui-prefs?agentId=home`（一次）、`auth/status`、`/api/agents`（一次）、`get_connected_agents`、`sidebar_layout`、`ph_project/projects`、`usage/summary`、`im_workspace_bundle`、`prebuilt_sessions?agentId=programming-helper…`、`creative_workshop/projects`、`agent_detail?agentId=home` |
| 首屏可用上报及随后 | `startup-report`（POST）、`api/mcp-info`、`remote_catalog` |
| 首屏可用之后（空闲调度） | `app_info`、`feature-ui/declarations`、两个语音提示音 |
| 仍存在的重复 | `prebuilt_sessions?agentId=home` 两次（相隔约 10 ms，见「已知限制」） |

页面零 `pageerror`、零 console error，左侧栏完整渲染。

### 耗时对照

同一隔离方式与同一测量脚本，各自新开浏览器上下文加载 3 次取中位数。对照组用 `CLAW_FRONTEND_BUNDLE=0`
运行同一份源码树（走 `modulepreload` + 静态直出）。延迟用 CDP `Network.emulateNetworkConditions` 注入
`latency=25`（≈50 ms RTT）。时间单位为 ms；“请求数”为页面加载后 2.5 秒窗口内的请求总数。

| 场景 | 指标 | bundle 关 | bundle 开 |
|---|---|---|---|
| 本地回环 | dcl | 943 | 606 |
| 本地回环 | load | 951 | 611 |
| 本地回环 | authReadyMs | 972 | 621 |
| 本地回环 | snapshotReadyMs | 1015 | 661 |
| 本地回环 | interactiveMs | 1247 | 885 |
| 本地回环 | 请求数 | 307 | 41 |
| 50 ms RTT | dcl | 2322 | 658 |
| 50 ms RTT | interactiveMs | 2788 | 1107 |
| 50 ms RTT | 请求数 | 307 | 41 |

本地 `interactive` 从约 1.25 s 降到约 0.89 s（-29%），50 ms RTT 下从约 2.79 s 降到约 1.11 s（-60%）。
高延迟场景收益更大，符合“请求数 ÷ 6 × RTT”的决定关系：请求数从 307 降到 41 后，下载排队基本消失，
剩余时间是模块解析求值与首屏数据链本身的耗时。

## 验证

- 单元测试：新增 `test/frontend-bundle.test.js`（9 项：资源分类与 HTML 改写、vendor 路径解析、CSS
  字体地址改写、插件共享模块收集与导入改写、源码形态构建/缓存/失效/回落、发布树形态、真实 esbuild
  打包仓库）与 `test/frontend-ui-prefs-client.test.js`（4 项：并发合并、TTL、失效语义、失败不缓存）；
  相关模块测试（启动编排、就绪探测、feature-ui 注册表、panel-layout、rail-customize、lazy-domains、
  modulepreload、agent-snapshot-loader、transport）共 151 项通过；脚本标签门禁、首屏链、基址门禁、
  桌面服务合包与 P2 批次测试共 67 项通过。
- 门禁：`node scripts/check-import-cycles.mjs` 通过（扫描 751 个源文件，新增循环 0）；
  `node scripts/check-frontend-globals.mjs` 通过（state 层无新增）；改动文件 ESLint 0 error。
  `npm run check:lint` 报告 `no-unused-vars` 286 → 287：新增项在 `1c8c85cd` 加入的
  `test/frontend-message-timing.test.js`（未使用的 `makeRowEl`），不是本轮文件。
- 端到端：隔离实例配 headless Chromium，加载工作台零报错，抓包结果如上；桌面打包流程的预构建与
  冒烟（HTML 与全部产物逐字节比对）在此前的 `pack:desktop` 运行中通过。
- 全量 `npm run test:core`：7992 项 / 7946 通过 / 39 失败 / 5 跳过。失败项逐一定位，都不是本轮改动
  引入：
  - 真实 runtime 子进程用例与时间预算用例在全量并发下超时或错过预算，单独重跑通过：
    `https-listener`、`model-swap-smoke`、`continuity-e2e-server`、`prebuilt-agent-restore-failure`、
    `runtime-proxy-update`、`ph-session-move-runtime`、`ph-project-feature-config-runtime`、
    `frontend-boot-chain`、`session-relations-projection`、`thread-conversation-search`。
  - 已提交改动未同步用例：`p2-w2-4-batch` 的跨文件导出清单（`b833dbdb` 新增
    `getTruncatedHighlightDataEntries`）；`server-smoke` 的 git 路由计数（`b41a4517` 新增路由）；
    `46dc4d14` 的菜单 / 分发器改动未同步测试桩与断言——`_phCloseRowMenu` 调 `?.remove()` 但 DOM 桩
    没有 `remove`（`frontend-ph-project-guard`、`p2-w2-7-context-menu`），`action-dispatcher` 的
    `DECLARED_ONLY_EVENTS` 让未声明 `data-event` 的按钮不响应 keydown（`frontend-ph-topic-detail`），
    首页重做后菜单结构变化（`ph-project-manage-ui`、`ph-project-selector-ui`）。
  - `continuity-e2e-metadata` 的文件引用断言用 POSIX 路径 `/tmp/...`，`file-reference` 在 win32 下
    按盘符规则不接收。

## 已知限制与未做

- **二次打开仍重发条件请求**：静态资源仍是 `no-cache` + ETag。打包后文档、脚本与样式表只剩 8 个
  URL，给产物加内容哈希并设 `Cache-Control: immutable` 的改造成本已很低，下一步可做。
- **`prebuilt_sessions?agentId=home` 首屏后仍重复一次**：首轮轮询的 `refreshWorkspace` 与 SSE 因
  线程订阅变化重建连接后触发的全量对账（`refreshWorkspaceNow`）相隔约 10 ms 各自发起同一次会话列表
  请求。要消除需先定夺「有意重建连接是否跳过全量对账」，未在本轮改动。
- **首页仪表盘预载与部分数据请求仍在首屏发出**：`usage/summary`、`im_workspace_bundle`、首页会话卡片、
  工坊项目列表、`remote_catalog`、`mcp-info` 等仍在首屏或紧随其后，尚未进一步延后或聚合。
- **HTTP/1.1 与 SSE 连接占用**：服务仍为 HTTP/1.1，两条 SSE 长连接持续占用每源 6 个连接中的 2 个；
  远程部署可考虑在反向代理开 HTTP/2。
- **非首屏模块懒加载**：设置、调试、工坊等按需模块仍在主包内，只影响体积、不影响请求数；若继续压
  主包大小，需要统一的惰性装载机制，另行立项。
