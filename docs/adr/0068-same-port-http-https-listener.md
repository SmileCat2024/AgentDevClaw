# ADR 0068：同端口 HTTP/HTTPS 并存监听

日期：2026-12-09

状态：Accepted

## 背景

Claw 的 Web 入口只有明文 HTTP（默认 14200）。浏览器只在安全上下文（HTTPS 或本机 `localhost`）里提供 `navigator.mediaDevices`，因此**远程访问时语音输入不可用**；这之前的建议是「用 SSH 转发打开本机 localhost」或「自建 HTTPS 反向代理」。

远程使用的主要动机是「从别的设备访问同一台 Claw」（手机、平板、另一台电脑）。真实需求分两类：

- 只对外开放一个端口（防火墙、内网穿透、容器只映射一个端口）。
- 必须沿用现有端口号（`http://…:14200` 与 `https://…:14200` 都要能用）。

早期方案是「再加一个 HTTPS 专用端口」，被用户否决：多一个端口意味着部署方要同时记住/放行两个端口，且「哪个地址是安全的」变成一个需要解释的知识点。**同端口并存**才是这个产品要的形态：开一个开关，原来的地址既能被 HTTP 访问，也能被 HTTPS 访问。

同一轮调研里还确认了两件会改变实现的事：

1. 协议识别不该手写。HTTP Toolkit 的 MIT 包 `@httptoolkit/httpolyglot` 曾在 Node 24.19.0 上验证 HTTP / HTTPS / `ws` / `wss` 四种协议同端口可用（最终未采用，原因见决策 2）。
2. **Cookie 不按端口隔离**。Chromium 实测：同一主机上 `https://host:14200` 登录后，`http://host:14200` 会被同名 Secure Cookie 影响而登不上——浏览器按 `host` 而非 `host:port` 存放 Cookie，两个入口即使用同一端口也是两个不同的来源（scheme 不同）。

## 决策

### 1. 默认关闭，显式启用，共用现有端口

- 开关是环境变量 `CLAW_HTTPS_ENABLED`（经既有 `.env` / 进程环境注入，与 `PORT` 同一通道）。**不新增** `CLAW_HTTPS_PORT` / `--https-port`。
- 未设置、空值或 `0/false/no/off` → 关闭。关闭状态下监听器仍是原来的 `app.listen(PORT)`：监听器类型、健康契约、桌面探测、停机路径一律不变，也不读证书、不建 `tls/` 目录。
- `1/true/yes/on` → 开启。此时 `http://主机:PORT` 与 `https://主机:PORT` 同时有效，`PORT` 仍默认 14200、自定义端口同理。
- **其他任何非空值明确失败**并说明如何取值。拼错的开关不能被当成「没要求加密」——那会让用户以为流量加密了，实际仍是明文。
- 无自动跳转、无 HSTS、无明文降级 fallback。明文入口就继续是明文入口，HTTPS 入口就是 HTTPS。

### 2. 协议分流用 Node 公开 API 组合，HTTP/2 明确不引入

开启后由一个 `net` 监听器接管 `PORT`，读到连接的第一个字节后分流：`0x16`（TLS 记录层握手）交给 `https.Server`，其余交给 `http.Server`。两端共用**同一个 Express 应用、同一份数据、同一套路由与鉴权**。

**为什么不用 `@httptoolkit/httpolyglot`**：原型阶段曾以它验证四种协议同端口可行，但集成后发现一个会让生产语义回归的硬约束——**Node 24 的 `headersTimeout` / `requestTimeout` 依赖 Server 自身的连接检查才能生效，而这项检查只在 `http.Server` 自己 `listen()` 之后启动**（`connectionsCheckingInterval` 只是该检查的轮询间隔，不是检查本身）。httpolyglot 的内部 HTTP Server 从不 `listen`（连接由外层手动 `emit('connection')` 喂入），因此共享端口上这些超时全部失效：实测半截请求头在基线 326ms 断开，经 httpolyglot 则 2.2s 仍不断。这个问题无法用它的公开 API 修复（内部 server 私有），也就无法在不读私有字段的前提下保住原有 HTTP 语义。

