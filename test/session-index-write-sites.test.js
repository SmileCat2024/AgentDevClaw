/**
 * ADR-0062 决策 5 门禁 2：对索引的写入只允许出现在清单内的写入点模块与对账模块。
 *
 * 盘点口径是**调用点**（不是导入）：PR 最常见的漂移是某个模块 `import`
 * updateSessionIndex 之后在多处顺手写索引，只查 import 会让新增调用点漏网。
 * 清单按「文件 → 允许的调用次数上限」登记，只减不增：新增一个改索引的地方，
 * 必须同时说明它写的是不是派生字段；若不是派生字段（归属、标题、归档状态一类
 * 由写入点自己维护的字段），加到这里并写明理由。
 *
 * 别名与旁路（ADR-0062 决策 3 的「写入点清单」契约）：
 *   - 经 deps 注入改名的写入口（`updateIndex` / `sessionIndexUpdate`）与起别名
 *     （`import { updateSessionIndex as persist }`）、解构重命名
 *     （`const { updateSessionIndex: w } = ...`）都是等价的写入调用点，必须在
 *     清单里登记，否则算漏网；
 *   - **直接拼 SQL 写 sessions / meta 表**是同一条旁路：业务代码可以完全不经
 *     `updateSessionIndex` 而改索引。扫描全部源码根，出现 `INSERT/UPDATE/DELETE
 *     FROM sessions|meta` 或 `new DatabaseSync(...)` 的非只读打开即失败（存储层
 *     实体与显式只读连接除外）。
 *
 * 派生字段只能来自两条合法通道（决策 3）：写入点同一步产出，或对账模块
 * `session-reconcile.js`。因此「写派生字段的调用点必须落在对账模块或带
 * `buildDerivedDisplayFields` / `META_VERSION` 的写入点」由门禁 3 的零文件访问
 * 与写入点自检用例覆盖，本门禁只钉住「谁能写」。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// 全部业务源码根：漏掉哪个根，哪个根里的写入点就是清单外的旁路
// （prebuilt-agents / local-features 由 agent 进程加载，同样能写索引）。
const SCAN_ROOTS = ['server', 'scripts', 'bin', 'prebuilt-agents', 'local-features', 'agents'];

// 索引写入口。`writeSessionIndex` / `upsertSessionIndexAt` 是存储层入口，
// 业务代码只应经 `updateSessionIndex`（事务 + revision 自增）写。
const WRITE_ENTRY = /\b(?:updateSessionIndex|writeSessionIndex|upsertSessionIndexAt|migrateAllPrebuiltSessionIndexes)\s*\(/;

// 索引写入口的原始符号名（用于别名收集）。
const WRITE_ENTRY_NAMES = ['updateSessionIndex', 'writeSessionIndex', 'upsertSessionIndexAt', 'migrateAllPrebuiltSessionIndexes'];

// 旁路写入：直接对索引库的 sessions / meta 表拼 SQL，或非只读打开 index.db。
const RAW_SQL_WRITE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+["'`[]?(?:sessions|meta)\b/i;

/**
 * 写入点清单：文件 → { max, why, aliases? }。
 *
 * max 是**调用点**上限（不含 import 行与注释），留一点余量会掩盖「顺手多写
 * 一处」，所以按当前实际数量精确登记；新增调用点必须改这里。
 *
 * aliases 登记经 deps 注入改名的写入口（工厂依赖注入：注入让写入点可测，但
 * 别名会让只认名字的扫描漏掉真实调用点）。别名同样算写入调用点，且必须在这里
 * 写明——新加一个别名等于新加一个写入点。
 */
