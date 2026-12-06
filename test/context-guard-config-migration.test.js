/**
 * 上下文守卫存量配置迁移（`server/routes/context-guard-config-migration.js`）。
 *
 * 契约（计划 2026-12-04-context-guard-config-binding 6.1 / 6.3）：配置层文件里的
 * 旧键 `contextGuard` 并入 `context-guard`、旧布尔 `enabled` 一律丢弃；没有旧键的
 * 文件不写盘；写盘前备份到 `retired/context-guard-config-<日期>/`（不覆盖已有备份）；
 * 二次运行零变更；`dryRun` 只出计划。
 *
 * 数据根在 import 前经 AGENTDEV_DATA_DIR 指向临时目录（层路径常量同源解析），
 * 全程不碰真实用户数据。
 */

import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-guard-migration-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

// 先设 env 再 import：层路径常量在 import 时解析数据根
const { runContextGuardConfigMigration } = await import('../server/routes/context-guard-config-migration.js');
const { GLOBAL_LAYER_PATH, agentLayerPath, dirLayerPath } = await import('../server/shared/feature-config-layers.js');

after(() => {
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

/** 每个用例从空数据根开始（清掉上一个用例的层文件与备份）。 */
function resetDataRoot() {
  for (const entry of readdirSync(DATA_ROOT)) {
    rmSync(join(DATA_ROOT, entry), { recursive: true, force: true });
  }
}

/** 写一个层文件（自动建目录），返回绝对路径。 */
function writeLayer(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const text = typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(filePath, text, 'utf8');
  return filePath;
}

/** 读层文件（原文与解析结果）。 */
function readLayer(filePath) {
  const text = readFileSync(filePath, 'utf8');
  return { text, value: JSON.parse(text) };
}

const PH_AGENT_LAYER = agentLayerPath('programming-helper');
const PH_DIR_LAYER = dirLayerPath('D:\\work\\demo');
const CODER_AGENT_LAYER = agentLayerPath('coder');

/**
 * 用例里查结果条目：按数据根相对路径（posix）定位。
 *
 * 只替换平台路径分隔符，与迁移模块的 `toPosix()` 同源。不能无条件把 `\` 换成 `/`：
 * POSIX 上 Windows 风格目录名（`D:\work\demo`）的反斜杠会原样进文件名，那样替换
 * 连文件名一起改掉，条目就再也匹配不上。
 */
function entryFor(result, absPath) {
  const relPath = relative(DATA_ROOT, absPath).split(sep).join('/');
  return result.files.find((item) => item.path === relPath);
}

/** 当天的备份目录（与被测模块同一日期规则）。 */
function backupDirPath() {
  const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return join(DATA_ROOT, 'retired', `context-guard-config-${dateStamp}`);
}

beforeEach(resetDataRoot);

describe('6.1 三种真实形态：旧键值并入 context-guard，enabled 丢弃', () => {
  it('全局层 enabled:true + mode:rotate → context-guard {mode:rotate}', async () => {
    writeLayer(GLOBAL_LAYER_PATH, { contextGuard: { enabled: true, mode: 'rotate' }, shell: { bashEnabled: true } });

    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const { text, value } = readLayer(GLOBAL_LAYER_PATH);
    assert.deepEqual(value['context-guard'], { mode: 'rotate' });
    assert.equal('contextGuard' in value, false, '旧键应被删除');
    assert.deepEqual(value.shell, { bashEnabled: true }, '同文件其他键原样保留');
    assert.equal(text.endsWith('}\n'), true, '写盘格式：2 空格缩进 + 末尾换行');
    assert.equal(result.migrated, 1);
    assert.equal(result.scanned, 1);
  });

  it('编程小助手 agent 层 enabled:false + strategy:trim → context-guard {strategy:trim}', async () => {
    writeLayer(PH_AGENT_LAYER, { contextGuard: { enabled: false, strategy: 'trim' } });

    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const { value } = readLayer(PH_AGENT_LAYER);
    assert.deepEqual(value['context-guard'], { strategy: 'trim' });
    assert.equal('contextGuard' in value, false);
    assert.equal(entryFor(result, PH_AGENT_LAYER).action, 'migrate');
  });

  it('目录层只有 enabled:false → 连 context-guard 键也不留，文件保留', async () => {
    writeLayer(PH_DIR_LAYER, { contextGuard: { enabled: false }, memory: { enabled: true } });

    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const { value } = readLayer(PH_DIR_LAYER);
    assert.equal('contextGuard' in value, false, '旧键应被删除');
    assert.equal('context-guard' in value, false, '合并结果为空时不留空键');
    assert.deepEqual(value.memory, { enabled: true }, '文件保留且其他键不动');
    assert.equal(existsSync(PH_DIR_LAYER), true);
    assert.equal(entryFor(result, PH_DIR_LAYER).action, 'migrate');
  });
});

describe('enabled 单独出现（有意为之：不折算成 mode）', () => {
  it('仅有 enabled:true → 旧键删除、不产生 context-guard（原有行为即缺省档）', async () => {
    // 有意为之：历史上键名分叉后 enabled 从未生效，界面也从未显示它。
    // 迁移目标是「让界面呈现的值生效」，不在此基础上凭空改变可见行为。
    writeLayer(GLOBAL_LAYER_PATH, { contextGuard: { enabled: true } });

    await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const { value } = readLayer(GLOBAL_LAYER_PATH);
    assert.equal('contextGuard' in value, false);
    assert.equal('context-guard' in value, false);
  });

  it('仅有 enabled:false → 旧键删除、不产生 context-guard（不写成 off，有意为之）', async () => {
    // 有意为之：把 enabled:false 折成 mode:'off' 会凭空关掉用户即将在界面里
    // 看到的缺省档。迁移后回落缺省档，用户可显式选「关闭」。
    writeLayer(GLOBAL_LAYER_PATH, { contextGuard: { enabled: false } });

    await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const { value } = readLayer(GLOBAL_LAYER_PATH);
    assert.equal('contextGuard' in value, false);
    assert.equal('context-guard' in value, false);
  });
});

describe('同文件已有 context-guard：已有显式值优先', () => {
  it('已有 mode 不被旧键覆盖，缺的字段由旧键补齐', async () => {
    writeLayer(PH_AGENT_LAYER, {
      'context-guard': { mode: 'interrupt', attachSummary: true },
      contextGuard: { enabled: true, mode: 'rotate', strategy: 'summary' },
    });

    await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const { value } = readLayer(PH_AGENT_LAYER);
    assert.deepEqual(value['context-guard'], {
      mode: 'interrupt',
      attachSummary: true,
      strategy: 'summary',
    });
    assert.equal('contextGuard' in value, false);
  });
});

describe('跳过并告警：旧键值无法安全合并', () => {
  it('contextGuard 不是普通对象 → 文件不动、计入 skipped、输出告警', async () => {
    const original = `${JSON.stringify({ contextGuard: 'rotate' }, null, 2)}\n`;
    writeLayer(GLOBAL_LAYER_PATH, original);

    const warnings = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => {
      warnings.push(String(chunk));
      return originalWrite.call(process.stderr, chunk, ...rest);
    };
    let result;
    try {
      result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });
    } finally {
      process.stderr.write = originalWrite;
    }

    assert.equal(readFileSync(GLOBAL_LAYER_PATH, 'utf8'), original, '跳过时不得改写文件');
    assert.equal(result.skipped, 1);
    assert.equal(result.migrated, 0);
    const entry = entryFor(result, GLOBAL_LAYER_PATH);
    assert.equal(entry.action, 'skip');
    assert.match(entry.reason, /不是普通对象/);
    assert.ok(warnings.some((line) => line.includes('contextGuard')), `应输出告警，实际：${warnings.join('')}`);
  });

  it('contextGuard 是数组（非普通对象）→ 同样跳过', async () => {
    writeLayer(PH_AGENT_LAYER, { contextGuard: [{ mode: 'rotate' }] });
    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });
    assert.equal(result.skipped, 1);
    assert.deepEqual(readLayer(PH_AGENT_LAYER).value, { contextGuard: [{ mode: 'rotate' }] });
  });

  it('同文件已有 context-guard 但不是普通对象 → 按空基底处理，旧键合法值成为新内容', async () => {
    // 规格 6.1 只把「旧键值非普通对象」定为跳过条件；目标键本身不是普通对象
    // 不是合法配置形态，不构成合并基底，也不该阻止迁移。
    writeLayer(PH_AGENT_LAYER, { 'context-guard': 'rotate', contextGuard: { mode: 'interrupt' } });
    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });
    assert.equal(result.migrated, 1);
    assert.deepEqual(readLayer(PH_AGENT_LAYER).value, { 'context-guard': { mode: 'interrupt' } });
  });
});

