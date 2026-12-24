# AgentDevClaw

一个实验性质的 AI Agent 工作空间平台，由自研[AgentDev](https://github.com/SmileCat2024/AgentDev) 框架驱动。

AgentDevClaw 充分发挥 AgentDev 框架的 **Feature 机制**：每个 Agent 都是独立进程，由不同的 Feature 组件组合装配而成——Shell、Web 搜索、LSP、IM 网关等等。不同的 Feature 像搭积木一样组合产生不同能力的 Agent。平台将这些 Agent 组织到多个**工作空间**中，每个工作空间面向一类使用场景，提供统一的会话管理、工作目录绑定和运行状态的清晰跟踪。

### 与 Agent 交互

- **浏览器对话** —— 在 Web UI 中直接与 Agent 对话，支持精美的 Markdown 渲染和实时的工具调用可视化，提供接近原生 IDE 的交互体验
- **IM 渠道** —— 已适配微信、QQ、企业微信、飞书、Rokid 眼镜等渠道。在 IM 渠道工作空间中配置好线路后，IM 消息会被路由到内部 Agent 会话，Agent 的回复也会传回 IM
- **CLI 直接调用** —— 通过全局命令 `claw run <name> --goal "..."` 单次调用轻量 agent（无需 server 运行），过程日志与结果严格分流、可安全管道化，默认可被 Web UI 实时监视。详见 [agents/README.md](agents/README.md)

AgentDevClaw 是一个以 Agent 为中心的，可扩展的工作台架构，整合配置、会话、调度、协作等多重职责，目标是让agent搭建与管理更加灵活，构建完全透明与可信任的运行过程。它本身也是一个持续迭代的项目，我们会充分发挥其架构优势，不断测试、推出新的 Agent 交互范式。

## 桌面安装包（Windows）

仓库根目录双击 `构建桌面安装包.cmd`：先组装并冒烟验证随包服务，再编译桌面 exe 与自研 SFX 安装器，拼接为单文件安装包。构建机需要 Node.js/npm、Rust/Cargo、Tauri CLI，以及相邻的 AgentDev 框架源码仓库；首次运行会下载 pinned Node/npm 和构建工具。构建入口会打包当前工作区内容，包括未提交改动。完成后窗口会打印安装器路径（`desktop/target/release/bundle/setup/*-setup.exe`）。安装器以管理员权限运行（manifest 内嵌 requireAdministrator），支持自定义安装目录。如果只在最后的安装器拼接阶段失败，可运行 `构建桌面安装包.cmd --payload-only`，复用已完成的 staging 和桌面 exe；若固定名称的安装器被占用，脚本会把新安装器另存为带时间戳的文件。

安装器双击后进入安装向导；已安装的桌面版和 `npm start` 共用用户数据与默认端口，使用前须退出另一实例。关闭桌面窗口会隐藏到系统托盘并保留后台服务；从托盘打开工作台，或在设置/托盘选择“退出程序”才会关闭服务。

## 快速开始

**前置要求：** Node.js >= 20.19

```bash
git clone https://github.com/SmileCat2024/AgentDevClaw.git
cd AgentDevClaw
npm install
npm start
```

启动后，服务会同时占用两个端口：

| 端口 | 用途 | 说明 |
|------|------|------|
| **14200** | Web UI | 访问入口：http://127.0.0.1:14200 |
| **2026** | ViewerWorker | 内部调试协议服务，仅绑定本机回环地址，不应对外暴露 |

启动成功后浏览器打开 **http://127.0.0.1:14200** 即可看到工作空间界面。

### 同端口 HTTPS（可选，默认关闭）

浏览器只在安全上下文里提供麦克风，远程访问时语音输入需要 HTTPS。Claw 可以在**同一个端口**上同时接受明文 HTTP 与 HTTPS：写入 `CLAW_HTTPS_ENABLED=1` 后重启，`http://主机:14200` 与 `https://主机:14200` 都可用，端口号不变、不跳转、也没有额外的 HTTPS 端口。

变量写在数据根的 `.env`（`~/.agentdev/AgentDevClaw/.env`，`CLAW_ENV_FILE` 可指定路径），真实环境变量优先：

```ini
# ~/.agentdev/AgentDevClaw/.env
CLAW_HTTPS_ENABLED=1
# 可选：用你自己的证书（两行必须同时给出，缺一个会明确报错）
# CLAW_HTTPS_CERT_FILE=/path/to/fullchain.pem
# CLAW_HTTPS_KEY_FILE=/path/to/privkey.pem
```

- 不写证书时，首次启动在数据根 `tls/` 生成一份自签名证书并长期复用（覆盖 localhost、本机主机名与各网卡地址）；**不会每次重启重新生成**，也不会覆盖手工放入的证书。
- 开关取值：开启写 `1/true/yes/on`，关闭写 `0/false/no/off`（或删除该变量）。其他非空值会让启动**明确失败**（避免「以为加密了、其实是明文」）。证书缺失、不匹配或已过期同样拒绝启动，不会静默退回明文。
- 自签名证书不等于客户端信任：桌面浏览器会提示不安全，手机是否「点继续就能录音」**未在真机验证**。正式使用请配置受信证书。
- 换证时机：只有在证书确实需要更换时才动手（比如机器换网段后客户端报主机名不匹配、或证书临近过期）。换证要**同时删除** `tls/claw-self-signed.crt` 与 `tls/claw-self-signed.key` 再启动，让 Claw 重新生成；客户端此前为该证书建立的信任会随之失效，需要重新确认一次。只删一个文件不会触发重生成，启动会直接报错。
- 访问保护开启后，两个入口**各自登录**（独立的会话 Cookie）：HTTPS 入口（直连或反向代理终止 TLS）用 Secure 的 `__Host-claw_session`，HTTP 入口沿用 `claw_session`，互不覆盖。反向代理部署按 `X-Forwarded-Proto` 判定浏览器侧协议，需透传真实值（见下文反向代理配置）。

> 同端口对外开放后，远端既能用 HTTPS 也能用 HTTP 访问这同一个端口。**只放行这一个 TCP 端口挡不住其中的明文流量**——协议是在连接建立后分流的。
>
> **用 VPN / 内网 / 只允许可信设备，是把「谁能连」缩小到受信任的人，不等于「只允许 HTTPS」**：端口本身仍然同时接受两种协议，受信任的网络里照样可以走明文。
>
> 确实要求「只允许 HTTPS」时，必须用**能按协议区分**的部署：让反向代理终止 TLS、只暴露它的加密入口，并确保后端这个共享端口**不对外直接可达**。共享端口自己无法把明文挡在外面。
>
> 远程登录与语音请走 `https://`；访问保护保持开启，网络可达范围尽量收紧。开放端口本身不构成安全保证，自签名证书也不等于客户端信任。

### 服务器访问保护

AgentDevClaw 支持在设置中的“访问保护”页面配置单密码保护。开启后，浏览器访问工作台和所有控制 API 都需要先登录；密码以服务端哈希形式保存，不保存明文密码。

登录会话规则：闲置 3 天不活跃即要求重新登录；自登录起算最长 7 天，到期必须重新输入密码；Claw 服务重启后已登录会话保留，无需重新登录。修改密码或关闭保护会使全部已登录会话失效。Agent 子进程与 ACP 使用独立的内部令牌，不受浏览器会话影响。

这是访问控制，不是传输加密。想让远程流量加密，用上面「同端口 HTTPS」，或 HTTPS 反向代理、VPN、SSH 隧道；不要直接将 14200 或 2026 暴露到公网。2026 是内部 ViewerWorker 端口，只应保持本机可访问。

反向代理（Nginx 等）需要透传站点主机信息，否则已登录的写请求会被同源校验（CSRF 防护）拒绝：

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
```

`X-Forwarded-Proto` 要填 `$scheme`（浏览器实际使用的协议）。把它固定写成 `https` 会让 HTTP 入口的登录响应带上 `Secure` Cookie，浏览器在明文页面上不会保存这份 Cookie，表现为登录后仍然反复 401。

若代理会改写 Host 且无法调整，可设置环境变量 `AGENTDEV_TRUSTED_ORIGINS`（逗号分隔的完整来源，如 `https://claw.example.com`）显式放行。服务端拒绝时会输出 `[auth] CSRF origin rejected` 日志并附上被拒来源与站点主机，便于定位代理配置。

> 如果 14200 端口被 Windows 保留，可以直接指定 Web UI 端口启动：`advclaw --port 1600`

### 全局命令 `advclaw`（推荐）

如果你希望在本机任意位置通过一条命令启动，可以使用全局命令：

```bash
cd AgentDevClaw
npm install        # 首次需要安装依赖
npm link           # 注册全局命令（只需执行一次）
```

之后在**任意目录**执行：

```bash
advclaw            # 启动服务器
advclaw --port 1600  # 使用指定的 Web UI 端口启动
```

`advclaw` 等价于在项目根目录执行 `npm start`：会先运行 `prestart` 编译本地 Feature，再启动服务器。

#### 自动更新

`advclaw` 启动时会在后台检测 GitHub 上是否有新 Release。发现新版本时会打印通知，你可以随时执行更新：

```bash
advclaw update          # 更新到最新 GitHub Release
advclaw update --check  # 仅检查是否有新版本
```

更新前会先比较当前 Git 提交与 Release 指向的提交：已包含该 Release 的开发版本不会被误报，也不会被切回旧标签；与 Release 分叉的分支会保留工作树并提示手动处理。确认本地落后时，更新过程会自动执行 `git checkout <release-tag>` + `npm ci` + 编译。`npm ci` 严格按 Release 的 `package-lock.json` 安装，不会在更新过程中重写 lock 文件。只会拉取 Release 发布的版本，不会拉取中间提交。

如果你不想在启动时自动检测，有以下方式关闭：

```bash
# 永久关闭（写入项目根目录 .advclaw-config.json）
echo '{"autoUpdateCheck": false}' > .advclaw-config.json

# 本次启动跳过
ADVCLAW_NO_UPDATE_CHECK=1 advclaw
```

## 配置模型

首次使用前需在 Web UI 左下角的设置面板中配置全局 LLM 模型预设方案（需填写Provider、Model、Base URL、API Key），否则 Agent 无法响应。配置完成后，还可在设置面板中创建多个**模型预设**，便于快速切换。**部分工作空间内部支持单独配置模型**，为工作空间下不同身份的agent分别配置不同的模型预设

### 模型兼容性

AgentDevClaw 当前支持以下几类模型接口，适配程度由高到低：

**1. Anthropic 兼容接口（`provider: "anthropic"`）— 推荐**

这是当前适配最好、稳定性最高的方案。以下三种来源均可：

- Anthropic 官方 API（`https://api.anthropic.com`）
- 支持 Anthropic 兼容协议的第三方服务（如 DeepSeek、OpenRouter 等提供 `/anthropic` 端点的平台）
- 本地部署的 Anthropic 兼容代理

**2. OpenAI 兼容接口（`provider: "openai"`）**

OpenAI 格式进一步分为两种 API 面（通过 `apiSurface` 字段区分）：

- **Chat Completions**（`apiSurface: "chat"`，默认）—— 传统的 `/v1/chat/completions` 接口，绝大多数 OpenAI 兼容服务都支持这种格式
- **Responses**（`apiSurface: "responses"`）—— OpenAI 较新的 Responses API 格式，部分新模型和服务提供此端点

> OpenAI 兼容接口总体可用，但在错误处理等底层细节上不如 Anthropic 兼容格式健壮。如果遇到异常行为，优先考虑切换到 Anthropic 兼容方案。

### 模型压缩阈值

每一个模型预设都可以配置压缩阈值，会话界面会时刻显示用量进度条。请注意，AgentDevClaw**不会对会话自动进行任何的压缩处理**，必须手动管理应对模型超限问题

## MCP Gateway

MCP（Model Context Protocol）允许 Agent 接入外部工具服务器。AgentDevClaw 提供了集中托管的 **MCP Gateway**：在设置面板中统一配置上游 MCP 服务器（支持 stdio、HTTP、SSE 三种传输方式），所有 Agent 会话透明共享这些 MCP 工具——无需为每个会话单独配置。网关托管的工具会自动出现在 Agent 的工具列表中，与内置工具无缝混合使用。

## 核心工作空间

### 编程小助手

AgentDevClaw 的核心工作空间——一个对标 Claude Code 的 AI 编程 Agent，但在命令行工具之外，利用Claw所提供的能力，拥有完整的**可视化交互层**。Agent 的每一次文件读取、命令执行、代码修改，乃至提示词与动态注入的信息都实时可见，所有过程完全透明可追溯，你始终知道它在做什么，它的上下文里有什么。

编程小助手以**会话**为核心组织单位。每个会话绑定一个项目目录，拥有独立的上下文和历史。它的一大特色是**强大的会话管理能力**：

- **会话分支** —— 从任意对话节点分叉出新会话，探索不同方向而不丢失原始上下文
- **上下文精简** —— 对话过长时，可裁剪早期历史（Trim）或压缩为摘要（Compact），保持上下文聚焦
- **跨对话记忆** —— 在输入框中引用历史会话（支持从列表直接拖拽），Agent 按需读取其内容，把之前的上下文带进当前任务
- **Checkpoint / Rollback** —— 随时保存检查点，出错了可以回退到之前的状态
- **待办与归档** —— 将会话标记为待办，方便跟踪需要继续处理的任务；将已完成的会话归档，历史记录完整保留，需要继续时随时恢复

这些能力让长任务的上下文管理变得从容——不必担心对话太长，随时可以裁剪、分叉、回溯。以上操作均可在左侧会话列表或历史会话列表中右键触发。

**快速上手：** 选择项目目录、新建对话，用自然语言描述需求即可。Agent 会自主读取文件、执行命令、修改代码。

**能力清单：**

- 完整工具链：Shell（命令执行）、LSP（符号跳转 / 类型查看 / 引用查找）、Web 搜索、GitHub 集成（PR / Issue / Actions / 代码搜索）、图片读取
- 会话分支、上下文精简（trim / compact / summary）、checkpoint / rollback
- **后台任务** —— 长时间运行的命令可转入后台，对话不被阻塞，完成或出错会主动汇报
- AI 生成会话标题
- **对话内 Rich UI** —— 助手直接在回复中展示图表、对比卡片、流程图和可调参数的试算控件；控件在浏览器中即时更新结果
- 支持语音输入与声音反馈（需在全局设置中配置语音模型）

### IM 渠道 

整个 IM 渠道由一个门户代理和若干条通道组成，每个都需要配置其连接的 IM 平台（需要在渠道配置中填写平台的连接凭证，如 AppID、Token、Secret 等）。当前支持 QQ、微信、企业微信、飞书、Rokid 眼镜。

- **门户代理**：IM 门户代理是一个"接线员"Agent，把外部 IM 消息接入到内部工作空间会话。门户代理同时只能连一个平台
- **通道**：每条通道也要选择一个 IM 平台，并绑定到一个运行中的工作空间会话（比如编程小助手的某个对话）。门户代理和各通道之间不能使用同一个平台——每个平台同时只能被一方占用

在 IM 渠道工作空间的首页配置面板中完成以上设置。通道的绑定也可以在运行时通过 UI 或对话中动态调整。

启动门户代理后，接线员开始监听主渠道的消息。IM 消息到达时，接线员根据通道配置路由到对应的会话，等待 Agent 回复后传回 IM。接线员能看到平台内部所有工作空间和运行中会话的状态。你还可以让它把某个会话渲染成 HTML 发到 IM 里，方便在手机上浏览。Agent 也支持向 IM 单向发送文件。

### Agent Studio

Agent 的能力来自 Feature 组合，而 Agent Studio 是制造这些能力的工作空间：在对话中开发新的 Feature、装配新的 Agent。开发中的 Feature 会挂载到隔离的 Test Runtime 中真实运行；验证通过后，以版本包的形式存入本地 Feature 仓库，供各工作空间的 Agent 安装、挂载。

由此形成 AgentDevClaw 的一条核心链路：Agent Studio 制造能力，Feature 仓库分发，智能编码空间等工作空间消费。工作空间如同一个个应用，Feature 是它们共享的能力生态——扩展平台的能力这件事，本身就发生在平台的对话里。

## 架构

```
server.js 主进程
├── Express (port 14200)
│   ├── 静态前端 (public/)
│   ├── ProtoClaw REST API
│   └── 会话 / IM / 模型配置 / ACP / Git 等域路由
├── ViewerWorker (port 2026)
│   └── DebugHub 调试协议与数据
└── Agent 子进程 (per-runtime)
    └── run-prebuilt-agent.js -> 动态 import agent.js
```

**关键设计：**

- 每个预制 Agent 是一个独立子进程，通过 ViewerWorker IPC 通信
- Agent 的能力通过 Feature 组件化组装（ShellFeature、WebSearchFeature、TodoFeature 等）
- 会话数据存储在 `~/.agentdev/AgentDevClaw/` 下，不污染项目仓库
- 前端为原生 JS（无构建步骤），由 server.js 直接 serve

## CLI

项目提供两个全局命令：

**`advclaw`** — 全局启动器（推荐），通过 `npm link` 注册后可在任意目录使用：

```bash
advclaw                       # 启动服务器（自动检测新版本）
advclaw --port 1600          # 使用指定的 Web UI 端口启动
advclaw update                # 更新到最新 GitHub Release
advclaw update --check        # 仅检查是否有新版本
advclaw --version             # 查看当前版本
```

**`claw`** — 工作空间 CLI，用于会话操作、Coder 线程管理与外部协议接入：

```bash
claw                          # 查看工作空间概览
claw ws                       # 工作空间操作（查看会话、精简、分支等）
claw threads list             # 列出 Coder 工作线程
claw threads send <threadId> "..."  # 向线程投递指令
claw acp coder                # 启动 ACP 适配器（外部 ACP 客户端接入 Coder）
```

**`claw run`** — 直接调用 plain agent（无工作空间、不依赖 server 运行的轻量 agent，定义在 [`agents/`](agents/) 目录，默认可被 Web UI 实时监视）：

```bash
claw agents                          # 列出可用的 plain agent（含用户注册的独立 Agent）
claw run <name> --goal "修复这个 bug"  # 单次调用
claw run <name> --goal "..." --format jsonl   # codex exec 风格会话事件流（机器消费）
```

> 完整用法（监视/无头模式、五种输出格式、会话续接与落盘）见 **[agents/README.md](agents/README.md)**。

> `claw` 也可通过 `npx claw` 使用。

## 目录结构

```
server.js                      Express 服务端入口
~/.agentdev/AgentDevClaw/         默认用户数据与应用配置目录
  default.json                  全局模型配置（首次启动从应用资源 config/default.example.json 初始化）
  presets.json                  全局模型预设
  agent-configs/                Agent 身份级模型与宿主设置
  *-bot.config.json             IM 渠道凭据与线路配置
  mcp-gateway.json              集中托管的 MCP 服务器配置
  remote-claw.json              Embedded Remote Claw 设置（手机扫码中继已停用，配置仅保留）
bin/claw.mjs                   工作空间 CLI 工具
bin/advclaw.mjs                全局启动器（advclaw 命令入口）
bin/advclaw-update.mjs         自动更新模块（GitHub Releases）
server/                        服务端模块
  claw-core.mjs                CLI/MCP 共享核心（provider 注册与分发）
  claw-mcp.js                  MCP Server
  runtime-call-envelope.js     运行时调用信封
  model-preset-resolver.js     模型预设解析
  context-continuity/          上下文压缩与交接
  conversation-renderer.js     对话导出渲染

prebuilt-agents/official/      预制 Agent
  programming-helper/          编程小助手 ★
  agent-studio/                Agent Studio（Feature / Agent 开发）★
  qqbot/                       IM 渠道门户代理 ★
  feature-repository/          Feature 仓库（包安装与挂载管理）
  flow-workspace/              Flow 工作空间 (悬置)
  feature-creator/             Feature 开发工具 (悬置)
  agent-creator/               Agent 装配工具 (悬置)

local-features/                本地 Feature 源码（TypeScript）
  dispatch/                    Coder 线程调度与派发
  agent-studio/                Agent Studio 控制面（Feature/Agent 开发）
  checkpoint/                  会话检查点
  context-compaction-mirror/   上下文精简
  continuity-participant/      会话连续性参与方协议
  conversation-export/         对话导出
  feature-wrappers/            框架 Feature 的 Claw 协议包装层
  flow/                        Flow 运行时核心 (悬置)
  feature-dev/                 Feature Creator 后端 (悬置)

resources/features/            生态 Feature 包 tgz 发布产物（Feature Repository 安装源）
public/                        Web 前端（无构建步骤）
scripts/                       运行时脚本与工具
```

> ★ = 当前主要维护的工作空间。其余为早期探索阶段的产物，代码保留但不再积极迭代。

## Feature 体系

AgentDevClaw 的 Agent 能力建立在 [AgentDev](https://github.com/SmileCat2024/AgentDev) 框架的 Feature 机制之上：

- **框架包**：`@agentdevjs/core`、`@agentdevjs/llm`、`@agentdevjs/viewer`、`@agentdevjs/mcp`（锁步发版），内置 TodoFeature、UserInputFeature、LspFeature、SkillFeature、MCPFeature 等
- **生态 Feature 包**：`@agentdevjs/shell-feature`、`@agentdevjs/websearch-feature`、`@agentdevjs/qqbot-feature`、`@agentdevjs/weixin-bot` 等独立 npm 包，按需引入
- **本地 Feature**：项目自身的 TypeScript Feature（Dispatch、Checkpoint 等），位于 `local-features/`，编译后经 `prestart` 钩子自动构建

预制 Agent 通过组合不同 Feature 获得不同能力。例如编程小助手集成了 Shell + LSP + WebSearch + GitHub + Memory，而 IM 渠道则集成 QQBot、WeixinBot、RokidBot 与 IMOperator。每个 Feature 都可以通过 manifest 声明可配置项，参数按全局 → 工作空间 → 目录三个层级继承覆盖，在设置菜单中统一管理。

## 依赖形态：发布态与开发态

Claw 对 `@agentdevjs/*` 框架包的依赖支持两种形态，由 `@agentdevjs/core` 的依赖声明自动判定（`scripts/is-dev-mode.mjs`），构建与启动脚本按形态分流，无需手动干预：

**发布态（默认）** —— 依赖声明为 semver（`"^0.1.0"`），`npm install` 从 npm registry 拉取正式包（自带 dist），**不需要相邻的 AgentDev 仓库**。日常使用、CI、克隆即跑都是这个形态。

**开发态** —— 依赖声明为 `file:../AgentDev/packages/*`，`npm install` 把相邻 AgentDev 仓库的包物化为 junction 链接，改框架源码后构建即可生效，用于框架联动开发。

```bash
# 切到开发态：把依赖改为 file: 形态（需相邻 ../AgentDev 仓库存在）
npm run agentdev:local

# 切回发布态：把依赖改回 semver（版本号取自相邻仓库，或 --version 显式指定）
npm run agentdev:published
npm install

# 发布态下临时调试本地框架源码：不改声明，只重建 node_modules 链接（npm install 会冲回 registry 版）
npm run agentdev:local [AgentDev路径]
```

开发态下的日常循环：改 `AgentDev/packages/*` 源码 → `AgentDev && npm run build` → 重启 Claw（`npm start` 的 prestart 会自动校验/修复链接）。

> `npm start` 的 prestart 在两种形态下都会自动保证 `local-features/dist` 与 `features/*/dist` 可用且不过时（缺失或源码较新时自动编译）。因此 `git pull` + `npm install` + `npm start` 的升级路径无需手动执行 `npm run build`。

### 发布框架到 npm（维护者）

```bash
cd AgentDev
npm version <newversion> --workspaces   # 或手动收敛各包版本（4 个框架包锁步同版本）
npm run build
npm publish --workspaces --access public
npm view @agentdevjs/core version       # 验证
```

发布后如遇 registry 最终一致性窗口（刚发布却 404 / cannot publish over），等待 1-2 分钟重试即可。Claw 侧拉取新版：切发布态后 `npm update @agentdevjs/*`。

> 独立 Agent 运行环境（`claw run` 的 provisioner）当前仍优先注入相邻 AgentDev 仓库的框架包源码目录；仓库不在相邻位置时该链路不可用，属已知边界。

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `14200` | Web UI 端口（明文 HTTP；启用同端口 HTTPS 后两种协议共用） |
| `AGENTDEV_VIEWER_PORT` | `2026` | ViewerWorker 端口 |
| `AGENTDEV_UDS_PATH` | — | ViewerWorker UDS / named pipe |
| `CLAW_HTTPS_ENABLED` | — | 设为 `1` 时在同一端口同时接受 HTTP 与 HTTPS，见「同端口 HTTPS」 |
| `CLAW_HTTPS_CERT_FILE` / `CLAW_HTTPS_KEY_FILE` | — | 自定义证书与私钥路径，必须成对给出 |
| `AGENTDEV_DEBUG_TRANSPORT` | — | 调试传输模式 |
| `ADVCLAW_NO_UPDATE_CHECK` | — | 设为 `1` 时本次启动跳过版本检测 |
| `ANTHROPIC_API_KEY` | — | 可在模型配置中通过 `${ANTHROPIC_API_KEY}` 引用 |

## 技术栈

- **Runtime**: Node.js, [@agentdevjs](https://www.npmjs.com/org/agentdevjs) 框架
- **Server**: Express, ViewerWorker (@agentdevjs/viewer)
- **Frontend**: 原生 JavaScript (ES Modules), 无框架依赖
- **IM**: @agentdevjs/qqbot-feature (QQ), @agentdevjs/weixin-bot (微信)
- **Language**: JavaScript (服务端/前端) + TypeScript (local-features)

## 开发

```bash
# 编译 local features（npm start 前自动执行）
npm run build:local-features

# 运行测试
npm test

# 仅核心测试（无需编译）
npm run test:core

# 单个核心测试文件（用于改动后的快速验证）
npm run test:file -- test/call-arbiter.test.js

# 仅 feature 测试（会先编译 local-features）
npm run test:features
```

## License

MIT
