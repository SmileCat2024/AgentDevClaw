/* global document, window, MutationObserver, requestAnimationFrame */
import assert from 'node:assert/strict';
import fs from 'node:fs';

const agentId = 'programming-helper';
const threadId = 'wt-browser-continuity';
const oldRuntime = 'rt-b';
const oldSession = 's2';
const nextSession = 's3';
const oldText = 'second session message';
const nextText = 'successor baseline from disk';
const metadata = JSON.parse(fs.readFileSync(new URL('../prebuilt-agents/official/programming-helper/metadata.json', import.meta.url)));
const homeMetadata = JSON.parse(fs.readFileSync(new URL('../prebuilt-agents/official/home/metadata.json', import.meta.url)));

// Network fixture only. The browser runs the real boot graph, navigation,
// polling, input and message rendering against these intentionally ordered reads.
export function createChatContinuityResponses({ scrollCase } = {}) {
  const scrollMessages = scrollCase && Array.from({ length: 42 }, (_, i) => ({
    role: 'user', content: `Scroll probe ${i}`,
  }));
  const scrollSuccessor = scrollCase === 'empty' ? [] : scrollMessages?.slice(scrollCase === 'trimmed' ? 12 : 0);
  const sidebar = Promise.withResolvers();
  const missingCandidate = Promise.withResolvers();
  const candidate = Promise.withResolvers();
  const delivery = Promise.withResolvers();
  const acknowledge = Promise.withResolvers();
  const fixture = { sidebar, missingCandidate, candidate, delivery, acknowledge, retired: false, advanced: false,
    withHome: false, reads: { sidebar: 0, candidate: 0 }, scrollCase, successorLive: false };
  const thread = (advanced) => ({ agentId, threadId, status: 'open', revision: advanced ? 2 : 1,
    headSessionId: advanced ? nextSession : oldSession, sessionIds: advanced ? [oldSession, nextSession] : [oldSession],
    headViewerAgentId: advanced ? (fixture.successorLive ? 'rt-next' : null) : fixture.retired ? null : oldRuntime });
  // The product's default landing: a UI-only workspace every real snapshot has.
  const home = { id: 'home', name: homeMetadata.name, source: 'prebuilt', kind: 'workspace', launchMode: 'ui-only',
    connected: true, status: 'running', parent_id: null, ui: homeMetadata.ui };
  fixture.respond = ({ req, url, send, workspace, viewer }) => {
    const host = { ...workspace, kind: metadata.kind, ui: metadata.ui, threadHost: true,
      sidebar_threads: fixture.retired ? [] : [thread(false)],
      runtime_session_id: null, active_workspace_session_id: null, connected: false, status: 'stopped' };
    const entry = { id: oldRuntime, source: 'child', parent_id: agentId, runtime_session_id: oldRuntime,
      input_accepted: true, connected: true, status: 'running', active_workspace_session_id: oldSession,
      active_workspace_session_title: 'Continuity probe', name: 'Continuity probe',
      workspace_sessions: { activeSessionId: oldSession, sessions: [{ id: oldSession, workspaceAgentId: 'main' }] } };
    const pathname = url.pathname;
    if (pathname === '/protoclaw/get_connected_agents') {
      const live = fixture.retired ? [host] : [host, entry];
      send(fixture.withHome ? [...live, home] : live);
    } else if (pathname === '/api/agents') {
      send({ agents: fixture.retired ? [] : viewer.agents.filter(item => item.id === oldRuntime) });
    } else if (pathname === '/protoclaw/agent_detail') {
      send({ ok: true, agent: url.searchParams.get('agentId') === 'home' ? home : host });
    } else if (pathname === '/protoclaw/prebuilt_sessions') {
      send({ ok: true, sessions: [], activeSessionId: null, sessionTotal: 0, mainTotal: 0, archivedTotal: 0 });
    } else if (pathname === '/protoclaw/threads') {
      const reply = () => send({ ok: true, threads: [thread(fixture.advanced)] });
      if (fixture.advanced) { fixture.reads.sidebar++; void sidebar.promise.then(reply); }
      else reply();
    } else if (pathname === `/protoclaw/threads/${threadId}/presentation`) {
      send({ ok: true, thread: thread(fixture.advanced) });
    } else if (pathname.startsWith(`/api/agents/${oldRuntime}/`) && fixture.retired) {
      send({ error: 'runtime gone' }, 410);
    } else if (scrollCase && pathname === `/api/agents/${oldRuntime}/message-sync`) {
      const version = 'scroll.1';
      send(url.searchParams.get('from') === version ? { messageSync: { kind: 'unchanged', version } }
        : { messageSync: { kind: 'snapshot', version }, messages: scrollMessages, timestamps: scrollMessages.map(() => null) });
    } else if (scrollCase && pathname === '/api/agents/rt-next/message-sync') {
      const messages = [...scrollSuccessor, ...Array.from({ length: 12 }, (_, i) => ({ role: 'assistant', content: `New message ${i}` }))];
      const version = 'successor.1';
      send(url.searchParams.get('from') === version ? { messageSync: { kind: 'unchanged', version } }
        : { messageSync: { kind: 'snapshot', version }, messages, timestamps: messages.map(() => null) });
    } else if (scrollCase && pathname.startsWith('/api/agents/rt-next/')) {
      send(pathname.endsWith('/tools') || pathname.endsWith('/input-requests') ? [] : {});
    } else if (pathname === '/protoclaw/prebuilt_sessions/session_messages' && url.searchParams.get('sessionId') === oldSession) {
      const messages = scrollMessages ?? [{ role: 'user', content: oldText }];
      send({ agentId, sessionId: oldSession, snapshotAvailable: true, messages, timestamps: messages.map(() => null) });
    } else if (pathname === '/protoclaw/prebuilt_sessions/session_messages' && url.searchParams.get('sessionId') === nextSession) {
      const first = ++fixture.reads.candidate === 1;
      const messages = first ? [] : scrollSuccessor ?? [{ role: 'assistant', content: nextText }];
      void (first ? missingCandidate : candidate).promise.then(() => send({
        agentId, sessionId: nextSession, snapshotAvailable: !first, messages, timestamps: messages.map(() => null),
      }));
    } else if (pathname === `/protoclaw/threads/${threadId}/input` && req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        delivery.resolve(JSON.parse(body));
        void acknowledge.promise.then(() => send({ ok: true, deliveryAttempt: { delivered: 0 } }));
      });
    } else if (pathname === '/protoclaw/workspace-files/list' && req.method === 'POST') {
      send({ ok: true, entries: [{ name: 'probe.txt', path: 'probe.txt', kind: 'file', supported: true }] });
    } else if (pathname === '/protoclaw/workspace-files/read' && req.method === 'POST') {
      send({ path: 'probe.txt', kind: 'text', content: 'Continuous file preview' });
    } else if (pathname === '/protoclaw/commands') {
      send({ ok: true, commands: [{ ref: 'skill.grill-me', name: 'grill-me', kind: 'prompt' }] });
    } else if (pathname === '/protoclaw/usage/summary') {
      // Home portal widgets, as the real routes answer an empty day.
      send({ totals: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 }, groups: [] });
    } else if (pathname === '/protoclaw/im_workspace_bundle') {
      send({ workspaceConfig: { lines: [] } });
    } else {
      return false;
    }
    return true;
  };
  return fixture;
}