替代实现只组合公开 API：两个内部 server 各自 `listen` 到一个**内部 IPC 地址**（POSIX：`mkdtemp` 出的 0700 私有目录里的 UDS；Windows：命名管道），应用端口只由外层 `net.Server` 占用。内部 server 不从网络可达，但连接检查正常运转，超时语义与普通 `app.listen()` 一致（`test/https-listener.test.js` 用短配置固定住：408 在 ~300ms、requestTimeout 在 ~700ms、分流前空闲在 ~400ms）。

**内部 IPC 不是业务入口**：这两个端点只为初始化连接检查而存在，必须拒绝一切应用流量，否则它们就是绕开外层分流的旁路。判定只用公开属性 `socket.remoteAddress`——经外层端口进来的连接必然有网络对端，直连 IPC 的连接没有对端（`remoteAddress` 为 `undefined`）。拒绝发生在 **`connection` 阶段**：没有对端的连接在进入 HTTP 解析器之前就被断开，因此 IPC 既拿不到路由、鉴权、静态资源或 WS 升级，也不会因为「连上但不发请求」而拖住停机——这类连接自己不会结束，若只在 `request` / `upgrade` 阶段拒绝，它就永远不在任何超时或连接集合的照看之下，`server.close()` 会无界等待。内部 server 在断开前把它记进本端点的集合，由停机与绑定回滚统一收掉；`request` / `upgrade` 仍保留同一判据作为纵深防御。测试断言直连两个端点都返回 0 字节（`test/https-listener.test.js` 的「never serves application traffic on the internal IPC endpoints」），并断言停机与第二个端点绑定失败时，在途的空闲 IPC 连接都由服务端关闭而不是靠客户端等待超时。

边界不建立在「名字够随机」上：Windows 命名管道对同机其他用户可见，POSIX 的 `/tmp` 是共享可写目录。0700 私有目录与随机名字只是纵深防御，真正的边界是上面的来源判定。若将来需要更强的隔离，正确的做法是让内部地址连本机其他账户也连不上，而不是只增长随机串。

- **不引入 HTTP/2**：不创建 `http2` server，明文 h2c 前导是非法 HTTP/1 请求行，由 Node 原生解析器以 **400** 拒绝。**拒绝的是请求而不是连接**：服务器不会与客户端建立 h2 会话，也不会出现额外的可达协议层。TLS 侧 ALPN 只声明 `http/1.1`，浏览器提议 `h2` 也会协商到 1.1。
- **分流前有界**：连接建立后迟迟不发送第一个字节时，`PRE_CLASSIFY_IDLE_MS`（30s）后断开，半开连接不会长期占用槽位。
- 语音 WebSocket 仍走既有 `/protoclaw/speech_stream` 代理；`ws://` 与 `wss://` 分别落在明文/TLS 连接上。

### 3. 证书：显式文件优先，否则在数据根按需生成并长期复用

- `CLAW_HTTPS_CERT_FILE` + `CLAW_HTTPS_KEY_FILE` 必须**成对**给出；缺一个即失败。
- 都未给出时，在数据根 `tls/claw-self-signed.{crt,key}` 生成自签名证书（`selfsigned` 5.5.0，纯 JS，基于 Node 内置 webcrypto，**不要求系统 openssl**）。证书覆盖 `localhost`、本机主机名与各网卡当前地址（含 IPv4/IPv6），有效期 10 年；POSIX 上私钥 `0600`、目录 `0700`，Windows 不暴露 Unix 权限位，私钥的保护来自数据根继承的用户目录 ACL（实测 `chmod` 不生效，日志因此不宣称「仅本机可读」）。
- **只生成一次**：证书与私钥都在就原样复用，绝不静默换证——客户端为它建立的信任（包括手动点过「继续前往」的例外）应当保持稳定。只有两个文件都不存在时才生成；只存在一个时明确报错（说明证书被删了一半），并提示「补回文件，或同时删除两个文件以生成新证书（需重新信任）」。
- 有效性用 `tls.createSecureContext` 校验（同时抓住「不是证书」「不是私钥」「两者不匹配」），并检查有效期：已过期、尚未生效都明确失败；30 天内过期只告警。日志只出现路径与摘要，不写密钥。
- 失败一律**拒绝启动**，不跳过 HTTPS 继续跑明文：显式开启却静默降级，等于把「以为加密」的错误状态交付给用户。

