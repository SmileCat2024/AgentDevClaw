/**
 * Pure functions extracted from session-helpers.js.
 *
 * These functions have no closure dependencies — they only depend on
 * module-level imports. Extracted for testability and to reduce the
 * size of session-helpers.js.
 */

import { cleanSessionText } from '../shared/string-helpers.js';
import {
  normalizeSessionMetadata,
  getPrebuiltSessionFilePath,
  isPlaceholderTitledSession,
  normalizeSessionTitleState,
} from '../shared/session-access.js';

/**
 * Session index metadata version. Bump when the cached fields schema changes;
 * old index records will auto-heal via the slow path on first access.
 *
 * v2: preview selection unified with the runtime callFinished writeback
 * (extractLastMessagePreview: last assistant text, falling back to user).
 * v1 index records may carry tool-result previews; bump invalidates them
 * so the slow path recomputes from the session file.
 */
export const META_VERSION = 2;

/**
 * Clean a list of studio feature ids (session ↔ feature binding, ADR-0022).
 * Trims, drops empties, dedupes while preserving first-seen order.
 */
export function cleanStudioFeatureIds(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const ids = [];
  for (const item of raw) {
    const id = cleanSessionText(item);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Extract token usage from a parsed session file object.
 *
 * @param {object} parsed - parsed session JSON (may have runtime.usageStats)
 * @returns {{ inputTokens: number, outputTokens: number, totalTokens: number, lastRequestUsage: object|null }}
 */
export function extractTokenUsage(parsed) {
  const usageStats = parsed?.runtime?.usageStats;
  const totalUsage = usageStats?.totalUsage;
  return {
    inputTokens: totalUsage?.inputTokens || 0,
    outputTokens: totalUsage?.outputTokens || 0,
    totalTokens: totalUsage?.totalTokens || 0,
    lastRequestUsage: usageStats?.lastRequestUsage || null,
  };
}

/**
 * 规范空用量：与 extractTokenUsage 对无用量文件的输出同形（lastRequestUsage 键
 * 恒在、取 null）。新对话的索引记录从创建起就带该形状，会话写回统一规范化成
 * 四键格式；历史补零默认值（三键零对象）不做批量修复，等该对话下次写回自然
 * 恢复为新格式。
 */
export const EMPTY_SESSION_TOKEN_USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0, lastRequestUsage: null };

/**
 * Coerce any tokenUsage value into the canonical shape without losing data:
 * canonical values pass through; legacy three-key shapes (including missing /
 * non-object values) keep their numeric fields and gain `lastRequestUsage:
 * null`.
 *
 * @param {object} tokenUsage - candidate value from an index record
 * @returns {{ inputTokens: number, outputTokens: number, totalTokens: number, lastRequestUsage: object|null }}
 */
export function normalizeTokenUsageShape(tokenUsage) {
  if (tokenUsage
    && typeof tokenUsage === 'object'
    && !Array.isArray(tokenUsage)
    && Object.prototype.hasOwnProperty.call(tokenUsage, 'lastRequestUsage')) {
    return tokenUsage;
  }
  return {
    inputTokens: tokenUsage?.inputTokens || 0,
    outputTokens: tokenUsage?.outputTokens || 0,
    totalTokens: tokenUsage?.totalTokens || 0,
    lastRequestUsage: null,
  };
}

/**
 * Extract a short preview from the last assistant text, falling back to the
 * last user message. Whitespace is collapsed and content is truncated to 140 characters.
 *
 * @param {Array} messages - messages from parsed session file
 * @returns {string}
 */
export function extractLastMessagePreview(messages) {
  if (!Array.isArray(messages)) return '';
  const reversed = [...messages].reverse();
  const lastMessage = reversed.find(
    (message) => message?.role === 'assistant'
      && typeof message.content === 'string'
      && message.content.trim(),
  ) || reversed.find(
    (message) => message?.role === 'user' && typeof message.content === 'string',
  );
  return lastMessage?.content ? lastMessage.content.replace(/\s+/g, ' ').slice(0, 140) : '';
}

/**
 * Resolve session model info from a persisted index record, prioritizing
 * persisted values and falling back to modelInfoMap when they are missing.
 *
 * Extracted from the summarizePrebuiltSession fast-path so it can be tested
 * directly without spinning up the full session helper factory.
 *
 * @param {object} record - session index record (may have modelName, contextLength, compressRatio)
 * @param {object} modelInfoMap - { default: {...} }
 * @returns {{ modelName: string, contextLength: number|null, compressRatio: number }}
 */
export function resolveSessionModelFromRecord(record, modelInfoMap) {
  const fallbackModelInfo = (modelInfoMap && modelInfoMap.default) || {};
  const persistedModelName = cleanSessionText(record.modelName);
  const persistedCL = Number.isFinite(record.contextLength) && record.contextLength > 0
    ? record.contextLength : null;
  const persistedCR = Number.isFinite(record.compressRatio) && record.compressRatio > 0
    ? record.compressRatio : null;
  return {
    modelName: persistedModelName || fallbackModelInfo.modelName || '',
    contextLength: persistedCL || fallbackModelInfo.contextLength || null,
    compressRatio: persistedCR || fallbackModelInfo.compressRatio || 80,
  };
}

/**
 * Determine which sessions are eligible for cleanup.
 *
 * Only targets sessions still in the placeholder title state that have zero
 * messages or whose session file is missing/corrupt. The state comes from the
 * structured `titleState` field (ADR-0041) — the placeholder text itself is
 * display-only and never a business condition.
 *
 * Extracted from cleanupEmptySessions for testability.
 *
 * @param {Array} sessions - session index records
 * @param {Map} sessionMessageCounts - Map<sessionId, {messageCount, fileExists}>
 *   Sessions not in the map are treated as "file missing" and selected for deletion.
 * @returns {string[]} session IDs to delete
 */
export function selectEmptySessions(sessions, sessionMessageCounts) {
  const toDelete = [];
  for (const record of sessions) {
    if (!isPlaceholderTitledSession(record)) continue;
    const info = sessionMessageCounts.get(record.id);
    if (!info) {
      toDelete.push(record.id);
      continue;
    }
    if (info.messageCount === 0) {
      toDelete.push(record.id);
    }
  }
  return toDelete;
}

/**
 * Compute the updated index state after removing sessions.
 * If the active session is deleted, shifts to the first remaining session.
 *
 * Extracted from cleanupEmptySessions for testability.
 *
 * @param {object} index - { activeSessionId, sessions }
 * @param {string[]} toDelete - session IDs to remove
 * @returns {object} updated { activeSessionId, sessions }
 */
export function resolvePostCleanupState(index, toDelete) {
  if (toDelete.length === 0) return index;
  const deleteSet = new Set(toDelete);
  let nextActiveId = index.activeSessionId;
  const remaining = index.sessions.filter((s) => !deleteSet.has(s.id));
  if (deleteSet.has(nextActiveId)) {
    nextActiveId = remaining[0]?.id ?? null;
  }
  return { activeSessionId: nextActiveId, sessions: remaining };
}

// ── searchInText (pure function, exported for testing) ────────────

const SEARCH_SNIPPET_RADIUS_EXPORT = 40;

/**
 * 在文本中搜索关键词，返回包含上下文的摘要片段。
 * 纯函数，不依赖闭包上下文，可直接 import 测试。
 */
export function searchInTextPure(text, queryLower) {
  const idx = text.toLowerCase().indexOf(queryLower);
  if (idx === -1) return null;
  const start = Math.max(0, idx - SEARCH_SNIPPET_RADIUS_EXPORT);
  const end = Math.min(text.length, idx + queryLower.length + SEARCH_SNIPPET_RADIUS_EXPORT);
  let snippet = text.slice(start, end);
  snippet = snippet.replace(/^\[[^\]]*\]\s*/, '');
  const beforeSnippet = text.slice(0, idx);
  const lastRoleMatch = beforeSnippet.match(/\[(user|assistant)\][^[]*$/);
  const matchRole = lastRoleMatch ? lastRoleMatch[1] : '';
  return { snippet, matchRole, matchIndex: idx };
}

/**
 * Extract a human-readable label for a tool call (e.g. 'read file.js').
 *
 * Pure function — no closure dependencies, exported for direct testing.
 *
 * @param {string} name - tool name
 * @param {object} args - tool call arguments
 * @returns {string|null}
 */
export function extractToolCallLabel(name, args) {
  if (!args || typeof args !== 'object') return null;
  if (name === 'read' || name === 'edit' || name === 'write') {
    const filePath = typeof args.filePath === 'string' ? args.filePath : '';
    if (filePath) {
      const baseName = filePath.split(/[\\/]/).pop() || filePath;
      return `${name} ${baseName}`;
    }
  }
  if (name === 'invoke_skill') {
    const skill = typeof args.skill === 'string' ? args.skill : '';
    if (skill) return `invoke_skill ${skill}`;
  }
  return null;
}

/**
 * Estimate the character count of a single message for context usage display.
 * Counts content text + tool call names/arguments. This is a rough heuristic
 * (actual token consumption depends on the model's tokenizer), but it gives
 * users a reliable proportional sense of which rounds consume the most context.
 *
 * @param {object} m - message object
 * @returns {number} estimated character count
 */
function estimateMessageCharCount(m) {
  let count = 0;
  // content
  if (typeof m.content === 'string') {
    count += m.content.length;
  } else if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (typeof part === 'string') count += part.length;
      else if (part && typeof part === 'object') count += JSON.stringify(part).length;
    }
  }
  // tool calls (assistant)
  if (Array.isArray(m.toolCalls)) {
    for (const tc of m.toolCalls) {
      count += typeof tc?.name === 'string' ? tc.name.length : 0;
      const args = tc?.args ?? tc?.arguments;
      if (typeof args === 'string') count += args.length;
      else if (args && typeof args === 'object') count += JSON.stringify(args).length;
    }
  }
  // tool results / function_call_output (often in content as non-string)
  if (m.result != null) {
    if (typeof m.result === 'string') count += m.result.length;
    else count += JSON.stringify(m.result).length;
  }
  return count;
}

