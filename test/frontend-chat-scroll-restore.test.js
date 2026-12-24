/**
 * Tests for the reading-position contract owned by chat-viewport.js.
 *
 * ADR-0064：视口状态按对话键归属，且阅读位置只在记录它的那一代正文内有效。
 * 阅读位置只有一份记录（`{ generation, anchor }`），由 chat-viewport 独占持有：
 *
 *   - 离开对话时 `commitChatReadingPosition()` 提交；
 *   - 到达对话时 `openChatReadingPosition(sessionId)` 恢复，并同时决定跟随模式；
 *   - 视图缓存只承载会话正文，不含任何视口状态。
 *
 * 这里钉住的行为：上翻后离开再回来恢复到同一行与偏移、跟随时离开不留记录、
 * 代次不一致视为无效、迟到的保存被拒绝、记录容量上限与淘汰、缓存未命中不泄漏
 * 待恢复值，以及渲染端消费待恢复锚点并在替换内容之后立即摆位。同一对话内的
 * 标签往返（app-ui 的 setPreferredUnitMode）走同样两个动作。
 *
 * 装载路线（P4 T2 批次）：chat-viewport 已迁 ESM，经 withP2EsmCase 的 `c.load`
 * 真实 import；classic 相仍装真实 switchAgent 宿主（app-main 的
 * createRuntimeSwitchHost）+ 分发器。视口状态仍是 app-core 的 owner 面：本夹具
 * 用 chatSurface 宿主把同一批字段转发到本地 bag，classic 侧裸读写语义不变。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { installRuntimeSwitch } from './helpers/runtime-switch.js';

const mainSource = fs.readFileSync(new URL('../public/src/app-main.js', import.meta.url), 'utf8');
const appUiSource = fs.readFileSync(new URL('../public/src/app-ui.js', import.meta.url), 'utf8');
const rendererSource = fs.readFileSync(new URL('../public/src/modules/chat-renderer.js', import.meta.url), 'utf8');
const CHAT_VIEWPORT = 'public/src/modules/chat-viewport.js';
const CONVERSATION_VISIT = 'public/src/modules/conversation-visit.js';
const HOST_ID = 'programming-helper';
const ROW_HEIGHT = 100;
const VIEWPORT_HEIGHT = 400;

/**
 * Minimal chat container with browser-style scrollTop clamping:
 * scrollTop is always clamped to [0, scrollHeight - clientHeight].
 */
function createFakeContainer() {
  const container = {
    _scrollTop: 0,
    _rows: [],
    _listeners: new Map(),
    clientHeight: VIEWPORT_HEIGHT,
    clientTop: 0,
    scrollHeight: VIEWPORT_HEIGHT,
    // 锚点按视觉位置选行：容器要像真实元素一样提供矩形（本夹具里容器与行
    // 共用坐标原点，矩形的 top 恒为 0）。
    getBoundingClientRect() {
      return {
        top: 0, bottom: container.clientHeight,
        left: 0, right: 0, width: 0, height: container.clientHeight,
      };
    },
    addEventListener(type, listener) { container._listeners.set(type, listener); },
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll(selector) {
      return selector === '.message-row' ? container._rows : [];
    },
    // getChatViewportMetrics 用活集合数行（流式期间每帧调用，不分配列表）。
    getElementsByClassName(name) {
      return name === 'message-row' ? container._rows : [];
    },
  };
  Object.defineProperty(container, 'scrollTop', {
    get() { return container._scrollTop; },
    set(value) {
      container._scrollTop = Math.max(
        0,
        Math.min(Number(value) || 0, container.scrollHeight - container.clientHeight),
      );
    },
  });
  return container;
}

/** 视口顶部的消息行序号与偏移——阅读位置的语义表达（不是像素值）。 */
function topVisibleRow(container) {
  const top = container.scrollTop;
  for (let i = 0; i < container._rows.length; i += 1) {
    const row = container._rows[i];
    if (row.offsetTop + row.offsetHeight > top) {
      return { rowIdx: i, offset: top - row.offsetTop };
    }
  }
  return null;
}

function bottomTop(container) {
  return Math.max(0, container.scrollHeight - container.clientHeight);
}

