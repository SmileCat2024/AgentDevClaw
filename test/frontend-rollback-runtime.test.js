/**
 * frontend-rollback-runtime.test.js — 回退运行期编排与失败可见化
 *
 * 修复背景（session-1791877250587-9c07ad 诊断）：
 *   1. 回退能力由输入 lease 驱动，轮次执行期间（模型思考中 / 报错重试中 /
 *      工具运行中）lease 已被本轮消费，点击「编辑此轮」静默失效（100% 触发
 *      的设计缺口）→ 运行期路径：确认后自动打断 + 等终态 + 提交所选动作。
 *   2. lease 广播的 availableCallIndices 偶发缺最新轮 checkpoint（低概率
 *      竞态）→ 前端对最新一条用户消息放宽（执行时 runtime 按实际
 *      checkpoints 校验，真不存在会明确失败并 toast）。
 *   3. 回退失败只进下一次输入框 placeholder（几乎不可见）→ 失败原因随
 *      下一次 lease actions 一次性携带，前端 toast 呈现；无 lease 点击给
 *      明确反馈。
 *
 * 加载路线（P2 输入面收尾批次）：
 *   - classic 相：session-view-state（会话视图同步读取与 token 捕获；
 *     本文件另按生产协议注册会话存储 / 编排桥键）+ rollback-dialog（本域五个
 *     状态键的 classic 相注册壳）。输入面渲染器不在本文件验收面内。
 *   - ESM 相：`input-actions`（动作提交与回退可用性）、`rollback-dialog-runtime`
 *     （对话框装配与运行期编排）、`call-interrupt-host`（打断抑制状态）真实 import。
 *     提交断言看真实 HTTP 请求（url + body），不桩掉 submitInputAction。
 *   - 判定「会话已切走」不用测试开关：走真实 `applySessionViewPatch({ identity })`
 *     让 token 代次推进，验证的是生产 stale 语义。
 *   - 等待链时序是模块私有 400ms 轮询 / 30s 上限（与原 classic 实现同值，无测试
 *     注入面）：用例用 node:test 的 mock.timers 推进时钟，不引入真实 sleep。
 *   - ClawToast / poll 都是 ESM 依赖：通知观察 toast-notify 模块对象的 show 调用，
 *     轮询经 poll-coordinator-host 的宿主 seam 记次，两者都不再经 window 桩。
 */
import fs from 'node:fs';
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendSandbox } from './helpers/frontend-vm.js';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

/**
 * tick() 只推进时钟并同步执行到期的定时器回调，不跑微任务队列；等待链是
 * `await new Promise(setTimeout)`，需要让微任务续体跑完再断言。setImmediate
 * 不在 mock 的 apis 内，作为真实宏任务边界使用。
 */
const drainMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

// ── Mini DOM（含 addEventListener 记录，供对话框按钮点击路径） ────────────

function matchesSimple(part, el) {
  if (part.startsWith('.')) return el.classList.contains(part.slice(1));
  if (part.startsWith('#')) return el.id === part.slice(1);
  if (part.startsWith('[')) {
    const inner = part.slice(1, -1);
    const eqIdx = inner.indexOf('=');
    if (eqIdx === -1) return el.getAttribute(inner) != null;
    const attr = inner.slice(0, eqIdx);
    const value = inner.slice(eqIdx + 1).replace(/^"|"$/g, '');
    return String(el.getAttribute(attr)) === value;
  }
  return el.tagName === part.toUpperCase();
}

function selectorPredicate(selector) {
  return (el) => String(selector).split(/\s+/).filter(Boolean).every((part) =>
    matchesSimple(part, el));
}

function findFirst(root, predicate) {
  for (const child of root.children) {
    if (predicate(child)) return child;
    const found = findFirst(child, predicate);
    if (found) return found;
  }
  return null;
}

function findAllDeep(root, predicate, out = []) {
  for (const child of root.children) {
    predicate(child) && out.push(child);
    findAllDeep(child, predicate, out);
  }
  return out;
}

function createMiniElement(tagName, doc) {
  const classes = new Set();
  const attributes = new Map();
  const handlers = {};
  const el = {
    tagName: String(tagName).toUpperCase(),
    children: [],
    parentNode: null,
    textContent: '',
    value: '',
    style: {},
    dataset: {},
    scrollHeight: 0,
    get id() { return attributes.has('id') ? attributes.get('id') : ''; },
    set id(value) {
      if (value) attributes.set('id', String(value));
      else attributes.delete('id');
    },
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        const want = force === undefined ? !classes.has(name) : Boolean(force);
        if (want) classes.add(name); else classes.delete(name);
        return want;
      },
      contains: (name) => classes.has(name),
    },
    get className() { return Array.from(classes).join(' '); },
    set className(value) {
      classes.clear();
      String(value).split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
    },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    removeAttribute(name) { attributes.delete(name); },
    addEventListener(type, handler) {
      (handlers[type] = handlers[type] || []).push(handler);
    },
    removeEventListener() {},
    dispatch(type) {
      // 聚合 handler 返回的 promise：async handler（确认后打断+等待链）被
      // 真正 await，断言不抢跑、等待链不残留为悬空 handle
      return Promise.all((handlers[type] || []).map((handler) => handler()));
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    insertBefore(node, ref) {
      if (node.parentNode) node.parentNode.removeChild(node);
      const at = ref ? el.children.indexOf(ref) : -1;
      if (at < 0) el.children.push(node);
      else el.children.splice(at, 0, node);
      node.parentNode = el;
      return node;
    },
    removeChild(child) {
      el.children = el.children.filter((c) => c !== child);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (el.parentNode) el.parentNode.removeChild(el);
    },
    contains(target) {
      return el.children.some((c) => c === target || c.contains(target));
    },
    querySelector(selector) {
      return findFirst(el, selectorPredicate(selector));
    },
    querySelectorAll(selector) {
      return findAllDeep(el, selectorPredicate(selector));
    },
    get isConnected() {
      let node = el;
      while (node.parentNode) node = node.parentNode;
      return doc ? node === doc.body : false;
    },
    focus() {},
  };
  // 极简 innerHTML 解析：只构建标签/属性树（class/id/data-* 等），文本节点
  // 忽略——对话框断言只关心结构与按钮 wiring，不关心文案渲染。
  let _innerHTML = '';
  Object.defineProperty(el, 'innerHTML', {
    get() { return _innerHTML; },
    set(html) {
      _innerHTML = String(html);
      el.children = [];
      const stack = [el];
      const tagRe = /<(\/)?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/)?>/g;
      let match;
      while ((match = tagRe.exec(_innerHTML))) {
        const [, closing, tag, attrText, selfClosing] = match;
        if (closing) { if (stack.length > 1) stack.pop(); continue; }
        const child = createMiniElement(tag, doc);
        const attrRe = /([\w-]+)(?:="([^"]*)")?/g;
        let attr;
        while ((attr = attrRe.exec(attrText))) {
          if (attr[1] === 'class') child.className = attr[2] || '';
          else child.setAttribute(attr[1], attr[2] ?? '');
        }
        stack[stack.length - 1].appendChild(child);
        if (!selfClosing) stack.push(child);
      }
    },
  });
  return el;
}

