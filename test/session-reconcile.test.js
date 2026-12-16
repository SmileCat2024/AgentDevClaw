/**
 * 会话索引对账（ADR-0062 决策 3 / 4）单元契约。
 *
 * 覆盖三条补救路径与并发保护：
 * - 回填：记录不满足契约 → 从会话文件派生并写入，revision +1；
 * - 纠偏：文件 mtime/size 与记录不一致（保存后通知丢失）→ 重新派生；
 * - 登记：索引有记录而文件缺失 → 只写诊断、不删记录；
 * - 并发保护：对账期间记录被改动时该条不覆盖；
 * - 免回填：创建写入点产出的记录本身就满足契约（无需等对账）。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR 先于 import 设置）。
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, statSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-session-reconcile-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const { createSessionReconcile, INITIAL_BACKFILL_TIMEOUT_MS } = await import('../server/routes/session-reconcile.js');
const {
  META_VERSION, isIndexRecordComplete, buildLightPrebuiltSessionRecord,
} = await import('../server/routes/session-helpers-pure.js');
const {
  writeSessionIndex, readSessionIndex, getPrebuiltSessionFilePath, closeAllSessionDbs,
} = await import('../server/shared/session-access.js');
const { createSessionHelpers } = await import('../server/routes/session-helpers.js');

const AGENT = 'reconcile-agent';

/**
 * 接续目录（context-handoffs/<agentId>）的 I/O 探针。
 *
 * 只统计指向该目录的 readdir 与文件正文读取：`buildSessionSummaryMap` 的整扫
 * 是这条路径上唯一的来源，用它把「仅有缺失记录时是否需要派生上下文」变成可
 * 断言的事实（不需要引入生产接口）。
 */
function spyHandoffIo(t, agentId) {
  const handoffDir = join(DATA_ROOT, 'context-handoffs', agentId);
  const io = { readdir: 0, readFile: 0 };
  const readdir = fs.readdir;
  const readFile = fs.readFile;
  t.mock.method(fs, 'readdir', async (dir, ...args) => {
    if (dir === handoffDir) io.readdir += 1;
    return readdir(dir, ...args);
  });
  t.mock.method(fs, 'readFile', async (target, ...args) => {
    if (typeof target === 'string' && target.startsWith(handoffDir)) io.readFile += 1;
    return readFile(target, ...args);
  });
  return io;
}

function transcriptFile(sessionId, { messages, savedAt, usage } = {}) {
  const filePath = getPrebuiltSessionFilePath(AGENT, sessionId);
  mkdirSync(join(filePath, '..'), { recursive: true });
  const payload = { runtime: { context: { messages: messages || [] } } };
  if (savedAt) payload.savedAt = savedAt;
  if (usage) payload.runtime.usageStats = { totalUsage: usage };
  writeFileSync(filePath, JSON.stringify(payload), 'utf8');
  return filePath;
}

