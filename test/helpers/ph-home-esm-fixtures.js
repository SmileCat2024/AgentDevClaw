/**
 * ph-home-esm-fixtures.js — 编程小助手首页就地更新测试的装载夹具（工单 002）。
 *
 * 装载路线与 test/p2-w2-8-project-domain.test.js 同配方：真实 import 整图
 * （withP2EsmCase 的 case 级图隔离）；classic 侧按真实加载序执行
 * action-dispatcher / app-core（提供 p2-bootstrap 宿主工厂），其余宿主工厂
 * 用最小替身注入（CLASSIC_HOSTS）。
 *
 * 额外提供一台**可解析 HTML 的最小 DOM**（parseFragment / makeDomNode）：
 * 就地更新的 DOM 面（applyPhHomeVolatileUpdates）要 parse renderPhSessionItemHtml
 * 的产物并在节点树上换易变尾部，p2 既有 makeElement 桩不解析 innerHTML，
 * 覆盖不了这条路径。解析器只支持渲染器产出的子集（嵌套元素 + 属性 + 文本 +
 * 自闭合 svg 基元），测试夹具用途，不做通用 HTML 解析。
 */
import { Renderer } from 'marked';
import { APP_CORE_DOMAIN, prepareEsmModules } from '../p2-classic-hosts.js';

const VOID_TAGS = new Set(['input', 'br', 'img', 'hr', 'path', 'circle', 'line', 'rect', 'ellipse', 'polyline', 'polygon']);

/** 最小可解析 DOM 节点：querySelector 支持单一复合选择器 `.class[attr="v"]…`。 */
export function makeDomNode(tagName = '#node') {
  const node = {
    tagName,
    attrs: {},
    dataset: {},
    children: [],
    parent: null,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, on) {
        if (on === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); }
        else if (on) this._set.add(c);
        else this._set.delete(c);
      },
      contains(c) { return this._set.has(c); },
    },
    appendChild(child) { node.children.push(child); child.parent = node; return child; },
    remove() {
      const parent = node.parent;
      if (!parent) return;
      const idx = parent.children.indexOf(node);
      if (idx >= 0) parent.children.splice(idx, 1);
      node.parent = null;
    },
    contains(target) {
      for (let cur = target; cur; cur = cur.parent) if (cur === node) return true;
      return false;
    },
    get textContent() {
      const walk = (n) => n.children.map((ch) => (ch.textNode ? ch.text : walk(ch))).join('');
      return walk(node);
    },
  };
  const matchesCompound = (el, compound) => {
    if (!compound.classes.every((c) => el.classList.contains(c))) return false;
    return compound.attrs.every(([name, value]) => (el.attrs[name] ?? '') === value);
  };
  node.querySelectorAll = (selector) => {
    const classes = [];
    const attrs = [];
    const re = /\.([\w-]+)|\[\s*([\w-]+)\s*=\s*"([^"]*)"\s*\]/g;
    let m;
    while ((m = re.exec(selector)) !== null) {
      if (m[1] !== undefined) classes.push(m[1]);
      else attrs.push([m[2], m[3]]);
    }
    const out = [];
    const walk = (n) => {
      for (const child of n.children) {
        if (child.textNode) continue;
        if (matchesCompound(child, { classes, attrs })) out.push(child);
        walk(child);
      }
    };
    walk(node);
    return out;
  };
  node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
  // innerHTML 读写（工单 003）：容器一致性守卫比较 .ph-search-panel 的
  // innerHTML。getter 按子树确定性序列化（属性保持解析序、文本原样）——
  // 同一源 HTML 的两次解析序列化逐字节相等；setter 重解析替换子树，供
  // 用例模拟搜索链路的局部改写。
  const serializeNode = (n) => {
    if (n.textNode) return n.text;
    const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${v}"`).join('');
    if (VOID_TAGS.has(n.tagName)) return `<${n.tagName}${attrs}>`;
    return `<${n.tagName}${attrs}>${n.children.map(serializeNode).join('')}</${n.tagName}>`;
  };
  Object.defineProperty(node, 'innerHTML', {
    configurable: true,
    get() { return node.children.map(serializeNode).join(''); },
    set(value) {
      for (const child of node.children) child.parent = null;
      node.children.length = 0;
      const parsed = parseFragment(String(value));
      for (const child of parsed.children) {
        child.parent = node;
        node.children.push(child);
      }
    },
  });
  Object.defineProperty(node, 'firstElementChild', {
    get: () => node.children.find((child) => !child.textNode) || null,
  });
  return node;
}