function createMiniDocument() {
  const doc = { activeElement: null, readyState: 'complete' };
  doc.body = createMiniElement('body', doc);
  doc.createElement = (tag) => createMiniElement(tag, doc);
  doc.getElementById = (id) => findAllDeep(doc.body, (el) => el.id === id)[0] || null;
  doc.querySelectorAll = (selector) => findAllDeep(doc.body, selectorPredicate(selector));
  doc.addEventListener = () => {};
  return doc;
}

// ── 用例装载环境：真实 classic 输入面状态 + 真实 ESM 域 ────────────────────

/**
 * 会话存储 / 编排 / 语言桥键按**生产协议**在 classic 相注册（app-core 与 i18n 的
 * 角色）：ESM owner claim 后，classic 侧 `applySessionViewPatch` 的写入与 ESM 侧
 * 读取同一份状态——不需要在测试里维护第二副本。
 */
const BRIDGE_PRELUDE = `
  window.KernelState.defineKey('session-view-storage', 'currentHookInspector', {});
  window.KernelState.defineKey('session-view-storage', 'currentHookInspectorSignature', '');
  window.KernelState.defineKey('session-view-storage', 'currentOverviewSignature', '');
  window.KernelState.defineKey('session-view-storage', 'currentTodoPlanSignature', '');
  window.KernelState.defineKey('orchestration', 'currentRuntimeAgentId', null);
  window.KernelState.defineKey('orchestration', '_switchEpoch', 0);
  window.KernelState.defineKey('i18n-environment', 'currentLanguage', 'zh');
  currentRuntimeConnected = true;
`;

function rollbackCase({ messages = [], inputRequests = [] } = {}) {
  const doc = createMiniDocument();
  const inputContainer = createMiniElement('div', doc);
  inputContainer.id = 'user-input-container';
  doc.body.appendChild(inputContainer);
  const choiceContainer = createMiniElement('div', doc);
  choiceContainer.id = 'choice-input-container';
  doc.body.appendChild(choiceContainer);
  // 常驻输入框节点：回退预填写入它绑定的会话键草稿槽（真实 input-composer 的
  // prefillSessionInputDraft 按节点上的 sessionKey 判定「输入框是否绑定该键」）。
  const textarea = createMiniElement('textarea', doc);
  textarea.id = 'input-persistent';
  textarea.dataset.sessionKey = 'test-session';
  doc.body.appendChild(textarea);

  const state = {
    doc,
    inputContainer,
    choiceContainer,
    textarea,
    toasts: [],
    calls: { interruptAgent: [], requests: [], surfaceNotices: 0 },
    interruptPending: new Map(),
    gates: { manualStop: null },
    flags: { runtimeCalling: false, interruptResult: { ok: true }, submitOk: true },
    sessionKey: 'test-session',
  };

  const options = {
    classic: (sandbox) => {
      // 分发器最先装载（生产加载序）：markdown-utils 等 ESM 域在装载期注册动作
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      sandbox.run(BRIDGE_PRELUDE);
      // 会话视图同步实现（token 捕获 / patch 门）与主视图渲染读取它
      prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
      // 本域状态键注册壳已迁 ESM（P4 T2）：改由 async 相 c.load 装载。
    },
    globals: {
      document: doc,
      // P2 宿主工厂（生产由 app-core 提供）：打断抑制容器、call 活动容器、DOM 引用。
      createCallInterruptHost: () => ({ pending: state.interruptPending, now: () => Date.now() }),
      createP2BootstrapCallActivityHost: () => ({
        _agentCallActive: new Map(),
        _recentlyFinishedRuntimes: new Set(),
        _seenChoiceAlertIds: new Set(),
        _autoTitleTriggered: new Set(),
        _lastInterruptUserActionAt: 0,
      }),
      createP2BootstrapDomHost: () => ({ container: inputContainer }),
      escapeHtml: (text) => String(text == null ? '' : String(text)
        .replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]))),
      // 真实 poll 模块的宿主 seam（生产由 app-main 提供）：本文件不断言轮询次数，
      // 只要求真实 poll 可调用且不引第二条定时链。
      createPollCoordinatorHost: () => ({
        run: () => Promise.resolve(),
        fastInterval: () => 2000,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (id) => clearTimeout(id),
      }),
      // 打断链（真实实现属 persistent-input 域）：按用例设置的行为记录调用。
      isRuntimeCalling: () => state.flags.runtimeCalling,

      notifyInputSurfaceChanged: () => { state.calls.surfaceNotices += 1; },
      detachTransientInputContent: () => {},
      hidePersistentComposerCard: () => {},
      // 回退预填走真实实现：rollback-dialog-runtime 经 restoreDraftToComposer
      // （persistent-input）→ prefillSessionInputDraft（input-composer），用例直接
      // 观察 #input-persistent 的 value 与附件桶，不再经 window 桩记录。
      runWithSuppressedChatViewportObservers: (fn) => fn(),
      _getSessionInputCacheKey: () => state.sessionKey,
      // 动作提交的 classic 汇点（生产分别定义于 app-main / chat-viewport /
      // persistent-input / sidebar-render）；提交本身走真实 HTTP 请求断言。
      _markAgentCallStartedForNotify: () => {},
      _syncPersistentActionButton: () => {},
      renderAgentList: () => {},
      beginFollowLatestEntryWindow: () => {},
      requestFollowLatest: () => {},
      fetch: async (url, init = {}) => {
        let body = null;
        if (init.body) {
          try { body = JSON.parse(init.body); } catch { body = init.body; }
        }
        if (String(url).endsWith('/manual-stop')) {
          state.calls.interruptAgent.push(body);
          // 打断请求的挂起点：默认不等待，用例可临时插一个 gate 观察等待链的重入保护。
          if (state.gates.manualStop) await state.gates.manualStop;
          return { ...state.flags.interruptResult, status: state.flags.interruptResult.ok ? 200 : 503,
            json: async () => ({ ok: state.flags.interruptResult.ok, receipt: {
              operationId: body.operationId, admission: 'accepted',
              target: { epoch: body.target.epoch, turnId: body.target.turnId }, cancelledInputIds: [],
            } }) };
        }
        state.calls.requests.push({ url: String(url), method: init.method || 'GET', body });
        return {
          ok: state.flags.submitOk,
          status: state.flags.submitOk ? 200 : 503,
          json: async () => ({ ok: state.flags.submitOk }),
        };
      },
    },
  };

  return { state, options };
}