/**
 * Estimate the character count of preamble messages (system prompt, injected
 * context, etc.) that appear before the first user message. These messages
 * are not part of any trim round but still consume context window space.
 *
 * @param {Array} messages - session messages
 * @returns {number} estimated character count of preamble
 */
export function estimatePreambleCharCount(messages) {
  let count = 0;
  for (const m of messages) {
    if (m?.role === 'user') break;
    count += estimateMessageCharCount(m);
  }
  return count;
}

/**
 * Build a trim preview of session messages, grouping them into user→assistant rounds.
 * All rounds are marked suggestedTrim=true — the trim dialog opens with every
 * round checked; users uncheck the ones they want to keep.
 *
 * Each round includes charCount (estimated characters), cumulativeCharCount
 * (running total from the first round), charPercent (fraction of total), and
 * cumulativePercent (running fraction of total).
 *
 * Pure function — depends only on extractToolCallLabel and estimateMessageCharCount
 * (both module-level).
 *
 * @param {Array} messages - session messages
 * @returns {Array} rounds with preview info and trim suggestions
 */
export function buildSessionTrimPreview(messages) {
  const rounds = [];
  let currentRound = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const role = typeof m?.role === 'string' ? m.role : '';
    if (role === 'user') {
      if (currentRound) rounds.push(currentRound);
      const content = typeof m.content === 'string' ? m.content.replace(/\s+/g, ' ').trim() : '';
      currentRound = {
        roundIndex: rounds.length,
        turnStart: Number.isFinite(m.turn) ? m.turn : i,
        turnEnd: Number.isFinite(m.turn) ? m.turn : i,
        msgIndexStart: i,
        msgIndexEnd: i,
        userPreview: content.slice(0, 200),
        assistantPreview: '',
        toolCalls: [],
        messageCount: 1,
        charCount: estimateMessageCharCount(m),
      };
    } else if (currentRound) {
      currentRound.messageCount += 1;
      currentRound.turnEnd = Number.isFinite(m.turn) ? m.turn : currentRound.turnEnd;
      currentRound.msgIndexEnd = i;
      currentRound.charCount += estimateMessageCharCount(m);
      if (role === 'assistant') {
        const content = typeof m.content === 'string' ? m.content.replace(/\s+/g, ' ').trim() : '';
        if (content && !currentRound.assistantPreview) {
          currentRound.assistantPreview = content.slice(0, 200);
        }
        const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
        for (const tc of toolCalls) {
          const name = typeof tc?.name === 'string' ? tc.name : '';
          if (!name) continue;
          let args = tc.args ?? tc.arguments ?? {};
          if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
          const label = extractToolCallLabel(name, args) || name;
          currentRound.toolCalls.push({ name, summary: label });
        }
      }
    }
  }
  if (currentRound) rounds.push(currentRound);

  // Include preamble (system prompt etc.) in the total so that percentages
  // across all rounds + preamble add up to 100%.
  const preambleCharCount = estimatePreambleCharCount(messages);
  let totalCharCount = preambleCharCount;
  for (const r of rounds) totalCharCount += r.charCount;
  let cumulative = 0;
  for (const r of rounds) {
    cumulative += r.charCount;
    r.cumulativeCharCount = cumulative;
    r.charPercent = totalCharCount > 0 ? r.charCount / totalCharCount : 0;
    r.cumulativePercent = totalCharCount > 0 ? cumulative / totalCharCount : 0;
  }

  for (const r of rounds) {
    r.suggestedTrim = true;
  }

  return rounds;
}