describe('备份：内容是原文件，已有备份不覆盖', () => {
  it('备份内容等于迁移前原文', async () => {
    const original = `${JSON.stringify({ contextGuard: { mode: 'rotate' }, shell: { bashEnabled: false } }, null, 2)}\n`;
    writeLayer(GLOBAL_LAYER_PATH, original);

    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const entry = entryFor(result, GLOBAL_LAYER_PATH);
    assert.equal(entry.backupWritten, true);
    const backupAbs = join(DATA_ROOT, ...entry.backup.split('/'));
    assert.equal(readFileSync(backupAbs, 'utf8'), original);
    assert.equal(entry.backup.startsWith('retired/context-guard-config-'), true, `备份应落在 retired 下，实际：${entry.backup}`);
    assert.equal(dirname(backupAbs), backupDirPath(), '备份目录按日期归档');
  });

  it('已有同名备份时不覆盖，本次备份标记为未写入', async () => {
    writeLayer(GLOBAL_LAYER_PATH, { contextGuard: { mode: 'rotate' } });
    // 预置一份上次的备份（内容故意与当前文件不同，用于证明未被覆盖）
    const existingBackup = writeLayer(join(backupDirPath(), 'feature-setup.json'), { marker: 'previous-backup' });

    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    const entry = entryFor(result, GLOBAL_LAYER_PATH);
    assert.equal(entry.backupWritten, false);
    assert.deepEqual(readLayer(existingBackup).value, { marker: 'previous-backup' }, '已有备份不应被覆盖');
  });
});

