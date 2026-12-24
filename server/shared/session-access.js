import path from 'path';
import { readFileSync, existsSync, renameSync, readdirSync } from 'fs';
import { promises as fs } from 'fs';
import { DatabaseSync } from 'node:sqlite';
import {
  PREBUILT_SESSIONS_ROOT,
  PREBUILT_WORKSPACES_ROOT,
  PROJECT_DOCSET_SUBPATH,
} from './constants.js';
import {
  sanitizeSessionFragment,
  cleanSessionText,
} from './string-helpers.js';
import { isSessionBundleAgent } from './session-storage.js';
import { ensureDir } from './fs-helpers.js';
import { readSessionSnapshotFile } from './session-file-reader.js';

// ── Path helpers ──────────────────────────────────────────────────

// 会话存储位置按 sessionBundle 声明解析（ADR-0016 修订；与 isWorkspaceSessionAgent
// 的 state/forms 面判定分离，memo 声明后存储归位但不获得 forms/project 行为）。
export function getPrebuiltAgentSessionDir(agentId) {
  if (isSessionBundleAgent(agentId)) {
    return path.join(PREBUILT_WORKSPACES_ROOT, sanitizeSessionFragment(agentId), 'sessions');
  }
  return path.join(PREBUILT_SESSIONS_ROOT, sanitizeSessionFragment(agentId));
}

export function getPrebuiltSessionFilePath(agentId, sessionId) {
  return path.join(getPrebuiltAgentSessionDir(agentId), `${sanitizeSessionFragment(sessionId)}.json`);
}

export function getPrebuiltSessionIndexPath(agentId) {
  return path.join(getPrebuiltAgentSessionDir(agentId), 'index.json');
}

export function getPrebuiltWorkspaceDir(agentId) {
  return path.join(PREBUILT_WORKSPACES_ROOT, sanitizeSessionFragment(agentId));
}

export function getPrebuiltWorkspaceStatePath(agentId) {
  return path.join(getPrebuiltWorkspaceDir(agentId), 'state.json');
}

export function getPrebuiltWorkspaceArtifactsDir(agentId) {
  return path.join(getPrebuiltWorkspaceDir(agentId), 'artifacts');
}

export function getProjectDocsetDir(projectDir) {
  return path.join(path.resolve(String(projectDir || '').trim()), PROJECT_DOCSET_SUBPATH);
}

export function getProjectDocsetProjectPath(projectDir) {
  return path.join(getProjectDocsetDir(projectDir), 'project.json');
}

export function getProjectDocsetFormsDir(projectDir) {
  return path.join(getProjectDocsetDir(projectDir), 'forms');
}

export function getProjectDocsetMaterialsDir(projectDir) {
  return path.join(getProjectDocsetDir(projectDir), 'materials');
}

export function getProjectDocsetConversationsDir(projectDir) {
  return path.join(getProjectDocsetDir(projectDir), 'conversations');
}

export function getWorkspaceArtifactPath(agentId, artifactId) {
  return path.join(getPrebuiltWorkspaceArtifactsDir(agentId), `${sanitizeSessionFragment(artifactId)}.json`);
}

// ── Session index read/write ──────────────────────────────────────

// 提交订阅（索引变更的推送信号）。本文件是索引的唯一提交点，但不认识任何
// 传输层：消费者（server.js 装配 SSE 发布入口）注册监听器，依赖由此反转，
// 本模块不 import server/routes/ 下任何模块。监听器契约：COMMIT 成功后同步
// 调用，参数 { agentId, revision }；抛错只记日志，绝不影响提交。
const _commitListeners = new Set();

/**
 * 订阅会话索引提交事件，返回取消订阅函数。
 * @param {(commit: { agentId: string, revision: number }) => void} listener
 * @returns {() => void}
 */
export function onSessionIndexCommitted(listener) {
  if (typeof listener !== 'function') return () => {};
  _commitListeners.add(listener);
  return () => { _commitListeners.delete(listener); };
}

// 提交后通知：逐监听器隔离错误（一个监听器坏掉不能影响别的，更不能回滚提交）。
function notifySessionIndexCommitted(agentId, revision) {
  for (const listener of _commitListeners) {
    try {
      listener({ agentId, revision });
    } catch (err) {
      console.warn('[session-access] session index commit listener failed:', err?.message || err);
    }
  }
}

// ── Session index storage（SQLite，ADR-0036）────────────────────────
//
// 会话索引的持久层是每工作空间一个 index.db（node:sqlite，Node 24 内置，
// 开发与桌面运行时同钉 24.19.0）。历史形态 index.json 在首次访问前由
// 启动自迁移（migrateAllPrebuiltSessionIndexes）或访问兜底（ensureSessionDb）
// 收敛为 db + index.migrated.json 留档，不保留 JSON 读写双链路。
//
// 读写契约与 JSON 时代完全一致（返回形状、revision 单调、sinceRevision
// 条件刷新、readSessionIndex 返回可突变副本），消费方零改动。归一化时机
// 从读侧移到写侧：库里存的 record 就是归一化形态，读路径直接返回存储形态。

// agentId → DatabaseSync 长开连接。DatabaseSync 为同步 API，同一连接上
// 语句天然串行；连接不跨进程（外部读者用只读连接，见 mirror-runtime）。
const _dbConnections = new Map();

// readSessionIndexShared 的进程内读缓存，键 = (meta.revision, PRAGMA data_version)。
// revision 覆盖本进程与外部写者经 API 的变更；data_version 兜底探测绕过 API
// 直连 db 改写 sessions 而不动 meta 的外部写。命中返回同一稳定对象（共享只读
// 契约，findPrebuiltSessionRecordShared 等下游 WeakMap 身份键依赖此语义）。
//
// 身份稳定性跨 revision 也成立：updateSessionIndex 增量提交后直接改写本缓存，
// 未变的行沿用上一版的共享行对象，只有真正变更的行是新对象。下游按行身份做
// 缓存的场景因此不会因为一次无关写入而整体失效。
const _indexReadCache = new Map();
// PRAGMA data_version is relative to a connection and ignores its own writes.
// Rotate this generation on reconnect and on explicit full replacement, which
// can keep the same revision unlike normal incremental commits.
const _indexVersionGeneration = new WeakMap();
let nextIndexVersionGeneration = 0;

// Only IDs changed by sanitizeSessionFragment need compatibility matching.
// Keep them in a small partial index so canonical lookups never scan the workspace.
const NONCANONICAL_SESSION_ID_SQL = `(
  id = '' OR id GLOB '*[^a-zA-Z0-9_-]*' OR id GLOB '*--*' OR id GLOB '-*' OR id GLOB '*-'
)`;

// db → 预编译语句。高频读路径（侧栏轮询每秒多次）避免逐次 prepare。
const _stmtCache = new WeakMap();
const _runtimeSessionLookupStatements = new WeakMap();

