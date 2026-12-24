import assert from 'node:assert/strict';
import test from 'node:test';
import { Marked } from 'marked';
import { prepareThreadClassicSandbox, withThreadCaseEnv } from './p2-thread-case.js';
import { createThreadHeadPresentation } from '../public/src/modules/thread-head-presentation.js';

const agentId = 'programming-helper';
const threadId = 'wt-a';
const reply = (body) => ({ ok: true, json: async () => body });
const fact = (headSessionId, revision, headViewerAgentId = null) => reply({ ok: true, thread: {
  agentId, threadId, headSessionId, revision, status: 'open', headViewerAgentId,
} });
const body = (sessionId, messages, snapshotAvailable = true) => reply({
  agentId, sessionId, messages, snapshotAvailable, timestamps: messages.map(() => 12345),
});
const entry = (content) => ({ role: 'assistant', content });
async function fixture(probe) {
  const reads = [];
  const liveLoads = [];
  const sidebar = Promise.withResolvers();
  let subscribed;
  await withThreadCaseEnv({
    label: 'thread-head-presentation',
    endpoints: [/^\/protoclaw\/context_handoffs\/compact_and_resume$/],
    globals: { marked: new Marked(), Element: class Element {} },
    fetch(url) {
      if (url === '/protoclaw/threads') return reply({ threads: [] });
      if (!url.endsWith('/presentation') && !url.includes('/session_messages?')
          && !url.endsWith('/compact_and_resume')) return reply({});
      const pending = Promise.withResolvers();
      reads.push({ url, ...pending });
      return pending.promise;
    },
    classic(w) {
      prepareThreadClassicSandbox(w, {
        allAgents: [], focusedAgentId: agentId, currentRuntimeAgentId: 'runtime-a',
        refreshSidebarRuntimeAfterMutation: () => sidebar.promise,
        loadAgentData: async (id) => { liveLoads.push(id); },
      });
      const getElementById = w.document.getElementById.bind(w.document);
      const chat = getElementById('chat-container');
      chat.getElementsByTagName = () => [];
      w.document.getElementById = (id) => id === 'chat-container' ? chat : getElementById(id);
      const events = new EventTarget();
      w.CustomEvent = CustomEvent;
      w.addEventListener = events.addEventListener.bind(events);
      // These cases drive selected-thread reads explicitly; exercise the
      // completion event separately without also scheduling navigation reads.
      w.dispatchEvent = (event) => event.type !== 'claw:conversation-handoff-changed'
        || events.dispatchEvent(event);
      w.ClawFW.SseClient = { subscribeThreadEvents: (_id, handler) => { subscribed = handler; return () => {}; } };
    },
  }, async ({ c, engine }) => {
    const store = engine || await c.load('public/src/modules/thread-store.js');
    const visits = await c.load('public/src/modules/conversation-visit.js');
    const view = await c.load('public/src/modules/session-view-state.js');
    const open = () => visits.selectEditableConversation({ agentId, sessionId: 'a', threadId });
    view.applySessionViewPatch({ identity: { agentId, sessionId: 'a' }, messages: [entry('A')],
      inputRequests: [{ id: 'old' }], connected: true });
    const visit = open();
    store._syncActiveThreadSubscription();
    const indicator = { textContent: '', remove() { this.textContent = ''; } };
    const getElementById = c.window.document.getElementById.bind(c.window.document);
    const anchor = getElementById('chat-context-bar');
    anchor.parentElement = { insertBefore() {} };
    c.window.document.getElementById = (id) => id === 'chat-context-bar' ? anchor
      : id === 'thread-header-indicator' ? indicator : getElementById(id);
    const take = (ending) => {
      const read = reads.shift();
      assert.ok(read?.url.endsWith(ending), `expected ${ending}, got ${read?.url}`);
      return read.resolve;
    };
    const refresh = () => store.refreshThreadPresentation({ force: true });
    const deliverFact = async (response) => {
      take('/presentation')(response);
      await new Promise(setImmediate);
    };
    try {
      await probe({ c, engine: store, view, visits, visit, open, take, refresh, deliverFact, liveLoads, reads,
        event: (event = { type: 'thread.head-advanced', threadId,
          payload: { fromSessionId: 'a', toSessionId: 'b' } }) => subscribed(event),
        releaseSidebar: sidebar.resolve, indicator,
      });
    } finally {
      sidebar.resolve();
      for (const read of reads) read.resolve({ ok: false });
      await new Promise(setImmediate);
    }
  });
}

