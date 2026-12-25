# Claw 服务生命周期契约

本文定义 Claw 服务进程的启动就绪、健康探测和有序关闭语义。桌面宿主及开发启动器可依赖该契约；它不替代 Agent runtime 自己的就绪状态。

## 宿主与进程边界

`npm start` 不再直接运行 server.js，而是经宿主（[scripts/run-supervised.js](../../scripts/run-supervised.js)）托管：

```
npm start → supervisor（启动与诊断）→ node server.js（服务）
```

supervisor 只负责启动 server、记录日志和只读健康探测，不拥有终止 server 或其子进程的权限。探测超时、父进程消失、启动端口被占用都不能触发关停或进程树收割。服务只响应明确的用户退出请求或操作系统直接发给服务的关闭信号；有序关闭只清理服务自己管理的 Agent/runtime 子进程。

1. **显式退出**：用户从 UI 选择退出时调用 `POST /protoclaw/shutdown`；终端 Ctrl+C 或操作系统直接向 server 发来的 SIGINT/SIGTERM 也会触发同一有序清理。关停端点要求同源请求并拒绝 Agent runtime 共用的 internal bearer token。supervisor 收到显式信号时只转发有序关闭请求；等待超时只记录告警，不发送信号、不杀进程树。
2. **只读健康观测**：supervisor 周期探测 `GET /protoclaw/health`（默认 2s，`CLAW_SUPERVISOR_HEALTH_MS` 可调；单次探测超时 3s，`CLAW_SUPERVISOR_PROBE_MS` 可调）。`shutting_down`、持续超时或暂时不可达只写入诊断日志，不触发关闭。启动、显式关停请求、退出码、health 不可达/恢复事件追加落盘至数据根下的 `logs/supervisor.log`（数据根默认 `~/.agentdev/AgentDevClaw`，可由 `AGENTDEV_DATA_DIR` 覆盖；`CLAW_SUPERVISOR_LOG` 可覆盖日志路径，设为 `off` 禁用）。
3. **端口冲突**（[server/boot/port-recovery.js](../boot/port-recovery.js)）：启动前只探测端口；若已有服务占用，当前启动明确失败并保留冲突进程原状。禁止通过 `/protoclaw/shutdown` 接管已有实例，禁止按 PID 收割进程树。

## 桌面宿主（Tauri）

桌面主进程保持窗口与服务的独立生命周期：关闭窗口先弹确认弹窗，“最小化到系统托盘”仅隐藏窗口，不关闭服务；只有用户从设置、托盘或该弹窗选择退出时才进入有序停机。健康超时不授予关闭或收割服务树的权限：

```
claw-desktop.exe（Tauri 主进程）
  └─ node scripts/run-supervised.js（启动与诊断）
       └─ node server.js（服务）
```

