import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openManualStopLedger } from '../server/manual-stop-ledger.js';

const scope = 'thread:example';
const owner = { runtimeInstanceId: 'process-1', sessionId: 'head-1', headGeneration: 1 };
const original = { epoch: 1, turnId: 'turn-1' };
const next = { epoch: 1, turnId: 'turn-2' };
const successor = { epoch: 2, turnId: 'turn-3' };
const newOwner = { runtimeInstanceId: 'process-2', sessionId: 'head-2', headGeneration: 2 };
const finished = { status: 'completed', reason: 'completed' };
const interrupted = { status: 'cancelled', reason: 'interrupted' };

function fixture(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'claw-manual-stop-'));
  const filename = dir;
  const ledgers = new Set();
  t.after(() => {
    for (const ledger of ledgers) ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    const db = openManualStopLedger(filename, options);
    ledgers.add(db);
    return db;
  };
  const close = db => { db.close(); ledgers.delete(db); };
  const db = open();
  assert.deepEqual(db.bind(scope, 0, owner), { result: 'bound', epoch: 1 });
  assert.equal(db.permitSegment(scope, original, 1), 'permitted');
  return { db, open, close, filename };
}

const admit = (db, inputId, policy = 'cancel') => db.admitInput(scope, { inputId, policy, payload: { text: inputId } });

function consume(db, target, id) {
  const claim = db.claimInput(scope, target, id);
  assert.equal(claim.result, 'claimed');
  assert.deepEqual(claim.payload, { text: id });
  assert.equal(db.confirmInput(scope, target, id, claim.leaseId), 'consumed');
}

test('one cut cancels pending and leased inputs but keeps consumed and retained inputs', t => {
  const { db } = fixture(t);
  admit(db, 'used');
  consume(db, original, 'used');
  admit(db, 'at-viewer');
  const lease = db.claimInput(scope, original, 'at-viewer');
  assert.equal(lease.result, 'claimed');
  admit(db, 'still-in-inbox');
  admit(db, 'at-arbiter');
  admit(db, 'reminder', 'retain');
  const stop = db.submitStop(scope, 'stop', original);
  assert.equal(stop.cutoff, 5);
  assert.deepEqual(stop.cancelledInputIds, ['at-viewer', 'still-in-inbox', 'at-arbiter']);
  assert.equal(db.readInput(scope, 'used').state, 'consumed');
  assert.equal(db.confirmInput(scope, original, 'at-viewer', lease.leaseId), 'cancelled');
  assert.equal(db.permitSegment(scope, original, 2), 'stopping');
  admit(db, 'after-stop');
  assert.equal(db.claimInput(scope, original, 'after-stop').result, 'stopping');
  assert.equal(db.finishTurn(scope, original, interrupted), 'finished');
  assert.equal(db.permitSegment(scope, next, 1), 'permitted');
  assert.equal(db.claimInput(scope, next, 'still-in-inbox').result, 'cancelled');
  assert.equal(db.claimInput(scope, next, 'after-stop').result, 'not-queue-head');
  consume(db, next, 'reminder');
  consume(db, next, 'after-stop');
});

test('two independent stops freeze different cuts; retry, rebind, and late receiver evidence never retarget', t => {
  const { db, close, open } = fixture(t);
  admit(db, 'x');
  const a = db.submitStop(scope, 'a', original);
  admit(db, 'y');
  assert.deepEqual(db.submitStop(scope, 'a', original), a);
  assert.equal(db.readInput(scope, 'y').state, 'pending');
  const b = db.submitStop(scope, 'b', original);
  assert.deepEqual([a.cutoff, b.cutoff], [1, 2]);
  assert.deepEqual([a.cancelledInputIds, b.cancelledInputIds], [['x'], ['y']]);
  assert.throws(() => db.submitStop(scope, 'a', next), { code: 'stop_operation_conflict' });
  assert.deepEqual(db.bind(scope, 1, owner), { result: 'unchanged', epoch: 1 });
  assert.deepEqual(db.pendingStops(scope).map(op => op.operationId), ['a', 'b']);
  assert.deepEqual(db.bind(scope, 0, newOwner), { result: 'stale-binding', epoch: 1 });
  assert.deepEqual(db.bind(scope, 1, newOwner), { result: 'bound', epoch: 2 });
  assert.equal(db.permitSegment(scope, successor, 1), 'permitted');
  admit(db, 'belongs-to-successor');
  close(db);

  const recovered = open();
  assert.deepEqual(recovered.readBinding(scope, 1), { epoch: 1, binding: owner });
  assert.deepEqual(recovered.readBinding(scope), { epoch: 2, binding: newOwner, turnId: successor.turnId });
  assert.deepEqual(recovered.pendingStops(scope), []);
  assert.equal(recovered.readStop(scope, 'a').delivery, 'retired');
  assert.equal(recovered.readStop(scope, 'a').outcome, null);
  assert.equal(recovered.recordStopHandoff(scope, 'a', successor, 'accepted'), null);
  assert.equal(recovered.recordStopHandoff(scope, 'b', original, 'joined').handoff, 'joined');
  assert.equal(recovered.recordStopHandoff(scope, 'a', original, 'accepted').handoff, 'accepted');
  assert.throws(() => recovered.recordStopHandoff(scope, 'b', original, 'accepted'), { code: 'handoff_conflict' });
  assert.equal(recovered.finishTurn(scope, original, interrupted), 'finished');
  assert.deepEqual(recovered.readStop(scope, 'b').outcome, interrupted);
  assert.equal(recovered.readBinding(scope).turnId, successor.turnId);
  assert.deepEqual(recovered.submitStop(scope, 'a', original).cancelledInputIds, ['x']);
  consume(recovered, successor, 'belongs-to-successor');
});