/** HTML 片段 → DOM 树（渲染器产出的子集；属性值支持双/单引号）。 */
export function parseFragment(html) {
  const root = makeDomNode('#fragment');
  const stack = [root];
  const tokenRe = /<\/?\s*([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)(\/?)>|([^<]+)/g;
  const attrRe = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = tokenRe.exec(html)) !== null) {
    const [full, tagName, rawAttrs, selfClose, text] = match;
    if (text !== undefined) {
      const parent = stack[stack.length - 1];
      parent.children.push({ textNode: true, text, parent });
      continue;
    }
    const name = tagName.toLowerCase();
    if (full.startsWith('</')) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === name) { stack.length = i; break; }
      }
      continue;
    }
    const node = makeDomNode(name);
    let attr;
    while ((attr = attrRe.exec(rawAttrs || '')) !== null) {
      const attrName = attr[1].toLowerCase();
      const value = attr[2] !== undefined ? attr[2] : attr[3];
      node.attrs[attrName] = value;
      if (attrName === 'class') {
        for (const cls of value.split(/\s+/)) if (cls) node.classList.add(cls);
      }
      if (attrName.startsWith('data-')) {
        const key = attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        node.dataset[key] = value;
      }
    }
    const parent = stack[stack.length - 1];
    parent.children.push(node);
    node.parent = parent;
    if (!(selfClose === '/' || VOID_TAGS.has(name))) stack.push(node);
  }
  return root;
}

/** 可解析 innerHTML 的 template 桩（applyPhHomeVolatileUpdates 的解析入口）。 */
export function makeTemplateStub() {
  const tpl = makeDomNode('#template');
  let parsed = null;
  Object.defineProperty(tpl, 'innerHTML', {
    set(value) { parsed = parseFragment(String(value)); },
    get() { return parsed ? 'parsed' : ''; },
  });
  Object.defineProperty(tpl, 'content', { get: () => parsed });
  return tpl;
}

