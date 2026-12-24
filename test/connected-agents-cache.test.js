/**
 * 连接的 agent 列表接口的按版本失效缓存（工单 w2-3）。
 *
 * 覆盖三件事：
 *   1. 缓存冷与热两种情况下 `getConnectedAgents` 的返回值深度相等。
 *   2. 底层数据变化后（会话索引 revision 变化、归档索引变化、新增运行时、
 *      线程 head 推进）下一次调用立即反映变化——状态类数据只按版本失效，
 *      不用 TTL。
 *   3. 输入不变时第二次调用不再触发被缓存的昂贵读取。
 *
 * 另外钉住两条不可让渡的约束：
 *   - `readSidebarSnapshot` 的一致性检查不被缓存绕过（第二次读取仍要校验
 *     版本，观测到变化必须报 409）。
 *   - 缓存必须有界（每个键只留最新一份，键数受上限约束）。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR 先于 import 设置），不读真实用户数据。
 */

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-connected-cache-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const AGENT = 'programming-helper';
const SESSIONS_DIR = join(DATA_ROOT, 'workspaces', AGENT, 'sessions');
const THREADS_ROOT = join(DATA_ROOT, 'threads');
const ARCHIVE_INDEX = join(THREADS_ROOT, 'archive-index.json');
const THREADS_INDEX = join(THREADS_ROOT, 'index.json');
// 会话目录（Windows 形态的绝对路径，与 workspace state / 会话记录同一字面量）
const DIR = 'D:\\\\diag\\\\dir';

const {
  createConnectedAgentsQuery,
  clearConnectedAgentsCaches,
  setConnectedAgentsCacheEnabled,
} = await import('../server/routes/agent-connected.js');
const { readSidebarSnapshot, clearSidebarSnapshotCaches, setSidebarSnapshotCacheEnabled }
  = await import('../server/routes/sidebar-snapshot.js');
const { writeSessionIndex, closeAllSessionDbs } = await import('../server/shared/session-access.js');
const { managedAgents } = await import('../server/shared/agent-access.js');
const { createVersionStampedMemo } = await import('../server/shared/version-stamped-memo.js');

