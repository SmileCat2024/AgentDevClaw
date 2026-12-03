/**
 * Tests for the dispatch engine (fire logic + boot recovery).
 *
 * These functions currently live in server/routes/dispatch.js and will be
 * extracted to server/routes/dispatch-engine.js.
 *
 * Focus areas:
 * 1. fireSingleTarget — new session creation, existing session restart, __latest__ resolution, onlyActiveSessions guard
 * 2. fireDispatchNow — send_message admission, status transitions, start_agent path
 * 3. restoreDispatchSchedulesOnBoot — durable input recovery and trigger restoration
 * 4. fireBootSchedules — on-boot fire, skip non-on-boot, skip completed
 *
 * Uses node:test format per project convention.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createManualStopService } from '../server/manual-stop-service.js';
import { tmpdir } from 'os';

import {
  fireSingleTarget,
  fireDispatchNow,
  restoreDispatchSchedulesOnBoot,
  fireBootSchedules,
} from '../server/routes/dispatch-engine.js';

import {
  resetDispatchState,
  setSchedulesPath,
  setDispatchCtx,
  getDispatchState,
  loadDispatchSchedules,
  reconcileScheduledInputs,
  saveDispatchSchedules,
  registerProjectAdapter,
} from '../server/routes/dispatch.js';

import { resetAllInboxes } from '../server/runtime-call-envelope.js';

// ── Test helpers (mirrors dispatch-routes.test.js helpers) ─────────

/**
 * ADR-0042：门户渠道 = 接线员线路的 carrier（selectedChannel 已退役，归一后
 * 该字段恒不存在）。测试桩按新形状构造：接线员线路 = boundTarget 指向
 * operatorThreadId 的线路，其 carrier 即门户 gateway 渠道。
 */
function imConfigWithOperatorCarrier(carrier) {
  return {
    operatorThreadId: carrier ? 'wt-operator' : '',
    lines: [{
      id: 'line1',
      label: '通道 1',
      carrier: carrier || '',
      boundTarget: carrier ? { agentId: 'qqbot', threadId: 'wt-operator' } : null,
    }],
  };
}

function makeMockCtx(overrides = {}) {
  const calls = {};
  const ctx = {
    readWorkspaceState: async (agentId) => {
      calls.readWorkspaceState = calls.readWorkspaceState || [];
      calls.readWorkspaceState.push(agentId);
      return overrides.readWorkspaceState?.(agentId) ?? { openDirectory: null };
    },
    writeWorkspaceState: async () => {},
    readProjectIMWorkspaceConfig: async () => {
      calls.readProjectIMWorkspaceConfig = (calls.readProjectIMWorkspaceConfig || 0) + 1;
      return overrides.readProjectIMWorkspaceConfig?.() ?? imConfigWithOperatorCarrier(null);
    },
    listPrebuiltSessions: async (agentId) => {
      calls.listPrebuiltSessions = calls.listPrebuiltSessions || [];
      calls.listPrebuiltSessions.push(agentId);
      return overrides.listPrebuiltSessions?.(agentId) ?? { sessions: [] };
    },
    requirePrebuiltAgentForRuntime: async (agentId) => {
      calls.requirePrebuiltAgentForRuntime = calls.requirePrebuiltAgentForRuntime || [];
      calls.requirePrebuiltAgentForRuntime.push(agentId);
      return { id: agentId };
    },
    createPrebuiltSession: async (agentId, opts) => {
      calls.createPrebuiltSession = calls.createPrebuiltSession || [];
      calls.createPrebuiltSession.push({ agentId, opts });
      return { id: 'new-sess-1', sessionType: opts?.sessionType || 'main' };
    },
    startManagedAgent: async (agent, sessionId, opts) => {
      calls.startManagedAgent = calls.startManagedAgent || [];
      calls.startManagedAgent.push({ agent, sessionId, opts });
    },
    waitForManagedRuntimeReady: async () => true,
    getScheduledInputBinding: (agentId, sessionId) => ({ agentId, sessionId }),
    submitScheduledInput({ agentId, sessionId }, turn) {
      (calls.scheduledInputs ??= []).push({ agentId, sessionId, turn });
    },
    readScheduledInput: () => ({ status: 'pending' }),
    activatePrebuiltSession: async (agentId, sessionId) => {
      calls.activatePrebuiltSession = calls.activatePrebuiltSession || [];
      calls.activatePrebuiltSession.push({ agentId, sessionId });
    },
  };
  ctx._calls = calls;
  return ctx;
}

