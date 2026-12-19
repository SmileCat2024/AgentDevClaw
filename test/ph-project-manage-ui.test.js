/**
 * Ticket 046 — PH 项目的选择器语义与管理入口。
 *
 * 覆盖：
 *  - 归档项目从选择器隐藏；typed target 指向归档项目时失效回退目录模式
 *  - 未归档项目目标不受影响
 *  - 下拉里的「编辑项目」入口直达项目管理
 *
 * 编辑项目弹窗本身（归档 / 撤销、重命名、两种删除、更改目录及其忙碌拒绝）
 * 的行为由真实浏览器检查覆盖：test/ph-project-browser-check.mjs（真实 DOM +
 * 真实路由 + 临时数据），这里不再用简化元素桩复刻弹窗结构。
 *
 * 装载路线（P2 W2-8 测试改造）：project-data / ph-project-actions /
 * ph-session-list / session-list-render 已迁 ESM → withP2EsmCase 真实 import
 * 整图（每 case 一张图）；classic 侧仍真实 loadSource 跑 action-dispatcher /
 * app-core / i18n，其余 classic 宿主函数按最小契约注入。渲染入口改用命名
 * 导出 renderWorkspaceSessionList（本模块公开入口）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules } from './p2-classic-hosts.js';

const PROJECT_DATA = 'public/src/modules/project-data.js';
const PH_PROJECT_ACTIONS = 'public/src/modules/ph-project-actions.js';
const PH_SESSION_LIST = 'public/src/modules/ph-session-list.js';
const SESSION_LIST_RENDER = 'public/src/modules/session-list-render.js';

const DIALOG_HOST_IDS = new Set([
  'ph-manage-projects-host',
  'ph-move-dialog-host',
]);

/** 通用元素桩：稳定 id 引用 + 子节点记账（app-core 装载期与元素形态契约）。 */
function makeDomElement(overrides = {}) {
  const children = [];
  const classes = new Set();
  const attrs = {};
  const el = {
    id: '',
    className: '',
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    isConnected: true,
    dataset: {},
    style: {},
    children,
    parentNode: null,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle(c, on) { if (on === undefined) (classes.has(c) ? classes.delete(c) : classes.add(c)); else if (on) classes.add(c); else classes.delete(c); },
      contains: (c) => classes.has(c),
    },
    appendChild(child) { children.push(child); if (child) child.parentNode = el; return child; },
    append() {},
    insertBefore(child) { children.push(child); if (child) child.parentNode = el; return child; },
    removeChild(child) { const at = children.indexOf(child); if (at >= 0) children.splice(at, 1); },
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    setAttribute(key, value) { attrs[key] = String(value); if (key === 'class') el.className = String(value); },
    removeAttribute(key) { delete attrs[key]; },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null; },
    focus() {},
    querySelector(selector) { return findDescendant(el, selector); },
    querySelectorAll() { return []; },
    contains() { return false; },
    closest() { return null; },
    getBoundingClientRect() { return { top: 0 }; },
    dispatchEvent() {},
    matches() { return false; },
    ...overrides,
  };
  return el;
}

function matchesSelector(el, selector) {
  const sel = String(selector || '').trim();
  if (!sel) return false;
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) {
    const name = sel.slice(1);
    return String(el.className || '').split(/\s+/).includes(name);
  }
  return false;
}

function findDescendant(el, selector) {
  for (const child of el.children || []) {
    if (matchesSelector(child, selector)) return child;
    const nested = findDescendant(child, selector);
    if (nested) return nested;
  }
  return null;
}