export const WRITE_SITE_ALLOWLIST = new Map([
  ['server/routes/session-helpers.js', { max: 7, why: '创建 / 激活 / 删除 / 归档 / 待办 / 项目删除 / hasSummary' }],
  ['server/routes/session.js', { max: 3, why: '分支落盘派生字段、studio 绑定、session_meta_sync 派生字段推送' }],
  ['server/routes/session-token-refresh.js', { max: 1, why: '手动刷新文件用量后同步索引的 lastRequestUsage' }],
  ['server/routes/session-reconcile.js', { max: 1, why: '对账：回填 / 纠偏的唯一提交点（ADR-0062 决策 3）' }],
  ['server/routes/agent-startup.js', { max: 1, why: 'assembly 目录改写（归属字段）' }],
  ['server/routes/ph-projects.js', { max: 2, why: '会话归属转移（projectId / openDirectory），只写归属字段：移动对话一处；删除项目且保留对话时会话改回目录归属一处', aliases: ['updateIndex'] }],
  ['server/routes/studio-feature-migration.js', { max: 1, why: 'studioProjectId → studioFeatureIds 一次性迁移' }],
  ['server/shared/session-title-service.js', { max: 2, why: '标题写入（索引事务内二次判定来源）；另一处是注入实现的默认绑定别名', aliases: ['updateIndex'] }],
  ['server/thread-control/thread-delete-resources.js', { max: 1, why: '线程删除时释放会话（activeSessionId 回退）', aliases: ['sessionIndexUpdate'] }],
  ['scripts/run-plain-agent.js', { max: 1, why: 'plain agent 自持索引文件协议（不经 server）' }],
  ['server.js', { max: 1, why: '启动时一次性索引 schema 迁移（存量 JSON → SQLite）' }],
]);

// 存储层本体：写入口的实现所在，不参与「调用点」盘点；也是唯一允许拼
// sessions / meta 表 SQL 的模块。
const STORAGE_MODULE = 'server/shared/session-access.js';

// 独立索引库（不是会话索引 index.db）：会话搜索索引自成一库
// （thread-conversation-search.db），表名同为 meta / sessions 但与 ADR-0062
// 的会话索引无关。门禁对象是会话索引，因此按「模块 + 自己的库文件名」显式
// 豁免（与 manual-handoffs.sqlite 的先例一致）：模块必须引用该库文件名，
// 且一旦出现 index.db 仍按违规处理。
const SEPARATE_INDEX_DATABASES = new Map([
  ['server/shared/thread-conversation-search-store.js', 'thread-conversation-search.db'],
]);

function listSourceFiles() {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // 扫描根不存在（如 agents/ 仅有注册产物）
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        if (entry.name === 'dist' || entry.name === 'build') continue;
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        out.push(full);
      }
    }
  };
  for (const rel of SCAN_ROOTS) walk(path.join(PROJECT_ROOT, rel));
  return out;
}


/**
 * 源码里的写入口别名（起别名 / 解构重命名 / 函数引用绑定 / 依赖注入默认绑定）。
 *
 * `import { updateSessionIndex as updateIndex }`、
 * `const { updateSessionIndex: writeIdx } = sessionAccess`、
 * `const persist = sessionAccess.updateSessionIndex` 以及工厂依赖注入的
 * `sessionIndexUpdate = updateSessionIndex,` 都是等价写入点：只认原名的扫描会把
 * 它们算成 0 处，等于给了一条绕过清单的路。
 *
 * @param {string} source 模块源码
 * @returns {string[]}
 */
export function collectWriteAliases(source) {
  const aliases = new Set();
  const names = WRITE_ENTRY_NAMES.join('|');
  const patterns = [
    new RegExp(`\\b(?:${names})\\s+as\\s+([A-Za-z_$][\\w$]*)`, 'g'),
    new RegExp(`\\{[^{}]*\\b(?:${names})\\s*:\\s*([A-Za-z_$][\\w$]*)[^{}]*\\}`, 'g'),
    new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*[\\w$.]*\\b(?:${names})\\s*;`, 'g'),
    // 依赖注入默认绑定：`deps` 解构里写 `sessionIndexUpdate = updateSessionIndex`。
    new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*=\\s*[\\w$.]*\\b(?:${names})\\b(?!\\s*\\()`, 'g'),
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source))) aliases.add(match[1]);
  }
  // 反向绑定（`updateSessionIndex: updateIndex = updateSessionIndex`）里右侧原名
  // 会被上面的默认绑定规则收成「别名 = updateSessionIndex」本身，剔除。
  for (const name of WRITE_ENTRY_NAMES) aliases.delete(name);
  return [...aliases];
}

