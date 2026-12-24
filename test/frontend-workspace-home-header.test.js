/**
 * 顶栏 chrome 随主视图身份收敛：
 *
 * 用户在对话里切回工作空间首页（selectWorkspaceSurface）后，顶栏是「工作空间
 * 的顶栏」——标题回到工作空间名，不再挂着旧对话的标题；对话状态标签（线程
 * 接续 / 只读）与标题悬停的会话元数据同样属于对话，不得在首页残留。
 *
 * 修复前三条链路各自从不同来源推导、且都回退到不校验视图身份的全局指向：
 *   - 顶栏标题 `_titleForBoundSession` 在 runtime 绑定缺席时回退
 *     `ClawThreads.activeConversation`；
 *   - 线程指示器 `updateThreadHeaderIndicator` 经 `_currentActiveSession` 同样
 *     回退 activeConversation（首页上接续中的线程仍渲染「上下文接力中…」）；
 *   - 标题悬停元数据 `_collectActiveSessionMeta` 在视图身份无会话时回退宿主
 *     active 会话。
 * 本文件锁住「离开对话即收敛」的行为，装载路线同 frontend-conversation-visit。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { Marked } from 'marked';
import { prepareThreadClassicSandbox, seedThreadFacts, withThreadCaseEnv } from './p2-thread-case.js';
import { createStyleDeclaration } from './helpers/dom-style.js';

const PH = 'programming-helper';

function createStubElement(id, { onRemove = null } = {}) {
  const classes = new Set();
  const el = {
    id,
    style: createStyleDeclaration(),
    dataset: {},
    className: '',
    textContent: '',
    innerHTML: '',
    value: '',
    title: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    parentElement: null,
    children: [],
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name); else classes.add(name);
        } else if (force) classes.add(name); else classes.delete(name);
      },
      contains: (name) => classes.has(name),
    },
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    insertAdjacentHTML() {},
    remove() { onRemove?.(el); },
    setAttribute() {},
    removeAttribute() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    matches() { return false; },
    contains() { return false; },
    getElementsByTagName() { return []; },
    getElementsByClassName() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    focus() {},
  };
  return el;
}

/** 顶栏 DOM 夹具：稳定元素表 + 真实 insertBefore/remove 语义（线程/只读指示器按 id 现取）。 */
function createHeaderDocument() {
  const elements = new Map();
  // 动态创建的指示器不在静态节点表里：getElementById 在未插入前必须返回 null，
  // 否则 updateThreadHeaderIndicator 会误以为元素已存在而不插入（真实 DOM 同语义）。
  const dynamicIds = new Set(['thread-header-indicator', 'session-readonly-indicator']);
  const getEl = (id) => {
    if (!elements.has(id)) {
      if (dynamicIds.has(id)) return null;
      elements.set(id, createStubElement(id));
    }
    return elements.get(id);
  };
  const headerRight = getEl('header-right');
  headerRight.insertBefore = (child) => {
    child.parentElement = headerRight;
    elements.set(child.id, child);
  };
  const bar = getEl('chat-context-bar');
  bar.parentElement = headerRight;
  const document = {
    visibilityState: 'visible',
    readyState: 'complete',
    getElementById: (id) => getEl(id),
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement(tag) {
      const el = createStubElement(tag);
      el.remove = () => {
        if (elements.get(el.id) === el) elements.delete(el.id);
      };
      return el;
    },
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
    removeEventListener() {},
    contains() { return false; },
    body: createStubElement('body'),
    head: createStubElement('head'),
    documentElement: createStubElement('html'),
  };
  return { document, elements, titleEl: getEl('current-agent-name') };
}

/** 最小 window 事件总线：模块在模块相注册 claw:session-view-changed 等监听，
 * 沙箱默认 addEventListener 是 no-op；本用例要验证「视图身份变化 → 线程指向
 * 对账」的真实事件链，所以给沙箱装上可派发的监听表。 */
