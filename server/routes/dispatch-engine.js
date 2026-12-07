/**
 * Dispatch engine — fire logic + boot recovery.
 *
 * Extracted from dispatch.js. Contains:
 *   - fireSingleTarget: resolve target, start/create runtime, push message + envelope
 *   - fireDispatchNow: top-level fire dispatcher (send_message / start_agent)
 *   - restoreDispatchSchedulesOnBoot: recovery sweep on server restart
 *   - fireBootSchedules: fire on-boot schedules after server ready
 *
 * Shared dependencies (Maps, _ctx, helper functions) are wired at runtime
 * via initDispatchEngine(), called by dispatch.js setDispatchCtx().
 */

import {
  createCallEnvelope,
  enqueueRuntimeEnvelope,
  refreshRuntimeExecutionState,
  EnvelopeSource,
} from '../runtime-call-envelope.js';
import { randomUUID } from 'node:crypto';
import { sourceInputId } from '../manual-stop-input-authority.js';
import { DISPATCH_FIRED_TIMEOUT_MS } from '../shared/constants.js';
import { cleanSessionText } from '../shared/string-helpers.js';
import {
  getManagedRuntimeKey,
  getAgentRuntime,
  isManagedRuntimeRunning,
  listAgentRuntimes,
} from '../shared/agent-access.js';
import { readSessionIndex } from '../shared/session-access.js';
import { blocksPortalRuntimeStart } from './im-config.js';

export function dispatchDeadlinePassed(schedule) {
  const since = schedule.awaitingResponseSince ?? Date.parse(schedule.firedAt);
  return !Number.isFinite(since) || Date.now() - since >= DISPATCH_FIRED_TIMEOUT_MS;
}

// ── Shared dependency wiring ──────────────────────────────────────

/**
 * Shared deps object, populated by dispatch.js via initDispatchEngine().
 *
 * Expected shape:
 *   dispatchSchedules       — Map (scheduleId → schedule)
 *   dispatchTimers          — Map (scheduleId/watchdogKey → timer handle)
 *   getCtx()                — returns the current _ctx object
 *   saveDispatchSchedules() — persists schedules to disk
 *   scheduleDispatchFire(schedule) — arm timer/idle/on-ready trigger
 *   emitDispatchReadyEvent(agentId, sessionId) — match on-ready schedules
 *   getProjectAdapter(agentId) — returns project adapter or null
 */
const _shared = {};

export function initDispatchEngine(deps) {
  Object.assign(_shared, deps);
}

// ── Fire logic ────────────────────────────────────────────────────