### 4. 会话 Cookie 按浏览器侧协议分名，两套登录态互不覆盖

| 入口 | Cookie 名 | 属性 |
|---|---|---|
| HTTP 入口（浏览器到站点这一跳是明文） | `claw_session` | `HttpOnly; SameSite=Lax; Path=/` |
| HTTPS 入口（直连内置 TLS，或反向代理终止 TLS） | `__Host-claw_session` | `Secure; HttpOnly; SameSite=Lax; Path=/`（无 `Domain`） |

- 「哪个入口」按**浏览器到站点这一跳的协议**判定：`X-Forwarded-Proto` 的首个值为 `https` 即 HTTPS 入口、为 `http` 即明文入口；没有该转发头时按实际连接（直连 TLS / 明文）判定。两种代理形态都要照顾：代理终止 TLS 后明文连本进程（转发头是唯一协议信息），以及代理以 TLS 连本进程而浏览器仍是明文（连接是 TLS 但浏览器是 http，发 Secure Cookie 会被浏览器拒收）。Cookie 名与 `Secure` 属性共用这一个判定，不会出现名字与属性错位。
- 转发头由客户端自带，但这里只影响「用哪个 Cookie 名」，两个名字对应同一份会话表与同等权限，伪造转发头换不来任何额外访问能力。直连 TLS 的**同源判定**（第 5 节）仍只看实际连接事实。
- 两个名字各自独立：HTTP 入口不读 HTTPS 专用会话，HTTPS 入口也不读明文会话。两边的登录、退出、过期只作用于自己那份，共用服务端会话表也不会让对方掉线。
- 共用一个名字会出事：Cookie 的 `Secure` 是每个 Cookie 自身的属性，浏览器不允许明文来源用同名 Cookie 覆盖已存在的 Secure Cookie（同源判定按 scheme + host + port，Cookie 却只按 host 作用域）。同一主机同时有 HTTP 与 HTTPS 入口（含反向代理部署）时，先经 HTTPS 登录就会留下 Secure 的 `claw_session`，之后 HTTP 入口登录的 `Set-Cookie` 被浏览器丢弃，表现为反复 401、反复要求登录。
- 反向代理终止 TLS 的部署在这条修订（2026-12-18）前使用 `claw_session`，修订后改用 `__Host-claw_session`，升级后需在 HTTPS 入口重新登录一次。
- 远程连接器提取远程会话时两种名字都接受，原样回带即可。

### 5. 直连 HTTPS 的同源判定只看连接事实

`requestHasSameOrigin` 在直连 TLS 连接上不再采信 `X-Forwarded-Host`：来源必须是 `https`，站点主机取实际 `Host` 头。否则任何客户端补一个 `X-Forwarded-Host` 就能把自己的跨站来源声明成同源。

反向代理透传到这个端口的部署改用既有的 `AGENTDEV_TRUSTED_ORIGINS` 显式声明。明文入口的判定逻辑一字未改。

### 6. WebSocket 升级继承访问保护

upgrade 不经过 Express 中间件，鉴权在这一层补。范围按**是否启用同端口**区分：

- **同端口模式开启**（明文与 TLS 在同一 TCP 端口对远端同时可达）：两种入口都受保护。开启访问保护时，
  - 带 `Origin` 的浏览器请求：必须有有效身份（会话 Cookie 或 internal bearer）且通过同源校验；
  - 无 `Origin` 的调用方（CLI / 机器）：只认既有的 internal bearer token，**不接受**普通浏览器会话顶替；
  - 访问保护未开启时，带 `Origin` 的浏览器请求仍做同源校验（跨站页面拿不到转写通道），无 `Origin` 的机器调用不受影响。
