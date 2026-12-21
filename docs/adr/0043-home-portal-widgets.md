# ADR 0043: home 门户小组件契约

日期：2026-11-05

状态：已接受（2026-12-21 实施：首页桌面落地，实施记录与四处修订见文末）

## 背景与问题

home 是纯 UI 壳 APP（`kind: "workspace"` 加 `launchMode: "ui-only"`），定位是消费各工作空间提供的"小组件"的门户。widget 愿景出自 [group-chat-command-center 设计](../plans/group-chat-command-center-design.md) 第 12 节，[前端插件化规划](../plans/2026-11-04-frontend-plugin-architecture.md) 将其定为 home 的重做方向。现状三处过时（2026-11-05 代码实测）。

1. metadata 的 home.blocks 已死。`renderWorkspaceSurface` 对 `agent.id === 'home'` 直接返回 `renderHomeDashboard`（public/src/app-ui.js），blocks 不渲染。其中三张启动卡指向的 feature-creator / feature-repository / flow-workspace 全部在 HIDDEN_PREBUILT_AGENT_IDS。
2. home-dashboard.js（442 行）把提供方写死。五个数据端点、四个 APP ID、五张卡片硬编码在单个模块里，新增一个工作空间的卡片就要改这个文件。
3. 无隔离。单模块的渲染或数据失败影响整页；交互依赖 `window.hd*` 全局函数与内联 onclick。

约束：ADR-0018 规定 host API 不重造 feature-comms。ADR-0010 规定插件不对侧栏开放层级贡献。docs/adr 没有现成的 widget 隔离条款，隔离形状由本 ADR 定义。

## 决策

### 1. widget 是提供方自治的卡片单元

widget 是一个工作空间向门户提供的只读概览卡片，由一个 ES 模块承载，渲染与数据同源：

```
default export {
  id, agentId,                 // 提供方工作空间
  title: { zh, en },
  load(): Promise<data>,       // 同源 fetch，模块自持端点与缓存
  render(data, ctx): string,   // HTML 字符串，ctx 注入宿主能力
  refreshMs?,                  // 可选轮询间隔
}
```

- 交互经 ClawFW.actions 注册，owner 摘除，禁内联 onclick。
- 不建服务端 widget 描述符注册表。提供方拥有端点，数据形状不需要第二处声明。

### 2. 装载：宿主清单驱动

- widget 模块 URL 登记进前端插件清单（plugin-manifest.js 扩展 widgets 字段），home 装载时按清单动态 import。
- ClawHost 新增 widgets 命名空间（register / render / 按提供方卸载），机制对齐 blocks 两层注册表：宿主内置 widget 为 primitive 层，工作空间 widget 为 plugin 层，卸载只清 plugin 层。按插件化规划的治理要求，该命名空间的动机在规划文档登记。

### 3. 宿主容器化

- 删除 app-ui.js 的 home 特判与 metadata 死 blocks。home surface 变为一个 widget 容器 block（primitive），卡片布局来自 widget 注册序；用户自定义排序留第二期。
- home-dashboard 四张卡转为宿主内置 widget，走同一注册面。验收：容器化前后渲染输出一致（卡片级对照）。

### 4. 隔离边界（第一版）

- 渲染隔离。单个 widget 抛错显示失败态卡片，不拖垮首页。
- 数据隔离。单个 load 失败或超时只影响该卡片。
- 生命周期隔离。卸载按 owner 摘除全部注册项，沿用 unloadPlugin 兜底。
- 不做 iframe 沙箱。本地部署阶段沿用设计文档 16.3 节的倾向；开放远程访问或第三方工作空间时再引入，升级路径写入契约。
- HTML 输出遵守 escapeHtml 与 data-action 参数编码纪律。

### 5. 数据链分期