test('natural finish before first admission freezes a no-op even after successor starts', t => {
  const { db } = fixture(t);
  admit(db, 'waiting');
  assert.equal(db.permitSegment(scope, original, 2), 'permitted');
  assert.equal(db.permitSegment(scope, original, 2), 'already-permitted');
  assert.equal(db.finishTurn(scope, original, finished), 'finished');
  assert.equal(db.permitSegment(scope, next, 1), 'permitted');
  const receipt = db.submitStop(scope, 'late', original);
  assert.equal(receipt.admission, 'ended');
  assert.equal(receipt.cutoff, null);
  assert.deepEqual(receipt.outcome, finished);
  assert.deepEqual(receipt.cancelledInputIds, []);
  assert.deepEqual(db.pendingStops(scope), []);
  consume(db, next, 'waiting');
  assert.deepEqual(db.submitStop(scope, 'late', original), receipt);
});

test('natural finish after admission keeps the original cut without inventing a receiver decision', t => {
  const { db } = fixture(t);
  assert.equal(admit(db, 'old').seq, 1);
  assert.equal(db.submitStop(scope, 'a', original).delivery, 'pending');
  assert.equal(admit(db, 'new').seq, 2);
  assert.equal(db.finishTurn(scope, original, finished), 'finished');
  assert.deepEqual(db.pendingStops(scope), []);
  const receipt = db.readStop(scope, 'a');
  assert.equal(receipt.handoff, null);
  assert.equal(receipt.delivery, 'ended');
  assert.deepEqual(receipt.outcome, finished);
  assert.deepEqual(receipt.cancelledInputIds, ['old']);
  assert.equal(db.readInput(scope, 'new').state, 'pending');
});

test('only the exact original consumption receipt can be recovered; expired or replaced leases do not authorize work', t => {
  let time = 100;
  const { db, close, open } = fixture(t, { now: () => time });
  admit(db, 'x');
  const lease = db.claimInput(scope, original, 'x', { leaseMs: 1 }).leaseId;
  time++;
  assert.equal(db.confirmInput(scope, original, 'x', lease), 'stale-lease');
  const reissued = db.claimInput(scope, original, 'x').leaseId;
  assert.notEqual(reissued, lease);
  assert.equal(db.bind(scope, 1, newOwner).epoch, 2);
  assert.equal(db.confirmInput(scope, original, 'x', reissued), 'inactive-turn');
  assert.equal(db.submitStop(scope, 'retired', original).admission, 'retired');
  assert.equal(db.readInput(scope, 'x').state, 'pending');
  assert.equal(db.permitSegment(scope, successor, 1), 'permitted');
  const current = db.claimInput(scope, successor, 'x').leaseId;
  assert.notEqual(current, reissued);
  assert.equal(db.confirmInput(scope, successor, 'x', current), 'consumed');
  close(db);
  const recovered = open();
  assert.equal(recovered.confirmInput(scope, successor, 'x', current), 'already-consumed');
  assert.equal(recovered.confirmInput(scope, successor, 'x', reissued), 'stale-lease');
  assert.equal(recovered.confirmInput(scope, original, 'x', current), 'stale-lease');
  assert.equal(recovered.readInput(scope, 'x').consumedBy, successor.turnId);
});

test('unconfirmed does not mean retired; re-evaluation of the same target needs committed turn evidence', t => {
  const { db } = fixture(t);
  const future = { epoch: 2, turnId: 'future-turn' };
  admit(db, 'pending');
  const receipt = db.submitStop(scope, 'future', future);
  assert.equal(receipt.admission, 'unconfirmed');
  assert.equal(receipt.targetRetired, false);
  assert.equal(receipt.cutoff, null);
  assert.equal(db.readInput(scope, 'pending').state, 'pending');
  assert.throws(() => db.submitStop(scope, 'future', original), { code: 'stop_operation_conflict' });
  assert.equal(db.bind(scope, 1, newOwner).epoch, future.epoch);
  assert.equal(db.submitStop(scope, 'future', future).admission, 'unconfirmed');
  assert.equal(db.permitSegment(scope, future, 1), 'permitted');
  assert.deepEqual(db.submitStop(scope, 'future', future).cancelledInputIds, ['pending']);
});