- **启动**：主窗口的首屏是壳内嵌的启动页（startup custom protocol，零外部资源）或工作台，建窗前最多等待 150 毫秒取后台首次健康探测（`GET /protoclaw/health`）的结论：确认本机已有 ready Claw 服务时直接以工作台为初始页面建窗，省去“启动页 → 工作台”的一跳；未拿到就绪结论（服务尚未启动、探测失败或等待超时）则照旧以启动页建窗，不继续等待进程创建。后台探测到的服务未就绪时 spawn supervisor（`CREATE_NO_WINDOW`、stdout/stderr 持续排空防管道写满）；等待期间按固定短间隔轮询，单次探测用较短的连接超时，端口未开时不会把一轮探测拖长。服务就绪后，主窗口导航到工作台（首屏已是工作台时没有这一跳）。15 秒内仍未就绪也照常导航，让连接失败直接留在窗口里可见，而不是启动页一直等待。若启动的 supervisor 退出但端口上已有 ready Claw 服务，桌面壳保留并连接该服务，避免前台随启动冲突闪退。桌面壳的探测始终不携带凭证：直连 `127.0.0.1`，用 `X-Claw-Desktop-Probe: 1` 标记只读请求；`401` 不触发带凭证重试。
- **启动计时**：桌面在数据根的 `logs/desktop-startup.log` 异步记录启动页加载、首屏选择（`first-screen-chosen`：启动页或工作台）、supervisor 创建、首次健康探测成功、等待超时、发起导航及工作台加载事件。每行带桌面 PID、Unix 毫秒时间和自桌面入口起的单调耗时；本次拉起的服务会逐段记录入口和已完成的初始化步骤，就绪时另写 `service-phases` 汇总（含服务 PID 与就绪时间）。服务还记录收到及发完第一个本机工作台文档请求的时间，用于区分服务响应慢与 WebView 在请求前或响应后的等待。连接已有服务时不补写该服务的历史分段。只写时间、阶段名和数值，不写 URL、凭证或一般控制台输出；启动时超过 1 MiB 则保留一份 `.1` 旧日志。记录失败不阻断启动。工作台加载完成是 WebView 事件，并不表示应用内异步数据已加载完毕；用户能操作的时刻另由 `workbench-interactive` 表示：工作台首屏首次带数据渲染完成后，前端向 `POST /protoclaw/startup-report` 上报一次（与其他 POST 接口走同一套访问保护）。服务仅接收 TCP 对端为回环地址的样本，首次仍写 `workbench-interactive` 到桌面启动日志；每页的分段另写数据根 `logs/workbench-startup.jsonl`，因此复用同一服务的新窗口或页面刷新也能采样，单纯从托盘唤回原页面不会产生新样本。`timeOriginMs` 是页面的 Unix 时间原点，`authReadyMs`、`startupBeginMs`、`snapshotReadyMs`、`interactiveMs` 分别是认证放行、启动编排开始、首批数据就绪和可用上报的相对毫秒数；`loadMs` 在页面 load 已完成时才有值，首批快照未取得时则无 `snapshotReadyMs`。`receivedAtUnixMs` 是服务收到上报的时间。日志不含请求内容，按 1 MiB 轮转；上报失败静默，不影响启动。
- **单实例**：重复运行桌面 exe 不产生第二实例。新进程不进入启动流程（不探测服务、不 spawn supervisor），把激活转交给已运行实例后退出；已运行实例将主窗口带回前台（托盘隐藏状态同样恢复）。首实例主窗口随启动流程创建，建窗前至多等待 150 毫秒的首次探测结论，不等待服务就绪；仅建窗请求尚未被事件循环处理的极短间隙内激活被忽略。第二实例携带右键菜单唤起参数（`--claw-open=<dir>` / `--claw-new-chat=<dir>`，[desktop-installer/src/integrate.rs](../../desktop-installer/src/integrate.rs) 在安装时写入注册表的资源管理器菜单）时，激活同时把请求经 webview eval 转发给前端的统一消费入口（`public/src/modules/desktop-open.js`；主窗口仍在启动页或工作台页面尚未加载出该入口时，该次请求被忽略）；冷启动路径则由首实例把参数拼进窗口 URL query，两条路径在前端汇合。
- **WebView 权限**：桌面壳对本壳托管的 Claw 服务源（`127.0.0.1:PORT`）自动授予全部 WebView 权限（通知、麦克风、剪贴板等），不弹权限询问——前端 `Notification.requestPermission()`（首次发送时请求）直接得到 granted，会话完成通知在桌面端与浏览器端行为一致。窗口内导航到其他来源时回落 WebView2 默认行为；已保存的授权/拒绝偏好（WebView2 profile 内）优先于该处理器。
- **本地文件选择**：页面选本地文件（插件包 tgz 导入等）经 `pick_local_file` / `read_local_file` 两个自定义命令由壳进程弹原生系统文件对话框，再以一次性 token（10 分钟过期、读取后作废）把文件内容交给页面（[desktop/src/local_file_picker.rs](../../desktop/src/local_file_picker.rs)、[public/src/modules/file-picker.js](../../public/src/modules/file-picker.js)）。原因是 WebView2 自带的 `<input type=file>` 选择器在部分 Windows 机器上打不开（宿主以管理员身份运行、Administrator Protection 等），且失败时没有任何报错。页面拿不到文件路径，只能凭 token 读取用户刚在对话框中选中的单个文件（上限 512 MB，与插件包上限一致）；旧版桌面壳没有这两个命令时前端回落页面 `<input type=file>`，浏览器同样走该回落路径（input 先挂进 document 再 `showPicker()`，不可用时 `click()`）。
- **关窗与恢复**：主窗口关闭请求先弹确认弹窗（壳内嵌 close-dialog 页面承载，不依赖服务就绪）：“最小化到系统托盘”隐藏窗口，supervisor 和服务继续运行；“退出程序”走下述退出路径；Esc / Alt+F4 取消。弹窗已开时重复关闭请求复用置前，创建失败回退为直接隐藏窗口。托盘左键或“打开工作台”恢复原窗口与会话。
- **退出**：设置里的“退出程序”请求 server 自主有序关闭；托盘“退出程序”由宿主发同样请求。即使当前桌面壳没有自己启动的 supervisor，用户明确选择退出时也可向已确认 ready 的本机 Claw 服务发送该请求。server 退出后桌面壳随之退出。等待超时后只对自己创建的 supervisor 子树执行最终清理；连接到已有服务时不会按 PID 或进程树强杀它。健康探测、端口冲突和父进程状态不会触发关停。
- **异常宿主退出**：不根据 ppid 消失自动关停或收割服务。若桌面主进程被强制结束，server 可能继续运行；用户可通过正常的 UI 退出流程关闭它。

