---
name: claw-test-isolation
description: 启动、预演、停止隔离的 AgentDevClaw 测试或诊断服务实例（scripts/isolated-claw.mjs）：独立的数据目录、Claw 端口、Viewer 端口和 Viewer IPC 地址（Windows 命名管道 / POSIX socket），不占用正式服务资源。需要运行第二个 Claw server、在完整界面上验证改动或诊断服务端问题时使用。
---

# 隔离 Claw 测试实例

运行第二个 Claw 服务实例，用启动器 `node scripts/isolated-claw.mjs`。它以四项独立的资源启动实例，并在启动前剥离继承环境里会让实例连到正式服务的变量。Windows 与 Linux / macOS 用法相同，平台差异（管道与 socket、关闭方式）由启动器处理。Windows 和 Linux 已实测；macOS 与 Linux 走同一分支，未实测。

隔离的是四项不同的资源：数据目录、Claw 端口（网页界面）、Viewer 端口、Viewer 的 IPC 地址。只改端口不会隔离其余三项。文件系统不在隔离范围内，见「边界」第一条。

## 先选路线

不是每种验证都需要起实例。

| 要验证什么 | 用什么 |
| --- | --- |
| 纯逻辑、单个路由、模块 | 常规测试（`npm run test:file -- test/<文件>.test.js`） |
| 左栏、对话框等界面的渲染与交互 | 现成的浏览器夹具：`test/ph-project-browser-fixture.mjs`（目录与项目选择、会话移动）、`test/sidebar-layout-browser-fixture.mjs`（左栏整理）。各配一个 `*-browser-check.mjs`：真实 Chromium、真实前端模块与相关路由、临时数据 |
| runtime 子进程与真 `server.js` 之间的启动 / 停止、会话索引、重启路由 | 进程级集成测试，如 `test/ph-project-restart-runtime.mjs`（无模型调用） |
| 完整前端壳（全部路由、右栏面板、静态资产）、跨模块端到端、服务端改动 | 本文的隔离实例 |
| runtime 推送的数据如何渲染（任务面板徽章等） | 隔离实例加模拟推送脚本，不需要模型，见下文 |

## 默认做法

在仓库根目录执行，三个子命令：`start` 启动并等到就绪，随实例一起退出；`stop` 停止并复核；`plan` 只预演配置，不创建任何文件。

1. 用后台任务启动：工具 `bash_bg`，命令 `node scripts/isolated-claw.mjs start`，就绪标志（`readyPattern`）`"event":"ready"`，`intervalSec` 与 `quietAfterSec` 都设 600。
2. 看到 `ready` 事件后开始验证。它的 `url` 是隔离实例的网页地址，界面验证用 `playwright_shell` 打开这个地址。
3. 验证结束，原样执行 ready 事件里的 `stopCommand`。

`start` 会先输出一份 `plan` 事件，内容和单独执行 `plan` 相同。只想看配置、暂不启动时才单独执行 `plan`。

stdout 上每行一个 JSON 且带 `event` 字段的是启动器的输出；实例自身的日志混在同一个流里，行首没有 `{"event"`。

| event | 含义 |
| --- | --- |
| `plan` | 目录、两个端口、IPC 地址、被剥离的环境变量键名、种子逐项状态、会被自动拷入的旧位置配置 |
| `ready` | 实例已就绪：`pid`、`url`、`viewerUrl`、`uds`、`dataDir`、`stopCommand`、`webPortBind`、`secretsSeeded`、`elapsedMs` |
| `ready-timeout` | 上限内未就绪。启动器随即收掉实例，再输出一条收尾结果（`stopped` 或 `timeout`，带 `phase: "after-ready-timeout"`）。原因在上方透传的实例日志里 |
| `exit` | 实例进程已退出 |
| `stopped` / `already-stopped` / `refused` / `timeout` | stop 的结果，见「停止与收尾」。`verified: true` 表示已复核进程消失且端口释放 |
| `not-found` | stop 指向的数据目录里没有本启动器写的启动记录：路径不对，或那个实例不是用启动器启动的 |
| `interrupted` | 启动器收到结束信号，已走停止流程。结果在 `outcome` 字段（`stopped`、`refused` 或 `timeout`），并带 `method`、`verified`、`portReleased` |

看到 `ready` 才算就绪。判据是实例的 `/protoclaw/health` 自报 ready，且它自报的 pid 与两个端口和本次启动一致；端口上若是别的实例在应答，不算就绪。