- 第一版只走同源 HTTP（load 内 fetch）。feature-comms（ADR-0018）与 runtime 活数据留第二期，出现真实需求再接。
- 第一个外部提供方选 memo 或 coder 线程概览：两者有稳定的服务端数据面，不受 IM 工程波及。IM 与群聊 widget 等 [ADR-0042](0042-im-channel-thread-binding.md) 第 1 个里程碑（核心通路）落地后再接。

## 不做清单（显式边界）

- 不做侧栏贡献（ADR-0010）。
- 不做 widget 写操作与跨 widget 通信，第一版是只读概览。
- 不对第三方插件承诺契约稳定性，沿插件化规划挂起项。
- 不做服务端 widget 聚合 API。

## 后果

**正面**：新增工作空间卡片等于提供方自持一个模块加清单一行，home 不随工作空间增长改自己的代码。失败面按卡片隔离。home-dashboard 的全局函数与内联 onclick 随容器化消亡，A1 门禁基线同步修剪。

**代价**：ClawHost 扩大一个命名空间。四张内置卡是一次行为等价迁移。

**风险与失效条件**：widget 模块 import 失败需显式失败态，对齐插件装载失败不自动重试的既有语义。清单漂移（登记了模块但提供方 APP 已隐藏）时按隐藏清单过滤，不渲染死卡片。容器化验收若只看整页截图会漏卡片级差异，验收按卡片对照。

## 关联

- [前端插件化规划](../plans/2026-11-04-frontend-plugin-architecture.md)：宿主机制、qqbot / home 转入大工程的决定。
- [group-chat-command-center 设计](../plans/group-chat-command-center-design.md)第 12 节与 16.3 节：widget 愿景与沙箱开放问题。
- [ADR-0042](0042-im-channel-thread-binding.md)：IM 数据形状的上游依赖。
- [ADR-0018](0018-feature-panel-communication-transport.md)：feature-comms 边界。
- [ADR-0059](0059-ui-unit-binding-levels.md) / [ADR-0061](0061-ui-extension-positions-and-invariants.md)：单元 / 实例 / 位置模型与「首页卡位」；本篇的桌面是该位置的第一个实现（见实施记录）。

## 实施记录（2026-12-21）：首页桌面落地

实施前用户对目标做了两点澄清，决定了最终形态：这次是内容重做而非美术迁移——首页要成为 Claw 作为 Agent OS 的「桌面」，对标手机 OS 的首页（应用入口 + 大小不一的小组件）；IM 线路、Coder 线程这类卡片是工作空间应用的范畴，由各工作空间自己提供，Claw 只提供表达自己资源的系统组件。应用入口本身也是系统组件，可在首页自由编辑、内部图标顺序可拖动，由 Claw 维护。

落地结构（三件事、三个主人）：

- 桌面壳只管摆放：`public/src/modules/home-desktop.js`（primitive block `desktop`，home metadata 声明该 block，`app-ui.js` 的 `agent.id === 'home'` 特判已删除）+ `home-desktop-store.js`（布局 `{ order, sizes, hidden, widgetState }` 存 `ui-prefs.json` 的 `desktop` 节，唯一写入口 `apply(mutator)`）。壳不认识任何工作空间 id、端点或导航目标，唯一例外是清单的登记行。
- 工作空间提供方各自交付：`public/src/widgets/<agentId>.js`，只依赖注入 ctx 与共用小件 `public/src/modules/widget-ui.js`。首批六个：编程小助手（最近对话）、Coder（线程）、Memo（提醒）、IM 渠道（线路）、Agent Studio（Feature）、创意工坊（最近作品）。缺数据面的只补了一条只读路由 `GET /protoclaw/creative_workshop/recent_works`（跨项目读产出账本）。
- Claw 系统组件走同一契约、同一注册表，`provider: 'claw'`，由 `registerPrimitive` 登记在宿主内置层（`public/src/widgets/claw.js`）：页头、时钟、今日模型用量、用量趋势、系统状态、运行时、应用入口。「系统组件」标签由 provider 派生，桌面不为它写特判。

### 修订 1：契约最终形状与原决策的差别