- **异常宿主退出**：不根据 ppid 消失自动关停或收割服务。若桌面主进程被强制结束，server 可能继续运行；用户可通过正常的 UI 退出流程关闭它。
- **`.env` 配置文件**：桌面壳进程启动最早期（任何 Tauri 初始化与线程创建之前）以及源码运行的 `scripts/run-supervised.js` supervisor 启动时，均加载同一份 `.env`；值只注入到后续 server 子进程环境，**真实环境变量优先，`.env` 永不覆盖**。查找顺序：`CLAW_ENV_FILE` 指定的路径 → Claw 数据根（`AGENTDEV_DATA_DIR` 或默认 `~/.agentdev/AgentDevClaw`）下的 `.env`，取第一个存在者，找不到则跳过。桌面路径在 Rust 宿主加载，源码 `npm start` 路径在 supervisor 用共享 `scripts/env-file.js` 加载；`npm run dev` 直接启动 server 时仍由调用方环境提供变量。语法：每行 `KEY=VALUE`，支持 `export ` 前缀与成对引号包裹的值，`#` 仅支持整行注释（不支持行内注释，`#` 属于值的一部分），key 限定 `[A-Za-z0-9_]`，非法行忽略。`.env` 内写 `AGENTDEV_DATA_DIR` 只会传给子进程，不改变 `.env` 自身的查找位置（定位发生在注入之前）；改动 `.env` 后必须完全退出旧实例再启动——单实例插件会把再次启动转交给已运行实例，配置不会重读。

发布形态从安装目录 `app/` 加载服务资源，优先使用随包 Node；开发形态从仓库加载，Node 缺失时取 PATH。首屏静态资源默认按打包形态提供（`server/shared/frontend-bundle.js`）：工作台 HTML 引用的 ESM 模块图、自写样式、基础 classic 脚本与 vendor 合并为少量文件，插件与面板的动态入口单独输出并共享主包模块实例。桌面发布包在组装时预生成打包产物（`public/__claw_bundle/`、`index.bundle.html`），收到首个页面请求时直接读取，不扫描前端模块，运行期也不需要 esbuild；源码版在首个 HTML 请求时内存构建，源文件大小或修改时间变化后重建，并在服务就绪后预热。`CLAW_FRONTEND_BUNDLE=0` 关闭打包，回落到原路径：桌面发布包读取组装时生成的带 `modulepreload` 工作台 HTML，源码版按实时导入关系生成预加载提示；`CLAW_MODULEPRELOAD=0` 关闭该路径，均不可用时返回原始页面。端口沿用 `PORT`/`AGENTDEV_VIEWER_PORT`（默认 14200/2026）；动态端口分配尚未实现，见“边界与非目标”。