/**
 * 工具调用摘要（引擎折叠注记格式，括号版）。对齐框架 trim-transcript 的
 * extractToolCallKeyInfo + name fallback：read/edit/write → `read(base.js)`、
 * invoke_skill → `invoke_skill(skill)`、其余 → 裸工具名。与轮级预览的
 * extractToolCallLabel（空格版 `read a.js`）是两个数据面：括号版使前端
 * 折叠残留估算（trim-ratio-core estimateFoldResidue）可直接拼接、无需转换。
 */
function engineToolCallSummary(name, args) {
  if (args && typeof args === 'object') {
    if (name === 'read' || name === 'edit' || name === 'write') {
      const filePath = typeof args.filePath === 'string' ? args.filePath : '';
      if (filePath) {
        const baseName = filePath.split(/[\\/]/).pop() || filePath;
        return `${name}(${baseName})`;
      }
    }
    if (name === 'invoke_skill') {
      const skill = typeof args.skill === 'string' ? args.skill : '';
      if (skill) return `invoke_skill(${skill})`;
    }
  }
  return name;
}

/**
 * Estimate the content-text-only character count of a message (no tool call
 * args, no tool results). This is the volume that survives engine folding —
 * user/assistant dialogue text is retained outside the preserve zone while
 * tool activity collapses into a note. Non-string content parts contribute
 * nothing (engine cleanMultilineText drops them), matching PR-2 residue math.
 */
function estimateContentCharCount(m) {
  let count = 0;
  if (typeof m.content === 'string') {
    count += m.content.length;
  } else if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (typeof part === 'string') count += part.length;
    }
  }
  return count;
}

