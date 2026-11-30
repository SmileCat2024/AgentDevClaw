/**
 * ADR-0062 决策 5 门禁 1：会话列表读路径不重算、不回退、不写。
 *
 * 按函数体扫描（不是模块级）：session-helpers.js / agent-discovery.js 同一文件里
 * 既有读路径也有合法的写入点（创建、改名、归档、对账装配），模块级放行会同时
 * 遮住读函数里的违规。读路径函数清单只增不减——新增列表读入口必须登记，否则
 * 门禁覆盖不到。
 *
 * 违规形态：
 *   - 对会话文件 `stat` / 读取，或扫 handoff 目录：`fs.stat|readdir|readFile|
 *     readFileSync|existsSync|access`、别名 `fsp.*`、命名导入的裸调用
 *     （`import { readFile } from 'node:fs/promises'` 后直接 `readFile(`）、
 *     统一解码面 `readSessionSnapshotFile`
 *   - 构造会话文件路径（`getPrebuiltSessionFilePath` 一类）——读路径既然不碰文件，
 *     就不该在建路径
 *   - 写索引（`updateSessionIndex` / `writeSessionIndex` / `upsertSessionIndexAt`），
 *     **含起别名与解构重命名**（`import { updateSessionIndex as updateIndex }`、
 *     `const { updateSessionIndex: writeIdx } = ...`）——只认原名的守卫会被这两类
 *     写法绕过
 *   - 触发对账任务（`ensureAgentListReady` 之外的 `reconcileAgent*`）
 *
 * 唯一的例外是一行 `await ensureAgentListReady(agentId)`（ADR-0062 决策 2：
 * 升级步骤，任务体在 session-reconcile 模块），只在 `listPrebuiltSessions` 里允许。
 *
 * 变异验证分两层：
 *   1. 合成夹具：把违规写法塞进同名函数体（含默认参数形态，钉住「参数表括号
 *      先配对」这一点）；
 *   2. 真实源码副本：把违规写法注入**真实模块**的读路径函数体，守卫必须抓到——
 *      合成夹具只证明正则写对了，注入真实源码才证明它在真实排布（默认参数、
 *      多行调用、既有注释）下仍然生效。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server');

// 读路径函数清单（模块 → 函数名）。只增不减：新增列表读入口先登记再实现。
export const READ_PATH_FUNCTIONS = new Map([
  ['routes/session-helpers.js', ['listPrebuiltSessions', 'listPrebuiltSessionsFromIndex']],
  ['routes/agent-connected.js', [
    'readWireSessionPage',
    'buildWireSessionsSnapshot',
    'buildPhProjectScopedSnapshot',
  ]],
  ['routes/agent-discovery.js', ['readWorkspaceSessionSnapshot']],
]);

// 允许出现一次性回填 await 的函数（ADR-0062 决策 2：唯一的读路径 await 点）。
const BACKFILL_AWAIT_ALLOWED = new Set(['listPrebuiltSessions']);

// 索引写入口原名。起别名 / 解构重命名都由 collectWriteAliases 归一后一起拦。
const WRITE_ENTRY_NAMES = [
  'updateSessionIndex',
  'writeSessionIndex',
  'upsertSessionIndexAt',
  'migrateAllPrebuiltSessionIndexes',
  'migratePrebuiltSessionIndex',
];

// 会话文件 / handoff 目录的读访问动词（含同步变体与存在性判定——判定存在性
// 同样是「读路径在碰文件」，ADR-0062 决策 2 不允许）。
const FS_READ_VERB = 'stat|statSync|readdir|readdirSync|readFile|readFileSync|open|openSync|existsSync|access|accessSync|lstat|lstatSync';

const RULES = [
  {
    // fs.stat(...) / fs.promises.readFile(...) / fsp.readdir(...)
    rule: 'file-access-of-session-or-handoff',
    re: new RegExp(`\\b(?:fs\\w*|promises)\\s*\\.\\s*(?:promises\\s*\\.\\s*)?(?:${FS_READ_VERB})\\w*\\s*\\(`),
  },
  {
    rule: 'file-access-of-session-or-handoff',
    re: /readSessionSnapshotFile\s*\(|decodeSessionSnapshot\w*\s*\(/,
  },
  {
    // 命名导入的裸调用：import { readFile } from 'node:fs/promises'; readFile(...)
    rule: 'file-access-of-session-or-handoff',
    re: new RegExp(`(?:^|[^\\w$.])(?:${FS_READ_VERB})\\s*\\(`),
  },
  {
    rule: 'session-path-construction',
    re: /\b(?:getPrebuiltSessionFilePath|getSessionFilePath|getPrebuiltAgentSessionDir|resolveSessionStoreDir)\s*\(/,
  },
  {
    // readSessionIndexShared / readSessionIndex 是索引读，合法；只拦写入口。
    rule: 'index-write',
    re: new RegExp(`\\b(?:${WRITE_ENTRY_NAMES.join('|')})\\s*\\(`),
  },
  {
    rule: 'reconcile-task-from-read-path',
    re: /\b(?:reconcileAgent|reconcileAgentOnce|onRuntimeExit)\s*\(/,
  },
];

/**
 * 源码里出现的 fs promises 别名（`import { promises as fsp }` / `import fsp from
 * 'node:fs/promises'` / `import * as fsp from 'node:fs'`）。只认 `fs.*` 的守卫会
 * 被这些写法绕过。
 *
 * @param {string} source 模块源码
 * @returns {string[]}
 */
