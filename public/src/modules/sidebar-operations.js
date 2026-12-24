/**
 * sidebar-operations.js
 *
 * Unified operation state for sidebar-affecting session changes. Operation
 * records remain pure data; the small diagnostic queue is transport-only and
 * never participates in UI completion semantics.
 *
 * ESM 化：P2 W2-6（2026-11-17）。操作状态、诊断队列与乐观合并缓存全部收敛为
 * 本模块私有状态（唯一 owner），跨文件键改为命名导出 + kernel-state 兼容桥。
 *
 * 依赖（ESM，装载顺序由 import 图确定）：
 *   - allAgents（agent-store-state.js，live binding 引用）
 *   - lastRenderedWorkspaceHtml / setLastRenderedWorkspaceHtml（render-entry-state.js）
 *   - sidebarRender（p2-bootstrap-sidebar.js 的渲染签名适配面；owner 仍是
 *     classic sidebar-render.js）
 *
 * 桥接期兼容面（KernelState defineKey/claim，domain: sidebar-operations）：
 * 只剩仍 classic 的消费方（app-main / sidebar-render / runtime-status）经
 * window 访问器取用的键还挂在桥上；操作生命周期、pending-stop 抑制与增量应用
 * API 的消费方已全部改具名 import，桥键随之注销（逐键证据见文件末尾清单）。
 *
 * 与 project-data 的静态环（经 agent-loader-host 闭合）：本模块只在
 * applySessionMutationDelta 的函数体内调用 updateAgentRecord；环内对端
 * （agent-loader-host 注入本模块三个函数、session-ui 等）也都在函数体/惰性
 * 转调里读取 → 环内两侧顶层零解引用（求值顺序无关，多入口整图见
 * test/p2-input-loader-cycle-graph.test.js）。
 */

import { allAgents } from './agent-store-state.js';
import { setLastRenderedWorkspaceHtml } from './render-entry-state.js';
import { sidebarRender } from './p2-bootstrap-sidebar.js';
import { updateAgentRecord } from './project-data.js';
import { getRuntimeBoundSessionId, hostSessionSelectionPatch } from './identity.js';

const _sidebarOperations = new Map();
let _sidebarOperationVersion = 0;
let _sidebarMutationEpoch = 0;
let _sidebarOperationSequence = 0;
const _sidebarDiagnosticEventQueue = [];
let _sidebarDiagnosticFlushTimer = null;
let _sidebarDiagnosticFlushInFlight = false;

function sidebarDiagnosticNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function inferSidebarDiagnosticResult(phase, errorCode = '') {
  if (phase === 'degraded' || errorCode) return phase === 'failed' ? 'failed' : 'degraded';
  if (phase === 'failed') return 'failed';
  if (['superseded', 'expired', 'cancelled'].includes(phase)) return 'cancelled';
  if (phase === 'settled') return 'success';
  return '';
}

function buildSidebarDiagnosticPhaseEvent(operation, phase, fields = {}) {
  const result = inferSidebarDiagnosticResult(phase, fields.errorCode || operation?.errorCode);
  const event = {
    timestamp: Date.now(),
    kind: 'operation_phase',
    operationId: operation?.operationId || '',
    operation: operation?.kind || operation?.type || 'sidebar',
    phase: String(phase || operation?.phase || 'unknown'),
    agentId: operation?.agentId || '',
    sessionId: operation?.sourceSessionId || '',
    targetSessionId: operation?.targetSessionId || '',
    elapsedMs: Number(fields.elapsedMs) || 0,
    phaseDurationMs: Number(fields.phaseDurationMs) || 0,
    revision: Number(operation?.serverRevision ?? fields.revision) || 0,
    errorCode: fields.errorCode || operation?.errorCode || '',
    ...(result ? { result } : {}),
  };
  for (const key of [
    'durationMs', 'requestWaitMs', 'bodyParseMs', 'clientApplyMs',
    'longTaskTotalMs', 'longTaskMaxMs', 'longTaskCount', 'responseBytes',
  ]) {
    const value = Number(fields[key]);
    if (Number.isFinite(value) && value >= 0) event[key] = value;
  }
  return event;
}

