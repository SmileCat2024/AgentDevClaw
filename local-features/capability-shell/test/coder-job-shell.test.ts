import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapabilityShellFeature } from '../src/coder-shell-feature.js';
import type { CoderJobClient } from '../src/coder-job-shell.js';

async function fixture(jobs: CoderJobClient, fetchImpl = async (..._args: unknown[]): Promise<any> => assert.fail('unexpected HTTP request')) {
  const feature = new CapabilityShellFeature({ jobs, fetchImpl });
  const [tool] = await feature.getAsyncTools({ agentId: 'test-viewer' } as Parameters<typeof feature.getAsyncTools>[0]);
  return { feature, execute: async (command: string) => String(await tool.execute({ command })) };
}

test('watch accepts the old thread and command addresses, yields once, and directly returns a settled result', async () => {
  let completed = false;
  const calls: unknown[] = [];
  const jobs = (async (op: string, input: unknown) => {
    assert.equal(op, 'watch');
    calls.push(input);
    return { commandId: 'dispatch-1', state: completed ? 'completed' : 'running', report: completed ? 'fixture report' : undefined };
  }) as CoderJobClient;
  const { feature, execute } = await fixture(jobs);
  assert.match(await execute('watch wt-1'), /monitoring threadId=wt-1 commandId=dispatch-1/);
  assert.equal(await feature.standby(), 'deny');
  assert.equal(await feature.standby(), 'continue');
  completed = true;
  const report = await execute('watch wt-1 --command=dispatch-1');
  assert.match(report, /fixture report/);
  assert.doesNotMatch(report, /jobId|需核对/);
  assert.equal(await feature.standby(), 'continue');
  assert.deepEqual(calls, [{ targetThreadId: 'wt-1', commandId: undefined }, { targetThreadId: 'wt-1', commandId: 'dispatch-1' }]);
});

test('dispatch-only submits once, does not hold the turn, and says the result will still be notified', async () => {
  const jobs = (async (op: string, input: unknown) => {
    assert.equal(op, 'submit');
    assert.deepEqual(input, { targetThreadId: 'wt-1', requestKey: 'k1', instruction: 'do work', dispatchOnly: true });
    return { jobId: 'dispatch-1', duplicate: false };
  }) as CoderJobClient;
  const { feature, execute } = await fixture(jobs);
  const receipt = await execute("send wt-1 k1 'do work' --dispatch-only");
  assert.match(receipt, /sent dispatch-1 duplicate=false delivered=0/);
  assert.match(receipt, /本轮不等待/);
  assert.equal(await feature.standby(), 'continue');
});

/**
 * ADR-0019 决策 2：回合结束时 pendingWakeups 非空即改判 suspended。
 * 这里用 agent 的申报面作为观察点——它就是「本轮结束时还有没有活」的契约来源。
 */
function pendingWorkProbe() {
  const providers = new Map<string, () => unknown[]>();
  const agent = {
    registerPendingWorkProvider(source: string, provider: () => unknown[]) {
      providers.set(source, provider);
      return () => { providers.delete(source); };
    },
    _callIndex: 0,
  };
  const context = { addSystemMessage() {} };
  const pending = () => [...providers.values()].flatMap((provider) => provider());
  return { agent, context, pending };
}

/**
 * 有状态的账本桩：工单在 submit 之后才存在，`watch` 与 `undelivered` 读同一个
 * 状态。复刻的是账本契约（提交产生工单、两个读操作口径一致），不是实现细节。
 * 未声明的操作显式失败，避免测试静默走到未覆盖分支。
 *
 * `deliver(state)` 模拟宿主投递完成后账本的样子——只看得到交付结果，不等同于
 * feature 自己认为交付了。
 */
function ledgerStub(calls?: string[]) {
  // observed 复刻账本的真实语义：dispatch-only 置 0 表示不建立自动通知通道，
  // 因此不会出现在 undelivered 里，直到 watch 把它翻成 1。
  const jobs = new Map<string, { threadId: string; state: string; observed: boolean }>();
  let nextId = 0;
  const client = (async (operation: string, input?: { targetThreadId: string; dispatchOnly?: boolean }) => {
    calls?.push(operation);
    if (operation === 'submit') {
      const jobId = `dispatch-${++nextId}`;
      jobs.set(jobId, { threadId: input!.targetThreadId, state: 'running', observed: input!.dispatchOnly !== true });
      return { jobId, duplicate: false };
    }
    if (operation === 'watch') {
      const found = [...jobs.entries()].find(([, job]) => job.threadId === input!.targetThreadId);
      assert.ok(found, 'watch requires a submitted job');
      found[1].observed = true; // observeDispatch 的副作用
      return { commandId: found[0], state: found[1].state as never };
    }
    assert.equal(operation, 'undelivered', 'pending work comes from the ledger undelivered query');
    return [...jobs.entries()]
      .filter(([, job]) => job.observed && job.state !== 'completed')
      .map(([jobId, job]) => ({ jobId, state: job.state as never }));
  }) as unknown as CoderJobClient;
  return {
    client,
    /** 账本侧记录：工单已交付（宿主已把结果投递给该会话）。 */
    deliver(state = 'completed') {
      for (const job of jobs.values()) job.state = state;
    },
    get size() { return jobs.size; },
  };
}

/**
 * CallStart 的对账是 `void` 异步的（不阻塞轮次开始），断言登记结果前要让出
 * 一次事件循环，否则读到的是对账前的状态。
 */
const afterReconcile = () => new Promise((resolve) => setImmediate(resolve));