async function fireSingleTarget(s, target) {
  const _ctx = _shared.getCtx();
  const { getProjectAdapter, saveDispatchSchedules } = _shared;
  const reject = error => {
    if (s.status !== 'fired' || s.cancelRequested) return;
    (s.admittedInputs ??= []).push({ error });
    saveDispatchSchedules();
  };

  const agentId = target.agentId || s.targetAgentId;
  let sessionId = target.sessionId || s.targetSessionId;
  const sessionType = target.newSessionType || s.newSessionType || 'main';

  // ── Resolve __latest__ session ──
  if (sessionId === '__latest__') {
    try {
      const sessionsResult = await _ctx.listPrebuiltSessions(agentId);
      // 目录外围不收编项目会话（ticket 044）：__latest__ 只在目录会话集合
      // 内解析，项目会话（非空 projectId）不顶替目录 latest——调度没有
      // 项目入口，选中 A/B 会把项目会话当目录会话派发。
      const allSessions = (sessionsResult?.sessions || [])
        .filter((ss) => !cleanSessionText(ss?.projectId));
      // Further filter by project if specified
      const projId = s.projectId;
      const byProject = projId
        ? allSessions.filter(ss => {
            const adapter = getProjectAdapter(agentId);
            return adapter ? adapter.extractProjectId(ss) === projId : true;
          })
        : allSessions;
      const latest = byProject[0]; // already sorted by updatedAt desc
      if (latest) {
        sessionId = latest.id;
        console.log(`[Dispatch] __latest__ resolved to ${sessionId} for ${agentId}`);
      } else {
        console.warn(`[Dispatch] __latest__ found no sessions for ${agentId}, skipping`);
        return reject('No matching session for latest target');
      }
    } catch (err) {
      console.error(`[Dispatch] __latest__ resolution failed for ${agentId}:`, err.message);
      return reject(err.message);
    }
  }

  // ── onlyActiveSessions check ──
  if (s.onlyActiveSessions && sessionId) {
    const runtime = getAgentRuntime(agentId, sessionId);
    if (!isManagedRuntimeRunning(runtime)) {
      console.log(`[Dispatch] onlyActiveSessions: session ${sessionId} not running, skipping`);
      return reject('Target session is not active');
    }
  }

  const isNewSession = !sessionId;

  try {
    if (isNewSession) {
      const agent = await _ctx.requirePrebuiltAgentForRuntime(agentId);
      let createOpts = { sessionType };
      const adapter = getProjectAdapter(agentId);
      const projectId = target.projectId || s.projectId;
      // A scheduled create must not inherit the browser's legacy landing directory.
      if (agentId === 'programming-helper' && !String(projectId || '').startsWith('dir:')) {
        return reject('编程小助手的新建对话调度必须指定目标目录');
      }

      if (adapter) {
        let projectConfig = null;
        if (projectId) {
          // resolveProjectConfig 还原真实大小写目录（id 是小写比较键，不能反推）；
          // 旧式测试/自定义适配器仅实现 getProjectConfig 时保持原行为。
          projectConfig = typeof adapter.resolveProjectConfig === 'function'
            ? await adapter.resolveProjectConfig(projectId)
            : adapter.getProjectConfig(projectId);
          console.log(`[Dispatch] using specified project ${projectId} for ${agentId}`);
        } else {
          const currentProject = await adapter.getCurrentProject();
          if (currentProject) {
            projectConfig = currentProject.config;
            console.log(`[Dispatch] using current project ${currentProject.id} for ${agentId}`);
          }
        }
        if (projectConfig && Object.keys(projectConfig).length > 0) {
          createOpts = { ...createOpts, ...projectConfig };
        }
      } else {
        console.log(`[Dispatch] no project adapter for ${agentId}, using workspace state`);
        try {
          const workspaceState = await _ctx.readWorkspaceState(agentId);
          if (workspaceState?.openDirectory) {
            createOpts.openDirectory = workspaceState.openDirectory;
          }
        } catch (err) {
          console.error(`[Dispatch] failed to read workspace state for ${agentId}:`, err.message);
        }
      }

      const session = await _ctx.createPrebuiltSession(agentId, createOpts);
      sessionId = session.id;
      if (s.cancelRequested || s.admissionsComplete || ['cancelled', 'failed', 'uncertain'].includes(s.status)) return;
      if (!s.targets) { s.targetSessionId = sessionId; saveDispatchSchedules(); }
      await _ctx.startManagedAgent(agent, sessionId);
      const connected = await _ctx.waitForManagedRuntimeReady(agent.id, 15000, sessionId);
      console.log(`[Dispatch] auto-started ${agentId} session=${sessionId} type=${sessionType} connected=${connected}`);
    } else {
      const runtime = getAgentRuntime(agentId, sessionId);
      if (!isManagedRuntimeRunning(runtime)) {
        const agent = await _ctx.requirePrebuiltAgentForRuntime(agentId);
        await _ctx.activatePrebuiltSession(agentId, sessionId);
        await _ctx.startManagedAgent(agent, sessionId);
        const connected = await _ctx.waitForManagedRuntimeReady(agent.id, 15000, sessionId);
        console.log(`[Dispatch] auto-started ${agentId} session=${sessionId} connected=${connected}`);
      }
    }
  } catch (err) {
    console.error(`[Dispatch] failed to start runtime for ${agentId}/${sessionId}:`, err.message);
    return reject(err instanceof Error ? err.message : String(err));
  }

  // A cancellation or deadline may have closed admission while the target started.
  if (s.cancelRequested || s.admissionsComplete || ['cancelled', 'failed', 'uncertain'].includes(s.status)) return;
  if (s.status === 'fired' && s.deliveryVersion && dispatchDeadlinePassed(s)) {
    return reject('Dispatch deadline passed before the target was ready');
  }
  const runtimeKey = getManagedRuntimeKey(agentId, sessionId);
  const binding = _ctx.getScheduledInputBinding(agentId, sessionId);
  if (!binding) return reject('Schedule target has no managed input binding');

  // 回写解析后的真实目标到 schedule（兼容旧记录，无需回写时跳过）
  if (!s.targets) {
    s.resolvedTargetSessionId = sessionId;
    s.resolvedRuntimeKey = runtimeKey;
  }
  s.awaitingResponseSince ??= Date.now();
  const envelope = createCallEnvelope({
    runtimeKey, agentId, sessionId, source: EnvelopeSource.DISPATCH, sourceRef: s.id, text: s.message,
  });
  // Persist the delivery identity before the mailbox can grant execution.
  // The envelope remains an observation record, not execution authority.
  const sourceRef = `dispatch-${randomUUID()}`;
  const item = { agentId, binding, inputId: sourceInputId(EnvelopeSource.DISPATCH, sourceRef), envelopeId: envelope.id, runtimeKey };
  (s.admittedInputs ??= []).push(item);
  s.envelopeId = envelope.id;
  saveDispatchSchedules();
  enqueueRuntimeEnvelope(envelope);
  refreshRuntimeExecutionState(runtimeKey);
  try {
    _ctx.submitScheduledInput(binding, {
      text: s.message, kind: 'reminder', source: EnvelopeSource.DISPATCH, sourceRef,
    });
  } catch (error) {
    // A missing receipt is not a rejection. Reconciliation always reads the ledger first.
    item.error = String(error?.message || error);
    saveDispatchSchedules();
  }
  console.log(`[Dispatch] fired → ${agentId}::${sessionId} (envelope=${envelope.id})`);
}