test('only replacing a displayed generation requests a new viewport landing', async () => {
  const opened = { kind: 'thread', agentId, threadId, loadBaseline: true };
  let visit = opened;
  let displayed = { agentId, sessionId: 'placeholder', hasBody: false };
  const pending = new Map();
  const landings = [];
  const presentation = createThreadHeadPresentation({
    visit: () => visit,
    displayed: () => displayed,
    fetch(url) {
      const sessionId = new URL(url, 'http://local').searchParams.get('sessionId');
      const request = Promise.withResolvers();
      pending.set(sessionId, request);
      return request.promise;
    },
    feedback() {},
    reconcileRuntime() {},
    publish(_visit, { headSessionId }, messages, replacesBaseline) {
      if (replacesBaseline) landings.push(headSessionId);
      displayed = { agentId, sessionId: headSessionId, hasBody: messages.length > 0 };
    },
  });
  const observe = (sessionId, revision) => presentation.reconcile(visit,
    { agentId, threadId, revision, headSessionId: sessionId }, revision);
  const finish = (sessionId, messages) => pending.get(sessionId).resolve(body(sessionId, messages));
  const first = observe('a', 1);
  finish('a', []);
  await first;
  assert.deepEqual(landings, [], 'a placeholder is not the previous generation');

  const b = observe('b', 2);
  const c = observe('c', 3);
  finish('b', [entry('superseded')]);
  await b;
  assert.equal(displayed.sessionId, 'a');
  assert.deepEqual(landings, []);
  finish('c', [entry('C')]);
  await c;
  await observe('c', 3);
  assert.deepEqual(landings, ['c'], 'an accepted empty baseline counts, a duplicate head does not');

  const d = observe('d', 4);
  visit = { ...opened };
  finish('d', [entry('abandoned')]);
  await d;
  assert.equal(displayed.sessionId, 'c');
  assert.deepEqual(landings, ['c'], 'a response from a closed visit cannot request landing');
});

test('selected head paints before sidebar or runtime directory; late live binding does not navigate', () => fixture(async (x) => {
  const original = x.view.captureSessionViewToken();
  let sidebarFinished = false;
  const event = x.event().then(() => { sidebarFinished = true; });
  await x.deliverFact(fact('b', 2));
  assert.equal(x.view.readCurrentSessionViewState().identity.sessionId, 'a');
  assert.deepEqual(x.view.readCurrentSessionViewState().messages, [entry('A')]);
  // The periodic read shares the same body, even while the event waits for the sidebar.
  const done = x.refresh();
  const finishBody = x.take('sessionId=b');
  await x.deliverFact(fact('b', 2));
  finishBody(body('b', [entry('B')]));
  await done;
  assert.equal(sidebarFinished, false);
  const shown = x.view.readCurrentSessionViewState();
  assert.equal(shown.identity.sessionId, 'b');
  assert.equal(shown.messages[0].content, 'B');
  assert.equal(shown.messages[0]._ts, 12345);
  assert.equal(shown.inputRequests.length, 0);
  assert.equal(shown.runtimeId, '');
  assert.equal(x.visits.readConversationVisit(), x.visit);
  assert.equal(x.c.window.getActiveThreadInputTarget().threadId, threadId);
  const commit = await x.c.load('public/src/modules/session-view-commit-host.js');
  assert.equal(commit.commitSessionViewPatch(original, { messages: [entry('stale')] }), false);
  const bind = x.refresh();
  await x.deliverFact(fact('b', 2, 'runtime-b'));
  await bind;
  assert.deepEqual(x.liveLoads, ['runtime-b']);
  assert.equal(x.view.readCurrentSessionViewState().runtimeId, 'runtime-b');
  const retirement = await x.c.load('public/src/modules/runtime-not-found-host.js');
  await retirement.handleCoreResponsesNotFound(original);
  assert.equal(x.view.readCurrentSessionViewState().runtimeId, 'runtime-b', 'old runtime 404 cannot detach its successor');
  assert.equal(x.view.readCurrentSessionViewState().messages[0].content, 'B');
  assert.equal(x.visits.readConversationVisit(), x.visit);
  x.releaseSidebar();
  await event;
}));