/**
 * Build a message-level trim preview projection (unified trim page data plane).
 *
 * 与轮级 buildSessionTrimPreview 平行：统一精简页面左栏渲染与比例模式切点
 * 计算（前端 trim-ratio-core）消费这一平铺数组。index 与引擎 rawMessages
 * 索引严格对齐（preservedMsgRanges 的寻址基准），无 role 的脏消息也原位
 * 保留（引擎对其按 drop 处理，但索引位不可塌缩）。
 *
 * 每条投影：index / role / turn（原始值，无则 null）/ roundIndex（轮归属，
 * preamble 消息为 null）/ charCount（含工具体积）/ contentCharCount（纯对话
 * 文本体积，折叠残留估算用）/ preview（user/assistant 文本，≤200 字符）
 * / toolCalls[{id?, name, summary}]（assistant）/ toolCallId（tool 结果消息，
 * 与 toolCalls[].id 配对，前端据此判定安全切点）。
 *
 * Pure function — depends only on estimateMessageCharCount,
 * estimateContentCharCount and engineToolCallSummary (all module-level).
 *
 * @param {Array} messages - session messages
 * @returns {Array} flat message projections
 */
export function buildSessionTrimMessagePreview(messages) {
  const out = [];
  let roundIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const role = typeof m?.role === 'string' ? m.role : '';
    if (role === 'user') roundIndex += 1;
    const entry = {
      index: i,
      role,
      turn: Number.isFinite(m?.turn) ? m.turn : null,
      roundIndex: roundIndex >= 0 ? roundIndex : null,
      charCount: estimateMessageCharCount(m),
      contentCharCount: estimateContentCharCount(m),
    };
    if (role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      const toolCalls = [];
      for (const tc of m.toolCalls) {
        const name = typeof tc?.name === 'string' ? tc.name : '';
        if (!name) continue;
        let args = tc.args ?? tc.arguments ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        const projected = {
          ...(typeof tc.id === 'string' && tc.id ? { id: tc.id } : {}),
          name,
          summary: engineToolCallSummary(name, args),
        };
        toolCalls.push(projected);
      }
      if (toolCalls.length > 0) entry.toolCalls = toolCalls;
    }
    if (role === 'tool' && typeof m?.toolCallId === 'string' && m.toolCallId) {
      entry.toolCallId = m.toolCallId;
    }
    if (role === 'user' || role === 'assistant') {
      const content = typeof m.content === 'string' ? m.content.replace(/\s+/g, ' ').trim() : '';
      entry.preview = content.slice(0, 200);
    }
    out.push(entry);
  }
  return out;
}

/**
 * Build a lightweight session record from an index entry without reading the file.
 *
 * Pure function — depends only on module-level imports (cleanSessionText,
 * normalizeSessionMetadata, getPrebuiltSessionFilePath).
 *
 * @param {string} agentId
 * @param {object} record - session index record
 * @returns {object} lightweight session summary
 */
export function buildLightPrebuiltSessionRecord(agentId, record) {
  const metadata = normalizeSessionMetadata(record?.metadata);
  const sessionType = cleanSessionText(record?.sessionType) || 'main';
  return {
    id: cleanSessionText(record?.id),
    title: cleanSessionText(record?.title),
    titleState: normalizeSessionTitleState(record?.titleState),
    featureName: cleanSessionText(record?.featureName),
    agentName: cleanSessionText(record?.agentName),
    taskTitle: cleanSessionText(record?.taskTitle),
    taskType: cleanSessionText(record?.taskType),
    goal: cleanSessionText(record?.goal),
    constraints: cleanSessionText(record?.constraints),
    expectedOutput: cleanSessionText(record?.expectedOutput),
    targetFiles: cleanSessionText(record?.targetFiles),
    referenceMaterials: cleanSessionText(record?.referenceMaterials),
    sessionType,
    workspaceAgentId: record?.workspaceAgentId || 'main',
    // PH 项目会话归属（ticket 042）：仅项目会话携带该字段——目录会话完全
    // 不带 key（与索引落盘/分支记录的条件写入同约定），轻记录是创建响应与
    // 侧栏读模型的字段来源，字段形状需与旧版兼容；前端（044/045）以
    // projectId 非空判定项目会话，'' 与缺席同义。
    ...(cleanSessionText(record?.projectId) ? { projectId: cleanSessionText(record.projectId) } : {}),
    status: cleanSessionText(record?.status),
    archived: record?.archived === true,
    todo: record?.todo === true,
    metadata,
    studioFeatureIds: cleanStudioFeatureIds(metadata.studioFeatureIds),
    formId: cleanSessionText(record?.formId) || '',
    openDirectory: cleanSessionText(record?.openDirectory),
    createdAt: cleanSessionText(record?.createdAt) || new Date().toISOString(),
    updatedAt: cleanSessionText(record?.updatedAt) || cleanSessionText(record?.createdAt) || new Date().toISOString(),
    path: getPrebuiltSessionFilePath(agentId, cleanSessionText(record?.id) || ''),
    exists: true,
    bytes: record?.fileSize || 0,
    messageCount: typeof record?.messageCount === 'number' ? record.messageCount : 0,
    preview: cleanSessionText(record?.preview),
    hasSummary: record?.hasSummary === true,
    tokenUsage: record?.tokenUsage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    contextLength: Number.isFinite(Number(record?.contextLength)) && Number(record.contextLength) > 0
      ? Number(record.contextLength)
      : null,
    compressRatio: Number.isFinite(Number(record?.compressRatio)) && Number(record.compressRatio) > 0
      ? Number(record.compressRatio)
      : 80,
    modelName: cleanSessionText(record?.modelName),
  };
}

