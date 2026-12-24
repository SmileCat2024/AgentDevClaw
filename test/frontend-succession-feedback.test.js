/**
 * 接续反馈契约（ADR-0078）：
 *   1. 手动接续的统一 toast 反馈按总结/精简给出一套文案与状态（加载 / 成功 /
 *      归档失败 / 失败 / 未确认 / 中断）；
 *   2. 线程事实从非失败态变成 rotation_failed 时，自动接续失败提示一次；
 *      手动接续的同一失败不重复提示（账本在跑 / 账本已报过）；
 *   3. 顶栏在 rotation_failed 时显示持续性失败提示（frontend-thread-head-presentation
 *      另有一条用例覆盖指示器 DOM）；
 *   4. 页面刷新后从账本恢复的手动接续，失败同样走统一反馈（与页内提交同一套文案）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareThreadClassicSandbox, seedThreadFacts, withThreadCaseEnv } from './p2-thread-case.js';

const AGENT = 'coder';

function okJson(payload) {
  return { ok: true, json: async () => payload };
}

test('manual succession feedback: begin → settle/fail wording by kind', async () => {
  await withThreadCaseEnv({
    label: 'succession-feedback-wording',
    classic: (sandbox) => prepareThreadClassicSandbox(sandbox),
  }, async ({ c }) => {
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    i18n.setCurrentLanguage('zh');
    const mod = await c.load('public/src/modules/succession-feedback.js');
    const calls = [];
    c.window.ClawToast = {
      show: (options) => { calls.push({ op: 'show', ...options }); },
      update: (id, changes) => { calls.push({ op: 'update', id, ...changes }); },
    };

    const feedback = mod.createManualSuccessionFeedback('op-1', 'summary');
    feedback.begin();
    feedback.settle({ archive: { requested: false } });
    feedback.fail(Object.assign(new Error('In-process summary timed out'), { code: 'compact_failed' }));
    feedback.fail(Object.assign(new Error('still running'), { code: 'handoff_check_paused' }));
    feedback.fail(Object.assign(new Error('restarted'), { code: 'handoff_interrupted' }));

    assert.equal(calls[0].op, 'show');
    assert.equal(calls[0].id, 'succession-op-1');
    assert.equal(calls[0].status, 'loading');
    assert.equal(calls[0].title, '正在总结会话历史…');
    assert.deepEqual([calls[1].status, calls[1].title], ['success', '会话总结完成']);
    assert.deepEqual([calls[2].status, calls[2].title, calls[2].description],
      ['error', '总结失败', 'In-process summary timed out']);
    assert.equal(calls[3].title, '接续结果尚未确认');
    assert.equal(calls[4].title, '接续因服务重启中断');

    const trim = mod.createManualSuccessionFeedback('op-2', 'trim');
    trim.begin();
    trim.settle({ archive: { requested: true, succeeded: false, error: 'archive failed' } });

    assert.equal(calls.at(-2).title, '正在精简会话…');
    assert.equal(calls.at(-1).status, 'error');
    assert.equal(calls.at(-1).title, '精简完成，但原会话归档失败');
    assert.equal(calls.at(-1).description, 'archive failed');
  });
});

test('a manual handoff still polling suppresses the thread-state failure toast', async () => {
  const base = {
    threadId: 'wt-poll', agentId: AGENT, headSessionId: 's-1', sessionIds: ['s-1'],
    status: 'rotating', handoffStartedAt: Date.now(), headSessionTitle: '轮询对话',
  };
  let thread = { ...base };
  const toasts = [];
  await withThreadCaseEnv({
    label: 'succession-failure-toast-running-ledger',
    fetch: async (url) => {
      const path = String(url).split('?')[0];
      if (path === '/protoclaw/threads') return okJson({ ok: true, threads: [thread] });
      return okJson({ ok: true, agents: [], connected: [], messages: [], sessions: [], logs: [] });
    },
    classic: (sandbox) => {
      prepareThreadClassicSandbox(sandbox, {
        currentLanguage: 'zh',
        allAgents: [{ id: AGENT, source: 'prebuilt', kind: 'workspace' }],
        getCurrentHostAgentRecord: () => ({ id: AGENT, source: 'prebuilt' }),
      });
      seedThreadFacts(sandbox, [base]);
    },
  }, async ({ c }) => {
    c.window.ClawToast = {
      show: (options) => { toasts.push(options); },
      dismiss: () => {},
    };
    const refresh = async () => {
      await c.sandbox.run('window.refreshThreads(true)');
      await new Promise((resolve) => setImmediate(resolve));
    };
    const handoff = await c.load('public/src/modules/manual-thread-handoff.js');
    const pending = Promise.withResolvers();
    const running = handoff.submitManualHandoff('wt-poll', {
      agentId: AGENT, sessionId: 's-1', operationId: 'op-poll',
    }, {
      fetch: () => pending.promise,
      changed: () => {},
      pause: async () => {},
      signal: () => null,
    }, { kind: 'thread', agentId: AGENT, threadId: 'wt-poll', sessionId: 's-1' });

    thread = { ...base, status: 'rotation_failed', handoffStartedAt: 0 };
    await refresh();
    assert.equal(toasts.length, 0, '账本仍在轮询时由它自己的失败 toast 报出');

    pending.resolve(okJson({
      ok: true,
      operation: {
        operationId: 'op-poll', threadId: 'wt-poll', agentId: AGENT, expectedHead: 's-1',
        state: 'failed', error: { code: 'compact_failed', message: 'summary timed out' },
      },
    }));
    await assert.rejects(running, /summary timed out/);
    await refresh();
    assert.equal(toasts.length, 0, '同一失败不重复提示');
  });
});

test('thread-state failure toast: one notification per failure, suppressed for manual handoffs', async () => {
  const base = {
    threadId: 'wt-fail', agentId: AGENT, headSessionId: 's-1', sessionIds: ['s-1'],
    status: 'open', handoffStartedAt: 0, headSessionTitle: '失败对话',
  };
  let thread = { ...base };
  const toasts = [];
  const dismissed = [];
  await withThreadCaseEnv({
    label: 'succession-failure-toast',
    fetch: async (url) => {
      const path = String(url).split('?')[0];
      if (path === '/protoclaw/threads') return okJson({ ok: true, threads: [thread] });
      return okJson({ ok: true, agents: [], connected: [], messages: [], sessions: [], logs: [] });
    },
    classic: (sandbox) => {
      prepareThreadClassicSandbox(sandbox, {
        currentLanguage: 'zh',
        allAgents: [{ id: AGENT, source: 'prebuilt', kind: 'workspace' }],
        getCurrentHostAgentRecord: () => ({ id: AGENT, source: 'prebuilt' }),
      });
      seedThreadFacts(sandbox, [base]);
    },
  }, async ({ c }) => {
    c.window.ClawToast = {
      show: (options) => { toasts.push(options); },
      dismiss: (id) => { dismissed.push(id); },
    };
    const refresh = async () => {
      await c.sandbox.run('window.refreshThreads(true)');
      await new Promise((resolve) => setImmediate(resolve));
    };

    thread = { ...base, status: 'rotating', handoffStartedAt: Date.now() };
    await refresh();

    thread = {
      ...base,
      status: 'rotation_failed',
      handoffStartedAt: 0,
      lastLifecycleEvent: {
        type: 'handoff_aborted', reason: 'context_rotation_failed',
        stage: 'compact_or_successor', error: 'No model preset resolved',
      },
    };
    await refresh();
    assert.equal(toasts.length, 1, 'rotation_failed 转换提示一次');
    assert.equal(toasts[0].id, 'thread-handoff-failed-wt-fail');
    assert.equal(toasts[0].status, 'error');
    assert.equal(toasts[0].title, '上下文接续失败');
    assert.match(toasts[0].description, /No model preset resolved/);
    assert.match(toasts[0].description, /继续发送消息/);

    await refresh();
    assert.equal(toasts.length, 1, '同一失败不重复提示');

    // 恢复（离开失败态）：收起失败提示
    thread = { ...base, status: 'open' };
    await refresh();
    assert.deepEqual(dismissed, ['thread-handoff-failed-wt-fail']);

    // 手动接续失败已由操作反馈报出：线程状态同一转换不再重复提示
    thread = { ...base, status: 'rotating', handoffStartedAt: Date.now() };
    await refresh();
    const handoff = await c.load('public/src/modules/manual-thread-handoff.js');
    await assert.rejects(handoff.submitManualHandoff('wt-fail', {
      agentId: AGENT, sessionId: 's-1', operationId: 'op-fail',
    }, {
      fetch: async () => okJson({
        ok: true,
        operation: {
          operationId: 'op-fail', threadId: 'wt-fail', agentId: AGENT, expectedHead: 's-1',
          state: 'failed', error: { code: 'compact_failed', message: 'summary timed out' },
        },
      }),
      changed: () => {},
      pause: async () => {},
      signal: () => null,
    }, { kind: 'thread', agentId: AGENT, threadId: 'wt-fail', sessionId: 's-1' }));
    thread = { ...base, status: 'rotation_failed', handoffStartedAt: 0 };
    await refresh();
    assert.equal(toasts.length, 1, '手动失败已有自己的 toast，不再发自动失败提示');
  });
});

test('a manual handoff restored after reload drives the same feedback on terminal failure', async () => {
  await withThreadCaseEnv({
    label: 'restored-manual-feedback',
    classic: (sandbox) => prepareThreadClassicSandbox(sandbox),
  }, async ({ c }) => {
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    i18n.setCurrentLanguage('zh');
    const handoff = await c.load('public/src/modules/manual-thread-handoff.js');
    const feedbackMod = await c.load('public/src/modules/succession-feedback.js');
    const calls = [];
    c.window.ClawToast = {
      show: (options) => { calls.push({ op: 'show', ...options }); },
      update: (id, changes) => { calls.push({ op: 'update', id, ...changes }); },
    };

    // 页面刷新后账本只剩 sessionStorage 里的意图（上一页的内存态已随页面销毁）
    c.window.sessionStorage.setItem('claw:manual-handoff:wt-restore', JSON.stringify({
      operationId: 'op-restore',
      body: { agentId: AGENT, sessionId: 's-restore', operationId: 'op-restore' },
    }));
    handoff.restoreManualHandoff(
      { kind: 'thread', agentId: AGENT, threadId: 'wt-restore', sessionId: 's-restore' },
      {
        fetch: async () => okJson({
          ok: true,
          operation: {
            operationId: 'op-restore', threadId: 'wt-restore', agentId: AGENT, expectedHead: 's-restore',
            state: 'failed', error: { code: 'compact_failed', message: 'summary timed out' },
          },
        }),
        changed: () => {},
        feedback: (operationId, kind) => feedbackMod.createManualSuccessionFeedback(operationId, kind),
      },
    );
    await new Promise((resolve) => setImmediate(resolve));

    const shown = calls.find((call) => call.op === 'show');
    assert.equal(shown?.id, 'succession-op-restore', '加载态与页内提交同一 toast id');
    assert.equal(shown?.title, '正在总结会话历史…');
    const settled = calls.at(-1);
    assert.equal(settled.op, 'update');
    assert.equal(settled.status, 'error');
    assert.equal(settled.title, '总结失败');
    assert.equal(settled.description, 'summary timed out');
  });
});
