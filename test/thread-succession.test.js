/**
 * T002 — successor 接力提交与失败收敛 验收测试（node:test，不依赖真实 Runtime）
 *
 * 覆盖工单验收标准：
 * 1. 接力提交点：successor READY 之前不得成为有效 head
 *    （commitSuccession successorReady=false → head 保持旧会话）；
 * 2. 接力成功时原子完成：旧 head 退历史 / successor 成 head /
 *    pendingSuccession 清除 / 接力期间 command 补投递；
 * 3. 成功接力不重复投递 Inbox command（terminal 状态不再入投递集）；
 * 4. APP 归属边界（ADR-0025：线程按 agentId 寻址，会话身份门已退役）、
 *    handoff 损坏、Runtime 超时（= READY 门禁失败）、进程重启 四类
 *    失败均有可断言结果；
 * 5. 失败时 Thread 不推进、记录失败阶段（stage）与原因、
 *    pending 工作归属不丢失（旧 head 保持有效，挡板显式收敛而非 TTL）、
 *    不把 pending 指令投向未知目标；
 * 6. compact / summary / trim 共享 successor 创建入口
 *    （createCompactedResumeFromHandoff）与共享提交点（commitSuccession）——
 *    源码级契约断言，防止各路径各自实现继承逻辑。
 *
 * 数据隔离：AGENTDEV_DATA_DIR 指向临时根（恢复服务直查会话索引判定
 * 旧 head 可承接性，禁止读真实用户数据目录；env 在 server 模块链
 * import 前设置）。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkThreadRuntimeBridge } from '@agentdevjs/core';

const DATA_ROOT = mkdtempSync(path.join(os.tmpdir(), 'claw-t002-recovery-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const { createThreadControl } = await import('../server/thread-control/thread-controller.js');
const { createThreadIntegration } = await import('../server/thread-control/thread-integration.js');
const { createRotationRegistry } = await import('../server/thread-control/rotation-registry.js');
const {
  createThreadSuccessionService,
  createThreadRecoveryService,
  abortPendingSuccession,
} = await import('../server/thread-control/thread-succession.js');
const { createThreadRotationService } = await import('../server/thread-control/thread-rotation.js');
const { readHandoffPackage } = await import('../server/context-continuity/handoff-package.js');
const { getPrebuiltSessionIndexPath } = await import('../server/shared/session-access.js');

after(async () => {
  // DATA_ROOT 含恢复服务读取的隔离会话索引；进程退出前清理
  const { closeAllSessionDbs } = await import('../server/shared/session-access.js');
  closeAllSessionDbs(); // Windows 下打开的 db 句柄会让 rm 报 EBUSY
  await fs.rm(DATA_ROOT, { recursive: true, force: true });
});

/**
 * 播种 coder 会话索引（恢复服务的 head 承接性判定输入）：
 * 只有登记在案的会话可作为崩溃残留收敛的承接 head。
 */
async function seedCoderSessionIndex(sessionIds) {
  const indexPath = getPrebuiltSessionIndexPath('coder');
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  await fs.writeFile(indexPath, JSON.stringify({
    revision: 1,
    activeSessionId: null,
    sessions: sessionIds.map((id) => ({ id, title: `T-${id}` })),
  }), 'utf8');
}

// ─── 夹具 ─────────────────────────────────────────────────────────

let counter = 0;

/**
 * 一套 hermetic 环境：独立数据目录 + 可投递 bridge。
 * stopped 记录 stopManagedAgent 调用（失败 successor 的 runtime 退役证据）。
 */
function makeEnvironment(bridgeOptions = {}) {
  const stopped = [];
  const root = mkdtempSync(path.join(os.tmpdir(), 'claw-succession-base-'));
  const control = createThreadControl({
    rootDir: path.join(root, `sc-${++counter}`),
    bridge: new WorkThreadRuntimeBridge(bridgeOptions),
  });
  // 隔离的在办登记实例：begin / 终局咽喉与幽灵扫描共用同一份事实
  const registry = createRotationRegistry();
  const integration = createThreadIntegration({ control, rotationRegistry: registry });
  const succession = createThreadSuccessionService({
    threadControl: control,
    threadIntegration: integration,
    stopManagedAgent: async (agentId, sessionId) => { stopped.push({ agentId, sessionId }); },
    rotationRegistry: registry,
  });
  const recovery = createThreadRecoveryService({ threadControl: control, rotationRegistry: registry });
  return { root, control, core: control.core, integration, succession, recovery, registry, stopped };
}

/** 建一个 coder 线程：root 会话即 coder APP 会话（归属即身份）。 */
async function startCoderThread(env, rootSessionId = 's1') {
  return env.core.start({ sessionRef: { agentId: 'coder', sessionId: rootSessionId } });
}

// ─── 1. 接力成功：原子完成四件事 ─────────────────────────────────

