/**
 * Codex 账号额度（用量限额）查询。
 *
 * 数据来源对齐 codex-rs 的 ChatGPT 后端客户端（backend-client/src/client/
 * rate_limit_resets.rs：PathStyle::ChatGptApi → {base_url}/wham/usage）。
 * 请求只需 OAuth access_token 与 ChatGPT-Account-ID（由 token JWT 解出，经
 * buildCodexOAuthHeaders 生成），User-Agent 沿用 Codex CLI 默认的 originator。
 *
 * 响应字段口径见 codex-backend-openapi-models：
 *   plan_type
 *   rate_limit: { allowed, limit_reached, primary_window, secondary_window }
 *     window: { used_percent, limit_window_seconds, reset_at (unix 秒) }
 *   credits: { has_credits, unlimited, balance }
 *   rate_limit_reset_credits: { available_count }
 *   rate_limit_reached_type: { type }
 *
 * 本模块把上游响应映射为前端展示所需的最小结构；不返回任何 token。
 */

import { fetchWithRetry } from './shared/fetch-retry.js';
import {
  buildCodexOAuthHeaders,
  readTokensSync,
  refreshTokens,
  deleteTokens,
  preflightRefreshTokens,
} from './oauth-codex.js';

const CHATGPT_API_BASE_URL = 'https://chatgpt.com/backend-api';
const CODEX_USAGE_URL = `${CHATGPT_API_BASE_URL}/wham/usage`;
// codex-rs login/src/auth/default_client.rs 的 DEFAULT_ORIGINATOR；Upstream
// 客户端没有设置显式 UA 时回落为 codex-cli，这里用同族默认值。
const CODEX_USER_AGENT = 'codex_cli_rs';

function finiteNumber(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function mapWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const usedPercent = finiteNumber(raw.used_percent);
  if (usedPercent === null) return null;
  return {
    usedPercent,
    windowSeconds: finiteNumber(raw.limit_window_seconds),
    resetAt: finiteNumber(raw.reset_at),
  };
}

/**
 * 把 /wham/usage 原始响应映射为前端契约。纯函数，便于测试与字段对齐。
 */
export function mapCodexUsagePayload(raw) {
  const planType = typeof raw?.plan_type === 'string' && raw.plan_type.trim()
    ? raw.plan_type.trim()
    : null;

  const rateLimitRaw = raw?.rate_limit && typeof raw.rate_limit === 'object' ? raw.rate_limit : null;
  const rateLimit = rateLimitRaw ? {
    allowed: typeof rateLimitRaw.allowed === 'boolean' ? rateLimitRaw.allowed : null,
    limitReached: rateLimitRaw.limit_reached === true,
    primary: mapWindow(rateLimitRaw.primary_window),
    secondary: mapWindow(rateLimitRaw.secondary_window),
  } : null;

  const reachedRaw = raw?.rate_limit_reached_type;
  const rateLimitReachedType = typeof reachedRaw?.type === 'string' && reachedRaw.type.trim()
    ? reachedRaw.type.trim()
    : null;

  const creditsRaw = raw?.credits && typeof raw.credits === 'object' ? raw.credits : null;
  const credits = creditsRaw ? {
    hasCredits: creditsRaw.has_credits === true,
    unlimited: creditsRaw.unlimited === true,
    balance: creditsRaw.balance == null ? null : String(creditsRaw.balance),
  } : null;

  const resetCreditsCount = finiteNumber(raw?.rate_limit_reset_credits?.available_count);

  return {
    planType,
    rateLimit,
    rateLimitReachedType,
    resetCredits: resetCreditsCount === null ? null : { availableCount: resetCreditsCount },
    credits,
  };
}

/**
 * 请求 ChatGPT 后端用量接口并解析。
 * 返回 { usage } 或 { error, status }（401 表示凭证需要刷新/重登，由上层处理）。
 */
export async function fetchCodexUsage(accessToken, fetchImpl = globalThis.fetch) {
  if (!accessToken) {
    return { error: 'missing_access_token', status: 401 };
  }
  let response;
  try {
    response = await fetchWithRetry(
      CODEX_USAGE_URL,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...Object.fromEntries(buildCodexOAuthHeaders(accessToken).map((header) => [header.key, header.value])),
          'User-Agent': CODEX_USER_AGENT,
          Accept: 'application/json',
        },
      },
      { operation: 'Codex usage request', fetchImpl },
    );
  } catch (error) {
    return { error: error?.message || 'Codex usage request failed: network error', status: 502 };
  }

  if (response.status === 401 || response.status === 403) {
    return { error: 'unauthorized', status: 401 };
  }
  if (!response.ok) {
    return { error: `Codex usage request failed: ${response.status}`, status: response.status };
  }

  const raw = await response.json().catch(() => null);
  if (!raw || typeof raw !== 'object') {
    return { error: 'Codex usage response is not valid JSON', status: 502 };
  }
  return { usage: mapCodexUsagePayload(raw) };
}

/**
 * 查询一个账号槽位的额度。token 到期先走既有 preflight 刷新；上游返回 401
 * 时强制刷新一次并重试（access token 提前失效的场景）。刷新失败且被判定为
 * 永久失效（reloginRequired）时清理 token，与既有刷新链路同口径。
 */
export async function getCodexAccountUsage(providerName, { fetchImpl = globalThis.fetch } = {}) {
  let tokens = readTokensSync(providerName);
  if (!tokens) return { error: 'not_logged_in', status: 404 };

  await preflightRefreshTokens(providerName);
  tokens = readTokensSync(providerName);
  if (!tokens) return { error: 'not_logged_in', status: 404 };

  let result = await fetchCodexUsage(tokens.access_token, fetchImpl);
  if (result.status === 401) {
    let refreshed = null;
    try {
      refreshed = await refreshTokens(providerName, tokens.refresh_token, tokens.clientId);
    } catch (error) {
      if (error?.reloginRequired) deleteTokens(providerName);
    }
    if (refreshed?.access_token) {
      result = await fetchCodexUsage(refreshed.access_token, fetchImpl);
    }
  }

  if (result.usage) {
    return {
      providerName,
      fetchedAt: new Date().toISOString(),
      ...result.usage,
    };
  }
  return result;
}