/**
 * 一个用例：classic 沙箱 + 真实 ESM 图。返回用例面（状态、动作入口与断言工具）。
 */
async function withRollbackCase(options, fn) {
  const { state, options: caseOptions } = rollbackCase(options);
  return withP2EsmCase(caseOptions, async (c) => {
    c.window.currentRuntimeAgentId = 'agent-1';
    // 会话视图状态的真源是 session-view-storage 模块；夹具按裸名读写的那些名字
    // 由测试基座接成模块访问器，这里取同一实例供写入口使用，并把现场值写进模块。
    const storage = await c.load('public/src/modules/session-view-storage.js');
    await c.injectState('session-view-storage', 'currentMessages', options?.messages || []);
    await c.injectState('session-view-storage', 'currentInputRequests', options?.inputRequests || []);
    // 真实 interrupt owner：app-core（P4 T5 起 ESM）在独立沙箱里求值（模块相），
    // 四个 `call-interrupt` 桥键接到本用例 window。不复制实现、不建第二套 factory；
    // 本夹具的 `createCallInterruptHost` 替身保持不动（它自己的 pending 容器是断言面）。
    const interruptOwner = createFrontendSandbox();
    const previousOwnerWindow = globalThis.window;
    const previousOwnerStorage = globalThis.localStorage;
    globalThis.window = interruptOwner;
    globalThis.localStorage = interruptOwner.localStorage;
    try {
      await import('../public/src/app-core.js');
    } finally {
      if (previousOwnerWindow === undefined) delete globalThis.window;
      else globalThis.window = previousOwnerWindow;
      if (previousOwnerStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = previousOwnerStorage;
    }
    for (const name of ['getNotificationCallStartedAt', 'markInterruptPending',
      'isInterruptSuppressed', 'clearInterruptSuppression']) {
      c.window[name] = interruptOwner[name];
    }
    const rollbackRuntime = await c.load('public/src/modules/rollback-dialog-runtime.js');
    const runtimeStatus = await c.load('public/src/modules/p2-w2-2-runtime-status-owner.js');
    runtimeStatus.setLastNotificationStatusPayload({ stopTarget: { scope: 'session:a', epoch: 1, turnId: 'turn-a' } });
    // 压缩状态 owner：五个状态键都不上桥（唯一消费方改 import），断言直读 owner 导出的
    // 活绑定与 setter。
    const rollbackDomain = await c.load('public/src/modules/p2-w2-3b-rollback-domain.js');
    // 回退编辑入口零桥键：唯一消费方是 chat-renderer 的 `chat.rollbackEdit` 分发动作，
    // 走具名 import；对话框经 owner 导出的同一实现打开。
    assert.equal(typeof c.window.requestRollbackEdit, 'undefined', '回退编辑入口不上桥');
    const actions = await c.load('public/src/modules/input-actions.js');
    // 回退确认时产品代码按需 import() persistent-input（见 rollback-dialog-runtime）。
    // 动态装载不经 c.load，基座不会随之接通它带进图的状态域访问器；这里预载
    // 同一实例只为补齐记账——渲染图不含 composer 这一点由装载 chat-renderer 的
    // 渲染用例守住。
    await c.load('public/src/modules/persistent-input.js');
    const interrupt = await c.load('public/src/modules/call-interrupt-host.js');
    // ClawToast 已是 ESM 依赖：替换真实对象的 show 接口观察通知（同一实例）。
    const toast = await c.load('public/src/modules/toast-notify.js');
    const realToastShow = toast.ClawToast.show;
    toast.ClawToast.show = (opts) => { state.toasts.push(opts); };
    // 等待链时序是模块私有 400ms / 30s：mock 时钟推进（无生产测试注入面）。
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      return await fn({
        c,
        state,
        actions,
        interrupt,
        rollbackDomain,
        storage,
        /** 生产写入口：会话视图状态的真源是 session-view-storage 模块。 */
        setRequests: (requests) => { storage.setCurrentInputRequests(requests); },
        setMessages: (messages) => { storage.setCurrentMessages(messages); },
        openDialog: () => rollbackRuntime.requestRollbackEdit(0),
        /** 打开指定消息的回退对话框（目标 user 行不在索引 0 的记录）。 */
        openDialogAt: (index) => rollbackRuntime.requestRollbackEdit(index),
        /** 在 mock 时钟上安排一个真实定时器（如 lease 迟到的时刻）。 */
        timer: (ms, handler) => setTimeout(handler, ms),
        /** 推进 mock 时钟并让等待链的微任务续体跑完。 */
        advance: async (ms) => { mock.timers.tick(ms); await drainMicrotasks(); },
        clickRollback: async () => {
          const card = state.choiceContainer.children[0];
          assert.ok(card, '交互面必须已有对话框卡片');
          await card.querySelector('[data-mode="rollback"]').dispatch('click');
        },
        clickCompact: async () => {
          const card = state.choiceContainer.children[0];
          assert.ok(card, '交互面必须已有对话框卡片');
          await card.querySelector('[data-mode="compact"]').dispatch('click');
        },
      });
    } finally {
      toast.ClawToast.show = realToastShow;
      mock.timers.reset();
    }
  });
}

