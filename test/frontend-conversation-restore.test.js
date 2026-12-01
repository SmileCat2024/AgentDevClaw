import assert from 'node:assert/strict';
import test from 'node:test';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const agentId = 'programming-helper';
const threadId = 'wt-restore';
const TARGET = 'claw:conversationTarget';
const reply = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
const record = (extra = {}) => ({ agentId, threadId, revision: 3, headSessionId: 's-head', status: 'open', archived: false, ...extra });
const storedThread = { kind: 'thread', agentId, threadId, sessionId: 's-remembered' };

// One page life. `open` stands for the navigation entry that a click uses,
// selectWorkspaceSurface(agentId, { conversation }): it is what creates the visit.
async function page(probe) {
  await withP2EsmCase({ label: 'conversation-restore' }, async (c) => {
    const storage = new Map();
    c.window.sessionStorage = {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    };
    const visits = await c.load('public/src/modules/conversation-visit.js');
    const { createConversationRestore } = await c.load('public/src/modules/conversation-restore.js');
    const calls = { opens: [], switches: [], fetches: [] };
    const world = { workspace: true, focused: false, runtime: null, thread: null,
      catalogFails: false, respond: () => reply({ ok: true, thread: record() }) };
    const { restoreConversation } = createConversationRestore({
      findWorkspace: () => (world.workspace ? { id: agentId } : null),
      mayOpen: () => !world.focused,
      loadThreads: async () => { if (world.catalogFails) throw new Error('catalog unreadable'); },
      findThread: () => world.thread,
      findRuntime: () => world.runtime,
      fetch: async (url) => { calls.fetches.push(url); return world.respond(); },
      open: (id, conversation) => {
        calls.opens.push([id, conversation]);
        return visits.selectEditableConversation({ agentId: id, ...conversation });
      },
      switchAgent: async (id) => { calls.switches.push(id); return { switched: true }; },
    });
    // A fresh page: no visit in memory, only what the previous life remembered.
    const load = (remembered) => {
      visits.closeConversationVisit();
      Object.assign(world, { workspace: true, focused: false, runtime: null, thread: null, catalogFails: false,
        respond: () => reply({ ok: true, thread: record() }) });
      if (remembered) storage.set(TARGET, JSON.stringify(remembered));
      for (const list of Object.values(calls)) list.length = 0;
    };
    await probe({ visits, restore: restoreConversation, calls, world, storage, load });
  });
}

test('opening a conversation remembers what was open for the next page life; closing forgets it', () => page(async (x) => {
  const { visits, storage } = x;
  visits.selectEditableConversation({ agentId, sessionId: 's1', threadId });
  const target = { kind: 'thread', agentId, threadId, sessionId: 's1' };
  assert.deepEqual(JSON.parse(storage.get(TARGET)), target);
  assert.deepEqual(visits.readRememberedConversation(), target, 'the record reads back as the same target');
  visits.selectEditableConversation({ agentId, sessionId: 's1' });
  assert.deepEqual(visits.readRememberedConversation(), { kind: 'session', agentId, sessionId: 's1' });
  visits.closeConversationVisit();
  assert.equal(storage.has(TARGET), false, 'a conversation left on purpose is not re-opened');
  assert.equal(visits.readRememberedConversation(), null);
  visits.selectEditableConversation({ agentId: 'agent-studio', sessionId: 's1', threadId });
  assert.equal(storage.has(TARGET), false, 'a workspace outside this owner opens nothing and remembers nothing');
  // A record from another release or a damaged one is not a target.
  for (const bad of ['{not json', JSON.stringify({ kind: 'thread', agentId }), JSON.stringify({ kind: 'voice', agentId, threadId }),
    JSON.stringify({ kind: 'session', agentId }), 'null']) {
    storage.set(TARGET, bad);
    assert.equal(visits.readRememberedConversation(), null, `unreadable record must not open anything: ${bad}`);
  }
}));

test('a remembered thread is re-opened through the navigation entry with the authority\'s current head', () => page(async (x) => {
  x.load(storedThread);
  assert.equal(await x.restore(), true);
  assert.deepEqual(x.calls.opens, [[agentId, { threadId, sessionId: 's-head' }]],
    'the head comes from the authority, not from what was remembered');
  assert.deepEqual(x.calls.switches, [], 'no runtime switch is involved in opening a thread conversation');
  const visit = x.visits.readConversationVisit();
  assert.equal(visit?.kind, 'thread');
  assert.equal(visit.key, `thread:${threadId}`);
  assert.deepEqual(JSON.parse(x.storage.get(TARGET)), { ...storedThread, sessionId: 's-head' }, 'the record follows the head');
}));

