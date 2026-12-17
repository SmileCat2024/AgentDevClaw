/**
 * 同端口 HTTP/HTTPS 监听器（server/boot/https-listener.js + server/boot/https-config.js）
 * 与相关接入面（server/auth.js 的会话 Cookie、server/routes/speech-stream.js 的升级鉴权）。
 *
 * 走生产接入代码：子进程里用真实 Express 应用、真实 auth 中间件与真实同端口监听器
 * 起服务，测试只做客户端。证书由生产代码按数据根生成，测试客户端把它作为受信
 * 根（`ca:`）并保持主机名校验，因此 TLS 校验是真的，不是关掉校验的冒烟。
 *
 * 覆盖：四种协议同端口、HTTP/2 明确拒绝且浏览器 ALPN 只协商 1.1、
 * 两边独立登录/退出、直连 HTTPS 的 CSRF 边界、语音 WS 在新入口继承访问保护、
 * 以及两种连接同时存活时的有界停机与端口立即重新监听。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import { spawn } from 'node:child_process';
import { describe, it, after } from 'node:test';
import { WebSocket } from 'ws';
import { buildIsolatedEnv } from '../scripts/isolated-claw-core.mjs';
import { stopChild, waitForChildMessage } from './helpers/test-child-process.js';

const PASSWORD = 'test-password-123';

/**
 * 超时契约夹具：用短配置起生产监听器，验证 Node 内建的 headersTimeout /
 * requestTimeout 在共享端口上照常生效，以及分流前阶段的有界等待。
 * 只改公开的 server 属性/构造选项（生产 `app.listen` 后能改的是同一组）。
 */
const TIMEOUT_CONTRACT_SOURCE = String.raw`
  const dataDir = process.argv[1];
  process.env.AGENTDEV_DATA_DIR = dataDir;
  delete process.env.AGENTDEV_TRUSTED_ORIGINS;

  const net = (await import('node:net')).default;
  const http = (await import('node:http')).default;
  const { resolveHttpsListenerConfig } = await import('./server/boot/https-config.js');
  const { createHttpsListener } = await import('./server/boot/https-listener.js');

  const configure = async () => {
    const config = await resolveHttpsListenerConfig({ env: { CLAW_HTTPS_ENABLED: '1' }, dataDir, logger: { log() {}, warn() {} } });
    const listener = createHttpsListener({
      app: (_req, res) => res.end('ok'),
      tlsOptions: config.tlsOptions,
      httpOptions: { headersTimeout: 300, requestTimeout: 700, keepAliveTimeout: 250, connectionsCheckingInterval: 40 },
      preClassifyIdleMs: 400,
    });
    await listener.bindPrivateListeners();
    await new Promise((resolve, reject) => {
      listener.server.once('error', reject);
      listener.server.listen(0, '127.0.0.1', resolve);
    });
    return listener;
  };

  const listener = await configure();
  const port = listener.server.address().port;

  // 正常请求
  const normalRequestStatus = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.end();
  });

  // headersTimeout：只发半截请求头
  const headers = await new Promise((resolve) => {
    const startedAt = Date.now();
    let saw408 = false;
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write('GET / HTTP/1.1\r\nHost: x\r\n'));
    const finish = () => resolve({ closedMs: Date.now() - startedAt, saw408 });
    socket.on('data', (chunk) => { if (String(chunk).includes('408')) saw408 = true; });
    socket.on('close', finish);
    socket.on('error', finish);
  });

  // requestTimeout：请求头完整但正文不发
  const request = await new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n');
    });
    const finish = () => resolve({ closedMs: Date.now() - startedAt });
    socket.on('data', () => {});
    socket.on('close', finish);
    socket.on('error', finish);
  });

  // 分流前：连通但不发任何字节
  const preClassify = await new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = () => resolve({ closedMs: Date.now() - startedAt });
    socket.on('close', finish);
    socket.on('error', finish);
  });

  process.send({
    type: 'contract',
    normalRequestStatus,
    headersTimeoutClosedMs: headers.closedMs,
    headersSawNative408: headers.saw408,
    requestTimeoutClosedMs: request.closedMs,
    preClassifyIdleClosedMs: preClassify.closedMs,
  });
  process.exit(0);
`;

