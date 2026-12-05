import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createThreadRotationService } from '../server/thread-control/thread-rotation.js';

function buildDeps({
  thread = null,
  compactResult = null,
  compactError = null,
  beginResult = null,
  applyResult = null,
  strategy = undefined,
  strategyError = null,
} = {}) {
  const calls = { stop: [], begin: [], apply: [], fail: [], command: [], deliver: [], updateIndex: [], compact: [], strategy: [] };

  const threadControl = {
    core: {
      findThreadByHeadSession: async () => thread,
      appendCommand: async (input) => {
        calls.command.push(input);
        return { commandId: 'cmd-1', status: 'pending' };
      },
    },
  };

  const threadIntegration = {
    beginSessionSuccession: async (input) => {
      calls.begin.push(input);
      return beginResult ?? { applied: true };
    },
    applySessionSuccession: async (input) => {
      calls.apply.push(input);
      return applyResult ?? { applied: true };
    },
    failSessionSuccession: async (input) => { calls.fail.push(input); return { applied: true }; },
    tryDeliver: async (threadId) => { calls.deliver.push(threadId); return { attempted: 1, delivered: 1 }; },
  };

  const service = createThreadRotationService({
    sessionApi: {
      updateSessionIndex: async (agentId, mutator) => {
        calls.updateIndex.push(agentId);
        return mutator({ sessions: [] });
      },
      compactAndResumeCurrentSession: async (options) => {
        if (compactError) throw compactError;
        calls.compact.push(options);
        return compactResult ?? { session: { id: 'session-next' } };
      },
    },
    stopManagedAgent: async (agentId, sessionId) => { calls.stop.push({ agentId, sessionId }); },
    threadIntegration,
    threadControl,
    ...(strategy !== undefined || strategyError
      ? {
        resolveRotationStrategy: async (agentId) => {
          calls.strategy.push(agentId);
          if (strategyError) throw strategyError;
          return strategy;
        },
      }
      : {}),
  });

  return { service, calls };
}

