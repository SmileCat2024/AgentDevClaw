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