describe('幂等：二次运行零变更', () => {
  it('迁移后再次运行：不写盘、不新增备份', async () => {
    writeLayer(GLOBAL_LAYER_PATH, { contextGuard: { enabled: true, mode: 'rotate' } });
    writeLayer(PH_AGENT_LAYER, { contextGuard: { strategy: 'trim' } });

    const first = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });
    assert.equal(first.migrated, 2);

    const snapshot = [
      readLayer(GLOBAL_LAYER_PATH).text,
      readLayer(PH_AGENT_LAYER).text,
    ];
    assert.equal(first.backupDir, backupDirPath());
    const backupFiles = readdirSync(backupDirPath(), { recursive: true }).sort();

    const second = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    assert.equal(second.migrated, 0, '二次运行不应再迁移任何文件');
    assert.equal(second.files.length, 0, '二次运行不应报告任何文件（无旧键即不处理）');
    assert.deepEqual([
      readLayer(GLOBAL_LAYER_PATH).text,
      readLayer(PH_AGENT_LAYER).text,
    ], snapshot, '文件内容不应变化');
    assert.deepEqual(readdirSync(backupDirPath(), { recursive: true }).sort(), backupFiles, '不应新增备份文件');
  });
});

describe('dryRun：只出计划不写盘', () => {
  it('列出迁移计划与前后片段，文件与备份均未动', async () => {
    const original = `${JSON.stringify({ contextGuard: { enabled: true, mode: 'rotate' } }, null, 2)}\n`;
    writeLayer(GLOBAL_LAYER_PATH, original);

    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT, dryRun: true });

    assert.equal(result.dryRun, true);
    assert.equal(result.migrated, 1);
    const entry = entryFor(result, GLOBAL_LAYER_PATH);
    assert.equal(entry.action, 'migrate');
    assert.deepEqual(entry.before, { contextGuard: { enabled: true, mode: 'rotate' } });
    assert.deepEqual(entry.after, { 'context-guard': { mode: 'rotate' } });
    assert.equal(readFileSync(GLOBAL_LAYER_PATH, 'utf8'), original, 'dryRun 不得改写文件');
    assert.equal(existsSync(join(DATA_ROOT, 'retired')), false, 'dryRun 不得建备份目录');
  });
});

describe('范围隔离：其他层文件不受影响', () => {
  it('无旧键的层文件既不变更也不进结果', async () => {
    writeLayer(GLOBAL_LAYER_PATH, { contextGuard: { mode: 'rotate' } });
    const untouched = `{
  "context-guard": { "mode": "interrupt" },
  "memory": { "enabled": true }
}
`;
    writeLayer(CODER_AGENT_LAYER, untouched);

    const result = await runContextGuardConfigMigration({ userDataRoot: DATA_ROOT });

    assert.equal(result.migrated, 1);
    assert.equal(result.scanned, 2, '扫描应覆盖所有层文件');
    assert.equal(entryFor(result, CODER_AGENT_LAYER), undefined, '无旧键的文件不应出现在结果里');
    assert.equal(readFileSync(CODER_AGENT_LAYER, 'utf8'), untouched, '无旧键文件不应被重写（保持原格式）');
  });
});
