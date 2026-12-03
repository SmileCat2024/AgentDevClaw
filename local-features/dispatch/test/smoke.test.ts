

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ClawDispatchFeature } from '../src/index.js';

describe('ClawDispatchFeature', () => {
  let fetchCalls: Array<{ url: string; method: string; body: any }>;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    fetchCalls = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : String(input);
      let body: any = null;
      if (init?.body) {
        try { body = JSON.parse(init.body); } catch { body = init.body; }
      }
      fetchCalls.push({ url: urlStr, method: init?.method || 'GET', body });
      return { status: 200, ok: true, json: async () => ({ ok: true }) } as any;
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('uses its explicit runtime identity instead of process-global session state', async () => {
    const feature = new ClawDispatchFeature({
      agentId: 'programming-helper',
      sessionId: 'second-session',
      serverOrigin: 'http://runtime.test',
    });

    await (feature as any).reportStatus((feature as any).getServerOrigin(), 'idle');

    assert.equal(fetchCalls.length, 1);
    assert.match(fetchCalls[0].url, /^http:\/\/runtime\.test\/protoclaw\/dispatch\/agent_status$/);
    assert.deepEqual(fetchCalls[0].body, {
      agentId: 'programming-helper',
      sessionId: 'second-session',
      status: 'idle',
    });
  });
});