function getSessionStatements(db) {
  let stmts = _stmtCache.get(db);
  if (!stmts) {
    stmts = {
      getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
      listRecords: db.prepare('SELECT record FROM sessions ORDER BY position'),
      getRecordById: db.prepare('SELECT record FROM sessions WHERE id = ?'),
      clearSessions: db.prepare('DELETE FROM sessions'),
      insertSession: db.prepare(`INSERT INTO sessions (
        id, position, record, updated_at, archived, project_id,
        open_directory, session_type, workspace_agent_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      updateSessionRecord: db.prepare(`UPDATE sessions SET
        record = ?, updated_at = ?, archived = ?, project_id = ?,
        open_directory = ?, session_type = ?, workspace_agent_id = ?, created_at = ?
      WHERE id = ?`),
      dataVersion: db.prepare('PRAGMA data_version'),
    };
    _stmtCache.set(db, stmts);
  }
  return stmts;
}

function getSessionDbPath(agentId) {
  return path.join(getPrebuiltAgentSessionDir(agentId), 'index.db');
}

function openSessionDb(dbPath) {
  // 容器形态防护（ADR-0037 容器修订）：WAL 锁跨不过容器边界，容器内直连
  // index.db 会与宿主连接互撞（SQLITE_IOERR_LOCK）。容器 runtime 的索引
  // 读写统一走平台 HTTP；该分支触发说明有代码绕过协议直连，立即显式失败。
  if (process.env.CLAW_SESSION_INDEX_REMOTE === '1') {
    const error = new Error(
      'Direct index.db access is disabled in container runtimes (CLAW_SESSION_INDEX_REMOTE=1); use the platform HTTP API instead',
    );
    error.code = 'session_index_remote_disabled';
    throw error;
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.function('session_contains', (value, query) => String(value || '').toLowerCase().includes(String(query || '')) ? 1 : 0);
  db.function('session_id_fragment', sanitizeSessionFragment);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      record TEXT NOT NULL,
      updated_at TEXT,
      archived INTEGER,
      project_id TEXT,
      open_directory TEXT,
      session_type TEXT,
      workspace_agent_id TEXT,
      created_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_order ON sessions(updated_at DESC, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_noncanonical_id ON sessions(position, id)
      WHERE ${NONCANONICAL_SESSION_ID_SQL};
  `);
  return db;
}

// 冗余列与 position 由同一事务从 record 提取，不构成第二事实源；position 承载
// 数组顺序（持久事实），读时 ORDER BY position 还原。
// `recordJson` 可由调用方预先序列化：增量提交既要把它写进 record 列，又要用它
// 还原提交后的缓存行（与库内存储形态逐字节相同），序列化一次即可。
function sessionRowValues(record, position, recordJson = JSON.stringify(record)) {
  return [
    String(record.id),
    position,
    recordJson,
    record.updatedAt ?? null,
    record.archived === true ? 1 : 0,
    record.projectId ?? null,
    record.openDirectory ?? null,
    record.sessionType ?? null,
    record.workspaceAgentId ?? null,
    record.createdAt ?? null,
  ];
}

// JSON → db 一次性迁移（幂等）。事务内导入后 COMMIT，再把 index.json 改名留档：
// COMMIT 前崩溃 db 无数据、JSON 原样，重试重新导入；COMMIT 后改名前崩溃，重试
// 检测到 meta 已有 revision 即跳过导入、直接完成改名。JSON 损坏时不迁移不抛错，
// 保持 JSON 原状（与 JSON 时代"索引损坏返回空索引"的容错语义一致）。
function migrateJsonIndexIntoDb(agentId, db, jsonPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
  } catch {
    return false;
  }
  const normalized = normalizeSessionIndexData(parsed);
  const stmts = getSessionStatements(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const hasRevision = stmts.getMeta.get('revision');
    if (!hasRevision) {
      stmts.clearSessions.run();
      normalized.sessions.forEach((record, i) => stmts.insertSession.run(...sessionRowValues(record, i)));
      stmts.setMeta.run('revision', String(normalized.revision));
      stmts.setMeta.run('activeSessionId', normalized.activeSessionId ?? '');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  renameSync(jsonPath, `${jsonPath.slice(0, -'index.json'.length)}index.migrated.json`);
  return true;
}

// 确保工作空间索引的 db 连接可用；返回 null 表示"无 db 且无遗留 JSON"的空索引
// 语义（不建库——与 JSON 时代"无 index.json 不建文件"对齐，首次写时才建库）。
function ensureSessionDb(agentId) {
  let db = _dbConnections.get(agentId);
  if (db) return db;
  const dbPath = getSessionDbPath(agentId);
  const jsonPath = getPrebuiltSessionIndexPath(agentId);
  const dbExists = existsSync(dbPath);
  const jsonExists = existsSync(jsonPath);
  if (!dbExists && !jsonExists) return null;
  db = openSessionDb(dbPath);
  if (jsonExists) {
    migrateJsonIndexIntoDb(agentId, db, jsonPath);
  }
  _dbConnections.set(agentId, db);
  return db;
}

// 写路径用：无库时建库（目录由调用方 ensureDir）。
function ensureOrCreateSessionDb(agentId) {
  const db = ensureSessionDb(agentId);
  if (db) return db;
  const created = openSessionDb(getSessionDbPath(agentId));
  _dbConnections.set(agentId, created);
  return created;
}

// 关闭全部连接并清空读缓存。测试收尾（临时数据根 rmSync 前释放文件句柄）与
// 进程级重置用；server 正常运行无需调用（进程退出自动释放）。
export function closeAllSessionDbs() {
  for (const db of _dbConnections.values()) {
    try { db.close(); } catch { /* 已关闭 */ }
  }
  _dbConnections.clear();
  _indexReadCache.clear();
}

// ── 容器形态防护（ADR-0037 容器修订）───────────────────────────────────
//
// WAL 的共享内存锁跨不过 Docker Desktop 的 Windows 宿主 ↔ Linux VM 边界，
// 宿主与容器同时打开同一 index.db 会让容器侧报 SQLITE_IOERR_LOCK（实测
// 复现）。因此容器内禁止直连索引库：runtime 侧索引读写统一走平台 HTTP
// （run-prebuilt-agent 的 lookupSessionRecord / session_meta_sync），容器
// 后端以 CLAW_SESSION_INDEX_REMOTE=1 标注该形态。此防护让任何未来的直连
// 调用立即显式失败，而不是静默撞锁损坏容器运行态。

// 服务启动全量自迁移（ADR-0036 决策 5）：扫描两个数据根下所有遗留 index.json，
// 逐工作空间迁移；单工作空间失败按 ADR-0032 先例告警不阻断，保持 JSON 原状，
// 下次启动或首次访问时重试。
export function migrateAllPrebuiltSessionIndexes(warn = console.warn) {
  const migrated = [];
  // resolveAgentDir 返回该 agentId 的 sessions 目录；agentFilter 校验目录归属
  //（workspaces/<id>/sessions 只对集合内 agent 成立，防止把不在集合的目录
  // 错位迁移到 prebuilt-sessions/<id> 的寻址上）。
  const visit = (root, agentFilter, resolveAgentDir) => {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return; // 数据根不存在：全新安装
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !agentFilter(entry.name)) continue;
      const agentId = entry.name;
      const jsonPath = path.join(resolveAgentDir(agentId), 'index.json');
      if (!existsSync(jsonPath)) continue;
      try {
        const db = ensureSessionDb(agentId);
        if (!db) throw new Error('migration produced no db');
        // 损坏 JSON 无法迁移也无需重试（migrateJsonIndexIntoDb 内部容错为空索引
        // 语义）：文件保持原状但不计入 migrated，避免每次启动重复计入。
        if (existsSync(jsonPath)) continue;
        migrated.push(agentId);
      } catch (err) {
        warn(`[session-index] 迁移 ${agentId} 失败（保持 JSON 原状，下次重试）: ${err?.message || err}`);
      }
    }
  };
  // 非 bundle 型：sessions 根 = prebuilt-sessions/<agentId>/
  visit(
    PREBUILT_SESSIONS_ROOT,
    (agentId) => !isSessionBundleAgent(agentId),
    (agentId) => path.join(PREBUILT_SESSIONS_ROOT, agentId),
  );
  // bundle 型：sessions 根 = workspaces/<agentId>/sessions/
  visit(
    PREBUILT_WORKSPACES_ROOT,
    (agentId) => isSessionBundleAgent(agentId),
    (agentId) => path.join(PREBUILT_WORKSPACES_ROOT, agentId, 'sessions'),
  );
  return migrated;
}

function loadIndexFromDb(agentId, db) {
  const stmts = getSessionStatements(db);
  const revisionRow = stmts.getMeta.get('revision');
  const revision = Number(revisionRow?.value);
  const activeSessionId = stmts.getMeta.get('activeSessionId')?.value || null;
  const sessions = stmts.listRecords.all().map((row) => JSON.parse(row.record));
  return {
    revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
    activeSessionId,
    sessions,
  };
}

function readMetaRevision(db) {
  const value = Number(getSessionStatements(db).getMeta.get('revision')?.value);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function readDataVersion(db) {
  return getSessionStatements(db).dataVersion.get().data_version;
}

/** Version for derived read caches, without materializing any session records. */
export function readSessionIndexVersion(agentId) {
  const db = ensureSessionDb(agentId);
  if (!db) return 'empty';
  let generation = _indexVersionGeneration.get(db);
  if (generation === undefined) {
    generation = ++nextIndexVersionGeneration;
    _indexVersionGeneration.set(db, generation);
  }
  return `${generation}:${readMetaRevision(db)}:${readDataVersion(db)}`;
}

// 单条记录归一化：读侧（迁移导入）与写侧（updateSessionIndex / writeSessionIndex
// 提交前）共用。字段语义见各行内注释；归一化后形态即 db 存储形态。
function normalizeSessionRecord(session) {
  // 标题来源（ADR-0041）：只归一合法值，且不给旧记录补 key——索引写入是
  // "读（归一）→改→写回"的 round-trip，无条件补 titleState 会把全部历史
  // 记录批量标成某个状态，抹掉"来源未知"这一真实语义（同 projectId 约定）。
  const titleState = normalizeSessionTitleState(session.titleState);
  const record = {
    ...session,
    id: String(session.id),
    title: cleanSessionText(session.title),
    featureName: cleanSessionText(session.featureName),
    agentName: cleanSessionText(session.agentName),
    taskTitle: cleanSessionText(session.taskTitle),
    taskType: cleanSessionText(session.taskType),
    goal: cleanSessionText(session.goal),
    constraints: cleanSessionText(session.constraints),
    expectedOutput: cleanSessionText(session.expectedOutput),
    targetFiles: cleanSessionText(session.targetFiles),
    referenceMaterials: cleanSessionText(session.referenceMaterials),
    openDirectory: cleanSessionText(session.openDirectory),
    // PH 项目会话归属（ticket 042）：只归一非空值，不给无此字段的历史记录补
    // key——updateSessionIndex 是"读（归一形态）→ 改 → 写回"的 round-trip，
    // 无条件归一会让任何一次索引写入（meta_sync/标题/激活）给全部旧记录批量
    // 落上 projectId:''，违反"无历史批量补字段"验收。
    // 目录会话旧记录保持字段缺席，消费方经 getSessionProjectId 读作 ''。
    ...(cleanSessionText(session.projectId) ? { projectId: cleanSessionText(session.projectId) } : {}),
    sessionType: cleanSessionText(session.sessionType) || 'main',
    workspaceAgentId: session.workspaceAgentId === undefined ? 'main' : session.workspaceAgentId,
    archived: session.archived === true,
    todo: session.todo === true,
    metadata: normalizeSessionMetadata(session.metadata),
  };
  // 非法值（含旧版残留）一律丢弃，合法的才落盘。
  delete record.titleState;
  if (titleState) record.titleState = titleState;
  return record;
}

// 全量索引形态归一化：legacy 记录过滤 + revision / activeSessionId 校验。
// 仅用于迁移导入与整份写入（writeSessionIndex）；updateSessionIndex 的增量
// 提交只对变更行调 normalizeSessionRecord。
function normalizeSessionIndexData(data) {
  const sessions = Array.isArray(data.sessions)
    ? data.sessions
      .filter((session) => session && session.id && session.id !== 'legacy')
      .map((session) => normalizeSessionRecord(session))
    : [];
  return {
    revision: Number.isSafeInteger(Number(data.revision)) && Number(data.revision) >= 0
      ? Number(data.revision)
      : 0,
    activeSessionId: sessions.some((session) => session.id === data.activeSessionId) ? data.activeSessionId : null,
    sessions,
  };
}

export async function readSessionIndex(agentId) {
  return structuredClone(await readSessionIndexShared(agentId));
}

/**
 * readSessionIndex 的共享只读变体：命中读缓存时直接返回缓存对象，不做
 * structuredClone。面向高频批量只读路径（如线程列表逐线程解析 head 会话
 * 字段）——逐调用 clone 整份索引的同步成本随线程数线性放大，会持续占据
 * 事件循环。下游 findPrebuiltSessionRecordShared、投影缓存以对象身份为
 * WeakMap 键，依赖"同一 revision 下返回同一稳定对象"的语义。
 *
 * 契约：调用方只读返回值，不得修改（会污染缓存）；需要可变副本时用
 * readSessionIndex。无索引数据（无 db 且无遗留 JSON）时返回全新空索引对象。
 */
export async function readSessionIndexShared(agentId) {
  await ensureDir(getPrebuiltAgentSessionDir(agentId));
  const db = ensureSessionDb(agentId);
  if (!db) {
    return { revision: 0, activeSessionId: null, sessions: [] };
  }
  const cached = _indexReadCache.get(agentId);
  const revision = readMetaRevision(db);
  const dataVersion = readDataVersion(db);
  if (cached && cached.revision === revision && cached.dataVersion === dataVersion) {
    return cached.value;
  }
  const value = loadIndexFromDb(agentId, db);
  _indexReadCache.set(agentId, { revision: value.revision, dataVersion, value });
  return value;
}

// ── 会话列表 SQL 查询（ADR-0036 后续）───────────────────────────────
// 项目/目录/标题搜索过滤、线程 head/归档过滤、计数与分页在 SQLite 内完成。
// 线程状态仍以 thread store 为权威；只读快照装入连接级 TEMP 表，成员表
// 对象身份未变时跳过重装。同一只读事务保证计数与页面看到相同索引快照。
//
// 谓词全部 CASE 守卫：SQLite 不保证 OR 短路求值，空参数路径若仍逐行执行
// json_extract（每行解析整条 record JSON）会引入毫秒级退化——CASE 只求值
// 命中分支。目录归一化用内置 replace/lower/rtrim（C 实现），不经 JS 函数
// 边界；session_contains 保留 JS 实现换取与旧路径 toLowerCase 一致的
// Unicode 语义（只在搜索激活时逐行执行）。
const SESSION_PAGE_MAX_LIMIT = 500;
const _sessionListStatements = new WeakMap();

function normalizeSessionProjectDir(value) {
  let normalized = String(value || '').trim().replaceAll(String.fromCharCode(92), '/').toLowerCase();
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

// SQL 谓词片段（占位符顺序 = 绑定参数顺序）：
//   project: [projectId, projectId]
//   dir:     [projectDir]（裸式，目录过滤激活时）
//   tab:     [archived, archived]
//   query:   [query, query, query]
// 目录谓词不用 CASE 守卫而是语句二分：CASE 包装会让规划器无法识别
// 表达式等值约束，idx_sessions_dir_cover 不被采用退化成全表回表扫描。
const SQL_PROJECT_PRED = `(CASE WHEN ? = '' THEN 1 ELSE s.project_id = ? END) = 1`;
const SQL_DIR_PLAIN = `(
    COALESCE(s.project_id, '') = ''
    AND lower(rtrim(replace(s.open_directory, '\\', '/'), '/')) = ?
  )`;
const SQL_TAB_PRED = `(CASE WHEN ? = '' THEN 1 ELSE COALESCE(m.archived, s.archived) = ? END) = 1`;
const SQL_QUERY_PRED = `(CASE WHEN ? = '' THEN 1 ELSE (
    session_contains(json_extract(s.record, '$.title'), ?) = 1
    OR session_contains(s.open_directory, ?) = 1
  ) END) = 1`;
const SQL_HEAD_PRED = `(m.session_id IS NULL OR m.is_head = 1)`;
const SQL_EXCLUDE_PRED = `s.id NOT IN (SELECT value FROM json_each(?))`;

function getSessionListStatements(db) {
  let statements = _sessionListStatements.get(db);
  if (statements) return statements;
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS session_thread_membership (
      session_id TEXT PRIMARY KEY,
      is_head INTEGER NOT NULL,
      archived INTEGER NOT NULL
    );
  `);
  statements = {
    lastMembership: undefined,
    clearMembership: db.prepare('DELETE FROM temp.session_thread_membership'),
    insertMembership: db.prepare('INSERT INTO temp.session_thread_membership (session_id, is_head, archived) VALUES (?, ?, ?)'),
    // 单次扫描同时产出：归属集 main/archived 真实总数（不受 tab/query 影响，
    // 前端徽标）与 tab+query 过滤后的分页 total。目录激活/未激活两套变体。
    aggregateNoDir: db.prepare(`
      SELECT
        SUM(CASE WHEN COALESCE(m.archived, s.archived) = 0 THEN 1 ELSE 0 END) AS main_total,
        SUM(CASE WHEN COALESCE(m.archived, s.archived) = 1 THEN 1 ELSE 0 END) AS archived_total,
        SUM(CASE WHEN ${SQL_TAB_PRED} AND ${SQL_QUERY_PRED} THEN 1 ELSE 0 END) AS filtered_total
      FROM sessions s
      LEFT JOIN temp.session_thread_membership m ON m.session_id = s.id
      WHERE ${SQL_PROJECT_PRED} AND ${SQL_HEAD_PRED} AND ${SQL_EXCLUDE_PRED}
    `),
    aggregateDir: db.prepare(`
      SELECT
        SUM(CASE WHEN COALESCE(m.archived, s.archived) = 0 THEN 1 ELSE 0 END) AS main_total,
        SUM(CASE WHEN COALESCE(m.archived, s.archived) = 1 THEN 1 ELSE 0 END) AS archived_total,
        SUM(CASE WHEN ${SQL_TAB_PRED} AND ${SQL_QUERY_PRED} THEN 1 ELSE 0 END) AS filtered_total
      FROM sessions s
      LEFT JOIN temp.session_thread_membership m ON m.session_id = s.id
      WHERE ${SQL_PROJECT_PRED} AND ${SQL_DIR_PLAIN} AND ${SQL_HEAD_PRED} AND ${SQL_EXCLUDE_PRED}
    `),
    pageNoDir: db.prepare(`
      SELECT s.record, COALESCE(m.archived, s.archived) AS archived
      FROM sessions s
      LEFT JOIN temp.session_thread_membership m ON m.session_id = s.id
      WHERE ${SQL_PROJECT_PRED} AND ${SQL_QUERY_PRED}
        AND ${SQL_HEAD_PRED} AND ${SQL_TAB_PRED} AND ${SQL_EXCLUDE_PRED}
      ORDER BY s.updated_at COLLATE BINARY DESC, s.created_at COLLATE BINARY DESC, s.id COLLATE BINARY DESC
      LIMIT ? OFFSET ?
    `),
    pageDir: db.prepare(`
      SELECT s.record, COALESCE(m.archived, s.archived) AS archived
      FROM sessions s
      LEFT JOIN temp.session_thread_membership m ON m.session_id = s.id
      WHERE ${SQL_PROJECT_PRED} AND ${SQL_DIR_PLAIN} AND ${SQL_QUERY_PRED}
        AND ${SQL_HEAD_PRED} AND ${SQL_TAB_PRED} AND ${SQL_EXCLUDE_PRED}
      ORDER BY s.updated_at COLLATE BINARY DESC, s.created_at COLLATE BINARY DESC, s.id COLLATE BINARY DESC
      LIMIT ? OFFSET ?
    `),
    exact: db.prepare('SELECT record, archived FROM sessions WHERE id = ?'),
    indexMeta: db.prepare(`
      SELECT
        (SELECT value FROM meta WHERE key = 'revision') AS revision,
        (SELECT value FROM meta WHERE key = 'activeSessionId') AS active_session_id
    `),
    fallbackActive: db.prepare(`
      SELECT id FROM sessions
      ORDER BY updated_at COLLATE BINARY DESC, created_at COLLATE BINARY DESC, id COLLATE BINARY DESC
      LIMIT 1
    `),
    // 目录/项目最近活动聚合（PH 排序信号）：口径 = 列表口径（head 或非成员、
    // 非归档），与 aggregateSessionActivity（JS 版）对表，目录键归一化与
    // SQL_DIR_PLAIN 同式。无参数、全表 GROUP BY，千行级毫秒内。
    activityByDir: db.prepare(`
      SELECT 'dir:' || lower(rtrim(replace(s.open_directory, '\\', '/'), '/')) AS dir_key,
             MAX(s.updated_at) AS last_activity
      FROM sessions s
      LEFT JOIN temp.session_thread_membership m ON m.session_id = s.id
      WHERE ${SQL_HEAD_PRED}
        AND COALESCE(m.archived, s.archived) = 0
        AND s.open_directory IS NOT NULL AND s.open_directory != ''
      GROUP BY dir_key
    `),
    activityByProject: db.prepare(`
      SELECT s.project_id AS project_id,
             MAX(s.updated_at) AS last_activity
      FROM sessions s
      LEFT JOIN temp.session_thread_membership m ON m.session_id = s.id
      WHERE ${SQL_HEAD_PRED}
        AND COALESCE(m.archived, s.archived) = 0
        AND s.project_id IS NOT NULL AND s.project_id != ''
      GROUP BY s.project_id
    `),
  };
  _sessionListStatements.set(db, statements);
  return statements;
}

// 成员表同步（调用方必须已在事务内）。readThreadMembership 在文件版本不变
// 时返回同一 Map 实例；本函数体无 await（同步驱动 SQLite），身份比较不存在
// 交错窗口。querySessionIndexPage 与 countSessionIndexPage 共用。
function syncThreadMembership(statements, membership) {
  if (statements.lastMembership === membership) return;
  statements.clearMembership.run();
  if (membership) {
    for (const [sessionId, entry] of membership) {
      statements.insertMembership.run(
        String(sessionId),
        entry?.isHead === true ? 1 : 0,
        entry?.archived === true ? 1 : 0,
      );
    }
  }
  statements.lastMembership = membership;
}

function sessionListPredParams(options = {}) {
  const projectId = cleanSessionText(options.projectId);
  const projectDir = projectId ? '' : normalizeSessionProjectDir(options.projectDir);
  const query = String(options.query || '').trim().toLowerCase();
  const archived = options.archived === 'main' ? 0 : options.archived === 'archived' ? 1 : '';
  const excluded = JSON.stringify((options.excludeSessionIds || []).map(cleanSessionText).filter(Boolean));
  return {
    projectId,
    projectDir,
    // 绑定顺序 = 语句文本中的占位符顺序：aggregate 的 SUM CASE 谓词
    // （SELECT 内）先于 WHERE 谓词出现；page 全部在 WHERE。
    // projectDir 非空时选用带目录谓词的语句变体（projectDir 单占位符，
    // DIR_PLAIN 无 CASE 守卫以保索引可用）。
    aggregateNoDir: [archived, archived, query, query, query, projectId, projectId, excluded],
    aggregateDir: [archived, archived, query, query, query, projectId, projectId, projectDir, excluded],
    pageNoDir: [projectId, projectId, query, query, query, archived, archived, excluded],
    pageDir: [projectId, projectId, projectDir, query, query, query, archived, archived, excluded],
  };
}


/**
 * SQL-backed PH list query. Exact-session lookup preserves the existing bypass
 * of ownership/archive/thread filtering. Normal listing filters before page
 * selection, so historical thread members do not consume offsets or totals.
 */
export async function querySessionIndexPage(agentId, options = {}) {
  const db = ensureSessionDb(agentId);
  if (!db) return { slice: [], total: 0, mainTotal: 0, archivedTotal: 0, offset: 0, latestSessionId: null };
  const offset = Number.isFinite(Number(options.offset)) && Number(options.offset) > 0
    ? Math.floor(Number(options.offset)) : 0;
  const rawLimit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
    ? Math.floor(Number(options.limit)) : 0;
  const limit = rawLimit > 0 ? Math.min(rawLimit, SESSION_PAGE_MAX_LIMIT) : -1;
  const statements = getSessionListStatements(db);

  // 精确单查不走成员/分页谓词（绕过归属与线程分桶是既有契约），
  // 也无需事务与成员表同步。
  if (options.sessionId) {
    const row = statements.exact.get(String(options.sessionId));
    const matched = row ? [{ record: JSON.parse(row.record), archived: Number(row.archived) === 1 }] : [];
    // 精确查询也遵守 offset/limit 切片（正常调用方 offset=0 时不产生可见差异）。
    const slice = limit > 0 ? matched.slice(offset, offset + limit) : matched.slice(offset);
    return {
      slice,
      total: matched.length,
      mainTotal: 0,
      archivedTotal: 0,
      offset,
      activeSessionId: null,
      fallbackActiveSessionId: null,
      revision: 0,
    };
  }

  const membership = options.threadMembership instanceof Map ? options.threadMembership : null;
  const params = sessionListPredParams(options);

  db.exec('BEGIN');
  try {
    syncThreadMembership(statements, membership);
    const meta = statements.indexMeta.get();
    const withDir = params.projectDir !== '';
    const counts = (withDir ? statements.aggregateDir : statements.aggregateNoDir)
      .get(...(withDir ? params.aggregateDir : params.aggregateNoDir));
    const rows = (withDir ? statements.pageDir : statements.pageNoDir)
      .all(...(withDir ? params.pageDir : params.pageNoDir), limit, offset);
    const slice = rows.map((row) => ({
      record: JSON.parse(row.record),
      archived: Number(row.archived) === 1,
    }));
    // 活动聚合同一事务执行：成员表刚同步，与切片/计数看到同一索引快照。
    const phActivity = readSessionActivityFromRows(
      statements.activityByDir.all(),
      statements.activityByProject.all(),
    );
    db.exec('COMMIT');
    return {
      slice,
      total: Number(counts?.filtered_total) || 0,
      mainTotal: Number(counts?.main_total) || 0,
      archivedTotal: Number(counts?.archived_total) || 0,
      offset,
      activeSessionId: meta?.active_session_id || null,
      // fallback 仅在 meta 缺席时才有意义（常态 activeSessionId 恒有值），
      // 条件执行避免每次请求的全表排序。
      fallbackActiveSessionId: meta?.active_session_id ? null : (statements.fallbackActive.get()?.id || null),
      revision: Number(meta?.revision) || 0,
      phActivity,
    };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    throw error;
  }
}

/**
 * 会话列表计数（main / archived 桶）——分页 / 过滤 / 计数的唯一实现（ADR-0062
 * 决策 3：JS 副本 `sliceSessionsForWire` 已删除）。
 *
 * 与 querySessionIndexPage 同口径、同 SQL 谓词：只统计线程 head（或无线程会话），
 * 历史代成员不计入；head 按线程归档状态分桶，会话级 archived 仅对无线程会话生效。
 * 用于「不切片但要计数」的消费方（connected-agents 快照的 wireTrim 路径）。
 * offset/limit/archived tab/query 不参与——返回归属集合内的真实总数（前端徽标）。
 */
export async function countSessionIndexPage(agentId, options = {}) {
  const db = ensureSessionDb(agentId);
  if (!db) return { mainTotal: 0, archivedTotal: 0 };
  const statements = getSessionListStatements(db);
  const membership = options.threadMembership instanceof Map ? options.threadMembership : null;
  const params = sessionListPredParams({ projectId: options.projectId, projectDir: options.projectDir });
  db.exec('BEGIN');
  try {
    syncThreadMembership(statements, membership);
    const withDir = params.projectDir !== '';
    const counts = (withDir ? statements.aggregateDir : statements.aggregateNoDir)
      .get(...(withDir ? params.aggregateDir : params.aggregateNoDir));
    db.exec('COMMIT');
    return {
      mainTotal: Number(counts?.main_total) || 0,
      archivedTotal: Number(counts?.archived_total) || 0,
    };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    throw error;
  }
}

// ── 会话活动聚合（PH 排序信号）──────────────────────────────────────
// 口径：head 或非成员、非归档（会话级与线程级任一归档即排除）的会话按
// 归一化目录 / projectId 聚合最大 updatedAt。SQL 版（activityByDir/
// activityByProject）与 JS 版服务不同数据面（分页 DB 事务 vs 内存全量
// 投影），同输入必须同输出——session-list-sql-pushdown 对表锁定。
// ISO 时间戳同格式下字典序 = 时间序，与 SQL MAX(TEXT) 同序。

function normalizeActivityDirKey(dir) {
  return 'dir:' + String(dir || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function readSessionActivityFromRows(dirRows, projectRows) {
  const directories = {};
  for (const row of dirRows) {
    if (row?.dir_key && row?.last_activity) directories[row.dir_key] = String(row.last_activity);
  }
  const projects = {};
  for (const row of projectRows) {
    if (row?.project_id && row?.last_activity) projects[row.project_id] = String(row.last_activity);
  }
  return { directories, projects };
}

export function aggregateSessionActivity(sessions, membership = null) {
  const dirRows = [];
  const projectRows = [];
  const dirIndex = new Map();
  const projectIndex = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = cleanSessionText(session?.id);
    const member = membership instanceof Map && id ? membership.get(id) || null : null;
    if (member) {
      if (member.isHead !== true) continue;
      if (member.archived === true) continue;
    }
    if (session?.archived === true) continue;
    const at = cleanSessionText(session?.updatedAt);
    if (!at) continue;
    const dir = String(session?.openDirectory || '').trim();
    if (dir) {
      const key = normalizeActivityDirKey(dir);
      let row = dirIndex.get(key);
      if (!row) {
        row = { dir_key: key, last_activity: at };
        dirIndex.set(key, row);
        dirRows.push(row);
      } else if (at > row.last_activity) {
        row.last_activity = at;
      }
    }
    const pid = cleanSessionText(session?.projectId);
    if (pid) {
      let row = projectIndex.get(pid);
      if (!row) {
        row = { project_id: pid, last_activity: at };
        projectIndex.set(pid, row);
        projectRows.push(row);
      } else if (at > row.last_activity) {
        row.last_activity = at;
      }
    }
  }
  return readSessionActivityFromRows(dirRows, projectRows);
}

// ── 共享记录查找（存储层能力）──────────────────────────────────────
//
// requirePrebuiltSessionRecord 的共享只读变体：找不到返回 null（不抛 404），
// 且经 readSessionIndexShared 不 clone 索引。面向高频只读字段解析（ga 每轮
// 逐 runtime 解析 head 会话字段、线程列表逐线程解析 head——每次 clone 数 MB
// 索引 × 调用次数会打满事件循环）。
// 契约：返回的 record 只读，不得修改（缓存对象的一部分）。
// 归属存储层的原因：只依赖 readSessionIndexShared 与 cleanSessionText，且
// agent-discovery 需要不经 sessionApi 注入直接调用（sessionApi 是打破
// agent-discovery ↔ session-helpers 环的可变引用对象，注入空对象时方法
// 缺失——见 ph-project-frontend-projection 的隔离 discovery 契约）。
const _sessionRecordMaps = new WeakMap();

export async function findPrebuiltSessionRecordShared(agentId, sessionId) {
  const index = await readSessionIndexShared(agentId);
  // 同一份共享索引对象会被大量只读解析复用。为索引对象惰性建一次 Map，
  // 避免每次线性扫描；索引变更后 readSessionIndexShared 返回新对象，
  // 自然创建对应的新 Map（身份键失效语义）。
  let recordsById = _sessionRecordMaps.get(index);
  if (!recordsById) {
    recordsById = new Map(index.sessions.map((session) => [session.id, session]));
    _sessionRecordMaps.set(index, recordsById);
  }
  const wanted = cleanSessionText(sessionId);
  if (!wanted) return null;
  return recordsById.get(wanted) || null;
}

export async function resolvePrebuiltSessionType(agentId, sessionId) {
  const normalizedSessionId = cleanSessionText(sessionId);
  if (!normalizedSessionId) return '';

  try {
    const index = await readSessionIndex(agentId);
    const record = Array.isArray(index?.sessions)
      ? index.sessions.find((session) => cleanSessionText(session?.id) === normalizedSessionId)
      : null;
    const indexedType = cleanSessionText(record?.sessionType);
    if (indexedType) {
      return indexedType;
    }
  } catch {}

  try {
    const sessionPath = getPrebuiltSessionFilePath(agentId, normalizedSessionId);
    const sessionRecord = await readSessionSnapshotFile(sessionPath).catch(() => null);
    const fileType = cleanSessionText(sessionRecord?.sessionType);
    if (fileType) {
      return fileType;
    }
  } catch {}

  return '';
}

const _indexLocks = new Map();

// 原子写核心（仅剩 plain agent 显式路径变体使用，JSON 形态）：唯一临时名 +
// rename，EPERM/EXDEV 兜底。临时名带 pid+随机——同 agent 并发进程写同一索引时，
// 固定 .tmp 名会让两个进程互相吞掉对方的 tmp 文件。
async function writeIndexFileAt(indexPath, index) {
  await ensureDir(path.dirname(indexPath));
  const tmpPath = `${indexPath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(index, null, 2), 'utf8');
  try {
    await fs.rename(tmpPath, indexPath);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      await fs.unlink(indexPath).catch(e => console.warn(e));
      await fs.rename(tmpPath, indexPath);
    } else if (err.code === 'EXDEV') {
      await fs.copyFile(tmpPath, indexPath);
      await fs.unlink(tmpPath).catch(e => console.warn(e));
    } else {
      throw err;
    }
  }
}

/**
 * 全量替换写入：把传入索引整体归一化后写入 db（全量重建 sessions 行，revision
 * 采用传入值，不额外自增）。生产代码无调用方；测试 fixture 与工具场景用它构造
 * 任意索引状态。等价于 JSON 时代"裸写 index.json + 下次读取侧归一化"的组合：
 * 写入后 readSessionIndex 读到的就是归一化形态。
 */
export async function writeSessionIndex(agentId, index) {
  await ensureDir(getPrebuiltAgentSessionDir(agentId));
  const normalized = normalizeSessionIndexData(index ?? {});
  const db = ensureOrCreateSessionDb(agentId);
  const stmts = getSessionStatements(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    stmts.clearSessions.run();
    normalized.sessions.forEach((record, i) => stmts.insertSession.run(...sessionRowValues(record, i)));
    stmts.setMeta.run('revision', String(normalized.revision));
    stmts.setMeta.run('activeSessionId', normalized.activeSessionId ?? '');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  _indexReadCache.delete(agentId);
  _indexVersionGeneration.delete(db);
}

export function sessionIndexContentSignature(index = {}) {
  return JSON.stringify({
    activeSessionId: index?.activeSessionId || null,
    sessions: Array.isArray(index?.sessions) ? index.sessions : [],
  });
}

// ── 显式路径变体（plain agent 数据根等非 workspace 消费方）────────────
//
// plain agent 的会话索引在 AGENTS_DATA_ROOT/agents/<id>/sessions/index.json，
// 不在 getPrebuiltAgentSessionDir 的寻址范围内；此前 CLI 侧私搭了一份
// read-modify-write（无 revision、无锁），与 server 侧格式漂移。这里提供
// 显式路径变体复用同一套锁 + revision + 原子写语义。注意：进程内锁不跨
// 进程，跨进程互斥由 writeIndexFileAt 的唯一临时名 + rename 原子性兜底
// （后写者基于自己读到的快照合并，极端并发下仍可能后写覆盖——索引是
// 发现层，会话文件本体不受影响）。

async function readSessionIndexAt(indexPath) {
  try {
    const parsed = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        ...parsed,
        revision: Number.isSafeInteger(Number(parsed.revision)) && Number(parsed.revision) >= 0
          ? Number(parsed.revision)
          : 0,
        activeSessionId: parsed.activeSessionId || null,
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      };
    }
  } catch { /* 索引不存在或损坏：空索引语义（与 readSessionIndex 一致） */ }
  return { revision: 0, activeSessionId: null, sessions: [] };
}

/**
 * 显式路径的 session index upsert：与 updateSessionIndex 同语义
 * （per-key 进程内锁 + revision 自增 + 原子写），供 plain agent runner
 * 等非 workspace 数据根消费方使用，不再各自私搭读写。
 */
export async function upsertSessionIndexAt(indexPath, record, { lockKey = indexPath } = {}) {
  const prev = _indexLocks.get(lockKey) || Promise.resolve();
  let release;
  const next = new Promise(r => release = r);
  _indexLocks.set(lockKey, next);
  try {
    await prev;
    const index = await readSessionIndexAt(indexPath);
    const existing = index.sessions.findIndex(s => s?.id === record.id);
    if (existing >= 0) {
      // createdAt 登记后不可变：续接 / 终态 / 轮换登记都不得重置原始
      // 创建时间（record 携带 createdAt 仅对新建记录生效）。
      index.sessions[existing] = {
        ...index.sessions[existing],
        ...record,
        createdAt: index.sessions[existing].createdAt ?? record.createdAt,
      };
    } else {
      index.sessions.push(record);
    }
    index.activeSessionId = record.id;
    const mergedIndex = {
      ...index,
      revision: Math.max(0, Number(index.revision) || 0) + 1,
    };
    await writeIndexFileAt(indexPath, mergedIndex);
    return mergedIndex;
  } finally {
    release();
    if (_indexLocks.get(lockKey) === next) _indexLocks.delete(lockKey);
  }
}

// ── updateSessionIndex 的增量比较与提交 ────────────────────────────
//
// 成本口径：一次更新只花"与变更行数成正比"的时间。旧实现每次克隆整份索引、
// 把整份索引序列化两次做内容签名、必要时全表读回逐行比对，并在提交后删掉读
// 缓存迫使下一次读整份重载——对数千会话的索引，改一个字段就要几百毫秒。
//
// 现在的三个环节：
//   1. 快照：readSessionIndexShared（命中缓存时零拷贝），每行套一个冻结的浅
//      拷贝交给 mutator；
//   2. 变更判定：按对象身份——发出去的行没被换掉就是"没变"，只有新行对象才做
//      一次内容比对（与更新前该位置的存储形态比）；
//   3. 提交：id 序列不变时只 UPDATE 变更行，并直接改写读缓存，不整份重载。

// 索引快照 → mutator 私有视图。顶层字段来自共享快照（含 revision），sessions
// 是新数组，每行是冻结的浅拷贝：原地给行字段赋值会抛 TypeError（事务不发生、
// 异常上抛），要改一行就新建行对象。原地改数组（unshift / splice / push /
// sort）仍然安全，因为数组本身是私有的。嵌套对象（metadata / tokenUsage）与
// 读缓存共享，只能读——要改也一样新建对象。
//
// 返回的 rowSources 是"冻结拷贝 → 共享原行"的身份映射（仅本次更新有效）：
// 用它判断哪些行原样通过，也用它取回该行的存储形态。
function buildMutatorView(shared) {
  const rowSources = new Map();
  const sessions = shared.sessions.map((row) => {
    const copy = Object.freeze({ ...row });
    rowSources.set(copy, row);
    return copy;
  });
  return { view: { ...shared, sessions }, rowSources };
}

// 新行对象是否只是"内容相同的重建"：归一化后的存储形态与更新前该位置的行比。
// 共享行就是库内 record 字符串 JSON.parse 出来的，两者可直接比较。
// 只有新行对象会走到这里，常见情况（只改一行）也就一次比对。
function rowMatchesBase(row, baseRow) {
  if (!baseRow) return false;
  return JSON.stringify(normalizeSessionRecord(row)) === JSON.stringify(baseRow);
}

// 提交核心：id 序列不变时只写变更行；序列变了（新建 / 删除 / 重排，均为低频
// 操作）保持全量重建。两条路径都在同一 BEGIN IMMEDIATE 事务内，revision 与
// activeSessionId 写 meta。
//
// `baseSessions` 必须是 mutator 执行前的共享快照数组（不可变）——不能用 mutator
// 的视图数组：它会被原地 unshift / splice 改写，拿它做基准会把新会话当成"未变"。
//
// 提交后不删读缓存而直接更新它：未变的行沿用共享原行对象（身份稳定，下游按行
// 身份做的缓存不会因为一次无关写入整体失效），变更行用刚写入的存储形态。
// 若提交后读到的 data_version 与提交前不同，说明期间有别的连接写过库，缓存值
// 可能拼错版本——此时按旧做法删掉缓存项，交给下一次读整份装载。
function commitIndexToDb(agentId, newIndex, baseSessions, rowSources, dataVersionBefore) {
  const rawList = Array.isArray(newIndex?.sessions) ? newIndex.sessions : [];
  const sameIds = rawList.length === baseSessions.length
    && rawList.every((row, i) => row?.id === baseSessions[i]?.id);
  // activeSessionId 只认指向现存会话的值（与 writeSessionIndex 的归一化一致）。
  const activeSessionId = rawList.some((row) => row?.id === newIndex.activeSessionId)
    ? (newIndex.activeSessionId || null)
    : null;
  const revision = Math.max(0, Number(newIndex.revision) || 0);
  const db = ensureOrCreateSessionDb(agentId);
  const stmts = getSessionStatements(db);
  // 只有 id 序列不变才可能复用缓存行；全量重建路径一律删缓存项。
  let cachedSessions = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!sameIds) {
      stmts.clearSessions.run();
      rawList
        .filter((row) => row && row.id && row.id !== 'legacy')
        .map((row) => normalizeSessionRecord(row))
        .forEach((record, i) => stmts.insertSession.run(...sessionRowValues(record, i)));
    } else {
      cachedSessions = new Array(rawList.length);
      for (let i = 0; i < rawList.length; i++) {
        const row = rawList[i];
        if (rowSources.has(row)) {
          cachedSessions[i] = rowSources.get(row);
          continue;
        }
        if (rowMatchesBase(row, baseSessions[i])) {
          cachedSessions[i] = baseSessions[i];
          continue;
        }
        const record = normalizeSessionRecord(row);
        const recordJson = JSON.stringify(record);
        stmts.updateSessionRecord.run(...sessionRowValues(record, 0, recordJson).slice(2), String(record.id));
        cachedSessions[i] = JSON.parse(recordJson);
      }
    }
    stmts.setMeta.run('activeSessionId', activeSessionId ?? '');
    stmts.setMeta.run('revision', String(revision));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const dataVersionAfter = readDataVersion(db);
  if (!cachedSessions || dataVersionAfter !== dataVersionBefore) {
    _indexReadCache.delete(agentId);
  } else {
    _indexReadCache.set(agentId, {
      revision,
      dataVersion: dataVersionAfter,
      value: { revision, activeSessionId, sessions: cachedSessions },
    });
  }
  // COMMIT 之后才通知：监听器看到的是已落盘的事实，回滚路径不产生信号。
  // 置于读缓存维护之后：监听器若同步回读索引，不会读到提交前的缓存值。
  notifySessionIndexCommitted(agentId, revision);
}