async function fireDispatchNow(schedule) {
  const { dispatchSchedules, reconcileScheduledInputs } = _shared;
  const _ctx = _shared.getCtx();
  const { emitDispatchReadyEvent, saveDispatchSchedules } = _shared;

  const s = dispatchSchedules.get(schedule.id);
  if (!s || s.status !== 'pending') return;

  // ── start_agent action: just start the runtime, no message/envelope/watchdog ──
  const actionType = s.action?.type || 'send_message';
  const isOnBoot = s.trigger?.type === 'on-boot';

  if (actionType === 'start_agent') {
    const targetList = Array.isArray(s.targets) && s.targets.length > 0
      ? s.targets
      : [{ agentId: s.targetAgentId, sessionId: s.targetSessionId }];

    for (const target of targetList) {
      const agentId = target.agentId || s.targetAgentId;
      let sessionId = target.sessionId || s.targetSessionId;
      try {
        const agent = await _ctx.requirePrebuiltAgentForRuntime(agentId);
        // Skip qqbot auto-start when no operator line holds a carrier.
        // 判定与 start_agent / restart_agent 同源（im-config 单一入口）。
        if (blocksPortalRuntimeStart(agentId, await _ctx.readProjectIMWorkspaceConfig())) {
          console.log(`[Dispatch] start_agent skipped for ${agentId}: 无接线员线路（未选渠道）`);
          continue;
        }
        // Resolve __latest__ to the actual latest session from the session index
        if (!sessionId || sessionId === '__latest__') {
          const idx = await readSessionIndex(agentId);
          if (idx.activeSessionId) {
            sessionId = idx.activeSessionId;
          } else if (idx.sessions.length > 0) {
            sessionId = idx.sessions[idx.sessions.length - 1].id;
          }
        }
        if (sessionId) {
          await _ctx.activatePrebuiltSession(agentId, sessionId);
        }
        await _ctx.startManagedAgent(agent, sessionId || undefined);
        const connected = await _ctx.waitForManagedRuntimeReady(agent.id, 15000, sessionId || undefined);
        console.log(`[Dispatch] start_agent: ${agentId} session=${sessionId || '(auto)'} connected=${!!connected}`);
        if (isOnBoot) {
          emitDispatchReadyEvent(agent.id, sessionId);
        }
      } catch (err) {
        console.error(`[Dispatch] start_agent failed for ${agentId}:`, err.message);
      }
    }

    // on-boot stays pending (persistent); other triggers mark completed
    if (!isOnBoot) {
      s.status = 'completed';
      s.completedAt = new Date().toISOString();
      saveDispatchSchedules();
    }
    return;
  }

  // ── send_message action ──
  s.status = 'fired';
  s.deliveryVersion = 1;
  s.admissionsComplete = false;
  s.admittedInputs = [];
  delete s.envelopeId;
  delete s.lastError;
  s.firedAt = new Date().toISOString();
  s.awaitingResponseSince = Date.now();
  saveDispatchSchedules();

  const targets = s.targets?.length ? s.targets : [{ agentId: s.targetAgentId, sessionId: s.targetSessionId }];
  await Promise.all(targets.map(target => fireSingleTarget(s, target)));
  if (s.status === 'fired' && !s.admissionsComplete) {
    s.admissionsComplete = true;
    saveDispatchSchedules();
    reconcileScheduledInputs();
  }
}

