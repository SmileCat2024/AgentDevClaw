/**
 * Frontend incremental message polling (ADR-0012 probe + tail) —— P2 真实 ESM 图路线。
 *
 * Locks the poll data-fetch contract introduced by ticket 08:
 *
 *   probe (rides /overview) → classify → fetch delta or skip →
 *   splice back a full array → commit through the untouched render
 *   state machine (appendNewMessages / updateLastMessage /
 *   renderCurrentMainView).
 *
 * Covered here:
 *   - four fetch paths: unchanged (zero /messages requests), append
 *     (?since=N spliced onto the known prefix), tail (?tail=1 replacing
 *     the last entry), rewrite (full refetch)
 *   - degradations to a full baseline rebuild: delta length mismatch,
 *     probe.count regression, probe missing
 *   - the probe never pollutes getOverviewSignature
 *   - dev metrics stay silent unless ?msg_metrics=1 is present
 *
 * 装载路线（相对旧版的唯一变化）：以前把 app-main.js 的轮询片段和已迁 ESM 的
 * overview-data.js 源码切片塞进 vm 执行；现在 classic 相按真实加载序跑**整份**
 * classic 源（分发器 / i18n / app-core / session-view-state / app-main），
 * ESM 侧（overview-data / auto-title / 轮询域各 factory）经
 * `withP2EsmCase` + `c.load` 真实 import。宿主工厂仍是被测的真实生产 seam
 * （app-main 的 createXxxHost），ESM factory 由它们装配——与生产同构，且每个
 * 用例一张独立模块图（probe 的 seq 基线、metrics 计数不跨用例）。
 *
 * 改写说明（无源码切片、无内部 patch）：
 *   - 旧版把 sse-client.js 源码塞进沙箱直接调私有 handleMessagesEvent；SSE 帧
 *     路径与轮询共用同一个公开入口 runMessagesProbeCycle（见 sse-client 的实现），
 *     因此并发两轮 probe cycle 即可复现同一时序，不需要 EventSource 桩。
 *   - 旧版直接断言 auto-title 私有的 _messagesEqual；现在只经其公开导出
 *     findFirstChangedMessageIndex 断言（含"完全相同内容 → -1"的等价语义对照）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { Renderer } from 'marked';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareClassicSandbox, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

const OVERVIEW_DATA = 'public/src/modules/overview-data.js';
const AUTO_TITLE = 'public/src/modules/auto-title.js';
const POLL_COORDINATOR = 'public/src/modules/poll-coordinator.js';
const COMMITTED_VIEW_RENDERER = 'public/src/modules/committed-view-renderer.js';
const METADATA_COMMIT = 'public/src/modules/metadata-commit.js';
const RUNTIME_POLL = 'public/src/modules/runtime-poll.js';
const POLL_CYCLE = 'public/src/modules/poll-cycle.js';
const POLL_MAINTENANCE = 'public/src/modules/poll-maintenance.js';
const RUNTIME_NOT_FOUND = 'public/src/modules/runtime-not-found.js';
const SSE_CLIENT = 'public/src/modules/sse-client.js';

/** vendor 桩：markdown-utils 在求值期需要 Renderer 与 setOptions。 */
const markedStub = { Renderer, setOptions() {} };

function msg(content) {
  return { role: 'assistant', content };
}

// Values crossing the realm boundary carry a foreign prototype, which
// deepStrictEqual rejects; round-trip through JSON before structural compares.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/** classic 相：真实加载序（分发器 → i18n → app-core → session-view-state → app-main）。 */
function loadClassicBootstrap(sandbox, { search }) {
  sandbox.marked = markedStub;
  sandbox.window.marked = markedStub;
  sandbox.run(`window.location.search = ${JSON.stringify(search || '')};`);
  // 真实先行脚本序（test/p2-classic-hosts.js）：宿主工厂是生产实现；基座自带
  // BOOT_NEUTRALIZER（applyTheme / applyLanguage 无操作、__clawAuthReady 永 pending、
  // interval / rAF 关掉），因此 app-main 的装载就绪而首屏 boot 不运行。
  prepareClassicSandbox(sandbox);
  // 主视图渲染会挂视口观察器（chat-viewport，已迁 ESM）：由 async 相 c.load 装载，
  // 桥键让 classic renderCurrentMainView 走生产实现而不是桩。
  // 主视图渲染入口：真实 app-ui 实现需要整条页面 DOM（chat-viewport → input-render →
  // app-chat-input 槽位）。本文件各用例只把「渲染」当观察面（计数 / 快照），故在真实链
  // 之后装一个转发入口：用例经 __caseRenderCurrentMainView 给定观察实现，未设时空实现。
  sandbox.renderCurrentMainView = () => {
    const impl = sandbox.__caseRenderCurrentMainView;
    if (typeof impl === 'function') impl(sandbox);
  };
}