/**
 * 会话索引事务更新：锁内"读快照 → fn(mutator) → 提交"。
 *
 * mutator 契约：接收索引的私有视图——顶层字段与共享快照一致，`sessions` 是
 * 新数组，每行是**冻结的浅拷贝**。因此：
 *   - 原地改数组（`unshift` / `splice` / `push` / `sort`）安全；
 *   - 改一行必须新建行对象（`{ ...record, changes }`），原地给已有行的字段
 *     赋值会抛 `TypeError`（事务不发生，异常原样上抛）；
 *   - 行的嵌套对象（`metadata` / `tokenUsage`）与读缓存共享，只能读——原地改
 *     `row.metadata.xxx` 会污染缓存且不会被持久化，要改也一样新建对象。
 *
 * 返回值的 `sessions` 里没变的行与共享快照是同一对象（一次更新前后身份不变），
 * 只有真正变更的行是新对象。调用方只读返回值，不得原地修改其中的行。
 *
 * "无变化不提交"：没有真的变更行、id 序列（顺序与集合）不变、`activeSessionId || null`
 * 不变时不提交，revision 不加一，返回对象的 revision 仍是旧值。mutator 抛错时
 * 事务不发生，异常原样上抛。
 *
 * `{ skipContentComparison: true }`：跳过"无变化不提交"的短路，总是提交，
 * revision 加一（用于明知有变更、不想付内容比对成本的调用方）。
 */