function leaseWithIndices(indices) {
  return [{
    requestId: `lease-${indices.join('-')}`,
    actions: [{ id: 'rollback_to_call', data: { availableCallIndices: indices } }],
  }];
}

const submittedActions = (state) => state.calls.requests
  .filter((entry) => entry.url.startsWith('/api/agents/'))
  .map((entry) => ({ ...entry, input: entry.body?.response || null }));

// ── canRollbackMessage：lease 缺最新轮的竞态防御 ──────────────────────────

describe('canRollbackMessage race guard (latest user message relaxation)', () => {
  it('latest user turn stays rollbackable when lease indices miss it', async () => {
    const messages = [
      { role: 'user', turn: 0, content: 'first' },
      { role: 'assistant', turn: 0 },
      { role: 'user', turn: 1, content: 'second' },
      { role: 'assistant', turn: 1 },
    ];
    await withRollbackCase({ inputRequests: leaseWithIndices([0]), messages }, ({ actions, setMessages }) => {
      setMessages(messages);
      assert.equal(actions.canRollbackMessage(messages[2]), true,
        '最新用户消息（被打断轮）即使不在 availableCallIndices 也可回退');
      assert.equal(actions.canRollbackMessage(messages[0]), true,
        '在列表内的轮次照常可回退');
    });
  });

  it('non-latest user turns stay disabled when missing from indices', async () => {
    const messages = [
      { role: 'user', turn: 0, content: 'a' },
      { role: 'user', turn: 1, content: 'b' },
      { role: 'user', turn: 2, content: 'c' },
    ];
    await withRollbackCase({ inputRequests: leaseWithIndices([0, 2]), messages }, ({ actions, setMessages }) => {
      setMessages(messages);
      assert.equal(actions.canRollbackMessage(messages[1]), false,
        '非最新的中间轮（不在列表）保持禁用——放宽只覆盖最新用户消息');
      assert.equal(actions.canRollbackMessage(messages[0]), true);
      assert.equal(actions.canRollbackMessage(messages[2]), true,
        '最新轮在列表内照常可回退');
    });
  });

  it('legacy lease without indices still allows all; handoff seeds stay disabled', async () => {
    const messages = [
      { role: 'user', turn: 0, source: 'handoff-seed', content: 'seed' },
      { role: 'user', turn: 1, content: 'real' },
    ];
    const inputRequests = [{ requestId: 'legacy', actions: [{ id: 'rollback_to_call' }] }];
    await withRollbackCase({ inputRequests, messages }, ({ actions, setMessages }) => {
      setMessages(messages);
      assert.equal(actions.canRollbackMessage(messages[0]), false, 'handoff seed 永不可回退');
      assert.equal(actions.canRollbackMessage(messages[1]), true,
        '无 availableCallIndices 时回退全允许（旧行为回归）');
    });
  });
});

// ── requestRollbackEdit：无 lease 分流 ────────────────────────────────────

describe('requestRollbackEdit routing without a lease', () => {
  it('idle runtime (no lease, not calling) yields an explicit toast', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'hi' }] },
      ({ openDialog, state }) => {
        openDialog();
        assert.equal(state.toasts.length, 1, '静默返回被替换为明确反馈');
        assert.equal(state.toasts[0].status, 'error');
        assert.equal(state.choiceContainer.children.length, 0, '不弹对话框');
      });
  });

  it('running turn (no lease, calling) opens the runtime-mode dialog', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'hi' }] },
      ({ openDialog, state }) => {
        state.flags.runtimeCalling = true;
        openDialog();
        assert.equal(state.toasts.length, 0, '运行期不是错误，打开对话框');
        const card = state.choiceContainer.children[0];
        assert.ok(card, '对话框渲染到交互面');
        assert.ok(card.querySelector('.user-choice-running-hint'),
          '运行期模式显示打断提示行');
      });
  });

  it('interrupting runtime (suppression sticky) also counts as running', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'hi' }] },
      ({ openDialog, state, interrupt }) => {
        // 真实打断抑制状态：标记该 runtime 的打断已发出（callStartedAt=0 → 粘性）
        interrupt.markInterruptPending('agent-1', 0);
        openDialog();
        assert.ok(state.choiceContainer.children[0],
          '打断进行中（lease 未重发）同样进入运行期对话框');
      });
  });
});

