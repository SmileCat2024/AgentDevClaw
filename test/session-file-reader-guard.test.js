import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 会话快照格式 2.2 起，磁盘形态不再是 JSON.parse 即内存形态：
// enrichedMessages 差量化（enrichedMessagesDelta）+ 思考文本去重（reasoning
// 由 thinkingBlocks 重建）。server/ 下任何从磁盘解析会话文件的代码都必须经
// server/shared/session-file-reader.js（readSessionSnapshotFile /
// decodeSessionSnapshotRaw / decodeSessionSnapshot）展开后再消费；会话文件
// 只能经框架 FileSessionStore.save 写入。
//
// 守卫按调用点级扫描（首轮的模块级放行遮住了同文件的多处漏网）：
// T1 路径函数触发 —— 文件出现会话路径调用（含自拼目录的
//    getPrebuiltAgentSessionDir / resolveSessionStoreDir）时，必须接入统一
//    读取面或在允许清单。FileSessionStore 字样不放行（写入面不是读取面）。
// T2 调用点触发 —— 直接 JSON.parse，其前 3 行窗口内有路径含 session 的
//    readFile*，且未包在解码函数参数里，判违规。
// T3 写入点触发 —— writeFile* 的路径命中会话快照文件形态（与 T2 同一
//    判定 SESSION_PATH_READ，覆盖 join(dir, `${sessionId}.json`) 一类
//    模板字符串拼名），判违规。
// 允许清单只收「不解析会话内容」的模块（清单只减不增）；T2/T3 不受清单
// 豁免——清单模块若开始解析/写入会话内容会直接被抓。
//
// 底部的正例夹具用本轮真实漏网的代码形态证明守卫确实能抓（上一轮的守卫
// 之所以通过，只是因为代码恰好都改对了）。

const SERVER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server');

// 不解析会话内容的模块（用途写在行尾）。收编新模块后应移除条目。
const PATH_ONLY_ALLOWLIST = new Map([
  ['routes/session-handoff-helpers.js', 'stat 存在性检查'],
  ['routes/session-helpers-pure.js', '路径描述字段（metadata.path）'],
  ['routes/group-chat.js', '仅 import 未消费'],
  ['shared/session-title-service.js', 'fs.access 存在性检查'],
  ['thread-control/thread-delete-resources.js', 'rm 删除'],
  ['runtime-executor/container-backend.js', '只把会话目录挂载给容器'],
]);

