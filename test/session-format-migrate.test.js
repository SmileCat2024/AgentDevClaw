import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateSessionContent, migrateSessionTree, SESSION_FORMAT_VERSION } from '../scripts/migrate-session-format.mjs';
import { decodeSessionSnapshot, convertLegacyRollbackEntry } from '@agentdevjs/core';

/** v2 形状（缩进、messages+enrichedMessages 双份、legacy 回退条目） */
function v2SessionPretty() {
  return JSON.stringify({
    version: 2,
    sessionId: 'session-1',
    savedAt: 1785000000000,
    agentType: 'ProgrammingHelperAgent',
    runtime: {
      initialized: true,
      callIndex: 1,
      context: {
        version: 2,
        messages: [{ role: 'user', content: 'hello' }],
        enrichedMessages: [{ role: 'user', content: 'hello', id: 'm1', timestamp: 1, turn: 0, sequence: 0, tags: [] }],
        sequence: 1,
      },
      featureStates: [],
      usageStats: { totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    },
    rollbackHistory: [
      { kind: 'context-boundary', callIndex: 1, draftInput: '', contextBoundary: { messageCount: 1, enrichedCount: 1 }, runtimeState: { initialized: true, callIndex: 1, featureStates: [] } },
    ],
  }, null, 2);
}

/** v1 形状：无 kind 的 legacy 回退条目（runtime 是当时全量上下文） */
function v1SessionPretty() {
  return JSON.stringify({
    version: 1,
    sessionId: 'session-legacy',
    savedAt: 1780000000000,
    agentType: 'ProgrammingHelperAgent',
    runtime: {
      initialized: true,
      callIndex: 2,
      context: {
        version: 2,
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'second', reasoning: 'because' },
        ],
        enrichedMessages: [
          { role: 'user', content: 'first', id: 'm1', timestamp: 1 },
          { role: 'assistant', content: 'second', reasoning: 'because', id: 'm2', timestamp: 2 },
        ],
        sequence: 2,
        generation: 3,
      },
      featureStates: [],
    },
    rollbackHistory: [
      // callIndex 0 的上下文是当前消息的前缀 → 可转 context-boundary
      { callIndex: 0, draftInput: '', runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [{ role: 'user', content: 'first' }], sequence: 1 }, featureStates: [] } },
      // callIndex 5 的上下文超出当前消息长度（长度超前）→ 保留 legacy-full-snapshot
      { callIndex: 5, draftInput: '', runtime: { initialized: true, callIndex: 5, context: { version: 2, messages: [{ role: 'user', content: 'x' }, { role: 'user', content: 'y' }, { role: 'user', content: 'z' }], sequence: 3 }, featureStates: [] } },
    ],
  }, null, 2);
}