async function withHandoffHarness({ cache = {}, hostId = HOST_ID } = {}, fn) {
  const container = createFakeContainer();
  // 跟随按钮：模块在求值期经 document.getElementById 取到它（避让定位 observer
  // 在本夹具里因缺少 .main-content 而保持空操作）。
  const followLatestButton = {
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    innerHTML: '',
  };
  const calls = {
    saveCurrentRuntimeToCache: [],
    resetRuntimeStatusForSwitch: 0,
    applySessionViewPatch: [],
    renderMainView: [],
  };

  // Timer / rAF capture so settlement can be pumped deterministically.
  const timers = new Map();
  let timerSeq = 1;
  const rafCallbacks = new Map();
  const rafOrder = [];
  let rafSeq = 1;

  // 晚绑定引用：globals 在 case 建立时就要就绪，而 sandbox / 模块命名空间
  // 要到 classic 相与 async 相才可得。
  const refs = { window: null, viewport: null, storage: null };
  const viewportState = {
    followLatestEnabled: true,
    // 过程显隐的唯一槽（生产里是 app-core 全局偏好 ↔ 偏好的投影，本夹具不装载
    // app-core，classic 侧与 chatSurface 宿主共用这一个值）。
    showChatProcess: false,
    suppressFollowScrollEvent: false,
    lastManualScrollIntentAt: 0,
    _progScrollCooldownUntil: 0,
    followLatestEntryUntil: 0,
    chatViewportObserversReady: false,
    chatViewportObserverSuppressDepth: 0,
    chatViewportObserverQuietUntil: 0,
    chatViewportMutationObserver: null,
    chatViewportResizeObserver: null,
    chatViewportSettlementToken: 0,
    chatViewportSettlementRaf: 0,
    chatViewportSettlementTimer: null,
    chatViewportSettlementContext: null,
    chatViewportFollowRaf: 0,
    chatViewportFollowToken: 0,
    chatViewportFollowTransition: '',
    assemblySideRailRevealTimer: null,
  };
  // chatSurface / assemblyUi 的宿主面：读写实时转发到本夹具的 bag（与 classic
  // 侧裸读写的沙箱属性是同一份存储）。
  const stateHost = new Proxy({}, {
    get: (_target, key) => viewportState[key],
    set: (_target, key, value) => { viewportState[key] = value; return true; },
    has: () => true,
  });

  const layOutRows = (count) => {
    container._rows = Array.from({ length: count }, (_, i) => {
      const row = {
        offsetTop: i * ROW_HEIGHT, offsetHeight: ROW_HEIGHT,
        classList: { contains: () => false },
      };
      // 行的视觉位置随容器滚动（本夹具容器与行共用坐标原点，故不减 originGap）
      row.getBoundingClientRect = () => {
        const top = row.offsetTop - container.scrollTop;
        return {
          top, bottom: top + row.offsetHeight,
          left: 0, right: 0, width: 0, height: row.offsetHeight,
        };
      };
      return row;
    });
    container.scrollHeight = count > 0 ? count * ROW_HEIGHT : container.clientHeight;
  };

  // 会话视图消息的真源是 session-view-storage 模块：夹具对消息的读取与写入
  // 都落到同一模块实例上，不在沙箱上另存一份。
  const messagesInView = () => refs.storage.currentMessages;
  const setMessagesInView = (messages) => { refs.storage.setCurrentMessages(messages); };
  const applySessionViewPatchToMessages = (patch) => setMessagesInView(patch.messages.slice());

  // Chat height is driven by the message count (rows are uniform).
  // renderCurrentMainView mirrors the real render(): the empty-state branch
  // rebuilds the DOM WITHOUT notifying (no lock); the full branch consumes the
  // pending reading anchor, applies it against the rebuilt rows, then notifies
  // with that anchor as the position to keep.
  const renderChatFromMessages = () => {
    const sandbox = refs.window;
    const rows = messagesInView().length;
    layOutRows(rows);
    calls.renderMainView.push(sandbox.currentRuntimeAgentId);
    if (rows === 0) return; // real render() empty branch: no notify, no lock
    const savedAnchor = refs.viewport.consumePendingChatViewportAnchor();
    const shouldFollow = sandbox.followLatestEnabled;
    const renderAnchor = shouldFollow ? null : savedAnchor;
    if (renderAnchor) refs.viewport.applyChatViewportAnchor(renderAnchor);
    refs.viewport.notifyChatViewportMutation({
      reason: 'render-full',
      shouldFollow,
      preserveAnchor: renderAnchor,
      // An anchored rebuild re-asserts the row position applied above; without
      // an anchor there is no second pixel channel to register a value on.
      preserveTop: shouldFollow || !renderAnchor ? null : container.scrollTop,
      forceSnap: shouldFollow,
      allowChase: false,
    });
  };

  const fakeGlobals = {
    console,
    Date,
    JSON,
    Math,
    Promise,
    Map,
    Set,
    Number,
    Object,
    Array,

    setTimeout(callback) {
      const id = timerSeq++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) {
      const id = rafSeq++;
      rafCallbacks.set(id, callback);
      rafOrder.push(id);
      return id;
    },
    cancelAnimationFrame(id) {
      rafCallbacks.delete(id);
      const index = rafOrder.indexOf(id);
      if (index >= 0) rafOrder.splice(index, 1);
    },

    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },

    document: {
      getElementById: (id) => {
        if (id === 'chat-container') return container;
        if (id === 'follow-latest-btn') return followLatestButton;
        return null;
      },
      body: { contains: () => true },
      createElement: () => ({ style: {}, classList: { add() {}, contains: () => false } }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElementNS: () => ({ style: {}, classList: { add() {}, contains: () => false } }),
    },

    followLatestButton,
    createP2BootstrapChatSurfaceHost: () => stateHost,
    createP2BootstrapAssemblyHost: () => stateHost,
    // chat-row-visibility（chat-viewport 的 import 链）读 domRefs.container。
    createP2BootstrapDomHost: () => ({ container }),

    escapeHtml: (value) => String(value),
    t: (key) => key,

    // ── app-main.js module state ──
    focusedAgentId: HOST_ID,
    currentRuntimeAgentId: 'boot',
    readOnlyMode: false,
    currentWorkspaceArtifactDetail: null,
    currentWorkspaceDocsetDetail: null,
    currentProjectDocsetOpen: false,
    currentProjectRequirementEdit: null,
    currentProjectDocsetPage: 'requirement',
    currentWorkspaceTab: 'chat',
    _lastRenderedChatSig: '',
    lastRenderedWorkspaceHtml: '',
    _switchEpoch: 0,
    _navigationGuardEpoch: 0,
    pendingSwitchTarget: null,
    _recentlyFinishedRuntimes: new Set(),
    _agentCallActive: new Map(),

    // ── switchAgent dependencies ──
    bumpNavigationGuard: () => {},
    closeAgentContextMenu: () => {},
    // A host record whose runtime is the requested id, so navigation selects an
    // editable conversation under the host agent exactly like the real app.
    findAgentByIdentity: (id) => ({ id: hostId, runtimeId: id, source: 'prebuilt' }),
    // switchAgent's remote read-only branch (ADR-0008 Phase 1) consults this
    // namespace check when no local record matches the requested id.
    isRemoteNamespaceAgentId: (value) => String(value || '').startsWith('remote:'),
    getLogicalAgentId: (agent) => agent?.parent_id || agent?.id || null,
    isWorkspaceSurfaceUnit: () => false,
    isWorkspaceHostUnit: () => false,
    _storeVisibleSessionInputDraft: () => {},
    saveCurrentRuntimeToCache: (runtimeId) => {
      calls.saveCurrentRuntimeToCache.push(runtimeId);
    },
    resetRuntimeStatusForSwitch: () => { calls.resetRuntimeStatusForSwitch += 1; },
    activateUserCollapseStateForContext: () => {},
    // 缓存条目只承载正文：没有跟随模式，也没有像素值。
    restoreRuntimeFromCache: (runtimeId) => {
      const cached = cache[runtimeId];
      if (!cached) return null;
      setMessagesInView(cached.messages ? cached.messages.slice() : []);
      return { ok: true };
    },
    renderCurrentMainView: renderChatFromMessages,
    renderFeaturePanel: () => {},
    applySessionViewPatch: (patch) => {
      calls.applySessionViewPatch.push(patch);
      if (patch && Array.isArray(patch.messages)) {
        applySessionViewPatchToMessages(patch);
      }
    },
    getEmptyOverviewSnapshot: () => ({}),
    getEmptyTodoPlan: () => ({}),
    renderAgentList: () => {},
    normalizeAgentIdentity: (value) => String(value || '').trim(),
    resolveNotificationCallingState: () => false,
    _markAgentCallStartedForNotify: () => {},
    _syncPersistentActionButton: () => {},
    _deriveRuntimeSessionIdFromAgents: (runtimeId) => (runtimeId ? `sess-${runtimeId}` : ''),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    loadAgentData: async () => {},
    loadAgents: async () => {},
  };

  return withP2EsmCase({
    classic: (sandbox) => {
      // 计时器 / rAF 已在 globals 里（沙箱与主 realm 同一份队列）。
      // 视口域现在静态依赖 app-core（表面判定经 workspace-surface-mode），
      // `currentRuntimeAgentId` 的桥键由 app-core 自己注册：这里不能再手工
      // defineKey（同键重复注册会抛错），初值改在模块装载后经 owner setter 写入。
      // 视口状态字段：classic 侧裸读写与 chatSurface 宿主共用 viewportState bag。
      for (const key of Object.keys(viewportState)) {
        Object.defineProperty(sandbox, key, {
          get: () => viewportState[key],
          set: (value) => { viewportState[key] = value; },
          configurable: true,
        });
      }
      refs.window = sandbox;
      // 分发器先于一切注册 data-action 的模块（markdown-utils 求值期注册动作）。
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      // 真实 switchAgent 宿主（app-main 的 createRuntimeSwitchHost）。
      installRuntimeSwitch(sandbox);
    },
    globals: fakeGlobals,
  }, async (c) => {
    const viewport = await c.load(CHAT_VIEWPORT);
    const visit = await c.load(CONVERSATION_VISIT);
    refs.viewport = viewport;
    const sandbox = c.window;
    refs.window = sandbox;
    // 生产里这一步是启动事务选中的运行时；视口域经 owner 活绑定读它，写入口仍
    // 是桥键（switchAgent 的宿主 shim 写 `currentRuntimeAgentId`）。
    const orchestration = await c.load('public/src/modules/orchestration-state.js');
    orchestration.setCurrentRuntimeAgentId(fakeGlobals.currentRuntimeAgentId ?? null);
    // 会话视图消息的真源是 session-view-storage 模块：夹具经这一份实例读写
    // 消息，用例改消息走 c.injectState('session-view-storage', 'currentMessages', …)。
    refs.storage = await c.load('public/src/modules/session-view-storage.js');
    await c.injectState('session-view-storage', 'currentMessages', fakeGlobals.currentMessages ?? []);

    const flushTimers = () => {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach((callback) => callback());
    };
    const pumpFrame = () => {
      const ids = rafOrder.splice(0);
      ids.forEach((id) => {
        const callback = rafCallbacks.get(id);
        rafCallbacks.delete(id);
        if (callback) callback();
      });
    };
    // notifyChatViewportMutation schedules setTimeout(0) → rAF(settle); settle
    // needs two stable metric frames before applying the anchor.
    const settleViewport = async (pendingSwitch = null) => {
      if (pendingSwitch) await pendingSwitch; // allow microtasks to drain
      flushTimers();
      for (let frame = 0; frame < 6; frame += 1) pumpFrame();
    };
    const switchAgent = (runtimeId) => sandbox.switchAgent(runtimeId);
    /**
     * Simulate the user scrolling up: a manual scroll interrupts follow-latest,
     * then the container sits at the requested pixel position.
     */
    const scrollUpTo = (top) => {
      sandbox.followLatestEnabled = false;
      container.scrollTop = top;
    };
    /**
     * Open an editable conversation through the real visit token. Without a
     * threadId the conversation key is the Session's own identity; with one it
     * is the thread's key (shared across that thread's Sessions).
     */
    const openConversation = (sessionId, { threadId } = {}) => visit.selectEditableConversation({
      agentId: HOST_ID, sessionId, ...(threadId ? { threadId } : {}), readOnly: false,
    });

    return fn({
      c, sandbox, viewport, visit, switchAgent, container, calls, settleViewport, flushTimers,
      openConversation, renderChatFromMessages, layOutRows, scrollUpTo,
    });
  });
}