const SERVER_CHILD_SOURCE = String.raw`
  const dataDir = process.argv[1];
  // 数据根隔离必须发生在任何 server 模块导入之前：server/auth.js 在模块顶层解析
  // USER_DATA_ROOT 并读取/初始化 auth.json，父进程导入它就会碰到真实的用户数据。
  process.env.AGENTDEV_DATA_DIR = dataDir;
  delete process.env.AGENTDEV_TRUSTED_ORIGINS;

  const withAuth = process.argv[2] === 'auth';
  if (withAuth) {
    // 必须在导入 server/auth.js 之前写好：它在模块顶层就读 auth.json，之后再写不会生效。
    // 用的仍是隔离后的数据根，配置字段与 server/auth.js 的 hashPassword 一致
    // （salt 为 hex 字符串，hash 为 scrypt(password, salt, 64) 的 hex）。
    const { randomBytes, scryptSync } = await import('node:crypto');
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const salt = randomBytes(16).toString('hex');
    const hash = scryptSync(process.argv[3], salt, 64).toString('hex');
    await writeFile(
      join(dataDir, 'auth.json'),
      JSON.stringify({ enabled: true, passwordSalt: salt, passwordHash: hash }, null, 2),
    );
  }

  const express = (await import('express')).default;
  const { authMiddleware, registerAuthRoutes, getInternalAuthToken, isAuthEnabled } =
    await import('./server/auth.js');
  const { resolveHttpsListenerConfig } = await import('./server/boot/https-config.js');
  const { createHttpsListener, closeAppListener } = await import('./server/boot/https-listener.js');
  const { setupSpeechStreamProxy, SPEECH_STREAM_PATH } = await import('./server/routes/speech-stream.js');
  const { WebSocketServer } = await import('ws');

  const config = await resolveHttpsListenerConfig({ env: { CLAW_HTTPS_ENABLED: '1' }, dataDir, logger: { log() {}, warn() {} } });
  const app = express();
  app.disable('x-powered-by');
  app.use(authMiddleware);
  registerAuthRoutes(app, express);
  app.get('/protoclaw/health', (_req, res) => res.json({ ok: true, state: 'ready' }));
  app.get('/api/protected', (_req, res) => res.json({ ok: true }));
  app.post('/api/write', express.json(), (_req, res) => res.json({ ok: true }));
  app.get('/api/secure-info', (req, res) => res.json({
    secure: req.secure === true,
    encrypted: req.socket.encrypted === true,
    httpVersion: req.httpVersion,
    alpn: req.socket.alpnProtocol === false ? null : req.socket.alpnProtocol,
  }));
  app.get('/api/slow', (_req, res) => { setTimeout(() => res.json({ ok: true, slow: true }), 400); });
  app.get('/api/sse', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('data: hello\n\n');
  });

  const listener = createHttpsListener({ app, tlsOptions: config.tlsOptions });
  await listener.bindPrivateListeners();
  const { server } = listener;
  let upgradeCount = 0;
  server.on('upgrade', () => { upgradeCount += 1; });

  const upstream = new WebSocketServer({ port: 0 });
  upstream.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let cmd; try { cmd = JSON.parse(String(raw)); } catch { return; }
      if (cmd?.op === 'start') ws.send(JSON.stringify({ event: 'ack' }));
      if (cmd?.op === 'stop') ws.send(JSON.stringify({ event: 'final', text: 'streamed words' }));
    });
  });
  await new Promise((resolve) => upstream.once('listening', resolve));
  const upstreamPort = upstream.address().port;
  setupSpeechStreamProxy(server, {
    sharedPort: true,
    readSpeechConfig: async () => ({
      speechModel: { baseUrl: 'http://127.0.0.1:' + upstreamPort, apiKey: 'test-key', model: 'asr-test', language: 'auto', apiType: 'audio-stream' },
    }),
  });

  server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });

  // 内部 IPC 地址用原生 address() 取（公开 API）：父进程据此证明它不承载业务。
  const ipcAddress = (server) => {
    const address = server.address();
    return typeof address === 'string' ? address : null;
  };

  process.send({
    type: 'ready',
    port: server.address().port,
    token: getInternalAuthToken(),
    certPath: config.certificate.certPath,
    speechPath: SPEECH_STREAM_PATH,
    authEnabled: isAuthEnabled(),
    internalEndpoints: {
      plain: ipcAddress(listener.httpServer),
      tls: ipcAddress(listener.httpsServer),
    },
  });

  process.on('message', async (message) => {
    if (message?.type !== 'shutdown') return;
    const startedAt = Date.now();
    await closeAppListener(server, { graceMs: 300, controls: listener });
    await listener.closePrivateListeners();
    const elapsedMs = Date.now() - startedAt;
    upstream.close();
    process.send({ type: 'closed', elapsedMs, upgradeCount });
    process.exit(0);
  });
  process.on('SIGTERM', () => process.exit(0));
`;

/**
 * 用例私有的临时根。
 *
 * 子进程里的内部 IPC 端点（POSIX 是 UDS）由生产代码按 `os.tmpdir()` 建目录，
 * 而 `os.tmpdir()` 在 POSIX 读 `TMPDIR`。不给子进程单独指定 `TMPDIR`，这些
 * socket 目录就落在全局 `/tmp` 而不是本用例的隔离目录里：子进程 `process.exit()`
 * 或被 SIGTERM 收掉时来不及走停机清理，就会在全局 `/tmp` 留下
 * `claw-https-listener-<随机名>/listener.sock`。把 `TMPDIR` 指向本用例 `dataDir/tmp`
 * 后，这类残留随 `dataDir` 一起删除，也只影响本用例。
 *
 * 路径长度：`dataDir/tmp/claw-https-listener-XXXXXXXX/listener.sock` 约 70 字符，
 * 在 POSIX `sun_path` 上限（108）以内。Win32 走命名管道，不读 `TMPDIR`。
 */
async function createPrivateTmpRoot(dataDir) {
  const root = join(dataDir, 'tmp');
  await mkdir(root, { recursive: true });
  return root;
}

/** 子进程环境里把 POSIX 的临时根指向用例私有目录；Win32 命名管道不受影响。 */
function childEnvWithPrivateTmp(tmpRoot) {
  const env = buildIsolatedEnv(process.env, {}).env;
  if (process.platform !== 'win32') env.TMPDIR = tmpRoot;
  return env;
}

