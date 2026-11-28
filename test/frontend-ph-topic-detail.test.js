/**
 * Topic 详情页（看板卡片点开）：信息呈现、关系图、选中态、打开对话，
 * 以及「工作空间首页 → 主题详情」二级页的接线。
 *
 * 装载路线：ph-topic-detail / ph-session-list 都是 ESM → withP2EsmCase 真实
 * import；classic 侧真实 loadSource 跑 action-dispatcher（卡片与页内的动作都经
 * 真实 dispatch 链触发，不绕过分发器直接调处理器）。页内交互的元素桩直接取
 * 渲染结果里的开标签：模板改了声明，测试跟着变。
 *
 * app-ui 在这里由一个契约替身代替：renderCurrentMainView 的职责是「有打开的
 * 详情页就把整个工作空间 surface 换成详情页，否则输出首页」。真实 app-ui 上的
 * 同一份契约（归属判定、重渲染保留、离开即关闭、滚动位置）见
 * frontend-ph-topic-surface.test.js。预期值按 topic-graph-layout 的布局规则
 * 手算，不取自运行结果。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules } from './p2-classic-hosts.js';

const DETAIL = 'public/src/modules/ph-topic-detail.js';
const LAYOUT = 'public/src/modules/topic-graph-layout.js';
const LIST = 'public/src/modules/ph-session-list.js';
const TIME = 'public/src/modules/time-format-host.js';

/** 首页替身：横幅 + 会话分页。详情页打开后，这些内容在主视图里必须一个都不剩。 */
const HOME_HTML = '<div class="workspace-surface"><div class="workspace-hero">首页横幅</div>'
  + '<div class="ph-session-tabs" data-tab-group="ph-main"><div class="ph-topic-panel"></div></div></div>';

/**
 * 一个主题簇，形状同 GET /protoclaw/topic_groups 的单个 group。
 * threads 是看板范围（当前目录）内的成员；relations 是关系图口径——全部
 * 成员加成员之间的有向引用。C 在别的目录、D 属于别的工作空间、X 没有任何
 * 引用；A 与 B 互相引用，B 引用 C 三次。
 *
 * 简介、标题、参考文档是 agent / 用户写入的自由文本：夹具里故意带 HTML
 * 尖括号与一条 javascript: 伪链接，详情页必须原样转义展示、不得变成可点的
 * 脚本链接。
 */
const GROUP = {
  id: 'rel-1', title: '会话连续性 <beta>', summary: '第一行简介\n第二行：trim 与 <summary> 的取舍。',
  updatedAt: '2026-11-15T14:32:00Z', memberCount: 2,
  docs: ['docs/adr/0002.md', 'https://example.com/plan', 'javascript:alert(1)'],
  commits: ['55f981a6 标注风格'],
  threads: [
    { threadId: 'wt-a', title: '对话 A', updatedAt: '2026-11-15T14:32:00Z', sessionIds: ['s-a'] },
    { threadId: 'wt-b', title: '对话 B', updatedAt: '2026-11-14T10:00:00Z', sessionIds: ['s-b'] },
  ],
  relations: {
    threads: [
      { threadId: 'wt-a', title: '对话 A', agentId: 'programming-helper', headSessionId: 's-a', generations: 3, updatedAt: '2026-11-15T14:32:00Z', projectId: '', openDirectory: 'D:/project', inScope: true },
      { threadId: 'wt-b', title: '对话 B', agentId: 'programming-helper', headSessionId: 's-b', generations: 1, updatedAt: '2026-11-14T10:00:00Z', projectId: '', openDirectory: 'D:/project', inScope: true },
      { threadId: 'wt-c', title: '其他目录的对话 C', agentId: 'programming-helper', headSessionId: 's-c', generations: 1, updatedAt: '2026-11-13T10:00:00Z', projectId: '', openDirectory: 'D:/elsewhere', inScope: false },
      { threadId: 'wt-d', title: 'coder 里的对话 D', agentId: 'coder', headSessionId: 's-d', generations: 2, updatedAt: '2026-11-12T10:00:00Z', projectId: '', openDirectory: 'D:/project', inScope: false },
      { threadId: 'wt-x', title: '孤立的对话 <X>', agentId: 'programming-helper', headSessionId: 's-x', generations: 1, updatedAt: '2026-11-11T10:00:00Z', projectId: '', openDirectory: 'D:/project', inScope: true },
    ],
    links: [
      { source: 'wt-a', target: 'wt-b', count: 1, lastSeenAt: '2026-11-15T14:32:00Z' },
      { source: 'wt-b', target: 'wt-a', count: 1, lastSeenAt: '2026-11-15T14:32:00Z' },
      { source: 'wt-b', target: 'wt-c', count: 3, lastSeenAt: '2026-11-14T10:00:00Z' },
      { source: 'wt-c', target: 'wt-d', count: 1, lastSeenAt: '2026-11-13T10:00:00Z' },
    ],
  },
};
const SCOPE = { agentId: 'programming-helper', projectId: '', openDirectory: 'D:/project' };

const count = (html, re) => [...html.matchAll(re)].length;

/** 从 marker 所在位置起到闭合标签止的一个元素片段（不依赖元素在整段 HTML 里的先后）。 */
function elementHtml(html, marker, closingTag) {
  const start = html.indexOf(marker);
  assert.ok(start >= 0, 'marker present: ' + marker);
  return html.slice(start, html.indexOf(closingTag, start) + closingTag.length);
}

/**
 * 简单选择器匹配（本文件用到的形态）：标签名、.class、[attr]（存在即可）；
 * 逗号分隔表示任一匹配。
 */
function matchesSelector(el, selector) {
  return selector.split(',').some((raw) => {
    const part = raw.trim();
    if (part.startsWith('[')) return el.hasAttribute(part.slice(1, -1));
    if (part.startsWith('.')) return el.classList.contains(part.slice(1));
    return el.tag === part;
  });
}

/** 子树里按文档顺序匹配选择器的全部元素。 */
function descendantsMatching(root, selector) {
  const found = [];
  const walk = (node) => {
    for (const child of node.children) {
      if (matchesSelector(child, selector)) found.push(child);
      walk(child);
    }
  };
  walk(root);
  return found;
}

/**
 * 记录型元素桩。本文件的断言依赖下面几条浏览器语义，桩照此实现：
 * - innerHTML 赋值 = 替换全部子节点，旧子节点脱离父链；
 * - appendChild / parentNode / contains 是同一条父链；
 * - focus() 改变 document.activeElement（经 env）并记入 focusLog；
 * - querySelector / querySelectorAll 先取测试预置（lists），再在子树里按简单
 *   选择器查找；都找不到时 querySelector 返回按选择器缓存的桩，元素标了
 *   noStubQueries 则返回 null（空容器）。onSetInnerHtml 在 innerHTML 赋值后
 *   调用，测试用它把「浏览器会解析出来的新内容」接到树上。
 * - clientWidth 是布局宽度，桩没有排版所以默认未知；用例经
 *   document.clientWidthBySelector 按选择器给出，querySelector 取桩时带上。
 */
// 当前 document 桩的连接（id 登记表 / 焦点）。测试里手工创建的元素与 document
// 桩创建的元素同属一个文档：任何一个获得焦点都改变 document.activeElement。
let currentEnv = null;

