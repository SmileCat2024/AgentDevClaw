/**
 * 上下文守卫存量配置迁移：旧键 `contextGuard` → `context-guard`（ADR-0040 决策 8）。
 *
 * 一次性、逐文件、幂等（计划 2026-12-04-context-guard-config-binding 工单 2）。
 * 背景：配置面曾按驼峰键 `contextGuard` 声明守卫配置，而装配与运行时按
 * 「配置键 = feature 运行时名」读 `context-guard`。工单 1 把两侧统一到运行时名后，
 * 存量层文件里的旧键成了没人读的死配置——配置界面看不到、运行时也不生效。
 * 本迁移把旧键里的合法值并入同文件的 `context-guard`，再删掉旧键。
 *
 * 规则（逐文件）：
 * - 只看顶层含 `contextGuard` 的层文件；旧值不是普通对象 → 整文件跳过并告警
 *   （人工处理，不猜意图）。
 * - 旧值里的 `mode` / `strategy` 是合法枚举、且本文件 `context-guard` 未显式
 *   给出该字段时才写入（已有显式值优先）。
 * - 旧值里的 `enabled` 一律丢弃、**不折算成 mode**：它在配置界面从未显现，自
 *   2026-08-24 键名分叉起也从未生效，把它折成 mode 等于凭空改变用户看到的行为。
 *   只写过 `enabled:false` 的层迁移后回落缺省档，用户可在配置界面显式选「关闭」。
 * - 合并结果为空 → 连 `context-guard` 键也不留（文件保留，其他键原样）。
 * - 写盘前把原文件按数据根相对路径备份到 `retired/context-guard-config-<日期>/`，
 *   已有备份不覆盖；tmp + rename 原子写；`JSON.stringify(obj, null, 2)` 加末尾换行。
 * - 没有旧键的文件不写盘、不新增备份（二次运行零变更）。
 *
 * 日志：非 agent 运行，走 server/shared/claw-logger.js。
 */

import path from 'path';
import { promises as fsp } from 'fs';

import { createClawLogger } from '../shared/claw-logger.js';
import { resolveUserDataDir, USER_DATA_ROOT, PREBUILT_WORKSPACES_ROOT } from '../shared/constants.js';
import { GLOBAL_LAYER_PATH, featureConfigDirFor } from '../shared/feature-config-layers.js';

const logger = createClawLogger('context-guard-migration');

/** 旧键（2026-07 诞生时的驼峰）与目标键（feature 运行时名）。 */
const LEGACY_KEY = 'contextGuard';
const TARGET_KEY = 'context-guard';
const LEGAL_MODES = new Set(['off', 'interrupt', 'rotate']);
const LEGAL_STRATEGIES = new Set(['adaptive', 'trim', 'summary']);

const RETIRED_DIR_PREFIX = 'context-guard-config';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

/**
 * 把公共模块给出的绝对层路径重定位到本次的数据根。
 *
 * 层路径常量与 `featureConfigDirFor()` 都基于 import 时的 `USER_DATA_ROOT`
 * （由 `AGENTDEV_DATA_DIR` 解析）；数据根可注入（测试隔离 / 多实例）时，按
 * 「数据根 + 相对路径」重定位，目录布局规则仍只有公共模块一处权威。
 */
function relocate(dataRoot, absPath) {
  const relPath = path.relative(USER_DATA_ROOT, absPath);
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) {
    throw new Error(
      `注入的数据根与层路径解析结果不在同一目录树内（dataRoot=${dataRoot}, USER_DATA_ROOT=${USER_DATA_ROOT}）。`
      + '注入数据根时需同时让 AGENTDEV_DATA_DIR 指向同一根，层路径布局才一致。',
    );
  }
  return path.join(dataRoot, relPath);
}

/**
 * 扫描范围：全局层 + workspaces/<agentId>/feature-config/*.json。
 *
 * 路径常量取自 `feature-config-layers.js`（全局层文件名的唯一权威定义处），
 * 但不经 `readGlobalLayer()` 读全局层：迁移要看磁盘原文——读函数带
 * 「顶层 runtimes → lsp.runtimes」的兼容投影，会把无关字段搬位置写回，
 * 也无法区分「JSON 损坏」与「空层」，迁移必须按原文判断并原样保留其余内容。
 */