describe('T002: 接力成功（提交点原子完成）', () => {
  test('READY successor is committed: old head to history, new head, barrier cleared, staged commands delivered', async () => {
    const turns = [];
    const env = makeEnvironment({
      enabled: true,
      resolveRuntimeViewerId: (_a, s) => (s === 's2' ? 'viewer-s2' : null),
      submitTurn: async (params) => { turns.push(params); return { success: true }; },
    });
    try {
      const thread = await startCoderThread(env, 's1');
      await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'trim' });
      await env.core.appendCommand({ threadId: thread.threadId, text: '接力期间积累的指令' });

      // 交接窗口内不投递（旧 head 即将退役）
      const blocked = await env.core.deliverPendingCommands(thread.threadId);
      assert.equal(blocked.reason, 'handoff_in_progress');
      assert.equal(turns.length, 0);

      // 提交点：successor READY（compact 流程内的 ready 证据）
      const outcome = await env.succession.commitSuccession({
        agentId: 'coder',
        fromSessionId: 's1',
        toSessionId: 's2',
        reason: 'trim',
        successorReady: true,
      });

      assert.equal(outcome.applied, true);
      // R3：恢复指令随 begin 挡板由框架原子播种，与交接期积累指令一起补投递
      assert.equal(outcome.delivery.delivered, 2);
      assert.equal(turns.length, 2);
      for (const turn of turns) {
        assert.equal(turn.agentId, 'viewer-s2', '投递给新 head 的 runtime');
      }
      assert.ok(turns.some((t) => t.text === '接力期间积累的指令'), '积累指令进入补投递');

      // 原子四件套
      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.headSessionId, 's2', 'successor 成为 head');
      assert.equal(record.pendingSuccession, null, 'pendingSuccession 清除');
      assert.equal(record.status, 'open');
      assert.equal(record.sessionChain.length, 2);
      assert.equal(record.sessionChain[0].role, 'predecessor', '旧 head 退为历史');
      assert.equal(record.sessionChain[0].endKind, 'trim');
      assert.equal(record.sessionChain[0].successorSessionId, 's2');
      assert.equal(record.commands[0].status, 'delivered');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('committed commands are never re-delivered (no duplicate Inbox delivery)', async () => {
    const turns = [];
    const env = makeEnvironment({
      enabled: true,
      resolveRuntimeViewerId: (_a, s) => (s === 's2' ? 'viewer-s2' : null),
      submitTurn: async (params) => { turns.push(params); return { success: true }; },
    });
    try {
      const thread = await startCoderThread(env, 's1');
      await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'summary' });
      await env.core.appendCommand({ threadId: thread.threadId, text: '只投一次' });

      await env.succession.commitSuccession({
        agentId: 'coder',
        fromSessionId: 's1',
        toSessionId: 's2',
        reason: 'summary',
        successorReady: true,
      });
      // R3：播种恢复指令 + 交接期指令各投一次
      assert.equal(turns.length, 2);

      // 提交后再触发投递（runtime-ready 钩子 / 手动 deliver）：
      // terminal 指令不再进入投递集
      const again = await env.core.deliverPendingCommands(thread.threadId);
      assert.equal(again.delivered, 0);
      assert.equal(again.attempted, 0);
      assert.equal(turns.length, 2, '成功接力不会重复投递');

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.commands[0].attempts, 1);
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('concurrent commit losing the head race is a void, not a recorded failure', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
       // 另一并发操作已把 head 推进到 s2（本操作再提交 → head_mismatch）
       await env.core.beginSessionHandoff({ threadId: thread.threadId, fromSessionId: 's1', reason: 'trim', seedContinuation: false });
       await env.core.advanceHead({ threadId: thread.threadId, toSessionId: 's2', fromSessionId: 's1', endKind: 'trim' });

      const outcome = await env.succession.commitSuccession({
        agentId: 'coder',
        fromSessionId: 's1',
        toSessionId: 's2',
        reason: 'trim',
        successorReady: true,
      });
      assert.equal(outcome.applied, false);
      // 并发 void：另一操作已提交，fromSessionId 不再是 head——按旧 head
      // 找不到线程即幂等作废（线程状态已是权威），不记失败。
      assert.equal(outcome.reason, 'no_thread_for_session');

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.status, 'open', 'void 不记 rotation_failed');
      assert.equal(record.headSessionId, 's2');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });
});

// ─── 2. READY 门禁（Runtime 超时 = 未 READY 同源）────────────────

