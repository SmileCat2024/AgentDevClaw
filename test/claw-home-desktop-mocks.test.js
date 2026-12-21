/**
 * 首页桌面小组件共用替身的形状守卫。
 *
 * 为什么单测这一层：这些接口的形状由真实路由定义（`server/usage-ledger.js`
 * 的 `queryUsageSummary`、`server/routes/agent-lifecycle.js` 的 health / app_info、
 * `server/routes/im-workspace-bundle.js` 的 `buildIMWorkspaceBundle`、
 * `server/routes/session.js` 的 prebuilt_sessions 信封、`server/routes/memo-app.js`
 * 的 reminders、`server/creative-workshop/works.js` 的 recent_projects / recent_works），而消费方是
 * 浏览器回归脚本里的页面。形状漂移在浏览器回归里只表现为首页卡片空着，归因
 * 成本高；这里把「有没有回、回的哪一条、关键字段在不在」钉住。
 *
 * 断言的是契约字段，不是整份快照——替身允许省略真实响应里的次要字段。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createHomeDesktopResponses } from './claw-home-desktop-mocks.mjs';

function call(responses, pathname, { method = 'GET', query = '' } = {}) {
  const sent = [];
  const url = new URL(`http://127.0.0.1${pathname}${query}`);
  const handled = responses({ pathname, method, url, sendJson: (body) => sent.push(body) });
  return { handled, body: sent[0], count: sent.length };
}

const SESSIONS = [{ id: 's1', title: '会话 A', updatedAt: '2026-11-17T05:00:00.000Z' }];

test('usage/summary 回聚合信封，totals 是零值而不是缺席', () => {
  const responses = createHomeDesktopResponses();
  const { handled, body, count } = call(responses, '/protoclaw/usage/summary', {
    query: '?from=2026-12-08&to=2026-12-08&groupBy=model',
  });
  assert.equal(handled, true);
  assert.equal(count, 1, '同一路径只回一次');
  assert.equal(body.from, '2026-12-08');
  assert.equal(body.to, '2026-12-08');
  assert.equal(body.groupBy, 'model');
  // 系统状态组件（widgets/claw.js）在 totals 缺席时自己兜零值；这里必须
  // 真的给出 totals，否则卡片走的是「请求失败」以外的另一条静默路径。
  assert.equal(typeof body.totals.totalTokens, 'number');
  assert.equal(typeof body.totals.requests, 'number');
  assert.deepEqual(body.groups, []);
  assert.deepEqual(body.daily, []);
});

test('im_workspace_bundle 回接线员线路所在的 workspaceConfig 与各渠道状态', () => {
  const responses = createHomeDesktopResponses();
  const { handled, body } = call(responses, '/protoclaw/im_workspace_bundle');
  assert.equal(handled, true);
  // IM 线路组件（widgets/qqbot.js）读 workspaceConfig.lines 与 operatorThreadId。
  assert.ok(Array.isArray(body.workspaceConfig.lines));
  assert.equal(body.workspaceConfig.operatorThreadId, '');
  assert.equal(body.weixinConfig.configured, false);
  assert.equal(body.qqConfig !== undefined, true);
});

test('prebuilt_sessions 回分页信封，并带请求里的 agentId', () => {
  const responses = createHomeDesktopResponses({ sessions: SESSIONS, activeSessionId: 's1' });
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
  const responses = createHomeDesktopResponses({ sessions: SESSIONS });
  const { handled } = call(responses, '/protoclaw/prebuilt_sessions', { method: 'POST' });
  assert.equal(handled, false, '只有 GET 是首页的读取面');
});

test('app_info 回版本身份：version 与 framework.version（系统状态组件读这两个字段）', () => {
  const responses = createHomeDesktopResponses();
  const { handled, body } = call(responses, '/protoclaw/app_info');
  assert.equal(handled, true);
  assert.equal(body.ok, true);
  assert.equal(typeof body.version, 'string');
  assert.equal(typeof body.framework?.version, 'string');
});

test('health 回运行态：state / uptimeSeconds / memoryMb', () => {
  const responses = createHomeDesktopResponses();
  const { handled, body } = call(responses, '/protoclaw/health');
  assert.equal(handled, true);
  assert.equal(body.ok, true);
  assert.equal(body.state, 'ready');
  assert.ok(Number.isFinite(body.uptimeSeconds));
  assert.ok(Number.isFinite(body.memoryMb?.rss));
});

test('线程清单只接管 coder 的只读请求：别的 agentId 留给脚本自己的分支', () => {
  const responses = createHomeDesktopResponses();
  const coder = call(responses, '/protoclaw/threads', { query: '?agentId=coder' });
  assert.equal(coder.handled, true);
  assert.deepEqual(coder.body.threads, []);
  assert.equal(call(responses, '/protoclaw/threads', { query: '?agentId=other' }).handled, false);
  assert.equal(call(responses, '/protoclaw/threads', { query: '?agentId=coder', method: 'POST' }).handled, false);
});

test('memo-app/reminders 回 ok 信封与 reminders 数组', () => {
  const responses = createHomeDesktopResponses();
  const { handled, body } = call(responses, '/protoclaw/memo-app/reminders');
  assert.equal(handled, true);
  assert.equal(body.ok, true);
  assert.deepEqual(body.reminders, []);
});

test('creative_workshop/recent_projects 与 recent_works 回 ok 信封与空列表，不接管同前缀的其他路由（封面图走真实路由）', () => {
  const responses = createHomeDesktopResponses();
  const projects = call(responses, '/protoclaw/creative_workshop/recent_projects');
  assert.equal(projects.handled, true);
  assert.deepEqual([projects.body.ok, projects.body.projects], [true, []]);
  const { handled, body } = call(responses, '/protoclaw/creative_workshop/recent_works');
  assert.equal(handled, true);
  assert.equal(body.ok, true);
  assert.deepEqual(body.works, []);
  assert.equal(call(responses, '/protoclaw/creative_workshop/projects').handled, false);
  assert.equal(call(responses, '/protoclaw/creative_workshop/cover_file?project=x').handled, false);
});

test('不认识的路径不接管，调用方继续走自己的分支表', () => {
  const responses = createHomeDesktopResponses();
  assert.equal(call(responses, '/protoclaw/usage/events').handled, false);
  assert.equal(call(responses, '/protoclaw/im_workspace_bundle/weixin_bind/start').handled, false);
  assert.equal(call(responses, '/api/agents').handled, false);
});

test('缺省参数下不崩：没有会话时 activeSessionId 为 null', () => {
  const responses = createHomeDesktopResponses();
  const { body } = call(responses, '/protoclaw/prebuilt_sessions');
  assert.equal(body.activeSessionId, null);
  assert.deepEqual(body.sessions, []);
});
