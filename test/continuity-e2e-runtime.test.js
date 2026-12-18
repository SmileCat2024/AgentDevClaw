/**
 * 连续性改造（ADR-0074）runtime 级长链路端到端场景。
 *
 * 真实链路：真实 programming-helper 装配 + 真实 run-prebuilt-agent 子进程 +
 * 真实 ViewerWorker + 真实会话快照/lease 协议；模型调用由本地 OpenAI 兼容
 * 假服务承接（记录真实请求 messages/tools，并确定性回复文本/工具调用/摘要）。
 *
 * 覆盖用户可见操作链：新对话注入 → 多轮 → 回退带注入轮次 → 回退首轮 →
 * todo 状态随回退恢复 → 从此处压缩 → 压缩后再回退 → runtime 重启恢复 →
 * trim 接续与 successor 消费 → summary 接续与 successor 消费。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  startFakeModelServer,
  createContinuityHarness,
  requestVisibleText,
  REPO_ROOT,
} from './helpers/continuity-e2e.js';

const root = mkdtempSync(path.join(tmpdir(), 'claw-continuity-e2e-'));
for (const key of Object.keys(process.env)) {
  if (/^(AGENTDEV_|PROTOCLAW_|CLAW_|REMOTE_CLAW_)/.test(key) || key === 'PORT') delete process.env[key];
}
process.env.AGENTDEV_DATA_DIR = root;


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

function userMessage(snapshot, text) {
  return messagesOf(snapshot).find((message) => message.role === 'user' && message.content === text);
}

const CLAUDE_MARKER = 'CONTINUITY_E2E_CLAUDE_BASE_MARK';
const ALPHA_DOC = 'CONTINUITY_E2E_ALPHA_SKILL_DOC';
const BETA_DOC = 'CONTINUITY_E2E_BETA_SKILL_DOC';
const GAMMA_DOC = 'CONTINUITY_E2E_GAMMA_SKILL_DOC';
const PROMPT_MARKER = '你是 AgentDevClaw 这款 Agent Harness 平台应用中';

let model;
let harness;
let workspaceDir;
let sessionId;
let runtime;

describe('ADR-0074 连续性端到端长链路（真实 runtime + 假模型）', () => {
  before(async () => {
    workspaceDir = path.join(root, 'workspace');
    mkdirSync(path.join(workspaceDir, '.agentdev', 'skills', 'alpha'), { recursive: true });
    mkdirSync(path.join(workspaceDir, '.agentdev', 'skills', 'beta'), { recursive: true });
    mkdirSync(path.join(workspaceDir, '.agentdev', 'skills', 'gamma'), { recursive: true });
    writeFileSync(path.join(workspaceDir, 'CLAUDE.md'), `# 测试项目\n${CLAUDE_MARKER}\n`, 'utf8');
    writeFileSync(path.join(workspaceDir, '.agentdev', 'skills', 'alpha', 'SKILL.md'),
      `---\nname: alpha\ndescription: alpha skill\n---\n\n${ALPHA_DOC}\n`, 'utf8');
    writeFileSync(path.join(workspaceDir, '.agentdev', 'skills', 'beta', 'SKILL.md'),
      `---\nname: beta\ndescription: beta skill\n---\n\n${BETA_DOC}\n`, 'utf8');
    writeFileSync(path.join(workspaceDir, '.agentdev', 'skills', 'gamma', 'SKILL.md'),
      `---\nname: gamma\ndescription: gamma skill\n---\n\n${GAMMA_DOC}\n`, 'utf8');

    model = await startFakeModelServer();
    harness = await createContinuityHarness({ root, workspaceDir, modelOrigin: model.origin });
    sessionId = 'session-continuity-e2e-main';
    await harness.seedSession(sessionId, { title: '连续性端到端' });
    runtime = await harness.spawnSession(sessionId);
  });

  after(async () => {
    await harness?.cleanup();
    await model?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('新对话：基座一次、本轮注入只属于本轮、checkpoint 边界在本轮所有写入之前', async () => {
    await harness.sendTurn(runtime, '<<TURN0>> 第一轮：开始任务', { capabilityActivations: ['skill.alpha'] });
    const first = model.requests.at(-1);
    const text = requestVisibleText(first);
    assert.equal(countOccurrences(text, CLAUDE_MARKER), 1, '项目文档基座恰好一份');
    assert.equal(countOccurrences(text, PROMPT_MARKER), 1, '系统提示词恰好一份');
    assert.equal(countOccurrences(text, ALPHA_DOC), 1, '技能激活文档恰好一份');
    assert.equal(countOccurrences(text, '[技能激活：alpha]'), 1);
    assert.equal(countOccurrences(text, '[时间感知]'), 1, '首轮注入一次时间感知');
    assert.equal(countOccurrences(text, '<<TURN0>>'), 1);

    const snapshot = harness.readSnapshot(sessionId);
    assert.equal(snapshot.runtime.callIndex, 0);
    assert.deepEqual(checkpointsOf(snapshot), [0]);
    const call0 = snapshot.rollbackHistory.find((entry) => entry.callIndex === 0);
    assert.equal(call0.kind, 'context-boundary');
    const messages = messagesOf(snapshot);
    const skillAt = messages.findIndex((message) => String(message.content).includes('[技能激活：alpha]'));
    const timeAt = messages.findIndex((message) => String(message.content).startsWith('[时间感知]'));
    const userAt = messages.findIndex((message) => message.role === 'user' && message.content === '<<TURN0>> 第一轮：开始任务');
    assert.ok(skillAt > 0 && timeAt > skillAt && userAt > timeAt);
    assert.equal(call0.contextBoundary.messagesLength, skillAt,
      'checkpoint 边界必须在本轮技能激活、时间感知与用户消息之前');
  });

  it('后续轮次：基座不重复、时间感知按节奏不重复、每轮注入随轮落位', async () => {
    await harness.sendTurn(runtime, '<<TURN1>> 第二轮：普通消息');
    const afterTurn1 = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(afterTurn1, CLAUDE_MARKER), 1);
    assert.equal(countOccurrences(afterTurn1, '[时间感知]'), 1, '同一会话 4 小时内不重复注入时间感知');
    assert.equal(countOccurrences(afterTurn1, '<<TURN1>>'), 1);
    assert.ok(afterTurn1.includes('<<TURN0>>'));

    await harness.sendTurn(runtime, '<<TURN2>> 第三轮：再用一个技能', { capabilityActivations: ['skill.beta'] });
    const afterTurn2 = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(afterTurn2, CLAUDE_MARKER), 1);
    assert.equal(countOccurrences(afterTurn2, ALPHA_DOC), 1);
    assert.equal(countOccurrences(afterTurn2, BETA_DOC), 1);
    assert.equal(countOccurrences(afterTurn2, '[技能激活：beta]'), 1);

    const snapshot = harness.readSnapshot(sessionId);
    assert.equal(snapshot.runtime.callIndex, 2);
    assert.deepEqual(checkpointsOf(snapshot), [0, 1, 2]);
    const messages = messagesOf(snapshot);
    const call1 = snapshot.rollbackHistory.find((entry) => entry.callIndex === 1);
    const call2 = snapshot.rollbackHistory.find((entry) => entry.callIndex === 2);
    assert.equal(call1.contextBoundary.messagesLength,
      messages.findIndex((message) => message.role === 'user' && message.content === '<<TURN1>> 第二轮：普通消息'));
    assert.equal(call2.contextBoundary.messagesLength,
      messages.findIndex((message) => String(message.content).includes('[技能激活：beta]')));
    assert.equal(call1.runtimeState.callIndex, 0);
    assert.equal(call2.runtimeState.callIndex, 1);
  });

  it('回退到带注入的轮次：本轮注入随轮消失，重发同轮恰好重新注入一次', async () => {
    await harness.rollback(runtime, 2);
    const rolledBack = harness.readSnapshot(sessionId);
    assert.equal(rolledBack.runtime.callIndex, 1);
    assert.deepEqual(checkpointsOf(rolledBack), [0, 1]);
    const beforeText = messagesOf(rolledBack).map((message) => String(message.content)).join('\n');
    assert.ok(!beforeText.includes(BETA_DOC), '被回退轮次的技能文档必须消失');
    assert.ok(!beforeText.includes('<<TURN2>>'));
    assert.equal(countOccurrences(beforeText, ALPHA_DOC), 1, '更早轮次的内容保留');
    assert.equal(countOccurrences(beforeText, CLAUDE_MARKER), 1);

    await harness.sendTurn(runtime, '<<TURN2B>> 第三轮改：重新发送', { capabilityActivations: ['skill.beta'] });
    const editedText = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(editedText, BETA_DOC), 1, '重发同轮只注入一次，不留孤立旧注入');
    assert.equal(countOccurrences(editedText, '[技能激活：beta]'), 1);
    assert.ok(!editedText.includes('<<TURN2>> 第三轮：再用一个技能'), '旧用户消息不得残留');
    assert.ok(editedText.includes('<<TURN2B>> 第三轮改：重新发送'));
    assert.equal(countOccurrences(editedText, CLAUDE_MARKER), 1);
    assert.equal(countOccurrences(editedText, '[时间感知]'), 1);

    const reEdited = harness.readSnapshot(sessionId);
    assert.equal(reEdited.runtime.callIndex, 2);
    const newUser = userMessage(reEdited, '<<TURN2B>> 第三轮改：重新发送');
    assert.equal(newUser.turn, 2, '重发的轮次沿用原轮次号');
    assert.deepEqual(checkpointsOf(reEdited), [0, 1, 2]);
  });

  it('回退到首轮：基座与种子区不重建不重复，时间感知状态随边界恢复后重新注入一次', async () => {
    await harness.rollback(runtime, 0);
    const atBoundary = harness.readSnapshot(sessionId);
    assert.equal(atBoundary.runtime.callIndex, -1);
    assert.deepEqual(checkpointsOf(atBoundary), []);
    const texts = messagesOf(atBoundary).map((message) => String(message.content));
    assert.equal(texts.length, 2, '回退首轮后只剩基座两份内容（提示词 + 项目文档）');
    assert.ok(texts[0].includes(PROMPT_MARKER));
    assert.ok(texts[1].includes(CLAUDE_MARKER));
    assert.ok(!texts.join('\n').includes(ALPHA_DOC));
    assert.ok(!texts.join('\n').includes('[时间感知]'));
    const timeState = featureState(atBoundary, 'time-awareness');
    assert.equal(timeState?.lastReportAt ?? null, null, '运行态快照随边界一起前移并恢复');

    await harness.sendTurn(runtime, '<<TURN0B>> 重新开始第一轮', { capabilityActivations: ['skill.alpha'] });
    const request = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1, '基座不重建不重复');
    assert.equal(countOccurrences(request, PROMPT_MARKER), 1);
    assert.equal(countOccurrences(request, ALPHA_DOC), 1);
    assert.equal(countOccurrences(request, '[时间感知]'), 1, '回退后首轮时间感知重新注入恰好一次');
    for (const stale of ['<<TURN0>>', '<<TURN1>>', '<<TURN2B>>']) {
      assert.ok(!request.includes(stale), `回退后的旧内容不得残留：${stale}`);
    }
    const snapshot = harness.readSnapshot(sessionId);
    assert.equal(userMessage(snapshot, '<<TURN0B>> 重新开始第一轮').turn, 0);
    assert.deepEqual(checkpointsOf(snapshot), [0]);
  });

  it('todo 状态随回退恢复：被回退轮次创建的任务消失，下轮不再注入旧计划', async () => {
    model.enqueue({
      toolCalls: [{
        id: 'call_task_create_1',
        name: 'task_create',
        arguments: {
          subject: 'E2E_TASK_SUBJECT',
          description: '任务描述',
          deliver: 'E2E_TASK_DELIVER',
          kind: 'fix',
        },
      }],
    });
    await harness.sendTurn(runtime, '<<TURN1B>> 帮我建一个任务');
    const afterCreate = harness.readSnapshot(sessionId);
    const todoState = featureState(afterCreate, 'todo');
    assert.equal(todoState?.tasks?.length, 1);
    assert.equal(todoState.tasks[0].subject, 'E2E_TASK_SUBJECT');
    assert.equal(todoState.tasks[0].deliver, 'E2E_TASK_DELIVER');
    const planMessages = messagesOf(afterCreate)
      .filter((message) => message.role === 'system' && String(message.content).includes('E2E_TASK_SUBJECT'));
    assert.ok(planMessages.length >= 1, '写操作后注入完整任务计划');

    await harness.sendTurn(runtime, '<<TURN2B_TODO>> 看看任务计划');
    const turn2Snapshot = harness.readSnapshot(sessionId);
    const turn2Messages = messagesOf(turn2Snapshot);
    const planAtTurn2 = turn2Messages
      .filter((message) => message.role === 'system' && String(message.content).includes('E2E_TASK_SUBJECT'));
    assert.ok(planAtTurn2.length > planMessages.length, '新轮 CallStart 注入当前任务计划');
    const turn2UserIndex = turn2Messages.findIndex((message) => message.role === 'user' && message.content === '<<TURN2B_TODO>> 看看任务计划');
    const lastPlanIndex = turn2Messages.lastIndexOf(planAtTurn2.at(-1));
    assert.ok(lastPlanIndex > 0 && lastPlanIndex < turn2UserIndex,
      'CallStart 的任务计划注入落在本轮用户消息之前');
    assert.ok(requestVisibleText(model.requests.at(-1)).includes('E2E_TASK_SUBJECT'));

    await harness.rollback(runtime, 1);
    const afterRollback = harness.readSnapshot(sessionId);
    assert.deepEqual(checkpointsOf(afterRollback), [0]);
    assert.equal(afterRollback.runtime.callIndex, 0);
    assert.equal(featureState(afterRollback, 'todo')?.tasks?.length ?? 0, 0,
      '回退到创建任务之前，任务状态必须一起恢复为空');
    assert.ok(!messagesOf(afterRollback).some((message) => String(message.content).includes('E2E_TASK_SUBJECT')),
      '回退截断后上下文不能留下任务计划残留');

    await harness.sendTurn(runtime, '<<TURN1C>> 不创建任务的普通一轮');
    const cleanRequest = requestVisibleText(model.requests.at(-1));
    assert.ok(!cleanRequest.includes('E2E_TASK_SUBJECT'), '回退后旧任务计划不再被注入');
    assert.equal(featureState(harness.readSnapshot(sessionId), 'todo')?.tasks?.length ?? 0, 0);
  });

  it('从此处压缩：按 checkpoint 边界切分、摘要替代被压缩轮次，随后回退仍一致', async () => {
    await harness.sendTurn(runtime, '<<TURN2C>> 压缩前的轮次', { capabilityActivations: ['skill.gamma'] });
    const beforeCompact = harness.readSnapshot(sessionId);
    const boundary = beforeCompact.rollbackHistory.find((entry) => entry.callIndex === 2).contextBoundary;
    const beforeMessages = messagesOf(beforeCompact);
    const expectedPrefix = beforeMessages.slice(0, boundary.messagesLength);
    assert.ok(expectedPrefix.some((message) => String(message.content).includes('<<TURN1C>>')));
    assert.ok(!expectedPrefix.some((message) => String(message.content).includes('<<TURN2C>>')));

    const requestCountBefore = model.requests.length;
    const afterCompact = await harness.partialCompact(runtime, 2);
    const summaryRequests = model.requests.slice(requestCountBefore)
      .filter((request) => request.tools.some((tool) => tool.function?.name === 'record_compaction_context'));
    assert.equal(summaryRequests.length, 1, '局部压缩应触发一次摘要模型调用');
    const summaryBody = summaryRequests[0].body;
    const markerIndex = summaryBody.messages.findIndex((message) => String(message.content).includes('[PARTIAL_COMPACT_START]'));
    assert.ok(markerIndex > 0, '摘要请求带存在明确的压缩分界标记');
    const markerMessage = summaryBody.messages[markerIndex];
    const precededBy = summaryBody.messages[markerIndex - 1];
    assert.ok(String(precededBy.content).includes('REPLY(<<TURN1C>>)'),
      '保留前缀最后一条消息对应 checkpoint 边界之前的历史（编译后形态）');
    assert.equal(markerMessage.role, 'user', '中途系统标记被编译为附在下一轮的 reminder');
    const summarizedText = JSON.stringify(summaryBody.messages.slice(markerIndex));
    assert.ok(summarizedText.includes('<<TURN2C>>'), '摘要段从 checkpoint 边界之后开始');
    assert.ok(summarizedText.includes('GAMMA_SKILL_DOC'), '被压缩轮次的注入行进入摘要素材');
    assert.ok(!JSON.stringify(summaryBody.messages.slice(0, markerIndex)).includes('GAMMA_SKILL_DOC'),
      '保留前缀不含被压缩轮次的注入行');

    assert.equal(afterCompact.runtime.callIndex, 1);
    assert.deepEqual(checkpointsOf(afterCompact), [0, 1]);
    const afterMessages = messagesOf(afterCompact);
    assert.deepEqual(afterMessages.slice(0, expectedPrefix.length), expectedPrefix,
      '保留前缀与 checkpoint 边界完全一致');
    assert.equal(afterMessages.length, expectedPrefix.length + 1);
    const reminder = afterMessages.at(-1);
    assert.equal(reminder.source, 'partial-compact');
    assert.equal(reminder.turn, 2);
    assert.ok(String(reminder.content).includes('PARTIAL_SUMMARY(<<TURN2C>>)'));
    const joined = afterMessages.map((message) => String(message.content)).join('\n');
    assert.ok(!joined.includes('GAMMA_SKILL_DOC'), '被压缩轮次的注入行不能留下');
    assert.ok(!joined.includes('<<TURN2C>> 压缩前的轮次'));

    await harness.sendTurn(runtime, '<<TURN2D>> 压缩后继续');
    const continued = requestVisibleText(model.requests.at(-1));
    assert.ok(continued.includes('PARTIAL_SUMMARY(<<TURN2C>>)'));
    assert.ok(continued.includes('<<TURN2D>>'));
    assert.ok(!continued.includes('GAMMA_SKILL_DOC'));
    assert.equal(countOccurrences(continued, CLAUDE_MARKER), 1);
    const afterContinue = harness.readSnapshot(sessionId);
    assert.equal(afterContinue.runtime.callIndex, 2);
    assert.deepEqual(checkpointsOf(afterContinue), [0, 1, 2]);

    // 压缩后再回退到更早轮次：旧实现会对齐失配 / restore 覆盖导致恢复失败。
    await harness.rollback(runtime, 0);
    const rolled = harness.readSnapshot(sessionId);
    assert.equal(rolled.runtime.callIndex, -1);
    assert.deepEqual(checkpointsOf(rolled), []);
    const rolledTexts = messagesOf(rolled).map((message) => String(message.content));
    assert.equal(rolledTexts.length, 2, '回退到首轮后只剩基座，摘要作为后续内容一并截掉');
    assert.ok(!rolledTexts.join('\n').includes('PARTIAL_SUMMARY'));

    await harness.sendTurn(runtime, '<<TURN0E>> 压缩回退后的新一轮');
    const request = requestVisibleText(model.requests.at(-1));
    assert.ok(request.includes('<<TURN0E>>'));
    assert.ok(!request.includes('PARTIAL_SUMMARY'));
    assert.ok(!request.includes('<<TURN2D>>'));
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1);
  });

  it('首轮局部压缩：摘要保留在基座之后，后续新轮与回退都能正确衔接', async () => {
    const afterCompact = await harness.partialCompact(runtime, 0);
    assert.equal(afterCompact.runtime.callIndex, -1);
    assert.deepEqual(checkpointsOf(afterCompact), []);
    const messages = messagesOf(afterCompact);
    assert.equal(messages.length, 3, '基座两份 + 摘要提醒一条');
    assert.equal(messages.at(-1).source, 'partial-compact');
    assert.equal(messages.at(-1).turn, 0);
    assert.ok(String(messages.at(-1).content).includes('PARTIAL_SUMMARY(<<TURN0E>>)'));

    await harness.sendTurn(runtime, '<<TURN0F>> 首轮压缩后的新第一轮');
    const request = requestVisibleText(model.requests.at(-1));
    assert.ok(request.includes('PARTIAL_SUMMARY(<<TURN0E>>)'));
    assert.ok(request.includes('<<TURN0F>>'));
    assert.ok(!request.includes('<<TURN0E>> 压缩回退后的新一轮'));
    const snapshot = harness.readSnapshot(sessionId);
    assert.equal(snapshot.runtime.callIndex, 0);
    const call0 = snapshot.rollbackHistory.find((entry) => entry.callIndex === 0);
    assert.equal(call0.contextBoundary.messagesLength, 3,
      '新首轮 checkpoint 边界位于基座+摘要之后（摘要不属于该轮内容）');

    // 对压缩后的新轮再回退：保留摘要（连续性内容），只移除新轮本身。
    await harness.rollback(runtime, 0);
    const afterRollback = harness.readSnapshot(sessionId);
    assert.equal(messagesOf(afterRollback).length, 3);
    const joined = messagesOf(afterRollback).map((message) => String(message.content)).join('\n');
    assert.ok(joined.includes('PARTIAL_SUMMARY(<<TURN0E>>)'));
    assert.ok(!joined.includes('<<TURN0F>>'));
  });

  it('runtime 重启恢复：不重建基座、不重复内容、持久化 checkpoint 回退仍可用', async () => {
    await harness.sendTurn(runtime, '<<TURN0G_RESTART>> 重启前的最后一轮');
    const beforeStop = harness.readSnapshot(sessionId);
    assert.equal(beforeStop.runtime.callIndex, 0);
    await harness.stopSession(runtime);

    runtime = await harness.spawnSession(sessionId);
    const restored = harness.readSnapshot(sessionId);
    assert.equal(restored.runtime.callIndex, 0);
    assert.equal(messagesOf(restored).length, messagesOf(beforeStop).length);

    await harness.sendTurn(runtime, '<<TURN0H_RESTART>> 重启后的新一轮');
    const request = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1, '恢复会话不得重建/重复基座');
    assert.equal(countOccurrences(request, PROMPT_MARKER), 1);
    assert.equal(countOccurrences(request, 'PARTIAL_SUMMARY(<<TURN0E>>)'), 1);
    assert.ok(request.includes('<<TURN0G_RESTART>>'));
    assert.ok(request.includes('<<TURN0H_RESTART>>'));
    const snapshot = harness.readSnapshot(sessionId);
    assert.equal(userMessage(snapshot, '<<TURN0H_RESTART>> 重启后的新一轮').turn, 1);

    await harness.rollback(runtime, 1);
    const rolled = harness.readSnapshot(sessionId);
    assert.ok(!messagesOf(rolled).some((message) => String(message.content).includes('<<TURN0H_RESTART>>')));
    assert.ok(messagesOf(rolled).some((message) => String(message.content).includes('<<TURN0G_RESTART>>')),
      '持久化的 checkpoint 在重启后仍可回退，且只回退重启后的轮次');
  });

  it('trim 接续：真实接续包单一 schema，successor 重建基座、重放种子、导入状态并推进轮次', async () => {
    // 为接续准备一段带任务状态的上下文。
    model.enqueue({
      toolCalls: [{
        id: 'call_task_create_trim',
        name: 'task_create',
        arguments: {
          subject: 'TRIM_CONTINUITY_TASK',
          description: '跨精简保留的任务',
          deliver: 'deliver-marker',
          kind: 'fix',
        },
      }],
    });
    await harness.sendTurn(runtime, '<<TURN1_TRIM>> 创建待接续任务');
    await harness.sendTurn(runtime, '<<TURN2_TRIM>> 精简前最后一轮', { capabilityActivations: ['skill.alpha'] });

    const { exportHistoryOnlyHandoffPackage } = await import('../server/context-continuity/handoff-package.js');
    const sourceSnapshot = harness.readSnapshot(sessionId);
    const exported = await exportHistoryOnlyHandoffPackage({
      userDataRoot: root,
      agentId: 'programming-helper',
      sessionId,
      sessionPath: harness.snapshotPath(sessionId),
      sourceRecord: { title: '连续性端到端', openDirectory: workspaceDir },
      policy: {},
    });
    const handoff = exported.handoff;
    assert.equal(handoff.schemaVersion, 2);
    assert.equal(handoff.identity.mode, 'trim-transcript');
    assert.equal(handoff.identity.sourceSessionId, sessionId);
    assert.equal(handoff.identity.sourceCallIndex, sourceSnapshot.runtime.callIndex,
      'history-only trim 接续包携带源会话轮次编号');
    assert.ok(handoff.content.seedMessages.length > 0);
    const lastSeed = handoff.content.seedMessages.at(-1);
    assert.ok(String(lastSeed.content).includes('上下文积累到此处时被精简'));
    assert.equal(handoff.content.seedBoundary.seedMessageCount, handoff.content.seedMessages.length);
    assert.deepEqual(handoff.content.seedBoundary.appendedInjection,
      [{ kind: 'trim-notice', messageIndex: handoff.content.seedMessages.length - 1 }]);
    assert.ok(handoff.bookkeeping && typeof handoff.bookkeeping === 'object');
    assert.equal(handoff.bookkeeping.sourceAgentId, 'programming-helper');
    const todoEntry = handoff.states.find((entry) => entry.featureName === 'todo');
    assert.ok(todoEntry, '自声明 continuity 的 todo 状态进入接续包');
    assert.equal(todoEntry.protocol, 'claw.todo-continuity.v1');
    assert.equal(todoEntry.mode, 'trim-transcript');
    assert.equal(todoEntry.state.tasks[0].subject, 'TRIM_CONTINUITY_TASK');
    assert.equal(todoEntry.state.tasks[0].deliver, 'deliver-marker');
    // 不把宿主看板字段 / 旧命名容器的形状混进包（单一 schema）。
    assert.deepEqual(Object.keys(handoff).sort(), ['bookkeeping', 'content', 'identity', 'schemaVersion', 'states']);

    const successorId = 'session-continuity-e2e-trim';
    await harness.seedSession(successorId, {
      title: '连续性端到端（精简接续）',
      metadata: { resumeMode: 'compacted', handoffPath: exported.handoffPath },
    });
    const successor = await harness.spawnSession(successorId, { handoffPath: exported.handoffPath });
    harness.trimSuccessor = { sessionId: successorId, runtime: successor };

    const constructed = harness.readSnapshot(successorId);
    const texts = messagesOf(constructed).map((message) => String(message.content));
    assert.equal(countOccurrences(texts.join('\n'), CLAUDE_MARKER), 1, 'successor 基座恰好一份');
    assert.equal(countOccurrences(texts.join('\n'), PROMPT_MARKER), 1);
    assert.ok(texts.some((content) => content.includes('上下文积累到此处时被精简')));
    assert.equal(featureState(constructed, 'todo')?.tasks?.[0]?.subject, 'TRIM_CONTINUITY_TASK',
      'todo 状态经 continuity 导入');
    assert.ok(featureState(constructed, 'todo')?.tasks?.[0]?.deliver === 'deliver-marker');

    const maxSeedTurn = Math.max(...messagesOf(constructed)
      .map((message) => message.turn)
      .filter((turn) => typeof turn === 'number' && Number.isFinite(turn)));
    await harness.sendTurn(successor, '<<TURN_CONT1>> 接续后的第一轮');
    const request = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1);
    assert.ok(request.includes('上下文积累到此处时被精简'));
    assert.ok(request.includes('TRIM_CONTINUITY_TASK'), '待执行任务在新代会话可见');
    assert.ok(request.includes('<<TURN_CONT1>>'));
    const afterTurn = harness.readSnapshot(successorId);
    const newUser = userMessage(afterTurn, '<<TURN_CONT1>> 接续后的第一轮');
    assert.ok(newUser.turn > maxSeedTurn, `新轮次号(${newUser.turn})必须大于种子携带的旧轮次号(${maxSeedTurn})`);
    assert.ok(featureState(afterTurn, 'todo')?.tasks?.length === 1);

    // 回退新代自己的轮次：种子历史保留，只移除新轮。
    const newCallIndex = newUser.turn;
    await harness.rollback(successor, newCallIndex);
    const afterRollback = harness.readSnapshot(successorId);
    assert.ok(!messagesOf(afterRollback).some((message) => String(message.content).includes('<<TURN_CONT1>>')));
    assert.ok(messagesOf(afterRollback).some((message) => String(message.content).includes('上下文积累到此处时被精简')));
    assert.equal(countOccurrences(messagesOf(afterRollback).map((message) => String(message.content)).join('\n'), CLAUDE_MARKER), 1);
  });

  it('summary 接续：摘要包携带状态与最近用户输入，successor 消费后上下文完整且不重复', async () => {
    const { exportSummarizedHandoffPackage } = await import('../server/context-continuity/summarized-handoff.js');
    const successorId = harness.trimSuccessor.sessionId;
    const sourceSnapshot = harness.readSnapshot(successorId);
    // 框架 withIdleDeadline 在成功完成的非流式模型调用上未释放空闲 deadline
    // 定时器（tuneMirrorLLM 下为 10 分钟且 refed）。测试进程内直调摘要导出时
    // 将其 unref，避免残留句柄拖住 node:test worker；运行时进程内该残留由进程
    // 退出回收。
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = originalSetTimeout(fn, ms, ...args);
      if (ms >= 60_000 && typeof timer?.unref === 'function') timer.unref();
      return timer;
    };
    let exported;
    try {
      exported = await exportSummarizedHandoffPackage({
        userDataRoot: root,
        agentId: 'programming-helper',
        sessionId: successorId,
        sourceRecord: { title: '连续性端到端（精简接续）', openDirectory: workspaceDir },
        policy: {},
        agentRelativeDir: 'prebuilt-agents/official/programming-helper',
        projectRoot: REPO_ROOT,
        sourceSessionSnapshot: sourceSnapshot,
        includeRecentUserInput: true,
      });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    const handoff = exported.handoff;
    assert.equal(handoff.schemaVersion, 2);
    assert.equal(handoff.identity.mode, 'summarized-nine-section');
    assert.equal(handoff.identity.sourceCallIndex, sourceSnapshot.runtime.callIndex,
      'summary 接续包携带源会话轮次编号');
    assert.equal(handoff.content.seedMessages.length, 1);
    assert.equal(handoff.content.seedMessages[0].role, 'system');
    assert.ok(handoff.content.sourceSummary.startsWith('SUMMARY('), '摘要由真实摘要模型调用产出');
    const todoEntry = handoff.states.find((entry) => entry.featureName === 'todo');
    assert.ok(todoEntry);
    assert.equal(todoEntry.mode, 'summarized-nine-section');
    assert.equal(todoEntry.state.tasks[0].subject, 'TRIM_CONTINUITY_TASK');
    const lastUserInSnapshot = [...messagesOf(sourceSnapshot)]
      .reverse()
      .find((message) => message.role === 'user' && typeof message.content === 'string' && message.content.trim());
    assert.ok(handoff.content.appendix?.content, '摘要包附带最近用户输入');
    assert.ok(lastUserInSnapshot && handoff.content.appendix.content.includes(lastUserInSnapshot.content.slice(0, 24)),
      '附录包含源会话最近的真实用户输入');
    assert.ok(handoff.bookkeeping.summaryArtifact?.summaryText?.startsWith('SUMMARY('));

    const summarySuccessorId = 'session-continuity-e2e-summary';
    await harness.seedSession(summarySuccessorId, {
      title: '连续性端到端（摘要接续）',
      metadata: { resumeMode: 'compacted', handoffPath: exported.handoffPath },
    });
    const successor = await harness.spawnSession(summarySuccessorId, { handoffPath: exported.handoffPath });
    harness.summarySuccessor = { sessionId: summarySuccessorId, runtime: successor };
    const constructed = harness.readSnapshot(summarySuccessorId);
    const texts = messagesOf(constructed).map((message) => String(message.content)).join('\n');
    assert.equal(countOccurrences(texts, CLAUDE_MARKER), 1);
    assert.equal(countOccurrences(texts, PROMPT_MARKER), 1);
    assert.equal(countOccurrences(texts, 'SUMMARY('), 1, '摘要种子恰好一份');
    assert.ok(texts.includes('TRIM_CONTINUITY_TASK') || featureState(constructed, 'todo')?.tasks?.[0]?.subject === 'TRIM_CONTINUITY_TASK');
    assert.equal(featureState(constructed, 'todo')?.tasks?.[0]?.subject, 'TRIM_CONTINUITY_TASK');

    await harness.sendTurn(successor, '<<TURN_SUM1>> 摘要接续后的第一轮');
    const request = requestVisibleText(model.requests.at(-1));
    assert.equal(countOccurrences(request, CLAUDE_MARKER), 1);
    assert.ok(request.includes('SUMMARY('));
    assert.ok(request.includes('<<TURN_SUM1>>'));
    assert.ok(!request.includes('上下文积累到此处时被精简'), '摘要接续不重放旧转录');
    const snapshot = harness.readSnapshot(summarySuccessorId);
    const newUser = userMessage(snapshot, '<<TURN_SUM1>> 摘要接续后的第一轮');
    assert.equal(newUser.turn, sourceSnapshot.runtime.callIndex + 1,
      'summary 接续首轮轮次号紧接源会话末轮（不留空号）');
    assert.equal(featureState(snapshot, 'todo')?.tasks?.length, 1,
      '任务状态经 continuity 导入，首轮后仍完整保留');
    // 摘要种子只含 system 消息、没有 user/assistant 对话历史；恢复出的活动
    // 任务在首轮 CallStart 就必须注入任务计划（不能按「首轮」跳过）。
    assert.ok(request.includes('TRIM_CONTINUITY_TASK'),
      '摘要接续首轮 CallStart 注入已恢复的任务计划');
    await harness.sendTurn(successor, '<<TURN_SUM2>> 摘要续接后的第二轮');
    const secondRequest = requestVisibleText(model.requests.at(-1));
    assert.ok(secondRequest.includes('TRIM_CONTINUITY_TASK'), '后续轮次继续注入任务计划');
    assert.ok(secondRequest.includes('SUMMARY('));
    assert.equal(countOccurrences(secondRequest, CLAUDE_MARKER), 1);
  });
});