/**
 * app-ui 的 setPreferredUnitMode 是标签切换的入口（同一对话内换标签）。取其真实
 * 函数体切片放进沙箱：阅读位置两个动作与状态写入经参数注入，对应生产里的模块
 * 导入与状态槽；currentWorkspaceTab 仍是沙箱全局，读写同一处。
 */
function loadSetPreferredUnitMode(sandbox, viewport) {
  const start = appUiSource.indexOf('function setPreferredUnitMode(');
  const end = appUiSource.indexOf('\nexport function refreshVisibleWorkspacePanelData(', start);
  assert.ok(start > 0 && end > start, 'setPreferredUnitMode must exist in app-ui.js');
  const factory = vm.runInContext([
    '(function (commitChatReadingPosition, openChatReadingPosition, getUnitPreferenceKey,',
    '  setCurrentWorkspaceTab, unitModePreferences, appUiState, refreshVisibleWorkspacePanelData) {',
    appUiSource.slice(start, end),
    'return setPreferredUnitMode;',
    '})',
  ].join('\n'), sandbox);
  return factory(
    viewport.commitChatReadingPosition,
    viewport.openChatReadingPosition,
    () => null,
    (mode) => { sandbox.currentWorkspaceTab = mode; },
    {},
    {},
    () => {},
  );
}

