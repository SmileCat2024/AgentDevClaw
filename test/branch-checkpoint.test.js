import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { findMissingCheckpoints } from '../server/shared/session-access.js';
import { buildBranchSnapshot, sessionSnapshotRevision } from '../server/routes/session-branch.js';
import { buildSessionTrimPreview } from '../server/routes/session-helpers-pure.js';
import { Agent, CoreLifecycle } from '@agentdevjs/core';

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

it('branches a real Agent snapshot at a completed call boundary and restores it', async () => {
  const source = new Agent({ llm: { async chat() { return { content: 'done' }; } }, maxTurns: 1 });
  const branch = new Agent({ llm: { async chat() { return { content: 'branched' }; } }, maxTurns: 1 });
  try {
    await source.onCall('first');
    const first = await source.createSessionSnapshot('source');
    await source.onCall('second');
    const current = await source.createSessionSnapshot('source');
    const fork = buildBranchSnapshot(current, first.runtime.context.messages.length - 1, { sessionId: 'branch', live: true });
    assert.deepEqual(fork.runtime.context.messages, first.runtime.context.messages);
    assert.equal(fork.runtime.callIndex, first.runtime.callIndex);
    await branch.restoreSessionSnapshot(fork);
    await branch.onCall('third');
    assert.deepEqual(branch.getContext().getAll().filter(message => message.role === 'user').map(message => message.content), ['first', 'third']);
    assert.deepEqual(source.getContext().getAll().filter(message => message.role === 'user').map(message => message.content), ['first', 'second']);
  } finally {
    await Promise.all([source.dispose(), branch.dispose()]);
  }
});

it('branches a complete historical boundary with matching feature state, not state before the retained turn', () => {
  // D6 之后下一轮的注入行位于其用户消息之前，不再落在上一轮 checkpoint 边界内。
  // 轮次预览仍把这些行划进上一轮，切点下标（2）与边界 messagesLength（2）因此分叉：
  // 分支必须按 callIndex 锚点取边界，而不是按 messagesLength === length 匹配。
  const messages = [
    { role: 'user', turn: 0, content: 'image', images: [{ base64: 'abc' }] },
    { role: 'assistant', turn: 0, content: 'done' },
    { role: 'system', turn: 1, content: 'INJECTED_FOR_TURN_1' },
    { role: 'user', turn: 1, content: 'running' },
  ];
  const snapshot = {
    runtime: { callIndex: 1, callState: 'running', featureStates: [{ name: 'later' }],
      context: { messages, enrichedMessages: messages, generation: 0 } },
    rollbackHistory: [{ kind: 'context-boundary', callIndex: 1,
      contextBoundary: { messagesLength: 2, enrichedMessagesLength: 2, sequence: 2, generation: 0 },
      runtimeState: { callIndex: 0, initialized: true, featureStates: [{ name: 'at-boundary' }] } }],
  };
  const branch = buildBranchSnapshot(snapshot, 2, { sessionId: 'new', live: true });
  assert.deepEqual(branch.runtime.context.messages, messages.slice(0, 2));
  assert.deepEqual(branch.runtime.featureStates, [{ name: 'at-boundary' }]);
  assert.equal(branch.runtime.callIndex, 0);
  assert.deepEqual(branch.rollbackHistory, []);
  assert.equal(snapshot.runtime.callState, 'running', 'branch must not alter the running source');
  assert.throws(() => buildBranchSnapshot(snapshot, 3, { live: true }), { code: 'branch_boundary_unavailable' });
  assert.throws(() => buildBranchSnapshot(snapshot, 0, { live: true }), { code: 'branch_boundary_unavailable' });
});