`plan` 事件的字段：`dataDir`、`appPort`、`viewerPort`、`uds`、`webPortBind`（网页端口的绑定方式）；`strippedEnvKeys`、`keptEnvKeys`、`extraEnvKeys` 是被剥离、被 `--keep-env` 放回、被 `--env` 追加或覆盖的键名；`seedFrom`、`seeds`、`secretsSeeded` 是种子相关；`legacyConfig` 是会被自动拷入的旧位置配置，`legacyConfigBlocked` 为 true 表示 `start` 会因此拒绝启动；`appPortSource` 与 `viewerPortSource` 是 `dynamic` 或 `explicit`；`ownershipFile` 是启动记录的路径；`readyTimeoutMs` 是就绪等待上限；`repo`、`serverEntry`、`platform`、`launcher`、`dryRun` 自明；`udsSource` 是 `auto`、`explicit` 或 `pipe-name`。

退出码：`0` 成功；`1` 启动失败、实例异常退出或就绪超时；`2` 参数错误，或 stop 找不到启动记录；`3` 停止被拒绝；`4` 停止后未能确认进程消失或端口释放。实例异常退出和就绪超时的原因在透传的实例日志里。

## 启动器做了什么

- **资源**：数据目录是系统临时目录下新建的 `claw-iso-<随机>`；两个端口由系统动态分配；IPC 地址每次唯一。
- **环境**：先剥离所有以 `AGENTDEV_`、`PROTOCLAW_`、`CLAW_`、`REMOTE_CLAW_` 开头的变量和 `PORT`，再写入上面四项，其余变量原样继承。`plan` 的 `strippedEnvKeys` 列出被剥离的键名。
- **启动记录**：启动前把 pid、端口、IPC 地址写进数据目录里的 `.claw-isolated-instance.json`。stop 靠它寻址并核对身份，所以启动器进程不在了，实例仍能被收掉。

环境变量的值不进入任何输出，这是有意的：宿主环境里有正式服务的内部令牌。不要用 `env`、`printenv` 之类的命令把环境打印到会话里；需要知道有哪些键，看 `plan`。

## 需要调整时

全部选项都有缺省值。完整列表以 `node scripts/isolated-claw.mjs --help` 为准。

| 选项 | 缺省 | 什么时候改 |
| --- | --- | --- |
| `--data-dir <目录>` | 临时目录下新建 | 要反复重启（改了代码后的验证循环）：给固定目录，重启后数据还在。不能是正式数据根。仓库的 `.agentdev/temp/` 已被 git 忽略，适合放；但要从数据目录启动程序时放在仓库外，见「边界」 |
| `--port`、`--viewer-port` | 系统动态分配 | 需要端口确定（脚本里写死、浏览器地址固定）。两者不能相同 |
| `--uds <地址>` | 自动生成唯一地址 | 需要固定地址。Windows 是 `\\.\pipe\<名称>`，经 Git Bash 传参时反斜杠会被改写，此时用 `--pipe-name <名称>` 只给名称；Linux / macOS 是 socket 文件路径 |
| `--repo <目录>` | 启动器所在的仓库 | 启动另一份检出，目录下要有 `server.js` |
| `--seed`、`--seed-file`、`--seed-from` | 不带入数据 | 见「带入数据」 |
| `--keep-env <名称>` | 无 | 要用某个被剥离变量的原值时按键放回，不需要知道值 |
| `--env KEY=VALUE` | 无 | 给实例追加或覆盖变量。不能用于四项隔离资源 |
| `--ready-timeout <毫秒>` | 90000 | 机器慢，或首次启动需要编译 |
| `--allow-legacy-config` | 关 | 见「边界」里的旧位置配置 |
| stop 的 `--timeout <毫秒>` | 20000 | 温和关闭的等待上限，超时后强制结束 |

动态端口每次启动都不同：`plan` 显示的端口不是之后 `start` 拿到的，同一数据目录重启后端口也会变。要端口确定就用 `--port` 和 `--viewer-port`。

## 带入数据

新实例是空白的：模型配置来自空模板，没有会话、项目和渠道配置。种子从种子源把文件拷进数据目录，源文件存在才拷，隔离目录里已有同名文件时跳过。

| 种子 | 拷入数据目录的 | 需要知道的 |
| --- | --- | --- |
| `models` | `presets.json`、`default.json`、`model-connections.json` | 实例里的 runtime 可以对话。模型调用是真实的，消耗配额 |
| `oauth-tokens` | `oauth-tokens/` 目录 | 登录令牌与正式服务共用。隔离实例若触发令牌刷新，可能影响正式服务（取决于提供商是否轮换令牌，未验证） |
| `agent-config:<agentId>` | `agent-configs/<agentId>.json` | 工作空间配置，不含凭证 |
| `--seed-file <源>=<数据目录内的相对路径>` | 任意文件或目录 | 源相对种子源目录，也可以是绝对路径（例如自己造的假数据）。目标不能是绝对路径，也不能含 `..` |

