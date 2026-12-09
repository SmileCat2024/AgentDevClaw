/**
 * 会话搜索索引的 SQLite 存储层（工单 1a / 返修 1a-R）。
 *
 * 旧实现把整个索引 JSON（真实数据 364 MB）在每次搜索时读入解析、再整份
 * 序列化写回；本模块把索引搬进每个 agent 一个 `thread-conversation-search.db`，
 * 按会话增量更新，搜索只做候选筛选——结果判定仍由路由文件里的纯函数负责。
 *
 * 候选筛选用 `instr(text_lower, ?) > 0` 做多词 AND；范围足够窄时，先用
 * 会话 ID 索引限制消息行。最终结果仍由纯函数判定。
 *
 * 索引内容只从会话文件建立。旧版 JSON 索引（`thread-conversation-search.json`）
 * 不读取、不写入、不改名：它在旧实现下就被字符预算永久截断（工具结果行整批
 * 丢失并写回），导入它等于把残缺带进新索引。文件原样留在磁盘上。
 *
 * 边界：本模块不 import 路由模块（循环依赖门禁）；抽取规则（按角色截断、
 * 重放标记、角色域）由路由经 `extractRows` 回调注入，本模块只负责存储。
 *
 * 表结构、同步步骤与查询约束见工单
 * `.agentdev/temp/home-perf/ticket-w2-1a-search-sqlite.md`。
 */
