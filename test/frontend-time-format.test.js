import test from 'node:test';
import assert from 'node:assert/strict';
import { marked } from 'marked';
import { createTimeFormat, getTimeOfDayLabel } from '../public/src/modules/time-format.js';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, APP_MAIN_DOMAIN, prepareEsmModules, prepareSidebarDomain } from './p2-classic-hosts.js';

/** 真实壳层 bootstrap（桥初值、宿主工厂与首屏同步面来源）。 */
const CLASSIC_STACK = [
  'public/src/modules/action-dispatcher.js',
  'public/src/modules/claw-host.js',
  'public/src/modules/right-panel-registry.js',
  // session-view-state / app-ui 自 P4 T2 起是 ESM：由 prepareEsmModules(...) /
  // prepareClassicSandbox 在模块相装载，classic 链里不再有它们（app-ui 见 APP_UI_DOMAIN）。
  // app-main 自 P4 T3 收尾起同样是 ESM（见 APP_MAIN_DOMAIN，排在 ESM 清单最前）。
];

// Local-date construction keeps these calendar expectations timezone-independent.
const fixed = new Date(2026, 10, 17, 15, 30).getTime();
class Clock extends Date {
  constructor(...args) { super(...(args.length ? args : [fixed])); }
}
const at = (day, hour = 9, minute = 0) => new Date(2026, 10, day, hour, minute).toISOString();

test('elapsed minutes and local calendar groups retain distinct boundaries and live language', () => {
  let language = 'zh';
  const api = createTimeFormat(() => language, Clock);
  assert.equal(api.formatRelativeTime(at(17, 15, 30)), '刚刚');
  assert.equal(api.formatRelativeTime(at(17, 15, 29)), '1分钟前');
  assert.equal(api.formatRelativeTime(at(17, 14, 31)), '59分钟前');
  assert.equal(api.formatRelativeTime(at(17, 14, 30)), '今天下午2点');
  assert.equal(api.getSessionRecencyClass(at(17, 14, 31)), 'just-now');
  assert.equal(api.getSessionRecencyClass(at(17, 14, 30)), 'today');
  for (const [day, label, css, short] of [
    [17, '今天', 'today', '上午9点'], [16, '昨天', 'yesterday', '昨天上午'],
    [15, '前天', 'day-before', '前天上午'], [14, '本周', 'this-week', '周六上午'],
    [10, '更早', 'older', ''],
  ]) {
    assert.equal(api.getTimeGroupLabel(at(day)), label);
    assert.equal(api.getSessionRecencyClass(at(day)), css);
    assert.equal(api.getSessionShortTime(at(day)), short);
  }
  assert.equal(api.formatRelativeTime(at(16)), '昨天上午9点');
  assert.equal(api.formatRelativeTime(at(15)), '前天上午9点');
  assert.equal(api.formatRelativeTime(at(14)), '星期六 上午9点');
  assert.equal(api.formatRelativeTime(at(10)), '11月10日');
  language = 'en';
  assert.equal(api.formatRelativeTime(at(17, 15, 29)), '1m ago');
  assert.equal(api.getTimeGroupLabel(at(16)), 'Yesterday');
  assert.equal(api.getSessionShortTime(at(16)), 'Yest AM');
});

test('cross-midnight labels use elapsed minutes before switching to local calendar dates', () => {
  class MidnightClock extends Date {
    constructor(...args) { super(...(args.length ? args : [new Date(2026, 10, 17, 0, 30).getTime()])); }
  }
  const api = createTimeFormat(() => 'en', MidnightClock);
  assert.equal(api.formatRelativeTime(at(16, 23, 45)), '45m ago');
  assert.equal(api.getTimeGroupLabel(at(16, 23, 45)), 'Yesterday');
  assert.equal(api.getSessionRecencyClass(at(16, 23, 45)), 'just-now');
  assert.equal(api.getSessionShortTime(at(16, 23, 30)), 'Yest PM');
  assert.equal(api.formatRelativeTime(new Date(2025, 0, 2).toISOString()), 'Jan 2, 2025');
});