it('branches a turn whose injections precede the user message without pulling in the next turn', async () => {
  const echoLLM = {
    async chat(messages) {
      const lastUser = [...messages].reverse().find(message => message.role === 'user')?.content || '';
      return { content: `reply:${lastUser}` };
    },
  };
  const sourceFeature = new TurnInjectionFeature();
  const source = new Agent({ llm: echoLLM, maxTurns: 1 }).use(sourceFeature);
  const branchFeature = new TurnInjectionFeature();
  const branch = new Agent({ llm: echoLLM, maxTurns: 1 }).use(branchFeature);
  try {
    await source.onCall('first');
    await source.onCall('second');
    const current = await source.createSessionSnapshot('source');
    const messages = current.runtime.context.messages;
    const rounds = buildSessionTrimPreview(messages);
    const cut = rounds[0].msgIndexEnd;
    assert.ok(String(messages[cut].content).includes('TURN_INJECTION:second'),
      'preview round 0 ends on the next turn injection row (D6 placement)');

    const fork = buildBranchSnapshot(current, cut, { sessionId: 'branch', live: true });
    const forkContents = fork.runtime.context.messages.map(message => String(message.content));
    assert.ok(forkContents.some(content => content.includes('TURN_INJECTION:first')));
    assert.ok(forkContents.some(content => content === 'first'));
    assert.ok(!forkContents.some(content => content.includes('TURN_INJECTION:second')));
    assert.ok(!forkContents.some(content => content === 'second'));
    assert.equal(fork.runtime.callIndex, 0);
    assert.ok(fork.runtime.context.messages.length < messages.length);

    await branch.restoreSessionSnapshot(fork);
    assert.equal(branchFeature.runs, 1, 'feature state comes from the same checkpoint (end of turn 0)');
    await branch.onCall('third');
    const branchContents = branch.getContext().getAll().map(message => String(message.content));
    assert.ok(branchContents.some(content => content.includes('TURN_INJECTION:third')));
    assert.ok(!branchContents.some(content => content.includes('TURN_INJECTION:second')));
    assert.deepEqual(
      branch.getContext().getAll().filter(message => message.role === 'user').map(message => message.content),
      ['first', 'third'],
    );
  } finally {
    await Promise.all([source.dispose(), branch.dispose()]);
  }
});

it('branches around an in-turn interjection anchor (fractional callIndex) using the same checkpoint chain', async () => {
  // 插话锚点由框架按 N+1-2^-k 编号（首轮内为 0.5），与轮首（0）和下一轮（1）严格可序。
  // 预览把插话当作独立一轮；两种切点都要落到正确的 checkpoint：
  // 切在首轮末尾 → 0.5 锚点（边界在插话之前）；切在插话轮末尾 → 1（第二轮边界）。
  const source = new Agent({ llm: { async chat() { return { content: 'done' }; } }, maxTurns: 1 });
  try {
    await source.onCall('first');
    const context = source.getContext();
    const anchor = await source.captureInterjectionCheckpoint('interject', context);
    assert.equal(anchor, 0.5);
    context.addUserMessage('interject', anchor);
    context.addAssistantMessage({ content: 'reply-after-interject' }, 0);
    await source.onCall('second');

    const current = await source.createSessionSnapshot('source');
    assert.deepEqual(current.rollbackHistory.map(cp => cp.callIndex), [0, 0.5, 1], 'real anchor chain');
    const rounds = buildSessionTrimPreview(current.runtime.context.messages);
    assert.deepEqual(rounds.map(round => round.turnStart), [0, 0.5, 1], 'preview treats the interjection as its own round');

    const beforeInterjection = buildBranchSnapshot(current, rounds[0].msgIndexEnd, { sessionId: 'b1', live: true });
    const contentsBefore = beforeInterjection.runtime.context.messages.map(message => String(message.content));
    assert.ok(contentsBefore.includes('first'));
    assert.ok(contentsBefore.every(content => !content.includes('interject')));
    assert.equal(beforeInterjection.runtime.callIndex, 0);
    assert.deepEqual(beforeInterjection.rollbackHistory.map(cp => cp.callIndex), [0], 'interjection anchor lies beyond the cut');

    const afterInterjection = buildBranchSnapshot(current, rounds[1].msgIndexEnd, { sessionId: 'b2', live: true });
    const contentsAfter = afterInterjection.runtime.context.messages.map(message => String(message.content));
    assert.ok(contentsAfter.includes('interject'));
    assert.ok(contentsAfter.includes('reply-after-interject'));
    assert.ok(contentsAfter.every(content => content !== 'second'));
    assert.equal(afterInterjection.runtime.callIndex, 0, 'runtimeState of the turn-1 boundary reflects the interjection round end');
    assert.deepEqual(afterInterjection.rollbackHistory.map(cp => cp.callIndex), [0, 0.5]);
  } finally {
    await source.dispose();
  }
});