export async function updateSessionIndex(agentId, fn, { skipContentComparison = false } = {}) {
  const prev = _indexLocks.get(agentId) || Promise.resolve();
  let release;
  const next = new Promise(r => release = r);
  _indexLocks.set(agentId, next);
  await prev;
  try {
    await ensureDir(getPrebuiltAgentSessionDir(agentId));
    const db = ensureSessionDb(agentId);
    const shared = await readSessionIndexShared(agentId);
    const dataVersionBefore = db ? readDataVersion(db) : null;
    // 基准数组必须在 fn 之前取：mutator 可能原地改写视图数组。
    const baseSessions = shared.sessions;
    const { view, rowSources } = buildMutatorView(shared);
    const effective = (await fn(view)) || view;
    const rawList = Array.isArray(effective.sessions) ? effective.sessions : [];
    if (!skipContentComparison) {
      const idsUnchanged = rawList.length === baseSessions.length
        && rawList.every((row, i) => row?.id === baseSessions[i]?.id);
      const activeUnchanged = (effective.activeSessionId || null) === (shared.activeSessionId || null);
      if (idsUnchanged && activeUnchanged) {
        // 原样通过的行身份未变；只有新行对象需要一次内容比对。
        const hasRealChange = rawList.some((row, i) => !rowSources.has(row) && !rowMatchesBase(row, baseSessions[i]));
        if (!hasRealChange) return view;
      }
    }
    const newIndex = {
      ...effective,
      revision: Math.max(0, Number(shared.revision) || 0) + 1,
    };
    commitIndexToDb(agentId, newIndex, baseSessions, rowSources, dataVersionBefore);
    return newIndex;
  } finally {
    release();
    if (_indexLocks.get(agentId) === next) _indexLocks.delete(agentId);
  }
}