种子源由 `--seed-from` 指定，缺省是正式数据根（`~/.agentdev/AgentDevClaw`；设了 `AGENTDEV_DATA_DIR` 时以它为准）。

- `plan` 的 `seeds` 逐项给出状态。真实启动时是 `copied`、`missing`（源里没有）、`skipped-exists`（隔离目录里已有）；单独执行 `plan` 不落盘，对应的是 `would-copy` 和 `would-skip-exists`。
- `secretsSeeded` 表示启动器往这个数据目录拷入过密钥类文件（模型配置、登录令牌）。标记随数据目录保留，之后在同一目录上启动和停止时一直为真，直到删除该目录。为真时 `ready` 和 stop 的事件里附一句 `hint`。
- 只想让界面有内容可看、不产生模型调用，就用假数据。`test/history-search-browser-fixture.mjs` 是现成例子：往隔离数据根写 26 个假会话和一份指向不可达地址的模型配置。照它的结构自造一个目录，再用 `--seed-file` 带入。

## 边界

- **文件系统不隔离。** 实例的运行目录是仓库根，实例拉起的 runtime 没有另外配置工作目录时也在这里。实例里的 runtime 执行 Shell 和文件工具，改动的是这份仓库文件，与正式服务共用。需要连文件也隔离，用 `--repo` 指向一份独立的检出（如 git worktree），那份检出的依赖要自己准备好。
- **网页端口对所有网络地址开放，默认没有密码。** 这是服务端的固有行为：监听时不带绑定地址，也没有对应的环境变量可以改。防火墙放行时，同一局域网内的其他机器能访问隔离实例的网页端口。Viewer 端口只绑定本机。用完即停，带入真实凭证的实例不要长时间运行。
- **正式服务的 `.env` 不进入隔离实例。** 服务在数据根下找 `.env`，而隔离实例的数据根是它的隔离目录。需要其中某项配置时，用 `--env` 逐项给出。
- **仓库根下旧位置的配置会被服务自动拷进数据目录**：`config/default.json`、`config/presets.json`，以及 `.agentdev/` 下的渠道与网关配置，清单见 `server/app-config-migration.js`。渠道配置会让隔离实例用正式服务的账号登录。`plan` 的 `legacyConfig` 列出这些文件；`start` 默认拒绝启动，确认需要时加 `--allow-legacy-config`。
- **数据目录保留。** `stop` 不删除数据目录，临时目录下的 `claw-iso-*` 会累积。
- **端口有短暂的竞争窗口。** 两个端口是先向系统申请并释放，再交给实例监听的。中间被别的程序抢先占用时实例起不来，表现为 `ready-timeout` 或 `exit` 且退出码 1，原因在透传的实例日志里。重试即可；并发测试很多、或系统动态端口范围较小的机器上更容易遇到。
- **改了代码不会自动生效。** `server/**`、`server.js`、`public/**` 和框架产物的改动要重启实例才生效；`prebuilt-agents/*/agent.js` 和 `local-features/dist` 的改动重启对应的 runtime 即可。用固定的 `--data-dir` 重启实例，数据还在。重启范围的全表见 AGENT.md「进程架构与重启范围」。
- **数据目录放在仓库内时，从其中启动的程序可能写不了仓库外的目录。** 本机仓库根带有可继承的 Low 完整性标签和若干 DENY ACE（`icacls <仓库根>` 可见），其下新建的文件会继承。2026-12-14 实测：创意工坊托管在 `.agentdev/temp/` 里的 PhotoCraft 能启动、能新建文档，但保存到用户临时目录报「拒绝访问（os error 5）」；同一个程序放到 `%LOCALAPPDATA%\Temp\` 下就正常。要验证工坊托管的引擎或从数据目录启动的程序，把 `--data-dir` 放在仓库外。

## 停止与收尾

停止用 ready 事件里的 `stopCommand`，不用后台任务的终止操作代替：终止操作的回报不等进程退出，不能作为「实例已停」的证据。

stop 先核对端口上的服务身份与启动记录一致，再温和关闭（Windows 请求实例自己的关闭路由；Linux / macOS 发 `SIGTERM`），超时后强制结束整棵进程树，最后复核进程消失、端口释放。

| stop 的结果 | 退出码 | 下一步 |
| --- | --- | --- |
| `stopped`，`verified: true` | 0 | 已复核 |
| `already-stopped` | 0 | 本来就没在运行 |
| `refused` | 3 | 端口上的服务身份与启动记录不符，或读不到身份。不要换方式去杀：先查清端口上是谁。记录里的端口可能已被别的进程复用，实例早已退出 |
| `timeout`，或 `verified` 不为 true | 4 | 未能确认进程消失或端口释放。按 ready 事件里的 pid 查进程是否还在，仍在则手动结束并复核端口 |
| `not-found` | 2 | 数据目录里没有启动记录。核对 `--data-dir` 与 ready 事件里的 `dataDir` 是否一致；不是用启动器启动的实例不能靠 stop 处理 |

如果已经对启动器用了后台任务的终止操作，之后执行一次 `stopCommand` 并核对输出：

- Windows：终止启动器所在的后台任务会连带结束实例。这是后台任务机制的行为，启动器自己没有机会输出，预期得到 `already-stopped`。
- Linux / macOS：启动器收到 `SIGTERM` 时自己走停止流程并输出 `interrupted` 事件。启动器被 `SIGKILL` 时实例仍在运行，`stopCommand` 能把它收掉。

最后删除自己创建的数据目录。不要终止或删除无法确认归属的进程、管道、socket 文件和目录。

## 隔离实例里验证不了时

- 界面空白、没有可操作的数据：用假数据或种子带入，见「带入数据」。
- 需要真实对话：`--seed models`，模型调用是真实的。
- 需要某个带目录的会话才打得开的面板：在隔离实例的界面里选目录新建对话，或用种子带入已有会话。
- 仍然不行：如实报告「未验证」，写明卡在哪一步、看到的现象。不要转到正式服务上验证，那里有真实会话，验证动作会改动真实数据。

## 模拟 runtime 推送数据（前端界面验证）

验证前端如何渲染 runtime 推送的数据（如任务面板徽章）时，不必为隔离实例配模型或调 LLM：写一个 node 脚本，用 ready 事件里的 `uds` 地址直连隔离实例的 Viewer（`net.connect(uds)` 在 Windows 命名管道和 socket 文件上写法相同），按 runtime→Viewer 的 JSON 行协议注入数据，每行一个 JSON 对象。

- 注册：`{"type":"register-agent","agentId":...,"name":...,"projectRoot":...}`；推送任务面板数据：`{"type":"update-todo-plan","agentId":...,"plan":...}`。完整消息类型见 viewer-worker 的 `handleUDSMessage`。
- UDS 连接无需认证。TCP 控制通道的首条消息必须是 `{"type":"auth","token":...}`，token 读 `<dataDir>/auth.json` 的 `serviceToken`，不要打印出来。
- agentId 对齐真实 runtime 的格式 `agent-<序号>-<PID>`（`DebugHub.allocateAgentId()`），前端按这个 id 轮询 `/api/agents/<id>/todo` 等端点。
- 注入连接保持到验证结束。UDS 断开会触发 viewer 的断连广播，前端侧栏叶子按存活的 runtime 判定，条目会消失。
- 纯 viewer 注册的条目出现在侧栏「外部代理」分组（归类规则见 ADR-0037）。

## Viewer HTTP 的 Bearer 认证

实例默认回环绑定 Viewer 端口，直连它不需要令牌；经 Claw 端口的 `/api/*` 代理访问也不需要。用 `--keep-env AGENTDEV_VIEWER_HTTP_BIND` 放回了非回环绑定时，Viewer 对全部端点强制 Bearer：请求带 `Authorization: Bearer <token>`，token 读 `<dataDir>/auth.json` 的 `serviceToken`。直连 Viewer 端口拿到 401 不代表实例没起来。

## 仓库依据

- 启动器：`scripts/isolated-claw.mjs`（进程与输出）、`scripts/isolated-claw-core.mjs`（参数、环境净化、地址派生、种子、身份核对、停止编排）；测试 `test/isolated-claw.test.js`。
- `server/shared/constants.js` 的 `resolveInstanceUdsPath()`：不同数据目录派生不同 IPC 地址，显式 `AGENTDEV_UDS_PATH` 优先。启动器总是显式给出唯一地址，不依赖派生。
- `server/app-config-migration.js`：旧位置配置的拷入清单。`scripts/env-file.js`：`.env` 的解析位置。
- `scripts/run-supervised.js`：`npm start` 的宿主，经本机 HTTP 请求 `/protoclaw/shutdown` 关闭服务；启动器在 Windows 上用同一种请求。
- `docs/protocols/service-lifecycle.md`：双服务实例的单例地址边界与测试隔离要求。
- UDS JSON 行协议：发送端 `AgentDev/packages/core/src/core/debug-hub.ts`，接收端 `AgentDev/packages/viewer/src/viewer-worker.ts` 的 `handleUDSMessage`。
- `test/user-data-dir.test.js`：默认数据路径、按数据目录派生、显式覆盖优先级。
- `docs/audits/2026-10-26-session-identity-chain.md`：早期测试漏隔离 Viewer socket 后影响现有服务的事故。
