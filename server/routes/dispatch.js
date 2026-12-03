/**
 * Dispatch scheduling system + project adapter registry.
 *
 * Extracted from server.js Phase 3.
 *
 * Dependencies injected via ctx:
 *   readWorkspaceState, writeWorkspaceState, readProjectIMWorkspaceConfig,
 *   listPrebuiltSessions, requirePrebuiltAgentForRuntime,
 *   createPrebuiltSession, startManagedAgent,
 *   waitForManagedRuntimeReady, activatePrebuiltSession
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'path';

import {
  refreshRuntimeExecutionState,
  updateEnvelopeStatus,
  EnvelopeStatus,
} from '../runtime-call-envelope.js';
import { USER_DATA_ROOT, DISPATCH_IDLE_THRESHOLD_DEFAULT_SEC, DISPATCH_IDLE_POLL_MIN_MS } from '../shared/constants.js';
import { sanitizeSessionFragment, cleanSessionText } from '../shared/string-helpers.js';
import { normalizePathCasing } from '../shared/fs-helpers.js';
import { resolveSessionTarget } from '../shared/operation-target.js';
import {
  getManagedRuntimeKey,
  getAgentRuntime,
  isManagedRuntimeRunning,
} from '../shared/agent-access.js';
import { onRuntimeReady } from '../shared/runtime-hooks.js';

import {
  initDispatchEngine,
  dispatchDeadlinePassed,
  fireSingleTarget,
  fireDispatchNow,
  restoreDispatchSchedulesOnBoot,
  fireBootSchedules,
} from './dispatch-engine.js';

// ── Module state ──────────────────────────────────────────────────

let DISPATCH_SCHEDULES_PATH = path.join(USER_DATA_ROOT, 'dispatch-schedules.json');

const dispatchSchedules = new Map();       // scheduleId → schedule object
const dispatchTimers = new Map();          // scheduleId → setTimeout handle
const dispatchRuntimeActivity = new Map(); // runtimeKey → { lastActiveAt, status: 'idle'|'active' }
const dispatchIdleCheckers = new Map();    // scheduleId → setInterval handle (for on-idle triggers)

// ── ctx injection (set by setupDispatchRoutes or setDispatchCtx) ──

let _ctx = {};
let bootInputsPrepared = false;

// ── Project abstraction layer ─────────────────────────────────────

const projectAdapters = new Map();

function registerProjectAdapter(adapter) {
  if (adapter && adapter.workspaceId) {
    projectAdapters.set(adapter.workspaceId, adapter);
  }
}

function getProjectAdapter(agentId) {
  return projectAdapters.get(agentId) || null;
}

class ProgrammingHelperProjectAdapter {
  constructor() {
    this.workspaceId = 'programming-helper';
    // projectId 是小写比较键（dir:<归一化路径>），绝不能反向当作真实路径
    // 使用——大小写信息只在项目/会话记录上。此表在每次观察到真实目录时
    // 填充（extractProjectId），供 getProjectConfig 还原真实大小写。
    this.observedDirs = new Map();
  }

  extractProjectId(session) {
    const openDirectory = session?.openDirectory;
    if (!openDirectory) return null;
    // 目录集合排除项目会话（ticket 044）：项目会话的 openDirectory 只是
    // 创建时记录，不构成目录归属；调度是目录外围入口，不提供项目能力，
    // 也不让项目会话顶替目录 latest / 撑起目录会话列表。
    if (cleanSessionText(session?.projectId)) return null;
    const id = `dir:${String(openDirectory).replace(/\\/g, '/').toLowerCase()}`;
    this.observedDirs.set(id, String(openDirectory).trim());
    return id;
  }

  async getCurrentProject() {
    try {
      const workspaceState = await _ctx.readWorkspaceState(this.workspaceId);
      const openDirectory = workspaceState?.openDirectory;
      if (!openDirectory) return null;

      const projectId = this.extractProjectId({ openDirectory });
      const projectName = openDirectory.split(/[\\/]/).filter(Boolean).pop() || 'UntitledProject';

      return {
        id: projectId,
        name: projectName,
        type: 'directory',
        workspaceId: this.workspaceId,
        config: { openDirectory },
        sessionIds: [],
        latestSessionId: null,
        createdAt: workspaceState.updatedAt,
        updatedAt: workspaceState.updatedAt,
      };
    } catch (err) {
      console.error(`[ProjectAdapter] Failed to get current project for ${this.workspaceId}:`, err.message);
      return null;
    }
  }

  getProjectConfig(projectId) {
    if (!projectId || !projectId.startsWith('dir:')) {
      return {};
    }
    // 同步上下文用：id 本身是小写键，这里只允许从观察缓存还原真实目录。
    // 进程内未观察过该 id 时（如重启后直接 fire），走异步 resolveProjectConfig。
    const observed = this.observedDirs.get(projectId);
    return { openDirectory: observed || projectId.slice(4) };
  }

  /**
   * 解析 projectId 对应的真实目录（异步完整解析，fire 新会话用）。
   * 观察缓存 → workspace phProjects 记录 → id 片段（小写，仅作最后回退，
   * 经 normalizePathCasing 修正大小写后仍不存在则由会话创建校验兜底）。
   */
  async resolveProjectConfig(projectId) {
    if (!projectId || !projectId.startsWith('dir:')) {
      return {};
    }
    const observed = this.observedDirs.get(projectId);
    if (observed) return { openDirectory: observed };
    try {
      const workspaceState = await _ctx.readWorkspaceState(this.workspaceId);
      const stored = Array.isArray(workspaceState?.phProjects)
        ? workspaceState.phProjects.find((project) => project?.id === projectId)
        : null;
      if (stored?.openDirectory) return { openDirectory: stored.openDirectory };
    } catch { /* state 读取失败时回退 id 片段 */ }
    return { openDirectory: await normalizePathCasing(projectId.slice(4)) };
  }

  async listProjects() {
    const current = await this.getCurrentProject();
    return current ? [current] : [];
  }

  async activateProject(projectId) {
    const config = await this.resolveProjectConfig(projectId);
    if (!config.openDirectory) {
      throw new Error(`Invalid project ID: ${projectId}`);
    }

    // Only update openDirectory, do not overwrite forms or other state
    await _ctx.writeWorkspaceState(this.workspaceId, {
      openDirectory: config.openDirectory,
    });
  }
}

