import test from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

// Exercise the production module graph and real SessionView patch mechanism.
// P4 T2 起 session-view-state 是 ESM：classic 相只留 app-core 的状态键注册面，
// 域模块在模块相求值后经桥键（applySessionViewPatch / readCurrentSessionViewState）
// 读写同一份 owner 状态。
//
// 阅读位置不属于视图缓存（ADR-0064）：条目只承载会话正文，跟随模式与锚点都由
// chat-viewport 的到达动作设定。本用例钉住这条边界。
test('cache restores the session body with identity and bounded eviction, without touching follow mode', async () => {
  const events = [];
  let sandbox = null;
  await withP2EsmCase({
    label: 'runtime-view-cache',
    classic: (caseSandbox) => {
      sandbox = caseSandbox;
      prepareEsmModules(caseSandbox, APP_CORE_DOMAIN);
      prepareEsmModules(caseSandbox, SESSION_VIEW_DOMAIN);
    },
    globals: {
      getCurrentAgentRecord: () => ({ id: 'host' }),
      notifyInputSurfaceChanged: () => events.push({
        follow: sandbox.createP2BootstrapChatSurfaceHost().followLatestEnabled, view: sandbox.readCurrentSessionViewState(),
      }),
    },
  }, async (c) => {
    const ctx = c.sandbox;
    const { module } = { module: await c.load('public/src/modules/runtime-view-cache-host.js') };
    assert.equal(typeof module.restoreRuntimeFromCache, 'function');
    ctx.run(`currentRuntimeAgentId = 'runtime'; focusedAgentId = 'host';
      applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'a' } });
      applySessionViewPatch({ messages: [{ role: 'assistant', content: 'A' }],
        inputRequests: [{ requestId: 'a' }] });`);
    ctx.createP2BootstrapChatSurfaceHost().followLatestEnabled = false;
    const messages = ctx.currentMessages;
    module.saveCurrentRuntimeToCache('runtime', 'host:host|session:a');
    ctx.run(`applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'b' } });`);
    ctx.createP2BootstrapChatSurfaceHost().followLatestEnabled = true;
    events.length = 0;
    const restored = module.restoreRuntimeFromCache('runtime', 'host:host|session:a');
    assert.strictEqual(restored, true, 'restoration is not a Promise');
    assert.strictEqual(ctx.currentMessages, messages);
    assert.equal(ctx.run('readCurrentSessionViewState().identity.sessionId'), 'a');
    assert.equal(ctx.currentInputRequests[0].requestId, 'a');
    assert.equal(events.length, 1, 'the input observer never sees an intermediate empty view');
    // The entry saved follow mode false, but restoring a body must not drive the
    // viewport: follow mode stays as the arrival action left it.
    assert.equal(events[0].follow, true, 'cache restore leaves follow mode alone');
    assert.equal(events[0].view.identity.sessionId, 'a');
    assert.strictEqual(events[0].view.messages, messages);
    assert.equal(events[0].view.inputRequests[0].requestId, 'a');
    assert.equal(module.restoreRuntimeFromCache('other-runtime', 'host:host|session:a'), false);
    assert.equal(module.restoreRuntimeFromCache('runtime', 'host:host|session:a'), false, 'collision evicts invalid entry');

    for (let i = 0; i < 5; i++) {
      module.saveCurrentRuntimeToCache('runtime', `host:host|session:${i}`);
    }
    assert.equal(module.restoreRuntimeFromCache('runtime', 'host:host|session:0'), false);
    assert.equal(module.restoreRuntimeFromCache('runtime', 'host:host|session:1'), true);
    module.clearAgentRuntimeCache('unrelated');
    assert.equal(module.restoreRuntimeFromCache('runtime', 'host:host|session:1'), true);
    module.clearAgentRuntimeCache('runtime');
    assert.equal(module.restoreRuntimeFromCache('runtime', 'host:host|session:1'), false);
    module.saveCurrentRuntimeToCache('runtime', 'runtime:runtime');
    module.clearAgentRuntimeCache();
    assert.equal(module.restoreRuntimeFromCache('runtime', 'runtime:runtime'), false);
  });
});