test('only the authority\'s explicit endings close a remembered thread', () => page(async (x) => {
  const endings = [
    ['deleted', () => reply({ ok: false, code: 'thread_not_found' }, 404)],
    ['archived', () => reply({ ok: true, thread: record({ archived: true }) })],
    ['closed', () => reply({ ok: true, thread: record({ status: 'closed' }) })],
    ['another workspace\'s thread', () => reply({ ok: true, thread: record({ agentId: 'coder' }) })],
  ];
  for (const [ending, respond] of endings) {
    x.load(storedThread);
    x.world.respond = respond;
    assert.equal(await x.restore(), false, ending);
    assert.deepEqual(x.calls.opens, [], `${ending}: nothing is opened`);
    assert.equal(x.storage.has(TARGET), false, `${ending}: the target is forgotten`);
    assert.equal(x.visits.readConversationVisit(), null);
  }
  const unreadable = [
    ['the connection is lost', () => { throw new TypeError('Failed to fetch'); }],
    ['the server fails', () => reply({ ok: false }, 500)],
    ['the reply has no thread', () => reply({ ok: true })],
    ['the record names no head', () => reply({ ok: true, thread: record({ headSessionId: '' }) })],
  ];
  for (const [state, respond] of unreadable) {
    x.load(storedThread);
    x.world.respond = respond;
    assert.equal(await x.restore(), true, state);
    assert.deepEqual(x.calls.opens, [[agentId, { threadId, sessionId: 's-remembered' }]],
      `${state}: the conversation opens on what was remembered and its own read settles the head`);
    assert.equal(x.storage.has(TARGET), true, `${state}: the target is kept`);
  }
}));

test('the default landing applies only when nothing stands in the way of the user', () => page(async (x) => {
  x.load(null);
  assert.equal(await x.restore(), false, 'a page that had no conversation open lands on the default');
  assert.deepEqual(x.calls.fetches, []);
  x.load(storedThread);
  x.world.workspace = false;
  assert.equal(await x.restore(), false, 'a workspace missing from the catalog snapshot is not opened through');
  assert.deepEqual(x.calls.fetches, []);
  assert.equal(x.storage.has(TARGET), true, 'a missing snapshot entry is not the target\'s deletion');
  x.load(storedThread);
  x.world.respond = () => { x.world.focused = true; return reply({ ok: true, thread: record() }); };
  assert.equal(await x.restore(), false, 'a click made while the authority was read is the user\'s navigation');
  assert.deepEqual(x.calls.opens, []);
  assert.equal(x.storage.has(TARGET), true);
}));

test('a remembered Session opens as the conversation it now belongs to', () => page(async (x) => {
  const session = { kind: 'session', agentId, sessionId: 's-remembered' };
  x.load(session);
  x.world.thread = threadId;
  assert.equal(await x.restore(), true);
  assert.deepEqual(x.calls.opens, [[agentId, { threadId, sessionId: 's-head' }]],
    'a Session that joined a thread is opened as that thread\'s conversation, like a click resolves it');
  assert.deepEqual(x.calls.switches, []);
  x.load(session);
  x.world.runtime = 'rt-1';
  assert.equal(await x.restore(), true);
  assert.deepEqual(x.calls.switches, ['rt-1'], 'an independent Session is opened through its Runtime');
  assert.deepEqual(x.calls.opens, []);
  x.load(session);
  assert.equal(await x.restore(), false, 'an independent Session without its Runtime has nothing readable to open');
  assert.deepEqual(x.calls.opens, []);
  assert.deepEqual(x.calls.switches, []);
  assert.equal(x.storage.has(TARGET), true, 'it stays remembered for when the Runtime is listed again');
  x.load(session);
  x.world.catalogFails = true;
  x.world.runtime = 'rt-1';
  assert.equal(await x.restore(), true);
  assert.deepEqual(x.calls.switches, ['rt-1'], 'an unreadable thread catalog does not block the Runtime path');
}));