test('an undelivered job is real pending work until the next turn reconciles it', async () => {
  const ledger = ledgerStub();
  const { feature, execute } = await fixture(ledger.client);
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();

  // 模型 watch 一个仍在跑的工单：这就是「还有活没干完」。此刻本轮的 CallStart
  // 早已过去，登记只能来自 watch 自己——不能指望下一轮对账来补。
  assert.match(await execute("send wt-1 k1 'do work'"), /sent dispatch-1/);
  assert.match(await execute('watch wt-1'), /monitoring threadId=wt-1 commandId=dispatch-1/);
  assert.equal(probe.pending().length, 1, 'an undelivered job must be reported as pending work');
  assert.equal(await feature.standby(), 'deny', 'the turn must yield while the job runs');

  // 下一轮开始（结果已交付）：对账确认不欠任何结果，登记释放，轮次正常完成。
  ledger.deliver();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();
  assert.equal(probe.pending().length, 0, 'a delivered job must release its pending work');
  assert.equal(await feature.standby(), 'continue');
});

test('submitting a durable job registers it immediately, in the same turn', async () => {
  const ledger = ledgerStub();
  const { feature, execute } = await fixture(ledger.client);
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();
  assert.equal(probe.pending().length, 0, 'a fresh turn owes nothing yet');

  assert.match(await execute("send wt-1 k1 'do work'"), /sent dispatch-1/);
  assert.equal(probe.pending().length, 1, 'send must declare the result is owed without waiting for the next turn');
});

test('dispatch-only does not register pending work: the turn does not wait for a result that will still be notified', async () => {
  const ledger = ledgerStub();
  const { feature, execute } = await fixture(ledger.client);
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();

  assert.match(await execute("send wt-1 k1 'do work' --dispatch-only"), /本轮不等待；结果出来后自动通知/);
  assert.equal(probe.pending().length, 0, 'dispatch-only must not suspend the turn: the result arrives on its own');
});

test('watch after a dispatch-only send registers the job in the same turn', async () => {
  const ledger = ledgerStub();
  const { feature, execute } = await fixture(ledger.client);
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();

  // dispatch-only 本轮不等待：结果会自动通知，但此刻不登记、轮次不该挂起。
  assert.match(await execute("send wt-1 k1 'do work' --dispatch-only"), /本轮不等待/);
  assert.equal(probe.pending().length, 0);

  // 模型随后改用 watch 主动等它——这是同一轮内的新事实，而本轮的对账早在
  // 轮次开始时就跑完了。登记只能由 watch 自己建立，否则这一轮结束会被当成
  // 做完，模型刚声明的等待立刻失效。
  assert.match(await execute('watch wt-1'), /monitoring/);
  assert.equal(probe.pending().length, 1, 'watch must declare the job it is now waiting on');
});

test('standby reads local registrations only, never the ledger', async () => {
  const calls: string[] = [];
  const ledger = ledgerStub(calls);
  const { feature, execute } = await fixture(ledger.client);
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();
  await execute("send wt-1 k1 'do work'");
  await execute('watch wt-1');

  // 热路径纪律：Standby 是每个 step 都走的 guard，跨进程查账本会给每一步加
  // 一次 IPC 往返（账本不可达时最长 5s 卡顿）。
  calls.length = 0;
  for (let i = 0; i < 3; i++) await feature.standby();
  assert.deepEqual(calls, [], 'standby must not call the ledger');
});

test('an interrupted job stays pending until its notice is settled', async () => {
  const ledger = ledgerStub();
  const { feature, execute } = await fixture(ledger.client);
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();
  await execute("send wt-1 k1 'do work'");
  // 账本进入 uncertain：中断通知尚未投递，仍欠一条，不能提前当成做完。
  ledger.deliver('uncertain');
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();
  assert.equal(probe.pending().length, 1);
});

test('a delivered job restored from the ledger does not keep the turn suspended', async () => {
  const ledger = ledgerStub();
  const { feature, execute } = await fixture(ledger.client);
  await execute("send wt-1 k1 'do work'");
  ledger.deliver();
  // 新会话（如换代后）内存登记为空，仅凭账本恢复判定：已交付就不该挂起。
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();
  assert.equal(probe.pending().length, 0);
});

test('an ambiguous send receipt is not retried through the older submit path', async () => {
  let requests = 0;
  const { execute } = await fixture(async () => { throw new Error('未收到派发回执'); }, async () => {
    requests++;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  assert.match(await execute("send wt-1 k1 'do work'"), /未收到派发回执/);
  assert.equal(requests, 0);
});


/**
 * ADR-0063 §1「追加指令」：目标线程上有本会话尚未结束的工单时，submit 返回
 * 追加回执而不是新工单。这一层只负责原样透传——工具层据此渲染，不自己判断
 * 是追加还是新工单。
 */
test('submit passes a supplement receipt through to the model with its job and effect', async () => {
  const jobs = (async (op: string, input: { requestKey: string }) => {
    assert.equal(op, 'submit');
    assert.equal(input.requestKey, 'k2');
    return { appended: { supplementId: 'supp-1', jobId: 'job-1', mode: 'input', duplicate: false } };
  }) as CoderJobClient;
  const { feature, execute } = await fixture(jobs);
  const probe = pendingWorkProbe();
  await feature.registerBackground({ agent: probe.agent, context: probe.context } as never);
  await afterReconcile();

  const receipt = await execute("send wt-1 k2 'also handle retries'");
  assert.match(receipt, /^appended supp-1 jobId=job-1 mode=input duplicate=false$/m,
    'the receipt names the supplement and the job it joined');
  assert.match(receipt, /并入工单 job-1，没有新工单/);
  assert.match(receipt, /下一个步骤边界并入/);
  assert.match(receipt, /结果随该工单通知/);
  // 等待登记用的是所属工单号：本会话仍欠这张工单一个结果。
  assert.equal(probe.pending().length, 1, 'the owning job is registered as pending work');
});