function makePendingSchedule(overrides = {}) {
  return {
    id: `sched-engine-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    fireAt: new Date(Date.now() + 60000).toISOString(),
    targetAgentId: 'test-agent',
    targetSessionId: null,
    newSessionType: null,
    projectId: null,
    trigger: null,
    action: null,
    targets: null,
    repeatInterval: null,
    loopMaxCount: null,
    loopEndTime: null,
    loopFiredCount: 0,
    onlyActiveSessions: false,
    message: 'test message',
    status: 'pending',
    createdAt: new Date().toISOString(),
    firedAt: null,
    result: null,
    ...overrides,
  };
}

let _tmpDir = null;

function engineSetup(extraCtxOverrides = {}) {
  resetDispatchState();
  resetAllInboxes();
  _tmpDir = mkdtempSync(join(tmpdir(), 'dispatch-engine-test-'));
  setSchedulesPath(join(_tmpDir, 'dispatch-schedules.json'));
  setDispatchCtx(makeMockCtx(extraCtxOverrides));
}

function engineTeardown() {
  resetDispatchState();
  resetAllInboxes();
  if (_tmpDir) {
    rmSync(_tmpDir, { recursive: true, force: true });
    _tmpDir = null;
  }
}

// ── fireSingleTarget ──────────────────────────────────────────────

describe('Dispatch engine — fireSingleTarget', () => {
  let ctx;

  beforeEach(() => {
    ctx = makeMockCtx();
    engineSetup();
    setDispatchCtx(ctx);
  });
  afterEach(() => engineTeardown());

  it('creates new session when sessionId is null and fires message', async () => {
    const s = makePendingSchedule({
      id: 'fst-engine-1',
      targetAgentId: 'ph',
      targetSessionId: null,
      message: 'create and fire',
    });

    s.status = 'fired';
    await fireSingleTarget(s, { agentId: 'ph', sessionId: null });

    assert.ok(ctx._calls.createPrebuiltSession, 'should call createPrebuiltSession');
    assert.equal(ctx._calls.createPrebuiltSession[0].agentId, 'ph');
    assert.ok(s.awaitingResponseSince, 'should set awaitingResponseSince');
    assert.ok(s.envelopeId, 'should create envelope');
    assert.deepEqual(ctx._calls.scheduledInputs.map(({ agentId, sessionId, turn }) => [agentId, sessionId, turn.text]),
      [['ph', 'new-sess-1', 'create and fire']]);
  });

  it('starts runtime when session exists but is not running', async () => {
    const s = makePendingSchedule({
      id: 'fst-engine-2',
      targetAgentId: 'ph',
      targetSessionId: 'existing-sess',
      message: 'restart me',
    });

    await fireSingleTarget(s, { agentId: 'ph', sessionId: 'existing-sess' });

    assert.ok(ctx._calls.requirePrebuiltAgentForRuntime?.includes('ph'));
    assert.ok(ctx._calls.activatePrebuiltSession?.some(c => c.sessionId === 'existing-sess'));
    assert.ok(ctx._calls.startManagedAgent, 'should call startManagedAgent');
  });

  it('skips when onlyActiveSessions and runtime is not active', async () => {
    const s = makePendingSchedule({
      id: 'fst-engine-3',
      targetAgentId: 'ph',
      targetSessionId: 'dead-sess',
      onlyActiveSessions: true,
      message: 'should be skipped',
    });

    await fireSingleTarget(s, { agentId: 'ph', sessionId: 'dead-sess' });

    assert.ok(!ctx._calls.createPrebuiltSession, 'should NOT create session');
    assert.ok(!s.envelopeId, 'should NOT create envelope');
    assert.ok(!s.awaitingResponseSince, 'should NOT set awaitingResponseSince');
  });

  it('resolves __latest__ to the most recent session', async () => {
    ctx = makeMockCtx({
      listPrebuiltSessions: async () => ({
        sessions: [
          { id: 'latest-sess', updatedAt: '2024-12-01' },
          { id: 'older-sess', updatedAt: '2024-01-01' },
        ],
      }),
    });
    setDispatchCtx(ctx);

    const s = makePendingSchedule({
      id: 'fst-engine-4',
      targetAgentId: 'ph',
      targetSessionId: '__latest__',
      message: 'go latest',
    });

    await fireSingleTarget(s, { agentId: 'ph', sessionId: '__latest__' });

    // listPrebuiltSessions should have been called
    assert.ok(ctx._calls.listPrebuiltSessions?.includes('ph'));
    // envelope should be created with resolved session
    assert.ok(s.envelopeId);
  });

  it('skips __latest__ when no sessions exist', async () => {
    ctx = makeMockCtx({
      listPrebuiltSessions: async () => ({ sessions: [] }),
    });
    setDispatchCtx(ctx);

    const s = makePendingSchedule({
      id: 'fst-engine-5',
      targetAgentId: 'ph',
      targetSessionId: '__latest__',
      message: 'no sessions',
    });

    await fireSingleTarget(s, { agentId: 'ph', sessionId: '__latest__' });

    assert.ok(!s.envelopeId, 'should NOT create envelope');
    assert.ok(!s.awaitingResponseSince, 'should NOT set awaitingResponseSince');
  });

  it('writes back resolved target to schedule when no targets array', async () => {
    const s = makePendingSchedule({
      id: 'fst-engine-6',
      targetAgentId: 'ph',
      targetSessionId: 'sess-writeback',
      message: 'writeback test',
    });

    await fireSingleTarget(s, { agentId: 'ph', sessionId: 'sess-writeback' });

    assert.equal(s.resolvedTargetSessionId, 'sess-writeback');
    assert.ok(s.resolvedRuntimeKey);
  });
});

// ── fireDispatchNow ───────────────────────────────────────────────

describe('Dispatch engine — fireDispatchNow', () => {
  let ctx;

  beforeEach(() => {
    ctx = makeMockCtx();
    engineSetup();
    setDispatchCtx(ctx);
  });
  afterEach(() => engineTeardown());

  it('skips non-pending schedule', async () => {
    const s = makePendingSchedule({
      id: 'fdn-engine-1',
      status: 'completed',
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireDispatchNow(s);
    assert.equal(s.status, 'completed');
  });

  it('send_message remains fired while the host mailbox reports pending', async () => {
    const s = makePendingSchedule({
      id: 'fdn-engine-2',
      targetAgentId: 'ph',
      targetSessionId: 'sess-1',
      message: 'fire me',
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireDispatchNow(s);

    assert.equal(s.status, 'fired');
    assert.ok(s.firedAt);
    assert.ok(s.awaitingResponseSince);
    assert.deepEqual(ctx._calls.scheduledInputs.map(({ sessionId, turn }) => [sessionId, turn.text]), [['sess-1', 'fire me']]);
  });

  it('start_agent: calls requirePrebuiltAgentForRuntime and marks completed for non-boot', async () => {
    ctx = makeMockCtx({
      readProjectIMWorkspaceConfig: async () => imConfigWithOperatorCarrier('qq'),
    });
    setDispatchCtx(ctx);

    const s = makePendingSchedule({
      id: 'fdn-engine-3',
      targetAgentId: 'ph',
      targetSessionId: 'sess-start',
      trigger: { type: 'timer' },
      action: { type: 'start_agent' },
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireDispatchNow(s);

    assert.ok(ctx._calls.requirePrebuiltAgentForRuntime?.includes('ph'));
    assert.ok(ctx._calls.startManagedAgent?.some(c => c.agent?.id === 'ph'));
    assert.equal(s.status, 'completed');
  });

  it('start_agent with on-boot trigger stays pending', async () => {
    ctx = makeMockCtx({
      readProjectIMWorkspaceConfig: async () => imConfigWithOperatorCarrier('qq'),
    });
    setDispatchCtx(ctx);

    const s = makePendingSchedule({
      id: 'fdn-engine-4',
      targetAgentId: 'ph',
      trigger: { type: 'on-boot' },
      action: { type: 'start_agent' },
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireDispatchNow(s);
    assert.equal(s.status, 'pending');
  });

  it('start_agent for qqbot skips when no IM channel selected', async () => {
    ctx = makeMockCtx({
      readProjectIMWorkspaceConfig: async () => imConfigWithOperatorCarrier(null),
    });
    setDispatchCtx(ctx);

    const s = makePendingSchedule({
      id: 'fdn-engine-5',
      targetAgentId: 'qqbot',
      trigger: { type: 'timer' },
      action: { type: 'start_agent' },
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireDispatchNow(s);

    assert.ok(!ctx._calls.startManagedAgent, 'should NOT start agent');
    assert.equal(s.status, 'completed');
  });

  it('send_message with multi-target fires all targets', async () => {
    const s = makePendingSchedule({
      id: 'fdn-engine-6',
      message: 'multi fire',
      targets: [
        { agentId: 'agent-a', sessionId: 'sess-a' },
        { agentId: 'agent-b', sessionId: 'sess-b' },
      ],
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireDispatchNow(s);

    assert.equal(s.status, 'fired');
    assert.ok(ctx._calls.requirePrebuiltAgentForRuntime?.includes('agent-a'));
    assert.ok(ctx._calls.requirePrebuiltAgentForRuntime?.includes('agent-b'));
  });
});

// ── restoreDispatchSchedulesOnBoot ────────────────────────────────

describe('Dispatch engine — restoreDispatchSchedulesOnBoot', () => {
  beforeEach(() => engineSetup());
  afterEach(() => engineTeardown());

  it('marks expired legacy schedules without receipts as unconfirmed', () => {
    const s = makePendingSchedule({
      id: 'restore-engine-1',
      status: 'fired',
      firedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      awaitingResponseSince: Date.now() - 10 * 60 * 1000,
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    restoreDispatchSchedulesOnBoot();

    assert.equal(s.status, 'uncertain');
    assert.ok(s.result);
    assert.ok(s.completedAt);
  });

  it('settles a recently fired legacy schedule without a receipt without waiting for a retired callback', () => {
    const s = makePendingSchedule({
      id: 'restore-engine-2',
      status: 'fired',
      firedAt: new Date().toISOString(),
      awaitingResponseSince: Date.now(),
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    restoreDispatchSchedulesOnBoot();

    assert.equal(s.status, 'uncertain');
  });

  it('restores future timer schedules', () => {
    const s = makePendingSchedule({
      id: 'restore-engine-3',
      trigger: { type: 'timer' },
      fireAt: new Date(Date.now() + 3600000).toISOString(),
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    restoreDispatchSchedulesOnBoot();

    assert.ok(getDispatchState().dispatchTimers.has('restore-engine-3'));
  });

  it('fires expired timer schedules immediately', async () => {
    const s = makePendingSchedule({
      id: 'restore-engine-4',
      trigger: { type: 'timer' },
      fireAt: new Date(Date.now() - 60000).toISOString(),
      targetAgentId: 'ph',
      targetSessionId: 'sess-1',
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    restoreDispatchSchedulesOnBoot();
    // fireDispatchNow is async — let it settle before teardown deletes temp dir
    await new Promise(r => setTimeout(r, 50));

    assert.notEqual(s.status, 'pending');
  });

  it('counts on-boot schedules without firing them', () => {
    const s = makePendingSchedule({
      id: 'restore-engine-5',
      trigger: { type: 'on-boot' },
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    restoreDispatchSchedulesOnBoot();

    assert.equal(s.status, 'pending');
  });

  it('handles empty schedule set without error', () => {
    // should not throw
    restoreDispatchSchedulesOnBoot();
    assert.ok(true);
  });

  it('does not treat an envelope without an input receipt as execution evidence', () => {
    const s = makePendingSchedule({
      id: 'restore-engine-6',
      status: 'fired',
      firedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      awaitingResponseSince: Date.now() - 20 * 60 * 1000,
      envelopeId: 'env-test-1',
      resolvedRuntimeKey: 'ph::sess-1',
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    restoreDispatchSchedulesOnBoot();

    assert.equal(s.status, 'uncertain');
    assert.ok(s.lastError);
  });
});

describe('Dispatch restart with the persistent host mailbox', () => {
  beforeEach(() => engineSetup());
  // Close SQLite before deleting its directory (Windows locks the open DB).
  let host;
  afterEach(() => { host?.close(); host = null; engineTeardown(); });

  function restartFixture({ rejectBeforeAdmission = false, seedLegacy = false, ...overrides } = {}) {
    const path = join(_tmpDir, 'dispatch-schedules.json');
    host = createManualStopService(_tmpDir);
    const runtime = { agentId: 'ph', selectedSessionId: 'sess-1', viewerAgentId: 'viewer-1' };
    const old = host.bind(runtime, 'original');
    const box = binding => host.mailbox(binding.viewerId, { runtimeInstanceId: binding.runtimeInstanceId, workSessionId: binding.sessionId });
    let inputId;
    let beforeReceipt;
    const ctx = makeMockCtx();
    Object.assign(ctx, {
      getScheduledInputBinding: () => old,
      submitScheduledInput(binding, turn) {
        beforeReceipt = readFileSync(path, 'utf8');
        if (rejectBeforeAdmission) throw new Error('mailbox did not accept input');
        ({ id: inputId } = box(binding).submit(turn));
        if (seedLegacy) {
          // Recreate an old payload whose generated envelope reference never
          // made it back to the dispatch file.
          ctx.legacyInputId = box(binding).submit({ ...turn, sourceRef: 'env-12345678-abcd-1234-abcd-123456789abc' }).id;
          ctx.linkedLegacyInputId = box(binding).submit({ ...turn, sourceRef: 'env-12345678-abcd-1234-abcd-123456789def' }).id;
          ctx.normalInputId = box(binding).submit({ text: 'not a scheduled input' }).id;
        }
      },
      readScheduledInput: (...args) => host.inputResult(...args),
      cancelScheduledInput: (...args) => host.cancelPendingInput(...args),
      cancelUnlinkedLegacyDispatchInputs: receipts => host.cancelUnlinkedLegacyDispatchInputs(receipts),
    });
    setDispatchCtx(ctx);
    const s = makePendingSchedule({ id: 'restart', targetAgentId: 'ph', targetSessionId: 'sess-1', ...overrides });
    getDispatchState().dispatchSchedules.set(s.id, s);
    return {
      s, ctx,
      async restart({ loseReceipt, expired, beforeRestart }) {
        const data = JSON.parse(loseReceipt ? beforeReceipt : readFileSync(path, 'utf8'));
        if (expired) {
          data.schedules[0].firedAt = new Date(Date.now() - 600_000).toISOString();
          data.schedules[0].awaitingResponseSince = Date.now() - 600_000;
        }
        beforeRestart?.(data.schedules[0], old);
        writeFileSync(path, JSON.stringify(data));
        resetDispatchState();
        host.close();
        host = createManualStopService(_tmpDir);
        loadDispatchSchedules();
        await restoreDispatchSchedulesOnBoot();
        reconcileScheduledInputs();
        return getDispatchState().dispatchSchedules.get(s.id);
      },
      outcome: (id = inputId) => host.inputResult(old, id),
      consume({ replacement = false, finish = false } = {}) {
        const binding = replacement ? host.bind(runtime, 'replacement') : old;
        const { runtimeInstanceId } = binding;
        const turnId = replacement ? 'new-turn' : 'old-turn';
        const mailbox = box(binding);
        const claimed = mailbox.claim({ runtimeInstanceId, turnId, idle: true });
        if (!claimed) return null;
        assert.equal(host.execution({ ...binding, action: 'permit', turnId, segment: 1 }), 'permitted');
        assert.equal(mailbox.confirm(claimed.inputLease), true);
        if (finish) host.execution({ ...binding, action: 'finish', turnId, outcome: { status: 'completed', response: 'observed reply' } });
        return claimed.id;
      },
      inputId: () => inputId,
    };
  }

  it('does not leave an executable message after an expired dispatch loses its receipt', async () => {
    const f = restartFixture();
    await fireDispatchNow(f.s);
    assert.equal(f.outcome().status, 'pending');
    const s = await f.restart({ loseReceipt: true, expired: true });
    assert.equal(f.consume({ replacement: true }), null, `message still executable after scheduler reports ${s.status}`);
    assert.equal(f.outcome().status, 'cancelled');
    assert.equal(s.status, 'cancelled');
  });

  it('settles an expired pending delivery instead of leaving an offline target in fired', async () => {
    const f = restartFixture();
    await fireDispatchNow(f.s);
    assert.equal(f.outcome().status, 'pending');
    const s = await f.restart({ expired: true });
    assert.equal(s.status, 'cancelled');
    assert.equal(f.outcome().status, 'cancelled');
    assert.equal(f.consume({ replacement: true }), null);
  });

  it('wakes only the resolved session and settles from the original input after a lost receipt', async () => {
    const f = restartFixture({ targetSessionId: '__latest__' });
    f.ctx.listPrebuiltSessions = async () => ({ sessions: [{ id: 'sess-1' }] });
    await fireDispatchNow(f.s);
    f.ctx._calls.startManagedAgent.length = 0;
    f.ctx.listPrebuiltSessions = async () => ({ sessions: [{ id: 'not-the-original' }] });
    const s = await f.restart({ loseReceipt: true });
    assert.equal(s.status, 'fired');
    assert.deepEqual(f.ctx._calls.startManagedAgent.map(x => x.sessionId), ['sess-1']);
    assert.equal(f.consume({ replacement: true, finish: true }), f.inputId());
    reconcileScheduledInputs();
    assert.equal(s.status, 'completed');
    assert.equal(s.result, 'observed reply');
    assert.equal(f.consume({ replacement: true }), null);
  });

  it('does not wake an active-only delivery on restart', async () => {
    const f = restartFixture();
    await fireDispatchNow(f.s);
    f.ctx._calls.startManagedAgent.length = 0;
    f.s.onlyActiveSessions = true;
    saveDispatchSchedules();
    assert.equal((await f.restart({})).status, 'fired');
    assert.deepEqual(f.ctx._calls.startManagedAgent, []);
    assert.equal(f.outcome().status, 'pending');
  });

  it('does not replay an input the mailbox never admitted', async () => {
    const f = restartFixture({ rejectBeforeAdmission: true });
    await fireDispatchNow(f.s);
    const s = await f.restart({ loseReceipt: true });
    assert.equal(s.status, 'failed');
    assert.match(s.result, /not admitted/);
    assert.equal(f.consume({ replacement: true }), null);
  });

  it('does not time out a live consuming turn or replay it after an unknown outcome', async () => {
    const f = restartFixture({ repeatInterval: 60 });
    await fireDispatchNow(f.s);
    assert.equal(f.consume(), f.inputId());
    f.s.awaitingResponseSince = Date.now() - 600_000;
    reconcileScheduledInputs();
    assert.equal(f.s.status, 'fired');
    assert.equal(f.outcome().status, 'running');
    const s = await f.restart({ expired: true });
    assert.equal(s.status, 'uncertain');
    assert.equal(s.loopFiredCount, 0);
    assert.equal(f.consume({ replacement: true }), null);
  });

  it('settles a partially dispatched batch only after its admitted target reaches an outcome', async () => {
    const f = restartFixture({ targets: [{ agentId: 'ph', sessionId: 'sess-1' }, { agentId: 'offline', sessionId: 'sess-2' }] });
    const lookup = f.ctx.getScheduledInputBinding;
    f.ctx.getScheduledInputBinding = agentId => agentId === 'ph' ? lookup() : null;
    await fireDispatchNow(f.s);
    assert.equal(f.outcome().status, 'pending');
    const s = await f.restart({ loseReceipt: true });
    assert.equal(s.status, 'fired', 'an unprepared target must not hide the pending delivery');
    assert.equal(f.consume({ replacement: true, finish: true }), f.inputId());
    reconcileScheduledInputs();
    assert.equal(s.status, 'failed');
    assert.match(s.result, /observed reply/);
    assert.equal(f.consume({ replacement: true }), null);
  });

  it('cancels orphaned legacy dispatch inputs without sweeping unrelated mailbox traffic', async () => {
    const f = restartFixture({ seedLegacy: true });
    await fireDispatchNow(f.s);
    await f.restart({ beforeRestart(record, binding) {
      record.admittedInputs.push({ binding, inputId: f.ctx.linkedLegacyInputId, runtimeKey: 'ph::sess-1' });
    } });
    assert.equal(f.outcome(f.ctx.legacyInputId).status, 'cancelled');
    assert.equal(f.outcome(f.ctx.linkedLegacyInputId).status, 'pending');
    assert.equal(f.outcome(f.ctx.normalInputId).status, 'pending');
    assert.equal(f.outcome().status, 'pending');
  });
});

// ── fireBootSchedules ─────────────────────────────────────────────

describe('Dispatch engine — fireBootSchedules', () => {
  let ctx;

  beforeEach(() => {
    ctx = makeMockCtx();
    engineSetup();
    setDispatchCtx(ctx);
  });
  afterEach(() => engineTeardown());

  it('fires pending on-boot schedules', async () => {
    const s = makePendingSchedule({
      id: 'boot-engine-1',
      targetAgentId: 'ph',
      targetSessionId: 'sess-1',
      trigger: { type: 'on-boot' },
      action: { type: 'start_agent' },
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireBootSchedules();

    // on-boot start_agent stays pending but triggers agent start
    assert.equal(s.status, 'pending');
    assert.ok(ctx._calls.startManagedAgent?.some(c => c.agent?.id === 'ph'));
  });

  it('does not fire non-on-boot schedules', async () => {
    const s = makePendingSchedule({
      id: 'boot-engine-2',
      trigger: { type: 'timer' },
      fireAt: new Date(Date.now() + 3600000).toISOString(),
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireBootSchedules();

    assert.equal(s.status, 'pending');
  });

  it('does not fire already-completed on-boot schedules', async () => {
    const s = makePendingSchedule({
      id: 'boot-engine-3',
      status: 'completed',
      trigger: { type: 'on-boot' },
    });
    getDispatchState().dispatchSchedules.set(s.id, s);

    await fireBootSchedules();

    assert.equal(s.status, 'completed');
  });

  it('handles empty schedule set', async () => {
    await fireBootSchedules();
    assert.ok(true);
  });
});