// ── 运行期确认链路：打断 → 等 lease → 提交 ────────────────────────────────

describe('runtime-mode confirm path (interrupt then wait for the next lease)', () => {
  it('confirm interrupts the turn and submits with the refreshed lease', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'draft me' }] },
      async ({ openDialog, clickRollback, state, timer, advance, setRequests }) => {
        state.flags.runtimeCalling = true;
        // 打断后（首个轮询间隔 400ms）输入循环重发携带回退动作的 lease
        const refreshed = leaseWithIndices([0]);
        timer(400, () => { setRequests(refreshed); });
        openDialog();
        const click = clickRollback();
        await drainMicrotasks();
        await advance(400);
        await click;

        assert.equal(state.calls.interruptAgent.length, 1, '确认后自动打断当前轮次');
        const submits = submittedActions(state);
        assert.equal(submits.length, 1, '等待到 lease 后提交回退动作');
        const submit = submits[0];
        assert.equal(submit.url, '/api/agents/agent-1/input', '提交打到渲染该 lease 的 runtime');
        assert.equal(submit.input.kind, 'action');
        assert.equal(submit.input.actionId, 'rollback_to_call');
        assert.equal(submit.input.payload.callIndex, 0);
        assert.equal(Object.keys(submit.input.payload).join(','), 'callIndex',
          '运行时只收到轮次号：被回退消息的原文由页面自己写回输入框');
        assert.equal(state.textarea.value, 'draft me',
          '打断后等到的 lease 同样成立：预填写入发起回退的那条对话的输入框');
        assert.ok(state.toasts.some((t) => t.status === 'info' && t.title.includes('打断')),
          '打断动作对用户透明（info toast）');
      });
  });

  it('waits through empty polls until the refreshed lease arrives', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'x' }] },
      async ({ openDialog, clickRollback, state, interrupt, timer, advance, setRequests }) => {
        assert.equal(state.flags.runtimeCalling, false);
        interrupt.markInterruptPending('agent-1', 0); // 打断已发出、收尾中：不再重复打断
        // 三个轮询周期后的同一时刻出现 lease（模拟打断收尾耗时）
        timer(1200, () => {
          setRequests([{ requestId: 'late-lease', actions: [
            { id: 'rollback_to_call', data: { availableCallIndices: [0] } },
          ] }]);
        });
        openDialog();
        const click = clickRollback();
        await drainMicrotasks();
        await advance(400); // 第 1 次空轮询
        await advance(400); // 第 2 次空轮询
        await advance(400); // 第 3 次：lease 已到达
        await click;
        assert.equal(state.calls.interruptAgent.length, 0, '抑制粘性态不重复打断');
        const submits = submittedActions(state);
        assert.equal(submits.length, 1);
        assert.equal(submits[0].body.requestId, 'late-lease');
      });
  });

  it('times out with an explicit toast when no lease ever arrives', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'x' }] },
      async ({ openDialog, clickRollback, state, interrupt, advance }) => {
        interrupt.markInterruptPending('agent-1', 0);
        openDialog();
        const click = clickRollback();
        await drainMicrotasks();
        await advance(30000); // 模块私有 30s 上限
        await click;
        assert.equal(submittedActions(state).length, 0, '无 lease 不提交');
        assert.ok(state.toasts.some((t) => t.status === 'error' && t.title.includes('超时')),
          '超时给出明确 toast');
      });
  });

  it('fails fast when the refreshed lease has no rollback targets', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'x' }] },
      async ({ openDialog, clickRollback, state, interrupt, timer, advance, setRequests }) => {
        interrupt.markInterruptPending('agent-1', 0);
        timer(400, () => {
          setRequests([{ requestId: 'bare-lease', actions: [] }]);
        });
        openDialog();
        const click = clickRollback();
        await drainMicrotasks();
        await advance(400);
        await click;
        assert.equal(submittedActions(state).length, 0);
        assert.ok(state.toasts.some((t) => t.status === 'error' && t.title.includes('可回退')),
          'lease 无回退点时明确提示');
      });
  });

  it('aborts without submitting when the session is switched away while waiting', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'x' }] },
      async ({ openDialog, clickRollback, state, interrupt, c, setMessages, timer, advance }) => {
        interrupt.markInterruptPending('agent-1', 0);
        // 视图身份先落定（token 携带身份）：身份切换会清空视图内容（生产语义），
        // 随后按真实加载顺序装入本会话消息。等待期间再切到另一个会话。
        c.read(`applySessionViewPatch({ identity: { agentId: 'agent-1', sessionId: 'A' } })`);
        setMessages([{ role: 'user', turn: 0, content: 'x' }]);
        timer(400, () => {
          c.read(`applySessionViewPatch({ identity: { agentId: 'agent-1', sessionId: 'B' } });
            currentInputRequests = [{ requestId: 'other-session-lease', actions: [
              { id: 'rollback_to_call', data: { availableCallIndices: [0] } },
            ] }];`);
        });
        openDialog();
        const click = clickRollback();
        await drainMicrotasks();
        await advance(400);
        await click;
        assert.equal(submittedActions(state).length, 0,
          '会话切走后绝不把旧会话的回退提交出去');
      });
  });

  it('aborts immediately when the interrupt request itself fails', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'x' }] },
      async ({ openDialog, clickRollback, state }) => {
        state.flags.runtimeCalling = true;
        state.flags.interruptResult = { ok: false, reason: 'request-failed' };
        openDialog();
        await clickRollback();
        assert.equal(submittedActions(state).length, 0,
          '打断失败（轮次不会终止）时放弃等待');
        assert.equal(state.toasts.filter((t) => t.title.includes('超时')).length, 0,
          '不经历超时才发现失败');
      });
  });

  it('compact confirm marks the compact lease and submits the same bound runtime', async () => {
    await withRollbackCase({
      messages: [{ role: 'user', turn: 0, content: 'x' }],
      inputRequests: [{ requestId: 'compact-lease', actions: [{ id: 'compact_from_call', data: { availableCallIndices: [0] } }] }],
    }, async ({ openDialog, clickCompact, state, c, rollbackDomain }) => {
      openDialog();
      await clickCompact();
      const submits = submittedActions(state);
      assert.equal(submits.length, 1);
      assert.equal(submits[0].input.actionId, 'compact_from_call');
      assert.equal(submits[0].input.payload.callIndex, 0);
      // 压缩标志与 patch 在提交前落地（渲染据此进入 compacting 模式）
      assert.equal(rollbackDomain.partialCompactInFlight, true);
      assert.equal(rollbackDomain.partialCompactContextKey, 'test-session',
        '压缩上下文键写入 owner（零桥键，消费方直读活绑定）');
      assert.equal(c.read('JSON.stringify(currentInputRequests)'), '[]',
        '压缩动作乐观清空输入请求（patch 门写入）');
    });
  });
});

