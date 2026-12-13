/**
 * 线程记录终态 → 宿主输入账本 对账（B7）。
 *
 * 框架与账本各记一本账。框架的 reconcileCommandJournal 只做「账本 → 线程
 * 记录」，反方向由宿主负责。账本按入箱顺序放行领取（claimInput：队首需要
 * 提供而提供给的不是当前代 → not-offered），一条线程记录已终态、账本仍
 * pending 的指令会永久占住队头，其后所有输入都领取不到。
 *
 * 真实事故：接续失败后，接续恢复指令被框架作废（failed，
 * succession_precondition_violation），账本行停在 pending 且从未提供，用户
 * 之后的输入在界面记为已送达，运行时收不到。
 *
 * 用真实 createThreadControl（真实 WorkThread / ThreadStore）与真实账本；
 * 作废走框架真实投递路径（不手改线程记录）。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkThreadRuntimeBridge, WorkThreadCommandStatus } from '@agentdevjs/core';
import { createThreadControl, bridgeParamsToSubmitTurnArgs } from '../server/thread-control/thread-controller.js';
import { openManualStopLedger } from '../server/manual-stop-ledger.js';
import { createManualStopInputAuthority } from '../server/manual-stop-input-authority.js';
import { createThreadLifecycleService } from '../server/thread-control/thread-lifecycle.js';
import { createDeliveryConsumer } from '../server/thread-control/delivery-consumer.js';
import { setupThreadRoutes } from '../server/thread-control/thread-routes.js';

let base = null;
before(() => { base = mkdtempSync(path.join(os.tmpdir(), 'claw-ledger-settled-')); });
after(async () => { if (base) await fs.rm(base, { recursive: true, force: true }); });

function commandsById(record) {
  return Object.fromEntries((record.commands || []).map((command) => [command.commandId, command]));
}

// 与生产装配同形：consumer 投递后对账（server.js 的 setCommandReconciler）。
async function openLedgerControl(t, dir) {
  const ledger = openManualStopLedger(dir);
  let closed = false;
  t.after(() => { if (!closed) { ledger.close(); closed = true; } });
  const authority = createManualStopInputAuthority(ledger);
  let mailbox;
  const control = createThreadControl({
    rootDir: path.join(dir, 'threads'),
    commandJournal: authority.commandJournal,
    bridge: new WorkThreadRuntimeBridge({
      enabled: true,
      resolveRuntimeViewerId: () => 'viewer-s1',
      submitTurn: async params => mailbox.submit(bridgeParamsToSubmitTurnArgs(params)),
    }),
  });
  const core = control.core;
  const lifecycle = createThreadLifecycleService({ control });
  const consumer = createDeliveryConsumer(core, {
    afterDeliver: threadId => lifecycle.reconcileSettledCommands(threadId),
  });
  return {
    ledger, control, core, lifecycle, consumer,
    close: () => { if (!closed) { ledger.close(); closed = true; } },
    bind(threadId, runtimeInstanceId) {
      const scope = `thread:${threadId}`;
      const binding = { runtimeInstanceId, sessionId: 's1', headGeneration: 1 };
      const { epoch } = ledger.bind(scope, ledger.readBinding(scope)?.epoch ?? 0, binding);
      mailbox = authority.forBinding(scope, epoch, binding, { threadId }).mailbox;
      return { mailbox, runtimeInstanceId, epoch, scope };
    },
  };
}

// 与框架播种接续恢复指令同一形状（workthread/core.ts：kind / source /
// 幂等键 = succession:<线程>:<来源会话>）。
function recoveryCommand(threadId, text = '上下文已精简接续，请继续') {
  return { threadId, kind: 'system_continuation', source: 'thread-succession',
    idempotencyKey: `succession:${threadId}:s1`, text };
}

describe('线程记录终态同步到宿主输入账本', () => {
  it('接续恢复指令被作废后，投递后对账取消账本行，其后的输入可领取', async t => {
    const env = await openLedgerControl(t, await fs.mkdtemp(path.join(base, 'void-')));
    const threadId = (await env.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } })).threadId;
    const { mailbox, runtimeInstanceId, epoch, scope } = env.bind(threadId, 'runtime-1');
    const recovery = (await env.core.appendCommand(recoveryCommand(threadId))).command;
    const hello = (await env.core.appendCommand({ threadId, text: '你好', source: 'ui' })).command;

    // 真实作废路径：接续失败后 head 没有推进，恢复指令的前提不成立。
    // 这里直接投递、不经对账，复现缺陷落盘形态。
    const delivery = await env.core.deliverPendingCommands(threadId);
    assert.equal(delivery.results.find(r => r.commandId === recovery.commandId)?.reason, 'succession_precondition_violated');
    const record = commandsById(await env.core.getThread(threadId));
    assert.equal(record[recovery.commandId].status, WorkThreadCommandStatus.FAILED);
    assert.equal(record[hello.commandId].status, WorkThreadCommandStatus.DELIVERED);

    // 缺陷形态：线程记录已终态，账本行仍待处理且从未提供，占住队头。
    assert.equal(env.ledger.readInput(scope, recovery.commandId).state, 'pending');
    assert.equal(env.ledger.needsOffer(scope, epoch, recovery.commandId), true);
    assert.equal(mailbox.claim({ runtimeInstanceId, turnId: 'turn-1', idle: true }), null,
      '已提供给当前代的输入被队头的作废指令挡住');

    await env.consumer.consume(threadId);

    assert.equal(env.ledger.readInput(scope, recovery.commandId).state, 'cancelled');
    assert.equal(env.ledger.readInputPayload(scope, recovery.commandId).archiveCancellation?.reason,
      'succession_precondition_violated');
    assert.equal(mailbox.claim({ runtimeInstanceId, turnId: 'turn-1', idle: true })?.id, hello.commandId);
  });

  it('显式投递端点绕过 consumer，同样在投递后对账', async t => {
    const env = await openLedgerControl(t, await fs.mkdtemp(path.join(base, 'route-')));
    const threadId = (await env.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } })).threadId;
    const { mailbox, runtimeInstanceId } = env.bind(threadId, 'runtime-1');
    const recovery = (await env.core.appendCommand(recoveryCommand(threadId))).command;
    const hello = (await env.core.appendCommand({ threadId, text: '你好', source: 'ui' })).command;

    const routes = {};
    const app = {
      get: (pattern, ...handlers) => { routes[`GET ${pattern}`] = handlers; },
      post: (pattern, ...handlers) => { routes[`POST ${pattern}`] = handlers; },
    };
    setupThreadRoutes(app, { json: () => () => {} }, { control: env.control, lifecycle: env.lifecycle });
    const handlers = routes['POST /protoclaw/threads/:threadId/deliver'];
    assert.ok(handlers, 'deliver route is registered');
    const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; },
      json(data) { this.body = data; return this; } };
    await handlers[handlers.length - 1]({ params: { threadId }, body: {}, query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.results.find(r => r.commandId === recovery.commandId)?.reason, 'succession_precondition_violated');
    assert.equal(mailbox.claim({ runtimeInstanceId, turnId: 'turn-1', idle: true })?.id, hello.commandId);
  });

  it('启动对账修复存量分裂：重启本身不修复，对账后输入恢复可领取', async t => {
    const dir = await fs.mkdtemp(path.join(base, 'restart-'));
    const first = await openLedgerControl(t, dir);
    const threadId = (await first.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } })).threadId;
    first.bind(threadId, 'runtime-1');
    const recovery = (await first.core.appendCommand(recoveryCommand(threadId))).command;
    const hello = (await first.core.appendCommand({ threadId, text: '你好', source: 'ui' })).command;
    await first.core.deliverPendingCommands(threadId);
    const scope = `thread:${threadId}`;
    assert.equal(first.ledger.readInput(scope, recovery.commandId).state, 'pending');
    first.close();

    const next = await openLedgerControl(t, dir);
    const { mailbox, runtimeInstanceId } = next.bind(threadId, 'runtime-2');
    // 框架投递入口把已投给旧一代的输入重新提供给新 runtime。
    assert.equal((await next.core.deliverPendingCommands(threadId)).delivered, 1);
    assert.equal(mailbox.claim({ runtimeInstanceId, turnId: 'turn-1', idle: true }), null,
      '重启本身不修复：队头仍被作废指令占住');

    await next.lifecycle.reconcileArchivesOnStartup();

    assert.equal(next.ledger.readInput(scope, recovery.commandId).state, 'cancelled');
    assert.equal(mailbox.claim({ runtimeInstanceId, turnId: 'turn-1', idle: true })?.id, hello.commandId);
  });

  it('对账失败不改变投递结果，并留下告警', async () => {
    const warnings = [];
    const consumer = createDeliveryConsumer(
      { deliverPendingCommands: async () => ({ attempted: 1, delivered: 1 }), getThread: async () => null },
      {
        afterDeliver: async () => { throw new Error('database is locked'); },
        logger: { warn: message => warnings.push(message) },
      });
    assert.deepEqual(await consumer.consume('wt-x'), { attempted: 1, delivered: 1 });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ledger reconcile failed on thread wt-x: database is locked/);
  });
});