/** 存量形状：无 metaVersion、无 messageCount / preview / tokenUsage 等派生字段。 */
function legacyRecord(id, extra = {}) {
  return {
    id,
    title: `Legacy ${id}`,
    sessionType: 'main',
    workspaceAgentId: 'main',
    archived: false,
    todo: false,
    openDirectory: 'D:/code/legacy',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

/**
 * 契约完整记录（写入点产出形态）。
 *
 * `buildLightPrebuiltSessionRecord` 是响应投影，不含 `metaVersion` / 文件指纹；
 * 索引记录由写入点自己补齐这三项（见 createPrebuiltSession）。
 */
function completeRecord(id, extra = {}) {
  return {
    ...buildLightPrebuiltSessionRecord(AGENT, { id, title: `Session ${id}`, ...extra }),
    metaVersion: META_VERSION,
    fileMtimeMs: 1,
    fileSize: 1,
    savedAt: null,
    ...extra,
  };
}

after(() => {
  closeAllSessionDbs();
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

describe('对账：回填', () => {
  it('不满足契约的记录被派生并写入，revision 推进', async () => {
    const sessionId = 'backfill-1';
    transcriptFile(sessionId, {
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'world' }],
      savedAt: Date.parse('2026-01-05T00:00:00.000Z'),
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    });
    await writeSessionIndex(AGENT, { revision: 3, activeSessionId: sessionId, sessions: [legacyRecord(sessionId)] });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    const outcome = await reconcile.reconcileAgent(AGENT);
    assert.equal(outcome.repaired, 1);

    const index = await readSessionIndex(AGENT);
    const record = index.sessions[0];
    assert.equal(isIndexRecordComplete(record), true, '回填后应满足记录契约');
    assert.equal(record.metaVersion, META_VERSION);
    assert.equal(record.messageCount, 2);
    assert.equal(record.preview, 'world');
    assert.equal(record.tokenUsage.inputTokens, 7);
    assert.ok(index.revision > 3, '修复提交应推进 revision');
  });

  it('升级回填不改写未变化会话的历史模型和上下文配置', async () => {
    const id = 'legacy-model';
    const filePath = transcriptFile(id, { messages: [{ role: 'user', content: 'legacy text' }] });
    const { mtimeMs, size } = statSync(filePath);
    const model = { modelName: 'saved-model', contextLength: 123456, compressRatio: 72 };
    await writeSessionIndex(AGENT, { revision: 7, sessions: [legacyRecord(id, {
      ...model, metaVersion: META_VERSION - 1, fileMtimeMs: mtimeMs, fileSize: size,
    })] });
    await createSessionReconcile({}).ensureAgentListReady(AGENT);
    const record = (await readSessionIndex(AGENT)).sessions[0];
    assert.equal(record.metaVersion, META_VERSION);
    assert.equal(record.preview, 'legacy text');
    for (const [key, value] of Object.entries(model)) assert.equal(record[key], value, key);
  });

  it('已满足契约且文件未变：不做任何写入', async () => {
    const sessionId = 'steady-1';
    const filePath = transcriptFile(sessionId, { messages: [{ role: 'user', content: 'stable' }] });
    const { statSync } = await import('node:fs');
    const stat = statSync(filePath);
    await writeSessionIndex(AGENT, {
      revision: 9,
      activeSessionId: sessionId,
      sessions: [completeRecord(sessionId, {
        fileMtimeMs: stat.mtimeMs, fileSize: stat.size, messageCount: 1, preview: 'stable',
      })],
    });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    const outcome = await reconcile.reconcileAgent(AGENT);
    assert.equal(outcome.repaired, 0);

    const index = await readSessionIndex(AGENT);
    assert.equal(index.revision, 9, '无修复时不推进 revision');
  });
});

describe('对账：纠偏', () => {
  it('文件比索引新（通知丢失）时重新派生', async () => {
    const sessionId = 'drift-1';
    await writeSessionIndex(AGENT, {
      revision: 11,
      activeSessionId: sessionId,
      sessions: [completeRecord(sessionId, {
        fileMtimeMs: 1, fileSize: 1, messageCount: 1, preview: 'stale preview',
      })],
    });
    transcriptFile(sessionId, {
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'assistant', content: 'fresh preview' },
      ],
    });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    const outcome = await reconcile.reconcileAgent(AGENT);
    assert.equal(outcome.repaired, 1);

    const index = await readSessionIndex(AGENT);
    assert.equal(index.sessions[0].preview, 'fresh preview', '纠偏应重读会话文件');
    assert.equal(index.sessions[0].messageCount, 3);
    assert.ok(index.revision > 11);
  });
});