// ── Boot recovery ─────────────────────────────────────────────────

/**
 * 统一启动恢复 sweep：对所有 schedule 按状态和触发类型做恢复处理。
 * 覆盖场景：pending timer（未来/过期）、pending on-idle、pending on-ready、
 * fired（刚触发/已超时）。
 */
function restoreDispatchSchedulesOnBoot() {
  const { dispatchSchedules, scheduleDispatchFire, emitDispatchReadyEvent, prepareScheduledInputsOnBoot, recoverScheduledInputs } = _shared;
  prepareScheduledInputsOnBoot();
  const fires = [recoverScheduledInputs()];

  for (const s of dispatchSchedules.values()) {
    const triggerType = s.trigger?.type || 'timer';
    if (s.status !== 'pending') continue;

    if (triggerType === 'timer') {
      const fireAt = new Date(s.fireAt).getTime();
      if (fireAt > Date.now()) scheduleDispatchFire(s);
      else fires.push(fireDispatchNow(s)); // Missed timers still fire on boot.
    } else if (triggerType === 'on-idle') {
      scheduleDispatchFire(s);
    }
  }

  // 对 on-ready schedule 做即时匹配：如果目标 runtime 已经在运行，立即触发
  for (const s of dispatchSchedules.values()) {
    if (s.status !== 'pending' || s.trigger?.type !== 'on-ready') continue;
    const agentId = s.targetAgentId;
    // 检查该 agent 是否有活跃 runtime
    const runtimes = listAgentRuntimes(agentId);
    for (const rt of runtimes) {
      if (isManagedRuntimeRunning(rt)) {
        const sessionId = rt.sessionId || null;
        // 检查是否匹配 targetSessionId
        if (s.targetSessionId && s.targetSessionId !== '__latest__' && s.targetSessionId !== sessionId) continue;
        // runtime 正在运行，触发 ready 事件
        fires.push(emitDispatchReadyEvent(agentId, sessionId));
        break;
      }
    }
  }

  return Promise.all(fires);
}

async function fireBootSchedules() {
  const { dispatchSchedules } = _shared;

  for (const s of dispatchSchedules.values()) {
    if (s.status !== 'pending' || s.trigger?.type !== 'on-boot') continue;
    console.log(`[Dispatch] on-boot: ${s.action?.type || 'send_message'} → ${s.targetAgentId}`);
    await fireDispatchNow(s);
  }
}

// ── Exports ───────────────────────────────────────────────────────

export {
  fireSingleTarget,
  fireDispatchNow,
  restoreDispatchSchedulesOnBoot,
  fireBootSchedules,
};
