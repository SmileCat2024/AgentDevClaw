import assert from 'node:assert/strict';
import test from 'node:test';
import { createViewerReadiness } from '../public/src/modules/startup-readiness.js';

test('Viewer readiness retries unavailable transport with no-store and stops on success', async () => {
  let now = 0;
  const requests = [];
  const wait = createViewerReadiness({
    now: () => now, url: () => '/api/agents', wait: async delay => { now += delay; },
    fetch: async (...args) => {
      requests.push(args);
      if (requests.length === 1) throw new Error('not listening');
      return { ok: requests.length === 3 };
    },
  });
  assert.equal(await wait(), true);
  assert.equal(now, 600);
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ['/api/agents', { cache: 'no-store' }]));
});

test('Viewer readiness returns false at deadline without a lingering timer or another request', async () => {
  let now = 0;
  let requests = 0;
  const wait = createViewerReadiness({ now: () => now, url: () => 'http://127.0.0.1:2026/api/agents',
    wait: async delay => { now += delay; }, fetch: async url => {
      assert.equal(url, 'http://127.0.0.1:2026/api/agents'); requests += 1; return { ok: false };
    } });
  assert.equal(await wait(600), false);
  assert.equal(requests, 2);
  assert.equal(await wait(0), false);
  assert.equal(requests, 2);
});

test('Viewer readiness hands the first /api/agents snapshot to the host, once', async () => {
  const remembered = [];
  let now = 0;
  const wait = createViewerReadiness({
    now: () => now, url: () => '/api/agents', wait: async delay => { now += delay; },
    remember: payload => remembered.push(payload),
    fetch: async () => ({
      ok: true,
      json: async () => ({ agents: [{ id: 'home', connected: true }] }),
    }),
  });
  assert.equal(await wait(), true);
  assert.deepEqual(remembered, [{ agents: [{ id: 'home', connected: true }] }]);

  // 读体失败不影响就绪判定，也不交出坏快照
  const failing = [];
  const waitBrokenBody = createViewerReadiness({
    now: () => now, url: () => '/api/agents', wait: async delay => { now += delay; },
    remember: payload => failing.push(payload),
    fetch: async () => ({ ok: true, json: async () => { throw new Error('truncated body'); } }),
  });
  assert.equal(await waitBrokenBody(), true);
  assert.deepEqual(failing, []);
});

test('viewer bootstrap snapshot is handed to loadAgents once and cleared on take', async () => {
  const { rememberViewerSnapshot, takeViewerSnapshot, __resetViewerBootstrapForTest } =
    await import('../public/src/modules/viewer-bootstrap.js');
  __resetViewerBootstrapForTest();
  assert.equal(takeViewerSnapshot(), null);
  // 非快照形态（缺 agents 数组）不被持有
  rememberViewerSnapshot({ ok: true });
  assert.equal(takeViewerSnapshot(), null);
  rememberViewerSnapshot({ agents: [{ id: 'home' }] });
  assert.deepEqual(takeViewerSnapshot(), { agents: [{ id: 'home' }] });
  assert.equal(takeViewerSnapshot(), null, '取走即作废：后续 loadAgents 重新请求');
});