function makeEl(tag = 'div', env = currentEnv) {
  const classes = new Set();
  let id = '';
  let html = '';
  const el = {
    tag, dataset: {}, style: {}, children: [], listeners: {},
    stubs: {}, lists: {}, attributes: {}, parentNode: null,
    removed: false, focused: false, noStubQueries: false, onSetInnerHtml: null,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); },
      contains: (name) => classes.has(name),
    },
    setAttribute(name, value) {
      el.attributes[name] = String(value);
      if (name === 'class') el.className = String(value);
      // data-* 属性与 dataset 是同一份数据的两种读写方式（与浏览器一致）
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
        el.dataset[key] = String(value);
      }
    },
    getAttribute(name) { return name in el.attributes ? el.attributes[name] : null; },
    hasAttribute(name) { return name in el.attributes; },
    addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { el.listeners[type] = (el.listeners[type] || []).filter((entry) => entry !== fn); },
    appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
    contains(node) {
      for (let current = node; current; current = current.parentNode) if (current === el) return true;
      return false;
    },
    remove() { el.removed = true; },
    focus() {
      el.focused = true;
      if (!env) return;
      env.active = el;
      env.focusLog.push(el);
    },
    querySelector(selector) {
      const found = el.lists[selector]?.[0] || descendantsMatching(el, selector)[0];
      if (found) return found;
      if (el.noStubQueries) return null;
      const stub = (el.stubs[selector] ||= makeEl('div', env));
      // 布局宽度：桩没有排版，clientWidth 本来是未知（undefined）。用例经
      // document.clientWidthBySelector 按选择器给出「浏览器量出来」的宽度。
      if (env?.clientWidthBySelector.has(selector)) stub.clientWidth = env.clientWidthBySelector.get(selector);
      return stub;
    },
    querySelectorAll(selector) { return el.lists[selector] || descendantsMatching(el, selector); },
  };
  Object.defineProperty(el, 'innerHTML', {
    enumerable: true,
    get: () => html,
    set(value) {
      html = String(value);
      for (const child of el.children) child.parentNode = null;
      el.children = [];
      if (el.onSetInnerHtml) el.onSetInnerHtml(html);
    },
  });
  // className 与 classList 是同一份 class 列表的两种读写方式（与浏览器一致）
  Object.defineProperty(el, 'className', {
    enumerable: true,
    get: () => [...classes].join(' '),
    set(value) {
      classes.clear();
      String(value).split(/\s+/).filter(Boolean).forEach((name) => classes.add(name));
    },
  });
  Object.defineProperty(el, 'id', {
    enumerable: true,
    get: () => id,
    set(value) { id = value; if (value && env) env.byId.set(value, el); },
  });
  return el;
}

/** 像浏览器派发事件那样：投递给该元素上的全部同类监听器。 */
const fire = (el, type, event) => (el.listeners[type] || []).forEach((fn) => fn(event));

/**
 * document 桩，服务三处查询面：看板面板（`.ph-topic-panel` 返回当前挂载的面板）、
 * 工作空间主视图里的详情页（`.ph-topic-detail-page` 返回主视图当前显示的那一页，
 * 首页显示时为 null）、以及 document 级监听记录与聚焦记录。
 */
function makeDocumentStub(livePanels) {
  const listeners = new Map();
  // active = 当前聚焦元素（元素 focus() 时经 env 写入），与浏览器一致：聚焦元素
  // 被移出文档后 activeElement 回到 null。
  const env = { byId: new Map(), focusLog: [], active: null, clientWidthBySelector: new Map(), livePage: null };
  currentEnv = env;
  const doc = {
    body: makeEl('body', env),
    created: [],
    env,
    // 首页上的看板卡片：详情页返回时按主题号在这里找来源卡片
    cards: [],
    // 按选择器给桩元素的 clientWidth（图区宽度等布局尺寸）；没给的选择器宽度未知
    clientWidthBySelector: env.clientWidthBySelector,
    get activeElement() { return env.active; },
    set activeElement(element) { env.active = element; },
    focusLog: env.focusLog,
    querySelectorAll(selector) {
      if (selector === '.ph-topic-panel') return livePanels.slice();
      if (selector === '.ph-topic-card') return doc.cards.slice();
      if (selector === '.ph-topic-node') return env.livePage?.querySelectorAll('.ph-topic-node') || [];
      return [];
    },
    querySelector(selector) {
      if (selector === '.ph-topic-panel') return livePanels[0] || null;
      if (selector === '.ph-topic-detail-page') return env.livePage;
      if (selector === '#ph-topic-detail-title') return env.livePage?.querySelector(selector) || null;
      return null;
    },
    getElementById(id) {
      if (!env.byId.has(id)) {
        const el = makeEl('div', env);
        el.id = id;
      }
      return env.byId.get(id);
    },
    createElement(tag) { const el = makeEl(tag, env); doc.created.push(el); return el; },
    createTextNode(text) { return { textContent: text }; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) || []).filter((entry) => entry !== fn));
    },
    listenersOf(type) { return listeners.get(type) || []; },
  };
  return doc;
}

/**
 * 浏览器解析详情页 HTML 后得到的节点里，交互用例会碰到的那些：图区（含其
 * 滚动容器与首渲染的图）。
 */
function mountPageStub(document, html) {
  const page = makeEl('section');
  const graphBox = makeEl('div');
  page.stubs['[data-topic-graph]'] = graphBox;
  const scroll = makeEl('div');
  graphBox.stubs['.ph-topic-graph-scroll'] = scroll;
  if (document.clientWidthBySelector.has('.ph-topic-graph-scroll')) {
    scroll.clientWidth = document.clientWidthBySelector.get('.ph-topic-graph-scroll');
  }
  // 捕获到关系图 section 的闭合：scroll / canvas / graph 三个 div 依次闭合后是
  // 对话列表的 section。捕获组 = scroll 起、canvas 闭。
  const graphHtml = html.match(/<div data-topic-graph>([\s\S]*?)<\/div><\/div><\/section>/);
  if (graphHtml) graphBox.innerHTML = graphHtml[1];
  return page;
}

/** 渲染结果里的一个开标签（断言它存在）。 */
function openTagIn(html, pattern, what) {
  const found = pattern.exec(html);
  assert.ok(found, 'open tag present: ' + what);
  return found[0];
}

/**
 * 用渲染结果里的一个开标签造元素桩，属性不手抄：data-action / data-event /
 * data-* 都来自真实模板，经分发器触发的因此是模板声明的动作。parent 给出
 * 父链上的元素（分发器与「焦点是否在页内」的判定都沿父链走）。
 */
function fromOpenTag(openTag, parent = null) {
  const tag = /<([\w-]+)/.exec(openTag)[1];
  const el = makeEl(tag);
  for (const [, name, value] of openTag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
    if (name === tag) continue;
    el.setAttribute(name, value === undefined ? '' : value);
  }
  el.parentNode = parent;
  return el;
}

/** 经真实分发器在 target 上派发一次事件，返回是否分发到了某个动作。 */
function dispatch(c, type, target, event = {}) {
  c.expose('__dispatchTarget', target);
  c.expose('__dispatchEvent', { type, preventDefault() {}, ...event });
  return c.read('window.ClawFW.actions.dispatch({ ...window.__dispatchEvent, target: window.__dispatchTarget })');
}