Windows x64 自解压安装器内嵌一个带校验和的 Zstandard 帧，帧内是 PAX tar；尾部记录压缩长度（小端 u64）与格式标记 `ACLAWZST`。构建端用系统 bsdtar 生成 tar、用 Node 24 压缩；安装端在清理旧版资产前流式校验，再流式解包，无需联网或调用系统 tar。主程序仍在安装目录根，服务资源仍落 `app/`。旧 ZIP 安装器自带其解码器，新版覆盖升级不读取旧安装包。

### 同端口 HTTPS（默认关闭）

`CLAW_HTTPS_ENABLED=1` 时，服务不再用 `app.listen(PORT)`，而由外层 `net.Server` 接管同一个 `PORT`，读到连接的第一个字节后分流：`0x16`（TLS 记录层握手）交给 `https.Server`，其余交给 `http.Server`（[ADR-0068](../adr/0068-same-port-http-https-listener.md)、[server/boot/https-listener.js](../../server/boot/https-listener.js)）。两端共用同一个 Express 应用、同一份数据与同一套鉴权。

两个内部 server 在应用端口就绪之前先 `listen` 到**内部 IPC 地址**（POSIX：0700 私有目录里的 UDS；Windows：命名管道）：Node 的 `headersTimeout` / `requestTimeout` 依赖 server 自身的连接检查，而这项检查只在它自己 `listen()` 之后启动，私有就位能让共享端口保持与 `app.listen()` 相同的超时语义。这些 IPC 端点**不是业务入口**：内部 server 只把有网络对端（`socket.remoteAddress` 存在）的连接交给应用，直连 IPC 的连接在 `connection` 阶段、进入 HTTP 解析器之前即断开，因此拿不到路由、鉴权、静态资源或 WS 升级。拒绝放在 `connection` 阶段还有一个停机上的理由：连上却一个字节都不发的连接自己不会结束，若只在 `request` / `upgrade` 阶段拒绝，`server.close()` 会无界等待；内部 server 把这批原始连接记进端点集合，停机与绑定回滚时一并断开。应用端口只由外层 `net.Server` 占用。部分绑定失败会回滚已绑定的端点并删除自建目录，不留半个监听。

- **关闭（默认）**：仍走原生 HTTP 监听，健康契约、桌面探测、停机路径与改动前一致；不读证书、不创建 `tls/` 目录。
- **开启**：证书配置在端口预检之后、任何资源就位之前解析（[server/boot/https-config.js](../../server/boot/https-config.js)）。开关取值不可识别、证书缺失/不匹配/已过期都让启动明确失败，不会「跳过 HTTPS 继续跑明文」。证书来自 `CLAW_HTTPS_CERT_FILE`/`CLAW_HTTPS_KEY_FILE`（成对），否则使用数据根 `tls/` 下按需生成的自签名证书（只生成一次，长期复用）。
- **能力边界**：TLS 只协商 HTTP/1.1（ALPN）；不创建 HTTP/2 server，明文 h2c 前导由原生解析器以 400 拒绝——**拒绝的是请求，不建立 h2 会话**。分流前阶段有 30s 空闲上限（连接建立后不发首字节即断开）。不自动跳转、不发 HSTS、无明文降级。
- **就绪判据不变**：仍是「监听器触发 `listening`」，`/protoclaw/health` 的 `appPort` 仍是 `PORT`（两种协议同一个端口），响应形状不变。桌面探测（`X-Claw-Desktop-Probe: 1` + 回环 + `Host` 为 `127.0.0.1:<端口>`）对明文与 TLS 连接分别成立。
- **会话边界**：HTTPS 入口（直连 TLS 或反向代理终止 TLS，按浏览器侧协议判定）签发独立的 `__Host-claw_session`（Secure），HTTP 入口沿用 `claw_session`，两边登录态互不覆盖；远程连接器同时接受两种名字。