export function collectFsAliases(source) {
  const aliases = new Set();
  const patterns = [
    /import\s*\{[^}]*\bpromises\s+as\s+([A-Za-z_$][\w$]*)[^}]*\}\s*from\s*['"](?:node:)?fs['"]/g,
    /import\s+([A-Za-z_$][\w$]*)\s+from\s*['"](?:node:)?fs\/promises['"]/g,
    /import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"](?:node:)?fs(?:\/promises)?['"]/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source))) aliases.add(match[1]);
  }
  return [...aliases];
}

/**
 * 索引写入口的别名（起别名 / 解构重命名 / 函数引用绑定）。
 *
 * 只认原名的调用点扫描，遇到
 *   `import { updateSessionIndex as updateIndex } from ...`
 *   `const { updateSessionIndex: writeIdx } = sessionAccess`
 *   `const writeIdx = sessionAccess.updateSessionIndex;`
 * 会静默放行——这三类都是等价的写索引。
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
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source))) aliases.add(match[1]);
  }
  return [...aliases];
}

/**
 * 抽出源码中某个函数声明的函数体（按花括号配对）。找不到返回 null。
 *
 * 参数表的括号要先配对跳过：默认参数里的 `options = {}` 会让「往后找第一个
 * `{`」落在参数表内，函数体退化成 `{}`——扫描随之空转，守卫看似通过。夹具
 * （负例里带默认参数）就是为了钉住这一点。
 *
 * @param {string} source 模块源码
 * @param {string} name 函数名
 * @returns {string|null}
 */
export function extractFunctionBody(source, name) {
  const signature = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = signature.exec(source);
  if (!match) return null;
  const paramsStart = source.indexOf('(', match.index + match[0].length - 1);
  if (paramsStart < 0) return null;
  let depth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) { paramsEnd = i; break; }
    }
  }
  if (paramsEnd < 0) return null;
  const bodyStart = source.indexOf('{', paramsEnd);
  if (bodyStart < 0) return null;
  depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(bodyStart, i + 1);
    }
  }
  return null;
}

/**
 * 扫描读路径函数体，返回违规列表。抽不到函数体也算违规——函数可能被改名或
 * 删除，清单必须同步修剪，而不是让门禁静默失效。
 *
 * @param {string} source 模块源码
 * @param {string[]} names 该模块的读路径函数名
 * @returns {{ rule: string, function: string, text: string }[]}
 */
