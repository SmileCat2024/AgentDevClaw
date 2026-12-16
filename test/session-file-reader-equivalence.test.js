import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSessionSnapshotFile } from '../server/shared/session-file-reader.js';
import { extractSessionSearchText, extractSessionSearchMessages } from '../server/routes/session-search-index.js';
import { exportHistoryOnlyHandoffPackage } from '../server/context-continuity/handoff-package.js';
import { extractSummaryMessages } from '../server/context-continuity/inprocess-summary.js';
import { convertLegacyRollbackEntry, decodeSessionSnapshot, encodeSessionSnapshot, FileSessionStore } from '@agentdevjs/core';

/**
 * 会话快照 2.2 读取方等价性：同一会话内容以 2.1（旧）与 2.2（新）两种落盘
 * 形态存放时，服务端读取方读出的内存形态必须完全一致（enrichedMessages 的
 * id/timestamp/turn/sequence 等附加字段、思考文本、legacy 回退条目内嵌
 * context）。2.2 形态由框架 encodeSessionSnapshot 产出——分支创建
 * （server/routes/session.js）就是经 FileSessionStore.save 落这一形态。
 */

function v21Raw() {
  return JSON.stringify({
    version: 2.1,
    sessionId: 'session-eq',
    savedAt: 1785000000000,
    agentType: 'ProgrammingHelperAgent',
    runtime: {
      initialized: true,
      callIndex: 2,
      context: {
        version: 2,
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'hi', reasoning: 'AB', thinkingBlocks: [{ thinking: 'A', signature: 's1' }, { thinking: 'B', signature: 's2' }] },
          { role: 'assistant', content: 'divergent', reasoning: 'different text', thinkingBlocks: [{ thinking: 'unrelated', signature: 's3' }] },
        ],
        enrichedMessages: [
          { role: 'user', content: 'hello', id: 'm1', timestamp: 111, turn: 0, sequence: 0, tags: [] },
          { role: 'assistant', content: 'hi', reasoning: 'AB', thinkingBlocks: [{ thinking: 'A', signature: 's1' }, { thinking: 'B', signature: 's2' }], id: 'm2', timestamp: 222, turn: 1, sequence: 1, tags: ['x'] },
          { role: 'assistant', content: 'divergent', reasoning: 'different text', thinkingBlocks: [{ thinking: 'unrelated', signature: 's3' }], id: 'm3', timestamp: 333, turn: 2, sequence: 2, tags: [] },
        ],
        sequence: 3,
        generation: 4,
      },
      featureStates: [],
    },
    rollbackHistory: [
      { kind: 'legacy-full-snapshot', callIndex: 0, draftInput: '', legacyReason: 'migrated', runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [{ role: 'user', content: 'hello' }], enrichedMessages: [{ role: 'user', content: 'hello', id: 'm1', timestamp: 111 }], sequence: 1 }, featureStates: [] } },
    ],
  });
}

function v22Raw() {
  return JSON.stringify(encodeSessionSnapshot(JSON.parse(v21Raw())));
}

const dir = await mkdtemp(join(tmpdir(), 'claw-reader-eq-'));
const v21Path = join(dir, 'v21.json');
const v22Path = join(dir, 'v22.json');
await writeFile(v21Path, v21Raw(), 'utf8');
await writeFile(v22Path, v22Raw(), 'utf8');

