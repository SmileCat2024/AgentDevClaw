/**
 * frontend-input-convergence.test.js — 工单 037 验收用例（输入面触发权收敛）
 *
 * 覆盖工单验收节三条用例：
 *   1. 状态写入自动触发：applySessionViewPatch({ inputRequests }) 后输入面
 *      渲染无需手动 poke（hook → notifyInputSurfaceChanged 订阅生效）
 *   2. 契约 §8 事件→显示映射逐行锁死（poll 变化 / 会话切换 / 主视图渲染 /
 *      calling 翻转 / choice 交互与拒绝 / 回退对话框关闭 / 提交成功 / 排队同步）
 *   3. 乐观即时性：提交成功后输入面更新不依赖 poll（同步完成）
 *
 * 加载路线（P2 跨批测试迁移）：
 *   - classic 相（`sandbox.loadSource` / `sandbox.run`）：action-dispatcher +
 *     session-view-state + input-composer + input-render + rollback-dialog（同步注册壳）
 *     + persistent-input 片段——输入面的渲染入口与模式矩阵仍是 classic（与
 *     index.html 加载序语义一致），mini DOM 方式参考
 *     test/frontend-input-composer.test.js。
 *   - 会话视图存储键按生产协议在 classic 相 register（app-core 只 defineKey），
 *     ESM owner claim 后 classic 与 ESM 两侧读写同一份状态。
 *   - ESM 相：`c.load` 真实 import —— sse-client（排队锚点与 queued-inputs 事件入口）、
 *     input-actions（动作提交与回退可用性）、choice-input（选择卡整域）、
 *     rollback-dialog-runtime（回退对话框与运行期编排）。每个用例独占一份 window
 *     与一张 ESM 图（withP2EsmCase）：模块私有状态（乐观锚点、已观察排队 id、
 *     快照缓存）不跨用例残留，用例体经 createConvergenceSandbox() 取当前用例的
 *     沙箱外观。
 *   - 排队事件走真实公开入口：bootSseClient() + MockEventSource 的 queued-inputs 帧；
 *     选择卡与回退动作走真实分发器动作（choice.*）与 rollback-dialog-runtime 的
 *     requestRollbackEdit 具名导出。
 */

import fs from 'node:fs';
import { describe, it as nodeIt } from 'node:test';
import assert from 'node:assert/strict';
import { Renderer } from 'marked';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

// ── Mini DOM：与 frontend-input-composer.test.js 同款最小元素树 ─────────────

function matchesSimple(part, el) {
  if (part.startsWith('.')) return el.classList.contains(part.slice(1));
  if (part.startsWith('#')) return el.id === part.slice(1);
  if (part.startsWith('[')) {
    const inner = part.slice(1, -1);
    const eqIdx = inner.indexOf('=');
    if (eqIdx === -1) return el.getAttribute(inner) != null;
    const isPrefix = inner[eqIdx - 1] === '^' && inner[eqIdx + 1] === '=';
    const attr = isPrefix ? inner.slice(0, eqIdx - 1) : inner.slice(0, eqIdx);
    const value = inner.slice(eqIdx + 1).replace(/^"|"$/g, '');
    const actual = el.getAttribute(attr);
    if (isPrefix) return String(actual ?? '').startsWith(value);
    return String(actual ?? '') === value;
  }
  return el.tagName === part.toUpperCase();
}

function selectorPredicate(selector) {
  const groups = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
  return (el) => groups.some((group) =>
    group.split(/\s*>\s*|\s+/).filter(Boolean).every((part) => {
      if (part.startsWith(':')) return true;
      return matchesSimple(part, el);
    }));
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
    if (predicate(child)) out.push(child);
    findAllDeep(child, predicate, out);
  }
  return out;
}

function createMiniElement(tagName, doc) {
  const classes = new Set();
  const attributes = new Map();
  // 元素级监听按类型登记：卡片模板里的动作按钮（回退对话框等）经
  // addEventListener 接线，用例通过 dispatch(type) 触发真实处理器。
  const listeners = new Map();
  const dataset = new Proxy({}, {
    set(target, key, value) {
      target[key] = value;
      const kebab = String(key).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
      attributes.set('data-' + kebab, String(value));
      return true;
    },
    get(target, key) { return target[key]; },
    deleteProperty(target, key) {
      delete target[key];
      attributes.delete('data-' + String(key).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
      return true;
    },
  });
  const el = {
    tagName: String(tagName).toUpperCase(),
    children: [],
    parentNode: null,
    textContent: '',
    value: '',
    rows: 1,
    disabled: false,
    type: '',
    accept: '',
    multiple: false,
    placeholder: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    title: '',
    selectionStart: 0,
    selectionEnd: 0,
    style: {},
    dataset,
    get id() { return attributes.has('id') ? attributes.get('id') : ''; },
    set id(value) {
      if (value) attributes.set('id', String(value));
      else attributes.delete('id');
    },
    classList: {
      add: (...names) => { names.forEach((n) => classes.add(n)); },
      remove: (...names) => { names.forEach((n) => classes.delete(n)); },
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
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((fn) => fn !== handler));
    },
    /** 触发本元素上已登记的某类监听（不传事件对象），等全部处理器结束。 */
    dispatch(type) {
      return Promise.all((listeners.get(type) || []).map((handler) => handler()));
    },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(node, ref) {
      if (!node) return node;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    },
    removeChild(child) {
      this.children = this.children.filter((c) => c !== child);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    contains(target) {
      return this.children.some((c) => c === target || c.contains(target));
    },
    querySelector(selector) {
      return findFirst(this, selectorPredicate(selector));
    },
    closest(selector) {
      const predicate = selectorPredicate(selector);
      let node = this;
      while (node) {
        if (predicate(node)) return node;
        node = node.parentNode;
      }
      return null;
    },
    querySelectorAll(selector) {
      return findAllDeep(this, selectorPredicate(selector));
    },
    // 活集合计数（chat-viewport 的 getChatViewportMetrics 每帧数行）：按 class
    // 名收集后代元素，与 querySelectorAll('.name') 同口径。
    getElementsByClassName(name) {
      return findAllDeep(this, (node) => node.classList.contains(name));
    },
    get isConnected() {
      let node = this;
      while (node.parentNode) node = node.parentNode;
      return doc ? node === doc.body : false;
    },
    get firstElementChild() { return this.children[0] || null; },
    focus() { if (doc) doc.activeElement = this; },
    blur() { if (doc && doc.activeElement === this) doc.activeElement = doc.body; },
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
  };
  // innerHTML 的标签树构建：卡片模板（选择卡 / 回退对话框）以字符串装配，
  // 真实 DOM 会在赋值时建树，测试要断言结构与其 querySelector 就必须同样建树。
  // 只构建标签/属性（class/id/data-*），文本节点忽略——断言面是结构与接线。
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

/**
 * 新增可达模块（queue-projection → thread-store-domain → workspace-actions →
 * trim-page）在模块求值期按 id 取自己的节点并注册监听；生产里这些节点由
 * index.html 提供。夹具按 id 建最小节点，避免把"元素缺席"当成被测链路的
 * 事实（它们只有 id，不参与 class 选择器断言）。
 */
const NEWLY_REACHABLE_ELEMENT_IDS = [
  // app-core 的 classic 顶层 const（chat-renderer 的容器）：必须在 app-core 装载前
  // 就存在，回显气泡才落到本用例断言的同一个节点上。
  'chat-container',
  // chat-renderer → debug-panel-host（Markdown 文件链接「在面板中打开」的请求入口
  // 经它 import）：面板宿主在模块求值期给面板 body 装 scroll 监听（顶部渐隐
  // 遮罩），节点缺席即在求值期抛错，整张 ESM 图装载失败。
  'feature-panel-body',
  // trim-page
  'trim-page', 'trim-page-list', 'trim-page-title', 'trim-page-submit',
  'trim-page-mode', 'trim-page-ratio-config', 'trim-page-manual-config',
  'trim-page-ratio-slider', 'trim-page-ratio-input', 'trim-page-readout',
  'trim-page-summary-toggle', 'trim-page-archive-toggle', 'trim-page-archive-row',
  'trim-page-keep-skill-toggle', 'trim-page-keep-skill-control',
  'trim-page-keep-skill-value', 'trim-page-keep-skill-dec', 'trim-page-keep-skill-inc',
  // session-dialogs（分支对话框）
  'branch-dialog', 'branch-round-list', 'branch-footer-info',
  // P4 T2 收尾批次：sidebar-render 迁 ESM 后在**模块求值期**给侧栏容器装
  // click / contextmenu 委托（app-core 的 domRefs 是加载期 getElementById 的
  // const 引用）；index.html 静态提供这些节点，夹具按 id 建最小节点。
  'agent-list', 'external-agent-list', 'external-group', 'external-count', 'current-agent-name',
];


const TRIM_PAGE_ELEMENT_IDS = [
  'trim-page', 'trim-page-list', 'trim-page-title', 'trim-page-submit',
  'trim-page-mode', 'trim-page-ratio-config', 'trim-page-manual-config',
  'trim-page-ratio-slider', 'trim-page-ratio-input', 'trim-page-readout',
  'trim-page-summary-toggle', 'trim-page-archive-toggle', 'trim-page-archive-row',
  'trim-page-keep-skill-toggle', 'trim-page-keep-skill-control',
  'trim-page-keep-skill-value', 'trim-page-keep-skill-dec', 'trim-page-keep-skill-inc',
];

function createMiniDocument() {
  const doc = { activeElement: null, readyState: 'complete' };
  doc.body = createMiniElement('body', doc);
  doc.body.contains = function (node) { return node === this || this.contains(node); };
  doc.createElement = (tag) => createMiniElement(tag, doc);
  doc.getElementById = (id) => findAllDeep(doc.body, (el) => el.id === id)[0] || null;
  doc.querySelector = (selector) => findFirst(doc.body, selectorPredicate(selector));
  doc.querySelectorAll = (selector) => findAllDeep(doc.body, selectorPredicate(selector));
  doc.addEventListener = () => {};
  for (const id of NEWLY_REACHABLE_ELEMENT_IDS) {
    const node = doc.createElement('div');
    node.id = id;
    doc.body.appendChild(node);
  }
  return doc;
}

// ── 用例上下文：classic 输入面链 + 真实 import 的 sse-client 图 ────────────

class MockEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.onerror = null;
    MockEventSource.instances.push(this);
  }
  addEventListener(kind, fn) {
    if (!this.listeners.has(kind)) this.listeners.set(kind, []);
    this.listeners.get(kind).push(fn);
  }
  close() { this.readyState = 2; }
  emit(kind, data) {
    this.readyState = 1;
    for (const fn of this.listeners.get(kind) || []) fn({ data: JSON.stringify(data) });
  }
}

const latestSseSource = () => MockEventSource.instances[MockEventSource.instances.length - 1] || null;

/**
 * sse-client 图在装载期 `...window.createXHost()` 取宿主面。本文件只消费排队
 * 锚点语义与 queued-inputs 帧，不驱动通知 / 元数据提交 / 轮询 / runtime 消失
 * 路径——这些域的真实行为由各自测试文件覆盖（frontend-sse-client 等）。
 * 因此这里按生产 seam 提供最小宿主面，不复制任何业务策略。
 */
function createSseGraphHostStubs({ container, pollState } = {}) {
  return {
    createAgentCallStatesHost: () => ({}),
    createMetadataCommitHost: () => ({}),
    createRuntimeNotFoundHost: () => ({}),
    // 轮询协调器宿主（生产由 app-main 提供）：input-actions / choice-input 已改为
    // 直接 import poll-coordinator-host，本文件按该 seam 提供最小可用宿主，
    // 直接用真实 poll 模块，不保留 window.poll 回退。
    createPollCoordinatorHost: () => ({
      // 真实 poll 模块的宿主 seam（生产由 app-main 提供）。run 记次并支持用例
      // 挂 hook，以便在 poll 真实调用点观察状态（不再用 window.poll 桩）。
      run: () => {
        pollState.runs += 1;
        return pollState.hook ? Promise.resolve(pollState.hook()) : Promise.resolve();
      },
      fastInterval: () => 2000,
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: (id) => clearTimeout(id),
    }),
    // call 活动容器：input-actions 的 submitInputAction 与 classic 侧共享同一 Map
    // 引用（生产由 app-core 的 createP2BootstrapCallActivityHost 交出）。
    createP2BootstrapCallActivityHost: () => ({
      _agentCallActive: new Map(),
      _recentlyFinishedRuntimes: new Set(),
      _seenChoiceAlertIds: new Set(),
      _autoTitleTriggered: new Set(),
      _lastInterruptUserActionAt: 0,
    }),
    // DOM 引用（input-actions 回退按钮同步扫描 .message-row 的根节点）
    createP2BootstrapDomHost: () => ({ container }),
    // 其余 P2 bootstrap 适配 seam：本文件不驱动这些域的路径
    createP2BootstrapSessionSwitchHost: () => ({}),
    // 聊天表面状态宿主（生产由 app-core 提供）：输入面渲染器的视口声明读
    // 跟随开关与滚动抑制标志，成对转发到沙箱全局（原 classic 裸标识符同源）。
    // 宿主工厂在用例体被调用时，globalThis.window 已是本 case 的沙箱。
    createP2BootstrapChatSurfaceHost: () => ({
      get followLatestEnabled() { return window.followLatestEnabled; },
      set followLatestEnabled(value) { window.followLatestEnabled = value; },
      get suppressFollowScrollEvent() { return window.suppressFollowScrollEvent; },
      set suppressFollowScrollEvent(value) { window.suppressFollowScrollEvent = value; },
      get showChatProcess() { return window.showChatProcess; },
      set showChatProcess(value) { window.showChatProcess = value; },
    }),
    createP2BootstrapSidebarHost: () => ({}),
    // SSE / 列表快照 / 元数据提交等已迁 ESM 域的装载期宿主 seam（生产分别由
    // sidebar-render / session-view-state / app-main 交出）：本文件不驱动这些域。
    createP2BootstrapSidebarRenderHost: () => ({}),
    createAgentSnapshotLoaderHost: () => ({ state: { suppressRender: true } }),
    createSessionDataLoaderHost: () => ({}),
    createRuntimeStatusLoaderHost: () => ({}),
    createP2BootstrapPhSessionHost: () => ({}),
    createP2BootstrapDebugPanelHost: () => ({}),
    createRuntimePollHost: () => ({}),
    createPollCycleHost: () => ({}),
    createPollMaintenanceHost: () => ({}),
    AgentLoaderHost: { loadedAgentDetailIds: new Set() },
  };
}

/**
 * 用例作用域内的沙箱外观：`ctx.run` / `ctx.loadSource` / `ctx.state` 是本用例
 * 专属面，其余读写原样转发到真实沙箱全局（`ctx.fetch = …` 之类与原来一致）。
 */