- **未开启同端口**（历史形态）：明文入口 upgrade 不做鉴权，保持既有行为，本机桌面与既有反代部署的录音不因这次改动失效。这是**明确的兼容例外**，其边界一直由「本机可达 + 部署方放的代理」承担，本次没有扩大它。
- **直连内置 HTTPS 入口**（始终存在，只要启用同端口）：同上，始终受保护。

### 7. 停机：按连接归属做最小收尾，端口立即回收

外层 `net.Server` 只是一个 TCP acceptor，没有 `closeIdleConnections` / `closeAllConnections`；而两个内部 server 是原生 `http.Server`，自带这两个方法。收尾因此分两步：

- **应用端口**：外层 `close()` 不等连接自然断开；外层记账的每条 socket 在宽限期后统一 `destroy()`——这是唯一能覆盖**已升级 WebSocket** 与**未完成 TLS 握手**的手段，因为升级后的连接已移交给调用方、不再计入 HTTP 连接集合。
- **内部收尾**：先对两个内部 server 调 `closeIdleConnections()`（空闲 keep-alive 立即断开），在途 HTTP 请求给 `HTTP_CLOSE_GRACE_MS`（2s）窗口，超时再调 `closeAllConnections()`。注意这两个原生方法对**已升级的 WebSocket 无效**——那个缺口由上面的外层记账补上，不能指望 `closeAllConnections()`。
- **内部 IPC 一并关闭**：应用端口关闭后把内部 server 的 UDS / 命名管道也 `close()` 掉，并删除本进程自建的私有目录，不残留内部端点。
- 只断自己监听器上的连接；端口随即可以重新监听，绝不触碰占用端口的其他进程。

## 后果

- 一个开关换来「同一端口两种协议」，桌面壳、CLI、Agent 的本机 HTTP 地址、`/protoclaw/health` 的 `appPort` 与响应形状、数据根全部不变。远程 HTTPS 与本机 HTTP 共用一个应用、一份数据。
- **同端口对外开放后，远端既能用 HTTPS 也能用 HTTP 访问同一个端口。** 只放行一个 TCP 端口**不能**阻止其中的明文流量——协议是在连接建立后才分流的。**限制来源（VPN / 内网 / 可信设备）不等于只允许 HTTPS**：它只是把可以明文连接的人缩小到「受信任的人」，端口本身仍然同时接受两种协议。如果确实要求「只允许 HTTPS」，必须靠**能按协议区分的部署**（TLS 终止在反向代理，且只暴露代理的加密入口），并**让后端这个共享端口不对外直接可达**；不能在相反的方向上指望共享端口自己挡住明文。同时不能宣称「端口公开了所以安全」，自签名证书也不等于客户端信任。
- 自签名证书在手机上是否「点继续就能录音」**未在真机验证**；内置 HTTPS 解决的问题是「页面处于安全上下文」，不是「客户端信任这张证书」。正式部署建议使用受信证书（`CLAW_HTTPS_CERT_FILE` / `CLAW_HTTPS_KEY_FILE`）。
- 新增一个运行时依赖 `selfsigned` 5.5.0（按需 `import()`，只在未提供外部证书、且需要生成时才加载）；它进入桌面合包。TLS 分流不需要额外第三方库——用的是 Node 内建的 `http` / `https` / `net`。
- 明文 h2c 被请求级拒绝（原生 400，不建立 h2 会话）、TLS 只协商 HTTP/1.1：这是有意的能力边界，不是缺陷。

## 相关

- [服务生命周期契约](../protocols/service-lifecycle.md)（启动/停机顺序、`.env` 语义、健康契约）
- [ADR-0008 远程 Claw 连接架构](0008-remote-claw-connection-architecture.md)（远程连接器与远程会话凭据）
