import path from 'path';
import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';

import { USER_DATA_ROOT, AGENTS_ROOT, PH_STYLE_WORKSPACE_AGENT_IDS, DEFAULT_COMPRESS_RATIO } from '../shared/constants.js';
import { normalizePathCasing } from '../shared/fs-helpers.js';
import {
  sanitizeSessionFragment, cleanSessionText, isWorkspaceSessionAgent,
  getAssemblyWorkspaceDir, normalizeClientAgentId,
} from '../shared/string-helpers.js';
import {
  readSessionIndex, readSessionIndexShared, querySessionIndexPage, countSessionIndexPage,
  updateSessionIndex,
  aggregateSessionActivity,
  getPrebuiltSessionFilePath,
  normalizeSessionMetadata, computeNextSessionNumber,
  findPrebuiltSessionRecordShared,
  SESSION_TITLE_STATE, normalizeSessionTitleState,
} from '../shared/session-access.js';
import { getAgentRuntime, isManagedRuntimeRunning } from '../shared/agent-access.js';
import { readThreadMembershipSnapshot } from '../shared/thread-membership.js';
import { resolveSessionModelInfo } from './model-config.js';
import { removeOpenSession } from '../shared/open-sessions-tracker.js';
import { createSessionHandoffHelpers } from './session-handoff-helpers.js';
import { recordSidebarDiagnosticEvent } from '../shared/sidebar-diagnostics.js';
import { readSessionSnapshotFile } from '../shared/session-file-reader.js';
import { normalizeHandoffPackage } from '../shared/handoff-payload.js';
import { resolveNewSessionAgent } from '../shared/workspace-agents.js';
import { supportsSessionRuntimeMode } from '../shared/coder-runtime-policy.js';
import { getPhProject, getPhSessionGateInfo, resolvePhProjectDirectory } from './ph-projects.js';
import { getCreativeWorkshopProject } from './creative-workshop-projects.js';
import { getSessionProjectId } from '../shared/session-project.js';
import {
  readSessionDirectoryPolicy,
  resolveDeclaredSessionDirectory,
} from '../shared/workspace-session-directory.js';

import {
  META_VERSION,
  extractTokenUsage,
  extractLastMessagePreview,
  resolveSessionModelFromRecord,
  buildFeatureSessionTitle,
  buildNamedSessionTitle,
  searchInTextPure,
  extractToolCallLabel,
  buildSessionTrimPreview,
  buildSessionTrimMessagePreview,
  estimatePreambleCharCount,
  buildConversationListRow,
  buildLightPrebuiltSessionRecord,
  buildSessionDirectoryEntries,
  EMPTY_SESSION_TOKEN_USAGE,
  sortSidebarSessions,
  trimSessionRecordForWire,
  cleanStudioFeatureIds,
} from './session-helpers-pure.js';

import { searchSessionsContent } from './session-search-index.js';

// Re-export pure functions for backward compatibility
export {
  META_VERSION,
  extractTokenUsage,
  extractLastMessagePreview,
  resolveSessionModelFromRecord,
  searchInTextPure,
  extractToolCallLabel,
  buildSessionTrimPreview,
  buildSessionTrimMessagePreview,
  estimatePreambleCharCount,
  buildLightPrebuiltSessionRecord,
  buildSessionDirectoryEntries,
  sortSidebarSessions,
  trimSessionRecordForWire,
  cleanStudioFeatureIds,
};

// 归档/删除 active 会话后的后继选择。无 ctx 依赖，提为模块级纯函数以便单测。
function getSessionRecencyValue(session) {
  return String(session?.updatedAt || session?.createdAt || '');
}

export function selectFallbackSession(agentId, sessions, sourceSession) {
  const candidates = sessions.filter((session) => (
    session?.archived !== true
  ));
  if (PH_STYLE_WORKSPACE_AGENT_IDS.has(sanitizeSessionFragment(agentId))) {
    // 归属优先于目录（ticket 044）：回选只在来源会话自己的集合内进行——
    // 项目会话回选同项目运行中会话，目录会话回选同目录且非项目的运行中
    // 会话；绝不让删除/归档 A 内会话回选到 D 或 B（同路径也不行）。
    const sourceProjectId = cleanSessionText(sourceSession?.projectId);
    if (sourceProjectId) {
      candidates.splice(0, candidates.length, ...candidates.filter((session) => (
        cleanSessionText(session?.projectId) === sourceProjectId
        && isManagedRuntimeRunning(getAgentRuntime(agentId, session.id))
      )));
    } else {
      const sourceDirectory = String(sourceSession?.openDirectory || '').trim().replace(/\\/g, '/').toLowerCase();
      if (!sourceDirectory) return null;
      // PH 后继只选仍在运行的会话：目录下再无运行中会话时回退 null，
      // 归档/删除路由据此跳过 startManagedAgent，而不是复活已停止的会话。
      candidates.splice(0, candidates.length, ...candidates.filter((session) => (
        !cleanSessionText(session?.projectId)
        && String(session?.openDirectory || '').trim().replace(/\\/g, '/').toLowerCase() === sourceDirectory
        && isManagedRuntimeRunning(getAgentRuntime(agentId, session.id))
      )));
    }
  }
  return candidates.sort((left, right) => (
    getSessionRecencyValue(right).localeCompare(getSessionRecencyValue(left))
    || String(right?.id || '').localeCompare(String(left?.id || ''))
  ))[0] || null;
}

/**
 * 会话列表出口过滤「删除事务进行中」的线程成员（幽灵重现修复）。
 * 删除事务（drain 等待 + 级联清理，秒级）完成前，会话索引里成员仍在：
 * 不过滤的话，前端乐观移除后侧栏轮询会把已删会话重新投回（先消失、
 * 再以「正在删除」虚状态重现的闪烁）。activeSessionId 指向被过滤成员时
 * 回退到剩余首个（与索引读路径的既有回退语义一致）。
 * 分页计数（sessionTotal 等）保持原值：瞬时偏 1 在事务完成即恢复，
 * 逐桶修正需要成员归档事实，得不偿失。
 */
export function excludeInflightDeleteSessions(result, inflightSessionIds) {
  if (!result || !Array.isArray(inflightSessionIds) || inflightSessionIds.length === 0) return result;
  const sessions = Array.isArray(result.sessions) ? result.sessions : [];
  const excluded = new Set(
    inflightSessionIds.map((id) => String(id || '').trim()).filter(Boolean),
  );
  if (excluded.size === 0) return result;
  const kept = sessions.filter((session) => !excluded.has(String(session?.id || '').trim()));
  if (kept.length === sessions.length) return result;
  const activeSessionId = excluded.has(String(result.activeSessionId || '').trim())
    ? (kept[0]?.id ?? null)
    : result.activeSessionId;
  return { ...result, sessions: kept, activeSessionId };
}