/** 起一个同端口隔离实例；`withAuth` 时先用生产哈希写 auth.json 打开访问保护。 */
async function startFixture({ withAuth = false } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'claw-https-listener-'));
  let child = null;
  try {
    const tmpRoot = await createPrivateTmpRoot(dataDir);
    const args = ['--input-type=module', '--eval', SERVER_CHILD_SOURCE, dataDir, withAuth ? 'auth' : 'no-auth', PASSWORD];
    child = spawn(process.execPath, args, {
      cwd: join(import.meta.dirname, '..'),
      env: childEnvWithPrivateTmp(tmpRoot),
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      windowsHide: true,
    });
    const ready = await waitForChildMessage(child, (message) => message.type === 'ready', 'https listener fixture startup');
    const certPem = await readFile(ready.certPath, 'utf8');
    return { dataDir, tmpRoot, child, ...ready, certPem };
  } catch (error) {
    // 就绪超时或读证书失败时 fixture 没有交回调用方，`after` 也就无从收尾：
    // 已启动的子进程与数据目录会留下来。这里就把它们收掉，再把错误抛回去。
    // 子进程必须先真正退出再删目录：启动中的子进程可能刚建好内部 IPC 的
    // UDS（数据目录里会留 listener.sock），此时删目录会失败或被重新创建。
    await stopChild(child, 'https listener fixture startup').catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) {
      // stopChild 两条路都没能确认退出：保留现场，明确报出来，而不是静默留垃圾。
      error.message += `\n（fixture 子进程 pid=${child.pid} 未确认退出，隔离目录 ${dataDir} 保留待查）`;
      throw error;
    }
    await rm(dataDir, { recursive: true, force: true }).catch((cleanupError) => {
      error.message += `\n（隔离目录 ${dataDir} 清理失败：${cleanupError.message}）`;
    });
    throw error;
  }
}

function request(mod, { port, path, method = 'GET', headers = {}, body, ca }) {
  return new Promise((resolve, reject) => {
    const req = mod.request({
      host: '127.0.0.1', port, path, method, headers, ca, agent: false,
      rejectUnauthorized: Boolean(ca),
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const cookiesOf = (response) => response.headers['set-cookie'] || [];
const cookieValue = (response) => cookiesOf(response)[0].split(';', 1)[0];

function waitForEvent(child, type, timeoutMs = 8000) {
  return waitForChildMessage(child, (message) => message.type === type, `fixture event ${type}`, timeoutMs);
}

function openWebSocket(url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { handshakeTimeout: 4000, ...options });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function expectUpgradeRejected(url, options) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { handshakeTimeout: 4000, ...options });
    ws.once('open', () => { ws.terminate(); resolve({ open: true }); });
    ws.once('error', (error) => resolve({ open: false, message: error?.message || 'error' }));
  });
}

/**
 * 跑一遍流式转写，只等 `final` 帧，不靠固定睡眠。
 *
 * `start` 与 `stop` 可以连续发出：代理在上游未就绪时先缓冲客户端消息，上游
 * open 后按序 flush，因此顺序由产品保证，不需要在两者之间等待确认帧。
 */
async function transcribe(ws, { timeoutMs = 10_000 } = {}) {
  const frames = [];
  let onFrame = null;
  ws.on('message', (data) => {
    frames.push(JSON.parse(String(data)));
    onFrame?.();
  });

  const waitForFinal = async () => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const final = frames.find((frame) => frame.type === 'final');
      if (final) return final;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`no final frame: ${JSON.stringify(frames)}`);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, remaining);
        onFrame = () => { clearTimeout(timer); onFrame = null; resolve(); };
      });
    }
  };

  const done = waitForFinal();
  ws.send(JSON.stringify({ op: 'start' }));
  ws.send(JSON.stringify({ op: 'stop' }));
  return done;
}