function createCaseApi(c, state, sse, net, inputActions, choiceInput) {
  const base = {
    state,
    sse,
    /** 真实选择卡模块（命名导出 + 模块私有交互状态；classic 消费方经桥键取用）。 */
    choiceInput,
    /** 真实动作提交（ESM 入口；classic 消费方经 window 晚绑定，本文件直接调用）。 */
    submitInputAction: (...args) => inputActions.submitInputAction(...args),
    run: (code) => c.read(code),
    loadSource: (rel) => c.sandbox.loadSource(rel),
    /** 真实 SSE 入口：queued-inputs 帧（sse-client 的唯一排队事件消费路径）。 */
    emitQueued: (data, agentId = 'agent-1') => {
      const source = latestSseSource();
      assert.ok(source, 'sse-client 已建连（queued-inputs 帧需要真实连接）');
      source.emit('queued-inputs', { agentId, data });
    },
    /** 真实 SSE 入口：任意帧（shutdown 等连接生命周期帧）。 */
    emitSse: (name, data = {}) => {
      const source = latestSseSource();
      assert.ok(source, 'sse-client 已建连（帧需要真实连接）');
      source.emit(name, data);
    },
    /** 真实 import 一个仓库内 ESM 模块（本用例图内同一实例）。 */
    loadModule: (rel) => c.load(rel),
    noteQueuedOptimistic: (...args) => sse.noteQueuedOptimistic(...args),
    reconcileQueuedTexts: (...args) => sse.reconcileQueuedTexts(...args),
    getLastQueuedSnapshot: (...args) => sse.getLastQueuedSnapshot(...args),
    window: c.window,
    get document() { return c.window.document; },
    // 网络面：写穿到 case 的委托（classic 与 ESM 两侧同时生效）
    get fetch() { return (url, init) => (net.impl ? net.impl(url, init) : c.window.fetch(url, init)); },
    set fetch(fn) { net.impl = fn; },
  };
  return new Proxy(base, {
    get(target, prop) { return prop in target ? target[prop] : c.window[prop]; },
    set(target, prop, value) {
      if (prop in target) { target[prop] = value; return true; }
      c.window[prop] = value;
      return true;
    },
    has(target, prop) { return prop in target || prop in c.window; },
  });
}

/**
 * 会话视图存储键与 setter（app-core.js 在生产里提供的同一批符号）。
 *
 * 存储键按**生产协议**在 classic 相 register（app-core 只 defineKey、不另声明
 * 同名 let），因此 classic 侧裸读写与 ESM owner（session-view-storage）claim 后
 * 的读写是同一份状态——choice-input / input-actions 读到的 `currentInputRequests`
 * 就是 `applySessionViewPatch` 刚写进去的那一份，不靠测试副本。
 */
const CONVERGENCE_STATE_PRELUDE = `
  // 会话视图存储键按生产协议在 classic 相 register（app-core 只 defineKey、不另声明
  // 同名 let），因此 classic 侧裸读写与 ESM owner（session-view-storage）claim 后的
  // 读写是同一份状态——choice-input / input-actions 读到的 currentInputRequests 就是
  // applySessionViewPatch 刚写进去的那一份，不靠测试副本。
  // session-view-storage 的 10 个桥键由真实 app-core（本相第一支脚本）注册，
  // 这里不再重复 defineKey（唯一注册制，重复会抛错）。
  // 输入队列桥键（§3 级 6 输入）+ 投影归属：P4 输入面批次起由 persistent-input
  // 在模块相注册（本文件在用例体里真实 import 它），这里不再重复 defineKey
  //（唯一注册制，重复会抛错）。
  currentRuntimeConnected = true;
  var _switchEpoch = 0;
`;

/** 一个用例的加载环境：mini DOM + classic 输入面链 + sse-client 图的宿主桩。 */
function convergenceCaseOptions() {
  // 网络面委托：ESM 模块以裸 fetch 调用（主 realm 的 globalThis.fetch 是 case
  // 开始时的快照），classic 代码走沙箱全局 fetch。两者都指向同一个委托函数，
  // 用例内 `ctx.fetch = …` 换实现时不会因 realm 差异失联。
  const net = { impl: null };
  const pollState = { runs: 0, hook: null };
  const fetchBridge = (url, init) => (net.impl
    ? net.impl(url, init)
    : Promise.resolve({ ok: false, status: 0, json: async () => ({}), text: async () => '' }));
  const doc = createMiniDocument();
  const container = createMiniElement('div', doc);
  container.id = 'user-input-container';
  doc.body.appendChild(container);
  const choiceContainer = createMiniElement('div', doc);
  choiceContainer.id = 'choice-input-container';
  doc.body.appendChild(choiceContainer);

  const state = { doc, container, choiceContainer, liveKey: 'session-a', poll: pollState };

  const caseGlobals = {
        document: doc,
        EventSource: MockEventSource,
        URLSearchParams,
        ClawToast: { show() {} },
        // vendor 面（index.html 的 marked UMD 先于 module 标签）：markdown-utils 在求值期
        // new Renderer() 并 setOptions；本文件不让消息真的走 markdown，parse 保持原样返回。
        // chat-renderer 渲染消息固定传 fileLinks:true，renderMarkdown 在该分支改走
        // lexer → Parser（不再调 parse）；Parser 同样保持原样返回，两条路径口径一致。
        marked: {
          parse: (markdown) => String(markdown ?? ''),
          Renderer,
          Parser: class { parse(tokens) { return tokens.map((token) => token.raw || '').join(''); } },
          lexer: (markdown) => [{ raw: String(markdown ?? '') }],
          setOptions() {},
        },
        performance: { now: () => Date.now() },
        fetch: fetchBridge,
        currentLanguage: 'zh',
        currentMessages: [],
        currentInputRequests: [],
        readOnlyMode: false,
        followLatestEnabled: false,
        // 回退 / 压缩域状态不播种：owner 是 p2-w2-3b-rollback-domain（零桥键），
        // 测试基座在它进图后把同名属性接成模块读写代理。
        _agentCallActive: new Map(),
        // 语音域（默认无录音）
        _voiceRecording: false,
        _voiceStopping: false,
        _voiceTranscribing: false,
        _voicePendingSend: false,
        _voiceCacheKey: null,
        _pendingVoiceResults: {},
        // 依赖函数 stub
        t: (key) => key,
        getRuntimeContextKey: () => state.liveKey,
        _getSessionInputCacheKey: () => state.liveKey,
        isRemoteNamespaceAgentId: () => false,
        runWithSuppressedChatViewportObservers: (fn) => fn(),
        notifyChatViewportMutation: () => {},
        // choice 渲染替身：由 input-render 的 choice 分支调用，用例内替换为计数器
        renderPersistentInput: () => {},
        _renderQueueBubbles: () => {},
        _syncPersistentInputUi: () => {},
        _renderLastCallElapsed: () => {},
        _renderRecapHint: () => {},
        _injectPendingVoiceResult: () => {},
        _renderAttachmentPreview: () => {},
        updateInputModelSwitcher: () => {},
        updateThinkingEffortSwitcher: () => {},
        autoResize: () => {},
        _syncPersistentActionButton: () => {},
        stopVoiceRecording: () => {},
        _cancelVoiceRecording: () => {},
        _shouldPreserveVoiceInputForRender: () => false,
        readPartialCompactStartedAt: () => null,
        writePartialCompactStartedAt: () => {},
        // composer 端点绑定（正常输入仅走 persistent user-turn；action 应答独立）
        handleInputPaste: () => {},
        handlePersistentInputKey: () => {},
        onPersistentBtnClick: () => {},
        onImageFilesSelected: () => {},
        toggleVoiceRecording: () => {},
        toggleInputModelDropdown: () => {},
        toggleThinkingEffortDropdown: () => {},
        escapeHtml: (text) => String(text == null ? '' : text),
        // 侧栏渲染域（runtime-status 的 calling 边沿会真实触发 renderAgentList）：
        // 本裁剪链不装 app-ui / app-main，按生产宿主面给出最小实现——分组函数
        // 与布局渲染都只做投影，不落地 DOM 断言。
        groupConnectedAgents: (agents) => ({ external: Array.isArray(agents) ? agents : [], groups: [] }),
        ClawSidebarLayout: { load: async () => {}, signature: () => '', isInteracting: () => false, render() {} },
        updateCurrentAgentChrome: () => {},
        // 对话区指示块的高度补偿读真实布局；桩环境按 0 间距给出（不参与断言）。
        getComputedStyle: () => ({ gap: '0px' }),
        // 回退对话框运行时的 classic 汇点（生产分别定义于 runtime-status /
        // persistent-input；本文件不驱动打断链路，按既有注入面提供）。
        isRuntimeCalling: () => false,
        interruptAgent: async () => ({ ok: true }),
        // 提交 / 打断成功后的 UI 与跟随汇点（生产来自 sidebar-render /
        // chat-viewport / desktop-notify / recap-hint，本裁剪链不装这些模块）：
        // 本文件只断言端点与状态。
        _requestNotifyPermission: () => {},
        _clearRecapForNewMessage: () => {},
        refreshThreads: () => {},
        renderAgentList: () => {},
        beginFollowLatestEntryWindow: () => {},
        requestFollowLatest: () => {},
        _markAgentCallStartedForNotify: () => {},
        clearInterruptSuppression: () => {},
        ...createSseGraphHostStubs({ container, pollState }),
  };

  return {
    state,
    net,
    options: {
      classic: (sandbox) => {
        // classic 相（本文件是**切片式**夹具：只装输入面收敛需要的 classic 片段）。
        // 完整真实链安装实测会改变用例钉住的行为（见交付报告：wakeup 按钮态 /
        // echo 确认 6 例），故保留裁剪链 + 逐支说明的宿主 seam：
        //   app-core.js     → P2Bootstrap* / RuntimeViewCache / ApplicationStartup（成对 get/set 访问器袋）
        //   app-main.js     → RuntimeSwitch（顶层读 host.state）/ PollCoordinator / CompactResume / WorkspaceEntry
        //   sidebar-render  → AgentCallStates / AgentSnapshotLoader / SidebarRender（lastAgentListRenderSignature 访问器）
        //   app-ui.js       → WorkspaceSurface（只 spread 注入）
        // 宿主接口按生产读取面给出（非统一空壳），装真链的阻断链见交付报告。
        sandbox.loadSource('public/src/modules/action-dispatcher.js');
        // 真实 app-core：call-interrupt 的 classic 同步引擎（四个桥键）与
        // session-view-storage / orchestration 的桥键都在这里注册。本用例的
        // classic 与 ESM 两侧因此读同一 window 上的同一份状态与同一 policy 实例
        // （不再从第二个 sandbox 搬运访问器）。
        prepareEsmModules(sandbox, APP_CORE_DOMAIN);
        // app-core 的真实 getRuntimeContextKey 会覆盖夹具的会话上下文桩（本文件的
        // 断言以 state.liveKey 为会话键），按既有宿主 seam 恢复。
        sandbox.getRuntimeContextKey = () => state.liveKey;
        sandbox.run(CONVERGENCE_STATE_PRELUDE);
        prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
        // input-composer / persistent-input 已迁 ESM（P4 输入面批次）：改由用例体
        // 真实 import（模式判定 / 常驻渲染 / 排队重绑 / 交互面守卫的桥键来源）。
        sandbox.run(`
          function getInputSurfaceMode(requests = readCurrentSessionViewState().inputRequests) {
            return resolveInputSurfaceMode(readInputSurfaceModeState(requests, isChatSurfaceActive()));
          }
        `);
        // rollback-dialog / input-render 已迁 ESM（P4 T2）：改由用例体真实 import。
        sandbox.createRuntimeViewCacheHost = () => ({ cache: new Map(), capacity: 0 });
        sandbox.createRuntimeSwitchHost = () => ({ state: {} });
        sandbox.createCompactResumeHost = () => ({});
        sandbox.createP2BootstrapPhSessionHost = () => ({});
        sandbox.createP2BootstrapAssemblyHost = () => ({});
        sandbox.createP2BootstrapContextMenuHost = () => ({});
        sandbox.createP2BootstrapDebugPanelHost = () => ({});
        sandbox.createWorkspaceEntryHost = () => ({});
        sandbox.createWorkspaceSurfaceHost = () => ({});
      },
      globals: caseGlobals,
    },
  };
}

/** 在「非预期 warn/error 必须为空」的守卫下跑一个 case（失败也要还原 console）。 */
async function withNoiseClean(label, fn) {
  const noise = captureConsoleNoise(NOISE_ALLOWED);
  try {
    const result = await fn();
    noise.assertClean(label);
    return result;
  } finally {
    noise.restore();
  }
}

/** 当前用例的沙箱外观（只能在 it() 用例体内取用）。 */
let currentConvergence = null;

function createConvergenceSandbox(options = {}) {
  if (!currentConvergence) throw new Error('createConvergenceSandbox 只能在 it() 用例体内使用');
  if (options.contextKey) currentConvergence.state.liveKey = options.contextKey;
  return currentConvergence;
}

/**
 * 本文件允许的既有输出（逐条理由；其余任何 warn/error 一律失败）。两条都来自
 * 用例**故意**制造的失败响应，生产侧如实记录，且用例已断言其本地恢复语义：
 *   - `[Choice] interrupt request failed`：拒绝用例让 fetch 抛错，断言本地立即
 *     恢复输入面（不等网络）；
 *   - `排队输入提交失败`：409 operation_rejected 用例，断言草稿保留 + 明确提示；
 *   - `临时消息行呈现失败`：用例故意让 Markdown 渲染抛错、或让挂载后的节点插入
 *     抛错，断言提交请求照常发出、回滚后只有一个欢迎页（临时行画不出来不能挡住
 *     发送，也不能把欢迎页画重）。
 */
const NOISE_ALLOWED = [
  /^error: \[Choice\] interrupt request failed: reject must restore input before any network$/,
  /^error: 排队输入提交失败: A non-text interactive input request must be completed before submitting a new user turn$/,
  /^error: 临时消息行呈现失败，按原有方式继续发送: marked\.Parser is not a constructor$/,
  /^error: 临时消息行呈现失败，按原有方式继续发送: mount failed after detaching the welcome page$/,
];

/**
 * 用例级控制台噪音捕获：production 的 `host.warn` / `promise.catch` 会把失败降级
 * 成 warn 输出，测试若不看输出就可能带着 ReferenceError 变绿。case 内接管
 * console.warn / console.error，用例结束断言为空——不吞错。
 */
function captureConsoleNoise(allowed = []) {
  const entries = [];
  const original = { warn: console.warn, error: console.error };
  const record = (level) => (...args) => {
    entries.push(`${level}: ${args.map((value) => (value instanceof Error ? value.message : String(value))).join(' ')}`);
  };
  console.warn = record('warn');
  console.error = record('error');
  return {
    entries,
    restore() {
      console.warn = original.warn;
      console.error = original.error;
    },
    assertClean(label) {
      const unexpected = entries.filter((line) => !allowed.some((pattern) => pattern.test(line)));
      assert.deepEqual(unexpected, [],
        `${label} 不得出现非预期 warn/error 输出：\n${unexpected.join('\n')}`);
    },
  };
}

/**
 * 每个用例：一份 window + 一张 ESM 图。焦点 runtime 在生产由 app-core 注册桥键、
 * orchestration owner 认领（本文件的 classic 子集不含 app-core，故按同一协议注册）。
 */
