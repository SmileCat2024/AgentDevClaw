/**
 * Tests for two P2 concerns from the f09eb007..HEAD diff:
 *
 * 1. withIMWorkspaceConfig — serialized read-modify-write promise queue.
 *    The core guarantee is that concurrent mutators execute sequentially,
 *    not interleaved. A rejection in one mutator must not break the chain.
 *    Uses the real createConfigSerializer from routes/im.js.
 *
 *    admin from dispatching tasks to itself (feedback loop prevention).
 *
 *    Test-only replication of the server.js runtime pattern.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createConfigSerializer } from '../server/routes/im.js';

// ══════════════════════════════════════════════════════════════════
// 1. withIMWorkspaceConfig serializer
// ══════════════════════════════════════════════════════════════════

/**
 * Creates a test serializer backed by an in-memory store.
 * Uses the real createConfigSerializer from routes/im.js as the engine,
 * with test-only instrumentation (execution log, store accessor) added.
 */
function createSerializer(initialConfig) {
  let store = JSON.parse(JSON.stringify(initialConfig));
  const executionLog = [];

  function read() {
    return Promise.resolve(JSON.parse(JSON.stringify(store)));
  }

  function write(config) {
    store = JSON.parse(JSON.stringify(config));
    return Promise.resolve();
  }

  // Use the real serializer engine from im.js
  const withConfigRaw = createConfigSerializer({ read, write });

  // Wrap to add execution logging (test-only instrumentation)
  function withConfig(mutator, label) {
    return withConfigRaw(async (config) => {
      executionLog.push(`${label}:start`);
      const shouldWrite = await mutator(config);
      executionLog.push(`${label}:end`);
      return shouldWrite;
    });
  }

  return {
    withConfig,
    getStore: () => store,
    getLog: () => executionLog,
  };
}

describe('withIMWorkspaceConfig serializer', () => {

  describe('sequential execution', () => {
    it('executes mutators in submission order', async () => {
      const ser = createSerializer({ counter: 0 });

      // Submit 3 operations concurrently
      const promises = [
        ser.withConfig((c) => { c.counter += 1; return true; }, 'A'),
        ser.withConfig((c) => { c.counter += 1; return true; }, 'B'),
        ser.withConfig((c) => { c.counter += 1; return true; }, 'C'),
      ];

      await Promise.all(promises);

      // All three increments should be applied
      assert.equal(ser.getStore().counter, 3);

      // Execution should be strictly sequential: A fully completes before B starts
      const log = ser.getLog();
      const aStart = log.indexOf('A:start');
      const aEnd = log.indexOf('A:end');
      const bStart = log.indexOf('B:start');
      assert.ok(aEnd < bStart, 'A:end should come before B:start');
    });

    it('no interleaving: each mutator sees the result of the previous', async () => {
      const ser = createSerializer({ lines: [] });

      await Promise.all([
        ser.withConfig((c) => {
          c.lines.push({ id: 'line1', value: 'A' });
          return true;
        }, 'op1'),
        ser.withConfig((c) => {
          // Should see line1 added by op1
          c.lines.push({ id: 'line2', value: 'B' });
          return true;
        }, 'op2'),
      ]);

      const store = ser.getStore();
      assert.equal(store.lines.length, 2);
      assert.equal(store.lines[0].id, 'line1');
      assert.equal(store.lines[1].id, 'line2');
    });
  });

  describe('write gating', () => {
    it('writes when mutator returns true', async () => {
      const ser = createSerializer({ x: 0 });
      await ser.withConfig((c) => { c.x = 10; return true; }, 'op');
      assert.equal(ser.getStore().x, 10);
    });

    it('does not write when mutator returns false', async () => {
      const ser = createSerializer({ x: 0 });
      await ser.withConfig((c) => { c.x = 10; return false; }, 'op');
      assert.equal(ser.getStore().x, 0);
    });

    it('does not write when mutator returns undefined', async () => {
      const ser = createSerializer({ x: 0 });
      await ser.withConfig((c) => { c.x = 10; }, 'op');
      assert.equal(ser.getStore().x, 0);
    });
  });

  describe('error resilience', () => {
    it('chain survives mutator rejection', async () => {
      const ser = createSerializer({ counter: 0 });

      // First operation throws
      const failingPromise = ser.withConfig(() => {
        throw new Error('mutator failed');
      }, 'fail');

      // The failing promise should reject
      await assert.rejects(failingPromise, /mutator failed/);

      // But subsequent operations should still work
      await ser.withConfig((c) => { c.counter += 1; return true; }, 'after');
      assert.equal(ser.getStore().counter, 1);
    });

    it('chain survives mutator returning rejected promise', async () => {
      const ser = createSerializer({ counter: 0 });

      await assert.rejects(
        ser.withConfig(async () => { throw new Error('async fail'); }, 'fail'),
        /async fail/,
      );

      await ser.withConfig((c) => { c.counter += 1; return true; }, 'after');
      assert.equal(ser.getStore().counter, 1);
    });

    it('multiple failures in a row do not break chain', async () => {
      const ser = createSerializer({ counter: 0 });

      for (let i = 0; i < 3; i++) {
        try {
          await ser.withConfig(() => { throw new Error(`fail ${i}`); }, `fail${i}`);
        } catch {}
      }

      await ser.withConfig((c) => { c.counter = 42; return true; }, 'success');
      assert.equal(ser.getStore().counter, 42);
    });
  });

  describe('read-only mutators', () => {
    it('mutator can read config without modifying', async () => {
      const ser = createSerializer({ lines: [{ id: 'l1', carrier: 'qq' }] });
      let observed = null;

      await ser.withConfig((c) => {
        observed = c.lines.length;
        return false;
      }, 'read');

      assert.equal(observed, 1);
      assert.equal(ser.getStore().lines.length, 1);
    });
  });
});