// ── 标题状态（ADR-0041）────────────────────────────────────────────
// 标题来源是结构化字段，不由标题文案推导。取值：
//   placeholder — 尚未起名，显示系统占位文案
//   auto        — 由生成能力或创建方（应用/CLI/调度）写入
//   user        — 用户手动改名
// 历史记录缺该字段时返回 null（来源未知），消费方按"已有标题但来源未知"
// 处理，不猜它是占位还是用户标题。
export const SESSION_TITLE_STATE = Object.freeze({
  PLACEHOLDER: 'placeholder',
  AUTO: 'auto',
  USER: 'user',
});

const PLACEHOLDER_TITLE_PATTERN = /^新对话(\d+)$/;

export function normalizeSessionTitleState(value) {
  const state = String(value ?? '').trim();
  return state === SESSION_TITLE_STATE.PLACEHOLDER
    || state === SESSION_TITLE_STATE.AUTO
    || state === SESSION_TITLE_STATE.USER
    ? state
    : null;
}

/**
 * 会话是否处于占位标题状态（唯一判据是结构化字段）。
 *
 * 缺 `titleState` 的历史记录一律返回 false（来源未知）：它们的标题可能是旧版
 * 系统写入的占位文案，也可能是用户改过的名字，靠文本无法区分，因此不参与
 * 自动生成、不参与占位编号分配。目录内编号可能从 1 重新开始；这是"不猜"
 * 的确定代价，好过误改用户的标题。
 */