async function setup({ livePanels = [] } = {}, probe) {
  const requests = [];
  const panels = livePanels.length ? livePanels : [makeEl('div')];
  panels.forEach((panel) => { panel.className = 'ph-topic-panel'; });
  const document = makeDocumentStub(panels);
  return withP2EsmCase({
    classic: (sandbox) => {
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      sandbox.run(`
        renderCurrentMainView = function () {};
        getCurrentAgentRecord = function () { return null; };
        createAgentSnapshotLoaderHost = () => ({ state: {} });
        createRuntimeSwitchHost = () => ({ state: {} });
        createWorkspaceSurfaceHost = () => ({ state: {} });
        createCompactResumeHost = () => ({ state: {}, now: () => Date.now() });
        createAgentCallStatesHost = () => ({ state: {} });
        createSessionViewCommitHost = () => ({ state: {} });
        createP2BootstrapSidebarRenderHost = () => ({ lastAgentListRenderSignature: '' });
        createPollCoordinatorHost = () => ({
          run: async () => {}, fastInterval: () => 1000, setTimeout: () => 0, clearTimeout: () => {},
        });
      `);
    },
    globals: {
      document,
      URLSearchParams,
      fetch(url) {
        return new Promise((resolve) => requests.push({ url: String(url), resolve }));
      },
    },
  }, async (c) => {
    const detail = await c.load(DETAIL);
    const graph = await c.load(LAYOUT);
    const time = await c.load(TIME);
    const list = livePanels.length ? await c.load(LIST) : null;
    // app-ui 契约替身：主视图 = 有打开的详情页就整页是详情页，否则是首页。
    // mainView 充当 #chat-container；surface.renders 记下每次渲染写进去的 HTML。
    const mainView = makeEl('div');
    const surface = { renders: [], currentAgent: null };
    c.sandbox.getCurrentAgentRecord = () => surface.currentAgent;
    c.sandbox.renderCurrentMainView = () => {
      const html = detail.getOpenPhTopicDetail()
        ? '<div class="workspace-surface">' + detail.renderOpenPhTopicDetailPage() + '</div>'
        : HOME_HTML;
      mainView.innerHTML = html;
      surface.renders.push(html);
    };
    mainView.onSetInnerHtml = (html) => {
      document.env.livePage = html.includes('class="ph-topic-detail-page"') ? mountPageStub(document, html) : null;
    };
    return probe({ c, document, requests, detail, graph, time, list, mainView, surface });
  });
}