// ── 回退预填归页面 ──────────────────────────────────────────────────────
// 被回退消息的原文由页面写回输入框，不交给运行时保管。曾经的做法是把它随
// 回退动作发给运行时、由它经下一次输入请求回传：线程对话里该请求只被撤销、
// 永不被应答，原文于是在每次空闲时被重新送回输入框（用户删掉也会复现）。

describe('rollback prefill is owned by the page, not the runtime', () => {
  it('submits only the call index and writes the prefill into the page draft slot', async () => {
    await withRollbackCase({
      messages: [{ role: 'user', turn: 0, content: 'draft me' }],
      inputRequests: leaseWithIndices([0]),
    }, async ({ openDialog, clickRollback, state }) => {
      openDialog();
      await clickRollback();

      assert.deepEqual(submittedActions(state).map((entry) => entry.input.payload), [{ callIndex: 0 }],
        '运行时不接收原文：回退动作只带轮次号');
      assert.equal(state.textarea.value, 'draft me',
        '原文由页面写入输入框当前绑定的会话草稿槽位');
    });
  });

  it('writes no prefill when the rollback response is rejected', async () => {
    await withRollbackCase({
      messages: [{ role: 'user', turn: 0, content: 'draft me' }],
      inputRequests: leaseWithIndices([0]),
    }, async ({ openDialog, clickRollback, state }) => {
      state.flags.submitOk = false;
      openDialog();
      await clickRollback();

      assert.equal(submittedActions(state).length, 1, '回退请求已发出');
      assert.equal(state.textarea.value, '', '回退未被接受时输入框不出现预填');
      assert.ok(state.toasts.some((t) => t.status === 'error' && t.title.includes('回退')),
        '提交失败有用户可见反馈');
    });
  });
});

// ── 回退预填还原完整草稿（ADR-0035 2026-12-16 扩展）────────────────────
//
// 承诺：回退被接受后，被回退那轮的输入以「一份草稿」回到 composer——正文、
// 技能 pill、图片、三类引用；每一项在还原时刻重新判定是否仍然有效，失效的
// 不还原并一条 toast 告知；输入框已有内容时整体跳过，不做部分合并。
// 数据来源是对话记录里的结构化事实（msg.content / msg.images / 紧邻系统行的
// tag），不从正文猜命令。

/**
 * 一轮带全量附件的记录：前一轮之后是运行时写的提醒行（两枚技能：一枚仍在
 * 清单、一枚已下线；三类引用），再是目标用户消息（index 7，turn 1）。
 */
const FULL_TURN_MESSAGES = [
  { role: 'user', turn: 0, content: 'earlier turn' },
  { role: 'assistant', turn: 0 },
  { role: 'system', source: 'skill', tag: { kind: 'skill-activation', skill: 'kept' }, content: '[技能激活：kept]' },
  { role: 'system', source: 'skill', tag: { kind: 'skill-activation', skill: 'gone' }, content: '[技能激活：gone]' },
  { role: 'system', tag: { kind: 'session-reference', references: [{ agentId: 'ph', sessionId: 's-1', title: '旧会话' }] } },
  { role: 'system', tag: { kind: 'topic-reference', references: [{ agentId: 'ph', topicId: 't-1', title: '主题' }] } },
  { role: 'system', tag: { kind: 'file-reference', references: [{ path: 'D:/code/a.js' }] } },
  {
    role: 'user', turn: 1, content: '/kept /gone look at this',
    images: [
      { path: '/data/images/ok.png', mediaType: 'image/png', source: 'upload' },
      { path: '/data/images/lost.png', mediaType: 'image/png', source: 'upload' },
    ],
  },
];
const FULL_TURN_TARGET_INDEX = FULL_TURN_MESSAGES.length - 1;

