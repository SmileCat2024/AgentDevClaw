import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ViewerWorker } from '@agentdevjs/viewer';
import { asMessagePush, planMessagePush } from '../../../AgentDev/packages/core/src/core/message-push-state.ts';
import { createMessageProbe } from '../../public/src/modules/message-probe.js';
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
    worker.handleGetAgentMessages({}, { writeHead(code) { status = code; }, end(data) { body = JSON.parse(data); } }, agentId, new URLSearchParams(query));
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
  assert.equal(read('tail=1').messages.at(-1).content, 'next-1');
  push(second, final);
  const observed = read('tail=1').messages.at(-1).content;
  // A subsequent full publication is an independent positive control. The
  // idle Runtime in the counterexample has no reason to send another update.
  push(undefined, final);
  assert.equal(read('tail=1').messages.at(-1).content, 'next-2');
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

test('a reply captured after another Viewer publish never commits a hybrid body', async t => {
  const { worker, agentId, push, read } = fixture();
  const first = [message('old head'), message('old tail')];
  const second = [first[0], message('intermediate tail')];
  const third = [message('new head'), message('new tail')];
  let visible = [];
  const token = { runtimeId: agentId };
  const probe = () => {
    let body;
    worker.handleGetAgentOverview({}, { writeHead() {}, end(data) { body = JSON.parse(data); } }, agentId);
    return body._messagesProbe;
  };
  const queries = [];
  const client = createMessageProbe({ messages: () => visible, isCurrent: () => true,
    fetch: async path => {
      const query = path.split('?')[1] || '';
      queries.push(query);
      return { status: 200, json: async () => read(query) };
    },
    attachTimestamps: rows => rows, bytes: () => 0, metrics() {}, render() {},
    commit: (_, patch) => { visible = patch.messages; return true; },
  });
  push(undefined, first);
  assert.equal(await client.runMessagesProbeCycle(token, probe()), 'committed');
  assert.deepEqual(visible, first);
  push(first, second);
  const notification = probe();
  push(second, third);
  await client.runMessagesProbeCycle(token, notification);
  const knownBody = [first, second, third].some(rows => JSON.stringify(visible) === JSON.stringify(rows));
  t.diagnostic(`HTTP queries=${JSON.stringify(queries)} visible=${JSON.stringify(visible)}`);
  observe(t, 'visible body is one of the versions actually published', knownBody, true);
});

test('a local event stream does not replace polling for a focused remote conversation', async t => {
  const runtimeId = 'remote:fixture:runtime';
  const newBody = [message('remote update')];
  const run = async (localStreamActive) => {
    let visible = [];
    const token = { runtimeId };
    const probe = createMessageProbe({ messages: () => visible, isCurrent: () => true,
      fetch: async path => {
        assert.equal(path, `/api/agents/${runtimeId}/messages`);
        return { status: 200, json: async () => ({ messages: newBody }) };
      },
      attachTimestamps: rows => rows, bytes: () => 0, metrics() {}, render() {},
      commit: (_, patch) => { visible = patch.messages; return true; },
    });
    const poll = createRuntimePoll({
      capture: () => token, consumeForceFull: () => false, sseActive: () => localStreamActive,
      guard: async () => {}, status: async () => {}, refreshCalls: async () => {}, agents: () => [],
      commit: (_, callback) => { callback(); return true; }, isCurrent: () => true, syncInput() {}, title() {},
      tail: async () => true, schedule() {}, interval: () => 1000, fastInterval: () => 300,
      probe: () => null, messages: probe.runMessagesProbeCycle, metadata: () => true,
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
