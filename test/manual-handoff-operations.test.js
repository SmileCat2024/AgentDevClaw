import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { setupSessionRoutes } from '../server/routes/session.js';
import { createThreadControl } from '../server/thread-control/thread-controller.js';
import { createThreadIntegration } from '../server/thread-control/thread-integration.js';
import { createThreadSuccessionService } from '../server/thread-control/thread-succession.js';
import { createRotationRegistry } from '../server/thread-control/rotation-registry.js';

const route = '/protoclaw/threads/:threadId/manual_handoffs/:operationId';
const agentId = 'programming-helper';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'claw-manual-handoff-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, 'manual-handoffs.sqlite');
  const rootDir = path.join(dir, 'threads');
  const control = createThreadControl({ rootDir });
  const thread = await control.core.start({ sessionRef: { agentId, sessionId: 's1' } });
  const body = { agentId, sessionId: 's1', reason: 'trim', policy: { strategy: 'trim-transcript' } };
  function mount({ transform, archive, publishThreadEvent = () => {} } = {}) {
    const registry = createRotationRegistry();
    const integration = createThreadIntegration({ control, rotationRegistry: registry, publishThreadEvent });
    const succession = createThreadSuccessionService({ threadControl: control, threadIntegration: integration, rotationRegistry: registry });
    const handlers = new Map();
    const register = method => (url, ...fns) => { if (url === route) handlers.set(method, fns.at(-1)); };
    setupSessionRoutes({ get: register('GET'), post: register('POST'), put() {}, delete() {} }, { json() {} }, {
      manualHandoffDirectory: dir, threadControl: control, threadIntegration: integration, threadSuccession: succession,
      stopManagedAgent: async () => {}, compactAndResumeCurrentSession: transform,
      archivePrebuiltSession: archive,
    });
    return (method, input = body, operationId = 'op-1') => new Promise((resolve, reject) => {
      handlers.get(method)({ params: { threadId: thread.threadId, operationId }, body: input }, {
        statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; },
        json(data) { resolve({ status: this.statusCode, ...data }); },
      }).catch(reject);
    });
  }
  return { mount, body, thread, control, file };
}

async function settled(call) {
  for (let i = 0; i < 1000; i++) {
    const result = await call('GET');
    if (!['accepted', 'reserved'].includes(result.operation?.state)) return result;
    await new Promise(setImmediate);
  }
  assert.fail('operation did not settle');
}

test('manual handoff acknowledges before generation and deduplicates concurrent and terminal retries', async t => {
  const { mount, body, thread, control } = await fixture(t);
  const generation = Promise.withResolvers();
  let runs = 0;
  const call = mount({ transform: () => { runs++; return generation.promise; } });
  try {
    const [first, duplicate] = await Promise.all([call('POST'), call('POST')]);
    assert.equal(first.status, 202);
    assert.equal(duplicate.operation.state, 'accepted');
    assert.equal(runs, 1);
    assert.equal((await control.core.getThread(thread.threadId)).status, 'rotating');
    assert.equal((await call('POST', { ...body, appendSummary: true })).code, 'handoff_operation_conflict');
    generation.resolve({ session: { id: 's2' }, agent: {} });
    const done = await settled(call);
    assert.equal(done.operation.state, 'committed');
    assert.equal(done.operation.result.session.id, 's2');
    assert.equal((await mount()('POST')).operation.state, 'committed');
    assert.equal((await control.core.getThread(thread.threadId)).headSessionId, 's2');
  } finally { generation.resolve({ session: { id: 's2' }, agent: {} }); await settled(call); }
});

test('runtime not ready is a durable failure and leaves the original head', async t => {
  const { mount, thread, control } = await fixture(t);
  const call = mount({ transform: async () => ({ session: { id: 's2' }, agent: null }) });
  assert.equal((await call('POST')).status, 202);
  const failure = await settled(call);
  assert.equal(failure.operation.state, 'failed');
  assert.equal(failure.operation.error.code, 'successor_not_ready');
  assert.equal((await mount()('GET')).operation.state, 'failed');
  const record = await control.core.getThread(thread.threadId);
  assert.equal(record.headSessionId, 's1');
  assert.equal(record.pendingSuccession, null);
});

test('journal write failure after admission releases the barrier without running the transformation', async t => {
  const { mount, file, thread, control } = await fixture(t);
  let rejectWrite = true;
  let runs = 0;
  const call = mount({ transform: async () => { runs++; return { session: { id: 's2' }, agent: {} }; },
    publishThreadEvent() {
      if (!rejectWrite) return;
      rejectWrite = false;
      const db = new DatabaseSync(file);
      try { db.exec(`CREATE TRIGGER fail_admission BEFORE UPDATE ON manual_handoffs
        WHEN json_extract(NEW.record, '$.state') = 'accepted'
        BEGIN SELECT RAISE(ABORT, 'injected journal write failure'); END`); }
      finally { db.close(); }
    } });
  const result = await call('POST');
  assert.equal(result.operation.state, 'failed');
  assert.equal(runs, 0);
  const record = await control.core.getThread(thread.threadId);
  assert.equal(record.headSessionId, 's1');
  assert.equal(record.pendingSuccession, null);
  assert.equal((await call('POST')).operation.state, 'failed');
});

test('a transformation returning the original Session fails and releases the barrier', async t => {
  const { mount, thread, control } = await fixture(t);
  const call = mount({ transform: async () => ({ session: { id: 's1' }, agent: {} }) });
  await call('POST');
  const result = await settled(call);
  assert.equal(result.operation.error.code, 'invalid_handoff_successor');
  const record = await control.core.getThread(thread.threadId);
  assert.equal(record.headSessionId, 's1');
  assert.equal(record.pendingSuccession, null);
});

test('fresh host recovers exact committed edge even if the terminal response was not written', async t => {
  const { mount, body, control, thread } = await fixture(t);
  const committed = Promise.withResolvers();
  const archive = Promise.withResolvers();
  const call = mount({ transform: async () => ({ session: { id: 's2' }, agent: {} }),
    archive: () => { committed.resolve(); return archive.promise; } });
  try {
    assert.equal((await call('POST', { ...body, archiveOriginal: true })).status, 202);
    await committed.promise;
    assert.equal((await control.core.getThread(thread.threadId)).headSessionId, 's2');
    const recovered = await mount()('GET');
    assert.equal(recovered.operation.state, 'committed');
    assert.equal(recovered.operation.successorSessionId, 's2');
  } finally { archive.resolve(); await settled(call); }
});