describe('same-port HTTP/HTTPS listener', () => {
  let fixture;
  after(async () => {
    await stopChild(fixture?.child, 'https listener fixture shutdown');
    if (fixture?.dataDir) await rm(fixture.dataDir, { recursive: true, force: true });
  });

  it('serves plain HTTP and TLS HTTP/1.1 on one port with one app', async () => {
    fixture = await startFixture();
    const { port, token, certPem } = fixture;
    assert.equal(fixture.authEnabled, false, 'access protection stays off unless configured');

    const plain = await request(http, { port, path: '/protoclaw/health' });
    assert.equal(plain.status, 200);
    assert.deepEqual(JSON.parse(plain.text), { ok: true, state: 'ready' });

    const secure = await request(https, { port, path: '/protoclaw/health', ca: certPem });
    assert.equal(secure.status, 200, 'a client trusting the served certificate must connect');
    assert.deepEqual(JSON.parse(secure.text), { ok: true, state: 'ready' });

    const plainInfo = JSON.parse((await request(http, { port, path: '/api/secure-info' })).text);
    assert.equal(plainInfo.secure, false);
    assert.equal(plainInfo.encrypted, false);
    assert.equal(plainInfo.httpVersion, '1.1');

    const secureInfo = JSON.parse((await request(https, { port, path: '/api/secure-info', ca: certPem })).text);
    assert.equal(secureInfo.secure, true, 'TLS termination before Express must be visible to the app');
    assert.equal(secureInfo.encrypted, true);
    assert.equal(secureInfo.httpVersion, '1.1');

    // 明确的内部令牌同时适用两种连接：同一份应用、同一套鉴权。
    for (const mod of [http, https]) {
      const response = await request(mod, {
        port, path: '/api/protected',
        headers: { authorization: `Bearer ${token}` },
        ca: mod === https ? certPem : undefined,
      });
      assert.equal(response.status, 200);
    }
  });

  it('never serves application traffic on the internal IPC endpoints', async () => {
    const { internalEndpoints, port, certPem } = fixture;
    assert.ok(internalEndpoints.plain, 'fixture exposes the internal plain endpoint');
    assert.ok(internalEndpoints.tls, 'fixture exposes the internal TLS endpoint');

    /**
     * 连上内部端点并（可选）写入 payload，然后等**服务端**结束这条连接。
     *
     * 结果要能区分「对端关闭」与「客户端等待超时」：只有前者证明服务端在
     * connection 阶段就拒绝了。计时器在两种结局里都被清掉——把它当成功信号
     * 会把「服务端根本没关」误判成通过。
     */
    const probeInternal = (connect, payload = null) => new Promise((resolve) => {
      const socket = connect();
      let buffer = '';
      let settled = false;
      let connected = false;
      const finish = (extra) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ connected, bytes: buffer.length, body: buffer, ...extra });
      };
      const timer = setTimeout(() => {
        // 超时不是成功：明确标出来，由调用方断言失败。
        socket.destroy();
        finish({ clientWaitTimedOut: true });
      }, 3000);
      socket.once('connect', () => {
        connected = true;
        if (payload !== null) socket.write(payload);
      });
      socket.on('data', (chunk) => { buffer += chunk; });
      socket.once('close', () => finish({ closedByPeer: true }));
      socket.once('error', (error) => finish({ closedByPeer: true, error: error.code }));
    });
    const HTTP_GET = 'GET /protoclaw/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
    const HTTP_UPGRADE = 'GET /protoclaw/speech_stream HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n'
      + 'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

    const assertRejectedAtConnection = (result, label) => {
      assert.equal(result.connected, true, `${label}: the connection must actually be established`);
      assert.equal(result.clientWaitTimedOut, undefined, `${label}: the server must close it, not the test timeout`);
      assert.equal(result.closedByPeer, true, `${label}: the server must close the connection`);
      assert.equal(result.bytes, 0, `${label}: no application bytes may be served`);
      assert.ok(!result.body.includes('"ok"'), `${label}: no application body may leak`);
    };

    // 直连内部明文端点：发请求拿不到 health。
    assertRejectedAtConnection(
      await probeInternal(() => net.connect(internalEndpoints.plain), HTTP_GET),
      'internal plain endpoint / HTTP request',
    );
    // 直连内部明文端点：发 upgrade 也拿不到 101。
    assertRejectedAtConnection(
      await probeInternal(() => net.connect(internalEndpoints.plain), HTTP_UPGRADE),
      'internal plain endpoint / WebSocket upgrade',
    );
    // 连上但一个字节都不发：必须在 connection 阶段就被服务端断开，
    // 否则这条连接没有任何超时能收掉它，停机会被它拖住。
    assertRejectedAtConnection(
      await probeInternal(() => net.connect(internalEndpoints.plain)),
      'internal plain endpoint / idle connection',
    );
    // 直连内部 TLS 端点：发请求同样拿不到业务响应。
    assertRejectedAtConnection(
      await probeInternal(() => tls.connect({ path: internalEndpoints.tls, rejectUnauthorized: false }), HTTP_GET),
      'internal TLS endpoint / HTTP request',
    );

    // 对照：同一个 health 经对外端口照常可用（证明上面的 0 字节不是端口没开）。
    const throughPort = await request(http, { port, path: '/protoclaw/health' });
    assert.equal(throughPort.status, 200);
    const throughTls = await request(https, { port, path: '/protoclaw/health', ca: certPem });
    assert.equal(throughTls.status, 200);
  });

  it('refuses cleartext HTTP/2 without opening an h2 session, and negotiates HTTP/1.1 for browsers', async () => {
    const { port, certPem } = fixture;
    // 明文侧只装了原生 HTTP/1 server：h2c 前导是非法 HTTP/1 请求行，
    // 由 Node 解析器以 400 拒绝。拒绝的是请求，服务器不会建立 HTTP/2 会话。
    const client = http2.connect(`http://127.0.0.1:${port}`);
    const result = await new Promise((resolve) => {
      client.on('error', (error) => resolve({ error: error.code || error.message }));
      const req = client.request({ ':path': '/api/secure-info' });
      let status = null;
      req.on('response', (headers) => { status = headers[':status']; });
      req.on('data', () => {});
      req.on('end', () => resolve({ status }));
      req.on('error', (error) => resolve({ error: error.code || error.message }));
      req.end();
    });
    client.close();
    assert.ok(
      result.status === 400 || result.error,
      `h2c must not get an application response, got ${JSON.stringify(result)}`,
    );

    const alpn = await new Promise((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port, ca: certPem, ALPNProtocols: ['h2', 'http/1.1'] }, () => {
        resolve(socket.alpnProtocol);
        socket.destroy();
      });
      socket.on('error', reject);
    });
    assert.equal(alpn, 'http/1.1', 'a browser offering h2 must be negotiated down to HTTP/1.1');

    // h2c 被拒不影响后续明文连接。
    assert.equal((await request(http, { port, path: '/protoclaw/health' })).status, 200);
  });

  it('keeps Node request timeout semantics and bounds the pre-classification phase', async () => {
    // Node 24 的 headersTimeout / requestTimeout 由 connectionsCheckingInterval 驱动，
    // 只在 http.Server 自身 listen() 后才启动。共享端口把连接喂给内部 server，
    // 这个测试固定住「内部 server 已经就位、超时照常生效」这一契约。
    const dataDir = await mkdtemp(join(tmpdir(), 'claw-https-timeout-'));
    try {
      // 契约子进程以 process.exit 结束，来不及走停机；内部 IPC 的 UDS 必须落在
      // 本用例的隔离根里，否则会在全局 TMPDIR 留下 socket 目录。
      const tmpRoot = await createPrivateTmpRoot(dataDir);
      const contract = await new Promise((resolve, reject) => {
        const watcher = spawn(
          process.execPath,
          ['--input-type=module', '--eval', TIMEOUT_CONTRACT_SOURCE, dataDir],
          {
            cwd: join(import.meta.dirname, '..'),
            env: childEnvWithPrivateTmp(tmpRoot),
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            windowsHide: true,
          },
        );
        waitForChildMessage(watcher, (message) => message.type === 'contract', 'timeout contract', 15_000)
          .then(resolve, reject)
          .finally(() => stopChild(watcher, 'timeout contract'));
      });

      assert.equal(contract.normalRequestStatus, 200, 'normal requests still work with short timeouts');
      assert.ok(
        contract.headersTimeoutClosedMs !== null && contract.headersTimeoutClosedMs < 1500,
        `headersTimeout must fire (closed at ${contract.headersTimeoutClosedMs}ms)`,
      );
      assert.ok(contract.headersSawNative408, 'the native parser should answer 408 before closing');
      assert.ok(
        contract.requestTimeoutClosedMs !== null && contract.requestTimeoutClosedMs < 2500,
        `requestTimeout must fire (closed at ${contract.requestTimeoutClosedMs}ms)`,
      );
      assert.ok(
        contract.preClassifyIdleClosedMs !== null && contract.preClassifyIdleClosedMs < 2500,
        `pre-classification idle must be bounded (closed at ${contract.preClassifyIdleClosedMs}ms)`,
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('rolls back cleanly when the second internal endpoint fails to bind', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'claw-https-listener-'));
    const source = String.raw`
      const dataDir = process.argv[1];
      process.env.AGENTDEV_DATA_DIR = dataDir;
      delete process.env.AGENTDEV_TRUSTED_ORIGINS;
      const fs = (await import('node:fs')).default;
      const os = (await import('node:os')).default;
      const { resolveHttpsListenerConfig } = await import('./server/boot/https-config.js');
      const { createHttpsListener } = await import('./server/boot/https-listener.js');
      const config = await resolveHttpsListenerConfig({ env: { CLAW_HTTPS_ENABLED: '1' }, dataDir, logger: { log() {}, warn() {} } });
      const net = (await import('node:net')).default;
      const listener = createHttpsListener({ app: (_q, r) => r.end('ok'), tlsOptions: config.tlsOptions });
      // 同步点必须落在**服务端已接受这条 IPC 连接**这一事实上，而不是客户端
      // connect 成功：accept 可能晚于回滚，那时 POSIX 的 socket 路径已被撤掉，
      // 客户端拿到 ENOENT 而服务端从未建立过连接——既证明不了「服务端拒绝」，
      // 也不能把 ENOENT 当成 peer close。所以由内部 server 的 connection 事件
      // 驱动第二次绑定失败。
      let idleSocket = null;
      let clientErrorCode = null;
      let idleOutcome = null;
      let resolveIdleSettled;
      const idleSettled = new Promise((resolve) => { resolveIdleSettled = resolve; });
      const idleTimer = setTimeout(() => { idleOutcome = 'client-wait-timeout'; resolveIdleSettled(); }, 5000);

      let failSecondBind = null;
      const failSecondBindOnce = new Promise((resolve) => { failSecondBind = resolve; });
      listener.httpsServer.listen = function failBind(_address, callback) {
        // 等内部 server 真正接受了一条连接之后才失败（不是 nextTick 竞速）。
        failSecondBindOnce.then(() => {
          this.emit('error', Object.assign(new Error('simulated bind failure'), { code: 'EACCES' }));
        });
        return this;
      };

      let serverSawIdleConnection = false;
      listener.httpServer.on('connection', (socket) => {
        // 生产实现在同一事件里先记账再 destroy；这里在其后挂 close 监听，
        // 断言的是服务端自己结束了这条连接。
        serverSawIdleConnection = true;
        socket.once('close', () => {
          clearTimeout(idleTimer);
          idleOutcome = 'peer';
          resolveIdleSettled();
        });
        failSecondBind();
      });

      const realListen = listener.httpServer.listen.bind(listener.httpServer);
      listener.httpServer.listen = function plainListen(address, cb) {
        return realListen(address, () => {
          if (typeof cb === 'function') cb();
          idleSocket = net.connect(address);
          idleSocket.on('error', (error) => { clientErrorCode = error.code; });
        });
      };

      // 残留只在本用例的隔离临时根里查（子进程的 TMPDIR 已指向它），不再扫全局
      // /tmp：那里的条目可能来自其他用例或别的进程，判定不属于本用例。
      const tmpPrefix = os.tmpdir();
      let threw = null;
      let stuck = false;
      const startedAt = Date.now();
      // 竞速的兜底定时器必须随胜出分支一起清掉，否则绑定失败（这是常态）之后
      // 还会留下一个 5 秒的活定时器。
      let stuckTimer = null;
      await Promise.race([
        listener.bindPrivateListeners()
          .then(() => { threw = null; })
          .catch((error) => { threw = { code: error.code, message: error.message }; }),
        new Promise((resolve) => { stuckTimer = setTimeout(() => { stuck = true; resolve(); }, 5000); }),
      ]);
      clearTimeout(stuckTimer);
      const elapsedMs = Date.now() - startedAt;
      await idleSettled;
      const idleConnectionWasEstablished = serverSawIdleConnection;
      // 回滚必须把「自己建过的」端点目录收干净：在用例私有临时根里，回滚完成后
      // 不应再有任何 claw-https-listener-* 目录（含其中的 listener.sock）。
      const leftoverDirs = process.platform === 'win32'
        ? []
        : fs.readdirSync(tmpPrefix).filter((n) => n.startsWith('claw-https-listener-'));
      process.send({
        type: 'rollback',
        threw,
        stuck,
        elapsedMs,
        idleConnectionWasEstablished,
        idleClosedBy: idleOutcome,
        clientErrorCode,
        plainStillListening: listener.httpServer.listening,
        tlsStillListening: listener.httpsServer.listening,
        leftoverDirs,
      });
      if (idleSocket) idleSocket.destroy();
      await listener.closePrivateListeners();
      process.exit(0);
    `;
    // 回滚子进程同样把内部 IPC 的临时根指到本用例的隔离目录。
    const tmpRoot = await createPrivateTmpRoot(dataDir);
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source, dataDir], {
      cwd: join(import.meta.dirname, '..'),
      env: childEnvWithPrivateTmp(tmpRoot),
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      windowsHide: true,
    });
    try {
      const result = await waitForChildMessage(child, (message) => message.type === 'rollback', 'rollback fixture');
      assert.equal(
        result.idleConnectionWasEstablished,
        true,
        `the internal server must have accepted the idle IPC connection (client error: ${result.clientErrorCode ?? 'none'})`,
      );
      assert.equal(
        result.clientErrorCode,
        null,
        'the client must not fail on its own (ENOENT/ECONNREFUSED would mean the endpoint went away before the connection existed)',
      );
      assert.equal(result.idleClosedBy, 'peer', 'the endpoint must close the idle IPC connection, not the client wait timeout');
      assert.equal(result.stuck, false, 'rollback must not wait on an idle IPC connection that never finishes');
      assert.ok(result.elapsedMs < 3000, `rollback must be bounded, took ${result.elapsedMs}ms`);
      assert.equal(result.threw?.code, 'EACCES', 'the simulated bind failure must surface to the caller');
      assert.equal(result.plainStillListening, false, 'the already-bound endpoint must be closed on rollback');
      assert.equal(result.tlsStillListening, false);
      assert.deepEqual(result.leftoverDirs, [], 'rollback must remove the directories it created');
    } finally {
      await stopChild(child, 'rollback fixture');
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('closes with both kinds of connections live, then releases the port immediately', async () => {
    const { port, certPem, child, internalEndpoints } = fixture;

    // 同时保留：明文 keep-alive、TLS keep-alive、明文 WS、TLS WS、挂起的 SSE、
    // 在途慢请求、以及一条只发了半个 ClientHello 的原始 TCP 连接。
    const plainAgent = new http.Agent({ keepAlive: true });
    const tlsAgent = new https.Agent({ keepAlive: true, ca: certPem });
    await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/protoclaw/health', agent: plainAgent }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject));
    await new Promise((resolve, reject) => https.get({ host: '127.0.0.1', port, path: '/protoclaw/health', agent: tlsAgent }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject));

    const sockets = [];
    sockets.push(await openWebSocket(`ws://127.0.0.1:${port}${fixture.speechPath}`));
    sockets.push(await openWebSocket(`wss://127.0.0.1:${port}${fixture.speechPath}`, { ca: certPem }));

    // SSE：等响应头到达（流已在服务端存在），不用固定睡眠。
    const sseRequest = http.get({ host: '127.0.0.1', port, path: '/api/sse', agent: false }, () => {});
    sseRequest.on('error', () => {});
    await new Promise((resolve) => sseRequest.once('response', resolve));

    // 慢请求：等它真正进入在途状态（请求已写出）再继续。
    const slow = request(https, { port, path: '/api/slow', ca: certPem })
      .then((response) => response.status)
      .catch((error) => `error:${error.code || error.message}`);
    await new Promise((resolve) => setImmediate(resolve));

    // 未完成 TLS 握手：写入半个 ClientHello 后不关闭，服务端应记着这条连接。
    const partialHandshake = net.connect(port, '127.0.0.1');
    partialHandshake.on('error', () => {});
    await new Promise((resolve) => partialHandshake.once('connect', resolve));
    partialHandshake.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x2e, 0x01]));
    await new Promise((resolve) => setImmediate(resolve));

    // 内部 IPC 上的空闲连接：连上但一个字节都不发。这种连接没有任何超时能收掉
    // 它，如果停机只在应用请求阶段拒绝、又不记账，`close()` 会一直等它。
    // 断言「确实连上」+「由**服务端**关闭」，与「客户端等待超时」严格区分。
    const idleIpc = await new Promise((resolve, reject) => {
      const socket = net.connect({ path: internalEndpoints.plain });
      let connected = false;
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ socket, connected, ...outcome });
      };
      const timer = setTimeout(() => { socket.destroy(); finish({ closedByPeer: false, clientWaitTimedOut: true }); }, 5000);
      socket.once('connect', () => { connected = true; });
      socket.once('close', () => finish({ closedByPeer: true }));
      socket.once('error', (error) => (connected ? finish({ closedByPeer: true, error: error.code }) : reject(error)));
    });
    assert.equal(idleIpc.connected, true, 'the idle IPC connection must be established');
    assert.equal(idleIpc.clientWaitTimedOut, undefined, 'the internal endpoint must close the idle connection before the client wait expires');
    assert.equal(idleIpc.closedByPeer, true, 'the internal endpoint must close an idle IPC connection itself');
    idleIpc.socket.destroy();

    // 停机时刻仍可能有 IPC 连接正在建立/尚未被拒绝：这里不等待它们关闭就发
    // shutdown，覆盖「closePrivateListeners 遇到在途空闲 IPC 连接」这一尾部。
    // 它们必须全部由服务端关闭，且不得拖长停机。
    //
    // 监听器必须在 connect 之前挂好：connection 阶段的拒绝在几毫秒内完成，
    // 事后补挂 close 会永远等不到事件。
    const burstSockets = [];
    const burstOutcome = Promise.all(Array.from({ length: 16 }, () => new Promise((resolve) => {
      const socket = net.connect({ path: internalEndpoints.plain });
      burstSockets.push(socket);
      let settled = false;
      const finish = (state) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(state);
      };
      const timer = setTimeout(() => finish('client-wait-timeout'), 6000);
      socket.on('error', () => finish('closed'));
      socket.once('close', () => finish('closed'));
    })));

    const closed = waitForEvent(child, 'closed');
    const stoppedAt = Date.now();
    child.send({ type: 'shutdown' });
    const result = await closed;
    const elapsed = Date.now() - stoppedAt;

    assert.ok(elapsed < 5000, `shutdown must be bounded, took ${elapsed}ms`);
    assert.ok(result.elapsedMs < 5000, `closeAppListener must finish within its budget, took ${result.elapsedMs}ms`);

    // 在途的空闲 IPC 连接不得拖住停机，也不得留下「客户端等超时」的悬挂项。
    const burstResults = await burstOutcome;
    for (const socket of burstSockets) socket.destroy();
    assert.deepEqual(
      burstResults.filter((state) => state !== 'closed'),
      [],
      'every in-flight idle IPC connection must be closed by the server, not by the client wait timeout',
    );
    assert.ok(result.elapsedMs >= 250, 'in-flight requests should get the grace window instead of being cut immediately');
    assert.equal(result.upgradeCount, 2, 'both WebSocket upgrades were observed by the listener');

    const slowOutcome = await slow;
    assert.ok(
      slowOutcome === 200 || String(slowOutcome).startsWith('error:'),
      `slow request must either finish inside the grace window or be cut: ${slowOutcome}`,
    );

    sseRequest.destroy();
    plainAgent.destroy();
    tlsAgent.destroy();
    for (const ws of sockets) ws.terminate();
    partialHandshake.destroy();

    // 端口立即可以被重新监听：没有残留连接拖住监听器。
    const rebound = net.createServer((socket) => socket.end());
    await new Promise((resolve, reject) => {
      rebound.once('error', reject);
      rebound.listen(port, '127.0.0.1', resolve);
    });
    await new Promise((resolve) => rebound.close(resolve));

    fixture.child = null;
  });
});