export function scanReadPathModule(source, names) {
  const violations = [];
  const fsAliasRules = collectFsAliases(source).map((alias) => ({
    rule: 'file-access-of-session-or-handoff',
    re: new RegExp(`\\b${alias}\\s*\\.\\s*(?:${FS_READ_VERB})\\w*\\s*\\(`),
  }));
  const writeAliasRules = collectWriteAliases(source).map((alias) => ({
    rule: 'index-write-via-alias',
    re: new RegExp(`\\b${alias}\\s*\\(`),
  }));
  const allRules = [...RULES, ...fsAliasRules, ...writeAliasRules];

  for (const name of names) {
    const body = extractFunctionBody(source, name);
    if (!body) {
      violations.push({ rule: 'read-path-function-missing', function: name, text: '(not found)' });
      continue;
    }
    for (const line of body.split(/\r?\n/)) {
      const text = line.trim();
      if (!text || text.startsWith('//') || text.startsWith('*') || text.startsWith('/*')) continue;
      for (const { rule, re } of allRules) {
        if (re.test(text)) violations.push({ rule, function: name, text });
      }
      if (/ensureAgentListReady\s*\(/.test(text) && !BACKFILL_AWAIT_ALLOWED.has(name)) {
        violations.push({ rule: 'backfill-await-outside-list-entry', function: name, text });
      }
    }
  }
  return violations;
}

/** 读真实模块源码（用于清单扫描与真实源码变异）。 */
function readServerSource(rel) {
  return readFileSync(path.join(SERVER_DIR, rel), 'utf8');
}

/**
 * 真实源码变异：把一行违规写法注入真实模块的读路径函数体开头。
 *
 * 与合成夹具的区别：真实函数体带默认参数、多行调用与既有注释，合成夹具证明
 * 不了守卫在这些形态下仍然生效。
 *
 * @param {string} rel 模块相对路径
 * @param {string} fnName 读路径函数名
 * @param {string} injected 要注入的一行（或多行）
 * @returns {string} 变异后的源码
 */
export function injectViolation(rel, fnName, injected) {
  const source = readServerSource(rel);
  const body = extractFunctionBody(source, fnName);
  assert.ok(body, `${rel} ${fnName} 必须存在，才能做真实源码变异`);
  const mutatedBody = body.replace('{', `{\n${injected}\n`);
  assert.notEqual(mutatedBody, body, '注入点必须落在函数体内部');
  return source.replace(body, mutatedBody);
}

describe('ADR-0062 门禁 1：列表读路径不碰会话文件、不写索引', () => {
  it('清单内的读路径函数体不含文件访问 / 路径构造 / 索引写入 / 对账调用', () => {
    const violations = [];
    for (const [rel, names] of READ_PATH_FUNCTIONS) {
      const source = readServerSource(rel);
      for (const v of scanReadPathModule(source, names)) {
        violations.push(`${rel} ${v.function}: [${v.rule}] ${v.text}`);
      }
    }
    assert.deepStrictEqual(violations, [], [
      '会话列表读路径不得 stat / 读取会话文件、不得扫 handoff 目录、不得写索引。',
      'ADR-0062 决策 2：修复在离线对账任务里做（server/routes/session-reconcile.js），',
      '读路径唯一的 await 是 listPrebuiltSessions 里的一次性回填。',
    ].join('\n'));
  });

  it('一次性回填 await 只出现在列表入口，且以注入函数形态存在', () => {
    const source = readServerSource('routes/session-helpers.js');
    const entry = extractFunctionBody(source, 'listPrebuiltSessions');
    assert.ok(entry, 'listPrebuiltSessions 必须存在');
    assert.match(entry, /await\s+ensureAgentListReady\s*\(/, '列表入口必须 await 一次性回填');
    // 任务体不在读模块：读模块不得自行实现回填（否则「任务体不在读模块」失效）。
    assert.equal(extractFunctionBody(source, 'ensureAgentListReady'), null);
    assert.equal(extractFunctionBody(source, 'reconcileAgent'), null);
  });

  it('正例夹具：违规写法放进读路径函数体必被抓到（合成源码）', () => {
    const cases = [
      ['await fs.stat(getPrebuiltSessionFilePath(agentId, record.id));', 'file-access-of-session-or-handoff'],
      ['const files = await fs.readdir(handoffsDir);', 'file-access-of-session-or-handoff'],
      ['const parsed = await readSessionSnapshotFile(sessionPath);', 'file-access-of-session-or-handoff'],
      ['const sessionPath = getPrebuiltSessionFilePath(agentId, record.id);', 'session-path-construction'],
      ['await updateSessionIndex(agentId, (index) => index);', 'index-write'],
      ['void reconcileAgentOnce(agentId);', 'reconcile-task-from-read-path'],
      // 同步变体与存在性判定同样是「读路径在碰文件」。
      ['const raw = fs.readFileSync(sessionPath, \'utf8\');', 'file-access-of-session-or-handoff'],
      ['if (fs.existsSync(sessionPath)) return [];', 'file-access-of-session-or-handoff'],
      // fs.promises.* 形态（promises 挂在 fs 上，此前漏抓）。
      ['const s = await fs.promises.stat(sessionPath);', 'file-access-of-session-or-handoff'],
    ];
    for (const [line, rule] of cases) {
      const source = `export async function listPrebuiltSessions(agentId) {\n  ${line}\n}`;
      const found = scanReadPathModule(source, ['listPrebuiltSessions']);
      assert.ok(
        found.some((v) => v.rule === rule),
        `夹具未命中 ${rule}：${line}\n检出：${JSON.stringify(found)}`,
      );
    }
    // 回填 await 放进别的读函数（例如内部分页函数）也算违规。
    const misplaced = 'export async function listPrebuiltSessionsFromIndex(agentId) {\n  await ensureAgentListReady(agentId);\n}';
    assert.ok(
      scanReadPathModule(misplaced, ['listPrebuiltSessionsFromIndex'])
        .some((v) => v.rule === 'backfill-await-outside-list-entry'),
      '一次性回填 await 只允许出现在列表入口',
    );
  });

  it('正例夹具：别名与解构重命名的索引写入、fs 别名读取都必被抓到', () => {
    const aliasWriteCases = [
      // 模块级起别名
      `import { updateSessionIndex as updateIndex } from '../shared/session-access.js';\nexport async function listPrebuiltSessions(agentId) {\n  await updateIndex(agentId, (i) => i);\n}`,
      // 模块级解构重命名
      `const { updateSessionIndex: writeIdx } = sessionAccess;\nexport async function listPrebuiltSessions(agentId) {\n  await writeIdx(agentId, (i) => i);\n}`,
      // 函数内解构（动态 import）
      `export async function listPrebuiltSessions(agentId) {\n  const { updateSessionIndex: writeIdx } = await import('../shared/session-access.js');\n  await writeIdx(agentId, (i) => i);\n}`,
      // 函数引用绑定
      `const persistIndex = sessionAccess.updateSessionIndex;\nexport async function listPrebuiltSessions(agentId) {\n  await persistIndex(agentId, (i) => i);\n}`,
      // writeSessionIndex 别名
      `import { writeSessionIndex as putIndex } from '../shared/session-access.js';\nexport async function listPrebuiltSessions(agentId) {\n  await putIndex(agentId, idx);\n}`,
    ];
    for (const source of aliasWriteCases) {
      const found = scanReadPathModule(source, ['listPrebuiltSessions']);
      assert.ok(
        found.some((v) => v.rule === 'index-write-via-alias'),
        `别名写入未被抓到：\n${source}\n检出：${JSON.stringify(found)}`,
      );
    }

    const aliasReadCases = [
      // 默认导入 fs/promises（fsp.readdir）
      `import fsp from 'node:fs/promises';\nexport async function listPrebuiltSessions(agentId) {\n  const files = await fsp.readdir(handoffsDir);\n}`,
      // import { promises as p }
      `import { promises as p } from 'fs';\nexport async function listPrebuiltSessions(agentId) {\n  const s = await p.stat(sessionPath);\n}`,
      // 命名导入的裸调用
      `import { readFile } from 'node:fs/promises';\nexport async function listPrebuiltSessions(agentId) {\n  const raw = await readFile(sessionPath, 'utf8');\n}`,
      // import * as io
      `import * as io from 'node:fs';\nexport async function listPrebuiltSessions(agentId) {\n  if (io.existsSync(sessionPath)) return [];\n}`,
    ];
    for (const source of aliasReadCases) {
      const found = scanReadPathModule(source, ['listPrebuiltSessions']);
      assert.ok(
        found.some((v) => v.rule === 'file-access-of-session-or-handoff'),
        `别名文件访问未被抓到：\n${source}\n检出：${JSON.stringify(found)}`,
      );
    }
  });

  it('真实源码变异：注入到真实读路径函数体的违规写法必被抓到', () => {
    const mutations = [
      ['routes/session-helpers.js', 'listPrebuiltSessions', 'await fs.stat(getPrebuiltSessionFilePath(agentId, \'probe\'));', 'file-access-of-session-or-handoff'],
      ['routes/session-helpers.js', 'listPrebuiltSessions', 'await updateSessionIndex(agentId, (index) => index);', 'index-write'],
      ['routes/session-helpers.js', 'listPrebuiltSessionsFromIndex', 'const files = await fs.readdir(\'D:/handoffs/probe\');', 'file-access-of-session-or-handoff'],
      // 「在 listPrebuiltSessions 里再加第二个 await 文件类任务」：回填 await 之外
      // 再挂一个文件任务，同样是读路径重算。
      ['routes/session-helpers.js', 'listPrebuiltSessions', 'const parsed = await readSessionSnapshotFile(sessionPath);', 'file-access-of-session-or-handoff'],
      ['routes/agent-connected.js', 'readWireSessionPage', 'const s = await fs.stat(getPrebuiltSessionFilePath(agentId, \'probe\'));', 'file-access-of-session-or-handoff'],
      ['routes/agent-connected.js', 'buildPhProjectScopedSnapshot', 'await updateSessionIndex(agentId, (index) => index);', 'index-write'],
      ['routes/agent-discovery.js', 'readWorkspaceSessionSnapshot', 'await fs.readdir(\'D:/handoffs/probe\');', 'file-access-of-session-or-handoff'],
    ];
    for (const [rel, fnName, injected, rule] of mutations) {
      const mutated = injectViolation(rel, fnName, injected);
      const found = scanReadPathModule(mutated, [fnName]);
      assert.ok(
        found.some((v) => v.rule === rule),
        `真实源码变异未被抓到（${rel} ${fnName} / ${rule}）：${injected}\n检出：${JSON.stringify(found)}`,
      );
    }

    // 反向对照：未变异时同一函数必须干净——否则上面的命中可能来自既有代码，
    // 而不是注入的那一行（变异验证退化成恒真断言）。
    for (const [rel, fnName] of [
      ['routes/session-helpers.js', 'listPrebuiltSessions'],
      ['routes/session-helpers.js', 'listPrebuiltSessionsFromIndex'],
      ['routes/agent-connected.js', 'readWireSessionPage'],
      ['routes/agent-connected.js', 'buildPhProjectScopedSnapshot'],
      ['routes/agent-discovery.js', 'readWorkspaceSessionSnapshot'],
    ]) {
      const baseline = readServerSource(rel);
      assert.deepStrictEqual(
        scanReadPathModule(baseline, [fnName]), [],
        `${rel} ${fnName} 基线必须干净，否则变异对照不成立`,
      );
    }
  });

  it('真实源码变异：起别名的索引写入注入真实模块也必被抓到', () => {
    // 在真实源码里同时注入别名声明的导入改写与函数体调用：模拟「有人把写入口
    // 起个别名绕开门禁」的完整形态。
    const rel = 'routes/session-helpers.js';
    const source = readServerSource(rel);
    const body = extractFunctionBody(source, 'listPrebuiltSessions');
    const aliasImport = "import { updateSessionIndex as persistSidebarIndex } from '../shared/session-access.js';";
    // 锚点选源码里第一条 import 行本身（不写死具体模块名，避免随实现漂移）。
    const firstImport = /^import .*;\s*$/m.exec(source);
    assert.ok(firstImport, 'session-helpers.js 必有 import 行作为变异锚点');
    const mutated = source
      .slice(0, firstImport.index + firstImport[0].length)
      .concat(`\n${aliasImport}`, source.slice(firstImport.index + firstImport[0].length))
      .replace(body, body.replace('{', '{\n  await persistSidebarIndex(agentId, (index) => index);\n'));
    const found = scanReadPathModule(mutated, ['listPrebuiltSessions']);
    assert.ok(
      found.some((v) => v.rule === 'index-write-via-alias'),
      `真实源码里的别名写入未被抓到\n检出：${JSON.stringify(found)}`,
    );
  });

  it('负例夹具：索引读与 wire 组装形态不判违规', () => {
    const good = [
      'async function listPrebuiltSessions(agentId, options = {}) {',
      '  if (typeof ensureAgentListReady === \'function\') await ensureAgentListReady(agentId);',
      '  const index = await readSessionIndexShared(agentId);',
      '  const membership = await readThreadMembership(agentId);',
      '  const page = await querySessionIndexPage(agentId, { threadMembership: membership });',
      '  const counts = await countSessionIndexPage(agentId, { threadMembership: membership });',
      '  const sessions = page.slice.map((entry) => buildLightPrebuiltSessionRecord(agentId, entry.record));',
      '  return { sessions: sessions.map(trimSessionRecordForWire), revision: index.revision, counts };',
      '}',
    ].join('\n');
    assert.deepStrictEqual(scanReadPathModule(good, ['listPrebuiltSessions']), []);

    // 默认参数形态（首版守卫在这里退化成 `{}` 空转）：函数体必须真的被抽出来，
    // 所以把违规放进带默认参数的函数体时也必须命中。
    const withDefaults = [
      'async function listPrebuiltSessions(agentId, options = {}, ctx = { flag: true }) {',
      '  await updateSessionIndex(agentId, (index) => index);',
      '}',
    ].join('\n');
    assert.ok(
      scanReadPathModule(withDefaults, ['listPrebuiltSessions']).some((v) => v.rule === 'index-write'),
      '带默认参数的函数体必须被完整抽出（否则扫描空转）',
    );
  });

  it('清单防漂移：登记的函数在模块里真实存在', () => {
    const missing = [];
    for (const [rel, names] of READ_PATH_FUNCTIONS) {
      const source = readServerSource(rel);
      for (const name of names) {
        if (!extractFunctionBody(source, name)) missing.push(`${rel} ${name}`);
      }
    }
    assert.deepStrictEqual(missing, [], '读路径清单中的函数已不存在，应修剪清单或修正名字');
  });
});