test('a scroll pause captures once, and the position survives leaving and coming back', async () => {
  const cache = {
    A: { messages: Array.from({ length: 30 }, (_, i) => `a${i}`) },
    B: { messages: Array.from({ length: 8 }, (_, i) => `b${i}`) },
  };
  await withHandoffHarness({ cache }, async (h) => {
    await h.settleViewport(h.switchAgent('A'));
    // 上翻到第 10 行、行内偏移 40px（手动滚动即退出跟随）。
    h.scrollUpTo(10 * ROW_HEIGHT + 40);
    assert.deepEqual(topVisibleRow(h.container), { rowIdx: 10, offset: 40 });

    let scans = 0;
    const query = h.container.querySelectorAll;
    h.container.querySelectorAll = (selector) => { scans += 1; return query(selector); };
    const onScroll = h.container._listeners.get('scroll');
    h.container.scrollTop = 10 * ROW_HEIGHT + 10;
    onScroll();
    h.container.scrollTop = 10 * ROW_HEIGHT + 40;
    onScroll();
    assert.equal(scans, 0, 'continuous scroll must not scan historical rows');
    h.flushTimers();
    assert.equal(scans, 1, 'a scroll pause captures exactly once');

    // 离开：switchAgent 先提交再改页面身份。
    await h.settleViewport(h.switchAgent('B'));
    assert.equal(h.sandbox.followLatestEnabled, true, 'B has no record, so it follows');
    assert.equal(h.container.scrollTop, bottomTop(h.container), 'B lands at its bottom');

    // 回来：恢复同一行与偏移。
    await h.settleViewport(h.switchAgent('A'));
    assert.equal(h.sandbox.followLatestEnabled, false, 'a recorded position leaves follow mode');
    assert.deepEqual(topVisibleRow(h.container), { rowIdx: 10, offset: 40 });
  });
});