test('duplicate input does not change ordering, payload, policy, or a cancellation decision', t => {
  const { db } = fixture(t);
  const a = db.admitInput(scope, { inputId: 'a', payload: { text: 'a', metadata: { b: 2, a: 1 } } });
  assert.equal(db.admitInput(scope, { inputId: 'a', payload: { metadata: { a: 1, b: 2 }, text: 'a' } }).seq, a.seq);
  assert.throws(() => admit(db, 'a', 'retain'), { code: 'input_conflict' });
  const b = admit(db, 'b');
  assert.equal(b.seq, a.seq + 1);
  assert.deepEqual(db.pendingInputs(scope).map(row => row.inputId), ['a', 'b']);
  db.submitStop(scope, 'stop', original);
  assert.equal(admit(db, 'b').state, 'cancelled');
  assert.deepEqual(db.pendingInputs(scope), []);
  assert.equal(admit(db, 'c').seq, b.seq + 1);
});

// The worker remains open until forcibly terminated, so a successful commit
// has never been flushed by a graceful SQLite close or returned to its caller.
for (const cut of ['before', 'after']) {
  test(`recovers input and stop intent after forced exit ${cut} stop commit`, { timeout: 3000 }, async t => {
    const { db, close, filename, open } = fixture(t);
    admit(db, 'x');
    close(db);
    const worker = fileURLToPath(new URL('./helpers/manual-stop-ledger-process.mjs', import.meta.url));
    const child = fork(worker, [filename, cut, scope, JSON.stringify(original)], { execArgv: [] });
    const exited = once(child, 'exit');
    try {
      const ready = once(child, 'message', { signal: t.signal });
      const [milestone] = await Promise.race([ready, exited.then(info => assert.fail(`worker exited at ${info}`))]);
      assert.equal(milestone, 'kill');
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    const recovered = open();
    admit(recovered, 'y');
    const first = recovered.readStop(scope, 'op');
    const committed = cut === 'after';
    assert.equal(first?.admission, committed ? 'accepted' : undefined);
    assert.equal(recovered.readInput(scope, 'x').state, committed ? 'cancelled' : 'pending');
    assert.deepEqual(recovered.pendingStops(scope), committed ? [{ operationId: 'op', target: original }] : []);
    const replayed = recovered.submitStop(scope, 'op', original);
    assert.deepEqual(replayed.cancelledInputIds, committed ? ['x'] : ['x', 'y']);
    assert.deepEqual(recovered.pendingStops(scope), [{ operationId: 'op', target: original }]);
  });
}

// ADR-0066 决策 4：归属轮继续权已撤销的提醒不得唤醒。运行时用探测轮号认领
// 这条提醒、并以同一轮号入队仲裁器；仲裁器拒绝后收口这一轮。账本必须同时
// 结清这条输入，否则它的租约指向一个已存在的轮，claimInput 的失租守卫不再
// 生效，每个轮询周期都会重新认领并再写一行 stop_turns。
test('a reminder refused for its revoked owner turn is settled as cancelled, not re-claimed', t => {
  const { db } = fixture(t);
  // The previous turn settled before the reminder was claimed, so the mailbox
  // is idle and may reserve it under a probe turn.
  assert.equal(db.finishTurn(scope, original, finished), 'finished');
  admit(db, 'reminder', 'retain');
  const probe = { epoch: 1, turnId: 'probe-turn' };
  const claim = db.claimInput(scope, probe, 'reminder', { idle: true });
  assert.equal(claim.result, 'claimed');
  assert.equal(db.permitSegment(scope, probe, 1), 'permitted');
  assert.equal(db.finishTurn(scope, probe, { status: 'cancelled', interruptedBy: 'owner_revoked' }), 'finished');

  const row = db.readInput(scope, 'reminder');
  assert.equal(row.state, 'cancelled');
  assert.equal(row.cancelledBy, 'owner_revoked');
  assert.deepEqual(db.inputResult(scope, 'reminder'), { status: 'cancelled' });
  // A fresh idle probe turn finds the input settled instead of claiming it again.
  assert.equal(db.claimInput(scope, { epoch: 1, turnId: 'later-probe' }, 'reminder', { idle: true }).result, 'cancelled');
  assert.deepEqual(db.pendingInputs(scope), []);
});

test('only a refusal of the turn that owns a pending input settles it', t => {
  const { db } = fixture(t);
  admit(db, 'used');
  consume(db, original, 'used');
  admit(db, 'leased-pending');
  assert.equal(db.claimInput(scope, original, 'leased-pending').result, 'claimed');

  // An ordinary user stop is not a refusal of this turn's own input.
  assert.equal(db.finishTurn(scope, original, { status: 'cancelled', interruptedBy: 'user' }), 'finished');
  assert.equal(db.readInput(scope, 'used').state, 'consumed');
  assert.equal(db.readInput(scope, 'leased-pending').state, 'pending');

  admit(db, 'never-leased');
  assert.equal(db.permitSegment(scope, next, 1), 'permitted');
  // A refusal of another turn leaves a lease owned by turn-1 and an unleased
  // pending input untouched.
  assert.equal(db.finishTurn(scope, next, { status: 'cancelled', interruptedBy: 'owner_revoked' }), 'finished');
  assert.equal(db.readInput(scope, 'used').state, 'consumed');
  assert.equal(db.readInput(scope, 'leased-pending').state, 'pending');
  assert.equal(db.readInput(scope, 'never-leased').state, 'pending');
});
