/**
 * 接续单点编排（ADR-0077）：真实 WorkThread + 真实集成 + 真实提交点，
 * 只 stub 生成入口（sessionApi）与 runtime/归档副作用。
 *
 * 契约：
 *   1. 成功路径：挡板 → 停 runtime → 生成 → successor 交回 → 提交推进 head →
 *      归档原会话；提交阶段用 READY 证据，endKind 取调用方给的提交理由。
 *   2. 失败路径：统一收口——失败事实落 rotation_failed、挡板经框架中止转换
 *      收敛（pendingSuccession 为空 + handoff_aborted 事件）、按声明退役旧
 *      runtime，原始错误原样抛回调用方；不推进 head。
 *   3. admitted=true（挡板已由调用方受理）跳过 begin；stopRuntime=false 时
 *      不重复停 runtime。
 *   4. beginSuccession 把挡板写入失败转成带 code/status 的错误（调用方据此
 *      中断流程）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { WorkThreadRuntimeBridge } from '@agentdevjs/core';
import { createThreadControl } from '../server/thread-control/thread-controller.js';
import { createThreadIntegration } from '../server/thread-control/thread-integration.js';
import { createThreadSuccessionService } from '../server/thread-control/thread-succession.js';
import { createSuccessionOrchestrator } from '../server/thread-control/succession-orchestrator.js';

async function makeEnv() {
  const root = await mkdtemp(path.join(tmpdir(), 'claw-succession-orchestrator-'));
  const control = createThreadControl({
    rootDir: root,
    bridge: new WorkThreadRuntimeBridge({ enabled: false }),
  });
  const integration = createThreadIntegration({ control, publishThreadEvent: () => {} });
  const calls = { stop: [], archive: [], compact: [] };
  const stopManagedAgent = async (agentId, sessionId, options) => {
    calls.stop.push({ agentId, sessionId, options });
  };
  const succession = createThreadSuccessionService({
    threadControl: control,
    threadIntegration: integration,
    stopManagedAgent,
  });
  return { root, control, integration, succession, calls, stopManagedAgent };
}

describe('succession orchestrator (ADR-0077)', () => {
  it('runs the full manual succession: begin → stop → produce → commit → archive', async () => {
    const env = await makeEnv();
    try {
      const thread = await env.control.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } });
      const prepareSeen = [];
      const orchestrator = createSuccessionOrchestrator({
        sessionApi: {
          compactAndResumeCurrentSession: async (params) => {
            env.calls.compact.push(params);
            return { session: { id: 's2', title: '继承标题' }, agent: { id: 'runtime-s2' }, adaptive: { tier: 'summary' } };
          },
        },
        stopManagedAgent: env.stopManagedAgent,
        threadIntegration: env.integration,
        threadSuccession: env.succession,
      });

      const outcome = await orchestrator.executeSuccession({
        agentId: 'coder',
        sessionId: 's1',
        lineageReason: 'summary',
        seedContinuation: false,
        policy: { strategy: 'summarized-nine-section' },
        appendSummary: false,
        startRuntime: true,
        prepareSuccessor: (id) => { prepareSeen.push(id); },
        commitReason: (result) => result.adaptive.tier,
        archiveOriginal: true,
        archiveSession: async (...args) => { env.calls.archive.push(args); },
        stopOptions: { probe: 'manual' },
      });

      assert.equal(outcome.begun.applied, true, '挡板由编排内部立起');
      assert.equal(outcome.successorSessionId, 's2');
      assert.deepEqual(prepareSeen, ['s2'], 'successor 身份在提交前交回账本');
      assert.equal(outcome.commit.applied, true);
      assert.deepEqual(outcome.archive, { requested: true, succeeded: true, error: null });
      assert.equal(env.calls.stop.length, 1);
      assert.deepEqual(env.calls.stop[0], { agentId: 'coder', sessionId: 's1', options: { probe: 'manual' } });
      assert.equal(env.calls.compact.length, 1);
      assert.equal(env.calls.compact[0].preferredAgentId, 'coder');
      assert.equal(env.calls.compact[0].appendSummary, false);
      assert.equal(env.calls.archive.length, 1);
      assert.deepEqual(env.calls.archive[0], ['coder', 's1', true, { includeSessions: false }]);

      const record = await env.control.core.getThread(thread.threadId);
      assert.equal(record.status, 'open');
      assert.equal(record.headSessionId, 's2');
      assert.equal(record.pendingSuccession, null, '换头与清挡板同笔完成');
      const started = record.lifecycleEvents.find((e) => e.type === 'handoff_started');
      assert.equal(started.reason, 'summary', 'begin 记调用方给的理由');
      const completed = record.lifecycleEvents.find((e) => e.type === 'handoff_completed');
      assert.equal(completed.reason, 'summary', 'endKind 取提交理由（adaptive 定档）');
    } finally {
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it('converges a failed succession through one path: rotation_failed + barrier cleared + runtime retired', async () => {
    const env = await makeEnv();
    try {
      const thread = await env.control.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } });
      const orchestrator = createSuccessionOrchestrator({
        sessionApi: {
          compactAndResumeCurrentSession: async () => {
            throw Object.assign(new Error('summary model timed out'), { code: 'compact_or_successor' });
          },
        },
        stopManagedAgent: env.stopManagedAgent,
        threadIntegration: env.integration,
        threadSuccession: env.succession,
      });

      await assert.rejects(
        () => orchestrator.executeSuccession({
          agentId: 'coder',
          sessionId: 's1',
          lineageReason: 'summary',
          seedContinuation: false,
          startRuntime: true,
          stopOptions: { probe: 'initial' },
          failReason: 'context_rotation_failed',
          retireRuntimeOnFailure: true,
        }),
        (error) => /summary model timed out/.test(error.message) && error.code === 'compact_or_successor',
        '原始错误原样抛回调用方',
      );

      const record = await env.control.core.getThread(thread.threadId);
      assert.equal(record.status, 'rotation_failed', '失败事实落盘');
      assert.equal(record.pendingSuccession, null, '挡板经框架中止转换收敛，不等 TTL');
      assert.equal(record.headSessionId, 's1', '旧 head 仍是权威');
      const failed = record.lifecycleEvents.find((e) => e.type === 'handoff_failed');
      assert.equal(failed.reason, 'context_rotation_failed');
      assert.equal(failed.stage, 'compact_or_successor');
      const aborted = record.lifecycleEvents.find((e) => e.type === 'handoff_aborted');
      assert.ok(aborted, '中止事件由框架转换落盘');
      assert.equal(aborted.status, 'rotation_failed');
      assert.equal(aborted.stage, 'compact_or_successor');
      assert.equal(aborted.reason, 'context_rotation_failed');

      assert.equal(env.calls.stop.length, 2, '初次退役 + 失败后退役旧 head');
      assert.deepEqual(env.calls.stop[0].options, { probe: 'initial' });
      assert.equal(env.calls.stop[1].options, undefined);
    } finally {
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it('skips begin and runtime stop when admission was handled and stopRuntime is false', async () => {
    const env = await makeEnv();
    try {
      const thread = await env.control.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } });
      const begun = await env.integration.beginSessionSuccession({
        agentId: 'coder',
        sessionId: 's1',
        reason: 'summary',
        seedContinuation: false,
        operationId: 'op-1',
      });
      assert.equal(begun.applied, true, '前置：挡板已由调用方立起');

      const orchestrator = createSuccessionOrchestrator({
        sessionApi: {
          compactAndResumeCurrentSession: async () => ({ session: { id: 's2' }, agent: { id: 'runtime-s2' } }),
        },
        stopManagedAgent: env.stopManagedAgent,
        threadIntegration: env.integration,
        threadSuccession: env.succession,
      });
      const outcome = await orchestrator.executeSuccession({
        agentId: 'coder',
        sessionId: 's1',
        admitted: true,
        stopRuntime: false,
        lineageReason: 'summary',
        seedContinuation: false,
        commitReason: 'summary',
      });

      assert.equal(outcome.begun, null, '未重复 begin');
      assert.equal(env.calls.stop.length, 0, '未重复停 runtime');
      assert.equal(outcome.commit.applied, true);
      const record = await env.control.core.getThread(thread.threadId);
      assert.equal(record.headSessionId, 's2');
      assert.equal(record.status, 'open');
    } finally {
      await rm(env.root, { recursive: true, force: true });
    }
  });

  it('beginSuccession surfaces a barrier write failure as a coded error and leaves the thread untouched', async () => {
    const env = await makeEnv();
    try {
      const thread = await env.control.core.start({ sessionRef: { agentId: 'coder', sessionId: 's1' } });
      const first = await env.integration.beginSessionSuccession({
        agentId: 'coder', sessionId: 's1', reason: 'summary', seedContinuation: false,
      });
      assert.equal(first.applied, true);

      const orchestrator = createSuccessionOrchestrator({
        sessionApi: { compactAndResumeCurrentSession: async () => { throw new Error('unreachable'); } },
        stopManagedAgent: env.stopManagedAgent,
        threadIntegration: env.integration,
        threadSuccession: env.succession,
      });

      await assert.rejects(
        () => orchestrator.beginSuccession({ agentId: 'coder', sessionId: 's1', reason: 'summary' }),
        (error) => error.code === 'handoff_in_progress' && error.status === 409,
      );
      const record = await env.control.core.getThread(thread.threadId);
      assert.equal(record.status, 'rotating', '既有挡板不被本次失败覆写');
      assert.equal(record.lifecycleEvents.filter((e) => e.type === 'handoff_failed').length, 0);
    } finally {
      await rm(env.root, { recursive: true, force: true });
    }
  });
});
