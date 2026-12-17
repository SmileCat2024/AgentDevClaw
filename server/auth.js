import { existsSync, readFileSync } from 'fs';
import { promises as fs } from 'fs';
import path from 'path';
import process from 'process';
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'crypto';
import { USER_DATA_ROOT, SESSION_COOKIE_NAME, SECURE_SESSION_COOKIE_NAME } from './shared/constants.js';

const AUTH_CONFIG_PATH = path.join(USER_DATA_ROOT, 'auth.json');
const SESSIONS_PATH = path.join(USER_DATA_ROOT, 'auth-sessions.json');
// 闲置 3 天不活跃即要求重新登录；自登录起算最长 7 天，不随活动延长。
export const SESSION_IDLE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_FLUSH_DELAY_MS = 250;
const PASSWORD_MIN_LENGTH = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_RETRY_AFTER_SEC = 60;

const sessions = loadSessions();
const loginFailures = new Map();

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function newServiceToken() {
  return randomBytes(32).toString('hex');
}

let serviceTokenNeedsPersist = false;

function loadAuthState() {
  let raw = {};
  if (existsSync(AUTH_CONFIG_PATH)) {
    try {
      raw = JSON.parse(readFileSync(AUTH_CONFIG_PATH, 'utf8')) || {};
    } catch {
      raw = {};
    }
  }
  const persistedToken = cleanText(raw.serviceToken);
  const serviceToken = persistedToken || newServiceToken();
  const state = {
    enabled: raw.enabled === true,
    passwordHash: cleanText(raw.passwordHash),
    passwordSalt: cleanText(raw.passwordSalt),
    serviceToken,
  };
  process.env.PROTOCLAW_INTERNAL_TOKEN = serviceToken;
  return { state, tokenPersisted: persistedToken.length > 0 };
}

const loaded = loadAuthState();
const state = loaded.state;
let writeChain = Promise.resolve();

// serviceToken 无条件落盘（ADR-0037）：外部 runtime 从用户数据目录读取 token
// 完成平台引导认证。只存在内存里会导致每次重启轮换，外部接入随重启断供。
if (!loaded.tokenPersisted) {
  persistState().catch((error) => {
    console.warn('[auth] service token 初始落盘失败（下次启动重试）:', error?.message || error);
  });
}

function publicState() {
  return {
    enabled: state.enabled,
    configured: Boolean(state.passwordHash && state.passwordSalt),
  };
}

function serializeState() {
  return `${JSON.stringify(state, null, 2)}\n`;
}