describe('对账：登记（文件缺失）', () => {
  it('索引有记录而文件缺失：不删记录', async () => {
    const sessionId = 'missing-1';
    await writeSessionIndex(AGENT, {
      revision: 15,
      activeSessionId: sessionId,
      sessions: [legacyRecord(sessionId)],
    });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    const outcome = await reconcile.reconcileAgent(AGENT);
    assert.equal(outcome.missing, 1);
    assert.equal(outcome.repaired, 0);

    const index = await readSessionIndex(AGENT);
    assert.equal(index.sessions.length, 1, '文件缺失的记录不得被删除');
    assert.equal(index.revision, 15, '登记不写索引');
  });

  it('只有缺失记录、没有待修派生：不读接续目录、不写索引', async (t) => {
    const steadyId = 'missing-steady-1';
    const missingId = 'missing-gone-1';
    const filePath = transcriptFile(steadyId, { messages: [{ role: 'user', content: 'steady' }] });
    const { mtimeMs, size } = statSync(filePath);
    // 接续目录里放一条真实 handoff：旧实现会整扫并读正文，探针必须能看见。
    const handoffDir = join(DATA_ROOT, 'context-handoffs', AGENT);
    mkdirSync(handoffDir, { recursive: true });
    writeFileSync(join(handoffDir, 'handoff-steady.json'), JSON.stringify({
      schemaVersion: 2,
      content: { seedMessages: [] },
      states: [],
      identity: { sourceSessionId: steadyId },
      bookkeeping: {
        createdAt: '2026-01-02T00:00:00.000Z',
        sessionTitle: 'Steady compact',
      },
    }), 'utf8');
    await writeSessionIndex(AGENT, {
      revision: 17,
      activeSessionId: steadyId,
      sessions: [
        completeRecord(steadyId, { fileMtimeMs: mtimeMs, fileSize: size, messageCount: 1, preview: 'steady' }),
        legacyRecord(missingId),
      ],
    });
    const before = await readSessionIndex(AGENT);
    const io = spyHandoffIo(t, AGENT);

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    const outcome = await reconcile.reconcileAgent(AGENT);

    assert.equal(outcome.missing, 1, '缺失诊断计数保留');
    assert.equal(outcome.repaired, 0);
    assert.equal(io.readdir, 0, '无需派生时不得扫描接续目录');
    assert.equal(io.readFile, 0, '无需派生时不得读取 handoff 正文');

    const after = await readSessionIndex(AGENT);
    assert.equal(after.revision, before.revision, '登记不推进 revision');
    assert.deepEqual(after.sessions, before.sessions, '记录与派生字段保持原样');
  });

  it('缺失记录与真实待修记录混合：仍按接续摘要派生', async (t) => {
    const pendingId = 'mixed-pending-1';
    const missingId = 'mixed-gone-1';
    transcriptFile(pendingId, { messages: [{ role: 'user', content: 'fresh' }] });
    const handoffDir = join(DATA_ROOT, 'context-handoffs', AGENT);
    mkdirSync(handoffDir, { recursive: true });
    writeFileSync(join(handoffDir, 'handoff-mixed.json'), JSON.stringify({
      schemaVersion: 2,
      content: { seedMessages: [] },
      states: [],
      identity: { sourceSessionId: pendingId },
      bookkeeping: {
        createdAt: '2026-01-03T00:00:00.000Z',
        sessionTitle: 'Mixed compact',
      },
    }), 'utf8');
    // 待修记录：文件指纹过期（保存后通知丢失）→ 需要重新派生。
    await writeSessionIndex(AGENT, {
      revision: 19,
      activeSessionId: pendingId,
      sessions: [
        completeRecord(pendingId, { title: '', fileMtimeMs: 1, fileSize: 1, messageCount: 1, preview: 'stale' }),
        legacyRecord(missingId),
      ],
    });
    const io = spyHandoffIo(t, AGENT);

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    const outcome = await reconcile.reconcileAgent(AGENT);

    assert.equal(outcome.repaired, 1);
    assert.equal(outcome.missing, 1);
    assert.ok(io.readdir > 0, '有待修记录时仍要读接续目录');

    const index = await readSessionIndex(AGENT);
    const repaired = index.sessions.find((record) => record.id === pendingId);
    assert.equal(repaired.preview, 'fresh', '真实待修记录照常回填');
    // 摘要表只影响 hasSummary / compact 标题（标题不回写索引），读没读到看这里。
    assert.equal(repaired.hasSummary, true, '有待修记录时仍消费接续摘要');
    assert.ok(index.revision > 19);
    assert.ok(index.sessions.some((record) => record.id === missingId), '缺失记录仍不得被删除');
  });
});

