/**
 * https-listener.js — 同一 TCP 端口同时接受明文 HTTP 与 TLS 的监听器。
 *
 * 实现只组合 Node 公开 API，不读取 Node 的私有字段，也不伪造 `listening` 事件：
 *
 * 1. **分流**：外层 `net.Server` 监听应用端口，读到连接的第一个字节后判断——
 *    `0x16` 是 TLS 记录层握手首字节，交给 `https.Server`；其余交给 `http.Server`。
 *    这是协议识别的最小充分判据（TLS 客户端的第一个字节必然是记录类型），不需要
 *    解析 HTTP 请求行。
 * 2. **内建连接检查**：`headersTimeout` / `requestTimeout` 的检查由 Server 自身
 *    的连接检查驱动，只在 `http.Server` 自己 `listen()` 之后启动；不监听的话这两项
 *    超时语义会退化（`keepAliveTimeout` 是另一套定时器，不依赖这个前提）。因此两个
 *    内部 server 各自 `listen` 到一个 IPC 地址（POSIX：权限受限私有目录里的 UDS；
 *    Windows：命名管道），让连接检查正常运转。
 * 3. **内部地址不是业务入口**：这些 IPC 端点只为初始化连接检查而存在，**不承接
 *    任何应用请求**。判定只用公开属性 `socket.remoteAddress`——经外层端口进来的
 *    连接必然有网络对端；直连 IPC 的连接没有对端（`remoteAddress` 为 `undefined`）。
 *    内部 server 在 **`connection` 阶段**就拒绝这类连接（不等 request/upgrade），
 *    并把它记进本端点的集合，保证停机与绑定回滚时能被有界收掉；`request` /
 *    `upgrade` 仍保留同一判据作为纵深防御。因此 IPC 拿不到路由、鉴权、静态资源或
 *    WS 升级。边界不是「名字够随机」：Windows 命名管道对同机用户可见，POSIX 的
 *    `/tmp` 是共享可写目录，0700 目录只是纵深防御，真正的判据是来源检查。
 * 4. **有界停机**：内部 server 是原生 `http.Server`，自带 `closeIdleConnections`
 *    / `closeAllConnections`。有两点要留意：
 *    - `closeAllConnections()` **不关闭已升级的 WebSocket**（升级后连接移交给
 *      调用方，不再计入 HTTP 连接集合），所以外层另记账自己接下的每条 socket，
 *      收尾时显式断开——覆盖未完成 TLS 握手、挂起请求与已升级连接。
 *    - `server.close()` 会等现存连接全部结束，而 IPC 上「连上但不发字节」的连接
 *      自己不会结束；这类连接在 connection 阶段就被记账并断开，停机与回滚不会
 *      被它拖住。
 *    端口随即可以重新监听。
 * 5. **不引入 HTTP/2**：TLS 侧只声明来自配置的 ALPN（生产为 `http/1.1`）；明文侧
 *    不创建 HTTP/2 server，h2c 前导由原生 HTTP/1 解析器以 400 拒绝，服务器不会
 *    建立 h2 会话。
 *
 * 分流前阶段（还没拿到第一个字节）有独立的空闲上限，避免半开连接长期占住槽位。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** TLS 记录层握手首字节：SSLv3 及以后所有 TLS 版本的 ClientHello 都以它开头。 */
const TLS_HANDSHAKE_CONTENT_TYPE = 0x16;

/** 分流前阶段的空闲上限：连接建立后迟迟不发送任何字节就断开。 */
const PRE_CLASSIFY_IDLE_MS = 30_000;

/**
 * 内部 server 的监听地址。
 *
 * POSIX：`mkdtemp` 建出 0700 私有目录，socket 文件放进去；目录随停机删除。
 * Windows：命名管道（没有可用的 file mode）。随机名字不构成访问控制，实际边界
 * 由 `isRoutedConnection` 的来源判定承担。
 */