function installWindowEventBus(sandbox) {
  const listeners = new Map();
  sandbox.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  sandbox.removeEventListener = (type, fn) => {
    const list = listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  };
  sandbox.dispatchEvent = (event) => {
    for (const fn of [...(listeners.get(event?.type) || [])]) fn(event);
    return true;
  };
}

test('回到工作空间首页：顶栏标题、线程接续标签与悬停会话元数据随视图身份收敛', async () => {
  const { document, elements, titleEl } = createHeaderDocument();
  const host = {
    id: PH,
    name: '编程小助手',
    source: 'prebuilt',
    kind: 'workspace',
    ui: { entry: 'home', home: { blocks: [] } },
    workspace_sessions: {
      activeSessionId: 'session-a',
      sessions: [{ id: 'session-a', title: '正在进行的对话' }],
    },
  };
  const child = {
    id: 'runtime-a',
    source: 'child',
    parent_id: PH,
    runtime_session_id: 'runtime-a',
    active_workspace_session_id: 'session-a',
    connected: true,
  };
  const thread = {
    threadId: 'wt-a',
    agentId: PH,
    headSessionId: 'session-a',
    sessionIds: ['session-a'],
    status: 'rotating',
    handoffStartedAt: Date.now(),
    title: '会话线程',
  };
  host.sidebar_threads = [thread];

  await withThreadCaseEnv({
    label: 'workspace-home-header',
    globals: {
      marked: new Marked(), Element: class Element {}, document,
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    },
    fetch: async (url) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/message-sync')) return { ok: false, status: 503 };
      if (path === '/protoclaw/threads') return { ok: true, json: async () => ({ ok: true, threads: [thread] }) };
      if (path === '/protoclaw/threads/wt-a/presentation') {
        return { ok: true, json: async () => ({ ok: true, thread: { ...thread, revision: 1, headViewerAgentId: 'runtime-a' } }) };
      }
      return { ok: true, json: async () => ({ ok: true, agents: [], connected: [], messages: [], sessions: [], logs: [] }) };
    },
    classic(sandbox) {
      prepareThreadClassicSandbox(sandbox, {
        allAgents: [host, child],
        focusedAgentId: PH,
        currentRuntimeAgentId: 'runtime-a',
      });
      // ensureSidebarRenderHostSeam 补的最小 chrome 桩会在 classic 相被当作夹具
      // 覆盖回放到 app-main 桥键（真实实现在 app-main 求值期才注册）；删掉它让
      // 真实 updateCurrentAgentChrome 接管（本用例断言顶栏标题）。
      delete sandbox.updateCurrentAgentChrome;
      installWindowEventBus(sandbox);
      seedThreadFacts(sandbox, [thread]);
    },
  }, async ({ c }) => {
    const identity = await c.load('public/src/modules/identity.js');
    const view = await c.load('public/src/modules/session-view-state.js');
    const visit = await c.load('public/src/modules/conversation-visit.js');
    const surface = await c.load('public/src/modules/workspace-surface-host.js');
    const contextBar = await c.load('public/src/modules/chat-context-bar.js');
    const store = await c.load('public/src/modules/thread-store.js');
    await c.load('public/src/app-main.js');

    identity.setViewerSessionBinding('runtime-a', 'session-a');
    visit.selectEditableConversation({ agentId: PH, sessionId: 'session-a', threadId: 'wt-a' });
    view.applySessionViewPatch({ identity: { agentId: PH, sessionId: 'session-a' } });
    c.window.ClawThreads.activeConversation = {
      agentId: PH, threadId: 'wt-a', sessionId: 'session-a', runtimeId: 'runtime-a', wasHead: true,
    };
    await store.refreshThreadPresentation({ force: true });
    c.window.updateCurrentAgentChrome();
    c.window.updateThreadHeaderIndicator();

    // 对话中：标题是会话标题，接续标签在位，悬停元数据指向该会话。
    assert.equal(titleEl.textContent, '正在进行的对话');
    assert.ok(elements.get('thread-header-indicator'), '对话中应有线程接续标签');
    assert.match(String(elements.get('thread-header-indicator').textContent), /接力/);
    assert.equal(contextBar._collectActiveSessionMeta()?.activeSessionId, 'session-a');

    // 切回工作空间首页（无 archive / 无退出意图，是普通导航落点）。
    surface.selectWorkspaceSurface(PH, { skipFeaturePanel: true });

    assert.equal(view.readCurrentSessionViewState().identity.sessionId, '', '首页视图身份不携带会话');
    assert.equal(titleEl.textContent, '编程小助手', '顶栏标题回到工作空间名');
    assert.equal(elements.get('thread-header-indicator'), undefined, '接续标签随对话退场');
    assert.equal(c.window.ClawThreads.activeConversation, null, '全局线程指向随视图身份收敛');
    assert.equal(contextBar._collectActiveSessionMeta(), null, '首页悬停标题不得弹旧对话元数据');
  });
});