class QqbotProjectAdapter {
  constructor() {
    this.workspaceId = 'qqbot';
  }

  extractProjectId(_session) {
    // 门户代理作为一个整体项目，没有子项目区分
    return 'qqbot';
  }

  async getCurrentProject() {
    try {
      const config = await _ctx.readProjectIMWorkspaceConfig();
      return {
        id: 'qqbot',
        name: '门户代理',
        type: 'im-portal',
        workspaceId: this.workspaceId,
        // ADR-0042：门户没有「项目配置」可继承——渠道归线路、接线员上下文归
        // 线程，两者都不是会话创建参数。此前塞进去的 selectedChannel 与
        // receptionistSessionId 均已退役（归一后恒空），留着只会被
        // dispatch-engine 当 createOpts 展开。
        config: {},
        sessionIds: [],
        // 接线员上下文是线程（operatorThreadId），不是某条固定会话；调度
        // 侧按 __latest__ 解析 head 会话即可，适配器不再自报 latestSessionId。
        latestSessionId: null,
        createdAt: null,
        updatedAt: null,
      };
    } catch (err) {
      console.error(`[ProjectAdapter] Failed to get current project for ${this.workspaceId}:`, err.message);
      return null;
    }
  }

  getProjectConfig(projectId) {
    if (projectId !== 'qqbot') return {};
    return {};
  }

  async activateProject(_projectId) {
    // 门户代理只有一个项目，无需切换
  }

  async listProjects() {
    const current = await this.getCurrentProject();
    return current ? [current] : [];
  }
}

// ── Dispatch helper functions ─────────────────────────────────────