describe('topic detail page', () => {
  it('renders the topic information in full, as text, inside a workspace page with a return action', async () => {
    await setup({}, ({ detail, time }) => {
      const html = detail.renderTopicDetailHtml(GROUP, { scope: SCOPE, lang: 'zh' });
      // 页面是工作空间主区域的一页，不声明模态对话框或全局遮罩。
      assert.match(html, /^<section class="ph-topic-detail-page" aria-labelledby="ph-topic-detail-title" data-lang="zh">/);
      assert.doesNotMatch(html, /role="dialog"|aria-modal|feature-detail-overlay/);
      assert.match(html, /<\/section>$/, 'the page is one closed section');
      // 自由文本一律转义：标题与简介里的尖括号原样展示
      assert.match(html, /<div class="feature-detail-title" id="ph-topic-detail-title" tabindex="-1">会话连续性 &lt;beta&gt;<\/div>/);
      assert.match(html, /class="feature-detail-close" aria-label="返回主题列表"[^>]*data-action="phTopic\.close"/, 'the back button goes through the dispatcher');
      assert.doesNotMatch(html, /<summary>|<beta>|<X>|<b>/, 'no free text is interpreted as markup');
      // 标题下方的元信息：更新时间、范围外数量与对话总数处于同一行内联基线。
      const date = time.formatWorkspaceDate('2026-11-15T14:32:00Z');
      assert.equal(typeof date, 'string', 'reference: the shared date formatter returns text');
      assert.ok(date.length > 0, 'reference: the shared date formatter renders this timestamp');
      // 对话总数与更新时间、范围外数量归在标题元信息下，而不是独立悬浮在另一列。
      assert.match(html, /<div class="ph-topic-detail-meta">[\s\S]*<span class="feature-detail-subtitle">其中 2 个不在当前范围 · 最近更新 [^<]+<\/span>[\s\S]*<div class="ph-topic-detail-stat">[\s\S]*<strong>5<\/strong><span>个对话<\/span>[\s\S]*<\/div><\/div>/);
      assert.ok(html.includes('<span class="feature-detail-subtitle">其中 2 个不在当前范围 · 最近更新 ' + date + '</span>'),
        'scope and update metadata remain readable beneath the title');
      // 简介全文（不截断），保留换行交给 white-space: pre-wrap
      assert.match(html, /<p class="ph-topic-detail-summary">第一行简介\n第二行：trim 与 &lt;summary&gt; 的取舍。<\/p>/);
      // 参考文档：http(s) 条目是新窗口外链，其余纯文本——javascript: 伪链接也只能是纯文本；相关提交纯文本
      assert.match(html, /<span class="ph-topic-detail-anchor-item">docs\/adr\/0002\.md<\/span>/);
      assert.match(html, /<span class="ph-topic-detail-anchor-item">javascript:alert\(1\)<\/span>/);
      assert.doesNotMatch(html, /href="javascript:/, 'a javascript: entry never becomes a link');
      assert.equal(count(html, /<a class="ph-topic-detail-anchor-item" href="/g), 1, 'only the http(s) entry is a link');
      assert.match(html, /<a class="ph-topic-detail-anchor-item" href="https:\/\/example\.com\/plan" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/plan<\/a>/);
      assert.match(html, /<span class="ph-topic-detail-anchor-item">55f981a6 标注风格<\/span>/);
      // 参考文档与相关提交在概览里靠近简介呈现，二者分组清楚但不重复包卡片。
      const anchors = elementHtml(html, '<div class="ph-topic-detail-anchors">', '</div></section>');
      assert.ok(anchors.includes('参考文档') && anchors.includes('相关提交'), 'both reference groups are visible');
      assert.doesNotMatch(anchors, /class="(?:settings-section|ph-topic-detail-anchors)[^"]*"[^>]*>\s*<section/, 'reference groups are not nested cards');
      assert.ok(html.indexOf('ph-topic-detail-anchor-label">参考文档') < html.indexOf('ph-topic-detail-anchor-label">相关提交'), 'docs come before commits');
      assert.match(html, /<section class="ph-topic-detail-overview ph-topic-detail-card"><div class="ph-topic-detail-overview-main"><div class="ph-topic-detail-section-title">简介<\/div>/);
      // 页面主次顺序符合阅读路径，标题随正文而非独立固定栏；点击节点只有图内高亮，没有文字说明区。
      const order = ['ph-topic-detail-intro"', 'ph-topic-detail-overview ph-topic-detail-card"', 'section-title">对话关系', 'data-topic-graph', 'section-title">对话列表'];
      const positions = order.map((marker) => html.indexOf(marker));
      assert.ok(positions.every((position) => position >= 0), 'title, overview, graph and list are present');
      assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'title, overview card, graph card, then list card');
      assert.doesNotMatch(html, /data-topic-selection|ph-topic-detail-selection|ph-topic-ref|点击对话节点/, 'no relations panel: clicking a node only highlights in the graph');
      assert.equal((html.match(/class="[^"]*ph-topic-detail-card/g) || []).length, 3, 'the overview, graph and conversation list each have one outer card');
      assert.doesNotMatch(html, /<header|ph-topic-detail-page-head|ph-topic-detail-head-inner|<aside class="ph-topic-detail-anchors">/, 'title is ordinary content, with no global-header surface or anchor card');
    });
  });

  it('draws every member as a positioned node and every reference as an arrow; out-of-scope members stay in the graph, dimmed with their origin', async () => {
    await setup({}, ({ detail, time }) => {
      const html = detail.renderTopicDetailHtml(GROUP, { scope: SCOPE, lang: 'zh' });
      // 5 个成员各一个带定位的节点，其中 2 个范围外
      assert.equal(count(html, /<button type="button" class="ph-topic-node( is-outside)?\" style=\"left:[\d.]+px;top:[\d.]+px;width:\d+px;height:\d+px\" data-node-id=\"/g), 5, 'one positioned node per member');
      assert.equal(count(html, /class="ph-topic-node is-outside" /g), 2, 'out-of-scope members are drawn and dimmed');
      // 范围外的原因写在节点上：别的目录给目录名，同目录的别的工作空间给工作空间名
      const graphHtml = html.slice(html.indexOf('ph-topic-graph-scroll'), html.indexOf('section-title">对话列表'));
      const nodeC = elementHtml(graphHtml, 'data-node-id="wt-c"', '</button>');
      assert.match(nodeC, /<span class="feature-cap-badge" title="D:\/elsewhere · agentId: programming-helper">elsewhere<\/span>/);
      const nodeD = elementHtml(graphHtml, 'data-node-id="wt-d"', '</button>');
      assert.match(nodeD, /<span class="feature-cap-badge" title="D:\/project · agentId: coder">coder<\/span>/);
      const nodeA = elementHtml(graphHtml, 'data-node-id="wt-a"', '</button>');
      assert.doesNotMatch(nodeA, /is-outside|feature-cap-badge/, 'an in-scope member carries no origin badge');
      // 节点上的日期是会话列表同款的紧凑写法，不是精确到秒的时间：节点宽度固定，
      // 英文界面下「N generations」加完整时间会压到节点边框上。文案格式归
      // time-format，这里取它的真实输出作为参照；完整时间在节点的悬停提示里
      const fullDate = time.formatWorkspaceDate('2026-11-15T14:32:00Z');
      const compactDate = time.formatRelativeTime('2026-11-15T14:32:00Z');
      assert.ok(compactDate.length > 0 && compactDate !== fullDate, 'reference: the compact date is other than the full timestamp');
      // 使用者看到的两样东西：节点信息行的文字，和节点的悬停提示
      const nodeText = (nodeHtml) => nodeHtml.slice(nodeHtml.indexOf('ph-topic-node-meta'))
        .replace(/^[^>]*>/, '') // 片段从类名处起算：先去掉开标签的剩余部分
        .replace(/<[^>]*>/g, '');
      const nodeTooltip = (nodeHtml) => nodeHtml.match(/ title="([^"]*)"/)[1];
      assert.equal(nodeText(nodeA), '3 代' + compactDate, 'node meta: generation count, then the compact date');
      assert.equal(nodeTooltip(nodeA), '对话 A · ' + fullDate, 'node tooltip: title, then the full timestamp');
      assert.match(nodeA, /<span>3 代<\/span>/, 'generation count shows for renewed threads');
      // 对话标题是自由文本：节点上原样转义
      const nodeX = elementHtml(graphHtml, 'data-node-id="wt-x"', '</button>');
      assert.equal(nodeTooltip(nodeX), '孤立的对话 &lt;X&gt; · ' + time.formatWorkspaceDate('2026-11-11T10:00:00Z'), 'node tooltip escapes the free-text title');
      // 4 条引用各一条连线；A↔B 互引的回指边（B→A，指向左列）是虚线
      assert.equal(count(html, /<path class="ph-topic-edge( is-backward)?\" /g), 4, 'one edge per reference');
      assert.equal(count(html, /class="ph-topic-edge is-backward" data-source="wt-b" data-target="wt-a"/g), 1, 'the return edge of a mutual reference is dashed');
      assert.equal(count(html, /ph-topic-edge is-backward/g), 1, 'only the return edge is dashed');
      // 连线悬停说明：谁引用谁、几次（次数只进悬停说明，图面上不计数）
      assert.match(html, /<title>对话 B 引用 其他目录的对话 C · 3 次 · /);
      assert.doesNotMatch(html, /ph-topic-edge-label|×3/, 'repeated references draw as one line: no on-canvas count');
      // 连线层与画布同一尺寸（不缩放）；箭头标记两套（常规 / 选中）
      const svg = html.match(/<svg class="ph-topic-graph-edges" width="(\d+)" height="(\d+)" aria-hidden="true"><defs>/);
      assert.ok(svg, 'edge layer svg is present');
      assert.ok(html.includes('<div class="ph-topic-graph-canvas" style="width:' + svg[1] + 'px;height:' + svg[2] + 'px">'), 'canvas and edge layer share the layout size');
      assert.match(html, /<marker id="ph-topic-graph-arrow" /);
      assert.match(html, /<marker id="ph-topic-graph-arrow-active" /);
      // 图里与图例里的 SVG 都不含文字：带文字的图不能用等比缩放的 SVG 承载
      assert.doesNotMatch(html, /<text[\s>]/, 'no text inside any SVG');
      // 图例解释箭头 / 虚线 / 变暗（不再有计数项）
      for (const legend of ['箭头：左边的对话引用了右边的对话', '虚线：互相引用时回指的那一条', '变暗：不在当前目录 / 项目范围内']) {
        assert.ok(html.includes(legend), 'legend explains: ' + legend);
      }
      assert.doesNotMatch(html, /引用次数/, 'the legend no longer explains a count: there is none on the canvas');
    });
  });

  it('keeps the edge layer pure SVG: every edge path inside it, no HTML leftover next to the nodes', async () => {
    await setup({}, ({ detail, graph }) => {
      const model = graph.buildTopicGraphModel(GROUP);
      const html = detail.renderTopicGraphHtml(model, graph.layoutTopicGraph(model), { scope: SCOPE, lang: 'zh' });
      const svgStart = html.indexOf('<svg class="ph-topic-graph-edges"');
      const open = html.indexOf('>', svgStart) + 1;
      const close = html.indexOf('</svg>');
      assert.ok(svgStart >= 0 && open > svgStart && close > open, 'the edge layer is one svg element');
      // 连线层里除了 SVG 元素（defs / marker / path / title）不能有任何标签：HTML 元素
      // 一旦写进 <svg>，HTML 解析器会在那里结束整个 <svg>，后面的连线全都不显示。
      // 字符串断言看不出这一点（只有真实解析才暴露），所以这里直接约束标签的种类。
      const leftover = html.slice(open, close).replace(/<\/?(?:defs|marker|path|title)\b[^>]*>/g, '');
      assert.doesNotMatch(leftover, /<[^>]*>/, 'only svg elements inside the edge layer');
      // 4 条边全在连线层里、连线层外没有边。
      assert.equal(count(html.slice(open, close), /<path class="ph-topic-edge/g), 4, 'every edge path is inside the svg');
      assert.equal(count(html.slice(0, svgStart) + html.slice(close), /<path class="ph-topic-edge/g), 0, 'no edge path outside the svg');
    });
  });

  it('renders the selection state on first paint: selected node, dimmed rest, active edges, matching row', async () => {
    await setup({}, ({ detail, graph }) => {
      // 重渲染（语言切换 / 轮询）时选中态要原样回来：渲染函数接收选中节点
      const selectedId = 'wt-b';
      const html = detail.renderTopicDetailHtml(GROUP, { scope: SCOPE, lang: 'zh', selectedId });
      assert.equal(count(html, /class="ph-topic-node[^"]* is-selected" /g), 1, 'the selected node is marked');
      // 与 B 没有引用关系的只剩 D 和 X（D 同时带范围外的 is-outside）
      assert.equal(count(html, /class="ph-topic-node[^"]* is-dimmed" /g), 2, 'nodes without a relation to the selection are dimmed (D, X)');
      // A 与 B 互相引用：相邻，不变暗
      const nodeA = elementHtml(html, 'data-node-id="wt-a"', '</button>');
      assert.doesNotMatch(nodeA, /is-dimmed/, 'a conversation related to the selection stays readable');
      assert.match(elementHtml(html, 'data-node-id="wt-b"', '</button>'), /aria-pressed="true"/);
      // 触及 B 的边三条：A→B、B→A（回指边，另带 is-backward）、B→C。只数连线本身
      assert.equal(count(html, /<path class="ph-topic-edge[^"]* is-active" data-source=/g), 3, 'every edge touching the selection is highlighted (A→B, B→A, B→C)');
      assert.equal(count(html, /<path class="ph-topic-edge[^"]* is-dimmed" data-source=/g), 1, 'the unrelated edge (C→D) is dimmed');
      assert.match(html, /class="ph-topic-detail-row is-selected" data-node-id="wt-b" /, 'the matching list row is selected too');
      // 未选中时什么都不标
      const plain = detail.renderTopicDetailHtml(GROUP, { scope: SCOPE, lang: 'zh' });
      assert.doesNotMatch(plain, /is-selected|is-dimmed| is-active"/);
      // 未知节点号：按未选中处理
      assert.doesNotMatch(detail.renderTopicDetailHtml(GROUP, { scope: SCOPE, lang: 'zh', selectedId: 'wt-missing' }), /is-selected|is-dimmed/);
    });
  });

  describe('graph width at open', () => {
    // GROUP 是 4 列（见上面的节点用例）；默认画布宽 = 4 × 220 + 3 × 72 + 2 × 16 = 1128，
    // 收到底（节点 160、列间距 32）也要 4 × 160 + 3 × 32 + 2 × 16 = 768
    const DEFAULT_CANVAS = 1128;
    const FLOOR_CANVAS = 768;

    /** 打开详情并挂载，返回用户看到的那张图：挂载时量到图区宽度，图按放得下的度量重画。 */
    function openAndShowGraph(document, detail, areaWidth) {
      if (areaWidth !== undefined) document.clientWidthBySelector.set('.ph-topic-graph-scroll', areaWidth);
      detail.openPhTopicDetail(GROUP, SCOPE);
      detail.mountPhTopicDetailPage();
      return document.querySelector('.ph-topic-detail-page').stubs['[data-topic-graph]'].innerHTML;
    }
    function graphShape(html) {
      const canvas = html.match(/<div class="ph-topic-graph-canvas" style="width:(\d+)px;height:\d+px">/);
      assert.ok(canvas, 'the graph has a sized canvas');
      return {
        canvasWidth: Number(canvas[1]),
        nodeTops: [...html.matchAll(/style="left:[\d.]+px;top:([\d.]+)px;/g)].map((match) => Number(match[1])),
        nodeWidths: [...new Set([...html.matchAll(/class="ph-topic-node[^\"]*" style=\"left:[\d.]+px;top:[\d.]+px;width:(\d+)px;height:\d+px\"/g)].map((match) => Number(match[1])))],
        nodes: count(html, /class="ph-topic-node(?: |")/g),
        edges: count(html, /<path class="ph-topic-edge/g),
      };
    }

    it('redraws the whole graph to fit when the default canvas would be cut off by the graph area', async () => {
      await setup({}, ({ document, detail }) => {
        const html = openAndShowGraph(document, detail, 800);
        assert.doesNotMatch(html, /style="[^\"]*(?:transform|zoom)/, 'nothing is scaled to make the graph fit — text keeps its size');
        const shape = graphShape(html);
        assert.equal(shape.nodes, 5, 'every conversation is still a node');
        assert.equal(shape.edges, 4, 'every reference is still an edge');
        assert.ok(shape.canvasWidth <= 800, 'canvas width ' + shape.canvasWidth + ' fits the 800px graph area');
        assert.ok(shape.canvasWidth < DEFAULT_CANVAS, 'the canvas is narrower than the default layout');
        // 800 介于 768 与「按舒适间距收节点」的下限之间：节点收到下限 160
        assert.deepEqual(shape.nodeWidths, [160], 'nodes are narrowed to their floor');
      });
    });

    it('keeps the default layout when it already fits the graph area', async () => {
      await setup({}, ({ document, detail }) => {
        const shape = graphShape(openAndShowGraph(document, detail, 2000));
        assert.equal(shape.canvasWidth, DEFAULT_CANVAS);
        assert.deepEqual(shape.nodeWidths, [220]);
      });
    });

    it('keeps the floor metrics, laid out horizontally and scrolled, when even the narrowest layout does not fit', async () => {
      await setup({}, ({ document, detail }) => {
        // 4 列收到底也要 768；767 放不下。列不换行成竖向堆叠（换行会打断
        // 「左边引用右边」的阅读方向，且实测乱线）：保持下限度量（节点 160、
        // 列间距 32），整图横向展开，超出部分由图区的横向滚动承载。
        const shape = graphShape(openAndShowGraph(document, detail, FLOOR_CANVAS - 1));
        assert.equal(shape.canvasWidth, FLOOR_CANVAS, 'the canvas keeps the floor layout — the graph area scrolls horizontally');
        assert.deepEqual(shape.nodeWidths, [160], 'nodes stay at the floor width: no further shrinking, no wrapping');
        assert.equal(shape.nodes, 5, 'every conversation is still a node');
        assert.equal(shape.edges, 4, 'every reference is still an edge');
        // 列仍从左到右单调排开（单带横向展开的形状证据）：纵向跨度只有列内
        // 垂直居中的差异——最多是「一列叠两个节点」的高度（52+20），换行堆
        // 叠会是它的数倍。
        assert.ok(Math.max(...shape.nodeTops) - Math.min(...shape.nodeTops) <= 52 + 20, 'nodes stay in one horizontal band of rows');
      });
    });

    it('keeps the default layout when the graph area width cannot be measured', async () => {
      await setup({}, ({ document, detail }) => {
        const shape = graphShape(openAndShowGraph(document, detail));
        assert.equal(shape.canvasWidth, DEFAULT_CANVAS);
        assert.deepEqual(shape.nodeWidths, [220]);
      });
    });

    it('the first mount moves focus to the page title and plays the entering animation; later mounts do not steal focus back', async () => {
      await setup({}, ({ document, detail }) => {
        detail.mountPhTopicDetailPage(); // 首页显示时挂载是空操作
        assert.equal(document.activeElement, null);
        detail.openPhTopicDetail(GROUP, SCOPE);
        assert.equal(document.activeElement, null, 'opening alone does not move focus — that is the mount step');
        detail.mountPhTopicDetailPage();
        const page = document.querySelector('.ph-topic-detail-page');
        assert.equal(document.activeElement, page.querySelector('#ph-topic-detail-title'), 'focus lands on the page title');
        assert.equal(page.classList.contains('is-entering'), true, 'the page animates in');
        // 重渲染（语言切换 / 轮询）后再挂载：焦点已经在页里的别处，不抢回页标题
        const node = makeEl('button');
        node.focus();
        detail.mountPhTopicDetailPage();
        assert.equal(document.activeElement, node, 'a later mount leaves focus where it is');
      });
    });
  });

  it('lists every conversation with open buttons; members of another workspace have no open button', async () => {
    await setup({}, ({ detail }) => {
      const html = detail.renderTopicDetailHtml(GROUP, { scope: SCOPE, lang: 'zh' });
      const listHtml = html.slice(html.indexOf('ph-topic-detail-list'));
      assert.equal(count(listHtml, /<div class="ph-topic-detail-row( is-outside)?\" data-node-id=\"/g), 5, 'one row per member');
      assert.equal(count(listHtml, /data-open-session="s-[abcx]"/g), 4, 'in-scope conversations can be opened');
      assert.doesNotMatch(listHtml, /data-open-session="s-d"/, 'a thread of another workspace is shown but not openable');
      assert.equal(count(listHtml, /class="ph-topic-detail-row is-outside" /g), 2, 'out-of-scope members are marked in the list too');
      const rowD = elementHtml(listHtml, 'data-node-id="wt-d"', '</div>');
      assert.match(rowD, /ph-topic-detail-row-title" title="coder 里的对话 D">coder 里的对话 D<\/span>/);
      assert.match(rowD, /<span class="feature-cap-badge" title="D:\/project · agentId: coder">coder<\/span>/, 'row shows why the member is out of scope');
      const rowA = elementHtml(listHtml, 'data-node-id="wt-a"', '</div>');
      assert.match(rowA, /data-open-session="s-a">打开<\/button><\/div>$/);
      assert.match(rowA, /<span class="ph-topic-thread-time">/, 'the row carries the full update time');
      const rowX = elementHtml(listHtml, 'data-node-id="wt-x"', '</div>');
      assert.match(rowX, /ph-topic-detail-row-title" title="孤立的对话 &lt;X&gt;">孤立的对话 &lt;X&gt;<\/span>/);
    });
  });

  it('without relations (server not updated yet) says the graph is unavailable instead of drawing an empty one', async () => {
    await setup({}, ({ detail }) => {
      const html = detail.renderTopicDetailHtml({
        id: 'g-old', title: '旧服务端', threads: [{ threadId: 'wt-a', title: '对话 A', updatedAt: '2026-11-15T14:32:00Z', sessionIds: ['s-a'] }],
      }, { scope: SCOPE, lang: 'zh' });
      assert.match(html, /ph-topic-status">对话关系数据尚未就绪，请重启 Claw 服务后重试。<\/div>/);
      assert.doesNotMatch(html, /ph-topic-graph-canvas|ph-topic-node|ph-topic-detail-selection/, 'no empty graph and no pick hint');
      // 对话总数回落到看板成员；没有范围外成员与更新时间时不输出副标题
      assert.match(html, /<div class="ph-topic-detail-meta">[\s\S]*<div class="ph-topic-detail-stat">[\s\S]*<strong>1<\/strong><span>个对话<\/span>/);
      assert.doesNotMatch(html, /feature-detail-subtitle/, 'no subtitle when there is nothing to say');
      // 缺标题 / 缺简介的主题用占位；空数据不抛错
      const empty = detail.renderTopicDetailHtml({ id: 'g-empty' }, { scope: SCOPE, lang: 'zh' });
      assert.match(empty, /feature-detail-title" id="ph-topic-detail-title" tabindex="-1">未命名主题<\/div>/);
      assert.match(empty, /ph-topic-detail-summary-empty">暂无简介<\/p>/);
      assert.doesNotMatch(empty, /ph-topic-detail-stat|ph-topic-detail-anchors|ph-topic-detail-list/, 'no count, no reference groups and no list for an empty topic');
    });
  });

  it('renders English when the UI language is English', async () => {
    await setup({}, ({ detail, graph }) => {
      const html = detail.renderTopicDetailHtml(GROUP, { scope: SCOPE, lang: 'en' });
      assert.match(html, /data-lang="en"/);
      assert.match(html, /<div class="ph-topic-detail-meta">[\s\S]*<div class="ph-topic-detail-stat">[\s\S]*<strong>5<\/strong><span>conversations<\/span>/);
      assert.match(html, /<span class="feature-detail-subtitle">2 outside the current scope · Last updated /);
      assert.match(html, /aria-label="Back to topics"/);
      // 固定文案：区段标题与图例（选中态不再有文字说明区）
      for (const label of ['Summary', 'Docs', 'Commits', 'Conversation graph', 'Conversations',
        'Arrow: the conversation on the left references the one on the right']) {
        assert.ok(html.includes(label), 'english label: ' + label);
      }
      assert.doesNotMatch(html, /对话关系|参考文档|相关提交|对话列表|点击对话节点|最近更新|个对话|返回主题列表/, 'no Chinese labels left');
      // 连线悬停说明跟随界面语言：谁引用谁、几次（夹具里的节点标题本身是中文）
      assert.match(html, /<title>对话 B references 其他目录的对话 C · 3 time\(s\) · /);
      // 单复数：单位跟数字走
      assert.match(detail.renderTopicDetailHtml({ id: 'g-one', threads: [{ threadId: 'wt-a' }] }, { scope: SCOPE, lang: 'en' }), /<strong>1<\/strong><span>conversation<\/span>/);
    });
  });
});

describe('topic detail as the workspace sub-page', () => {
  /** 当前显示的那一页的 HTML，以及从一段 HTML 里取元素桩的取法。 */
  function pageParts(surface) {
    const html = surface.renders.at(-1);
    const tagIn = (source, pattern, what) => fromOpenTag(openTagIn(source, pattern, what));
    const tag = (pattern, what) => tagIn(html, pattern, what);
    return {
      html,
      node: (id) => tag(new RegExp('<button type="button" class="ph-topic-node[^"]*"[^>]*data-node-id="' + id + '"[^>]*>'), 'node ' + id),
      row: (id) => tag(new RegExp('<div class="ph-topic-detail-row[^"]*" data-node-id="' + id + '"[^>]*>'), 'row ' + id),
      edge: (source, target) => tag(new RegExp('<path class="ph-topic-edge[^"]*" data-source="' + source + '" data-target="' + target + '"[^>]*>'), 'edge ' + source + '→' + target),
    };
  }

  it('opening replaces the whole workspace surface with the detail page; the back button returns to the home and to the source card', async () => {
    await setup({}, ({ detail, document, c, mainView, surface }) => {
      c.sandbox.renderCurrentMainView();
      assert.equal(mainView.innerHTML, HOME_HTML);
      const baseline = document.listenersOf('keydown').length;

      detail.openPhTopicDetail(GROUP, SCOPE);
      // 主视图整个是详情页：从 surface 开头到结尾只有这一页。首页的横幅、项目栏、
      // 会话分页、看板卡片一个都不在里面。
      const html = surface.renders.at(-1);
      assert.match(html, /^<div class="workspace-surface"><section class="ph-topic-detail-page" aria-labelledby="ph-topic-detail-title"/);
      assert.match(html, /<\/section><\/div>$/);
      assert.match(html, /feature-detail-title" id="ph-topic-detail-title" tabindex="-1">会话连续性 &lt;beta&gt;</);
      assert.equal(count(html, /<button type="button" class="ph-topic-node/g), 5, 'the page carries the clicked topic with its graph');
      assert.doesNotMatch(html, /workspace-hero|ph-session-tabs|ph-topic-panel|ph-topic-card/, 'none of the home — banner, project bar, session tabs — is left');
      assert.equal(surface.renders.length, 2, 'opening renders the main view exactly once');
      assert.equal(document.body.children.length, 0, 'opening adds no global overlay or host');
      assert.equal(document.listenersOf('keydown').length, baseline + 1, 'Escape is listened to while the page is open');
      assert.equal(detail.getOpenPhTopicDetail()?.group, GROUP);

      // 返回：首页回来，焦点回到来源卡片（按主题号在重建后的卡片里找）
      const otherCard = makeEl('article');
      otherCard.dataset.topicId = 'rel-other';
      const sourceCard = makeEl('article');
      sourceCard.dataset.topicId = 'rel-1';
      document.cards = [otherCard, sourceCard];
      const page = document.querySelector('.ph-topic-detail-page');
      const back = fromOpenTag(openTagIn(html, /<button type="button" class="feature-detail-close"[^>]*>/, 'back button'), page);
      assert.equal(dispatch(c, 'click', back), true);
      assert.equal(mainView.innerHTML, HOME_HTML, 'the home is back');
      assert.equal(detail.getOpenPhTopicDetail(), null);
      assert.equal(document.querySelector('.ph-topic-detail-page'), null, 'the page is no longer the displayed one');
      assert.equal(document.listenersOf('keydown').length, baseline, 'back removes the Escape listener');
      assert.equal(document.activeElement, sourceCard, 'focus returns to the card the page was opened from');

      // Escape：焦点在页外的控件上（左侧导航、右侧功能栏）时不归页面；在页内、或
      // 没有落点时返回首页
      detail.openPhTopicDetail(GROUP, SCOPE);
      const reopened = document.querySelector('.ph-topic-detail-page');
      const escape = (prevented) => document.listenersOf('keydown').at(-1)({ key: 'Escape', preventDefault: () => { prevented.count += 1; } });
      const prevented = { count: 0 };
      document.activeElement = makeEl('input');
      escape(prevented);
      assert.equal(detail.getOpenPhTopicDetail()?.group, GROUP, 'Escape in a control outside the page is left to that control');
      assert.equal(prevented.count, 0, 'the page does not consume it');
      document.activeElement = reopened;
      escape(prevented);
      assert.equal(detail.getOpenPhTopicDetail(), null, 'Escape with focus in the page returns to the home');
      assert.equal(mainView.innerHTML, HOME_HTML);
      assert.equal(prevented.count, 1);
      detail.openPhTopicDetail(GROUP, SCOPE);
      document.activeElement = null;
      escape(prevented);
      assert.equal(detail.getOpenPhTopicDetail(), null, 'Escape with no focused element returns too');
      assert.equal(document.listenersOf('keydown').length, baseline);
    });
  });

  it('the page belongs to the workspace whose home it was opened on, not to the board scope', async () => {
    await setup({}, ({ detail, surface }) => {
      // 远程目录视图：看板面板的 agentId 是会话的所有者（远程空间），页面却开在
      // 本地工作空间的首页上——归属必须跟着后者。
      surface.currentAgent = { id: 'programming-helper' };
      detail.openPhTopicDetail(GROUP, { ...SCOPE, agentId: 'remote:box:programming-helper' });
      assert.equal(detail.isPhTopicDetailOpenFor({ id: 'programming-helper' }), true);
      assert.equal(detail.isPhTopicDetailOpenFor({ id: 'remote:box:programming-helper' }), false, 'the board scope is not the owner');
      assert.equal(detail.isPhTopicDetailOpenFor(null), false);
      assert.match(detail.renderOpenPhTopicDetailPage(), /^<section class="ph-topic-detail-page"/);

      // 只清状态不动主视图：主视图本来就要切去别处（进对话、切空间）时用
      detail.closePhTopicDetail({ rerender: false });
      assert.equal(detail.isPhTopicDetailOpenFor({ id: 'programming-helper' }), false);
      assert.equal(detail.renderOpenPhTopicDetailPage(), '', 'nothing to render once closed');
      assert.equal(surface.renders.length, 1, 'closing without rerender leaves the main view alone');

      // 没有打开的页面时，关闭与挂载都是空操作
      detail.closePhTopicDetail();
      detail.mountPhTopicDetailPage();
      assert.equal(surface.renders.length, 1);
    });
  });

  it('clicking a node highlights it and its neighbours and dims the rest; clicking again clears', async () => {
    await setup({}, ({ detail, document, c, surface }) => {
      detail.openPhTopicDetail(GROUP, SCOPE);
      const page = document.querySelector('.ph-topic-detail-page');
      const parts = pageParts(surface);
      // B 是被选中的；A 与 B 互相引用（相邻）；X 与谁都没有引用关系
      const nodeA = parts.node('wt-a');
      const nodeB = parts.node('wt-b');
      const nodeX = parts.node('wt-x');
      const rowB = parts.row('wt-b');
      const edgeAB = parts.edge('wt-a', 'wt-b');
      const edgeCD = parts.edge('wt-c', 'wt-d');
      for (const el of [nodeA, nodeB, nodeX, rowB]) el.parentNode = page;
      page.lists['.ph-topic-node, .ph-topic-detail-row'] = [nodeA, nodeB, nodeX, rowB];
      page.lists['.ph-topic-node'] = [nodeA, nodeB, nodeX];
      page.lists['[data-source]'] = [edgeAB, edgeCD];

      assert.equal(dispatch(c, 'click', nodeB), true);
      assert.equal(nodeB.classList.contains('is-selected'), true);
      assert.equal(nodeB.getAttribute('aria-pressed'), 'true');
      assert.equal(nodeA.classList.contains('is-selected'), false);
      assert.equal(nodeA.classList.contains('is-dimmed'), false, 'a conversation related to the selection stays readable');
      assert.equal(nodeA.getAttribute('aria-pressed'), 'false');
      assert.equal(nodeX.classList.contains('is-dimmed'), true, 'a node without a relation to the selection is dimmed');
      assert.equal(rowB.classList.contains('is-selected'), true, 'the matching list row is selected too');
      assert.equal(edgeAB.classList.contains('is-active'), true, 'edges touching the selection are highlighted');
      assert.equal(edgeCD.classList.contains('is-dimmed'), true, 'unrelated edges are dimmed');
      assert.equal(surface.renders.length, 1, 'selecting updates the page in place — no main view re-render');

      // 点列表行：选中（不是切换）——已选中的行再点仍是选中
      assert.equal(dispatch(c, 'click', rowB), true);
      assert.equal(nodeB.classList.contains('is-selected'), true);

      // 再点同一节点：取消选中，全部恢复
      assert.equal(dispatch(c, 'click', nodeB), true);
      assert.equal(nodeB.classList.contains('is-selected'), false);
      assert.equal(nodeB.getAttribute('aria-pressed'), 'false');
      assert.equal(rowB.classList.contains('is-selected'), false);
      assert.equal(nodeX.classList.contains('is-dimmed'), false);
      assert.equal(edgeAB.classList.contains('is-active'), false);
      assert.equal(edgeCD.classList.contains('is-dimmed'), false);

      // 点在图以外的页内内容上（简介）：没有动作，保持选中
      const nodeC = parts.node('wt-c');
      nodeC.parentNode = page;
      page.lists['.ph-topic-node, .ph-topic-detail-row'] = [nodeC];
      page.lists['.ph-topic-node'] = [nodeC];
      page.lists['[data-source]'] = [edgeCD];
      assert.equal(dispatch(c, 'click', nodeC), true);
      assert.equal(nodeC.classList.contains('is-selected'), true);
      const summary = fromOpenTag(openTagIn(parts.html, /<p class="ph-topic-detail-summary">/, 'summary'), page);
      assert.equal(dispatch(c, 'click', summary), false, 'content outside the graph declares no action');
      assert.equal(nodeC.classList.contains('is-selected'), true, 'clicking content outside the graph keeps the selection');

      // 点关系图区域的空白处（滚动容器的留白）：取消选中
      const graphArea = fromOpenTag(openTagIn(parts.html, /<div class="ph-topic-graph-scroll"[^>]*>/, 'graph area'), page.stubs['[data-topic-graph]']);
      assert.equal(dispatch(c, 'click', graphArea), true);
      assert.equal(nodeC.classList.contains('is-selected'), false, 'clicking the blank graph area clears the selection');
      assert.equal(edgeCD.classList.contains('is-active'), false);
    });
  });

  it('opening a conversation returns to the home first and uses the shared workspace action', async () => {
    await setup({}, ({ detail, document, c, surface, mainView }) => {
      const baseline = document.listenersOf('keydown').length;
      const opened = [];
      c.sandbox.runWorkspaceAction = (payload) => { opened.push(payload); };
      detail.openPhTopicDetail(GROUP, SCOPE);
      const { html } = pageParts(surface);
      const openButton = fromOpenTag(openTagIn(html, /<button type="button" class="workspace-action secondary ph-topic-open"[^>]*data-open-session="s-b">/, 'open button'));
      assert.equal(dispatch(c, 'click', openButton), true);
      assert.equal(mainView.innerHTML, HOME_HTML, 'the home is restored before the conversation opens');
      assert.deepEqual(opened, [JSON.stringify({ type: 'open_session', sessionId: 's-b' })], 'same entry point as the board card open button');
      assert.equal(detail.getOpenPhTopicDetail(), null);
      assert.equal(document.listenersOf('keydown').length, baseline, 'closing on navigate leaves no listener behind');
    });
  });
});

describe('topic board card → detail page wiring', () => {
  function makeTopicPanel() {
    const panel = makeEl('div');
    panel.classList.add('ph-topic-panel');
    Object.assign(panel.dataset, { topicAgentId: 'programming-helper', topicProjectId: '', topicDirectory: 'D:/project' });
    return panel;
  }

  /**
   * 模拟 Element.closest：沿父链找第一个匹配选择器的元素（简单选择器语法见
   * matchesSelector）。处理器与分发器写的选择器因此真实参与判定，而不是被
   * 假函数替答。
   */
  const installClosest = (start) => {
    start.closest = (selector) => {
      for (let node = start; node; node = node.parentNode || null) {
        if (matchesSelector(node, selector)) return node;
      }
      return null;
    };
    return start;
  };

  async function loadBoard(probe) {
    const panel = makeTopicPanel();
    return setup({ livePanels: [panel] }, async (ctx) => {
      const { list, requests, c } = ctx;
      const pending = list.ensurePhTopicGroups(panel);
      await new Promise(setImmediate);
      requests[0].resolve({ ok: true, status: 200, json: async () => ({ partial: false, groups: [GROUP] }) });
      await pending;
      // 卡片内「打开」按钮的动作（sessions.workspaceAction）由 session-list-render
      // 注册，经 window.runWorkspaceAction 执行；记下它收到的调用。
      const innerCalls = [];
      c.sandbox.runWorkspaceAction = (payload) => { innerCalls.push(payload); };
      return probe({ ...ctx, panel, innerCalls });
    });
  }

  /**
   * 真实分发器要读的卡片节点。属性不手抄：直接取渲染结果里第一张卡片的开
   * 标签（data-action / data-event / data-key-activate / tabindex /
   * data-topic-id），父链上是面板——模板改了声明，这里跟着变，键盘与点击
   * 行为因此是对真实模板的检验。
   */
  function makeCard(panel) {
    const tag = /<article class="ph-topic-card"[^>]*>/.exec(panel.innerHTML);
    assert.ok(tag, 'a topic card is rendered into the panel');
    const card = makeEl('article');
    for (const [, name, value] of tag[0].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      if (name === 'article' || name === 'class') continue;
      card.setAttribute(name, value === undefined ? '' : value);
    }
    card.parentNode = panel;
    return installClosest(card);
  }

  /** 卡片内部的一个元素（给定标签名），父链给定，closest 按真实语义解析。 */
  function makeInner(tag, parent) {
    const el = makeEl(tag);
    el.parentNode = parent;
    return installClosest(el);
  }

  const OPEN_PAYLOAD = '{"type":"open_session","sessionId":"s-b"}';
  const makeOpenButton = (card) => {
    const button = makeInner('button', card);
    button.setAttribute('data-action', 'sessions.workspaceAction');
    button.dataset.workspaceAction = OPEN_PAYLOAD;
    return button;
  };

  /** 主视图被换成详情页的次数（首页渲染不计）。 */
  const pageOpens = (surface) => surface.renders.filter((html) => html.includes('class="ph-topic-detail-page"')).length;

  it('the card declares the open-detail action and is keyboard reachable', async () => {
    await loadBoard(({ panel, c }) => {
      assert.match(panel.innerHTML, /<article class="ph-topic-card" draggable="true" data-topic-id="rel-1" tabindex="0" data-action="phSessions\.openTopic" data-event="click keydown" data-key-activate>/);
      assert.equal(c.read("window.ClawFW.actions.has('phSessions.openTopic')"), true, 'the declared action is registered');
      for (const action of ['phTopic.close', 'phTopic.toggleNode', 'phTopic.selectRow', 'phTopic.clearSelection', 'phTopic.openConversation']) {
        assert.equal(c.read(`window.ClawFW.actions.has('${action}')`), true, 'page action registered: ' + action);
      }
    });
  });

  it('clicking the card body opens that topic\'s detail as the whole workspace surface, with its relations graph', async () => {
    await loadBoard(({ c, panel, surface }) => {
      c.expose('fakeCard', makeCard(panel));
      c.read("window.ClawFW.actions.dispatch({ type: 'click', target: window.fakeCard, preventDefault() {} })");
      const html = surface.renders.at(-1);
      assert.match(html, /^<div class="workspace-surface"><section class="ph-topic-detail-page"/, 'the detail takes the place of the whole workspace surface');
      assert.match(html, /feature-detail-title" id="ph-topic-detail-title" tabindex="-1">会话连续性 &lt;beta&gt;</);
      assert.equal(count(html, /<button type="button" class="ph-topic-node/g), 5, 'the graph is built from the clicked topic');
      assert.doesNotMatch(html, /ph-topic-card|ph-topic-panel|workspace-hero/, 'the board and the rest of the home are not on the surface any more');
    });
  });

  it('Enter on the focused card opens the detail; other keys and keys pressed inside inner controls do not', async () => {
    await loadBoard(({ c, panel, innerCalls, surface }) => {
      const card = makeCard(panel);
      const innerButton = makeOpenButton(card);
      c.expose('fakeCard', card);
      c.expose('fakeInnerButton', innerButton);
      let prevented = 0;
      c.expose('fakePrevent', () => { prevented += 1; });

      c.read("window.ClawFW.actions.dispatch({ type: 'keydown', target: window.fakeCard, key: 'Tab', preventDefault: window.fakePrevent })");
      assert.equal(pageOpens(surface), 0, 'Tab on the card does not open');
      assert.equal(prevented, 0, 'Tab keeps its default behaviour');

      c.read("window.ClawFW.actions.dispatch({ type: 'keydown', target: window.fakeCard, key: 'Enter', preventDefault: window.fakePrevent })");
      assert.equal(pageOpens(surface), 1, 'Enter on the focused card opens the detail');
      assert.equal(prevented, 1);

      c.read("window.ClawFW.actions.dispatch({ type: 'keydown', target: window.fakeInnerButton, key: 'Enter', preventDefault: window.fakePrevent })");
      assert.equal(pageOpens(surface), 1, 'Enter inside an inner control is handled by that control, not by the card');
      assert.deepEqual(innerCalls, [OPEN_PAYLOAD], 'the inner control receives the key through its own action');
    });
  });

  it('clicks inside links or buttons and releases selected text do not open detail; keyboard activation ignores leftover selection', async () => {
    await loadBoard(({ c, panel, innerCalls, surface }) => {
      const card = makeCard(panel);
      const dispatchClickOn = (target) => {
        c.expose('fakeTarget', target);
        c.read("window.ClawFW.actions.dispatch({ type: 'click', target: window.fakeTarget, preventDefault() {} })");
      };

      // 链接：落在卡内自成一体的区域上，不打开详情
      dispatchClickOn(makeInner('a', card));
      assert.equal(pageOpens(surface), 0, 'click on <a> inside the card must not open the detail');
      // 折叠块（真实结构：折叠标题 summary 在 details 内，展开后的条目也在 details 内）：
      // 点折叠标题、点条目文字，都不打开
      const block = makeInner('details', card);
      dispatchClickOn(makeInner('summary', block));
      assert.equal(pageOpens(surface), 0, 'click on the fold toggle must not open the detail');
      dispatchClickOn(makeInner('span', block));
      assert.equal(pageOpens(surface), 0, 'a click on entry text inside a fold block must not open the detail');

      // 打开按钮：走它自己的动作，不打开详情
      dispatchClickOn(makeOpenButton(card));
      assert.equal(pageOpens(surface), 0, 'click on the open button must not open the detail');
      assert.deepEqual(innerCalls, [OPEN_PAYLOAD], 'the open button performs its own action');

      // 卡片主体（标题 / 简介）：命中卡片自身 → 打开
      const body = makeInner('p', card);
      dispatchClickOn(body);
      assert.equal(pageOpens(surface), 1, 'click on the card body opens the detail');

      // 拖选文字后的松开：存在非空选区时不打开；选区为空则照常打开
      c.sandbox.getSelection = () => '选中的文字';
      dispatchClickOn(body);
      assert.equal(pageOpens(surface), 1, 'a text-selection release does not open the detail');
      c.sandbox.getSelection = () => '';
      dispatchClickOn(body);
      assert.equal(pageOpens(surface), 2, 'an empty selection does not block the click');

      // 选区只对鼠标点击有意义：页面上别处留着选中的文字时，聚焦卡片按 Enter
      // 仍打开详情（键盘激活不是「拖选后的松开」）
      c.sandbox.getSelection = () => '选中的文字';
      c.expose('fakeCard', card);
      c.read("window.ClawFW.actions.dispatch({ type: 'keydown', target: window.fakeCard, key: 'Enter', preventDefault() {} })");
      assert.equal(pageOpens(surface), 3, 'Enter on the focused card opens the detail even while a text selection exists');
    });
  });
});