describe('thread rotation (context guard relay)', () => {
  it('no-ops for pure session environments (blocked session has no thread)', async () => {
    const { service, calls } = buildDeps();
    const result = await service.handleContextGuard('programming-helper', 'session-1');
    assert.equal(result, null);
    assert.equal(calls.begin.length, 0);
  });

  it('no-ops when the blocked session has no thread', async () => {
    const { service, calls } = buildDeps({ thread: null });
    const result = await service.handleContextGuard('coder', 'session-1');
    assert.equal(result, null);
    assert.equal(calls.begin.length, 0);
  });

  it('rotates a thread-head session regardless of host workspace whitelist', async () => {
    // 判定基准是会话的线程归属，不是 agentId 白名单：任何工作空间的会话
    // 只要是活跃线程的 head，guard 触发即接力（白名单只管线程环境的创建）。
    const { service, calls } = buildDeps({
      thread: { threadId: 'wt-1', status: 'running', headSessionId: 'session-1' },
    });

    const result = await service.handleContextGuard('programming-helper', 'session-1');

    assert.deepEqual(result, { applied: true, threadId: 'wt-1', headSessionId: 'session-next' });
    assert.equal(calls.begin.length, 1);
    assert.equal(calls.apply.length, 1);
    assert.equal(calls.fail.length, 0);
  });

  it('runs the full succession pipeline for a blocked head session', async () => {
    const { service, calls } = buildDeps({
      thread: { threadId: 'wt-1', status: 'running', headSessionId: 'session-1' },
    });

    const result = await service.handleContextGuard('coder', 'session-1');

    assert.deepEqual(result, { applied: true, threadId: 'wt-1', headSessionId: 'session-next' });
    // begin 事件记声明档（此时还不知 adaptive 会定到哪一档）；未声明策略的
    // 宿主回落组合语义，标注 'combined'（不再是硬编码的 'trim'）。
    assert.deepEqual(calls.begin, [{ agentId: 'coder', sessionId: 'session-1', reason: 'combined' }]);
    // pre-rotation retire happens exactly once on success
    assert.equal(calls.stop.length, 1);
    // apply 的 reason 落成 endKind（这一棒以什么方式结束），用实际执行档位；
    // seedContinuation: true = 自动接续显式声明（unresolved 清单强制进后继
    // 首轮，ADR-0047 阶段 2b）。
    assert.deepEqual(calls.apply, [{
      agentId: 'coder', fromSessionId: 'session-1', toSessionId: 'session-next', reason: 'combined',
      seedContinuation: true,
    }]);
    // R3：恢复指令随 begin 挡板由框架原子播种（source=thread-succession），
    // rotation 不再在 apply 后手动追加。
    assert.equal(calls.command.length, 0);
    assert.deepEqual(calls.deliver, ['wt-1']);
    assert.equal(calls.fail.length, 0);
  });

  it('aborts with zero side effects when the begin gate rejects the succession', async () => {
    // K11/A9：挡板未立（closed/held/在办移交/head 换代/存储失败）时，
    // 本流程零副作用退出——不退役 runtime（归在办移交或归档事务属主）、
    // 不写 rotation_failed（K3 守卫语义在宿主侧的消费面）。
    const { service, calls } = buildDeps({
      thread: { threadId: 'wt-1', status: 'running', headSessionId: 'session-1' },
      beginResult: { applied: false, reason: 'error', error: 'thread held (administrative freeze)' },
    });

    const result = await service.handleContextGuard('coder', 'session-1');

    assert.equal(result.applied, false);
    assert.equal(result.reason, 'begin_rejected');
    assert.equal(result.error, 'thread held (administrative freeze)');
    assert.equal(calls.stop.length, 0);
    assert.equal(calls.fail.length, 0);
    assert.equal(calls.command.length, 0);
    assert.equal(calls.deliver.length, 0);
  });

  it('retires the runtime and reports failure when apply reports failure', async () => {
    // apply 的 applied:false（advanceHead 失败 / head 已被并发推进）已由
    // integration 侧落 rotation_failed；rotation 只退役旧 runtime（触发器
    // 已消耗）并如实上报，不重复写失败记录。
    const { service, calls } = buildDeps({
      thread: { threadId: 'wt-1', status: 'running', headSessionId: 'session-1' },
      applyResult: { applied: false, reason: 'handoff_failed', error: 'head_mismatch' },
    });

    const result = await service.handleContextGuard('coder', 'session-1');

    assert.equal(result.applied, false);
    assert.equal(result.error, 'head_mismatch');
    assert.equal(calls.stop.length, 2);
    assert.equal(calls.fail.length, 0);
    assert.equal(calls.command.length, 0);
    assert.equal(calls.deliver.length, 0);
  });

  it('marks rotation_failed and retires the runtime when compaction fails', async () => {
    const { service, calls } = buildDeps({
      thread: { threadId: 'wt-1', status: 'running', headSessionId: 'session-1' },
      compactError: new Error('mirror timeout'),
    });

    const result = await service.handleContextGuard('coder', 'session-1');

    assert.equal(result.applied, false);
    assert.equal(result.error, 'mirror timeout');
    // retire once before compaction, once more in the failure path
    assert.equal(calls.stop.length, 2);
    assert.equal(calls.fail.length, 1);
    assert.equal(calls.fail[0].reason, 'context_rotation_failed');
    assert.equal(calls.fail[0].stage, 'compact_or_successor');
    assert.equal(calls.command.length, 0);
    assert.equal(calls.deliver.length, 0);
  });

  it('deduplicates concurrent guard events for the same session', async () => {
    let releaseCompact;
    const gate = new Promise((resolve) => { releaseCompact = resolve; });

    const threadControl = {
      core: {
        findThreadByHeadSession: async () => ({ threadId: 'wt-1', status: 'running', headSessionId: 'session-1' }),
        appendCommand: async () => ({}),
      },
    };
    const beginCalls = [];
    const service = createThreadRotationService({
      sessionApi: {
        updateSessionIndex: async () => ({}),
        compactAndResumeCurrentSession: async () => {
          await gate;
          return { session: { id: 'session-next' } };
        },
      },
      stopManagedAgent: async () => {},
      threadIntegration: {
        beginSessionSuccession: async (input) => { beginCalls.push(input); return { applied: true }; },
        applySessionSuccession: async () => ({ applied: true }),
        failSessionSuccession: async () => ({ applied: true }),
        tryDeliver: async () => ({}),
      },
      threadControl,
    });

    const first = service.handleContextGuard('coder', 'session-1');
    const second = service.handleContextGuard('coder', 'session-1');
    releaseCompact();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.deepEqual(firstResult, secondResult);
    assert.equal(beginCalls.length, 1);
  });
});