test('leaving while following latest leaves no record, so coming back lands at the bottom', async () => {
  const cache = {
    A: { messages: Array.from({ length: 30 }, (_, i) => `a${i}`) },
    B: { messages: Array.from({ length: 8 }, (_, i) => `b${i}`) },
  };
  await withHandoffHarness({ cache }, async (h) => {
    await h.settleViewport(h.switchAgent('A'));
    h.scrollUpTo(10 * ROW_HEIGHT + 40); // 上翻过
    h.container.scrollTop = bottomTop(h.container);
    // Returning to the very bottom re-enables following, as the real follow
    // logic does when the user scrolls back down.
    h.viewport.setFollowLatest(true, { behavior: 'auto' });
    assert.equal(h.sandbox.followLatestEnabled, true);

    await h.settleViewport(h.switchAgent('B'));
    await h.settleViewport(h.switchAgent('A'));

    assert.equal(h.sandbox.followLatestEnabled, true, 'no record means follow latest');
    assert.equal(h.container.scrollTop, bottomTop(h.container), 'sits at the bottom');
    assert.deepEqual(topVisibleRow(h.container), { rowIdx: 26, offset: 0 });
  });
});

test('inside one conversation, a tab round trip restores the reading position', async () => {
  const cache = { A: { messages: Array.from({ length: 30 }, (_, i) => `a${i}`) } };
  await withHandoffHarness({ cache }, async (h) => {
    await h.settleViewport(h.switchAgent('A'));
    const switchTab = loadSetPreferredUnitMode(h.sandbox, h.viewport);

    // 上翻到第 10 行、行内偏移 40px，然后离开聊天标签：这次离开自己提交阅读位置。
    h.scrollUpTo(10 * ROW_HEIGHT + 40);
    switchTab('overview', null);
    assert.equal(h.sandbox.currentWorkspaceTab, 'overview');
    // 离开期间聊天正文被替换，容器回到顶部。
    h.container.scrollTop = 0;

    // 回到聊天标签：按记录恢复同一行与偏移。
    switchTab('chat', null);
    h.renderChatFromMessages();
    await h.settleViewport();
    assert.equal(h.sandbox.followLatestEnabled, false, 'a recorded position leaves follow mode');
    assert.deepEqual(topVisibleRow(h.container), { rowIdx: 10, offset: 40 });

    // 回到底部（跟随最新）后再往返：不留记录，回来仍落在底部。
    h.viewport.setFollowLatest(true, { behavior: 'auto' });
    h.container.scrollTop = bottomTop(h.container);
    switchTab('overview', null);
    switchTab('chat', null);
    assert.equal(h.sandbox.followLatestEnabled, true, 'no record means follow latest');
    assert.equal(h.viewport.consumePendingChatViewportAnchor(), null, 'nothing is left to restore');
  });
});

