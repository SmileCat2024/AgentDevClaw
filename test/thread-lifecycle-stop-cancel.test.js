import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createThreadControl } from '../server/thread-control/thread-controller.js';
import { createThreadLifecycleService } from '../server/thread-control/thread-lifecycle.js';

test('stop cancellation immediately closes pending and delivered thread command mirrors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stop-thread-mirror-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const control = createThreadControl({ rootDir: root });
  const thread = await control.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } });
  const pending = await control.core.appendCommand({
    threadId: thread.threadId, text: 'staged pending', idempotencyKey: 'pending-1',
  });
  const delivered = await control.core.appendCommand({
    threadId: thread.threadId, text: 'delivered mirror', idempotencyKey: 'delivered-1',
  });
  // 已投递但尚未确认消费的镜像：正常只在下次线程写操作时才由
  // reconcileCommandJournal 惰性收口，停止回执不能等那一次写。
  await control.core.store.update(thread.threadId, draft => {
    const command = draft.commands.find(entry => entry.commandId === delivered.command.commandId);
    command.status = 'delivered';
    return draft;
  });

  const lifecycle = createThreadLifecycleService({ control });
  const cancelled = await lifecycle.cancelCommandsForStop(
    `thread:${thread.threadId}`,
    [pending.command.commandId, delivered.command.commandId, 'missing-command'],
  );
  assert.equal(cancelled, 2);

  const record = await control.core.getThread(thread.threadId);
  const pendingMirror = record.commands.find(entry => entry.commandId === pending.command.commandId);
  const deliveredMirror = record.commands.find(entry => entry.commandId === delivered.command.commandId);
  assert.equal(pendingMirror.status, 'cancelled');
  assert.equal(deliveredMirror.status, 'cancelled');
  assert.equal(deliveredMirror.lastReason, 'cancelled_by_interrupt');
  assert.equal(
    await lifecycle.cancelCommandsForStop('session:["coder","s1"]', [pending.command.commandId]),
    0,
    '非线程会话的输入不进入线程命令镜像',
  );
});