- 提供方模块的 default export 是**提供方描述符** `{ id, label: {zh,en}, icon?, widgets: [...] }`，一个工作空间可提供多个 widget；widget 描述符为 `{ id: '<provider>.<name>', title, sizes, defaultSize, load(ctx), render(data, ctx), refreshMs?, actions? }`。原决策写的是单 widget 模块，实施时按「一个工作空间多张卡」放宽。
- 清单不是 plugin-manifest 的 `widgets` 字段，而是同文件内独立的一张 `ClawWidgetManifest`（`resolveWidgetProviders()`），声明顺序即默认分组顺序：各工作空间组件在前，Claw 系统组件收尾（应用入口是宽卡，落在桌面底部，像 Dock）。
- 尺寸词表归桌面所有，按「列×行」命名（`1x1 / 2x1 / 2x2 / 3x2 / 4x1 / 4x2`；旧的 `sm / md / lg / wide` 读入时换算成新名，已落盘数据不迁移）。提供方只声明支持哪几档，按 `ctx.span`（`{ cols, rows }`）决定显示多少条，需要按容器容量分页的组件读 `ctx.box`（卡片正文可用像素，由桌面壳按容器宽度换算）——组件不猜卡片几何。
- 原决策把「用户自定义排序」留第二期；实施时「布局是数据」一并落地（见修订 2），整理模式支持拖动排序、切尺寸、移除、添加、恢复默认布局。

### 修订 2：布局是数据；应用入口是系统组件

- 布局记录 `{ order, sizes, hidden, added, widgetState }` 落在 home 工作空间数据区 `workspaces/home/feature-config/ui-prefs.json` 的 `desktop` 节，复用 `/api/feature-ui/ui-prefs` 与 `ui-prefs-client.js`（与右栏布局消费 `layout` 节同一套路），对齐 [ADR-0060](0060-ui-instance-lifecycle-and-state-ownership.md)「布局记录随工作空间存服务端」。所有变更经唯一入口 `store.apply(mutator)`：校验（只认已注册 id、尺寸在声明集内）→ 落盘 → 重绘；存档里已下线提供方的 id 忽略不渲染但原样保留。`hidden` 记用户移除的普通组件，`added` 记用户添加的 `defaultHidden` 组件（默认不上桌、同一内容的第二种形态走这条）。
- 应用入口（`claw.apps`）是 Claw 维护的系统组件：内容从工作空间清单投影（按隐藏清单与 on-demand 可见性规则过滤，不另维护名单，对齐 ADR-0010「派生不复制」），内部图标顺序由用户拖动编辑，存在布局的 `widgetState['claw.apps']`。四档（4×1 / 2×1 单行，2×2 / 3×2 芯片网格）都恒显示工作空间名；每页容量按 `ctx.box` 算，应用少于容量时按应用数分列铺满整行，多于容量时分页（分页点 / 左右箭头 / 滚轮翻页，翻页态不落盘）。
- 与 ADR-0061 的关系：首页卡位是「接纳工作空间级实例的位置」，桌面是它的第一个实现；本期只做卡片级摆放，不做完整的实例登记（单元 / 实例 / 位置三层模型中的实例身份、换位置不销毁等留 ADR-0061 后续）。

### 修订 3：页头是系统组件；折列断点按桌面容器

- 桌面没有独立的页头。标题 + slogan 是 `required` 且 `borderless` 的系统组件 `claw.hero`（4×1 / 4×2），占网格第一格但外观无边界，文字左缘与卡片正文同一条内边线；「添加组件 / 整理桌面」是它的内部按钮；合成规则保证它恒在最前、不可移除（整理态显示「固定」）。两种尺寸都靠底对齐：标题 + slogan 贴底，按钮在同一底线的右侧；4×2 多一行按本地时段的问候。
- 网格折列断点（≤700 两列、≤480 一列）按**桌面容器宽度**判断（`.hd-desk` 上的容器查询），与 `home-desktop-store.js` 的 `cardBox` 同一口径。不能用视口媒体查询：侧栏展开时视口宽与桌面容器宽不一致，组件按 `ctx.box` 算出的每页容量会与真实卡片宽度对不上（应用入口曾因此在 2×2 里排下 6 列、名称被截成一个字母）。