export function isPlaceholderTitledSession(record) {
  return normalizeSessionTitleState(record?.titleState) === SESSION_TITLE_STATE.PLACEHOLDER;
}

/**
 * 标题是否已被用户接管（ADR-0041 决策 5）。
 *
 * 用户手动改名后，后台自动生成不得覆盖，除非用户显式要求重新生成。判定只看
 * 结构化状态，不看标题文本。
 */
export function isTitleUserOwned(record) {
  return normalizeSessionTitleState(record?.titleState) === SESSION_TITLE_STATE.USER;
}

export function buildSessionTitle(createdAtIso) {
  const date = new Date(createdAtIso);
  const parts = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ];
  const time = [
    String(date.getHours()).padStart(2, '0'),
    String(date.getMinutes()).padStart(2, '0'),
  ];
  return `对话 ${parts.join('-')} ${time.join(':')}`;
}

/**
 * "新对话N" 计数器。归属集合判定（ticket 042）：
 * - projectId 非空：项目集合 = 同 projectId 的会话（目录不参与，同路径的
 *   目录/其他项目会话不混入编号）；
 * - projectId 空：目录集合 = 无 projectId 且 openDirectory 匹配的会话
 *   （原目录语义，项目会话即使同路径也不占用目录编号）。
 *
 * 只统计占位标题的会话（ADR-0041）：用户标题与生成标题不占用编号，即便
 * 它们恰好是「新对话N」字样。
 */