describe('same-port HTTPS entry under access protection', () => {
  let fixture;
  after(async () => {
    await stopChild(fixture?.child, 'https listener fixture shutdown');
    if (fixture?.dataDir) await rm(fixture.dataDir, { recursive: true, force: true });
  });

  it('keeps one login session per entry without letting them overwrite each other', async () => {
    fixture = await startFixture({ withAuth: true });
    const { port, certPem } = fixture;
    assert.equal(fixture.authEnabled, true);

    const plainLogin = await request(http, {
      port, path: '/protoclaw/auth/login', method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(plainLogin.status, 200);
    const plainCookie = cookiesOf(plainLogin)[0];
    assert.match(plainCookie, /^claw_session=[a-f0-9]{64};/);
    assert.doesNotMatch(plainCookie, /Secure/, 'the plaintext entry keeps its historical cookie shape');

    const secureLogin = await request(https, {
      port, path: '/protoclaw/auth/login', method: 'POST', ca: certPem,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(secureLogin.status, 200);
    const secureCookie = cookiesOf(secureLogin)[0];
    assert.match(secureCookie, /^__Host-claw_session=[a-f0-9]{64};/);
    assert.match(secureCookie, /Secure/);
    assert.match(secureCookie, /HttpOnly/);
    assert.match(secureCookie, /SameSite=Lax/);
    assert.doesNotMatch(secureCookie, /Domain=/);

    const plainValue = cookieValue(plainLogin);
    const secureValue = cookieValue(secureLogin);
    assert.notEqual(plainValue, secureValue);

    // 同一浏览器携带两个 Cookie：各入口只认自己那份，互不影响。
    const both = `${plainValue}; ${secureValue}`;
    assert.equal((await request(http, { port, path: '/api/protected', headers: { cookie: both } })).status, 200);
    assert.equal((await request(https, { port, path: '/api/protected', headers: { cookie: both }, ca: certPem })).status, 200);

    // 明文入口不读 HTTPS 专用会话；HTTPS 入口也不读明文会话。
    assert.equal((await request(http, { port, path: '/api/protected', headers: { cookie: secureValue } })).status, 401);
    assert.equal((await request(https, { port, path: '/api/protected', headers: { cookie: plainValue }, ca: certPem })).status, 401);

    // 明文退出只结束自己的会话，HTTPS 那份仍然有效。
    // 退出是带会话身份的写请求，CSRF 同源校验与改动前一致，需要来源头。
    const plainLogout = await request(http, {
      port, path: '/protoclaw/auth/logout', method: 'POST',
      headers: { cookie: plainValue, origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(plainLogout.status, 200);
    assert.equal((await request(http, { port, path: '/api/protected', headers: { cookie: plainValue } })).status, 401);
    assert.equal((await request(https, { port, path: '/api/protected', headers: { cookie: secureValue }, ca: certPem })).status, 200);

    // HTTPS 登录之后，明文入口重新登录照常成功（同名 Secure Cookie 不再挤掉它）。
    const relogin = await request(http, {
      port, path: '/protoclaw/auth/login', method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(relogin.status, 200);
    assert.match(cookiesOf(relogin)[0], /^claw_session=/);
    assert.equal((await request(http, { port, path: '/api/protected', headers: { cookie: cookieValue(relogin) } })).status, 200);
  });

  it('binds the direct HTTPS entry to its own origin facts instead of caller-declared forwarding headers', async () => {
    const { port, certPem } = fixture;
    const login = await request(https, {
      port, path: '/protoclaw/auth/login', method: 'POST', ca: certPem,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const cookie = cookieValue(login);
    const siteOrigin = `https://127.0.0.1:${port}`;

    const sameOrigin = await request(https, {
      port, path: '/api/write', method: 'POST', ca: certPem,
      headers: { cookie, origin: siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ ok: 1 }),
    });
    assert.equal(sameOrigin.status, 200);

    const crossSite = await request(https, {
      port, path: '/api/write', method: 'POST', ca: certPem,
      headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ ok: 1 }),
    });
    assert.equal(crossSite.status, 403);

    // 声明转发头不能让跨站来源变成同源：直连 TLS 只认实际连接事实。
    const spoofed = await request(https, {
      port, path: '/api/write', method: 'POST', ca: certPem,
      headers: {
        cookie,
        origin: 'https://evil.example',
        'x-forwarded-host': `127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ok: 1 }),
    });
    assert.equal(spoofed.status, 403, 'forwarding headers must not widen same-origin for a direct TLS connection');

    // 明文入口的同源判定保持历史行为（主机一致即可信）。
    const plainLogin = await request(http, {
      port, path: '/protoclaw/auth/login', method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const plainWrite = await request(http, {
      port, path: '/api/write', method: 'POST',
      headers: { cookie: cookieValue(plainLogin), origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ok: 1 }),
    });
    assert.equal(plainWrite.status, 200);
  });

  it('follows the browser-facing scheme when a proxy connects over TLS on behalf of an HTTP browser', async () => {
    const { port, certPem } = fixture;
    // 代理以 TLS 连本进程，但浏览器侧是明文 HTTP：转发头优先于 TCP 事实，否则
    // 签发的 Secure Cookie 在 http 页面上会被浏览器丢弃。
    const login = await request(https, {
      port, path: '/protoclaw/auth/login', method: 'POST', ca: certPem,
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'http' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(login.status, 200);
    const issued = cookiesOf(login)[0];
    assert.match(issued, /^claw_session=[a-f0-9]{64};/);
    assert.doesNotMatch(issued, /Secure/);

    const piece = cookieValue(login);
    assert.equal((await request(https, {
      port, path: '/api/protected', ca: certPem,
      headers: { cookie: piece, 'x-forwarded-proto': 'http' },
    })).status, 200);
    assert.equal((await request(https, {
      port, path: '/api/protected', ca: certPem,
      headers: { cookie: piece },
    })).status, 401, 'without the forwarded header a TLS connection reads the secure cookie name');
  });

  it('enforces access protection on both speech entries of the shared port', async () => {
    const { port, certPem, speechPath, token } = fixture;
    const secureUrl = `wss://127.0.0.1:${port}${speechPath}`;
    const plainUrl = `ws://127.0.0.1:${port}${speechPath}`;

    // 共享端口对远端同时开放明文与加密：两种入口都要求身份。
    for (const [label, url, options] of [
      ['wss', secureUrl, { ca: certPem, headers: { origin: `https://127.0.0.1:${port}` } }],
      ['ws', plainUrl, { headers: { origin: `http://127.0.0.1:${port}` } }],
    ]) {
      const unauthenticated = await expectUpgradeRejected(url, options);
      assert.equal(unauthenticated.open, false, `unauthenticated ${label} upgrade must not open`);
      assert.match(unauthenticated.message, /401/, `${label} must answer 401`);
    }

    // 无 Origin 的机器调用方走既有 internal bearer；没有 bearer 就拒绝，
    // 且不接受普通浏览器会话顶替（那会掩盖请求来源）。
    const machineWithoutToken = await expectUpgradeRejected(plainUrl, {});
    assert.equal(machineWithoutToken.open, false, 'origin-less upgrade without bearer must not open');
    assert.match(machineWithoutToken.message, /401/);

    // 登录后，浏览器入口（带同源 Origin）：两者都能建立并跑通流式转写。
    const plainLogin = await request(http, {
      port, path: '/protoclaw/auth/login', method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const secureLogin = await request(https, {
      port, path: '/protoclaw/auth/login', method: 'POST', ca: certPem,
      headers: { 'content-type': 'application/json', origin: `https://127.0.0.1:${port}` },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const plainCookie = cookieValue(plainLogin);
    const secureCookie = cookieValue(secureLogin);

    // 浏览器会话 + 无 Origin：不认（机器路径只接受 internal bearer）。
    const sessionWithoutOrigin = await expectUpgradeRejected(plainUrl, { headers: { cookie: plainCookie } });
    assert.equal(sessionWithoutOrigin.open, false, 'a browser session must not stand in for a machine client');
    assert.match(sessionWithoutOrigin.message, /401/);

    // internal bearer 无 Origin：机器/CLI 路径可用。
    const machineWithToken = await openWebSocket(plainUrl, { headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(await transcribe(machineWithToken), { type: 'final', text: 'streamed words' });
    machineWithToken.close();

    const plainWs = await openWebSocket(plainUrl, { headers: { cookie: plainCookie, origin: `http://127.0.0.1:${port}` } });
    assert.deepEqual(await transcribe(plainWs), { type: 'final', text: 'streamed words' });
    plainWs.close();

    const secureWs = await openWebSocket(secureUrl, { ca: certPem, headers: { cookie: secureCookie, origin: `https://127.0.0.1:${port}` } });
    assert.deepEqual(await transcribe(secureWs), { type: 'final', text: 'streamed words' });
    secureWs.close();

    // 跨站来源被拒，两种入口一致。
    for (const [label, url, options] of [
      ['wss', secureUrl, { ca: certPem }],
      ['ws', plainUrl, {}],
    ]) {
      const crossSite = await expectUpgradeRejected(url, {
        ...options, headers: { ...(options.headers || {}), cookie: label === 'wss' ? secureCookie : plainCookie, origin: 'https://evil.example' },
      });
      assert.equal(crossSite.open, false, `cross-site ${label} upgrade must not open`);
      assert.match(crossSite.message, /403/, `cross-site ${label} must answer 403`);
    }
  });
});
