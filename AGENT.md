# AGENT.md

本文件是新进入项目的 agent 的认知地图，用于建立"产品目标 → 核心对象 → 代码入口 → 数据流 → 边界"的连续认知。写作原则：只留概念理解、易错点与索引；细节指向权威文档与代码；不写行数、数量等易漂移的快照数据。

## 先看这里

1. 本文件
2. [docs/README.md](docs/README.md) — 文档地图：全部文档按意图导航 + 写文档约定
3. [docs/reference/agentdev-claw-product-overview.md](docs/reference/agentdev-claw-product-overview.md) — 产品总览
4. [docs/reference/glossary.md](docs/reference/glossary.md) — 领域词汇表：术语 + Avoid 负面清单，改代码前先对齐用词
5. [docs/reference/dev-context-index.md](docs/reference/dev-context-index.md) — AgentDev 框架与 Claw 的跨仓库连接关系速查
6. 涉及前端 UI 渲染、workspace 切换、数据加载时序 → 必读 [docs/reference/frontend-rendering-patterns.md](docs/reference/frontend-rendering-patterns.md)
7. 修改前端样式、新增 UI 控件 → 必读 [docs/reference/design-system.md](docs/reference/design-system.md)：视觉配方清单与节奏表，先复用既有配方，禁止自造同类控件
8. 启动测试或诊断用的隔离 Claw 服务实例 → 必读项目 Skill [claw-test-isolation](.agentdev/skills/claw-test-isolation/SKILL.md)，用启动器 [scripts/isolated-claw.mjs](scripts/isolated-claw.mjs)（`start` / `stop` / `plan`）：独立数据目录、HTTP 端口和 Viewer 管道 / socket，自动剥离会连到正式服务的继承环境变量。不要手工起第二个 `server.js`；隔离不覆盖仓库文件。
9. 架构决策记录（ADR）：改动相关领域前先读对应篇，分组索引与状态见 [docs/adr/README.md](docs/adr/README.md)。已有决策覆盖的领域包括但不限于：会话连续性与线程（trim / summary / 接续、导航、崩溃恢复、轮次挂起、IM 渠道线程化）、会话与消息存储（SQLite 索引、快照、工具调用历史）、归档与只读浏览（启动与浏览分离）、运行时与执行环境（本地 / 容器 / 远程统一、runtime 注册与停止、模型热切换与调用超时、凭证恢复）、Feature 体系（manifest、装配解析、静态装配清单化、capability 控制面、面板通信、模型选择、资源读取）、前端呈现（侧栏投影、渲染管线、home 门户小组件契约）、远程与外部协议（ACP、远程连接、ProtoClaw 读写）、工程治理（包结构与导出面、数据分区、线程配额、通知投递、后台工作与领域 Shell）。未列出的领域也可能已有决策，动手前查索引确认，避免与既定决策冲突。

实现层真实入口：

- 服务端：[server.js](server.js)（路由按域分文件于 `server/routes/`）
- 前端壳层：[public/index.html](public/index.html)（瘦壳）→ [public/src/app-core.js](public/src/app-core.js) / [app-ui.js](public/src/app-ui.js) / [app-main.js](public/src/app-main.js) + `public/src/modules/`
- 预制 agent runtime 宿主：[scripts/run-prebuilt-agent.js](scripts/run-prebuilt-agent.js)
- 编程小助手：[prebuilt-agents/official/programming-helper/agent.js](prebuilt-agents/official/programming-helper/agent.js)
- IM 门户代理：[prebuilt-agents/official/qqbot/agent.js](prebuilt-agents/official/qqbot/agent.js)
- 运行时信封：[server/runtime-call-envelope.js](server/runtime-call-envelope.js)
- 桌面壳（Tauri，2a 渲染 + 2b sidecar 生命周期切片已验收）：[desktop/](desktop)，宿主契约见 [docs/protocols/service-lifecycle.md](docs/protocols/service-lifecycle.md)。端口等进程级配置支持 `.env` 文件（数据根 `~/.agentdev/AgentDevClaw/.env`，`CLAW_ENV_FILE` 可指定路径；真实环境变量优先，不覆盖），桌面壳与源码 `npm start` 的 supervisor 使用同一约定加载，语义见宿主契约文档。桌面安装包为自研 SFX 安装器（[desktop-installer/](desktop-installer)，Tauri NSIS 模板已退役）：构建入口 [scripts/build-desktop-installer.mjs](scripts/build-desktop-installer.mjs)（版本唯一来源为根 package.json），release 安装器 manifest 内嵌 requireAdministrator（[desktop-installer/build.rs](desktop-installer/build.rs)，debug 保持默认）。Windows 右键目录空白处「在编程小助手中打开/创建会话」：注册表项由 [desktop-installer/src/integrate.rs](desktop-installer/src/integrate.rs) 安装时写入 HKCU，参数链路 exe argv（`--claw-open`/`--claw-new-chat`）→ 冷启动窗口 URL query / 已运行实例 webview eval → 前端 [public/src/modules/desktop-open.js](public/src/modules/desktop-open.js) 统一消费，三处参数键名需同步修改。菜单图标直接引用 exe 内嵌 logo，无需分发独立 ico
- 项目宣传页（GitHub Pages）：[site/](site) 纯静态单页，经 [.github/workflows/pages.yml](.github/workflows/pages.yml) 在 `main` 上改动 `site/**` 时发布到 `https://smilecat2024.github.io/AgentDevClaw/`（项目站点带 `/AgentDevClaw/` 前缀，页内资源路径必须相对）。下载按钮经 GitHub API 指向最新 Release 的安装包资产，失败回退 `releases/latest` 页；安装包只走 Releases、不进 Pages。`site/` 与 `.github/` 已列入 `scripts/pack-desktop.mjs` 的 staging 排除前缀，不进桌面安装包

## 项目定位

`AgentDevClaw` 是以 Agent 为中心的可扩展工作台，整合配置、会话、调度、协作。当前活跃维护的工作空间：

- **编程小助手**（`programming-helper`）★ — 对标 Claude Code 的 AI 编程 Agent，浏览器可视化交互层
- **Coder**（`coder`）★ — 无人值守自主编码 APP：线程化执行，仅调度面创建（[ADR-0025](docs/adr/0025-coder-workspace-promotion.md)）
- **Agent Studio**（`agent-studio`）★ — 上游制造端：对话中开发 Feature、装配 Agent，经 Test Runtime 验证闭环
- **IM 渠道**（`qqbot`）★ — 多渠道消息门户代理与路由（QQ / 微信 / 企业微信 / 飞书等）
- **Memo 智能备忘录**（`memo`，壳）— 备忘录 APP：首页内容门户 + 唯一活动线程承接连续对话，新建对话即换代归档（ADR-0024）
- **创意工坊**（`creative-workshop`）★ — 用 Agent 做创作的落脚点：PhotoCraft 做图、Remotion 做片，多对话工作空间；引擎由 Claw 服务托管和持有，人与 Agent 共用一份引擎设置（[ADR-0070](docs/adr/0070-creative-workshop-workspace.md)、[ADR-0071](docs/adr/0071-creative-workshop-engines.md)）

预制 agent 完整清单以 `prebuilt-agents/official/*/metadata.json` 为准；已下线工作空间（隐藏但按 ID 可寻址）清单以 `HIDDEN_PREBUILT_AGENT_IDS` 为准，代码保留但不再积极迭代，涉及这些区域时以"读懂现有代码、不引入新复杂度"为原则。

站内工作群（`work-group`）已退役，旧群聊数据保留在原位置，不影响外部 IM 渠道。

全局 Feature 参数配置已并入前端设置菜单（多作用域三态编辑器），不再是独立工作空间。

模型配置的「远程Claw」支持同端口模型共享和远程模型导入。仅连接远端 Claw 使用其模型不要求开启工作台访问保护；共享本机模型需要预先开启访问保护并登录。共享 Key 是一个可添加、改名、删除的列表（每把单独鉴权，没有「重置」），只用于模型 API，不能管理工作台；预设名与模型名沿用共享端名称，目录 ID 经 `X-Claw-Model-Id` 头寻址；目录标明原生调用格式，中转不翻译响应流。可选图片托管（ADR-0076）由共享端显式开启，使用端在远程模型预设上单独启用；共享端按共享 Key 隔离媒体并在转发上游前还原内联图片。契约与入口见 [Claw 模型共享](docs/protocols/model-relay.md)。使用端连自签证书的共享端会因严格校验证书拉不到目录（界面只显示 "Could not load models from the remote Claw"），排障见该文档「连接排障」一节。