export const SIDEBAR_SESSION_META_VERSION = 1;

/**
 * Returns whether an index entry contains the complete, versioned projection
 * required by the production sidebar read model. This deliberately validates
 * field shape rather than truthiness so legitimate empty values remain valid.
 */
export function isSidebarSessionReadModelReady(record) {
  if (!record || typeof record !== 'object') return false;
  if (Number(record.sidebarMetaVersion) < SIDEBAR_SESSION_META_VERSION) return false;
  if (record.archived !== true && record.archived !== false) return false;
  if (record.todo !== true && record.todo !== false) return false;
  if (record.hasSummary !== true && record.hasSummary !== false) return false;
  if (typeof record.createdAt !== 'string' || !record.createdAt) return false;
  if (typeof record.updatedAt !== 'string' || !record.updatedAt) return false;
  if (!Number.isFinite(record.messageCount) || record.messageCount < 0) return false;
  if (typeof record.preview !== 'string') return false;
  if (!record.tokenUsage || typeof record.tokenUsage !== 'object' || Array.isArray(record.tokenUsage)) return false;
  if (typeof record.modelName !== 'string') return false;
  if (record.contextLength !== null && (!Number.isFinite(record.contextLength) || record.contextLength <= 0)) return false;
  if (!Number.isFinite(record.compressRatio) || record.compressRatio <= 0) return false;
  return true;
}

export function sortSidebarSessions(sessions = []) {
  return [...(Array.isArray(sessions) ? sessions : [])].sort((left, right) => {
    const updatedOrder = String(right?.updatedAt || '').localeCompare(String(left?.updatedAt || ''));
    if (updatedOrder !== 0) return updatedOrder;
    const createdOrder = String(right?.createdAt || '').localeCompare(String(left?.createdAt || ''));
    if (createdOrder !== 0) return createdOrder;
    return String(right?.id || '').localeCompare(String(left?.id || ''));
  });
}

// ── Wire 投影（分页 + 字段裁剪）─────────────────────────────────────
// 列表响应只回传前端消费的字段：path（服务端绝对路径）前端零消费，
// metadata 仅 resumeMode 被读取（compacted resume 徽标）。服务端内部
// 消费（active 会话解析、summarize 等）继续使用完整投影，裁剪只发生
// 在响应组装层。

const WIRE_SESSION_PAGE_MAX_LIMIT = 500;

