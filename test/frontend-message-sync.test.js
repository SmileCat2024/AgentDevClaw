import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessageSync } from '../public/src/modules/message-sync.js';
import { attachMessagesTimestamps } from '../public/src/modules/message-timestamps.js';

const message = content => ({ role: 'assistant', content });
const json = (data, status = 200) => ({ status, ok: status === 200, json: async () => data });
const snapshot = (version, content) => json({ messageSync: { kind: 'snapshot', version },
  messages: [message(content)], timestamps: [null] });
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
  let token = { runtimeId: 'same-runtime' };
  let current = [message('cached')];
  const pending = [];
  const warnings = [];
  const result = createMessageSync({
    ...options, messages: () => current, isCurrent: t => t === token,
    fetch: (path, init) => new Promise(resolve => pending.push({ path, resolve, signal: init.signal })),
    attachTimestamps: attachMessagesTimestamps, render() {}, warn: error => warnings.push(error),
    commit: (t, patch) => {
      if (token !== t) return false;
      current = patch.messages;
      return true;
    },
  });
  return { ...result, pending, warnings, token: () => token, messages: () => current,
    reenter: () => { token = { runtimeId: token.runtimeId }; } };
}

test('a late HTTP body cannot write into a new visit to the same runtime', async () => {
  const f = fixture();
  const oldRead = f.request(f.token());
  await flush();
  let finishBody;
  f.pending[0].resolve({ ok: true, status: 200, json: () => new Promise(resolve => { finishBody = resolve; }) });
  await flush();
  f.reenter();
  const read = f.request(f.token());
  await flush();
  assert.equal(f.pending[0].signal.aborted, true);
  f.pending[1].resolve(snapshot('next.1', 'current visit'));
  await read;
  finishBody(await snapshot('old.999', 'old visit').json());
  assert.equal(await oldRead, 'stale');
  await flush();
  assert.deepEqual(f.messages(), [message('current visit')]);
});

test('timeout releases the read even if transport ignores abort; last valid body survives failures', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({ timeoutMs: 500 });
  const old = f.request(f.token());
  await flush();
  t.mock.timers.tick(500);
  assert.equal(await old, 'unavailable');
  assert.equal(f.pending[0].signal.aborted, true);
  const unavailable = f.request(f.token());
  await flush();
  f.pending[1].resolve(json({}, 503));
  assert.equal(await unavailable, 'unavailable');
  assert.deepEqual(f.messages(), [message('cached')]);
  const recovered = f.request(f.token());
  await flush();
  f.pending[2].resolve(snapshot('viewer.3', 'recovered'));
  await recovered;
  f.pending[0].resolve(snapshot('viewer.2', 'too late'));
  await flush();
  assert.deepEqual(f.messages(), [message('recovered')]);
});

test('wrong patch base does not advance the committed version; a new incarnation can replace it', async () => {
  const f = fixture();
  const get = async (index, reply) => {
    const read = f.request(f.token());
    await flush();
    f.pending[index].resolve(reply);
    return read;
  };
  await get(0, snapshot('before.9', 'valid'));
  assert.equal(await get(1, json({ messageSync: { kind: 'patch', version: 'before.10', base: 'before.8', keep: 1 },
    messages: [message('bad')], timestamps: [null] })), 'unavailable');
  assert.deepEqual(f.messages(), [message('valid')]);
  await get(2, snapshot('after.1', 'restarted'));
  assert.equal(new URL(f.pending[2].path, 'http://local').searchParams.get('from'), 'before.9');
  assert.deepEqual(f.messages(), [message('restarted')]);
});

test('malformed rows and timestamps do not advance the cursor or replace the last valid transcript', async () => {
  const f = fixture();
  const get = async (index, reply) => {
    const read = f.request(f.token());
    await flush();
    f.pending[index].resolve(reply);
    return read;
  };
  assert.equal(await get(0, snapshot('viewer.1', 'valid')), 'committed');
  const invalid = [
    { messages: [null], timestamps: [null] },
    { messages: [message('bad time')], timestamps: ['yesterday'] },
    { messages: [{ ...message('bad tool call'), toolCalls: [null] }], timestamps: [null] },
  ];
  for (const [i, body] of invalid.entries()) {
    assert.equal(await get(i + 1, json({ messageSync: { kind: 'snapshot', version: 'viewer.2' }, ...body })), 'unavailable');
    assert.deepEqual(f.messages(), [message('valid')]);
  }
  assert.equal(await get(4, snapshot('viewer.2', 'repaired')), 'committed');
  assert.equal(new URL(f.pending[4].path, 'http://local').searchParams.get('from'), 'viewer.1');
  assert.deepEqual(f.messages(), [message('repaired')]);
});

test('an old server is contacted only through the new endpoint and not polled again during this visit', async () => {
  const f = fixture();
  const first = f.request(f.token());
  await flush();
  assert.equal(f.pending[0].path, '/api/agents/same-runtime/message-sync');
  f.pending[0].resolve({ status: 404, ok: false, json: () => assert.fail('must not parse an unsupported reply') });
  assert.equal(await first, 'unsupported');
  assert.equal(await f.request(f.token()), 'unsupported');
  assert.equal(f.pending.length, 1);
  assert.deepEqual(f.messages(), [message('cached')]);
  f.reenter();
  const next = f.request(f.token());
  await flush();
  f.pending[1].resolve(snapshot('upgraded.1', 'online'));
  assert.equal(await next, 'committed');
});

test('poll and notification share one missing-runtime recovery', async () => {
  let recoveries = 0;
  const f = fixture();
  const onNotFound = async () => { recoveries++; };
  const poll = f.request(f.token(), { wake: false, onNotFound });
  await flush();
  const notification = f.request(f.token(), { onNotFound });
  f.pending[0].resolve(json({}, 410));
  assert.deepEqual(await Promise.all([poll, notification]), ['handled404', 'handled404']);
  assert.equal(recoveries, 1);
});
