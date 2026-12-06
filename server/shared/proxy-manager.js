/**
 * Global Proxy Manager
 *
 * Node.js built-in fetch (undici) does NOT respect HTTP_PROXY / HTTPS_PROXY
 * env vars or the Windows system proxy by default. This module provides a
 * centralised way to configure a proxy that affects:
 *
 *   1. HTTP requests using the process-wide Undici dispatcher
 *   2. Future child processes that honor HTTP(S)_PROXY
 *   3. Running local Agent hosts via the proxy-config-changed IPC message
 *
 * Loopback traffic is always excluded. Claw proxies its public /api routes to
 * a ViewerWorker on 127.0.0.1 and that internal control plane must never be
 * sent through a desktop HTTP proxy.
 *
 * Config is persisted in ~/.agentdev/AgentDevClaw/proxy-config.json
 */

import { execSync } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { TRANSFORM_MODEL_TIMEOUT_MS } from '@agentdevjs/core';
import { USER_DATA_ROOT } from './constants.js';

const _require = createRequire(import.meta.url);
const _undici = _require('undici');
const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1'];
const PROXY_CONNECT_TIMEOUT_MS = 10_000;
// 非流式请求（transform 摘要走 noStream）的响应头要等服务端生成完整个结果才
// 发出，headersTimeout 事实上是"非流式总等待预算"，须与框架 transform 预算
// （TRANSFORM_MODEL_TIMEOUT_MS）对齐；流式请求的响应头在服务端受理后即刻到达，
// 不受该值影响。bodyTimeout 是 undici 层流式 chunk 间隔的兜底，锚定同一常量
// （保底层垫在最大可配 idle 预算之下，preset/实例级覆盖不会被这层提前掐断），
// 与框架侧 http-client 保持一致。
const PROXY_HEADERS_TIMEOUT_MS = TRANSFORM_MODEL_TIMEOUT_MS;
const PROXY_BODY_TIMEOUT_MS = TRANSFORM_MODEL_TIMEOUT_MS;
const ORIGINAL_NO_PROXY = {
  upper: process.env.NO_PROXY,
  lower: process.env.no_proxy,
};

const PROXY_CONFIG_PATH = path.join(USER_DATA_ROOT, 'proxy-config.json');

// ── State ────────────────────────────────────────────────────────

let _appliedProxyUrl = null;   // The proxy URL currently applied (or null)
let _managedDispatcher = null;

function closeManagedDispatcher(dispatcher) {
  if (!dispatcher) return;
  Promise.resolve(dispatcher.close?.()).catch((error) => {
    console.warn(`[Proxy] Failed to close previous dispatcher: ${error.message}`);
  });
}

function restoreNoProxyEnvironment() {
  if (ORIGINAL_NO_PROXY.upper == null) delete process.env.NO_PROXY;
  else process.env.NO_PROXY = ORIGINAL_NO_PROXY.upper;
  if (ORIGINAL_NO_PROXY.lower == null) delete process.env.no_proxy;
  else process.env.no_proxy = ORIGINAL_NO_PROXY.lower;
}

/**
 * Merge NO_PROXY values while guaranteeing the Claw/Viewer loopback hosts.
 */