`npm run pack:desktop` 在发布树内合并 `server.js` 及可静态解析的依赖，预构建首屏静态资源，再用随包 Node 验证服务就绪、首屏响应（打包 HTML 与全部打包产物）和有序退出。框架包、网络代理依赖、Docker 和可选原生依赖保留为独立模块；动态发现的 Agent 与插件仍按原路径加载。合包与首屏预构建只作用于桌面发布树，源码启动仍直接加载仓库里的 `server.js`。

同一打包流程还会裁剪发布树：导出时排除 `docs/`、`specs/`、`desktop-installer/` 等不参与运行的目录；`node_modules` 移除运行期不用的可选包（`highlight.js`、`cpu-features`）与原生扩展编译残留，并把前端 vendor 包收敛到页面实际引用的文件（`@highlightjs/cdn-assets`、`katex`）。这些裁剪同样只作用于桌面发布树，裁剪后的树经随包 Node 的隔离端口冒烟验证。

## 状态

| 状态 | 含义 |
|---|---|
| `starting` | ViewerWorker 已开始启动或服务正在执行启动初始化，但 HTTP listener 尚未确认可用 |
| `ready` | ViewerWorker 已启动、启动初始化已完成，HTTP listener 已触发 `listening` |
| `stopping` | 已接受关闭请求，停止接收新请求并清理托管资源 |
| `stopped` | 关闭清理已结束 |
| `failed` | 启动流程失败，尚未进入有序关闭 |

`GET /protoclaw/health` 是只读服务级探测：`ready` 时返回 HTTP 200 与 `{ ok: true, state: "ready", pid, appPort, viewerPort }`；其他状态返回 HTTP 503 与 `{ ok: false, state, pid, appPort, viewerPort }`。`pid` 仅用于诊断，不授予调用方关停或终止该进程的能力。访问保护开启时，普通请求仍要求认证（内部 bearer token 或登录会话）。例外仅限带 `X-Claw-Desktop-Probe: 1` 的 `GET`，且 TCP 对端是 `127.0.0.1`（含 IPv4 映射形式）、`Host` 为 `127.0.0.1:<监听端口>`、无转发标头；响应不缓存。标记只选择就绪探测，不证明客户端或服务身份，也不为其他接口免除认证。该端点只表示 Claw 服务和 ViewerWorker 的启动屏障已越过，不表示任何特定 Agent 或模型提供方已就绪。

## 启动顺序

0. 只读检查应用端口：端口空闲则继续；端口占用则报冲突并结束本次启动，不调用占用进程的控制接口。随后解析同端口 HTTPS 配置与证书（默认关闭时直接跳过，不产生副作用）：显式开启却配置有误即启动失败。
1. 启动 ViewerWorker；失败则启动失败，不对外宣布 ready。
2. 初始化配置，并收敛未完成的归档和会话接续事务。启动计时把这一步拆成 `archive-reconciliation`（归档对账）与 `legacy-input-import`（旧输入接管）两段，合并段 `startup-archive-and-legacy-input` 仍记整段耗时，可与历史日志直接对比。会话接续收敛在监听前只读线程索引摘要显示“交接未终结”的线程记录（状态为交接中或交接失败，或摘要带交接起点、阶段），健康线程不读记录文件；索引可能旧于记录，所以服务就绪 5 秒后再在后台全量收敛一次，不阻塞就绪，耗时记为 `background-succession-convergence`。旧输入接管是对 `viewer-queued-inputs/queued-inputs` 的只读导入，当前运行时不再写入该目录：一次完整导入后把目录内容指纹写入同级的 `legacy-import-stamp.json`，指纹未变则跳过；内容变化、上次导入中断或标记损坏都会重新完整导入。启动不扫描空白会话，也不扫描看板来续跑中断的普通对话。空白会话仍可手动删除；持久 Coder 工单按自身账本调度。
3. 启动 HTTP listener 并等待 `listening` 事件；端口绑定错误视为启动失败。
4. 将服务状态置为 `ready`，再启动远程连接器、启动调度及搜索索引预热计时。搜索预热在就绪 10 秒后开始；后台全量接续收敛的计时也在此时启动（见第 2 步）；主动搜索按需更新索引，不等待预热。