function loadDispatchSchedules() {
  let content;
  try { content = readFileSync(DISPATCH_SCHEDULES_PATH, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const { schedules } = JSON.parse(content);
  if (!Array.isArray(schedules)) throw new Error('Invalid dispatch schedule store');
  for (const s of schedules) {
    if (s && s.id) dispatchSchedules.set(s.id, s);
  }
}

function saveDispatchSchedules() {
  const staged = `${DISPATCH_SCHEDULES_PATH}.tmp`;
  writeFileSync(staged, JSON.stringify({ schedules: [...dispatchSchedules.values()] }, null, 2), { encoding: 'utf8', flush: true });
  renameSync(staged, DISPATCH_SCHEDULES_PATH);
}

function scheduleDispatchFire(schedule) {
  const triggerType = schedule.trigger?.type || 'timer';

  if (triggerType === 'timer') {
    const fireAt = new Date(schedule.fireAt).getTime();
    const delay = fireAt - Date.now();
    if (delay <= 0) {
      fireDispatchNow(schedule);
      return;
    }
    const handle = setTimeout(() => {
      dispatchTimers.delete(schedule.id);
      fireDispatchNow(schedule);
    }, delay);
    dispatchTimers.set(schedule.id, handle);
  } else if (triggerType === 'on-idle') {
    // Start periodic check for idle trigger
    const threshold = (schedule.trigger.idleThreshold || DISPATCH_IDLE_THRESHOLD_DEFAULT_SEC) * 1000;
    const minInterval = (schedule.repeatInterval || 0) * 1000; // minimum time between consecutive fires
    const interval = Math.max(Math.floor(threshold / 3), DISPATCH_IDLE_POLL_MIN_MS);
    const earliestNext = minInterval > 0 ? (schedule._lastFiredAt || 0) + minInterval : 0;
    const handle = setInterval(() => {
      if (schedule.status !== 'pending') {
        clearInterval(handle);
        dispatchIdleCheckers.delete(schedule.id);
        return;
      }
      // Enforce minimum trigger interval (cooldown)
      if (earliestNext > 0 && Date.now() < earliestNext) return;
      // For __latest__ or null targetSessionId, check all runtimes of the agent
      let isIdle = false;
      if (!schedule.targetSessionId || schedule.targetSessionId === '__latest__') {
        const prefix = sanitizeSessionFragment(schedule.targetAgentId) + '::';
        for (const [key, activity] of dispatchRuntimeActivity) {
          if (!key.startsWith(prefix)) continue;
          if (activity.status !== 'idle') continue;
          const idleMs = Date.now() - (activity.lastActiveAt || 0);
          if (idleMs >= threshold) { isIdle = true; break; }
        }
      } else {
        const runtimeKey = getManagedRuntimeKey(schedule.targetAgentId, schedule.targetSessionId);
        const activity = dispatchRuntimeActivity.get(runtimeKey);
        if (activity && activity.status === 'idle') {
          const idleMs = Date.now() - (activity.lastActiveAt || 0);
          if (idleMs >= threshold) isIdle = true;
        }
      }
      if (isIdle) {
        clearInterval(handle);
        dispatchIdleCheckers.delete(schedule.id);
        fireDispatchNow(schedule);
      }
    }, interval);
    dispatchIdleCheckers.set(schedule.id, handle);
  }
  // 'on-ready' is handled by emitDispatchReadyEvent() below
}

function emitDispatchReadyEvent(agentId, sessionId) {
  const fires = [];
  for (const s of dispatchSchedules.values()) {
    if (s.status !== 'pending') continue;
    if (s.trigger?.type !== 'on-ready') continue;
    // Match by agentId (schedule may target the workspace or a specific session)
    if (s.targetAgentId !== agentId) continue;
    if (s.targetSessionId && s.targetSessionId !== sessionId) continue;
    fires.push(fireDispatchNow(s));
  }
  return Promise.all(fires);
}

function cancelEventTrigger(scheduleId) {
  const handle = dispatchIdleCheckers.get(scheduleId);
  if (handle) {
    clearInterval(handle);
    dispatchIdleCheckers.delete(scheduleId);
  }
}

// ── Fire logic + boot recovery live in dispatch-engine.js ─────────
// The following functions are imported from ./dispatch-engine.js:
//   fireSingleTarget, fireDispatchNow, restoreDispatchSchedulesOnBoot, fireBootSchedules
// They access shared state via the _shared object wired in setDispatchCtx().

// ── Route setup ───────────────────────────────────────────────────

export function setupDispatchRoutes(app, express, ctx) {
  setDispatchCtx(ctx);

  // Initialize: register project adapters
  registerProjectAdapter(new ProgrammingHelperProjectAdapter());
  registerProjectAdapter(new QqbotProjectAdapter());

  // ── Dispatch init (was module-top-level in server.js) ──
  loadDispatchSchedules();

  // Phase 0: register runtime-ready callback for event-driven dispatch schedules
  onRuntimeReady((agentId, sessionId) => emitDispatchReadyEvent(agentId, sessionId));

  // ── Dispatch API routes ──────────────────────────────────────────
  // Host-scoped scheduler registry. A schedule's target is carried by its
  // explicit targetAgentId/targetSessionId fields; page focus is irrelevant.

  app.get('/protoclaw/dispatch/projects', async (_req, res) => {
    const agentId = String(_req.query.agentId || '').trim();
    if (!agentId) return res.status(400).json({ error: 'agentId required' });

    const adapter = getProjectAdapter(agentId);
    if (!adapter) {
      return res.json({ projects: [] });
    }

    try {
      // Aggregate projects from workspace state + sessions
      const currentState = await _ctx.readWorkspaceState(agentId);
      const sessionsResult = await _ctx.listPrebuiltSessions(agentId);
      const sessions = sessionsResult?.sessions || [];
      const projectsMap = new Map();

      const upsertProject = (rawProject) => {
        const id = adapter.extractProjectId(rawProject);
        if (!id) return null;
        const existing = projectsMap.get(id);
        const merged = existing || {
          id,
          name: rawProject.openDirectory
            ? rawProject.openDirectory.split(/[\\/]/).filter(Boolean).pop() || 'Unnamed'
            : 'Unnamed',
          type: 'directory',
          config: adapter.getProjectConfig(id),
          sessionIds: [],
          latestSessionId: null,
          createdAt: rawProject.createdAt,
          updatedAt: rawProject.updatedAt,
        };
        projectsMap.set(id, merged);
        return merged;
      };

      // Add current workspace state as a project
      if (currentState?.openDirectory) {
        upsertProject({ openDirectory: currentState.openDirectory, updatedAt: currentState.updatedAt });
      }

      // Add projects from state-managed list
      const stateProjects = Array.isArray(currentState?.phProjects) ? currentState.phProjects : [];
      stateProjects.forEach(p => upsertProject(p));

      // Add projects from sessions
      (sessions || []).forEach(session => {
        const project = upsertProject(session);
        if (project) {
          project.sessionIds.push(session.id);
          if (!project.latestSessionId) {
            project.latestSessionId = session.id;
          }
        }
      });

      const projects = Array.from(projectsMap.values());
      res.json({ projects });
    } catch (err) {
      console.error('[Dispatch] Failed to list projects:', err.message);
      res.status(500).json({ error: 'Failed to list projects' });
    }
  });

  app.get('/protoclaw/dispatch/schedules', (_req, res) => {
    res.json({ schedules: Array.from(dispatchSchedules.values()) });
  });

  app.post('/protoclaw/dispatch/schedules', express.json(), async (req, res, next) => {
    try {
      const body = req.body || {};
      const { targetAgentId, targetSessionId, message, secondsFromNow, newSessionType, projectId, trigger, targets, repeatInterval, loopMaxCount, loopEndTime, onlyActiveSessions, action } = body;
      const actionType = action?.type || 'send_message';

      // start_agent tasks don't require a message
      if (actionType !== 'start_agent' && (!message || typeof message !== 'string')) {
        return res.status(400).json({ error: 'message is required' });
      }

      const triggerType = trigger?.type || 'timer';
      // timer triggers require secondsFromNow; on-boot does not
      if (triggerType === 'timer') {
        const secs = Number(secondsFromNow);
        if (!Number.isFinite(secs) || secs <= 0) {
          return res.status(400).json({ error: 'secondsFromNow must be a positive number for timer triggers' });
        }
      }

      // Dispatch is a host scheduler. Its historical default target remains
      // programming-helper; when supplied, targetAgentId/targetSessionId are
      // explicit schedule data and never come from page focus.
      const agentId = targetAgentId || 'programming-helper';
      const fireAt = triggerType === 'timer'
        ? new Date(Date.now() + Number(secondsFromNow) * 1000).toISOString()
        : new Date().toISOString(); // event triggers use now as reference
      const id = `sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const schedule = {
        id,
        fireAt,
        targetAgentId: agentId,
        targetSessionId: targetSessionId || null,
        newSessionType: newSessionType || null,
        projectId: projectId || null,
        trigger: triggerType !== 'timer' ? { type: triggerType, idleThreshold: trigger?.idleThreshold || 300 } : null,
        action: actionType !== 'send_message' ? { type: actionType } : null,
        targets: Array.isArray(targets) && targets.length > 0 ? targets : null,
        repeatInterval: Number(repeatInterval) > 0 ? Number(repeatInterval) : null,
        loopMaxCount: Number(loopMaxCount) > 0 ? Number(loopMaxCount) : null,
        loopEndTime: Number(loopEndTime) > 0 ? Number(loopEndTime) : null,
        loopFiredCount: 0,
        onlyActiveSessions: !!onlyActiveSessions,
        message: message || '',
        status: 'pending',
        createdAt: new Date().toISOString(),
        firedAt: null,
        result: null,
      };
      dispatchSchedules.set(id, schedule);
      saveDispatchSchedules();
      // on-boot schedules are fired by fireBootSchedules() on server ready, not here
      if (triggerType !== 'on-boot') {
        scheduleDispatchFire(schedule);
      }
      res.json(schedule);
    } catch (error) { next(error); }
  });

  app.delete('/protoclaw/dispatch/schedules/:id', (req, res) => {
    const s = dispatchSchedules.get(req.params.id);
    if (!s) return res.status(404).json({ error: 'not found' });
    if (s.status === 'pending') {
      const handle = dispatchTimers.get(s.id);
      if (handle) { clearTimeout(handle); dispatchTimers.delete(s.id); }
      cancelEventTrigger(s.id);
      s.status = 'cancelled';
      saveDispatchSchedules();
    } else if (s.status === 'fired') {
      // Stop further admissions durably before touching the mailbox. A consumed
      // input still owns its outcome; this endpoint does not interrupt its turn.
      s.cancelRequested = true;
      s.admissionsComplete = true;
      saveDispatchSchedules();
      reconcileScheduledInputs();
    }
    res.json({ ok: true });
  });

  // Explicit retirement; neither endpoint can deliver or settle a schedule.
  const retired = (_req, res) => res.status(410).json({ code: 'dispatch_uses_host_mailbox' });
  app.get('/protoclaw/dispatch/poll', retired);
  app.post('/protoclaw/dispatch/respond', retired);

  app.post('/protoclaw/dispatch/agent_status', express.json(), (req, res) => {
    let target;
    try {
      target = resolveSessionTarget(req.body);
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message, code: error.code });
    }
    const { agentId, sessionId } = target;
    const { status } = req.body || {};
    const runtimeKey = getManagedRuntimeKey(agentId, sessionId);
    dispatchRuntimeActivity.set(runtimeKey, { lastActiveAt: Date.now(), status: status || 'idle' });
    res.json({ ok: true });
  });
}

function settleDispatchResult(s, { status, response, error }, { deferRearm }) {
  // Keep per-target receipts for reconciliation and diagnosis until the next fire.
  if (status === 'completed' && !s.cancelRequested && s.repeatInterval > 0) {
    s.loopFiredCount = (s.loopFiredCount || 0) + 1;
    const maxReached = s.loopMaxCount && s.loopFiredCount >= s.loopMaxCount;
    const timeReached = s.loopEndTime && Date.now() >= s.loopEndTime;
    if (!maxReached && !timeReached) {
      if (s.trigger?.type === 'on-ready' && !s.trigger.originalType) {
        s.trigger.originalType = s.trigger.type;
        s.trigger.type = 'timer';
      }
      s.status = 'pending';
      s.fireAt = new Date(Date.now() + s.repeatInterval * 1000).toISOString();
      s.firedAt = new Date().toISOString();
      s._lastFiredAt = Date.now();
      s.result = response || '';
      saveDispatchSchedules();
      if (!deferRearm) scheduleDispatchFire(s);
      return;
    }
    response = (maxReached ? 'Reached max count' : 'Reached end time') + (response ? ': ' + response : '');
  }
  s.status = status;
  s.result = [error, response].filter(Boolean).join('\n');
  if (error) s.lastError = error;
  s.completedAt = new Date().toISOString();
  saveDispatchSchedules();
}

function scheduledInputOutcome(schedule, item, cancelPending) {
  if (!item.inputId) return { status: schedule.deliveryVersion === 1 ? 'failed' : 'uncertain', error: item.error };
  let result = _ctx.readScheduledInput(item.binding, item.inputId);
  if (cancelPending && result.status === 'pending') {
    _ctx.cancelScheduledInput(item.binding, item.inputId);
    result = _ctx.readScheduledInput(item.binding, item.inputId);
  }
  if (result.status === 'unknown') {
    return schedule.deliveryVersion === 1 ? { status: 'failed', error: item.error || 'Dispatch input was not admitted' }
      : { status: 'uncertain', error: 'Legacy dispatch input receipt could not be verified' };
  }
  return result;
}

export function reconcileScheduledInputs({ deferRearm = false } = {}) {
  for (const s of dispatchSchedules.values()) {
    if (s.status !== 'fired') continue;
    const expired = dispatchDeadlinePassed(s);
    const cancelPending = s.cancelRequested || expired;
    if (!s.admissionsComplete && !cancelPending) continue;
    s.admissionsComplete = true;
    const items = s.admittedInputs ?? [];
    if (items.some(item => item.inputId) && !_ctx.readScheduledInput) continue;
    const results = items.map(item => ({ item, outcome: scheduledInputOutcome(s, item, cancelPending) }));
    for (const { item, outcome } of results) {
      if (!item.envelopeId || ['pending', 'running'].includes(outcome.status)) continue;
      const status = ['completed', 'cancelled'].includes(outcome.status) ? outcome.status : EnvelopeStatus.FAILED;
      updateEnvelopeStatus(item.envelopeId, { status, result: outcome.response || '', error: outcome.error || null });
      refreshRuntimeExecutionState(item.runtimeKey);
    }
    if (results.some(({ outcome }) => ['pending', 'running'].includes(outcome.status))) continue;
    const missing = (s.targets?.length || 1) - items.length;
    for (let i = 0; i < missing; i++) {
      results.push({ outcome: s.cancelRequested ? { status: 'cancelled' }
        : s.deliveryVersion === 1 ? { status: 'failed', error: 'Dispatch ended before all targets were prepared' }
          : { status: 'uncertain', error: 'Legacy dispatch has no receipt for every target' } });
    }
    const outcomes = results.map(({ outcome }) => outcome);
    // A known result from one target cannot hide an unknown result from another.
    const problem = outcomes.find(outcome => outcome.status === 'uncertain')
      ?? outcomes.find(outcome => !['completed', 'cancelled'].includes(outcome.status));
    const status = problem ? (problem.status === 'uncertain' ? 'uncertain' : 'failed')
      : outcomes.some(outcome => outcome.status === 'cancelled') ? 'cancelled' : 'completed';
    s.targetOutcomes = outcomes.map(({ status, error }) => ({ status, ...(error && { error }) }));
    settleDispatchResult(s, { status,
      response: outcomes.map(outcome => outcome.response).filter(Boolean).join('\n'),
      error: problem ? problem.error || (status === 'uncertain' ? 'Dispatch input was consumed, but its turn result is not confirmed' : `Dispatch outcome: ${problem.status}`)
        : status === 'cancelled' ? 'Dispatch input cancelled' : undefined }, { deferRearm });
  }
}

export function prepareScheduledInputsOnBoot() {
  if (bootInputsPrepared) return;
  const fired = [...dispatchSchedules.values()].filter(s => s.status === 'fired');
  _ctx.cancelUnlinkedLegacyDispatchInputs?.(fired.flatMap(s => s.admittedInputs ?? []));
  for (const s of fired) s.admissionsComplete = true;
  reconcileScheduledInputs({ deferRearm: true });
  bootInputsPrepared = true;
}

async function recoverScheduledInputs() {
  reconcileScheduledInputs({ deferRearm: true });
  const wake = new Map();
  for (const s of dispatchSchedules.values()) {
    if (s.status !== 'fired' || s.onlyActiveSessions || s.cancelRequested) continue;
    for (const item of s.admittedInputs ?? []) {
      const { binding, inputId } = item;
      if (!inputId || !binding?.scope?.startsWith('session:') || _ctx.readScheduledInput(binding, inputId).status !== 'pending') continue;
      const agentId = item.agentId ?? JSON.parse(binding.scope.slice('session:'.length))[0];
      const sessionId = binding.sessionId;
      wake.set(item.runtimeKey, { agentId, sessionId });
    }
  }
  await Promise.all([...wake.values()].map(async ({ agentId, sessionId }) => {
    try {
      if (isManagedRuntimeRunning(getAgentRuntime(agentId, sessionId))) return;
      await _ctx.startManagedAgent(await _ctx.requirePrebuiltAgentForRuntime(agentId), sessionId);
    } catch (error) {
      console.warn(`[Dispatch] could not recover ${agentId}/${sessionId}:`, error.message);
    }
  }));
}

// ── Test/utility exports ──────────────────────────────────────────

export function resetDispatchState() {
  for (const handle of dispatchTimers.values()) {
    clearTimeout(handle);
  }
  dispatchTimers.clear();
  for (const handle of dispatchIdleCheckers.values()) {
    clearInterval(handle);
  }
  dispatchIdleCheckers.clear();
  dispatchSchedules.clear();
  dispatchRuntimeActivity.clear();
  bootInputsPrepared = false;
}

export function setSchedulesPath(p) {
  DISPATCH_SCHEDULES_PATH = p;
}

export function setDispatchCtx(ctx) {
  _ctx = ctx;
  // Wire shared state into the engine module so fire/boot functions
  // can access Maps, _ctx, and helper functions without circular imports.
  initDispatchEngine({
    dispatchSchedules,
    dispatchTimers,
    getCtx: () => _ctx,
    saveDispatchSchedules,
    scheduleDispatchFire,
    emitDispatchReadyEvent,
    getProjectAdapter,
    reconcileScheduledInputs,
    prepareScheduledInputsOnBoot,
    recoverScheduledInputs,
  });
}

export function getDispatchState() {
  return {
    dispatchSchedules,
    dispatchTimers,
    dispatchRuntimeActivity,
    dispatchIdleCheckers,
  };
}

export {
  // Public API
  getProjectAdapter,
  fireBootSchedules,
  // Internal exports (for testing + reuse)
  ProgrammingHelperProjectAdapter,
  loadDispatchSchedules,
  saveDispatchSchedules,
  scheduleDispatchFire,
  emitDispatchReadyEvent,
  cancelEventTrigger,
  fireSingleTarget,
  fireDispatchNow,
  restoreDispatchSchedulesOnBoot,
  registerProjectAdapter,
};