export async function checkComposerClickWithSkill(browser, url, fixture) {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  const posts = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /\/input$|\/user-turn$|\/capability_invoke$/.test(pathname)) posts.push(pathname);
  });
  try {
    await page.goto(`${url}/?sse=0`);
    await page.waitForFunction(({ agentId, oldSession, threadId }) =>
      window.getThreadForSession?.(agentId, oldSession)?.threadId === threadId,
    { agentId, oldSession, threadId });
    await page.locator(`[data-agent-id="${oldRuntime}"]`).click();
    await page.locator('#chat-container').getByText(oldText, { exact: true }).waitFor();
    const textarea = page.locator('#input-persistent');
    const pill = page.locator('#slash-prompt-bar');
    const button = page.locator('#persistent-action-btn');
    await textarea.fill('/grill-me abc123');
    await page.locator('.slash-menu-item').filter({ hasText: 'skill.grill-me' }).waitFor();
    await textarea.press('Enter');
    await pill.getByText('/grill-me', { exact: true }).waitFor();
    assert.equal(await textarea.inputValue(), 'abc123');
    assert.deepEqual(posts, [], 'selecting a skill is not a send or an invoke');
    await button.click();
    assert.equal(await textarea.inputValue(), '', 'click clears the editor before acknowledgment');
    assert.equal(await pill.count(), 0);
    await page.keyboard.type('X');
    const route = `/protoclaw/threads/${threadId}/input`;
    const acknowledged = page.waitForResponse(response => response.url().endsWith(route));
    assert.deepEqual(await fixture.delivery.promise, {
      text: '/grill-me abc123', source: 'chat-composer', images: [], capabilityActivations: ['skill.grill-me'],
    });
    fixture.acknowledge.resolve();
    await acknowledged;
    await page.getByText(/已暂存|Staged ·/).waitFor();
    assert.equal(await textarea.inputValue(), 'X', 'click leaves the editor ready for the next keystroke');
    assert.deepEqual(posts, [route]);
    assert.deepEqual(errors, []);
    console.log('  click sends the skill with one message; typing before acknowledgment leaves only the new draft');
  } finally {
    fixture.acknowledge.resolve();
    await page.close();
  }
}

