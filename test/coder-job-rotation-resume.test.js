// 换会话不中断工单（ADR-0063 2026-12-06 修订）。
//
// 装配与生产一致：真实 Agent、真实 CallArbiter、真实账本、真实 WorkThread
// 换头提交。只替换模型回复、后台命令是否存活与后台待唤醒清单——这三样是
// 现场的「工况」，不是被测逻辑。
//
// 生产的自动接续顺序（local-features/context-guard）：
//   1. 观察到用量越线：立刻 clearQueued(reason, { cause: 'context_rotation' })
//      —— 同步清空排队中的轮次；
//   2. 步骤边界 interruptActive(reason, { cause: 'context_rotation' })：本步已发出
//      的工具调用执行完之后才撤销本轮继续权；
//   3. 本轮完全结束后通知宿主换会话：停旧会话（先要检查点）→ 起新会话 →
//      提交换头。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@agentdevjs/core';
import { CallArbiter } from '../server/call-arbiter.js';
import { createCoderJobExecution } from '../scripts/coder-job-execution.js';
import { createCoderJobExecutor } from '../server/coder-job-executor.js';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';
import { commitThreadHead } from '../server/thread-control/thread-integration.js';
import { makeThreadEnv, startCoderThread } from './t007-helpers.js';

const RECIPIENT = 'origin-thread';
const TRIP_REASON = 'Context threshold reached: 250000 input tokens (limit 250000).';

function label(job) {
  return `${job.state}${job.uncertainty ? `（${job.uncertainty}）` : ''}${job.result ? `（${job.result.outcome}）` : ''}`;
}

/** 收尾用的预算上限：竞速胜出的正常分支必须清掉兜底定时器。 */
async function withinBudget(promise, ms = 2000) {
  let timer;
  const guard = new Promise(resolve => { timer = setTimeout(resolve, ms); });
  try { return await Promise.race([promise, guard]); } finally { clearTimeout(timer); }
}