test('manual feedback is immediate and reconciles only against the same operation after a lost POST', () => fixture(async (x) => {
  const client = await x.c.load('public/src/modules/manual-thread-handoff.js');
  const traffic = [];
  const pauses = [];
  const notify = () => x.engine.updateThreadHeaderIndicator();
  const submit = operationId => client.submitManualHandoff(threadId, { agentId, sessionId: 'a', operationId }, {
    fetch(url, opts) {
      const pending = Promise.withResolvers();
      traffic.push({ url, opts, ...pending });
      return pending.promise;
    },
    changed: notify,
    signal: () => null,
    pause() { const p = Promise.withResolvers(); pauses.push(p.resolve); return p.promise; },
  }, x.visit);
  const first = submit('op-a');
  assert.match(x.indicator.textContent, /Submitting handoff|正在提交接续/);
  assert.throws(() => submit('op-duplicate'), { code: 'handoff_submission_pending' });
  const post = traffic.shift();
  post.reject(new Error('lost POST response'));
  await new Promise(setImmediate);
  assert.match(x.indicator.textContent, /outcome not confirmed|结果尚未确认/);
  pauses.shift()();
  await new Promise(setImmediate);
  const query = traffic.shift();
  assert.equal(query.url, post.url);
  assert.equal(query.opts.method, 'GET');
  query.resolve({ ok: false, status: 404, json: async () => ({ code: 'handoff_not_found' }) });
  await new Promise(setImmediate);
  pauses.shift()();
  await new Promise(setImmediate);
  const replay = traffic.shift();
  assert.equal(replay.url, post.url);
  assert.deepEqual(replay.opts, post.opts);
  const operation = (state, operationId = 'op-a') => reply({ operation: {
    state, operationId, agentId, threadId, expectedHead: 'a', revision: 2, successorSessionId: 'b',
  } });
  replay.resolve(operation('accepted', 'op-other'));
  await new Promise(setImmediate);
  assert.match(x.indicator.textContent, /outcome not confirmed|结果尚未确认/);
  pauses.shift()();
  await new Promise(setImmediate);
  traffic.shift().resolve(operation('accepted'));
  await new Promise(setImmediate);
  assert.match(x.indicator.textContent, /Relaying context|上下文接续中/);
  pauses.shift()();
  await new Promise(setImmediate);
  traffic.shift().resolve(operation('committed'));
  assert.equal((await first).session.id, 'b');
  assert.equal(x.indicator.textContent, '', 'loading the new baseline shows no header badge');
}));