export async function checkChatHostContinuity(browser, url, fixture) {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const chat = page.locator('#chat-container');
  const textarea = page.locator('#input-persistent');
  const shown = (text) => chat.getByText(text, { exact: true });
  const lifecycleRefresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  async function checkEditing(expected) {
    assert.deepEqual(await page.evaluate(() => window.__editorProbe.sample()), expected);
    assert.deepEqual(await page.evaluate(() => window.__editorProbe.errors), []);
  }
  try {
    // Disable SSE rather than suppressing a single handler: the presentation
    // must converge when there is no head-advanced frame at all.
    await page.goto(`${url}/?sse=0`);
    await page.waitForFunction(({ agentId, oldSession, threadId }) =>
      window.getThreadForSession?.(agentId, oldSession)?.threadId === threadId,
    { agentId, oldSession, threadId });
    await page.locator(`[data-agent-id="${oldRuntime}"]`).click();
    await shown(oldText).waitFor({ state: 'visible' });
    await page.locator('.rail-button[data-panel="files"]').click();
    const filesPanel = page.locator('#feature-panel.open.body-ready');
    await filesPanel.getByRole('button', { name: 'probe.txt', exact: true }).click();
    const preview = filesPanel.getByText('Continuous file preview', { exact: true });
    await preview.waitFor();
    await textarea.fill('continuous draft');
    await textarea.evaluate(el => el.setSelectionRange(0, 10, 'forward'));
    await preview.evaluate(previewNode => {
      const el = document.getElementById('input-persistent');
      const panel = document.getElementById('feature-panel');
      const files = document.querySelector('#feature-panel-instance-layer > :not(.is-stashed)');
      const ancestors = new Set();
      for (let node = el; node; node = node.parentElement) ancestors.add(node);
      const state = window.__editorProbe = { errors: [], events: [], expectFocus: true, sample: () => ({
        value: el.value, start: el.selectionStart, end: el.selectionEnd, focused: document.activeElement === el,
      }) };
      el.addEventListener('blur', () => { if (state.expectFocus) state.errors.push('unexpected blur'); });
      el.addEventListener('focus', () => { if (!state.expectFocus) state.errors.push('unexpected focus'); });
      for (const event of ['compositionstart', 'compositionupdate', 'compositionend']) {
        el.addEventListener(event, e => state.events.push([event, e.data, e.isTrusted]));
      }
      const observer = new MutationObserver(records => {
        if (records.some(record => [...record.removedNodes].some(node => ancestors.has(node)))) {
          state.errors.push('editor or ancestor removed');
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      state.stop = () => { observer.disconnect(); state.stopped = true; };
      function frame() {
        if (state.stopped) return;
        if (el !== document.getElementById('input-persistent') || !el.isConnected || !el.checkVisibility()) {
          state.errors.push('editor missing, hidden or replaced at paint');
        }
        if (!document.querySelector('#chat-container .message-row')) state.errors.push('empty chat at paint');
        if (!panel.matches('.open.body-ready') || !files.isConnected || files.matches('.is-stashed')
            || !previewNode.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
          state.errors.push(`files panel interrupted at paint: ${panel.className}, connected=${files.isConnected}`);
        }
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    const selected = { value: 'continuous draft', start: 0, end: 10, focused: true };
    await checkEditing(selected);

    fixture.retired = true;
    await page.waitForFunction(() => window.readCurrentSessionViewState?.().runtimeId === '');
    await shown(oldText).waitFor({ state: 'visible' });
    await checkEditing(selected);
    console.log('  runtime gone without succession: same visible editor, selection, focus and baseline');

    // Chromium's native editing pipeline, not JS-dispatched composition events.
    // This does not exercise a user's OS IME/candidate window.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: '接续', selectionStart: 2, selectionEnd: 2 });
    const composing = await page.evaluate(() => window.__editorProbe.sample());
    assert.equal(composing.value, '接续 draft');
    fixture.advanced = true;
    const bodyRead = page.waitForRequest(request => new URL(request.url()).searchParams.get('sessionId') === nextSession);
    const sidebarRead = page.waitForRequest(request => new URL(request.url()).pathname === '/protoclaw/threads');
    // Start a concurrent sidebar refresh explicitly; the visibility handler is
    // deliberately rate-limited and need not start a second sidebar request.
    await page.evaluate(() => { void window.refreshThreads(true); });
    await lifecycleRefresh();
    await Promise.all([bodyRead, sidebarRead]);
    assert.equal(await page.locator('#thread-header-indicator').count(), 0,
      'loading the successor baseline shows no header badge');
    await shown(oldText).waitFor({ state: 'visible' });
    await checkEditing(composing);
    assert.ok(fixture.reads.sidebar > 0, 'sidebar read must be held during publication');
    fixture.missingCandidate.resolve();
    await page.locator('#thread-header-indicator').filter({ hasText: /保留上一代|showing previous session/ }).waitFor();
    await shown(oldText).waitFor({ state: 'visible' });
    await checkEditing(composing);
    const retry = page.waitForRequest(request => new URL(request.url()).searchParams.get('sessionId') === nextSession);
    await lifecycleRefresh();
    await retry;
    const newDirectory = page.waitForRequest(request => new URL(request.url()).pathname === '/protoclaw/workspace-files/list'
      && request.postDataJSON().sessionId === nextSession);
    fixture.candidate.resolve();
    await shown(nextText).waitFor({ state: 'visible' });
    await newDirectory;
    assert.equal(await preview.isVisible(), true, 'the original preview stays open while file requests switch to the new session');
    assert.equal(await shown(oldText).count(), 0);
    assert.equal(await page.evaluate(() => window.readCurrentSessionViewState().identity.sessionId), nextSession);
    await checkEditing(composing);
    assert.deepEqual(await page.evaluate(() => window.__editorProbe.events.map(event => event[0])),
      ['compositionstart', 'compositionupdate'], 'head publication must not end the composition');
    await cdp.send('Input.imeSetComposition', { text: '接续完', selectionStart: 3, selectionEnd: 3 });
    assert.equal(await textarea.inputValue(), '接续完 draft');
    assert.deepEqual(await page.evaluate(() => window.__editorProbe.events.slice(2)),
      [['compositionupdate', '接续完', true]], 'a further update must extend the original composition');
    await cdp.send('Input.insertText', { text: '接续完' });
    assert.equal(await textarea.inputValue(), '接续完 draft');
    const compositionEvents = await page.evaluate(() => window.__editorProbe.events);
    // Chromium emits an untrusted compositionend for this CDP commit; the
    // trusted preedit events and lack of restart are the continuity evidence.
    assert.deepEqual(compositionEvents.filter(([event]) => event === 'compositionend').map(([, data]) => data), ['接续完']);
    await textarea.press('Control+z');
    assert.equal(await textarea.inputValue(), 'continuous draft', 'undo still reaches the pre-handoff draft');
    await textarea.press('Control+Shift+z');
    assert.equal(await textarea.inputValue(), '接续完 draft');
    console.log('  missing snapshot preserves old body; new body paints before sidebar; composition and undo survive');

    await page.evaluate(() => {
      window.__editorProbe.expectFocus = false;
      document.activeElement.blur();
    });
    const reread = page.waitForResponse(response => response.url().endsWith(`/threads/${threadId}/presentation`));
    await lifecycleRefresh();
    await reread;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal((await page.evaluate(() => window.__editorProbe.sample())).focused, false);
    assert.deepEqual(await page.evaluate(() => window.__editorProbe.errors), []);
    await page.evaluate(() => { window.__editorProbe.expectFocus = true; });
    const sent = page.waitForRequest(request => request.method() === 'POST'
      && new URL(request.url()).pathname === `/protoclaw/threads/${threadId}/input`);
    await textarea.fill('abc123');
    await textarea.press('Enter');
    assert.equal(await textarea.inputValue(), '', 'Enter clears the editor before the thread acknowledges');
    await page.keyboard.type('X');
    await sent;
    assert.deepEqual(await fixture.delivery.promise, { text: 'abc123', source: 'chat-composer', images: [] });
    const acknowledged = page.waitForResponse(response => response.url().endsWith(`/threads/${threadId}/input`));
    fixture.acknowledge.resolve();
    await acknowledged;
    await page.getByText(/已暂存|Staged ·/).waitFor();
    assert.equal(await textarea.inputValue(), 'X', 'the previous send leaves only the text typed after Enter');
    assert.deepEqual(await page.evaluate(() => window.__editorProbe.errors), []);
    assert.deepEqual(errors, []);
    console.log('  Enter sends to the thread without a runtime; delayed acknowledgment preserves the next draft');
  } finally {
    fixture.sidebar.resolve();
    fixture.missingCandidate.resolve();
    fixture.candidate.resolve();
    await page.close();
  }
}

// Exercise the production publication/render path, not a direct scroll API.
export async function checkThreadViewportHandoff(browser, url, fixture) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(8000);
  const chat = page.locator('#chat-container');
  const followButton = page.locator('#follow-latest-btn');
  const presentationRead = () => page.waitForResponse(r => r.url().endsWith(`/threads/${threadId}/presentation`));
  const refresh = () => page.evaluate(async () => {
    const { refreshThreadPresentation } = await import('/src/modules/thread-store.js');
    await refreshThreadPresentation({ force: true });
  });
  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const position = () => chat.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop }));
  async function scrollUp() {
    await chat.hover();
    await page.mouse.wheel(0, -500);
    await followButton.waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const el = document.getElementById('chat-container');
      return el.scrollHeight - el.clientHeight - el.scrollTop > 300;
    });
    await frames();
  }
  try {
    await page.goto(`${url}/?sse=0`);
    await page.waitForFunction(({ agentId, oldSession }) => window.getThreadForSession?.(agentId, oldSession),
      { agentId, oldSession });
    await page.locator(`[data-agent-id="${oldRuntime}"]`).click();
    await chat.getByText('Scroll probe 41', { exact: true }).waitFor();
    await scrollUp();
    const reading = await position();
    const blank = fixture.scrollCase === 'empty';
    await page.evaluate((nextSession) => {
      const el = document.getElementById('chat-container');
      const originalRow = el.querySelector('.message-row');
      window.__handoffViewport = new Promise(resolve => {
        const frame = () => {
          if (window.readCurrentSessionViewState().identity?.sessionId !== nextSession) {
            requestAnimationFrame(frame);
            return;
          }
          resolve({ gap: el.scrollHeight - el.clientHeight - el.scrollTop,
            firstRow: el.querySelector('.message-row')?.textContent ?? '',
            hasRows: Boolean(el.querySelector('.message-row')),
            reused: originalRow === el.querySelector('.message-row') });
        };
        requestAnimationFrame(frame);
      });
    }, nextSession);
    fixture.advanced = true;
    const firstRead = page.waitForRequest(r => new URL(r.url()).searchParams.get('sessionId') === nextSession);
    const missing = refresh();
    await firstRead;
    assert.deepEqual(await position(), reading, 'observing a head must not scroll the outgoing body');
    fixture.missingCandidate.resolve();
    await missing;
    assert.deepEqual(await position(), reading, 'an unavailable body must not scroll');

    const commit = refresh();
    fixture.candidate.resolve();
    await commit;
    const firstFrame = await page.evaluate(() => window.__handoffViewport);
    assert.ok(firstFrame.gap <= 1, `successor ${fixture.scrollCase} must start at the bottom: ${firstFrame.gap}px away`);
    assert.equal(firstFrame.hasRows, !blank);
    if (fixture.scrollCase === 'identical') assert.equal(firstFrame.reused, true, 'HTML dedup must not swallow landing');
    if (fixture.scrollCase === 'trimmed') assert.match(firstFrame.firstRow, /Scroll probe 12/);

    if (!blank) {
      await scrollUp();
      const successorReading = await position();
      await refresh();
      await frames();
      assert.deepEqual(await position(), successorReading, 'duplicate head and old settle must not pull the reader down');
    }
    fixture.successorLive = true;
    const bound = presentationRead();
    await refresh();
    await bound;
    await chat.getByText('New message 11', { exact: true }).waitFor();
    await frames();
    const gap = (await position()).gap;
    assert.ok(blank ? gap <= 1 : gap > 300,
      `live attachment must respect the active follow mode after ${fixture.scrollCase}: ${gap}px away`);
    console.log(`  ${fixture.scrollCase} successor: first frame follows; a same-head live attachment respects the current mode`);
  } finally {
    fixture.sidebar.resolve();
    fixture.missingCandidate.resolve();
    fixture.candidate.resolve();
    await page.close();
  }
}