export function createSessionHelpers(ctx) {
  const {
    readWorkspaceState,
    writeWorkspaceState,
    discoverAgents,
    enrichAgent,
    startManagedAgent,
    waitForManagedRuntimeReady,
    // 启动期空会话清理的线程守卫：cleanup 直接删文件，不经 delete
    // 路由——head 会话属于某活跃线程时不能单独删除；删除服务会明确拒绝，
    // 避免线程失去 head 后成为孤儿。
    assertSessionDeletable = null,
    // 「删除事务进行中」的线程成员查询（生产 = threadDelete 服务）：
    // 会话列表出口过滤用（见 excludeInflightDeleteSessions）。
    getInflightDeleteSessionIds = null,
    // 启动后首次读取触发的一次性回填（生产 = session-reconcile 模块）。
    // ADR-0062 决策 2：读路径唯一的 await 点，任务体不在本模块。
    ensureAgentListReady = null,
  } = ctx;

async function getNextNewSessionTitle(agentId, openDirectory, projectId = '') {
  const index = await readSessionIndexShared(agentId);
  return `新对话${computeNextSessionNumber(index.sessions, openDirectory, { projectId })}`;
}

async function setSessionHasSummary(agentId, sessionId, hasSummary) {
  return updateSessionIndex(agentId, (index) => {
    let found = false;
    const sessions = index.sessions.map((record) => {
      if (record.id !== cleanSessionText(sessionId)) return record;
      found = true;
      if (record.hasSummary === (hasSummary === true)) return record;
      return { ...record, hasSummary: hasSummary === true };
    });
    return found ? { ...index, sessions } : index;
  });
}

async function findSessionSummary(agentId, sessionId) {
  const handoffsDir = path.join(USER_DATA_ROOT, 'context-handoffs', sanitizeSessionFragment(agentId || 'programming-helper'));
  try {
    const files = await fs.readdir(handoffsDir);
    for (const file of files) {
      if (!file.startsWith('handoff-') || !file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(handoffsDir, file), 'utf8');
        const parsed = normalizeHandoffPackage(JSON.parse(raw));
        if (parsed.identity?.sourceSessionId === sessionId && !parsed.bookkeeping?.stats?.synthetic) {
          return parsed;
        }
      } catch {}
    }
  } catch {}
  return null;
}

async function findSessionSummaryPath(agentId, sessionId) {
  const handoffsDir = path.join(USER_DATA_ROOT, 'context-handoffs', sanitizeSessionFragment(agentId || 'programming-helper'));
  try {
    const files = await fs.readdir(handoffsDir);
    for (const file of files) {
      if (!file.startsWith('handoff-') || !file.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(handoffsDir, file), 'utf8');
        const parsed = normalizeHandoffPackage(JSON.parse(raw));
        if (parsed.identity?.sourceSessionId === sessionId && !parsed.bookkeeping?.stats?.synthetic) {
          return path.join(handoffsDir, file);
        }
      } catch {}
    }
  } catch {}
  return null;
}

async function readSessionSnapshotForContinuity(agentId, sessionId) {
  try {
    // 统一助手解码展开（2.2 差量形态），快照交给框架摘要/连续性变换
    return await readSessionSnapshotFile(getPrebuiltSessionFilePath(agentId, sessionId));
  } catch {
    return null;
  }
}

// 侧栏投影缓存：PH 索引可达数千会话，秒级轮询（get_connected_agents 与
// prebuilt_sessions 条件刷新）每次重复「全量 buildLight + 排序」是主线程
// CPU 停顿的主要来源之一（服务进程实测 readModelMs p50 134ms，单轮 ga 主
// 线程 CPU 达数百 ms，且直接拖慢同进程创建请求的索引提交段）。以共享索引
// 对象与共享线程成员表对象的身份作键（WeakMap，与 _sessionRecordMaps 同
// 构）：任一文件变化 → readSessionIndexShared / readThreadMembership 返回
// 新对象 → 缓存条目自然失效并被回收，无显式版本管理。
//
// 契约：projection.sessions 与本函数返回值共享（wireTrim / 分页未激活时
// 原样透出），调用方只读，不得修改（readSessionIndexShared 同款契约）。
const _sidebarProjectionCache = new WeakMap(); // index → Map<membership, projection>

/**
 * 会话列表读取（ADR-0062 决策 1 / 2）：索引是唯一读模型。
 *
 * 本函数及其下游不 stat / 不读会话文件 / 不扫 handoff 目录 / 不写索引；
 * 不满足记录契约的记录照常返回，缺失字段以空值占位（`buildLightPrebuiltSessionRecord`
 * 的默认值），不隐藏、不报错。修复在离线对账任务里，见 session-reconcile.js。
 */