test('an acknowledged operation with unavailable status pauses and resumes with GET, never a new POST', () => fixture(async (x) => {
  const client = await x.c.load('public/src/modules/manual-thread-handoff.js');
  const traffic = [];
  const accepted = { operationId: 'op-a', threadId, agentId, expectedHead: 'a', state: 'accepted' };
  let recovered = false;
  const host = {
    signal: () => null,
    changed: () => x.engine.updateThreadHeaderIndicator(),
    pause: async () => {},
    async fetch(url, options) {
      traffic.push({ url, method: options.method });
      if (options.method === 'POST') return reply({ operation: accepted });
      if (!recovered) return { ok: false, status: 404, json: async () => ({ code: 'handoff_not_found' }) };
      return reply({ operation: { ...accepted, state: 'committed', revision: 2, successorSessionId: 'b' } });
    },
  };
  await assert.rejects(client.submitManualHandoff(threadId, { agentId, sessionId: 'a', operationId: 'op-a' }, host, x.visit),
    { code: 'handoff_check_paused' });
  assert.match(x.indicator.textContent, /Outcome unconfirmed|结果尚未确认/);
  assert.equal(traffic.filter(r => r.method === 'POST').length, 1);
  recovered = true;
  assert.equal((await client.submitManualHandoff(threadId, { agentId, sessionId: 'a', operationId: 'op-b' }, host, x.visit)).session.id, 'b');
  assert.equal(traffic.at(-1).method, 'GET');
  assert.equal(traffic.at(-1).url, traffic[0].url);
}));

test('a settled handoff is shown to the visit that observed it; a later visit adopts only live state', () => fixture(async (x) => {
  const client = await x.c.load('public/src/modules/manual-thread-handoff.js');
  const traffic = [];
  let respond = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const host = {
    signal: () => null,
    changed: () => x.engine.updateThreadHeaderIndicator(),
    pause: async () => {},
    fetch(url, options) {
      traffic.push({ url, method: options.method });
      return respond(url, options);
    },
  };
  const body = { agentId, sessionId: 'a' };
  const operation = (state, operationId = 'op-a') => reply({ operation: {
    state, operationId, agentId, threadId, expectedHead: 'a', revision: 2, successorSessionId: 'b',
    error: { code: 'service_restarted', message: 'restarted' },
  } });
  const reopen = () => {
    const previous = x.visits.readConversationVisit();
    x.visits.closeConversationVisit();
    const visit = x.open();
    assert.notEqual(visit, previous, 'reopening the same thread is a new visit');
    client.restoreManualHandoff(visit, host);
    return visit;
  };

  // Settled while the first visit was open: it belongs to that visit alone.
  respond = async (_url, options) => options.method === 'POST' ? operation('interrupted') : operation('committed');
  await assert.rejects(client.submitManualHandoff(threadId, { ...body, operationId: 'op-a' }, host, x.visit),
    { code: 'service_restarted' });
  assert.match(x.indicator.textContent, /interrupted by service restart|因服务重启中断/);
  traffic.length = 0;
  const second = reopen();
  await new Promise(setImmediate);
  assert.equal(client.readManualHandoff(second), null);
  assert.equal(traffic.length, 0);
  x.engine.updateThreadHeaderIndicator();
  assert.doesNotMatch(x.indicator.textContent, /interrupted|failed|中断|失败/);

  // An unconfirmed outcome is live state: the visit that opens the thread re-reads the same operation.
  respond = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(client.submitManualHandoff(threadId, { ...body, operationId: 'op-b' }, host, second),
    { code: 'handoff_check_paused' });
  const unconfirmed = Promise.withResolvers();
  respond = () => unconfirmed.promise;
  traffic.length = 0;
  const third = reopen();
  assert.match(x.indicator.textContent, /Submitting handoff|正在提交接续/);
  assert.equal(traffic.length, 1);
  assert.equal(traffic[0].method, 'GET');
  assert.ok(traffic[0].url.endsWith('/op-b'), 'the same operation is checked, never a new submission');
  unconfirmed.resolve(operation('committed', 'op-b'));
  await new Promise(setImmediate);
  assert.equal(client.readManualHandoff(third).phase, 'committed');
  assert.equal(x.indicator.textContent, '', 'loading the new baseline shows no header badge');

  // An operation still in flight is adopted by whichever visit opens the thread, without a request.
  const inFlight = Promise.withResolvers();
  const pollInterval = Promise.withResolvers();
  host.pause = () => pollInterval.promise;
  respond = (_url, options) => options.method === 'POST' ? inFlight.promise : operation('committed', 'op-c');
  traffic.length = 0;
  const running = client.submitManualHandoff(threadId, { ...body, operationId: 'op-c' }, host, third);
  assert.match(x.indicator.textContent, /Submitting handoff|正在提交接续/);
  const fourth = reopen();
  assert.equal(client.readManualHandoff(fourth).phase, 'submitting');
  assert.equal(traffic.length, 1);
  assert.equal(client.readManualHandoff(third), null);
  inFlight.resolve(operation('accepted', 'op-c'));
  await new Promise(setImmediate);
  assert.match(x.indicator.textContent, /Relaying context|上下文接续中/);
  assert.equal(traffic.length, 1, 'adoption adds no request of its own');
  pollInterval.resolve();
  assert.equal((await running).session.id, 'b');
  assert.equal(client.readManualHandoff(fourth).phase, 'committed');
  assert.equal(x.indicator.textContent, '', 'loading the new baseline shows no header badge');
}));