async function withManageCase(options = {}, probe) {
  const {
    entities = [], target = null, openDirectory = '', phProjects = [], sessionsMeta = null,
  } = options;

  const agent = {
    id: 'programming-helper',
    source: 'prebuilt',
    modelPresets: { default: { primary: 'm1' } },
    workspace_sessions: sessionsMeta,
    workspace_state: null,
  };
  const workspaceState = { openDirectory, phProjects };
  agent.workspace_state = workspaceState;

  const requests = [];
  const fetchLog = [];
  const alerts = [];
  const tabsRoot = {
    dataset: { searchAgentId: 'programming-helper', searchDirectory: '', searchProjectId: '', searchRemote: 'false', searchHostId: 'programming-helper' },
    classList: { add() {}, remove() {}, contains: () => false },
  };
  const searchPanel = { innerHTML: '' };
  const openContainer = { innerHTML: '' };
  const countEls = [];

  const byId = new Map();
  const document = {
    getElementById(id) {
      const key = String(id);
      if (key === 'ph-open-sessions-container') return openContainer;
      // 弹窗宿主：真实 DOM 里首次查询为 null（模块自建 host 元素）。
      if (DIALOG_HOST_IDS.has(key)) return null;
      if (!byId.has(key)) byId.set(key, makeDomElement({ id: key }));
      return byId.get(key);
    },
    querySelector: (s) => (s === '.ph-session-tabs' ? tabsRoot : s === '.ph-search-panel' ? searchPanel : null),
    querySelectorAll: (selector) => (selector === '.ph-select-count' ? countEls : []),
    createElement() { return makeDomElement(); },
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
    removeEventListener() {},
    body: makeDomElement({ id: 'body' }),
    head: makeDomElement({ id: 'head' }),
    documentElement: makeDomElement({ id: 'html' }),
    activeElement: null,
    readyState: 'complete',
  };
  let seedProjectsPending = true;
  return withP2EsmCase({
    classic: (sandbox) => {
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      // i18n 已迁 ESM（P4）：t 桥键由 createFrontendSandbox 自动装载，见 test/helpers/install-i18n.js
      sandbox.allAgents = [agent];
      sandbox.run(`
        // classic 宿主面（app-main / app-ui 仍 classic）：当前记录 + 重绘 + 侧栏。
        window.getCurrentAgentRecord = () => window.__agent;
        window.renderCurrentMainView = function () {};
        window.renderAgentList = function () {};
        window.loadAgents = async function () {};
        window.invoke = async () => { throw new Error('not used in test'); };
        // remote-connections 未装载：远程命名空间判定与远程目录投影的最小契约。
        window.isRemoteNamespaceAgentId = (id) => String(id || '').startsWith('remote:');
        window.getRemoteHistoryProjectBuckets = () => [];
        window.RemoteConnections = {};
        // ESM 图求值期读取的 loader host 工厂（最小契约替身）。
        createAgentSnapshotLoaderHost = () => ({ state: {} });
        createRuntimeSwitchHost = () => ({ state: {} });
        createWorkspaceSurfaceHost = () => ({ state: {} });
        createCompactResumeHost = () => ({ state: {}, now: () => Date.now() });
        createAgentCallStatesHost = () => ({ state: {} });
        createSessionViewCommitHost = () => ({ state: {} });
        createP2BootstrapSidebarRenderHost = () => ({ lastAgentListRenderSignature: '' });
        // 轮询协调器宿主（classic app-main 工厂）：ESM 图经 agent-data-loader →
        // input-actions 触达 poll-coordinator-host，后者在模块求值期取该工厂。
        createPollCoordinatorHost = () => ({
          run: async () => {}, fastInterval: () => 1000, setTimeout: () => 0, clearTimeout: () => {},
        });
      `);
      sandbox.__agent = agent;
    },
    globals: {
      document,
      URLSearchParams,
      alert: (message) => { alerts.push(String(message)); },
      fetch(url, opts) {
        const target = String(url);
        fetchLog.push({ url: target, opts });
        const path = target.split('?')[0];
        // 首次实体清单请求服务夹具预置（真实 ensure 入口的一次性取用）。
        if (path === '/protoclaw/ph_project/projects' && seedProjectsPending) {
          seedProjectsPending = false;
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ projects: entities }) });
        }
        return new Promise((resolve) => requests.push({ url: target, opts, resolve }));
      },
    },
  }, async (c) => {
    const data = await c.load(PROJECT_DATA);
    const actions = await c.load(PH_PROJECT_ACTIONS);
    const sessionList = await c.load(SESSION_LIST_RENDER);
    await c.load(PH_SESSION_LIST);
    // 实体缓存预置：真实 ensure 入口（真实 normalize 语义）
    await data.ensurePhProjectEntitiesLoaded(true);
    if (target) data.setPhBrowsingTarget('programming-helper', target);
    const currentAgent = () => c.read('allAgents').find((item) => item.id === 'programming-helper') || agent;
    const render = () => sessionList.renderWorkspaceSessionList(currentAgent(), {});
    return probe({
      c, data, actions, agent, currentAgent, workspaceState, requests, fetchLog, alerts, render,
    });
  });
}