it('keeps named checkpoints within the branched history and drops those beyond it', () => {
  const snapshot = { runtime: { callIndex: 2, callState: 'idle',
      context: { messages: [{ role: 'assistant', content: 'done' }], enrichedMessages: [], sequence: 1 } },
    rollbackHistory: [],
    namedCheckpoints: [
      { id: 'within', sourceCallIndex: 1 },
      { id: 'at-boundary', sourceCallIndex: 2 },
      { id: 'beyond', sourceCallIndex: 3 },
    ] };
  const branch = buildBranchSnapshot(snapshot, 0);
  assert.deepEqual(branch.namedCheckpoints.map(cp => cp.id), ['within', 'at-boundary']);
});

it('copies an idle final snapshot exactly, and refuses an unproven live legacy tail', () => {
  const snapshot = { runtime: { callIndex: 3, callState: 'idle', featureStates: [{ name: 'final' }],
    context: { messages: [{ role: 'assistant', content: 'done' }], enrichedMessages: [], sequence: 4 } }, rollbackHistory: [] };
  assert.deepEqual(buildBranchSnapshot(snapshot, 0, { live: true }).runtime.featureStates, snapshot.runtime.featureStates);
  delete snapshot.runtime.callState;
  assert.throws(() => buildBranchSnapshot(snapshot, 0, { live: true }), { code: 'branch_boundary_unavailable' });
  assert.equal(buildBranchSnapshot(snapshot, 0).runtime.callIndex, 3);
  assert.notEqual(sessionSnapshotRevision(JSON.stringify(snapshot)), sessionSnapshotRevision(JSON.stringify({ ...snapshot, savedAt: 2 })));
});

describe('Branch checkpoint integrity validation', () => {
  it('returns empty when all user turns have matching checkpoints', () => {
    const messages = [
      { role: 'user', turn: 0 },
      { role: 'assistant', turn: 0 },
      { role: 'user', turn: 1 },
    ];
    const checkpoints = [
      { callIndex: 0 },
      { callIndex: 1 },
    ];
    assert.deepEqual(findMissingCheckpoints(messages, checkpoints), []);
  });

  it('detects user turns without matching checkpoints', () => {
    const messages = [
      { role: 'user', turn: 0 },
      { role: 'user', turn: 1 },
      { role: 'user', turn: 2 },
    ];
    const checkpoints = [{ callIndex: 0 }];
    assert.deepEqual(findMissingCheckpoints(messages, checkpoints), [1, 2]);
  });

  it('ignores non-user messages when collecting turns', () => {
    const messages = [
      { role: 'assistant', turn: 0 },
      { role: 'tool', turn: 0 },
      { role: 'system', turn: 1 },
    ];
    const checkpoints = [];
    assert.deepEqual(findMissingCheckpoints(messages, checkpoints), []);
  });

  it('ignores user messages without numerical turn', () => {
    const messages = [
      { role: 'user', turn: 0 },
      { role: 'user' },
      { role: 'user', turn: 'abc' },
    ];
    const checkpoints = [{ callIndex: 0 }];
    assert.deepEqual(findMissingCheckpoints(messages, checkpoints), []);
  });

  it('handles empty inputs', () => {
    assert.deepEqual(findMissingCheckpoints([], []), []);
  });

  it('reports missing when checkpoints empty but user turns exist', () => {
    const messages = [{ role: 'user', turn: 0 }];
    const checkpoints = [];
    assert.deepEqual(findMissingCheckpoints(messages, checkpoints), [0]);
  });

  it('handles duplicate user turns', () => {
    const messages = [
      { role: 'user', turn: 1 },
      { role: 'assistant', turn: 1 },
      { role: 'user', turn: 1 },
    ];
    const checkpoints = [{ callIndex: 0 }, { callIndex: 1 }];
    // turn=1 has a matching checkpoint (callIndex=1), so no missing
    assert.deepEqual(findMissingCheckpoints(messages, checkpoints), []);
  });
});