describe('thread rotation strategy dispatch (声明驱动三选一)', () => {
  const thread = { threadId: 'wt-1', status: 'running', headSessionId: 'session-1' };

  it('trim strategy maps to history-only handoff with keepRecentToolBatches', async () => {
    const { service, calls } = buildDeps({ thread, strategy: 'trim' });
    const result = await service.handleContextGuard('coder', 'session-1');
    assert.equal(result.applied, true);
    assert.deepEqual(calls.compact, [{
      preferredAgentId: 'coder',
      sessionId: 'session-1',
      policy: { strategy: 'trim-transcript', keepRecentToolBatches: 5 },
      appendSummary: false,
      startRuntime: true,
    }]);
    // 策略按 agentId 现读（用户覆盖 > 作者默认，改配置即时生效）
    assert.deepEqual(calls.strategy, ['coder']);
  });

  it('trim with attachSummary appends a summary through the combined path', async () => {
    const { service, calls } = buildDeps({ thread, strategy: 'trim' });
    await service.handleContextGuard('coder', 'session-1', null, { attachSummary: true });
    assert.deepEqual(calls.compact[0].policy, { strategy: 'trim-transcript', keepRecentToolBatches: 5 });
    assert.equal(calls.compact[0].appendSummary, true);
  });

  it('summary with attachRecentUserInput asks the summary package for the user-input reminder', async () => {
    const { service, calls } = buildDeps({ thread, strategy: 'summary' });
    await service.handleContextGuard('coder', 'session-1', null, { attachRecentUserInput: true });
    assert.deepEqual(calls.compact[0].policy, { strategy: 'summarized-nine-section' });
    assert.equal(calls.compact[0].includeRecentUserInput, true);
  });

  it('keeps the attach options off by default and ignores them for adaptive', async () => {
    const trimDeps = buildDeps({ thread, strategy: 'trim' });
    await trimDeps.service.handleContextGuard('coder', 'session-1');
    assert.equal(trimDeps.calls.compact[0].appendSummary, false);

    const adaptiveDeps = buildDeps({ thread, strategy: 'adaptive' });
    await adaptiveDeps.service.handleContextGuard('coder', 'session-1', null, {
      attachSummary: true, attachRecentUserInput: true,
    });
    assert.deepEqual(adaptiveDeps.calls.compact[0].policy, { strategy: 'adaptive' });
    assert.equal(adaptiveDeps.calls.compact[0].includeRecentUserInput, undefined);
  });

  it('summary strategy maps to the nine-section summarized handoff', async () => {
    const { service, calls } = buildDeps({ thread, strategy: 'summary' });
    const result = await service.handleContextGuard('coder', 'session-1');
    assert.equal(result.applied, true);
    assert.deepEqual(calls.compact, [{
      preferredAgentId: 'coder',
      sessionId: 'session-1',
      policy: { strategy: 'summarized-nine-section' },
      appendSummary: false,
      includeRecentUserInput: false,
      startRuntime: true,
    }]);
  });

  it('adaptive strategy delegates the tool policy to the adaptive handoff', async () => {
    const { service, calls } = buildDeps({ thread, strategy: 'adaptive' });
    const result = await service.handleContextGuard('coder', 'session-1');
    assert.equal(result.applied, true);
    assert.deepEqual(calls.compact, [{
      preferredAgentId: 'coder',
      sessionId: 'session-1',
      policy: { strategy: 'adaptive' },
      appendSummary: false,
      startRuntime: true,
    }]);
  });

  it('undeclared strategy keeps the combined trim+summary semantics (memo-style hosts)', async () => {
    const { service, calls } = buildDeps({ thread, strategy: null });
    const result = await service.handleContextGuard('coder', 'session-1');
    assert.equal(result.applied, true);
    assert.deepEqual(calls.compact, [{
      preferredAgentId: 'coder',
      sessionId: 'session-1',
      policy: { strategy: 'trim-transcript' },
      appendSummary: true,
      startRuntime: true,
    }]);
  });

  it('strategy resolver failure falls back to combined semantics without failing the rotation', async () => {
    const { service, calls } = buildDeps({ thread, strategyError: new Error('config read failed') });
    const result = await service.handleContextGuard('coder', 'session-1');
    assert.equal(result.applied, true);
    assert.equal(calls.compact[0].appendSummary, true);
    assert.equal(calls.compact[0].policy.strategy, 'trim-transcript');
  });

  it('uninjected resolver (legacy assembly) keeps the combined semantics', async () => {
    const { service, calls } = buildDeps({ thread });
    const result = await service.handleContextGuard('coder', 'session-1');
    assert.equal(result.applied, true);
    assert.equal(calls.compact[0].appendSummary, true);
    assert.equal(calls.strategy.length, 0);
  });

  it('session strategy payload wins and skips the app-level resolver', async () => {
    // 交互守卫自动接续态：事件载荷携带会话级策略，判定链不应再被现读。
    const { service, calls } = buildDeps({ thread, strategy: 'summary' });
    const result = await service.handleContextGuard('programming-helper', 'session-1', 'trim');
    assert.equal(result.applied, true);
    assert.deepEqual(calls.compact, [{
      preferredAgentId: 'programming-helper',
      sessionId: 'session-1',
      policy: { strategy: 'trim-transcript', keepRecentToolBatches: 5 },
      appendSummary: false,
      startRuntime: true,
    }]);
    assert.equal(calls.strategy.length, 0, 'payload present → resolver must not be consulted');
  });

  it('non-enum session payload falls back to the app-level resolver', async () => {
    const { service, calls } = buildDeps({ thread, strategy: 'adaptive' });
    const result = await service.handleContextGuard('programming-helper', 'session-1', 'bogus');
    assert.equal(result.applied, true);
    assert.equal(calls.strategy.length, 1, 'invalid payload → app-level chain resolves');
    assert.deepEqual(calls.compact, [{
      preferredAgentId: 'programming-helper',
      sessionId: 'session-1',
      policy: { strategy: 'adaptive' },
      appendSummary: false,
      startRuntime: true,
    }]);
  });

  it('begin records the declared tier while endKind records the executed tier', async () => {
    // 观测性契约分两处、两种语义：
    //   begin  —— 声明档（配置声明了什么；此时 adaptive 尚未定档）
    //   apply  —— 实际执行档，落成 sessionChain 的 endKind（这一棒以什么结束）
    for (const [sessionPayload, expectedReason] of [
      ['summary', 'summary'],
      ['trim', 'trim'],
      ['adaptive', 'adaptive'],
    ]) {
      const { service, calls } = buildDeps({ thread, strategy: 'adaptive' });
      await service.handleContextGuard('programming-helper', 'session-1', sessionPayload);
      assert.equal(calls.begin[0].reason, expectedReason,
        `begin 事件 reason 应为声明档 ${expectedReason}`);
      assert.equal(calls.apply[0].reason, expectedReason,
        `apply 事件 reason 应为声明档 ${expectedReason}（无 adaptive 定档结果时回落声明档）`);
    }
  });

  it('endKind records the tier adaptive actually settled on, not the declared adaptive', async () => {
    // 承诺：adaptive 只是声明，实际会定档到 trim-summary / summary 两档之一。
    // endKind 记的是「这一棒以什么方式结束」，必须取实际定档结果，否则审计
    // 无法区分「精简加摘要」与「纯摘要」这两条路径。
    const { service, calls } = buildDeps({
      thread,
      strategy: 'adaptive',
      // 真实 helper 在 adaptive 档把定档结果挂在返回值上（adaptive.tier）。
      compactResult: { session: { id: 'session-next' }, adaptive: { tier: 'trim-summary', ratio: 0.013 } },
    });
    const result = await service.handleContextGuard('programming-helper', 'session-1', 'adaptive');

    assert.equal(result.applied, true);
    assert.equal(calls.begin[0].reason, 'adaptive', 'begin 只知声明档');
    assert.equal(calls.apply[0].reason, 'trim-summary',
      'endKind 必须记实测定档结果 trim-summary，而非声明的 adaptive');
  });

  it('undeclared strategy labels events as combined', async () => {
    const { service, calls } = buildDeps({ thread, strategy: null });
    await service.handleContextGuard('programming-helper', 'session-1');
    assert.equal(calls.begin[0].reason, 'combined');
    assert.equal(calls.apply[0].reason, 'combined');
  });
});