const activeEntities = [
  { id: 'prj_A', name: 'Alpha', workDirectory: 'D:/shared', directorySource: 'external', createdAt: '2026-10-01', updatedAt: '2026-10-02' },
  { id: 'prj_X', name: 'XArchived', workDirectory: 'D:/archived', directorySource: 'external', archived: true, createdAt: '2026-10-01', updatedAt: '2026-10-02' },
];

describe('046 — 归档项目的选择器语义', () => {
  it('归档项目不出现在下拉项目组；typed target 指向归档项目时清目标回退目录', async () => {
    await withManageCase({
      entities: activeEntities,
      openDirectory: 'D:/shared',
      phProjects: [{ openDirectory: 'D:/shared' }],
      target: { type: 'project', id: 'prj_X' },
      sessionsMeta: { sessions: [], sessionProjectId: '', sessionTotal: 0, mainTotal: 0, archivedTotal: 0 },
    }, async ({ c, data, currentAgent, render }) => {
      const html = render();
      assert.match(html, /data-project-id="prj_A"/);
      assert.doesNotMatch(html, /data-project-id="prj_X"/, 'archived project hidden from selector');
      assert.doesNotMatch(html, /XArchived/);
      // 目标失效：回退目录模式，且存储目标被清除
      const target = data.getPhBrowsingTarget(currentAgent());
      assert.equal(target.type, 'dir');
      assert.equal(
        c.window.localStorage.getItem('protoclaw:ph-browsing-target:programming-helper'),
        null,
        'archived target cleared from storage',
      );
    });
  });

  it('未归档项目目标不受影响', async () => {
    await withManageCase({
      entities: activeEntities,
      openDirectory: 'D:/shared',
      phProjects: [{ openDirectory: 'D:/shared' }],
      target: { type: 'project', id: 'prj_A' },
      sessionsMeta: { sessions: [], sessionProjectId: 'prj_A', sessionTotal: 0, mainTotal: 0, archivedTotal: 0 },
    }, async ({ data, currentAgent }) => {
      const target = data.getPhBrowsingTarget(currentAgent());
      assert.equal(target.type, 'project');
      assert.equal(target.id, 'prj_A');
    });
  });

  it('项目下拉开头提供「编辑项目」动作，直达项目管理弹窗', async () => {
    await withManageCase({ openDirectory: 'D:/shared', phProjects: [{ openDirectory: 'D:/shared' }] }, async ({ render }) => {
      const html = render();
      const orgMenu = html.slice(html.indexOf('ph-org-menu'), html.indexOf('ph-quick-add'));
      assert.match(orgMenu, /编辑项目/);
      assert.ok(orgMenu.includes('data-action="sessions.manageProjects"'));
      assert.ok(orgMenu.indexOf('编辑项目') < orgMenu.indexOf('ph-org-directory'));
      assert.doesNotMatch(html, /ph-quick-menu/);
    });
  });
});