function createIpcEndpoint(suffix) {
  const tag = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${suffix}`;
  if (process.platform === 'win32') {
    return { address: `\\\\.\\pipe\\claw-https-listener-${tag}`, dir: null };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claw-https-listener-'));
  fs.chmodSync(dir, 0o700);
  return { address: path.join(dir, 'listener.sock'), dir };
}

/** 内部监听是否来自外层分流：网络连接必有对端，直连 IPC 的没有。 */
function isRoutedConnection(socket) {
  return socket?.remoteAddress !== undefined;
}

function listenOn(server, address) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(address, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

/**
 * 关掉一个 IPC 端点。
 *
 * `server.close()` 会等到现存连接全部结束——直连 IPC 但一个字节都没发的连接
 * 也在其中，它自己不会结束。因此这里先断掉本端点上记账的连接再 close，
 * 并把 close 的完成绑定到「监听句柄已释放」，不让一条空闲连接拖住停机。
 */
function closeServer(server, sockets) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    server.close(() => resolve());
  });
}

/** 关掉一个 IPC 端点：先断掉其上的连接、关监听，再删本进程自己建的目录。 */
async function disposeEndpoint(server, endpoint, sockets) {
  await closeServer(server, sockets);
  if (!endpoint?.dir) return;
  try {
    fs.rmSync(endpoint.dir, { recursive: true, force: true });
  } catch {
    // 目录已被清理或权限不足：残留内部地址不影响功能，也不该让停机失败。
  }
}

function rejectInternal(socket) {
  // 尚未进入 HTTP 解析器：直接断开，不返回任何应用数据。
  socket.destroy();
}

/**
 * 创建同端口监听器（未 listen）。两个内部 server 先在 IPC 地址上就位（激活 Node
 * 内建连接检查），再由外层 `net.Server` 占据应用端口。
 *
 * 调用方把它当普通 `http.Server` 用：`listen` / `once('listening')` /
 * `once('upgrade')` / `close`。业务请求只经外层端口进入。
 *
 * `tlsOptions` 是 TLS 参数的唯一权威（证书、私钥、ALPN、minVersion 等都从它来），
 * `httpOptions` 只承载 `http.Server` 的通用选项（各类超时等）。
 */
export function createHttpsListener({
  app,
  tlsOptions,
  httpOptions = {},
  preClassifyIdleMs = PRE_CLASSIFY_IDLE_MS,
}) {
  if (typeof app !== 'function') throw new TypeError('createHttpsListener 需要 Express 应用实例');
  if (!tlsOptions?.cert || !tlsOptions?.key) throw new TypeError('createHttpsListener 需要证书与私钥');

  const httpServer = http.createServer(httpOptions);
  const httpsServer = https.createServer({ ...httpOptions, ...tlsOptions });

  // 每个内部 server 各自记账「直连 IPC 端点」的原始连接：这些连接在 connection
  // 阶段就被拒绝，不再等 request/upgrade；但断开前先登记，保证停机与绑定回滚时
  // 无论它们是否已收齐请求都能被有界收掉。
  const internalSockets = new Map([[httpServer, new Set()], [httpsServer, new Set()]]);

  for (const innerServer of [httpServer, httpsServer]) {
    innerServer.on('connection', (socket) => {
      if (isRoutedConnection(socket)) return;
      const tracked = internalSockets.get(innerServer);
      tracked.add(socket);
      socket.once('close', () => tracked.delete(socket));
      rejectInternal(socket);
    });
    innerServer.on('request', (req, res) => {
      // connection 阶段已拒绝；这里保留防御，覆盖任何绕过该阶段的情形。
      if (!isRoutedConnection(req.socket)) {
        rejectInternal(req.socket);
        return;
      }
      app(req, res);
    });
    // 已升级的连接交给订阅了外层监听器的调用方（语音 WS 代理）；没有订阅者或
    // 来自内部 IPC 端点的一律断开，避免连接悬挂。
    innerServer.on('upgrade', (req, socket, head) => {
      if (!isRoutedConnection(socket) || outer.listenerCount('upgrade') === 0) {
        rejectInternal(socket);
        return;
      }
      outer.emit('upgrade', req, socket, head);
    });
  }

  // 外层接下的每条连接都登记，收尾时只断自己的。
  const sockets = new Set();
  const forget = (socket) => sockets.delete(socket);

  const route = (socket) => {
    socket.once('close', () => forget(socket));
    socket.once('error', () => {});

    const onIdle = () => socket.destroy();
    socket.setTimeout(preClassifyIdleMs, onIdle);

    const dispatch = () => {
      const data = socket.read();
      if (data === null) {
        // 还没收到任何字节：继续等，但受上面的空闲上限约束。
        socket.once('readable', dispatch);
        return;
      }
      socket.removeListener('timeout', onIdle);
      socket.setTimeout(0);
      socket.unshift(data);
      const target = data[0] === TLS_HANDSHAKE_CONTENT_TYPE ? httpsServer : httpServer;
      target.emit('connection', socket);
    };
    dispatch();
  };

  const outer = net.createServer((socket) => {
    sockets.add(socket);
    route(socket);
  });

  const endpoints = [];

  return {
    server: outer,
    httpServer,
    httpsServer,
    closeIdleConnections: () => {
      httpServer.closeIdleConnections?.();
      httpsServer.closeIdleConnections?.();
    },
    closeAllConnections: () => {
      httpServer.closeAllConnections?.();
      httpsServer.closeAllConnections?.();
      // 原生 closeAllConnections 不管已升级的 WS：外层记账的连接才是完整集合。
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
    /**
     * 在应用端口 listen 之前绑定内部 IPC，激活 Node 内建连接检查。
     * 任一端点绑定失败都会回滚已绑定的部分，不留下半个监听或残留目录。
     */
    async bindPrivateListeners() {
      const bound = [];
      try {
        for (const [server, suffix] of [[httpServer, 'plain'], [httpsServer, 'tls']]) {
          const endpoint = createIpcEndpoint(suffix);
          bound.push({ server, endpoint });
          await listenOn(server, endpoint.address);
        }
      } catch (error) {
        await Promise.all(bound.map(({ server, endpoint }) => (
          disposeEndpoint(server, endpoint, internalSockets.get(server))
        )));
        throw error;
      }
      endpoints.push(...bound.map(({ endpoint }) => endpoint));
    },
    /** 内部 IPC 监听在应用端口关闭后一并收尾，并删掉自己建的目录。 */
    async closePrivateListeners() {
      await Promise.all([
        disposeEndpoint(httpServer, endpoints[0], internalSockets.get(httpServer)),
        disposeEndpoint(httpsServer, endpoints[1], internalSockets.get(httpsServer)),
      ]);
      endpoints.length = 0;
    },
  };
}

/**
 * 有界关闭应用监听器：与既有 HTTP 停机语义一致——先收空闲 keep-alive，`close()`
 * 不再等待这些连接；在途请求给 `graceMs` 收尾窗口，超时后断掉剩余连接。
 */
export async function closeAppListener(server, { graceMs, controls = null } = {}) {
  if (!server?.listening) return;
  const closeIdle = controls
    ? () => controls.closeIdleConnections()
    : () => server.closeIdleConnections?.();
  const closeAll = controls
    ? () => controls.closeAllConnections()
    : () => server.closeAllConnections?.();

  closeIdle();
  await new Promise((resolve) => {
    const forceTimer = setTimeout(closeAll, graceMs);
    server.close(() => {
      clearTimeout(forceTimer);
      resolve();
    });
  });
}