/** 当前用例的 classic 沙箱：`globals` 里的宿主 seam 需要它做晚绑定。 */
let caseSandbox = null;

/**
 * 用例包装：p2 case 结束后断开模块级沙箱引用（宿主桩晚绑定用，不承担状态），
 * 避免跨用例残留。
 */
async function withCaseSandbox(options, fn) {
  try {
    return await withP2EsmCase(options, fn);
  } finally {
    caseSandbox = null;
  }
}

/**
 * 一个用例 = 一张独立模块图。classic 相装配真实宿主工厂；ESM 相装载轮询域并
 * 用真实 factory 组装（与生产 run-prebuilt 时的装配顺序一致）。
 */
async function withPollHarness({ initialMessages = [], overview = {}, messagesResponder, search = '', sse = false } = {}, fn) {
  const fetchCalls = [];
  const sseSources = [];

  /** 真实 `window.EventSource` 面：记录连接实例，测试按帧类型注入事件。 */
  class EventSourceStub {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      this.listeners = new Map();
      this.onerror = null;
      sseSources.push(this);
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
    }
    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener);
    }
    close() { this.readyState = 2; }
    /** 服务端帧 → 浏览器语义：同名监听器逐个收到 { data } 事件对象。 */
    emit(type, payload) {
      const event = { type, data: JSON.stringify(payload) };
      for (const listener of this.listeners.get(type) || []) listener(event);
    }
  }
  const consoleRecords = { debug: [], warn: [], error: [] };
  const renders = { append: [], updateLast: [], fullRender: 0 };

  const fetchStub = async (url) => {
    const path = String(url);
    fetchCalls.push(path);
    const respond = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => JSON.parse(JSON.stringify(body)),
    });
    if (path.endsWith('/input-requests')) return respond([]);
    if (path.endsWith('/todo')) return respond({}, 500);
    if (path.endsWith('/overview')) return respond(overview);
    if (path.includes('/messages')) {
      const result = messagesResponder
        ? messagesResponder(path)
        : { status: 200, body: { messages: JSON.parse(JSON.stringify(initialMessages)) } };
      return respond(result.body, result.status);
    }
    return respond({});
  };

  await withCaseSandbox({
    globals: {
      console: {
        debug: (...args) => consoleRecords.debug.push(args),
        warn: (...args) => consoleRecords.warn.push(args),
        error: (...args) => consoleRecords.error.push(args),
        log: () => {},
      },
      fetch: fetchStub,
      URLSearchParams,
      TextEncoder,
      EventSource: EventSourceStub,
      // ── 未装载模块的宿主 seam（保持旧版注入面）──────────────────────
      attachMessagesTimestamps: (messages) => messages,
      reloadFeatureTemplateMap: async () => {},
      updateNotificationStatus: () => {},
      loadAgents: async () => {},
      refreshAgentCallStates: async () => {},
      refreshCurrentRuntimeStatus: async () => {},
      clearPartialCompactState: () => {},
      selectWorkspaceSurface: () => {},
      getEmptyTodoPlan: () => ({ state: {} }),
      // 主视图渲染的观察面（真实链末尾的转发入口会调用它，见 loadClassicBootstrap）。
      __caseRenderCurrentMainView: () => { renders.fullRender += 1; },
      renderInputRequests: () => {},
      markAutoTitleCandidate: () => {},
      tryAutoTitleGeneration: () => {},
      recheckAutoTitleCandidate: () => {},
      shouldRenderWorkspaceSurface: () => false,
      appendNewMessages: (newMessages) => { renders.append.push(newMessages); },
      updateLastMessage: (message) => { renders.updateLast.push(message); },
      _syncPersistentActionButton: () => {},
      _syncPersistentInputUi: () => {},
      // 主视图渲染会顺带同步输入面（classic input-render 的 notifyInputSurfaceChanged）：
      // 本文件验收面是消息探针的增量/重建与字节计量，不渲染输入面 → 观察面为空实现。
      notifyInputSurfaceChanged: () => {},
      normalizeTodoPlan: (value) => value,
      getTodoPlanSignature: (value) => JSON.stringify(value),
      setCurrentTodoPlan: (value) => { caseSandbox.currentTodoPlan = value; caseSandbox.currentTodoPlanSignature = JSON.stringify(value); },
      getTodoForceContinue: () => null,
      setTodoForceContinue: () => {},
      updatePlanBadge: () => {},
      renderFeaturePanel: () => {},
      isChatSurfaceActive: () => true,
      updateRollbackActionVisibility: () => {},
      isRuntimeCalling: () => false,
      loadLogs: async () => {},
      saveCurrentRuntimeToCache: () => {},
      _trackRecapSessionPresence: () => {},
    },
    classic: (sandbox) => {
      caseSandbox = sandbox;
      // 轮询原语不落真实定时器：本文件的所有周期都由 __poll() 显式驱动。
      sandbox.setTimeout = () => 0;
      sandbox.clearTimeout = () => {};
      sandbox.window.setTimeout = sandbox.setTimeout;
      sandbox.window.clearTimeout = sandbox.clearTimeout;
      loadClassicBootstrap(sandbox, { search });
    },
  }, async (c) => {
    // 刷新引擎（P4 T3 起是真实 ESM）：交互域在**装载期**取它的窄宿主 createThreadStoreHost，
// 必须先于 thread-store-domain 进入同一张图。
    await c.load('public/src/modules/thread-store.js');
    // 视口域先装载（桥键 + container 滚动监听），早于首屏渲染链的调用点。
    await c.load('public/src/modules/chat-viewport.js');
    await c.load(OVERVIEW_DATA);
    const autoTitle = await c.load(AUTO_TITLE);
    const coordinatorMod = await c.load(POLL_COORDINATOR);
    const rendererMod = await c.load(COMMITTED_VIEW_RENDERER);
    const metadataMod = await c.load(METADATA_COMMIT);
    const runtimePollMod = await c.load(RUNTIME_POLL);
    const pollCycleMod = await c.load(POLL_CYCLE);
    const pollMaintenanceMod = await c.load(POLL_MAINTENANCE);
    const runtimeNotFoundMod = await c.load(RUNTIME_NOT_FOUND);

    c.window.createCommittedViewRenderer = rendererMod.createCommittedViewRenderer;

    Object.assign(c.window, coordinatorMod.createPollCoordinator(c.read('createPollCoordinatorHost()')));
    Object.assign(c.window, metadataMod.createMetadataCommit(c.read('createMetadataCommitHost(createCommittedViewRenderer)')));
    Object.assign(c.window, runtimePollMod.createRuntimePoll(c.read('createRuntimePollHost()')));
    Object.assign(c.window, pollCycleMod.createPollCycle(c.read('createPollCycleHost()')));
    Object.assign(c.window, pollMaintenanceMod.createPollMaintenance(c.read('createPollMaintenanceHost()')));
    Object.assign(c.window, runtimeNotFoundMod.createRuntimeNotFound(c.read('createRuntimeNotFoundHost()')));
    c.window.__poll = c.window.poll;

    c.window.__caseSeed = { initialMessages };
    // 列表刷新时刻的 owner 是 agent-store 模块（已撤桥）：经集中注入入口写入，
    // 不是 sandbox 里造一个同名普通全局。
    await c.injectState('agent-store', 'lastAgentListRefreshAt', Date.now());
    c.read(`
      prebuiltSessionSwitchInFlight = false;
      _switchEpoch = 1;
      _lastChoiceAlertCheckAt = Date.now();
      lastFeatureTemplateReloadAt = Date.now();
      FEATURE_TEMPLATE_MAP = { loaded: true };
      currentRuntimeAgentId = 'rt';
      focusedAgentId = 'programming-helper';
      currentRuntimeConnected = true;
      currentWorkspaceTab = null;
      currentMessages = __caseSeed.initialMessages;
      currentInputRequests = [];
      toolRenderConfigs = {};
      TOOL_NAMES = {};
      currentOverviewSnapshot = {};
      currentOverviewSignature = '';
      currentTodoPlan = {};
      currentTodoPlanSignature = '';
      currentHookInspector = {};
      currentHookInspectorSignature = '';
      selectedFeatureName = null;
      activeFeaturePanel = null;
      logPanelScope = 'current';
      allAgents = [];
      _partialCompactInFlight = false;
      _partialCompactRuntimeId = null;
      _lastInterruptUserActionAt = Date.now();
      _lastTodoForceContinueUserActionAt = Date.now();
      suppressSidebarRerender = false;
      _localQueuedInputPending = false;
      window.lastInputRequests = [];
      window._lastWsSessionRefreshAt = Date.now();
    `);

    /**
     * 真实 SSE 自举：加载 sse-client 并调用其 bootSseClient()，经 window.EventSource
     * 建立连接（其 loader host 依赖由 ESM 图静态解析，无需预装载）。返回按类型
     * 注入服务端帧的句柄（当前连接）。
     */
    const openSse = async () => {
      const sseMod = await c.load(SSE_CLIENT);
      sseMod.bootSseClient();
      const source = sseSources.at(-1);
      assert.ok(source, 'bootSseClient 应经 window.EventSource 建立连接');
      const { synchronizeRuntimeMessages } = await c.load('public/src/modules/message-sync-host.js');
      return { emit: (type, payload) => source.emit(type, payload), synchronizeRuntimeMessages };
    };

    return fn({
      sandbox: c.window,
      autoTitle,
      openSse,
      fetchCalls,
      consoleRecords,
      renders,
    });
  });
}


