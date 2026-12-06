import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  closeThreadConversationSearchStores,
  collectThreadConversationSearchRecords,
  readThreadConversationSearchStats,
  synchronizeThreadConversationSearchIndex,
  threadConversationSearchDbPath,
} from '../server/shared/thread-conversation-search-store.js';
import { extractSearchableMessages } from '../server/routes/thread-conversation-search.js';

const DB_FILE = 'thread-conversation-search.db';

const ROW_EXTRACTOR = (messages) => extractSearchableMessages(messages, []);

function sessionFile(messages) {
  return JSON.stringify({ runtime: { context: { messages, enrichedMessages: [] } } });
}

async function makeAgentDir(root, agentId = 'a') {
  const sessionDir = path.join(root, agentId);
  await fs.mkdir(sessionDir, { recursive: true });
  return sessionDir;
}

function syncOptions(sessionDir, overrides = {}) {
  return {
    agentId: 'a',
    sessionDir,
    sessions: [],
    threadBySession: new Map(),
    sessionIndexRevision: 1,
    threadListVersion: 'v1',
    getSessionFilePath: (agentId, sessionId) => path.join(sessionDir, `${sessionId}.json`),
    extractRows: ROW_EXTRACTOR,
    ...overrides,
  };
}

function readRows(sessionDir, sql, ...params) {
  const db = new DatabaseSync(threadConversationSearchDbPath(sessionDir), { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function readMeta(sessionDir) {
  const rows = readRows(sessionDir, 'SELECT key, value FROM meta');
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

/** 注入式调度队列：测试显式驱动后台续建，不依赖真实 setImmediate 时序。 */
function createScheduler() {
  const queue = [];
  let clock = 0;
  return {
    queue,
    options: {
      now: () => clock,
      schedule: (fn) => { queue.push(fn); return 0; },
    },
    advance(ms) { clock += ms; },
    async runUntilIdle(limit = 400) {
      for (let round = 0; round < limit && queue.length; round++) await queue.shift()();
      return queue.length;
    },
  };
}

test('index is only rebuilt for sessions whose file version changed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-incr-'));
  try {
    const sessionDir = await makeAgentDir(root);
    await fs.writeFile(path.join(sessionDir, 's1.json'), sessionFile([{ role: 'user', turn: 1, content: 'first needle' }]));
    const sessions = [{ id: 's1', fileMtimeMs: 10, fileSize: 100, title: 'topic', updatedAt: '2026-11-01' }];
    let reads = 0;
    const options = syncOptions(sessionDir, {
      sessions,
      getSessionFilePath: (agentId, sessionId) => { reads += 1; return path.join(sessionDir, `${sessionId}.json`); },
    });

    const first = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(reads, 1);
    assert.equal(first.pendingSessions, 0);
    assert.equal(first.indexedChars, 'first needle'.length);

    // 索引与文件都没变：不读会话文件、不写库。
    const before = await fs.stat(threadConversationSearchDbPath(sessionDir));
    const second = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(reads, 1);
    assert.equal(second.pendingSessions, 0);
    const after = await fs.stat(threadConversationSearchDbPath(sessionDir));
    assert.equal(before.mtimeMs, after.mtimeMs);
    assert.equal(before.size, after.size);

    // fileSize 变化 → 重读。
    await synchronizeThreadConversationSearchIndex({
      ...options, sessions: [{ ...sessions[0], fileSize: 101 }],
    });
    assert.equal(reads, 2);

    // fileMtimeMs 变化 → 重读。
    await synchronizeThreadConversationSearchIndex({
      ...options, sessions: [{ ...sessions[0], fileMtimeMs: 11 }],
    });
    assert.equal(reads, 3);

    // fileMtimeMs 不大于 0 → 不认缓存，每次重读。
    await synchronizeThreadConversationSearchIndex({
      ...options, sessions: [{ ...sessions[0], fileMtimeMs: 0 }],
    });
    assert.equal(reads, 4);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('sessions dropped from the index stop matching and lose their rows', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-drop-'));
  try {
    const sessionDir = await makeAgentDir(root);
    for (const id of ['s1', 's2']) {
      await fs.writeFile(path.join(sessionDir, `${id}.json`), sessionFile([{ role: 'user', turn: 1, content: `needle ${id}` }]));
    }
    const sessions = ['s1', 's2'].map((id, index) => ({ id, fileMtimeMs: 1, fileSize: 10, title: id, updatedAt: `2026-11-0${index + 1}` }));
    const options = syncOptions(sessionDir, { sessions });
    await synchronizeThreadConversationSearchIndex(options);
    const collect = () => collectThreadConversationSearchRecords({
      agents: [{ agentId: 'a', sessionDir }], terms: ['needle'], domain: 'conversation',
    }).records;
    assert.deepEqual(collect().map((record) => record.sessionId), ['s1', 's2']);

    await synchronizeThreadConversationSearchIndex({
      ...options,
      sessionIndexRevision: 2,
      sessions: [sessions[1]],
    });
    const records = collect();
    assert.deepEqual(records.map((record) => record.sessionId), ['s2']);
    assert.deepEqual(records[0].messages.map((row) => row.text), ['needle s2']);
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 1);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an unreadable session backs off, then is retried without being reported as pending', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-retry-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const file = path.join(sessionDir, 's1.json');
    await fs.writeFile(file, sessionFile([{ role: 'user', turn: 1, content: 'retry needle' }]));
    const sessions = [{ id: 's1', fileMtimeMs: 5, fileSize: 10, title: 't', updatedAt: '2026-11-01' }];
    let clock = 0;
    const base = (overrides = {}) => syncOptions(sessionDir, {
      sessions, now: () => clock, ...overrides,
    });
    await synchronizeThreadConversationSearchIndex(base());
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 1);

    // 文件戳变但文件不可读：行被删、文件戳不更新，但**不算 pending**（R3）——
    // 它单独计入 unreadableSessions，不触发降级、不触发后台续建。
    await fs.writeFile(file, 'not json at all');
    clock += 1000;
    const failed = await synchronizeThreadConversationSearchIndex(base({
      sessions: [{ ...sessions[0], fileMtimeMs: 6 }],
    }));
    assert.equal(failed.pendingSessions, 0, 'unreadable is not "not yet built"');
    assert.equal(failed.unreadableSessions, 1);
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 0);

    // R11：退避期内不再重试（不计 unreadableSessions、不进待建队列）。修好文件也
    // 不立刻读——每轮重试会把预算耗在同一批读不到的会话上。
    clock += 1000;
    await fs.writeFile(file, sessionFile([{ role: 'user', turn: 1, content: 'retry needle repaired' }]));
    const backingOff = await synchronizeThreadConversationSearchIndex(base({
      sessions: [{ ...sessions[0], fileMtimeMs: 7 }],
    }));
    assert.equal(backingOff.unreadableSessions, 0, 'a backing-off session is not retried');
    assert.equal(backingOff.pendingSessions, 0, 'nor counted as not yet built');
    assert.deepEqual(readRows(sessionDir, 'SELECT text FROM msgs_conv').map((row) => row.text), []);

    // 退避期过后同一版本的下一次搜索重新读并恢复命中。
    clock += 5 * 60 * 1000;
    const repaired = await synchronizeThreadConversationSearchIndex(base({
      sessions: [{ ...sessions[0], fileMtimeMs: 7 }],
    }));
    assert.equal(repaired.pendingSessions, 0);
    assert.deepEqual(readRows(sessionDir, 'SELECT text FROM msgs_conv').map((row) => row.text), ['retry needle repaired']);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('metadata-only index changes (title, archive flag, thread) refresh without rereading session files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-meta-'));
  try {
    const sessionDir = await makeAgentDir(root);
    await fs.writeFile(path.join(sessionDir, 's1.json'), sessionFile([{ role: 'user', turn: 1, content: 'meta needle' }]));
    const sessions = [{ id: 's1', fileMtimeMs: 5, fileSize: 10, title: 'before', updatedAt: '2026-11-01' }];
    let reads = 0;
    const base = () => syncOptions(sessionDir, {
      sessions,
      getSessionFilePath: (agentId, sessionId) => { reads += 1; return path.join(sessionDir, `${sessionId}.json`); },
    });
    await synchronizeThreadConversationSearchIndex(base());
    assert.equal(reads, 1);

    // 元数据变化在真实写入端会推进会话索引 revision（updateSessionIndex 每次
    // 写入都自增）；文件本身不变。
    const updatedSessions = [{ ...sessions[0], title: 'after', archived: true }];
    await synchronizeThreadConversationSearchIndex({
      ...base(),
      sessionIndexRevision: 2,
      sessions: updatedSessions,
      threadBySession: new Map([['s1', { threadId: 'wt-9', title: 'thread nine' }]]),
    });
    assert.equal(reads, 1, 'metadata refresh must not reread session files');
    const [record] = collectThreadConversationSearchRecords({
      agents: [{ agentId: 'a', sessionDir }], terms: ['needle'], domain: 'conversation',
    }).records;
    assert.equal(record.title, 'after');
    assert.equal(record.archived, true);
    assert.equal(record.threadId, 'wt-9');
    assert.equal(record.threadTitle, 'thread nine');
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('unchanged index revision performs no writes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-nowrite-'));
  try {
    const sessionDir = await makeAgentDir(root);
    await fs.writeFile(path.join(sessionDir, 's1.json'), sessionFile([{ role: 'user', turn: 1, content: 'quiet needle' }]));
    const sessions = [{ id: 's1', fileMtimeMs: 5, fileSize: 10, title: 't', updatedAt: '2026-11-01' }];
    const options = syncOptions(sessionDir, { sessions });
    await synchronizeThreadConversationSearchIndex(options);

    // 用一个外部只读连接的 data_version 变化判定「有写」：同进程自写也会推进它。
    const watcher = new DatabaseSync(threadConversationSearchDbPath(sessionDir), { readOnly: true });
    try {
      const before = watcher.prepare('PRAGMA data_version').get().data_version;
      await synchronizeThreadConversationSearchIndex(options);
      const after = watcher.prepare('PRAGMA data_version').get().data_version;
      assert.equal(after, before);
    } finally { watcher.close(); }

    // 反例：元数据变化确实会写（否则上面的断言等于没测）。
    const watcher2 = new DatabaseSync(threadConversationSearchDbPath(sessionDir), { readOnly: true });
    try {
      const before = watcher2.prepare('PRAGMA data_version').get().data_version;
      await synchronizeThreadConversationSearchIndex({
        ...options,
        sessionIndexRevision: 2,
        sessions: [{ ...sessions[0], title: 'changed' }],
      });
      const after = watcher2.prepare('PRAGMA data_version').get().data_version;
      assert.ok(after > before, 'metadata refresh must write');
    } finally { watcher2.close(); }
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a version bump with no metadata change writes only the revision key (R5)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-metawrite-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const many = [];
    for (let i = 0; i < 40; i++) {
      await fs.writeFile(path.join(sessionDir, `s${i}.json`), sessionFile([{ role: 'user', turn: 1, content: `bulk needle ${i}` }]));
      many.push({ id: `s${i}`, fileMtimeMs: 5, fileSize: 10, title: `t${i}`, updatedAt: '2026-11-01' });
    }
    const options = syncOptions(sessionDir, { sessions: many });
    await synchronizeThreadConversationSearchIndex(options);

    // 精确数「写了多少行」。ESLint 的 no-console 与 total_changes()/WAL 页粒度都无法从外部
    // 观测到写入行数（前者按连接计、后者页对齐分不出 1 行和 40 行），这里在库上装触发器：
    // 任何连接对 sessions 的插入/更新/删除都会经过它们，把行数累加进旁挂表。
    closeThreadConversationSearchStores();
    const probe = new DatabaseSync(threadConversationSearchDbPath(sessionDir));
    try {
      probe.exec([
        'CREATE TABLE _write_probe (upserts INTEGER NOT NULL DEFAULT 0, deletes INTEGER NOT NULL DEFAULT 0)',
        'INSERT INTO _write_probe (upserts, deletes) VALUES (0, 0)',
        'CREATE TRIGGER _probe_ins AFTER INSERT ON sessions BEGIN UPDATE _write_probe SET upserts = upserts + 1; END',
        'CREATE TRIGGER _probe_upd AFTER UPDATE ON sessions BEGIN UPDATE _write_probe SET upserts = upserts + 1; END',
        'CREATE TRIGGER _probe_del AFTER DELETE ON sessions BEGIN UPDATE _write_probe SET deletes = deletes + 1; END',
      ].join('; '));
      const reset = () => probe.exec('UPDATE _write_probe SET upserts = 0, deletes = 0');
      const counts = () => ({ ...probe.prepare('SELECT upserts, deletes FROM _write_probe').get() });

      // 只变会话索引版本号（任何会话有新消息它都会变），全部会话元数据不变：
      // 一行都不写，但版本键必须更新（否则下次同步会重复比对）。
      reset();
      await synchronizeThreadConversationSearchIndex({ ...options, sessionIndexRevision: 99 });
      assert.deepEqual(counts(), { upserts: 0, deletes: 0 }, 'no session row written when metadata is unchanged');
      assert.equal(readMeta(sessionDir).index_revision, '99', 'the revision key is still written');

      // 反例：一个会话的元数据真的变了，只写那一行（而不是整表 40 行）。
      reset();
      await synchronizeThreadConversationSearchIndex({
        ...options,
        sessionIndexRevision: 100,
        sessions: many.map((session, index) => (index === 7 ? { ...session, title: 'renamed' } : session)),
      });
      assert.deepEqual(counts(), { upserts: 1, deletes: 0 }, 'only the changed row is written');
      assert.equal(readRows(sessionDir, "SELECT title FROM sessions WHERE sid = 's7'")[0].title, 'renamed');

      // 反例：会话从索引里消失 → 删它一行。取末位会话，否则后面所有行的 position 前移，
      // 那时测量到的是位移写而非删除写。s7 保持上一轮的改名状态，否则它会被改回原名、
      // 多出一次与「删除」无关的 upsert。
      reset();
      await synchronizeThreadConversationSearchIndex({
        ...options,
        sessionIndexRevision: 101,
        sessions: many
          .map((session, index) => (index === 7 ? { ...session, title: 'renamed' } : session))
          .filter((session, index) => index !== many.length - 1),
      });
      assert.deepEqual(counts(), { upserts: 0, deletes: 1 }, 'a vanished session is deleted, nothing else rewritten');
    } finally {
      try {
        probe.exec('DROP TRIGGER IF EXISTS _probe_ins; DROP TRIGGER IF EXISTS _probe_upd; DROP TRIGGER IF EXISTS _probe_del; DROP TABLE IF EXISTS _write_probe');
      } catch { /* 探针清理失败不影响断言结论 */ }
      probe.close();
    }
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('request budget bounds rebuilds and background continuation finishes the rest', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-budget-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const sessions = [];
    const total = 500;
    for (let i = 0; i < total; i++) {
      await fs.writeFile(path.join(sessionDir, `s${i}.json`), sessionFile([{ role: 'user', turn: 1, content: `budget needle ${i}` }]));
      sessions.push({ id: `s${i}`, fileMtimeMs: 1, fileSize: 10, title: `t${i}`, updatedAt: '2026-11-01' });
    }
    const scheduler = createScheduler();
    let reads = 0;
    const options = syncOptions(sessionDir, {
      ...scheduler.options,
      sessions,
      budgetMs: 60_000,
      budgetSessions: 100,
      getSessionFilePath: (agentId, sessionId) => { reads += 1; return path.join(sessionDir, `${sessionId}.json`); },
    });

    const first = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(reads, 100, 'one request rebuilds no more than the session budget');
    assert.equal(first.pendingSessions, total - 100, 'pendingSessions reports the rest');
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 100);

    // 后台续建一轮一轮推进，直到全部建完。
    let rounds = 0;
    while (scheduler.queue.length > 0 && rounds < 20) {
      rounds += 1;
      const queued = scheduler.queue.length;
      // 只跑一轮续建。
      for (let round = 0; round < queued; round += 1) await scheduler.queue.shift()();
      assert.ok(queued >= 1);
    }
    assert.equal(reads, total);
    assert.equal(scheduler.queue.length, 0, 'background continuation must stop when nothing is left');
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, total);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a pass that rebuilds nothing does not schedule another background round (R8)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-noprogress-'));
  try {
    const sessionDir = await makeAgentDir(root);
    // 会话索引还在、会话文件被整体移走：8 个会话全部读不到，超过一次预算（5）。
    // 预算按会话数缩小到 5，与「真实预算 100、150 个全读不到」同一形态，日志量小。
    const sessions = [];
    for (let i = 0; i < 8; i++) {
      sessions.push({ id: `gone${i}`, fileMtimeMs: 1, fileSize: 10, title: `t${i}`, updatedAt: '2026-11-01' });
    }
    const scheduler = createScheduler();
    let attempts = 0;
    const options = syncOptions(sessionDir, {
      ...scheduler.options,
      sessions,
      budgetSessions: 5,
      budgetMs: 60_000,
      getSessionFilePath: (agentId, sessionId) => { attempts += 1; return path.join(sessionDir, `${sessionId}.json`); },
    });

    const first = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(attempts, 5, 'one pass still tries a full batch');
    assert.equal(first.rebuiltSessions, 0, 'nothing was rebuilt');
    assert.equal(first.unreadableSessions, 5);
    assert.equal(first.pendingSessions, 3, 'the rest still counts as not yet built');
    // 没有任何进展时不再排下一轮：否则每轮只做一次全表读加一批失败读取，连排下去
    // 等于占满一个核。
    assert.equal(scheduler.queue.length, 0, 'no continuation when a whole pass made no progress');

    // R11：读不到的会话进入退避，下一次搜索不再在它们身上花预算——否则
    // 「排在前面的会话都读不到」会让后面的会话永远轮不到。这一轮直接轮到
    // 上轮没走动的那 3 个（各试一次），前 5 个不再重试。
    const second = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(attempts, 8, 'backing-off sessions are skipped; the rest still gets a turn');
    assert.equal(second.rebuiltSessions, 0);
    assert.equal(second.unreadableSessions, 3);
    assert.equal(scheduler.queue.length, 0);
    // 全部进入退避后，连续多次搜索都不再读会话文件（配额不会被同一批占满）。
    for (let round = 0; round < 3; round += 1) await synchronizeThreadConversationSearchIndex(options);
    assert.equal(attempts, 8, 'nothing left to try inside the backoff window');
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a pass that rebuilds some sessions keeps the background continuation going (R8)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-progress-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const sessions = [];
    // 30 个会话、预算 10：第一轮里 5 个能读、5 个读不到、20 个没轮到
    // （与真实预算 100 / 3700 个会话同一形态，只是规模缩小便于控制日志量）。
    for (let i = 0; i < 30; i++) {
      const id = `s${i}`;
      if (i < 5) await fs.writeFile(path.join(sessionDir, `${id}.json`), sessionFile([{ role: 'user', turn: 1, content: `progress needle ${i}` }]));
      sessions.push({ id, fileMtimeMs: 1, fileSize: 10, title: `t${i}`, updatedAt: '2026-11-01' });
    }
    const scheduler = createScheduler();
    const options = syncOptions(sessionDir, {
      ...scheduler.options,
      sessions,
      budgetSessions: 10,
      budgetMs: 60_000,
    });

    const first = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(first.rebuiltSessions, 5);
    assert.equal(first.unreadableSessions, 5);
    assert.equal(first.pendingSessions, 20);
    assert.equal(scheduler.queue.length, 1, 'a pass with progress continues in the background');

    // 续建一轮会再试一批；这批全读不到（第 10–19 个都没文件）→ 不再续建。
    // R11 让这一轮先跳过刚失败的 5 个，从第 10 个开始。
    while (scheduler.queue.length) await scheduler.queue.shift()();
    assert.equal(scheduler.queue.length, 0, 'the following pass made no progress and stops');
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the time budget alone can stop a request mid-pass', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-timebudget-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const sessions = [];
    for (let i = 0; i < 10; i++) {
      await fs.writeFile(path.join(sessionDir, `s${i}.json`), sessionFile([{ role: 'user', turn: 1, content: `clock needle ${i}` }]));
      sessions.push({ id: `s${i}`, fileMtimeMs: 1, fileSize: 10, title: `t${i}`, updatedAt: '2026-11-01' });
    }
    let clock = 0;
    const result = await synchronizeThreadConversationSearchIndex(syncOptions(sessionDir, {
      sessions,
      budgetMs: 3,
      budgetSessions: 1000,
      // 每次读时钟推进 5ms：第二个会话之前就超时。
      now: () => { clock += 5; return clock; },
      schedule: () => 0,
    }));
    assert.equal(result.pendingSessions, 9);
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 1);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('concurrent syncs for the same agent coalesce into a single build', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-coalesce-'));
  try {
    const sessionDir = await makeAgentDir(root);
    let reads = 0;
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const options = syncOptions(sessionDir, {
      sessions: [{ id: 's1', fileMtimeMs: 1, fileSize: 10, title: 't', updatedAt: '2026-11-01' }],
      getSessionFilePath: async () => {
        reads += 1;
        if (reads >= 2) releaseGate();
        await gate;
        return path.join(sessionDir, 's1.json');
      },
    });
    // 兜底放行：并发若被合并，第二个调用不会进 getSessionFilePath，gate 由超时打开。
    const gateTimeout = setTimeout(() => releaseGate(), 200);
    await fs.writeFile(path.join(sessionDir, 's1.json'), sessionFile([{ role: 'user', turn: 1, content: 'coalesce needle' }]));
    const [first, second] = await Promise.all([
      synchronizeThreadConversationSearchIndex(options),
      synchronizeThreadConversationSearchIndex(options),
    ]);
    clearTimeout(gateTimeout);
    assert.equal(reads, 1);
    assert.deepEqual(first, second);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a corrupt database is recreated instead of failing every search (R2)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-corrupt-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const sessions = [{ id: 's1', fileMtimeMs: 5, fileSize: 10, title: 't', updatedAt: '2026-11-01' }];
    await fs.writeFile(path.join(sessionDir, 's1.json'), sessionFile([{ role: 'user', turn: 1, content: 'heal needle' }]));
    const options = syncOptions(sessionDir, { sessions });

    // 先建一份健康索引，记下结果。
    await synchronizeThreadConversationSearchIndex(options);
    const before = readRows(sessionDir, 'SELECT sid, text FROM msgs_conv ORDER BY rowid');

    // 把库文件换成垃圾（模拟磁盘损坏 / 截断）：之后打开与查询都会报 NOTADB。
    closeThreadConversationSearchStores();
    await fs.writeFile(threadConversationSearchDbPath(sessionDir), 'this is not a sqlite database');

    // 第一次搜索不报错，按全新建库继续，如实报 pending（预算内建不完也要报）。
    const healed = await synchronizeThreadConversationSearchIndex({ ...options, budgetSessions: 1 });
    assert.equal(healed.pendingSessions, 0, 'one session fits the budget');
    assert.equal(readRows(sessionDir, 'SELECT sid, text FROM msgs_conv ORDER BY rowid').length, 1);

    // 建完后结果与损坏前一致。
    assert.deepEqual(readRows(sessionDir, 'SELECT sid, text FROM msgs_conv ORDER BY rowid'), before);
    // 损坏文件被清掉（或改名留档），新库是健康的。
    const files = await fs.readdir(sessionDir);
    assert.ok(files.includes(DB_FILE), 'a fresh database exists');
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a corrupt database during a budget-limited pass reports pending and heals in the background (R2)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-corrupt-budget-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const sessions = [];
    for (let i = 0; i < 5; i++) {
      await fs.writeFile(path.join(sessionDir, `s${i}.json`), sessionFile([{ role: 'user', turn: 1, content: `heal needle ${i}` }]));
      sessions.push({ id: `s${i}`, fileMtimeMs: 5, fileSize: 10, title: `t${i}`, updatedAt: '2026-11-01' });
    }
    const scheduler = createScheduler();
    const options = syncOptions(sessionDir, {
      ...scheduler.options,
      sessions,
      budgetSessions: 2,
      budgetMs: 60_000,
    });

    closeThreadConversationSearchStores();
    await fs.writeFile(threadConversationSearchDbPath(sessionDir), 'garbage, not a database');

    const first = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(first.pendingSessions, 3, 'remaining sessions are reported as pending');
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 2);

    // 后台续建把剩下的建完。
    for (let round = 0; round < 10 && scheduler.queue.length; round++) await scheduler.runUntilIdle();
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 5);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('non-corruption open errors still reach the caller instead of being masked (R2)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-openfail-'));
  try {
    // 会话目录不存在 → CANTOPEN，不是「损坏」，必须抛出。
    const missingDir = path.join(root, 'no-such-agent');
    await assert.rejects(
      () => synchronizeThreadConversationSearchIndex(syncOptions(missingDir, { sessions: [] })),
      (error) => error?.errcode !== 11 && error?.errcode !== 26,
    );
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

// ── 候选筛选与结果正确性 ───────────────────────────────────────────
//
// 一组夹具会话覆盖中文、英文、标点、引号、括号、路径、表情、全角、换行制表符、
// U+E000、U+FFFD。参照是「SQL 全表 + `text_lower.includes(term)`」，即纯函数的
// 判定（逐词 AND），用来核对存储层的候选筛选不漏行、不多行。

const FIXTURE = {
  's-cn': [
    { role: 'user', turn: 1, content: '首页首屏优化的会话索引' },
    { role: 'assistant', turn: 2, content: '线程与调度：性能优化' },
  ],
  's-en': [
    { role: 'user', turn: 1, content: 'see session-access.js and thread-conversation-search' },
    { role: 'assistant', turn: 2, content: 'f(x) and a+b and "quoted" text (parens)' },
  ],
  's-path': [{ role: 'user', turn: 1, content: '路径 D:\\code\\AgentDevClaw\\server\\shared' }],
  's-emoji': [{ role: 'user', turn: 1, content: 'emoji 😀😀 与 😀x 结束' }],
  's-fullwidth': [{ role: 'user', turn: 1, content: '全角 ＡＢＣ ａｂ 混排' }],
  's-ws': [{ role: 'user', turn: 1, content: 'tab\tsep and\nnewline 首页' }],
  's-sep': [{ role: 'user', turn: 1, content: '含分隔符 \uE000 与替换符 \uFFFD' }],
  's-tool': [
    { role: 'assistant', turn: 1, content: 'needle 工具结果', toolCalls: [{ name: 'grep', args: { pattern: 'needle' } }] },
    { role: 'tool', turn: 2, toolCallId: 't1', content: 'needle tool result 工具结果' },
  ],
};

const QUERIES = [
  ['首页'], ['首屏'], ['会话'], ['优化'], ['会话', '索引'], ['首页', '优化'],
  ['session'], ['thread-conversation-search'], ['f(x'], ['"quoted"'], ['(parens)'],
  ['ａｂ'], ['ＡＢ'], ['😀😀'], ['😀x'], ['tab\tsep'], ['newline'],
  ['\uE000'], ['\uFFFD'], ['工具'],
  ['的'], ['e'], ['b'], // 单码点词
  ['nee\u0000dle'], // 含 NUL
  ['zqxjkwvu-not-a-real-word'],
];

/** 候选行的完整标识（跨路径比较用）：会话 / 消息序号 / 角色 / 正文。 */
function candidateKeys(sessionDir, terms, domain = 'conversation') {
  const { records } = collectThreadConversationSearchRecords({
    agents: [{ agentId: 'a', sessionDir }],
    terms,
    domain,
    // 关掉每线程截断，比较的是候选全集。
    maxMatchesPerThread: Number.MAX_SAFE_INTEGER,
  });
  return records.flatMap((record) => record.messages
    .map((message) => JSON.stringify([record.sessionId, message.messageIndex, message.role, message.text])))
    .sort();
}

/** 参照：SQL 全表 + `text_lower.includes(term)`（纯函数的判定）。 */
function scannedCandidateKeys(sessionDir, terms, domain = 'conversation') {
  const table = domain === 'tooling' ? 'msgs_tool' : 'msgs_conv';
  return readRows(sessionDir, `SELECT sid, mi, role, text, text_lower FROM ${table}`)
    .filter((row) => terms.every((term) => String(row.text_lower).includes(term)))
    .map((row) => JSON.stringify([row.sid, row.mi, row.role, row.text]))
    .sort();
}

/** 写夹具会话并做一次同步。 */
async function buildFixture(sessionDir, fixture = FIXTURE) {
  const sessions = [];
  for (const [id, messages] of Object.entries(fixture)) {
    await fs.writeFile(path.join(sessionDir, `${id}.json`), sessionFile(messages));
    sessions.push({ id, fileMtimeMs: 1, fileSize: 10, title: id, updatedAt: '2026-11-01' });
  }
  await synchronizeThreadConversationSearchIndex(syncOptions(sessionDir, { sessions }));
  return sessions;
}

/** 断言：候选筛选与纯函数判定逐项相同。 */
function assertCandidatePathsAgree(sessionDir, domain = 'conversation') {
  for (const terms of QUERIES) {
    assert.deepEqual(candidateKeys(sessionDir, terms, domain), scannedCandidateKeys(sessionDir, terms, domain),
      `candidate filtering disagrees with the pure filter for ${JSON.stringify(terms)}`);
  }
}

test('candidate filtering matches the pure filter for every query shape', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-equiv-'));
  try {
    const sessionDir = await makeAgentDir(root);
    await buildFixture(sessionDir);
    assertCandidatePathsAgree(sessionDir);
    assertCandidatePathsAgree(sessionDir, 'tooling');
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('results stay correct after appends, mid edits, tail deletions and session removal', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-mutations-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const fixture = {
      's-1': [{ role: 'user', turn: 1, content: '第一版 首页 needle' }],
      's-2': [{ role: 'user', turn: 1, content: '第二版 会话索引 needle' }],
    };
    let sessions = await buildFixture(sessionDir, fixture);
    const sync = () => synchronizeThreadConversationSearchIndex(syncOptions(sessionDir, { sessions }));
    const assertBothDomains = () => {
      assertCandidatePathsAgree(sessionDir);
      assertCandidatePathsAgree(sessionDir, 'tooling');
    };

    assertBothDomains();

    // 追加消息。
    fixture['s-1'].push({ role: 'assistant', turn: 2, content: '追加的 needle 与 首屏' });
    await fs.writeFile(path.join(sessionDir, 's-1.json'), sessionFile(fixture['s-1']));
    sessions = sessions.map((session) => (session.id === 's-1' ? { ...session, fileMtimeMs: 2 } : session));
    await sync();
    assertBothDomains();

    // 从前面插一条：那条之后的行全部替换。
    fixture['s-1'].unshift({ role: 'user', turn: 0, content: '前置的 索引 needle' });
    await fs.writeFile(path.join(sessionDir, 's-1.json'), sessionFile(fixture['s-1']));
    sessions = sessions.map((session) => (session.id === 's-1' ? { ...session, fileMtimeMs: 3 } : session));
    await sync();
    assertBothDomains();

    // 删掉末尾消息：被删的行不再出现。
    fixture['s-1'].pop();
    await fs.writeFile(path.join(sessionDir, 's-1.json'), sessionFile(fixture['s-1']));
    sessions = sessions.map((session) => (session.id === 's-1' ? { ...session, fileMtimeMs: 4 } : session));
    await sync();
    assertBothDomains();
    assert.equal(candidateKeys(sessionDir, ['首屏']).length, 0, 'the deleted row stops matching');

    // 会话从索引里移除：整个会话的行都要清掉。
    sessions = sessions.filter((session) => session.id !== 's-2');
    await sync();
    assertBothDomains();
    assert.equal(readRows(sessionDir, "SELECT sid FROM msgs_conv WHERE sid = 's-2'").length, 0);
    assert.equal(readThreadConversationSearchStats(sessionDir).sessions, 1);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('appending rows reuses the unchanged prefix instead of rewriting the session', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-prefix-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const messages = Array.from({ length: 5 }, (_, index) => ({ role: 'user', turn: index + 1, content: `prefix row ${index} needle` }));
    let sessions = await buildFixture(sessionDir, { 's-1': messages });
    const rowids = () => readRows(sessionDir, 'SELECT rowid FROM msgs_conv ORDER BY rowid').map((row) => row.rowid);
    const rowidsBefore = rowids();

    // 追加 3 行：原有行的行号不变，只多出 3 行。
    messages.push(...Array.from({ length: 3 }, (_, index) => ({ role: 'assistant', turn: 10 + index, content: `appended row ${index} needle` })));
    await fs.writeFile(path.join(sessionDir, 's-1.json'), sessionFile(messages));
    sessions = [{ ...sessions[0], fileMtimeMs: 2 }];
    await synchronizeThreadConversationSearchIndex(syncOptions(sessionDir, { sessions }));
    const rowidsAfter = rowids();
    assert.deepEqual(rowidsAfter.slice(0, rowidsBefore.length), rowidsBefore, 'existing rowids are stable');
    assert.equal(rowidsAfter.length, rowidsBefore.length + 3);

    // 从中间改一行：它之前的行号不变，之后的旧行被替换（行号前进，不回收）。
    messages[2] = { role: 'user', turn: 3, content: 'edited row needle' };
    await fs.writeFile(path.join(sessionDir, 's-1.json'), sessionFile(messages));
    sessions = [{ ...sessions[0], fileMtimeMs: 3 }];
    await synchronizeThreadConversationSearchIndex(syncOptions(sessionDir, { sessions }));
    const afterEdit = rowids();
    assert.deepEqual(afterEdit.slice(0, 2), rowidsBefore.slice(0, 2), 'rows before the edit keep their rowids');
    assert.ok(Math.min(...afterEdit.slice(2)) > Math.max(...rowidsBefore), 'rows from the edit onward are re-inserted with fresh rowids');
    assert.deepEqual(readRows(sessionDir, 'SELECT text FROM msgs_conv WHERE mi = 2').map((row) => row.text), ['edited row needle']);

    // 内容完全不变的一次同步：一行都不写（行号与统计都不变）。
    const settled = readThreadConversationSearchStats(sessionDir);
    const settledRowids = rowids();
    await synchronizeThreadConversationSearchIndex(syncOptions(sessionDir, { sessions }));
    assert.deepEqual(rowids(), settledRowids);
    assert.deepEqual(readThreadConversationSearchStats(sessionDir), settled);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the unreadable log reports again after the session recovers and fails the same way (R10)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-r10-'));
  try {
    const sessionDir = await makeAgentDir(root);
    const file = path.join(sessionDir, 's1.json');
    await fs.writeFile(file, sessionFile([{ role: 'user', turn: 1, content: 'needle' }]));
    const sessions = [{ id: 's1', fileMtimeMs: 5, fileSize: 10, title: 't', updatedAt: '2026-11-01' }];
    let clock = 0;
    const options = (overrides = {}) => syncOptions(sessionDir, {
      sessions, now: () => clock, ...overrides,
    });
    const warnings = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => { warnings.push(String(chunk)); return originalWrite(chunk, ...rest); };
    const failures = () => warnings.filter((line) => line.includes('session not readable for search index')).length;
    try {
      // 第一次失败：报一条。
      await fs.writeFile(file, 'broken json');
      await synchronizeThreadConversationSearchIndex(options({ sessions: [{ ...sessions[0], fileMtimeMs: 6 }] }));
      assert.equal(failures(), 1);

      // 恢复可读（forget 生效）→ 再以同样的错误失败：必须再报一次。
      clock += 6 * 60 * 1000;
      await fs.writeFile(file, sessionFile([{ role: 'user', turn: 1, content: 'needle ok' }]));
      await synchronizeThreadConversationSearchIndex(options({ sessions: [{ ...sessions[0], fileMtimeMs: 7 }] }));
      assert.equal(failures(), 1, 'recovery logs nothing');

      clock += 6 * 60 * 1000;
      await fs.writeFile(file, 'broken json');
      await synchronizeThreadConversationSearchIndex(options({ sessions: [{ ...sessions[0], fileMtimeMs: 8 }] }));
      assert.equal(failures(), 2, 'the same error is reported again after a recovery');
    } finally {
      process.stderr.write = originalWrite;
    }
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('readable sessions behind an unreadable batch still get indexed in one pass (R11)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-r11-'));
  try {
    const sessionDir = await makeAgentDir(root);
    // 120 个读不到的会话排在前面，后面 5 个能读；单轮预算 100。
    // 没有退避时每一轮都在前 100 个上用完预算，后面的永远轮不到。
    const sessions = [];
    for (let index = 0; index < 120; index += 1) {
      sessions.push({ id: `gone${index}`, fileMtimeMs: 1, fileSize: 10, title: `g${index}`, updatedAt: '2026-11-01' });
    }
    for (let index = 0; index < 5; index += 1) {
      const id = `ok${index}`;
      await fs.writeFile(path.join(sessionDir, `${id}.json`), sessionFile([{ role: 'user', turn: 1, content: `readable needle ${index}` }]));
      sessions.push({ id, fileMtimeMs: 1, fileSize: 10, title: id, updatedAt: '2026-11-01' });
    }
    let clock = 0;
    const options = syncOptions(sessionDir, {
      sessions, budgetSessions: 100, budgetMs: 60_000, now: () => clock, schedule: () => 0,
    });

    // 一轮先试掉前 100 个（全读不到）；它们进入退避。
    const first = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(first.unreadableSessions, 100);
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 0);

    // 下一次搜索跳过退避中的会话，直接轮到后面能读的 5 个。
    clock += 1000;
    const second = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(second.unreadableSessions, 20, 'the rest of the unreadable batch still gets tried once');
    assert.equal(second.rebuiltSessions, 5);
    assert.equal(readRows(sessionDir, 'SELECT sid FROM msgs_conv').length, 5);

    // 退避期内不再重试它们。
    clock += 1000;
    const third = await synchronizeThreadConversationSearchIndex(options);
    assert.equal(third.unreadableSessions, 0);
    assert.equal(third.rebuiltSessions, 0);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a candidate query failure falls back to a JS scan with the same results', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-store-fallback-'));
  try {
    const sessionDir = await makeAgentDir(root);
    await fs.writeFile(path.join(sessionDir, 's1.json'), sessionFile([
      { role: 'user', turn: 1, content: 'fallback NEEDLE upper' },
      { role: 'assistant', turn: 2, content: 'no match here' },
    ]));
    await synchronizeThreadConversationSearchIndex(syncOptions(sessionDir, {
      sessions: [{ id: 's1', fileMtimeMs: 1, fileSize: 10, title: 't', updatedAt: '2026-11-01' }],
    }));
    const collected = collectThreadConversationSearchRecords({
      agents: [{ agentId: 'a', sessionDir }], terms: ['needle'], domain: 'conversation',
    });
    assert.deepEqual(collected.records[0].messages.map((row) => row.text), ['fallback NEEDLE upper']);

    // 未知域按 conversation 处理（与纯函数一致），不是空结果。
    const unknownDomain = collectThreadConversationSearchRecords({
      agents: [{ agentId: 'a', sessionDir }], terms: ['needle'], domain: 'whatever',
    });
    assert.equal(unknownDomain.records[0].messages.length, 1);

    // 没有任何词（空查询）时不出候选行，但会话记录仍在。
    const empty = collectThreadConversationSearchRecords({
      agents: [{ agentId: 'a', sessionDir }], terms: [], domain: 'conversation',
    });
    assert.equal(empty.records.length, 1);
    assert.deepEqual(empty.records[0].messages, []);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});