/** 当前命令清单里只剩 skill.kept；图片可达性由探测桩按文件名判定。 */
async function prepareRestoreEnvironment(c, { reachable }) {
  const slash = await c.load('public/src/modules/slash-menu.js');
  slash.SlashMenu.registerCommands([
    { name: 'skill.kept', kind: 'prompt', destination: 'session' },
    { name: 'trim', destination: 'host' },
  ]);
  const restore = await c.load('public/src/modules/rollback-draft-restore.js');
  restore.__testRollbackDraft.probeImage = async (url) => reachable.some(name => url.includes(name));
}

/** 读回 composer 当前挂着的附件（各自域的公开读面；桶键 = 当前活动附件键）。 */
async function readComposerAttachments(c) {
  const persistent = await c.load('public/src/modules/persistent-input.js');
  const sessionRef = await c.load('public/src/modules/session-reference-picker.js');
  const topicRef = await c.load('public/src/modules/topic-reference-picker.js');
  const fileRef = await c.load('public/src/modules/file-reference-picker.js');
  const slash = await c.load('public/src/modules/slash-menu.js');
  const key = sessionRef.activeKey() || 'default';
  return {
    key,
    images: persistent.__testInputState.pendingImageBuckets.get(key) || [],
    prompts: slash.ClawSlash.hasPendingPrompts(key) ? slash.ClawSlash.takePrompts(key) : [],
    sessionRefs: sessionRef.peekSessionReferences(key),
    topicRefs: topicRef.peekTopicReferences(key),
    fileRefs: fileRef.peekFileReferences(key),
  };
}

describe('rollback restores the full draft from the transcript', () => {
  it('restores text without the pill prefixes, live skills, reachable images and references; reports what was dropped',
    async () => {
      await withRollbackCase({ messages: FULL_TURN_MESSAGES, inputRequests: leaseWithIndices([1]) },
        async ({ c, openDialogAt, clickRollback, state }) => {
          await prepareRestoreEnvironment(c, { reachable: ['ok.png'] });
          openDialogAt(FULL_TURN_TARGET_INDEX);
          await clickRollback();

          assert.equal(state.textarea.value, 'look at this',
            '正文回到输入框，发送时拼进去的两枚 pill 短名前缀被剥掉');
          const attached = await readComposerAttachments(c);
          assert.deepEqual(attached.prompts.map(cmd => cmd.name), ['skill.kept'],
            '仍在命令清单里的技能还原为 pill，已下线的技能不还原');
          assert.deepEqual(attached.images.map(entry => entry.path), ['/data/images/ok.png'],
            '当前主机可达的图片以库引用回到图片桶');
          assert.equal(attached.images[0]._base64, undefined, '引用条目不持有字节（已上传即引用，不重传）');
          assert.deepEqual(attached.sessionRefs.map(ref => ref.sessionId), ['s-1'], '会话引用回到选择器');
          assert.deepEqual(attached.topicRefs.map(ref => ref.topicId), ['t-1'], '主题引用回到选择器');
          assert.deepEqual(attached.fileRefs.map(ref => ref.path), ['D:/code/a.js'], '文件引用回到选择器');

          const dropped = state.toasts.find(t => t.title === '部分附件未能还原');
          assert.ok(dropped, '有附件未能还原时给一条说明，不静默');
          assert.match(dropped.description, /技能 \/gone 已不可用，未还原/);
          assert.match(dropped.description, /第 2 张图片在当前主机取不到，未还原/,
            '取不到的图片按被回退消息里的序号指认');
          assert.doesNotMatch(dropped.description, /kept|ok\.png|第 1 张/, '已还原的项不出现在缺失说明里');
        });
    });

  it('skips the whole restore while the composer already holds a draft', async () => {
    await withRollbackCase({ messages: FULL_TURN_MESSAGES, inputRequests: leaseWithIndices([0]) },
      async ({ c, openDialog, clickRollback, state }) => {
        await prepareRestoreEnvironment(c, { reachable: ['ok.png'] });
        state.textarea.value = 'typing something else';
        openDialog();
        await clickRollback();

        assert.equal(submittedActions(state).length, 1, '回退本身照常提交');
        assert.equal(state.textarea.value, 'typing something else', '用户正在输入的内容不被覆盖');
        const attached = await readComposerAttachments(c);
        assert.equal(attached.images.length + attached.prompts.length
          + attached.sessionRefs.length + attached.topicRefs.length + attached.fileRefs.length, 0,
          '整体跳过：附件不合并进用户已有的草稿');
        assert.equal(state.toasts.some(t => t.title === '部分附件未能还原'), false,
          '没有尝试还原，也就没有缺失说明');
      });
  });

  it('does not strip a leading /word that was not an activated skill of this turn', async () => {
    const messages = [
      { role: 'user', turn: 0, content: 'earlier turn' },
      { role: 'assistant', turn: 0 },
      { role: 'system', source: 'skill', tag: { kind: 'skill-activation', skill: 'kept' }, content: '[技能激活：kept]' },
      { role: 'user', turn: 1, content: '/kept please read /etc/hosts and keep /kept as text' },
    ];
    await withRollbackCase({ messages, inputRequests: leaseWithIndices([1]) },
      async ({ c, openDialogAt, clickRollback, state }) => {
        await prepareRestoreEnvironment(c, { reachable: [] });
        openDialogAt(messages.length - 1);
        await clickRollback();

        assert.equal(state.textarea.value, 'please read /etc/hosts and keep /kept as text',
          '只剥正文开头、且属于本轮激活技能的片段：正文中间的斜杠词原样保留');
      });
  });
});

// ── 等待链重入保护 ──────────────────────────────────────────────────────

