/**
 * 首页 Dashboard 共用替身的形状守卫。
 *
 * 为什么单测这一层：这三个接口的形状由真实路由定义（`server/usage-ledger.js`
 * 的 `queryUsageSummary`、`server/routes/im-workspace-bundle.js` 的
 * `buildIMWorkspaceBundle`、`server/routes/session.js` 的 prebuilt_sessions
 * 信封），而消费方是浏览器回归脚本里的页面。形状漂移在浏览器回归里只表现为
 * 首页卡片空着，归因成本高；这里把「有没有回、回的哪一条、关键字段在不在」
 * 钉住。
 *
 * 断言的是契约字段，不是整份快照——替身允许省略真实响应里的次要字段。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createHomeDashboardResponses } from './claw-home-dashboard-mocks.mjs';

function call(responses, pathname, { method = 'GET', query = '' } = {}) {
  const sent = [];
  const url = new URL(`http://127.0.0.1${pathname}${query}`);
  const handled = responses({ pathname, method, url, sendJson: (body) => sent.push(body) });
  return { handled, body: sent[0], count: sent.length };
}

const SESSIONS = [{ id: 's1', title: '会话 A', updatedAt: '2026-11-17T05:00:00.000Z' }];

test('usage/summary 回聚合信封，totals 是零值而不是缺席', () => {
  const responses = createHomeDashboardResponses();
  const { handled, body, count } = call(responses, '/protoclaw/usage/summary', {
    query: '?from=2026-12-08&to=2026-12-08&groupBy=model',
  });
  assert.equal(handled, true);
  assert.equal(count, 1, '同一路径只回一次');
  assert.equal(body.from, '2026-12-08');
  assert.equal(body.to, '2026-12-08');
  assert.equal(body.groupBy, 'model');
  // home-dashboard 的 hdGetUsageTotals 在 totals 缺席时自己兜零值；这里必须
  // 真的给出 totals，否则卡片走的是「请求失败」以外的另一条静默路径。
  assert.equal(typeof body.totals.totalTokens, 'number');
  assert.equal(typeof body.totals.requests, 'number');
  assert.deepEqual(body.groups, []);
  assert.deepEqual(body.daily, []);
});

test('im_workspace_bundle 回接线员线路所在的 workspaceConfig 与各渠道状态', () => {
  const responses = createHomeDashboardResponses();
  const { handled, body } = call(responses, '/protoclaw/im_workspace_bundle');
  assert.equal(handled, true);
  // hdGetIMChannelLabel / hdGetIMLines 读 workspaceConfig.lines 与 operatorThreadId。
  assert.ok(Array.isArray(body.workspaceConfig.lines));
  assert.equal(body.workspaceConfig.operatorThreadId, '');
  assert.equal(body.weixinConfig.configured, false);
  assert.equal(body.qqConfig !== undefined, true);
});

test('prebuilt_sessions 回分页信封，并带请求里的 agentId', () => {
  const responses = createHomeDashboardResponses({ sessions: SESSIONS, activeSessionId: 's1' });
  const { handled, body } = call(responses, '/protoclaw/prebuilt_sessions', {
    query: '?agentId=programming-helper&limit=8&ownership=all',
  });
  assert.equal(handled, true);
  assert.equal(body.agentId, 'programming-helper');
  assert.equal(body.activeSessionId, 's1');
  assert.ok(Number.isFinite(body.revision));
  assert.equal(typeof body.threadListVersion, 'string');
  assert.deepEqual(body.sessions, SESSIONS);
  // 分页元信息：首页条件刷新与侧栏轮询都会读，缺席时按「无变化」误判。
  assert.equal(body.sessionTotal, 1);
  assert.equal(body.sessionHasMore, false);
});

test('prebuilt_sessions 的写方法不接管（POST 建会话仍走各自 mock）', () => {
  const responses = createHomeDashboardResponses({ sessions: SESSIONS });
  const { handled } = call(responses, '/protoclaw/prebuilt_sessions', { method: 'POST' });
  assert.equal(handled, false, '只有 GET 是首页的读取面');
});

test('不认识的路径不接管，调用方继续走自己的分支表', () => {
  const responses = createHomeDashboardResponses();
  assert.equal(call(responses, '/protoclaw/usage/events').handled, false);
  assert.equal(call(responses, '/protoclaw/im_workspace_bundle/weixin_bind/start').handled, false);
  assert.equal(call(responses, '/api/agents').handled, false);
});

test('缺省参数下不崩：没有会话时 activeSessionId 为 null', () => {
  const responses = createHomeDashboardResponses();
  const { body } = call(responses, '/protoclaw/prebuilt_sessions');
  assert.equal(body.activeSessionId, null);
  assert.deepEqual(body.sessions, []);
});
