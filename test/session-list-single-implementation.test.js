/**
 * ADR-0062 决策 5 门禁 4：单版本、单实现。
 *
 * 决策 3 的收敛结果用源码事实钉住，防止两条实现重新长回来：
 *   - 记录契约只有一个版本号（`META_VERSION`）与一个判定函数
 *     （`isIndexRecordComplete`）；旧的 `sidebarMetaVersion` 一套已合并。
 *   - 分页 / 过滤 / 计数只有 SQL 一份（`querySessionIndexPage` /
 *     `countSessionIndexPage`）；JS 副本 `sliceSessionsForWire` 已删除。
 *   - wire 响应只有一种组装：列表读模块与 connected-agents 快照都用
 *     `buildLightPrebuiltSessionRecord` + `trimSessionRecordForWire`。
 *
 * 「门禁 3（切换范围）」的运行时证据在 `session-list-zero-file-access.test.js`：
 * 两个存储分区的 agent、四种列表形态，对会话文件与 handoff 目录访问均为零。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIR = path.join(PROJECT_ROOT, 'server');

function listJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      out.push(...listJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

/** 去掉注释行，避免历史说明文字触发门禁。 */
function codeLines(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => {
      const text = line.trim();
      return text && !text.startsWith('//') && !text.startsWith('*') && !text.startsWith('/*');
    });
}

describe('ADR-0062 门禁 4：单版本、单实现', () => {
  it('记录契约只有一个版本号与一个判定函数', async () => {
    const pure = await import('../server/routes/session-helpers-pure.js');
    assert.equal(typeof pure.META_VERSION, 'number');
    assert.equal(typeof pure.isIndexRecordComplete, 'function');
    // 旧的一套不得复活。
    assert.equal(pure.SIDEBAR_SESSION_META_VERSION, undefined, 'sidebarMetaVersion 版本常量应已合并');
    assert.equal(pure.isSidebarSessionReadModelReady, undefined, '旧判定函数应已删除');
  });

  it('server/ 内不再出现第二套版本字段或 JS 分页副本', () => {
    const violations = [];
    for (const file of listJsFiles(SERVER_DIR)) {
      const rel = path.relative(PROJECT_ROOT, file).replaceAll('\\', '/');
      for (const line of codeLines(readFileSync(file, 'utf8'))) {
        if (/\bsidebarMetaVersion\b/.test(line) || /\bSIDEBAR_SESSION_META_VERSION\b/.test(line)) {
          violations.push(`${rel}: 第二套记录版本字段 → ${line.trim()}`);
        }
        if (/\bsliceSessionsForWire\s*\(/.test(line)) {
          violations.push(`${rel}: JS 分页副本 → ${line.trim()}`);
        }
      }
    }
    assert.deepStrictEqual(violations, [], [
      'ADR-0062 决策 3：记录契约只有一个版本号、一个判定函数；',
      '分页 / 过滤 / 计数只有 SQL 一份（querySessionIndexPage / countSessionIndexPage）。',
    ].join('\n'));
  });

  it('分页与计数由同一个 SQL 实现提供，仓内无第二份过滤谓词', async () => {
    const access = await import('../server/shared/session-access.js');
    assert.equal(typeof access.querySessionIndexPage, 'function');
    assert.equal(typeof access.countSessionIndexPage, 'function');
    // 两份实现共用成员表同步（同一谓词来源）：count 内部不得自己再拼一套谓词。
    const source = readFileSync(path.join(SERVER_DIR, 'shared/session-access.js'), 'utf8');
    const countBody = source.slice(source.indexOf('export async function countSessionIndexPage'));
    assert.match(countBody.slice(0, 1200), /syncThreadMembership\(/, 'count 必须复用分页的成员表同步');
  });

  it('wire 会话条目组装只有一条通道（buildLight + trim）', () => {
    const sessionHelpers = readFileSync(path.join(SERVER_DIR, 'routes/session-helpers.js'), 'utf8');
    const connected = readFileSync(path.join(SERVER_DIR, 'routes/agent-connected.js'), 'utf8');
    for (const [name, source] of [['session-helpers', sessionHelpers], ['agent-connected', connected]]) {
      for (const line of codeLines(source)) {
        if (/\bwireSessions\s*=/.test(line) || /sessions:\s*page\.sessions/.test(line)) continue;
        // 富读取的响应组装形态（manifest 里另写一份 sessions 数组推导）已删除。
        if (/summarizePrebuiltSession\s*\(|listPrebuiltSessionsRich\s*\(/.test(line)) {
          assert.fail(`${name}: 富读取的第二套组装已复活 → ${line.trim()}`);
        }
      }
    }
  });
});