describe('rollback lease await re-entrancy guard', () => {
  it('second confirm while one await is in flight gets a busy toast and no second submit', async () => {
    await withRollbackCase({ messages: [{ role: 'user', turn: 0, content: 'x' }] },
      async ({ openDialog, state, advance }) => {
        let releaseInterrupt;
        state.gates.manualStop = new Promise((resolve) => { releaseInterrupt = resolve; });
        state.flags.runtimeCalling = true;

        openDialog();
        const card = state.choiceContainer.children[0];
        const button = card.querySelector('[data-mode="rollback"]');
        const first = button.dispatch('click');
        await drainMicrotasks();
        // 首次确认挂在打断请求上，此时再次点击同一个按钮
        await button.dispatch('click');
        assert.ok(state.toasts.some((t) => t.title.includes('等待轮次结束')),
          '重入给出「已在等待」提示');

        releaseInterrupt();
        state.gates.manualStop = null;
        await drainMicrotasks(); // 首个等待链进入轮询
        await advance(30000);    // 无 lease 到达 → 私有 30s 上限超时
        await first;
        assert.equal(submittedActions(state).length, 0, '重入与超时都不得提交');
      });
  });
});

// ── input-render：lease 携带的动作失败 toast ──────────────────────────────

describe('lease action error toast (input-render.js)', () => {
  function loadNotifyLeaseActionError() {
    const ctx = createFrontendSandbox({ currentLanguage: 'zh' });
    const toasts = [];
    ctx.ClawToast = { show: (opts) => { toasts.push(opts); } };
    const source = fs.readFileSync('public/src/modules/input-render.js', 'utf8');
    const block = source.slice(
      source.indexOf('let _lastLeaseActionErrorToastedId = null;'),
      source.indexOf('// 渲染输入请求'),
    );
    assert.ok(block.includes('function _notifyLeaseActionError'),
      '源码提取块应包含目标函数（提取锚点漂移时失败提醒同步）');
    ctx.run(block);
    ctx.state = { toasts };
    return ctx;
  }

  it('toasts the carried error once per lease and dedupes re-renders', () => {
    const ctx = loadNotifyLeaseActionError();
    const lease = {
      requestId: 'err-lease',
      actions: [{ id: 'rollback_to_call', data: { availableCallIndices: [0], lastActionError: 'checkpoint 不存在' } }],
    };
    ctx.run(`_notifyLeaseActionError(${JSON.stringify(lease)})`);
    ctx.run(`_notifyLeaseActionError(${JSON.stringify(lease)})`);
    assert.equal(ctx.state.toasts.length, 1, '同一 lease 重复渲染只提示一次');
    assert.equal(ctx.state.toasts[0].status, 'error');
    assert.equal(ctx.state.toasts[0].description, 'checkpoint 不存在');

    // 下一个 lease（不同 requestId）携带新错误时再次提示
    const next = {
      requestId: 'err-lease-2',
      actions: [{ id: 'rollback_to_call', data: { lastActionError: '另一个错误' } }],
    };
    ctx.run(`_notifyLeaseActionError(${JSON.stringify(next)})`);
    assert.equal(ctx.state.toasts.length, 2);
  });

  it('stays silent for leases without a carried error', () => {
    const ctx = loadNotifyLeaseActionError();
    ctx.run(`_notifyLeaseActionError({ requestId: 'ok-lease', actions: [
      { id: 'rollback_to_call', data: { availableCallIndices: [0] } },
    ] })`);
    ctx.run('_notifyLeaseActionError({ requestId: "no-actions" })');
    assert.equal(ctx.state.toasts.length, 0);
  });
});

// ── runtime：getNextTurnActions 一次性携带 lastActionError ────────────────

describe('runtime getNextTurnActions carries lastActionError once', () => {
  function loadGetNextTurnActions() {
    const ctx = createFrontendSandbox({ console: { ...console, warn() {} } });
    const source = fs.readFileSync('scripts/run-prebuilt-agent.js', 'utf8');
    const block = source.slice(
      source.indexOf('getNextTurnActions() {'),
      source.indexOf('\n  }', source.indexOf('getNextTurnActions() {')) + 4,
    );
    assert.ok(block.includes('availableCallIndices'), '源码提取锚点校验');
    ctx.run(`
      var NEXT_TURN_ACTIONS = [
        { id: 'rollback_to_call', label: '回滚到指定轮次', kind: 'rollback', variant: 'secondary' },
        { id: 'compact_from_call', label: '从指定轮次压缩', kind: 'compact', variant: 'secondary' },
      ];
      var lifecycle = { agent: null, _lastActionError: null };
      lifecycle.getNextTurnActions = function ${block.trim()};
    `);
    return ctx;
  }

  it('attaches the recorded error once, then clears it', () => {
    const ctx = loadGetNextTurnActions();
    ctx.run(`
      lifecycle.agent = { _callIndex: 1, _callCheckpoints: [
        { callIndex: 0 }, { callIndex: 1 },
      ] };
      lifecycle._lastActionError = 'rollbackToCall 失败';
    `);
    const first = ctx.run('lifecycle.getNextTurnActions()');
    assert.ok(first.every((action) => action.data.lastActionError === 'rollbackToCall 失败'),
      '失败原因随本轮 lease actions 携带');
    assert.equal(JSON.stringify(first[0].data.availableCallIndices), '[0,1]');

    const second = ctx.run('lifecycle.getNextTurnActions()');
    assert.ok(second.every((action) => !('lastActionError' in action.data)),
      '读后即清：下一次广播不再携带');
  });

  it('keeps returning undefined when no checkpoints exist', () => {
    const ctx = loadGetNextTurnActions();
    ctx.run('lifecycle.agent = { _callIndex: 0, _callCheckpoints: [] };');
    assert.equal(ctx.run('lifecycle.getNextTurnActions()'), undefined,
      '无回退点时不广播动作（回归：回退到空转录后输入面无动作 lease）');
  });
});