工作空间内 Agent 通过 `metadata.agents` / `defaultAgentId` 声明名字，`agent.js` 的 `agents` 导出声明装配；会话索引 `workspaceAgentId` 固定绑定，恢复、分支及接续继承。欢迎页显示当前会话 Agent 名，不用工作空间名或标题猜测；该字段不参与 OS 寻址与侧栏层级。权威契约见 [工作空间内 Agent 声明与会话绑定](docs/protocols/workspace-agents.md)。

## 启动与依赖模式

`npm install` → `npm run build` → `npm start` 三段式。`npm start` 经宿主 [scripts/run-supervised.js](scripts/run-supervised.js) 托管 server.js：宿主持有进程裁决权（优雅窗口后收割整棵进程树，杜绝 Ctrl+C 后端口残留），server 侧配套 stdin watchdog 与启动端口自愈，契约见 [docs/protocols/service-lifecycle.md](docs/protocols/service-lifecycle.md)。build 与 prestart 都按 package.json 中 `@agentdevjs/*` 依赖声明形态自动分流：

| 形态 | package.json 声明 | node_modules | build 行为 |
|---|---|---|---|
| 开发态 | `file:../AgentDev/packages/<name>` | npm install 物化为 junction，指向相邻框架仓库 | 校验/修复链接 → 构建框架仓库（若相邻存在）→ local-features → features |
| 发布态 | semver（如 `^0.1.0`） | npm registry 正式包，自带 dist | 跳过链接与框架构建，只做 local-features → features |

两个切换脚本均为"切换即就绪"（改声明 / 链接后自动完成 install + build），语义不对称（易错）：

- `npm run agentdev:published` — 改写依赖声明（`file:` → semver），目标版本取 npm registry 各包最新发布版（离线/未发布时回退读相邻仓库并明示日志，`--version` 可显式指定），并同步 features/ 子包的 core devDependency 到框架版本，随后摘除 `@agentdevjs/*` 残留链接、install + build、自检安装形态。版本更新后跑一次即可整体对齐。
- `npm run agentdev:local` — **不改声明**，只把相邻 AgentDev 仓库的包以 junction 链接进 `node_modules/@agentdevjs/`，并自动补建缺失的框架 dist。用于发布态下临时调试本地框架源码。注意：npm install **不会**替换"恰好满足声明"的链接（链接目标版本匹配 exact pin 即视为已安装），调试完必须经 `agentdev:published` 脱链（它会先摘链接再装 registry）。

与两形态平行的第三条路：`npm run pack:desktop` 组装桌面发布树 `dist/desktop-staging/`（框架包 vendor tgz 实体安装 + bundled node，自带实体自检与隔离端口冒烟），是自研 SFX 安装器 payload 的输入，不影响本机开发形态。

开发态硬约束：`node_modules/@agentdevjs/*` 必须是链接而非实体拷贝。发布态硬约束：反向成立，必须是 registry 实体目录。`check-agentdev-local`（prestart / build / `check:agentdev` 共用）按声明形态校验安装形态——开发态校验链接（含失效与错向目标），相邻框架仓库可用时自动重建；发布态发现本地链接 / 缺失 / dist 过期只报错并给出修复命令，**绝不自动改链**。形态不一致若不拦截，服务会静默跑在与声明脱节的框架版本上，只在运行期以 "framework too old" 一类错误暴露（历史事故：模型热切换、陈旧本地链接）。

junction 穿透删除危险（历史事故：2026-11-19，AgentDev\packages 内容被清空）：开发态 `@agentdevjs/*` junction 直接指向真实框架仓库；任何紧邻 AgentDev 的 worktree / clone 里跑 npm ci / install，同样会把 `file:../AgentDev/packages/*` 物化成指向真实仓库的 junction。Windows 上不停在重解析点的递归删除会顺着链接删掉 `AgentDev/packages` 的真实内容，目录骨架残留、ignored 构建产物一并丢失，只能 git restore + 重建（实测穿越：`git worktree remove --force`；`git clean -fdx`、`rm -rf` 扫含 junction 的 node_modules 同属危险）。安全做法：删除含这些 junction 的目录树前，先逐条摘除 junction 条目（cmd `rmdir <junction名>` 只删链接本身）；干净的对照验证改用发布态跑。

features/ 下被预制 agent 源码引用的子包（清单在 `scripts/prebuilt-feature-dirs.mjs`，build:features 与 prestart 过时检测共用）对 core 的声明固定为 semver；构建时若相邻框架 core 可用（`dist/index.d.ts` 存在，缺失会自动编译）则按版本守卫分流——根声明为开发态时直接替换为本地 junction（使用未发布框架 API 的子包因此可构建）；发布态下仅当相邻 core 版本高于子包声明版本时才替换（本地落后或持平则保持 registry，避免陈旧本地副本劫持子包的 core 解析、与根安装分叉成两份副本）。不要手动改子包声明来切换形态。

预制 agent 一旦以源码路径静态导入 `features/<name>/dist/index.js`，必须同步把 `<name>` 登记进 [scripts/prebuilt-feature-dirs.mjs](scripts/prebuilt-feature-dirs.mjs)——该清单同时驱动 build:features、prestart 过时检测、`pack:desktop` 与 `agentdev:published`，桌面包只构建清单内的包。漏登记在开发机无感（本地已构建过 dist），打出的桌面包里 runtime 加载 agent.js 即崩、新旧会话全灭（历史事故：stylized-output）。`local-features/` 整树构建、生态包走 vendor/registry 链路，均无需登记。

默认端口：Web UI `14200`，ViewerWorker `2026`（`PORT` / `AGENTDEV_VIEWER_PORT` 可覆盖）。`CLAW_HTTPS_ENABLED=1` 时同一个 `PORT` 同时接受 HTTP 与 HTTPS（Node 原生 net/http/https 首字节分流，[ADR-0068](docs/adr/0068-same-port-http-https-listener.md)，实现 `server/boot/https-config.js` + `https-listener.js`）；默认关闭，关闭时不读证书、监听路径与健康契约不变。改这块要同时考虑：会话 Cookie 按浏览器侧协议分名（`server/auth.js` 的 `isBrowserHttps`：`X-Forwarded-Proto` 优先，缺失时用连接事实）、语音 WS 升级在同端口两入口的鉴权（`server/routes/speech-stream.js` 的 `sharedPort`）、以及外层 `net.Server` 没有内建 `closeIdleConnections` 时的停机收尾（原生 `closeAllConnections` 不管已升级 WS，靠外层 socket 记账补）。两个内部 server 先 listen 内部 IPC，Node 内建的请求超时才会生效；这些 IPC 端点不是业务入口——内部 server 只放行有网络对端（`socket.remoteAddress` 存在）的连接，直连 IPC 的一律在进入 Express 前断开。

框架改动的生效路径：AgentDev 仓库 `npm run build` 产出全部包 dist → 重启 Claw 服务。junction 链接下重启即生效；发布态下先用 `agentdev:local` 链接调试，正式生效走发版。

## 仓库边界与权威修改位置

两个仓库：

- [D:\code\AgentDevClaw](.) — 产品壳层：Web UI、预制 agent、runtime 托管、ProtoClaw 服务端、feature 运行时解析。
- [D:\code\AgentDev](../AgentDev) — 框架仓库（npm workspace monorepo）：框架本体（core / llm / viewer / mcp）、ViewerWorker、DebugHub、通知系统、生态 feature 包源码。`@agentdevjs/*` 已发布 npm，但权威源码始终在这里。

feature 三类来源（严格区分，改错层 = 白改）：