async function listPrebuiltSessionsFromIndex(agentId, options = {}) {
  const startedAt = Date.now();
  const index = await readSessionIndexShared(agentId);
  const indexLoadedAt = Date.now();

  const readModelStartedAt = Date.now();
  // activeSessionId 回退链保持旧语义：索引声明值 → （分页路径）db meta →
  // 按 updated_at 排序的最新会话。index.sessions[0] 是 position 顺序（插入序），
  // 不是旧实现的排序口径，不能进入回退链。
  let activeSessionId = index.activeSessionId || null;
  let pageRevision = null;
  const pageActive = options.sessionProjectDir !== undefined
    || options.sessionProjectId !== undefined
    || options.sessionId !== undefined
    || options.sessionQuery !== undefined
    || options.sessionArchived !== undefined
    || options.sessionOffset !== undefined
    || options.sessionLimit !== undefined;
  const threadSnapshot = options.threadSnapshot ?? await readThreadMembershipSnapshot();
  const membership = threadSnapshot.membersForAgent(agentId);
  let sessions = [];
  if (!pageActive) {
    // 全量投影只供未分页的内部消费（调度、远程连接、变更接口回带列表、
    // /api/agents 的 workspace_sessions）；分页列表由 SQLite 直接返回当前页，
    // 避免查询下推后仍在 JS 全量 buildLight + sort。
    //
    // 注意：本分支不做线程 head 过滤（历史代成员照常以普通行返回），与切换
    // 前的富读取全量分支一致——这是既有行为，不是本次切换引入的。是否过滤
    // 取决于上述消费方是否需要 head 口径，属 ADR-0062 遗留项，待一并决定；
    // 分页路径（下方 pageActive 分支）严格按 ADR-0032 过滤 head。
    let byMembership = _sidebarProjectionCache.get(index);
    if (!byMembership) {
      byMembership = new Map();
      _sidebarProjectionCache.set(index, byMembership);
    }
    let projection = byMembership.get(membership);
    if (!projection) {
      projection = {
        revision: Number(index.revision) || 0,
        sessions: sortSidebarSessions(index.sessions.map((record) =>
          buildLightPrebuiltSessionRecord(agentId, record))),
      };
      byMembership.clear();
      byMembership.set(membership, projection);
    }
    sessions = projection.sessions;
  }
  const defaultModelInfo = options.includeModelDefaults === false
    ? null
    : await resolveSessionModelInfo(agentId);
  const readModelMs = Date.now() - readModelStartedAt;

  // Wire 投影：分页（projectDir/query/archived/offset/limit 任一提供即激活）
  // 与字段裁剪（wireTrim）。分页激活时 sessions 为切片并携带 total/hasMore
  // 元信息；裁剪只在响应面发生，内部消费（active 会话解析等）使用上面的
  // 完整投影。
  const pageOptions = {
    projectDir: options.sessionProjectDir,
    projectId: options.sessionProjectId,
    sessionId: cleanSessionText(options.sessionId),
    query: options.sessionQuery,
    archived: options.sessionArchived,
    offset: options.sessionOffset,
    limit: options.sessionLimit,
    // ADR-0032 列表口径：一行 = 一段对话——**分页路径**按线程 head 过滤，
    // 历史代成员既不进切片也不进计数，head 按线程归档状态分桶。漏接会让历史
    // 代成员以普通会话行返回，「我的对话」混入 900+ 条只该经「历史 · N」入口
    // 到达的旧代记录，分页键位与计数同步失真（实测 2116 vs 应有的 1717）。
    // 无分页的全量路径（下方 `!pageActive` 分支）供内部消费方使用，不做 head
    // 过滤，与切换前一致——属 ADR-0062 遗留项，待 workspace_sessions 消费方
    // 口径一并决定（见该分支注释）。成员表复用上方已读取的共享实例（同文件
    // 版本同引用），不二次读取。
    threadMembership: membership,
  };
  let wireSessions = sessions;
  let pageMeta = {};
  let phActivity;
  if (pageActive) {
    const page = await querySessionIndexPage(agentId, {
      projectDir: pageOptions.projectDir,
      projectId: pageOptions.projectId,
      query: pageOptions.query,
      archived: pageOptions.archived,
      offset: pageOptions.offset,
      limit: pageOptions.limit,
      sessionId: pageOptions.sessionId,
      threadMembership: membership,
    });
    if (!activeSessionId) activeSessionId = page.activeSessionId || page.fallbackActiveSessionId || null;
    pageRevision = page.revision;
    phActivity = page.phActivity || null;
    wireSessions = page.slice.map((entry) => pageOptions.sessionId
      ? buildLightPrebuiltSessionRecord(agentId, entry.record)
      : buildConversationListRow(agentId, entry));
    pageMeta = {
      sessionTotal: page.total,
      sessionOffset: page.offset,
      sessionHasMore: page.offset + page.slice.length < page.total,
      sessionProjectDir: String(options.sessionProjectDir || '') || null,
      sessionProjectId: cleanSessionText(options.sessionProjectId) || null,
      mainTotal: page.mainTotal,
      archivedTotal: page.archivedTotal,
      ...(!pageOptions.sessionId ? { threadListVersion: threadSnapshot.version } : {}),
    };
  } else {
    phActivity = aggregateSessionActivity(sessions, membership);
  }
  if (options.wireTrim === true) {
    wireSessions = wireSessions.map(trimSessionRecordForWire);
    if (!pageActive) {
      // 计数与分页同一实现（SQL），JS 副本已删除（ADR-0062 决策 3）。
      pageMeta = await countSessionIndexPage(agentId, { threadMembership: membership });
    }
  }

  if (options.recordDiagnostics !== false) {
    void recordSidebarDiagnosticEvent({
      kind: 'list_perf',
      operation: 'list_sessions_index',
      phase: 'completed',
      agentId: String(agentId || '').slice(0, 128),
      sessionCount: wireSessions.length,
      indexMs: indexLoadedAt - startedAt,
      handoffMs: 0,
      sessionsMs: 0,
      readModelMs,
      totalMs: Date.now() - startedAt,
      lightCount: sessions.length,
      result: 'success',
    }, { source: 'server' });
  }
  // PH 活动信号（目录/项目排序）：分页路径从 DB 事务带回（querySessionIndexPage
  // 同事务聚合）；全量投影路径在内存 sessions 上聚合（projection 缓存命中时零
  // DB 往返，千级遍历毫秒内）。精确 sessionId 查询不带（前端属性级合并保留
  // 上一快照的信号）。
  return {
    revision: pageActive && typeof pageRevision === 'number' ? pageRevision : (Number(index.revision) || 0),
    activeSessionId: activeSessionId || sessions[0]?.id || null,
    ...(defaultModelInfo ? {
      contextLength: defaultModelInfo.contextLength || null,
      compressRatio: defaultModelInfo.compressRatio || DEFAULT_COMPRESS_RATIO,
    } : {}),
    ...pageMeta,
    ...(phActivity ? { phActivity } : {}),
    sessions: wireSessions,
  };
}

/**
 * 会话列表读取（唯一入口）。
 *
 * 读路径在这里有且只有一处 `await` 它模块的任务：`ensureAgentListReady`
 * 的一次性回填（ADR-0062 决策 2——升级步骤，不是读路径的修复分支）。
 * 之后同一 agent 的读取立即返回，不回退、不重算、不写索引。
 */
async function listPrebuiltSessions(agentId, options = {}) {
  if (typeof ensureAgentListReady === 'function') await ensureAgentListReady(agentId);
  const result = await listPrebuiltSessionsFromIndex(agentId, options);
  return excludeInflightDeleteSessions(
    result,
    typeof getInflightDeleteSessionIds === 'function' ? getInflightDeleteSessionIds(agentId) : [],
  );
}