export function computeNextSessionNumber(sessions, openDirectory, { projectId = '' } = {}) {
  const normalizedDir = String(openDirectory || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const normalizedProjectId = String(projectId || '').trim();
  let maxN = 0;
  for (const session of (sessions || [])) {
    const sessionProjectId = String(session?.projectId || '').trim();
    if (normalizedProjectId) {
      if (sessionProjectId !== normalizedProjectId) continue;
    } else {
      if (sessionProjectId) continue;
      const sessionDir = String(session?.openDirectory || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (normalizedDir && sessionDir !== normalizedDir) continue;
    }
    if (!isPlaceholderTitledSession(session)) continue;
    const m = cleanSessionText(session?.title).match(PLACEHOLDER_TITLE_PATTERN);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxN) maxN = n;
    }
  }
  return maxN + 1;
}

export function findMissingCheckpoints(branchMessages, branchCheckpoints) {
  const branchUserTurns = branchMessages
    .filter(m => m.role === 'user' && typeof m.turn === 'number')
    .map(m => m.turn);
  const branchCpIndices = branchCheckpoints.map(cp => cp.callIndex);
  return branchUserTurns.filter(t => !branchCpIndices.includes(t));
}

export function normalizeSessionMetadata(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }

  // studioFeatureIds（会话 ↔ feature 绑定，ADR-0022）：数组形态的例外字段。
  // 就地清洗（trim/去重）而非引 session-helpers-pure 的 cleanStudioFeatureIds，
  // 后者 import 本模块，反向引会成环。
  const studioFeatureIds = Array.isArray(raw.studioFeatureIds)
    ? [...new Set(raw.studioFeatureIds.map(id => cleanSessionText(id)).filter(Boolean))]
    : [];

  const metadata = {
    resumeMode: cleanSessionText(raw.resumeMode),
    sourceAgentId: cleanSessionText(raw.sourceAgentId),
    sourceSessionId: cleanSessionText(raw.sourceSessionId),
    handoffId: cleanSessionText(raw.handoffId),
    handoffPath: cleanSessionText(raw.handoffPath),
    handoffCreatedAt: cleanSessionText(raw.handoffCreatedAt),
    handoffMode: cleanSessionText(raw.handoffMode),
    handoffSummaryKind: cleanSessionText(raw.handoffSummaryKind),
    branchSourceSessionId: cleanSessionText(raw.branchSourceSessionId),
    branchCutMsgIndexEnd: Number.isInteger(raw.branchCutMsgIndexEnd) && raw.branchCutMsgIndexEnd >= 0
      ? raw.branchCutMsgIndexEnd
      : undefined,
    studioFeatureIds,
    // legacy 透传（ADR-0022）：存量索引的 studioProjectId 由启动迁移
    // （studio-feature-migration.js）换算为 studioFeatureIds 后删除；透传保证
    // 迁移能看到落盘的旧字段。新代码不再写入此字段，迁移完成后自然消亡。
    studioProjectId: cleanSessionText(raw.studioProjectId),
    runtimeMode: cleanSessionText(raw.runtimeMode),
  };

  return Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => (Array.isArray(value) ? value.length > 0 : value === 0 || Boolean(value))),
  );
}

