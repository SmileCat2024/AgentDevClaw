/**
 * home-dashboard 加载链契约（首页请求瘦身 / 各自结算 / 预载）。
 *
 * 装载路线：home-dashboard.js 仍是 classic script（由 index.html 的普通
 * script 标签装载），用 frontend-vm 沙箱按真实加载顺序 loadSource，fetch 桩
 * 按地址控制成功、失败与先后顺序。
 *
 * 钉住的承诺：
 *   - 一次加载只发 3 个请求（不再有 /protoclaw/model_config），会话请求走
 *     `agentId=programming-helper&limit=8&ownership=all` 的分页契约；
 *   - 会话请求带版本游标做条件刷新，`unchanged: true` 只推进游标、不清空数据；
 *   - 三个请求各自结算：成功更新自己那张卡片并安排一次重绘，失败只保留旧值；
 *   - 同一批先后到达的响应合并为一次重绘；
 *   - `{ render: false }` 预载不重绘，预载期间首页开始渲染则结算后重绘一次；
 *   - 缓存未过期时不发请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendSandbox } from './helpers/frontend-vm.js';

const HOME_DASHBOARD = 'public/src/modules/home-dashboard.js';
const USAGE = '/protoclaw/usage/summary';
const IM = '/protoclaw/im_workspace_bundle';
const SESSIONS = '/protoclaw/prebuilt_sessions';

/** 宏任务 flush：respond() 之后走完 json/apply/scheduleRedraw 与去抖定时器。 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settleRedraw = async () => { await flush(); await flush(); };

/**
 * 按路径控制的 fetch 桩：请求一律挂起，由用例决定每个路径何时、以什么结算。
 * 返回值里 `calls` 是已发出请求的地址（按发出顺序）。
 */
function createFetchStub() {
  const calls = [];
  const waiters = new Map(); // pathname → [{ resolve, reject }]
  const pathOf = (url) => String(url).split('?')[0];

  const stub = async (url) => {
    calls.push(String(url));
    return new Promise((resolve, reject) => {
      const list = waiters.get(pathOf(url)) || [];
      list.push({ resolve, reject });
      waiters.set(pathOf(url), list);
    });
  };
  stub.calls = calls;
  stub.pending = (pathname) => (waiters.get(pathname) || []).length;

  function take(pathname) {
    const list = waiters.get(pathname) || [];
    waiters.set(pathname, []);
    assert.ok(list.length > 0, `没有在飞的请求：${pathname}`);
    return list;
  }

  /** 成功结算该路径所有在飞请求。 */
  stub.respond = (pathname, body) => {
    for (const waiter of take(pathname)) {
      waiter.resolve({ ok: true, status: 200, json: async () => body });
    }
  };
  /** 失败结算（HTTP 错误或网络拒绝）。 */
  stub.fail = (pathname, { network = false } = {}) => {
    for (const waiter of take(pathname)) {
      if (network) waiter.reject(new Error('offline'));
      else waiter.resolve({ ok: false, status: 500, json: async () => ({}) });
    }
  };
  return stub;
}

function createHarness() {
  const renders = [];
  const errors = [];
  const fetchStub = createFetchStub();
  const ctx = createFrontendSandbox({
    fetch: fetchStub,
    URLSearchParams,
    console: { ...console, error: (...args) => { errors.push(args); } },
    renderCurrentMainView: () => { renders.push(Date.now()); },
  });
  ctx.loadSource(HOME_DASHBOARD);
  return { ctx, fetchStub, renders, errors };
}

const sessionsBody = (titles, revision = 7, threadListVersion = 'tlv-1') => ({
  sessions: titles.map((title, index) => ({
    id: `session-${index}`,
    title,
    updatedAt: Date.now() - index * 1000,
  })),
  sessionTotal: titles.length,
  revision,
  threadListVersion,
});

test('首页一次加载只发 3 个请求，会话请求走分页 + 全归属契约', async () => {
  const h = createHarness();
  h.ctx.renderHomeDashboard();

  assert.equal(h.fetchStub.calls.length, 3, '应该只有 3 个请求');
  assert.ok(
    !h.fetchStub.calls.some((url) => url.startsWith('/protoclaw/model_config')),
    'model_config 结果没有任何读取方，请求必须删除',
  );
  const sessionUrl = h.fetchStub.calls.find((url) => url.startsWith(SESSIONS));
  assert.ok(sessionUrl, '会话请求必须发出');
  const query = new URLSearchParams(sessionUrl.slice(sessionUrl.indexOf('?') + 1));
  assert.equal(query.get('agentId'), 'programming-helper');
  assert.equal(query.get('limit'), '8');
  assert.equal(query.get('ownership'), 'all');
  assert.equal(query.has('sinceRevision'), false, '首次加载没有游标');

  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, sessionsBody([]));
  await settleRedraw();
  assert.deepEqual(h.errors, []);
});

test('首个响应带回 revision / threadListVersion 后，下一次加载带上两个游标', async () => {
  const h = createHarness();
  h.ctx.renderHomeDashboard();
  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, sessionsBody(['会话 A']));
  await settleRedraw();

  const reload = h.ctx.hdLoadData(true);
  const sessionUrls = h.fetchStub.calls.filter((url) => url.startsWith(SESSIONS));
  assert.equal(sessionUrls.length, 2);
  const query = new URLSearchParams(sessionUrls[1].slice(sessionUrls[1].indexOf('?') + 1));
  assert.equal(query.get('sinceRevision'), '7');
  assert.equal(query.get('sinceThreadListVersion'), 'tlv-1');
  assert.equal(query.get('limit'), '8', '游标不影响固定请求范围');
  assert.equal(query.get('ownership'), 'all');

  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, sessionsBody([]));
  await reload;
  await settleRedraw();
});

