import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, CoreLifecycle } from '@agentdevjs/core';
import { createSummaryHandlers } from '../scripts/runtime-summary.js';

class EchoLLM {
  constructor() {
    this.summaryMode = false;
    this.summaryInputs = [];
  }

  async chat(messages, _tools, options) {
    if (this.summaryMode && options?.noStream) {
      this.summaryInputs.push(messages.map(message => ({ ...message })));
      return {
        content: '',
        toolCalls: [{
          name: 'record_compaction_context',
          arguments: {
            summary: 'summary of second and third',
            important_files: [],
            important_skills: [],
          },
        }],
      };
    }
    const lastUser = [...messages].reverse().find(message => message.role === 'user')?.content || '';
    return { content: `reply:${lastUser}` };
  }
}

class TurnInjectionFeature {
  static hooks = {
    injectTurn: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' },
  };

  name = 'turn-injection';
  dependencies = [];
  runs = 0;

  async injectTurn(ctx) {
    this.runs += 1;
    ctx.context.addSystemMessage(`TURN_INJECTION:${ctx.input}`, ctx.agent?._callIndex ?? 0);
  }

  captureState() {
    return { runs: this.runs };
  }

  restoreState(snapshot) {
    if (snapshot && typeof snapshot.runs === 'number') this.runs = snapshot.runs;
  }
}

function makeAgent() {
  const llm = new EchoLLM();
  const feature = new TurnInjectionFeature();
  const agent = new Agent({
    llm,
    maxTurns: 2,
    name: 'PartialCompactRollbackAgent',
    systemMessage: 'partial compact rollback test',
  }).use(feature);
  return { agent, llm, feature };
}

function makeCtx(agent, sessionId = 'partial-compact-session') {
  const saved = [];
  const sessionStore = {
    async save(id, snapshot) {
      saved.push({ id, snapshot });
    },
  };
  const ctx = {
    agentId: 'partial-compact-agent',
    sessionId,
    PREBUILT_AGENT_MAX_TOKENS_CAP: 1000,
    agent,
    sessionStore,
    postJson: async () => ({}),
  };
  return { ctx, saved };
}