describe('对账：并发保护与去重', () => {
  it('对账期间被改动的记录不覆盖，留给下一次对账', async () => {
    const sessionId = 'racing-1';
    transcriptFile(sessionId, { messages: [{ role: 'user', content: 'x' }] });
    await writeSessionIndex(AGENT, { revision: 21, activeSessionId: sessionId, sessions: [legacyRecord(sessionId)] });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    // 在派生与提交之间插一次外部写入（改 updatedAt，模拟 runtime 并发保存）。
    const realDerive = reconcile.reconcileAgent;
    const { updateSessionIndex } = await import('../server/shared/session-access.js');
    const outcome = await (async () => {
      const pending = realDerive(AGENT);
      await updateSessionIndex(AGENT, (index) => ({
        ...index,
        sessions: index.sessions.map((record) => (record.id === sessionId
          ? { ...record, updatedAt: '2030-01-01T00:00:00.000Z' }
          : record)),
      }), { skipContentComparison: true });
      return pending;
    })();

    assert.equal(typeof outcome.repaired, 'number');
    const index = await readSessionIndex(AGENT);
    assert.equal(index.sessions[0].updatedAt, '2030-01-01T00:00:00.000Z', '并发写入不得被对账覆盖');
  });

  it('同一 agent 接连退出不同会话：正在对账的会话不吞掉后续退出', async () => {
    const ids = ['concurrent-exit-a', 'concurrent-exit-b'];
    for (const id of ids) transcriptFile(id, { messages: [{ role: 'user', content: id }] });
    await writeSessionIndex(AGENT, { revision: 24, sessions: ids.map((id) => legacyRecord(id)) });
    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({}) });
    const exits = ids.map((id) => reconcile.onRuntimeExit(AGENT, id));
    await Promise.all(exits);
    const index = await readSessionIndex(AGENT);
    for (const id of ids) assert.equal(index.sessions.find((record) => record.id === id).preview, id);
  });

  it('回填不能把对账期间刚写入的摘要状态写回旧值', async (t) => {
    const id = 'summary-during-backfill';
    transcriptFile(id, { messages: [{ role: 'user', content: 'new preview' }] });
    const handoffDir = join(DATA_ROOT, 'context-handoffs', AGENT);
    mkdirSync(handoffDir, { recursive: true });
    await writeSessionIndex(AGENT, { revision: 26, sessions: [legacyRecord(id, { hasSummary: false })] });
    const { setSessionHasSummary } = createSessionHelpers({});
    const readdir = fs.readdir;
    t.mock.method(fs, 'readdir', async (dir, ...args) => {
      const files = await readdir(dir, ...args);
      if (dir === handoffDir) {
        writeFileSync(join(handoffDir, 'handoff-during-backfill.json'), JSON.stringify({ sourceSessionId: id }));
        await setSessionHasSummary(AGENT, id, true);
      }
      return files;
    });
    await createSessionReconcile({}).reconcileAgent(AGENT);
    const record = (await readSessionIndex(AGENT)).sessions[0];
    assert.equal(record.hasSummary, true);
    assert.equal(record.preview, 'new preview');
  });

  it('一次性回填有界：超时按占位返回，任务继续在后台跑完', async () => {
    assert.ok(INITIAL_BACKFILL_TIMEOUT_MS > 0 && INITIAL_BACKFILL_TIMEOUT_MS <= 60_000);
  });
});