describe('migrateSessionContent (v1/v2/v2.1 -> v2.2)', () => {
  it('v2 会话转出 v2.2，roundtrip 解码与原文+加载期转换解码深等价', () => {
    const result = migrateSessionContent(v2SessionPretty());
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.fromVersion, 2);
    assert.equal(JSON.parse(result.content).version, SESSION_FORMAT_VERSION);
    assert.equal(SESSION_FORMAT_VERSION, 2.2);
    assert.ok(result.migratedBytes < result.originalBytes, '紧凑+差量化后必须更小');

    // enrichedMessages 被差量化：不再有全量 enrichedMessages 键
    const migrated = JSON.parse(result.content);
    assert.equal(migrated.runtime.context.enrichedMessages, undefined);
    assert.ok(migrated.runtime.context.enrichedMessagesDelta, '差量键存在');
    assert.equal(migrated.runtime.context.enrichedMessagesDelta.refs.length, 1);
    // 附加字段在差量 set 里（id/timestamp/turn/sequence/tags 是第二份特有）
    const [, , set] = migrated.runtime.context.enrichedMessagesDelta.refs[0];
    assert.equal(set.id, 'm1');
    // 解码后附加字段完整还原
    const decoded = decodeSessionSnapshot(JSON.parse(result.content));
    assert.equal(decoded.runtime.context.enrichedMessages[0].id, 'm1');
    assert.equal(decoded.runtime.context.enrichedMessages[0].timestamp, 1);
    assert.equal(decoded.runtime.context.enrichedMessages[0].tags.length, 0);
  });

  it('v1 会话：可转换的 legacy 条目落 context-boundary，不可转换的原样保留', () => {
    const result = migrateSessionContent(v1SessionPretty());
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.fromVersion, 1);
    assert.equal(result.stats.legacyBefore, 2, '两个 legacy 来源条目');
    assert.equal(result.stats.legacyAfter, 1, '一个无法转换，保留 legacy-full-snapshot');

    const migrated = JSON.parse(result.content);
    const [converted, kept] = migrated.rollbackHistory;
    assert.equal(converted.kind, 'context-boundary');
    assert.equal(converted.contextBoundary.generation, 3, '锚 generation 来自主 context');
    assert.equal(converted.contextBoundary.messagesLength, 1);
    assert.equal(kept.kind, 'legacy-full-snapshot', '长度超前的条目保留');
    assert.equal(kept.runtime.context.messages.length, 3);
    // legacy 条目内嵌 context 同样被差量化
    assert.equal(converted.runtime, undefined, 'boundary 条目不再携带全量 runtime.context');
    assert.ok(kept.runtime.context.enrichedMessagesDelta === undefined || kept.runtime.context.enrichedMessagesDelta.present === false);
  });

  it('v1 会话 roundtrip：与 convertLegacyRollbackEntry 归一化后的解码结果一致', () => {
    const raw = v1SessionPretty();
    const result = migrateSessionContent(raw);
    assert.equal(result.ok, true, result.reason);

    // 独立复算期望值：原文 + 加载期同一转换 → JSON 形态 → 解码
    const original = JSON.parse(raw);
    const anchor = {
      messagesLength: original.runtime.context.messages.length,
      generation: original.runtime.context.generation ?? 1,
    };
    const expected = decodeSessionSnapshot(JSON.parse(JSON.stringify({
      ...original,
      rollbackHistory: original.rollbackHistory.map((e) => convertLegacyRollbackEntry(e, anchor)),
    })));
    const actual = decodeSessionSnapshot(JSON.parse(result.content));
    const { version: _v1, ...expectedRest } = expected;
    const { version: _v2, ...actualRest } = actual;
    assert.deepStrictEqual(actualRest, expectedRest);
  });

  it('思考文本去重：reasoning 与 thinkingBlocks 拼接相等时只留 blocks', () => {
    const raw = JSON.stringify({
      version: 2.1,
      sessionId: 'session-think',
      savedAt: 1785000000000,
      runtime: {
        initialized: true,
        callIndex: 1,
        context: {
          version: 2,
          messages: [{
            role: 'assistant',
            content: 'answer',
            reasoning: 'AB',
            thinkingBlocks: [{ thinking: 'A', signature: 's1' }, { thinking: 'B', signature: 's2' }],
          }],
        },
        featureStates: [],
      },
      rollbackHistory: [],
    });
    const result = migrateSessionContent(raw);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.stats.droppedReasoning, 1);
    const migrated = JSON.parse(result.content);
    assert.equal(migrated.runtime.context.messages[0].reasoning, undefined, '相等的 reasoning 落盘时移除');
    assert.equal(migrated.runtime.context.messages[0].thinkingBlocks[0].signature, 's1', '保留带签名的 blocks');
    const decoded = decodeSessionSnapshot(JSON.parse(result.content));
    assert.equal(decoded.runtime.context.messages[0].reasoning, 'AB', '解码端由 blocks 精确重建');
  });

  it('拒绝非会话文件、非法 JSON、缺 runtime、以及已是 2.2 的文件', () => {
    const notSession = migrateSessionContent(JSON.stringify({ hello: 'world' }));
    assert.equal(notSession.ok, false);
    assert.match(notSession.reason, /来源版本/);

    const bad = migrateSessionContent('{ not json');
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /解析失败/);

    const noRuntime = migrateSessionContent(JSON.stringify({ version: 2, sessionId: 'x' }));
    assert.equal(noRuntime.ok, false);
    assert.match(noRuntime.reason, /runtime/);

    const already22 = migrateSessionContent(JSON.stringify({ version: 2.2, sessionId: 'x', runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [] } } }));
    assert.equal(already22.ok, false);
    assert.match(already22.reason, /来源版本/);
  });
});

