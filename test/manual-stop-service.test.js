import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createManualStopService } from '../server/manual-stop-service.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'stop-service-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const runtime = (session, suffix = session) => ({ agentId: 'app', selectedSessionId: session, viewerAgentId: `viewer-${suffix}` });
const identity = (binding, threadId) => ({ runtimeInstanceId: binding.runtimeInstanceId, workSessionId: binding.sessionId,
  ...(threadId ? { threadId, headGeneration: binding.headGeneration } : {}) });
const execute = (service, binding, action, fields) => service.execution({ ...binding, action, ...fields });

test('startup imports owned unleased legacy input once and does not execute ambiguous or settled entries', async t => {
  const root = await fixture(t);
  const oldDir = join(root, 'viewer-queued-inputs', 'queued-inputs');
  await mkdir(oldDir, { recursive: true });
  const path = join(oldDir, 'agent-before-upgrade.json');
  const old = JSON.stringify({ consumedSourceRefs: ['consumed'], cancelledCommandIds: ['cancelled'], items: [
    { id: '1', sessionId: 's', text: 'safe' },
    { id: '2', sessionId: 's', text: 'leased', inputLease: { leaseId: 'old' } },
    { id: '3', text: 'no owner' },
    { id: '4', sessionId: 's', sourceRef: 'consumed', text: 'consumed' },
    { id: '5', sessionId: 's', sourceRef: 'cancelled', text: 'cancelled' },
  ] });
  await writeFile(path, old);
  const warnings = [];
  const options = { resolveOwner: sessionId => ({ agentId: 'app', sessionId }), warn: (...args) => warnings.push(args) };
  const initial = createManualStopService(root);
  try { await initial.importLegacyInputs(options); } finally { initial.close(); }
  const next = createManualStopService(root);
  try {
    await next.importLegacyInputs(options);
    assert.equal(await readFile(path, 'utf8'), old);
    assert.match(warnings[0][1], /2 input\(s\)/);
    // 队列自首次导入后未变：不再重复导入，也就不再重复告警
    assert.equal(warnings.length, 1);
    const binding = next.bind(runtime('s'), 'replacement');
    const box = next.mailbox(binding.viewerId, identity(binding));
    assert.deepEqual(box.list().map(row => row.text), ['safe']);
    const input = box.claim({ runtimeInstanceId: 'replacement', turnId: 'turn', idle: true });
    assert.equal(execute(next, binding, 'permit', { turnId: 'turn', segment: 1 }), 'permitted');
    assert.equal(box.confirm(input.inputLease), true);
    await next.importLegacyInputs(options);
    assert.deepEqual(box.list(), []);
    const payload = { text: 'retry', idempotencyKey: 'stable-key' };
    assert.equal(box.submit(payload).delivery, 'queued');
    assert.equal(box.submit(payload).duplicate, true);
    assert.equal(box.list().length, 1);
  } finally { next.close(); }
});

// 完成标记：旧队列目录不再被当前运行时写入，内容未变时跳过读取与归属判定；
// 内容变化、上次导入中断或标记损坏时照常完整导入。
test('an unchanged legacy queue is skipped; a changed file is imported again', async t => {
  const root = await fixture(t);
  const oldDir = join(root, 'viewer-queued-inputs', 'queued-inputs');
  await mkdir(oldDir, { recursive: true });
  const path = join(oldDir, 'agent.json');
  await writeFile(path, JSON.stringify({ items: [{ id: '1', sessionId: 's', text: 'first' }] }));
  let resolved = 0;
  const options = {
    resolveOwner: sessionId => { resolved++; return { agentId: 'app', sessionId }; },
    warn() {},
  };
  const first = createManualStopService(root);
  try { await first.importLegacyInputs(options); } finally { first.close(); }
  assert.equal(resolved, 1);

  const next = createManualStopService(root);
  try {
    await next.importLegacyInputs(options);
    assert.equal(resolved, 1, '内容未变：不读输入、不做归属判定');

    await writeFile(path, JSON.stringify({ items: [
      { id: '1', sessionId: 's', text: 'first' },
      { id: '2', sessionId: 's', text: 'second' },
    ] }));
    await next.importLegacyInputs(options);
    assert.equal(resolved, 3, '文件变了：重新导入');
    const binding = next.bind(runtime('s'), 'replacement');
    const box = next.mailbox(binding.viewerId, identity(binding));
    assert.deepEqual(box.list().map(row => row.text).sort(), ['first', 'second']);
  } finally { next.close(); }
});

test('an interrupted legacy import is retried on the next boot', async t => {
  const root = await fixture(t);
  const oldDir = join(root, 'viewer-queued-inputs', 'queued-inputs');
  await mkdir(oldDir, { recursive: true });
  await writeFile(join(oldDir, 'agent.json'), JSON.stringify({ items: [{ id: '1', sessionId: 's', text: 'retry me' }] }));
  const interrupted = createManualStopService(root);
  try {
    await assert.rejects(interrupted.importLegacyInputs({
      resolveOwner: async () => { throw new Error('session index unreadable'); },
      warn() {},
    }), /session index unreadable/);
  } finally { interrupted.close(); }

  const next = createManualStopService(root);
  try {
    await next.importLegacyInputs({ resolveOwner: sessionId => ({ agentId: 'app', sessionId }), warn() {} });
    const binding = next.bind(runtime('s'), 'replacement');
    const box = next.mailbox(binding.viewerId, identity(binding));
    assert.deepEqual(box.list().map(row => row.text), ['retry me']);
  } finally { next.close(); }
});