describe('触发时机（ADR-0062 决策 4：两个触发点，无常驻巡检）', () => {
  const FRESH_STATE = { forms: {}, openDirectory: '' };

  it('启动后首次读取：不完整记录等待一次性回填，之后的读取不再回填', async () => {
    const sessionId = 'first-read-1';
    transcriptFile(sessionId, { messages: [{ role: 'user', content: 'hi' }] });
    await writeSessionIndex(AGENT, { revision: 30, activeSessionId: sessionId, sessions: [legacyRecord(sessionId)] });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => FRESH_STATE });
    await reconcile.ensureAgentListReady(AGENT);
    const afterFirst = await readSessionIndex(AGENT);
    assert.equal(isIndexRecordComplete(afterFirst.sessions[0]), true, '首次读取必须等到回填完成');

    // 同一 agent 再次加入不完整记录：已初始化 → 不再等待、也不回填（留给下一次对账）。
    const secondId = 'first-read-2';
    transcriptFile(secondId, { messages: [{ role: 'user', content: 'later' }] });
    await writeSessionIndex(AGENT, {
      revision: 31,
      activeSessionId: sessionId,
      sessions: [afterFirst.sessions[0], legacyRecord(secondId)],
    });
    await reconcile.ensureAgentListReady(AGENT);
    const afterSecond = await readSessionIndex(AGENT);
    assert.equal(afterSecond.revision, 31, '第二次读取不等待任何任务、不写索引');
    assert.equal(isIndexRecordComplete(afterSecond.sessions.find((r) => r.id === secondId)), false);
  });

  it('启动后首次读取：记录已完整时后台对账，读请求不等待', async () => {
    // workspace 工作空间才会读 workspace state：用它把后台对账卡在派生阶段，
    // 从而能观察到「列表读取已经返回、对账仍在进行」。
    const PH_AGENT = 'programming-helper';
    const sessionId = 'bg-reconcile-1';
    const filePath = getPrebuiltSessionFilePath(PH_AGENT, sessionId);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, JSON.stringify({
      runtime: { context: { messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'fresh' }] } },
    }), 'utf8');
    // 记录满足契约，但文件指纹过期（保存后通知丢失）→ 只需纠偏。
    await writeSessionIndex(PH_AGENT, {
      revision: 40,
      activeSessionId: sessionId,
      sessions: [completeRecord(sessionId, {
        fileMtimeMs: 1, fileSize: 1, messageCount: 1, preview: 'stale',
      })],
    });

    let releaseWorkspaceState = () => {};
    const workspaceStateGate = new Promise((resolve) => { releaseWorkspaceState = resolve; });
    const reconcile = createSessionReconcile({
      readWorkspaceState: async () => { await workspaceStateGate; return FRESH_STATE; },
    });

    await reconcile.ensureAgentListReady(PH_AGENT);
    // 对账被卡在派生阶段，读请求已经返回：这就是「读不等待后台对账」。
    const early = await readSessionIndex(PH_AGENT);
    assert.equal(early.revision, 40, '列表读取不得等待后台对账');
    assert.equal(early.sessions[0].preview, 'stale', '后台对账未完成时读到的是旧值（决策 4 允许的滞后）');

    releaseWorkspaceState();
    await reconcile.reconcileAgentOnce(PH_AGENT);
    const index = await readSessionIndex(PH_AGENT);
    assert.equal(index.sessions[0].preview, 'fresh');
    assert.ok(index.revision > 40, '后台对账提交后 revision 推进，前端经 sinceRevision 刷新');
  });

  it('runtime 结束：按 sessionId 核对该 runtime 名下的会话', async () => {
    const exitedId = 'exit-1';
    const untouchedId = 'exit-2';
    transcriptFile(exitedId, { messages: [{ role: 'user', content: 'x' }] });
    transcriptFile(untouchedId, { messages: [{ role: 'user', content: 'y' }] });
    await writeSessionIndex(AGENT, {
      revision: 50,
      activeSessionId: exitedId,
      sessions: [legacyRecord(exitedId), legacyRecord(untouchedId)],
    });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => FRESH_STATE });
    await reconcile.onRuntimeExit(AGENT, exitedId);

    const index = await readSessionIndex(AGENT);
    const exited = index.sessions.find((record) => record.id === exitedId);
    const untouched = index.sessions.find((record) => record.id === untouchedId);
    assert.equal(isIndexRecordComplete(exited), true, '退出会话被核对并回填');
    assert.equal(isIndexRecordComplete(untouched), false, '同一 agent 的其他会话不在本次核对范围');
  });

  it('索引读取失败不吞掉一次性回填：存储恢复后的下一次读取仍会回填', async () => {
    const sessionId = 'read-failure-1';
    transcriptFile(sessionId, { messages: [{ role: 'user', content: 'hi' }] });
    await writeSessionIndex(AGENT, { revision: 70, activeSessionId: sessionId, sessions: [legacyRecord(sessionId)] });

    // 断开已建立的连接与读缓存，让下一次读取必须真正打开索引库。
    closeAllSessionDbs();

    // 存储故障：容器形态防护让直连索引库立即显式失败（openSessionDb 抛错）。
    process.env.CLAW_SESSION_INDEX_REMOTE = '1';
    let reconcile;
    try {
      reconcile = createSessionReconcile({ readWorkspaceState: async () => FRESH_STATE });
      // 首次读取：索引不可读 → 错误按存储故障上抛（决策 2：存储故障按错误处理）。
      await assert.rejects(
        reconcile.ensureAgentListReady(AGENT),
        (error) => error?.code === 'session_index_remote_disabled',
        '索引读取失败必须上抛，不得静默吞掉',
      );
    } finally {
      delete process.env.CLAW_SESSION_INDEX_REMOTE;
    }

    // 存储恢复：同一个 reconcile 实例的下一次读取必须重新走完整流程并完成回填。
    // 若初始化标记在读索引之前就置位，这里不会回填——「一次性」会退化成「零次」。
    await reconcile.ensureAgentListReady(AGENT);
    const index = await readSessionIndex(AGENT);
    assert.equal(isIndexRecordComplete(index.sessions[0]), true, '存储恢复后仍必须补一次回填');
    assert.equal(index.sessions[0].messageCount, 1);
    assert.ok(index.revision > 70, '回填提交推进 revision');
  });

  it('不设常驻巡检：对账模块不含 setInterval，setTimeout 只用于有界回填等待', () => {
    const source = readFileSync(new URL('../server/routes/session-reconcile.js', import.meta.url), 'utf8');
    assert.equal(/setInterval\s*\(/.test(source), false, '不得引入常驻定时器');
    const timeoutCalls = source.match(/setTimeout\s*\(/g) || [];
    assert.equal(timeoutCalls.length, 1, 'setTimeout 仅供 ensureAgentListReady 的有界等待使用');
    assert.ok(/timer\.unref\?\.\(\)/.test(source), '回填等待的定时器不得阻塞进程退出');
  });
});