function it(name, body) {
  return nodeIt(name, async () => {
    const { state, net, options } = convergenceCaseOptions();
    MockEventSource.instances.length = 0;
    await withNoiseClean('输入面收敛用例', () => withP2EsmCase(options, async (c) => {
      // 刷新引擎（P4 T3 起是真实 ESM）：交互域在**装载期**取它的窄宿主 createThreadStoreHost，
// 必须先于 thread-store-domain 进入同一张图。
      await c.load('public/src/modules/thread-store.js');
      // 桥键按生产协议在 classic 相注册、**初值为 null**（本文件的 classic 子集不含
      // app-core）；焦点 runtime 随后经真实 setter 写入，而不是预置状态副本。
      c.sandbox.run(`
        // currentRuntimeAgentId / _switchEpoch 由真实 app-core 注册（初值 null / 0）。
        window.__clawAuthReady = new Promise(() => {});
      `);
      const orchestration = await c.load('public/src/modules/orchestration-state.js');
      orchestration.setCurrentRuntimeAgentId('agent-1');
      assert.equal(c.read('currentRuntimeAgentId'), 'agent-1', '焦点 runtime 经真实 setter 生效');
      // 回退 / 压缩域状态 owner（零桥键）先入图：测试基座随即把状态键接成模块读写
      // 代理；入口注入沙箱后，用例的经典驱动面 ctx.run('renderInputRequests(...)')
      // 与生产入口名保持一致。
      await c.load('public/src/modules/p2-w2-3b-rollback-domain.js');
      // 输入面实现（P4 输入面批次起是 ESM）：模式判定 / 常驻渲染 / 提交与打断
      // 入口 / 交互面守卫的桥键全部由它注册，必须在渲染入口调用前就位。
      await c.load('public/src/modules/persistent-input.js');
      // 表面判定的真实实现注入 classic 沙箱：模式判定切片按生产的调用形状
      // `isChatSurfaceActive()` 取用，与 ESM 消费方是同一份实现。
      const surfaceMode = await c.load('public/src/modules/workspace-surface-mode.js');
      c.expose('isChatSurfaceActive', surfaceMode.isChatSurfaceActive);
      c.expose('shouldRenderWorkspaceSurface', surfaceMode.shouldRenderWorkspaceSurface);
      const inputRender = await c.load('public/src/modules/input-render.js');
      c.expose('renderInputRequests', inputRender.renderInputRequests);
      // agent-data-loader 的 host 工厂（session-data-loader / runtime-status-loader seam）
      await c.load('public/src/modules/agent-data-loader.js');
      // 排队气泡投影域（P2 W2-3a 已迁出 persistent-input）：气泡渲染与后端队列
      // 同步的真实实现，classic 消费方经 input-queue 桥键继续调用
      // 排队投影状态 owner：状态键已不在 window 上，夹具按 case 注入真实模块导出。
      c.expose('__queueState', await c.load('public/src/modules/p2-w2-3a-input-queue-state.js'));
      await c.load('public/src/modules/p2-w2-3a-queue-projection.js');
      // 输入面动作与选择卡（本批收尾批次已迁 ESM）：动作提交、回退按钮可见性与
      // 选择卡谓词/渲染在生产里就是这两个模块，classic 消费方经桥键取用谓词。
      const inputActions = await c.load('public/src/modules/input-actions.js');
      const choiceInput = await c.load('public/src/modules/choice-input.js');
      // 回退对话框与运行期编排
      const rollbackRuntime = await c.load('public/src/modules/rollback-dialog-runtime.js');
      // 渲染域（P4 T2 迁出）：回显 / 对账的真实实现，回显用例经它驱动。
      const chatRenderer = await c.load('public/src/modules/chat-renderer.js');
      const sse = await c.load('public/src/modules/sse-client.js');
      sse.bootSseClient();
      const source = latestSseSource();
      if (source) source.emit('hello', { hello: true });
      currentConvergence = createCaseApi(c, state, sse, net, inputActions, choiceInput);
      currentConvergence.chatRenderer = chatRenderer;
      // 「编辑此轮」入口：生产里是 chat-renderer 的 `chat.rollbackEdit` 动作按具名
      // import 调用，零桥键（窗口上没有 requestRollbackEdit）。
      currentConvergence.openRollbackEdit = (index) => rollbackRuntime.requestRollbackEdit(index);
      try {
        await body();
      } finally {
        currentConvergence = null;
      }
    }));
  });
}

// ── 用例 1：状态写入自动触发（订阅生效，无需手动 poke） ─────────────────────

describe('state-write auto-triggers input surface (ticket 037 acceptance #1)', () => {
  it('inputRequests state updates preserve the persistent composer and ordinary-send endpoint', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    const textarea = ctx.run("document.getElementById('input-persistent')");
    assert.ok(textarea, 'persistent composer mounts on first render');

    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'r1', placeholder: 'Answer me' }] })`);
    assert.equal(ctx.run("document.getElementById('input-persistent')"), textarea,
      'a pending text lease must not replace the ordinary-send composer');
    assert.equal(ctx.run("document.getElementById('input-r1')"), null,
      'ordinary text entry must not become requestId-bound');
    assert.equal(composerMode(ctx), 'persistent');

    ctx.run('applySessionViewPatch({ inputRequests: [] })');
    assert.equal(ctx.run("document.getElementById('input-persistent')"), textarea,
      'clearing a lease keeps the same composer');
  });

  it('same-round duplicate declarations are idempotent (draft preserved, node stable)', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    const taA = ctx.run("document.getElementById('input-persistent')");
    taA.value = 'draft preserved';
    ctx.run('_cacheSessionInput(document.getElementById("input-persistent"))');

    // 同轮多次声明（无状态变化）必须全部幂等 no-op，不得清空草稿
    ctx.run(`
      applySessionViewPatch({ inputRequests: [] });
      notifyInputSurfaceChanged([]);
      notifyInputSurfaceChanged([]);
    `);
    const taAfter = ctx.run("document.getElementById('input-persistent')");
    assert.equal(taAfter, taA, 'same-round duplicates must not rebuild the composer');
    assert.equal(taAfter.value, 'draft preserved', 'deduped notifies must keep the draft');
  });

  it('rollback-dialog freeze keeps renders as no-ops; close preserves the persistent composer', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    const textarea = ctx.run("document.getElementById('input-persistent')");

    ctx._rollbackDialogOpen = true;
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'rb-1' }] })`);
    assert.equal(composerMode(ctx), 'persistent',
      'render while rollback dialog is open must not alter the composer');
    assert.equal(ctx.run("document.getElementById('input-persistent')"), textarea);

    ctx.run(`
      _rollbackDialogOpen = false;
      notifyInputSurfaceChanged(currentInputRequests || []);
    `);
    assert.equal(composerMode(ctx), 'persistent',
      'closing the dialog restores the ordinary composer, not a lease answer endpoint');
    assert.equal(ctx.run("document.getElementById('input-rb-1')"), null);
  });
});

// ── 契约 §8 事件→显示映射逐行锁死（收敛后覆盖面不得减少） ────────────────────