test('a missing legacy queue and a corrupt stamp both leave the normal import path intact', async t => {
  const root = await fixture(t);
  const empty = createManualStopService(root);
  try {
    await empty.importLegacyInputs({ resolveOwner: () => { throw new Error('must not resolve'); }, warn() {} });
  } finally { empty.close(); }

  const oldDir = join(root, 'viewer-queued-inputs', 'queued-inputs');
  await mkdir(oldDir, { recursive: true });
  await writeFile(join(oldDir, 'agent.json'), JSON.stringify({ items: [{ id: '1', sessionId: 's', text: 'after corrupt stamp' }] }));
  await writeFile(join(root, 'viewer-queued-inputs', 'legacy-import-stamp.json'), 'not a fingerprint');
  const host = createManualStopService(root);
  try {
    await host.importLegacyInputs({ resolveOwner: sessionId => ({ agentId: 'app', sessionId }), warn() {} });
    const binding = host.bind(runtime('s'), 'replacement');
    const box = host.mailbox(binding.viewerId, identity(binding));
    assert.deepEqual(box.list().map(row => row.text), ['after corrupt stamp']);
  } finally { host.close(); }
});

test('portal input waits for its own turn; a stop settles it without admitting its payload', async t => {
  const root = await fixture(t);
  const host = createManualStopService(root);
  try {
    const binding = host.bind(runtime('portal'), 'portal-instance');
    const box = host.mailbox(binding.viewerId, identity(binding));
    const active = { turnId: 'active', segment: 1 };
    assert.equal(execute(host, binding, 'permit', active), 'permitted');
    const first = box.submit({ source: 'qq', sourceRef: 'im-1', text: 'cancel this', startOnly: true });
    assert.equal(box.claim({ runtimeInstanceId: binding.runtimeInstanceId, turnId: active.turnId, idle: false }), null);
    const stop = host.submit(binding.viewerId, 'stop-portal', { ...binding, ...active });
    assert.deepEqual(stop.cancelledInputIds, [first.id]);
    assert.deepEqual(host.inputResult(binding, first.id), { status: 'cancelled' });
    const next = box.submit({ source: 'qq', sourceRef: 'im-2', text: 'keep this', startOnly: true });
    assert.deepEqual(host.submit(binding.viewerId, 'stop-portal', { ...binding, ...active }).cancelledInputIds, [first.id]);
    assert.deepEqual(host.inputResult(binding, next.id), { status: 'pending' });
    execute(host, binding, 'finish', { turnId: active.turnId, outcome: { status: 'cancelled' } });
    const turnId = 'portal-next';
    const claimed = box.claim({ runtimeInstanceId: binding.runtimeInstanceId, turnId, idle: true });
    assert.equal(claimed.id, next.id);
    assert.equal(execute(host, binding, 'permit', { turnId, segment: 1 }), 'permitted');
    assert.equal(box.confirm(claimed.inputLease), true);
    assert.deepEqual(host.inputResult(binding, next.id), { status: 'running' });
    execute(host, binding, 'finish', { turnId, outcome: { status: 'completed', response: 'portal reply' } });
    assert.deepEqual(host.inputResult(binding, next.id), { status: 'completed', response: 'portal reply' });
  } finally { host.close(); }
});

test('a reminder keeps its owner turn ids through the host mailbox submit and claim round trip', async t => {
  const root = await fixture(t);
  const host = createManualStopService(root);
  try {
    const binding = host.bind(runtime('owners'), 'owners-instance');
    const box = host.mailbox(binding.viewerId, identity(binding));
    const turn = { text: '[后台任务 bg-1 已完成]', source: 'shell', kind: 'reminder',
      retainOnInterrupt: true, ownerTurnIds: ['turn-1', 'turn-2'] };
    assert.equal(box.submit(turn).delivery, 'queued');
    const claimed = box.claim({ runtimeInstanceId: binding.runtimeInstanceId, turnId: 'next-turn', idle: true });
    assert.equal(claimed.kind, 'reminder');
    assert.deepEqual(claimed.ownerTurnIds, ['turn-1', 'turn-2'],
      'owner turn ids survive the mailbox round trip so the host can reject the reminder before admission');
  } finally { host.close(); }
});

test('a persisted head fence rejects old permits and survives restart without retargeting a stop', async t => {
  const root = await fixture(t);
  const first = createManualStopService(root);
  let old;
  try {
    old = first.bind(runtime('before'), 'old', { threadId: 'thread', headGeneration: 1 });
    assert.equal(execute(first, old, 'permit', { turnId: 'old-turn', segment: 1 }), 'permitted');
    first.fenceRetiringHead({ threadId: 'thread', sessionId: 'before', headGeneration: 1 });
    assert.equal(execute(first, old, 'permit', { turnId: 'old-turn', segment: 2 }), 'stale-binding');
  } finally { first.close(); }
  const next = createManualStopService(root);
  try {
    await next.reconcileStartupHeads({ getThread: async () => ({ headSessionId: 'after', headGeneration: 2 }), headGeneration: x => x.headGeneration });
    assert.throws(() => next.bind(runtime('before', 'old-retry'), 'new-instance', { threadId: 'thread', headGeneration: 1 }), /sealed-binding/);
    const successor = next.bind(runtime('after'), 'next', { threadId: 'thread', headGeneration: 2 });
    assert.equal(execute(next, successor, 'permit', { turnId: 'next-turn', segment: 1 }), 'permitted');
    const box = next.mailbox(successor.viewerId, identity(successor, 'thread'));
    assert.equal(box.submit({ text: 'post-fence' }).delivery, 'queued');
    assert.equal(next.submit(old.viewerId, 'late-stop', { ...old, turnId: 'old-turn' }).admission, 'retired');
    assert.deepEqual(box.list().map(row => row.text), ['post-fence']);
    assert.equal(next.read(old.viewerId, 'late-stop', { ...old, turnId: 'old-turn' }).targetRetired, true);
  } finally { next.close(); }
});