/**
 * 统计某模块源码里的索引写调用点。
 *
 * 只数调用形态：`import` 行的符号名、注释里的提及都不算。`aliases` 是经 deps
 * 注入改名的写入口与源码内起别名/解构重命名的写入口——调用形态与写入口等价。
 *
 * @param {string} source 模块源码
 * @param {string[]} [aliases] 该模块登记的写入口别名
 * @returns {{ line: number, text: string }[]}
 */
export function findIndexWriteCalls(source, aliases = []) {
  const allAliases = new Set([...aliases, ...collectWriteAliases(source)]);
  const entry = allAliases.size > 0
    ? new RegExp(`${WRITE_ENTRY.source}|\\b(?:${[...allAliases].join('|')})\\s*\\(`)
    : WRITE_ENTRY;
  const calls = [];
  source.split(/\r?\n/).forEach((line, idx) => {
    const text = line.trim();
    if (!text || text.startsWith('//') || text.startsWith('*') || text.startsWith('/*')) return;
    if (/^\s*(?:import|export)\b/.test(text) && /\bfrom\b/.test(text)) return;
    if (entry.test(text)) calls.push({ line: idx + 1, text });
  });
  return calls;
}

/**
 * 旁路写入调用点：直接拼 SQL 写 sessions / meta，或非只读打开索引库。
 *
 * @param {string} source 模块源码
 * @returns {{ rule: string, line: number, text: string }[]}
 */