1. **生态 feature 包**（`qqbot-feature`、`shell-feature`、`weixin-bot` 等 `@agentdevjs/*`）：权威源码在 `AgentDev/packages/<name>`。改实现 → 框架仓库改 + build → 重启 Claw。
2. **Claw 本地 feature**（[local-features](local-features)）：权威修改点在本仓库，`npm run build:local-features` 构建。
3. **发布产物与用户仓库**（[resources/features](resources/features)/*.tgz、`~/.agentdev/AgentDevClaw/user-features/`）：被分发、被装配的对象，不参与本机开发解析。开发流程无 tgz 拷贝环节；发布统一经 `npm run pack:features`。另有**空间私有仓库** `~/.agentdev/AgentDevClaw/workspaces/<agentId>/features/`：只有该工作空间可见、可装配的包（ADR-0046 2026-11-19 第二批修订，导入入口在工作空间插件页）。

问题归属判定：

- "agent 怎么组合 feature、选线路、启动 gateway" → Claw 预制 agent（`prebuilt-agents/*/*/agent.js`）
- "feature 本身的行为、协议、网关循环" → feature 源码包
- "通知、DebugHub、ViewerWorker、Agent 生命周期、框架级 call 状态" → AgentDev 框架本体
- 装配关系以各 agent.js 的 import 为准，勿凭本文档或记忆判断；预制 agent 可能对生态包做项目层包装，"Claw 表现出的行为"不一定等于生态包原生行为。

分层判据（ADR-0028）：契约/语义/生命周期编排归框架；资产保管与 IO 实现归应用层；宿主/装配层够不着是下沉信号（普通代码复用不算）；其余先留应用层。LLM 实例=参数快照，凭证轮换=实例轮换——认证策略的复杂度收敛在 resolver 实现与 token 管理，框架不感知凭证形态。

禁止的做法：

- 把框架或生态包修复只留在 Claw 侧 `node_modules/@agentdevjs/*`（会被安装冲掉，不回流源码）
- 混淆三类 feature 来源；开发流程中手工 pack / 拷贝 tgz
- 用 `npm link` 做本地链接（会触发依赖树 prune）；需要的是文件系统 junction，用 `agentdev:local`
- 对含开发态 junction 的目录树跑不停在重解析点的递归删除（`git worktree remove --force`、`git clean -fdx`、`rm -rf` 扫 node_modules）——junction 穿透会清空真实 `AgentDev/packages` 内容（机制见「启动与依赖模式」junction 危险段）

历史注：ADR-0003 四包拆分后，框架内 `src/features/*` 生态副本已删除，生态 feature 唯一权威源码在 `AgentDev/packages/<name>/`。若见从 `@agentdevjs/core` 导入生态 feature 符号，属待清理残留。

## 系统总览

**服务端**（[server.js](server.js)）：托管 ViewerWorker、扫描 `prebuilt-agents/`、管理预制 agent runtime 与会话切换、代理前端到 ViewerWorker 的请求、提供 ProtoClaw API。路由按域分文件于 `server/routes/*.js`（会话与上下文连续性、IM 线路与渠道、调度、模型配置、capability、feature 配置、workspace 管理、ACP、git、feature 仓库等大类），具体接口以各路由文件的 `app.<method>` 注册为准。

**前端壳层**：`public/index.html` 只是瘦壳。主逻辑在 `app-core.js`（会话视图 / 编排瞬态 / 渲染入口状态 + 首屏宿主工厂）、`app-ui.js`（workspace surface 渲染骨架与 block 分发）、`app-main.js`（agent 切换与轮询主循环），功能域在 `modules/` 下分模块。

P4 迁移后三者都是 ESM（index.html 只剩 module 入口，顺序即语义）：`auth-client` → `app-core`（跨域 `defineKey` 注册方，必须最早）→ 各状态 owner → `app-main`（宿主工厂提供方）→ `kernel-entry`（唯一装载入口，P2/P4 批次已合并进来；内部三段顺序：内核宿主图 → P4 段 → P2 段）→ `boot.js`（首屏渲染，必须是最后一条）。仍为 classic 的只剩 `kernel-state`（桥基础设施）、`claw-host`、`action-dispatcher`、`desktop-open` / `desktop-notify`、`right-panel-registry`（转发壳）与悬置域文件；判据与阻断原因见 [P4 计划](docs/plans/2026-11-17-frontend-esm-p4-active-domain-zero.md) 的实施记录。`renderCurrentMainView()` 是主视图状态机入口，多数 workspace 问题最终回到这里。右侧 rail 面板统一经宿主注册表（`modules/right-panel-registry.js`，`window.ClawPanels`）声明适用上下文（surface / agentIds）与 i18n 元数据，rail 可见性与自定义清单都从注册表派生，不维护平行清单（详见 frontend-rendering-patterns.md §12b）。

服务端返回的工作台 HTML 默认是打包形态：`server/shared/frontend-bundle.js` 按 `index.html` 的标签文档顺序把 module 入口及其依赖合成单个主包，classic 脚本、vendor 与自写样式各自合并为单文件（详情与约束见 [首屏请求瘦身](docs/plans/2026-12-20-first-paint-request-reduction.md)）。源码树在首个 HTML 请求时内存构建并预热，桌面发布树在 `pack:desktop` 阶段预生成；`CLAW_FRONTEND_BUNDLE=0` 关闭打包回落到 `modulepreload` / 原始页面。改 `index.html` 标签顺序、新增 module 入口或新增 vendor 引用时，打包按文档顺序自动跟随（vendor 白名单同步改 `FRONTEND_VENDOR_MOUNTS`）。

**预制 agent runtime**（[scripts/run-prebuilt-agent.js](scripts/run-prebuilt-agent.js)）：动态加载 `prebuilt-agents/*/*/agent.js`、挂到本地 ViewerWorker、管理会话恢复与附加启动逻辑（如 IM gateway）。会话数据落在用户目录（不污染仓库），位置由 metadata 声明 `sessionBundle: true` 分流（ADR-0016 修订，权威解析入口 [server/shared/session-storage.js](server/shared/session-storage.js) 的 `resolveSessionStoreDir`）：声明的 agent → `workspaces/<agentId>/sessions/`（与 feature-config 等工作空间数据同址），其余 → `prebuilt-sessions/<agentId>/`（目录名是历史遗留，实际语义是"无工作空间数据包的 agent 会话区"）。编程小助手 / coder / memo 等在声明的六加一个之列，找会话记录先查该模块。`metadata.json` 的 `ui` 声明（entry / tabs / home blocks）是首页 block 渲染的基础壳能力。

**本地 feature**（[local-features](local-features)）：顶层 `index.ts` barrel 聚合导出，`npm run build:local-features` 构建。活跃域：dispatch（调度）、checkpoint、context-compaction-mirror / context-guard（上下文精简与守卫）、continuity-participant（连续性字段读写）、conversation-export（对话导出）、conversation-annotations（会话标注，前端 `modules/annotations.js` 经 ADR-0018 通道读写，存储走框架快照契约；跨接续锚位语义见 [ADR-0048](docs/adr/0048-annotation-anchor-semantics-across-continuation.md)：trim/branch live 导入，summary 系降级 dormant 前身标注）、session-reference（会话引用注入与读取：会话概览/某轮读取工具、引用账本；引用提醒消息的 tag 携带结构化引用列表，前端据此在用户消息行上显示引用药丸，改 tag 形状须同步前端 `chat-renderer.js`——同一套药丸还消费技能激活行（框架已有的 `tag.kind='skill-activation'`，Claw 不改写入端，`source='handoff-seed'` 的接续重载行排除）与主题引用行，输出顺序技能 → 会话 → 主题）、topic-management（Topic 看板主题簇标注与管理：工具 topic_list / topic_get（单主题结构化读取，成员对话明细）/ topic_update，标注字段为标题/简介/参考文档/相关提交 + 标注风格技能；并承接输入框主题引用——Topic 看板卡片拖拽到输入框或左栏会话条目，随 user-turn metadata['topic-management'] 流动，CallStart / onTurnMetadata 双入口注入指针式主题元信息 reminder，链路对标会话引用；引用提醒消息的 tag 同样携带结构化引用列表供前端画药丸，改形状须同步前端）、time-awareness（时间感知注入，节奏可装配覆盖，状态经会话快照持久化）、craft-awareness（工程素养条目化知识注入 + grill-me 技能载具，触发规则与文案外置于 feature 源码与 knowledge/ 目录）、claw-help（使用帮助技能载具，路由与事实速查见其 SKILL.md，界面事实随 UI 演进需同步维护）、feature-wrappers（框架 feature 的 Claw 协议薄包装，含后台任务实时面板镜像 PanelShellFeature）、agent-studio、rich-ui（编程小助手的对话内组件技能载具）、github、agent-dev、memo-notes（memo 便签存储：runtime 工具面 + server 便签墙数据面）。`flow` 与 `feature-dev` 已悬置。feature 行为细节以各自源码与 SKILL.md 为权威，本文件不展开。

app-core.js 全局状态纪律：全局状态区只减不增。新增前端状态放所属 modules 文件的局部作用域；确需跨模块共享用 `window.ClawFW` 命名空间。该纪律由 `check:frontend-globals` 门禁机器强制（见下文），不再只靠记性。

## 当前工作空间

### 首页桌面（home）★

入口 `prebuilt-agents/official/home/`（`kind: workspace`、`launchMode: ui-only`，metadata 声明一个 primitive block `type: 'desktop'`）。首页是一张桌面：工作空间入口、各工作空间提供的小组件、Claw 系统组件，像手机 OS 的首页（[ADR-0043](docs/adr/0043-home-portal-widgets.md)，实施记录与修订在文末）。三件事、三个主人：

- **桌面壳只管摆放**：[home-desktop.js](public/src/modules/home-desktop.js)（block 渲染、整理模式、添加组件弹窗）+ [home-desktop-store.js](public/src/modules/home-desktop-store.js)（布局 `{ order, sizes, hidden, added, widgetState }` 存 `workspaces/home/feature-config/ui-prefs.json` 的 `desktop` 节，唯一写入口 `apply(mutator)`：校验 → 落盘 → 重绘）。壳不认识任何工作空间 id、端点或导航目标，唯一例外是清单的登记行。网格折列断点按桌面容器宽度（容器查询），与 store 的 `cardBox` 同口径——不能用视口媒体查询，否则组件算出的每页容量与真实卡宽不符。系统默认布局是产品数据，单独放 [home-desktop-default-layout.js](public/src/modules/home-desktop-default-layout.js)（首次打开、「恢复默认布局」、读取失败都用它；它引用的组件 id 由清单生产图测试守护）。服务端只在存档确有 `desktop` 节时才返回这个键，不补空布局——否则前端分不清「没有存档」与「自定义成空」，默认布局永不生效。
- **工作空间自己提供小组件**：`public/src/widgets/<agentId>.js` default export `{ id, label, icon, widgets: [...] }`，widget 描述符 `{ id: '<provider>.<name>', title, sizes, defaultSize, load(ctx), render(data, ctx), refreshMs?, actions? }`；在 [plugin-manifest.js](public/src/modules/plugin-manifest.js) 的 `ClawWidgetManifest` 登记一行即上桌面。模块只依赖注入 ctx 与 [widget-ui.js](public/src/modules/widget-ui.js)（图标、格式化、行 / 状态点原子），不 import 桌面壳、不知道别的组件；端点与数据形状归提供方（首页只读，写操作回各工作空间做）。尺寸词表按列×行（`1x1 / 2x1 / 2x2 / 3x2 / 4x1 / 4x2`）归桌面所有，提供方按 `ctx.span`（几列几行）决定显示多少条，按容器分页的组件读 `ctx.box`；同一内容的第二种形态可声明 `defaultHidden`（默认不上桌，从「添加组件」加）。
- **Claw 系统组件走同一契约、同一注册表**（`public/src/widgets/claw.js`，经 `registerPrimitive` 登记在内置层）：页头、时钟、今日模型用量、用量趋势、系统状态、运行时、应用入口。页头是 `required` + `borderless` 的组件（标题 + slogan + 「添加组件 / 整理桌面」按钮，恒在最前、不可移除），桌面没有独立页头。应用入口是系统组件：内容从工作空间清单投影（按隐藏清单与 on-demand 可见性过滤，不另维护名单），四档都恒显示工作空间名、按 `ctx.box` 分页，图标顺序可拖动，存 `widgetState['claw.apps']`。「系统组件」标签由 provider 派生，桌面不写特判。

易错：预载在启动链触发（首次 `loadAgents()` 即 `ClawHost.widgets.preload()`，与当前打开哪个工作空间无关），所以任何加载真实 `index.html` 的浏览器回归都会请求小组件数据面——形状集中在 [test/claw-home-desktop-mocks.mjs](test/claw-home-desktop-mocks.mjs)，新脚本先接它。工作空间缺数据面时在自己的路由文件里补只读端点（先例：`GET /protoclaw/creative_workshop/recent_works`），不在桌面侧建聚合 API。

### 编程小助手（programming-helper）★

入口 `prebuilt-agents/official/programming-helper/`。用户交互式编程 Agent：Shell / Web 搜索 / MCP 完整工具链（LSP 与 Playwright 浏览器为官方可选插件，在设置里装配），会话分支、trim / compact / summary 精简、checkpoint / rollback、AI 标题、语音输入。

AI 标题是**应用职责**（[ADR-0041](docs/adr/0041-title-generation-as-app-capability.md)）：标题是 Session 的属性（`titleState` 三态），应用在 metadata 声明 `titlePolicy: 'app'` 并在 `agent.js` 装配 `local-features/auto-title-policy` 的 `AutoTitlePolicyFeature`，由它订阅轮次事件决定何时生成。壳层 `public/src/modules/auto-title.js` 的旧触发已硬屏蔽（`isShellTitleTriggerDisabled()` 恒真），**不会兜底**——新增对话型应用漏装配就没有自动标题。Claw 只提供按会话生成 / 直接写入能力与轮次事件面。

目录与项目：目录决定工作位置，项目提供稳定的对话与配置归属；默认项是目录对话集合，不是项目实体。两种归属共用对话操作，项目按绑定目录导航但不以目录为身份；项目链不继承目录配置，同路径不隔离工作文件。关键入口：`server/routes/ph-projects.js`（项目存储、生命周期与会话归属转移 `sessions_move`）、`server/shared/session-project.js`（有效运行目录）、`public/src/modules/project-data.js` / `session-list-render.js` / `ph-project-actions.js`（归属导航）/ `ph-session-move.js`（对话整理弹窗与多选）。对话身份与线程化语义（目录/项目对话一并覆盖）见 [ADR-0032](docs/adr/0032-programming-helper-thread-driven.md)。概念边界见 [CONTEXT.md](CONTEXT.md) 的“编程小助手的对话归属”。

### Coder（coder）★

入口 `prebuilt-agents/official/coder/`（`agent.js` + `metadata.json`，`host: programming-helper` / `visibility: on-demand`）。无人值守自主编码 APP（权威：[ADR-0025](docs/adr/0025-coder-workspace-promotion.md)，含旧身份迁入与入口可见性合流规则）。配置层 `workspaces/coder/feature-config/agent.json`（`readAgentLayer('coder')`）。关键行为：线程宿主（自动建 WorkThread，`workspaceId=coder`，上下文过阈值自动接力）；接续策略声明驱动三选一（自适应 / 精简优先 / 摘要优先，声明式配置、`rotate()` 时现读生效，见 [docs/plans/2026-10-18-coder-adaptive-rotation.md](docs/plans/2026-10-18-coder-adaptive-rotation.md)）；只能由调度面创建（ACP / `claw threads` / claw-coder-dispatch 技能），UI 不能直接创建；Web UI 左侧入口是其线程列表投影（on-demand 可见性服务端合流 + 用户覆盖，规则见 ADR-0025）；线程归档是生命周期事务（执行中归档打断当前轮并收纳，任何状态不拒绝归档；已归档拒绝新指令）。coder 会话直接以 `agentId=coder` 寻址（会话身份投影机制已退役）。

派发与交付遵循 [ADR-0063](docs/adr/0063-coder-durable-job-delivery.md)：`coder_shell` 对外沿用线程与指令寻址；本地 `standard` 新线程的派发、执行和通知由 `workspaces/coder/jobs.db` 持久化。`CLAW_CODER_JOB_ADMISSION_PAUSED=1` 只暂停新账本受理，不停止已受理的派发或通知。后台任务面板仍显示 Coder 执行状态，不提供人工结清操作。

### Agent Studio（agent-studio）★

feature-first 工作空间（[ADR-0022](docs/adr/0022-agent-studio-feature-first-model.md)）：feature 是唯一一级实体，会话绑定 feature（`studioFeatureIds` 多对多，`studio_create_feature` / `studio_add_feature` 自动回写），目录只是会话运行环境（一个目录可开发多个 feature）。feature 状态与验证账本在全局注册表 `~/.agentdev/AgentDevClaw/workspaces/agent-studio/features.json`；目录内 `agent-studio.json`（schema 5）只是环境清单（工具链 / 测试 / agent 登记），懒创建，无「初始化」步骤。

Feature 包元数据契约（Claw 所有，勿回流框架仓库）：`studio_create_feature` 强制填写 `package.json.agentdev`（Manifest v2：id / displayName / type / capabilities / provides / depends / requirements / rollback），仓库浏览与详情展示按此渲染；缺 v2 时才回退按包名推断（`server/routes/feature-repository.js`）。权威说明见 `agent-studio-workflow` 技能 `references/feature-package-metadata.md`。首页 Feature 详情是弹窗（overlay 内嵌 home 视图），不是独立页面。

dev agent 只做控制面（`studio_*` 工具集），被测 Feature 跑在隔离的 Test Runtime 子进程（[scripts/run-studio-runtime.js](scripts/run-studio-runtime.js)，feature 清单经 env `STUDIO_FEATURES_JSON` 由父进程下发），以 `studio-sandbox:<目录名>` 出现在左侧 Agent 列表（可看不可输入）。两种模式：`feature-harness`（最小 Agent + 开发中 Feature）与 `agent-debug`（真实 Agent + 仓库 tgz 底座 + 开发源码覆盖）。Feature 状态机由运行证据推进（`implemented → mounted → verified → snapshotted`）；验证通过经快照打成不可变 tgz 写入用户 Feature 仓库（同版本不同字节会被拒绝）。

dev agent 注入技能：`agent-studio-workflow`（权威工作流）+ `agentdev-feature-guide` / `agentdev-feature-packaging`（权威源在框架仓库，经 `npm run adv-docs:sync` 同步，勿直接改 Claw 副本）+ `agentdev-agent-assembly`（本地维护）。

同步规则（易错）：新增 / 改名 `studio_*` 工具、调整状态机或会话策略时，必须同步更新 `local-features/agent-studio/skills/agent-studio-workflow/SKILL.md` 与 `prebuilt-agents/official/agent-studio/.agentdev/prompts/system.md`（两处都注入给 dev agent）。

### IM 渠道（qqbot）★

多渠道消息接入与路由（渠道包以 agent.js imports 为准）。`IMOperatorFeature` 提供接线员工具（`im_overview` / `im_browse` / `im_connect_line` / `im_disconnect_line`）；线路到工作空间会话的动态路由与转接；`CallArbiter` 统一并发调用仲裁；开机自启动与渠道配置面板。

配置文件：`.agentdev/qqbot.config.json`、`.agentdev/weixin-bot.config.json`、`.agentdev/im-workspace.config.json`。

### Memo（memo）壳

入口 `prebuilt-agents/official/memo/`。备忘录 APP，APP 型工作空间的第一个实体（权威：[ADR-0024](docs/adr/0024-app-workspace-eternal-thread-model.md)）：首页是内容门户（「开始/新建对话」hero 按钮），对话从侧栏会话栏点开；唯一活动线程是 memo 的业务状态，权威持有方在服务端 [server/routes/memo-app.js](server/routes/memo-app.js)（start/new 事务串行互斥，新建换代先落新引用再 best-effort 归档旧线程），状态文件 `workspaces/memo/app-state.json`；runtime 按需拉起（首开经首页事务，`ensureHeadRuntime` 唤起闸共用）。

- 线程宿主判定声明化：APP metadata 声明 `threadHost: true`，宿主启动按发现结果注册进 [host-agents.js](server/thread-control/host-agents.js) 派生集合（公共代码不按 APP ID 硬编码）；测试用 `registerThreadHostAgents` 构造场景
- 工作空间形态由 metadata `kind: "workspace"` 声明驱动：前端 `isWorkspaceHostUnit` 读 kind，点开进首页、不经 start_agent 拉起 runtime（纯 UI 壳由 `launchMode: "ui-only"` 另行表达）。新工作空间只需正确声明 kind；未声明的 prebuilt 条目走普通 agent 路径
- 线程宿主会话的通用裁剪：slash /trim /summary 与精简页「归档原会话」勾选按线程事实隐藏/钳制（`window.isThreadHostAgentId`，coder 同口径——Session 归档在线程下只给链中旧快照打不可见标志）；非线程会话（agent-studio）与远程透传契约不变

### 创意工坊（creative-workshop）★

入口 `prebuilt-agents/official/creative-workshop/`。用 Agent 做创作的落脚点，不是创作工具。产品边界见 [ADR-0070](docs/adr/0070-creative-workshop-workspace.md)，产出记录与封面见 [ADR-0073](docs/adr/0073-creative-workshop-output-record.md)，引擎接入与协作见 [ADR-0071](docs/adr/0071-creative-workshop-engines.md)；已建成的链路结构（能力托管、共享设置、Agent 的各条链路、PhotoCraft 的连接形态、界面对应关系）见[链路说明](docs/reference/creative-workshop-link-map.md)。

- **分工**：对话里的 Agent 只向 Claw 服务的工坊接口发请求（[server/creative-workshop/](server/creative-workshop/)），引擎进程由 Claw 服务启动和持有，对话退出后已受理的渲染照常进行。外部引擎的代码不进仓库。
- **托管**：PhotoCraft 程序、Remotion 渲染浏览器、npm 缓存放数据目录 `workspaces/creative-workshop/engines/`；设置里填了的优先，否则用托管的。
- **设置**：全工坊一份引擎共享设置（五个路径类字段），人和 Agent 读写同一份，带版本号防覆盖。项目只覆盖默认创作目录。
- **授权**：目录授权只能由人在界面确认。引擎（PhotoCraft 程序、渲染浏览器）缺了时由 Agent 自己调 `workshop_prepare` 装，不需要人确认，环境也不在工具内部替它下载；首页「下载」窗口是人提前准备和管理的入口（[ADR-0072](docs/adr/0072-creative-workshop-two-level-home.md) D7）。
- **产物**：落在创作目录的磁盘上，工坊不存副本；官方工具成功后自动把产出的位置记进产出记录（`workspaces/creative-workshop/works.json`，按项目卡片归，不约束 Agent，见 [ADR-0073](docs/adr/0073-creative-workshop-output-record.md)），项目页的作品与卡片封面都由这本记录得出。
- **界面**：两级首页（[ADR-0072](docs/adr/0072-creative-workshop-two-level-home.md)）——工坊首页是项目卡片（含收纳直属对话的「默认」），右上「下载」准备两个引擎、齿轮进工作空间设置窗口（创作引擎 / 模型配置 / 运行记录，改动即保存）；项目页是「作品 / 工程」切换器加对话列表，每栏最多两行，封面在卡片上固定；目录菜单只放目录自己的事（更改目录、授权）。右栏「创作预览」显示 PhotoCraft 画面、Remotion 播放器、任务列表和成片播放。

## Plain Agent 与 claw CLI

与 workspace / prebuilt agent 平行的第三种 agent 形态：不建工作空间、不依赖 Claw server，经全局命令 `claw` 直接调用。两种用途：轻量可组合装配（`agents/<name>/agent.js`）；无头审计载体（`--headless --format jsonl`，stdout 只承载结果数据，过程信息走 stderr）。

- 入口链路：[bin/claw.mjs](bin/claw.mjs) → [scripts/run-plain-agent.js](scripts/run-plain-agent.js)
- 内建 plain coder 已移除（与工作空间 coder 重复），`agents/` 以注册制为主（`claw agents register`）
- 完整用法（输出格式、jsonl 事件 schema、会话续接、落盘位置）见 [agents/README.md](agents/README.md)——修改 CLI 行为时必须同步更新该文档

## ACP 适配层

独立 stdio 进程（`claw acp coder`），只做协议转换与本机 HTTP 调用，执行权威留在 Claw server。设计见 [docs/plans/coder-acp-adapter-design.md](docs/plans/coder-acp-adapter-design.md) 与 ADR-0004。适配器改动只需新起子进程；server 路由改动需要重启整个 Claw 服务。

## Agent 制造 → 消费链路（agent-studio → claw CLI）

上游 agent-studio 制造 Feature 与 Agent，下游 `claw` CLI / plain agent runner 消费。"Studio 验证过的装配 = 消费端运行的装配"由共享解析链保证，`claw run`（release / debug）、Studio agent-debug 模式、server 侧共用：

`server/feature-runtime/`：`schemas.js`（校验，release 与注册时强制精确版本）→ `catalog.js`（扫描官方 `resources/features/` 与用户 `user-features/` 两个 tgz 仓库，同版本用户优先）→ `resolver.js`（release 全解析为 tgz；debug 允许 Studio 同名包源码覆盖）→ `provisioner.js`（内容寻址环境：插件 tgz 纯本地解包 + 宿主携带的 `@agentdevjs/*` 包以目录链接共享，**不调用包管理器**；hash 只由插件包坐标与 archiveDigest 决定，应用升级不重建）→ `loader.js`（拓扑排序 mountFeature，重名 / 环 / 缺依赖直接报错）。插件运行时依赖只能是宿主提供的 `@agentdevjs/*` 包或插件包内自带的依赖，其余声明在制备阶段拒绝（[feature-dependencies.js](server/feature-runtime/feature-dependencies.js)）。

Studio 落盘布局与运行记录：目录环境清单 `agent-studio.json` + `.agent-studio/`（runs / runtime-sessions / runtime-plan），feature 注册表与工作空间状态在 `~/.agentdev/AgentDevClaw/workspaces/agent-studio/`。旧「项目」数据（projects.json + schema ≤ 4 档案）由服务启动迁移一次性换算（[server/routes/studio-feature-migration.js](server/routes/studio-feature-migration.js)，幂等）。

## 关键数据流

**编程小助手会话生命周期**：用户选项目目录新建对话 → 服务端创建 session 绑定 `cwd` → Agent 经工具执行需求 → 用户可分支 / 精简 / checkpoint 管理。

**IM 消息路由**：IM 平台消息 → qqbot 门户代理 → 接线员按通道配置路由到工作空间会话 → 目标 Agent 处理 → 回复经接线员传回 IM 平台。

**会话管理**：分支 = 从指定消息节点创建新会话；精简 = 裁剪早期历史（Trim）或压缩为摘要（Compact）；checkpoint / rollback = 保存与恢复会话状态。

**Feature-Panel 实时通信**（[ADR-0018](docs/adr/0018-feature-panel-communication-transport.md)）：运行时 Feature 声明通道（四元组 agentId/sessionId/featureId/channelId）→ 事件镜像到 server 内存 store → 面板经专用 SSE 订阅渲染；反向定向请求（list/status/kill 类）走 `/protoclaw/feature-comms/request` → runtime IPC → `onHostRequest`。首个接入：后台任务面板（`feature-wrappers` 的 `PanelShellFeature`——继承 ShellFeature、通道 featureId=`shell`——+ `modules/bg-panel.js`）。

**对话图片附件**（[入库与寻址契约](docs/protocols/image-attachments.md)）：进对话的图片先经框架 `persistImageSnapshot` 固化进宿主图片库（内容哈希命名、字节相同不重写），再以库内路径作为 `path`；界面只按文件名经 `/protoclaw/images/<文件名>` 取回，库外的文件显示为「图片不可用」占位。上传路由、`read_image`、MCP 图片与工具产图共用这一份实现；工具不要直接引用工作目录或临时目录里的图片。

## 会话连续性三层模型

Claw 不自带连续性引擎，全部消费 `@agentdevjs/core`。权威设计与决策记录：[ADR-0002](docs/adr/0002-session-continuity-as-transformation.md)。

三层概念：

- **Session**：会话快照与接续包 ContinuityPackage（变换产物，单一 schema），落盘为 handoff 包；构造顺序与 checkpoint 锚点见 [ADR-0074](docs/adr/0074-context-content-lifecycles-and-continuity-boundary.md)
- **Transformation**：官方变换（Trim / Summary / 组合），LLM 经 `TransformContext.llm` 进程内注入
- **WorkThread**：线程状态机与看板，替代 Claw 原线程控制

Claw 装配点索引：trim 引擎与落盘在 `server/context-continuity/`（handoff-package / trim-appended-summary / inprocess-summary，`resolveSummaryLLM` 供各装配层共用；自适应接续编排在 adaptive-rotation.js——试探 trim 定档两路分派（精简加摘要 / 纯摘要），产品层验证，验证后视结果下沉框架）；seed feature 由 `scripts/run-prebuilt-agent.js` 与 `run-one-shot-agent.js` 装配；连续性字段经 [local-features/continuity-participant](local-features/continuity-participant)（读旧写新，协议保留 `claw.*` 命名空间）；线程控制在 `server/thread-control/` 模块族，数据目录全局 `~/.agentdev/AgentDevClaw/threads/`，状态 × 事件矩阵与测试锚见 [docs/reference/thread-state-matrix.md](docs/reference/thread-state-matrix.md)；线程宿主判定为 APP 级（`agentId=coder`，判定入口 `thread-integration.js` 的 `isThreadHostApp()`）。

易错：

- trim + summary 组合语义以框架 `TrimTranscriptWithSummaryTransformation` 为唯一权威（thread 接力与手动精简共用），不要在 Claw 侧另写组合逻辑
- 旧 thread record 的 `executionEvents` / `mode` 字段为惰性数据，看板事件从 `boards/` 重新累积

## 统一日志契约

两套日志系统的边界（改动日志相关代码前必读）：

- **agent 运行时内部**（feature / agent.js 装配层）→ `createLogger()` → DebugHub → Web UI。ESLint `no-console: error`（存量文件在 ratchet 清单降 warn）。绕过 logger 直接 console.log 会丢等级与命名空间。
- **非 agent 运行**（server.js 进程、scripts/、bin/）→ console / stdio，推荐 [server/shared/claw-logger.js](server/shared/claw-logger.js)
- **前端 public/** → 浏览器 console，不在约束范围
- **崩溃取证**：`logs/supervisor.log` 的 `child exited` 行携带 pid/uptime（与 V8 OOM dump 头部 `[pid:…] uptime_ms` 同构，可直接对表归因到哪一代实例）；server 每 30s（`CLAW_MEM_SAMPLE_MS=0` 关闭）采样自身内存与常驻计数到 `logs/memory-samples.jsonl`（5MB 轮转 .1 备份，实现 [server/shared/memory-diagnostics.js](server/shared/memory-diagnostics.js)）。OOM 崩溃后重启，凭 dump pid + 这两份文件即可还原崩溃前的增长轨迹

stdio 分流（CLI 审计接口）：所有日志必须带等级；`AGENTDEV_LOG_STREAM=auto` 时 trace / debug / info → stdout、warn / error → stderr；无头模式全量 → stderr，stdout 只承载结果协议行（`ONE_SHOT_RESULT:` 等）。

会话事件流：无头 stdout 的数据形态是 codex exec 风格 JSONL 事件（`thread.started` / `turn.*` / `item.*`），与运行日志严格分离。框架实现 `AgentDev/src/core/session-events.ts`，Claw 渲染 [scripts/headless-session-renderer.js](scripts/headless-session-renderer.js)。

易错：无头入口必须以 `import './headless-log-preamble.js'` 作为**第一个 import**（静态 import 会提升，模块体内再设 env 已太晚；preamble 严禁依赖框架包——core 依赖图含 top-level await）。无 ViewerWorker 连接时框架日志自动 fallback stdio，审计不丢失。

框架日志实现在 `AgentDev/src/core/logging.ts`，改动后需框架仓库 build 并重启整个 Claw 服务。ESLint 边界与 ratchet 清单在 [eslint.config.js](eslint.config.js) 末尾。

## 前端两套渲染管线（易错）

- **端口 14200：Claw 主前端**（用户日常看到）— `public/src/*`，静态文件不需编译，改后重启 Claw 服务生效
- **端口 2026：DebugHub Viewer**（框架侧）— `AgentDev/src/core/viewer-html.ts` + `viewer-worker.ts`，改后需框架 build + 重启

改错管线 = 白改。渲染契约、去重策略与自检清单见 [docs/reference/frontend-rendering-patterns.md](docs/reference/frontend-rendering-patterns.md)。工具调用/结果卡片的宿主壳层（分层标题/正文、玻璃底色、长内容折叠）与 Feature 模板的内容层契约见 [docs/protocols/tool-rendering.md](docs/protocols/tool-rendering.md)。

Inspector 数据流：Agent `buildHookInspectorSnapshot()` → IPC → ViewerWorker → API → Claw 前端 `normalizeHookInspector()`（[modules/overview-data.js](public/src/modules/overview-data.js)）→ `renderFeaturesPanel()`。陷阱：`normalizeHookInspector` 存在于两处（Claw 前端 + 框架 `viewer-html.ts`），新增 inspector snapshot 字段必须同时更新两处，否则字段在重构时被丢弃（历史上踩过）。

前端 classic-script 全局共享模式的渐进 ESM 拆解见 [docs/plans/2026-11-16-frontend-esm-strangler-migration.md](docs/plans/2026-11-16-frontend-esm-strangler-migration.md) 与 [docs/adr/0051-frontend-esm-strangler-migration.md](docs/adr/0051-frontend-esm-strangler-migration.md)；P4（活跃域 classic 清零与首屏链迁移）见 [docs/plans/2026-11-17-frontend-esm-p4-active-domain-zero.md](docs/plans/2026-11-17-frontend-esm-p4-active-domain-zero.md)。

## 会话切换与异步渲染不变量

详见 [docs/reference/frontend-rendering-patterns.md](docs/reference/frontend-rendering-patterns.md)。三条最易踩：

1. `getRuntimeContextKey` 不稳定（依赖异步更新的 `allAgents`），只能作 cache key，不能作 stale check；stale check 只用同步设置的 `currentRuntimeAgentId`
2. 切换不依赖服务端 current 状态：`switchAgent` 先乐观渲染再 `loadAgentData`，所有 URL 用显式 `agentId`；焦点只持久化到 `localStorage`
3. 前端 → agent 控制 IPC 优先用 `runtimeId` 定位；`allAgents` 缓存派生的 sessionId 会暂态错位，只能 fallback，且 server 禁止跨 session fallback 投递；前端必须检查 `payload.ok` 并回滚乐观态（参考 `todo_control`；模型切换已改走 feature-comms 请求面，ADR-0034）

## 侧栏统一投影（远程连接不可见）

侧栏唯一渲染模型：`工作空间 → 项目目录 → 运行中会话`（[ADR-0010](docs/adr/0010-sidebar-unified-projection.md)）。本地会话与远程会话在 `renderSidebarChildItems` 汇合成统一条目流（远程经 [modules/remote-connections.js](public/src/modules/remote-connections.js) 的 `getRemoteSidebarProjection`）；连接本身只作为寻址与状态元数据，不产生任何 UI 层级。

易错：

- 叶子 = 存活的 child runtime；prebuilt 历史会话索引不是叶子来源
- 身份归属是结构事实：prebuilt child 条目带 `sidebar_entry_id`（呈现归属 APP，缺席即父 APP），不再经 sessionType 推导（ADR-0025 退役会话身份投影）
- 数据源优先级：connected child 是主源；远程 `/api/agents` viewer 条目只补充不存在的 runtime，禁止覆盖身份/目录字段
- 组身份与折叠状态用 `projectKey`，`projectName` 只是呈现（远程为 `主机名：目录名`）
- 无选中运行时（停在 workspace surface）时高亮谓词直接判非；"解析归一化再比较"的兜底两侧都可能为空，空对空对称相等会全量误高亮（历史 bug，见 frontend-rendering-patterns.md §12a）
- 往返测试 `test/remote-sidebar-projection.test.js` 用真实聚合输出驱动真实前端投影，字段断链在测试层暴露

## 工具注册时序与同名覆盖

Agent 生命周期：构造函数 `this.use(feature)` 只存 Map；首次 `onCall` 时 `ensureFeatureTools()` 注册工具并推送初始 inspector，随后 `onInitiate()`。

同名工具后注册覆盖前值（superseded）。要在全部 feature 工具之后注册统一覆盖工具，正确位置是 `onFeatureToolsReady()` 虚方法（feature 循环后、初始 inspector 推送前）——放构造函数会被 feature 工具覆盖，放 `onInitiate` 则初始 inspector 不含。

inspector 中工具按注册 source 分类：source 属于某 feature name → 该 feature 的 tools；否则归 `standaloneTools`。

## Capability 控制面与 slash 命令

权威设计与裁决：[ADR-0007](docs/adr/0007-capability-registry-as-control-plane.md)。核心模型：

- feature 经 `getCapabilities()` 声明能力；框架 `CapabilityRegistry` 是进程内哑注册表（无依赖图、无状态共享）
- slash 菜单是人机入口；命令两类：`kind: invoke`（表单 + 执行）与 `kind: prompt`（挂 pill，随消息以结构化 `capabilityActivations` 流动，经队列 / 线程交接到达任意后继会话）
- 投递三元组 agentId / runtimeId / sessionId 寻址，runtimeId 优先；注册表是进程内语义，跨进程投递归宿主层（[scripts/capability-ipc.js](scripts/capability-ipc.js)）

负面清单（永不提供）：bind / reactive / watch-state；共享权威状态与跨 feature 事务上移宿主或重构。`entryPoints` 是契约约束兼访问控制，不是安全边界。

前端 slash 系统（[modules/slash-menu.js](public/src/modules/slash-menu.js)）与输入框解耦：document 级 capture 监听，双输入框经 `.user-input-textarea` 统一触发；删掉该模块系统照常工作。invoke 生命周期日志由框架兜底（namespace `capability`），不依赖 feature 自觉。

## 进程架构与重启范围

server.js 主进程（Express 14200 + ViewerWorker 2026 + DebugHub）+ per-runtime agent 子进程（spawn `run-prebuilt-agent.js`，动态 import agent.js）。

重启范围（易错）：

- 改 `prebuilt-agents/*/agent.js` 或 `local-features/dist/*` → 重启对应 agent 即可生效
- 改框架 dist（`AgentDev/dist/*`）或 Claw 前端 JS / CSS → **必须重启整个 Claw 服务**（server.js 才会重新 import / 重新 serve）
- 整个服务的自重启按部署形态选法：
  - **Linux 源码部署**（本仓库在开发容器 / 服务器上由 `npm start` 托管，会话 runtime 是 server 的子进程）→ 会话内执行 `cd <仓库> && setsid -f node scripts/restart-claw.mjs --from-pid=$PPID`（`setsid` 后辅助进程挂到 init 下、父链断开，`--from-pid=$PPID` 传 setsid 之前的 shell 进程号，脚本才能沿父链找到 server 与 `npm start`）。直接关服务会连同会话进程一起终止，所以脚本经 `setsid` 脱离服务进程树，在关机前抄下原 `npm start` 的环境与日志去向，等本轮结束（经 server 的 `runtime_status` → viewer notification 轮询 `callActive`；探测不可用才退回快照文件——快照只在 runtime 关闭时落盘，不能当轮次信号）后向旧 server 发 SIGTERM，再按原环境拉起新服务。发现完成后脚本自行把 stdio 切到 /dev/null：命令立即返回而不是挂成后台任务，且 runtime 随服务关闭退出后 helper 不会因继承的管道断开而崩溃（写 stderr 得 EPIPE，流 `error` 异步 emit，try/catch 挡不住）。`--dry-run` 只打印发现结果，进度日志在 `.agentdev/temp/self-restart.log`。发起重启的 runtime 会随服务关闭被终止，结果事后看日志确认
  - **Windows 源码部署** → 在终端停止服务后重新 `npm start`（`restart-claw.mjs` 读 `/proc`，只适用于 Linux）
  - **桌面安装包** → 由桌面壳（Tauri sidecar）管理生命周期，退出并重新打开桌面程序
  - **隔离测试实例** → `scripts/isolated-claw.mjs stop` / `start`（见 claw-test-isolation 技能）

## 测试体系

命令：`npm test`（core + features）/ `npm run test:core` / `npm run test:file -- test/<file>.test.js` / `npm run test:features` / `npm run test:coverage`。

统一格式：Node 内置 `node:test` + `node:assert/strict`。不要引入 Vitest / Jest / `expect` / `vi` 写法——那是 AgentDev 框架仓库的独立体系。

- 服务端纯逻辑 → 新建 `test/<name>.test.js`
- local-feature 功能 → `local-features/<name>/test/<name>.test.ts`，并加入 [local-features/tsconfig.json](local-features/tsconfig.json) 的 include；`test:features` 自动发现（pretest 钩子自动构建）
- 测试代码中 inline 复刻的 server 逻辑，需在 server 对应逻辑变更时同步更新
- 前端 classic script → `frontend-vm.js` 沙箱测试（`ctx.loadSource` 按顺序执行源码）；
  ES 模块插件（如 `public/src/plugins/memo/*.js`）不能走沙箱，用 [test/helpers/memo-plugin-loader.js](test/helpers/memo-plugin-loader.js)
  动态 `import()` + 注入 presenter（`mount(host)`），每个用例唯一 query 绕开模块缓存
- 加载顺序是真实依赖：`ClawPanels` 委托给 `ClawHost.panels`，测右栏注册表必须先 `loadSource('claw-host.js')`
- 加载真实 `index.html` 的浏览器回归（`test/*-browser-check.mjs`）必须先接 [test/claw-home-desktop-mocks.mjs](test/claw-home-desktop-mocks.mjs)：首页桌面在启动链预载即请求小组件数据面，缺 mock 会让首页卡片画失败态并打 console.error、路径进 unhandled，污染与首页无关的断言

超时只用于检测挂死，不是性能预算。运行时长取决于机器、负载和并发，测试作者控制不了：不写时长规范，不把时长当验收，用例"慢"不按 bug 排查。超时上限的原则是正确的用例在任何负载下都碰不到；需要上限时由测试运行层统一设，用例不各自设 `timeout`（被测行为本身就是超时语义的除外）。觉得套件慢就去测量并修根因，不靠调 timeout。`oauth-codex`（设备码 interval 下限 + 网络退避）和 `feature-runtime`（真实子进程生命周期）天然要等真实时间，不是问题。

写测试规则：等待用 `mock.timers` 或最小 interval 模拟，不靠真实 sleep；`Promise.race` 竞速的 fallback 定时器，胜出分支必须 `clearTimeout`；`after()` / `finally` 杀掉 spawn 的子进程、restore 全局补丁；不读真实用户数据目录。测量套件耗时时逐文件计时定位；挂死或进程不退出时用 `getActiveResourcesInfo()` 残留句柄探针（`Timeout` = 未清理定时器、`PipeWrap`×2 = 未退出子进程）→ 定时器创建堆栈补丁。

## import 循环依赖检查（ratchet）

`npm run check:cycles`（[scripts/check-import-cycles.mjs](scripts/check-import-cycles.mjs)）：扫描 server/、scripts/、prebuilt-agents/、local-features/、bin/、public/src 的相对导入图，报告值级循环依赖（`import type` 不算边；动态 import 与 export-from 算边）。public/src 在前端 ESM 迁移后已是原生模块图，检查覆盖它；其中预构建产物 `react-panels-dist` 忽略，样式等非 JS 模块的导入不成边也不算未解析。存量环指纹固化在 [.import-cycles-baseline.json](.import-cycles-baseline.json)（前端部分为迁移存量），`--update-baseline` 显式更新（修复存量环后应修剪），新增环 exit 1。确有必要的前端例外逐条登记：确认环两侧只在函数体内引用对方并配一个从生产入口求值整图的测试（样板 `test/p2-thread-store-graph.test.js`），再用 `--update-baseline` 登记，提交说明写明原因。

## 前端全局暴露门禁（ratchet）

`npm run check:frontend-globals`（[scripts/check-frontend-globals.mjs](scripts/check-frontend-globals.mjs)，挂在 `pretest:core` 自动执行）：扫描 public/ 下 classic script 的全局暴露面，与 [.frontend-globals-baseline.json](.frontend-globals-baseline.json) 对比。暴露键分两层——**state**（顶层 var/let/const 声明、`window._*` 赋值）新增直接 exit 1，是「全局状态区只减不增」纪律的机器化；**behavior**（顶层 function/class、非下划线 `window.*` 赋值）进台账提示不阻塞，随各域 ESM 化/注册表化从基线消退。两层新增都需显式 `--update-baseline` 固化并在提交说明写明理由；存量收敛后应修剪基线。`window.ClawFW` 下划线键直写仍由 ESLint 规则治理（owner 模块 + ratchet 清单），两者分工不重叠。

## Lint 警告棘轮（ratchet）

`npm run check:lint`（[scripts/check-lint-warnings.mjs](scripts/check-lint-warnings.mjs)，不挂前置钩子，提交前手动跑）：按 `eslint.config.js` 跑全仓 lint，错误必须为 0；警告按**规则**分别与 [.lint-warnings-baseline.json](.lint-warnings-baseline.json) 对比，任一规则的警告数超过基线、或基线里没有的规则出现警告，exit 1。按规则而不是只看总数封顶：总数不变可以是「清掉一类、新进另一类」换出来的。警告减少后用 `--update-baseline` 固化新水位（存在错误时拒绝更新）；要放宽某条规则的水位同样走显式更新，并在提交说明写明理由。与 `npm run lint` 的分工：后者只报告、不拦截，看报错细节用；前者是门禁。

事件委托分发器（[modules/action-dispatcher.js](public/src/modules/action-dispatcher.js)，`window.ClawFW.actions`）：模板以 `data-action="域.动作"` + `data-args`（JSON 数组）声明行为，处理函数经注册表按名分发（click/change/input/dblclick/keydown 默认绑定），替代内联 `onclick="fn()"` 的全局函数依赖；`data-event` 属性限定元素响应的事件类型，避免 click 与 dblclick 双触发。新代码优先用分发器注册处理器；存量内联处理器随各域改造收编。与内联 `return false` 的语义差异：分发器层只做 preventDefault（stopPropagation 在 document 委托层无意义），头注有完整协议。

前端插件宿主（[modules/claw-host.js](public/src/modules/claw-host.js)，`window.ClawHost`）：APP 界面以 ES 模块插件形式按需装载，不再依赖 index.html 静态标签。

- **分层心智**：`blocks.registerPrimitive` 是宿主基础组件（启动即注册、全生命周期可用、插件不可覆盖）；`blocks.register` 是 APP 组件（插件装载时注册、随卸载移除）。两者寿命不同，存两张表，卸载只清插件层。
- **小组件宿主**（`ClawHost.widgets`）：与 blocks 同构的两层注册表（内置 / 插件），按 owner 成组注册与摘除，单卡渲染或取数失败只画失败卡；首页桌面的装配面，见「首页桌面」一节。
- **插件协议**：模块 default 导出 `{ id, blocks?, refreshers?, actions?, mount?(host), unmount?() }`；`loadPlugin(id, url)` 经动态 `import()` 装载并调用 `mount(host)`，`unloadPlugin(id)` 先调插件 `unmount()`，再按 owner 兜底摘除它注册的 block / refresher / action——插件自己漏清理也不留悬空项。
- **清单**：[modules/plugin-manifest.js](public/src/modules/plugin-manifest.js) 声明 `agentId → 模块 URL`（URL 相对站点根，不随调用点漂移）。新增 APP 插件在此登记；装载失败有显式错误态且不自动重试（渲染是高频路径，重试会造成请求风暴），恢复靠刷新页面。
- **宿主能力注入**：插件一律经 `host.env`（语言、escapeHtml、markdown 工具）与 `host.workspace.*` 取用宿主能力，不裸引用宿主内部实现。为什么仍要注入而不是裸用全局：classic script 的顶层 `let`/`const`（如 `currentLanguage`）**可以被模块的裸标识符解析到**（全局词法环境在模块作用域链上），但**不会成为 `window` 属性**，所以 `window.currentLanguage` 恒为 `undefined`；顶层 `function`/`var` 两者都可见。裸引用因此能得到值，却把插件耦合到宿主内部符号名，宿主改名即静默失效；注入把这个面固定在一处，宿主实现变更只改 claw-host.js。实测（Chrome）：模块内裸写 `probeLet`（classic script 顶层 `let`）得值，`window.probeLet` 为 `undefined`。
- **浮动组件**（[ADR-0058](docs/adr/0058-floating-plugin-components.md)）：面板插件经 `host.floats` 把面板里的一个 DOM 节点交给宿主，节点由页面级浮层持有——按住拖动、位置记忆、拖回右栏或按钮放回（同一个节点回原位）、刷新后经 `restore` 重建、插件卸载按 owner 收回。节点必须自带样式（面板 Shadow DOM 里的 `<style>` 不会跟着节点走）；一个 id 同一时刻只持有一个节点。这是 DOM 级托管而非组件级组合，受 ADR-0056 约束。
- **已接入**：memo（[src/plugins/memo/](public/src/plugins/memo/)，三个业务块 + overview 跨页导航）、claw-guide（[src/plugins/claw-guide/](public/src/plugins/claw-guide/)，指南阅读器）、agent-studio（[src/plugins/agent-studio/](public/src/plugins/agent-studio/)，Feature 首页与仓库视图）。分别验证 APP 独占模块迁移、宿主能力注入、共享 workspace-blocks 中按职责分离迁移。宿主侧 block 渲染分发由 `ClawHost.blocks` 注册表处理，不再在 `renderWorkspaceBlock` 中按类型分支。
- **迁移已有 APP 的检查清单**（claw-guide 实践得出）：
  1. 模块内不残留裸全局引用——宿主符号缺失时，裸调用会抛 `ReferenceError`（吵闹但发生在运行期），
     而 `typeof x !== 'undefined'` 一类守卫会静默跳过，退化成功能无声失效。逐个换成注入封装。
  2. `document` 级监听必须能在 `unmount` 时按句柄摘除，否则重新装载会累积重复委托（一次点击触发多次）。
  3. 纯函数测试不要再用 vm 沙箱 `loadSource` 加载——ES 模块无法被 `eval` 进沙箱。插件导出纯函数、测试用真实 ESM 导入，注入面用 stub 覆盖。
  4. 删除旧模块文件后跑 `check:frontend-globals --update-baseline` 修剪基线，否则门禁会持续报告已消失的键。

## 协作纪律（负面清单）

- 删除工具、feature、技能时，同步清理全部注入点（agent prompts、SKILL.md、本文件、i18n 文案、agents/README.md）的引用；活性文档指向已删除能力的链接一律清掉。
- 如实报告验证结果：未验证就说未验证，已有失败不得写成通过。
- 不用超时 / 重试掩盖同步问题；发现设计缺陷先对齐再动手，不通过增加兜底分支把问题盖住。

## 开发时的建议心智

进入实际开发前，先回答这些问题：

1. 这次改的是壳层（前端 JS）、预制 agent 装配（agent.js），还是 feature 实现？
2. 当前数据的真相在前端草稿、服务端 workspace state，还是 session index？
3. 当前行为是预制 agent 首页行为，还是运行时行为？
4. **用户看到的是哪个前端管线？** 面板显示 / inspector 渲染问题，先确认是 Claw 前端（`app-ui.js`，端口 14200）还是 DebugHub 查看器（`viewer-html.ts`，端口 2026）渲染的。改错管线 = 白改。
5. **stale check 依赖的全局变量在 `await` 期间会变吗？** `allAgents`、`focusedAgentId` 等会被 poll / `loadAgents()` 异步修改。stale check 只能用同步设置的 `currentRuntimeAgentId`。
6. 这次改动归属哪一层：框架本体 / 生态包 / Claw 本地 feature / 预制 agent 装配？（权威修改位置见"仓库边界"一节）