test('entering a runtime without an editable conversation still resets process visibility', async () => {
  // 原语义保留：过程显隐的全局槽在进入运行时被置 false。可编辑对话（编程小助手）
  // 例外——它的显隐来自自己的记录，重置会用全局开关覆盖对话偏好。
  await withHandoffHarness({ hostId: 'agent-studio', cache: { R: { messages: Array.from({ length: 8 }) } } }, async (h) => {
    h.sandbox.showChatProcess = true;
    await h.settleViewport(h.switchAgent('R'));
    assert.equal(h.visit.readConversationVisit(), null, '该运行时没有可编辑对话');
    assert.equal(h.sandbox.showChatProcess, false, '没有可编辑对话的运行时进入后仍隐藏过程');
  });
});

test('a record captured under the other process layout is not reused, so the view follows', async () => {
  // 显示偏好容量（8）大于阅读记录容量（4）：偏好被淘汰后锚点还在，但它是在展开过的
  // 布局上采集的，隐藏布局里套用它会落错行。显隐不一致即视为无效记录。
  await withHandoffHarness({}, (h) => {
    h.openConversation('sess-A');
    h.layOutRows(30);
    h.viewport.openChatReadingPosition('sess-A');
    h.sandbox.showChatProcess = true; // 展开过程后上翻
    h.scrollUpTo(10 * ROW_HEIGHT + 40);
    h.viewport.commitChatReadingPosition();

    // 偏好被淘汰：该对话回到默认隐藏，锚点仍在。
    h.sandbox.showChatProcess = false;
    h.layOutRows(30);
    h.viewport.openChatReadingPosition('sess-A');
    assert.equal(h.sandbox.followLatestEnabled, true, '布局不同则不使用锚点，回到跟随最新');
    assert.equal(h.viewport.consumePendingChatViewportAnchor(), null, '没有待恢复锚点');

    // 同一对话、同一布局下记录仍有效。
    h.sandbox.showChatProcess = true;
    h.layOutRows(30);
    h.viewport.openChatReadingPosition('sess-A');
    assert.equal(h.sandbox.followLatestEnabled, false);
    assert.deepEqual(
      h.viewport.consumePendingChatViewportAnchor(),
      { mode: 'anchor', rowIdx: 10, offset: 40, scrollTop: 1040 },
    );
  });
});

