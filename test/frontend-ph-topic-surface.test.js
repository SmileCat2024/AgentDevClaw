/**
 * 主题详情页在真实 app-ui 上的接线：编程小助手「工作空间首页 → 主题详情」二级页。
 *
 * 这份用例跑的是生产渲染入口本身（app-ui 的 renderCurrentMainView /
 * renderWorkspaceSurface，经 prepareClassicSandbox + APP_UI_DOMAIN 真实装载），
 * 回答的是详情页模块自身的测试（frontend-ph-topic-detail，那里的 app-ui 是
 * 契约替身）证明不了的四件事：
 *   1. 详情页打开后，工作空间主区域里首页的内容一个都不剩——横幅（「智能编码
 *      空间」标题、「工作空间设置」「打开目录」）、会话分页、主题看板。
 *   2. 主视图重渲染（轮询 / 语言切换都走这条路）不会把详情页冲回首页。
 *   3. 返回首页时，首页停在离开时的滚动位置。首页与详情页是两个滚动面：详情页
 *      显示期间主容器不滚动（页面样式把它锁成撑满内容区），所以首页的位置必须
 *      另记，不能被详情页期间的 0 覆盖。
 *   4. 主视图离开这个工作空间的首页（进对话、切到别的工作空间）时详情页关闭；
 *      再回到首页看到的是首页，不是上次的详情页。
 *
 * 首页记录取编程小助手的真实 metadata（名称、ui 声明），所以横幅文案与按钮动作
 * 是生产渲染的结果，不是夹具写死的字符串。
 *
 * 夹具边界（如实记录）：真实装载的是 app-core / app-main / app-ui 及其静态
 * 依赖图；首屏 boot 体与周期排程由 prepareClassicSandbox 关掉，rAF 换成本用例
 * 自己的队列（挂载后置逻辑在 rAF 里，用例排空队列来驱动）。主容器是一个带
 * 浏览器式 scrollTop 钳制的桩：首页内容比视口高（可滚 1600px），详情页显示期间
 * 不产生外层滚动（scrollHeight = clientHeight）。document 上的 keydown 监听在
 * 真实应用里不止详情页一个（slash 菜单等模块也挂），所以用例按「打开前后差一个」
 * 来识别详情页自己的监听。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_UI_DOMAIN, prepareClassicSandbox, prepareEsmModules } from './p2-classic-hosts.js';

const PH_META = JSON.parse(fs.readFileSync(new URL('../prebuilt-agents/official/programming-helper/metadata.json', import.meta.url), 'utf8'));

/**
 * 首页记录：真实 metadata + 一个已打开的目录。首页要渲染会话分页与主题面板，
 * 需要这个目录在目录清单里有一个桶（workspace_state.phProjects）——只有
 * openDirectory 而没有桶时，首页是「打开一个目录开始编程」的欢迎页。
 */
function makeHomeAgent() {
  return {
    id: PH_META.id, name: PH_META.name, kind: PH_META.kind, source: 'prebuilt', ui: PH_META.ui,
    workspace_state: {
      forms: {}, openDirectory: 'D:/project', updatedAt: null,
      phProjects: [{ openDirectory: 'D:/project' }],
    },
  };
}

/** 另一个工作空间（空首页）：用来验证「切到别的工作空间时详情页关闭」。 */
const OTHER_WORKSPACE = { id: 'other-space', name: '其它空间', kind: 'workspace', source: 'prebuilt', launchMode: 'ui-only', ui: { entry: 'home', home: { blocks: [] } } };

/** 首页上必须有、详情页上必须一个都不剩的内容：横幅标题、两个横幅按钮、会话分页、主题面板。 */
const HOME_MARKERS = [
  'ph-banner-title">智能编码空间',
  'data-action="sessions.openSettings"',
  'data-action="sessions.openProject"',
  'ph-session-tabs',
  'ph-topic-panel',
];
const homeLeftovers = (html) => HOME_MARKERS.filter((marker) => html.includes(marker));

/** 一个带两个对话、一条引用关系的主题簇（形状同看板列表接口的单个 group）。 */
const GROUP = {
  id: 'rel-1', title: '会话连续性', updatedAt: '2026-11-15T14:32:00Z', memberCount: 2,
  threads: [
    { threadId: 'wt-a', title: '对话 A', updatedAt: '2026-11-15T14:32:00Z', sessionIds: ['s-a'] },
    { threadId: 'wt-b', title: '对话 B', updatedAt: '2026-11-14T10:00:00Z', sessionIds: ['s-b'] },
  ],
  relations: {
    threads: [
      { threadId: 'wt-a', title: '对话 A', agentId: 'programming-helper', headSessionId: 's-a', generations: 1, updatedAt: '2026-11-15T14:32:00Z', openDirectory: 'D:/project', inScope: true },
      { threadId: 'wt-b', title: '对话 B', agentId: 'programming-helper', headSessionId: 's-b', generations: 1, updatedAt: '2026-11-14T10:00:00Z', openDirectory: 'D:/project', inScope: true },
    ],
    links: [{ source: 'wt-a', target: 'wt-b', count: 1, lastSeenAt: '2026-11-15T14:32:00Z' }],
  },
};