// A reload ends the page, not the conversation: the boot sequence re-opens what
// this page had open, through the same navigation entry as a click and before
// the default landing, which is why the fixture here includes the product's
// `home` workspace. The re-opened conversation is a new visit, so the runtime
// guarantee is asserted on it again rather than inherited from the first.
export async function checkChatReloadContinuity(browser, url, fixture) {
  Object.assign(fixture, { withHome: true, retired: false, advanced: false });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const chat = page.locator('#chat-container');
  const textarea = page.locator('#input-persistent');
  const shown = text => chat.getByText(text, { exact: true });
  const landing = () => page.getByText(/欢迎使用 AgentDevClaw|Welcome to AgentDevClaw/);
  const pageState = () => page.evaluate(() => {
    const view = window.readCurrentSessionViewState?.() || {};
    const el = document.getElementById('input-persistent');
    return {
      runtimeId: view.runtimeId ?? null,
      sessionId: view.identity?.sessionId ?? null,
      rows: document.querySelectorAll('#chat-container .message-row').length,
      editorVisible: !!el && el.isConnected && el.checkVisibility(),
      markedEditor: !!el && el.dataset.reloadProbe === 'kept',
    };
  });
  try {
    await page.goto(`${url}/?sse=0`);
    await page.waitForFunction(({ agentId, oldSession, threadId }) =>
      window.getThreadForSession?.(agentId, oldSession)?.threadId === threadId,
    { agentId, oldSession, threadId });
    await page.locator(`[data-agent-id="${oldRuntime}"]`).click();
    await shown(oldText).waitFor({ state: 'visible' });
    await textarea.evaluate(el => { el.dataset.reloadProbe = 'kept'; });

    // Reload: the page starts again with no in-memory state; only what the
    // navigation owner remembered is left.
    await page.reload();
    await shown(oldText).waitFor({ state: 'visible' });
    await page.waitForFunction(runtime => window.readCurrentSessionViewState?.().runtimeId === runtime, oldRuntime);
    const reopened = await pageState();
    assert.equal(reopened.sessionId, oldSession, 'the conversation is open on the same Session');
    assert.ok(reopened.rows >= 1, 'its body is shown');
    assert.equal(reopened.editorVisible, true, 'its editor is shown');
    assert.equal(reopened.markedEditor, false, 'a reload is a new visit with a new editor, not the previous node');
    assert.equal(await landing().count(), 0, 'the default landing must not take the page');
    console.log('  reload re-opens the conversation as a new visit; the default landing does not take the page');

    await textarea.evaluate(el => { el.dataset.reloadProbe = 'kept'; });
    fixture.retired = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => window.readCurrentSessionViewState?.().runtimeId === '');
    await shown(oldText).waitFor({ state: 'visible' });
    const afterLoss = await pageState();
    assert.equal(afterLoss.markedEditor, true, 'the editor of the re-opened visit is kept');
    assert.equal(afterLoss.editorVisible, true);
    assert.equal(afterLoss.sessionId, oldSession);
    assert.equal(await landing().count(), 0, 'a runtime that disappeared must not navigate');
    assert.deepEqual(errors, []);
    console.log('  runtime gone after a reload: same editor, body retained, no navigation');
  } finally {
    await page.close();
  }
}