function normalizeProjectDirForCompare(dir) {
  return String(dir || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function trimSessionRecordForWire(record) {
  if (!record || typeof record !== 'object') return record;
  const resumeMode = String(record?.metadata?.resumeMode || '').trim();
  const studioFeatureIds = cleanStudioFeatureIds(
    Array.isArray(record?.studioFeatureIds) ? record.studioFeatureIds : record?.metadata?.studioFeatureIds,
  );
  const next = { ...record };
  delete next.path;
  next.metadata = {
    ...(resumeMode ? { resumeMode } : {}),
    ...(studioFeatureIds.length > 0 ? { studioFeatureIds } : {}),
  };
  return next;
}

/**
 * 按分页/过滤参数从已排序的全量 light records 产出响应切片。
 *
 * 过滤顺序与语义（归属规则，ticket 044）：
 *   - projectId: 项目身份相等（非空字符串精确比较）——项目会话只属于
 *     该项目集合，同路径目录会话/其他项目不进入
 *   - projectDir: 归一化目录相等（反斜杠→斜杠、忽略大小写、去尾斜杠）
 *     且会话不带非空 projectId——目录集合排除一切项目会话，目录字段是
 *     文件环境，不承担归属（项目会话的 openDirectory 只是创建时记录）
 *   - projectId 与 projectDir 同时提供是调用方错误：按 projectId 优先
 *     收窄（项目身份是显式归属，目录此时只是物理位置），路由层已互斥校验
 *   - studioFeatureId: 会话绑定数组包含该 feature id（feature 详情页会话列表）
 *   - archived: 'main'（archived !== true）| 'archived'（=== true）| 缺省全部
 *   - threadMembership: Map<sessionId, {isHead, archived}>（可选，ADR-0032
 *     列表口径「一行 = 一段对话」）：线程会话非 head（历史代成员）不进入
 *     切片与计数；head 的分桶按线程归档状态，会话级 archived 标志仅对
 *     无线程会话生效（调用方经 shared/thread-membership.js 构造）
 *   - query: title / openDirectory 子串（大小写不敏感）
 *
 * 返回 { slice, total, mainTotal, archivedTotal }；total 为过滤后未切片
 * 总数，main/archived 计数是同一归属集合内的真实总数（前端 tab 徽标）。
 */
export function sliceSessionsForWire(sessions, options = {}) {
  const source = Array.isArray(sessions) ? sessions : [];
  const projectDir = String(options.projectDir || '').trim();
  const normalizedProject = projectDir ? normalizeProjectDirForCompare(projectDir) : '';
  const projectIdentity = cleanSessionText(options.projectId);
  const query = String(options.query || '').trim().toLowerCase();
  const archivedFilter = options.archived === 'main' || options.archived === 'archived'
    ? options.archived
    : null;

  let mainTotal = 0;
  let archivedTotal = 0;
  // 单会话精确查询：绕过归属过滤与线程分桶——调用方点名要这条记录，
  // 历史代成员（非 head，ADR-0032 列表口径不进切片）同样返回，归属字段
  // （projectId / openDirectory）以索引记录为准。
  const exactSessionId = cleanSessionText(options.sessionId);
  const threadMembership = options.threadMembership instanceof Map ? options.threadMembership : null;
  const filtered = [];
  for (const session of source) {
    if (exactSessionId) {
      if (cleanSessionText(session?.id) !== exactSessionId) continue;
      filtered.push(session);
      continue;
    }
    if (options.studioFeatureId !== undefined
      && !cleanStudioFeatureIds(session?.studioFeatureIds).includes(cleanSessionText(options.studioFeatureId))) continue;
    if (projectIdentity) {
      if (cleanSessionText(session?.projectId) !== projectIdentity) continue;
    } else if (normalizedProject) {
      // 目录集合 = 目录相等且非项目会话；项目会话不因同路径混入
      if (cleanSessionText(session?.projectId)) continue;
      if (normalizeProjectDirForCompare(session?.openDirectory) !== normalizedProject) continue;
    }
    // ADR-0032 列表口径：线程历史代成员（非 head）不进入任何切片与计数
    // （head 行的「历史 · N」入口可达）；head 的分桶按线程归档状态
    const membership = threadMembership ? threadMembership.get(String(session?.id || '')) : null;
    if (membership && !membership.isHead) continue;
    const isArchived = membership ? membership.archived === true : session?.archived === true;
    // 徽标计数：当前项目内 main/archived 真实总数，不受 tab/query 过滤影响
    if (isArchived) archivedTotal += 1; else mainTotal += 1;
    if (archivedFilter === 'main' && isArchived) continue;
    if (archivedFilter === 'archived' && !isArchived) continue;
    if (query) {
      const title = String(session?.title || '').toLowerCase();
      const directory = String(session?.openDirectory || '').toLowerCase();
      if (!title.includes(query) && !directory.includes(query)) continue;
    }
    filtered.push(session);
  }

  const total = filtered.length;
  const offset = Number.isFinite(Number(options.offset)) && Number(options.offset) > 0
    ? Math.floor(Number(options.offset))
    : 0;
  const rawLimit = Number.isFinite(Number(options.limit)) ? Math.floor(Number(options.limit)) : 0;
  const limit = rawLimit > 0 ? Math.min(rawLimit, WIRE_SESSION_PAGE_MAX_LIMIT) : 0;
  const slice = limit > 0 ? filtered.slice(offset, offset + limit) : filtered.slice(offset);
  return { slice, total, mainTotal, archivedTotal, offset };
}

const SIDEBAR_READ_MODEL_FIELDS = [
  'title', 'titleState', 'featureName', 'agentName', 'taskTitle', 'sessionType', 'status',
  'archived', 'todo', 'formId', 'openDirectory', 'createdAt', 'updatedAt',
  'messageCount', 'preview', 'hasSummary', 'contextLength', 'compressRatio',
  'modelName', 'tokenUsage',
];

function sidebarReadModelValue(value) {
  if (value == null) return null;
  if (typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return '[unserializable]'; }
  }
  return value;
}

/**
 * Compare the index-backed sidebar read model with the authoritative rich
 * session list. Only aggregate counts leave this function; session content is
 * never included in diagnostics.
 */
export function compareSidebarSessionReadModels(lightSessions = [], authoritativeSessions = []) {
  const lightById = new Map((Array.isArray(lightSessions) ? lightSessions : [])
    .filter((session) => cleanSessionText(session?.id))
    .map((session) => [cleanSessionText(session.id), session]));
  const authoritativeById = new Map((Array.isArray(authoritativeSessions) ? authoritativeSessions : [])
    .filter((session) => cleanSessionText(session?.id))
    .map((session) => [cleanSessionText(session.id), session]));
  let missingCount = 0;
  let fieldMismatchCount = 0;
  let mismatchedSessionCount = 0;
  let exactSessionCount = 0;

  for (const [id, authoritative] of authoritativeById) {
    const light = lightById.get(id);
    if (!light) {
      missingCount += 1;
      continue;
    }
    let mismatched = false;
    for (const field of SIDEBAR_READ_MODEL_FIELDS) {
      if (sidebarReadModelValue(light[field]) === sidebarReadModelValue(authoritative[field])) continue;
      fieldMismatchCount += 1;
      mismatched = true;
    }
    if (mismatched) mismatchedSessionCount += 1;
    else exactSessionCount += 1;
  }

  let extraCount = 0;
  for (const id of lightById.keys()) {
    if (!authoritativeById.has(id)) extraCount += 1;
  }
  return {
    lightCount: lightById.size,
    authoritativeCount: authoritativeById.size,
    missingCount,
    extraCount,
    exactSessionCount,
    mismatchedSessionCount,
    fieldMismatchCount,
  };
}

/**
 * 跨 agent 会话目录聚合（/protoclaw/session_directory 数据面）。
 *
 * 只消费各 agent 的 session index 元数据（readSessionIndex 的输出），
 * 不读会话文件本体。供 session-reference feature 的发现工具消费。
 * 纯函数：过滤 archived / 更新时间范围 / agentId（可选，按工作空间收敛）、
 * 按 updatedAt 倒序、offset 跳过；每页最多 50 条。
 *
 * 线程归属标注（session-reference 双模读取）：threadIndexEntries 传
 * threads/index.json 的 threads 摘要数组（threadId/title/sessionIds），
 * 聚合时建 sessionId → 线程反查表，每条会话标注所属 threadId 与线程
 * 标题；不传或无线程目录时条目不带归属（threadId 为空串），行为与
 * 之前一致。归属是结构事实（同一 session 只属于一条线程），标题用
 * 线程标题（任务级语义），不是某代会话的标题。
 *
 * @param {Array<{agentId: string, agentName?: string, sessions: Array<object>}>} agentIndexEntries
 * @param {{limit?: number, offset?: number, includeArchived?: boolean, from?: string, to?: string, agentIds?: string[], threadIndexEntries?: Array<{threadId: string, title?: string, sessionIds?: string[]}>}} [options]
 */
export function buildSessionDirectoryEntries(agentIndexEntries, options = {}) {
  const includeArchived = options?.includeArchived === true;
  // agentIds 过滤（可选）：按工作空间集合收敛目录，组级短路——被过滤
  // agent 的会话索引不再进聚合。空集/缺省不过滤（跨 agent 全目录）。
  // 集合语义由路由层 split 提供（agentId query 逗号分隔，宽容多值）。
  const agentFilter = new Set(Array.isArray(options?.agentIds)
    ? options.agentIds.map((v) => String(v).trim()).filter(Boolean)
    : []);
  const parseDateBound = (value, endOfDay = false) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    const raw = value.trim();
    const normalized = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(raw)
      ? `${raw}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`
      : raw;
    const timestamp = Date.parse(normalized);
    return Number.isFinite(timestamp) ? timestamp : null;
  };
  const fromTime = parseDateBound(options?.from);
  const toTime = parseDateBound(options?.to, true);
  if (typeof options?.from === 'string' && options.from.trim() && fromTime === null) throw new TypeError('from must be a valid ISO date/time');
  if (typeof options?.to === 'string' && options.to.trim() && toTime === null) throw new TypeError('to must be a valid ISO date/time');
  if (fromTime !== null && toTime !== null && fromTime > toTime) throw new TypeError('from must not be later than to');
  // sessionId → { threadId, threadTitle } 反查表。同 session 多线程理论不
  // 发生（迁移保证单归属），异常数据时首条胜出（后写不覆盖）。
  const threadBySessionId = new Map();
  for (const thread of Array.isArray(options?.threadIndexEntries) ? options.threadIndexEntries : []) {
    const threadId = cleanSessionText(thread?.threadId);
    if (!threadId) continue;
    const threadTitle = cleanSessionText(thread?.title);
    for (const sessionId of Array.isArray(thread?.sessionIds) ? thread.sessionIds : []) {
      const key = cleanSessionText(sessionId);
      if (key && !threadBySessionId.has(key)) {
        threadBySessionId.set(key, { threadId, threadTitle });
      }
    }
  }
  const entries = [];
  for (const entry of Array.isArray(agentIndexEntries) ? agentIndexEntries : []) {
    const agentId = cleanSessionText(entry?.agentId);
    if (!agentId) continue;
    if (agentFilter.size && !agentFilter.has(agentId)) continue;
    const agentName = cleanSessionText(entry?.agentName);
    for (const record of Array.isArray(entry?.sessions) ? entry.sessions : []) {
      if (!record?.id) continue;
      if (record.archived === true && !includeArchived) continue;
      const createdAt = cleanSessionText(record?.createdAt);
      const sessionId = cleanSessionText(record.id);
      const updatedAt = cleanSessionText(record?.updatedAt) || createdAt;
      const thread = threadBySessionId.get(sessionId) || null;
      entries.push({
        agentId,
        agentName,
        sessionId,
        title: cleanSessionText(record.title),
        preview: cleanSessionText(record.preview),
        openDirectory: cleanSessionText(record.openDirectory),
        // 全局总览保留全部会话并透传归属（ticket 044）：项目会话带非空
        // projectId，消费方不得按 openDirectory 把它归入目录集合。
        projectId: cleanSessionText(record?.projectId),
        sessionType: cleanSessionText(record.sessionType) || 'main',
        createdAt,
        updatedAt,
        messageCount: typeof record.messageCount === 'number' ? record.messageCount : 0,
        // 线程归属（可能为空：非线程宿主会话 / 线程目录缺失）
        threadId: thread?.threadId || '',
        threadTitle: thread?.threadTitle || '',
      });
    }
  }
  entries.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const dateFilteredEntries = entries.filter((entry) => {
    const timestamp = Date.parse(entry.updatedAt);
    return (fromTime === null || (Number.isFinite(timestamp) && timestamp >= fromTime))
      && (toTime === null || (Number.isFinite(timestamp) && timestamp <= toTime));
  });
  const limit = Number(options?.limit);
  const offset = Number(options?.offset);
  const bounded = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const total = dateFilteredEntries.length;
  const requested = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
  const slice = dateFilteredEntries.slice(bounded, bounded + Math.min(requested, 50));
  Object.defineProperties(slice, {
    total: { value: total, enumerable: false },
    requestedLimit: { value: requested, enumerable: false },
    maxResults: { value: 50, enumerable: false },
    limitCapped: { value: requested > 50, enumerable: false },
  });
  return slice;
}