function persistState() {
  writeChain = writeChain.then(async () => {
    await fs.mkdir(USER_DATA_ROOT, { recursive: true });
    const tempPath = `${AUTH_CONFIG_PATH}.${process.pid}.tmp`;
    await fs.writeFile(tempPath, serializeState(), { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.chmod(tempPath, 0o600);
    } catch {
      // Windows does not expose Unix file modes.
    }
    await fs.rename(tempPath, AUTH_CONFIG_PATH);
  });
  return writeChain;
}

// 会话持久化：重启后已登录会话保留。活动刷新走短防抖落盘，避免每请求写盘；
// 不依赖 exit 钩子刷盘（Windows 上 SIGTERM 不保证触发）。
let sessionWriteChain = Promise.resolve();
let sessionFlushTimer = null;

function scheduleSessionFlush() {
  if (sessionFlushTimer) return;
  sessionFlushTimer = setTimeout(() => {
    sessionFlushTimer = null;
    sessionWriteChain = sessionWriteChain.then(flushSessions).catch(() => {});
  }, SESSION_FLUSH_DELAY_MS);
  sessionFlushTimer.unref?.();
}

async function flushSessions() {
  pruneExpiredSessions();
  const payload = `${JSON.stringify({ sessions: Object.fromEntries(sessions) }, null, 2)}\n`;
  await fs.mkdir(USER_DATA_ROOT, { recursive: true });
  const tempPath = `${SESSIONS_PATH}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.chmod(tempPath, 0o600);
  } catch {
    // Windows does not expose Unix file modes.
  }
  await fs.rename(tempPath, SESSIONS_PATH);
}

function loadSessions() {
  const map = new Map();
  if (!existsSync(SESSIONS_PATH)) return map;
  try {
    const raw = JSON.parse(readFileSync(SESSIONS_PATH, 'utf8'));
    const entries = raw && typeof raw === 'object' ? raw.sessions : null;
    if (entries && typeof entries === 'object') {
      for (const [id, record] of Object.entries(entries)) {
        if (!/^[a-f0-9]{64}$/.test(id) || !record || typeof record !== 'object') continue;
        const absoluteExpiresAt = Number(record.absoluteExpiresAt);
        const lastActiveAt = Number(record.lastActiveAt);
        if (!Number.isFinite(absoluteExpiresAt) || !Number.isFinite(lastActiveAt)) continue;
        map.set(id, { absoluteExpiresAt, lastActiveAt });
      }
    }
  } catch {
    // 损坏的会话文件按无会话处理，重新登录即可恢复。
  }
  pruneExpiredSessions(map);
  return map;
}

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const normalized = typeof password === 'string' ? password : '';
  return {
    salt,
    hash: scryptSync(normalized, salt, 64).toString('hex'),
  };
}

export function verifyPassword(password, salt, expectedHash) {
  if (!cleanText(salt) || !cleanText(expectedHash) || typeof password !== 'string') return false;
  try {
    const actual = scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function createSession() {
  const id = randomBytes(32).toString('hex');
  sessions.set(id, { absoluteExpiresAt: Date.now() + SESSION_TTL_MS, lastActiveAt: Date.now() });
  scheduleSessionFlush();
  return id;
}

export function sessionExpired(record, now = Date.now()) {
  return now >= record.absoluteExpiresAt
    || now - record.lastActiveAt >= SESSION_IDLE_TTL_MS;
}

function pruneExpiredSessions(target = sessions, now = Date.now()) {
  for (const [id, record] of target) {
    if (sessionExpired(record, now)) target.delete(id);
  }
}

function readCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) cookies[key] = value;
  }
  return cookies;
}

function requestIp(req) {
  return cleanText(req.ip) || req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(req) {
  const now = Date.now();
  const key = requestIp(req);
  const current = loginFailures.get(key);
  if (!current || current.resetAt <= now) {
    loginFailures.delete(key);
    return { allowed: true };
  }
  if (current.failures < LOGIN_MAX_FAILURES) return { allowed: true };
  return { allowed: false, retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
}

function recordLoginFailure(req) {
  const now = Date.now();
  const key = requestIp(req);
  const current = loginFailures.get(key);
  if (!current || current.resetAt <= now) {
    loginFailures.set(key, { failures: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    current.failures += 1;
  }
}

function clearLoginFailures(req) {
  loginFailures.delete(requestIp(req));
}

/**
 * 浏览器到站点这一跳是否为 HTTPS。会话 Cookie 名与 Secure 属性都由它决定，
 * 两者必须同源判定，否则会出现「名字判为明文入口、属性却带 Secure」的错位。
 *
 * 判定来源只有两个，按是否存在反向代理区分：
 * - 代理声明了 `X-Forwarded-Proto`：取首个值（多级代理链上它是浏览器侧协议）。
 *   代理终止 TLS、以明文连本进程时，这是唯一能说明浏览器侧协议的信息；代理以
 *   TLS 连本进程、浏览器仍是明文时，它同样比本进程看到的连接更接近事实（此时
 *   若按连接发 Secure Cookie，浏览器会拒收）。
 * - 没有代理声明时，连接本身就是浏览器这一跳（直连同端口 HTTP / HTTPS）。
 *   用 socket 的加密标记而不是 `req.secure`：WebSocket upgrade 不经过 Express，
 *   `req.secure` 只在 Express 处理过请求时才定义。
 */
function isBrowserHttps(req) {
  const forwarded = cleanText(req.headers['x-forwarded-proto']).split(',')[0].trim().toLowerCase();
  if (forwarded === 'https') return true;
  if (forwarded === 'http') return false;
  return req.socket?.encrypted === true;
}

/**
 * 这条连接是否走内置同端口 HTTPS 监听（TLS 直接终止在本进程）。
 * 仅用于直连 TLS 的同源校验：转发头由任意客户端自带，不能凭它放宽同源判定。
 */
function isDirectTlsRequest(req) {
  return req.socket?.encrypted === true;
}

/**
 * 会话 Cookie 名按浏览器侧协议区分：HTTPS 入口用 `__Host-` 独立名字，HTTP 入口
 * 沿用历史名字。两个入口共用名字会出事：Cookie 的 Secure 是每个 Cookie 自己的
 * 属性，浏览器不允许明文来源用同名 Cookie 覆盖已存在的 Secure Cookie，在同一主机
 * 上先经 HTTPS（含反向代理终止 TLS）登录后，HTTP 入口的 `Set-Cookie` 被浏览器
 * 丢弃，于是反复 401 / 要求登录。名字分开后两份登录态互不挤占。
 */
function sessionCookieName(req) {
  return isBrowserHttps(req) ? SECURE_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
}

function sessionCookieAttributes(req) {
  return isBrowserHttps(req) ? '; Secure' : '';
}

function setSessionCookie(res, id, req) {
  res.setHeader('Set-Cookie', `${sessionCookieName(req)}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${sessionCookieAttributes(req)}`);
}

function setNoStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

export function clearSessionCookie(res, req) {
  res.setHeader('Set-Cookie', `${sessionCookieName(req)}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${sessionCookieAttributes(req)}`);
}

/**
 * 会话查找严格按入口取自己的 Cookie 名，互不兜底：明文入口不读 HTTPS 专用会话，
 * HTTPS 入口也不读明文会话。两个名字对应的是两份独立登录态，登录、退出与过期都
 * 只作用于自己那一份——共用会话表也不会让对方在另一入口掉线。
 */
function readSessionId(req) {
  return readCookies(req.headers.cookie)[sessionCookieName(req)] || '';
}

function authenticateSession(req) {
  const id = readSessionId(req);
  if (!id) return null;
  const record = sessions.get(id);
  if (!record) return null;
  if (sessionExpired(record)) {
    sessions.delete(id);
    scheduleSessionFlush();
    return null;
  }
  record.lastActiveAt = Date.now();
  scheduleSessionFlush();
  return { kind: 'session', id };
}

function authenticateInternal(req) {
  const header = cleanText(req.headers.authorization);
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  const expected = Buffer.from(state.serviceToken);
  const actual = Buffer.from(token);
  if (!actual.length || actual.length !== expected.length) return null;
  try {
    return timingSafeEqual(actual, expected) ? { kind: 'internal' } : null;
  } catch {
    return null;
  }
}

function isProtectedPath(pathname) {
  return pathname === '/mcp'
    || pathname.startsWith('/mcp/')
    || pathname === '/api'
    || pathname.startsWith('/api/')
    || pathname === '/protoclaw'
    || pathname.startsWith('/protoclaw/');
}

function isAuthPublicPath(pathname) {
  return pathname === '/protoclaw/auth/status'
    || pathname === '/protoclaw/auth/login'
    // Shutdown performs its own same-origin and caller-capability checks.
    || pathname === '/protoclaw/shutdown';
}

// AGENTDEV_TRUSTED_ORIGINS：反向代理改写 Host 且无法透传时的显式受信来源
// （逗号分隔的完整来源，如 https://claw.example.com）。
const trustedOrigins = cleanText(process.env.AGENTDEV_TRUSTED_ORIGINS)
  .toLowerCase()
  .split(',')
  .map((item) => item.trim().replace(/\/+$/, ''))
  .filter(Boolean);

function firstForwardedValue(value) {
  return String(Array.isArray(value) ? value[0] : (value ?? '')).split(',')[0].trim();
}

function normalizedHost(host, protocol) {
  const value = String(host || '').toLowerCase().trim();
  if (!value) return '';
  // 归一化显式默认端口，使 example.com 与 example.com:443/:80 视为一致。
  if (protocol === 'https:' && value.endsWith(':443')) return value.slice(0, -4);
  if (protocol === 'http:' && value.endsWith(':80')) return value.slice(0, -3);
  return value;
}

export function requestHasSameOrigin(req) {
  const candidate = cleanText(req.headers.origin) || cleanText(req.headers.referer);
  if (!candidate) return false;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return false;
  }
  if (trustedOrigins.includes(`${url.protocol}//${url.host}`)) return true;
  // 直连内置 HTTPS 时本进程就是 TLS 终点：转发头由任意客户端自带，不能凭它放宽
  // 判定（否则声明 X-Forwarded-Host 就等于自证同源）。这里只认实际连接的事实：
  // 来源必须是 https，站点主机取自 Host 头。反向代理透传到这个端口的部署改用
  // AGENTDEV_TRUSTED_ORIGINS 显式声明。
  if (isDirectTlsRequest(req)) {
    return url.protocol === 'https:'
      && normalizedHost(url.host, url.protocol) === normalizedHost(cleanText(req.headers.host), url.protocol);
  }
  // 反向代理链下 TLS 已在代理终止，X-Forwarded-Proto 可能缺失，因此不比较
  // 协议：跨站页面的 Origin 主机不可能恰好等于站点主机，主机一致即可信。
  const expectedHost = firstForwardedValue(req.headers['x-forwarded-host']) || cleanText(req.headers.host);
  return normalizedHost(url.host, url.protocol) === normalizedHost(expectedHost, url.protocol);
}

export function isAuthEnabled() {
  return state.enabled === true;
}

// 与 authMiddleware 同一判定源：internal bearer token 或 session cookie。路由级
// 显式鉴权用此函数重验，不依赖中间件是否已写入 req.auth（鉴权未启用时
// 中间件直接放行，req.auth 为 undefined，路由的显式检查必须自行判定）。
export function resolveRequestAuth(req) {
  return authenticateInternal(req) || authenticateSession(req);
}

function isLocalDesktopHealthProbe(req, pathname) {
  if (req.method !== 'GET' || pathname !== '/protoclaw/health' || req.headers['x-claw-desktop-probe'] !== '1') {
    return false;
  }
  // This marker selects the probe, not a caller identity. Inspect the actual
  // socket, never req.ip or a forwarded address. Leave proxied health requests
  // on the existing authentication path.
  const { remoteAddress, localPort } = req.socket;
  return (remoteAddress === '127.0.0.1' || remoteAddress === '::ffff:127.0.0.1')
    && req.headers.host === `127.0.0.1:${localPort}`
    && !Object.keys(req.headers).some((name) => name === 'forwarded' || name.startsWith('x-forwarded-'));
}

export function authMiddleware(req, res, next) {
  const pathname = String(req.path || req.url || '').split('?')[0];
  if (isLocalDesktopHealthProbe(req, pathname)) {
    setNoStore(res);
    next();
    return;
  }
  if (!state.enabled || !isProtectedPath(pathname) || isAuthPublicPath(pathname)) {
    next();
    return;
  }

  const identity = authenticateInternal(req) || authenticateSession(req);
  if (!identity) {
    res.status(401).json({ ok: false, error: 'Authentication required', code: 'AUTH_REQUIRED' });
    return;
  }

  if (identity.kind === 'session' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !requestHasSameOrigin(req)) {
    const candidate = cleanText(req.headers.origin) || cleanText(req.headers.referer) || '(none)';
    const siteHost = firstForwardedValue(req.headers['x-forwarded-host']) || cleanText(req.headers.host) || '(none)';
    console.warn(`[auth] CSRF origin rejected: origin=${candidate} site=${siteHost} (check proxy Host/X-Forwarded headers or set AGENTDEV_TRUSTED_ORIGINS)`);
    res.status(403).json({ ok: false, error: 'Cross-origin request denied', code: 'CSRF_ORIGIN_REJECTED' });
    return;
  }
  req.auth = identity;
  next();
}

export function registerAuthRoutes(app, express) {
  app.get('/protoclaw/auth/status', (req, res) => {
    setNoStore(res);
    res.json({ ok: true, ...publicState(), authenticated: !state.enabled || Boolean(authenticateInternal(req) || authenticateSession(req)) });
  });

  app.post('/protoclaw/auth/login', express.json({ limit: '16kb' }), (req, res) => {
    setNoStore(res);
    const limit = checkLoginRateLimit(req);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfter || LOGIN_RETRY_AFTER_SEC));
      res.status(429).json({ ok: false, error: 'Too many login attempts', code: 'AUTH_RATE_LIMITED' });
      return;
    }
    if (!state.enabled) {
      res.json({ ok: true, authenticated: true, enabled: false });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const valid = verifyPassword(password, state.passwordSalt, state.passwordHash);
    if (!valid) {
      recordLoginFailure(req);
      res.status(401).json({ ok: false, error: 'Invalid password', code: 'AUTH_INVALID_CREDENTIALS' });
      return;
    }
    clearLoginFailures(req);
    setSessionCookie(res, createSession(), req);
    res.json({ ok: true, authenticated: true, enabled: true });
  });

  app.post('/protoclaw/auth/logout', (req, res) => {
    setNoStore(res);
    const identity = authenticateSession(req);
    if (state.enabled && identity?.kind !== 'session') {
      res.status(401).json({ ok: false, error: 'Authentication required', code: 'AUTH_REQUIRED' });
      return;
    }
    const id = readSessionId(req);
    if (id) sessions.delete(id);
    scheduleSessionFlush();
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.get('/protoclaw/auth/config', (req, res) => {
    setNoStore(res);
    if (state.enabled && !(authenticateInternal(req) || authenticateSession(req))) {
      res.status(401).json({ ok: false, error: 'Authentication required', code: 'AUTH_REQUIRED' });
      return;
    }
    res.json({ ok: true, ...publicState() });
  });

  app.put('/protoclaw/auth/config', express.json({ limit: '16kb' }), async (req, res, next) => {
    setNoStore(res);
    try {
      const identity = authenticateInternal(req) || authenticateSession(req);
      if (state.enabled && identity?.kind !== 'session') {
        res.status(401).json({ ok: false, error: 'Authentication required', code: 'AUTH_REQUIRED' });
        return;
      }
      const enabled = req.body?.enabled === true;
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const configured = Boolean(state.passwordHash && state.passwordSalt);
      if (enabled && !configured && password.length < PASSWORD_MIN_LENGTH) {
        res.status(400).json({ ok: false, error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, code: 'AUTH_PASSWORD_TOO_SHORT' });
        return;
      }
      if (password && password.length < PASSWORD_MIN_LENGTH) {
        res.status(400).json({ ok: false, error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters`, code: 'AUTH_PASSWORD_TOO_SHORT' });
        return;
      }
      if (password) {
        const hashed = hashPassword(password);
        state.passwordSalt = hashed.salt;
        state.passwordHash = hashed.hash;
        // 密码变更后作废全部旧会话，防止旧登录态继续使用。
        sessions.clear();
        scheduleSessionFlush();
      }
      if (!enabled && !password && !state.passwordHash) {
        state.passwordSalt = '';
        state.passwordHash = '';
      }
      if (enabled && !state.passwordHash) {
        res.status(400).json({ ok: false, error: 'A password is required before enabling protection', code: 'AUTH_PASSWORD_REQUIRED' });
        return;
      }
      if (!enabled) {
        sessions.clear();
        scheduleSessionFlush();
      }
      state.enabled = enabled;
      await persistState();
      if (enabled) setSessionCookie(res, createSession(), req);
      else clearSessionCookie(res, req);
      res.json({ ok: true, ...publicState(), authenticated: true });
    } catch (error) {
      next(error);
    }
  });
}

export function getInternalAuthToken() {
  return state.serviceToken;
}

// 机器对机器通道（外部 runtime 注册协议）鉴权：无条件要求 internal bearer
// token，不受登录保护开关影响——与 ViewerWorker TCP 控制通道同口径。
export function authenticateInternalToken(req) {
  return authenticateInternal(req) !== null;
}

export function getAuthStateForTest() {
  return { ...publicState() };
}

// Test fixture teardown, after closing HTTP ingress. Do not let a pending
// debounce recreate the temporary data root after the fixture removes it.
export async function stopAuthPersistenceForTest() {
  clearTimeout(sessionFlushTimer);
  sessionFlushTimer = null;
  await Promise.all([writeChain, sessionWriteChain]);
}

// In-memory toggle for tests: never persists, always restore in finally.
export function setAuthEnabledForTest(enabled) {
  const previous = state.enabled;
  state.enabled = enabled === true;
  return previous;
}

export const AUTH_PASSWORD_MIN_LENGTH = PASSWORD_MIN_LENGTH;