test('unchanged 响应只推进游标，首页仍显示原有会话', async () => {
  const h = createHarness();
  h.ctx.renderHomeDashboard();
  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, sessionsBody(['会话 A', '会话 B']));
  await settleRedraw();
  assert.match(h.ctx.renderHomeDashboard(), /会话 A/, '首轮数据应渲染出来');

  // 第二次加载：会话侧返回「没有变化」，sessions 为空数组不能当作没有会话。
  const second = h.ctx.hdLoadData(true);
  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, { unchanged: true, sessions: [], revision: 9 });
  await second;
  await settleRedraw();

  const html = h.ctx.renderHomeDashboard();
  assert.match(html, /会话 A/);
  assert.match(html, /会话 B/);

  // 游标按 unchanged 响应里的 revision 推进（revision 变了就要用新值继续问）。
  const third = h.ctx.hdLoadData(true);
  const sessionUrls = h.fetchStub.calls.filter((url) => url.startsWith(SESSIONS));
  const query = new URLSearchParams(sessionUrls.at(-1).slice(sessionUrls.at(-1).indexOf('?') + 1));
  assert.equal(query.get('sinceRevision'), '9');
  assert.equal(query.get('sinceThreadListVersion'), 'tlv-1', 'unchanged 响应没带新 threadListVersion 时沿用旧值');
  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, { unchanged: true, sessions: [], revision: 9 });
  await third;
  await settleRedraw();
});

test('请求各自结算：单条先返回重绘一次，同批到达只重绘一次，失败只影响自己', async () => {
  const h = createHarness();
  h.ctx.renderHomeDashboard();
  assert.equal(h.renders.length, 0, '请求未结算前不重绘');

  // 单条先返回 → 一次重绘。
  h.fetchStub.respond(USAGE, { totals: { totalTokens: 1234, requests: 2, cacheReadTokens: 0 } });
  await settleRedraw();
  assert.equal(h.renders.length, 1, '一个请求先结算应触发一次重绘');

  // 其余两个在同批到达 → 合并为一次重绘。
  h.fetchStub.respond(IM, { workspaceConfig: { lines: [] } });
  h.fetchStub.respond(SESSIONS, sessionsBody(['会话 A']));
  await settleRedraw();
  assert.equal(h.renders.length, 2, '同一批先后到达的响应只重绘一次');

  // 失败隔离：会话请求失败，用量与 IM 照常更新，会话保留旧值。
  const failed = h.ctx.hdLoadData(true);
  h.fetchStub.fail(SESSIONS);
  h.fetchStub.respond(USAGE, { totals: { totalTokens: 4321, requests: 5, cacheReadTokens: 0 } });
  h.fetchStub.respond(IM, { workspaceConfig: { lines: [] } });
  await failed;
  await settleRedraw();

  const html = h.ctx.renderHomeDashboard();
  assert.match(html, /4\.3K/, '用量卡片仍按新数据更新');
  assert.match(html, /会话 A/, '会话请求失败时保留旧数据');
  const offenders = h.errors.filter((args) => !String(args[0] || '').includes('request failed'));
  assert.deepEqual(offenders, [], '失败只记录自身请求的错误');
});

test('{ render: false } 预载不重绘；预载中首页开始渲染则结算后重绘一次', async () => {
  // 纯预载：只取数据，完成后一次也不重绘。
  const quiet = createHarness();
  const preload = quiet.ctx.hdLoadData(undefined, { render: false });
  assert.equal(quiet.fetchStub.calls.length, 3, '预载同样发出三个请求');
  quiet.fetchStub.respond(USAGE, { totals: {} });
  quiet.fetchStub.respond(IM, { workspaceConfig: {} });
  quiet.fetchStub.respond(SESSIONS, sessionsBody(['会话 A']));
  await preload;
  await settleRedraw();
  assert.equal(quiet.renders.length, 0, '纯预载完成后不重绘');

  // 预载进行中首页开始渲染：渲染设置重绘标记并合流到在飞的预载，数据到达后
  // 补一次重绘（不会再发一批请求）。
  const h = createHarness();
  const inFlight = h.ctx.hdLoadData(undefined, { render: false });
  h.ctx.renderHomeDashboard();
  assert.equal(h.fetchStub.calls.length, 3, '首页渲染合流到预载，不重发请求');
  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, sessionsBody(['会话 A']));
  await inFlight;
  await settleRedraw();
  assert.equal(h.renders.length, 1, '预载期间渲染过首页，结算后重绘一次');
});

test('缓存未过期时渲染首页不发请求，过期后重新加载', async () => {
  const h = createHarness();
  h.ctx.renderHomeDashboard();
  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, sessionsBody(['会话 A']));
  await settleRedraw();
  assert.equal(h.fetchStub.calls.length, 3);

  h.ctx.renderHomeDashboard();
  assert.equal(h.fetchStub.calls.length, 3, '缓存新鲜时不重新发请求');

  h.ctx.run('HD_TTL = 0;');
  h.ctx.renderHomeDashboard();
  assert.equal(h.fetchStub.calls.length, 6, '过期后渲染会重新加载');

  h.fetchStub.respond(USAGE, { totals: {} });
  h.fetchStub.respond(IM, { workspaceConfig: {} });
  h.fetchStub.respond(SESSIONS, { unchanged: true, sessions: [], revision: 7 });
  await settleRedraw();
});
