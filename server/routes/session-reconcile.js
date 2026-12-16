/**
 * 会话索引对账模块（ADR-0062 决策 3 / 4）。
 *
 * 唯一职责：把「会话文件 → 索引派生字段」这条补救通道收敛到一处。
 *   - 回填：记录不满足契约（`isIndexRecordComplete`）时，从会话文件重新派生
 *     展示字段并写入。
 *   - 纠偏：文件 mtime / size 与记录的 `fileMtimeMs` / `fileSize` 不一致
 *     （保存后通知丢失）时，重新派生。
 *   - 登记：索引有记录而会话文件缺失时只写诊断，不删除记录（删除不可逆，
 *     留给显式的人工处置）。
 *
 * 派生函数（`deriveSessionDisplayRecord`）由原富读取的重算逻辑改造而来，
 * 此后只存在于本模块：读路径不再 stat / 读文件 / 写索引，列表读模块唯一的
 * 例外是 `await` 一次性回填，任务体在本模块。
 *
 * 触发点只有两个（不设常驻巡检）：某 agent 启动后首次被读取（回填 + 后台
 * 对账）、runtime 结束（核对该 runtime 名下的会话）。
 */

import path from 'path';
import { promises as fs } from 'fs';

import { USER_DATA_ROOT, PH_STYLE_WORKSPACE_AGENT_IDS, DEFAULT_COMPRESS_RATIO } from '../shared/constants.js';
import {
  sanitizeSessionFragment, cleanSessionText, isWorkspaceSessionAgent,
} from '../shared/string-helpers.js';
import {
  readSessionIndexShared, updateSessionIndex,
  getPrebuiltSessionFilePath, normalizeSessionMetadata,
} from '../shared/session-access.js';
import { readSessionSnapshotFile } from '../shared/session-file-reader.js';
import { normalizeHandoffPackage } from '../shared/handoff-payload.js';
import { recordSidebarDiagnosticEvent } from '../shared/sidebar-diagnostics.js';
import { resolveSessionModelInfo } from './model-config.js';
import {
  META_VERSION,
  isIndexRecordComplete,
  extractTokenUsage,
  extractLastMessagePreview,
  resolveSessionModelFromRecord,
  buildNamedSessionTitle,
} from './session-helpers-pure.js';

// 一次性回填的等待上限（ADR-0062 决策 2：有界，超时按占位返回、回填继续后台）。
export const INITIAL_BACKFILL_TIMEOUT_MS = 10_000;

// 一次对账的并发上限（逐条限流，避免瞬时打开上千文件句柄）。
const RECONCILE_CONCURRENCY = 8;

function handoffsDirFor(agentId) {
  return path.join(USER_DATA_ROOT, 'context-handoffs', sanitizeSessionFragment(agentId || 'programming-helper'));
}

/**
 * handoff 目录 → sessionId 的摘要表（hasSummary 与 compact 标题的唯一来源）。
 * 只认非 synthetic 的 handoff，同会话取 createdAt 最新一条。
 */
async function buildSessionSummaryMap(agentId) {
  const map = new Map();
  const handoffsDir = handoffsDirFor(agentId);
  try {
    const files = await fs.readdir(handoffsDir);
    for (const file of files) {
      if (!file.startsWith('handoff-') || !file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(handoffsDir, file), 'utf8');
        const parsed = normalizeHandoffPackage(JSON.parse(raw));
        const sourceSessionId = parsed.identity?.sourceSessionId;
        const bookkeeping = parsed.bookkeeping && typeof parsed.bookkeeping === 'object' ? parsed.bookkeeping : {};
        if (sourceSessionId && !bookkeeping.stats?.synthetic) {
          const existing = map.get(sourceSessionId);
          const thisCreatedAt = bookkeeping.createdAt || '';
          if (!existing || thisCreatedAt > (existing.createdAt || '')) {
            map.set(sourceSessionId, {
              sessionTitle: cleanSessionText(bookkeeping.sessionTitle),
              createdAt: thisCreatedAt,
            });
          }
        }
      } catch { /* 单条 handoff 损坏不阻塞对账 */ }
    }
  } catch { /* 无 handoff 目录 == 无摘要 */ }
  return map;
}