### 修订 4：系统默认布局是产品数据；「无存档」必须能被前端辨认

- 系统默认布局（首屏编排：卡片顺序、各卡尺寸、默认不上桌的组件、应用入口的图标顺序）单独放在 `public/src/modules/home-desktop-default-layout.js`。它是产品数据，必然引用带提供方前缀的组件 id；桌面壳与布局存储仍是通用机制，不认识任何具体工作空间。两件事各有一条守护（`test/frontend-widget-manifest.test.js`）：壳与存储的源码不出现工作空间 id；默认布局引用的每个组件 id 必须已注册、所选尺寸在该组件的声明集内。首次打开（存档没有 `desktop` 节）、「恢复默认布局」、读取失败三种情况都用它；清单里之后新增的组件不写进默认布局，由 `resolveDesktopCards` 按声明序追加。
- 服务端读取（`server/routes/feature-ui-prefs.js` 的 `readUiPrefs`）只在存档确有 `desktop` 节且是对象时才返回这个键；文件缺失、没有这一节、文件损坏都不补空布局。补空布局会让前端分不清「没有存档」与「用户自定义成空」，「无存档 → 默认布局」的分支永远走不到——实施中在真实页面暴露过：首次打开显示的是清单声明序。有这一节时仍归一化后返回。
- 应用入口单行档（4×1 / 2×1）以图标为主体：52px 图标砖，11.5px 名称是配套说明（默认次级色，悬停随图标提亮）；格子固定宽从左往右排、不按页均分拉伸（6 个应用在宽卡里曾每格被拉到 180px，显得空）；悬停与按压反馈只落在图标砖上（描边提亮、上浮、按下回缩），整格不画底色。双行档（2×2 / 3×2）是芯片网格：30px 图标 + 单行名称，最小格宽保证「AgentDevClaw 指南」这类名字完整显示。
- 卡片头的「打开」统一为右上角悬停才出现的按钮（`.hd-card-open`，触屏设备常显），与提供方那一行垂直居中、右缘对齐卡片正文。组件正文不再放「打开 X / 用量详情」这类脚注链接，也不放在卡内重复口径的说明文字。

### 实施中确认的两条约束

- 预载在启动链触发：首次 `loadAgents()` 即 `ClawHost.widgets.preload()`（`agent-snapshot-loader.js` → `sidebar-render.js` 的 `preloadHome`），与当前打开哪个工作空间无关，首页首开即有数据。代价是所有加载真实 `index.html` 的浏览器回归都会请求小组件数据面，形状集中在 `test/claw-home-desktop-mocks.mjs` 维护（线程清单只接管 `agentId=coder` 的读请求，不抢各脚本自己的线程分支）。
- 预载取数用存档尺寸而非默认尺寸，`refreshMs: 0` 的组件不轮询；写布局的动作返回 Promise，程序化调用方可等到落盘。

### 验证

单元与集成：注册表（按 owner 注册 / 摘除、失败卡隔离）、布局存储（纯函数与编排）、桌面壳（含从生产入口求值整图）、Claw 系统组件（页头 / 时钟 / 用量 / 趋势 / 状态 / 运行时 / 应用入口的分页几何）、六个提供方与模块契约、清单生产图（每个提供方真实装载并经注册表校验；壳与存储源码不含任何工作空间 id）、mock 形状守卫。端到端：隔离实例（`scripts/isolated-claw.mjs`）真实浏览器验证各档尺寸成形、移除 / 加回 / 切尺寸均落盘并在刷新后首屏即采用、浅色主题、卡片行打开会话、Dock 入口切工作空间。