describe('contract §8 event->display mapping after convergence (ticket 037)', () => {
  it('§8 poll 行：inputRequests lease change updates feedback state without changing the composer', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    const textarea = ctx.run("document.getElementById('input-persistent')");

    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'poll-1', placeholder: 'P' }] })`);
    assert.equal(ctx.run("document.getElementById('input-persistent')"), textarea,
      'poll lease updates must preserve the persistent composer');
    assert.equal(ctx.run("document.getElementById('input-poll-1')"), null,
      'poll lease updates must not create a request-bound endpoint');

    ctx.run('applySessionViewPatch({ inputRequests: [] })');
    assert.equal(ctx.run("document.getElementById('input-persistent')"), textarea,
      'lease cleared keeps the persistent composer');
  });

  it('§8 会话切换/加载：draft rebinds by sessionKey through the single entry', () => {
    const ctx = createConvergenceSandbox({ contextKey: 'session-a' });
    ctx.run('renderInputRequests([])');
    const ta = ctx.run("document.getElementById('input-persistent')");
    ta.value = 'draft for a';
    ctx.run('_cacheSessionInput(document.getElementById("input-persistent"))');

    // 会话切换 = liveKey 变化 + patch（loadAgentData / 缓存恢复的收敛路径）
    ctx.state.liveKey = 'session-b';
    ctx.currentRuntimeAgentId = 'agent-2';
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'r-b' }] })`);
    const card = ctx.run(composerQuery(ctx));
    const liveTa = card.querySelector('.user-input-textarea');
    assert.equal(liveTa.dataset.sessionKey, 'session-b',
      'session switch rebinds dataset.sessionKey through the single entry');
    assert.equal(ctx.run(`_sessionInputCache['session-a']`), 'draft for a',
      'old session draft saved before rebind');
    assert.equal(liveTa.value, '', 'new session without a draft starts empty (no mixing)');
  });

  it('§8 主视图渲染 / 会话加载：结构性时机走唯一声明入口（源码级锁死）', () => {
    const uiSource = fs.readFileSync('public/src/app-ui.js', 'utf8');
    const renderBlock = uiSource.slice(
      uiSource.indexOf('function renderCurrentMainView'),
      uiSource.indexOf('\nfunction resetRuntimeBackedSurfaceState'),
    );
    assert.match(renderBlock, /notifyInputSurfaceChanged\(viewState\.inputRequests\)/);

    const loaderSource = fs.readFileSync('public/src/modules/session-data-loader.js', 'utf8');
    // 加载独立提交 inputRequests，由 SessionView 写入 hook 声明输入面变化。
    assert.match(loaderSource, /host\.patch\(token, \{\s*inputRequests:/);
  });

  it('§8 calling 翻转：按钮三态同步，输入面不重建（模式矩阵不变）', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    const taA = ctx.run("document.getElementById('input-persistent')");
    // calling 翻转只同步按钮三态（persistent-input 域）；calling 不进入 §3
    // 模式矩阵（级 8 calling/idle 同为 persistent），输入面不得重建。
    ctx.__esmDomain.appCore._agentCallActive.set(ctx.currentRuntimeAgentId, true);
    ctx.run('_syncPersistentActionButton();');
    assert.equal(ctx.run("document.getElementById('input-persistent')"), taA,
      'calling flip must not rebuild the composer');
    assert.equal(composerMode(ctx), 'persistent');
    // calling 期间普通文本 lease 到达，不改变 composer 形态。
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'rc-1' }] })`);
    assert.equal(composerMode(ctx), 'persistent');
    assert.ok(ctx.run("document.getElementById('input-persistent')"));
  });

  it('§8 提交成功（请求卡路径）：optimistic restore without waiting for poll', async () => {
    const ctx = createConvergenceSandbox({ contextKey: 'session-a' });
    ctx.run('renderInputRequests([])');
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'r-act', actions: [{ id: 'proceed' }] }] })`);
    assert.ok(ctx.run("document.getElementById('input-persistent')"), 'persistent composer remains mounted');

    // 真实 submitInputAction（input-actions.js）；仍是 classic 的汇点按生产形态
    // 以 window 函数提供（模块经 window 晚绑定调用它们）。
    ctx.run(`
      function _markAgentCallStartedForNotify() {}
      function renderAgentList() {}
      function beginFollowLatestEntryWindow() {}
      function requestFollowLatest() {}
      function _syncPersistentActionButton() {}
    `);
    ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

    await ctx.submitInputAction('r-act', 'proceed', {}, 'agent-1');

    // 乐观即时性：await 返回时输入面已恢复 persistent，不依赖后台 poll。
    assert.ok(ctx.run("document.getElementById('input-persistent')") !== null,
      'composer restored optimistically right after submit success');
    assert.equal(ctx.run(
      "document.getElementById('user-input-container').querySelector('[data-persistent-composer]').dataset.composerMode",
    ), 'persistent');
  });

  it('keeps the Ask User card isolated and hides the persistent composer until dismissal', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    const composer = ctx.run("document.getElementById('input-persistent')");
    ctx.renderChoiceInputRequest = (container) => {
      const card = ctx.document.createElement('div');
      card.className = 'user-choice-card';
      container.appendChild(card);
    };
    ctx.run(`applySessionViewPatch({ inputRequests: [{
      requestId: 'choice-separate', mode: 'choices',
      questions: [{ id: 'q1', question: 'How?', options: [{ id: 'a' }, { id: 'b' }] }],
    }] })`);

    assert.equal(ctx.run("document.getElementById('input-persistent')"), composer,
      'Ask User must not replace the persistent composer node');
    assert.equal(ctx.run("document.getElementById('input-persistent').closest('[data-persistent-composer]').style.display"), 'none',
      'persistent composer must be hidden while Ask User is active');
    assert.equal(ctx.run("document.getElementById('user-input-container').querySelector('.user-choice-card')"), null,
      'choice card must not be rendered into the composer container');
    assert.equal(ctx.run("document.getElementById('choice-input-container').children.length"), 1,
      'choice card must render in its dedicated container');

    ctx.run('applySessionViewPatch({ inputRequests: [] });' );
    assert.equal(ctx.run("document.getElementById('input-persistent').closest('[data-persistent-composer]').style.display"), '',
      'persistent composer returns after the choice lease is consumed');
  });

  it('§8 选择卡交互（选项/收起/展开/拒绝）：state write + notify rebuilds the card', async () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    // 命名导出是跨文件契约（本批补齐）：四个键都可从真实模块取得。
    for (const name of ['isChoiceInputRequest', 'isChoiceInputConsumed', 'getChoiceInteractionSignature', 'renderChoiceInputRequest']) {
      assert.equal(typeof ctx.choiceInput[name], 'function', `${name} 必须是命名导出`);
    }
    ctx.run(`
      applySessionViewPatch({ inputRequests: [{
        requestId: 'choice-1', mode: 'choices',
        questions: [{ id: 'q1', question: 'How?', options: [{ id: 'a' }, { id: 'b' }], allowCustom: true }],
      }] });
    `);

    let choiceRenders = 0;
    ctx.renderChoiceInputRequest = () => { choiceRenders += 1; };
    assert.equal(choiceRenders, 0, 'renderChoiceInputRequest is stubbed for counting');

    // 选项交互：状态写入 + 声明 → 选择卡重建（经唯一入口）
    ctx.run(`window.ClawFW.actions.invoke('choice.selectOption', { dataset: { requestId: 'choice-1', optionIndex: '1' } })`);
    assert.ok(choiceRenders >= 1, 'option interaction re-renders the choice card');
    assert.equal(JSON.parse(ctx.choiceInput.getChoiceInteractionSignature('choice-1'))[1], 1,
      'option selection lands in the module-private interaction state');

    // 展开/收起：状态入签名，声明即重建
    const rendersBeforeCollapse = choiceRenders;
    ctx.run(`window.ClawFW.actions.invoke('choice.toggleContext', { dataset: { requestId: 'choice-1' } })`);
    assert.ok(choiceRenders > rendersBeforeCollapse, 'context toggle re-renders via the single entry');

    // 拒绝（跳过并打断）：本地立即恢复普通输入面，不等网络。
    ctx.fetch = async () => { throw new Error('reject must restore input before any network'); };
    await ctx.run(`window.ClawFW.actions.invoke('choice.reject', { dataset: { requestId: 'choice-1' } })`);
    assert.equal(ctx.run(
      "document.getElementById('user-input-container').querySelector('[data-persistent-composer]') !== null",
    ), true, 'reject restores the persistent composer immediately');

    // 桥键可写转发（诊断 / 测试整体替换后消费方命中替换实现），随后还原。
    const realConsumed = ctx.choiceInput.isChoiceInputConsumed;
    ctx.window.isChoiceInputConsumed = () => true;
    assert.equal(ctx.window.isChoiceInputConsumed('not-submitted'), true,
      'isChoiceInputConsumed 桥键 setter 转发到替换后的实现');
    ctx.window.isChoiceInputConsumed = realConsumed;
  });

  it('§8 选择卡提交成功：consumed lease 在陈旧快照中不再重建（防闪回第一题）', async () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    ctx.run(`
      applySessionViewPatch({ inputRequests: [{
        requestId: 'choice-2', mode: 'choices',
        questions: [{ id: 'q1', question: 'How?', options: [{ id: 'a' }, { id: 'b' }] }],
      }] });
    `);
    assert.equal(JSON.parse(ctx.choiceInput.getChoiceInteractionSignature('choice-2'))[0], 0,
      'fresh interaction starts at the first question');

    // 提交答案（单题即最后一题）：POST 成功后交互状态清理、lease 登记 consumed。
    ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
    await ctx.run(`window.ClawFW.actions.invoke('choice.confirm', { dataset: { requestId: 'choice-2' } })`);
    assert.equal(ctx.choiceInput.getChoiceInteractionSignature('choice-2'), 'new',
      'interaction state cleared on submit');
    assert.equal(ctx.run(`window.isChoiceInputConsumed('choice-2')`), true, 'submitted lease registered as consumed');
    assert.equal(composerMode(ctx), 'persistent', 'choice card closes immediately after submit success');
    assert.equal(ctx.run(
      `document.getElementById('user-input-container').querySelector('.user-choice-card')`,
    ), null, 'choice card is removed without waiting for poll');

    // 陈旧快照仍带回该 lease：模式判定与渲染都必须视其为不存在，
    // 直接落回 persistent composer，而不是以初始题号重建选择卡。
    ctx.run(`
      applySessionViewPatch({ inputRequests: [{
        requestId: 'choice-2', mode: 'choices',
        questions: [{ id: 'q1', question: 'How?', options: [{ id: 'a' }, { id: 'b' }] }],
      }] });
    `);
    assert.equal(composerMode(ctx), 'persistent', 'stale consumed lease must not flip the surface back to choice');
    assert.equal(ctx.run(
      "document.getElementById('user-input-container').querySelector('.user-choice-card')",
    ), null, 'stale consumed lease must not rebuild the choice card');
  });

  it('interactive surface takeover removes staged queue bubbles', () => {
    const ctx = createConvergenceSandbox();
    ctx.run(`
      __queueState.setQueuedTexts(['queued text']);
      __queueState.setLastQueueBubbleSignature('');
      window.getThreadPendingTexts = () => ['staged text'];
    `);
    // 气泡渲染与交互面守卫都是真实 ESM 实现的桥键（P4 输入面批次后不再切片重放）：
    // _renderQueueBubbles 来自 p2-w2-3a-queue-projection，_interactiveSurfaceOccupiesInput
    // 来自 persistent-input。
    ctx.run(`
      const stack = document.createElement('div');
      stack.className = 'queue-bubbles-stack';
      document.getElementById('user-input-container').appendChild(stack);
      const card = document.createElement('div');
      card.className = 'user-choice-card';
      document.getElementById('choice-input-container').appendChild(card);
      _renderQueueBubbles(document.getElementById('user-input-container'));
    `);
    assert.equal(ctx.run(
      `document.getElementById('user-input-container').querySelector('.queue-bubbles-stack')`,
    ), null, 'interactive surface takeover removes both queued and thread-staged bubbles');
  });

  it('rollback dialog renders on the interactive surface without destroying the composer', async () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    const composer = ctx.run("document.getElementById('input-persistent')");
    assert.ok(composer, 'persistent composer is mounted before the dialog opens');

    // 真实入口：回退动作 lease 在场时点击「编辑此轮」= chat.rollbackEdit 动作调用的
    // requestRollbackEdit（具名 import，不经 window）。
    ctx.run(`currentMessages = [{ role: 'user', turn: 0, content: 'draft me' }];
      applySessionViewPatch({ inputRequests: [{ requestId: 'rb-lease',
        actions: [{ id: 'rollback_to_call', data: { availableCallIndices: [0] } }] }] });`);
    await ctx.openRollbackEdit(0);

    // 渲染目标：独立交互面容器（与 Ask User 同款），输入槽不被占据、不清空
    assert.ok(ctx.run("document.getElementById('choice-input-container').children[0]"),
      'dialog renders on the interactive surface');
    // 对话框内容由 innerHTML 装配（mini DOM 不解析标签）：断言两个动作按钮的
    // data-mode 接线仍在卡片模板里；真实点击语义由 frontend-rollback-runtime 覆盖。
    const dialogHtml = ctx.run("document.getElementById('choice-input-container').children[0].innerHTML");
    assert.match(dialogHtml, /data-mode="rollback"/, 'rollback action button is wired on the dialog');
    assert.match(dialogHtml, /data-mode="compact"/, 'compact action button is wired on the dialog');
    assert.match(dialogHtml, /data-mode="cancel"/, 'cancel button is wired on the dialog');
    assert.equal(ctx.run("document.getElementById('input-persistent')"), composer,
      'composer node is preserved (hidden, not destroyed)');
    assert.equal(ctx.run(
      "document.getElementById('user-input-container').querySelector('[data-persistent-composer]').style.display",
    ), 'none', 'composer is hidden while the dialog owns the input surface');
    assert.equal(ctx.run('_rollbackDialogOpen'), true, 'freeze flag is set');

    // 点交互面空白处关闭（容器 onclick 是真实关闭路径）：声明恢复输入面。
    ctx.run(`document.getElementById('choice-input-container')
      .onclick({ target: document.getElementById('choice-input-container') })`);
    assert.equal(ctx.run('_rollbackDialogOpen'), false, 'close clears the freeze flag');
    assert.equal(ctx.run("document.getElementById('choice-input-container').children.length"), 0,
      'dialog is removed on the next declared render');
    assert.equal(ctx.run(
      "document.getElementById('user-input-container').querySelector('[data-persistent-composer]').style.display",
    ), '', 'composer returns without being recreated');
    assert.equal(ctx.run("document.getElementById('input-persistent')"), composer,
      'the same composer node survives the dialog round-trip');
  });

  it('dialog open declaration keeps close restorable with no state change while frozen', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    // 输入槽塞一张 transient 卡作"恢复渲染执行了"的探针；打开序列等价
    // showRollbackActionDialog：置冻结标志 + 声明一次（记录 frozen 签名）。
    ctx.run(`
      const probe = document.createElement('div');
      probe.className = 'queue-bubbles-stack';
      document.getElementById('user-input-container').appendChild(probe);
      _rollbackDialogOpen = true;
      notifyInputSurfaceChanged();
    `);
    assert.ok(ctx.run("document.getElementById('user-input-container').querySelector('.queue-bubbles-stack')"),
      'frozen declaration must not touch the DOM');
    // 关闭序列等价 close()：仅解除冻结（冻结期间无任何状态变化）
    ctx.run(`
      _rollbackDialogOpen = false;
      notifyInputSurfaceChanged();
    `);
    assert.equal(ctx.run("document.getElementById('user-input-container').querySelector('.queue-bubbles-stack')"), null,
      'close declaration must re-render even without state changes while frozen');
  });

  it('§8 排队同步：level-6 optimistic queue pins persistent over a pending lease', () => {
    const ctx = createConvergenceSandbox();
    ctx.run('renderInputRequests([])');
    // 普通文本 lease 到达，但输入框仍是 user-turn composer。
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'q-1' }] })`);
    assert.ok(ctx.run("document.getElementById('input-persistent')"));
    assert.equal(ctx.run("document.getElementById('input-q-1')"), null);
    // 本地排队乐观态写入 + 声明（persistent-input 的队列同步收敛路径）
    ctx.run(`
      __queueState.setLocalQueuedInputPending(true);
      __queueState.setPendingQueuedCount(1);
      notifyInputSurfaceChanged(currentInputRequests || []);
    `);
    // 级 6：本地排队乐观态 → persistent（请求卡被压住，不弹卡）
    assert.equal(composerMode(ctx), 'persistent');
    // 排空只清理队列反馈，普通发言输入面仍不受文本 lease 影响。
    ctx.run(`
      __queueState.setLocalQueuedInputPending(false);
      __queueState.setPendingQueuedCount(0);
      notifyInputSurfaceChanged(currentInputRequests || []);
    `);
    assert.equal(composerMode(ctx), 'persistent');
    assert.equal(ctx.run("document.getElementById('input-q-1')"), null);
  });

  it('§6 会话隔离：切换 runtime 后旧会话的排队乐观态不劫持新会话输入面', () => {
    const ctx = createConvergenceSandbox();
    // 会话 A：请求卡在场，但排队乐观态按级 6 压住 → persistent
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'q-1' }] })`);
    ctx.run(`
      __queueState.setQueuedTexts(['A 会话的排队文本']);
      __queueState.setPendingQueuedCount(1);
      __queueState.setLocalQueuedInputPending(true);
      __queueState.setQueuedProjectionRuntimeId('agent-1');
      notifyInputSurfaceChanged(currentInputRequests || []);
    `);
    assert.equal(composerMode(ctx), 'persistent', '会话 A 内排队乐观态压住请求卡（级 6）');

    // 切到会话 B（runtime 变化）：渲染入口先重绑投影，B 的请求卡不被
    // A 的排队乐观态劫持，排队气泡也不在新会话输入面冒出
    ctx.currentRuntimeAgentId = 'agent-2';
    ctx.state.liveKey = 'session-b';
    ctx.run('renderInputRequests(currentInputRequests || [])');

    assert.equal(ctx.run('__queueState.queuedTexts.length'), 0, '旧会话排队文本被重绑清空');
    assert.equal(ctx.run('__queueState.localQueuedInputPending'), false);
    assert.equal(ctx.run('String(__queueState.queuedProjectionRuntimeId)'), 'agent-2');
    assert.equal(composerMode(ctx), 'persistent',
      '投影重绑不会让新会话输入面进入 lease 应答模式');
    assert.equal(ctx.run("document.getElementById('input-q-1')"), null);
  });
});

// Real notification → composer button path, including an idle text lease that
// remains open when a background reminder starts another call.
//
// 提交/打断入口已随 persistent-input 迁 ESM（P4 输入面批次）：本 helper 只负责
// classic 通知链（runtime-status）与时钟夹具，输入面实现由用例基座真实 import。
async function loadWakeupButtonPaths(ctx) {
  ctx.state.now = 1000;
  ctx.Date = class extends Date { static now() { return ctx.state.now; } };
  ctx.window.setInterval = () => 0;
  // runtime-status 已迁 ESM（P4 T2 收尾批次）：在本用例图内真实 import（通知链
  // 与桥键由模块自身注册），不再走 classic loadSource。
  await ctx.loadModule('public/src/modules/runtime-status.js');
  ctx.run('function ensureChatRuntimeIndicator() {}');
  for (const id of ['notification-status', 'notification-phase', 'notification-summary', 'notification-metrics']) {
    const el = ctx.document.createElement('div');
    el.id = id;
    ctx.state.doc.body.appendChild(el);
  }
}

it('background wakeup restores the interrupt button while the persistent composer remains mounted', async () => {
  const ctx = createConvergenceSandbox();
  await loadWakeupButtonPaths(ctx);
  ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'idle-lease' }] });
    updateNotificationStatus({ callActive: false, runtime: { callActive: false,
      lastOutcome: { status: 'continued', reason: 'suspended' } } });`);
  const textarea = ctx.run("document.getElementById('input-persistent')");
  const button = ctx.state.container.querySelector('.persistent-action-btn');
  assert.ok(textarea);
  assert.equal(button.classList.contains('is-stop'), false, 'waiting may show send');
  ctx.run(`updateNotificationStatus({ callActive: true,
    state: { type: 'call.start', timestamp: 100, data: {} },
    stopTarget: { scope: 'session:a', epoch: 1, turnId: 'turn-a' }, runtime: { callActive: true, callStartedAt: 100 } });`);
  assert.equal(ctx.run('isRuntimeCalling(currentRuntimeAgentId)'), true);
  assert.equal(button.classList.contains('is-stop'), true, 'running must show interrupt');
  assert.equal(ctx.run("document.getElementById('input-persistent')"), textarea);
  // 空输入 + stop 语义 = 中断：真实 interruptAgent 的端点即观测面（模块内部实现
  // 不再可替换，P4 输入面批次后走真实桥键）。
  const endpoints = [];
  ctx.fetch = (url) => {
    endpoints.push(String(url));
    return new Promise(() => {}); // 请求在途：本用例只断言语义选择
  };
  button.onclick();
  assert.deepEqual(endpoints, ['/api/agents/agent-1/manual-stop'],
    'empty running composer must interrupt, not submit');
});



it('running composer uses user-turn, keeps rejected choice-conflict text, and explains the required action', async () => {
  const ctx = createConvergenceSandbox();
  await loadWakeupButtonPaths(ctx);
  const toasts = [];
  const echoes = [];
  ctx.window.ClawToast = { show: (value) => toasts.push(value) };
  ctx.window.ClawFW = { ...ctx.window.ClawFW, pushOptimisticUserEcho: (value) => echoes.push(value) };
  ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'choice-lease', mode: 'choices' }] });
    updateNotificationStatus({ callActive: true, stopTarget: { scope: 'session:a', epoch: 1, turnId: 'turn-a' }, runtime: { callActive: true, callStartedAt: 100 } });`);
  // 选择卡已接管输入面；模拟竞态：user-turn 在接管前已发出。
  const textarea = ctx.run("document.getElementById('input-persistent')");
  textarea.value = 'draft during choice race';
  ctx.run('_cacheSessionInput(document.getElementById("input-persistent"))');
  const requests = [];
  ctx.fetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    // 真实服务端形状：operation-contract 把 viewer 的 input_mode_conflict
    // 归一成稳定码 operation_rejected，原码放 legacyCode。
    return {
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        code: 'operation_rejected',
        legacyCode: 'input_mode_conflict',
        retryable: false,
        error: 'A non-text interactive input request must be completed before submitting a new user turn',
      }),
    };
  };
  await ctx.run('submitQueuedInput()');
  assert.equal(requests[0].url, '/api/agents/agent-1/user-turn');
  assert.equal(textarea.value, 'draft during choice race');
  assert.equal(ctx.run('_sessionInputCache["session-a"]'), 'draft during choice race');
  assert.deepEqual(echoes, [], 'rejected turn must not appear as sent');
  assert.equal(toasts[0].status, 'info');
  assert.match(toasts[0].title, /请先完成选择/);
  assert.match(toasts[0].description, /输入内容已保留/);
});