test('停在对话里（含接续退役窗口：runtime 态清空、视图身份仍在会话）：顶栏保持对话信息', async () => {
  const { document, elements, titleEl } = createHeaderDocument();
  const host = {
    id: PH,
    name: '编程小助手',
    source: 'prebuilt',
    kind: 'workspace',
    ui: { entry: 'home', home: { blocks: [] } },
    workspace_sessions: {
      activeSessionId: 'session-a',
      sessions: [{ id: 'session-a', title: '正在进行的对话' }],
    },
  };
  const thread = {
    threadId: 'wt-a', agentId: PH, headSessionId: 'session-a', sessionIds: ['session-a'],
    status: 'rotating', handoffStartedAt: Date.now(), title: '会话线程',
  };
  await withThreadCaseEnv({
    label: 'workspace-home-header-retirement',
    globals: { marked: new Marked(), Element: class Element {}, document },
    fetch: async (url) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/message-sync')) return { ok: false, status: 503 };
      if (path === '/protoclaw/threads') return { ok: true, json: async () => ({ ok: true, threads: [thread] }) };
      if (path === '/protoclaw/threads/wt-a/presentation') {
        return { ok: true, json: async () => ({ ok: true, thread: { ...thread, revision: 1, headViewerAgentId: 'runtime-a' } }) };
      }
      return { ok: true, json: async () => ({ ok: true, agents: [], connected: [], messages: [], sessions: [], logs: [] }) };
    },
    classic(sandbox) {
      prepareThreadClassicSandbox(sandbox, {
        allAgents: [host],
        focusedAgentId: PH,
        currentRuntimeAgentId: '',
      });
      delete sandbox.updateCurrentAgentChrome;
      seedThreadFacts(sandbox, [thread]);
    },
  }, async ({ c }) => {
    const view = await c.load('public/src/modules/session-view-state.js');
    const visit = await c.load('public/src/modules/conversation-visit.js');
    const store = await c.load('public/src/modules/thread-store.js');
    await c.load('public/src/app-main.js');

    visit.selectEditableConversation({ agentId: PH, sessionId: 'session-a', threadId: 'wt-a' });
    view.applySessionViewPatch({ identity: { agentId: PH, sessionId: 'session-a' } });
    c.window.ClawThreads.activeConversation = {
      agentId: PH, threadId: 'wt-a', sessionId: 'session-a', runtimeId: '', wasHead: true,
    };
    await store.refreshThreadPresentation({ force: true });
    c.window.updateCurrentAgentChrome();
    c.window.updateThreadHeaderIndicator();

    assert.equal(titleEl.textContent, '正在进行的对话', '视图身份仍在会话：标题不变');
    assert.ok(elements.get('thread-header-indicator'), '等待重绑窗口的接续标签保留');
  });
});