/** p2 风格的最小替身元素（不解析 innerHTML；供宿主桩/容器外壳用）。 */
export function makeElement(id = '') {
  const el = {
    id,
    innerHTML: '', textContent: '', value: '', className: '', hidden: false,
    disabled: false, checked: false,
    style: {}, dataset: {}, children: [], offsetHeight: 0,
    scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    _q: new Map(), _qa: new Map(), handlers: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      toggle(c, on) { if (on === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (on) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    addEventListener(type, fn) { (el.handlers[type] = el.handlers[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const list = el.handlers[type] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    dispatch(type, event) { for (const fn of el.handlers[type] || []) return fn(event); return undefined; },
    appendChild(child) { el.children.push(child); return child; },
    insertBefore(child) { el.children.push(child); return child; },
    append() {}, removeChild() {}, replaceWith() {},
    remove() { el.isConnected = false; },
    focus() {}, blur() {}, click() {}, select() {}, setSelectionRange() {}, scrollIntoView() {},
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0, x: 0, y: 0 }; },
    closest() { return null; }, matches() { return false; }, contains() { return false; },
    insertAdjacentHTML() {},
    querySelector(sel) {
      if (!el._q.has(sel)) el._q.set(sel, makeElement(sel));
      return el._q.get(sel);
    },
    querySelectorAll(sel) {
      if (!el._qa.has(sel)) el._qa.set(sel, [makeElement(sel)]);
      return el._qa.get(sel);
    },
    getAttribute(name) { return el.dataset?.[name] ?? null; },
    setAttribute(name, value) { el.dataset[name] = String(value); },
    removeAttribute() {}, hasAttribute() { return false; },
    isConnected: true,
  };
  return el;
}

/**
 * 测试文档桩：`createElement('template')` 走可解析桩，其余元素走 makeElement。
 * `htmlWrites` 记录对根元素的 innerHTML 赋值次数（供「0 写入」断言）。
 */
export function createPhHomeDocumentStub({ root = makeElement('chat-container') } = {}) {
  const byId = new Map([['chat-container', root]]);
  const writes = root.__htmlWrites || (root.__htmlWrites = []);
  if (!Object.getOwnPropertyDescriptor(root, 'innerHTML')?.set) {
    let html = '';
    Object.defineProperty(root, 'innerHTML', {
      set(value) { html = value; writes.push(value); },
      get() { return html; },
      configurable: true,
    });
  }
  return {
    root,
    htmlWrites: writes,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, makeElement(id));
      return byId.get(id);
    },
    createElement(tag) {
      return String(tag).toLowerCase() === 'template' ? makeTemplateStub() : makeDomNode(String(tag).toLowerCase());
    },
    createTextNode(text) { return { textContent: text }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {},
    getElementsByTagName() { return []; }, getElementsByClassName() { return []; },
    body: makeElement('body'), head: makeElement('head'), documentElement: makeElement('html'),
    readyState: 'complete',
    activeElement: null,
    hasFocus: () => true,
  };
}

/** 网络面桩：按路径查表返回 JSON。 */
export function createFetchStub(table = {}) {
  const calls = [];
  const stub = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    const handler = table[String(url).split('?')[0]];
    let payload = typeof handler === 'function' ? await handler(url, init) : handler;
    let status = 200;
    let ok = true;
    if (payload && typeof payload === 'object' && payload.__mock) {
      status = payload.__mock.status ?? 200;
      ok = payload.__mock.ok ?? (status >= 200 && status < 300);
      payload = payload.body;
    }
    return { ok, status, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
  stub.calls = calls;
  return stub;
}

/** 编程小助手 agent 夹具（两个会话，preview 可变，覆盖易变签名）。 */
export function makePhAgent(overrides = {}) {
  return {
    id: 'programming-helper',
    name: 'Programming Helper',
    source: 'prebuilt',
    connected: true,
    sessionOps: true,
    workspace_state: {
      openDirectory: '/w/alpha',
      phProjects: [{ openDirectory: '/w/alpha' }],
      updatedAt: '2026-11-10T00:00:00Z',
      forms: {},
    },
    workspace_sessions: {
      activeSessionId: 's-dir-1',
      sessionProjectId: '',
      sessions: [
        { id: 's-dir-1', title: 'dir one', openDirectory: '/w/alpha', createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-17T00:00:00Z', preview: 'preview-one' },
        { id: 's-prj-1', title: 'prj one', projectId: 'prj_1', openDirectory: '/w/alpha', createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-16T00:00:00Z', preview: 'preview-two' },
      ],
      phActivity: { directories: { 'dir:/w/alpha': '2026-11-17T00:00:00Z' } },
    },
    ...overrides,
  };
}

/**
 * classic 侧宿主面（与 p2-w2-8 的 CLASSIC_HOSTS 同形，含 graph 里额外触达的
 * 工厂）：本图在模块顶层读取的工厂与调用时点晚绑定的 classic 函数。
 */
export const PH_HOME_CLASSIC_HOSTS = `
  window.__calls = [];
  // 认证闸（与 p2-classic-hosts 同款）：加载真实 app-main 域的用例（⑧）里
  // boot IIFE 挂在它之后——永不兑现，首屏启动不进测试。
  __clawAuthReady = new Promise(() => {});
  getCurrentAgentRecord = () => window.__testAgent || null;
  renderCurrentMainView = () => { window.__calls.push('renderCurrentMainView'); };
  renderWorkspaceSurface = () => '';
  renderAgentList = () => {};
  refreshThreads = async () => {};
  isRemoteNamespaceAgentId = (id) => String(id || '').startsWith('remote:');
  isPhStyleWorkspaceAgent = (agent) => !!(agent && agent.id === 'programming-helper');
  readCurrentSessionViewState = () => ({ runtimeId: 'r1', identity: { sessionId: 's1' }, messages: [], switchEpoch: 1 });
  computeAssistantErrorGroups = () => ({ plan: [] });
  registerManualScrollIntent = () => {};
  requestFollowLatest = () => {};
  toggleErrorGroup = () => {};
  toggleMessage = () => {};
  closeCtxMenu = () => {};
  showCtxMenu = () => {};
  getRemoteHistoryProjectBuckets = () => [];
  isChatSurfaceActive = () => false;
  shouldRenderWorkspaceSurface = () => true;
  createWorkspaceSurfaceHost = () => ({
    bumpNavigationGuard: () => {},
    closeReadOnlySession: () => {},
    hasDetail: () => true,
    loadDetail: async () => {},
    render: () => {},
    refreshPanels: () => {},
    findAgent: (id) => (window.__testAgent && window.__testAgent.id === id ? window.__testAgent : null),
    currentAgent: () => window.__testAgent || null,
    preferenceKey: () => null,
    tabs: () => [{ id: 'home' }, { id: 'chat' }],
    surfacePreference: () => null,
    defaultMode: () => 'chat',
    ui: () => ({ entry: 'home' }),
    focusedAgentId: () => null,
    runtimeId: () => '',
    contextKey: () => '',
    saveScroll: () => {},
    readOnlyMode: () => false,
    saveCache: () => {},
    bindWorkspace: () => {},
    setFollowLatest: () => {},
    resetRuntimeState: () => {},
    clearPending: () => {},
    beginPending: () => {},
    setTab: () => {},
    beginLoading: () => {},
    renderAgents: () => {},
    renderPanel: () => {},
  });
  createRuntimeStatusLoaderHost = () => ({});
  createSessionDataLoaderHost = () => ({});
  createRuntimeSwitchHost = () => ({ state: {} });
  createPollCoordinatorHost = () => ({
    run: async () => {}, fastInterval: () => 1000, setTimeout: () => 0, clearTimeout: () => {},
  });
  createCompactResumeHost = () => ({ state: {}, now: () => Date.now() });
  createAgentCallStatesHost = () => ({ state: {} });
  createCallInterruptHost = () => ({ state: {} });
  createSessionViewCommitHost = () => ({ state: {} });
  createRuntimeViewCacheHost = () => ({ state: {} });
  createP2BootstrapSidebarRenderHost = () => ({ lastAgentListRenderSignature: '' });
  createP2BootstrapSessionSwitchHost = () => ({ templateWarmupToken: 0, prebuiltSessionSwitchInFlight: false });
  createPollCycleHost = () => ({ state: {} });
  groupConnectedAgents = (agents) => ({ external: Array.isArray(agents) ? agents : [], groups: [] });
  updateCurrentAgentChrome = () => {};
  collectActiveCallRuntimeIds = () => [];
  refreshAgentCallStates = async () => {};
  collectOpenSessionIds = () => new Set();
  resetRuntimeBackedSurfaceState = () => {};
  ClawSidebarLayout = { load: async () => {}, signature: () => '', isInteracting: () => false, render: () => {} };
  AgentLoaderHost = { loadedAgentDetailIds: new Set() };
`;

/**
 * 用例装配：classic 相（action-dispatcher → app-core 域 → 宿主面）+ 平台全局。
 * 返回 { options, document, agent }；document 提供 htmlWrites 计数。
 */
export function buildPhHomeCaseOptions({
  agent = makePhAgent(),
  projects = null,
  fetchTable = {},
  root = makeElement('chat-container'),
  esmModules = null,
} = {}) {
  const document = createPhHomeDocumentStub({ root });
  const fetchStub = createFetchStub(fetchTable);
  const options = {
    classic: (sandbox) => {
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      prepareEsmModules(sandbox, esmModules || APP_CORE_DOMAIN);
      sandbox.run(PH_HOME_CLASSIC_HOSTS);
      sandbox.__testAgent = agent;
      sandbox.allAgents = [agent];
      sandbox.ClawFW = sandbox.ClawFW || {};
      sandbox.ClawFW.phProjectEntities = { loaded: true, loading: null, projects: projects || [] };
    },
    globals: {
      document,
      fetch: fetchStub,
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      URLSearchParams,
      CSS: { escape: (value) => value },
      marked: { lexer: () => [], Renderer, setOptions() {} },
    },
    label: 'ph-home-live-refresh',
  };
  return { options, document, agent, fetchStub };
}

export const PH_HOME_MODULES = {
  list: 'public/src/modules/session-list-render.js',
  record: 'public/src/modules/ph-home-projection-record.js',
  renderState: 'public/src/modules/render-entry-state.js',
  live: 'public/src/modules/ph-home-live-update.js',
  chatScroll: 'public/src/modules/chat-scroll.js',
  main: 'public/src/app-main.js',
  phSessionUi: 'public/src/modules/p2-bootstrap-ph-session.js',
};

/** 供用例自组 esmModules（如 ⑧ 需要真实 app-main 域）。 */
export { APP_CORE_DOMAIN };