function scheduleSidebarDiagnosticFlush(delayMs = 250) {
  // 宿主窗口不在（页面卸载 / 测试沙箱收尾）时不再排程：残留定时器回调会落到
  // 已销毁的 window 上抛 ReferenceError，而诊断上报本身不值得报错。
  if (_sidebarDiagnosticFlushTimer !== null || typeof navigator === 'undefined'
    || typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
  _sidebarDiagnosticFlushTimer = window.setTimeout(() => {
    _sidebarDiagnosticFlushTimer = null;
    void flushSidebarDiagnosticEvents();
  }, delayMs);
}

function queueSidebarDiagnosticEvent(event) {
  if (typeof navigator === 'undefined' || typeof fetch !== 'function') return;
  _sidebarDiagnosticEventQueue.push(event);
  if (_sidebarDiagnosticEventQueue.length > 200) {
    _sidebarDiagnosticEventQueue.splice(0, _sidebarDiagnosticEventQueue.length - 200);
  }
  scheduleSidebarDiagnosticFlush(_sidebarDiagnosticEventQueue.length >= 20 ? 0 : 250);
}

async function flushSidebarDiagnosticEvents(options = {}) {
  if (_sidebarDiagnosticFlushInFlight || _sidebarDiagnosticEventQueue.length === 0) return 0;
  const events = _sidebarDiagnosticEventQueue.splice(0, 50);
  const payload = JSON.stringify({ events });

  if (options.beacon === true && typeof navigator?.sendBeacon === 'function' && typeof Blob !== 'undefined') {
    // sendBeacon 不走 fetch patch / <base>，子路径部署须过 base-path 映射
    const beaconUrl = window.__PROTOCLAW_APP_URL__?.('/protoclaw/sidebar_diagnostics/events') || '/protoclaw/sidebar_diagnostics/events';
    const sent = navigator.sendBeacon(
      beaconUrl,
      new Blob([payload], { type: 'application/json' }),
    );
    if (sent) return events.length;
  }

  _sidebarDiagnosticFlushInFlight = true;
  try {
    const response = await fetch('/protoclaw/sidebar_diagnostics/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
    });
    if (!response.ok) throw new Error(`diagnostic HTTP ${response.status}`);
    return events.length;
  } catch {
    _sidebarDiagnosticEventQueue.unshift(...events);
    if (_sidebarDiagnosticEventQueue.length > 200) _sidebarDiagnosticEventQueue.length = 200;
    scheduleSidebarDiagnosticFlush(2000);
    return 0;
  } finally {
    _sidebarDiagnosticFlushInFlight = false;
    if (_sidebarDiagnosticEventQueue.length > 0) scheduleSidebarDiagnosticFlush();
  }
}

if (typeof navigator !== 'undefined' && typeof window?.addEventListener === 'function') {
  window.addEventListener('pagehide', () => {
    if (_sidebarDiagnosticFlushTimer !== null) {
      window.clearTimeout(_sidebarDiagnosticFlushTimer);
      _sidebarDiagnosticFlushTimer = null;
    }
    void flushSidebarDiagnosticEvents({ beacon: true });
  });
}

// Pending close intents only bridge the request and the authoritative runtime
// snapshot. Failure explicitly releases the intent; elapsed time is not evidence
// of failure. Thread board snapshots must never recreate missing runtime leaves.
const _pendingRuntimeStops = new Map();

function pendingRuntimeStopKey(runtimeId, agentId = '', sessionId = '') {
  const rid = String(runtimeId || '').trim();
  if (rid) return rid;
  const owner = String(agentId || '').trim();
  const sid = String(sessionId || '').trim();
  return owner && sid ? `session:${owner}::${sid}` : '';
}

function markPendingRuntimeStop(agentId, sessionId, runtimeId = '') {
  const key = pendingRuntimeStopKey(runtimeId, agentId, sessionId);
  if (!key) return;
  _pendingRuntimeStops.set(key, {
    agentId: String(agentId || '').trim(),
    sessionId: String(sessionId || '').trim(),
    runtimeId: String(runtimeId || '').trim(),
  });
}

function releasePendingRuntimeStop(runtimeId, agentId = '', sessionId = '') {
  const key = pendingRuntimeStopKey(runtimeId, agentId, sessionId);
  if (!key) return;
  _pendingRuntimeStops.delete(key);
}

// 投影过滤谓词：有 runtimeId 时仅隐藏该实例；不得误伤同一 Session 的新实例。
// operation 合成条目（pending/degraded/tombstone）是操作反馈本身，不经此路径。
function isRuntimeStopPending(agentId, sessionId, runtimeId) {
  if (_pendingRuntimeStops.size === 0) return false;
  const rid = String(runtimeId || '').trim();
  const owner = String(agentId || '').trim();
  const sid = String(sessionId || '').trim();
  for (const entry of _pendingRuntimeStops.values()) {
    if (entry.runtimeId) {
      if (entry.runtimeId === rid) return true;
    } else if (owner && sid && entry.agentId === owner && entry.sessionId === sid) return true;
  }
  return false;
}