test('manual commit invalidates the selected read without SSE or sidebar', () => fixture(async (x) => {
  x.visits.notifyConversationHandoffChanged('wt-other');
  assert.deepEqual(x.reads, []);
  x.visits.notifyConversationHandoffChanged(threadId);
  await x.deliverFact(fact('b', 2));
  x.take('sessionId=b')(body('b', [entry('B')]));
  await new Promise(setImmediate);
  assert.equal(x.view.readCurrentSessionViewState().identity.sessionId, 'b');
  assert.equal(x.view.readCurrentSessionViewState().messages[0].content, 'B');
}));

test('a newer head supersedes an in-flight body; a late old fact cannot restore it', () => fixture(async (x) => {
  const b = x.refresh();
  await x.deliverFact(fact('b', 2));
  const finishB = x.take('sessionId=b');
  const older = x.refresh();
  const finishOlder = x.take('/presentation');
  const c = x.refresh();
  await x.deliverFact(fact('c', 3));
  finishB(body('b', [entry('B')]));
  finishOlder(fact('b', 2));
  await Promise.all([b, older]);
  assert.equal(x.view.readCurrentSessionViewState().identity.sessionId, 'a');
  x.take('sessionId=c')(body('c', [entry('C')]));
  await c;
  assert.equal(x.view.readCurrentSessionViewState().identity.sessionId, 'c');
  assert.deepEqual(x.reads, []);
}));

test('leave and reopen the same thread; missing body retains old baseline but a real empty body commits', () => fixture(async (x) => {
  const abandoned = x.refresh();
  await x.deliverFact(fact('b', 2));
  const finishAbandoned = x.take('sessionId=b');
  x.visits.closeConversationVisit();
  const reopened = x.open();
  assert.notEqual(reopened, x.visit);
  const refresh = x.refresh();
  await x.deliverFact(fact('b', 2));
  finishAbandoned(body('b', [entry('from old visit')]));
  await abandoned;
  assert.equal(x.view.readCurrentSessionViewState().identity.sessionId, 'a');
  x.take('sessionId=b')(body('b', [], false));
  await refresh;
  assert.equal(x.view.readCurrentSessionViewState().messages[0].content, 'A');
  const retry = x.refresh();
  await x.deliverFact(fact('b', 2));
  x.take('sessionId=b')(body('b', []));
  await retry;
  assert.equal(x.view.readCurrentSessionViewState().identity.sessionId, 'b');
  assert.equal(x.view.readCurrentSessionViewState().messages.length, 0);
}));

test('a failed handoff of the shown head renders the failure badge', () => fixture(async (x) => {
  const failed = reply({ ok: true, thread: {
    agentId, threadId, headSessionId: 'a', revision: 2, status: 'rotation_failed',
    archived: false, handoffStartedAt: 0, headViewerAgentId: 'runtime-a',
  } });
  const done = x.refresh();
  await x.deliverFact(failed);
  await done;
  assert.match(x.indicator.textContent, /上下文接续失败|Context handoff failed/);
  assert.match(x.indicator.className, /failed/);
}));