const PAGE_MARKER = 'class="ph-topic-detail-page"';
const count = (html, re) => [...html.matchAll(re)].length;

/** data-foo-bar 与 dataset.fooBar 是同一份存储（浏览器语义）。 */
const _dataKey = (name) => (name.startsWith('data-') ? name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()) : null);

/**
 * 记录型元素桩，覆盖首屏元素在生产渲染路径上会被用到的方法面；本文件的断言
 * 依赖其中的浏览器语义：父链、data-* 属性与 dataset 同源、innerHTML 替换子节点、
 * focus 改 activeElement。
 */
function makeEl(tag, env) {
  const classes = new Set();
  const el = {
    tag, dataset: {}, style: {}, children: [], parentNode: null, stubs: {}, attributes: {},
    title: '', id: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains: (name) => classes.has(name),
    },
    get className() { return [...classes].join(' '); },
    set className(value) {
      classes.clear();
      String(value).split(/\s+/).filter(Boolean).forEach((name) => classes.add(name));
    },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    getAttribute(name) {
      if (name in el.attributes) return el.attributes[name];
      const key = _dataKey(name);
      return key && key in el.dataset ? el.dataset[key] : null;
    },
    hasAttribute(name) { return el.getAttribute(name) !== null; },
    removeAttribute(name) { delete el.attributes[name]; },
    addEventListener() {}, removeEventListener() {},
    appendChild(child) {
      child.remove();
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) { el.children = el.children.filter((entry) => entry !== child); child.parentNode = null; },
    // 主视图渲染顺带维护右侧功能栏的按钮（与详情页无关，但走同一条渲染路径）
    insertBefore(node) {
      node.remove();
      node.parentNode = el;
      el.children.unshift(node);
      return node;
    },
    insertAdjacentHTML() {},
    remove() {
      if (!el.parentNode) return;
      el.parentNode.children = el.parentNode.children.filter((child) => child !== el);
      el.parentNode = null;
    },
    contains(node) { for (let cur = node; cur; cur = cur.parentNode) if (cur === el) return true; return false; },
    closest() { return null; },
    matches() { return false; },
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    querySelector(selector) { return el.stubs[selector] || null; },
    querySelectorAll() { return []; },
    // 活集合计数（chat-viewport 的 getChatViewportMetrics 每帧数行）：与
    // querySelectorAll('.message-row') 同口径——本夹具不建行元素，返回空集合。
    getElementsByClassName() { return []; },
    focus() { env.active = el; },
  };
  Object.defineProperty(el, 'innerHTML', {
    configurable: true,
    get: () => el._html || '',
    set(value) {
      el._html = String(value);
      for (const child of el.children) child.parentNode = null;
      el.children = [];
    },
  });
  return el;
}

/**
 * 主容器桩（#chat-container）。scrollTop 按浏览器语义钳制在
 * [0, scrollHeight - clientHeight]：首页内容 2400px 高、视口 800px，可滚到 1600；
 * 详情页显示期间外层不滚动（高度等于视口），写入的 scrollTop 落回 0。
 */
function makeContainer(env) {
  const container = makeEl('div', env);
  container.clientHeight = 800;
  let shownHtml = '';
  Object.defineProperty(container, 'innerHTML', {
    get: () => shownHtml,
    set(value) {
      shownHtml = String(value);
      for (const child of container.children) child.parentNode = null;
      container.children = [];
    },
  });
  Object.defineProperty(container, 'scrollHeight', {
    get: () => (shownHtml.includes(PAGE_MARKER) ? container.clientHeight : 2400),
  });
  Object.defineProperty(container, 'scrollTop', {
    get: () => container._scrollTop,
    set(value) {
      container._scrollTop = Math.max(0, Math.min(Number(value) || 0, container.scrollHeight - container.clientHeight));
    },
  });
  container._scrollTop = 0;
  container.querySelector = (selector) => (selector === '.workspace-surface' && shownHtml.includes('class="workspace-surface') ? {} : null);
  container.html = () => shownHtml;
  return container;
}

