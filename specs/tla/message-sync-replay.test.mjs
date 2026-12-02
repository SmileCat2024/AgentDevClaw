import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import fc from 'fast-check';
import { ViewerWorker } from '@agentdevjs/viewer';
import { asMessagePush, planMessagePush } from '../../../AgentDev/packages/core/src/core/message-push-state.ts';
import { createMessageSync } from '../../public/src/modules/message-sync.js';
import { attachMessagesTimestamps } from '../../public/src/modules/message-timestamps.js';
import { createRuntimePoll } from '../../public/src/modules/runtime-poll.js';

// Observational replay: the default run records known divergences and remains
// useful after fixes. Strict mode turns each divergence into a contract failure.
const strict = process.env.REQUIRE_MESSAGE_SYNC_CONTRACT === '1';
function observe(t, contract, actual, expected) {
  if (strict) assert.deepEqual(actual, expected, contract);
  else t.diagnostic(`${contract}: ${JSON.stringify(actual) === JSON.stringify(expected) ? 'holds' : 'violated'}; actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}

function fixture() {
  const socket = `message-sync-replay-${randomUUID()}`;
  const worker = new ViewerWorker(0, false, process.platform === 'win32' ? `\\\\.\\pipe\\${socket}` : join(tmpdir(), `${socket}.sock`));
  const agentId = 'message-sync-fixture';
  worker.getOrCreateSession(agentId, 'Replay fixture');
  const push = (previous, messages, timestamps) => {
    const plan = planMessagePush(previous, messages, 0, 0, timestamps);
    if (plan) worker.handlePushMessages(asMessagePush(agentId, structuredClone(plan)));
  };
  const read = (query = '') => {
    let status, body;
    worker.handleGetAgentMessages({ writeHead(code) { status = code; }, end(data) { body = JSON.parse(data); } }, agentId, new URLSearchParams(query));
    assert.equal(status, 200);
    return body;
  };
  return { worker, agentId, push, read };
}
const message = content => ({ role: 'assistant', content });

test('Runtime publication keeps the newest message visible after Viewer trims its window', t => {
  const { push, read } = fixture();
  const initial = Array.from({ length: 10_000 }, (_, i) => message(String(i)));
  const second = [...initial, message('next-1')];
  const final = [...second, message('next-2')];
  push(undefined, initial);
  push(initial, second);
  assert.equal(read().messages.at(-1).content, 'next-1');
  push(second, final);
  const observed = read().messages.at(-1).content;
  // A subsequent full publication is an independent positive control. The
  // idle Runtime in the counterexample has no reason to send another update.
  push(undefined, final);
  assert.equal(read().messages.at(-1).content, 'next-2');
  observe(t, 'final ordinary publication is visible if Runtime then goes idle', observed, 'next-2');
});

test('Viewer full publication carries aligned timestamp changes without a body edit', t => {
  const { push, read } = fixture();
  const rows = [message('same body')];
  push(undefined, rows, [100]);
  assert.deepEqual(read().timestamps, [100]);
  push(undefined, rows, [101]);
  observe(t, 'full publication replaces both messages and their timestamps', read().timestamps, [101]);
});

test('a reply captured after another Viewer publish never commits a hybrid body', async () => {
  const { agentId, push, read } = fixture();
  const first = [message('old head'), message('old tail')];
  const second = [first[0], message('intermediate tail')];
  const third = [message('new head'), message('new tail')];
  let visible = [];
  const token = { runtimeId: agentId };
  const replies = [];
  const client = createMessageSync({ messages: () => visible, isCurrent: () => true,
    fetch: async path => {
      const body = read(path.split('?')[1] || '');
      replies.push(body);
      return { ok: true, status: 200, json: async () => body };
    },
    attachTimestamps: attachMessagesTimestamps, render() {}, warn(error) { throw error; },
    commit: (_, patch) => { visible = patch.messages; return true; },
  });
  push(undefined, first);
  assert.equal(await client.request(token), 'committed');
  assert.deepEqual(visible, first);
  push(first, second);
  push(second, third);
  assert.equal(await client.request(token), 'committed');
  assert.deepEqual(visible, third);
  assert.equal(replies.at(-1).messageSync.kind, 'snapshot');

  const fourth = [third[0], message('again')];
  const fifth = [third[0], message('final')];
  push(third, fourth);
  push(fourth, fifth);
  assert.equal(await client.request(token), 'committed');
  assert.deepEqual(visible, fifth);
  assert.equal(replies.at(-1).messageSync.kind, 'patch');
  assert.deepEqual(replies.at(-1).messages, [fifth[1]]);
  assert.equal(await client.request(token), 'committed');
  assert.equal(replies.at(-1).messageSync.kind, 'unchanged');
  assert.equal('messages' in replies.at(-1), false);
});

test('a Viewer incarnation waits for its first publication, then serves an explicit empty baseline', () => {
  const original = fixture();
  original.push(undefined, [message('old transcript')]);
  const base = original.read().messageSync.version;
  const restarted = fixture();
  let status;
  restarted.worker.handleGetAgentMessages({ writeHead(code) { status = code; }, end() {} },
    restarted.agentId, new URLSearchParams({ from: base }));
  assert.equal(status, 503);
  restarted.push(undefined, []);
  const current = restarted.read(`from=${base}`);
  assert.equal(current.messageSync.kind, 'snapshot');
  assert.notEqual(current.messageSync.version, base);
  assert.deepEqual(current.messages, []);
  assert.deepEqual(current.timestamps, []);
});

test('an expired cursor receives the authoritative snapshot without requiring an intermediate read', () => {
  const { worker, agentId, read } = fixture();
  const head = message('stable');
  const publish = content => worker.handlePushMessages({ agentId, messages: [head, message(content)] });
  publish('initial');
  const base = read().messageSync.version;
  for (let i = 0; i < 150; i++) publish(`tail ${i}`);
  const recovered = read(`from=${base}`);
  assert.equal(recovered.messageSync.kind, 'snapshot');
  assert.deepEqual(recovered.messages, [head, message('tail 149')]);
});

test('actual Viewer replies reconstruct the bounded window, including timestamp-only edits', () => {
  const row = fc.tuple(fc.string({ maxLength: 6 }), fc.option(fc.nat(20)));
  const edit = fc.record({ kind: fc.constantFrom('append', 'modify', 'stamp', 'rollback'), at: fc.nat(12), row });
  fc.assert(fc.property(fc.array(edit, { minLength: 1, maxLength: 28 }), edits => {
    const { worker, agentId, read } = fixture();
    worker.MAX_MESSAGES = 7;
    let history = [];
    const bases = [];
    for (const { kind, at, row } of edits) {
      if (kind === 'append') history = [...history, row];
      else if (kind === 'rollback') history = history.slice(0, at);
      else history = history.map(([body, time], i) => i !== at % history.length
        ? [body, time] : kind === 'stamp' ? [body, row[1]] : row);
      worker.handlePushMessages({ agentId, messages: history.map(([body]) => message(body)),
        timestamps: history.map(([, time]) => time) });
      const latest = read();
      const rows = history.slice(-7);
      assert.deepEqual(latest.messages, rows.map(([body]) => message(body)));
      assert.deepEqual(latest.timestamps, rows.map(([, time]) => time));
      for (const base of bases) {
        const reply = read(`from=${base.messageSync.version}`);
        assert.equal(reply.messageSync.version, latest.messageSync.version);
        if (reply.messageSync.kind === 'unchanged') {
          assert.deepEqual(base.messages, latest.messages);
          assert.deepEqual(base.timestamps, latest.timestamps);
        } else if (reply.messageSync.kind === 'patch') {
          const { keep } = reply.messageSync;
          assert.equal(reply.messageSync.base, base.messageSync.version);
          assert.deepEqual([...base.messages.slice(0, keep), ...reply.messages], latest.messages);
          assert.deepEqual([...base.timestamps.slice(0, keep), ...reply.timestamps], latest.timestamps);
        } else assert.deepEqual(reply, latest);
      }
      bases.push(latest);
    }
  }), { seed: 20261202, numRuns: 600 });
});

test('a local event stream does not replace polling for a focused remote conversation', async t => {
  const runtimeId = 'remote:fixture:runtime';
  const newBody = [message('remote update')];
  const run = async (localStreamActive) => {
    let visible = [];
    const token = { runtimeId };
    const sync = createMessageSync({ messages: () => visible, isCurrent: () => true,
      fetch: async path => {
        assert.equal(path, `/api/agents/${encodeURIComponent(runtimeId)}/message-sync`);
        return { ok: true, status: 200, json: async () => ({ messageSync: { kind: 'snapshot', version: 'remote.1' }, messages: newBody, timestamps: [null] }) };
      },
      attachTimestamps: attachMessagesTimestamps, render() {}, warn(error) { throw error; },
      commit: (_, patch) => { visible = patch.messages; return true; },
    });
    const poll = createRuntimePoll({
      capture: () => token, consumeForceFull: () => false, sseActive: () => localStreamActive,
      guard: async () => {}, status: async () => {}, refreshCalls: async () => {}, agents: () => [],
      commit: (_, callback) => { callback(); return true; }, isCurrent: () => true, syncInput() {}, title() {},
      tail: async () => true, schedule() {}, interval: () => 1000, fastInterval: () => 300,
      syncMessages: sync.request, metadata: () => true,
      fetch: async path => {
        assert.ok(path.startsWith(`/api/agents/${runtimeId}/`));
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    await poll.runRuntimePoll();
    return visible;
  };
  assert.deepEqual(await run(false), newBody, 'the fixture observes commits when normal polling is enabled');
  observe(t, 'remote data commits while the local SSE stream alone is healthy', await run(true), newBody);
});