it('request composer keeps interrupting sticky through a stale running frame until call finish', async () => {
  const ctx = createConvergenceSandbox();
  await loadWakeupButtonPaths(ctx);
  // interruptAgent 是真实 ESM 实现（P4 输入面批次后不再切片重放）：按钮点击经
  // composer 端点属性调用同一实现，端点与粘性状态都按生产语义断言。
  ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'idle-lease' }] });
    updateNotificationStatus({ callActive: true, stopTarget: { scope: 'session:a', epoch: 1, turnId: 'turn-a' }, runtime: { callActive: true, callStartedAt: 100 } });`);
  const request = deferred();
  const requests = [];
  let stopPayload;
  ctx.fetch = (url, init) => { requests.push(url); stopPayload = JSON.parse(init.body); return request.promise; };
  const button = ctx.state.container.querySelector('.persistent-action-btn');
  button.onclick();
  assert.deepEqual(requests, ['/api/agents/agent-1/manual-stop']);
  assert.equal(button.classList.contains('is-interrupting'), true);
  ctx.run(`updateNotificationStatus({ callActive: true, stopTarget: { scope: 'session:a', epoch: 1, turnId: 'turn-a' }, runtime: { callActive: true, callStartedAt: 100 } });`);
  button.onclick();
  assert.equal(requests.length, 1, 'no duplicate interrupt or accidental text submission');
  assert.equal(button.classList.contains('is-interrupting'), true);
  request.resolve({ ok: true, status: 200, json: async () => ({ ok: true, receipt: {
    operationId: stopPayload.operationId, admission: 'accepted',
    target: { epoch: 1, turnId: 'turn-a' }, cancelledInputIds: [],
  } }) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(button.classList.contains('is-interrupting'), true, 'HTTP acceptance is not call termination');
  ctx.run(`updateNotificationStatus({ callActive: false, state: { type: 'call.finish', timestamp: 200,
    data: { status: 'cancelled', reason: 'interrupted' } }, runtime: { callActive: false } });`);
  assert.equal(button.classList.contains('is-interrupting'), false);
  assert.equal(button.classList.contains('is-stop'), false);
});

it('a text lease arriving during a running call cannot reset the interrupt button', async () => {
  const ctx = createConvergenceSandbox();
  await loadWakeupButtonPaths(ctx);
  ctx.run(`renderInputRequests([]);
    updateNotificationStatus({ callActive: true, stopTarget: { scope: 'session:a', epoch: 1, turnId: 'turn-a' }, runtime: { callActive: true, callStartedAt: 100 } });
    applySessionViewPatch({ inputRequests: [{ requestId: 'late-lease' }] });`);
  const button = ctx.state.container.querySelector('.persistent-action-btn');
  assert.equal(button.classList.contains('is-stop'), true);
  ctx.run(`updateNotificationStatus({ callActive: false, runtime: { callActive: false,
    lastOutcome: { status: 'continued', reason: 'suspended' } } });`);
  assert.equal(button.classList.contains('is-stop'), false, 'waiting restores send without removing the lease');
});

function queueBubbleTexts(ctx) {
  return ctx.state.container.querySelectorAll('.queue-bubble').map((el) => el.textContent);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

it('late queued POST receipt does not resurrect a consumed bubble in the live input DOM', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run('renderInputRequests([])');
  const receipt = deferred();
  ctx.fetch = () => receipt.promise;
  ctx.run("document.getElementById('input-persistent').value = 'fast queued message'");
  const submit = ctx.run('submitQueuedInput()');
  await new Promise((resolve) => setImmediate(resolve));
  ctx.emitQueued([{ id: 'q-fast', text: 'fast queued message' }]);
  ctx.emitQueued([]);
  receipt.resolve({ ok: true, json: async () => ({ success: true, delivery: 'queued', id: 'q-fast' }) });
  await submit;
  assert.deepEqual(queueBubbleTexts(ctx), [], 'already consumed input must not return to the staging stack');
});

it('empty queue response clears a bubble added while the response was in flight', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run('renderInputRequests([])');
  // renderInputRequests 首轮触发的队列同步是浮动异步工作：等它落地再起本轮同步，
  // 避免撞上并发守卫（守卫本身不是本用例的断言对象）
  await new Promise((resolve) => setImmediate(resolve));
  const response = deferred();
  ctx.fetch = () => response.promise;
  const sync = ctx.run('_syncPersistentInputUi()');
  ctx.run(`__queueState.setQueuedTexts(['already consumed']); __queueState.setPendingQueuedCount(1);
    __queueState.setLocalQueuedInputPending(true); __queueState.setQueuedProjectionRuntimeId('agent-1'); updateQueueIndicator();`);
  assert.deepEqual(queueBubbleTexts(ctx), ['already consumed']);
  response.resolve({ ok: true, json: async () => [] });
  await sync;
  assert.deepEqual(queueBubbleTexts(ctx), [], 'compare the response against live state, not the pre-request signature');
  assert.equal(ctx.run('__queueState.localQueuedInputPending'), false);
});

it('late HTTP queue snapshot cannot restore bubbles consumed by a newer SSE event', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run('renderInputRequests([])');
  const body = deferred();
  ctx.fetch = async () => ({ ok: true, json: () => body.promise });
  const sync = ctx.run('_syncPersistentInputUi()');
  await new Promise((resolve) => setImmediate(resolve));
  ctx.emitQueued([]);
  body.resolve([{ id: 'old-q', text: 'already consumed' }]);
  await sync;
  assert.deepEqual(queueBubbleTexts(ctx), [], 'newer SSE queue state must remain visible');
});

it('queue body from an earlier visit cannot restore bubbles after A to B to A', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run('renderInputRequests([])');
  const body = deferred();
  ctx.fetch = async () => ({ ok: true, json: () => body.promise });
  const sync = ctx.run('_syncPersistentInputUi()');
  await new Promise((resolve) => setImmediate(resolve));
  ctx.run(`applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'B' } });
    applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'A' } });`);
  body.resolve([{ id: 'stale', text: 'old visit' }]);
  await sync;
  assert.deepEqual(queueBubbleTexts(ctx), []);
});

it('off-focus queue confirmation clears optimistic anchors before switching back', () => {
  const ctx = createConvergenceSandbox();
  ctx.noteQueuedOptimistic('q-away', 'sent while away', 'agent-1');
  ctx.run(`currentRuntimeAgentId = 'agent-2';`);
  ctx.emitQueued([{ id: 'q-away', text: 'sent while away' }]);
  ctx.emitQueued([]);
  ctx.run(`currentRuntimeAgentId = 'agent-1';`);
  assert.equal(ctx.reconcileQueuedTexts([], Date.now(), 'agent-1').length, 0);
});

it('direct POST receipt after switching sessions cannot echo or scroll in the other session', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run('renderInputRequests([])');
  const receipt = deferred();
  ctx.fetch = () => receipt.promise;
  const echoes = [];
  ctx.window.ClawFW.pushOptimisticUserEcho = (value) => echoes.push(value);
  let followCalls = 0;
  ctx.beginFollowLatestEntryWindow = () => { followCalls += 1; };
  ctx.clearInterruptSuppression = () => {};
  ctx._markAgentCallStartedForNotify = () => {};
  ctx.renderAgentList = () => {};
  ctx.run("document.getElementById('input-persistent').value = 'message for A'");
  const submit = ctx.run('submitQueuedInput()');
  await new Promise((resolve) => setImmediate(resolve));
  ctx.currentRuntimeAgentId = 'agent-2';
  ctx.state.liveKey = 'session-b';
  ctx.run('applySessionViewPatch({ inputRequests: [] })');
  const textarea = ctx.run("document.getElementById('input-persistent')");
  textarea.value = 'draft B';
  receipt.resolve({ ok: true, json: async () => ({ success: true, delivery: 'input', requestId: 'slot' }) });
  await submit;
  assert.deepEqual(echoes, [], 'A must not appear in B');
  assert.equal(followCalls, 0, 'A must not force B to scroll');
  assert.equal(textarea.value, 'draft B');
});

/**
 * 回显 / 对账路径：chat-renderer 已迁 ESM（P4 T2），用真实命名导出驱动，不再把
 * 源码切片搬进 vm。容器仍是 app-core 顶层 const 指向的同一节点（`#chat-container`），
 * 因此断言的就是生产回显落点。
 */
function loadEchoPaths(ctx) {
  const chat = ctx.run("document.getElementById('chat-container')");
  return chat;
}

it('echo does not disappear against a repeated older user message', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run("currentMessages = [{ role: 'user', content: 'again' }];");
  ctx.chatRenderer.pushOptimisticUserEcho({ text: 'again', fromIndex: 1 });
  ctx.chatRenderer.reconcileOptimisticUserEchoes(ctx.run('currentMessages'));
  assert.equal(chat.children.length, 1, 'only a message after submission can confirm this echo');
  ctx.run(`currentMessages = [...currentMessages, { role: 'user', content: 'again' }];`);
  ctx.chatRenderer.reconcileOptimisticUserEchoes(ctx.run('currentMessages'));
  assert.equal(chat.children.length, 0);
});

it('image-only echoes require the same attachment and survive long message bursts', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [];');
  ctx.chatRenderer.pushOptimisticUserEcho({ text: ' ', images: [{ path: 'new.png' }], fromIndex: 0 });
  ctx.chatRenderer.reconcileOptimisticUserEchoes([{ role: 'user', content: ' ', images: [{ path: 'old.png' }] }]);
  // An empty transcript makes this the first user message, so its time separator is pre-rendered too.
  assert.equal(sentLookingUserRows(chat), 1);
  ctx.chatRenderer.reconcileOptimisticUserEchoes([
    { role: 'user', content: ' ', images: [{ path: 'new.png' }] },
    ...Array.from({ length: 20 }, () => ({ role: 'assistant', content: 'activity' })),
  ]);
  assert.equal(chat.children.length, 0, 'confirmation is not lost beyond a fixed tail window');
});

it('thread echo is reconciled only by its command receipt identity', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [];');
  const cancel = ctx.chatRenderer.pushOptimisticUserEcho({
    text: 'repeat', images: [{ path: '/images/a.png', mediaType: 'image/png' }],
    sessionReferences: [{ agentId: 'a', sessionId: 's' }], topicReferences: [{ topicId: 't' }],
    fromIndex: 0, requireCommandIdentity: true,
  });
  const echoRow = chat.children.find(node => node.className === 'message-row user');
  assert.equal(echoRow.className, 'message-row user', 'temporary row uses the ordinary user-row classes only');
  assert.doesNotMatch(echoRow.innerHTML, /data-args=|chat\.rollbackEdit/,
    'a temporary row must not expose actions indexed against the authoritative transcript');
  assert.match(echoRow.innerHTML, /a\.png/, 'the complete image attachment is rendered immediately');
  assert.match(echoRow.innerHTML, /session|topic/i, 'existing reference content is retained');
  ctx.chatRenderer.reconcileOptimisticUserEchoes([{ role: 'user', content: 'repeat', images: [{ path: '/images/a.png' }] }]);
  assert.equal(sentLookingUserRows(chat), 1, 'matching body and image without command identity is not authoritative confirmation');
  cancel.bindCommandId('cmd-42');
  ctx.chatRenderer.reconcileOptimisticUserEchoes([{ role: 'user', content: 'repeat', images: [{ path: '/images/a.png' }], inputReceipt: { commandId: 'cmd-other' } }]);
  assert.equal(sentLookingUserRows(chat), 1, 'another command receipt cannot consume this echo');
  ctx.chatRenderer.reconcileOptimisticUserEchoes([{ role: 'user', content: 'hook rewritten text', inputReceipt: { commandId: 'cmd-42' } }]);
  assert.equal(chat.children.length, 0, 'authoritative receipt reconciles even when a hook changes text');
});

it('the temporary row carries the same meta row as the user row it will become', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [];');
  ctx.chatRenderer.pushOptimisticUserEcho({ text: 'parity', fromIndex: 0 });
  // What an authoritative user row shows there: the role badge plus the action buttons of a user message.
  const authoritative = ctx.run("document.createElement('div')");
  authoritative.innerHTML = '<div class="message-meta"><div class="role-badge">user</div>'
    + ctx.chatRenderer.getMessageActionButtonsHtml({ role: 'user' }, 0) + '</div>';
  const describe = (node) => ({ tag: node.tagName, className: node.className,
    attrs: ['title', 'data-action'].map((name) => node.getAttribute(name)) });
  // The one difference the transcript allows: a temporary row has no position, so its buttons carry no index argument.
  const withoutIndex = (node) => { node.removeAttribute('data-args'); return describe(node); };
  const echoRow = chat.children.find(node => node.className === 'message-row user');
  assert.deepEqual(echoRow.querySelector('.message-meta').children.map(describe),
    authoritative.firstElementChild.children.map(withoutIndex),
    'when the authoritative row replaces the temporary one, nothing may appear, disappear or shift');
});