async function withWorkspaceHome(probe) {
  const env = { active: null };
  const container = makeContainer(env);
  const frames = [];
  const docListeners = new Map(); // type → Set<fn>
  let shownPage = null;           // 主容器当前显示的那一页详情（HTML 变了就换新的）
  let shownPageHtml = null;
  const elementStubs = new Map();

  /** 主容器里显示详情页时，document.querySelector('.ph-topic-detail-page') 命中的那一页。 */
  const pageShown = () => {
    const html = container.html();
    if (!html.includes(PAGE_MARKER)) return null;
    if (shownPageHtml !== html) {
      const title = makeEl('div', env);
      const page = makeEl('section', env);
      page.stubs['#ph-topic-detail-title'] = title;
      page.title = title;
      title.parentNode = page;
      shownPage = page;
      shownPageHtml = html;
    }
    return shownPage;
  };

  return withP2EsmCase({
    globals: { Element: class Element {} },
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
      const doc = sandbox.document;
      doc.activeElement = null;
      Object.defineProperty(doc, 'activeElement', { get: () => env.active, configurable: true });
      // 首屏元素按 id 给稳定桩（同一个 id 每次同一个对象）；输入面容器本夹具没有，
      // 返回 null 让输入面渲染走「无容器」分支。
      doc.getElementById = (id) => {
        if (id === 'chat-container') return container;
        if (id === 'user-input-container' || id === 'choice-input-container' || id === 'rail-cust-overlay') return null;
        if (!elementStubs.has(id)) elementStubs.set(id, makeEl('div', env));
        return elementStubs.get(id);
      };
      doc.addEventListener = (type, fn) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      };
      doc.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);
      doc.querySelector = (selector) => (selector === '.ph-topic-detail-page' ? pageShown() : null);
      doc.querySelectorAll = () => [];
      // rAF 队列（BOOT_NEUTRALIZER 把它关成了空操作）：挂载后置逻辑与滚动位置回写
      // 都在 rAF 里，用例排空队列来驱动。
      sandbox.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
      sandbox.cancelAnimationFrame = () => {};
      prepareEsmModules(sandbox, APP_UI_DOMAIN);
    },
  }, async (c) => {
    const detail = await c.load('public/src/modules/ph-topic-detail.js');
    // 单元模式解析已随表面判定下沉到 workspace-surface-mode（不再是 app-ui 的
    // 桥键）：这里取真实模块的同一个函数，前置状态与生产一致。
    const { ensureUnitMode } = await c.load('public/src/modules/workspace-surface-mode.js');
    const sb = c.window;
    const state = { agent: makeHomeAgent() };
    sb.getCurrentAgentRecord = () => state.agent;

    /** 排空 rAF 队列（含排空期间新排入的帧）。 */
    const settle = () => {
      for (let guard = 0; frames.length && guard < 10; guard += 1) {
        const pending = frames.splice(0);
        pending.forEach((callback) => callback(performance.now()));
      }
    };
    /** 渲染首页并等到挂载后置逻辑跑完。前置：用户停在工作空间首页（当前分页已定）。 */
    const showHome = () => {
      ensureUnitMode(state.agent);
      sb.renderCurrentMainView();
      settle();
      const html = container.html();
      assert.deepEqual(homeLeftovers(html), HOME_MARKERS, 'the home shows its banner, directory buttons, session tabs and topic board');
      assert.ok(!html.includes(PAGE_MARKER), 'the home shows no detail page');
    };
    /** document 上的 keydown 监听快照。 */
    const keydownListeners = () => new Set(docListeners.get('keydown') || []);
    /**
     * 打开主题详情（看板卡片点击的同一入口），等到挂载后置逻辑跑完。
     * 返回这次打开新增的那个 document keydown 监听——详情页自己的那个。
     */
    const openTopic = () => {
      const before = keydownListeners();
      detail.openPhTopicDetail(GROUP, { agentId: state.agent.id, openDirectory: 'D:/project' });
      settle();
      const added = [...keydownListeners()].filter((fn) => !before.has(fn));
      assert.equal(added.length, 1, 'opening the page adds exactly one document keydown listener');
      return added[0];
    };
    /** 把一次 Escape 按键投给详情页的监听。返回它是否消费了这次按键。 */
    const pressEscape = (listener) => {
      let prevented = false;
      listener({ key: 'Escape', preventDefault: () => { prevented = true; } });
      settle();
      return prevented;
    };
    /** 经真实分发器在「主容器里当前那页」的返回按钮上点击。 */
    const clickBack = () => {
      const openTag = /<button type="button" class="feature-detail-close"[^>]*>/.exec(container.html());
      assert.ok(openTag, 'the page has a back button');
      const back = makeEl('button', env);
      for (const [, name, value] of openTag[0].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        if (name !== 'button' && name !== 'class') back.dataset[_dataKey(name)] = value;
      }
      back.parentNode = pageShown();
      c.expose('__backButton', back);
      const dispatched = c.read("window.ClawFW.actions.dispatch({ type: 'click', target: window.__backButton, preventDefault() {} })");
      assert.equal(dispatched, true, 'the click is dispatched to a registered action');
      settle();
    };

    return probe({
      c, detail, sb, container, state, showHome, openTopic, settle, pressEscape, clickBack, keydownListeners,
    });
  });
}

