import test from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules } from './p2-classic-hosts.js';

/**
 * call-interrupt 同步引擎：production owner 是 app-core 的 bootstrap IIFE（P4 T5 起
 * 在模块相求值）。四个 `call-interrupt` 桥键都读写 app-core 的
 * `_interruptSuppression` 容器；容器本身是 app-core 的模块导出，用例直接从那里取。
 */
const caseOptions = () => ({
  classic: (sandbox) => prepareEsmModules(sandbox, APP_CORE_DOMAIN),
});

/** app-core 的中断抑制容器（与 bootstrap IIFE 里的 policy 同一份 Map）。 */
const interruptSuppression = (c) => c.window.__esmDomain.appCore._interruptSuppression;

test('interrupting never expires by time and only a known newer call releases it', async () => {
  await withP2EsmCase(caseOptions(), async (c) => {
    const pending = interruptSuppression(c);
    pending.clear();

    c.window.markInterruptPending('one', 1000);
    for (const observed of [undefined, 0, -1, NaN, 999, 1000]) {
      assert.equal(c.window.isInterruptSuppressed('one', observed), true);
    }
    assert.equal(c.window.isInterruptSuppressed('two', 2000), false);
    assert.equal(c.window.isInterruptSuppressed('one', 1001), false);
    assert.equal(pending.has('one'), false);
    c.window.markInterruptPending('one');
    assert.equal(c.window.isInterruptSuppressed('one', 2000), true, 'unknown interrupted call cannot be compared');
    c.window.clearInterruptSuppression('two');
    assert.equal(c.window.isInterruptSuppressed('one'), true);
    c.window.clearInterruptSuppression('one');
    assert.equal(c.window.isInterruptSuppressed('one'), false);
  });
});

test('notification call identity accepts positive timestamps and prioritizes runtime fields', async () => {
  await withP2EsmCase(caseOptions(), async (c) => {
    assert.equal(c.window.getNotificationCallStartedAt({ runtime: { callStartedAt: '12' }, callStartedAt: 30 }), 12);
    assert.equal(c.window.getNotificationCallStartedAt({ callStartedAt: 30 }), 30);
    for (const value of [null, -1, 0, 'bad', Infinity]) {
      assert.equal(c.window.getNotificationCallStartedAt({ callStartedAt: value }), 0);
    }
  });
});

test('ESM adapter and classic owner share the original const Map', async () => {
  await withP2EsmCase(caseOptions(), async (c) => {
    const original = interruptSuppression(c);
    original.set('early', { callStartedAt: 10 });
    const module = await c.load('public/src/modules/call-interrupt-host.js');
    assert.equal(typeof c.window.isInterruptSuppressed, 'function', 'classic bridge key is the production owner');
    assert.equal(module.isInterruptSuppressed('early', 10), true);
    assert.equal(c.window.isInterruptSuppressed('early', 10), true, 'classic reads the same owner');
    original.delete('early');
    assert.equal(module.isInterruptSuppressed('early', 10), false);
    module.markInterruptPending('later', 20);
    assert.equal(original.get('later').callStartedAt, 20);
    assert.equal(c.window.isInterruptSuppressed('later', 20), true);
    assert.strictEqual(interruptSuppression(c), original, 'app-core 的导出就是引擎持有的容器');
  });
});