async function createPrebuiltSession(agentId, options = {}) {
  const normalizedAgentId = sanitizeSessionFragment(agentId);
  const sessionMetadata = normalizeSessionMetadata(options.metadata);
  const isPhStyleWorkspace = PH_STYLE_WORKSPACE_AGENT_IDS.has(normalizedAgentId);
  const currentState = !isPhStyleWorkspace && isWorkspaceSessionAgent(agentId)
    ? await readWorkspaceState(agentId)
    : null;
  const requestedFormId = cleanSessionText(options.formId) || (isPhStyleWorkspace ? '' : 'startup-form');
  const startupForm = isPhStyleWorkspace ? {} : (currentState?.forms?.['startup-form'] || {});
  const sourceForm = currentState?.forms?.[requestedFormId] || startupForm;
  const sourceSessionId = cleanSessionText(options.sourceSessionId);
  // 普通创建无需预读索引：标题编号在 updateSessionIndex 锁内基于最新记录
  // 分配。只有派生创建需要读取来源记录，且使用共享只读快照避免深克隆。
  const sourceSession = sourceSessionId
    ? (await readSessionIndexShared(agentId)).sessions.find((session) => session.id === sourceSessionId) || null
    : null;
  const workspace = (await discoverAgents(AGENTS_ROOT)).find((entry) => entry.id === agentId);
  if (!workspace) throw Object.assign(new Error(`Unknown workspace: ${agentId}`), { statusCode: 404 });
  if (sourceSessionId && !sourceSession) {
    throw Object.assign(new Error(`Unknown source session: ${sourceSessionId}`), { statusCode: 404 });
  }
  // PH 归属释放窗口（项目改绑 / 会话归属转移）内拒绝派生：来源会话的归属
  // 正在被改写，此刻派生会按旧归属落盘、随即与来源分叉成不一致的兄弟。
  if (sourceSessionId) {
    const sourceOwnershipGate = getPhSessionGateInfo(sourceSessionId);
    if (sourceOwnershipGate) {
      throw Object.assign(new Error(sourceOwnershipGate.message), {
        statusCode: 409,
        code: sourceOwnershipGate.code,
      });
    }
  }
  const workspaceAgentId = resolveNewSessionAgent(workspace, options, sourceSession);
  // ── PH 项目归属（ticket 042）──────────────────────────────────────────
  // 显式 projectId 仅 PH 接受；无参数保持目录语义（不查找同路径项目）；
  // 派生会话（sourceSessionId）继承来源索引的归属，显式传入与来源不一致时
  // 报错——与 workspaceAgentId 的"A derived session must retain its source
  // Agent"同构，当前页面/工作空间选择不能覆盖来源归属。
  const requestedProjectId = cleanSessionText(options.projectId);
  if (requestedProjectId && normalizedAgentId !== 'programming-helper') {
    throw Object.assign(
      new Error(`projectId is only supported for programming-helper sessions: ${normalizedAgentId}`),
      { statusCode: 400 },
    );
  }
  const inheritedProjectId = getSessionProjectId(sourceSession);
  if (requestedProjectId && sourceSession && requestedProjectId !== inheritedProjectId) {
    throw Object.assign(
      new Error('A derived session must retain its source project'),
      { statusCode: 400 },
    );
  }
  const nextProjectId = requestedProjectId || inheritedProjectId;
  // ── 工坊项目归属（ADR-0070 Q20 / P1.2b）───────────────────────────────
  // 创意工坊项目与 PH 项目是两套互不读认的组织层：工坊项目只命名、不绑定
  // 目录，因此它不参与下面的目录解析（Q21 的目录优先级保持不变），也不写进
  // session 的 projectId 字段（那是 PH 语义）。显式 workshopProjectId 仅工坊
  // 接受；未指定即直属工作空间（记录不带该字段）。
  // 派生会话继承来源归属，显式传入与来源不一致时拒绝——与 workspaceAgentId /
  // projectId 的同构规则：当前页面选择不能改写来源归属。
  // 非字符串归属一律拒绝，不走 cleanSessionText（它把任何非字符串都读成 ''，
  // 等于把「传错了参数」静默降级成直属会话——归属是用户显式表达，读错不能猜）。
  const rawWorkshopProjectId = options.workshopProjectId;
  if (rawWorkshopProjectId !== undefined && rawWorkshopProjectId !== null
    && typeof rawWorkshopProjectId !== 'string') {
    throw Object.assign(new Error('workshopProjectId must be a string'), { statusCode: 400 });
  }
  const requestedWorkshopProjectId = cleanSessionText(rawWorkshopProjectId);
  if (requestedWorkshopProjectId && normalizedAgentId !== 'creative-workshop') {
    throw Object.assign(
      new Error(`workshopProjectId is only supported for creative-workshop sessions: ${normalizedAgentId}`),
      { statusCode: 400 },
    );
  }
  const inheritedWorkshopProjectId = cleanSessionText(sourceSession?.workshopProjectId);
  if (requestedWorkshopProjectId && sourceSession
    && requestedWorkshopProjectId !== inheritedWorkshopProjectId) {
    throw Object.assign(
      new Error('A derived session must retain its source workshop project'),
      { statusCode: 400 },
    );
  }
  const nextWorkshopProjectId = requestedWorkshopProjectId || inheritedWorkshopProjectId;
  // 显式归属必须能在工坊项目表里解析（非法 ID 400 / 未知 404 / 表损坏 500，
  // 语义由 getCreativeWorkshopProject 决定）；派生继承的值创建时已验证过，
  // 不在每次派生时重查。
  const workshopProject = requestedWorkshopProjectId
    ? await getCreativeWorkshopProject(nextWorkshopProjectId) : null;
  // 项目会话的运行/记录目录来自项目表当前记录；显式项目身份无效或未知直接
  // 报错（400/404/500 由 getPhProject 语义决定），不退回目录路径。
  const requestedDirectory = cleanSessionText(options.openDirectory);
  let phDirectory;
  if (isPhStyleWorkspace) {
    if (!nextProjectId && sourceSession && requestedDirectory
      && path.relative(requestedDirectory, sourceSession.openDirectory || '') !== '') {
      throw Object.assign(new Error('A derived session must retain its source directory'), { statusCode: 400 });
    }
    const project = nextProjectId ? await getPhProject(nextProjectId) : null;
    if (project?.archived && !sourceSession) {
      throw Object.assign(new Error(`PH project is archived: ${nextProjectId}`), { statusCode: 409 });
    }
    const directory = project ? project.workDirectory : (sourceSession ? sourceSession.openDirectory : requestedDirectory);
    if (!cleanSessionText(directory) || !path.isAbsolute(directory)) {
      throw Object.assign(new Error('新建编程小助手对话需要明确的项目或绝对工作目录'), { statusCode: 400 });
    }
    phDirectory = await resolvePhProjectDirectory(directory);
  }
  const createdAt = new Date().toISOString();
  const sessionId = `session-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const nextFeatureName =
    cleanSessionText(options.featureName)
    || cleanSessionText(sourceSession?.featureName)
    || cleanSessionText(sourceForm.feature_name)
    || cleanSessionText(startupForm.feature_name);
  const nextAgentName =
    cleanSessionText(options.agentName)
    || cleanSessionText(sourceSession?.agentName)
    || cleanSessionText(sourceForm.agent_name || sourceForm.assembly_name)
    || cleanSessionText(startupForm.agent_name);
  const assemblyForm = currentState?.forms?.['assembly-form'] || {};
  const nextAssemblyEnvDir =
    cleanSessionText(options.openDirectory)
    || cleanSessionText(sourceForm.env_dir)
    || cleanSessionText(assemblyForm.env_dir)
    || (requestedFormId === 'assembly-form' && nextAgentName ? getAssemblyWorkspaceDir(nextAgentName) : '');
  // 工作空间会话目录（metadata `sessionDirectory`）：用户在选择表单里选定的
  // 目录就是本工作空间新对话的默认工作目录。优先级与既有语义一致——显式目录
  // 与来源会话继承在前（恢复 / 接续 / 分支不迁移目录），两者都没有时才取值。
  // 声明 required 而取不到值时直接拒绝：不静默落到仓库根、用户数据区或桌面
  // （ADR-0070 Q21：首次由用户选择创作目录）。
  const sessionDirectoryPolicy = readSessionDirectoryPolicy(workspace);
  const declaredSessionDirectory = resolveDeclaredSessionDirectory(currentState, sessionDirectoryPolicy);
  // assembly-form 是装配类工作空间（agent-creator / flow-workspace）的定位表单，
  // 其目录来自装配环境。声明 sessionDirectory 的工作空间不参与这条分支：否则
  // 派生请求带上 formId:assembly-form 就能绕过「目录随来源记录」——请求体不必
  // 传 openDirectory，来源目录也会被 forms.assembly-form.env_dir 顶掉。未声明该
  // 字段的工作空间行为不变。
  const usesAssemblyDirectory = requestedFormId === 'assembly-form' && !sessionDirectoryPolicy;
  const nextOpenDirectory = phDirectory ?? await normalizePathCasing(
    usesAssemblyDirectory ? nextAssemblyEnvDir
      : requestedDirectory || cleanSessionText(sourceSession?.openDirectory)
        || (!sourceSession && workshopProject?.defaultDirectory)
        || declaredSessionDirectory
        || (normalizedAgentId === 'agent-studio' || sessionDirectoryPolicy ? '' : cleanSessionText(currentState?.openDirectory)),
  );
  if (sessionDirectoryPolicy) {
    // 派生会话的目录只能来自来源记录（ADR-0070 Q21：已有对话恢复原目录）。
    // 上方的优先级链本身把 sourceSession 放在工作空间默认值之前，但仍允许
    // 调用方显式传入的目录盖过它——那等于让「当前页面的选择」改写同一段对话
    // 的实际工作目录。与 PH 目录会话的既有规则同构：不一致直接拒绝，不静默
    // 换目录、也不把新目录记成这条对话的历史。
    if (sourceSession && requestedDirectory
      && path.relative(requestedDirectory, sourceSession.openDirectory || '') !== '') {
      throw Object.assign(new Error('A derived session must retain its source directory'), { statusCode: 400 });
    }
    if (!nextOpenDirectory) {
      if (sessionDirectoryPolicy.required) {
        throw Object.assign(
          new Error(`${cleanSessionText(workspace?.name) || normalizedAgentId} 需要先选择工作目录。`),
          { statusCode: 400 },
        );
      }
    } else {
      if (!path.isAbsolute(nextOpenDirectory)) {
        throw Object.assign(new Error('工作目录必须是绝对路径。'), { statusCode: 400 });
      }
      // 目录失效必须显式失败（ADR-0070 WS1）：静默换目录会让用户在别的
      // 位置得到一份看起来正常、实则空白的作品目录。
      const directoryStat = await fs.stat(nextOpenDirectory).catch(() => null);
      if (!directoryStat?.isDirectory()) {
        throw Object.assign(
          new Error(`工作目录不存在或不是文件夹：${nextOpenDirectory}`),
          { statusCode: 400 },
        );
      }
    }
  }
  if (normalizedAgentId === 'agent-studio') {
    if (!nextOpenDirectory || !path.isAbsolute(nextOpenDirectory)) {
      throw new Error('Agent Studio 需要先选择项目目录。');
    }
    const directory = await fs.stat(nextOpenDirectory).catch(() => null);
    if (!directory?.isDirectory()) {
      throw new Error(`Agent Studio 项目目录不存在或不是文件夹：${nextOpenDirectory}`);
    }
  }
  const nextTaskTitle =
    cleanSessionText(options.taskTitle)
    || cleanSessionText(sourceSession?.taskTitle)
    || cleanSessionText(sourceForm.task_title)
    || cleanSessionText(startupForm.task_title);
  const nextTaskType =
    cleanSessionText(options.taskType)
    || cleanSessionText(sourceSession?.taskType)
    || cleanSessionText(sourceForm.task_type)
    || cleanSessionText(startupForm.task_type);
  const nextGoal =
    cleanSessionText(options.goal)
    || cleanSessionText(sourceSession?.goal)
    || cleanSessionText(sourceForm.goal)
    || cleanSessionText(startupForm.goal);
  const nextProjectName =
    cleanSessionText(options.projectName)
    || cleanSessionText(sourceSession?.projectName);
  const nextConstraints =
    cleanSessionText(options.constraints)
    || cleanSessionText(sourceSession?.constraints)
    || cleanSessionText(sourceForm.constraints)
    || cleanSessionText(startupForm.constraints);
  const nextExpectedOutput =
    cleanSessionText(options.expectedOutput)
    || cleanSessionText(sourceSession?.expectedOutput)
    || cleanSessionText(sourceForm.expected_output)
    || cleanSessionText(startupForm.expected_output);
  const nextTargetFiles =
    cleanSessionText(options.targetFiles)
    || cleanSessionText(sourceSession?.targetFiles)
    || cleanSessionText(sourceForm.target_files)
    || cleanSessionText(startupForm.target_files);
  const nextReferenceMaterials =
    cleanSessionText(options.referenceMaterials)
    || cleanSessionText(sourceSession?.referenceMaterials)
    || cleanSessionText(sourceForm.reference_materials)
    || cleanSessionText(startupForm.reference_materials);
  const sessionDisplayName = normalizedAgentId === 'agent-creator'
    ? nextAgentName
    : (normalizedAgentId === 'agent-studio' ? (nextProjectName || nextGoal) : (isPhStyleWorkspace ? '' : nextFeatureName));
  const explicitTitle = cleanSessionText(options.title);
  const needsSequentialTitle = !explicitTitle && !nextTaskTitle && isPhStyleWorkspace;
  const nextTitle = explicitTitle || nextTaskTitle || (isPhStyleWorkspace
    ? ''
    : buildNamedSessionTitle(sessionDisplayName, createdAt));
  // 标题来源（ADR-0041）：状态始终跟随实际写入的标题。
  // - 需要分配编号 → 写占位标题，状态 placeholder；
  // - 派生会话继承来源标题 → 原样继承来源状态（占位仍占位、用户改名仍受
  //   保护、来源未知则保持未知，不替它猜）；
  // - 其余（显式标题、表单派生标题）属于创建方写入 → auto。
  const nextTitleState = needsSequentialTitle
    ? SESSION_TITLE_STATE.PLACEHOLDER
    : (sourceSessionId
      ? normalizeSessionTitleState(sourceSession?.titleState)
      : SESSION_TITLE_STATE.AUTO);
  // 派生会话默认继承来源会话的身份；只有没有来源时才创建 main。
  // 这样 compact/summary 等 successor 路径即使未重复传参，也不会把 coder
  // 静默降级成普通用户会话。
  const sessionType = cleanSessionText(options.sessionType)
    || cleanSessionText(sourceSession?.sessionType)
    || 'main';
  const currentModelInfo = await resolveSessionModelInfo(agentId);

  const record = {
    id: sessionId,
    title: nextTitle,
    titleState: nextTitleState,
    featureName: nextFeatureName,
    agentName: nextAgentName,
    projectName: nextProjectName,
    taskTitle: nextTaskTitle,
    taskType: nextTaskType,
    goal: nextGoal,
    constraints: nextConstraints,
    expectedOutput: nextExpectedOutput,
    targetFiles: nextTargetFiles,
    referenceMaterials: nextReferenceMaterials,
    formId: requestedFormId,
    openDirectory: nextOpenDirectory,
    // PH 项目归属（ticket 042）：仅项目会话落盘该字段，目录会话不带非空
    // projectId（旧记录无此字段 = 目录会话，读取时归一为 ''）。
    ...(nextProjectId ? { projectId: nextProjectId } : {}),
    // 工坊项目归属（ADR-0070 Q20）：直属工作空间的对话不带该字段，与
    // projectId 同一约定——归属缺席即直属，不给历史记录补空串。
    ...(nextWorkshopProjectId ? { workshopProjectId: nextWorkshopProjectId } : {}),
    sessionType,
    workspaceAgentId,
    metadata: {
      ...sessionMetadata,
      ...(supportsSessionRuntimeMode(normalizedAgentId) && (options.runtimeMode || sourceSession?.metadata?.runtimeMode)
        ? { runtimeMode: options.runtimeMode || sourceSession?.metadata?.runtimeMode }
        : {}),
      // 会话 ↔ feature 绑定（ADR-0022）：创建参数直传 + 派生会话继承来源绑定。
      ...(normalizedAgentId === 'agent-studio'
        ? {
          studioFeatureIds: cleanStudioFeatureIds([
            ...(Array.isArray(options.studioFeatureIds) ? options.studioFeatureIds : []),
            ...(Array.isArray(sourceSession?.metadata?.studioFeatureIds) ? sourceSession.metadata.studioFeatureIds : []),
            ...(Array.isArray(sourceSession?.studioFeatureIds) ? sourceSession.studioFeatureIds : []),
          ]),
        }
        : {}),
    },
    modelName: currentModelInfo.modelName || '',
    contextLength: currentModelInfo.contextLength || null,
    compressRatio: currentModelInfo.compressRatio || DEFAULT_COMPRESS_RATIO,
    archived: false,
    todo: false,
    hasSummary: false,
    messageCount: 0,
    preview: '',
    tokenUsage: EMPTY_SESSION_TOKEN_USAGE,
    // 记录契约版本（ADR-0062 决策 3）：唯一版本号，创建即满足契约、无需回填。
    metaVersion: META_VERSION,
    createdAt,
    updatedAt: createdAt,
  };
  const nextIndex = await updateSessionIndex(agentId, (index) => {
    // 在写锁内使用最新索引分配编号，复用事务本来就要读取的快照；并发创建
    // 会串行观察前一条记录，避免重复编号，也不需要创建前额外读一次索引。
    if (needsSequentialTitle) {
      record.title = `新对话${computeNextSessionNumber(index.sessions, nextOpenDirectory, { projectId: nextProjectId })}`;
    }
    return {
      activeSessionId: sessionId,
      sessions: [record, ...index.sessions.filter((session) => session.id !== sessionId)],
    };
  }, { skipContentComparison: true });
  // updateSessionIndex 返回的 index 已含推进后的 revision；透传给调用方，
  // 省去路由层随后的 readSessionIndex 重复读取。
  const committedRevision = Number(nextIndex.revision) || 0;

  if (normalizedAgentId === 'feature-creator') {
    const featureName = nextFeatureName || cleanSessionText(startupForm.feature_name);
    const openDirectory = nextOpenDirectory || cleanSessionText(currentState.openDirectory);
    const targetDir = cleanSessionText(options.targetDir)
      || (openDirectory ? path.dirname(openDirectory) : cleanSessionText(startupForm.target_dir));
    await writeWorkspaceState(agentId, {
      forms: {
        ...currentState.forms,
        'startup-form': {
          ...startupForm,
          feature_name: featureName,
          target_dir: targetDir,
        },
      },
      openDirectory,
    });
  } else if (normalizedAgentId === 'agent-creator') {
    const formId = requestedFormId;
    const targetForm = currentState.forms?.[formId] || {};
    const agentName = nextAgentName || cleanSessionText(targetForm.agent_name || targetForm.assembly_name || startupForm.agent_name);
    const openDirectory = formId === 'assembly-form'
      ? (nextOpenDirectory || cleanSessionText(targetForm.env_dir) || getAssemblyWorkspaceDir(agentName || 'assembled-agent'))
      : (nextOpenDirectory || cleanSessionText(currentState.openDirectory));
    const targetDir = cleanSessionText(options.targetDir)
      || (openDirectory ? path.dirname(openDirectory) : cleanSessionText(targetForm.target_dir || startupForm.target_dir));
    await writeWorkspaceState(agentId, {
      forms: {
        ...currentState.forms,
        [formId]: {
          ...targetForm,
          ...(formId === 'assembly-form'
            ? {
                assembly_name: agentName,
                env_created: '1',
                env_dir: openDirectory,
              }
            : { agent_name: agentName }),
          target_dir: targetDir,
        },
      },
      openDirectory,
    });
  } else if (normalizedAgentId === 'flow-workspace') {
    const formId = requestedFormId;
    const targetForm = currentState.forms?.[formId] || {};
    const agentName = nextAgentName || cleanSessionText(targetForm.agent_name || targetForm.assembly_name);
    const openDirectory = formId === 'assembly-form'
      ? (nextOpenDirectory || cleanSessionText(targetForm.env_dir) || getAssemblyWorkspaceDir(agentName || 'flow-agent'))
      : (nextOpenDirectory || cleanSessionText(currentState.openDirectory));
    await writeWorkspaceState(agentId, {
      forms: {
        ...currentState.forms,
        [formId]: {
          ...targetForm,
          ...(formId === 'assembly-form'
            ? { assembly_name: agentName, env_created: '1', env_dir: openDirectory }
            : { agent_name: agentName }),
        },
      },
      openDirectory,
    });
  } else if (normalizedAgentId === 'agent-studio') {
    // ADR-0022：不再把 openDirectory 写进 workspace state——那是跨会话共享的
    // 最近目录，任何一次会话创建都会改写它，制造目录漂移。会话目录以会话
    // 自身 openDirectory 为唯一权威（创建时显式指定或继承来源会话）。

  }

  // 响应就是索引记录本身（ADR-0062 决策 1/2）：写入点已经把派生字段写全，
  // 读回不经会话文件、也不需要第二套组装。
  return Object.assign(buildLightPrebuiltSessionRecord(agentId, record), { indexRevision: committedRevision });
}

async function activatePrebuiltSession(agentId, sessionId) {
  const updatedIndex = await updateSessionIndex(agentId, (index) => {
    const session = index.sessions.find((s) => s.id === sessionId);
    if (!session) {
      const error = new Error(`Unknown prebuilt session: ${sessionId}`);
      error.statusCode = 404;
      throw error;
    }
    return { ...index, activeSessionId: sessionId };
  });

  const existing = updatedIndex.sessions.find((s) => s.id === sessionId);

  if (sanitizeSessionFragment(agentId) === 'feature-creator') {
    const currentState = await readWorkspaceState(agentId);
    const startupForm = currentState.forms?.['startup-form'] || {};
    const openDirectory = cleanSessionText(existing?.openDirectory) || cleanSessionText(currentState.openDirectory);
    const featureName = cleanSessionText(existing?.featureName) || cleanSessionText(startupForm.feature_name);
    const targetDir = openDirectory ? path.dirname(openDirectory) : cleanSessionText(startupForm.target_dir);
    await writeWorkspaceState(agentId, {
      forms: {
        ...currentState.forms,
        'startup-form': {
          ...startupForm,
          feature_name: featureName,
          target_dir: targetDir,
        },
      },
      openDirectory,
    });
  } else if (sanitizeSessionFragment(agentId) === 'agent-creator') {
    const currentState = await readWorkspaceState(agentId);
    const formId = cleanSessionText(existing.formId) || 'startup-form';
    const startupForm = currentState.forms?.['startup-form'] || {};
    const targetForm = currentState.forms?.[formId] || startupForm;
    const openDirectory = formId === 'assembly-form'
      ? (cleanSessionText(existing.openDirectory) || cleanSessionText(targetForm.env_dir) || getAssemblyWorkspaceDir(cleanSessionText(existing.agentName) || 'assembled-agent'))
      : (cleanSessionText(existing.openDirectory) || cleanSessionText(currentState.openDirectory));
    const agentName = cleanSessionText(existing.agentName) || cleanSessionText(targetForm.agent_name || targetForm.assembly_name || startupForm.agent_name);
    const targetDir = openDirectory ? path.dirname(openDirectory) : cleanSessionText(targetForm.target_dir || startupForm.target_dir);
    await writeWorkspaceState(agentId, {
      forms: {
        ...currentState.forms,
        [formId]: {
          ...targetForm,
          ...(formId === 'assembly-form'
            ? {
                assembly_name: agentName,
                env_created: '1',
                env_dir: openDirectory,
              }
            : { agent_name: agentName }),
          target_dir: targetDir,
        },
      },
      openDirectory,
    });
  } else if (sanitizeSessionFragment(agentId) === 'flow-workspace') {
    const currentState = await readWorkspaceState(agentId);
    const formId = cleanSessionText(existing.formId) || 'assembly-form';
    const targetForm = currentState.forms?.[formId] || {};
    const openDirectory = formId === 'assembly-form'
      ? (cleanSessionText(existing.openDirectory) || cleanSessionText(targetForm.env_dir) || getAssemblyWorkspaceDir(cleanSessionText(existing.agentName) || 'flow-agent'))
      : (cleanSessionText(existing.openDirectory) || cleanSessionText(currentState.openDirectory));
    const agentName = cleanSessionText(existing.agentName) || cleanSessionText(targetForm.agent_name || targetForm.assembly_name);
    const targetDir = openDirectory ? path.dirname(openDirectory) : cleanSessionText(targetForm.target_dir);
    await writeWorkspaceState(agentId, {
      forms: {
        ...currentState.forms,
        [formId]: {
          ...targetForm,
          ...(formId === 'assembly-form'
            ? {
                assembly_name: agentName,
                env_created: '1',
                env_dir: openDirectory,
              }
            : { agent_name: agentName }),
          target_dir: targetDir,
        },
      },
      openDirectory,
    });
  } else if (sanitizeSessionFragment(agentId) === 'agent-studio') {
    const currentState = await readWorkspaceState(agentId);
    const openDirectory = cleanSessionText(existing.openDirectory) || cleanSessionText(currentState.openDirectory);
    await writeWorkspaceState(agentId, {
      forms: currentState.forms,
      openDirectory,
    });

  }

  return Object.assign(buildLightPrebuiltSessionRecord(agentId, existing), { indexRevision: Number(updatedIndex.revision) || 0 });
}

async function deletePrebuiltSession(agentId, sessionId, options = {}) {
  let deletedHandoffPath = '';
  const newIndex = await updateSessionIndex(agentId, (index) => {
    const existing = index.sessions.find((session) => session.id === sessionId);
    if (!existing) {
      const error = new Error(`Unknown prebuilt session: ${sessionId}`);
      error.statusCode = 404;
      throw error;
    }

    const wasActiveSession = index.activeSessionId === sessionId;
    const remainingSessions = index.sessions.filter((session) => session.id !== sessionId);
    const nextActiveSessionId = wasActiveSession
      ? (selectFallbackSession(agentId, remainingSessions, existing)?.id ?? null)
      : index.activeSessionId;
    deletedHandoffPath = typeof existing?.metadata?.handoffPath === 'string'
      ? existing.metadata.handoffPath
      : '';
    return { activeSessionId: nextActiveSessionId, sessions: remainingSessions, wasActiveSession };
  });

  await fs.rm(getPrebuiltSessionFilePath(agentId, sessionId), { force: true }).catch(e => console.warn(e));
  // branch 注入文件（ADR-0034 §4.1）：未被消费（会话从未启动）时随会话一并清理；
  // 已消费的注入文件由 runtime 首启导入后自删，此处 force 容忍缺失。
  if (deletedHandoffPath) {
    await fs.rm(deletedHandoffPath, { force: true }).catch(e => console.warn(e));
  }
  // Remove from open-sessions tracker
  removeOpenSession(agentId, sessionId).catch(e => console.warn(e));

  const result = {
    protocolVersion: 2,
    deletedSessionId: sessionId,
    wasActiveSession: newIndex.wasActiveSession === true,
    activeSessionId: newIndex.activeSessionId,
    revision: Number(newIndex.revision) || 0,
    sessionDelta: {
      revision: Number(newIndex.revision) || 0,
      activeSessionId: newIndex.activeSessionId,
      upsert: [],
      remove: [sessionId],
    },
  };
  if (options.includeSessions !== false) {
    result.sessions = await listPrebuiltSessions(agentId);
  }
  return result;
}

async function archivePrebuiltSession(agentId, sessionId, archived, options = {}) {
  const newIndex = await updateSessionIndex(agentId, (index) => {
    const existing = index.sessions.find((session) => session.id === sessionId);
    if (!existing) {
      const error = new Error(`Unknown prebuilt session: ${sessionId}`);
      error.statusCode = 404;
      throw error;
    }
    const sessions = index.sessions.map((session) =>
      session.id === sessionId ? { ...session, archived: !!archived, todo: archived ? false : session.todo } : session,
    );
    const wasActiveSession = index.activeSessionId === sessionId;
    const activeSessionId = archived && wasActiveSession
      ? (selectFallbackSession(agentId, sessions, existing)?.id ?? null)
      : index.activeSessionId;
    return { activeSessionId, sessions, wasActiveSession };
  });

  const updatedSession = newIndex.sessions.find((session) => session.id === sessionId) || null;
  const result = {
    protocolVersion: 2,
    archivedSessionId: sessionId,
    archived: !!archived,
    wasActiveSession: newIndex.wasActiveSession === true,
    activeSessionId: newIndex.activeSessionId,
    revision: Number(newIndex.revision) || 0,
    sessionDelta: {
      revision: Number(newIndex.revision) || 0,
      activeSessionId: newIndex.activeSessionId,
      upsert: updatedSession ? [updatedSession] : [],
      remove: [],
    },
  };
  if (options.includeSessions !== false) {
    result.sessions = await listPrebuiltSessions(agentId);
  }
  return result;
}

const TODO_COLORS = new Set(['white', 'red', 'yellow', 'green', 'blue']);

async function tagPrebuiltSessionTodo(agentId, sessionId, todo, options = {}) {
  // 待办颜色仅在 todo=true 时写入；取消待办时一并清除，保持索引干净
  const color = TODO_COLORS.has(options.color) ? options.color : 'white';
  const newIndex = await updateSessionIndex(agentId, (index) => {
    const existing = index.sessions.find((session) => session.id === sessionId);
    if (!existing) {
      const error = new Error(`Unknown prebuilt session: ${sessionId}`);
      error.statusCode = 404;
      throw error;
    }
    // Only non-archived sessions can be tagged as todo
    if (todo && existing.archived) {
      const error = new Error('Cannot tag an archived session as todo');
      error.statusCode = 400;
      throw error;
    }
    const sessions = index.sessions.map((session) =>
      session.id === sessionId
        ? { ...session, todo: !!todo, todoColor: todo ? color : null }
        : session,
    );
    return { activeSessionId: index.activeSessionId, sessions };
  });

  const updatedSession = newIndex.sessions.find((session) => session.id === sessionId) || null;
  const result = {
    protocolVersion: 2,
    todoSessionId: sessionId,
    todo: !!todo,
    activeSessionId: newIndex.activeSessionId,
    revision: Number(newIndex.revision) || 0,
    sessionDelta: {
      revision: Number(newIndex.revision) || 0,
      activeSessionId: newIndex.activeSessionId,
      upsert: updatedSession ? [updatedSession] : [],
      remove: [],
    },
  };
  if (options.includeSessions !== false) {
    result.sessions = await listPrebuiltSessions(agentId);
  }
  return result;
}

async function requirePrebuiltSessionRecord(agentId, sessionId) {
  const index = await readSessionIndex(agentId);
  const existing = index.sessions.find((session) => session.id === cleanSessionText(sessionId));
  if (!existing) {
    const error = new Error(`Unknown prebuilt session: ${sessionId}`);
    error.statusCode = 404;
    throw error;
  }
  return existing;
}

async function resolvePrebuiltSessionOwner(sessionId, preferredAgentId = '') {
  const cleanSessionId = cleanSessionText(sessionId);
  if (!cleanSessionId) return null;

  const candidates = [];
  const addCandidate = (agentId) => {
    const normalized = normalizeClientAgentId(agentId);
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
  };

  // An explicit agentId is authoritative. Never scan another Agent's session
  // index to repair a mismatched or missing request target.
  if (preferredAgentId) {
    addCandidate(preferredAgentId);
  } else {
    addCandidate('flow-workspace');
    addCandidate('agent-creator');
    addCandidate('feature-creator');
    addCandidate('programming-helper');
    try {
      const discovered = await discoverAgents(AGENTS_ROOT);
      discovered.forEach((agent) => addCandidate(agent?.id));
    } catch {}
  }

  for (const agentId of candidates) {
    try {
      const index = await readSessionIndex(agentId);
      if (index.sessions.some((session) => session.id === cleanSessionId)) {
        return agentId;
      }
    } catch {}
  }

  return null;
}

async function requirePrebuiltAgentForRuntime(agentId) {
  const normalizedAgentId = normalizeClientAgentId(agentId);
  const discovered = await discoverAgents(AGENTS_ROOT);
  const metadata = discovered.find((item) => sanitizeSessionFragment(item.id) === normalizedAgentId);
  if (!metadata) {
    const error = new Error(`Unknown agent: ${agentId}`);
    error.statusCode = 404;
    throw error;
  }
  return enrichAgent(metadata);
}

async function deletePrebuiltProject(agentId, projectId, options = {}) {
  const normalizedAgentId = sanitizeSessionFragment(agentId);
  if (!isWorkspaceSessionAgent(normalizedAgentId)) {
    const error = new Error(`Agent ${agentId} does not support project deletion`);
    error.statusCode = 400;
    throw error;
  }

  const state = await readWorkspaceState(agentId);
  const projectsKey = normalizedAgentId === 'feature-creator'
    ? 'featureProjects'
    : PH_STYLE_WORKSPACE_AGENT_IDS.has(normalizedAgentId)
      ? 'phProjects'
      : 'agentProjects';
  const projects = Array.isArray(state[projectsKey]) ? [...state[projectsKey]] : [];
  const projectIndex = projects.findIndex((p) => p?.id === projectId);

  if (projectIndex < 0) {
    const error = new Error(`Unknown project: ${projectId}`);
    error.statusCode = 404;
    throw error;
  }

  const project = projects[projectIndex];
  const projectOpenDirectory = typeof project.openDirectory === 'string' ? project.openDirectory.trim().toLowerCase().replace(/\\/g, '/') : '';
  const projectFeatureName = typeof (project.featureName || project.agentName) === 'string' ? (project.featureName || project.agentName).trim().toLowerCase() : '';

  projects.splice(projectIndex, 1);
  await writeWorkspaceState(agentId, { [projectsKey]: projects });

  let sessionsToDelete = [];
  let nextActiveSessionId = null;
  const newIndex = await updateSessionIndex(agentId, (index) => {
    sessionsToDelete = [];
    const remainingSessions = index.sessions.filter((session) => {
      // 目录批量删除不收编项目会话（ticket 044）：项目会话的 openDirectory
      // 只是创建时记录，与同路径目录会话分属不同集合；其删除走项目删除
      // 端点（046），不得随目录删除连带清索引或正文。
      if (cleanSessionText(session?.projectId)) return true;
      const sessionDir = typeof session.openDirectory === 'string' ? session.openDirectory.trim().toLowerCase().replace(/\\/g, '/') : '';
      const sessionName = typeof (session.featureName || session.agentName) === 'string' ? (session.featureName || session.agentName).trim().toLowerCase() : '';
      const matchesDir = projectOpenDirectory && sessionDir === projectOpenDirectory;
      const matchesName = !projectOpenDirectory && projectFeatureName && sessionName === projectFeatureName;
      if (matchesDir || matchesName) {
        sessionsToDelete.push(session);
        return false;
      }
      return true;
    });

    const deletedWasActive = sessionsToDelete.some((s) => s.id === index.activeSessionId);
    nextActiveSessionId = deletedWasActive
      ? (remainingSessions[0]?.id ?? null)
      : index.activeSessionId;
    return { activeSessionId: nextActiveSessionId, sessions: remainingSessions };
  });

  for (const session of sessionsToDelete) {
    await fs.rm(getPrebuiltSessionFilePath(agentId, session.id), { force: true }).catch(e => console.warn(e));
  }

  const result = {
    protocolVersion: 2,
    deletedProjectId: projectId,
    deletedSessionIds: sessionsToDelete.map((s) => s.id),
    activeSessionId: nextActiveSessionId,
    revision: Number(newIndex.revision) || 0,
    sessionDelta: {
      revision: Number(newIndex.revision) || 0,
      activeSessionId: nextActiveSessionId,
      upsert: [],
      remove: sessionsToDelete.map((session) => session.id),
    },
  };
  if (options.includeSessions !== false) {
    result.sessions = await listPrebuiltSessions(agentId);
  }
  return result;
}


async function resolveContextLength(agentId) {
  const info = await resolveSessionModelInfo(agentId);
  return info.contextLength;
}

  const handoffHelpers = createSessionHandoffHelpers({
    startManagedAgent,
    waitForManagedRuntimeReady,
    resolvePrebuiltSessionOwner,
    requirePrebuiltSessionRecord,
    requirePrebuiltAgentForRuntime,
    createPrebuiltSession,
    readSessionSnapshotForContinuity,
    setSessionHasSummary,
  });

  return {
    buildFeatureSessionTitle,
    buildNamedSessionTitle,
    getNextNewSessionTitle,
    setSessionHasSummary,
    buildLightPrebuiltSessionRecord,
    findSessionSummary,
    findSessionSummaryPath,
    extractToolCallLabel,
    buildSessionTrimPreview,
    buildSessionTrimMessagePreview,
    estimatePreambleCharCount,
    searchSessionsContent,
    listPrebuiltSessions,
    updateSessionIndex,
    createPrebuiltSession,
    activatePrebuiltSession,
    deletePrebuiltSession,
    archivePrebuiltSession,
    tagPrebuiltSessionTodo,
    requirePrebuiltSessionRecord,
    findPrebuiltSessionRecordShared,
    readSessionSnapshotForContinuity,
    resolvePrebuiltSessionOwner,
    requirePrebuiltAgentForRuntime,
    ...handoffHelpers,
    deletePrebuiltProject,
    resolveContextLength,
  };
}
