import path from 'path';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import {
  CONTINUITY_PACKAGE_SCHEMA_VERSION,
  DEFAULT_EXPORT_POLICY,
  HANDOFF_COMPILER_VERSION,
  normalizeExportPolicy,
  buildTrimmedSeedMessages,
  exportContinuityStates,
} from '@agentdevjs/core';
import { normalizeHandoffPackage, readHandoffBookkeeping } from '../shared/handoff-payload.js';
import { readSessionSnapshotFile } from '../shared/session-file-reader.js';

// Trim 策略引擎（DEFAULT_EXPORT_POLICY / normalizeExportPolicy / buildTrimmedSeedMessages）
// 已上移框架（AgentDev src/core/continuity/transforms/trim-transcript.ts），
// 本模块只保留 Claw 侧 handoff 落盘与 sourceRecord 构建，并 re-export 引擎符号
// 供既有消费方使用（docs/adr/0002、docs/tickets/008）。
export {
  DEFAULT_EXPORT_POLICY,
  normalizeExportPolicy,
  buildTrimmedSeedMessages,
};

function sanitizeFragment(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'default';
}

function cleanInlineText(value) {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim()
    : '';
}

function cleanMultilineText(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trimEnd());
  const compacted = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line.trim() === '') {
      blankRun += 1;
      if (blankRun <= 1) {
        compacted.push('');
      }
      continue;
    }
    blankRun = 0;
    compacted.push(line);
  }
  return compacted.join('\n').trim();
}

export function getContextHandoffsRoot(userDataRoot) {
  return path.join(path.resolve(String(userDataRoot || '').trim()), 'context-handoffs');
}

export function getContextHandoffDir(userDataRoot, agentId) {
  return path.join(getContextHandoffsRoot(userDataRoot), sanitizeFragment(agentId));
}

export function getContextHandoffFilePath(userDataRoot, agentId, handoffId) {
  return path.join(getContextHandoffDir(userDataRoot, agentId), `${sanitizeFragment(handoffId)}.json`);
}

/**
 * seedBoundary 形状规整（ADR-0024 PR-3 marker 双落盘之协议层）。
 *
 * 变换产物（ContinuityPackage）顶层声明的透传校验：形状不合法按缺失处理
 * （返回 null），由消费方（线程流读取）按 incomplete 报告，落盘侧不
 * 捏造、不拒写。旧产物无该字段不是错误（框架 ContinuityPackage 契约：可选）。
 */
export function normalizeSeedBoundary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const seedMessageCount = Number(raw.seedMessageCount);
  if (!Number.isInteger(seedMessageCount) || seedMessageCount < 0) return null;
  const rawInjections = Array.isArray(raw.appendedInjection) ? raw.appendedInjection : [];
  const appendedInjection = [];
  for (const item of rawInjections) {
    const messageIndex = Number(item?.messageIndex);
    if (typeof item?.kind !== 'string' || !item.kind.trim()
      || !Number.isInteger(messageIndex) || messageIndex < 0) {
      return null;
    }
    appendedInjection.push({ kind: item.kind, messageIndex });
  }
  return { seedMessageCount, appendedInjection };
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

function buildSourceRecord(sourceRecord = {}) {
  return {
    title: cleanInlineText(sourceRecord?.title),
    featureName: cleanInlineText(sourceRecord?.featureName),
    agentName: cleanInlineText(sourceRecord?.agentName),
    taskTitle: cleanInlineText(sourceRecord?.taskTitle),
    taskType: cleanInlineText(sourceRecord?.taskType),
    goal: cleanMultilineText(sourceRecord?.goal),
    constraints: cleanMultilineText(sourceRecord?.constraints),
    expectedOutput: cleanMultilineText(sourceRecord?.expectedOutput),
    targetFiles: cleanMultilineText(sourceRecord?.targetFiles),
    referenceMaterials: cleanMultilineText(sourceRecord?.referenceMaterials),
    openDirectory: cleanInlineText(sourceRecord?.openDirectory),
    createdAt: cleanInlineText(sourceRecord?.createdAt),
    updatedAt: cleanInlineText(sourceRecord?.updatedAt),
    sessionType: cleanInlineText(sourceRecord?.sessionType),
    workspaceAgentId: sourceRecord?.workspaceAgentId === undefined ? 'main' : sourceRecord.workspaceAgentId,
  };
}

function buildCompactOverview(sourceRecord = {}) {
  const lines = [];
  const title = cleanInlineText(sourceRecord?.taskTitle || sourceRecord?.title);
  const goal = cleanMultilineText(sourceRecord?.goal);
  const constraints = cleanMultilineText(sourceRecord?.constraints);
  const openDirectory = cleanInlineText(sourceRecord?.openDirectory);
  if (title) lines.push(`Task: ${title}`);
  if (goal) lines.push(`Goal: ${goal}`);
  if (constraints) lines.push(`Constraints: ${constraints}`);
  if (openDirectory) lines.push(`Working directory: ${openDirectory}`);
  return lines.join('\n');
}