import path from 'node:path';
import { existsSync, promises as fs, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { readSessionSnapshotFile } from './session-file-reader.js';
import { createClawLogger } from './claw-logger.js';

const logger = createClawLogger('thread-conversation-search-store');

const SCHEMA_VERSION = 1;
const DB_FILE_NAME = 'thread-conversation-search.db';
const WAL_SUFFIXES = ['', '-wal', '-shm'];

// 请求内重建预算：时间与会话数先到为准，超出的部分交给后台续建。
const DEFAULT_BUDGET_MS = 1500;
const DEFAULT_BUDGET_SESSIONS = 100;

// 「库文件损坏」类错误：SQLite 的 primary result code。26 = SQLITE_NOTADB
//（文件不是数据库）、11 = SQLITE_CORRUPT（页结构/内容损坏）。实测 node:sqlite
// 同时给出 `code='ERR_SQLITE_ERROR'` 与数字 `errcode`，这里以 `errcode` 为准
//（`errstr` 文案随语言环境变化，不能当判据）。SQLITE_BUSY(5)、CANTOPEN(14/526)、
// 磁盘满、权限错误都不在此列——它们要抛给调用方，不能被「重建」掩盖。
const CORRUPT_ERROR_CODES = new Set([11, 26]);

const CONV_ROLES = new Set(['user', 'assistant']);
const TOOL_ROLES = new Set(['tool', 'tool-call']);
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

// 每个搜索域一张消息表（域 → 表名映射只在这里维护）。分表是工单设计：混在
// 一张表时对话域筛选要核对全部行，实测慢约 5 倍。
const MSGS_TABLES = [
  { domain: 'conversation', msgsTable: 'msgs_conv' },
  { domain: 'tooling', msgsTable: 'msgs_tool' },
];

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    position INTEGER,
    file_mtime_ms INTEGER,
    file_size INTEGER,
    agent_id TEXT,
    thread_id TEXT,
    thread_title TEXT,
    title TEXT,
    updated_at TEXT,
    archived INTEGER,
    row_chars INTEGER
  );
  CREATE TABLE IF NOT EXISTS msgs_conv (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    sid TEXT,
    mi INTEGER,
    role TEXT,
    kind TEXT,
    turn INTEGER,
    ts REAL,
    text TEXT,
    text_lower TEXT,
    -- 历史遗留列：全文索引方案（工单 1b，已回退）曾用它标记「还没写进索引的行」。
    -- 方案回退后无人读写，但列保留不动（SCHEMA_VERSION 不升，正式库直接沿用）。
    -- AUTOINCREMENT 保证行号不回收，行号仍是同一次插入内的稳定排序键。
    fts_pending INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS msgs_tool (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    sid TEXT,
    mi INTEGER,
    role TEXT,
    kind TEXT,
    turn INTEGER,
    ts REAL,
    text TEXT,
    text_lower TEXT,
    -- 历史遗留列，同 msgs_conv.fts_pending：方案回退后无人读写，列保留不动。
    fts_pending INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_msgs_conv_sid ON msgs_conv(sid);
  CREATE INDEX IF NOT EXISTS idx_msgs_tool_sid ON msgs_tool(sid);
`;

function cleanText(value) { return typeof value === 'string' ? value.trim() : ''; }
function isSafeId(value) { return SAFE_ID_PATTERN.test(cleanText(value)); }

/** 非字符串/数字的标量（对象、数组等）入库前归一为 null，避免绑定报错。 */
function scalar(value) {
  return typeof value === 'string' || typeof value === 'number' ? value : null;
}

// ── 连接与语句缓存 ─────────────────────────────────────────────────

const connections = new Map(); // dbPath → { db, stmts, txDepth }
const inFlightSyncs = new Map(); // dbPath → 进行中的一次同步
const scheduledContinuations = new Set(); // dbPath → 已安排的后台续建
const latestSyncOptions = new Map(); // dbPath → 最近一次同步参数（后台续建复用）

function prepareStatements(db) {
  return {
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    selectSessions: db.prepare(`SELECT sid, position, file_mtime_ms, file_size, agent_id, thread_id,
      thread_title, title, updated_at, archived, row_chars FROM sessions
      ORDER BY position IS NULL, position`),
    selectSids: db.prepare('SELECT sid FROM sessions'),
    // 只用于「新增行」与「元数据有变化的行」：未变化的行不落笔（返修 R5）。
    upsertSessionMeta: db.prepare(`INSERT INTO sessions
      (sid, position, agent_id, thread_id, thread_title, title, updated_at, archived)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET position = excluded.position, agent_id = excluded.agent_id,
        thread_id = excluded.thread_id, thread_title = excluded.thread_title, title = excluded.title,
        updated_at = excluded.updated_at, archived = excluded.archived`),
    updateSessionStamp: db.prepare('UPDATE sessions SET file_mtime_ms = ?, file_size = ?, row_chars = ? WHERE sid = ?'),
    updateRowChars: db.prepare('UPDATE sessions SET row_chars = ? WHERE sid = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE sid = ?'),
    insertConv: db.prepare('INSERT INTO msgs_conv (sid, mi, role, kind, turn, ts, text, text_lower) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    insertTool: db.prepare('INSERT INTO msgs_tool (sid, mi, role, kind, turn, ts, text, text_lower) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    sumRowChars: db.prepare('SELECT COALESCE(SUM(row_chars), 0) AS total FROM sessions'),
    clearConv: db.prepare('DELETE FROM msgs_conv'),
    clearTool: db.prepare('DELETE FROM msgs_tool'),
    clearSessions: db.prepare('DELETE FROM sessions'),

    // replaceSessionRows 的前缀复用：按行号升序取该会话现有的行（行号升序即当初
    // 插入的顺序，与「按新行的顺序」一致；同一事务内行号递增）。
    selectConvRowsBySid: db.prepare(`SELECT rowid, mi, role, kind, turn, ts, text, text_lower
      FROM msgs_conv WHERE sid = ? ORDER BY rowid`),
    selectToolRowsBySid: db.prepare(`SELECT rowid, mi, role, kind, turn, ts, text, text_lower
      FROM msgs_tool WHERE sid = ? ORDER BY rowid`),
    deleteConvRow: db.prepare('DELETE FROM msgs_conv WHERE rowid = ?'),
    deleteToolRow: db.prepare('DELETE FROM msgs_tool WHERE rowid = ?'),
  };
}

/** 一个搜索域的基础表。未知域按对话域处理（与纯函数一致）。 */
function msgsTablesFor(domain) {
  return domain === 'tooling' ? MSGS_TABLES[1] : MSGS_TABLES[0];
}

/** 索引库路径（与旧 JSON 同目录，由 agent 会话目录给出）。 */
export function threadConversationSearchDbPath(sessionDir) {
  return path.join(sessionDir, DB_FILE_NAME);
}

/** 库文件损坏类错误（见 CORRUPT_ERROR_CODES 注释）。 */
function isCorruptDatabaseError(error) {
  return Boolean(error) && error.code === 'ERR_SQLITE_ERROR' && CORRUPT_ERROR_CODES.has(error.errcode);
}

/** 打开（或复用）一个库：连接参数与 session-access.js 的会话索引库一致（ADR-0036）。 */
function openStore(dbPath) {
  const cached = connections.get(dbPath);
  if (cached) return cached;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(SCHEMA_SQL);
  } catch (error) {
    // 打开失败不留句柄：Windows 上未关闭的连接会让库文件删不掉。错误照实抛出，
    // 由调用方区分「损坏类」（可自愈）与其他（BUSY / 权限 / 磁盘）。
    try { db.close(); } catch { /* 句柄已失效 */ }
    throw error;
  }
  const store = { db, stmts: prepareStatements(db), txDepth: 0 };
  connections.set(dbPath, store);
  return store;
}

/**
 * 丢弃一个损坏的库并重建空库（返修 R2）。
 *
 * 先摘除连接（Windows 上未关闭的句柄会让文件删不掉），再依次尝试删除
 * `.db` / `-wal` / `-shm`；删不掉就把该文件改名为 `<名字>.corrupt-<时间戳>`
 * 留档。只碰这三个文件，绝不触碰会话目录里的其他内容。
 */
async function recreateCorruptedStore(dbPath) {
  const existing = connections.get(dbPath);
  if (existing) {
    connections.delete(dbPath);
    try { existing.db.close(); } catch { /* 句柄已失效 */ }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const suffix of WAL_SUFFIXES) {
    const target = `${dbPath}${suffix}`;
    try {
      await fs.rm(target, { force: true });
    } catch {
      // 删不掉（被占用 / 权限）：改名留档，至少不妨碍新建空库。
      try { await fs.rename(target, `${target}.corrupt-${stamp}`); } catch { /* 留待下次 */ }
    }
  }
  if (scheduledContinuations.has(dbPath)) scheduledContinuations.delete(dbPath);
  return openStore(dbPath);
}

/**
 * 查询路径（同步函数）用的损坏库丢弃：摘连接 + 删三件套 + 阻塞式改名兜底，
 * 然后重开空库。与异步版行为一致，只是不能 await。
 */
function discardCorruptedStoreSync(dbPath) {
  const existing = connections.get(dbPath);
  if (existing) {
    connections.delete(dbPath);
    try { existing.db.close(); } catch { /* 句柄已失效 */ }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const suffix of WAL_SUFFIXES) {
    const target = `${dbPath}${suffix}`;
    try { rmSync(target, { force: true }); } catch {
      try { renameSync(target, `${target}.corrupt-${stamp}`); } catch { /* 留待下次 */ }
    }
  }
  if (scheduledContinuations.has(dbPath)) scheduledContinuations.delete(dbPath);
  return openStore(dbPath);
}

/**
 * 关闭全部已打开的连接。测试在清理临时目录前必须调用：Windows 上连接
 * 不关，`fs.rm` 删不掉库文件（WAL / -shm 会被占用）。
 */
export function closeThreadConversationSearchStores() {
  for (const store of connections.values()) {
    try { store.db.close(); } catch { /* 已关闭或连接已失效 */ }
  }
  connections.clear();
  inFlightSyncs.clear();
  scheduledContinuations.clear();
  latestSyncOptions.clear();
  unreadableRetryAt.clear();
}

/**
 * 索引库的只读统计（供诊断读取）。
 *
 * 库文件不存在时返回 null，**不创建库文件**。用独立的只读连接，不复用缓存的
 * 可写连接（调用方可能在另一个进程里），用完关闭。
 */
export function readThreadConversationSearchStats(sessionDir) {
  const dbPath = threadConversationSearchDbPath(sessionDir);
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all()
      .map((row) => [row.key, row.value]));
    const count = (sql) => Number(db.prepare(sql).get().n) || 0;
    return {
      schemaVersion: meta.schema_version ?? null,
      sessions: count('SELECT COUNT(*) AS n FROM sessions'),
      convRows: count('SELECT COUNT(*) AS n FROM msgs_conv'),
      toolRows: count('SELECT COUNT(*) AS n FROM msgs_tool'),
    };
  } finally {
    db.close();
  }
}

/** 只在最外层开事务：重建行与更新文件戳必须原子（工单步骤 5）。 */
function withTransaction(store, fn) {
  if (store.txDepth > 0) return fn();
  store.db.exec('BEGIN IMMEDIATE');
  store.txDepth = 1;
  try {
    const result = fn();
    store.db.exec('COMMIT');
    store.txDepth = 0;
    return result;
  } catch (error) {
    store.txDepth = 0;
    try { store.db.exec('ROLLBACK'); } catch { /* 事务已因错误结束 */ }
    throw error;
  }
}

function readMeta(store, key) {
  const row = store.stmts.getMeta.get(key);
  return row ? row.value : null;
}

/** 只在值真的变化时写：索引没变化的一次同步不产生任何写操作。 */
function writeMetaIfChanged(store, key, value) {
  const next = value == null ? null : String(value);
  if (readMeta(store, key) === next) return;
  store.stmts.setMeta.run(key, next);
}

// ── 行写入 ────────────────────────────────────────────────────────

/**
 * 一条搜索行入库后的列值（比对与写入共用同一份投影，避免「比的值」与
 * 「写的值」两处漂移）。`null` 表示这一行不入库（重放行、或两个搜索域之外的
 * 角色——纯函数也不看它们）。
 */
function rowColumns(row, sessionId) {
  // 重放行纯函数永远跳过（trim 接续带入的副本），不入库。
  if (row.replayed === true) return null;
  if (!CONV_ROLES.has(row.role) && !TOOL_ROLES.has(row.role)) return null;
  // 与纯函数同一算法（clean + toLocaleLowerCase），筛选才能逐字等价。
  const text = cleanText(row.text);
  return {
    sid: sessionId,
    mi: row.messageIndex,
    role: row.role,
    kind: row.kind == null ? null : JSON.stringify(row.kind),
    turn: scalar(row.turn),
    ts: typeof row.timestamp === 'number' ? row.timestamp : null,
    text,
    textLower: text.toLocaleLowerCase(),
  };
}

/**
 * 用 `rows` 整体替换某会话的消息行，但**保留未变前缀**。
 *
 * 删光该会话的行再全部重插，会让追加一条消息也重写整段历史。改成按域逐个比较
 * 现有行与新行、只动公共前缀之后的部分之后，追加消息（最常见的变化）只碰新增
 * 的那几行，已有行的行号保持不变。
 *
 * 现有行的顺序就是当初插入的顺序（同一事务内行号递增），所以「按行号排序」
 * 等于「按新行的顺序」。入库值相同的两行才算相同：`mi` / `role` / `kind`
 * （JSON 字符串）/ `turn` / `ts` / `text`（`cleanText` 之后，小写由它派生）。
 *
 * - `stamp` 为 null：重建后**不动文件戳**（读取/抽取失败：这次不参与命中，
 *   下次搜索重试）。
 * - 其余：更新该会话的文件戳与 row_chars（与替换行同一事务）。
 */
function replaceSessionRows(store, sessionId, rows, stamp = null) {
  const { stmts } = store;
  withTransaction(store, () => {
    // 按域分组（对话域、工具域各算一次前缀），保持原行的相对顺序。
    const next = { conversation: [], tooling: [] };
    let rowChars = 0;
    for (const row of rows) {
      const columns = rowColumns(row, sessionId);
      if (!columns) continue;
      rowChars += columns.text.length;
      next[CONV_ROLES.has(row.role) ? 'conversation' : 'tooling'].push(columns);
    }
    for (const tables of MSGS_TABLES) {
      const select = tables.domain === 'tooling' ? stmts.selectToolRowsBySid : stmts.selectConvRowsBySid;
      const existing = select.all(sessionId);
      const wanted = next[tables.domain];
      let common = 0;
      while (common < existing.length && common < wanted.length
        && sameStoredRow(existing[common], wanted[common])) common += 1;
      // 前缀之后的旧行逐行删除（行号不回收，同一次插入内的相对顺序仍由行号表达）。
      for (let index = common; index < existing.length; index += 1) {
        deleteRow(store, tables, existing[index].rowid);
      }
      const insert = tables.domain === 'tooling' ? stmts.insertTool : stmts.insertConv;
      for (let index = common; index < wanted.length; index += 1) {
        const columns = wanted[index];
        insert.run(sessionId, columns.mi, columns.role, columns.kind, columns.turn, columns.ts,
          columns.text, columns.textLower);
      }
    }
    if (!stamp) stmts.updateRowChars.run(rowChars, sessionId);
    else stmts.updateSessionStamp.run(stamp.fileMtimeMs, stamp.fileSize, rowChars, sessionId);
  });
}

/** 库里的一行与新算出的列值是否表示同一行（入库值逐字比较）。 */
function sameStoredRow(stored, wanted) {
  return stored.mi === wanted.mi
    && stored.role === wanted.role
    && stored.kind === wanted.kind
    && stored.turn === wanted.turn
    && stored.ts === wanted.ts
    && stored.text === wanted.text
    && stored.text_lower === wanted.textLower;
}

// ── 同步 ─────────────────────────────────────────────────────────

function ensureSchemaVersion(store) {
  if (readMeta(store, 'schema_version') === String(SCHEMA_VERSION)) return;
  withTransaction(store, () => {
    store.stmts.clearConv.run();
    store.stmts.clearTool.run();
    store.stmts.clearSessions.run();
    store.stmts.setMeta.run('schema_version', String(SCHEMA_VERSION));
  });
}

/**
 * 删除一行基础行。所有删除基础行的地方都走这里，不要各自写删除语句。
 */
function deleteRow(store, tables, rowid) {
  (tables.domain === 'tooling' ? store.stmts.deleteToolRow : store.stmts.deleteConvRow).run(rowid);
}

/** 删除某会话在某域的全部行（读不到时的清空、会话被移除时共用）。 */
function deleteSessionDomainRows(store, tables, sessionId) {
  const select = tables.domain === 'tooling' ? store.stmts.selectToolRowsBySid : store.stmts.selectConvRowsBySid;
  // 先取全量行号再逐行删：边删边读同一个语句会漏行。
  for (const row of select.all(sessionId)) deleteRow(store, tables, row.rowid);
}

/** 会话索引里的元数据 → sessions 表的列（比对与写入共用同一份投影）。 */
function metadataColumns(options, entry) {
  return [
    entry.position,
    options.agentId,
    entry.thread.threadId || null,
    entry.thread.title || '',
    cleanText(entry.session.title),
    cleanText(entry.session.updatedAt),
    entry.session.archived === true ? 1 : 0,
  ];
}

function sameMetadata(row, columns) {
  return row
    && row.position === columns[0]
    && row.agent_id === columns[1]
    && (row.thread_id ?? null) === columns[2]
    && (row.thread_title ?? '') === columns[3]
    && (row.title ?? '') === columns[4]
    && (row.updated_at ?? '') === columns[5]
    && row.archived === columns[6];
}

/**
 * 把会话索引的元数据（顺序、线程归属、标题、归档）刷进 sessions 表，
 * 并删除已不在会话索引里的会话（含其消息行）。
 *
 * 返修 R5：只写**有变化**的行。会话索引版本号在任何会话有新消息时都会变，
 * 若每次都整表 upsert，活跃时段几乎每次搜索都要重写全部会话行。这里先读出
 * 现有行在 JS 里比对（一次全表读远便宜于全表写），只有一个会话的元数据都没变
 * 时，除 `index_revision` 外不落任何写。
 *
 * 只改元数据列，不动 file_mtime_ms / file_size——它们表示库里内容对应的
 * 文件版本，与元数据是两件事。
 */
function refreshSessionMetadata(store, options, entries, keepSids, existingRows) {
  const existing = new Map(existingRows.map((row) => [row.sid, row]));
  withTransaction(store, () => {
    for (const entry of entries) {
      const columns = metadataColumns(options, entry);
      if (sameMetadata(existing.get(entry.sessionId), columns)) continue;
      store.stmts.upsertSessionMeta.run(entry.sessionId, ...columns);
    }
    for (const sid of existing.keys()) {
      if (keepSids.has(sid)) continue;
      // 会话被移除：行要经统一的删除辅助函数。
      for (const tables of MSGS_TABLES) deleteSessionDomainRows(store, tables, sid);
      store.stmts.deleteSession.run(sid);
      // 会话已不存在：还留着它的退避状态只会让重建同名会话被莫名跳过。
      clearBackoff(options.agentId, sid);
    }
    writeMetaIfChanged(store, 'index_revision', options.sessionIndexRevision);
    writeMetaIfChanged(store, 'thread_list_version', options.threadListVersion);
  });
}

/** 读取会话文件并按注入的抽取规则产出搜索行；读取/抽取失败由调用方处置。 */
async function readSessionSearchRows(options, entry) {
  const { sessionId, session } = entry;
  // 会话文件经统一解码展开（2.2 差量/思考去重形态），再取搜索语料。
  const snapshot = await readSessionSnapshotFile(options.getSessionFilePath(options.agentId, sessionId));
  const context = snapshot?.runtime?.context || {};
  const messages = Array.isArray(context.messages) ? context.messages : [];
  const enriched = Array.isArray(context.enrichedMessages) ? context.enrichedMessages : [];
  const handoffId = cleanText(session?.metadata?.handoffId);
  const handoff = typeof options.readHandoff === 'function' && handoffId
    ? await options.readHandoff(options.agentId, handoffId).catch(() => null)
    : null;
  return options.extractRows(messages, enriched, handoff);
}

/**
 * 预算内重建待更新会话。返回 `{ notAttempted, unreadable, rebuilt }`：
 * - `notAttempted`：预算用完还没轮到重建的会话数 —— 这才是响应里的
 *   `pendingSessions`，是后台续建的必要条件之一。
 * - `unreadable`：本次读取/抽取失败的会话数。它们**不算还没建完**（返修 R3）：
 *   不报给调用方、不触发后台续建（否则坏文件会被无限重排）。失败很便宜，
 *   下次同步会重试；已存的行先删掉，这次不参与命中。
 * - `rebuilt`：本轮成功重建的会话数。后台续建的第二个必要条件（返修 R8）：
 *   一轮里一个会话都没建成功时不再续建，否则「全部读不到」的场景会一轮接一轮
 *   地排下去——每轮是一次全表读加一批失败读取，等于占满一个核。
 *
 * 读失败只记日志，并且同一会话只在「首次失败 / 错误变化」时报一次，
 * 避免每次搜索都刷同一条警告。
 */
async function rebuildPendingSessions(store, options, pending) {
  const startedAt = options.now();
  let cursor = 0;
  let unreadable = 0;
  let rebuilt = 0;
  while (cursor < pending.length) {
    // 至少做一个，之后按「会话数」或「已耗时」任一到达即停。
    if (cursor > 0 && (cursor >= options.budgetSessions || options.now() - startedAt >= options.budgetMs)) break;
    const entry = pending[cursor++];
    try {
      const rows = await readSessionSearchRows(options, entry);
      replaceSessionRows(store, entry.sessionId, rows, {
        fileMtimeMs: entry.mtime,
        fileSize: entry.fileSize,
      });
      rebuilt += 1;
      options.failureLog?.forget(options.agentId, entry.sessionId);
      clearBackoff(options.agentId, entry.sessionId);
    } catch (error) {
      unreadable += 1;
      // 退避一段时间再试：读不到的会话不占后续轮次的预算（R11）。成功、
      // 或会话从索引里消失时清掉（见 refreshSessionMetadata）。
      startBackoff(options.agentId, entry.sessionId, options.now());
      options.failureLog?.report(options.agentId, entry.sessionId, error);
      // 读失败/抽取失败：该会话这次不参与命中，也不更新文件戳（下次重试）。
      try { replaceSessionRows(store, entry.sessionId, [], null); } catch { /* 行已清理 */ }
    }
  }
  return { notAttempted: pending.length - cursor, unreadable, rebuilt };
}

/**
 * 未读会话的日志去重（返修 R3）：同一 (agentId, sid) 连续失败只报一次，
 * 错误信息变化时再报；读成功后清掉记录，下次再失败会重新报。
 *
 * 键的形状是 `${agentId}/${sessionId}`，`forget` 与 `report` 的参数顺序必须一致
 * （工单 1b R10：旧版 forget 写成了 `(sessionId, agentId)`，拼出的键永远与 report
 * 存的对不上，于是会话恢复可读之后再以同样错误失败就不再报日志）。
 */
function createUnreadableLog() {
  const reported = new Map(); // `${agentId}/${sid}` → 上次报告的错误信息
  return {
    forget(agentId, sessionId) { reported.delete(`${agentId}/${sessionId}`); },
    report(agentId, sessionId, error) {
      const key = `${agentId}/${sessionId}`;
      const detail = String(error?.message || error);
      if (reported.get(key) === detail) return;
      reported.set(key, detail);
      logger.warn(`session not readable for search index (${agentId}/${sessionId}): ${detail}`);
    },
  };
}
const unreadableLog = createUnreadableLog();

/**
 * 读失败会话的退避（工单 1b R11）。
 *
 * 待建队列按会话索引的顺序处理，一轮最多 `budgetSessions` 个。如果排在前面、
 * 读不到的会话就够一轮预算，每一轮都在这批上用完预算，后面的会话永远轮不到；
 * 而续建条件是「这一轮至少建成了一个会话才排下一轮」，于是永远停住。
 *
 * 修法：读失败的会话在进程内记一个「下次再试」的时间，退避中的会话不进待建
 * 队列、也不计入 `pendingSessions`。读成功或会话被移除时清掉。退避状态只在
 * 内存里，服务重启后各再试一次。
 */
const UNREADABLE_RETRY_DELAY_MS = 5 * 60 * 1000;
const unreadableRetryAt = new Map(); // `${agentId}/${sid}` → 下次可重试的时间戳

function isBackingOff(agentId, sessionId, now) {
  const retryAt = unreadableRetryAt.get(`${agentId}/${sessionId}`);
  return retryAt !== undefined && retryAt > now;
}

function startBackoff(agentId, sessionId, now) {
  unreadableRetryAt.set(`${agentId}/${sessionId}`, now + UNREADABLE_RETRY_DELAY_MS);
}

function clearBackoff(agentId, sessionId) {
  unreadableRetryAt.delete(`${agentId}/${sessionId}`);
}

async function synchronizePassWithStore(store, options) {
  ensureSchemaVersion(store);

  const entries = [];
  const keepSids = new Set();
  options.sessions.forEach((session, position) => {
    const sessionId = cleanText(session?.id);
    if (!isSafeId(sessionId)) return; // id 不合法的会话不建行
    keepSids.add(sessionId);
    entries.push({
      sessionId,
      session,
      thread: options.threadBySession?.get(sessionId) || {},
      position,
      mtime: Number(session.fileMtimeMs) || 0,
      fileSize: Number(session.fileSize) || 0,
    });
  });

  // 一次全表读服务两个用途：元数据变化的逐行比对（R5）与文件戳判定。
  const existingRows = store.stmts.selectSessions.all();
  const stamps = new Map(existingRows.map((row) => [row.sid, row]));
  const expectedVersion = options.threadListVersion == null ? null : String(options.threadListVersion);
  const needsRefresh = readMeta(store, 'index_revision') !== String(options.sessionIndexRevision ?? '')
    // 快照 version 为 null 时一律刷新（并发装载竞态下的保守口径）。
    || expectedVersion === null
    || readMeta(store, 'thread_list_version') !== expectedVersion
    || stamps.size !== entries.length
    || entries.some((entry) => !stamps.has(entry.sessionId));
  if (needsRefresh) refreshSessionMetadata(store, options, entries, keepSids, existingRows);

  // 待重建：库里没有这个会话；文件戳不可用；或与库里记的文件版本不一致。
  // 退避中的会话（R11）不进队列，也不计入 pendingSessions——它们本来就读不到，
  // 每轮重试只会把预算耗在同一批上，让后面的会话永远轮不到。
  const now = options.now();
  const pending = entries.filter((entry) => {
    if (isBackingOff(options.agentId, entry.sessionId, now)) return false;
    const stamp = stamps.get(entry.sessionId);
    if (!stamp) return true;
    if (!(entry.mtime > 0)) return true;
    return stamp.file_mtime_ms !== entry.mtime || stamp.file_size !== entry.fileSize;
  });

  const { notAttempted, unreadable, rebuilt } = await rebuildPendingSessions(store, options, pending);
  const indexedChars = Number(store.stmts.sumRowChars.get().total) || 0;
  writeMetaIfChanged(store, 'indexed_chars', indexedChars);
  // pendingSessions 只表示「预算没轮到」（R3）；读不到的会话单独计数、不进响应。
  return {
    pendingSessions: notAttempted,
    unreadableSessions: unreadable,
    rebuiltSessions: rebuilt,
    indexedChars,
  };
}

async function synchronizePass(options) {
  try {
    // openStore 也在 try 内：库文件损坏时错误正是在打开/建表阶段抛出。
    const store = openStore(options.dbPath);
    return await synchronizePassWithStore(store, options);
  } catch (error) {
    // 返修 R2：库文件损坏（不是数据库 / 页损坏）时重建空库后按全新建库继续，
    // 不向调用方抛错。其他错误（BUSY、磁盘满、权限）照原样抛出。
    if (!isCorruptDatabaseError(error)) throw error;
    logger.warn(`search index database corrupt for ${options.agentId} (${error?.message || error}); recreating ${options.dbPath}`);
    const fresh = await recreateCorruptedStore(options.dbPath);
    return synchronizePassWithStore(fresh, options);
  }
}

function scheduleContinuation(dbPath) {
  if (scheduledContinuations.has(dbPath)) return;
  scheduledContinuations.add(dbPath);
  // 回调返回这一轮的 Promise：注入的调度器（测试）可以 await 它，确定性地
  // 驱动「一轮后台续建」；生产路径的 setImmediate 忽略返回值。
  (latestSyncOptions.get(dbPath)?.schedule || setImmediate)(() => {
    scheduledContinuations.delete(dbPath);
    const current = latestSyncOptions.get(dbPath);
    if (!current) return undefined;
    return synchronizeThreadConversationSearchIndex(current).catch((error) => {
      logger.warn(`background search index build failed for ${current.agentId}: ${error?.message || error}`);
      return null;
    });
  });
}

/**
 * 同步一个 agent 的搜索索引（每次搜索、每个 agent 一次），返回
 * `{ pendingSessions, unreadableSessions, rebuiltSessions, indexedChars }`。
 *
 * - 同库并发调用合并成同一个进行中的 Promise（键为库路径）。
 * - 超出请求预算的重建由后台续建接力，与请求触发的同步共用同一个合并 Promise。
 *   续建的前提是「还有会话没轮到」**且**「这一轮确实重建成功过会话」（返修 R8）：
 *   只剩读不到的会话时不再排下一轮，留给下一次搜索各试一批。
 * - 时钟与调度器可注入（`now` / `schedule`），测试可确定性地驱动预算。
 */
export async function synchronizeThreadConversationSearchIndex(options) {
  const agentId = cleanText(options?.agentId);
  if (!isSafeId(agentId)) throw new Error('agentId is invalid');
  const sessionDir = cleanText(options?.sessionDir);
  if (!sessionDir) throw new Error('agentId/session directory is invalid');
  if (typeof options.extractRows !== 'function') throw new TypeError('extractRows is required');
  const dbPath = threadConversationSearchDbPath(sessionDir);
  const resolved = {
    agentId,
    sessionDir,
    dbPath,
    sessions: Array.isArray(options.sessions) ? options.sessions : [],
    threadBySession: options.threadBySession instanceof Map ? options.threadBySession : new Map(),
    sessionIndexRevision: options.sessionIndexRevision ?? 0,
    threadListVersion: options.threadListVersion ?? null,
    getSessionFilePath: options.getSessionFilePath,
    readHandoff: options.readHandoff,
    extractRows: options.extractRows,
    budgetMs: Number.isFinite(options.budgetMs) ? options.budgetMs : DEFAULT_BUDGET_MS,
    budgetSessions: Number.isFinite(options.budgetSessions) ? options.budgetSessions : DEFAULT_BUDGET_SESSIONS,
    failureLog: unreadableLog,
    now: typeof options.now === 'function' ? options.now : Date.now,
    // 后台续建：一轮接一轮，不需要延迟。注入 `schedule` 时（测试）由它决定时序。
    schedule: typeof options.schedule === 'function' ? options.schedule : setImmediate,
  };
  latestSyncOptions.set(dbPath, resolved);
  const inFlight = inFlightSyncs.get(dbPath);
  if (inFlight) return inFlight;
  const task = synchronizePass(resolved)
    .then((result) => {
      // 只有「预算没轮到」才续建；读不到的会话要等下一次搜索重试（R3）。
      // 并且这一轮必须有会话真的建成功（R8）：只剩读不到的会话时，续建每轮都
      // 只做一次全表读加一批失败读取而没有任何进展，连排下去等于占满一个核。
      // 留给下一次搜索再试一批——每次搜索最多试一批，成本有上限。
      if (result.pendingSessions > 0 && result.rebuiltSessions > 0) scheduleContinuation(dbPath);
      return result;
    })
    .catch((error) => {
      // 本次同步失败：丢掉进行中记录，让下一次搜索重新尝试（而不是缓存一个
      // 永远失败的 Promise）。
      if (inFlightSyncs.get(dbPath) === task) inFlightSyncs.delete(dbPath);
      throw error;
    })
    .finally(() => { if (inFlightSyncs.get(dbPath) === task) inFlightSyncs.delete(dbPath); });
  inFlightSyncs.set(dbPath, task);
  return task;
}

// ── 查询 ─────────────────────────────────────────────────────────

function decodeKind(value) {
  if (value == null) return null;
  try { return JSON.parse(value); } catch { return value; }
}

/**
 * 候选筛选：逐词 `instr(text_lower, ?) > 0`，与纯函数的 `lower.includes(term)`
 * 同口径。`scopedSids` 非 null 时，先经现有 sid 索引取限定会话的消息行。
 *
 * 只取行标识与排序键，正文留到最后按 rowid 回表取：把 `text` 一起选出来会
 * 让几万条候选行的正文全部过一遍 JS 字符串（实测工具域宽泛词从约 0.3 秒涨到
 * 1 秒以上），而后面每线程只保留 12 行，绝大多数正文根本用不到。
 *
 * SQL 匹配失败时，保留同一会话范围，用 JS 匹配正文。
 */
function selectCandidateRowIds(store, table, terms, scopedSids) {
  if (!terms.length || scopedSids?.length === 0) return [];
  // 单个 JSON 参数不受会话数量对应的 SQLite 绑定参数上限影响。
  const scope = scopedSids === null ? '' : 'sid IN (SELECT value FROM json_each(?))';
  const scopeParams = scopedSids === null ? [] : [JSON.stringify(scopedSids)];
  const where = [scope, ...terms.map(() => 'instr(text_lower, ?) > 0')].filter(Boolean).join(' AND ');
  try {
    return store.db.prepare(`SELECT rowid, sid, mi FROM ${table} WHERE ${where} ORDER BY rowid`).all(...scopeParams, ...terms);
  } catch (error) {
    logger.warn(`candidate filter failed on ${table}: ${error?.message || error}; falling back to a JS scan`);
    const rows = store.db.prepare(`SELECT rowid, sid, mi, text FROM ${table}${scope ? ` WHERE ${scope}` : ''} ORDER BY rowid`).all(...scopeParams);
    return rows
      .filter((row) => {
        const lower = String(row.text ?? '').toLocaleLowerCase();
        return terms.every((term) => lower.includes(term));
      })
      .map(({ rowid, sid, mi }) => ({ rowid, sid, mi }));
  }
}

/** 按 rowid 回表取正文（只取通过线程截断的行，按批 IN 查询）。 */
function loadCandidateRowsById(store, table, rowids) {
  const out = new Map();
  if (!rowids.length) return out;
  const placeholders = (count) => new Array(count).fill('?').join(', ');
  for (let offset = 0; offset < rowids.length; offset += 500) {
    const chunk = rowids.slice(offset, offset + 500);
    const select = store.db.prepare(
      `SELECT rowid, sid, mi, role, kind, turn, ts, text FROM ${table} WHERE rowid IN (${placeholders(chunk.length)}) ORDER BY rowid`,
    );
    for (const row of select.all(...chunk)) out.set(row.rowid, row);
  }
  return out;
}

/**
 * 按搜索域收集候选行并组装轻量记录，交给纯函数判定结果。
 *
 * - `agents`：`[{ agentId, sessionDir }]`，按该顺序进入 records（与旧实现
 *   `indexed.flatMap(item => item.records)` 的顺序一致）。
 * - `terms`：路由用 `queryTerms` 得到的词（已按纯函数同一算法转小写）。
 * - `isRecordSelected`：纯函数记录级过滤的等价谓词，由路由注入。被过滤的
 *   会话的行不占线程命中配额——否则每线程 12 行截断会与纯函数不一致。
 * - 每个 id 合法的会话都有一条轻量记录（读取失败、尚未建完的会话没有
 *   消息行，只贡献线程分组元数据）。
 */
export function collectThreadConversationSearchRecords(options) {
  try {
    return collectRecordsWithStores(options);
  } catch (error) {
    // 返修 R2：查询阶段才发现库损坏（同步已成功但页在后续读时坏）时，重建空库后
    // 再查一次——此时库里还没有任何会话，结果为空但形状正确，下一次同步会重建内容。
    if (!isCorruptDatabaseError(error)) throw error;
    const sessionDirs = new Set((options.agents || []).map((agent) => threadConversationSearchDbPath(agent.sessionDir)));
    logger.warn(`search index database corrupt during query (${[...sessionDirs].join(', ')}): ${error?.message || error}; recreating`);
    // 重建是异步的；查询路径是同步的，这里同步删掉损坏文件（rename 兜底）并重开。
    for (const dbPath of sessionDirs) discardCorruptedStoreSync(dbPath);
    return collectRecordsWithStores(options);
  }
}

function collectRecordsWithStores({
  agents, terms, domain, isRecordSelected, maxMatchesPerThread = 12,
}) {
  const table = msgsTablesFor(domain).msgsTable;
  const records = [];
  const counts = new Map();
  for (const agent of agents || []) {
    const store = openStore(threadConversationSearchDbPath(agent.sessionDir));
    const positionBySid = new Map();
    const recordBySid = new Map();
    const selected = typeof isRecordSelected === 'function' ? new Set() : null;
    for (const row of store.stmts.selectSessions.all()) {
      positionBySid.set(row.sid, Number(row.position) || 0);
      const record = {
        agentId: row.agent_id || agent.agentId,
        sessionId: row.sid,
        threadId: row.thread_id || null,
        threadTitle: row.thread_title || '',
        title: row.title || '',
        updatedAt: row.updated_at || '',
        archived: row.archived === 1,
        messages: [],
      };
      recordBySid.set(row.sid, record);
      // 复用路由谓词，不在 SQL 重写日期等规则。所有会话仍保留元数据：
      // 在范围内但没有正文命中的会话，也可能贡献所在分组的标题和更新时间。
      records.push(record);
      if (selected && isRecordSelected(record) === true) selected.add(row.sid);
    }
    // 宽范围顺序扫描更合适；会话数是廉价的选择性估计，至少减半才走索引。
    const scopedSids = selected && selected.size * 2 <= recordBySid.size ? [...selected] : null;
    const rows = selectCandidateRowIds(store, table, terms, scopedSids);
    // 与纯函数的遍历顺序一致：会话 position → 消息索引 → 行号。
    rows.sort((a, b) => (positionBySid.get(a.sid) || 0) - (positionBySid.get(b.sid) || 0)
      || a.mi - b.mi
      || a.rowid - b.rowid);
    const kept = [];
    const keptRecord = new Map();
    for (const row of rows) {
      const record = recordBySid.get(row.sid);
      if (!record || (selected && !selected.has(row.sid))) continue;
      const threadKey = cleanText(record.threadId) || `session:${record.agentId}/${record.sessionId}`;
      const count = counts.get(threadKey) || 0;
      if (count >= maxMatchesPerThread) continue; // 每线程最多 12 条命中
      counts.set(threadKey, count + 1);
      kept.push(row.rowid);
      keptRecord.set(row.rowid, record);
    }
    // 正文只回表取留下的行；线程截断之后才读，候选筛选阶段不碰大字段。
    const detail = loadCandidateRowsById(store, table, kept);
    for (const rowid of kept) {
      const row = detail.get(rowid);
      const record = keptRecord.get(rowid);
      if (!row || !record) continue;
      record.messages.push({
        role: row.role,
        kind: decodeKind(row.kind),
        text: row.text,
        turn: row.turn ?? null,
        messageIndex: row.mi,
        timestamp: row.ts ?? null,
      });
    }
  }
  return { records };
}