/**
 * Session index record → workspace meta 形状（readWorkspaceSessionMeta 的
 * canonical 输出契约，供各响应边界共用同一翻译）。
 *
 * @param {object} record - session index record
 * @returns {{
 *   active_workspace_session_id: string|null,
 *   active_workspace_session_form_id: string|null,
 *   active_workspace_session_title: string,
 *   active_workspace_agent_name: string,
 *   active_workspace_display_name: string,
 *   open_directory: string,
 *   project_id: string,
 * }}
 */
export function sessionRecordToWorkspaceMeta(record) {
  const title = cleanSessionText(record?.title);
  const agentName = cleanSessionText(record?.agentName);
  const formId = cleanSessionText(record?.formId);
  return {
    workspaceAgentId: record?.workspaceAgentId || 'main',
    active_workspace_session_id: cleanSessionText(record?.id) || null,
    active_workspace_session_form_id: formId || null,
    active_workspace_session_title: title,
    active_workspace_agent_name: agentName,
    active_workspace_display_name: formId === 'assembly-form' ? (agentName || title) : '',
    open_directory: cleanSessionText(record?.openDirectory),
    // 归属身份透传（ticket 044）：'' = 目录会话；非空 = 项目会话归属。
    // open_directory 只描述文件环境，消费方不得用它推断归属。
    project_id: cleanSessionText(record?.projectId),
    // Branch records may retain their source's compacted metadata. They are
    // independent conversations, never a pre-commit successor of that ancestor.
    source_session_id: record?.metadata?.branchSourceSessionId
      ? '' : cleanSessionText(record?.metadata?.sourceSessionId),
  };
}

