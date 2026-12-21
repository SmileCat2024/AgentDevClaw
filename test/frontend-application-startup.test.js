import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplicationStartup } from '../public/src/modules/application-startup.js';
import { markWorkbenchStartup, reportWorkbenchInteractive } from '../public/src/modules/startup-report.js';

function fixture(overrides = {}) {
  const calls = [];
  const host = {
    waitViewer: async () => calls.push('viewer'),
    loadAgents: async () => calls.push('agents'), consumeDesktopOpen: async () => calls.push('desktop'),
    loadMcp: async force => calls.push(['mcp', force]),
    reportInteractive: () => calls.push('interactive'),
    poll: () => calls.push('poll'), ...overrides,
  };
  return { ...createApplicationStartup(host), calls };
}

test('startup restores focus before desktop intent and starts poll after MCP', async () => {
  const f = fixture();
  await f.startApplication();
  assert.deepEqual(f.calls, ['viewer', 'agents', 'interactive', 'desktop', ['mcp', false], 'poll']);
});

test('deferred startup work starts after poll, off the first-paint critical path', async () => {
  const f = fixture({ startDeferredWork: () => f.calls.push('deferred') });
  await f.startApplication();
  assert.deepEqual(f.calls.slice(-2), ['poll', 'deferred']);
});

test('viewer readiness false does not block the established startup policy', async () => {
  const f = fixture({ waitViewer: async () => false });
  await f.startApplication();
  assert.deepEqual(f.calls, ['agents', 'interactive', 'desktop', ['mcp', false], 'poll']);
});

test('startup does not request feature templates before a runtime is focused', async () => {
  const f = fixture({
    loadAgents: async () => f.calls.push('agents'),
    loadTemplates: () => { throw new Error('startup must not load templates without a runtime'); },
    reloadTemplates: () => { throw new Error('startup must not reload templates without a runtime'); },
  });
  await f.startApplication();
  assert.equal(f.calls.includes('agents'), true);
});

test('desktop intent must settle before MCP and poll start', async () => {
  let release;
  const desktop = new Promise(resolve => { release = resolve; });
  const f = fixture({ consumeDesktopOpen: () => desktop });
  const started = f.startApplication();
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(f.calls.includes('poll'), false);
  release();
  await started;
  assert.deepEqual(f.calls.slice(-2), [['mcp', false], 'poll']);
});

test('startup failure propagates without starting a partial polling loop', async () => {
  const f = fixture({ loadAgents: async () => { throw new Error('agents failed'); } });
  await assert.rejects(f.startApplication(), /agents failed/);
  assert.deepEqual(f.calls, ['viewer']);
});

test('interactive report is only sent after loadAgents settles, never on a failed load', async () => {
  let loadSettled = false;
  const reportedAt = [];
  const f = fixture({
    loadAgents: async () => { await Promise.resolve(); loadSettled = true; },
    reportInteractive: () => reportedAt.push(loadSettled),
  });
  await f.startApplication();
  assert.deepEqual(reportedAt, [true]);

  const failed = fixture({ loadAgents: async () => { throw new Error('boom'); } });
  await assert.rejects(failed.startApplication(), /boom/);
  assert.equal(failed.calls.includes('interactive'), false);
});

// startup-report 模块自身的「每次页面加载只上报一次、失败静默」语义：真实 ESM
// 导入 + 注入 fetch stub（该模块的 fetch 面是显式注入的接缝）。
test('startup report posts exactly once per page load and swallows failures', async () => {
  const requests = [];
  markWorkbenchStartup('authReadyMs');
  reportWorkbenchInteractive((url, init) => { requests.push([url, init]); return Promise.reject(new Error('offline')); });
  reportWorkbenchInteractive((url) => { requests.push([url, null]); return Promise.resolve({ ok: true }); });
  await Promise.resolve();
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], '/protoclaw/startup-report');
  assert.equal(requests[0][1].method, 'POST');
  assert.equal(requests[0][1].keepalive, true);
  const body = JSON.parse(requests[0][1].body);
  assert.ok(body.timeOriginMs > 0);
  assert.ok(body.authReadyMs >= 0 && body.interactiveMs >= body.authReadyMs);
});