test('a record whose generation is not the opened Session is invalid, so the view follows', async () => {
  const cache = {
    A: { messages: Array.from({ length: 30 }, (_, i) => `old${i}`) },
    B: { messages: Array.from({ length: 8 }, (_, i) => `b${i}`) },
    C: { messages: Array.from({ length: 30 }, (_, i) => `new${i}`) },
  };
  await withHandoffHarness({ cache }, async (h) => {
    // 线程对话：键是线程号，跨代不变（换头前后是同一个键）。
    h.openConversation('sess-old', { threadId: 'wt-1' });
    h.layOutRows(30);
    h.viewport.openChatReadingPosition('sess-old');
    h.scrollUpTo(6 * ROW_HEIGHT + 25);
    h.viewport.commitChatReadingPosition();

    // 换到线程的另一代正文：同键、不同代次 -> 记录无效。
    h.openConversation('sess-new', { threadId: 'wt-1' });
    h.layOutRows(30);
    h.viewport.openChatReadingPosition('sess-new');
    assert.equal(h.sandbox.followLatestEnabled, true, 'a record from the previous generation is not reused');

    // 换回老代次则记录重新有效。
    h.openConversation('sess-old', { threadId: 'wt-1' });
    h.layOutRows(30);
    h.viewport.openChatReadingPosition('sess-old');
    assert.equal(h.sandbox.followLatestEnabled, false);
    h.viewport.consumePendingChatViewportAnchor();
  });
});

test('a save that lands after the conversation changed writes nothing', async () => {
  await withHandoffHarness({}, (h) => {
    h.layOutRows(20);
    h.openConversation('sess-A');
    h.viewport.openChatReadingPosition('sess-A');
    h.container.scrollTop = 900;
    // The pause timer is still pending when navigation opens another conversation.
    h.container._listeners.get('scroll')();
    h.openConversation('sess-B');
    h.container.scrollTop = 1500;
    h.flushTimers();

    // 迟到的那次保存不得写进任何一个对话。
    h.openConversation('sess-A');
    h.viewport.openChatReadingPosition('sess-A');
    assert.equal(h.sandbox.followLatestEnabled, true, 'the late save wrote no record for sess-A');
    assert.equal(
      h.viewport.consumePendingChatViewportAnchor(), null, 'nothing pending was set for sess-A',
    );
  });
});

test('a commit while the workspace surface is showing keeps the existing record', async () => {
  await withHandoffHarness({}, async (h) => {
    h.layOutRows(20);
    h.openConversation('sess-A');
    h.viewport.openChatReadingPosition('sess-A');
    h.scrollUpTo(700);
    h.viewport.commitChatReadingPosition();

    // 首页在前台时屏幕上没有这个对话的正文：提交不得覆盖已有记录。
    // 真实状态：焦点落在另一个 tabbed 单元（chat 不可进入 ⇒ 停在首页），
    // 正在显示的对话正文因此不在屏幕上。
    const store = await h.c.load('public/src/modules/agent-store-state.js');
    store.setAllAgents([{
      id: 'tabbed-host',
      source: 'prebuilt',
      ui: { entry: 'home', tabs: [{ id: 'home' }, { id: 'chat' }] },
      workspace_sessions: { sessions: [] },
    }]);
    store.setFocusedAgentId('tabbed-host');
    h.container.scrollTop = 0;
    h.viewport.commitChatReadingPosition();
    store.setAllAgents([]);
    store.setFocusedAgentId(HOST_ID);
    h.viewport.openChatReadingPosition('sess-A');
    assert.equal(h.sandbox.followLatestEnabled, false, 'the record survived the blind commit');
  });
});

