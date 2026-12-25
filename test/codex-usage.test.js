/**
 * Codex 账号额度查询（server/codex-usage.js + routes/oauth-codex.js usage 端点）测试
 *
 * 覆盖的契约：
 * - 请求形状对齐 codex-rs ChatGPT 后端客户端：GET {chatgpt}/backend-api/wham/usage，
 *   带 OAuth Bearer、ChatGPT-Account-ID（由 token JWT 解出）与 codex User-Agent
 * - 响应映射：plan_type / primary_window / secondary_window / reset credits / credits /
 *   rate_limit_reached_type；缺失或 null 字段不炸、返回 null
 * - 失败：401/403 统一为 unauthorized（供上层刷新重试）；4xx 不重试、429 不重试、
 *   5xx 重试后透传状态；网络错误与非 JSON 映射为 502
 * - getCodexAccountUsage：无 token 返回 404；401 后强制刷新一次并重试成功；
 *   刷新被判定永久失效（invalid_grant）时清理 token 并返回 401
 * - 路由：GET /protoclaw/oauth/codex/accounts/:providerName/usage
 *
 * 数据隔离：AGENTDEV_DATA_DIR 指向临时目录，必须在任何 server 模块 import 之前设置。
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'path';

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'claw-codex-usage-'));
process.env.AGENTDEV_DATA_DIR = DATA_DIR;
process.env.AGENTDEV_FETCH_RETRY_BASE_DELAY_MS = '0';
const TOKENS_DIR = path.join(DATA_DIR, 'oauth-tokens');

const express = (await import('express')).default;
const { fetchCodexUsage, mapCodexUsagePayload, getCodexAccountUsage } = await import('../server/codex-usage.js');
const { setupOAuthCodexRoutes } = await import('../server/routes/oauth-codex.js');

// ── helpers ────────────────────────────────────────────────────────

function writeTokenFile(slotName, accessToken = 'fake-opaque-token', refreshToken = 'rt') {
  mkdirSync(TOKENS_DIR, { recursive: true });
  const file = path.join(TOKENS_DIR, `${slotName}.json`);
  writeFileSync(file, JSON.stringify({
    access_token: accessToken,
    refresh_token: refreshToken,
    last_refresh: new Date().toISOString(),
    clientId: 'app_test',
  }), 'utf8');
  return file;
}

function resetState() {
  rmSync(TOKENS_DIR, { recursive: true, force: true });
}

// Minimal JWT so buildCodexOAuthHeaders can attach the account-id header.
// 无 exp 声明的 access_token：isTokenRefreshDue 只看 last_refresh 年龄（刚写入 → 不刷新）。
function makeAccessToken(accountId = 'acct-123') {
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `x.${enc({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })}.y`;
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function usageFixture() {
  return {
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 120, reset_at: 1735689720 },
      secondary_window: { used_percent: 5, limit_window_seconds: 604800, reset_after_seconds: 43200, reset_at: 1735736400 },
    },
    credits: { has_credits: false, unlimited: false, balance: null },
    rate_limit_reset_credits: { available_count: 3 },
    rate_limit_reached_type: { type: 'rate_limit_reached' },
    account_id: 'acct-123',
    user_id: 'user-123',
  };
}

// ── fetchCodexUsage：请求形态 ──────────────────────────────────────

describe('fetchCodexUsage request shape', () => {
  it('requests /backend-api/wham/usage with bearer, account id and codex UA', async () => {
    let seenUrl = '';
    let seenHeaders = null;
    const fetchImpl = async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return jsonResponse(200, usageFixture());
    };
    const token = makeAccessToken('acct-123');
    const result = await fetchCodexUsage(token, fetchImpl);

    assert.equal(seenUrl, 'https://chatgpt.com/backend-api/wham/usage');
    assert.equal(seenHeaders.Authorization, `Bearer ${token}`);
    assert.equal(seenHeaders['ChatGPT-Account-ID'], 'acct-123');
    assert.equal(seenHeaders['User-Agent'], 'codex_cli_rs');
    assert.equal(result.usage.planType, 'plus');
    assert.ok(!('accessToken' in result) && !('usage' in result.usage), '响应不得回传 token');
  });
});

// ── mapCodexUsagePayload：字段映射与容错 ────────────────────────────

describe('mapCodexUsagePayload', () => {
  it('maps plan, windows, reset credits, credits and reached type', () => {
    const mapped = mapCodexUsagePayload(usageFixture());
    assert.deepEqual(mapped, {
      planType: 'plus',
      rateLimit: {
        allowed: true,
        limitReached: false,
        primary: { usedPercent: 42, windowSeconds: 18000, resetAt: 1735689720 },
        secondary: { usedPercent: 5, windowSeconds: 604800, resetAt: 1735736400 },
      },
      rateLimitReachedType: 'rate_limit_reached',
      resetCredits: { availableCount: 3 },
      credits: { hasCredits: false, unlimited: false, balance: null },
    });
  });

  it('tolerates null / missing fields without throwing', () => {
    const mapped = mapCodexUsagePayload({ plan_type: 'team', rate_limit: null });
    assert.deepEqual(mapped, {
      planType: 'team',
      rateLimit: null,
      rateLimitReachedType: null,
      resetCredits: null,
      credits: null,
    });
    const empty = mapCodexUsagePayload({});
    assert.equal(empty.planType, null);
    assert.equal(empty.rateLimit, null);
  });

  it('maps credits balance, limit badge and partial windows', () => {
    const mapped = mapCodexUsagePayload({
      plan_type: 'business',
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, limit_window_seconds: 3600, reset_at: 1735689720 },
      },
      credits: { has_credits: true, unlimited: true, balance: '12.5' },
    });
    assert.equal(mapped.rateLimit.allowed, false);
    assert.equal(mapped.rateLimit.limitReached, true);
    assert.deepEqual(mapped.rateLimit.primary, { usedPercent: 100, windowSeconds: 3600, resetAt: 1735689720 });
    assert.equal(mapped.rateLimit.secondary, null);
    assert.deepEqual(mapped.credits, { hasCredits: true, unlimited: true, balance: '12.5' });
  });
});

// ── fetchCodexUsage：失败映射 ──────────────────────────────────────

describe('fetchCodexUsage failures', () => {
  it('maps 401 and 403 to unauthorized for the refresh path', async () => {
    for (const status of [401, 403]) {
      const result = await fetchCodexUsage('tok', async () => jsonResponse(status, { error: 'nope' }));
      assert.deepEqual(result, { error: 'unauthorized', status: 401 });
    }
  });

  it('does not retry 4xx or 429 and passes the upstream status through', async () => {
    for (const status of [400, 429]) {
      let calls = 0;
      const result = await fetchCodexUsage('tok', async () => {
        calls += 1;
        return jsonResponse(status, {});
      });
      assert.equal(result.status, status);
      assert.match(result.error, new RegExp(String(status)));
      assert.equal(calls, 1, `${status} 必须只请求一次`);
    }
  });

  it('retries transient 5xx and surfaces the final status', async () => {
    let calls = 0;
    const result = await fetchCodexUsage('tok', async () => {
      calls += 1;
      return jsonResponse(503, {});
    });
    assert.equal(result.status, 503);
    assert.equal(calls, 3);
  });

  it('maps network errors and non-JSON bodies to 502', async () => {
    const network = await fetchCodexUsage('tok', async () => {
      const error = new TypeError('fetch failed');
      error.cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
      throw error;
    });
    assert.equal(network.status, 502);

    const invalid = await fetchCodexUsage('tok', async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('bad json'); },
    }));
    assert.equal(invalid.status, 502);
  });

  it('returns 401 without a token without hitting the network', async () => {
    let calls = 0;
    const result = await fetchCodexUsage('', async () => { calls += 1; return jsonResponse(200, {}); });
    assert.deepEqual(result, { error: 'missing_access_token', status: 401 });
    assert.equal(calls, 0);
  });
});

// ── getCodexAccountUsage：token 生命周期 ───────────────────────────

describe('getCodexAccountUsage', () => {
  before(() => resetState());
  after(() => resetState());

  it('returns 404 when the slot has no token', async () => {
    resetState();
    const result = await getCodexAccountUsage('ghost-slot', { fetchImpl: async () => jsonResponse(200, {}) });
    assert.deepEqual(result, { error: 'not_logged_in', status: 404 });
  });

  it('returns usage with providerName and fetchedAt for a logged-in slot', async () => {
    resetState();
    writeTokenFile('codex-account-1', makeAccessToken('acct-1'));
    let seenAuth = '';
    const result = await getCodexAccountUsage('codex-account-1', {
      fetchImpl: async (_url, init) => {
        seenAuth = init.headers.Authorization;
        return jsonResponse(200, usageFixture());
      },
    });
    assert.match(seenAuth, /^Bearer x\./);
    assert.equal(result.providerName, 'codex-account-1');
    assert.equal(result.planType, 'plus');
    assert.ok(typeof result.fetchedAt === 'string' && !Number.isNaN(Date.parse(result.fetchedAt)));
    assert.equal(result.rateLimit.primary.usedPercent, 42);
  });

  it('refreshes once on 401 and retries with the new access token', async () => {
    resetState();
    const initialToken = makeAccessToken('acct-1');
    writeTokenFile('codex-account-1', initialToken, 'rt-old');
    const originalFetch = globalThis.fetch;
    const tokenRequests = [];
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://auth.openai.com/oauth/token');
      tokenRequests.push(String(init.body));
      return jsonResponse(200, { access_token: 'refreshed-access-token', refresh_token: 'rt-new' });
    };
    try {
      const seenAuths = [];
      const result = await getCodexAccountUsage('codex-account-1', {
        fetchImpl: async (_url, init) => {
          seenAuths.push(init.headers.Authorization);
          return seenAuths.length === 1
            ? jsonResponse(401, { error: 'unauthorized' })
            : jsonResponse(200, usageFixture());
        },
      });
      assert.deepEqual(seenAuths, [`Bearer ${initialToken}`, 'Bearer refreshed-access-token']);
      assert.equal(tokenRequests.length, 1, '401 只触发一次强制刷新');
      assert.match(tokenRequests[0], /refresh_token=rt-old/);
      assert.equal(result.planType, 'plus');
      const stored = JSON.parse(readFileSync(path.join(TOKENS_DIR, 'codex-account-1.json'), 'utf8'));
      assert.equal(stored.access_token, 'refreshed-access-token');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('clears the token when the forced refresh is permanently rejected', async () => {
    resetState();
    const tokenFile = writeTokenFile('codex-account-1', makeAccessToken('acct-1'), 'rt-dead');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => jsonResponse(400, { error: 'invalid_grant' });
    try {
      const result = await getCodexAccountUsage('codex-account-1', {
        fetchImpl: async () => jsonResponse(401, {}),
      });
      assert.deepEqual(result, { error: 'unauthorized', status: 401 });
      assert.equal(existsSync(tokenFile), false, '永久失效的 refresh_token 必须清理 token 文件');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// ── 路由：GET /accounts/:providerName/usage ────────────────────────

describe('codex usage route', () => {
  let server;
  let baseUrl;
  let originalFetch;

  before(async () => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url) === 'https://chatgpt.com/backend-api/wham/usage') {
        return jsonResponse(200, usageFixture());
      }
      return originalFetch(url, init);
    };
    const app = express();
    setupOAuthCodexRoutes(app, express);
    server = await listenHttp(app);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
    resetState();
  });

  it('returns mapped usage for a logged-in account', async () => {
    resetState();
    writeTokenFile('codex-account-1');
    const resp = await fetch(`${baseUrl}/protoclaw/oauth/codex/accounts/codex-account-1/usage`);
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.providerName, 'codex-account-1');
    assert.equal(data.planType, 'plus');
    assert.equal(data.rateLimit.primary.usedPercent, 42);
    assert.equal(data.rateLimit.secondary.windowSeconds, 604800);
    assert.equal(data.resetCredits.availableCount, 3);
  });

  it('returns 404 for a slot without a token', async () => {
    const resp = await fetch(`${baseUrl}/protoclaw/oauth/codex/accounts/ghost-slot/usage`);
    assert.equal(resp.status, 404);
    const data = await resp.json();
    assert.equal(data.error, 'not_logged_in');
  });
});