describe('T002: 提交点 READY 门禁（successor 未 READY 不得成为 head）', () => {
  test('not-READY successor is rejected: head stays the old session, failure stage recorded, barrier converged', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'trim' });
      await env.core.appendCommand({ threadId: thread.threadId, text: 'pending 工作' });

      // compact 流程里 waitForManagedRuntimeReady 超时（result.agent=null）
      const outcome = await env.succession.commitSuccession({
        agentId: 'coder',
        fromSessionId: 's1',
        toSessionId: 's2',
        reason: 'trim',
        successorReady: false,
      });

      assert.equal(outcome.applied, false);
      assert.equal(outcome.reason, 'successor_not_ready');
      assert.equal(outcome.stage, 'successor_runtime_not_ready');

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.headSessionId, 's1', 'successor 未 READY 时 Thread head 仍是旧 Session');
      assert.equal(record.sessionChain.length, 1, 'successor 不进链（不进线程成员）');
      assert.equal(record.status, 'rotation_failed');
      assert.equal(record.pendingSuccession, null, '挡板显式收敛，不靠 stale TTL');
      assert.equal(record.commands[0].status, 'pending', 'pending 工作归属不丢失（不取消、不失败）');
      const stages = record.lifecycleEvents
        .filter((e) => e.type === 'handoff_failed')
        .map((e) => e.stage);
      assert.ok(stages.includes('successor_runtime_not_ready'), '失败阶段落盘');
      const aborted = record.lifecycleEvents.find((e) => e.type === 'handoff_aborted');
      assert.ok(aborted, 'handoff_aborted 事件留痕');
      assert.deepEqual(env.stopped, [
        { agentId: 'coder', sessionId: 's2' },
      ], '失败 successor 的半启动 runtime 退役（session 文件保留供审计）');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('after READY-gate failure the old head is authoritative: staged commands deliver to it', async () => {
    const turns = [];
    const env = makeEnvironment({
      enabled: true,
      resolveRuntimeViewerId: (_a, s) => (s === 's1' ? 'viewer-s1' : null),
      submitTurn: async (params) => { turns.push(params); return { success: true }; },
    });
    try {
      const thread = await startCoderThread(env, 's1');
      await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'trim' });
      await env.core.appendCommand({ threadId: thread.threadId, text: '回到旧 head' });

      await env.succession.commitSuccession({
        agentId: 'coder',
        fromSessionId: 's1',
        toSessionId: 's2',
        reason: 'trim',
        successorReady: false,
      });

      // 挡板已收敛：旧 head 的 runtime 就绪时 pending 照常投递
      // （若仍靠 5 分钟 TTL 惰性清除，这里会被 handoff_in_progress 挡住）。
      // R3 唤醒指令的措辞前提（「上下文已精简接续」）在 READY 门失败时不成立
      // ——head 未推进，作废不投（succession_precondition_violated）；重试接续
      // 同 from 再 begin 时幂等键不认 FAILED 会重新播种（wt-58471cd9 事故链修复）。
      const delivery = await env.core.deliverPendingCommands(thread.threadId);
      assert.equal(delivery.delivered, 1, '普通 pending 指令照常投给旧 head');
      assert.equal(turns.length, 1);
      const after = await env.core.getThread(thread.threadId);
      const seeded = after.commands.find((c) => String(c.idempotencyKey || '').startsWith(`succession:${thread.threadId}:`));
      assert.equal(seeded.status, 'failed', 'R3 假前提指令作废');
      assert.equal(seeded.lastReason, 'succession_precondition_violated');
      for (const turn of turns) {
        assert.equal(turn.agentId, 'viewer-s1', 'pending 投向仍有效的旧 head，不投向未知目标');
      }
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });
});

// ─── 3. APP 归属边界（ADR-0025：线程按 agentId 寻址）──────────────

describe('T002: APP 归属边界（线程按 agentId 寻址，无会话身份门）', () => {
  test('commit addressed to another app finds no thread and leaves the record untouched', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'trim' });

      // 线程属于 coder APP：以编程小助手寻址同一 head 会话 → 找不到线程，
      // 幂等作废（不再有跨身份合成/兜底）
      const outcome = await env.succession.commitSuccession({
        agentId: 'programming-helper',
        fromSessionId: 's1',
        toSessionId: 's2',
        reason: 'trim',
        successorReady: true,
      });
      assert.equal(outcome.applied, false);
      assert.equal(outcome.reason, 'no_thread_for_session');

      // 记录零变更：head 不推进、挡板保留（未进入失败收敛，仍处交接中）
      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.headSessionId, 's1');
      assert.equal(record.sessionChain.length, 1);
      assert.equal(record.status, 'rotating');
      assert.equal(record.pendingSuccession.fromSessionId, 's1');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('same-app successor commits without any identity vocabulary on the record', async () => {
    const env = makeEnvironment({
      enabled: true,
      resolveRuntimeViewerId: (_a, s) => (s === 's2' ? 'viewer-s2' : null),
      submitTurn: async () => ({ success: true }),
    });
    try {
      const thread = await startCoderThread(env, 's1');
      await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'trim' });

      const outcome = await env.succession.commitSuccession({
        agentId: 'coder',
        fromSessionId: 's1',
        toSessionId: 's2',
        reason: 'trim',
        successorReady: true,
      });
      assert.equal(outcome.applied, true);

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.agentId, 'coder', '归属即结构事实');
      assert.equal(record.workspaceId, 'coder');
      assert.equal(record.identity, null, '记录不再携带会话身份词汇');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });
});