test('switching back with follow enabled lands on the cached bottom, then the new bottom', async () => {
  // 跟随切回与阅读模式同走乐观渲染：缓存消息立即呈现并由 forceSnap 锁到缓存
  // 底部，loadAgentData 到达后签名未变则 dedup 跳过（零跳动），有增长才重
  // 渲染落新底部 —— 与跟随模式正常收新消息同形。缓存 20 行（底 1600），新
  // 数据 40 行（底 3600）：中间态是缓存底而非空态，增长数据到达后落新底。
  // 缓存条目只承载正文；B 没有阅读位置记录，到达时进入跟随最新。
  await withHandoffHarness({
    cache: { B: { messages: Array.from({ length: 20 }) } },
  }, async (h) => {
    await h.settleViewport(h.switchAgent('B'));

    assert.equal(
      h.calls.applySessionViewPatch.length,
      0,
      'follow switch-back must keep the cached messages instead of clearing to the empty state',
    );
    assert.equal(h.container.scrollHeight, 2000, 'chat should render the cached messages optimistically');
    assert.equal(h.container.scrollTop, 1600, 'optimistic render locks to the cached bottom before fresh data arrives');

    // loadAgentData delivers the grown message list (20 → 40 rows).
    await h.c.injectState('session-view-storage', 'currentMessages', Array.from({ length: 40 }));
    h.sandbox.renderCurrentMainView();
    await h.settleViewport();

    assert.equal(h.container.scrollTop, 3600, 'single landing at the new bottom');
  });
});

test('records keep the newest four conversations and never evict the current key', async () => {
  await withHandoffHarness({}, async (h) => {
    h.layOutRows(20);
    for (let i = 1; i <= 5; i += 1) {
      const sessionId = `sess-${i}`;
      h.openConversation(sessionId);
      await h.c.injectState('session-view-storage', 'currentMessages', Array.from({ length: 20 }));
      h.viewport.openChatReadingPosition(sessionId);
      h.scrollUpTo(i * ROW_HEIGHT);
      h.viewport.commitChatReadingPosition();
    }
    // 第 5 条入列后最旧的会话 1 被淘汰。
    h.openConversation('sess-1');
    h.viewport.openChatReadingPosition('sess-1');
    assert.equal(h.sandbox.followLatestEnabled, true, 'the oldest record was evicted');
    // 最新的四条都还在。
    for (const sessionId of ['sess-2', 'sess-3', 'sess-4', 'sess-5']) {
      h.openConversation(sessionId);
      h.viewport.openChatReadingPosition(sessionId);
      assert.equal(h.sandbox.followLatestEnabled, false, `${sessionId} kept its record`);
      h.sandbox.followLatestEnabled = true;
    }
  });
});

test('a cache miss leaves no pending position behind', async () => {
  await withHandoffHarness({ cache: {} }, async (h) => {
    await h.settleViewport(h.switchAgent('C')); // 没有 C 的缓存条目

    assert.equal(h.sandbox.followLatestEnabled, true, 'cache-miss switch enables follow latest');
    assert.equal(h.calls.applySessionViewPatch.length, 1, 'cache-miss switch clears stale messages');
    assert.equal(
      h.viewport.consumePendingChatViewportAnchor(), null, 'no pending anchor leaked',
    );
    assert.equal(h.container.scrollTop, 0, 'an empty body is not positioned by a stale value');
  });
});

test('wiring: render() consumes the pending anchor and places the rebuilt rows before notifying', () => {
  assert.ok(
    rendererSource.includes('const savedScrollAnchor = consumePendingChatViewportAnchor();'),
    'chat-renderer.js render() must consume the pending reading anchor',
  );
  assert.ok(
    rendererSource.includes('applyChatViewportAnchor(savedScrollAnchor)'),
    'render() must place the rebuilt rows at that anchor',
  );

});

test('wiring: switchAgent hands the reading position over through the two navigation actions', () => {
  assert.ok(
    mainSource.includes('commitReadingPosition: () => window.commitChatReadingPosition()'),
    'the navigation host must expose the commit action',
  );
  assert.ok(
    mainSource.includes('openReadingPosition: (sessionId) => window.openChatReadingPosition(sessionId)'),
    'the navigation host must expose the open action',
  );
  assert.ok(
    mainSource.includes('openReadingPosition:'),
    'the navigation host must carry the arrival action',
  );
});
