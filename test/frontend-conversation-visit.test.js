import assert from 'node:assert/strict';
import test from 'node:test';
import { Marked } from 'marked';
import { prepareThreadClassicSandbox, seedThreadFacts, withThreadCaseEnv } from './p2-thread-case.js';

for (const isThread of [false, true]) {
  test(`ordinary runtime retirement preserves the open ${isThread ? 'thread' : 'session'} and its editing keys`, async () => {
    const host = { id: 'programming-helper', source: 'prebuilt', kind: 'workspace', ui: { entry: 'home' } };
    const child = { id: 'runtime-a', source: 'child', parent_id: host.id,
      runtime_session_id: 'runtime-a', active_workspace_session_id: 'session-a' };
    const thread = { threadId: 'wt-a', agentId: host.id, headSessionId: 'session-a',
      sessionIds: ['session-a'], status: 'open' };
    host.sidebar_threads = isThread ? [thread] : [];
    const navigations = [];
    await withThreadCaseEnv({
      label: 'conversation-visit',
      globals: { marked: new Marked(), Element: class Element {} },
      fetch: async (url) => {
        if (String(url).split('?')[0].endsWith('/message-sync')) return { ok: false, status: 503 };
        return { ok: true, json: async () => String(url).startsWith('/protoclaw/threads')
        ? { threads: isThread ? [thread] : [] }
        : { agents: [], messages: [], sessions: [], logs: [] } };
      },
      classic(sandbox) {
        prepareThreadClassicSandbox(sandbox, {
          allAgents: [host, child], focusedAgentId: host.id, currentRuntimeAgentId: '',
          getCurrentHostAgentRecord: () => host, getCurrentAgentRecord: () => host,
          getCurrentUnitUi: () => host.ui, isTablessHostSurface: () => true,
          selectWorkspaceSurface: (...args) => navigations.push(args),
        });
        delete sandbox._getSessionInputCacheKey;
        const getElementById = sandbox.document.getElementById.bind(sandbox.document);
        const chat = getElementById('chat-container');
        chat.getElementsByTagName = () => [];
        sandbox.document.getElementById = (id) => id === 'chat-container' ? chat : getElementById(id);
        if (isThread) seedThreadFacts(sandbox, [thread]);
      },
    }, async ({ c }) => {
      // 表面判定已下沉到 workspace-surface-mode：用例直接取真实 owner 模块，
      // 断言面与生产同一份实现（app-ui 不再转发这两个名字）。
      const ui = await c.load('public/src/modules/workspace-surface-mode.js');
      const view = await c.load('public/src/modules/session-view-state.js');
      const switching = await c.load('public/src/modules/runtime-switch-host.js');
      const retirement = await c.load('public/src/modules/runtime-not-found-host.js');
      const ownership = await c.load('public/src/modules/conversation-visit.js');
      const editing = await c.load('public/src/modules/input-composer.js');
      const references = await c.load('public/src/modules/reference-drop-targets.js');
      await c.load('public/src/modules/p2-w2-3a-queue-projection.js');
      const main = await c.load('public/src/app-main.js');
      c.window._getSessionInputCacheKey = main.bridgeApi._getSessionInputCacheKey;
      assert.deepEqual(await switching.switchAgent(child.id), { switched: true });
      const sidebar = await c.load('public/src/modules/agent-snapshot-loader-host.js');
      await sidebar.loadAgents();
      const previous = ownership.readConversationVisit();
      assert.equal(previous?.kind, isThread ? 'thread' : 'session');
      const baseline = [{ role: 'assistant', content: 'Keep this visible' }];
      view.applySessionViewPatch({ messages: baseline, connected: true });
      const token = view.captureSessionViewToken();
      const editingKey = isThread ? 'thread:wt-a' : 'host:programming-helper|session:session-a';
      assert.equal(c.window._getSessionInputCacheKey(), editingKey);
      assert.equal(references.activeReferenceKey(), editingKey);
      await retirement.handleCoreResponsesNotFound(token);
      const after = view.readCurrentSessionViewState();
      assert.equal(after.runtimeId, '');
      assert.equal(after.connected, false);
      assert.equal(after.identity.sessionId, 'session-a');
      assert.equal(after.messages, baseline);
      assert.equal(ownership.readConversationVisit(), previous);
      assert.equal(ui.isChatSurfaceActive(host), true);
      assert.equal(ui.shouldRenderWorkspaceSurface(host), false);
      assert.equal(editing.resolveInputSurfaceMode(editing.readInputSurfaceModeState([], true)), 'persistent');
      assert.equal(c.window._getSessionInputCacheKey(), editingKey);
      assert.equal(references.activeReferenceKey(), editingKey);
      assert.equal(c.window.getActiveThreadInputTarget()?.threadId, isThread ? 'wt-a' : undefined);
      assert.deepEqual(navigations, []);
      await retirement.handleCoreResponsesNotFound(token);
      assert.equal(view.readCurrentSessionViewState().messages, baseline);

      // Leave deliberately, then revisit the same runtime ID. A late 404 from
      // the first access must not detach this new access.
      const surface = await c.load('public/src/modules/workspace-surface-host.js');
      const store = await c.load('public/src/modules/agent-store-state.js');
      store.setAllAgents([host, child]);
      surface.selectWorkspaceSurface(host.id, { skipFeaturePanel: true });
      assert.equal(ownership.readConversationVisit(), null);
      assert.equal(ui.shouldRenderWorkspaceSurface(host), true);
      assert.deepEqual(await switching.switchAgent(child.id), { switched: true });
      await sidebar.loadAgents();
      const reopened = ownership.readConversationVisit();
      assert.notEqual(reopened, previous);
      assert.equal(reopened.key, editingKey);
      await retirement.handleCoreResponsesNotFound(token);
      assert.equal(view.readCurrentSessionViewState().runtimeId, child.id);
      assert.equal(ownership.readConversationVisit(), reopened);
    });
  });
}
