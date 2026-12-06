import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';
import { createCoderJobExecutor } from '../server/coder-job-executor.js';
import { createCoderJobExecution } from '../scripts/coder-job-execution.js';

const threadId = 'coder';
const identity = { threadId, sessionId: 'coder-session', headGeneration: 1 };
const request = { targetThreadId: threadId, recipientThreadId: 'origin', requestKey: 'key', instruction: 'do the work' };
const supplement = { recipientThreadId: 'origin', targetThreadId: threadId, requestKey: 'more', instruction: 'also handle retries' };

async function withLedger(run) {
  const dir = mkdtempSync(join(tmpdir(), 'claw-job-supplement-'));
  const ledger = openCoderJobLedger(dir);
  try { return await run(ledger); }
  finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
}

// ADR-0063 2026-12-05 第二批 §3.3：工单尚未开始时受理的追加指令随首轮一起
// 下发。
test('a first start carries the batched supplements', async () => {
  await withLedger(async ledger => {
    const thread = { threadId, workspaceId: 'coder', status: 'open', headSessionId: identity.sessionId };
    const starts = [];
    const runtime = { id: 'runtime-A' };
    const core = { getThread: async () => thread, headGeneration: () => identity.headGeneration,
      store: { update: async (_id, fn) => fn(thread) } };
    ledger.submit(request);
    ledger.admitExecutionTarget({ targetThreadId: threadId, runtimeIdentity: 'runtime-A' });
    const { appended } = ledger.appendSupplement(supplement);
    assert.equal(appended.mode, 'batch');
    const host = createCoderJobExecutor({ ledger, core, archive: { isArchived: async () => false },
      getRuntime: () => runtime,
      wakeRuntime: async () => assert.fail('the head runtime is already online'),
      request: async (_runtime, msg) => {
        if (msg.operation === 'start') { starts.push(msg); return { ok: true }; }
        return { ok: true, meta: { runtimeIdentity: 'runtime-A', threadId,
          sessionId: identity.sessionId, headGeneration: identity.headGeneration, idle: true } };
      },
    });
    await host.scan();
    assert.equal(starts.length, 1);
    assert.equal(starts[0].resume, undefined);
    assert.deepEqual(starts[0].supplements, [{ supplementId: appended.supplementId, instruction: 'also handle retries' }]);
  });
});

// 续跑以已验证的检查点为前提，检查点只能由已启动的执行产生，批次追加指令
// 已经在接续前的对话里：续跑不再重发它们。
test('a resumed start does not replay batched supplements', async () => {
  await withLedger(async ledger => {
    const thread = { threadId, workspaceId: 'coder', status: 'open', headSessionId: 'second' };
    const starts = [];
    const runtime = { id: 'runtime-B' };
    const core = { getThread: async () => thread, headGeneration: () => 2,
      store: { update: async (_id, fn) => fn(thread) } };
    const { jobId } = ledger.submit(request);
    ledger.admitExecutionTarget({ targetThreadId: threadId, runtimeIdentity: 'runtime-A' });
    const { executionId } = ledger.claimNext({ targetThreadId: threadId, runtimeIdentity: 'runtime-A' });
    ledger.recordExecutionCheckpoint({ targetThreadId: threadId, runtimeIdentity: 'runtime-A', jobId,
      executionId, sessionId: 'first', generation: 1, checkpoint: 'stopped-checkpoint' });
    ledger.sealExecutionHandoff({ targetThreadId: threadId, predecessorIdentity: 'runtime-A', jobId,
      executionId, handoffId: 'handoff', checkpoint: 'stopped-checkpoint', successorIdentity: 'runtime-B',
      headTransition: { fromSessionId: 'first', toSessionId: 'second', fromGeneration: 1 } });
    const host = createCoderJobExecutor({ ledger, core, archive: { isArchived: async () => false },
      getRuntime: sessionId => (sessionId === 'second' ? runtime : null),
      wakeRuntime: async () => assert.fail('the successor runtime is already online'),
      request: async (_runtime, msg) => {
        if (msg.operation === 'start') { starts.push(msg); return { ok: true }; }
        return { ok: true, meta: { runtimeIdentity: 'runtime-B', threadId,
          sessionId: 'second', headGeneration: 2, idle: true } };
      },
    });
    await host.scan();
    assert.equal(starts.length, 1);
    assert.equal(starts[0].resume, true);
    assert.equal('supplements' in starts[0], false);
  });
});

// §3.4：工单轮与普通轮一样在步骤边界消费会话输入，不再关闭消费。
test('job turns leave queued-input consumption enabled', () => {
  const turns = [];
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => ({ status: 'idle' }), enqueue: turn => { turns.push(turn); return { id: turn.id }; } },
    registerReport: async () => {} });
  assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
  assert.equal('consumeQueuedInputs' in turns[0], false);
  assert.equal(turns[0].deferOnDenied, false, 'execution order is still not deferred on denial');
  // Shell wakeup turns use the same seam.
  execution.onCallFinished({ id: 'execution', status: 'completed',
    outcome: { pendingWakeups: [{ source: 'shell', id: 'task', workScope: 'execution' }] } });
  execution.deliverWakeup({ eventId: 'event', workScope: 'execution', text: 'Shell exited' });
  assert.equal('consumeQueuedInputs' in turns.at(-1), false);
});

// §3.4：首轮文本在原文本后追加批次追加指令，按受理顺序编号。
test('the first turn text appends batched supplements in order', () => {
  const turns = [];
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => ({ status: 'idle' }), enqueue: turn => { turns.push(turn); return { id: turn.id }; } },
    registerReport: async () => {} });
  const supplements = [{ supplementId: 's1', instruction: 'first extra' }, { supplementId: 's2', instruction: 'second extra' }];
  assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'base instruction', supplements }).ok, true);
  assert.equal(turns[0].text, 'base instruction\n\n'
    + '追加指令（与上面的指令属于同一张工单，一并完成，不需要单独回复确认）：\n'
    + '1. first extra\n2. second extra');
});

test('a resumed first turn text never carries batched supplements', () => {
  const turns = [];
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => ({ status: 'idle' }), enqueue: turn => { turns.push(turn); return { id: turn.id }; } },
    registerReport: async () => {} });
  assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'base instruction', resume: true,
    supplements: [{ supplementId: 's1', instruction: 'should not appear' }] }).ok, true);
  // 续跑正文在 ADR-0063 2026-12-06 修订里多了一句「后台命令已随会话停止」，
  // 这里只锁本用例的契约：是续跑指令、带着原指令、不带批次追加指令。
  assert.match(turns[0].text, /^继续此前的任务。/);
  assert.match(turns[0].text, /原指令：base instruction$/);
  assert.doesNotMatch(turns[0].text, /should not appear/);
  assert.doesNotMatch(turns[0].text, /追加指令/);
});

// 形状不对的追加指令按非法授权拒绝，不猜测、不静默丢弃。
test('a malformed supplements payload is rejected as an invalid grant', () => {
  for (const supplements of [null, 'supplements', [{}], [{ supplementId: 's1' }],
    [{ supplementId: '', instruction: 'text' }], [{ supplementId: 's1', instruction: '  ' }]]) {
    const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
      arbiter: { getStatus: () => ({ status: 'idle' }), enqueue: () => assert.fail('rejected grants start no turn') },
      registerReport: async () => {} });
    const result = execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
      executionId: 'execution', jobId: 'job', instruction: 'work', supplements });
    assert.equal(result.error, 'coder_job_invalid_grant', JSON.stringify(supplements));
    assert.equal(execution.inspect().meta.activeExecutionId, null);
  }
});