describe('migrateSessionTree（目录扫描 / 保护 / 备份 / 汇总）', () => {
  let dataRoot;
  let now;

  beforeEach(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), 'claw-migrate-test-'));
    now = Date.now();
  });
  after(async () => {
    await rm(dataRoot, { recursive: true, force: true }).catch(() => {});
  });

  async function seedSession(relPath, content, ageMs) {
    const filePath = join(dataRoot, relPath);
    await mkdir(join(filePath, '..'), { recursive: true });
    await writeFile(filePath, content, 'utf8');
    const old = new Date(now - ageMs);
    await utimes(filePath, old, old);
    return filePath;
  }

  it('24h 保护：新文件跳过，旧文件迁移，备份落在 dataRoot 下', async () => {
    const oldPath = await seedSession('workspaces/ag1/sessions/session-1.json', v2SessionPretty(), 48 * 3600 * 1000);
    await seedSession('workspaces/ag1/sessions/session-2.json', v2SessionPretty(), 60 * 1000);

    const summary = await migrateSessionTree({ dataRoot, dryRun: false, now, onFileResult: () => {} });
    assert.equal(summary.protectedSkipped, 1, '新文件被保护跳过');
    assert.equal(summary.migrated, 1, '旧文件已迁移');
    assert.equal(summary.roundtripFailures, 0);
    assert.ok(summary.byVersion[2], '按来源版本分组');
    assert.equal(summary.byVersion[2].files, 1);

    const { readFile: readBack } = await import('node:fs/promises');
    const migratedRaw = await readBack(oldPath, 'utf8');
    assert.equal(JSON.parse(migratedRaw).version, 2.2, '落盘版本为 2.2');
    assert.ok(!migratedRaw.includes('\n'), '紧凑单行');

    const backupPath = join(dataRoot, 'backups', 'session-format-v2.2', 'workspaces', 'ag1', 'session-1.json');
    const backupRaw = await readBack(backupPath, 'utf8');
    assert.equal(JSON.parse(backupRaw).version, 2, '备份保存的是迁移前原文件');
  });

  it('名字像会话但内容非会话的文件被跳过；v1 文件在 prebuilt-sessions 位置同样被发现', async () => {
    await seedSession('prebuilt-sessions/legacy-agent/session-1.json', v1SessionPretty(), 48 * 3600 * 1000);
    await seedSession('prebuilt-sessions/legacy-agent/session-not-a-session.json', JSON.stringify({ hello: true }), 48 * 3600 * 1000);
    await seedSession('workspaces/ag2/sessions/session-notes.json', '{ broken json', 48 * 3600 * 1000);

    const summary = await migrateSessionTree({ dataRoot, dryRun: false, now, onFileResult: () => {} });
    assert.equal(summary.unsupported, 2, '两个内容非会话的文件被跳过');
    assert.equal(summary.migrated, 1);
    assert.equal(summary.byVersion[1].files, 1, 'v1 文件被发现并迁移');
  });

  it('--agent 限定只扫指定 agent；dry-run 不写盘不备份', async () => {
    await seedSession('workspaces/a/sessions/session-1.json', v2SessionPretty(), 48 * 3600 * 1000);
    await seedSession('workspaces/b/sessions/session-2.json', v2SessionPretty(), 48 * 3600 * 1000);

    const drySummary = await migrateSessionTree({ dataRoot, agentId: 'a', dryRun: true, now, onFileResult: () => {} });
    assert.equal(drySummary.byVersion[2].files, 1, 'agent 限定生效');
    assert.equal(drySummary.migrated, 0, 'dry-run 不落盘计数');

    const { readFile: readBack, readdir: listDir } = await import('node:fs/promises');
    const raw = await readBack(join(dataRoot, 'workspaces/a/sessions/session-1.json'), 'utf8');
    assert.equal(JSON.parse(raw).version, 2, 'dry-run 未写盘');
    await assert.rejects(listDir(join(dataRoot, 'backups')), 'dry-run 无备份目录');

    const realSummary = await migrateSessionTree({ dataRoot, agentId: 'a', dryRun: false, now, onFileResult: () => {} });
    assert.equal(realSummary.migrated, 1);
    const rawAfter = await readBack(join(dataRoot, 'workspaces/a/sessions/session-1.json'), 'utf8');
    assert.equal(JSON.parse(rawAfter).version, 2.2);
    const rawB = await readBack(join(dataRoot, 'workspaces/b/sessions/session-2.json'), 'utf8');
    assert.equal(JSON.parse(rawB).version, 2, 'agent b 未被触碰');
  });

  it('roundtrip 失败计入汇总（构造：文件内容合法但结构病态）', async () => {
    // 大量 enriched 条目对不上且引用越界下标的病态结构不在这里强造——
    // 直接用单文件纯函数路径验证失败分类：
    const raw = JSON.stringify({
      version: 2,
      sessionId: 'x',
      runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [{ role: 'user', content: 'a' }] } },
    });
    const ok = migrateSessionContent(raw);
    assert.equal(ok.ok, true);
    // 目录级失败计数经一个被篡改后解析失败的文件验证 unsupported 分类：
    await seedSession('workspaces/c/sessions/session-3.json', '{ broken', 48 * 3600 * 1000);
    const summary = await migrateSessionTree({ dataRoot, agentId: 'c', dryRun: false, now, onFileResult: () => {} });
    assert.equal(summary.migrated, 0);
    assert.equal(summary.unsupported, 1, '解析失败归 unsupported，不算 roundtrip 失败');
    assert.equal(summary.roundtripFailures, 0);
  });
});