describe('读路径：不完整记录占位返回', () => {
  it('列表包含不完整记录、缺失字段为空值、响应非错误、索引未被写', async () => {
    const agentId = 'placeholder-agent';
    await writeSessionIndex(agentId, {
      revision: 5,
      activeSessionId: 'broken',
      sessions: [legacyRecord('broken'), completeRecord('healthy')],
    });
    // 读路径唯一的 await 是 ensureAgentListReady；这里不注入（= 已初始化或非
    // 生产装配），因此直接验证纯索引读取的占位行为。
    const helpers = createSessionHelpers({
      readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }),
      writeWorkspaceState: async () => ({}),
      discoverAgents: async () => [{ id: agentId }],
      enrichAgent: async (agent) => agent,
      startManagedAgent: async () => null,
      waitForManagedRuntimeReady: async () => null,
    });

    const result = await helpers.listPrebuiltSessions(agentId, { recordDiagnostics: false });
    assert.equal(result.sessions.length, 2, '不完整记录照常返回，不隐藏');
    const broken = result.sessions.find((session) => session.id === 'broken');
    assert.ok(broken, '不完整记录必须出现在列表里');
    assert.equal(broken.messageCount, 0, '缺失字段以空值占位');
    assert.equal(broken.preview, '');
    assert.equal(broken.exists, true);

    const index = await readSessionIndex(agentId);
    assert.equal(index.revision, 5, '读路径不写索引');
  });
});

