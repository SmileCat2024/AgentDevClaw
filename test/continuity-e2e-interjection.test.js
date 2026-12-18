/**
 * 连续性改造（ADR-0074 D6）插话路径端到端边界：
 * 用户消息在 call 运行中排队 → 步边界注入（带技能激活）→ 插话锚点（分数
 * callIndex）先于本轮派发捕获 → 回退到插话点只移除插话及其注入行。
 *
 * 真实 runtime 子进程 + 真实 ViewerWorker + 真实 lease/队列协议；模型调用由
 * 假模型服务承接，并在首次响应上设置可控延迟以稳定制造"运行中排队"窗口。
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
  waitFor,
} from './helpers/continuity-e2e.js';

const root = mkdtempSync(path.join(tmpdir(), 'claw-continuity-interjection-'));
for (const key of Object.keys(process.env)) {
  if (/^(AGENTDEV_|PROTOCLAW_|CLAW_|REMOTE_CLAW_)/.test(key) || key === 'PORT') delete process.env[key];
}
process.env.AGENTDEV_DATA_DIR = root;

const CLAUDE_MARKER = 'INTERJECTION_E2E_CLAUDE_BASE_MARK';
const ALPHA_DOC = 'INTERJECTION_E2E_ALPHA_SKILL_DOC';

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

const sessionId = 'session-continuity-interjection';
let model;
let harness;
let runtime;

describe('ADR-0074 插话注入与分数锚点回退（真实 runtime）', () => {
  before(async () => {
    const workspaceDir = path.join(root, 'workspace');
    mkdirSync(path.join(workspaceDir, '.agentdev', 'skills', 'alpha'), { recursive: true });
    writeFileSync(path.join(workspaceDir, 'CLAUDE.md'), `# 插话测试\n${CLAUDE_MARKER}\n`, 'utf8');
    writeFileSync(path.join(workspaceDir, '.agentdev', 'skills', 'alpha', 'SKILL.md'),
      `---\nname: alpha\ndescription: alpha skill\n---\n\n${ALPHA_DOC}\n`, 'utf8');
    model = await startFakeModelServer();
    harness = await createContinuityHarness({ root, workspaceDir, modelOrigin: model.origin });
    await harness.seedSession(sessionId, { title: '插话边界' });
    runtime = await harness.spawnSession(sessionId);
    await harness.sendTurn(runtime, '<<INTERJ_BASE>> 基础第一轮');
  });

  after(async () => {
    await harness?.cleanup();
    await model?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('运行中排队消息在步边界注入：锚点先于激活与用户消息捕获，回退到插话点只移除插话', async () => {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    // 第一个 step 的模型响应延迟到测试确认排队后再返回工具调用，随后
    // 步级队列检查注入排队消息并进入下一步。
    model.enqueue(async () => {
      started.resolve();
      await gate.promise;
      return {
        toolCalls: [{ id: 'call_slow_tool', name: 'task_list', arguments: {} }],
      };
    });

    await harness.waitForInputLease(runtime);
    const mainResponse = await fetch(`${harness.viewerOrigin}/api/agents/${encodeURIComponent(runtime.agentId)}/user-turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, text: '<<MAIN1>> 主轮（忙时会有插话）' }),
    });
    const mainPayload = await mainResponse.json();
    assert.equal(mainResponse.ok, true);
    assert.equal(mainPayload.success, true);
    await started.promise;

    // 运行中再发一条带技能激活的消息：此时没有 input lease，只能进入 Viewer 邮箱。
    const interjectRequest = await fetch(`${harness.viewerOrigin}/api/agents/${encodeURIComponent(runtime.agentId)}/user-turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        text: '<<INTERJECT>> 运行中插入的要求',
        capabilityActivations: ['skill.alpha'],
      }),
    });
    const interjectPayload = await interjectRequest.json();
    assert.equal(interjectRequest.ok, true);
    assert.equal(interjectPayload.success, true);
    assert.ok(['queued', 'input'].includes(interjectPayload.delivery), JSON.stringify(interjectPayload));

    gate.resolve();

    const snapshot = await waitFor(() => {
      const current = harness.readSnapshot(sessionId);
      if (!current || current.runtime.callState !== 'idle') return null;
      const texts = messagesOf(current).map((message) => String(message.content));
      return texts.some((content) => content.includes('<<MAIN1>>'))
        && texts.some((content) => content.includes('<<INTERJECT>>')) ? current : null;
    }, { timeoutMs: 10000, label: 'interjection turn settles' });

    const messages = messagesOf(snapshot);
    const texts = messages.map((message) => String(message.content));
    assert.equal(countOccurrences(texts.join('\n'), CLAUDE_MARKER), 1);
    assert.equal(snapshot.runtime.callIndex, 1);

    const mainUser = messages.find((message) => message.role === 'user' && String(message.content).includes('<<MAIN1>>'));
    const interjectUser = messages.find((message) => message.role === 'user' && String(message.content).includes('<<INTERJECT>>'));
    assert.ok(mainUser && interjectUser);
    assert.equal(mainUser.turn, 1);
    assert.equal(interjectUser.turn, 1.5, '首个插话锚点按 N+1-2^-k 取得分数轮次号');

    const alphaAt = messages.findIndex((message) => String(message.content).includes(ALPHA_DOC));
    const interjectAt = messages.indexOf(interjectUser);
    const mainAt = messages.indexOf(mainUser);
    assert.ok(mainAt >= 0 && alphaAt > mainAt && alphaAt < interjectAt,
      '插话的技能激活行在插话用户消息之前、主轮用户消息之后');

    const checkpointIndices = snapshot.rollbackHistory.map((entry) => entry.callIndex);
    assert.deepEqual(checkpointIndices, [0, 1, 1.5], '主轮与插话点各有锚点');
    const interjectCheckpoint = snapshot.rollbackHistory.find((entry) => entry.callIndex === 1.5);
    assert.equal(interjectCheckpoint.kind, 'context-boundary');
    assert.equal(interjectCheckpoint.contextBoundary.messagesLength, alphaAt,
      '插话锚点边界位于插话激活行与用户消息之前（D6：锚点先于派发捕获）');
    assert.equal(interjectCheckpoint.runtimeState.callIndex, 1,
      '插话锚点的运行态 callIndex 记当前进行中的主轮编号');

    const lastModelRequest = requestVisibleText(model.requests.at(-1));
    assert.ok(lastModelRequest.includes('<<INTERJECT>>'), '插话内容在后续 step 进入模型请求');
    assert.equal(countOccurrences(lastModelRequest, ALPHA_DOC), 1);
    assert.ok(lastModelRequest.includes('<<MAIN1>>'));

    // 回退到插话锚点：插话用户消息与其激活行一起消失，主轮保留到锚点边界。
    await harness.submitLeaseAction(runtime, 'rollback_to_call', { callIndex: 1.5 });
    const rolled = await waitFor(() => {
      const current = harness.readSnapshot(sessionId);
      if (!current) return null;
      const currentTexts = messagesOf(current).map((message) => String(message.content)).join('\n');
      return current.runtime.callIndex === 1
        && (current.rollbackHistory ?? []).every((entry) => entry.callIndex < 1.5)
        && !currentTexts.includes('<<INTERJECT>>')
        ? current : null;
    }, { timeoutMs: 8000, label: 'rollback to interjection anchor' });

    const rolledMessages = messagesOf(rolled);
    const rolledTexts = rolledMessages.map((message) => String(message.content)).join('\n');
    assert.ok(rolledTexts.includes('<<MAIN1>>'), '主轮内容保留在锚点边界之前');
    assert.ok(!rolledTexts.includes('<<INTERJECT>>'));
    assert.ok(!rolledTexts.includes(ALPHA_DOC), '插话携带的技能激活行随插话一起消失');
    assert.equal(countOccurrences(rolledTexts, CLAUDE_MARKER), 1);
    assert.deepEqual(rolled.rollbackHistory.map((entry) => entry.callIndex), [0, 1]);
    assert.ok(rolledMessages.some((message) => message.role === 'tool'),
      '锚点边界包含主轮已完成的工具结果');

    // 回退后继续对话：插话内容与旧注入不再出现，主轮历史与新轮正常衔接。
    await harness.sendTurn(runtime, '<<AFTER_INTERJ>> 回退插话后的新轮');
    const afterRequest = requestVisibleText(model.requests.at(-1));
    assert.ok(afterRequest.includes('<<MAIN1>>'));
    assert.ok(afterRequest.includes('<<AFTER_INTERJ>>'));
    assert.ok(!afterRequest.includes('<<INTERJECT>>'));
    assert.ok(!afterRequest.includes(ALPHA_DOC));
    assert.equal(countOccurrences(afterRequest, CLAUDE_MARKER), 1);
    const afterSnapshot = harness.readSnapshot(sessionId);
    const newUser = messagesOf(afterSnapshot)
      .find((message) => message.role === 'user' && String(message.content).includes('<<AFTER_INTERJ>>'));
    assert.equal(newUser.turn, 2, '回退到插话点后下一次用户轮次推进到 N+1');
  });
});
