/**
 * 连续性改造（ADR-0074）本轮投影（metadata 类注入）生命周期与跨接续账本：
 * - 会话引用 / 主题引用 / 文件引用随用户轮次注入，回退时随轮次消失，重发恰好一次；
 * - 会话引用账本的 feature 状态经 trim 接续包转移，新代首次 CallStart 注入一次，
 *   同代后续轮次与 runtime 重启不重复注入。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  startFakeModelServer,
  createContinuityHarness,
} from './helpers/continuity-e2e.js';

const root = mkdtempSync(path.join(tmpdir(), 'claw-continuity-metadata-'));
for (const key of Object.keys(process.env)) {
  if (/^(AGENTDEV_|PROTOCLAW_|CLAW_|REMOTE_CLAW_)/.test(key) || key === 'PORT') delete process.env[key];
}
process.env.AGENTDEV_DATA_DIR = root;

const CLAUDE_MARKER = 'METADATA_E2E_CLAUDE_BASE_MARK';
const REFERENCED_SESSION = 'session-referenced-other';
const TOPIC_ID = 'topic-e2e-xyz';
const FILE_REF_PATH = '/tmp/continuity-e2e-referenced-file.txt';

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

function requestMessagesText(request) {
  return JSON.stringify(request?.body?.messages ?? []).replace(/\\n/g, '\n');
}

function messagesOf(snapshot) {
  return snapshot?.runtime?.context?.messages ?? [];
}

function featureState(snapshot, featureName) {
  const states = snapshot?.runtime?.featureStates ?? [];
  return states.find((entry) => (entry.featureName ?? entry.name) === featureName)?.snapshot;
}

const sessionId = 'session-continuity-metadata';
let model;
let harness;
let runtime;
let workspaceDir;

describe('ADR-0074 metadata 本轮注入回退与引用账本跨接续', () => {
  before(async () => {
    workspaceDir = path.join(root, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, 'CLAUDE.md'), `# metadata 测试\n${CLAUDE_MARKER}\n`, 'utf8');
    model = await startFakeModelServer();
    model.setPlatformHandler((pathname) => {
      if (pathname === '/protoclaw/session_record') {
        return { status: 200, body: { ok: true, title: '被引会话标题', messages: [] } };
      }
      if (pathname === '/protoclaw/topic_groups') {
        return {
          status: 200,
          body: {
            groups: [{
              id: TOPIC_ID,
              title: '主题标注标题',
              summary: '主题标注简介',
              docs: ['docs/topic-ref.md'],
              commits: ['abc1234'],
              memberCount: 2,
            }],
          },
        };
      }
      return null;
    });
    harness = await createContinuityHarness({ root, workspaceDir, modelOrigin: model.origin });
    await harness.seedSession(sessionId, { title: 'metadata 引用与账本' });
    runtime = await harness.spawnSession(sessionId);
  });

  after(async () => {
    await harness?.cleanup();
    await model?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('会话/主题/文件引用随轮注入；回退随轮消失，重发恰好重新注入一次', async () => {
    const metadata = {
      'session-reference': [{
        agentId: 'programming-helper',
        sessionId: REFERENCED_SESSION,
        title: '被引会话标题',
        sessionType: 'main',
      }],
      'topic-management': [{ agentId: 'programming-helper', topicId: TOPIC_ID, title: '拖拽标题' }],
      'file-reference': [{ path: FILE_REF_PATH }],
    };
    await harness.sendTurn(runtime, '<<REF0>> 引用这些对象', { metadata });
    const request0 = requestMessagesText(model.requests.at(-1));
    assert.equal(countOccurrences(request0, '[会话引用]'), 1);
    assert.ok(request0.includes(REFERENCED_SESSION));
    assert.equal(countOccurrences(request0, '[主题引用]'), 1);
    assert.ok(request0.includes(TOPIC_ID));
    assert.ok(request0.includes('主题标注标题'));
    assert.ok(request0.includes('主题标注简介'));
    assert.equal(countOccurrences(request0, '[文件引用]'), 1);
    assert.ok(request0.includes('continuity-e2e-referenced-file.txt'));
    assert.equal(countOccurrences(request0, CLAUDE_MARKER), 1);

    const snapshot0 = harness.readSnapshot(sessionId);
    const refState0 = featureState(snapshot0, 'session-reference');
    assert.ok(refState0, 'session-reference 存在 continuity 状态');
    assert.equal(refState0.references?.length, 1);
    assert.equal(refState0.references[0].sessionId, REFERENCED_SESSION);
    assert.equal(refState0.ledgerInjected, true);
    const messages0 = messagesOf(snapshot0).map((message) => String(message.content)).join('\n');
    const refAt = messages0.indexOf('[会话引用]');
    const topicAt = messages0.indexOf('[主题引用]');
    const fileAt = messages0.indexOf('[文件引用]');
    const userAt = messages0.indexOf('<<REF0>> 引用这些对象');
    assert.ok(refAt > 0 && topicAt > 0 && fileAt > 0 && refAt < userAt && topicAt < userAt && fileAt < userAt,
      'metadata 注入行落在本条用户消息之前');

    // 回退到该轮：三类引用提醒与用户消息一起消失，账本状态回到空。
    await harness.rollback(runtime, 0);
    const rolled = harness.readSnapshot(sessionId);
    const rolledText = messagesOf(rolled).map((message) => String(message.content)).join('\n');
    assert.ok(!rolledText.includes('[会话引用]'));
    assert.ok(!rolledText.includes('[主题引用]'));
    assert.ok(!rolledText.includes('[文件引用]'));
    assert.equal(featureState(rolled, 'session-reference')?.references?.length ?? 0, 0);

    // 重发本轮：每条引用恰好重新注入一次，不重复。
    await harness.sendTurn(runtime, '<<REF0B>> 重发引用', { metadata });
    const requestB = requestMessagesText(model.requests.at(-1));
    assert.equal(countOccurrences(requestB, '[会话引用]'), 1);
    assert.equal(countOccurrences(requestB, '[主题引用]'), 1);
    assert.equal(countOccurrences(requestB, '[文件引用]'), 1);
    assert.ok(!requestB.includes('<<REF0>>'));
    assert.equal(countOccurrences(requestB, CLAUDE_MARKER), 1);
    const snapshotB = harness.readSnapshot(sessionId);
    const refStateB = featureState(snapshotB, 'session-reference');
    assert.equal(refStateB.references?.length, 1, '重发不产生重复账本条目');
    assert.equal(refStateB.ledgerInjected, true);
  });

  it('trim 接续转移引用账本：successor 首次 CallStart 注入一次账本提醒，后续轮次与重启不重复', async () => {
    await harness.sendTurn(runtime, '<<REF1>> 普通一轮');

    const { exportHistoryOnlyHandoffPackage } = await import('../server/context-continuity/handoff-package.js');
    const exported = await exportHistoryOnlyHandoffPackage({
      userDataRoot: root,
      agentId: 'programming-helper',
      sessionId,
      sessionPath: harness.snapshotPath(sessionId),
      sourceRecord: { title: 'metadata 引用与账本', openDirectory: workspaceDir },
      policy: {},
    });
    const refEntry = exported.handoff.states.find((entry) => entry.featureName === 'session-reference');
    assert.ok(refEntry, '会话引用账本进入接续包 states');
    assert.equal(refEntry.protocol, 'claw.session-reference-continuity.v1');
    assert.equal(refEntry.state.references?.length, 1);
    assert.equal(refEntry.state.references[0].sessionId, REFERENCED_SESSION);

    const successorId = 'session-continuity-metadata-trim';
    await harness.seedSession(successorId, {
      title: 'metadata 账本接续',
      metadata: { resumeMode: 'compacted', handoffPath: exported.handoffPath },
    });
    const successor = await harness.spawnSession(successorId, { handoffPath: exported.handoffPath });
    const constructed = harness.readSnapshot(successorId);
    assert.equal(featureState(constructed, 'session-reference')?.references?.length, 1,
      '账本状态经 continuity 导入 successor');
    assert.equal(featureState(constructed, 'session-reference')?.ledgerInjected, false,
      '进入新对话世代后账本注入名额复位');

    await harness.sendTurn(successor, '<<REF_SUCC1>> 接续后第一轮');
    const firstRequest = requestMessagesText(model.requests.at(-1));
    assert.equal(countOccurrences(firstRequest, '[会话引用账本]'), 1,
      '新代首次 CallStart 注入一次账本提醒');
    assert.ok(firstRequest.includes(REFERENCED_SESSION));
    assert.equal(countOccurrences(firstRequest, CLAUDE_MARKER), 1);
    const afterFirst = harness.readSnapshot(successorId);
    assert.equal(featureState(afterFirst, 'session-reference')?.ledgerInjected, true);

    await harness.sendTurn(successor, '<<REF_SUCC2>> 接续后第二轮');
    const secondRequest = requestMessagesText(model.requests.at(-1));
    assert.equal(countOccurrences(secondRequest, '[会话引用账本]'), 1,
      '同代后续轮次不重复注入账本提醒（历史那份仍在上下文）');
    assert.ok(secondRequest.includes('<<REF_SUCC2>>'));

    // runtime 重启属于同代恢复（session-revive）：账本 remind 仍在上下文，不再注入第二份。
    await harness.stopSession(successor);
    const restarted = await harness.spawnSession(successorId);
    await harness.sendTurn(restarted, '<<REF_SUCC3>> 重启后的第三轮');
    const thirdRequest = requestMessagesText(model.requests.at(-1));
    assert.equal(countOccurrences(thirdRequest, '[会话引用账本]'), 1,
      'runtime 重启后保持已注入，不重复注入');
    assert.equal(featureState(harness.readSnapshot(successorId), 'session-reference')?.ledgerInjected, true);
    await harness.stopSession(restarted);
  });
});
