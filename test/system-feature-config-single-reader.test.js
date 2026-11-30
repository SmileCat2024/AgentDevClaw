/**
 * 全局层读取单一来源守卫（问题 7 收口后的防回归）
 *
 * 契约：
 * 1. `feature-setup.json`（全局层）的读取只有 `readGlobalLayer()` 一条实现，
 *    文件路径常量只有 `feature-config-layers.js` 的 `GLOBAL_LAYER_PATH`。
 *    此前四个 agent.js 各自内联了一份 `readSystemFeatureConfig()`，四份副本
 *    与公共实现漂移过（旧顶层 `runtimes` 字段迁移只在部分副本里）。
 * 2. 旧 `/protoclaw/system_feature_config` 通道走过的整文件读写函数已删除，
 *    agent 侧不得再出现同名内联实现。
 *
 * 纯文件扫描：只读源码文本，不 import 任何运行时代码，保持毫秒级。
 * 注释里的散文提及（如「全局层(feature-setup.json)」）不算实现，按行首注释
 * 标记排除；出现在代码里的字面量必须来自白名单。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_ROOTS = ['prebuilt-agents', 'server', 'scripts'];
const SCAN_EXTENSIONS = new Set(['.js', '.mjs', '.ts']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);

/**
 * 允许出现 `feature-setup.json` 字面量的文件（相对项目根，posix 分隔符）。
 * 只收录「确实需要该文件名」的位置，每项都写明理由——新增条目即放宽守卫，
 * 必须能说清为什么不能走 GLOBAL_LAYER_PATH。
 */
const GLOBAL_LAYER_LITERAL_ALLOWLIST = new Set([
  // 全局层路径的唯一权威定义
  'server/shared/feature-config-layers.js',
  // 容器后端：把宿主全局层按容器内同名路径只读挂载，需要该文件名拼挂载目标
  'server/runtime-executor/container-backend.js',
  // ticket 02 的一次性稀疏化迁移脚本：按文件名读旧快照、写回并备份
  'scripts/migrate-feature-setup-sparse.mjs',
  // 容器 E2E：断言容器内数据文件布局（含全局层），需要字面路径
  'scripts/e2e-container-phase.mjs',
]);

/** 递归收集扫描范围内的源码文件（相对项目根，posix 分隔符）。 */
function collectSourceFiles() {
  const files = [];
  const walk = (absDir) => {
    for (const entry of readdirSync(absDir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const absPath = join(absDir, entry);
      const stat = statSync(absPath);
      if (stat.isDirectory()) {
        walk(absPath);
        continue;
      }
      const dotIndex = entry.lastIndexOf('.');
      if (dotIndex <= 0) continue;
      if (!SCAN_EXTENSIONS.has(entry.slice(dotIndex))) continue;
      files.push({
        absPath,
        relPath: relative(PROJECT_ROOT, absPath).split('\\').join('/'),
        name: entry,
      });
    }
  };
  for (const root of SCAN_ROOTS) walk(join(PROJECT_ROOT, root));
  return files;
}

/** 行首注释（`//` / `*` / `/*` 开头）里的散文提及不算实现。 */
function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/** 返回文件里所有「代码行」中命中的行（1-based 行号 + 原文）。 */
function findCodeMatches(content, needle) {
  const hits = [];
  content.split('\n').forEach((line, index) => {
    if (!line.includes(needle)) return;
    if (isCommentLine(line)) return;
    hits.push({ line: index + 1, text: line.trim() });
  });
  return hits;
}

const SOURCE_FILES = collectSourceFiles();

describe('全局层读取单一来源', () => {
  it('扫描范围非空（防止目录改名后守卫静默失效）', () => {
    assert.ok(SOURCE_FILES.length > 100, `扫描到的源码文件过少：${SOURCE_FILES.length}`);
    assert.ok(SOURCE_FILES.some((file) => file.name === 'agent.js'), '应扫到 agent.js');
  });

  it('没有任何 agent.js 内联 readSystemFeatureConfig', () => {
    const offenders = [];
    for (const file of SOURCE_FILES) {
      if (file.name !== 'agent.js') continue;
      const hits = findCodeMatches(readFileSync(file.absPath, 'utf8'), 'readSystemFeatureConfig');
      for (const hit of hits) offenders.push(`${file.relPath}:${hit.line}: ${hit.text}`);
    }
    assert.deepEqual(offenders, [], `agent.js 应改用 readGlobalLayer()：\n${offenders.join('\n')}`);
  });

  it('feature-setup.json 字面量只出现在白名单文件里', () => {
    const offenders = [];
    for (const file of SOURCE_FILES) {
      if (GLOBAL_LAYER_LITERAL_ALLOWLIST.has(file.relPath)) continue;
      const hits = findCodeMatches(readFileSync(file.absPath, 'utf8'), 'feature-setup.json');
      for (const hit of hits) offenders.push(`${file.relPath}:${hit.line}: ${hit.text}`);
    }
    assert.deepEqual(offenders, [], `应改用 GLOBAL_LAYER_PATH / readGlobalLayer()：\n${offenders.join('\n')}`);
  });

  it('白名单里的文件仍然存在（白名单条目过期时提示清理）', () => {
    const existing = new Set(SOURCE_FILES.map((file) => file.relPath));
    const stale = [...GLOBAL_LAYER_LITERAL_ALLOWLIST].filter((relPath) => !existing.has(relPath));
    assert.deepEqual(stale, [], `白名单条目指向不存在的文件：${stale.join(', ')}`);
  });
});
