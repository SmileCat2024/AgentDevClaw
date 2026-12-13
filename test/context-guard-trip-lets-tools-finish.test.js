import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent } from '@agentdevjs/core';
import { CallArbiter } from '../server/call-arbiter.js';
import { ContextGuardFeature, ContextRotationTriggerFeature } from '../local-features/dist/context-guard/src/index.js';

// 过界那一步已经发出的工具调用要先执行完，本轮才被打断（ADR-0040）。
// 真实 Agent（ReAct 循环）、真实 CallArbiter、真实守卫 feature，只替换模型回复：
// 第 2 步的回复带工具调用，且它的用量第一次过线（阈值 1000 × 80% = 800）。
import { staticFeatureManifest } from '../prebuilt-agents/official/creative-workshop/agent.js';
const workshop = { agentId: 'creative-workshop', sessionId: 'cw-crossing', serverOrigin: 'http://claw.test' };
const cases = [
  {
    label: 'Creative workshop interactive guard', cause: 'context_rotation', reported: 'workshop',
    make: () => staticFeatureManifest.find(f => f.name === 'context-guard').create({
      runtimeIdentity: workshop, config: { contextGuard: { contextLength: 1000, compressRatio: 80 } },
    }),
  },
  {
    label: 'ContextGuardFeature in rotate mode',
    cause: 'context_rotation',
    reported: 'http',
    make: () => new ContextGuardFeature({
      allowRotation: true, contextLength: 1000, compressRatio: 80,
      agentId: 'programming-helper', sessionId: 's1', serverOrigin: 'http://claw.test',
    }),
  },
  {
    label: 'ContextGuardFeature in interrupt mode',
    cause: null,
    reported: 'none',
    make: () => new ContextGuardFeature({ contextLength: 1000, compressRatio: 80 }),
  },
  {
    label: 'ContextRotationTriggerFeature',
    cause: 'context_rotation',
    reported: 'callback',
    make: ({ trips }) => new ContextRotationTriggerFeature({
      contextLength: 1000, compressRatio: 80, onTrip: (trip) => trips.push(trip),
    }),
  },
];

for (const { label, cause, reported, make } of cases) {
  test(`${label}: tool calls issued by the crossing step finish before the turn is interrupted`, { timeout: 4000 }, async (t) => {
    const executed = [];
    const trips = [];
    const posted = [];
    const replies = [
      { toolCalls: [{ id: 'c1', name: 'probe', arguments: { label: 'before' } }], usage: { inputTokens: 100, outputTokens: 5 } },
      { toolCalls: [{ id: 'c2', name: 'probe', arguments: { label: 'crossing' } }], usage: { inputTokens: 900, outputTokens: 5 } },
    ];
    let modelCalls = 0;
    let arbiter;
    let sentDuringCrossingStepSettled;
    const guard = make({ trips });
    const agent = new Agent({
      llm: { chat: async () => {
        modelCalls += 1;
        return replies.shift() ?? { content: 'the turn went on past the crossing step' };
      } },
      tools: [{
        name: 'probe', description: 'records that it ran', parameters: {},
        execute: async ({ label }) => {
          executed.push(label);
          // 过界那一步的工具还在跑时到达的消息：它排进队列，等这一步收尾时处置。
          // 等待要在入队的同一刻登记，仲裁器不补发已经终结的轮次。
          if (label === 'crossing') {
            const sent = arbiter.enqueue({ source: 'test', text: 'sent while the crossing step ran' });
            sentDuringCrossingStepSettled = arbiter.waitForCompletion(sent.id);
          }
          return { success: true, label };
        },
      }],
    }).use(guard);
    arbiter = new CallArbiter(agent, {
      turnControl: { permitSegment: async () => 'permitted', finishTurn: async () => 'finished' },
    });
    guard.setCallArbiter(arbiter);
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (String(url).endsWith('/dequeue-input')) return Response.json({ input: null });
      if (String(url).endsWith('/protoclaw/context_guard_event')) posted.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    });

    try {
      const turn = await arbiter.waitForCompletion(arbiter.enqueue({ source: 'test', text: 'go' }).id);

      assert.deepEqual(executed, ['before', 'crossing'], 'the tool call issued by the crossing step runs');
      assert.equal(turn.status, 'cancelled', 'the turn still ends as interrupted');
      assert.equal(turn.interruptedBy ?? null, cause);
      const swept = await sentDuringCrossingStepSettled;
      assert.equal(swept.status, 'cancelled', 'the message sent during the crossing step does not start a turn');
      assert.equal(swept.interruptedBy ?? null, cause);
      assert.equal(modelCalls, 2, 'no model call after the crossing step');

      await new Promise((resolve) => setImmediate(resolve));
      if (reported === 'workshop') {
        assert.equal(posted.length, 1);
        assert.equal(posted[0].agentId, workshop.agentId);
        assert.equal(posted[0].sessionId, workshop.sessionId);
        assert.equal(posted[0].strategy, 'adaptive');
        assert.equal(posted[0].contextGuard.inputTokens, 900);
      } else if (reported === 'http') {
        assert.equal(posted.length, 1, 'the rotation is reported once');
        assert.equal(posted[0].contextGuard.inputTokens, 900);
      } else if (reported === 'callback') {
        assert.equal(trips.length, 1, 'the rotation is reported once');
        assert.equal(trips[0].inputTokens, 900);
      } else {
        assert.equal(posted.length, 0, 'interrupt mode reports no rotation');
        assert.equal(trips.length, 0, 'interrupt mode reports no rotation');
      }
    } finally {
      await arbiter.close('test complete');
    }
  });
}
