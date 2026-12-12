import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { prepareThreadClassicSandbox, withThreadCaseEnv } from './p2-thread-case.js';

const agentId = 'programming-helper';
const dir = 'D:/work';
const project = 'prj_bbbbbbbb02';
const thread = { agentId, threadId: 'wt-new', sessionIds: ['new'], headSessionId: 'new', status: 'idle' };
const child = { id: 'rt', parent_id: agentId, source: 'child', runtime_session_id: 'rt', connected: true,
  active_workspace_session_id: 'new', open_directory: dir };
const ok = data => ({ ok: true, json: async () => data });
function runCase(fn, fetch = async () => ok({})) {
  const host = { id: agentId, kind: 'workspace', source: 'prebuilt', active_workspace_session_id: 'old',
    workspace_sessions: { revision: 1, activeSessionId: 'old', sessions: [{ id: 'old', openDirectory: dir, projectId: 'prj_aaaaaaaa01' }] } };
  return withThreadCaseEnv({ label: 'creation', fetch, endpoints: [/^\/protoclaw\/runtime_status/, /^\/protoclaw\/sidebar_diagnostics/],
    classic(sandbox) {
      prepareThreadClassicSandbox(sandbox, { getCurrentAgentRecord: () => host, getCurrentHostAgentRecord: () => host,
        focusedAgentId: agentId, currentRuntimeAgentId: '', allAgents: [host], renderAgentList() {}, renderCurrentMainView() {} });
      sandbox.run('window.ClawFW.workspaceAgents = {selectForNewSession: (host, action) => action, getWelcomeName: () => "Fixture"}');
    }, globals: { t: k => k, getCurrentAgentRecord: () => host },
  }, async ({ c }) => {
    const ops = await c.load('public/src/modules/sidebar-operations.js');
    const { collectRuntimeEntriesForPrebuilt: rows } = await c.load('public/src/modules/runtime-status.js');
    return fn({ c, ops, host, rows });
  });
}

const orders = fc.shuffledSubarray(['ack', 'threads', 'child'], { minLength: 3 });
test('every frame has one row per creation, even with concurrent sibling and early list echo', () =>
  runCase(({ ops, host, rows }) => {
    const other = ops.beginSidebarOperation({ type: 'create', kind: 'branch', agentId, phase: 'generating', projectDir: dir });
    try {
      fc.assert(fc.property(orders, fc.constantFrom('', project), fc.constantFrom('branch', 'create'), (events, projectId, kind) => {
        const operation = ops.beginSidebarOperation({ type: 'create', kind, agentId, phase: 'committing', projectDir: dir, projectId });
        const { operationId } = operation;
        const agents = [];
        host.sidebar_threads = [];
        try {
          for (const event of ['submit', ...events]) {
            if (event === 'ack') ops.updateSidebarOperation(operationId, { targetSessionId: 'new', phase: 'target-starting' });
            if (event === 'threads') host.sidebar_threads = [thread];
            if (event === 'child') agents.push({ ...child, project_id: projectId, creation_operation_id: operationId });
            const frame = rows(host, agents);
            const target = frame.filter(row => row.sidebarOperation?.operationId !== other.operationId);
            assert.equal(frame.length - target.length, 1, 'never consume another creation');
            assert.equal(target.length, 1, `${event}: ${target.map(row => row.source)}`);
            assert.equal(target[0].source, agents.length ? 'child' : 'operation-pending');
            assert.equal(target[0].projectKey || target[0].projectDir, projectId ? `prj:${projectId}` : dir);
          }
        } finally { ops.finishSidebarOperation(operationId); }
      }), { seed: 1212, numRuns: 60, examples: [[['ack', 'threads', 'child'], '', 'branch'], [['child', 'ack', 'threads'], project, 'create']] });
    } finally { ops.finishSidebarOperation(other.operationId); }
  }));

test('Viewer registration is not a successful restore; failure leaves one non-interactive row', () =>
  runCase(({ ops, host, rows }) => {
    const { operationId } = ops.beginSidebarOperation({ type: 'create', kind: 'branch', agentId, phase: 'generating', projectDir: dir });
    const echo = { ...child, creation_operation_id: operationId, creation_starting: true };
    try {
      for (const phase of ['generating', 'target-starting', 'degraded']) {
        if (phase !== 'generating') ops.updateSidebarOperation(operationId, { phase, targetSessionId: 'new' });
        const frame = rows(host, [echo]);
        assert.equal(frame.length, 1);
        assert.equal(frame[0].source, phase === 'degraded' ? 'operation-degraded' : 'operation-pending');
        assert.equal(frame[0].contextMenuEnabled, false);
      }
    } finally { ops.finishSidebarOperation(operationId); }
  }));

for (const leave of [false, true]) test(`direct create: sidebar handover, leave before receipt=${leave}`, async () => {
  const request = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const switches = [];
  const projectId = leave ? project : '';
  let probeId;
  await runCase(async ({ c, ops, host, rows }) => {
    await c.load('public/src/modules/workspace-actions.js');
    const store = await c.load('public/src/modules/agent-store-state.js');
    // No child in the list: handover must publish the readiness result itself.
    c.window.invoke = async type => type === 'get_connected_agents' ? [host] : {};
    c.window.switchAgent = async id => { switches.push(id); return { switched: true }; };
    const frame = (source, sessionId) => {
      const entries = rows(store.allAgents.find(agent => agent.id === agentId), store.allAgents);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].source, source);
      assert.equal(entries[0].sessionId, sessionId);
      assert.equal(entries[0].projectKey || entries[0].projectDir, projectId ? `prj:${projectId}` : dir);
    };
    const task = c.window.runWorkspaceAction({ type: 'create_session', openDirectory: dir, projectId }, null);
    const { operationId } = await request.promise;
    frame('operation-pending', '');
    if (leave) c.window.bumpNavigationGuard();
    receipt.resolve(ok({ session: { id: 'new', openDirectory: dir, projectId }, threadId: thread.threadId }));
    await task;
    frame('operation-pending', 'new');
    assert.equal(probeId, operationId);
    const token = ops.captureSidebarSnapshotToken();
    ready.resolve(ok({ ready: true, agent: { ...child, project_id: projectId } }));
    await new Promise(resolve => setImmediate(resolve));
    frame('child', 'new');
    assert.equal(ops.getSidebarOperation(operationId), null);
    assert.equal(ops.isSidebarSnapshotTokenCurrent(token), false);
  }, async (url, init) => {
    if (String(url) === '/protoclaw/prebuilt_sessions') { request.resolve(JSON.parse(init.body)); return receipt.promise; }
    if (String(url).includes('/runtime_status')) {
      probeId = new URL(url, 'http://localhost').searchParams.get('operationId');
      return ready.promise;
    }
    return ok({ agents: [], projects: [], threads: [] });
  });
  // withThreadCaseEnv drains requestSwitch's deferred callback before returning.
  assert.deepEqual(switches, leave ? [] : [child.id]);
});