/**
 * 派生单条会话的展示字段（唯一派生函数）。
 *
 * `stat` 由调用方先取（对账一次 stat 同时服务「是否需要重算」与派生；读路径
 * 不经过本函数）。文件缺失时返回空值占位（决策 2：不隐藏记录、不报错），
 * `exists === false` 标记该事实。
 *
 * @param {string} agentId
 * @param {object} record 索引记录
 * @param {{ summaryMap: Map, modelInfo: object, workspaceState: object|null, stat: object }} context
 */
export async function deriveSessionDisplayRecord(agentId, record, context) {
  const { summaryMap, modelInfo, workspaceState, stat } = context;
  const sessionPath = getPrebuiltSessionFilePath(agentId, record.id);
  const normalizedAgentId = sanitizeSessionFragment(agentId);
  const metadata = normalizeSessionMetadata(record.metadata);
  const isPhStyleWorkspace = PH_STYLE_WORKSPACE_AGENT_IDS.has(normalizedAgentId);
  const formId = cleanSessionText(record.formId) || (isPhStyleWorkspace ? '' : 'startup-form');
  const sourceForm = workspaceState?.forms?.[formId] || {};
  const startupForm = isPhStyleWorkspace ? {} : (workspaceState?.forms?.['startup-form'] || {});
  const featureName = cleanSessionText(record.featureName) || cleanSessionText(sourceForm.feature_name) || cleanSessionText(startupForm.feature_name);
  const agentName = cleanSessionText(record.agentName) || cleanSessionText(sourceForm.agent_name || sourceForm.assembly_name) || cleanSessionText(startupForm.agent_name);
  const taskTitle = cleanSessionText(record.taskTitle) || cleanSessionText(sourceForm.task_title) || cleanSessionText(startupForm.task_title);
  const projectName = cleanSessionText(record.projectName);
  const taskType = cleanSessionText(record.taskType) || cleanSessionText(sourceForm.task_type) || cleanSessionText(startupForm.task_type);
  const goal = cleanSessionText(record.goal) || cleanSessionText(sourceForm.goal) || cleanSessionText(startupForm.goal);
  const constraints = cleanSessionText(record.constraints) || cleanSessionText(sourceForm.constraints) || cleanSessionText(startupForm.constraints);
  const expectedOutput = cleanSessionText(record.expectedOutput) || cleanSessionText(sourceForm.expected_output) || cleanSessionText(startupForm.expected_output);
  const targetFiles = cleanSessionText(record.targetFiles) || cleanSessionText(sourceForm.target_files) || cleanSessionText(startupForm.target_files);
  const referenceMaterials = cleanSessionText(record.referenceMaterials) || cleanSessionText(sourceForm.reference_materials) || cleanSessionText(startupForm.reference_materials);
  // NOTE: 不得回退 workspaceState.openDirectory（那是「当前打开的目录」，不是
  // 会话创建时的目录），否则空目录会话会出现在每个打开的目录里。
  const openDirectory = (normalizedAgentId === 'agent-creator' || normalizedAgentId === 'flow-workspace') && formId === 'assembly-form'
    ? (cleanSessionText(sourceForm.env_dir) || cleanSessionText(record.openDirectory))
    : cleanSessionText(record.openDirectory);
  const displayName = (normalizedAgentId === 'agent-creator' || (normalizedAgentId === 'flow-workspace' && formId === 'assembly-form'))
    ? agentName
    : (isPhStyleWorkspace ? taskTitle : (normalizedAgentId === 'agent-studio' ? (projectName || goal) : featureName));
  const hasSummary = summaryMap ? summaryMap.has(record.id) : false;
  const compactTitle = summaryMap?.get(record.id)?.sessionTitle || '';

  if (!stat) {
    return {
      id: record.id,
      title: cleanSessionText(record.title) || compactTitle || buildNamedSessionTitle(displayName, record.createdAt || new Date().toISOString()),
      featureName,
      agentName,
      projectName,
      taskTitle,
      taskType,
      goal,
      constraints,
      expectedOutput,
      targetFiles,
      referenceMaterials,
      workspaceAgentId: record.workspaceAgentId || 'main',
      projectId: cleanSessionText(record.projectId),
      sessionType: cleanSessionText(record.sessionType) || 'main',
      status: cleanSessionText(record.status),
      archived: record.archived === true,
      todo: record.todo === true,
      metadata,
      formId,
      openDirectory,
      createdAt: record.createdAt || new Date().toISOString(),
      updatedAt: record.updatedAt || record.createdAt || new Date().toISOString(),
      path: sessionPath,
      exists: false,
      bytes: 0,
      messageCount: 0,
      preview: '',
      hasSummary: false,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      contextLength: null,
      compressRatio: DEFAULT_COMPRESS_RATIO,
      modelName: '',
    };
  }

  // 快路径：文件未变且记录契约完整 → 索引里的派生字段就是权威值。
  if (record.fileMtimeMs === stat.mtimeMs && record.fileSize === stat.size && isIndexRecordComplete(record)) {
    const sessionModelInfo = resolveSessionModelFromRecord(record, { default: modelInfo });
    return {
      id: record.id,
      title: cleanSessionText(record.title) || compactTitle || buildNamedSessionTitle(displayName, record.createdAt || stat.mtime.toISOString()),
      featureName,
      agentName,
      projectName,
      taskTitle,
      taskType,
      goal,
      constraints,
      expectedOutput,
      targetFiles,
      referenceMaterials,
      workspaceAgentId: record.workspaceAgentId || 'main',
      projectId: cleanSessionText(record.projectId),
      sessionType: cleanSessionText(record.sessionType) || 'main',
      status: cleanSessionText(record.status),
      archived: record.archived === true,
      todo: record.todo === true,
      metadata,
      formId,
      openDirectory,
      createdAt: record.createdAt || stat.birthtime.toISOString(),
      updatedAt: record.updatedAt || (record.savedAt ? new Date(record.savedAt).toISOString() : stat.mtime.toISOString()),
      path: sessionPath,
      exists: true,
      bytes: stat.size,
      messageCount: record.messageCount,
      preview: cleanSessionText(record.preview),
      hasSummary,
      tokenUsage: record.tokenUsage,
      contextLength: sessionModelInfo.contextLength || null,
      compressRatio: sessionModelInfo.compressRatio || DEFAULT_COMPRESS_RATIO,
      modelName: sessionModelInfo.modelName || '',
    };
  }

  const parsed = await readSessionSnapshotFile(sessionPath);
  const messages = Array.isArray(parsed?.runtime?.context?.messages) ? parsed.runtime.context.messages : [];
  const preview = extractLastMessagePreview(messages);
  const tokenUsage = extractTokenUsage(parsed);
  // 版本升级和文件变化都不能证明会话换了模型。配置只用于填补缺失字段。
  const sessionModelInfo = resolveSessionModelFromRecord(record, { default: modelInfo });
  const savedAt = typeof parsed?.savedAt === 'number' ? parsed.savedAt : null;
  const result = {
    id: record.id,
    title: cleanSessionText(record.title) || compactTitle || buildNamedSessionTitle(displayName, record.createdAt || stat.mtime.toISOString()),
    featureName,
    agentName,
    projectName,
    taskTitle,
    taskType,
    goal,
    constraints,
    expectedOutput,
    targetFiles,
    referenceMaterials,
    workspaceAgentId: record.workspaceAgentId || 'main',
    projectId: cleanSessionText(record.projectId),
    sessionType: cleanSessionText(record.sessionType) || 'main',
    status: cleanSessionText(record.status),
    archived: record.archived === true,
    todo: record.todo === true,
    metadata,
    formId,
    openDirectory,
    createdAt: record.createdAt || stat.birthtime.toISOString(),
    updatedAt: savedAt !== null ? new Date(savedAt).toISOString() : (record.updatedAt || stat.mtime.toISOString()),
    path: sessionPath,
    exists: true,
    bytes: stat.size,
    messageCount: messages.length,
    preview,
    hasSummary,
    tokenUsage,
    contextLength: sessionModelInfo.contextLength || null,
    compressRatio: sessionModelInfo.compressRatio || DEFAULT_COMPRESS_RATIO,
    modelName: sessionModelInfo.modelName || '',
  };
  // 写回载荷非枚举，不进 API JSON 响应。
  Object.defineProperty(result, '_metaWriteback', {
    value: {
      fileMtimeMs: stat.mtimeMs,
      fileSize: stat.size,
      messageCount: messages.length,
      preview,
      tokenUsage,
      savedAt,
      metaVersion: META_VERSION,
      modelName: sessionModelInfo.modelName || '',
      contextLength: sessionModelInfo.contextLength || null,
      compressRatio: sessionModelInfo.compressRatio || DEFAULT_COMPRESS_RATIO,
    },
    enumerable: false,
    configurable: true,
  });
  return result;
}