// ─── 4. handoff 损坏（接力材料校验失败）──────────────────────────

describe('T002: handoff 损坏（材料校验失败阶段可断言）', () => {
  let handoffRoot;
  before(async () => { handoffRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-handoff-damaged-')); });
  after(async () => { await fs.rm(handoffRoot, { recursive: true, force: true }); });

  test('readHandoffPackage rejects a corrupted package with a stable machine code', async () => {
    const dir = path.join(handoffRoot, 'context-handoffs', 'programming-helper');
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, 'h1.json');
    await fs.writeFile(filePath, JSON.stringify({ schemaVersion: 999, handoffId: 'h1' }), 'utf8');

    await assert.rejects(
      () => readHandoffPackage({ userDataRoot: handoffRoot, agentId: 'programming-helper', handoffId: 'h1' }),
      (err) => err.code === 'handoff_invalid' && err.statusCode === 400,
    );
  });

  test('a handoff_invalid failure converges the thread without advancing the head', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'summary' });
      await env.core.appendCommand({ threadId: thread.threadId, text: '待投递' });

      // 路由 / rotation 生成阶段抛出 error.code='handoff_invalid' 后的收敛
      const failure = await env.succession.failSuccession({
        agentId: 'coder',
        fromSessionId: 's1',
        reason: 'compact_failed',
        stage: 'handoff_invalid',
        error: 'Unsupported handoff schema version: 999',
      });
      assert.equal(failure.applied, true);

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.headSessionId, 's1', 'Thread 不推进 head');
      assert.equal(record.status, 'rotation_failed');
      assert.equal(record.pendingSuccession, null, '挡板显式收敛');
      assert.equal(record.commands[0].status, 'pending', 'pending 工作归属不丢失');
      assert.ok(record.lifecycleEvents.some(
        (e) => e.type === 'handoff_failed' && e.stage === 'handoff_invalid' && e.error.includes('Unsupported handoff'),
      ), '失败阶段与原因落盘');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });
});

// ─── 5. 进程重启：按落盘状态收敛（不靠内存 TTL）──────────────────