after(() => {
  closeAllSessionDbs(); // Windows：打开的 db 句柄会让 rmSync 报 EBUSY
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

before(() => {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  mkdirSync(THREADS_ROOT, { recursive: true });
  // PH 工作空间的切片口径来自 workspace state 的 openDirectory（生产形态）；
  // 缺省时 buildPhProjectScopedSnapshot 退化为全量 wire 投影，不经过缓存。
  writeFileSync(
    join(DATA_ROOT, 'workspaces', AGENT, 'state.json'),
    JSON.stringify({ openDirectory: DIR }),
    'utf8',
  );
});

beforeEach(() => {
  clearConnectedAgentsCaches();
  clearSidebarSnapshotCaches();
  setConnectedAgentsCacheEnabled(true);
  setSidebarSnapshotCacheEnabled(true);
  managedAgents.clear();
  archiveWrites = 0;
  writeFileSync(ARCHIVE_INDEX, JSON.stringify({ version: 1, threads: {} }), 'utf8');
  writeFileSync(THREADS_INDEX, JSON.stringify({ revision: 1, threads: [] }), 'utf8');
});

// ── 夹具 ──────────────────────────────────────────────────────────

function sessionRecord(id, { updatedAt = '2026-11-01T00:00:00Z', projectId = '', title = id } = {}) {
  return {
    id,
    title,
    openDirectory: DIR,
    ...(projectId ? { projectId } : {}),
    sessionType: 'main',
    workspaceAgentId: 'main',
    createdAt: updatedAt,
    updatedAt,
    messageCount: 1,
    preview: 'p',
    fileSize: 10,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    modelName: 'm',
    contextLength: null,
    compressRatio: 80,
    hasSummary: false,
    archived: false,
    todo: false,
    metaVersion: 3,
  };
}

async function writeIndex(sessions, activeSessionId = null) {
  await writeSessionIndex(AGENT, { revision: 1, activeSessionId: activeSessionId || sessions[0]?.id || null, sessions });
}

/** Viewer 运行时条目（`/api/agents` 的 wire 形态，agent-connected 按 id 索引）。 */
function viewerRuntime(sessionId) {
  return {
    id: `viewer-${sessionId}`,
    // 名字不能与 prebuilt 条目的 name / base_name 相同：投影按名字做最后的
    // 归属合并，撞名会让运行时合并进 prebuilt 条目而不是新增一条。
    name: `runtime-${sessionId}`,
    connected: true,
    createdAt: 1,
    messageCount: 3,
    inputAccepted: true,
  };
}

/**
 * 计数型线程控制面：记录 listThreads / archive.list / getThread 的调用次数。
 * store.indexPath 与 archive.indexPath 是生产 control 的版本依据字段。
 */
function buildThreadControl({ threads = [] } = {}) {
  const calls = { listThreads: 0, archiveList: 0, getThread: 0 };
  let current = threads;
  let writeCount = 0;
  const control = {
    calls,
    store: { indexPath: THREADS_INDEX },
    core: {
      listThreads: async () => {
        calls.listThreads += 1;
        // 返回新数组（框架 store 每次读都返回同一数组实例；这里故意新数组，
        // 让缓存必须靠 index.json 文件版本而不是数组身份失效——构造更强的用例）
        return current.map((thread) => ({ ...thread }));
      },
      getThread: async (threadId) => {
        calls.getThread += 1;
        const thread = current.find((entry) => entry.threadId === threadId);
        return thread
          ? { ...thread, sessionChain: (thread.sessionIds || []).map((sessionId) => ({ sessionId })) }
          : null;
      },
    },
    archive: {
      indexPath: ARCHIVE_INDEX,
      list: async () => {
        calls.archiveList += 1;
        return JSON.parse(readFileSync(ARCHIVE_INDEX, 'utf8')).threads || {};
      },
    },
    /**
     * 推进线程索引（head 推进 / 新线程）。
     *
     * 版本权威是 mtime+size（框架 store 与归档索引同口径）：同毫秒内等长写入
     * 可能测不出变化，所以这里额外写一个长度递增的标记，让每次写入都必然
     * 改变 size——测试要验证的是「版本变了能被观测到」，不是文件系统的
     * mtime 分辨率。
     */
    setThreads(next) {
      current = next;
      writeCount += 1;
      writeFileSync(THREADS_INDEX, JSON.stringify({
        revision: Date.now(), threads: next, writeMark: 'x'.repeat(writeCount),
      }), 'utf8');
    },
  };
  return control;
}

/** 写归档索引：附带长度递增标记，保证 size 变化（版本权威可见）。 */
let archiveWrites = 0;
function writeArchive(threads) {
  archiveWrites += 1;
  writeFileSync(ARCHIVE_INDEX, JSON.stringify({
    version: 1, threads, writeMark: 'x'.repeat(archiveWrites),
  }), 'utf8');
}

function buildQuery(control, { viewerAgents = [] } = {}) {
  return createConnectedAgentsQuery({
    getAgentsLight: async () => [
      { id: AGENT, name: AGENT, description: '', status: {}, sidebarSessions: 'visible' },
    ],
    readActiveWorkspaceSessionMeta: async () => ({
      workspaceSessions: { activeSessionId: null, sessions: [] },
      sessionMeta: { active_workspace_session_id: null },
    }),
    getInflightDeleteSessionIds: () => [],
    readWorkspaceSessionMeta: async () => ({}),
    readViewerJson: async (pathname) => (pathname === '/api/agents' ? { agents: viewerAgents } : {}),
    getPendingInputCount: async () => 0,
    resolveAgentModelPresets: async () => [],
    getRuntimeNotification: () => ({ callActive: false }),
    readVisibilityOverrides: async () => ({}),
    readSidebarSessionsOverrides: async () => ({}),
    resolveThreadControl: () => control,
  });
}

const workspaceSessionsOf = (agents) => agents.find((agent) => agent.id === AGENT).workspace_sessions;

// ── 1. 冷热等价 ───────────────────────────────────────────────────

describe('缓存冷热等价', () => {
  test('冷（关缓存）与热（开缓存）两次调用返回值深度相等', async () => {
    await writeIndex([
      sessionRecord('s1', { updatedAt: '2026-11-03T00:00:00Z' }),
      sessionRecord('s2', { updatedAt: '2026-11-02T00:00:00Z' }),
      sessionRecord('s3', { updatedAt: '2026-11-01T00:00:00Z' }),
    ]);
    const control = buildThreadControl({
      threads: [{ threadId: 't1', agentId: AGENT, headSessionId: 's1', sessionIds: ['s1'], title: 'work', status: 'open', revision: 2 }],
    });

    setConnectedAgentsCacheEnabled(false);
    setSidebarSnapshotCacheEnabled(false);
    const cold = await buildQuery(control, { viewerAgents: [viewerRuntime('s1')] }).getConnectedAgents({});

    setConnectedAgentsCacheEnabled(true);
    setSidebarSnapshotCacheEnabled(true);
    clearConnectedAgentsCaches();
    clearSidebarSnapshotCaches();
    const hotFirst = await buildQuery(control, { viewerAgents: [viewerRuntime('s1')] }).getConnectedAgents({});
    const hotSecond = await buildQuery(control, { viewerAgents: [viewerRuntime('s1')] }).getConnectedAgents({});

    assert.deepStrictEqual(hotFirst, cold, '冷热首跑必须逐字段一致');
    assert.deepStrictEqual(hotSecond, cold, '缓存命中必须与未命中逐字段一致');
  });

  test('缓存命中与未命中的响应字节一致（稳定序列化）', async () => {
    await writeIndex([sessionRecord('s1'), sessionRecord('s2')]);
    const control = buildThreadControl();
    setConnectedAgentsCacheEnabled(false);
    const cold = await buildQuery(control).getConnectedAgents({});
    setConnectedAgentsCacheEnabled(true);
    clearConnectedAgentsCaches();
    await buildQuery(control).getConnectedAgents({});
    const warm = await buildQuery(control).getConnectedAgents({});
    assert.equal(JSON.stringify(warm), JSON.stringify(cold));
  });
});

// ── 2. 底层数据变化立即反映 ───────────────────────────────────────

describe('按版本失效', () => {
  test('会话索引 revision 变化后，下一次调用立即反映新增会话', async () => {
    await writeIndex([sessionRecord('s1')]);
    const control = buildThreadControl();
    const before = workspaceSessionsOf(await buildQuery(control).getConnectedAgents({}));
    assert.equal(before.sessionTotal, 1);

    await writeIndex([sessionRecord('s1'), sessionRecord('s2', { updatedAt: '2026-11-05T00:00:00Z' })]);
    const after = workspaceSessionsOf(await buildQuery(control).getConnectedAgents({}));
    assert.equal(after.sessionTotal, 2, '索引变化必须越过后缓存');
    assert.ok(after.sessions.some((session) => session.id === 's2'));
  });

  test('会话记录内容变化（标题改写）也立即反映', async () => {
    await writeIndex([sessionRecord('s1')]);
    const control = buildThreadControl();
    const before = workspaceSessionsOf(await buildQuery(control).getConnectedAgents({}));
    assert.equal(before.sessions[0].title, 's1');

    await writeIndex([sessionRecord('s1', { title: 'renamed' })]);
    const after = workspaceSessionsOf(await buildQuery(control).getConnectedAgents({}));
    assert.equal(after.sessions[0].title, 'renamed');
  });

  test('外部连接提交标题但不修改 revision 时，下一次分页也读到新标题', async () => {
    await writeIndex([sessionRecord('s1')]);
    const query = buildQuery(buildThreadControl());
    assert.equal(workspaceSessionsOf(await query.getConnectedAgents({})).sessions[0].title, 's1');

    const db = new DatabaseSync(join(SESSIONS_DIR, 'index.db'));
    try {
      db.prepare("UPDATE sessions SET record = json_set(record, '$.title', ?) WHERE id = ?")
        .run('external title', 's1');
    } finally {
      db.close();
    }
    assert.equal(workspaceSessionsOf(await query.getConnectedAgents({})).sessions[0].title, 'external title');
  });

  test('新增运行时（Viewer 列表变化）下一次调用立即反映', async () => {
    await writeIndex([sessionRecord('s1')]);
    const control = buildThreadControl();
    const before = await buildQuery(control).getConnectedAgents({});
    assert.equal(before.length, 1, '只有 prebuilt 条目');

    const after = await buildQuery(control, { viewerAgents: [viewerRuntime('s1')] }).getConnectedAgents({});
    assert.equal(after.length, 2, '新增运行时必须出现在同一次投影里');
    assert.ok(after.some((agent) => agent.source !== 'prebuilt'), '运行时条目必须被投影');
  });

  test('归档索引变化后线程清单立即反映 archivedAt', async () => {
    const threads = [{ threadId: 't1', agentId: AGENT, headSessionId: 's1', sessionIds: ['s1'], title: 'work', status: 'open', revision: 1 }];
    const control = buildThreadControl({ threads });
    control.setThreads(threads);

    const before = await readSidebarSnapshot(control, async (list) => list);
    assert.equal(before[0].archivedAt, null);

    writeArchive({ t1: { archivedAt: 12345 } });
    const after = await readSidebarSnapshot(control, async (list) => list);
    assert.equal(after[0].archivedAt, 12345, '归档索引变化必须越过后缓存');
  });

  test('线程 head 推进（index.json 变化）下一次调用立即反映', async () => {
    const threads = [{ threadId: 't1', agentId: AGENT, headSessionId: 'old', sessionIds: ['old'], title: 'work', status: 'open', revision: 1 }];
    const control = buildThreadControl({ threads });
    control.setThreads(threads);
    const before = await readSidebarSnapshot(control, async (list) => list);
    assert.equal(before[0].headSessionId, 'old');

    control.setThreads([{ ...threads[0], headSessionId: 'new', sessionIds: ['old', 'new'], revision: 2 }]);
    const after = await readSidebarSnapshot(control, async (list) => list);
    assert.equal(after[0].headSessionId, 'new');
  });
});

// ── 3. 输入不变不再触发昂贵读取 ───────────────────────────────────

describe('命中与昂贵读取', () => {
  test('输入不变时第二次调用不再重新读线程清单与归档索引', async () => {
    await writeIndex([sessionRecord('s1')]);
    const control = buildThreadControl();
    const query = buildQuery(control);

    await query.getConnectedAgents({});
    const afterFirst = { ...control.calls };
    await query.getConnectedAgents({});
    const afterSecond = { ...control.calls };

    // 每次调用 readSidebarSnapshot 里有两次读取；第二次调用应全部命中缓存。
    assert.equal(afterSecond.listThreads, afterFirst.listThreads, '第二次调用不得再读线程清单');
    assert.equal(afterSecond.archiveList, afterFirst.archiveList, '第二次调用不得再读归档索引');
  });

  test('缓存命中后会话切片复用同一份（不重复计算）', async () => {
    await writeIndex([sessionRecord('s1'), sessionRecord('s2')]);
    const control = buildThreadControl();
    const query = buildQuery(control);

    const first = workspaceSessionsOf(await query.getConnectedAgents({}));
    const second = workspaceSessionsOf(await query.getConnectedAgents({}));
    assert.deepStrictEqual(second, first);
    // 命中路径返回同一份缓存对象（共享只读契约）；若走了重算会是新对象。
    assert.equal(second.sessions, first.sessions, '命中应复用同一份会话切片');
  });

  test('关缓存后每次调用都重新读线程清单（对照，证明命中不是恒等偶然）', async () => {
    await writeIndex([sessionRecord('s1')]);
    const control = buildThreadControl();
    const query = buildQuery(control);
    setConnectedAgentsCacheEnabled(false);
    setSidebarSnapshotCacheEnabled(false);

    await query.getConnectedAgents({});
    const afterFirst = { ...control.calls };
    await query.getConnectedAgents({});
    assert.equal(control.calls.listThreads, afterFirst.listThreads + 2, '关缓存时每次调用两次读取');
  });
});

// ── 4. 一致性检查不被绕过 ─────────────────────────────────────────

describe('一致性检查不被缓存绕过', () => {
  test('投影期间线程清单变化仍然报 409（不因命中缓存返回旧帧）', async () => {
    const threads = [{ threadId: 't1', agentId: AGENT, headSessionId: 'old', sessionIds: ['old'], title: 'work', status: 'open', revision: 1 }];
    const control = buildThreadControl({ threads });
    control.setThreads(threads);
    // 每次投影都推进一次：重试三次仍不稳定才算失败读（一次变化会被重试
    // 吸收并在第二次稳定后发布，那是既有语义）。
    let step = 0;
    await assert.rejects(
      readSidebarSnapshot(control, async () => {
        step += 1;
        control.setThreads([{ ...threads[0], headSessionId: `new-${step}`, sessionIds: ['old', `new-${step}`], revision: 1 + step }]);
        return [];
      }),
      { code: 'sidebar_snapshot_changed' },
    );
  });

  test('归档索引在投影期间变化仍然报 409', async () => {
    const threads = [{ threadId: 't1', agentId: AGENT, headSessionId: 's1', sessionIds: ['s1'], title: 'work', status: 'open', revision: 1 }];
    const control = buildThreadControl({ threads });
    control.setThreads(threads);
    let step = 0;
    await assert.rejects(
      readSidebarSnapshot(control, async () => {
        step += 1;
        writeArchive({ t1: { archivedAt: 998 + step, mark: 'x'.repeat(step) } });
        return [];
      }),
      { code: 'sidebar_snapshot_changed' },
    );
  });

  test('稳定输入：两次读取各自校验版本，结果照常返回', async () => {
    const threads = [{ threadId: 't1', agentId: AGENT, headSessionId: 's1', sessionIds: ['s1'], title: 'work', status: 'open', revision: 1 }];
    const control = buildThreadControl({ threads });
    control.setThreads(threads);
    const result = await readSidebarSnapshot(control, async (list) => ({ count: list.length }));
    assert.deepStrictEqual(result, { count: 1 });
    // 第一次读取现读；第二次读取版本未变，命中缓存返回同一对象，因此不再
    // 重读清单——省掉的正是「再读一遍 + 再序列化一遍」。版本校验本身照常
    // 发生（两个文件各 stat 一次），不一致时仍会走完整比对（见 409 用例）。
    assert.equal(control.calls.listThreads, 1, '版本未变时第二次读取命中缓存');
  });

  test('控制面没有 index 路径（找不到廉价版本权威）时不缓存，逐次现读', async () => {
    const threads = [{ threadId: 't1', agentId: AGENT, headSessionId: 's1', sessionIds: ['s1'], title: 'work', status: 'open', revision: 1 }];
    let calls = 0;
    // 只在生产 control 形态下才有 store.indexPath / archive.indexPath；
    // 缺字段（例如测试替身或未来换实现）时必须退化为不缓存。
    const control = {
      core: { listThreads: async () => { calls += 1; return threads.map((t) => ({ ...t })); }, getThread: async () => null },
      archive: { list: async () => ({}) },
    };
    await readSidebarSnapshot(control, async (list) => list);
    const afterFirst = calls;
    await readSidebarSnapshot(control, async (list) => list);
    assert.equal(calls, afterFirst + 2, '没有版本权威时每次读取都要现读');
  });

  test('rotating 线程绕过缓存逐次现读（记录文件没有廉价版本权威）', async () => {
    const threads = [{ threadId: 't1', agentId: AGENT, headSessionId: 's1', sessionIds: ['s1'], title: 'work', status: 'rotating', revision: 1 }];
    const control = buildThreadControl({ threads });
    control.setThreads(threads);
    await readSidebarSnapshot(control, async (list) => list);
    const getThreadCallsAfterFirst = control.calls.getThread;
    assert.ok(getThreadCallsAfterFirst >= 1, 'rotating 线程必须读完整记录');
    await readSidebarSnapshot(control, async (list) => list);
    assert.equal(control.calls.getThread, getThreadCallsAfterFirst + 2, 'rotating 每次调用都重新读记录');
  });
});

// ── 5. 缓存有界 ───────────────────────────────────────────────────

describe('缓存有界', () => {
  test('版本戳缓存每个键只留最新一份，且键数受上限约束', () => {
    const memo = createVersionStampedMemo({ maxEntries: 2 });
    memo.set('a', 'v1', 'A1');
    memo.set('a', 'v2', 'A2');
    assert.equal(memo.get('a', 'v1'), undefined, '旧版本必须被淘汰');
    assert.equal(memo.get('a', 'v2'), 'A2');
    assert.equal(memo.size, 1);

    memo.set('b', 'v1', 'B1');
    memo.set('c', 'v1', 'C1');
    assert.equal(memo.size, 2, '超过上限时淘汰最旧的键');
    assert.equal(memo.get('a', 'v2'), undefined);
    assert.equal(memo.get('c', 'v1'), 'C1');
  });

  test('删除事务中的成员集合参与缓存键，不会被上一帧串味', async () => {
    await writeIndex([sessionRecord('s1'), sessionRecord('s2', { updatedAt: '2026-11-05T00:00:00Z' })]);
    const control = buildThreadControl();
    let inflight = [];
    // getInflightDeleteSessionIds 的结果是请求期瞬态事实（进 SQL 谓词但不进
    // 任何持久版本），只能按内容进键；否则删除中的会话会在下一次轮询里复活。
    const query = createConnectedAgentsQuery({
      getAgentsLight: async () => [
        { id: AGENT, name: AGENT, description: '', status: {}, sidebarSessions: 'visible' },
      ],
      readActiveWorkspaceSessionMeta: async () => ({
        workspaceSessions: { activeSessionId: null, sessions: [] },
        sessionMeta: { active_workspace_session_id: null },
      }),
      getInflightDeleteSessionIds: () => inflight,
      readWorkspaceSessionMeta: async () => ({}),
      readViewerJson: async () => ({ agents: [] }),
      getPendingInputCount: async () => 0,
      resolveAgentModelPresets: async () => [],
      getRuntimeNotification: () => ({ callActive: false }),
      readVisibilityOverrides: async () => ({}),
      readSidebarSessionsOverrides: async () => ({}),
      resolveThreadControl: () => control,
    });

    const before = workspaceSessionsOf(await query.getConnectedAgents({}));
    assert.equal(before.sessionTotal, 2);
    inflight = ['s1'];
    const during = workspaceSessionsOf(await query.getConnectedAgents({}));
    assert.equal(during.sessionTotal, 1, '删除中的会话必须从切片消失');
    inflight = [];
    const restored = workspaceSessionsOf(await query.getConnectedAgents({}));
    assert.equal(restored.sessionTotal, 2, '删除取消后必须还原');
  });

  test('归属过滤口径不同不会互相命中', async () => {
    await writeIndex([
      sessionRecord('s1', { projectId: 'p1' }),
      sessionRecord('s2', { projectId: 'p2' }),
      sessionRecord('s3'),
    ]);
    const control = buildThreadControl();
    const query = buildQuery(control);
    // PH 默认口径是目录切片（排除项目会话），另两个是项目口径——三段互斥。
    const byDir = workspaceSessionsOf(await query.getConnectedAgents({}));
    const p1 = workspaceSessionsOf(await query.getConnectedAgents({ projectId: 'p1' }));
    const p2 = workspaceSessionsOf(await query.getConnectedAgents({ projectId: 'p2' }));
    const dirAgain = workspaceSessionsOf(await query.getConnectedAgents({}));
    assert.equal(byDir.sessionTotal, 1, '目录口径只含目录会话');
    assert.equal(p1.sessionTotal, 1);
    assert.equal(p2.sessionTotal, 1);
    assert.deepStrictEqual(dirAgain, byDir, '回到原口径必须还原，不被其他口径的缓存串味');
  });
});