it('the copy icon on a temporary row copies that row, while an authoritative row still copies by its position', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'an earlier message' }];`);
  const copied = [];
  const navigatorObject = globalThis.navigator;
  const hadClipboard = Object.getOwnPropertyDescriptor(navigatorObject, 'clipboard');
  Object.defineProperty(navigatorObject, 'clipboard',
    { configurable: true, value: { writeText: async (value) => { copied.push(value); } } });
  ctx.window.isSecureContext = true;
  // A click reaches the handler through the document-level dispatcher, which is what reads the button's data-args.
  const click = (el) => {
    ctx.window.ClawFW.actions.dispatch({ type: 'click', target: el, preventDefault() {} });
    return new Promise((resolve) => setImmediate(resolve));
  };
  try {
    ctx.chatRenderer.pushOptimisticUserEcho({ text: 'pending text', fromIndex: 1 });
    const echoRow = chat.children.find(node => node.className === 'message-row user');
    await click(echoRow.querySelector('.is-icon-copy'));
    assert.deepEqual(copied, ['pending text'], 'the temporary row copies its own text, not a transcript message');

    // The same icon as rendered inside an authoritative row addresses the message at its position.
    const authoritative = ctx.run("document.createElement('div')");
    authoritative.innerHTML = ctx.chatRenderer.getMessageActionButtonsHtml({ role: 'user' }, 0);
    await click(authoritative.firstElementChild);
    assert.deepEqual(copied, ['pending text', 'an earlier message'],
      'an authoritative row keeps copying the message at its position');
  } finally {
    if (hadClipboard) Object.defineProperty(navigatorObject, 'clipboard', hadClipboard);
    else delete navigatorObject.clipboard;
  }
});

it('a temporary row pre-renders the time separator the real row will bring, and removes it with the row', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  // The separator rule (message-timeline.js): a user message more than five minutes after the previous one
  // gets a separator; the echo pre-render adds a thirty-second safety margin.
  const tenMinutesAgo = Date.now() - 10 * 60 * 1000;
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier', _ts: ${tenMinutesAgo} },
    { role: 'assistant', content: 'done' }];`);
  const cancel = ctx.chatRenderer.pushOptimisticUserEcho({ text: 'after a long pause', fromIndex: 2 });
  assert.deepEqual(Array.from(chat.children).map(node => node.className),
    ['time-separator time-separator--echo', 'message-row user'],
    'the separator is there from the first moment, so the real row does not push the message down later');
  cancel();
  assert.equal(chat.children.length, 0, 'the pre-rendered separator leaves together with the temporary row');

  const oneMinuteAgo = Date.now() - 60 * 1000;
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier', _ts: ${oneMinuteAgo} },
    { role: 'assistant', content: 'done' }];`);
  ctx.chatRenderer.pushOptimisticUserEcho({ text: 'right after', fromIndex: 2 });
  assert.deepEqual(Array.from(chat.children).map(node => node.className), ['message-row user'],
    'no separator is invented when the real row will not have one');
});

it('thread echo cancellation and DOM teardown remove only the temporary row', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [{ role: \'user\', content: \'authoritative\' }];');
  const cancel = ctx.chatRenderer.pushOptimisticUserEcho({ text: 'temporary', requireCommandIdentity: true, fromIndex: 1 });
  assert.equal(ctx.run('currentMessages.length'), 1, 'the transcript remains the sole message authority');
  assert.equal(chat.children.length, 1);
  cancel.markQueued();
  assert.equal(chat.children.length, 0, 'staging hands presentation to the existing queue projection');
  const remove = ctx.chatRenderer.pushOptimisticUserEcho({ text: 'cancel me', requireCommandIdentity: true, fromIndex: 1 });
  remove();
  assert.equal(chat.children.length, 0, 'failed or cancelled submissions remove the echo');
  ctx.chatRenderer.pushOptimisticUserEcho({ text: 'switch away', requireCommandIdentity: true, fromIndex: 1 });
  // 会话切换 = 运行时上下文键变化（渲染器按 getChatScrollContextKey 判定）。
  // 切到另一个运行时的空会话后重渲染：临时行属于上一个会话，必须撤掉。
  ctx.currentRuntimeAgentId = 'agent-2';
  ctx.run('currentMessages = [];');
  ctx.chatRenderer.render([]);
  assert.equal(chat.children.filter(row => row.className === 'message-row user').length, 0,
    'switching the chat context removes the stale temporary row');
  // 不变量：临时行撤掉后会话处于欢迎态，欢迎页恢复且只有一个 .empty-state。
  assert.equal(chat.querySelectorAll('.empty-state').length, 1,
    'the welcome page comes back exactly once once the stale row is gone');
});

/** 聊天区里以正式用户消息样式呈现的临时行数（权威行不在此列：本组用例不渲染 transcript）。 */
function sentLookingUserRows(chat) {
  return Array.from(chat.children).filter(row => row.className === 'message-row user').length;
}

// ── 欢迎页 × 临时行的不变量：显示 ⟺ 会话欢迎态 且 无可见临时行 ────────────────
// 回归来源：线程发送路径挂载 DOM 临时行时摘掉 `.empty-state`，但欢迎页判定不
// 知道有待确认临时行——之后任何一次「会话仍为欢迎态」的渲染都会把欢迎页重建
// 回来并重放入场动画（新对话首次发送后闪回）。判定必须计入临时行，且最后一条
// 临时行移除后欢迎页立即恢复，容器里始终只有一个 `.empty-state`。

/** 欢迎页元素个数（唯一性断言面）。 */
function welcomePages(chat) {
  return chat.querySelectorAll('.empty-state').length;
}

/** 统计欢迎页 HTML 生成次数：渲染器只在真的要重建欢迎页时才取 HTML。 */
function countWelcomeRebuilds(ctx) {
  const original = ctx.window.getEmptyStateHtml;
  const counter = { calls: 0 };
  ctx.window.getEmptyStateHtml = () => { counter.calls += 1; return original(); };
  return counter;
}

it('a visible temporary row keeps the welcome page out on every welcome-state render', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [];');
  ctx.chatRenderer.render([]);
  assert.equal(welcomePages(chat), 1, 'premise: an empty session shows the welcome page');
  const rebuilds = countWelcomeRebuilds(ctx);

  const cancel = ctx.chatRenderer.pushOptimisticUserEcho({ text: 'first input', fromIndex: 0 });
  assert.equal(typeof cancel, 'function', 'premise: the temporary row is mounted');
  assert.equal(welcomePages(chat), 0, 'mounting the temporary row takes the welcome page away');
  assert.equal(sentLookingUserRows(chat), 1);

  // 三条「会话仍为欢迎态」的渲染入口：render 的欢迎分支、appendNewMessages 的
  // 欢迎态转发（经 render）、app-ui 空会话分支的裸调。
  ctx.chatRenderer.render([]);
  ctx.chatRenderer.render([]);
  ctx.chatRenderer.renderChatEmptyState();
  assert.equal(welcomePages(chat), 0,
    'no welcome-state render may put the welcome page back while the row is visible');
  assert.equal(rebuilds.calls, 0, 'the welcome page html is never even generated again');
  assert.equal(sentLookingUserRows(chat), 1, 'the temporary row survives every welcome-state render');
  assert.equal(ctx.run('currentMessages.length'), 0, 'the transcript remains untouched');

  // 最后一条临时行移除且会话仍是欢迎态 → 欢迎页立即恢复，且只有一个。
  cancel();
  assert.equal(sentLookingUserRows(chat), 0);
  assert.equal(welcomePages(chat), 1, 'welcome page restored exactly once');
});

it('each temporary-row removal brings the welcome page back exactly once', () => {
  // 四类移除入口：发送失败/被拒（cancel）、仅暂存（markQueued）、让位给排队
  // 气泡（队列裁决）、宽限期到期（expire）。任一入口都必须恢复欢迎页。
  for (const entry of ['cancel', 'markQueued', 'queue-yield', 'grace-expiry']) {
    const ctx = createConvergenceSandbox();
    const chat = loadEchoPaths(ctx);
    ctx.run('currentMessages = [];');
    ctx.chatRenderer.render([]);
    assert.equal(welcomePages(chat), 1, `premise(${entry}): welcome page is up`);

    const cancel = ctx.chatRenderer.pushOptimisticUserEcho({
      text: `settle via ${entry}`, fromIndex: 0, requireCommandIdentity: true, runtimeId: 'agent-1',
    });
    assert.equal(welcomePages(chat), 0, `premise(${entry}): mounting takes the welcome page away`);

    if (entry === 'cancel') {
      cancel();
    } else if (entry === 'markQueued') {
      cancel.markQueued();
    } else if (entry === 'queue-yield') {
      // 运行时在执行且命令仍在队列里等待：临时行让位给排队气泡。
      cancel.bindCommandId('cmd-1');
      ctx.run('window.isRuntimeCalling = () => true');
      ctx.chatRenderer.reconcileOptimisticThreadQueue([queuedCommand(`settle via ${entry}`, 'cmd-1')], 'agent-1');
    } else {
      const clock = manualClock(ctx);
      clock.install();
      try {
        cancel.bindCommandId('cmd-1');
        ctx.emitQueued([]);
        clock.advance(ctx.chatRenderer.THREAD_ECHO_GRACE_MS);
      } finally {
        clock.restore();
      }
    }

    assert.equal(sentLookingUserRows(chat), 0, `${entry}: the temporary row is gone`);
    assert.equal(welcomePages(chat), 1, `${entry}: the welcome page is restored exactly once`);
  }
});

it('removing the last temporary row in a non-welcome session never shows the welcome page', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  // 已有对话消息的会话（本用例不断言正文行，只看欢迎页的缺席）：移除最后一条
  // 临时行时不能因为「没有可见临时行了」就把欢迎页补画出来。
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const rebuilds = countWelcomeRebuilds(ctx);
  assert.equal(welcomePages(chat), 0, 'premise: no welcome page in the container');

  const cancel = ctx.chatRenderer.pushOptimisticUserEcho({ text: 'next input', fromIndex: 2 });
  assert.equal(sentLookingUserRows(chat), 1);
  cancel();
  assert.equal(sentLookingUserRows(chat), 0);
  assert.equal(welcomePages(chat), 0, 'a real conversation must never fall back to the welcome page');
  assert.equal(rebuilds.calls, 0, 'the welcome page html is never generated for a real conversation');
});

it('a temporary row that fails to mount leaves exactly one welcome page and no half-built row', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [];');
  ctx.chatRenderer.render([]);
  assert.equal(welcomePages(chat), 1, 'premise: welcome page is up');
  // 挂载在「已摘掉欢迎页」之后失败（insertAdjacentHTML/markdown 之前的 append）：
  // 回滚必须按「占位插回原位」这一条路恢复，不能既重建欢迎页又插回占位。
  // 这条顺序正是要求 4 的约束——移除路径的欢迎页恢复不能跑在占位插回之前。
  const originalAppend = chat.appendChild;
  chat.appendChild = function appendThatFailsOnce(node) {
    if (String(node.className || '').includes('message-row')) throw new Error('mount failed after detaching the welcome page');
    return originalAppend.call(this, node);
  };
  try {
    const cancel = ctx.chatRenderer.pushOptimisticUserEcho({ text: 'cannot mount', fromIndex: 0 });
    assert.equal(cancel, null, 'a failed mount returns no cancel handle (the send continues as before)');
    assert.equal(sentLookingUserRows(chat), 0, 'no half-built temporary row is left behind');
    assert.equal(welcomePages(chat), 1, 'rollback must not duplicate the welcome page');
    assert.equal(chat.children.filter(node => node.className.includes('time-separator')).length, 0,
      'the pre-rendered separator is not left dangling');
    assert.equal(ctx.run('currentMessages.length'), 0, 'the transcript remains untouched');
  } finally {
    chat.appendChild = originalAppend;
  }
});

it('a temporary row that fails before detaching the welcome page keeps it exactly once', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [];');
  ctx.chatRenderer.render([]);
  assert.equal(welcomePages(chat), 1, 'premise: welcome page is up');
  // Markdown 渲染在摘掉占位之前抛错：占位从未离开容器，回滚不得再补画一个。
  ctx.window.marked.Parser = undefined;
  const cancel = ctx.chatRenderer.pushOptimisticUserEcho({ text: '**加粗**', fromIndex: 0 });
  assert.equal(cancel, null);
  assert.equal(sentLookingUserRows(chat), 0, 'no half-built temporary row is left behind');
  assert.equal(welcomePages(chat), 1, 'rollback must not duplicate the welcome page');
});

const queuedCommand = (text, commandId) => ({
  id: `q-${commandId}`, kind: 'user', text,
  commandIdentity: { commandId, threadId: 'th-1', headGeneration: 1 },
});

/** 线程发送驱动：真实提交入口 + 真实回显渲染器；返回回执的控制句柄。 */
async function sendThreadInput(ctx, text, { calling = false } = {}) {
  ctx.run('renderInputRequests([])');
  assert.equal(ctx.window.ClawFW.pushOptimisticUserEcho, ctx.chatRenderer.pushOptimisticUserEcho,
    'fixture must wire the submission to the real echo renderer');
  ctx.run(`window.isRuntimeCalling = () => ${calling};
    window.getActiveThreadInputTarget = () => ({ threadId: 'th-1' });`);
  const receipt = Promise.withResolvers();
  ctx.window.submitThreadInput = () => receipt.promise;
  ctx.run(`document.getElementById('input-persistent').value = ${JSON.stringify(text)}`);
  const submit = ctx.run('submitQueuedInput()');
  await new Promise(resolve => setImmediate(resolve));
  return {
    submit,
    async deliver(commandId = 'cmd-1') {
      receipt.resolve({ ok: true, delivery: 'thread_queued', threadId: 'th-1', commandId,
        deliveryAttempt: { attempted: 1, delivered: 1 } });
      await submit;
    },
  };
}

it('a temporary row that fails to render never stops the submission', async () => {
  // 线程路径在提交请求之前渲染临时行。渲染若把异常抛进提交链，提交链会按
  // 「已发出但结果未知」收尾：草稿不还原、提示未确认送达，而请求其实没有发出。
  // 临时行只是提前呈现，画不出来时必须照回显引入前的方式把消息发出去。
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  const toasts = [];
  ctx.window.ClawToast = { show: (value) => toasts.push(value) };
  // Markdown 渲染在真实路径上失败，与 marked 替身不完整的沙箱是同一种失败形态。
  // markdown-utils 在求值期取得 marked 对象（const marked = window.marked），
  // 所以破坏的是这个对象本身；它由本用例的沙箱逐例新建，不影响其它用例。
  ctx.window.marked.Parser = undefined;
  ctx.run('renderInputRequests([])');
  ctx.run(`window.isRuntimeCalling = () => false;
    window.getActiveThreadInputTarget = () => ({ threadId: 'th-1' })`);
  const receipt = Promise.withResolvers();
  const submitted = [];
  ctx.window.submitThreadInput = (threadId, payload) => {
    submitted.push({ threadId, payload });
    return receipt.promise;
  };
  ctx.run(`document.getElementById('input-persistent').value = '**加粗**'`);
  const submit = ctx.run('submitQueuedInput()');
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(submitted.map(call => [call.threadId, call.payload.text]), [['th-1', '**加粗**']],
    'a presentation failure must not keep the message from being submitted');
  assert.equal(sentLookingUserRows(chat), 0, 'no half-built temporary row is left in the chat');
  assert.deepEqual(toasts, [], 'the send is not reported as failed or unconfirmed');

  receipt.resolve({ ok: true, delivery: 'thread_queued', threadId: 'th-1', commandId: 'cmd-1',
    deliveryAttempt: { attempted: 1, delivered: 1 } });
  await submit;
  assert.equal(ctx.run(`document.getElementById('input-persistent').value`), '',
    'a delivered message leaves the composer exactly as an ordinary send does');
});

/**
 * 真实队列投影模块，并按生产方式接上桥接入口：模块把 `_syncPersistentInputUi`
 * 登记在 KernelState 的 input-queue 域，运行时落到 `window._syncPersistentInputUi`
 * （persistent-input / runtime-status / app-main 都经这个名字调用）。渲染器让队列
 * 投影重画时走的也是这个名字。
 */
async function loadQueueProjection(ctx) {
  const queue = await ctx.loadModule('public/src/modules/p2-w2-3a-queue-projection.js');
  ctx.window._syncPersistentInputUi = queue._syncPersistentInputUi;
  return queue;
}

it('thread input sent while the runtime is calling stays in the queue bubble and is never painted as sent', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'working' }];`);
  const send = await sendThreadInput(ctx, 'while busy', { calling: true });
  assert.equal(sentLookingUserRows(chat), 0,
    'an input that must wait behind the running call is not a sent message');
  await send.deliver();
  assert.equal(sentLookingUserRows(chat), 0, 'a delivered-to-the-queue receipt is not a consumption receipt');
  ctx.emitQueued([queuedCommand('while busy', 'cmd-1')]);
  assert.equal(sentLookingUserRows(chat), 0);
  assert.deepEqual(queueBubbleTexts(ctx), ['while busy'], 'the waiting input is presented by the existing queue bubble');
});

it('an idle-time echo keeps representing the command while the idle runtime has not claimed it yet', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'claim still in flight');
  assert.equal(sentLookingUserRows(chat), 1, 'an idle runtime consumes the input immediately, so the message is shown at once');
  await send.deliver();
  // A thread command always enters the Viewer queue before the runtime claims it, so the claim is a moment later.
  ctx.emitQueued([queuedCommand('claim still in flight', 'cmd-1')]);
  assert.equal(sentLookingUserRows(chat), 1,
    'while the runtime is idle, waiting only means the claim is in flight: the row stays');
  assert.deepEqual(queueBubbleTexts(ctx), [], 'the same input is not also presented as a queue bubble');
});

it('an idle-time echo yields to the queue bubble once the runtime is calling while the command waits', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'raced with a new call');
  await send.deliver();
  // The frontend believed the runtime was idle; the runtime now shows as calling, so this input waits behind the call.
  ctx.run('window.isRuntimeCalling = () => true');
  ctx.emitQueued([queuedCommand('raced with a new call', 'cmd-1')]);
  assert.equal(sentLookingUserRows(chat), 0, 'the temporary row must not duplicate the queued input');
  assert.deepEqual(queueBubbleTexts(ctx), ['raced with a new call']);
});