// 统一读取面的四种形态：本模块 / 三个导出函数
const UNIFIED_READER = /session-file-reader\.js|readSessionSnapshotFile|decodeSessionSnapshotRaw|decodeSessionSnapshot/;
// T1：会话路径函数的调用形态（排除 `function foo(` 定义行）
const PATH_CALL = /(?<!function\s)(?<!export function\s)\b(?:getPrebuiltSessionFilePath|getSessionFilePath|getPrebuiltAgentSessionDir|resolveSessionStoreDir)\s*\(/;
// 豁免文件：统一助手本体（它的职责就是把磁盘文本解码成内存形态）
const READER_MODULE = 'shared/session-file-reader.js';

// T2 的「会话快照文件」路径形态：路径函数调用 / sessionPath 类变量 /
// 含 sessionId 的拼名（`${record.sessionId}.json` 一类）。变量名里恰好含
// session 的其他文件（handoff 交接包、auth 的 SESSIONS_PATH 存储）不算。
const SESSION_PATH_READ = /(?:getPrebuiltSessionFilePath|getSessionFilePath|getPrebuiltAgentSessionDir|resolveSessionStoreDir)\s*\(|\b(?:sessionPath|sessionFile|snapshotPath)\b|\b\w*[Ss]essionFilePath\s*\(|\$\{[^}]*session[Ii]d[^}]*\}\.json|\bsession[Ii]d\.json/;

/**
 * 对单个模块源码做调用点级扫描，返回违规列表。
 * @param {string} source 模块源码
 * @returns {{ rule: string, line: number, text: string }[]}
 */
export function scanServerSource(source) {
  const lines = source.split(/\r?\n/);
  const violations = [];
  let touchedSessionPath = false;

  lines.forEach((text, idx) => {
    const no = idx + 1;
    if (PATH_CALL.test(text)) touchedSessionPath = true;

    // T2：直接 JSON.parse，前 3 行窗口内有读会话快照文件的 readFile*，
    // 且该 JSON.parse 位于解码函数的参数位置则豁免（解码函数自己负责展开）。
    if (/JSON\.parse\s*\(/.test(text) && !/(?:readSessionSnapshotFile|decodeSessionSnapshotRaw|decodeSessionSnapshot)\s*\([^;]*JSON\.parse\s*\(/.test(text)) {
      const window = lines.slice(Math.max(0, idx - 2), idx + 1);
      const readsSession = window.some((l) => /readFile\w*\s*\(/.test(l) && SESSION_PATH_READ.test(l));
      if (readsSession) violations.push({ rule: 'T2-json-parse-of-session-read', line: no, text: text.trim() });
    }

    // T3：writeFile* 的路径命中会话快照文件形态（与 T2 同一判定）。
    if (/writeFile\w*\s*\(/.test(text) && SESSION_PATH_READ.test(text)) {
      violations.push({ rule: 'T3-write-session-file-directly', line: no, text: text.trim() });
    }
  });

  // T1：文件触及会话路径但从未接入统一读取面（统一助手本体自身豁免）。
  // FileSessionStore 字样不算接入——写入面不提供解码。
  if (touchedSessionPath && !UNIFIED_READER.test(source)) {
    violations.push({ rule: 'T1-session-path-without-unified-reader', line: 0, text: '(module level)' });
  }
  return violations;
}

function listJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

describe('会话文件统一解码守卫（调用点级）', () => {
  it('server/ 全部模块通过 T1/T2/T3', () => {
    const violations = [];
    for (const file of listJsFiles(SERVER_DIR)) {
      const rel = path.relative(SERVER_DIR, file).replaceAll('\\', '/');
      const source = readFileSync(file, 'utf8');
      const found = scanServerSource(source);
      // 允许清单只抵消 T1 这一条违规（理由必须登记）；T2/T3 不受清单保护，
      // 清单模块若开始解析/写入会话内容会照报。
      const effective = PATH_ONLY_ALLOWLIST.has(rel)
        ? found.filter((v) => v.rule !== 'T1-session-path-without-unified-reader')
        : found;
      for (const v of effective) violations.push(`${rel}:${v.line} [${v.rule}] ${v.text}`);
    }
    assert.deepStrictEqual(violations, [], [
      '以下调用点解析/写入会话文件但未经统一读取面（server/shared/session-file-reader.js）。',
      '2.2 磁盘形态与内存形态不同，直接 JSON.parse 会把差量字段读成空值；',
      '会话文件写入必须经框架 FileSessionStore.save。',
      '接入 readSessionSnapshotFile / decodeSessionSnapshotRaw，或在守卫允许清单中登记理由。',
    ].join('\n'));
  });

  it('允许清单只含真实存在的文件（防漂移）', () => {
    const known = new Set(listJsFiles(SERVER_DIR).map((f) => path.relative(SERVER_DIR, f).replaceAll('\\', '/')));
    const stale = [...PATH_ONLY_ALLOWLIST.keys()].filter((rel) => !known.has(rel));
    assert.deepStrictEqual(stale, [], '允许清单中存在已不存在的文件，应修剪清单');
  });

  it('正例夹具：本轮真实漏网的形态都会被判违规', () => {
    const cases = [
      {
        name: 'session-helpers：先 readFile(sessionPath) 再 JSON.parse(raw)',
        source: [
          'const sessionPath = getPrebuiltSessionFilePath(agentId, record.id);',
          'const raw = await fs.readFile(sessionPath, \'utf8\');',
          'const parsed = JSON.parse(raw);',
        ].join('\n'),
        expectRule: 'T2-json-parse-of-session-read',
      },
      {
        name: 'token-refresh：单行 JSON.parse(await fs.readFile(sessionPath…))',
        source: 'sessionData = JSON.parse(await fs.readFile(sessionPath, \'utf8\'));',
        expectRule: 'T2-json-parse-of-session-read',
      },
      {
        name: 'token-refresh：fs.writeFile(sessionPath, …) 直写',
        source: 'await fs.writeFile(sessionPath, JSON.stringify(sessionData));',
        expectRule: 'T3-write-session-file-directly',
      },
      {
        name: '模板字符串拼文件名的直接写入：writeFile(join(dir, `${sessionId}.json`))',
        source: 'await fs.writeFile(path.join(dir, `${sessionId}.json`), payload);',
        expectRule: 'T3-write-session-file-directly',
      },
      {
        name: 'projection：模板字符串拼路径 + JSON.parse',
        source: 'const parsed = JSON.parse(await fs.readFile(path.join(record.dir, `${record.sessionId}.json`), \'utf8\'));',
        expectRule: 'T2-json-parse-of-session-read',
      },
      {
        name: '自拼目录：getPrebuiltAgentSessionDir + 手写文件名（T1 模块级放行）',
        source: [
          'const dir = getPrebuiltAgentSessionDir(agentId);',
          'const sessionPath = path.join(dir, `${sessionId}.json`);',
        ].join('\n'),
        expectRule: 'T1-session-path-without-unified-reader',
      },
      {
        name: 'FileSessionStore 字样不能替代统一读取面（T1 不放行）',
        source: [
          'import { FileSessionStore } from \'@agentdevjs/core\';',
          'const dir = resolveSessionStoreDir(agentId, dataRoot);',
        ].join('\n'),
        expectRule: 'T1-session-path-without-unified-reader',
      },
      {
        name: '清单模块形态：含路径函数调用、不含统一读取面，T2 照报',
        source: [
          'const dir = getPrebuiltAgentSessionDir(agentId);',
          'const sessionPath = path.join(dir, `${sessionId}.json`);',
          'const raw = await fs.readFile(sessionPath, \'utf8\');',
          'const parsed = JSON.parse(raw);',
        ].join('\n'),
        expectRule: 'T2-json-parse-of-session-read',
      },
    ];
    for (const c of cases) {
      const found = scanServerSource(c.source);
      assert.ok(
        found.some((v) => v.rule === c.expectRule),
        `夹具未命中 ${c.expectRule}：${c.name}\n检出：${JSON.stringify(found)}`,
      );
    }
    // F1 回归锚：允许清单只抵消 T1——上一条「清单模块形态」夹具按主用例的
    // 清单过滤处理后，T2 违规必须保留。
    const allowlistShape = scanServerSource(cases[cases.length - 1].source);
    const afterAllowlist = allowlistShape.filter((v) => v.rule !== 'T1-session-path-without-unified-reader');
    assert.ok(
      afterAllowlist.some((v) => v.rule === 'T2-json-parse-of-session-read'),
      `允许清单把 T2 一并豁免了（清单应只抵消 T1）：${JSON.stringify(afterAllowlist)}`,
    );
  });

  it('负例夹具：接入统一读取面的形态不判违规', () => {
    const good = [
      'import { readSessionSnapshotFile } from \'../shared/session-file-reader.js\';',
      'const parsed = await readSessionSnapshotFile(sessionPath);',
      '',
      '// 解码函数自身的实现形态（参数位置的 JSON.parse 豁免）',
      'return decodeSessionSnapshot(JSON.parse(await readFile(filePath, \'utf8\')));',
      '',
      '// 经存储入口写入不判违规',
      'await new FileSessionStore(path.dirname(sessionPath)).save(sessionId, snapshot);',
    ].join('\n');
    assert.deepStrictEqual(scanServerSource(good), []);
  });
});