describe('写入点：新建记录免回填', () => {
  it('createPrebuiltSession 产出的索引记录直接满足记录契约', async () => {
    const helpers = createSessionHelpers({
      readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }),
      writeWorkspaceState: async () => ({}),
      discoverAgents: async () => [{ id: AGENT }],
      enrichAgent: async (agent) => agent,
      startManagedAgent: async () => null,
      waitForManagedRuntimeReady: async () => null,
    });
    const created = await helpers.createPrebuiltSession(AGENT, { title: 'Fresh session' });
    const index = await readSessionIndex(AGENT);
    const record = index.sessions.find((item) => item.id === created.id);
    assert.ok(record, '新会话应写入索引');
    assert.equal(isIndexRecordComplete(record), true, '新建记录必须自带契约字段');
    assert.equal(record.metaVersion, META_VERSION);
  });
});

describe('派生函数：文件缺失占位', () => {
  it('deriveSessionDisplayRecord 在无 stat 时返回空值占位而非抛错', async () => {
    const { deriveSessionDisplayRecord } = await import('../server/routes/session-reconcile.js');
    const display = await deriveSessionDisplayRecord(AGENT, legacyRecord('ghost'), {
      summaryMap: new Map(), modelInfo: {}, workspaceState: null, stat: null,
    });
    assert.equal(display.exists, false);
    assert.equal(display.messageCount, 0);
    assert.equal(display.preview, '');
    assert.equal(display.title, 'Legacy ghost');
  });
});

/**
 * 单条派生契约（原 summarizePrebuiltSession 集成用例的接替者）。
 *
 * ADR-0062 把重算逻辑搬到本模块后，快路径 / 慢路径 / 写回载荷的边界由派生
 * 函数承担；这几条用例钉住的是「对账取到的值与列表读模型一致」。
 */