it('the queue-polling fallback yields the temporary row the same way as the event path', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'raced, event late');
  await send.deliver();
  // SSE is connected but no queue frame has arrived: the polling cycle fetches the queue.
  const queue = await loadQueueProjection(ctx);
  ctx.run('window.isRuntimeCalling = () => true');
  ctx.fetch = async () => ({ ok: true, json: async () => [queuedCommand('raced, event late', 'cmd-1')] });
  await queue._syncPersistentInputUi('agent-1');
  assert.deepEqual(queueBubbleTexts(ctx), ['raced, event late']);
  assert.equal(sentLookingUserRows(chat), 0, 'a queued command must not be shown twice');
});

it('the queue-polling fallback keeps the idle-time row and withholds its bubble while the runtime is idle', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'claim late, no frame');
  await send.deliver();
  const queue = await loadQueueProjection(ctx);
  ctx.fetch = async () => ({ ok: true, json: async () => [queuedCommand('claim late, no frame', 'cmd-1')] });
  await queue._syncPersistentInputUi('agent-1');
  assert.equal(sentLookingUserRows(chat), 1);
  assert.deepEqual(queueBubbleTexts(ctx), []);
});

it('a status change alone re-judges the row: the cached queue snapshot yields it once the runtime is calling', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'calling starts before the next frame');
  await send.deliver();
  // The last queue frame shows the command waiting; no further frame arrives.
  ctx.emitQueued([queuedCommand('calling starts before the next frame', 'cmd-1')]);
  assert.equal(sentLookingUserRows(chat), 1);
  const queue = await loadQueueProjection(ctx);
  ctx.fetch = async () => { throw new Error('the event channel is up: the cached snapshot is used and nothing is fetched'); };
  ctx.run('window.isRuntimeCalling = () => true');
  await queue._syncPersistentInputUi('agent-1');
  assert.equal(sentLookingUserRows(chat), 0, 'no new queue frame is needed for the row to yield');
  assert.deepEqual(queueBubbleTexts(ctx), ['calling starts before the next frame']);
});

/**
 * 线程临时行的有界生命周期。前置事实（框架 agent.ts 的 executeCall 与
 * viewer-worker 的命令队列）：运行时持久确认输入后，命令即离开 Viewer 队列；
 * 用户消息要等 onAdmitted 上报与全部 CallStart 钩子跑完才推送。这一轮若在推送
 * 之前结束（准入期间停止、钩子抛错、准入被拒），命令不会再成为消息，而前端
 * 收不到任何说明这一情况的事件。
 */
const threadEchoGrace = (ctx) => ctx.chatRenderer.THREAD_ECHO_GRACE_MS;

/**
 * 可主动推进的计时器。p2-esm-case 把自己的记账计时器装在沙箱与 globalThis 上
 * （包装真实宿主计时器），node:test 的 mock.timers 打不到那一层；按该设施的既有
 * 做法，用例在触发前把 setTimeout 换成记录器，到期判断由用例推进，不等待真实时间。
 * 装两处：ESM 模块经 globalThis 解析裸标识符，classic 沙箱经 window。
 */
function manualClock(ctx) {
  const pending = new Map();
  let now = 0;
  let nextId = 1;
  const set = (callback, delay) => {
    const id = nextId++;
    pending.set(id, { callback, at: now + (Number(delay) || 0) });
    return id;
  };
  const clear = (id) => { pending.delete(id); };
  const saved = {
    globalSet: globalThis.setTimeout, globalClear: globalThis.clearTimeout,
    sandboxSet: ctx.window.setTimeout, sandboxClear: ctx.window.clearTimeout,
  };
  return {
    install() {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
      ctx.window.setTimeout = set;
      ctx.window.clearTimeout = clear;
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...pending]
          .filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        pending.delete(due[0]);
        due[1].callback();
      }
      now = end;
    },
    restore() {
      globalThis.setTimeout = saved.globalSet;
      globalThis.clearTimeout = saved.globalClear;
      ctx.window.setTimeout = saved.sandboxSet;
      ctx.window.clearTimeout = saved.sandboxClear;
    },
  };
}

it('a thread command that was confirmed but never became a message does not stay on screen as one', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'stopped during admission');
  const clock = manualClock(ctx);
  clock.install();
  try {
    await send.deliver();
    // 运行时确认了输入（命令离开队列），随后这一轮在推送用户消息之前结束。
    ctx.emitQueued([]);
    assert.equal(sentLookingUserRows(chat), 1,
      'between durable confirmation and push the message is legitimately not visible yet');
    clock.advance(threadEchoGrace(ctx) - 1);
    assert.equal(sentLookingUserRows(chat), 1, 'the grace period covers the whole invisible window');
    clock.advance(1);
    assert.equal(sentLookingUserRows(chat), 0,
      'a command that will never become a message must not remain on screen as one');
    assert.deepEqual(queueBubbleTexts(ctx), [], 'a dead command is not a waiting input either');
    assert.equal(ctx.run('currentMessages.length'), 2,
      'removing the row leaves the authoritative transcript untouched');
  } finally {
    clock.restore();
  }
});

it('a thread command the runtime still holds keeps its row until it leaves the queue for good', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'deferred by admission');
  const clock = manualClock(ctx);
  clock.install();
  try {
    await send.deliver();
    // 运行时已领取这条命令，但准入尚未通过（例如等待用户决定）；期间没有新的队列事件。
    const claimed = { ...queuedCommand('deferred by admission', 'cmd-1'), inputLease: { leaseId: 'lease-1' } };
    ctx.emitQueued([claimed]);
    clock.advance(threadEchoGrace(ctx) * 2);
    assert.equal(sentLookingUserRows(chat), 1,
      'while the latest queue observation still shows the runtime holding the command, the row stays');
    // 命令最终离开队列，却没有产生消息：这一轮已经结束。
    ctx.emitQueued([]);
    clock.advance(threadEchoGrace(ctx) - 1);
    assert.equal(sentLookingUserRows(chat), 1);
    clock.advance(1);
    assert.equal(sentLookingUserRows(chat), 0,
      'once the command is gone from the queue for good, the row follows');
  } finally {
    clock.restore();
  }
});

it('the authoritative message takes the place of the temporary row inside the grace period', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'answered in the normal path');
  const clock = manualClock(ctx);
  clock.install();
  try {
    await send.deliver();
    ctx.emitQueued([]);
    assert.equal(sentLookingUserRows(chat), 1);
    ctx.run(`currentMessages = [...currentMessages, { role: 'user', content: 'answered in the normal path',
      inputReceipt: { commandId: 'cmd-1' } }];`);
    ctx.chatRenderer.reconcileOptimisticUserEchoes(ctx.run('currentMessages'));
    assert.equal(sentLookingUserRows(chat), 0,
      'the authoritative message replaces the temporary row instead of standing next to it');
    clock.advance(threadEchoGrace(ctx));
    assert.equal(sentLookingUserRows(chat), 0, 'an already replaced row is never revisited');
  } finally {
    clock.restore();
  }
});

it('the direct-delivery echo is not subject to the thread grace period', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run('currentMessages = [];');
  const clock = manualClock(ctx);
  clock.install();
  try {
    ctx.chatRenderer.pushOptimisticUserEcho({ text: 'direct', fromIndex: 0 });
    clock.advance(threadEchoGrace(ctx) * 3);
    assert.equal(sentLookingUserRows(chat), 1,
      'only a thread echo carries a command identity that can expire');
  } finally {
    clock.restore();
  }
});

it('a thread command the polling queue sync keeps reporting as claimed keeps its row across polls', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'claimed for a long admission');
  const clock = manualClock(ctx);
  clock.install();
  try {
    await send.deliver();
    // SSE 已连接但没有队列帧到达：队列状态只来自轮询。
    const queue = await ctx.loadModule('public/src/modules/p2-w2-3a-queue-projection.js');
    const claimed = { ...queuedCommand('claimed for a long admission', 'cmd-1'), inputLease: { leaseId: 'lease-1' } };
    ctx.fetch = async () => ({ ok: true, json: async () => [claimed] });
    await queue._syncPersistentInputUi('agent-1');
    clock.advance(threadEchoGrace(ctx) - 1);
    await queue._syncPersistentInputUi('agent-1');
    clock.advance(threadEchoGrace(ctx) - 1);
    assert.equal(sentLookingUserRows(chat), 1,
      'every poll that still reports the runtime holding the command keeps the row');
    ctx.fetch = async () => ({ ok: true, json: async () => [] });
    await queue._syncPersistentInputUi('agent-1');
    clock.advance(threadEchoGrace(ctx));
    assert.equal(sentLookingUserRows(chat), 0,
      'once no poll reports the command any more and no message arrived, the row goes');
  } finally {
    clock.restore();
  }
});

it('after the event channel shuts down, a newer polling observation replaces the last event frame', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'claimed before the channel dropped');
  const clock = manualClock(ctx);
  clock.install();
  try {
    await send.deliver();
    // 最后一次事件帧显示命令已被运行时领取；随后事件通道关闭（如服务重启），
    // 队列状态只来自轮询。
    const claimed = { ...queuedCommand('claimed before the channel dropped', 'cmd-1'), inputLease: { leaseId: 'lease-1' } };
    ctx.emitQueued([claimed]);
    ctx.emitSse('shutdown');
    assert.equal(ctx.sse.isSseActive(), false,
      'premise: the event channel is down, so polling is the only queue source');
    // 队列帧触发的输入面同步是浮动异步工作：等它落地再起本轮轮询，避免撞上
    // 并发守卫（守卫本身不是本用例的断言对象）。
    await new Promise((resolve) => setImmediate(resolve));
    const queue = await ctx.loadModule('public/src/modules/p2-w2-3a-queue-projection.js');
    // 轮询看到命令已不在队列里：这一轮已经结束，而且没有产生消息。
    let queuePolls = 0;
    ctx.fetch = async (url) => {
      if (String(url).includes('/queued-inputs')) queuePolls += 1;
      return { ok: true, json: async () => [] };
    };
    await queue._syncPersistentInputUi('agent-1');
    assert.equal(queuePolls, 1, 'premise: the polling cycle did fetch the queue');
    clock.advance(threadEchoGrace(ctx));
    assert.equal(sentLookingUserRows(chat), 0,
      'a stale event frame must not keep a dead command on screen once polling has moved on');
  } finally {
    clock.restore();
  }
});

it('a queue observation that arrived before the receipt is applied once the receipt names the command', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'raced, receipt late');
  // The queue frame arrives before the HTTP receipt: the frame cannot know which temporary row the command belongs to.
  ctx.emitQueued([queuedCommand('raced, receipt late', 'cmd-1')]);
  assert.deepEqual(queueBubbleTexts(ctx), ['raced, receipt late']);
  await loadQueueProjection(ctx);
  await send.deliver();
  assert.equal(sentLookingUserRows(chat), 1, 'the runtime is idle, so the row keeps representing the command');
  assert.deepEqual(queueBubbleTexts(ctx), [],
    'once the receipt names the command, the bubble it suppressed is withdrawn');
});

it('a queue observation that arrived before the receipt yields the row once the receipt names the command while calling', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'raced, receipt late, calling');
  ctx.emitQueued([queuedCommand('raced, receipt late, calling', 'cmd-1')]);
  ctx.run('window.isRuntimeCalling = () => true');
  await send.deliver();
  assert.equal(sentLookingUserRows(chat), 0,
    'once the receipt names the command, the temporary row yields to the queue bubble');
  assert.deepEqual(queueBubbleTexts(ctx), ['raced, receipt late, calling'], 'the queue bubble is unaffected');
});

it('when a waiting command never becomes a message, its row goes and its queue bubble comes back', async () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'done' }];`);
  const send = await sendThreadInput(ctx, 'waiting, then abandoned');
  const clock = manualClock(ctx);
  clock.install();
  try {
    await send.deliver();
    // The queue keeps reporting the command as waiting; its bubble is withheld because the row represents it.
    ctx.emitQueued([queuedCommand('waiting, then abandoned', 'cmd-1')]);
    assert.equal(sentLookingUserRows(chat), 1);
    assert.deepEqual(queueBubbleTexts(ctx), []);
    await loadQueueProjection(ctx);
    clock.advance(threadEchoGrace(ctx));
    assert.equal(sentLookingUserRows(chat), 0,
      'a command that will never become a message must not remain on screen as one');
    assert.deepEqual(queueBubbleTexts(ctx), ['waiting, then abandoned'],
      'the command is still waiting in the queue: its bubble is no longer suppressed');
  } finally {
    clock.restore();
  }
});

it('real message preceding the POST receipt does not leave a duplicate echo', () => {
  const ctx = createConvergenceSandbox();
  const chat = loadEchoPaths(ctx);
  ctx.run(`currentMessages = [{ role: 'user', content: 'already arrived' }];`);
  ctx.chatRenderer.pushOptimisticUserEcho({ text: 'already arrived', fromIndex: 0 });
  assert.equal(chat.children.length, 0, 'the already visible real message is sufficient');
});

it('idle text lease uses user-turn and preserves immediate echo without waiting for poll', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'slot' }] })`);
  ctx.run(`function beginFollowLatestEntryWindow() {} function requestFollowLatest() {}
    function _markAgentCallStartedForNotify() {}
    function renderAgentList() {}`);
  const echoes = [];
  ctx.window.ClawFW.pushOptimisticUserEcho = (value) => echoes.push(value);
  ctx.run("document.getElementById('input-persistent').value = 'slot input'");
  const requests = [];
  ctx.fetch = async (url, options) => {
    // Thread-store may refresh its index while a submit is in flight. Observe writes,
    // not that independent read, when asserting where the composer delivered input.
    if (url !== '/protoclaw/threads' || (options?.method ?? 'GET') !== 'GET') requests.push(url);
    return { ok: true, json: async () => ({ success: true, delivery: 'input', requestId: 'slot' }) };
  };
  await ctx.run('submitQueuedInput()');
  assert.deepEqual(requests, ['/api/agents/agent-1/user-turn']);
  assert.equal(echoes.length, 1);
  assert.equal(echoes[0].text, 'slot input');
  assert.equal(echoes[0].fromIndex, 0);
});

it('switching sessions during image preparation cannot reroute A input to B thread', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run('renderInputRequests([])');
  const persistent = await ctx.loadModule('public/src/modules/persistent-input.js');
  const uploading = Promise.withResolvers();
  const uploaded = Promise.withResolvers();
  persistent.__testInputState.imageBucket.push({ mediaType: 'image/png', _hostKey: 'remote:original', _base64: 'aW1hZ2U=' });
  const sends = [];
  ctx.fetch = async (url, options) => {
    if (url === '/protoclaw/images/upload') {
      uploading.resolve();
      return uploaded.promise;
    }
    if (options?.method === 'POST') sends.push(url);
    return { ok: true, json: async () => ({}) };
  };
  ctx.window.submitThreadInput = async (threadId) => { sends.push(threadId); return {}; };
  const textarea = ctx.document.getElementById('input-persistent');
  textarea.value = 'A input';
  const submit = ctx.run('submitQueuedInput()');
  await Promise.race([uploading.promise, submit.then(() => assert.fail('send finished before uploading the image'))]);
  ctx.currentRuntimeAgentId = 'agent-2';
  ctx.state.liveKey = 'session-b';
  ctx.window.getActiveThreadInputTarget = () => ({ threadId: 'B-thread' });
  ctx.run('renderInputRequests([])');
  textarea.value = 'B draft';
  uploaded.resolve({ ok: true, json: async () => ({ path: '/uploads/a.png' }) });
  await submit;
  assert.deepEqual(sends, [], 'a navigation during preparation leaves A draft unsent');
  assert.equal(textarea.value, 'B draft');
  assert.equal(ctx.run("_sessionInputCache['session-a']"), 'A input');
});