async function collectLayerFiles(dataRoot) {
  const paths = [relocate(dataRoot, GLOBAL_LAYER_PATH)];

  let agentIds = [];
  try {
    const entries = await fsp.readdir(relocate(dataRoot, PREBUILT_WORKSPACES_ROOT), { withFileTypes: true });
    agentIds = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  for (const agentId of agentIds) {
    const configDir = relocate(dataRoot, featureConfigDirFor(agentId));
    let fileNames = [];
    try {
      const entries = await fsp.readdir(configDir, { withFileTypes: true });
      fileNames = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => entry.name)
        .sort();
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    for (const fileName of fileNames) paths.push(path.join(configDir, fileName));
  }

  return paths;
}

/**
 * 一个层文件的迁移计划（纯函数，不碰盘）。无旧键返回 null。
 *
 * @returns {null | { action: 'skip' | 'migrate', reason: string, before?: object, after?: object, next?: object }}
 */
export function planContextGuardMigration(parsed) {
  if (!isPlainObject(parsed) || !(LEGACY_KEY in parsed)) return null;

  const legacy = parsed[LEGACY_KEY];
  const before = { [LEGACY_KEY]: legacy };
  if (TARGET_KEY in parsed) before[TARGET_KEY] = parsed[TARGET_KEY];

  if (!isPlainObject(legacy)) {
    return { action: 'skip', reason: `旧键 ${LEGACY_KEY} 的值不是普通对象，无法迁移（人工处理）`, before };
  }

  // 已有 `context-guard` 是普通对象才作为合并基底；非普通对象（如字符串）
  // 不是合法配置形态，按空基底处理——旧键的合法值即成为该键的内容。
  const existing = parsed[TARGET_KEY];
  const merged = isPlainObject(existing) ? structuredClone(existing) : {};
  for (const [field, legal] of [['mode', LEGAL_MODES], ['strategy', LEGAL_STRATEGIES]]) {
    if (field in merged) continue; // 同文件已有的显式值优先
    const value = legacy[field];
    if (typeof value === 'string' && legal.has(value)) merged[field] = value;
  }

  const dropTarget = Object.keys(merged).length === 0;
  const next = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === LEGACY_KEY) {
      if (!dropTarget) next[TARGET_KEY] = merged;
      continue;
    }
    if (key === TARGET_KEY) {
      if (!dropTarget) next[TARGET_KEY] = merged;
      continue;
    }
    next[key] = value;
  }

  let reason = `旧键 ${LEGACY_KEY} 并入 ${TARGET_KEY}`;
  if (dropTarget) {
    reason = TARGET_KEY in parsed
      ? `旧键无有效字段（enabled 一律丢弃），移除 ${TARGET_KEY} 键`
      : `旧键无有效字段（enabled 一律丢弃），只删除 ${LEGACY_KEY}`;
  }

  return {
    action: 'migrate',
    reason,
    before,
    after: dropTarget ? {} : { [TARGET_KEY]: merged },
    next,
  };
}

/** tmp + rename 原子写（与 session-access / coder-identity-retirement 同语义）。 */
async function writeFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fsp.writeFile(tmpPath, content, 'utf8');
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** 备份原文件；目标已存在时保留旧备份不覆盖，返回是否本次写入。 */
async function backupOriginal(srcPath, backupPath) {
  try {
    await fsp.access(backupPath);
    return false;
  } catch {
    /* 尚无备份，继续写入 */
  }
  await fsp.mkdir(path.dirname(backupPath), { recursive: true });
  await fsp.copyFile(srcPath, backupPath);
  return true;
}

/**
 * 执行（或预演）存量配置迁移。
 *
 * @param {{ userDataRoot?: string, dryRun?: boolean }} [options]
 *   userDataRoot 数据根（默认由 constants.resolveUserDataDir 解析；测试可注入）
 *   dryRun 为真时只返回计划，不写盘、不建备份
 * @returns {Promise<{
 *   dryRun: boolean, dataRoot: string, scanned: number, migrated: number, skipped: number,
 *   backupDir: string,
 *   files: Array<{ path: string, action: 'migrate' | 'skip', reason: string,
 *     before?: object, after?: object, backup?: string, backupWritten?: boolean }>,
 * }>}
 */
export async function runContextGuardConfigMigration({ userDataRoot, dryRun = false } = {}) {
  const dataRoot = path.resolve(userDataRoot || resolveUserDataDir());
  const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupDir = path.join(dataRoot, 'retired', `${RETIRED_DIR_PREFIX}-${dateStamp}`);

  const files = [];
  let scanned = 0;
  let migrated = 0;
  let skipped = 0;

  for (const filePath of await collectLayerFiles(dataRoot)) {
    const relPath = toPosix(path.relative(dataRoot, filePath));

    let raw;
    try {
      raw = await fsp.readFile(filePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      files.push({ path: relPath, action: 'skip', reason: `读取失败：${err.message}` });
      skipped += 1;
      logger.warn('配置层文件读取失败，已跳过', { path: relPath, error: err.message });
      continue;
    }
    scanned += 1;

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      // 损坏的层文件在读取侧一律视为空层；只有确实提到旧键时才值得提示。
      if (raw.includes(LEGACY_KEY)) {
        files.push({ path: relPath, action: 'skip', reason: `JSON 解析失败，未处理（人工检查）：${err.message}` });
        skipped += 1;
        logger.warn('配置层文件 JSON 损坏，旧键未能迁移', { path: relPath });
      }
      continue;
    }

    const plan = planContextGuardMigration(parsed);
    if (!plan) continue;

    if (plan.action === 'skip') {
      files.push({ path: relPath, action: 'skip', reason: plan.reason, before: plan.before });
      skipped += 1;
      logger.warn('配置层旧键无法自动迁移，需人工处理', { path: relPath, reason: plan.reason });
      continue;
    }

    const backupPath = path.join(backupDir, relPath);
    const entry = {
      path: relPath,
      action: 'migrate',
      reason: plan.reason,
      before: plan.before,
      after: plan.after,
      backup: toPosix(path.relative(dataRoot, backupPath)),
    };
    if (!dryRun) {
      entry.backupWritten = await backupOriginal(filePath, backupPath);
      await writeFileAtomic(filePath, `${JSON.stringify(plan.next, null, 2)}\n`);
      logger.debug('context-guard 配置已迁移', { path: relPath, backup: entry.backup, backupWritten: entry.backupWritten });
    }
    files.push(entry);
    migrated += 1;
  }

  if (!dryRun && migrated > 0) {
    logger.info('context-guard 存量配置迁移完成', { migrated, skipped, backupDir });
  }

  return { dryRun: Boolean(dryRun), dataRoot, scanned, migrated, skipped, backupDir, files };
}
