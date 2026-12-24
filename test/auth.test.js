import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, after } from 'node:test';
import { buildIsolatedEnv } from '../scripts/isolated-claw-core.mjs';
import { stopChild, waitForChildMessage } from './helpers/test-child-process.js';

import { hashPassword, verifyPassword, sessionExpired, SESSION_IDLE_TTL_MS, SESSION_TTL_MS } from '../server/auth.js';

const CHILD_SOURCE = String.raw`
  process.env.AGENTDEV_DATA_DIR = process.argv[1];
  process.env.AGENTDEV_TRUSTED_ORIGINS = 'https://trusted.example.net';
  const express = (await import('express')).default;
  const { authMiddleware, registerAuthRoutes, getInternalAuthToken } = await import('./server/auth.js');
  const app = express();
  app.use(authMiddleware);
  registerAuthRoutes(app, express);
  app.get('/protoclaw/health', (_req, res) => res.json({ ok: true, state: 'ready' }));
  app.get('/api/protected', (_req, res) => res.json({ ok: true }));
  const { listenHttp } = await import('./local-features/http-test-listener.mjs');
  const server = await listenHttp(app);
  process.send({ type: 'ready', port: server.address().port, token: getInternalAuthToken() });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

function startAuthServer(dataDir) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', CHILD_SOURCE, dataDir], {
    cwd: join(import.meta.dirname, '..'),
    env: buildIsolatedEnv(process.env, {}).env,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  });
  const ready = waitForChildMessage(child, (message) => message.type === 'ready', 'auth fixture startup');
  return { child, ready };
}

function cookieFrom(response) {
  const value = response.headers.get('set-cookie') || '';
  return value.split(';', 1)[0];
}

async function request(baseUrl, path, init = {}) {
  return fetch(`${baseUrl}${path}`, init);
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(filePath);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${filePath}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

describe('authentication primitives', () => {
  it('hashes and verifies passwords without storing the password', () => {
    const password = 'correct horse battery staple';
    const result = hashPassword(password);
    assert.notEqual(result.hash, password);
    assert.notEqual(result.salt, password);
    assert.equal(verifyPassword(password, result.salt, result.hash), true);
    assert.equal(verifyPassword('wrong password', result.salt, result.hash), false);
  });
});

describe('session expiry policy', () => {
  const now = 1_000_000_000_000;
  const record = { absoluteExpiresAt: now + SESSION_TTL_MS, lastActiveAt: now };

  it('keeps a fresh session valid', () => {
    assert.equal(sessionExpired(record, now), false);
  });

  it('expires a session idle for 3 days even inside the 7-day window', () => {
    assert.equal(sessionExpired({ ...record }, now + SESSION_IDLE_TTL_MS - 1), false);
    assert.equal(sessionExpired({ ...record }, now + SESSION_IDLE_TTL_MS), true);
  });

  it('extends the idle window on activity but caps at the absolute 7-day expiry', () => {
    const active = { absoluteExpiresAt: now + SESSION_TTL_MS, lastActiveAt: now + SESSION_TTL_MS - 1000 };
    assert.equal(sessionExpired(active, now + SESSION_TTL_MS - 500), false);
    assert.equal(sessionExpired(active, now + SESSION_TTL_MS), true);
  });
});

describe('service token bootstrap persistence', () => {
  let dataDir;
  let authServer;

  after(async () => {
    await stopChild(authServer?.child, 'auth fixture shutdown');
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('persists the generated service token on first boot and reuses it across restarts', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'claw-auth-token-'));
    authServer = startAuthServer(dataDir);
    const first = await authServer.ready;

    const authPath = join(dataDir, 'auth.json');
    await waitForFile(authPath);
    const persisted = JSON.parse(await readFile(authPath, 'utf8'));
    assert.match(persisted.serviceToken, /^[a-f0-9]{64}$/);

    await stopChild(authServer?.child, 'auth fixture shutdown');
    authServer = startAuthServer(dataDir);
    const second = await authServer.ready;

    assert.equal(second.token, first.token);
  });
});

describe('authentication HTTP boundary', () => {
  let dataDir;
  let authServer;

  after(async () => {
    await stopChild(authServer?.child, 'auth fixture shutdown');
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('protects control routes while preserving internal runtime access', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'claw-auth-test-'));
    authServer = startAuthServer(dataDir);
    let { port, token } = await authServer.ready;
    let baseUrl = `http://127.0.0.1:${port}`;

    const initialStatus = await request(baseUrl, '/protoclaw/auth/status');
    assert.equal(initialStatus.status, 200);
    assert.deepEqual(await initialStatus.json(), {
      ok: true,
      enabled: false,
      configured: false,
      authenticated: true,
    });

    const setup = await request(baseUrl, '/protoclaw/auth/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, password: 'test-password-123' }),
    });
    assert.equal(setup.status, 200);
    const sessionCookie = cookieFrom(setup);
    assert.match(sessionCookie, /^claw_session=[a-f0-9]{64}$/);
    assert.match(setup.headers.get('cache-control') || '', /no-store/);

    const desktopProbeHeaders = { 'x-claw-desktop-probe': '1' };
    const desktopHealth = await request(baseUrl, '/protoclaw/health', { headers: desktopProbeHeaders });
    assert.equal(desktopHealth.status, 200);
    assert.deepEqual(await desktopHealth.json(), { ok: true, state: 'ready' });
    assert.match(desktopHealth.headers.get('cache-control') || '', /no-store/);

    for (const [path, init, label] of [
      ['/protoclaw/health', {}, 'ordinary health request'],
      ['/protoclaw/health', { method: 'POST', headers: desktopProbeHeaders }, 'non-GET request'],
      ['/protoclaw/health', { headers: { ...desktopProbeHeaders, 'x-forwarded-for': '192.0.2.1' } }, 'forwarded request'],
      ['/api/protected', { headers: desktopProbeHeaders }, 'other protected route'],
    ]) {
      const protectedResponse = await request(baseUrl, path, init);
      assert.equal(protectedResponse.status, 401, `${label} must still require authentication`);
    }

    // Fetch sets Host from the URL. Use the HTTP client to test the actual wire header.
    const otherHostStatus = await new Promise((resolve, reject) => {
      get(`${baseUrl}/protoclaw/health`, {
        headers: { ...desktopProbeHeaders, host: `claw.example.test:${port}` },
      }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(otherHostStatus, 401, 'non-loopback Host must still require authentication');

    const unauthorized = await request(baseUrl, '/api/protected');
    assert.equal(unauthorized.status, 401);
    assert.equal((await unauthorized.json()).code, 'AUTH_REQUIRED');

    const malformedInternal = await request(baseUrl, '/api/protected', {
      headers: { authorization: 'Bearer not-the-token' },
    });
    assert.equal(malformedInternal.status, 401);

    const internal = await request(baseUrl, '/api/protected', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(internal.status, 200);

    const status = await request(baseUrl, '/protoclaw/auth/status');
    assert.equal(status.status, 200);
    assert.equal((await status.json()).authenticated, false);

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const failedLogin = await request(baseUrl, '/protoclaw/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      assert.equal(failedLogin.status, 401);
    }
    const rateLimited = await request(baseUrl, '/protoclaw/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(rateLimited.status, 429);
    assert.ok(rateLimited.headers.get('retry-after'));

    const touched = await request(baseUrl, '/api/protected', {
      headers: { cookie: sessionCookie },
    });
    assert.equal(touched.status, 200);
    await waitForFile(join(dataDir, 'auth-sessions.json'));

    await stopChild(authServer?.child, 'auth fixture shutdown');
    authServer = startAuthServer(dataDir);
    ({ port, token } = await authServer.ready);
    baseUrl = `http://127.0.0.1:${port}`;

    const survived = await request(baseUrl, '/api/protected', {
      headers: { cookie: sessionCookie },
    });
    assert.equal(survived.status, 200);

    const login = await request(baseUrl, '/protoclaw/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password-123' }),
    });
    assert.equal(login.status, 200);
    const loginCookie = cookieFrom(login);
    assert.match(loginCookie, /^claw_session=[a-f0-9]{64}$/);

    const protectedResponse = await request(baseUrl, '/api/protected', {
      headers: { cookie: loginCookie },
    });
    assert.equal(protectedResponse.status, 200);

    const csrfRejected = await request(baseUrl, '/protoclaw/auth/config', {
      method: 'PUT',
      headers: {
        cookie: loginCookie,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(csrfRejected.status, 403);
    assert.equal((await csrfRejected.json()).code, 'CSRF_ORIGIN_REJECTED');

    const proxySameHost = await request(baseUrl, '/protoclaw/auth/config', {
      method: 'PUT',
      headers: {
        cookie: loginCookie,
        origin: 'https://claw.example.com',
        'x-forwarded-host': 'claw.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(proxySameHost.status, 200);

    const trustedOrigin = await request(baseUrl, '/protoclaw/auth/config', {
      method: 'PUT',
      headers: {
        cookie: loginCookie,
        origin: 'https://trusted.example.net',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(trustedOrigin.status, 200);

    const rewrittenHost = await request(baseUrl, '/protoclaw/auth/config', {
      method: 'PUT',
      headers: {
        cookie: loginCookie,
        origin: 'https://rewrite.example.org',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(rewrittenHost.status, 403);
    assert.equal((await rewrittenHost.json()).code, 'CSRF_ORIGIN_REJECTED');

    const configRead = await request(baseUrl, '/protoclaw/auth/config', {
      headers: { cookie: loginCookie },
    });
    assert.equal(configRead.status, 200);
    const configBody = await configRead.json();
    assert.equal(configBody.configured, true);
    assert.equal('passwordHash' in configBody, false);
    assert.equal('serviceToken' in configBody, false);

    const disable = await request(baseUrl, '/protoclaw/auth/config', {
      method: 'PUT',
      headers: {
        cookie: loginCookie,
        origin: `http://127.0.0.1:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disable.status, 200);
    assert.equal((await disable.json()).enabled, false);
  });
});

describe('reverse-proxy entries behind access protection', () => {
  let dataDir;
  let authServer;

  after(async () => {
    await stopChild(authServer?.child, 'auth fixture shutdown');
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('separates the HTTPS and HTTP cookies when TLS is terminated by a reverse proxy', async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'claw-auth-proxy-'));
    authServer = startAuthServer(dataDir);
    const { port } = await authServer.ready;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 代理终止 TLS 后以明文连本进程：浏览器侧是 HTTPS，转发头是唯一协议信息。
    const setup = await request(baseUrl, '/protoclaw/auth/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ enabled: true, password: 'test-password-123' }),
    });
    assert.equal(setup.status, 200);
    const secureSetCookie = setup.headers.get('set-cookie') || '';
    assert.match(secureSetCookie, /^__Host-claw_session=[a-f0-9]{64};/);
    assert.match(secureSetCookie, /; Secure/);
    const secureCookie = cookieFrom(setup);

    // HTTPS 入口会话只在声明 HTTPS 的请求上有效；同一浏览器走 HTTP 入口读的是另一个
    // 名字，不会出现「Secure 同名 Cookie 挡住 HTTP 登录」。
    assert.equal((await request(baseUrl, '/api/protected', {
      headers: { cookie: secureCookie, 'x-forwarded-proto': 'https' },
    })).status, 200);
    assert.equal((await request(baseUrl, '/api/protected', {
      headers: { cookie: secureCookie, 'x-forwarded-proto': 'http' },
    })).status, 401);

    const plainLogin = await request(baseUrl, '/protoclaw/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'http' },
      body: JSON.stringify({ password: 'test-password-123' }),
    });
    assert.equal(plainLogin.status, 200);
    const plainSetCookie = plainLogin.headers.get('set-cookie') || '';
    assert.match(plainSetCookie, /^claw_session=[a-f0-9]{64};/);
    assert.doesNotMatch(plainSetCookie, /Secure/);
    const plainCookie = cookieFrom(plainLogin);
    assert.notEqual(plainCookie, secureCookie);

    assert.equal((await request(baseUrl, '/api/protected', {
      headers: { cookie: plainCookie, 'x-forwarded-proto': 'http' },
    })).status, 200);
    assert.equal((await request(baseUrl, '/api/protected', {
      headers: { cookie: plainCookie, 'x-forwarded-proto': 'https' },
    })).status, 401);

    // 同一浏览器同时带两个 Cookie：各入口只认自己那份。
    const both = `${plainCookie}; ${secureCookie}`;
    assert.equal((await request(baseUrl, '/api/protected', {
      headers: { cookie: both, 'x-forwarded-proto': 'https' },
    })).status, 200);
    assert.equal((await request(baseUrl, '/api/protected', {
      headers: { cookie: both, 'x-forwarded-proto': 'http' },
    })).status, 200);
  });
});
