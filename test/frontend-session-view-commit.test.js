/**
 * SessionView 提交策略（session-view-commit.js）与真实会话视图边界的对接。
 *
 * P4 T2 起 session-view-state / session-view-commit-host 都是 ESM：classic 相只剩
 * app-core 的状态键注册面，域模块在模块相真实求值（桥键装到同一个沙箱 window 上，
 * 用例里的 `ctx.x` 调用因此与迁移前同义）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

test('ESM commit host rejects stale visits without effects while preserving newer input and model fields', async () => {
  await withP2EsmCase({
    label: 'session-view-commit',
    classic: (sandbox) => {
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      sandbox.run("currentRuntimeAgentId = 'runtime'; focusedAgentId = 'host';");
      prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
    },
  }, async (c) => {
    const ctx = c.sandbox;
    const { module } = { module: await c.load('public/src/modules/session-view-commit-host.js') };
    ctx.applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'a' } });
    const beforeModule = ctx.captureSessionViewToken();
    let callbacks = 0;
    assert.equal(module.commitSessionViewPatch(beforeModule, { messages: [{ content: 'first' }] }, () => { callbacks++; }), true);
    assert.equal(ctx.currentMessages[0].content, 'first');
    assert.equal(callbacks, 1, 'the observer must see a valid commit before checking rejected commits');
    const oldVisit = ctx.captureSessionViewToken();
    ctx.applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'b' } });
    ctx.applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'a' } });
    const messages = ctx.currentMessages;
    assert.equal(module.commitSessionViewPatch(oldVisit, { messages: [{ content: 'stale' }] }, () => { callbacks++; }), false);
    assert.strictEqual(ctx.currentMessages, messages);
    assert.equal(callbacks, 1, 'a stale transaction cannot run its UI callback');

    ctx.applySessionViewPatch({ overview: { modelRevision: 2, modelName: 'current', usage: 10 } });
    const token = ctx.captureSessionViewToken();
    const latestRequests = [{ requestId: 'new-lease' }];
    ctx.applySessionViewPatch({ inputRequests: latestRequests });
    assert.equal(module.commitSessionViewPatch(token, {
      messages: [{ content: 'accepted' }], inputRequests: [{ requestId: 'old-lease' }],
      overview: { modelRevision: 1, modelName: 'old', usage: 20 },
    }, ({ previous, current }) => {
      assert.strictEqual(previous.messages, messages);
      assert.equal(current.messages[0].content, 'accepted');
      assert.strictEqual(current.inputRequests, latestRequests);
      assert.equal(current.overview.modelName, 'current');
      callbacks++;
    }), true);
    assert.equal(ctx.currentOverviewSnapshot.usage, 20, 'fresh non-model fields survive model revision filtering');
    assert.equal(ctx.currentOverviewSnapshot.modelRevision, 2);
    assert.strictEqual(ctx.currentInputRequests, latestRequests);
    assert.equal(callbacks, 2);
    assert.throws(() => module.commitSessionViewState(token, null), /synchronous apply function/);
    assert.throws(() => module.commitSessionViewPatch(token, {}, null), /afterCommit must be a function/);
  });
});

test('synchronous input and identity observers see the new baseline and a usable token', async () => {
  const observations = [];
  let ctx;
  const observe = (source) => observations.push({ source,
    view: ctx.readCurrentSessionViewState(), token: ctx.captureSessionViewToken() });
  await withP2EsmCase({
    label: 'session-view-publication',
    globals: {
      CustomEvent: class { constructor(type) { this.type = type; } },
      dispatchEvent(event) { if (event.type === 'claw:session-view-changed') observe('event'); return true; },
      notifyInputSurfaceChanged() { observe('input'); },
    },
    classic: (sandbox) => {
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      sandbox.run("currentRuntimeAgentId = 'runtime'; focusedAgentId = 'host';");
      prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
    },
  }, async (c) => {
    ctx = c.sandbox;
    const commit = await c.load('public/src/modules/session-view-commit-host.js');
    const a = { agentId: 'host', sessionId: 'a' };
    const b = { agentId: 'host', sessionId: 'b' };
    ctx.applySessionViewPatch({ identity: a, messages: [{ content: 'A' }],
      inputRequests: [{ requestId: 'a' }], overview: { modelName: 'old model' }, connected: true });
    const previousVisit = ctx.captureSessionViewToken();
    observations.length = 0;
    const messages = [{ content: 'B' }];
    ctx.applySessionViewPatch({ identity: b, messages, sessionMeta: { sessionId: 'b' } });
    assert.deepEqual(observations.map(row => row.source).sort(), ['event', 'input']);
    for (const { view, token } of observations) {
      assert.equal(view.identity.sessionId, 'b');
      assert.strictEqual(view.messages, messages);
      assert.equal(view.inputRequests.length, 0);
      assert.equal(view.sessionMeta.sessionId, 'b');
      assert.notEqual(view.overview.modelName, 'old model');
      assert.equal(view.connected, false);
      assert.equal(commit.isSessionViewTokenCurrent(token), true);
    }
    const empty = [];
    ctx.applySessionViewPatch({ identity: a, messages: empty });
    assert.strictEqual(ctx.readCurrentSessionViewState().messages, empty, 'known empty baseline survives');
    assert.equal(commit.commitSessionViewPatch(previousVisit, { messages: [{ content: 'stale A' }] }), false);
    assert.strictEqual(ctx.readCurrentSessionViewState().messages, empty);
  });
});

test('applySessionViewPatch broadcasts claw:session-view-changed only when the effective identity changes', async () => {
  const events = [];
  await withP2EsmCase({
    label: 'session-view-changed-event',
    globals: {
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      dispatchEvent(event) { events.push(event); return true; },
    },
    classic: (sandbox) => {
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      sandbox.run("currentRuntimeAgentId = 'runtime'; focusedAgentId = 'host';");
      prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
    },
  }, async (c) => {
    const ctx = c.sandbox;
    ctx.applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'a' } });
    ctx.applySessionViewPatch({ messages: [] });
    ctx.applySessionViewPatch({ identity: { agentId: 'host', sessionId: 'b' } });
    const changed = events.filter(event => event.type === 'claw:session-view-changed');
    assert.equal(changed.length, 2, 'identity transitions broadcast once each; same-identity content updates stay silent');
    assert.deepEqual(
      changed.map(event => ({ agentId: event.detail.identity?.agentId, sessionId: event.detail.identity?.sessionId })),
      [{ agentId: 'host', sessionId: 'a' }, { agentId: 'host', sessionId: 'b' }],
    );
  });
});