export function buildNoProxyValue(...values) {
  const entries = [];
  const seen = new Set();
  for (const value of [...values, LOOPBACK_NO_PROXY.join(',')]) {
    for (const raw of String(value || '').split(/[\s,]+/)) {
      const entry = raw.trim();
      const key = entry.toLowerCase();
      if (!entry || seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
  }
  return entries.join(',');
}

/**
 * Dispatcher 超时策略（纯函数，便于测试锁定与框架侧对齐关系）。
 */
export function buildProxyDispatcherOptions() {
  return {
    headersTimeout: PROXY_HEADERS_TIMEOUT_MS,
    bodyTimeout: PROXY_BODY_TIMEOUT_MS,
    connect: { timeout: PROXY_CONNECT_TIMEOUT_MS },
  };
}

/**
 * Create a dispatcher that proxies external requests and bypasses loopback.
 */
export function createProxyDispatcher(url, noProxy = '') {
  return new _undici.EnvHttpProxyAgent({
    httpProxy: url,
    httpsProxy: url,
    noProxy: buildNoProxyValue(noProxy),
    ...buildProxyDispatcherOptions(),
  });
}

// ── Config persistence ───────────────────────────────────────────

/**
 * Read proxy config.
 * @returns {{ enabled: boolean, url: string }}
 */
export function getProxyConfig() {
  try {
    const raw = readFileSync(PROXY_CONFIG_PATH, 'utf-8');
    const data = JSON.parse(raw);
    const proxy = data?.proxy;
    return {
      enabled: !!(proxy?.enabled),
      url: typeof proxy?.url === 'string' ? proxy.url.trim() : '',
    };
  } catch {
    return { enabled: false, url: '' };
  }
}

/**
 * Save proxy config.
 * @param {{ enabled: boolean, url: string }} proxyConfig
 */
function saveProxyConfig(proxyConfig) {
  mkdirSync(USER_DATA_ROOT, { recursive: true });
  writeFileSync(PROXY_CONFIG_PATH, JSON.stringify({ proxy: proxyConfig }, null, 2), 'utf-8');
}

// ── System proxy detection ───────────────────────────────────────

/**
 * Detect system proxy from env vars and Windows registry.
 * @returns {{ url: string|null, source: string }}
 */
export function detectSystemProxy() {
  // 1. Environment variables
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy;
  if (envProxy) {
    return { url: envProxy, source: 'env' };
  }

  // 2. Windows registry
  if (process.platform === 'win32') {
    try {
      const regOut = execSync(
        'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable',
        { encoding: 'utf-8', timeout: 3000 }
      );
      const enableMatch = regOut.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
      if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) {
        return { url: null, source: 'registry' };
      }

      const serverOut = execSync(
        'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer',
        { encoding: 'utf-8', timeout: 3000 }
      );
      const serverMatch = serverOut.match(/ProxyServer\s+REG_SZ\s+(.+)/);
      if (!serverMatch) return { url: null, source: 'registry' };

      const raw = serverMatch[1].trim();
      // ProxyServer can be "127.0.0.1:7890" or "http=...;https=..."
      const parts = raw.split(';');
      for (const part of parts) {
        const eqIdx = part.indexOf('=');
        const proto = eqIdx >= 0 ? part.slice(0, eqIdx).toLowerCase() : '';
        const addr = eqIdx >= 0 ? part.slice(eqIdx + 1) : part;
        if (proto === 'https' || proto === '') {
          return { url: addr.startsWith('http') ? addr : `http://${addr}`, source: 'registry' };
        }
      }
      // Fallback: first entry
      const first = parts[0];
      const addr = first.includes('=') ? first.split('=')[1] : first;
      return { url: addr.startsWith('http') ? addr : `http://${addr}`, source: 'registry' };
    } catch {
      return { url: null, source: 'registry' };
    }
  }

  // 3. macOS / Linux: no standard system proxy mechanism beyond env vars
  return { url: null, source: 'none' };
}

// ── Apply / Remove ───────────────────────────────────────────────

export const PROXY_CONFIG_CHANGED = 'proxy-config-changed';
export const PROXY_CONFIG_APPLIED = 'proxy-config-applied';

function prepareProxyConfig({ enabled, url }) {
  if (!enabled || !url) return {
    url: null,
    dispatcher: new _undici.Agent({
      ...buildProxyDispatcherOptions(),
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 300_000,
      connections: 50,
      pipelining: 1,
    }),
  };
  const noProxy = buildNoProxyValue(ORIGINAL_NO_PROXY.upper, ORIGINAL_NO_PROXY.lower);
  try {
    return { url, dispatcher: createProxyDispatcher(url, noProxy), noProxy };
  } catch {
    throw Object.assign(new Error('Invalid proxy URL'), { code: 'INVALID_PROXY_URL' });
  }
}

export function saveAndApplyProxyConfig(config) {
  const proxy = prepareProxyConfig(config);
  try {
    saveProxyConfig(config);
  } catch (error) {
    closeManagedDispatcher(proxy.dispatcher);
    throw error;
  }
  installProxyConfig(proxy);
}

export function applyProxy(config) {
  installProxyConfig(prepareProxyConfig(config));
}

export function initializeProxy(config = getProxyConfig()) {
  try {
    applyProxy(config);
  } catch (error) {
    if (error.code !== 'INVALID_PROXY_URL') throw error;
    console.warn('[Proxy] Invalid saved or inherited proxy URL. Starting without a proxy.');
    applyProxy({ enabled: false });
  }
}

function installProxyConfig({ url, dispatcher, noProxy }) {
  _undici.setGlobalDispatcher(dispatcher);
  const previousDispatcher = _managedDispatcher;
  _managedDispatcher = dispatcher;
  _appliedProxyUrl = url;

  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
    if (url) process.env[key] = url;
    else delete process.env[key];
  }
  if (url) {
    process.env.NO_PROXY = noProxy;
    process.env.no_proxy = noProxy;
  } else {
    restoreNoProxyEnvironment();
  }

  // close() stops accepting new work but lets in-flight responses finish.
  closeManagedDispatcher(previousDispatcher);
  console.log(url ? '[Proxy] Enabled.' : '[Proxy] Disabled — requests go direct.');
}

/**
 * Returns the proxy URL currently applied (or null if none).
 */
export function getActiveProxyUrl() {
  return _appliedProxyUrl;
}

// ── Connectivity test ────────────────────────────────────────────

/**
 * Test proxy connectivity by making a request through it.
 *
 * Pass proxyUrl to test a specific proxy address (e.g. the draft URL in the
 * settings panel before it has been saved/applied). When omitted, the request
 * goes through the active global proxy (or direct if none is active).
 *
 * @param {string} testUrl - URL to fetch through the proxy
 * @param {string|null} proxyUrl - proxy address to test through
 * @returns {{ ok: boolean, statusCode: number, durationMs: number, error: string|null }}
 */
export async function testProxyConnectivity(testUrl = 'https://chatgpt.com/backend-api/codex/responses', proxyUrl = null) {
  const start = Date.now();
  const dispatcher = proxyUrl ? createProxyDispatcher(proxyUrl) : null;
  try {
    const fetchOptions = { method: 'GET', signal: AbortSignal.timeout(12000) };
    if (dispatcher) {
      fetchOptions.dispatcher = dispatcher;
    }
    // undici.fetch so the one-off dispatcher is honoured regardless of the
    // Node version's handling of the dispatcher option on global fetch.
    const doFetch = dispatcher ? _undici.fetch : fetch;
    const resp = await doFetch(testUrl, fetchOptions);
    return {
      ok: resp.status < 500,
      statusCode: resp.status,
      durationMs: Date.now() - start,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 0,
      durationMs: Date.now() - start,
      error: err.message || String(err),
      errorCode: err?.cause?.code || err?.code || null,
      phase: err?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT'
        ? 'response_headers'
        : (err?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT' ? 'connect' : 'request'),
    };
  } finally {
    closeManagedDispatcher(dispatcher);
  }
}