test('message change detection treats tool image attachments as message changes', async () => {
  await withPollHarness({}, async ({ autoTitle }) => {
    const previous = { role: 'tool', toolCallId: 'call-1', content: '{"success":true}' };
    const next = {
      ...previous,
      images: [{ path: 'C:/managed-images/image.png', mediaType: 'image/png' }],
    };
    // 图片附件是消息内容的一部分：必须报"有变化"（索引 0）
    assert.equal(autoTitle.findFirstChangedMessageIndex([next], [previous]), 0);
    // 对照：内容完全相同的两份副本 → 无变化（-1），证明上面的 0 不是恒真
    assert.equal(autoTitle.findFirstChangedMessageIndex([{ ...next }], [next]), -1);
  });
});

test('late message response cannot hide a user message already delivered by SSE', async () => {
  await withPollHarness({ sse: true, initialMessages: [msg('previous reply')] }, async ({ sandbox, openSse }) => {
    const pending = [];
    sandbox.fetch = (url) => new Promise((resolve) => pending.push({ url, resolve }));
    const user = { role: 'user', content: 'new user input' };
    const rendered = [];
    sandbox.appendNewMessages = (messages) => rendered.push(...messages);
    sandbox.renderCurrentMainView = () => { rendered.splice(0, rendered.length, ...sandbox.currentMessages); };

    // 真实自举：sse-client 经 window.EventSource 建立连接，服务端帧按类型注入。
    const sse = await openSse();

    const flush = () => new Promise(resolve => setImmediate(resolve));
    const reply = (index, data) => pending[index].resolve({ ok: true, status: 200, json: async () => data });
    const old = sse.synchronizeRuntimeMessages(sandbox.captureSessionViewToken());
    await flush();
    for (let seq = 2; seq <= 7; seq++) {
      sse.emit('messages', { agentId: 'rt' });
    }
    assert.equal(pending.length, 1, 'an SSE burst must join the current read');
    reply(0, { messageSync: { kind: 'snapshot', version: 'viewer.1' },
      messages: [msg('previous reply updated')], timestamps: [null] });
    await flush();
    assert.equal(pending.length, 2, 'wakeups observed during a read require one follow-up');
    assert.equal(new URL(pending[1].url, 'http://local').searchParams.get('from'), 'viewer.1');
    reply(1, { messageSync: { kind: 'patch', version: 'viewer.7', base: 'viewer.1', keep: 1 },
      messages: [user], timestamps: [null] });
    await old;
    assert.ok(sandbox.currentMessages.some((message) => message.content === user.content),
      'an older response must not remove the newly visible user message');
    assert.ok(rendered.some((message) => message.content === user.content),
      'the user message must remain visible without a page refresh');
  });
});