describe('topic detail page on the real workspace render path', () => {
  it('opening a topic replaces the whole workspace home, and later main-view re-renders keep the page', async () => {
    await withWorkspaceHome((h) => {
      h.showHome();
      h.openTopic();

      const html = h.container.html();
      assert.match(html, /^<div class="workspace-surface"><section class="ph-topic-detail-page" aria-labelledby="ph-topic-detail-title"/, 'the main area is the detail page from the first character');
      assert.match(html, /<\/section><\/div>$/, 'and nothing follows it');
      assert.deepEqual(homeLeftovers(html), [], 'banner title, both banner buttons, session tabs and topic board are all gone');
      assert.match(html, /feature-detail-title" id="ph-topic-detail-title" tabindex="-1">会话连续性</, 'the page shows the opened topic');
      assert.equal(count(html, /<button type="button" class="ph-topic-node/g), 2, 'with its conversations graph');

      // 挂载后置逻辑接在真实渲染路径的 rAF 里：焦点落到页标题
      const page = h.sb.document.querySelector('.ph-topic-detail-page');
      assert.equal(h.sb.document.activeElement, page.title, 'focus moves to the page title once the page is mounted');

      // 轮询 / 语言切换都会再走一次主视图渲染：页面必须原样留着
      h.sb.renderCurrentMainView();
      h.settle();
      h.sb.renderCurrentMainView();
      h.settle();
      assert.ok(h.container.html().includes(PAGE_MARKER), 'the detail page survives main-view re-renders');
      assert.deepEqual(homeLeftovers(h.container.html()), [], 'the home does not come back on a re-render');
    });
  });

  it('back and Escape return to the home at the scroll position it was left at', async () => {
    await withWorkspaceHome((h) => {
      h.showHome();
      const baseline = h.keydownListeners().size;
      h.container.scrollTop = 300; // 用户在首页往下滚了一段，然后点开一个主题
      assert.equal(h.container.scrollTop, 300);

      h.openTopic();
      assert.equal(h.container.scrollTop, 0, 'the outer container does not scroll while the page is shown');
      h.clickBack();
      assert.ok(h.container.html().includes('ph-banner-title">智能编码空间'), 'back returns to the home');
      assert.ok(!h.container.html().includes(PAGE_MARKER), 'and the page is gone');
      assert.equal(h.container.scrollTop, 300, 'the home is at the position it was left at');
      assert.equal(h.detail.getOpenPhTopicDetail(), null);
      assert.equal(h.keydownListeners().size, baseline, "back removes the page's own Escape listener");

      const escape = h.openTopic();
      assert.equal(h.pressEscape(escape), true, 'Escape inside the page is consumed by the page');
      assert.ok(h.container.html().includes('ph-banner-title">智能编码空间'), 'Escape returns to the home');
      assert.equal(h.container.scrollTop, 300, 'again at the home position');
      assert.equal(h.keydownListeners().size, baseline);
    });
  });

  it('leaving the home — into a conversation or to another workspace — closes the page; coming back shows the home', async () => {
    await withWorkspaceHome((h) => {
      h.showHome();
      const baseline = h.keydownListeners().size;
      h.container.scrollTop = 300;

      // 进对话：主视图不再是工作空间首页
      h.openTopic();
      h.sb.currentRuntimeAgentId = 'runtime-1';
      h.sb.renderCurrentMainView();
      h.settle();
      assert.equal(h.detail.getOpenPhTopicDetail(), null, 'the page closes when the main view switches to a conversation');
      assert.equal(h.keydownListeners().size, baseline, "no page Escape listener is left behind");

      // 回到首页：看到的是首页本身
      h.sb.currentRuntimeAgentId = null;
      h.sb.renderCurrentMainView();
      h.settle();
      assert.ok(h.container.html().includes('ph-banner-title">智能编码空间'), 'coming back shows the home');
      assert.ok(!h.container.html().includes(PAGE_MARKER), 'not the page that was open before');
      assert.equal(h.container.scrollTop, 300, 'and the home is still where it was left');

      // 切到别的工作空间：详情页跟着关闭
      h.openTopic();
      assert.ok(h.container.html().includes(PAGE_MARKER));
      h.state.agent = OTHER_WORKSPACE;
      h.sb.renderCurrentMainView();
      h.settle();
      assert.equal(h.detail.getOpenPhTopicDetail(), null, 'the page closes when another workspace is shown');
      assert.ok(!h.container.html().includes(PAGE_MARKER), 'the other workspace does not inherit the page');
      assert.equal(h.keydownListeners().size, baseline);

      h.state.agent = makeHomeAgent();
      h.showHome();
    });
  });
});