服务进程启动输出和健康 API 都以 HTTP listener 确认成功作为 ready 屏障。Agent 的 ready 仍由各 runtime 的状态与 Viewer 注册事实独立判定。

## 关闭顺序

HTTP `POST /protoclaw/shutdown` 返回 `{ ok: true }` 后请求有序关闭；SIGINT/SIGTERM 走同一清理流程。清理只执行一次，后续关闭触发复用同一结果。清理只处理 server 自己管理的资源；外部 supervisor 不收割服务进程树：

1. 停止远程 Claw connector、连接健康轮询和隧道管理。
2. 关闭 SSE 长连接并停止接收新的 HTTP 请求。
3. 向仍存活的 Agent/assembly 子进程发送 SIGTERM；等待最多 `PROCESS_EXIT_WAIT_MS`，仍未退出时再向该 runtime 子进程发送 SIGKILL。这是用户明确关闭服务后的定向清理，不按健康探测或端口冲突触发。
4. 等待 HTTP server 关闭：keep-alive 空闲连接主动收口（`closeIdleConnections`）；在途请求有 `HTTP_CLOSE_GRACE_MS`（2s）收尾窗口，超时后 `closeAllConnections` 强断。步骤 3 先于本步骤执行——runtime 的轮询/桥接连接是活跃长连接，若 close 先行会死等这些连接自然断开，而断开又依赖 runtime 被关闭，形成循环等待（实测复现过：`POST /protoclaw/shutdown` 后主端口停听但进程不死）。启用同端口 HTTPS 时，外层 `net.Server` 没有 `closeIdleConnections` / `closeAllConnections`；两个内部原生 server 有，但这两个方法**不覆盖已升级的 WebSocket**（升级后连接已移交给调用方）。因此收尾分三步：两个内部 server 先 `closeIdleConnections()`、在宽限期后 `closeAllConnections()` 收口 HTTP 请求；外层再对**自己记账的每条 socket**（含未完成 TLS 握手、挂起请求、SSE、已升级 WS）统一 `destroy()`；最后 `close()` 两个内部 IPC 端点并删除本进程自建的私有目录。只断自己监听器上的连接，端口随即可以重新监听。
5. 停止 ViewerWorker。
6. 清理结束后退出服务进程。

子进程按进程对象去重，以支持共享 runtime；关闭期间标记对应 runtime 为 stopped。若清理发生错误，服务以非零退出码结束。

## 边界与非目标

- 健康端点是服务进程健康探测，不是 readiness probe 的替代物；Agent runtime 仍用现有 runtime 状态接口确认。探测结果只用于观察与诊断。
- HTTP 服务关闭等待当前连接结束；SSE 会先主动关闭，keep-alive 空闲连接会主动收口（`closeIdleConnections`），其余长请求可能拖慢关闭。超时由调用方记录，不转化为进程终止授权。
- **双服务实例并存不支持**：ViewerWorker 的 UDS 命名管道（`\\.\pipe\agentdev-viewer`，`AGENTDEV_UDS_PATH` 可覆盖）与端口一样是全局单例地址，第二个服务实例会启动失败。桌面启动会先探测 ready 服务并复用其前台入口，桌面壳自身经单实例插件只保留一个实例（重复运行只激活已有窗口，见上文）；这不代表第二个服务实例。测试或并存需求须同时覆盖 `PORT`、`AGENTDEV_VIEWER_PORT`、`AGENTDEV_UDS_PATH`、`AGENTDEV_DATA_DIR`。
- 该契约没有承诺保存正在执行的模型调用结果，也不承诺跨崩溃的 graceful shutdown。
- 当前端口配置与绑定行为保持既有约定；桌面版若需要动态端口、专用 loopback 绑定或 IPC 地址分配，应在独立改动中明确设计和测试，不可假设本契约已覆盖。