/**
 * 展示记录 + 索引记录 → 索引契约字段补丁。
 *
 * 只产出由会话文件决定的展示派生字段；归属、标题来源等由写入点自己维护的
 * 字段原样保留。
 */
export function buildIndexPatchFromDisplay(summary, existingRecord = {}) {
  const writeback = summary?._metaWriteback && typeof summary._metaWriteback === 'object'
    ? summary._metaWriteback
    : {};
  return {
    fileMtimeMs: Number.isFinite(writeback.fileMtimeMs) ? writeback.fileMtimeMs : existingRecord.fileMtimeMs,
    fileSize: Number.isFinite(writeback.fileSize) ? writeback.fileSize : (Number(summary?.bytes) || existingRecord.fileSize || 0),
    messageCount: Number.isFinite(summary?.messageCount) ? summary.messageCount : 0,
    preview: cleanSessionText(summary?.preview),
    hasSummary: summary?.hasSummary === true,
    tokenUsage: summary?.tokenUsage && typeof summary.tokenUsage === 'object'
      ? summary.tokenUsage
      : { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    savedAt: Number.isFinite(writeback.savedAt) ? writeback.savedAt : existingRecord.savedAt,
    metaVersion: Number.isFinite(writeback.metaVersion) ? writeback.metaVersion : META_VERSION,
    modelName: cleanSessionText(summary?.modelName),
    contextLength: Number.isFinite(summary?.contextLength) && summary.contextLength > 0
      ? summary.contextLength
      : null,
    compressRatio: Number.isFinite(summary?.compressRatio) && summary.compressRatio > 0
      ? summary.compressRatio
      : 80,
    updatedAt: cleanSessionText(summary?.updatedAt) || existingRecord.updatedAt,
  };
}

/** 对账期间记录被改动的判定（并发写保护，沿用原一次性迁移的同一组字段）。 */
function recordChangedDuringReconcile(before, current) {
  if (!before || !current) return true;
  return before.fileMtimeMs !== current.fileMtimeMs
    || before.fileSize !== current.fileSize
    || before.updatedAt !== current.updatedAt;
}

/** 有界并发 map（保持输入顺序）。 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/**
 * 对账模块工厂。
 *
 * @param {{ readWorkspaceState: (agentId: string) => Promise<object> }} deps
 */
export function createSessionReconcile(deps) {
  const { readWorkspaceState } = deps;
  // 同一工作空间串行；运行中的一轮不吞掉进入队列的新退出事件。
  const _inflight = new Map();
  // 已完成「首次读取触发」的 agent（之后的读取永不等待、也不重复触发）。
  const _initialized = new Set();

  async function deriveContext(agentId) {
    const [summaryMap, modelInfo, workspaceState] = await Promise.all([
      buildSessionSummaryMap(agentId),
      resolveSessionModelInfo(agentId).catch(() => ({})),
      isWorkspaceSessionAgent(agentId)
        ? readWorkspaceState(agentId).catch(() => null)
        : Promise.resolve(null),
    ]);
    return { summaryMap, modelInfo: modelInfo || {}, workspaceState };
  }

  /**
   * 对某 agent 的全部（或指定）会话执行一次对账：回填 / 纠偏 / 登记。
   *
   * - 每条先 stat：文件缺失 → 登记（不删记录）；记录不完整或文件版本不一致
   *   → 重新派生。
   * - 按记录尽力而为，整体一次提交（单个 `updateSessionIndex` 事务）。
   * - 并发写保护：对账期间被改动的记录不覆盖，留给下一次对账。
   *
   * @param {string} agentId
   * @param {{ sessionIds?: string[] }} [options]
   */
  async function reconcileAgent(agentId, options = {}) {
    const startedAt = Date.now();
    const snapshot = await readSessionIndexShared(agentId);
    const onlyIds = Array.isArray(options.sessionIds) && options.sessionIds.length > 0
      ? new Set(options.sessionIds.map((id) => cleanSessionText(id)).filter(Boolean))
      : null;
    const records = onlyIds
      ? snapshot.sessions.filter((record) => onlyIds.has(record.id))
      : snapshot.sessions;
    if (records.length === 0) {
      return { repaired: 0, missing: 0, skipped: 0, totalMs: Date.now() - startedAt };
    }

    const stats = await mapWithConcurrency(records, RECONCILE_CONCURRENCY, async (record) => ({
      record,
      stat: await fs.stat(getPrebuiltSessionFilePath(agentId, record.id)).catch(() => null),
    }));
    const missingRecords = stats.filter((entry) => !entry.stat);
    const pending = stats.filter((entry) => entry.stat && (
      !isIndexRecordComplete(entry.record)
      || entry.record.fileMtimeMs !== entry.stat.mtimeMs
      || entry.record.fileSize !== entry.stat.size
    ));
    if (pending.length === 0 && missingRecords.length === 0) {
      return { repaired: 0, missing: 0, skipped: 0, totalMs: Date.now() - startedAt };
    }

    // 派生上下文（接续目录整扫 + 逐 handoff 读正文、模型配置、工作空间状态）
    // 只为重新派生准备。只有缺失记录时没有派生消费方：登记本身不需要它，
    // 而整扫接续目录是这条路径上最重的 I/O。
    const patches = new Map();
    if (pending.length > 0) {
      const context = await deriveContext(agentId);
      const derived = await mapWithConcurrency(pending, RECONCILE_CONCURRENCY, async ({ record, stat }) => ({
        record,
        display: await deriveSessionDisplayRecord(agentId, record, { ...context, stat })
          .catch(() => null),
      }));
      for (const { record, display } of derived) {
        if (!display || display.exists === false) continue;
        patches.set(record.id, { before: record, patch: buildIndexPatchFromDisplay(display, record) });
      }
    }

    let repaired = 0;
    let skipped = 0;
    if (patches.size > 0) {
      await updateSessionIndex(agentId, (index) => {
        let changed = false;
        const sessions = index.sessions.map((record) => {
          const target = patches.get(record.id);
          if (!target) return record;
          if (recordChangedDuringReconcile(target.before, record)) {
            skipped += 1;
            return record;
          }
          repaired += 1;
          changed = true;
          const next = { ...record, ...target.patch };
          // handoff 写入不改会话文件指纹或活动时间，摘要状态单独保护。
          if (target.before.hasSummary !== record.hasSummary) next.hasSummary = record.hasSummary;
          // 手动刷新用量也不推进活动时间；保留扫描开始后已提交的新计数。
          const lastRequestUsage = record.tokenUsage?.lastRequestUsage;
          if (JSON.stringify(target.before.tokenUsage?.lastRequestUsage) !== JSON.stringify(lastRequestUsage)) {
            next.tokenUsage = { ...next.tokenUsage, lastRequestUsage };
          }
          return next;
        });
        return changed ? { ...index, sessions } : index;
      });
    }

    // 修复使 revision +1（updateSessionIndex 语义），前端经 sinceRevision 刷新。
    void recordSidebarDiagnosticEvent({
      kind: 'system',
      operation: 'session_reconcile',
      phase: 'completed',
      agentId: String(agentId || '').slice(0, 128),
      sessionCount: records.length,
      writebackCount: repaired,
      missingCount: missingRecords.length,
      skippedCount: skipped,
      totalMs: Date.now() - startedAt,
      result: 'success',
    }, { source: 'server' });

    return { repaired, missing: missingRecords.length, skipped, totalMs: Date.now() - startedAt };
  }

  async function runReconcilePass(agentId, sessionIds) {
    try {
      return await reconcileAgent(agentId, { sessionIds });
    } catch (error) {
      void recordSidebarDiagnosticEvent({
        kind: 'system',
        operation: 'session_reconcile',
        phase: 'failed',
        agentId: String(agentId || '').slice(0, 128),
        errorCode: error?.code || 'reconcile_failed',
        result: 'failed',
      }, { source: 'server' });
      return { repaired: 0, missing: 0, skipped: 0, failed: true };
    }
  }

  /** 同一 agent 串行核对；只合并尚未开始的工作，不能拿旧扫描代替新退出事件。 */
  function reconcileAgentOnce(agentId, { sessionIds } = {}) {
    const key = sanitizeSessionFragment(agentId);
    const scope = sessionIds?.length ? new Set(sessionIds) : null; // null = 全量
    const existing = _inflight.get(key);
    if (existing) {
      if (!scope || existing.pending === undefined) existing.pending = scope;
      else if (existing.pending) for (const id of scope) existing.pending.add(id);
      return existing.task;
    }
    const queue = { pending: scope, task: null };
    _inflight.set(key, queue);
    queue.task = (async () => {
      try {
        let result;
        while (queue.pending !== undefined) {
          const next = queue.pending;
          queue.pending = undefined;
          result = await runReconcilePass(agentId, next ? [...next] : undefined);
        }
        return result;
      } finally {
        _inflight.delete(key);
      }
    })();
    return queue.task;
  }

  /**
   * 启动后某 agent 首次被读取（列表读路径唯一的 `await` 点）。
   *
   * - 存量记录不满足契约 → 等待一次性回填完成（上限 `INITIAL_BACKFILL_TIMEOUT_MS`，
   *   超时按占位返回、回填继续在后台跑完）。
   * - 记录已完整 → 不等待，后台触发一次对账（覆盖「文件比索引新」的滞后）。
   * - 之后的读取立即返回。
   * - 索引读取失败 → 不记「已初始化」，错误上抛；存储恢复后的下一次读取仍会
   *   走完整流程（一次性回填不能因一次存储故障而永久跳过）。
   */
  async function ensureAgentListReady(agentId) {
    const key = sanitizeSessionFragment(agentId);
    if (_initialized.has(key)) return;
    // 先占位再读索引：并发读取共享同一个「已初始化」事实，不会各自跑一遍。
    _initialized.add(key);
    let snapshot;
    try {
      snapshot = await readSessionIndexShared(agentId);
    } catch (error) {
      // 索引读取本身就是存储故障的暴露点（不可读）。此时若保留占位，该
      // agent 在本进程内永远不会再补一次回填——「一次性」会退化成「零次」。
      // 撤回占位后把错误上抛（存储故障按错误处理，ADR-0062 决策 2 尾句），
      // 存储恢复后的下一次读取会重新走完整流程。
      _initialized.delete(key);
      throw error;
    }
    // 零会话 agent 不付磁盘成本（无文件可对账）。
    if (snapshot.sessions.length === 0) return;

    const hasIncomplete = snapshot.sessions.some((record) => !isIndexRecordComplete(record));
    if (!hasIncomplete) {
      void reconcileAgentOnce(agentId);
      return;
    }

    const task = reconcileAgentOnce(agentId);
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), INITIAL_BACKFILL_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([task, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * runtime 结束（正常或异常）后的核对。由既有退出回调面（onAgentExit）驱动，
   * 不另写进程存活判定。`sessionId` 为空时核对整个 agent。
   */
  function onRuntimeExit(agentId, sessionId) {
    const ids = cleanSessionText(sessionId) ? [cleanSessionText(sessionId)] : undefined;
    return reconcileAgentOnce(agentId, { sessionIds: ids });
  }

  return {
    reconcileAgent,
    reconcileAgentOnce,
    ensureAgentListReady,
    onRuntimeExit,
  };
}
