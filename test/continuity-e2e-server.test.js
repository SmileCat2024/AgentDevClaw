/**
 * 连续性改造（ADR-0074）服务端路由级端到端场景。
 *
 * 真实链路：真实 createSessionHelpers / setupSessionRoutes 路由处理函数 +
 * 真实会话索引与快照文件 + 真实 run-prebuilt-agent 子进程（由 startManagedAgent
 * 桩经 harness 拉起，仅按真实契约读取记录 metadata.handoffPath 并传 env）+
 * 本地 OpenAI 兼容假模型服务。
 *
 * 覆盖：分支预览 → 分支路由 → 分支 runtime 消费注入文件；过期预览；非法切点；
 * compact_and_resume（trim / summary）；legacy v1 分支注入兼容；版本不符拒绝。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  startFakeModelServer,
  createContinuityHarness,
  requestVisibleText,
  waitFor,
} from './helpers/continuity-e2e.js';

const root = mkdtempSync(path.join(tmpdir(), 'claw-continuity-server-e2e-'));
for (const key of Object.keys(process.env)) {
  if (/^(AGENTDEV_|PROTOCLAW_|CLAW_|REMOTE_CLAW_)/.test(key) || key === 'PORT') delete process.env[key];
}
process.env.AGENTDEV_DATA_DIR = root;

const CLAUDE_MARKER = 'SERVER_E2E_CLAUDE_BASE_MARK';
const ALPHA_DOC = 'SERVER_E2E_ALPHA_SKILL_DOC';

function countOccurrences(text, needle) {
  let count = 0;
  let offset = 0;
  while (true) {
    const at = text.indexOf(needle, offset);
    if (at < 0) return count;
    count += 1;
    offset = at + needle.length;
  }
}

function messagesOf(snapshot) {
  return snapshot?.runtime?.context?.messages ?? [];
}

function featureState(snapshot, featureName) {
  const states = snapshot?.runtime?.featureStates ?? [];
  return states.find((entry) => (entry.featureName ?? entry.name) === featureName)?.snapshot;
}

function checkpointsOf(snapshot) {
  return (snapshot?.rollbackHistory ?? []).map((entry) => entry.callIndex);
}

const AGENT_ID = 'programming-helper';
let model;
let harness;
let workspaceDir;
let sessionHelpers;
let invokeRoute;
let sessionAccess;
let runtimesBySession;
let sourceId;
let sourceRuntime;
let branchPreview;
let branchNewSessionId;
let branchRuntime;

describe('ADR-0074 服务端路由 → 快照 → runtime 连续性端到端', () => {
  before(async () => {
    workspaceDir = path.join(root, 'workspace');
    mkdirSync(path.join(workspaceDir, '.agentdev', 'skills', 'alpha'), { recursive: true });
    writeFileSync(path.join(workspaceDir, 'CLAUDE.md'), `# 服务端测试项目\n${CLAUDE_MARKER}\n`, 'utf8');
    writeFileSync(path.join(workspaceDir, '.agentdev', 'skills', 'alpha', 'SKILL.md'),
      `---\nname: alpha\ndescription: alpha skill\n---\n\n${ALPHA_DOC}\n`, 'utf8');

    model = await startFakeModelServer();
    harness = await createContinuityHarness({ root, workspaceDir, modelOrigin: model.origin });

    const { discoverAgents } = await import('../server/routes/agent-discovery.js');
    const { createSessionHelpers } = await import('../server/routes/session-helpers.js');
    const { setupSessionRoutes } = await import('../server/routes/session.js');
    sessionAccess = await import('../server/shared/session-access.js');

    runtimesBySession = new Map();
    async function spawnManagedRuntime(sessionId, handoffPath) {
      const runtime = await harness.spawnSession(sessionId, handoffPath ? { handoffPath } : {});
      runtimesBySession.set(sessionId, runtime);
      return runtime;
    }
    async function readRecord(sessionId) {
      const index = await sessionAccess.readSessionIndex(AGENT_ID);
      return index.sessions.find((item) => item.id === sessionId) || null;
    }
    async function startManagedAgent(_agent, sessionId, opts = {}) {
      let handoffPath = opts.extraEnv?.PROTOCLAW_HANDOFF_PATH;
      if (!handoffPath) {
        const record = await readRecord(sessionId).catch(() => null);
        handoffPath = record?.metadata?.handoffPath || '';
      }
      const runtime = await spawnManagedRuntime(sessionId, handoffPath || undefined);
      return { ok: true, id: runtime.agentId, sessionId };
    }
    async function waitForManagedRuntimeReady(_agentId, _timeout, sessionId) {
      const runtime = runtimesBySession.get(sessionId);
      if (!runtime || runtime.child.exitCode !== null) return null;
      return { id: runtime.agentId, name: '编程小助手', connected: true };
    }
    async function stopManagedAgent(_agentId, sessionId) {
      const runtime = runtimesBySession.get(sessionId);
      if (!runtime) return;
      await harness.stopSession(runtime);
      runtimesBySession.delete(sessionId);
    }
    const enrichAgent = async (agent) => agent;
    sessionHelpers = createSessionHelpers({
      readWorkspaceState: async () => ({ forms: {} }),
      writeWorkspaceState: async () => {},
      discoverAgents,
      enrichAgent,
      startManagedAgent,
      waitForManagedRuntimeReady,
    });

    const captured = new Map();
    const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map((method) => [
      method,
      (url, ...handlers) => captured.set(`${method} ${url}`, handlers.at(-1)),
    ]));
    const expressLike = { json: () => (req, res, next) => next() };
    setupSessionRoutes(app, expressLike, {
      ...sessionHelpers,
      requireAgentLight: async (id) => ({ id, name: '测试工作空间' }),
      discoverAgents,
      startManagedAgent,
      stopManagedAgent,
      waitForManagedRuntimeReady,
      waitForProcessExit: async () => {},
      clearUISurfaces: () => {},
      threadLifecycle: { findThreadBySession: async () => null },
      threadRotation: null,
      threadSuccession: null,
      threadDelete: null,
    });

    invokeRoute = async (method, url, data = {}, query = {}) => {
      const handler = captured.get(`${method} ${url}`);
      assert.ok(handler, `route not captured: ${method} ${url}`);
      let statusCode = 200;
      let payload;
      let nextError = null;
      const req = {
        body: data,
        query,
        headers: {},
        method: method.toUpperCase(),
        once() {},
        off() {},
      };
      const res = {
        status(code) { statusCode = code; return this; },
        json(body) { payload = body; return this; },
        set() { return this; },
        end() {},
        once() {},
        off() {},
      };
      await handler(req, res, (error) => { nextError = error || new Error('route called next()'); });
      if (nextError) throw nextError;
      return { status: statusCode, body: payload };
    };
  });

  after(async () => {
    await harness?.cleanup();
    await model?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('真实创建对话 → 多轮注入 → trim 预览 → 分支路由创建新会话', async () => {
    const created = await sessionHelpers.createPrebuiltSession(AGENT_ID, {
      openDirectory: workspaceDir,
      title: '分支与路由端到端',
    });
    sourceId = created.id;
    assert.ok(sourceId.startsWith('session-'));
    sourceRuntime = await harness.spawnSession(sourceId);

    await harness.sendTurn(sourceRuntime, '<<SRC0>> 第一轮');
    await harness.sendTurn(sourceRuntime, '<<SRC1>> 第二轮带技能', { capabilityActivations: ['skill.alpha'] });
    model.enqueue({
      toolCalls: [{
        id: 'call_src_task',
        name: 'task_create',
        arguments: { subject: 'BRANCH_TASK', description: '分支前任务', deliver: 'deliver-x', kind: 'fix' },
      }],
    });
    await harness.sendTurn(sourceRuntime, '<<SRC2>> 创建任务');
    const sourceSnapshot = harness.readSnapshot(sourceId);
    assert.equal(sourceSnapshot.runtime.callIndex, 2);
    assert.equal(featureState(sourceSnapshot, 'todo')?.tasks?.[0]?.subject, 'BRANCH_TASK');

    const previewResponse = await invokeRoute('get', '/protoclaw/session_trim_preview', {}, {
      agentId: AGENT_ID,
      sessionId: sourceId,
    });
    assert.equal(previewResponse.status, 200);
    branchPreview = previewResponse.body;
    assert.ok(Array.isArray(branchPreview.rounds) && branchPreview.rounds.length >= 3);
    const round1 = branchPreview.rounds.find((round) => round.turnStart === 1);
    assert.ok(round1, '预览存在第二轮');
    assert.ok(branchPreview.snapshotRevision);

    const branchResponse = await invokeRoute('post', '/protoclaw/sessions/branch', {
      agentId: AGENT_ID,
      sourceSessionId: sourceId,
      cutMsgIndexEnd: round1.msgIndexEnd,
      snapshotRevision: branchPreview.snapshotRevision,
    });
    assert.equal(branchResponse.status, 200);
    assert.equal(branchResponse.body.ok, true);
    branchNewSessionId = branchResponse.body.newSessionId;
    assert.ok(branchNewSessionId && branchNewSessionId !== sourceId);
    assert.equal(branchResponse.body.runtimeStart, 'async');
    assert.ok(branchResponse.body.keptMessages < branchResponse.body.totalMessages);

    const index = await sessionAccess.readSessionIndex(AGENT_ID);
    const branchRecord = index.sessions.find((item) => item.id === branchNewSessionId);
    assert.ok(branchRecord, '分支会话进入索引');
    assert.equal(branchRecord.metadata.branchSourceSessionId, sourceId);
    assert.equal(branchRecord.metadata.branchCutMsgIndexEnd, round1.msgIndexEnd);
    assert.ok(branchRecord.metadata.handoffPath, '分支注入文件路径写入 metadata');
    assert.equal(branchRecord.metadata.resumeMode, undefined, '分支是独立对话，不继承接续 metadata');

    // 分支注入文件：v2 单一 schema、states 为源会话当前值、只含 branch 形态。
    const injectionPath = branchRecord.metadata.handoffPath;
    assert.ok(existsSync(injectionPath), '创建分支时写入注入文件');
    const injection = JSON.parse(readFileSync(injectionPath, 'utf8'));
    assert.equal(injection.schemaVersion, 2);
    assert.equal(injection.identity.mode, 'branch');
    assert.equal(injection.identity.sourceSessionId, sourceId);
    assert.equal(injection.identity.sourceCallIndex, sourceSnapshot.runtime.callIndex,
      '分支注入包携带源会话轮次编号');
    assert.deepEqual(injection.content.seedMessages, []);
    const todoEntry = injection.states.find((entry) => entry.featureName === 'todo');
    assert.ok(todoEntry);
    assert.equal(todoEntry.state.tasks?.[0]?.subject, 'BRANCH_TASK',
      '注入文件携带源会话当前状态（非切点历史值）');
  });

  it('分支 runtime 启动：快照切片 + branch-import 状态、注入文件一次性消费、新轮与回退可用', async () => {
    await waitFor(() => runtimesBySession.get(branchNewSessionId), { label: 'branch runtime spawned' });
    branchRuntime = runtimesBySession.get(branchNewSessionId);
    const branchSnapshot = harness.readSnapshot(branchNewSessionId);
    const branchTexts = messagesOf(branchSnapshot).map((message) => String(message.content)).join('\n');
    assert.equal(countOccurrences(branchTexts, CLAUDE_MARKER), 1, '分支快照已含基座，不重建');
    assert.ok(branchTexts.includes('<<SRC0>>'));
    assert.ok(branchTexts.includes('<<SRC1>>'));
    assert.equal(countOccurrences(branchTexts, ALPHA_DOC), 1);
    assert.ok(!branchTexts.includes('<<SRC2>>'), '分支切点之后的轮次不进入分支');
    assert.deepEqual(checkpointsOf(branchSnapshot), [0, 1], '分支保留切点之前的 checkpoint 锚点');
    assert.equal(featureState(branchSnapshot, 'todo')?.tasks?.[0]?.subject, 'BRANCH_TASK',
      'branch-import 用源会话当前状态覆盖边界历史状态');

    const branchRecord = (await sessionAccess.readSessionIndex(AGENT_ID)).sessions
      .find((item) => item.id === branchNewSessionId);
    assert.equal(existsSync(branchRecord.metadata.handoffPath), false,
      '分支注入文件被首启 runtime 消费后删除');

    await harness.sendTurn(branchRuntime, '<<BR0>> 分支后的第一轮');
    const request = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1);
    assert.ok(request.includes('<<SRC0>>') && request.includes('<<SRC1>>'));
    assert.ok(request.includes('<<BR0>>'));
    assert.ok(!request.includes('<<SRC2>>'));
    assert.equal(countOccurrences(request, ALPHA_DOC), 1);
    const afterBranchTurn = harness.readSnapshot(branchNewSessionId);
    const newUser = messagesOf(afterBranchTurn).find((message) => message.role === 'user' && message.content === '<<BR0>> 分支后的第一轮');
    assert.equal(newUser.turn, 2, '分支新轮沿用源会话切点后的轮次号');
    assert.equal(afterBranchTurn.runtime.callIndex, 2);

    // 分支内回退到保留的第二轮（callIndex 1）：源会话历史与分支新轮被一起截掉。
    await harness.rollback(branchRuntime, 1);
    const rolled = harness.readSnapshot(branchNewSessionId);
    const rolledTexts = messagesOf(rolled).map((message) => String(message.content)).join('\n');
    assert.ok(!rolledTexts.includes('<<SRC1>>'));
    assert.ok(!rolledTexts.includes('<<BR0>>'));
    assert.ok(rolledTexts.includes('<<SRC0>>'));
    assert.equal(countOccurrences(rolledTexts, CLAUDE_MARKER), 1);
    assert.equal(featureState(rolled, 'todo')?.tasks?.length ?? 0, 0,
      '回退到任务创建前的 check point 时状态取历史快照');

    // 分支会话自己创建任务后重启：注入文件已消费，不得再次 branch-import 覆盖当前状态。
    model.enqueue({
      toolCalls: [{
        id: 'call_branch_own_task',
        name: 'task_create',
        arguments: { subject: 'BRANCH_OWN_TASK', description: '分支自己的任务', deliver: 'own', kind: 'fix' },
      }],
    });
    await harness.sendTurn(branchRuntime, '<<BR1>> 分支自己建任务');
    assert.equal(featureState(harness.readSnapshot(branchNewSessionId), 'todo')?.tasks?.[0]?.subject, 'BRANCH_OWN_TASK');
    await harness.stopSession(branchRuntime);
    runtimesBySession.delete(branchNewSessionId);
    branchRuntime = await harness.spawnSession(branchNewSessionId);
    runtimesBySession.set(branchNewSessionId, branchRuntime);
    const restarted = harness.readSnapshot(branchNewSessionId);
    assert.equal(featureState(restarted, 'todo')?.tasks?.[0]?.subject, 'BRANCH_OWN_TASK',
      '重启不得把分支自己的当前状态覆盖回源会话值');
  });

  it('分支预览过期与非法切点被显式拒绝，且不产生任何会话副作用', async () => {
    const beforeIndex = await sessionAccess.readSessionIndex(AGENT_ID);
    const beforeIds = new Set(beforeIndex.sessions.map((item) => item.id));

    // 源会话继续前进 → 旧预览的 snapshotRevision 失效。
    await harness.sendTurn(sourceRuntime, '<<SRC3>> 预览之后的新一轮');
    const stale = await invokeRoute('post', '/protoclaw/sessions/branch', {
      agentId: AGENT_ID,
      sourceSessionId: sourceId,
      cutMsgIndexEnd: branchPreview.rounds.find((round) => round.turnStart === 1).msgIndexEnd,
      snapshotRevision: branchPreview.snapshotRevision,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'branch_preview_stale');

    // 非法切点（超出消息长度）显式报错，不落盘新会话。
    const freshPreview = (await invokeRoute('get', '/protoclaw/session_trim_preview', {}, {
      agentId: AGENT_ID,
      sessionId: sourceId,
    })).body;
    const sourceSnapshot = harness.readSnapshot(sourceId);
    await assert.rejects(
      invokeRoute('post', '/protoclaw/sessions/branch', {
        agentId: AGENT_ID,
        sourceSessionId: sourceId,
        cutMsgIndexEnd: messagesOf(sourceSnapshot).length,
        snapshotRevision: freshPreview.snapshotRevision,
      }),
      (error) => error?.code === 'branch_boundary_unavailable' || error?.status === 409,
    );

    const afterIndex = await sessionAccess.readSessionIndex(AGENT_ID);
    const newIds = afterIndex.sessions.map((item) => item.id).filter((id) => !beforeIds.has(id));
    assert.deepEqual(newIds, [], '被拒绝的分支不创建任何会话');
  });

  it('compact_and_resume（trim）路由：创建接续会话、写 metadata、真实 runtime 消费并可用', async () => {
    const sourceSnapshotBeforeTrim = harness.readSnapshot(sourceId);
    const response = await invokeRoute('post', '/protoclaw/context_handoffs/compact_and_resume', {
      agentId: AGENT_ID,
      sessionId: sourceId,
      detached: false,
      startRuntime: true,
      reason: 'trim',
      appendSummary: false,
      policy: {},
      archiveOriginal: false,
    });
    assert.equal(response.status, 200);
    const { session, handoff, agent: childAgent, sessionDelta } = response.body;
    assert.ok(session?.id && session.id !== sourceId);
    assert.equal(handoff.identity.mode, 'trim-transcript');
    assert.equal(handoff.identity.sourceSessionId, sourceId);
    assert.equal(handoff.identity.sourceCallIndex, sourceSnapshotBeforeTrim.runtime.callIndex,
      'trim 接续包携带源会话轮次编号');
    assert.equal(childAgent?.source, 'child');
    assert.equal(childAgent?.active_workspace_session_id, session.id);
    assert.ok(sessionDelta?.upsert?.some((item) => item.id === session.id));

    const successorId = session.id;
    const index = await sessionAccess.readSessionIndex(AGENT_ID);
    const record = index.sessions.find((item) => item.id === successorId);
    assert.equal(record.metadata.resumeMode, 'compacted');
    assert.equal(record.metadata.sourceSessionId, sourceId);
    assert.equal(record.metadata.handoffMode, 'trim-transcript');
    assert.ok(record.metadata.handoffPath && existsSync(record.metadata.handoffPath), '接续文件保留供后续审计/重启');
    const sourceRecord = index.sessions.find((item) => item.id === sourceId);
    assert.equal(sourceRecord.hasSummary, true);

    const successorRuntime = runtimesBySession.get(successorId);
    assert.ok(successorRuntime, 'route 经 startManagedAgent 拉起 successor runtime');
    const constructed = harness.readSnapshot(successorId);
    const constructedText = messagesOf(constructed).map((message) => String(message.content)).join('\n');
    assert.equal(countOccurrences(constructedText, CLAUDE_MARKER), 1, 'successor 基座恰好一份');
    assert.ok(constructedText.includes('上下文积累到此处时被精简'));
    assert.equal(featureState(constructed, 'todo')?.tasks?.[0]?.subject, 'BRANCH_TASK',
      'todo 状态随接续包导入 successor');

    await harness.sendTurn(successorRuntime, '<<CONT1>> 接续后的新轮次');
    const request = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1);
    assert.ok(request.includes('<<CONT1>>'));
    assert.ok(request.includes('<<SRC3>>'));
    assert.ok(!request.includes('<<BR1>>'));
    const afterTurn = harness.readSnapshot(successorId);
    const contUser = messagesOf(afterTurn).find((message) => message.role === 'user' && message.content === '<<CONT1>> 接续后的新轮次');
    assert.ok(contUser.turn > 2, 'successor 新轮次号大于被接续历史的轮次号');

    await harness.rollback(successorRuntime, contUser.turn);
    const afterRollback = harness.readSnapshot(successorId);
    assert.ok(!messagesOf(afterRollback).some((message) => String(message.content).includes('<<CONT1>>')));
    assert.ok(messagesOf(afterRollback).some((message) => String(message.content).includes('<<SRC3>>')));
  });

  it('compact_and_resume（summary）路由：摘要模型调用、摘要包落盘与 successor runtime 消费', async () => {
    const successorId = (await sessionAccess.readSessionIndex(AGENT_ID)).sessions
      .find((item) => item.metadata?.resumeMode === 'compacted' && item.metadata?.handoffMode === 'trim-transcript')?.id;
    assert.ok(successorId);
    const sourceSnapshotBeforeSummary = harness.readSnapshot(successorId);
    // 框架 withIdleDeadline 未在成功调用后释放 timer（10 分钟、refed）；
    // 路由在本测试进程内触发摘要调用时临时 unref 长定时器，仅用于测试收尾。
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = originalSetTimeout(fn, ms, ...args);
      if (ms >= 60_000 && typeof timer?.unref === 'function') timer.unref();
      return timer;
    };
    let response;
    try {
      response = await invokeRoute('post', '/protoclaw/context_handoffs/compact_and_resume', {
        agentId: AGENT_ID,
        sessionId: successorId,
        detached: false,
        startRuntime: true,
        reason: 'summary',
        policy: { strategy: 'summarized-nine-section' },
        archiveOriginal: false,
      });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    assert.equal(response.status, 200);
    const { session, handoff, agent: childAgent } = response.body;
    assert.ok(session?.id && session.id !== successorId);
    assert.equal(handoff.identity.mode, 'summarized-nine-section');
    assert.equal(handoff.identity.sourceCallIndex, sourceSnapshotBeforeSummary.runtime.callIndex,
      'summary 接续包携带源会话轮次编号');
    assert.equal(handoff.content.seedMessages.length, 1);
    assert.ok(handoff.content.sourceSummary.startsWith('SUMMARY('));
    assert.equal(childAgent?.source, 'child');

    const summaryRuntime = runtimesBySession.get(session.id);
    assert.ok(summaryRuntime);
    const constructed = harness.readSnapshot(session.id);
    const constructedText = messagesOf(constructed).map((message) => String(message.content)).join('\n');
    assert.equal(countOccurrences(constructedText, CLAUDE_MARKER), 1);
    assert.equal(countOccurrences(constructedText, 'SUMMARY('), 1);
    assert.equal(featureState(constructed, 'todo')?.tasks?.[0]?.subject, 'BRANCH_TASK');

    await harness.sendTurn(summaryRuntime, '<<SUMMARY_CONT>> 摘要之后的对话');
    const request = requestVisibleText(model.requests.at(-1));
    assert.ok(request.includes('SUMMARY('));
    assert.ok(request.includes('<<SUMMARY_CONT>>'));
    assert.ok(!request.includes('上下文积累到此处时被精简'), '摘要接续不重放 trim 转录');
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1);
    const summarySnapshot = harness.readSnapshot(session.id);
    const summaryNewUser = messagesOf(summarySnapshot)
      .find((message) => message.role === 'user' && message.content === '<<SUMMARY_CONT>> 摘要之后的对话');
    assert.equal(summaryNewUser.turn, sourceSnapshotBeforeSummary.runtime.callIndex + 1,
      '摘要接续首轮轮次号紧接源会话末轮');
  });

  it('legacy v1 分支注入文件仍可被唯一传统入口兼容消费', async () => {
    const sourceSnapshot = harness.readSnapshot(sourceId);
    const legacySessionId = 'session-continuity-legacy-branch';
    const { FileSessionStore } = await import('@agentdevjs/core');
    const branchSnapshot = { ...sourceSnapshot, sessionId: legacySessionId };
    delete branchSnapshot.title;
    await new FileSessionStore(path.dirname(harness.snapshotPath(legacySessionId))).save(legacySessionId, branchSnapshot);
    const legacyHandoffPath = path.join(root, 'legacy-branch-injection.json');
    // ADR-0074 之前写出的分支注入文件：没有 schemaVersion，带 featureContinuity 容器。
    writeFileSync(legacyHandoffPath, JSON.stringify({
      mode: 'branch',
      sourceSessionId: sourceId,
      featureContinuity: {
        mode: 'branch',
        states: [{
          featureName: 'todo',
          protocol: 'claw.todo-continuity.v1',
          state: {
            tasks: [{
              id: '9',
              subject: 'LEGACY_BRANCH_TASK',
              description: '存量分支注入',
              deliver: 'legacy',
              kind: 'fix',
              status: 'pending',
              createdAt: 1,
              updatedAt: 1,
            }],
            counter: 9,
          },
        }],
      },
    }, null, 2), 'utf8');
    await harness.seedSession(legacySessionId, {
      title: 'legacy 分支',
      metadata: { handoffPath: legacyHandoffPath },
    });
    const runtime = await harness.spawnSession(legacySessionId, { handoffPath: legacyHandoffPath });
    runtimesBySession.set(legacySessionId, runtime);
    const snapshot = harness.readSnapshot(legacySessionId);
    assert.equal(featureState(snapshot, 'todo')?.tasks?.[0]?.subject, 'LEGACY_BRANCH_TASK',
      '存量分支注入文件的状态被导入');
    assert.equal(existsSync(legacyHandoffPath), false, '一次性消费后删除注入文件');
    await harness.stopSession(runtime);
    runtimesBySession.delete(legacySessionId);
  });

  it('接续包 schemaVersion 不符直接拒绝启动，不创建或覆盖会话文件', async () => {
    const badSessionId = 'session-continuity-bad-version';
    const badHandoffPath = path.join(root, 'bad-version-handoff.json');
    writeFileSync(badHandoffPath, JSON.stringify({
      schemaVersion: 999,
      content: { seedMessages: [] },
      states: [],
      identity: { sourceSessionId: sourceId, mode: 'trim-transcript' },
    }), 'utf8');
    await harness.seedSession(badSessionId, {
      title: '坏版本',
      metadata: { handoffPath: badHandoffPath },
    });
    const before = existsSync(harness.snapshotPath(badSessionId));
    await assert.rejects(
      harness.spawnSession(badSessionId, { handoffPath: badHandoffPath }),
      (error) => /Unsupported continuity package schemaVersion: 999|解析 handoff 内容失败/.test(error.message),
    );
    assert.equal(existsSync(harness.snapshotPath(badSessionId)), before,
      '被拒绝的接续包不得落盘任何会话快照');
    assert.equal(existsSync(badHandoffPath), true, '接续文件未消费，保留供排查');
  });
});