/**
 * ViewerWorker /api/agents 原始条目 → Claw wire 的 child runtime 记录。
 *
 * waitForManagedRuntimeReady 返回的是 viewer 原始条目（id / name /
 * connected / messageCount 等，无 source / parent_id / runtime_session_id）。
 * 响应路由若把它直接作为 agent 字段下发，前端乐观 upsert 得到一条无身份
 * 记录：侧栏分组判定其为孤儿，短暂渲染成"外部代理"幽灵条目（直到下一轮
 * 轮询用 get_connected_agents 的正规投影整体替换）。所有下发 runtime agent
 * 的响应边界都必须经本投影补齐身份，形状对齐 get_connected_agents 的
 * child 条目与 /protoclaw/runtime_status 的 agent 块。
 *
 * 条目归属 = 所属 APP（ADR-0025）：sidebar_entry_id 即宿主 agent id，
 * 无并列身份合成。
 *
 * @param {object|null} viewerAgent - ViewerWorker 原始条目（非对象时返回 null）
 * @param {object} identity
 * @param {string} identity.agentId 宿主 prebuilt agent id
 * @param {string} [identity.sessionId] 会话 id
 * @param {object} [identity.sessionMeta] readWorkspaceSessionMeta /
 *   sessionRecordToWorkspaceMeta 形状；缺省时身份字段仍补齐、名称退化为
 *   viewer 注册名
 * @returns {object|null}
 */
export function buildChildRuntimeAgent(viewerAgent, { agentId, sessionId = '', sessionMeta = null } = {}) {
  if (!viewerAgent || typeof viewerAgent !== 'object') return null;
  const owner = cleanSessionText(agentId);
  if (!owner) return null;
  const meta = sessionMeta && typeof sessionMeta === 'object' ? sessionMeta : {};
  const displayName = cleanSessionText(meta.active_workspace_display_name);
  const agentName = cleanSessionText(meta.active_workspace_agent_name);
  const title = cleanSessionText(meta.active_workspace_session_title);
  return {
    ...viewerAgent,
    workspaceAgentId: meta.workspaceAgentId || 'main',
    name: displayName || agentName || title || viewerAgent.name || String(viewerAgent.id || ''),
    description: viewerAgent.description || '',
    status: viewerAgent.connected ? 'running' : 'stopped',
    source: 'child',
    parent_id: owner,
    sidebar_entry_id: owner,
    runtime_session_id: String(viewerAgent.id || '').trim(),
    active_workspace_session_id: cleanSessionText(meta.active_workspace_session_id)
      || cleanSessionText(sessionId) || null,
    active_workspace_session_form_id: cleanSessionText(meta.active_workspace_session_form_id) || null,
    active_workspace_session_title: title,
    active_workspace_agent_name: agentName,
    active_workspace_display_name: displayName,
    open_directory: cleanSessionText(meta.open_directory),
    // 归属身份补齐（ticket 044）：乐观 child 与轮询 child 同形，前端侧栏
    // 分组据此把项目会话与同路径目录会话分开；'' = 目录会话。
    project_id: cleanSessionText(meta.project_id),
    source_session_id: cleanSessionText(meta.source_session_id),
  };
}