test('real session rows retain their time indicator and escape content after the ESM host takes over', async () => {
  // P2 真实图：session-list-render 已迁 ESM（静态 import 链），classic 侧只跑真实
  // 壳层 bootstrap 提供桥初值与宿主工厂；语言与时间格式都读同一 ESM owner。
  const agent = {
    id: 'programming-helper',
    workspace_sessions: { activeSessionId: 'session', sessions: [] },
    workspace_state: { openDirectory: '', phProjects: [] },
  };
  await withP2EsmCase({
    classic: (sandbox) => {
      sandbox.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      sandbox.marked = marked;
      sandbox.currentLanguage = 'zh';
      sandbox.phSearchQuery = '';
      sandbox.savedPhTabState = {};
      // app-main 首屏入口：本用例只驱动会话行渲染，不等认证后的 boot 链
      sandbox.run(`
        window.__clawAuthReady = new Promise(() => {});
        applyLanguage = () => {};
        applyTheme = () => {};
      `);
      for (const file of CLASSIC_STACK) sandbox.loadSource(file);
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      // 编排域（app-main）迁 ESM 后最先求值：宿主模块在求值期取它的 createXHost。
      prepareEsmModules(sandbox, APP_MAIN_DOMAIN);
      prepareSidebarDomain(sandbox);
      sandbox.allAgents = [agent];
      sandbox.getCurrentAgentRecord = () => agent;
      sandbox.renderCurrentMainView = () => {};
      sandbox.alert = () => {};
      sandbox.setTimeout = () => 0;
      sandbox.clearTimeout = () => {};
      sandbox.fetch = async () => ({ ok: false, status: 0, json: async () => ({}) });
      sandbox.window.ClawFW = sandbox.window.ClawFW || {};
      sandbox.window.ClawFW._modelPresets = [];
    },
  }, async (c) => {
    // 远程连接域已迁 ESM（P4 T3）：真实 import 代替原 classic 标签位（生产顺序
    // 在 runtime-status 之前、sidebar-render 之前）。
    await c.load('public/src/modules/remote-connections.js');
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    const timeFormat = await c.load('public/src/modules/time-format-host.js');
    const list = await c.load('public/src/modules/session-list-render.js');

    i18n.setCurrentLanguage('zh');
    const session = { id: 'session', title: '<unsafe>', updatedAt: new Date().toISOString(), messageCount: 2 };
    const zh = list.renderPhSessionItemHtml({ id: 'host' }, session);
    assert.match(zh, /session-time-indicator just-now/);
    assert.match(zh, /session-time-label">刚刚<\/span>/);
    assert.match(zh, /&lt;unsafe&gt;/);
    assert.doesNotMatch(zh, /<unsafe>/);

    i18n.setCurrentLanguage('en');
    const en = list.renderPhSessionItemHtml({ id: 'host' }, session);
    assert.match(en, /session-time-label">now<\/span>/);
    assert.match(en, /2 messages/);
    assert.equal(timeFormat.formatWorkspaceDate('bad'), 'bad');
    assert.equal(timeFormat.formatRelativeTime('bad'), '');
  });
});

test('empty and invalid dates retain each public formatter fallback', () => {
  const api = createTimeFormat(() => 'zh', Clock);
  assert.equal(api.formatWorkspaceDate(null), '-');
  assert.equal(api.formatWorkspaceDate('bad'), 'bad');
  for (const value of ['', 'bad', null]) {
    assert.equal(api.formatRelativeTime(value), '');
    assert.equal(api.getTimeGroupLabel(value), '');
    assert.equal(api.getSessionShortTime(value), '');
    assert.equal(api.getSessionRecencyClass(value), 'older');
  }
  assert.equal(getTimeOfDayLabel(5, true), '凌晨');
  assert.equal(getTimeOfDayLabel(6, true), '上午');
  assert.equal(getTimeOfDayLabel(12, true), '中午');
  assert.equal(getTimeOfDayLabel(14, true), '下午');
  assert.equal(getTimeOfDayLabel(18, true), '晚上');
});

test('open-session rows show a live green indicator across list and search paths', async () => {
  const agent = {
    id: 'programming-helper',
    workspace_sessions: { activeSessionId: 'session', sessions: [] },
    workspace_state: { openDirectory: '', phProjects: [] },
  };
  await withP2EsmCase({
    classic: (sandbox) => {
      sandbox.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      sandbox.marked = marked;
      sandbox.currentLanguage = 'zh';
      sandbox.phSearchQuery = '';
      sandbox.savedPhTabState = {};
      sandbox.run(`
        window.__clawAuthReady = new Promise(() => {});
        applyLanguage = () => {};
        applyTheme = () => {};
      `);
      for (const file of CLASSIC_STACK) sandbox.loadSource(file);
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      prepareEsmModules(sandbox, APP_MAIN_DOMAIN);
      prepareSidebarDomain(sandbox);
      sandbox.getCurrentAgentRecord = () => agent;
      sandbox.renderCurrentMainView = () => {};
      sandbox.alert = () => {};
      sandbox.setTimeout = () => 0;
      sandbox.clearTimeout = () => {};
      sandbox.fetch = async () => ({ ok: false, status: 0, json: async () => ({}) });
      sandbox.window.ClawFW = sandbox.window.ClawFW || {};
      sandbox.window.ClawFW._modelPresets = [];
    },
  }, async (c) => {
    const store = await c.load('public/src/modules/agent-store-state.js');
    await c.load('public/src/modules/remote-connections.js');
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    const list = await c.load('public/src/modules/session-list-render.js');

    // 侧栏叶子口径：connected child runtime（归属本 APP）= 已打开。
    // disconnected runtime 与无关 runtime 不算。
    store.setAllAgents([
      agent,
      { id: 'rt-open', source: 'external', parent_id: 'programming-helper',
        active_workspace_session_id: 'session-open', connected: true },
      { id: 'rt-stale', source: 'external', parent_id: 'programming-helper',
        active_workspace_session_id: 'session-stale', connected: false },
    ]);

    i18n.setCurrentLanguage('zh');
    const nowIso = new Date().toISOString();
    const eightDaysAgo = new Date(Date.now() - 8 * 86400000).toISOString();
    const mkSession = (id, updatedAt) => ({ id, title: 'T', updatedAt, messageCount: 1 });

    // 已打开：指示器带已打开标记与中文提示
    const open = list.renderPhSessionItemHtml(agent, mkSession('session-open', nowIso));
    assert.match(open, /session-open-live/, '已连接 runtime 的会话应渲染已打开标记');
    assert.match(open, /title="会话已打开"/);

    // 未打开（runtime 断连 / 不在集合）：不出现该标记
    assert.doesNotMatch(list.renderPhSessionItemHtml(agent, mkSession('session-stale', nowIso)), /session-open-live/);
    assert.doesNotMatch(list.renderPhSessionItemHtml(agent, mkSession('session-other', nowIso)), /session-open-live/);

    // 6 天之外但已打开：仍渲染指示器（只有圆点、无短时间文字）
    const oldOpen = list.renderPhSessionItemHtml(agent, mkSession('session-open', eightDaysAgo));
    assert.match(oldOpen, /session-open-live/);
    assert.match(oldOpen, /session-time-dot/);
    assert.doesNotMatch(oldOpen, /session-time-label/);
    assert.doesNotMatch(list.renderPhSessionItemHtml(agent, mkSession('session-other', eightDaysAgo)), /session-time-indicator/);

    // 远程历史会话行不处理（保持现状）
    const remote = list.renderPhSessionItemHtml(agent, { ...mkSession('session-open', nowIso), remoteHostNsId: 'remote-host' });
    assert.doesNotMatch(remote, /session-open-live/);

    // 搜索结果列表共用同一渲染函数，同样生效
    const search = list.renderPhSessionItemHtml(agent, mkSession('session-open', nowIso), { type: 'main', extraClasses: 'ph-search-result-item' });
    assert.match(search, /session-open-live/);

    i18n.setCurrentLanguage('en');
    const openEn = list.renderPhSessionItemHtml(agent, mkSession('session-open', nowIso));
    assert.match(openEn, /title="Session open"/);
  });
});

test('a session whose runtime is offline is not marked open even when the host mirror points at it', async () => {
  // 返修工单 2 回归：宿主条目的 runtime_session_id 是在线子运行时 id 的镜像、
  // 其 active_workspace_session_id（C，运行时已关）是「上次激活」指针——子条目
  // 代表该 runtime 时绿灯只归子条目的真实在线会话（N），宿主指针 C 不亮灯。
  const agent = {
    id: 'programming-helper',
    workspace_sessions: { activeSessionId: 'session', sessions: [] },
    workspace_state: { openDirectory: '', phProjects: [] },
  };
  await withP2EsmCase({
    classic: (sandbox) => {
      sandbox.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      sandbox.marked = marked;
      sandbox.currentLanguage = 'zh';
      sandbox.phSearchQuery = '';
      sandbox.savedPhTabState = {};
      sandbox.run(`
        window.__clawAuthReady = new Promise(() => {});
        applyLanguage = () => {};
        applyTheme = () => {};
      `);
      for (const file of CLASSIC_STACK) sandbox.loadSource(file);
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      prepareEsmModules(sandbox, APP_MAIN_DOMAIN);
      prepareSidebarDomain(sandbox);
      sandbox.getCurrentAgentRecord = () => agent;
      sandbox.renderCurrentMainView = () => {};
      sandbox.alert = () => {};
      sandbox.setTimeout = () => 0;
      sandbox.clearTimeout = () => {};
      sandbox.fetch = async () => ({ ok: false, status: 0, json: async () => ({}) });
      sandbox.window.ClawFW = sandbox.window.ClawFW || {};
      sandbox.window.ClawFW._modelPresets = [];
    },
  }, async (c) => {
    const store = await c.load('public/src/modules/agent-store-state.js');
    await c.load('public/src/modules/remote-connections.js');
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    const list = await c.load('public/src/modules/session-list-render.js');

    store.setAllAgents([
      agent,
      { id: 'programming-helper', source: 'prebuilt', runtime_session_id: 'agent-1',
        connected: true, active_workspace_session_id: 'C' },
      { id: 'rt-child', source: 'child', parent_id: 'programming-helper',
        runtime_session_id: 'agent-1', connected: true, active_workspace_session_id: 'N' },
    ]);

    i18n.setCurrentLanguage('zh');
    const nowIso = new Date().toISOString();
    // C（宿主指针、运行时已关）：不亮绿灯
    assert.doesNotMatch(list.renderPhSessionItemHtml(agent, { id: 'C', title: 'C', updatedAt: nowIso, messageCount: 1 }), /session-open-live/);
    // N（子条目真实在线会话）：亮绿灯
    assert.match(list.renderPhSessionItemHtml(agent, { id: 'N', title: 'N', updatedAt: nowIso, messageCount: 1 }), /session-open-live/);
  });
});