/**
 * 精简注解种子消息（history-only trim 专用，追加在裁剪产物末尾）。
 *
 * 不带 turn 字段：HandoffSeedFeature 重放时按 fallbackTurn + index 顺延，
 * 数组末尾的注解消息因此天然落在全部保留消息之后（上下文最后一条）。
 */
function buildTrimNoticeSeedMessage({ sourceSessionId, trimmedAt }) {
  return {
    role: 'system',
    content: [
      `上下文积累到此处时被精简，会话 id 已更新，上一段会话 id：${sanitizeFragment(sourceSessionId)}`,
      `精简发生时间：${trimmedAt}`,
      '',
      '继续工作前，请先审视当前任务状态：重新阅读仍然涉及的关键文件以确认其最新内容，回顾上文中的关键结论、约定与未完成事项，核对进度后再决定下一步动作。',
    ].join('\n'),
  };
}

// 接续 trim 系策略的工具保护面：按批计（一条 assistant 消息连同其工具调用为一批），
// 同批调用与结果一起保留——按调用计数会把并行读的一批切掉一半。
export const ROTATION_KEEP_RECENT_TOOL_BATCHES = 5;

/**
 * 把「最近 N 批工具调用」换算成框架既有的尾随调用数预算（keepRecentToolCalls）。
 * 框架侧不新增字段：批数只在 Claw 策略面出现，落盘 handoff 里仍是调用数。
 * 未声明批预算时原样返回 policy。
 */
export function resolveTrimToolBatchPolicy(rawPolicy, messages) {
  const { keepRecentToolBatches, ...policy } = rawPolicy ?? {};
  if (!Number.isInteger(keepRecentToolBatches) || keepRecentToolBatches <= 0) return policy;

  let remainingBatches = keepRecentToolBatches;
  let callCount = 0;
  for (let i = messages.length - 1; i >= 0 && remainingBatches > 0; i--) {
    const message = messages[i];
    if (message?.role !== 'assistant' || !Array.isArray(message.toolCalls)) continue;
    const count = message.toolCalls.filter(call => typeof call?.id === 'string' && call.id.trim()).length;
    if (count === 0) continue;
    callCount += count;
    remainingBatches--;
  }
  return { ...policy, keepRecentToolCalls: callCount || null };
}