describe('2.2 落盘形态读取方等价性', () => {
  after(async () => { await rm(dir, { recursive: true, force: true }).catch(() => {}); });

  it('统一助手读 2.2 文件 == JSON.parse 读 2.1 文件（附加字段完整）', async () => {
    const fromNew = await readSessionSnapshotFile(v22Path);
    const fromOld = JSON.parse(await (await import('node:fs/promises')).readFile(v21Path, 'utf8'));

    const newEnriched = fromNew.runtime.context.enrichedMessages;
    const oldEnriched = fromOld.runtime.context.enrichedMessages;
    assert.deepEqual(newEnriched, oldEnriched);
    assert.equal(newEnriched[1].timestamp, 222);
    assert.equal(newEnriched[1].id, 'm2');
    assert.deepEqual(newEnriched[1].tags, ['x']);
    // 思考文本：相等的重建，不等的保留原文
    assert.equal(newEnriched[1].reasoning, 'AB');
    assert.equal(newEnriched[2].reasoning, 'different text');
    // legacy 回退条目内嵌 context 同样展开
    const legacyCtx = fromNew.rollbackHistory[0].runtime.context;
    assert.deepEqual(legacyCtx.enrichedMessages, [{ role: 'user', content: 'hello', id: 'm1', timestamp: 111 }]);
    // 整快照深等价（除顶层 version）
    const { version: _v1, ...oldRest } = fromOld;
    const { version: _v2, ...newRest } = fromNew;
    assert.deepStrictEqual(newRest, oldRest);
  });

  it('分支写入路径：FileSessionStore.save 落盘后经统一助手读回，enrichedMessages 附加字段完整', async () => {
    const storeDir = join(dir, 'branch-store');
    const snapshot = JSON.parse(v21Raw());
    snapshot.sessionId = 'session-branch-new';
    await new FileSessionStore(storeDir).save('session-branch-new', snapshot);

    const restored = await readSessionSnapshotFile(join(storeDir, 'session-branch-new.json'));
    const savedEnriched = restored.runtime.context.enrichedMessages;
    assert.deepEqual(savedEnriched, snapshot.runtime.context.enrichedMessages);
    assert.equal(savedEnriched[0].timestamp, 111);
    assert.equal(savedEnriched[2].sequence, 2);
    assert.deepEqual(savedEnriched[1].thinkingBlocks, snapshot.runtime.context.enrichedMessages[1].thinkingBlocks);
  });

  it('token 刷新写路径：读回-改用量-经存储入口落盘，读回与输入快照深等价（version 除外）', async () => {
    const storeDir = join(dir, 'token-refresh-store');
    const input = JSON.parse(v21Raw());
    input.sessionId = 'session-token-refresh';
    // 模拟 token 刷新路由：统一助手读回（内存形态）→ 写用量 → FileSessionStore.save
    await new FileSessionStore(storeDir).save('session-token-refresh', input);
    const decoded = await readSessionSnapshotFile(join(storeDir, 'session-token-refresh.json'));
    decoded.runtime.usageStats ??= {};
    decoded.runtime.usageStats.lastRequestUsage = { inputTokens: 9, outputTokens: 0, totalTokens: 9 };
    decoded.modelName = 'test-model';
    await new FileSessionStore(storeDir).save('session-token-refresh', decoded);

    // 落盘文件为 2.2 形态（编码器统一盖戳），读回后除本轮写入的用量/模型字段
    // 与顶层 version 外，与输入快照深度相等
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(join(storeDir, 'session-token-refresh.json'), 'utf8'));
    assert.equal(raw.version, 2.2);
    const reread = await readSessionSnapshotFile(join(storeDir, 'session-token-refresh.json'));
    const { version: _v, modelName: _m, runtime: _r, ...rereadRest } = reread;
    const { version: _iv, modelName: _im, runtime: _ir, ...inputRest } = input;
    assert.deepStrictEqual(rereadRest, inputRest);
    assert.deepEqual(reread.runtime.usageStats.lastRequestUsage, { inputTokens: 9, outputTokens: 0, totalTokens: 9 });
  });

  it('v1 来源快照经存储入口重存：version 盖 2.2、无 kind 回退条目上下文已编码、解码与加载期归一化深等价', async () => {
    const storeDir = join(dir, 'v1-resave-store');
    const v1Snapshot = JSON.parse(await (await import('node:fs/promises')).readFile(v21Path, 'utf8'));
    // 构造 v1 形态：version 1 + rollbackHistory 里放无 kind 条目
    v1Snapshot.version = 1;
    v1Snapshot.sessionId = 'session-v1-resave';
    v1Snapshot.rollbackHistory = [
      { callIndex: 0, draftInput: '', runtime: { initialized: true, callIndex: 0, context: { version: 2, messages: [{ role: 'user', content: 'hello' }], enrichedMessages: [{ role: 'user', content: 'hello', id: 'm0', timestamp: 5 }], sequence: 1 }, featureStates: [] } },
    ];
    await new FileSessionStore(storeDir).save('session-v1-resave', v1Snapshot);

    // 落盘形态：version 已盖 2.2；无 kind 条目的 context 已差量化
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(join(storeDir, 'session-v1-resave.json'), 'utf8'));
    assert.equal(raw.version, 2.2);
    assert.equal(raw.rollbackHistory[0].kind, undefined, '无 kind 条目保持无 kind');
    assert.equal(raw.rollbackHistory[0].runtime.context.enrichedMessages, undefined, '条目上下文已编码');
    assert.ok(raw.rollbackHistory[0].runtime.context.enrichedMessagesDelta);

    // 解码产物再过加载期归一化（restoreSessionSnapshot 对每条做的事）后，
    // 与「原文 + 加载期同一转换」深度相等（version 除外）
    const decoded = await readSessionSnapshotFile(join(storeDir, 'session-v1-resave.json'));
    const anchor = {
      messagesLength: v1Snapshot.runtime.context.messages.length,
      generation: v1Snapshot.runtime.context.generation ?? 1,
    };
    const normalized = decodeSessionSnapshot(JSON.parse(JSON.stringify({
      ...v1Snapshot,
      rollbackHistory: v1Snapshot.rollbackHistory.map((e) => convertLegacyRollbackEntry(e, anchor)),
    })));
    const normalizedDecoded = {
      ...decoded,
      rollbackHistory: decoded.rollbackHistory.map((e) => convertLegacyRollbackEntry(e ?? {}, anchor)),
    };
    const { version: _dv, ...decodedRest } = normalizedDecoded;
    const { version: _nv, ...normalizedRest } = normalized;
    assert.deepStrictEqual(decodedRest, normalizedRest);
  });

  it('session-search-index 两个提取函数对两种形态产出一致', async () => {
    assert.equal(await extractSessionSearchText(v22Path), await extractSessionSearchText(v21Path));
    assert.deepEqual(await extractSessionSearchMessages(v22Path), await extractSessionSearchMessages(v21Path));
    const msgs = await extractSessionSearchMessages(v22Path);
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs.map((m) => m.i), [0, 1, 2]);
    assert.equal(msgs[1].t, 'hi');
  });

  it('handoff 导出（时间投影）：2.2 输入与 2.1 输入产出等价的 seed 包', async () => {
    const outDir = join(dir, 'handoffs');
    const run = async (sessionPath) => {
      const { handoff } = await exportHistoryOnlyHandoffPackage({
        userDataRoot: outDir,
        agentId: 'ag',
        sessionId: 'session-eq',
        sessionPath,
        policy: {},
      });
      // 剥离每次调用必然不同的字段后比较（identity.packageId / bookkeeping.createdAt / sourceSessionPath）
      const rest = JSON.parse(JSON.stringify(handoff));
      if (rest.identity) delete rest.identity.packageId;
      if (rest.bookkeeping) {
        delete rest.bookkeeping.createdAt;
        delete rest.bookkeeping.sourceSessionPath;
      }
      return rest;
    };
    const fromNew = await run(v22Path);
    const fromOld = await run(v21Path);
    // 递归剥离注入的时钟值（trim 注解的「精简发生时间」行、continuity 导出时间）
    const stripClocks = (value) => {
      if (typeof value === 'string') return value.replace(/精简发生时间：[^\n]+\n?/, '');
      if (Array.isArray(value)) return value.map(stripClocks);
      if (value && typeof value === 'object') {
        for (const key of Object.keys(value)) {
          if (key === 'exportedAt') delete value[key];
          else value[key] = stripClocks(value[key]);
        }
        return value;
      }
      return value;
    };
    assert.deepEqual(stripClocks(fromNew), stripClocks(fromOld));
    // 时间投影走通：trim 统计结构一致（消息数、保留数）
    assert.deepEqual(fromNew.bookkeeping.stats, fromOld.bookkeeping.stats);
    assert.equal(fromNew.bookkeeping.stats.originalMessageCount, 3);
  });

  it('inprocess-summary 消息提取：2.2 解码产物与 2.1 原文一致（含 reasoning）', async () => {
    const snapshotNew = await readSessionSnapshotFile(v22Path);
    const snapshotOld = JSON.parse(v21Raw());
    const fromNew = extractSummaryMessages(snapshotNew, 'ag', 'session-eq');
    const fromOld = extractSummaryMessages(snapshotOld, 'ag', 'session-eq');
    assert.deepEqual(fromNew, fromOld);
    assert.equal(fromNew[1].reasoning, 'AB');
  });
});