export function findRawIndexWriteCalls(source) {
  const violations = [];
  const lines = source.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const text = line.trim();
    if (!text || text.startsWith('//') || text.startsWith('*') || text.startsWith('/*')) return;
    if (RAW_SQL_WRITE.test(text)) {
      violations.push({ rule: 'raw-sql-index-write', line: idx + 1, text });
    }
    // 路径未知时保守报错。只排除可直接确定文件名、且不是 index.db 的连接；
    // 写 sessions / meta 的 SQL 仍由上面的独立规则检查。
    const literalDatabase = /new\s+DatabaseSync\s*\(\s*(?:join\(\s*\w+\s*,\s*(['"])([\w-]+\.db)\1\s*\)|(['"])([\w-]+\.db)\3)\s*[,)]/i.exec(text);
    const otherDatabase = literalDatabase && (literalDatabase[2] || literalDatabase[4]).toLowerCase() !== 'index.db';
    if (/new\s+DatabaseSync\s*\(/.test(text) && !/readOnly\s*:\s*true/.test(text) && !otherDatabase) {
      violations.push({ rule: 'read-write-index-db-handle', line: idx + 1, text });
    }
  });
  return violations;
}

describe('ADR-0062 门禁 2：索引写入点清单', () => {
  it('写入调用点只出现在清单内的模块，且不超过登记上限', () => {
    const violations = [];
    for (const file of listSourceFiles()) {
      const rel = path.relative(PROJECT_ROOT, file).replaceAll('\\', '/');
      if (rel === STORAGE_MODULE) continue;
      const allowed = WRITE_SITE_ALLOWLIST.get(rel);
      const calls = findIndexWriteCalls(readFileSync(file, 'utf8'), allowed?.aliases || []);
      if (calls.length === 0) continue;
      if (!allowed) {
        violations.push(`${rel}: 清单外的索引写入点（${calls.length} 处）→ ${calls.map((c) => `L${c.line}`).join(', ')}`);
      } else if (calls.length > allowed.max) {
        violations.push(`${rel}: 索引写入点 ${calls.length} > 登记上限 ${allowed.max}（${allowed.why}）→ ${calls.map((c) => `L${c.line}`).join(', ')}`);
      }
    }
    assert.deepStrictEqual(violations, [], [
      '对索引的写入只允许出现在清单内的写入点模块与对账模块（ADR-0062 决策 5）。',
      '新增一处改索引的代码，必须同时说明它写的是不是派生字段；',
      '派生字段只能由写入点同一步产出，或由 session-reconcile 对账任务修复。',
    ].join('\n'));
  });

  it('旁路写入：清单外模块不得拼 SQL 写 sessions / meta，也不得读写打开索引库', () => {
    const violations = [];
    for (const file of listSourceFiles()) {
      const rel = path.relative(PROJECT_ROOT, file).replaceAll('\\', '/');
      if (rel === STORAGE_MODULE) continue;
      const source = readFileSync(file, 'utf8');
      const separateDb = SEPARATE_INDEX_DATABASES.get(rel);
      // 豁免只覆盖「该模块自己的独立库」：源码必须真的引用这个库文件名，
      // 且完全不得出现 index.db（提到会话索引就不再豁免）。
      const separatelyScoped = Boolean(separateDb)
        && source.includes(separateDb)
        && !source.includes('index.db');
      for (const v of findRawIndexWriteCalls(source)) {
        if (separatelyScoped && (v.rule === 'raw-sql-index-write' || v.rule === 'read-write-index-db-handle')) continue;
        // ADR-0064 journal is not a Session index. Exempt only this exact
        // handle with its fixed database basename (not SQL writes or this file generally).
        if (rel === 'server/thread-control/manual-handoff-operations.js'
            && v.rule === 'read-write-index-db-handle'
            && v.text === "const db = new DatabaseSync(path.join(directory, 'manual-handoffs.sqlite'));") continue;
        violations.push(`${rel} L${v.line}: [${v.rule}] ${v.text}`);
      }
    }
    assert.deepStrictEqual(violations, [], [
      '直接对 sessions / meta 表拼 SQL 是与 updateSessionIndex 等价的索引写入，',
      '非只读打开 index.db 同样绕过 revision / 锁语义。二者都必须在清单内或走存储层。',
    ].join('\n'));
  });

  it('清单防漂移：登记的文件都真实存在且仍有写入调用点', () => {
    const stale = [];
    for (const [rel, allowed] of WRITE_SITE_ALLOWLIST) {
      let source;
      try {
        source = readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
      } catch {
        stale.push(`${rel}: 文件不存在`);
        continue;
      }
      if (findIndexWriteCalls(source, allowed.aliases || []).length === 0) {
        stale.push(`${rel}: 已无索引写入点，应从清单移除`);
      }
    }
    assert.deepStrictEqual(stale, [], '写入点清单存在过期条目，应收敛（清单只减不增）');
  });

  it('别名形态：源码内声明的别名自动计入，无声明的外部别名必须靠清单登记', () => {
    // 加固点：旧版只认原名，源码内的起别名 / 解构重命名 / 依赖注入默认绑定
    // 一律算 0 处，等于给了一条绕过清单的路。现在这些声明形态会被自动收集。
    const declared = 'const { updateSessionIndex: write } = deps;\nawait write(agentId, fn);';
    assert.equal(findIndexWriteCalls(declared).length, 1, '源码内声明的别名必须计入（无需登记）');

    // 反向限制：源码里只出现一个陌生标识符的调用、看不到它绑定到写入口时，
    // 静态扫描无从判断（名字可以随便起）。这类跨模块传递的别名正是 `aliases`
    // 登记项存在的理由，因此这里显式钉住：登记后必须计入，且不重复计数。
    const external = 'const updated = await sessionIndexUpdate(agentId, fn);';
    assert.equal(findIndexWriteCalls(external).length, 0, '无声明的外部别名无法静态识别');
    assert.equal(findIndexWriteCalls(external, ['sessionIndexUpdate']).length, 1, '登记后必须计入');
    assert.equal(findIndexWriteCalls(`${external}\nconst again = await sessionIndexUpdate(agentId, fn);`, ['sessionIndexUpdate']).length, 2);

    // 清单里登记的每个别名都必须真实出现在该模块的调用点上（防止登记了却
    // 早已改名、留下一条看不见的放行）。
    const missing = [];
    for (const [rel, allowed] of WRITE_SITE_ALLOWLIST) {
      for (const alias of allowed.aliases || []) {
        const source = readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
        if (!new RegExp(`\\b${alias}\\s*\\(`).test(source)) missing.push(`${rel}: 别名 ${alias} 已无调用点`);
      }
    }
    assert.deepStrictEqual(missing, [], '清单里的别名登记已过期，应修剪');
  });

  it('正例夹具：清单外模块、别名盘法、新形态写入口与 SQL 旁路都会被识别', () => {
    assert.equal(findIndexWriteCalls("import { updateSessionIndex } from '../shared/session-access.js';").length, 0);
    assert.equal(findIndexWriteCalls('// updateSessionIndex(agentId, ...) 旧实现已删除').length, 0);
    assert.equal(findIndexWriteCalls('await updateSessionIndex(agentId, (index) => index);').length, 1);
    assert.equal(findIndexWriteCalls('await writeSessionIndex(agentId, index);').length, 1);
    assert.equal(findIndexWriteCalls('await upsertSessionIndexAt(indexPath, record);').length, 1);
    assert.equal(findIndexWriteCalls('const migratedIndexes = migrateAllPrebuiltSessionIndexes();').length, 1);
    // 起别名 import / 解构重命名 / 函数引用绑定：三种都必须计入
    assert.equal(
      findIndexWriteCalls("import { updateSessionIndex as updateIndex } from '../shared/session-access.js';\nawait updateIndex(agentId, fn);").length,
      1,
      'import 起别名后的调用必须计入',
    );
    assert.equal(
      findIndexWriteCalls('const { updateSessionIndex: writeIdx } = sessionAccess;\nawait writeIdx(agentId, fn);').length,
      1,
      '解构重命名后的调用必须计入',
    );
    assert.equal(
      findIndexWriteCalls('const persist = sessionAccess.updateSessionIndex;\nawait persist(agentId, fn);').length,
      1,
      '函数引用绑定后的调用必须计入',
    );

    // SQL 旁路
    assert.equal(findRawIndexWriteCalls("db.exec('INSERT INTO sessions (id) VALUES (?)');").length, 1);
    assert.equal(findRawIndexWriteCalls("db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(1, 'revision');").length, 1);
    assert.equal(findRawIndexWriteCalls("db.prepare('DELETE FROM sessions').run();").length, 1);
    assert.equal(findRawIndexWriteCalls('const db = new DatabaseSync(dbPath);').length, 1, '未知路径保守视为旁路');
    assert.equal(findRawIndexWriteCalls("const db = new DatabaseSync(join(dir, 'index.db')); ").length, 1);
    assert.equal(findRawIndexWriteCalls("const db = new DatabaseSync(join(dir, 'jobs.db'), { timeout: 1000 });").length, 0);
    assert.equal(findRawIndexWriteCalls('const db = new DatabaseSync(dbPath, { readOnly: true });').length, 0, '只读连接不是写入点');
    assert.equal(findRawIndexWriteCalls('SELECT record FROM sessions').length, 0, '纯读查询不是写入点');
    // 计数语句（SUM CASE）不是写入
    assert.equal(findRawIndexWriteCalls('SELECT SUM(CASE WHEN 1 THEN 1 ELSE 0 END) FROM sessions s').length, 0);
  });
});