// UI routes address the exact stored session ID (unlike runtime startup, which
// accepts aliases for legacy IDs). Do not materialize the workspace index.
export function readSessionRecordById(agentId, sessionId) {
  const db = ensureSessionDb(agentId);
  if (!db) return null;
  const row = getSessionStatements(db).getRecordById.get(sessionId);
  return row ? JSON.parse(row.record) : null;
}

// Local runtime and the container's host route both need a single record.
// Compare positions before reading record JSON to preserve the first match for
// legacy IDs that normalize to the same fragment as a canonical ID.
export function readRuntimeSessionRecord(agentId, sessionId) {
  const db = ensureSessionDb(agentId);
  if (!db) return null;
  let lookup = _runtimeSessionLookupStatements.get(db);
  if (!lookup) {
    lookup = db.prepare(`
      SELECT record FROM sessions WHERE id = (
        SELECT id FROM (
          SELECT id, position FROM sessions WHERE id = ?1
          UNION ALL
          SELECT id, position FROM sessions INDEXED BY idx_sessions_noncanonical_id
          WHERE ${NONCANONICAL_SESSION_ID_SQL} AND session_id_fragment(id) = ?1
        ) ORDER BY position LIMIT 1
      )
    `);
    _runtimeSessionLookupStatements.set(db, lookup);
  }
  const fragment = sanitizeSessionFragment(sessionId);
  const row = lookup.get({ '?1': fragment });
  return row ? JSON.parse(row.record) : null;
}

// 同步读：DatabaseSync 直查，返回与异步变体一致的归一化形态（库内存储即
// 归一形态）。无索引数据时返回空索引。调用方（im.js）零改动。
export function readSessionIndexSync(agentId) {
  const db = ensureSessionDb(agentId);
  if (!db) {
    return { revision: 0, activeSessionId: null, sessions: [] };
  }
  return loadIndexFromDb(agentId, db);
}