describe('T002: 进程重启按落盘状态收敛', () => {
  async function seedInterruptedHandoff(env, thread, { startedAt, stage = 'started' } = {}) {
    // 模拟进程崩溃：prepare（begin）完成、commit 未完成，挡板留在盘上
    await env.core.store.update(thread.threadId, (draft) => {
      draft.status = 'rotating';
      draft.pendingSuccession = {
        fromSessionId: draft.headSessionId,
        reason: 'trim',
        stage,
        startedAt: startedAt ?? Date.now(),
      };
      return draft;
    });
  }

  test('fresh (non-stale) interrupted handoff is converged at restart — state, not TTL', async () => {
    const turns = [];
    // 旧 head s1 在会话索引内（可承接）；ADR-0025 后承接性判定 = 会话存在性
    await seedCoderSessionIndex(['s1']);
    const env = makeEnvironment({
      enabled: true,
      resolveRuntimeViewerId: (_a, s) => (s === 's1' ? 'viewer-s1' : null),
      submitTurn: async (params) => { turns.push(params); return { success: true }; },
    });
    try {
      const thread = await startCoderThread(env, 's1');
      await env.core.appendCommand({ threadId: thread.threadId, text: '崩溃前的 pending' });
      // startedAt = 现在：TTL 视角「新鲜」，若靠 stale 惰性清除要再等 5 分钟
      await seedInterruptedHandoff(env, thread, { startedAt: Date.now() });

      const report = await env.recovery.convergeInterruptedSuccessions();
      assert.equal(report.converged.length, 1);
      assert.equal(report.converged[0].threadId, thread.threadId);
      assert.equal(report.converged[0].stage, 'commit_not_reached', 'stage 透传（崩溃于 commit 之前）');
      assert.equal(report.converged[0].reason, 'restart_convergence');

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.headSessionId, 's1', '重启不推进 head');
      assert.equal(record.status, 'rotation_failed', '明确失败态，不是旋转中的僵尸');
      assert.equal(record.pendingSuccession, null, '挡板清除：不留永久挡板');
      assert.ok(record.lifecycleEvents.some((e) => e.type === 'handoff_aborted'));
      assert.equal(record.commands[0].status, 'pending', 'pending 工作归属保留');

      // 状态驱动补投：旧 head runtime 就绪后 pending 照常送达
      const delivery = await env.core.deliverPendingCommands(thread.threadId);
      assert.equal(delivery.delivered, 1);
      assert.equal(turns[0].agentId, 'viewer-s1');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('interrupted handoff with an unusable old head fails its pending commands instead of delivering to an unknown target', async () => {
    const turns = [];
    // 旧 head 会话不在会话索引内（会话被删 / 从未落盘）→ 无法承接
    await seedCoderSessionIndex(['another-session']);
    const env = makeEnvironment({
      enabled: true,
      resolveRuntimeViewerId: (_a, s) => (s === 'ghost-head' ? 'viewer-ghost' : null),
      submitTurn: async (params) => { turns.push(params); return { success: true }; },
    });
    try {
      const thread = await startCoderThread(env, 'ghost-head');
      await env.core.appendCommand({ threadId: thread.threadId, text: '无人承接的工作' });
      await seedInterruptedHandoff(env, thread);

      const report = await env.recovery.convergeInterruptedSuccessions();
      assert.equal(report.converged.length, 1);
      assert.equal(report.converged[0].reason, 'head_session_missing');

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.status, 'rotation_failed');
      assert.equal(record.pendingSuccession, null);
      assert.equal(record.commands[0].status, 'failed');
      assert.equal(record.commands[0].lastReason, 'head_session_missing', '归属留痕，不投向未知目标');
      assert.equal(turns.length, 0, '永不投递');

      // 即使旧 head runtime「就绪」也不投（已 failed，terminal）
      const delivery = await env.core.deliverPendingCommands(thread.threadId);
      assert.equal(delivery.delivered, 0);
      assert.equal(turns.length, 0);
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('threads without an interrupted handoff are left untouched', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      // 正常的 rotation_failed（失败路径已显式收敛，挡板为空）
      await env.core.failSessionHandoff(thread.threadId, { reason: 'x', stage: 'compact_or_successor' });
      await env.core.store.update(thread.threadId, (draft) => {
        if (draft.status === 'rotating') draft.status = 'open';
        return draft;
      });

      const report = await env.recovery.convergeInterruptedSuccessions();
      assert.equal(report.converged.length, 0, '无交接残留 → no-op');
      assert.equal(report.examined, 1);
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('interrupted handoff stage is carried through when the barrier recorded one', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      await seedInterruptedHandoff(env, thread, { stage: 'successor_runtime_not_ready' });

      const report = await env.recovery.convergeInterruptedSuccessions();
      assert.equal(report.converged[0].stage, 'successor_runtime_not_ready', '落盘 stage 透传');
      const record = await env.core.getThread(thread.threadId);
      assert.ok(record.lifecycleEvents.some(
        (e) => e.type === 'handoff_failed' && e.stage === 'successor_runtime_not_ready',
      ));
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  // ── 启动收敛范围：indexed 预筛 + 在办登记复核 ──────────────────
  // 监听前只读索引摘要显示「交接未终结」的线程记录；全量范围留给服务就绪
  // 后的后台补跑，并跳过本进程在办的接续。

  /** 以可控的索引摘要装配恢复服务：记录读写仍走真实 store。 */
  function recoveryOver(env, listThreads, getThread = id => env.core.getThread(id)) {
    return createThreadRecoveryService({
      threadControl: {
        core: {
          listThreads,
          getThread,
          store: env.core.store,
          failSessionHandoff: (...args) => env.core.failSessionHandoff(...args),
          abortSessionHandoff: (...args) => env.core.abortSessionHandoff(...args),
        },
      },
      rotationRegistry: env.registry,
    });
  }

  test('indexed scope reads only the threads whose index summary shows an unfinished handoff', async () => {
    await seedCoderSessionIndex(['s1', 's2', 's3']);
    const env = makeEnvironment();
    try {
      const healthy = await startCoderThread(env, 's1');
      const interrupted = await startCoderThread(env, 's2');
      await seedInterruptedHandoff(env, interrupted);
      // 失败事实已落盘、收敛前崩溃：rotation_failed 且挡板仍在。运行期幽灵
      // 扫描只认 rotating，这类残留归启动收敛——监听前的索引范围必须读到它。
      const failedWithBarrier = await startCoderThread(env, 's3');
      await seedInterruptedHandoff(env, failedWithBarrier);
      await env.core.failSessionHandoff(failedWithBarrier.threadId, { reason: 'x', stage: 'compact_or_successor' });
      const failedBefore = await env.core.getThread(failedWithBarrier.threadId);
      assert.equal(failedBefore.status, 'rotation_failed', '场景前置：失败态');
      assert.ok(failedBefore.pendingSuccession, '场景前置：挡板仍在');

      const read = [];
      const recovery = recoveryOver(env, () => env.core.listThreads(), async (id) => {
        read.push(id);
        return env.core.getThread(id);
      });
      const indexed = await recovery.convergeInterruptedSuccessions({ scope: 'indexed' });
      assert.deepEqual(indexed.converged.map(row => row.threadId).sort(),
        [interrupted.threadId, failedWithBarrier.threadId].sort());
      assert.equal(indexed.examined, 2, '摘要命中的才读记录');
      assert.ok(!read.includes(healthy.threadId), '健康线程不触记录文件');
      for (const id of [interrupted.threadId, failedWithBarrier.threadId]) {
        assert.equal((await env.core.getThread(id)).pendingSuccession, null, `${id} 挡板已收敛`);
      }

      // 缺省范围仍是全量：健康线程照常读记录
      read.length = 0;
      const full = await recovery.convergeInterruptedSuccessions();
      assert.equal(full.examined, 3);
      assert.ok(read.includes(healthy.threadId));
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('indexed scope trusts the index summary; the full scope still converges a record newer than its index', async () => {
    await seedCoderSessionIndex(['s1']);
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      await seedInterruptedHandoff(env, thread);
      // 崩溃落在「记录已写、索引未写」之间：摘要还是健康态
      const staleIndex = recoveryOver(env, async () => [
        { threadId: thread.threadId, status: 'open', handoffStartedAt: 0, handoffStage: null },
      ]);
      const preListen = await staleIndex.convergeInterruptedSuccessions({ scope: 'indexed' });
      assert.equal(preListen.examined, 0);
      assert.ok((await env.core.getThread(thread.threadId)).pendingSuccession, '监听前不动它');

      const background = await staleIndex.convergeInterruptedSuccessions();
      assert.equal(background.converged.length, 1);
      assert.equal((await env.core.getThread(thread.threadId)).pendingSuccession, null);
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('full scope leaves a registry-active rotation untouched', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      await seedInterruptedHandoff(env, thread);
      env.registry.begin(thread.threadId, { reason: 'summary' });

      const active = await env.recovery.convergeInterruptedSuccessions();
      assert.equal(active.converged.length, 0, '有接续编排在办，不是崩溃残留');
      assert.ok((await env.core.getThread(thread.threadId)).pendingSuccession, '挡板原样保留');

      env.registry.end(thread.threadId);
      const released = await env.recovery.convergeInterruptedSuccessions();
      assert.equal(released.converged.length, 1, '登记释放后才按落盘状态收敛');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });
});

// ─── 5b. 运行期幽灵挡板收敛（rotation-registry 事实判定）──────────
//
// 启动收敛被整体跳过（listThreads 瞬时失败等）或单线程收敛失败时，崩溃
// 残留的 rotating 记录没有后续收敛触发点：投递被 handoff_in_progress
// 门禁挡住、输入路径按 rotating 跳过 head 唤醒、前端按设计不设本地时间窗
// ——用户消息会滞留锁定气泡等待一个不再存在的接续。运行期判定的权威是
// 进程内在办登记（rotation-registry）：记录 rotating + 无在办编排 = 幽灵
// 投影，立即收敛；真实接续登记在册，跑多久都不误杀——时间判不出编排
// 死活，事实判得出。

describe('T002: 运行期幽灵挡板收敛（rotation-registry）', () => {
  async function seedInterruptedHandoff(env, thread, { startedAt, stage = 'started' } = {}) {
    // 模拟崩溃残留：prepare（begin）完成、commit 未完成，挡板留在盘上
    await env.core.store.update(thread.threadId, (draft) => {
      draft.status = 'rotating';
      draft.pendingSuccession = {
        fromSessionId: draft.headSessionId,
        reason: 'trim',
        stage,
        startedAt: startedAt ?? Date.now(),
      };
      return draft;
    });
  }

  test('registry-active rotation is never swept — no TTL false kill for slow successions', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      // 慢接续：挡板已远超任何 TTL（6 分钟），但编排登记在册（在办事实）
      await seedInterruptedHandoff(env, thread, { startedAt: Date.now() - 6 * 60 * 1000 });
      env.registry.begin(thread.threadId, { reason: 'summary' });

      const report = await env.recovery.convergePhantomRotating();
      assert.equal(report.converged.length, 0, '在办接续不受打扰（TTL 方案会误杀慢接续）');
      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.status, 'rotating', '状态原样保留');
      assert.equal(record.pendingSuccession?.stage, 'started', '挡板原样保留');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('registry-absent phantom barrier is converged immediately — no 5-minute TTL wait', async () => {
    const turns = [];
    await seedCoderSessionIndex(['s1']);
    const env = makeEnvironment({
      enabled: true,
      resolveRuntimeViewerId: (_a, s) => (s === 's1' ? 'viewer-s1' : null),
      submitTurn: async (params) => { turns.push(params); return { success: true }; },
    });
    try {
      const thread = await startCoderThread(env, 's1');
      await env.core.appendCommand({ threadId: thread.threadId, text: '滞留在等待表面的消息' });
      // 幽灵挡板：startedAt「新鲜」（TTL 视角不能清），但本进程无编排在办
      await seedInterruptedHandoff(env, thread, { startedAt: Date.now() });

      const report = await env.recovery.convergePhantomRotating();
      assert.equal(report.converged.length, 1, '幽灵挡板被收敛');
      assert.equal(report.converged[0].reason, 'phantom_rotation_sweep', '审计可区分运行期兜底与重启收敛');

      const record = await env.core.getThread(thread.threadId);
      assert.equal(record.status, 'rotation_failed', '不再是僵尸 rotating');
      assert.equal(record.pendingSuccession, null, '挡板清除');
      assert.equal(record.commands[0].status, 'pending', '滞留消息归属保留，等补投');

      // 收敛后投递门禁解除：旧 head runtime 就绪即可送达（不再 handoff_in_progress）
      const delivery = await env.core.deliverPendingCommands(thread.threadId);
      assert.equal(delivery.delivered, 1);
      assert.equal(turns.length, 1);
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('summary pre-filter: non-rotating threads skip record-level checks entirely', async () => {
    const env = makeEnvironment();
    try {
      await startCoderThread(env, 's1'); // 正常 open 线程
      const report = await env.recovery.convergePhantomRotating();
      assert.equal(report.examined, 0, '非 rotating 摘要预筛即跳过（零记录读）');
      assert.equal(report.converged.length, 0);
      const record = await env.core.getThread((await env.core.listThreads())[0].threadId);
      assert.equal(record.status, 'open');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });

  test('begin / terminal choke points pair the registration (beginSessionSuccession ↔ commit / fail finally)', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');

      // begin 咽喉：挡板立起即在办登记——扫描据此放行真实接续
      const begun = await env.integration.beginSessionSuccession({ agentId: 'coder', sessionId: 's1', reason: 'trim' });
      assert.equal(begun.applied, true);
      assert.ok(env.registry.isActive(thread.threadId), '挡板立起 → 登记在册');
      const duringRotation = await env.recovery.convergePhantomRotating();
      assert.equal(duringRotation.converged.length, 0, '登记在册的接续不被扫描收敛');

      // 终局（READY 门禁拒绝 → failSuccession）：finally 注销登记
      const commit = await env.succession.commitSuccession({
        agentId: 'coder', fromSessionId: 's1', toSessionId: 's2', reason: 'trim', successorReady: false,
      });
      assert.equal(commit.applied, false, 'READY 门禁拒绝提交');
      assert.equal(env.registry.isActive(thread.threadId), false, '终局 finally 释放登记——扫描能收敛残留的前提');
      const record = await env.core.getThread(thread.threadId);
      assert.notEqual(record.status, 'rotating', '终局路径同时完成记录级收敛');
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });
});

// ─── 6. 三条路径共享 successor 创建入口与提交点（源码契约）──────

describe('T002: compact / summary / trim 共享入口（不各自实现继承逻辑）', () => {
  let sessionRoutes;
  let handoffHelpers;
  let rotationSrc;
  let orchestratorSrc;

  before(async () => {
    sessionRoutes = await fs.readFile(
      new URL('../server/routes/session.js', import.meta.url), 'utf8',
    );
    handoffHelpers = await fs.readFile(
      new URL('../server/routes/session-handoff-helpers.js', import.meta.url), 'utf8',
    );
    rotationSrc = await fs.readFile(
      new URL('../server/thread-control/thread-rotation.js', import.meta.url), 'utf8',
    );
    orchestratorSrc = await fs.readFile(
      new URL('../server/thread-control/succession-orchestrator.js', import.meta.url), 'utf8',
    );
  });

  test('compact_and_resume route delegates both branches to the succession orchestrator (ADR-0077)', () => {
    const start = sessionRoutes.indexOf("app.post('/protoclaw/context_handoffs/compact_and_resume'");
    const end = sessionRoutes.indexOf("app.post('/protoclaw/prebuilt_sessions/activate'", start);
    const route = sessionRoutes.slice(start, end);
    const executeCalls = route.split('executeSuccession({').length - 1;
    assert.ok(executeCalls >= 2, `detached 与同步分支都经统一编排（实际 ${executeCalls} 处）`);
    assert.equal((route.split('commitSuccession({').length - 1), 0, '路由不再自行调用提交点');
    assert.equal((route.split('failSessionSuccession({').length - 1), 0, '路由不再直调 integration 的失败收敛');
    assert.ok(!route.includes('threadSuccession.failSuccession'), '路由不再直调提交服务的失败收敛');
    assert.match(route, /seedContinuation:\s*false/, '手动接续显式免播恢复指令');
    // 统一编排内：提交点 READY 门证据与唯一失败收口
    assert.match(orchestratorSrc, /successorReady:\s*result\?\.agent\s*!=\s*null/);
    assert.match(orchestratorSrc, /commitSuccession\(/);
    assert.match(orchestratorSrc, /failSuccession\(/);
  });

  test('context guard rotation delegates to the same succession orchestrator', () => {
    assert.match(rotationSrc, /executeSuccession\(\{/);
    assert.match(rotationSrc, /admitted:\s*true/);
    assert.match(rotationSrc, /seedContinuation:\s*true/, '自动接续保持播种恢复指令');
    assert.doesNotMatch(rotationSrc, /seedContinuation:\s*false/, '自动接续不免播恢复指令');
    assert.equal((rotationSrc.split('commitSuccession({').length - 1), 0, '自动接续不再自行调用提交点');
  });

  test('all three paths share one successor creation entry (createCompactedResumeFromHandoff)', () => {
    // compactAndResumeCurrentSession（compact / trim+summary）与
    // compactAndResumeFromProvidedSummary（summary）都收敛到同一入口
    const current = handoffHelpers.indexOf('async function compactAndResumeCurrentSession');
    const provided = handoffHelpers.indexOf('async function compactAndResumeFromProvidedSummary');
    const tail = handoffHelpers.indexOf('async function exportProvidedSummaryHandoff');
    assert.ok(current > 0 && provided > current && tail > provided);
    const compactBody = handoffHelpers.slice(current, provided);
    const summaryBody = handoffHelpers.slice(provided, tail);
    assert.match(compactBody, /return createCompactedResumeFromHandoff\(/);
    assert.match(summaryBody, /return createCompactedResumeFromHandoff\(/);
  });

  test('thread rotation consumes the shared commit point and records ready-gate failures', async () => {
    // 端到端（stub sessionApi）：compact 产出 agent=null（READY 等待超时）
    const calls = { stop: [], begin: [], commit: [], fail: [], command: [] };
    const root = mkdtempSync(path.join(os.tmpdir(), 'claw-succession-rot-'));
    const control = createThreadControl({
      rootDir: path.join(root, 'rot'),
      bridge: new WorkThreadRuntimeBridge({ enabled: false }),
    });
    const integration = createThreadIntegration({ control });
    const succession = createThreadSuccessionService({
      threadControl: control,
      threadIntegration: integration,
      stopManagedAgent: async () => {},
    });
    try {
      const service = createThreadRotationService({
        sessionApi: {
          updateSessionIndex: async (_a, mutator) => mutator({ sessions: [] }),
          compactAndResumeCurrentSession: async () => ({ session: { id: 'session-next' }, agent: null }),
        },
        stopManagedAgent: async (agentId, sessionId) => { calls.stop.push({ agentId, sessionId }); },
        threadIntegration: integration,
        threadControl: control,
        threadSuccession: succession,
      });

      const thread = await control.core.start({ sessionRef: { agentId: 'coder', sessionId: 'session-1' } });
      await control.core.appendCommand({ threadId: thread.threadId, text: '轮换期间指令' });
      const result = await service.handleContextGuard('coder', 'session-1');

      assert.equal(result.applied, false);
      assert.equal(result.stage, 'successor_runtime_not_ready');
      const record = await control.core.getThread(thread.threadId);
      assert.equal(record.headSessionId, 'session-1', '未 READY：head 不推进');
      assert.equal(record.status, 'rotation_failed');
      assert.equal(record.pendingSuccession, null);
      assert.equal(record.commands[0].status, 'pending');
      assert.equal(calls.command.length, 0, '失败棒次不追加恢复指令');
      assert.ok(calls.stop.length >= 1, '旧 head runtime 退役');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

// ─── 7. abortPendingSuccession 纯逻辑 ─────────────────────────────

describe('T002: 挡板显式收敛（abortPendingSuccession）', () => {
  test('clears the barrier and lands open with an audit event', async () => {
    const env = makeEnvironment();
    try {
      const thread = await startCoderThread(env, 's1');
      await env.core.beginSessionHandoff({ threadId: thread.threadId, fromSessionId: 's1', reason: 'trim' });
      let record = await env.core.getThread(thread.threadId);
      assert.equal(record.status, 'rotating');

      await abortPendingSuccession(env.core, thread.threadId, {
        stage: 'compact_or_successor',
        reason: 'handoff_failed',
        error: 'boom',
      });
      record = await env.core.getThread(thread.threadId);
      assert.equal(record.pendingSuccession, null);
      assert.equal(record.status, 'open');
      assert.equal(record.lastLifecycleEvent.type, 'handoff_aborted');
      assert.equal(record.lastLifecycleEvent.stage, 'compact_or_successor');

      // 幂等：无挡板时 no-op
      const before = (await env.core.getThread(thread.threadId)).revision;
      await abortPendingSuccession(env.core, thread.threadId, { stage: 'x', reason: 'y' });
      const after = await env.core.getThread(thread.threadId);
      assert.equal(after.revision, before);
    } finally {
      await fs.rm(env.root, { recursive: true, force: true });
    }
  });
});