it('action receipt cannot clear a newer input lease in the same session', async () => {
  const ctx = createConvergenceSandbox();
  ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'old' }] })`);
  ctx.run(`function beginFollowLatestEntryWindow() {} function requestFollowLatest() {}
    function _markAgentCallStartedForNotify() {}
    function renderAgentList() {}`);
  const receipt = deferred();
  ctx.fetch = () => receipt.promise;
  const submit = ctx.submitInputAction('old', 'proceed');
  ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'new' }] })`);
  receipt.resolve({ ok: true });
  await submit;
  assert.equal(ctx.run('currentInputRequests[0]?.requestId'), 'new');
});

// ── 收敛断言：手动戳协议灭绝（源码级锁死） ──────────────────────────────────

const FILES_OUTSIDE_RENDERER = [
  'public/src/app-main.js',
  'public/src/app-ui.js',
  'public/src/modules/agent-data-loader.js',
  'public/src/modules/choice-input.js',
  'public/src/modules/generative-ui-panel.js',
  // 本批新迁出的三个 ESM 模块：动作提交 / 过程显隐 / 回退对话框运行时。
  // 它们只经 notifyInputSurfaceChanged 声明，不得就地戳渲染签名。
  'public/src/modules/input-actions.js',
  'public/src/modules/chat-process-visibility.js',
  'public/src/modules/rollback-dialog-runtime.js',
  'public/src/modules/input-helpers.js',
  'public/src/modules/persistent-input.js',
  'public/src/modules/p2-w2-3b-rollback-domain.js',
  'public/src/modules/runtime-status.js',
  'public/src/modules/workspace-actions.js',
  'public/src/modules/session-view-state.js',
];

// ── 接续等待表面（ADR-0026）：无 runtime 态下 composer 在场 ──────────────

describe('thread await surface keeps the composer mounted (ADR-0026)', () => {
  it('await target mounts persistent composer; losing the target hides it again', () => {
    const ctx = createConvergenceSandbox();
    ctx.run(`currentRuntimeAgentId = null`);
    ctx.run(`window.getActiveThreadInputTarget = () => ({ threadId: 'wt-1', agentId: 'coder', sessionId: 's-await' })`);
    ctx.run('renderInputRequests([])');
    assert.ok(ctx.run("document.getElementById('input-persistent')"),
      'composer mounts on the await surface (挂起≠消失)');
    // 等待会话之间切换：签名变化触发会话卡重绑（草稿按会话迁移）
    ctx.run(`window.getActiveThreadInputTarget = () => ({ threadId: 'wt-2', agentId: 'coder', sessionId: 's-await-2' })`);
    ctx.run('renderInputRequests([])');
    assert.ok(ctx.run("document.getElementById('input-persistent')"),
      'composer stays mounted across await-session switches');
    // 一致性校验失效（用户切走 / 残留清理）→ 回到 hidden（常驻 composer
    // 隐藏但节点保留，与既有 hidden 语义同款）
    ctx.run(`window.getActiveThreadInputTarget = () => null`);
    ctx.run('renderInputRequests([])');
    const hiddenCard = ctx.run(
      "document.getElementById('user-input-container').querySelector('[data-persistent-composer]')",
    );
    assert.ok(hiddenCard, 'composer singleton stays mounted');
    assert.equal(hiddenCard.style.display, 'none',
      'losing the await target hides the composer');
  });
});

describe('manual poke protocol is retired (ticket 037)', () => {
  it('no module outside the renderer pokes the dedup signature or calls the renderer', () => {
    for (const file of FILES_OUTSIDE_RENDERER) {
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(
        source,
        /lastRenderedInputSignature\s*=[^=]|lastRenderedInputMode\s*=[^=]/,
        `${file} must not poke the renderer-internal dedup signature`,
      );
      assert.doesNotMatch(
        source,
        /\brenderInputRequests\s*\(/,
        `${file} must not call the renderer directly; declare via notifyInputSurfaceChanged`,
      );
    }
  });

  it('input snapshot writes synchronously declare the exact new input surface', () => {
    const ctx = createConvergenceSandbox();
    const observations = [];
    ctx.notifyInputSurfaceChanged = (requests) => observations.push(requests);
    const requests = [{ requestId: 'new-input', type: 'choice' }];
    ctx.applySessionViewPatch({ inputRequests: requests });
    assert.equal(observations.length, 1);
    assert.strictEqual(observations[0], requests);
    assert.strictEqual(ctx.lastInputRequests, requests);
    ctx.applySessionViewPatch({ messages: [] });
    assert.equal(observations.length, 1, 'an unrelated patch must not announce another input change');
  });

  it('optimistic submit paths keep immediate feedback without poll dependency', async () => {
    const ctx = createConvergenceSandbox();
    ctx.run(`applySessionViewPatch({ identity: { agentId: 'agent-1', sessionId: 'A' }, inputRequests: [{ requestId: 'p-request' }] })`);
    // poll() 是提交后的收尾动作：它被调用时乐观清空必须已经落地。观察真实 poll
    // 模块的宿主 run 调用点（不再用 window.poll 桩）。
    const requestsSeenByPoll = [];
    ctx.state.poll.hook = () => {
      // 裸名读取走测试侧的域访问器，落在 session-view-storage 的真实状态上。
      requestsSeenByPoll.push(JSON.parse(ctx.run('JSON.stringify(currentInputRequests || [])')));
    };
    ctx.run(`function beginFollowLatestEntryWindow() {} function requestFollowLatest() {}
      function _markAgentCallStartedForNotify() {} function renderAgentList() {}
      function _syncPersistentActionButton() {}`);
    ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
    await ctx.submitInputAction('p-request', 'proceed', {}, 'agent-1');
    assert.ok(ctx.state.poll.runs >= 1, '提交成功后调用真实 poll');
    assert.deepEqual(requestsSeenByPoll[0], [],
      'poll() runs only after the synchronous optimistic restore (patch before poll)');
  });

  it('delayed action lease from session A cannot clear or rerender session B', async () => {
    const ctx = createConvergenceSandbox();
    ctx.run(`applySessionViewPatch({ identity: { agentId: 'agent-1', sessionId: 'A' }, inputRequests: [{ requestId: 'A-request' }] })`);
    ctx.run(`
      function _markAgentCallStartedForNotify() {}
      function renderAgentList() {}
      function beginFollowLatestEntryWindow() { globalThis.followCalls = (globalThis.followCalls || 0) + 1; }
      function requestFollowLatest() {}
      function _syncPersistentActionButton() {}
    `);
    let finish;
    ctx.fetch = () => new Promise((resolve) => { finish = resolve; });
    const pending = ctx.submitInputAction('A-request', 'proceed', {}, 'agent-1');
    ctx.run(`applySessionViewPatch({ identity: { agentId: 'agent-1', sessionId: 'B' } });
    applySessionViewPatch({ inputRequests: [{ requestId: 'B-request' }] });`);
    const rendersBeforeResponse = ctx.run('globalThis.inputSurfaceRenderCount || 0');
    finish({ ok: true, status: 200, json: async () => ({}) });
    await pending;
    assert.equal(ctx.run('currentInputRequests[0].requestId'), 'B-request');
    assert.equal(ctx.run('globalThis.inputSurfaceRenderCount || 0'), rendersBeforeResponse);
    assert.equal(ctx.run('globalThis.followCalls || 0'), 0);
  });

  it('same-session action lease still clears input requests optimistically', async () => {
    const ctx = createConvergenceSandbox();
    ctx.run(`applySessionViewPatch({ identity: { agentId: 'agent-1', sessionId: 'A' }, inputRequests: [{ requestId: 'A-request' }] })`);
    ctx.run(`
      function _markAgentCallStartedForNotify() {}
      function renderAgentList() {}
      function beginFollowLatestEntryWindow() {}
      function requestFollowLatest() {}
      function _syncPersistentActionButton() {}
    `);
    ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
    await ctx.submitInputAction('A-request', 'proceed', {}, 'agent-1');
    assert.deepEqual(Array.from(ctx.run('currentInputRequests')), []);
  });
});

// ── 回归：普通文本 lease 变化不再翻转或重建输入面（ADR-0035） ───────────

describe('ordinary text lease updates leave the persistent composer untouched', () => {
  it('arrival and clearing preserve the same composer node and deliver the carried action error', () => {
    const ctx = createConvergenceSandbox();
    ctx.run(`_sessionInputCache = {};
      var autoResizeCalls = 0;
      autoResize = () => { autoResizeCalls++; };
      var leaseToasts = [];
      ClawToast = { show: (toast) => leaseToasts.push(toast) };
      currentLanguage = 'zh';`);
    ctx.run('renderInputRequests([])');
    const composer = ctx.run(composerQuery(ctx));
    assert.ok(composer, 'the chat surface has its persistent composer mounted');

    // Runtime announces an ordinary text lease: this is answer-routing state, not
    // a reason to replace the user's speaking surface.
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'text-lease', placeholder: '请输入', initialValue: 'rollback draft', actions: [{ id: 'rollback_to_call', data: { lastActionError: 'checkpoint missing' } }] }] })`);
    assert.equal(composerMode(ctx), 'persistent');
    assert.equal(ctx.run(composerQuery(ctx)), composer, 'lease arrival keeps the existing composer node');
    assert.equal(ctx.run("document.getElementById('input-persistent').value"), '',
      'lease initialValue has no consumer on this page: the rollback prefill is page-owned');
    assert.equal(ctx.run("typeof _sessionInputCache['session-a']"), 'undefined',
      'nothing is written into the session draft slot on behalf of a lease');
    assert.equal(ctx.run('leaseToasts.length'), 1, 'carried action failure is surfaced when the lease arrives');
    assert.equal(ctx.run('leaseToasts[0].description'), 'checkpoint missing');

    ctx.run('applySessionViewPatch({ inputRequests: [] })');
    assert.equal(composerMode(ctx), 'persistent');
    assert.equal(ctx.run(composerQuery(ctx)), composer, 'lease clearing keeps the existing composer node');

    ctx.run(`document.getElementById('input-persistent').value = 'user draft';
      _cacheSessionInput(document.getElementById('input-persistent'));
      applySessionViewPatch({ inputRequests: [{ requestId: 'next-lease', initialValue: 'older rollback draft' }] });`);
    assert.equal(ctx.run("document.getElementById('input-persistent').value"), 'user draft',
      'a lease carrying text never touches what the user has entered');
    assert.equal(ctx.run("_sessionInputCache['session-a']"), 'user draft',
      'the session cache retains the user draft as well');
  });

  it('the page-written rollback prefill appears once and never returns with later leases', async () => {
    // 用户报告的缺陷：回退后被回退消息的原文反复出现在输入框——删掉、改发
    // 别的话都没用。成因是原文由运行时保管并随每一个新输入请求回传。
    const ctx = createConvergenceSandbox();
    const composer = () => ctx.run("document.getElementById('input-persistent')");
    const draftSlot = () => ctx.run("typeof _sessionInputCache['session-a'] === 'string' ? _sessionInputCache['session-a'] : undefined");
    ctx.run(`renderInputRequests([]);
      currentMessages = [{ role: 'user', turn: 0, content: 'the message being rewound' }];
      applySessionViewPatch({ inputRequests: [{ requestId: 'rb-lease',
        actions: [{ id: 'rollback_to_call', data: { availableCallIndices: [0] } }] }] });
      function _markAgentCallStartedForNotify() {} function renderAgentList() {}
      function beginFollowLatestEntryWindow() {} function requestFollowLatest() {}`);
    const requests = [];
    ctx.fetch = async (url, init = {}) => {
      requests.push({
        url: String(url),
        method: init.method || 'GET',
        body: init.body ? JSON.parse(init.body) : null,
      });
      return { ok: true, status: 200, json: async () => ({ success: true, delivery: 'input', requestId: 'slot' }) };
    };
    // 只观察对运行时的提交（POST /api/agents/…）；夹具里另有后台模块的读取请求。
    const submissions = () => requests.filter((entry) => entry.method === 'POST'
      && entry.url.startsWith('/api/agents/'));

    // 「编辑此轮」→ 对话框 → 确认「回退」
    await ctx.openRollbackEdit(0);
    const confirm = ctx.run(`document.getElementById('choice-input-container').children[0]
      .querySelector('[data-mode="rollback"]')`);
    await confirm.dispatch('click');

    assert.deepEqual(submissions().map((entry) => entry.url), ['/api/agents/agent-1/input']);
    assert.deepEqual(submissions()[0].body.response,
      { kind: 'action', actionId: 'rollback_to_call', payload: { callIndex: 0 } },
      'the rewound text is not handed to the runtime: the action carries the call index only');
    assert.equal(composer().value, 'the message being rewound',
      'the page writes the prefill into the composer');
    assert.equal(draftSlot(), 'the message being rewound',
      'the prefill is an ordinary draft in the slot the composer is bound to');

    // 运行时随即回到空闲并宣告新的输入请求：预填必须原样留在输入框里等用户处理
    ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: 'lease-after-rollback',
      actions: [{ id: 'rollback_to_call', data: { availableCallIndices: [0] } }] }] })`);
    assert.equal(composer().value, 'the message being rewound',
      'the lease announced right after the rollback leaves the prefill in place');
    assert.equal(draftSlot(), 'the message being rewound');

    // 用户删掉预填、改发别的话
    ctx.run(`const ta = document.getElementById('input-persistent');
      ta.value = ''; _cacheSessionInput(ta);
      ta.value = 'something else'; _cacheSessionInput(ta);`);
    assert.equal(draftSlot(), 'something else');
    await ctx.run('submitQueuedInput()');
    assert.equal(composer().value, '', 'sending clears the composer');
    assert.equal(draftSlot(), undefined, 'sending removes the draft');

    // 对话结束后运行时重新空闲，一次又一次地宣告输入请求（旧实现每次都带回
    // 同一份原文）。即使请求仍带着它，页面也没有理由再把它放进输入框。
    for (const requestId of ['lease-2', 'lease-3']) {
      ctx.run(`applySessionViewPatch({ inputRequests: [{ requestId: '${requestId}',
        initialValue: 'the message being rewound',
        actions: [{ id: 'rollback_to_call', data: { availableCallIndices: [0] } }] }] })`);
      assert.equal(composer().value, '', `the discarded prefill does not return with ${requestId}`);
      ctx.run('applySessionViewPatch({ inputRequests: [] })');
    }
    assert.equal(draftSlot(), undefined, 'no slot holds the discarded text');
  });
});

function composerMode(ctx) {
  return ctx.run(
    "document.getElementById('user-input-container').querySelector('[data-persistent-composer]').dataset.composerMode",
  );
}

function composerQuery(ctx) {
  return "document.getElementById('user-input-container').querySelector('[data-persistent-composer]')";
}

function sourceBetween(source, startMarker, endMarker) {
  // 工作区可能以 CRLF 检出（core.autocrlf=true），标记含裸 \n 字面量，先归一化。
  const normalized = source.replace(/\r\n/g, '\n');
  const start = normalized.indexOf(startMarker);
  const end = normalized.indexOf(endMarker, start);
  if (start === -1) throw new Error(`Missing start marker: ${startMarker}`);
  if (end === -1) throw new Error(`Missing end marker: ${endMarker}`);
  return normalized.slice(start, end);
}