describe('partial compact use the turn checkpoint boundary', () => {
  it('cuts a turn with injections at its checkpoint boundary and appends the summary without restore override', async () => {
    const { agent, llm } = makeAgent();
    try {
      await agent.onCall('first');
      await agent.onCall('second');
      await agent.onCall('third');

      const ctxObj = agent.getContext();
      const before = ctxObj.getAll();
      const contentsBefore = before.map(message => String(message.content));
      const injectionSecondAt = contentsBefore.findIndex(content => content.includes('TURN_INJECTION:second'));
      const userSecondAt = contentsBefore.findIndex(content => content === 'second');
      assert.ok(injectionSecondAt > 0 && userSecondAt > injectionSecondAt,
        'D6 places this turn inserted rows before its user message');

      const checkpoint = agent._callCheckpoints.find(entry => entry.callIndex === 1);
      assert.equal(checkpoint.kind, 'context-boundary');
      assert.equal(checkpoint.contextBoundary.messagesLength, injectionSecondAt);
      const expectedKept = before.slice(0, checkpoint.contextBoundary.messagesLength);

      let restoreCalls = 0;
      const originalRestore = ctxObj.restore.bind(ctxObj);
      ctxObj.restore = (...args) => {
        restoreCalls += 1;
        return originalRestore(...args);
      };

      const { ctx, saved } = makeCtx(agent);
      const handlers = createSummaryHandlers(ctx);
      llm.summaryMode = true;
      await handlers.handleInputResponse({
        kind: 'action',
        actionId: 'compact_from_call',
        payload: { callIndex: 1 },
      });

      assert.equal(restoreCalls, 0, 'rollback result must not be overwritten by ctx.restore');
      const after = ctxObj.getAll();
      assert.deepEqual(after.slice(0, expectedKept.length), expectedKept);
      assert.equal(after.length, expectedKept.length + 1);
      const reminder = after.at(-1);
      assert.equal(reminder.role, 'system');
      assert.equal(reminder.turn, 1, 'reminderTurn is restoredCallIndex + 1');
      assert.equal(reminder.source, 'partial-compact');
      assert.match(reminder.content, /已压缩的后续对话摘要/);
      assert.match(reminder.content, /summary of second and third/);

      const contentsAfter = after.map(message => String(message.content));
      assert.ok(contentsAfter.some(content => content.includes('TURN_INJECTION:first')));
      assert.ok(!contentsAfter.some(content => content.includes('TURN_INJECTION:second')));
      assert.ok(!contentsAfter.some(content => content.includes('TURN_INJECTION:third')));
      assert.ok(!contentsAfter.some(content => content === 'second' || content === 'third'));

      assert.ok(ctxObj.getAllEnriched().some(message => String(message.content).includes('summary of second and third')),
        'summary is appended to enrichedMessages, not wiped by restore');

      assert.equal(llm.summaryInputs.length, 1);
      const summaryMessages = llm.summaryInputs[0];
      const markerAt = summaryMessages.findIndex(message => String(message.content).startsWith('[PARTIAL_COMPACT_START]'));
      assert.ok(markerAt > 0);
      assert.equal(summaryMessages[markerAt - 1].content, expectedKept.at(-1).content,
        'summary starts after the turn checkpoint boundary, keeping the preserved prefix');
      assert.ok(String(summaryMessages[markerAt + 1].content).includes('TURN_INJECTION:second'));

      assert.ok(saved.length >= 1);
      const finalSaved = saved.at(-1).snapshot.runtime.context.messages;
      assert.equal(finalSaved.at(-1).content, reminder.content);
    } finally {
      await agent.dispose();
    }
  });

  it('fails clearly when no checkpoint matches the requested callIndex instead of scanning messages', async () => {
    const { agent, llm } = makeAgent();
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => {
      errors.push(args.map(arg => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    };
    try {
      await agent.onCall('first');
      await agent.onCall('second');
      const before = agent.getContext().getAll().map(message => String(message.content));
      const { ctx } = makeCtx(agent);
      const handlers = createSummaryHandlers(ctx);
      llm.summaryMode = true;

      await handlers.handleInputResponse({
        kind: 'action',
        actionId: 'compact_from_call',
        payload: { callIndex: 99 },
      });

      const after = agent.getContext().getAll().map(message => String(message.content));
      assert.deepEqual(after, before, 'no rollback or summary may happen without a checkpoint');
      assert.equal(llm.summaryInputs.length, 0);
      assert.ok(errors.some(line => line.includes('找不到 callIndex=99 对应的 checkpoint')),
        `expected clear missing-checkpoint error, got: ${errors.join(' | ')}`);
    } finally {
      console.error = originalError;
      await agent.dispose();
    }
  });

  it('rejects a legacy full-snapshot checkpoint explicitly instead of deriving a boundary from messages', async () => {
    const { agent, llm } = makeAgent();
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => {
      errors.push(args.map(arg => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    };
    try {
      await agent.onCall('first');
      // 升级前落盘的 checkpoint 只有 runtime.context，没有 contextBoundary。
      agent._callCheckpoints.push({
        kind: 'legacy-full-snapshot',
        callIndex: 1,
        runtime: { callIndex: 0, context: { messages: [{ role: 'user', content: 'legacy' }] } },
      });
      const before = agent.getContext().getAll().map(message => String(message.content));
      const { ctx } = makeCtx(agent);
      const handlers = createSummaryHandlers(ctx);
      llm.summaryMode = true;

      await handlers.handleInputResponse({
        kind: 'action',
        actionId: 'compact_from_call',
        payload: { callIndex: 1 },
      });

      const after = agent.getContext().getAll().map(message => String(message.content));
      assert.deepEqual(after, before, 'no rollback or summary may happen from a snapshot without boundary');
      assert.equal(llm.summaryInputs.length, 0);
      assert.ok(errors.some(line => line.includes('旧版全量快照')),
        `expected explicit legacy-snapshot error, got: ${errors.join(' | ')}`);
    } finally {
      console.error = originalError;
      await agent.dispose();
    }
  });
});