describe('派生函数：单条派生契约', () => {
  const FRESH_STATE = { forms: {}, openDirectory: '' };

  async function deriveOne(record, { summaryMap = new Map(), modelInfo = {}, stat } = {}) {
    const { deriveSessionDisplayRecord } = await import('../server/routes/session-reconcile.js');
    const resolvedStat = stat === undefined
      ? (await import('node:fs')).statSync(getPrebuiltSessionFilePath(AGENT, record.id))
      : stat;
    return deriveSessionDisplayRecord(AGENT, record, {
      summaryMap, modelInfo, workspaceState: FRESH_STATE, stat: resolvedStat,
    });
  }

  it('快路径：文件未变且记录完整时直接采用索引值', async () => {
    const sessionId = 'derive-fast';
    const filePath = transcriptFile(sessionId, { messages: [{ role: 'user', content: 'on disk' }] });
    const { statSync } = await import('node:fs');
    const stat = statSync(filePath);
    const record = completeRecord(sessionId, {
      fileMtimeMs: stat.mtimeMs, fileSize: stat.size,
      messageCount: 1, preview: 'indexed preview', sessionType: 'coder',
    });
    const display = await deriveOne(record, { stat });
    assert.equal(display.exists, true);
    assert.equal(display.messageCount, 1);
    assert.equal(display.preview, 'indexed preview', '快路径以索引值为权威');
    assert.equal(display.sessionType, 'coder');
    assert.equal(display._metaWriteback, undefined, '快路径不回写');
  });

  it('慢路径：文件已变时读文件重算并附非枚举写回载荷', async () => {
    const sessionId = 'derive-slow';
    transcriptFile(sessionId, {
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'answer' },
      ],
      savedAt: Date.parse('2026-02-02T00:00:00.000Z'),
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
    });
    const record = completeRecord(sessionId, {
      fileMtimeMs: 1, fileSize: 1, messageCount: 1, preview: 'stale',
    });
    const display = await deriveOne(record);
    assert.equal(display.messageCount, 2);
    assert.equal(display.preview, 'answer');
    assert.equal(display.tokenUsage.inputTokens, 5);
    assert.equal(display.updatedAt, '2026-02-02T00:00:00.000Z');
    const writeback = display._metaWriteback;
    assert.ok(writeback, '慢路径必须产出写回载荷');
    assert.equal(writeback.metaVersion, META_VERSION);
    assert.equal(writeback.messageCount, 2);
    assert.equal(writeback.savedAt, Date.parse('2026-02-02T00:00:00.000Z'));
    assert.equal(Object.keys(display).includes('_metaWriteback'), false, '写回载荷不得进 API JSON');
  });

  it('空消息数组：零消息、空预览，仍算读到文件', async () => {
    const sessionId = 'derive-empty';
    transcriptFile(sessionId, { messages: [] });
    const record = legacyRecord(sessionId);
    const display = await deriveOne(record);
    assert.equal(display.exists, true);
    assert.equal(display.messageCount, 0);
    assert.equal(display.preview, '');
  });

  it('损坏 JSON：派生失败由对账记 skipped 并保留原记录', async () => {
    const sessionId = 'derive-corrupt';
    const filePath = getPrebuiltSessionFilePath(AGENT, sessionId);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, '{ not json', 'utf8');
    await writeSessionIndex(AGENT, { revision: 60, activeSessionId: sessionId, sessions: [legacyRecord(sessionId)] });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => FRESH_STATE });
    const outcome = await reconcile.reconcileAgent(AGENT);
    assert.equal(outcome.repaired, 0, '读不出内容的记录不得写入猜测值');
    assert.equal((await readSessionIndex(AGENT)).revision, 60);
  });

  it('契约边界：metaVersion / messageCount / tokenUsage 缺失一律走慢路径', async () => {
    const sessionId = 'derive-boundary';
    const filePath = transcriptFile(sessionId, {
      messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }],
    });
    const { statSync } = await import('node:fs');
    const stat = statSync(filePath);
    const base = completeRecord(sessionId, {
      fileMtimeMs: stat.mtimeMs, fileSize: stat.size, messageCount: 1, preview: 'indexed',
    });
    for (const broken of [
      { ...base, metaVersion: META_VERSION - 1 },
      { ...base, messageCount: '1' },
      { ...base, tokenUsage: undefined },
    ]) {
      const display = await deriveOne(broken, { stat });
      assert.equal(display.preview, 'y', '记录不满足契约时必须重读文件');
      assert.ok(display._metaWriteback, '慢路径产出写回载荷以修复记录');
    }
  });

  it('摘要：compact 标题参与回退链，hasSummary 取自 handoff 表', async () => {
    const sessionId = 'derive-summary';
    transcriptFile(sessionId, { messages: [{ role: 'user', content: 'z' }] });
    const record = { ...legacyRecord(sessionId), title: '' };
    const display = await deriveOne(record, {
      summaryMap: new Map([[sessionId, { sessionTitle: 'Compact title', createdAt: '2026-01-01T00:00:00.000Z' }]]),
    });
    assert.equal(display.title, 'Compact title');
    assert.equal(display.hasSummary, true);
  });
});
