import { stat } from 'node:fs/promises';
import { segmentGeneration } from './thread-transcript.js';
import { readThreadMembershipSnapshot } from '../shared/thread-membership.js';
import {
  collectThreadConversationSearchRecords,
  synchronizeThreadConversationSearchIndex,
} from '../shared/thread-conversation-search-store.js';

const MAX_RESULTS = 50;
const MAX_MATCHES_PER_THREAD = 12;
// 服务就绪后延迟预热索引，避免慢启动时与必要初始化争用资源。
const DEFAULT_WARMUP_DELAY_MS = 10_000;

// 搜索域分流：搜对话正文还是工具调用，由调用方显式指定，不做隐式全搜。
export const DOMAIN_ROLES = {
  conversation: ['user', 'assistant'],
  tooling: ['tool', 'tool-call'],
};

// 索引文本截断（按角色）：user/assistant 是检索主力，保留长前缀；工具结果
// 与注入类是体量噪音主力，只保留定位所需前缀。截断行尾部带 [truncated N]。
const TEXT_LIMIT_BY_ROLE = { user: 8000, assistant: 8000, tool: 1200, system: 1200 };
const TOOL_CALL_ARGS_LIMIT = 1200;

function clipIndexText(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…[truncated ${text.length}]` : text;
}

function clean(value) { return typeof value === 'string' ? value.trim() : ''; }
function safeId(value) { const id = clean(value); return id && /^[A-Za-z0-9._-]+$/.test(id) ? id : ''; }
function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.filter((part) => part?.type === 'text').map((part) => part.text || '').join('\n');
  return '';
}
function queryTerms(query) { return [...new Set(clean(query).toLocaleLowerCase().split(' ').map((term) => term.trim()).filter(Boolean))]; }

export function searchThreadConversations(records, query, { domain = 'conversation', limit = MAX_RESULTS, offset = 0, scope = 'all', from, to, excludeThreadId, excludeSession } = {}) {
  const parseDateBound = (value, endOfDay = false) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    const raw = value.trim();
    const normalized = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw)
      ? `${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`
      : raw;
    const timestamp = Date.parse(normalized);
    return Number.isFinite(timestamp) ? timestamp : null;
  };
  const fromTime = parseDateBound(from);
  const toTime = parseDateBound(to, true);
  if (typeof from === 'string' && from.trim() && fromTime === null) throw new TypeError('from must be a valid ISO date/time');
  if (typeof to === 'string' && to.trim() && toTime === null) throw new TypeError('to must be a valid ISO date/time');
  if (fromTime !== null && toTime !== null && fromTime > toTime) throw new TypeError('from must not be later than to');
  const terms = queryTerms(query);
  if (!terms.length) return { query: '', total: 0, results: [] };
  const roleSet = new Set(DOMAIN_ROLES[domain] || DOMAIN_ROLES.conversation);
  const groupByKey = new Map();
  for (const record of records) {
    if (excludeThreadId && clean(record.threadId) === excludeThreadId) continue;
    if (excludeSession && excludeSession.agentId === clean(record.agentId) && excludeSession.sessionId === clean(record.sessionId)) continue;
    const recordTime = Date.parse(String(record.updatedAt || ''));
    if (fromTime !== null && (!Number.isFinite(recordTime) || recordTime < fromTime)) continue;
    if (toTime !== null && (!Number.isFinite(recordTime) || recordTime > toTime)) continue;
    if (scope === 'main' && record.archived === true) continue;
    if (scope === 'archived' && record.archived !== true) continue;
    const actualThreadId = clean(record.threadId);
    const groupKey = actualThreadId || `session:${record.agentId}/${record.sessionId}`;
    let group = groupByKey.get(groupKey);
    if (!group) {
      group = { threadId: actualThreadId || null, agentId: record.agentId, title: record.threadTitle || record.title || '', updatedAt: record.updatedAt || '', archived: record.archived === true, matches: [] };
      groupByKey.set(groupKey, group);
    } else {
      if (String(record.updatedAt || '') > String(group.updatedAt || '')) group.updatedAt = record.updatedAt;
      if (record.archived !== true) group.archived = false;
      if (!group.title && (record.threadTitle || record.title)) group.title = record.threadTitle || record.title;
    }
    for (const message of record.messages || []) {
      if (!roleSet.has(message.role)) continue;
      // 重放副本不参与命中：trim 接续会把前代消息带进 successor，同一内容
      // 在前代的索引里已经可搜，重放段重复命中只会制造噪音（账目已标记）。
      if (message.replayed === true) continue;
      const text = clean(message.text);
      const lower = text.toLocaleLowerCase();
      if (!terms.every((term) => lower.includes(term))) continue;
      if (group.matches.length >= MAX_MATCHES_PER_THREAD) continue;
      const first = Math.min(...terms.map((term) => lower.indexOf(term)));
      const start = Math.max(0, first - 100);
      const end = Math.min(text.length, first + Math.max(...terms.map((term) => term.length)) + 180);
      group.matches.push({
        role: message.role,
        kind: message.kind,
        snippet: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
        source: { agentId: record.agentId, sessionId: record.sessionId, turn: message.turn ?? null, messageIndex: message.messageIndex },
        timestamp: message.timestamp ?? null,
      });
    }
  }
  const allResults = [...groupByKey.values()].filter((group) => group.matches.length)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(a.threadId || '').localeCompare(String(b.threadId || '')));
  const requestedLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : MAX_RESULTS;
  const safeOffset = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.floor(Number(offset)) : 0;
  const results = allResults.slice(safeOffset, safeOffset + Math.min(requestedLimit, MAX_RESULTS));
  return { query, total: allResults.length, results, offset: safeOffset, requestedLimit, maxResults: MAX_RESULTS, limitCapped: requestedLimit > MAX_RESULTS };
}

export function extractSearchableMessages(messages, enriched) {
  const rows = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index] || {};
    const timestamp = Number.isFinite(enriched?.[index]?.timestamp) ? enriched[index].timestamp : null;
    const role = clean(message.role);
    const text = messageText(message);
    if (text.trim() && ['user', 'assistant', 'tool', 'system'].includes(role)) {
      rows.push({
        role,
        kind: message.tag?.kind || message.tag || null,
        text: clipIndexText(text, TEXT_LIMIT_BY_ROLE[role] || 1200),
        turn: message.turn ?? null,
        messageIndex: index,
        timestamp,
      });
    }
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      const argsText = clipIndexText(JSON.stringify(call.args ?? call.arguments ?? {}), TOOL_CALL_ARGS_LIMIT);
      rows.push({
        role: 'tool-call',
        kind: 'tool-call',
        text: `${clean(call.name)} ${argsText}`.trim(),
        turn: message.turn ?? null,
        messageIndex: index,
        timestamp,
      });
    }
  }
  return rows;
}

/**
 * 按 handoff 账目把重放段的行标记为 replayed。锚定失败（旧产物无账目、
 * 内容漂移）时不标记——宁可重复命中，不做内容级猜测去重。
 */
function markReplayedRows(rows, messages, handoff) {
  if (!handoff) return rows;
  const seg = segmentGeneration({ messages, handoff });
  if (seg.boundary !== 'accounted') return rows;
  for (const row of rows) {
    if (row.messageIndex >= seg.offset && row.messageIndex < seg.seedEnd) row.replayed = true;
  }
  return rows;
}

// SQLite 存储层只做候选筛选，结果判定仍是上面的纯函数；抽取规则在这里
// 以回调注入存储层（存储层不反向依赖路由模块）。
function extractRowsForStore(messages, enriched, handoff) {
  return markReplayedRows(extractSearchableMessages(messages, enriched), messages, handoff);
}

// 记录级过滤谓词：必须与 searchThreadConversations 的过滤逐条等价——被过滤
// 掉的会话的行不得占用线程命中配额（否则每线程 12 行截断会与纯函数失真）。
// 日期解析规则与纯函数内保持一致（纯函数代码按工单要求不改）。
function parseDateBound(value, endOfDay = false) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const normalized = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw)
    ? `${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`
    : raw;
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function buildRecordFilter({ scope, from, to, excludedThreadId, excludeSession }) {
  if (scope === 'all' && !from?.trim() && !to?.trim() && !excludedThreadId && !excludeSession) return undefined;
  const fromTime = parseDateBound(from);
  const toTime = parseDateBound(to, true);
  if (typeof from === 'string' && from.trim() && fromTime === null) throw new TypeError('from must be a valid ISO date/time');
  if (typeof to === 'string' && to.trim() && toTime === null) throw new TypeError('to must be a valid ISO date/time');
  if (fromTime !== null && toTime !== null && fromTime > toTime) throw new TypeError('from must not be later than to');
  return (record) => {
    if (excludedThreadId && clean(record.threadId) === excludedThreadId) return false;
    if (excludeSession && excludeSession.agentId === clean(record.agentId) && excludeSession.sessionId === clean(record.sessionId)) return false;
    const recordTime = Date.parse(String(record.updatedAt || ''));
    if (fromTime !== null && (!Number.isFinite(recordTime) || recordTime < fromTime)) return false;
    if (toTime !== null && (!Number.isFinite(recordTime) || recordTime > toTime)) return false;
    if (scope === 'main' && record.archived === true) return false;
    if (scope === 'archived' && record.archived !== true) return false;
    return true;
  };
}

/**
 * 会话目录是否存在（预热只对真有的 agent 报错，R6）。
 *
 * 只有「不存在」（ENOENT / ENOTDIR）才算没有目录；权限、设备错误照实抛出——
 * 把它们当成「没有会话」会让搜索静默少一批结果，等于把故障藏起来。
 */
async function hasSessionDir(sessionDir) {
  let info;
  try {
    info = await stat(sessionDir);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
  // 同名文件占位：会话存储已经坏了，不能当成「这个 agent 没有会话」。
  if (!info.isDirectory()) throw new Error(`session directory is not a directory: ${sessionDir}`);
  return true;
}

/**
 * 「这个 agent 有没有会话目录」的唯一判断点（预热与查询共用，R7）。
 *
 * - 目录不存在 → 返回 null：全新安装 / 新加入的 agent 本来就没有会话，调用方
 *   跳过它即可。不创建目录、不创建库文件（旧实现每次搜索前 mkdir，所以不会失败；
 *   存储层打开库文件时目录不存在会抛 SQLITE_CANTOPEN，属于非损坏类错误）。
 * - agentId 非法或装配缺 `getAgentSessionDir` → 抛错（与旧实现一致；把装配错误
 *   当成「没有会话」会让所有搜索静默返回空结果）。
 *
 * 必须在使用 `readSessionIndex` 之前调用：它内部会 ensureDir，替无目录的 agent
 * 把目录建出来，之后再判断就晚了。
 */
async function resolveSearchSessionDir(agentId, deps) {
  if (!safeId(agentId)) throw new Error('agentId/session directory is invalid');
  const sessionDir = typeof deps.getAgentSessionDir === 'function' ? deps.getAgentSessionDir(agentId) : null;
  if (!sessionDir) throw new Error('agentId/session directory is invalid');
  return (await hasSessionDir(sessionDir)) ? sessionDir : null;
}

/**
 * 同步一个 agent 的搜索索引。`sessionDir` 由调用方经
 * `resolveSearchSessionDir` 取得（存在且合法）。
 */
async function syncAgentSearchIndex({ agentId, sessionDir, sessionIndex, deps, membership }) {
  const index = sessionIndex || await deps.readSessionIndex(agentId);
  const summary = await synchronizeThreadConversationSearchIndex({
    agentId,
    sessionDir,
    sessions: index?.sessions || [],
    threadBySession: membership.membersForAgent(agentId),
    sessionIndexRevision: index?.revision ?? 0,
    threadListVersion: membership.version ?? null,
    getSessionFilePath: deps.getSessionFilePath,
    readHandoff: deps.readHandoff,
    extractRows: extractRowsForStore,
  });
  return { sessionDir, ...summary };
}

/**
 * 装配搜索路由，并返回由宿主在服务就绪后调用的一次性预热调度函数。
 * 主动查询可按需同步索引，不依赖预热。`warmupDelayMs: 0` 禁用预热。
 */
export function setupThreadConversationSearchRoute(app, deps, {
  warmupDelayMs = DEFAULT_WARMUP_DELAY_MS,
  scheduleWarmup = (fn, delay) => setTimeout(fn, delay),
} = {}) {
  const { discoverAgents, readSessionIndex, threadsRoot } = deps;

  const warmUpIndexes = async () => {
    try {
      const agents = await discoverAgents();
      const membership = await readThreadMembershipSnapshot(threadsRoot);
      for (const agent of agents) {
        // 本来就没有会话目录的 agent（每次启动都会出现）不算异常：静默跳过，
        // 不打警告（返修 R6）。真正的失败（agentId 非法、有目录但同步抛错）仍然警告。
        let sessionDir;
        try {
          sessionDir = await resolveSearchSessionDir(agent.id, deps);
        } catch (error) {
          console.warn(`[thread-conversation-search] index warmup skipped for ${agent.id}: ${error?.message || error}`);
          continue;
        }
        if (!sessionDir) continue;
        await syncAgentSearchIndex({ agentId: agent.id, sessionDir, deps, membership }).catch((error) => {
          console.warn(`[thread-conversation-search] index warmup skipped for ${agent.id}: ${error?.message || error}`);
        });
      }
    } catch (error) {
      console.warn(`[thread-conversation-search] index warmup skipped: ${error?.message || error}`);
    }
  };

  app.get('/protoclaw/search_conversations', async (req, res, next) => {
    try {
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const domain = req.query.domain === 'conversation' || req.query.domain === 'tooling' ? req.query.domain : null;
      if (!query || !domain) {
        res.status(400).json({ error: 'q and domain (conversation|tooling) are required' });
        return;
      }
      // agentId 过滤（可选，逗号分隔多值）：query 名与寻址参数同名，feature
      // 层（session_search）签名已是同名 string，数组误传在 feature 层归一化。
      const agentsFilter = typeof req.query.agentId === 'string'
        ? req.query.agentId.split(',').map((agent) => clean(agent)).filter(Boolean)
        : null;
      const allAgents = await discoverAgents();
      const targets = agentsFilter ? allAgents.filter((agent) => agentsFilter.includes(agent.id)) : allAgents;
      const membership = await readThreadMembershipSnapshot(threadsRoot);
      const excludeAgentId = typeof req.query.excludeAgentId === 'string' ? clean(req.query.excludeAgentId) : '';
      const excludeSessionId = typeof req.query.excludeSessionId === 'string' ? clean(req.query.excludeSessionId) : '';
      const excludedThreadId = membership.find(excludeAgentId, excludeSessionId)?.threadId;
      const scope = req.query.scope === 'main' || req.query.scope === 'archived' ? req.query.scope : 'all';
      const from = typeof req.query.from === 'string' ? req.query.from : undefined;
      const to = typeof req.query.to === 'string' ? req.query.to : undefined;
      const excludeSession = excludeAgentId && excludeSessionId
        ? { agentId: excludeAgentId, sessionId: excludeSessionId }
        : undefined;
      // 先校验日期边界（与纯函数的报错一致），再决定候选集。
      const isRecordSelected = buildRecordFilter({ scope, from, to, excludedThreadId, excludeSession });

      // 返修 R7：没有会话目录的 agent 不参与同步、也不参与候选筛选——它本来就没有
      // 会话。旧实现每次搜索前会 mkdir，所以这类 agent 不会让搜索失败；新存储层打开
      // 库文件时目录不存在会抛 SQLITE_CANTOPEN（非损坏类错误），若不跳过，一个全新
      // 安装 / 新加入的 agent 会让所有搜索返回 500。这里不为它建目录、不建库文件。
      // agentId 非法时 resolveSearchSessionDir 照样抛错（与现状一致）。
      const indexed = (await Promise.all(targets.map(async (agent) => {
        const sessionDir = await resolveSearchSessionDir(agent.id, deps);
        if (!sessionDir) return null;
        const index = await readSessionIndex(agent.id);
        const sync = await syncAgentSearchIndex({ agentId: agent.id, sessionDir, sessionIndex: index, deps, membership });
        return {
          agentId: agent.id,
          sessionDir: sync.sessionDir,
          // 返修 R3：degraded 只表示「还有会话没建完」（预算没轮到）。读不到的
          // 会话不计入、不进响应——它们每次都会重试，报成降级会把每次搜索都标脏。
          pendingSessions: sync.pendingSessions,
          indexedChars: sync.indexedChars,
        };
      }))).filter(Boolean);

      const { records } = collectThreadConversationSearchRecords({
        agents: indexed,
        terms: queryTerms(query),
        domain,
        isRecordSelected,
        maxMatchesPerThread: MAX_MATCHES_PER_THREAD,
      });
      const result = searchThreadConversations(records, query, {
        domain,
        scope,
        from,
        to,
        excludeThreadId: excludedThreadId || undefined,
        excludeSession,
        limit: Number(req.query.limit) || MAX_RESULTS,
        offset: Number(req.query.offset) || 0,
      });
      // 返修 R3：只在有会话还没建完时出现，每项只有 agentId / pendingSessions /
      // indexedChars（旧的 dropped* / skippedSessions 恒为 0，已删除）。
      const degradedAgents = indexed.filter((item) => item.pendingSessions > 0);
      const payload = {
        ...result,
        ...(degradedAgents.length ? {
          indexCoverage: degradedAgents.map(({ agentId, pendingSessions, indexedChars }) => ({
            agentId, pendingSessions, indexedChars,
          })),
        } : {}),
      };
      res.json({ ...payload, totalThreads: result.total, requestedLimit: result.requestedLimit, maxResults: MAX_RESULTS, limitCapped: result.limitCapped });
    } catch (error) { next(error); }
  });

  let warmupScheduled = false;
  return () => {
    if (warmupScheduled || !(warmupDelayMs > 0)) return;
    warmupScheduled = true;
    scheduleWarmup(warmUpIndexes, warmupDelayMs)?.unref?.();
  };
}