// 权威运行时快照已不含该实例时解除抑制；不按时长猜测停止成败。
function reconcilePendingRuntimeStops(snapshotAgents) {
  if (_pendingRuntimeStops.size === 0) return;
  const list = Array.isArray(snapshotAgents) ? snapshotAgents : [];
  const presentRuntimeIds = new Set();
  const presentSessionKeys = new Set();
  for (const agent of list) {
    const rid = String(agent?.runtime_session_id || agent?.runtimeSessionId || agent?.id || '').trim();
    if (rid) presentRuntimeIds.add(rid);
    const owner = String(agent?.parent_id || '').trim();
    const sid = getRuntimeBoundSessionId(agent);
    if (owner && sid) presentSessionKeys.add(`${owner}::${sid}`);
  }
  for (const [key, entry] of _pendingRuntimeStops) {
    const stillPresent = entry.runtimeId
      ? presentRuntimeIds.has(entry.runtimeId)
      : presentSessionKeys.has(`${entry.agentId}::${entry.sessionId}`);
    if (!stillPresent) _pendingRuntimeStops.delete(key);
  }
}

function createSidebarOperationId(kind = 'sidebar') {
  _sidebarOperationSequence += 1;
  const randomPart = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${_sidebarOperationSequence.toString(36)}`;
  return `${String(kind || 'sidebar').replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'sidebar'}:${randomPart}`;
}

function normalizeSidebarOperation(raw = {}) {
  const now = Date.now();
  const kind = String(raw.kind || raw.type || 'sidebar').trim() || 'sidebar';
  const operationId = String(raw.operationId || '').trim() || createSidebarOperationId(kind);
  const sourceSessionId = String(raw.sourceSessionId || raw.sessionId || '').trim();
  const agentId = String(raw.agentId || raw.ownerAgentId || '').trim();
  // 归属身份（ticket 044）：项目会话的操作（乐观条目）携带 projectId，
  // 此时 projectDir 只是文件环境，不作为分组身份——归一时清空，避免项目
  // 会话的乐观条目被归进同路径目录 D 的组。创意工坊的 workshopProjectId
  // 同理（侧栏按工坊项目分组，不按目录）。
  const projectId = String(raw.projectId || '').trim();
  const workshopProjectId = String(raw.workshopProjectId || '').trim();
  return {
    schemaVersion: 1,
    operationId,
    type: String(raw.type || (['summary', 'trim', 'branch'].includes(kind) ? 'replacement' : kind)).trim() || 'sidebar',
    kind,
    phase: String(raw.phase || 'requested').trim() || 'requested',
    agentId,
    sourceSessionId,
    sessionId: sourceSessionId,
    sourceRuntimeId: String(raw.sourceRuntimeId || '').trim(),
    ...(raw.threadId ? { threadId: String(raw.threadId).trim() } : {}),
    targetSessionId: String(raw.targetSessionId || '').trim(),
    targetRuntimeId: String(raw.targetRuntimeId || '').trim(),
    projectId,
    workshopProjectId,
    projectDir: projectId || workshopProjectId ? '' : String(raw.projectDir || '').trim(),
    projectName: String(raw.projectName || '').trim(),
    title: String(raw.title || '').trim(),
    serverRevision: raw.serverRevision !== null
      && raw.serverRevision !== ''
      && Number.isFinite(Number(raw.serverRevision))
      ? Number(raw.serverRevision)
      : null,
    startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : now,
    updatedAt: now,
    errorCode: String(raw.errorCode || '').trim(),
  };
}

function recordSidebarOperationPhase(operation, phase = operation?.phase, fields = {}) {
  if (!operation?.operationId) return;
  const elapsedMs = Date.now() - Number(operation.startedAt || Date.now());
  const diagnosticEvent = buildSidebarDiagnosticPhaseEvent(operation, phase, { elapsedMs, ...fields });
  console.info('[SIDEBAR_OPERATION]', {
    operationId: operation.operationId,
    operation: operation.kind,
    phase,
    agentId: operation.agentId,
    sourceSessionId: operation.sourceSessionId,
    targetSessionId: operation.targetSessionId,
    elapsedMs,
    ...fields,
  });
  queueSidebarDiagnosticEvent(diagnosticEvent);
}

// Records a timing checkpoint without mutating UI state. These checkpoints
// close the evidence gap between a server response and the next visible phase,
// while remaining content-free and persisted only through the diagnostic queue.
function recordSidebarOperationCheckpoint(operationId, phase, fields = {}) {
  const operation = getSidebarOperation(operationId);
  if (!operation?.operationId) return null;
  const event = buildSidebarDiagnosticPhaseEvent(operation, phase, {
    elapsedMs: Date.now() - Number(operation.startedAt || Date.now()),
    ...fields,
  });
  queueSidebarDiagnosticEvent(event);
  return event;
}

// Long Task observation is scoped to one network round-trip. It is not a
// permanent observer and emits one aggregate record, so diagnosis does not
// create a new source of background work or high-volume logs.
function beginSidebarOperationMainThreadObservation(operationId) {
  const operation = getSidebarOperation(operationId);
  const Observer = typeof PerformanceObserver !== 'undefined' ? PerformanceObserver : null;
  if (!operation || !Observer || typeof performance === 'undefined') return () => null;

  const observationStartedAt = sidebarDiagnosticNow();
  let longTaskCount = 0;
  let longTaskTotalMs = 0;
  let longTaskMaxMs = 0;
  let stopped = false;
  const consume = (entries) => {
    for (const entry of entries || []) {
      const duration = Number(entry?.duration);
      if (!Number.isFinite(duration) || duration < 50) continue;
      longTaskCount += 1;
      longTaskTotalMs += duration;
      longTaskMaxMs = Math.max(longTaskMaxMs, duration);
    }
  };

  let observer = null;
  try {
    observer = new Observer((list) => consume(list.getEntries()));
    observer.observe({ type: 'longtask', buffered: false });
  } catch {
    try { observer?.disconnect?.(); } catch {}
    return () => null;
  }

  return () => {
    if (stopped) return null;
    stopped = true;
    try { consume(observer.takeRecords?.()); } catch {}
    try { observer.disconnect(); } catch {}
    return recordSidebarOperationCheckpoint(operationId, 'main_thread_observation', {
      durationMs: sidebarDiagnosticNow() - observationStartedAt,
      longTaskCount,
      longTaskTotalMs,
      longTaskMaxMs,
    });
  };
}

function invalidateSidebarProjection() {
  _sidebarOperationVersion += 1;
  _sidebarMutationEpoch += 1;
  // 渲染签名清空即强制下次 renderAgentList 重建（owner: classic sidebar-render.js）。
  sidebarRender.lastAgentListRenderSignature = '';
  // 桥接期：renderAgentList 定义于 classic sidebar-render（侧栏渲染域收敛时移除）
  if (typeof window.renderAgentList === 'function') window.renderAgentList();
}

function beginSidebarOperation(raw = {}) {
  const operation = normalizeSidebarOperation(raw);
  _sidebarOperations.set(operation.operationId, operation);
  invalidateSidebarProjection();
  recordSidebarOperationPhase(operation, operation.phase);
  return operation;
}

function getSidebarOperation(operationId) {
  return _sidebarOperations.get(String(operationId || '').trim()) || null;
}

function listSidebarOperations(predicate = null) {
  const items = Array.from(_sidebarOperations.values());
  return typeof predicate === 'function' ? items.filter(predicate) : items;
}

function findSidebarOperation(predicate) {
  if (typeof predicate !== 'function') return null;
  const items = Array.from(_sidebarOperations.values());
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index])) return items[index];
  }
  return null;
}

function updateSidebarOperation(operationId, updates = {}) {
  const current = getSidebarOperation(operationId);
  if (!current) return null;
  const next = normalizeSidebarOperation({
    ...current,
    ...updates,
    operationId: current.operationId,
    startedAt: current.startedAt,
  });
  _sidebarOperations.set(current.operationId, next);
  invalidateSidebarProjection();
  if (next.phase !== current.phase) {
    recordSidebarOperationPhase(next, next.phase, {
      phaseDurationMs: next.updatedAt - Number(current.updatedAt || current.startedAt || next.updatedAt),
    });
  }
  return next;
}

function finishSidebarOperation(operationId, phase = 'settled', fields = {}) {
  const current = getSidebarOperation(operationId);
  if (!current) return null;
  const finished = { ...current, phase, updatedAt: Date.now(), ...fields };
  recordSidebarOperationPhase(finished, phase, {
    phaseDurationMs: finished.updatedAt - Number(current.updatedAt || current.startedAt || finished.updatedAt),
    ...fields,
  });
  _sidebarOperations.delete(current.operationId);
  invalidateSidebarProjection();
  return finished;
}

function captureSidebarSnapshotToken() {
  return { mutationEpoch: _sidebarMutationEpoch, operationVersion: _sidebarOperationVersion };
}

function isSidebarSnapshotTokenCurrent(token) {
  return !!token && Number(token.mutationEpoch) === _sidebarMutationEpoch;
}

function getSidebarOperationVersion() {
  return _sidebarOperationVersion;
}

function markSidebarAuthoritativeMutation() {
  _sidebarMutationEpoch += 1;
}

async function waitForSidebarTargetRuntime(operationId, agentId, sessionId, result = null, attempts = 50) {
  const immediateAgent = result?.agent || null;
  const immediateRuntimeId = immediateAgent?.runtime_session_id || immediateAgent?.runtimeSessionId || immediateAgent?.id || '';
  if (immediateRuntimeId) return immediateAgent;
  // 桥接期：waitForTargetRuntimeSession 定义于 classic sidebar-render（侧栏渲染域收敛时移除）
  if (typeof window.waitForTargetRuntimeSession !== 'function') {
    throw new Error('Targeted runtime readiness helper is unavailable');
  }
  return window.waitForTargetRuntimeSession(agentId, sessionId, attempts, { operationId });
}

function getWorkspaceRevision(workspaceSessions) {
  const revision = Number(workspaceSessions?.revision);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

function getPendingSessionRemovalIds(agentId) {
  return new Set(listSidebarOperations((operation) => (
    operation.agentId === agentId
    && operation.type === 'delete'
    && !['failed', 'settled'].includes(operation.phase)
    && operation.sourceSessionId
  )).map((operation) => operation.sourceSessionId));
}

// 归档 / 删除对话的退场操作类型。操作在提交瞬间入表、回执或失败时
// finishSidebarOperation 删除，因此「在表内」即「退场在途」。
// 左栏叶子隐藏、首页列表行隐藏、主视图退场与打开守卫共用此判定，保证
// 同一操作只有一个可见时点（frontend-rendering-patterns §12h）。
const CONVERSATION_EXIT_OPERATION_TYPES = new Set([
  'archive',
  'archive-close',
  'delete',
  'thread-archive',
  'thread-delete',
]);

// 该对话是否正被归档 / 删除（退场意图在途）。`runtimeId` 用来覆盖从
// 侧栏 runtime 叶子发起的操作（sourceRuntimeId 记录的是 runtime 身份）；
// 普通的「关闭 Agent」（stop）不改变对话归属，不算退场意图。
function isConversationExitPending(agentId, target = {}) {
  const owner = String(agentId || '').trim();
  const sessionId = String(target?.sessionId || '').trim();
  const threadId = String(target?.threadId || '').trim();
  const runtimeId = String(target?.runtimeId || '').trim();
  if (!sessionId && !threadId && !runtimeId) return false;
  for (const operation of _sidebarOperations.values()) {
    if (!CONVERSATION_EXIT_OPERATION_TYPES.has(operation.type)) continue;
    if (owner && operation.agentId && operation.agentId !== owner) continue;
    if (threadId && operation.threadId === threadId) return true;
    if (sessionId && operation.sourceSessionId === sessionId) return true;
    if (runtimeId && operation.sourceRuntimeId === runtimeId) return true;
  }
  return false;
}

// Server snapshots (light snapshot / agent_detail) can lag behind a committed
// mutation: the create/activate sessionDelta already confirms the commit, but
// the next refresh payload may still omit the new session. Merging with the
// fresh list as the base would drop that entry — the sidebar shows the new
// session appear, vanish, then come back once the server catches up. Upserts
// registered here survive the merge until the fresh list echoes the id; a 60s
// TTL bounds the protection if the server never confirms.
const _pendingSessionUpserts = new Map();

function markPendingSessionUpsert(agentId, session) {
  if (!agentId || !session?.id) return;
  _pendingSessionUpserts.set(`${agentId}::${session.id}`, {
    agentId: String(agentId),
    sessionId: String(session.id),
    session,
    at: Date.now(),
  });
}

function retainPendingSessionUpserts(agentId, sessions) {
  if (_pendingSessionUpserts.size === 0) return sessions;
  const presentIds = new Set(sessions.map((session) => String(session?.id || '')));
  const retained = [];
  for (const [key, entry] of Array.from(_pendingSessionUpserts.entries())) {
    if (entry.agentId !== String(agentId || '')) continue;
    if (presentIds.has(entry.sessionId) || Date.now() - entry.at > 60000) {
      _pendingSessionUpserts.delete(key);
      continue;
    }
    retained.push(entry.session);
  }
  return retained.length > 0 ? [...retained, ...sessions] : sessions;
}

// ── 切片归属身份（045 读侧：选项目后轮询不被目录切片覆盖）────────────
// 会话列表快照是按归属过滤的切片（项目 / 目录），服务端在切片上声明
// sessionProjectId 或 sessionProjectDir。两个不同归属的切片不能互相
// 合并：目录集合按契约排除项目会话，把目录切片当「更新的一版」patch 到
// 项目列表上，等于把项目列表整体清空（徽标却仍是目录口径）。因此合并前
// 必须先判身份——同归属才合并，不同归属整体替换。
function getWorkspaceSnapshotOwnership(snapshot) {
  const projectId = String(snapshot?.sessionProjectId || '').trim();
  const projectDir = String(snapshot?.sessionProjectDir || '').trim();
  // 未声明归属（服务端全量/富回退/非 PH agent）→ 无身份，按旧行为合并
  if (!projectId && !projectDir) return '';
  if (projectId) return 'project:' + projectId;
  return 'dir:' + projectDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function mergeWorkspaceSessionSnapshots(previous = {}, fresh = {}, agentId = '') {
  const previousRevision = getWorkspaceRevision(previous);
  const freshRevision = getWorkspaceRevision(fresh);
  if (previousRevision > freshRevision) return previous;

  // 归属身份不同：fresh 描述的是另一个归属的切片，membership 与计数都
  // 不适用于 previous。整体替换（保留 pending 乐观条目），不做 patch。
  const previousOwnership = getWorkspaceSnapshotOwnership(previous);
  const freshOwnership = getWorkspaceSnapshotOwnership(fresh);
  if (previousOwnership && freshOwnership && previousOwnership !== freshOwnership) {
    return {
      ...fresh,
      revision: Math.max(previousRevision, freshRevision),
      sessions: retainPendingSessionUpserts(agentId, Array.isArray(fresh?.sessions) ? fresh.sessions : []),
    };
  }
  // fresh 未声明归属（服务端读不到 workspace_state 时的全量降级载荷）不能
  // 作为有归属视图的 membership 权威：它有可能是全部归属的并集，替换进来
  // 会让当前视图混入其他归属的会话。保留上一个有归属的快照，下一轮正常
  // 轮询会带归属刷新。
  if (previousOwnership && !freshOwnership) return previous;

  const previousSessions = Array.isArray(previous?.sessions) ? previous.sessions : [];
  const freshSessions = Array.isArray(fresh?.sessions) ? fresh.sessions : [];
  if (freshSessions.length === 0 && previousSessions.length > 0 && freshRevision === 0) {
    return previous;
  }

  // 追加段（sessionOffset > 0）：fresh 是列表更深处的切片（加载更多），
  // 不是 membership 权威——不能据此清理已加载条目。重复 id 意味着排序
  // 位移：已加载条目取 fresh 字段 patch（服务端较新），新条目按 id 去重
  // 后拼接。
  const freshOffset = Number(fresh?.sessionOffset);
  if (Number.isFinite(freshOffset) && freshOffset > 0) {
    const removals = getPendingSessionRemovalIds(agentId);
    const freshById = new Map(freshSessions.map((session) => [String(session?.id || ''), session]));
    const patchedPrevious = previousSessions
      .filter((session) => !removals.has(String(session?.id || '')))
      .map((session) => {
        const patch = freshById.get(String(session?.id || ''));
        return patch ? { ...session, ...patch } : session;
      });
    const previousIds = new Set(previousSessions.map((session) => String(session?.id || '')));
    const appended = freshSessions
      .filter((session) => !previousIds.has(String(session?.id || '')))
      .filter((session) => !removals.has(String(session?.id || '')));
    return {
      ...previous,
      ...fresh,
      revision: Math.max(previousRevision, freshRevision),
      sessions: [...patchedPrevious, ...appended],
    };
  }

  const previousById = new Map(previousSessions.map((session) => [String(session?.id || ''), session]));
  const removals = getPendingSessionRemovalIds(agentId);
  let sessions = freshSessions
    .filter((session) => !removals.has(String(session?.id || '')))
    .map((session) => {
      const prior = previousById.get(String(session?.id || '')) || null;
      return prior ? { ...prior, ...session } : session;
    });

  // 尾部保护：fresh 是 offset=0 的首屏切片（loadAgentDetail 重聚焦 / get_connected_agents
  // 每轮 poll），而已加载深层段（加载更多推进的）不应被截断。不能要求 revision 相等——
  // revision 被一切会话变更推进（含每轮对话的 meta 同步），活跃使用中几乎总在前进，相等
  // 条件会让本保护形同虚设。语义：fresh 声明 0..limit 范围权威，0..limit 段按 id patch，
  // 超出段去重后保留拼接；深层段的 membership 修正由范围 poll（limit=loadedCount，3s 周期）
  // 全域重授权兜底。
  if (Number.isFinite(Number(fresh?.sessionTotal))
    && Number(fresh?.sessionOffset) === 0
    && !(Object.hasOwn(fresh, 'threadListVersion') && fresh.sessionHasMore === false)
    && previousSessions.length > freshSessions.length) {
    const freshIds = new Set(sessions.map((session) => String(session?.id || '')));
    const tail = previousSessions
      .slice(freshSessions.length)
      .filter((session) => !freshIds.has(String(session?.id || '')) && !removals.has(String(session?.id || '')));
    sessions = [...sessions, ...tail];
  }

  return {
    ...previous,
    ...fresh,
    revision: Math.max(previousRevision, freshRevision),
    sessions: retainPendingSessionUpserts(agentId, sessions),
  };
}

function applySessionMutationDelta(agentId, payload) {
  const delta = payload?.sessionDelta || payload?.deleted?.sessionDelta || null;
  if (!agentId || !delta) return false;
  const agent = Array.isArray(allAgents) ? allAgents.find((item) => item.id === agentId) : null;
  if (!agent) return false;
  const current = agent.workspace_sessions || { activeSessionId: null, sessions: [] };
  const currentRevision = getWorkspaceRevision(current);
  const nextRevision = Number(delta.revision ?? payload?.revision ?? payload?.deleted?.revision);
  if (Number.isSafeInteger(nextRevision) && nextRevision < currentRevision) return false;

  const removeIds = new Set(Array.isArray(delta.remove) ? delta.remove.map(String) : []);
  const upserts = Array.isArray(delta.upsert) ? delta.upsert.filter((session) => session?.id) : [];
  upserts.forEach((session) => markPendingSessionUpsert(agentId, session));
  const upsertById = new Map(upserts.map((session) => [String(session.id), session]));
  const existing = Array.isArray(current.sessions) ? current.sessions : [];
  let archiveTransfer = 0;
  const sessions = existing
    .filter((session) => !removeIds.has(String(session?.id || '')))
    .map((session) => {
      const patch = upsertById.get(String(session?.id || ''));
      if (!patch) return session;
      upsertById.delete(String(session.id));
      // 只有服务端明确确认独立会话归档变更时，delta 才能调整列表分组。
      // 普通会话元数据 delta 中的 archived 不是线程归档事实。
      if (payload.target?.membership === 'standalone' && payload.archivedSessionId === session.id
        && typeof payload.archived === 'boolean' && session.listBucket) {
        const listBucket = payload.archived ? 'archived' : 'main';
        if (listBucket !== session.listBucket) archiveTransfer += payload.archived ? 1 : -1;
        return { ...session, ...patch, listBucket };
      }
      return { ...session, ...patch };
    });
  for (const session of upsertById.values()) sessions.unshift(session);

  // 分页计数同步：新会话入列 / 会话移除时调整服务端总数投影，避免
  // “加载更多”在 poll 校正前（≤3s）按过期 total 重复拉取或提前收敛。
  // 仅乐观调整已存在的字段；下一次范围刷新会以服务端计数覆盖。
  let mainDelta = -archiveTransfer;
  let archivedDelta = archiveTransfer;
  for (const session of upsertById.values()) {
    if (session?.archived === true) archivedDelta += 1; else mainDelta += 1;
  }
  const existingById = new Map(existing.map((session) => [String(session?.id || ''), session]));
  for (const id of removeIds) {
    const removed = existingById.get(id);
    if (removed?.listBucket === 'archived' || (!removed?.listBucket && removed?.archived === true)) archivedDelta -= 1;
    else if (removed) mainDelta -= 1;
  }
  const netDelta = upsertById.size - removeIds.size;
  const workspaceSessions = {
    ...current,
    sessions,
    revision: Number.isSafeInteger(nextRevision) ? nextRevision : currentRevision,
    ...(Number.isFinite(Number(current.sessionTotal)) ? { sessionTotal: Number(current.sessionTotal) + netDelta } : {}),
    ...(Number.isFinite(Number(current.mainTotal)) ? { mainTotal: Number(current.mainTotal) + mainDelta } : {}),
    ...(Number.isFinite(Number(current.archivedTotal)) ? { archivedTotal: Number(current.archivedTotal) + archivedDelta } : {}),
  };
  updateAgentRecord(agentId, Object.hasOwn(delta, 'activeSessionId')
    ? hostSessionSelectionPatch(workspaceSessions, delta.activeSessionId)
    : { workspace_sessions: workspaceSessions });
  markSidebarAuthoritativeMutation();
  // 桥接期：renderAgentList / renderCurrentMainView 仍是 classic 实现（侧栏渲染域
  // 与渲染入口域收敛时移除）；工作空间 HTML 缓存已归 ESM owner，经 setter 写入。
  if (typeof window.renderAgentList === 'function') window.renderAgentList();
  setLastRenderedWorkspaceHtml('');
  if (typeof window.renderCurrentMainView === 'function') window.renderCurrentMainView();
  return true;
}

function applySidebarMutationDeltaWithDiagnostics(operationId, agentId, payload) {
  const startedAt = sidebarDiagnosticNow();
  const applied = applySessionMutationDelta(agentId, payload);
  recordSidebarOperationCheckpoint(operationId, 'response_applied', {
    clientApplyMs: sidebarDiagnosticNow() - startedAt,
  });
  return applied;
}

export {
  // 操作生命周期（跨文件 API）
  beginSidebarOperation,
  getSidebarOperation,
  listSidebarOperations,
  findSidebarOperation,
  updateSidebarOperation,
  finishSidebarOperation,
  createSidebarOperationId,
  invalidateSidebarProjection,
  waitForSidebarTargetRuntime,
  // 快照时效 / 权威变更代次
  captureSidebarSnapshotToken,
  isSidebarSnapshotTokenCurrent,
  getSidebarOperationVersion,
  markSidebarAuthoritativeMutation,
  // 诊断队列
  sidebarDiagnosticNow,
  queueSidebarDiagnosticEvent,
  recordSidebarOperationCheckpoint,
  beginSidebarOperationMainThreadObservation,
  // 待停止 runtime 抑制（pendingRuntimeStopKey 为零消费的模块私有 helper，不导出不上桥）
  markPendingRuntimeStop,
  releasePendingRuntimeStop,
  isRuntimeStopPending,
  reconcilePendingRuntimeStops,
  // 对话退场意图（归档 / 删除在途）
  isConversationExitPending,
  // 会话快照合并与增量应用
  mergeWorkspaceSessionSnapshots,
  applySessionMutationDelta,
  applySidebarMutationDeltaWithDiagnostics,
};

// —— 桥接期兼容面（kernel-state 访问器桥）——
// 保留原因：仍 classic 的消费方（sidebar-render / app-main / runtime-status）在
// 调用时点以裸标识符（即 window 属性）取用这些函数。逐键消费面与注销条件：
//   queueSidebarDiagnosticEvent            ← classic sidebar-render
//   recordSidebarOperationCheckpoint       ← classic app-main
//   beginSidebarOperationMainThreadObservation ← classic app-main
//   sidebarDiagnosticNow                   ← classic app-main
//   createSidebarOperationId               ← classic app-main
//   isRuntimeStopPending                   ← classic runtime-status
//   reconcilePendingRuntimeStops           ← classic sidebar-render
//   listSidebarOperations                  ← classic runtime-status / sidebar-render
//   findSidebarOperation                   ← classic runtime-status
//   captureSidebarSnapshotToken            ← classic sidebar-render
//   isSidebarSnapshotTokenCurrent          ← classic sidebar-render
//   getSidebarOperationVersion             ← classic sidebar-render
//   mergeWorkspaceSessionSnapshots         ← classic sidebar-render / app-main
// 注销条件：上列消费方全部迁 ESM 后改 import，删除对应 defineKey 并下调桥债基线。
// 已注销（消费方改直引即触发，只保留命名导出）：waitForSidebarTargetRuntime（ESM
// session-dialogs）、invalidateSidebarProjection（ESM ctx-menu-items），以及
// markPendingRuntimeStop / releasePendingRuntimeStop / beginSidebarOperation /
// getSidebarOperation / updateSidebarOperation / finishSidebarOperation /
// applySessionMutationDelta / applySidebarMutationDeltaWithDiagnostics（消费方
// session-mutation / workspace-actions / ctx-menu-items / ctx-menu-handlers /
// session-ui / session-dialogs / trim-page / assembly-actions / auto-title 全部
// 具名 import，全树无 window 消费者）。
const bridgeApi = {
  queueSidebarDiagnosticEvent,
  recordSidebarOperationCheckpoint,
  beginSidebarOperationMainThreadObservation,
  sidebarDiagnosticNow,
  createSidebarOperationId,
  isRuntimeStopPending,
  reconcilePendingRuntimeStops,
  listSidebarOperations,
  findSidebarOperation,
  captureSidebarSnapshotToken,
  isSidebarSnapshotTokenCurrent,
  getSidebarOperationVersion,
  mergeWorkspaceSessionSnapshots,
};
window.KernelState.defineKey('sidebar-operations', 'queueSidebarDiagnosticEvent', queueSidebarDiagnosticEvent);
window.KernelState.defineKey('sidebar-operations', 'recordSidebarOperationCheckpoint', recordSidebarOperationCheckpoint);
window.KernelState.defineKey('sidebar-operations', 'beginSidebarOperationMainThreadObservation', beginSidebarOperationMainThreadObservation);
window.KernelState.defineKey('sidebar-operations', 'sidebarDiagnosticNow', sidebarDiagnosticNow);
window.KernelState.defineKey('sidebar-operations', 'createSidebarOperationId', createSidebarOperationId);
window.KernelState.defineKey('sidebar-operations', 'isRuntimeStopPending', isRuntimeStopPending);
window.KernelState.defineKey('sidebar-operations', 'reconcilePendingRuntimeStops', reconcilePendingRuntimeStops);
window.KernelState.defineKey('sidebar-operations', 'listSidebarOperations', listSidebarOperations);
window.KernelState.defineKey('sidebar-operations', 'findSidebarOperation', findSidebarOperation);
window.KernelState.defineKey('sidebar-operations', 'captureSidebarSnapshotToken', captureSidebarSnapshotToken);
window.KernelState.defineKey('sidebar-operations', 'isSidebarSnapshotTokenCurrent', isSidebarSnapshotTokenCurrent);
window.KernelState.defineKey('sidebar-operations', 'getSidebarOperationVersion', getSidebarOperationVersion);
window.KernelState.defineKey('sidebar-operations', 'mergeWorkspaceSessionSnapshots', mergeWorkspaceSessionSnapshots);
window.KernelState.claim('sidebar-operations', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