/** 同上，但超时按失败处理：用于「等某个动作开始」这类前置条件。 */
function startedWithin(promise, ms, message) {
  let timer;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function createRig(t) {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-rotation-'));
  const env = makeThreadEnv({ baseDir, suffix: 'threads' });
  const ledger = openCoderJobLedger(join(baseDir, 'coder'));
  const runtimes = new Map();
  const errors = [];
  const { threadId, headGeneration } = await startCoderThread(env, 'first');
  let host;
  let jobId = null;

  // 真实的 Agent 在步骤之间会向服务端取排队输入；这里一律回答「没有」。
  t.mock.method(globalThis, 'fetch', async url => String(url).endsWith('/dequeue-input')
    ? Response.json({ input: null })
    : new Response(null, { status: 204 }));

  /** 一个 Coder 会话进程：真实 Agent + 真实仲裁器 + 真实的工单执行逻辑。 */
  function makeRuntime(sessionId, generation) {
    const script = [];
    const world = { liveBackground: false, pendingWakeups: [] };
    const agent = new Agent({ llm: { chat: async () => {
      const handler = script.shift();
      const reply = handler ? await handler() : '工作已完成';
      return typeof reply === 'string' ? { content: reply } : reply;
    } } });
    agent.setRuntimeInputIdentity({ threadId, sessionId, headGeneration: generation });
    agent.registerPendingWorkProvider('shell', () => world.pendingWakeups);
    const runtime = { sessionId, generation, agent, script, world, settled: [], turns: [],
      startMarks: new Map(), tripped: false, effects: [], releases: new Set(), checkpointAsked: 0 };
    const arbiter = new CallArbiter(agent, {
      runInTurn: (envelope, run) => runtime.execution.runInTurn(envelope, run),
      // 保持真实仲裁器，但不向真实宿主发请求。
      turnControl: { permitSegment: async () => 'permitted', finishTurn: async () => 'finished' },
    });
    runtime.arbiter = arbiter;
    const execution = createCoderJobExecution({ agent, arbiter,
      hasLiveBackground: () => world.liveBackground, persist: async () => {},
      tracksProcesses: () => true,
      registerReport: report => host.registerReport(runtime, report) });
    // 包一层只为记录「宿主向这个会话要过检查点」，行为原样转给真实实现。
    runtime.execution = Object.freeze({ ...execution,
      checkpoint: input => { runtime.checkpointAsked += 1; return execution.checkpoint(input); } });
    // 每一轮开跑时记下「越线了没有」：越线之后是否还为工单开出新轮次由此观察。
    arbiter.on('callStarted', turn => {
      runtime.startMarks.set(turn.id, { source: turn.source, afterTrip: runtime.tripped === true });
    });
    arbiter.on('callFinished', turn => {
      runtime.turns.push({ ...runtime.startMarks.get(turn.id), source: turn.source,
        status: turn.status, interruptedBy: turn.interruptedBy ?? null });
      runtime.settled.push(`${turn.source}:${turn.status}${turn.interruptedBy ? `<-${turn.interruptedBy}` : ''}`);
      runtime.effects.push(runtime.execution.onCallFinished(turn));
    });
    return runtime;
  }

  host = createCoderJobExecutor({ ledger, core: env.core, archive: env.archive,
    getRuntime: sessionId => runtimes.get(sessionId) ?? null,
    wakeRuntime: async () => ({ ok: false }),
    request: (runtime, message) => runtime.execution[message.operation](message),
    onError: error => errors.push(String(error?.message || error)),
  });

  let current = makeRuntime('first', headGeneration);
  runtimes.set('first', current);

  const rig = {
    ledger, errors,
    get threadId() { return threadId; },
    get jobId() { return jobId; },
    get current() { return current; },
    state: () => ledger.get(jobId),
    /** 派一张工单给旧会话。调用前先用 holdNextTurn() / background() 摆好现场。 */
    async dispatchJob(instruction = '把活干完') {
      ({ jobId } = ledger.submit({ targetThreadId: threadId, recipientThreadId: RECIPIENT,
        requestKey: 'rotation', instruction }));
      await host.scan();
      await host.tick(threadId);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ledger.get(jobId).state, 'running', 'the old session takes the job');
      return jobId;
    },
    /**
     * 让接下来的一轮停在「模型正在出结果」的状态，直到 release 放开。
     * release.started 在模型调用真正开始后兑现：轮次「开跑」与「调用模型」之间有
     * 异步间隙，要在这一轮在途时做动作（例如越线、换会话）必须先等它。
     */
    holdNextTurn(runtime = current) {
      const gate = Promise.withResolvers();
      const entered = Promise.withResolvers();
      runtime.script.push(() => { entered.resolve(); return gate.promise; });
      const release = (text = '做到一半') => { gate.resolve({ content: text }); runtime.releases.delete(release); };
      // 等待点只在用例主动 await 时才生效：没人 await 时不会留下悬空的拒绝。
      release.started = () => startedWithin(entered.promise, 3000, '前置不成立：等不到模型调用开始');
      runtime.releases.add(release);
      return release;
    },
    async waitTurnStart(runtime = current) {
      for (let round = 0; round < 500 && !runtime.arbiter.getStatus().activeEnvelopeId; round++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.ok(runtime.arbiter.getStatus().activeEnvelopeId, '前置不成立：等不到轮次跑起来');
    },
    /** 等这个会话里正在跑的轮次结束，并等它的收尾处理做完。 */
    async settle(runtime = current) {
      const active = runtime.arbiter.getStatus().activeEnvelopeId;
      if (active) await runtime.arbiter.waitForCompletion(active);
      while (runtime.effects.length > 0) await Promise.all(runtime.effects.splice(0));
    },

    /** 上下文到阈值：守卫第 1、2 步的净效果一次做完（清队列 + 撤销本轮继续权）。 */
    trip(runtime = current) {
      runtime.tripped = true;
      runtime.arbiter.interruptActive(TRIP_REASON, { cause: 'context_rotation' });
      runtime.agent.interrupt('context_rotation');
    },
    /**
     * 生产里越线的实际时刻：守卫在模型回复到达之后、从回复的用量里观察到越线，
     * 到步骤边界（这条回复的工具调用执行完）才撤销本轮继续权。这里的回复不带
     * 工具调用，所以越线时刻直接完成交接，然后带着回复照常走下去。
     */
    tripOnNextReply(runtime = current, content = '普通轮次的回复') {
      runtime.script.push(() => {
        runtime.tripped = true;
        runtime.arbiter.interruptActive(TRIP_REASON, { cause: 'context_rotation' });
        runtime.agent.interrupt('context_rotation');
        return { content };
      });
    },
    /** 越线之后才开跑的轮次：旧会话不该再为这张工单开新轮次。 */
    turnsStartedAfterTrip: (runtime = current) => runtime.turns.filter(turn => turn.afterTrip),
    background: (alive, runtime = current) => { runtime.world.liveBackground = alive; },
    pendingWakeups: (list, runtime = current) => { runtime.world.pendingWakeups = list; },
    shellScope: (runtime = current) => runtime.execution.inspect().meta.activeExecutionId,
    /** 后台任务结束，提醒送进会话。工单还在执行时，这个提醒排成该工单自己的唤醒轮。 */
    wakeByShell(runtime = current) {
      runtime.execution.deliverWakeup({ eventId: `bg-${runtime.settled.length + 1}`,
        workScope: runtime.execution.inspect().meta.activeExecutionId,
        text: '后台命令跑完了', workIds: ['bg-1'] });
    },
    /** 试一次后台唤醒，被拒收时返回 false（生产里 deliver 抛错由 Shell 记为未送达）。 */
    tryWakeByShell(runtime = current) {
      try { rig.wakeByShell(runtime); return true; } catch { return false; }
    },
    ordinaryTurn: (runtime = current) => runtime.arbiter.enqueue({ source: 'test', text: '普通轮次' }),
    /** 守卫通知宿主之后，宿主做的第一件事：登记「要换会话了」。 */
    beginHandoff: (runtime = current) => env.core.beginSessionHandoff({ threadId,
      fromSessionId: runtime.sessionId, reason: 'summary' }),
    /** 宿主收到接续通知后的完整换会话。 */
    async rotate() {
      const old = current;
      const begun = await rig.beginHandoff(old);
      await host.retireRuntime(old, { forSuccession: true });
      runtimes.delete(old.sessionId);
      old.execution.close();
      await withinBudget(old.arbiter.close('session retired').catch(() => {}));
      host.confirmSessionExit(old, await old.execution.drainedOnClose());
      current = makeRuntime('second', headGeneration + 1);
      runtimes.set('second', current);
      await commitThreadHead({ core: env.core, board: env.board, agentId: 'coder', threadId,
        fromSessionId: old.sessionId, toSessionId: current.sessionId, expectedRevision: begun.revision,
        endKind: 'summary', coderJobHandoff: host, allowJobResume: true });
      for (let round = 0; round < 2; round++) { await host.scan(); await host.tick(threadId); }
      return { job: ledger.get(jobId), executionId: current.execution.inspect().meta.activeExecutionId };
    },
    /** 新 head 把自己手上的活跑完，宿主持续对账直到工单出终态。 */
    async pump(rounds = 8) {
      for (let round = 0; round < rounds; round++) {
        await host.scan();
        await host.tick(threadId);
        await rig.settle(current);
        if (['completed', 'failed', 'canceled', 'uncertain'].includes(ledger.get(jobId).state)) break;
      }
      return ledger.get(jobId);
    },
    owedToDispatcher: () => ledger.pendingAcceptance(RECIPIENT).map(job => job.jobId),
    async cleanup() {
      for (const runtime of new Set([current])) {
        for (const release of [...runtime.releases]) release('测试收尾');
        await withinBudget(runtime.arbiter.close('test complete').catch(() => {}));
      }
      ledger.close();
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
  return rig;
}

/**
 * 换会话本身不能把工单丢下：没做完就在新会话继续，做完就正常发布结果。
 * lateWake 传入越线之后那次唤醒的观察结果时，同时断言旧会话没有为工单开新轮次。
 */
async function assertNotStranded(rig, lateWake = null) {
  const after = await rig.rotate();
  assert.ok(!['uncertain', 'failed', 'canceled'].includes(after.job.state),
    `换会话不该让工单停下来等人（实际：${label(after.job)}）`);
  if (lateWake) {
    const late = rig.turnsStartedAfterTrip(lateWake.runtime)
      .filter(turn => turn.source === 'shell' || turn.source === 'coder-job');
    assert.deepEqual(late, [], `越线之后旧会话不该再为工单开新轮次（实际：${JSON.stringify(late)}）`);
    assert.equal(lateWake.accepted, false, '接续已经开始，旧会话不该再接下这个唤醒');
  }
  if (after.job.state === 'running') {
    assert.ok(after.executionId, '新会话必须带着这张工单开工');
  }
  const done = await rig.pump();
  assert.equal(done.state, 'completed', `工单必须有结果（实际：${label(done)}）`);
  assert.deepEqual(rig.owedToDispatcher(), [rig.jobId], '结果要能送达派发方');
  assert.deepEqual(rig.errors, []);
}

async function withRig(t, run) {
  const rig = await createRig(t);
  try {
    await run(rig);
  } finally {
    await rig.cleanup();
  }
}

test('情形 1：工单主轮还在跑、后台命令也在跑时越线', { timeout: 4000 }, async t => withRig(t, async rig => {
  rig.background(true);
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  rig.trip();
  release('做到一半');
  await rig.settle();
  await assertNotStranded(rig);
}));

test('情形 2：工单等后台结果、唤醒轮正在跑时越线', { timeout: 4000 }, async t => withRig(t, async rig => {
  rig.background(true);
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  release('第一段做完了，等后台结果');
  await rig.settle();
  const wake = rig.holdNextTurn();
  rig.wakeByShell();
  await rig.waitTurnStart();
  rig.trip();
  wake('后台跑完了，继续');
  await rig.settle();
  await assertNotStranded(rig);
}));

test('情形 3：越线时还有待执行的唤醒', { timeout: 4000 }, async t => withRig(t, async rig => {
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  rig.pendingWakeups([{ source: 'shell', id: 'bg-1', workScope: rig.shellScope() }]);
  rig.trip();
  release('做到一半');
  await rig.settle();
  assert.equal(rig.state().state, 'running', '有待执行的唤醒不结束执行授权');
  await assertNotStranded(rig);
}));

test('情形 4：工单主轮还在跑，后台任务刚结束，唤醒轮在排队时越线', { timeout: 4000 }, async t => withRig(t, async rig => {
  rig.background(true);
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  rig.background(false);
  rig.wakeByShell();
  rig.trip();
  release('做到一半');
  await rig.settle();
  await assertNotStranded(rig);
}));

test('情形 5：工单等后台结果，唤醒轮排在普通轮次后面还没开跑时越线', { timeout: 4000 }, async t => withRig(t, async rig => {
  rig.background(true);
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  release('第一段做完了，等后台结果');
  await rig.settle();
  const ordinary = rig.holdNextTurn();
  rig.ordinaryTurn();
  await rig.waitTurnStart();
  rig.wakeByShell();
  rig.trip();
  ordinary('普通轮次的回复');
  await rig.settle();
  await assertNotStranded(rig);
}));

test('情形 6：停旧会话之前工单已经做完并登记结果，结果仍要发布', { timeout: 4000 }, async t => withRig(t, async rig => {
  rig.background(true);
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  release('第一段做完了，等后台结果');
  await rig.settle();
  // 后台在越线之前就跑完了：唤醒照常被接受，工单自己的唤醒轮跑完并登记结果。
  // （越线之后到达的唤醒自本轮修订起会被拒收，见时序 A/B/C。）
  rig.background(false);
  rig.wakeByShell();
  await rig.settle();
  // 宿主随后才收到接续通知：旧会话手里拿着已登记的结论，账本还没对账。
  rig.trip();
  await rig.settle();
  assert.equal(rig.state().state, 'running', '结论还没对账，账本里工单仍是执行中');
  assert.equal(rig.current.execution.inspect().meta.fact?.kind, 'result', '旧会话手里拿着已登记的结论');
  const after = await rig.rotate();
  assert.equal(after.job.state, 'completed', `已经做完的工单不能作废（实际：${label(after.job)}）`);
  await rig.pump();
  assert.equal(rig.state().state, 'completed');
  assert.deepEqual(rig.owedToDispatcher(), [rig.jobId], '结果要能送达派发方');
  assert.deepEqual(rig.errors, []);
}));

test('对照：接续时后台全空，照常续上并跑完', { timeout: 4000 }, async t => withRig(t, async rig => {
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  rig.trip();
  release('做到一半');
  await rig.settle();
  await assertNotStranded(rig);
}));

test('对照：工单最后一条回复刚好越线，新会话续跑后完成', { timeout: 4000 }, async t => withRig(t, async rig => {
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  rig.trip();
  release('活干完了');
  await rig.settle();
  await assertNotStranded(rig);
}));

// ── 越线之后到达的唤醒：旧会话不再为工单开新轮次（ADR-0063 2026-12-06 补充修订）──
//
// 越线打断的是「当时正在跑的那一轮」，不一定是工单自己的轮次。工单在等后台
// 结果时，跑着的可能是一个无关的普通轮次；从越线到宿主停掉旧会话之间，后台
// 任务跑完、唤醒送进会话。补充修订之前，唤醒会在旧会话里再开一轮，这一轮的
// 报告被拒收，工单落进「需核对」。现在越线之后到达的唤醒被拒收，由后继会话重做。

/** 工单主轮先跑完、后台命令还在跑：工单进入「等后台结果」。 */
async function jobWaitsForBackground(rig) {
  const release = rig.holdNextTurn();
  await rig.dispatchJob();
  await rig.waitTurnStart();
  release('第一段做完了，等后台结果');
  await rig.settle();
}

/** 工单在等后台结果时，一个无关的普通轮次正在跑（模型调用在途），此时越线。 */
async function tripDuringOrdinaryTurn(rig) {
  const ordinary = rig.holdNextTurn();
  rig.ordinaryTurn();
  await ordinary.started();
  rig.trip();
  return ordinary;
}

/** 越线之后后台收尾，唤醒送进旧会话；返回这次唤醒的观察结果。 */
function wakeAfterTrip(rig) {
  rig.background(false);
  const runtime = rig.current;
  const accepted = rig.tryWakeByShell();
  return { runtime, accepted };
}

test('时序 A：普通轮次被越线打断、还在收尾时最后一个后台任务跑完、唤醒到达', { timeout: 4000 },
  async t => withRig(t, async rig => {
    rig.background(true);
    await jobWaitsForBackground(rig);
    const ordinary = await tripDuringOrdinaryTurn(rig);
    // 越线清空队列（此刻是空的）之后、普通轮次收尾之前：唤醒送到。
    const late = wakeAfterTrip(rig);
    ordinary('普通轮次的回复');
    await rig.settle();
    await assertNotStranded(rig, late);
  }));

test('时序 B：普通轮次已收尾、宿主还没停旧会话时唤醒到达', { timeout: 4000 },
  async t => withRig(t, async rig => {
    rig.background(true);
    await jobWaitsForBackground(rig);
    const ordinary = await tripDuringOrdinaryTurn(rig);
    ordinary('普通轮次的回复');
    await rig.settle();
    // 生产里宿主此刻才收到接续通知。旧会话还没被停掉：唤醒送到。
    const late = wakeAfterTrip(rig);
    await rig.settle();
    await assertNotStranded(rig, late);
  }));

test('时序 C：越线是在普通轮次的回复里观察到的（生产顺序），之后唤醒到达', { timeout: 4000 },
  async t => withRig(t, async rig => {
    rig.background(true);
    await jobWaitsForBackground(rig);
    // 越线发生在那一轮的模型回复里，不是等这一轮结束之后。
    rig.tripOnNextReply();
    rig.ordinaryTurn();
    await rig.settle();
    // 宿主收到接续通知、旧会话还没被停掉：唤醒送到。
    const late = wakeAfterTrip(rig);
    await rig.settle();
    await assertNotStranded(rig, late);
  }));

test('deliverWakeup 单元：仲裁器收到过接续打断之后，新唤醒一律拒收', async () => {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const turns = [];
  // 真实仲裁器：订阅面与被测逻辑直接对接，不模拟它的事件名。
  // 首轮一直占着，队列和授权都保持原状，断言只看 deliverWakeup 的准入。
  const holding = Promise.withResolvers();
  const arbiter = new CallArbiter({
    getRuntimeInputIdentity: () => identity,
    async onCall() { return holding.promise; },
    async quiesce() { holding.resolve('测试收尾'); },
  });
  const execution = createCoderJobExecution({
    agent: { getRuntimeInputIdentity: () => identity, collectPendingWakeups: () => [] },
    arbiter, persist: async () => {}, registerReport: async () => {} });
  // 记录工单自己排入的轮次，行为原样转给真实仲裁器。
  const enqueue = arbiter.enqueue.bind(arbiter);
  arbiter.enqueue = turn => { turns.push(turn); return enqueue(turn); };
  try {
    assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
      executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
    const wake = index => ({ eventId: `shell-${index}`, workScope: 'execution', text: 'Shell exited' });
    const wakeCount = () => turns.filter(turn => turn.source === 'shell').length;

    // 不带接续原因的打断（用户清空队列等）不改变它的行为。
    arbiter.interruptActive('user cleared the queue', { cause: 'user' });
    execution.deliverWakeup(wake('before'));
    assert.equal(wakeCount(), 1, '普通打断之后，唤醒照常排成工单自己的唤醒轮');

    // 仲裁器报告过接续打断：旧会话不再为这张工单开新轮次。
    arbiter.interruptActive(TRIP_REASON, { cause: 'context_rotation' });
    assert.throws(() => execution.deliverWakeup(wake('after')),
      /does not belong to a current Coder execution/,
      `接续开始之后不该再为工单开新轮次（实际排入了 ${wakeCount()} 个唤醒轮）`);
    assert.equal(wakeCount(), 1);
  } finally {
    holding.resolve('测试收尾');
    await arbiter.close('test complete').catch(() => {});
  }
});

// ── 直接调用 checkpoint()：检查点只证明工单自己的轮次已经停下 ──

function unitExecution({ collectPendingWakeups = () => [], registerReport = async () => {} } = {}) {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const persisted = { count: 0 };
  const execution = createCoderJobExecution({
    agent: { getRuntimeInputIdentity: () => identity, collectPendingWakeups },
    arbiter: {
      getStatus: () => ({ status: 'idle', activeEnvelopeId: null }),
      enqueue: () => {},
      close: async () => {},
    },
    persist: async () => { persisted.count += 1; },
    registerReport,
  });
  const runtimeIdentity = execution.inspect().meta.runtimeIdentity;
  assert.equal(execution.start({ ...identity, runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
  return { execution, runtimeIdentity, persisted };
}

test('checkpoint 不要求会话安静：有待执行的唤醒也能出检查点', async () => {
  const { execution, runtimeIdentity, persisted } = unitExecution({
    collectPendingWakeups: () => [{ source: 'shell', id: 'bg-1', workScope: 'execution' }],
  });
  await execution.onCallFinished({ id: 'execution', status: 'cancelled', interruptedBy: 'context_rotation' });
  assert.equal(execution.inspect().meta.activeExecutionId, 'execution', '被接续打断的工单仍在执行中');
  const proof = await execution.checkpoint({ runtimeIdentity, executionId: 'execution' });
  assert.equal(proof.ok, true, `待执行的唤醒不构成拒绝理由（实际：${proof.error}）`);
  assert.equal(typeof proof.meta.checkpoint, 'string');
  assert.equal(persisted.count, 1, '先撤销准入，再持久化，最后才返回检查点');
});

test('登记最终结果的过程中收到检查点请求：等登记完成，答复不出检查点', async () => {
  const gate = Promise.withResolvers();
  const { execution, runtimeIdentity, persisted } = unitExecution({ registerReport: () => gate.promise });
  const finishing = execution.onCallFinished({ id: 'execution', status: 'completed', result: '活干完了' });
  let settled = false;
  const pending = execution.checkpoint({ runtimeIdentity, executionId: 'execution' })
    .then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, '登记还没落账时不能提前答复');
  gate.resolve();
  await finishing;
  const proof = await pending;
  assert.equal(proof.ok, false, '授权已经结束，检查点无从出，交由宿主收结论');
  assert.equal(persisted.count, 0);
  assert.equal(execution.inspect().meta.fact.kind, 'result');
});