export async function exportHistoryOnlyHandoffPackage({
  userDataRoot,
  agentId,
  sessionId,
  sessionPath,
  sourceRecord = {},
  policy: rawPolicy = {},
}) {
  // 会话文件经统一助手解码展开（2.2 起落盘形态差量化），再读消息与时间投影
  const sessionSnapshot = await readSessionSnapshotFile(path.resolve(String(sessionPath || '').trim()));
  const rawSourceCallIndex = sessionSnapshot?.runtime?.callIndex;
  const sourceCallIndex = typeof rawSourceCallIndex === 'number' && Number.isFinite(rawSourceCallIndex)
    ? rawSourceCallIndex
    : undefined;
  const states = exportContinuityStates(sessionSnapshot, { mode: 'trim-transcript' });
  const rawMessages = Array.isArray(sessionSnapshot?.runtime?.context?.messages)
    ? sessionSnapshot.runtime.context.messages
    : [];
  const policy = normalizeExportPolicy(resolveTrimToolBatchPolicy(rawPolicy, rawMessages));
  // 源消息时间投影（enriched 侧 timestamp）：透传进 trim 产物，接续会话保留
  // 历史时间线；长度失配的结构异常快照按无时间锚降级。
  const enrichedMessages = Array.isArray(sessionSnapshot?.runtime?.context?.enrichedMessages)
    ? sessionSnapshot.runtime.context.enrichedMessages
    : null;
  const msgTimestamps = enrichedMessages && enrichedMessages.length === rawMessages.length
    ? enrichedMessages.map(e => (typeof e?.timestamp === 'number' && Number.isFinite(e.timestamp) ? e.timestamp : null))
    : undefined;

  const { seedMessages, stats } = buildTrimmedSeedMessages(rawMessages, policy, msgTimestamps);
  const createdAt = new Date().toISOString();
  // 不带摘要的精简也在上下文末尾注入一条注解（与带摘要版本的摘要消息同位），
  // 让续接 agent 明确感知会话 id 已变更并重新审视任务状态。
  seedMessages.push(buildTrimNoticeSeedMessage({
    sourceSessionId: sessionId,
    trimmedAt: createdAt,
  }));
  const handoffId = `handoff-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const sourceSummary = buildCompactOverview(sourceRecord);

  const handoff = {
    schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
    content: {
      seedMessages,
      // seed 边界声明（ADR-0024 PR-3 marker 双落盘之协议层）：本入口的产物
      // 在 Claw 侧本地构建，账目自洽——总量即 seedMessages.length，trim
      // 注解是唯一追加注入项（尾部，见上方 push）。
      seedBoundary: {
        seedMessageCount: seedMessages.length,
        appendedInjection: seedMessages.length > 0
          ? [{ kind: 'trim-notice', messageIndex: seedMessages.length - 1 }]
          : [],
      },
      sourceSummary,
    },
    states,
    identity: {
      packageId: handoffId,
      sourceSessionId: sanitizeFragment(sessionId),
      mode: 'trim-transcript',
      ...(sourceCallIndex !== undefined ? { sourceCallIndex } : {}),
    },
    bookkeeping: {
      createdAt,
      compilerVersion: HANDOFF_COMPILER_VERSION,
      seedKind: 'message-replay',
      sourceAgentId: sanitizeFragment(agentId),
      sourceSessionPath: path.resolve(String(sessionPath || '').trim()),
      sourceRecord: buildSourceRecord(sourceRecord),
      policy,
      stats,
    },
  };

  const handoffPath = getContextHandoffFilePath(userDataRoot, agentId, handoffId);
  await ensureDir(path.dirname(handoffPath));
  await fs.writeFile(handoffPath, `${JSON.stringify(handoff, null, 2)}\n`, 'utf8');

  return {
    handoff,
    handoffPath,
  };
}

/**
 * 落盘框架 trim-transcript-with-summary 组合变换的产物（ContinuityPackage）。
 *
 * 组合变换（裁剪 + 摘要追加）直接产出框架规范接续包（content 已含
 * seedMessages / seedBoundary / sourceSummary / importantFiles / importantSkills /
 * fileRanges，states 为自声明 continuity 的 feature 状态）。本函数只做 Claw
 * 落盘装配：补 identity（packageId、源会话 id）与宿主 bookkeeping（审计与
 * 簿记），写入 context-handoffs 目录。
 */
export async function writeTrimWithSummaryHandoffPackage({
  userDataRoot,
  agentId,
  sessionId,
  sessionPath,
  sourceRecord = {},
  seed,
}) {
  const seedBookkeeping = readHandoffBookkeeping(seed);
  const seedIdentity = seed?.identity && typeof seed.identity === 'object'
    ? seed.identity
    : {};
  const handoffId = `handoff-${Date.now()}-${randomUUID().slice(0, 8)}`;

  const handoff = {
    schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
    content: seed?.content && typeof seed.content === 'object'
      ? seed.content
      : { seedMessages: [] },
    states: Array.isArray(seed?.states) ? seed.states : [],
    identity: {
      ...seedIdentity,
      packageId: handoffId,
      sourceSessionId: sanitizeFragment(sessionId),
      mode: seedIdentity.mode || 'trim-transcript-with-summary',
    },
    bookkeeping: {
      ...seedBookkeeping,
      createdAt: new Date().toISOString(),
      compilerVersion: seedBookkeeping.compilerVersion || HANDOFF_COMPILER_VERSION,
      seedKind: seedBookkeeping.seedKind || 'message-replay',
      sourceAgentId: sanitizeFragment(agentId),
      sourceSessionPath: path.resolve(String(sessionPath || '').trim()),
      sourceRecord: buildSourceRecord(sourceRecord),
      policy: seedBookkeeping.trimPolicy ?? seedBookkeeping.policy ?? {},
      stats: seedBookkeeping.trimStats ?? seedBookkeeping.stats ?? {},
    },
  };

  const handoffPath = getContextHandoffFilePath(userDataRoot, agentId, handoffId);
  await ensureDir(path.dirname(handoffPath));
  await fs.writeFile(handoffPath, `${JSON.stringify(handoff, null, 2)}\n`, 'utf8');

  return {
    handoff,
    handoffPath,
  };
}

export async function readHandoffPackage({ userDataRoot, agentId, handoffId, handoffPath }) {
  const resolvedPath = handoffPath
    ? path.resolve(String(handoffPath || '').trim())
    : getContextHandoffFilePath(userDataRoot, agentId, handoffId);
  const raw = await readJson(resolvedPath);
  let handoff;
  try {
    handoff = normalizeHandoffPackage(raw);
  } catch (error) {
    const wrapped = new Error(error instanceof Error ? error.message : String(error));
    wrapped.statusCode = 400;
    // T002：接力材料校验失败的稳定错误 code——失败收敛按此记录阶段
    wrapped.code = 'handoff_invalid';
    throw wrapped;
  }
  return {
    handoff,
    handoffPath: resolvedPath,
  };
}
