#!/usr/bin/env node
/**
 * 会话快照格式迁移：v1 / v2 / v2.1 → v2.2。
 *
 * v2.2 = v2 schema + 紧凑序列化（2.1 起）之上，再去除四类落盘冗余：
 * - enrichedMessages 与 messages 的重复条目差量化（enrichedMessagesDelta）
 * - 助手消息 reasoning 与 thinkingBlocks 拼接相等时只留后者
 * - 版本 1 的 legacy-full-snapshot 回退条目按加载期同一规则转换
 *   （convertLegacyRollbackEntry，与框架共用，能转的落 context-boundary）
 * - 缩进空白由紧凑序列化去除
 *
 * 编码与解码全部调用框架导出函数（@agentdevjs/core），本脚本不含格式逻辑。
 * 版本号由编码器统一盖戳（SESSION_SNAPSHOT_FORMAT_VERSION），产物必为 2.2。
 *
 * ## 前置条件（重要）
 *
 * 必须在整个 Claw 服务（server 与全部 agent runtime）用新代码重启之后执行。
 * 若在重启前迁移：
 * - 仍在运行的旧代码 runtime 进程加载 2.2 会话后会按 messages 补建 enriched
 *   （时间戳等附加信息丢失），并在下次保存时把文件写回旧形状；
 * - 旧的服务端路由会把 enrichedMessages 读成空。
 *
 * ## 用法
 *
 *   node scripts/migrate-session-format.mjs [--agent <id>] [--limit N] [--dry-run]
 *        [--data-root <dir>]
 *
 * - 扫描范围：<dataRoot>/workspaces/<agent>/sessions 与 <dataRoot>/prebuilt-sessions/<agent>。
 *   不传 --agent 时扫描全部 agent 目录。--data-root 缺省为用户数据根，指向副本
 *   目录即可在副本上演练（备份目录也跟随该参数）。
 * - 不带 --limit 时一次处理全部候选文件；--limit N 只处理最大的 N 个。
 * - 每个原件在改写前完整备份到 <数据根>/backups/session-format-v2.2/，需预留
 *   约一倍待迁移总体积的磁盘空间。
 * - 建议先跑 --dry-run 看汇总，确认候选规模与空间后再正式执行。
 *
 * 安全措施（避免误伤历史会话）：
 * - 只处理 version 为 1 / 2 / 2.1 的会话（2.2 已是目标版本，其余拒绝）
 * - 每个文件先原样备份到 backups/session-format-v2.2/<位置>/<agent>/，再原子重写
 * - 逐文件 roundtrip 校验：迁移产物解码后与「原文 + 加载期同一转换」解码结果
 *   深度相等（version 键除外）；失败则该文件不落盘
 * - 默认跳过 mtime 不足 24h 的会话（避免碰到正在使用/刚保存的会话）
 * - 扫描是只读的，写回只发生在候选文件上
 *
 * 注意：迁移后 session index 中该会话的 fileSize/fileMtimeMs 短暂陈旧，
 * 服务端在下次保存 / 列表刷新时自愈，无需手工修 index。
 */
import { copyFile, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { deepStrictEqual } from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  SESSION_SNAPSHOT_FORMAT_VERSION,
  encodeSessionSnapshotDetailed,
  decodeSessionSnapshot,
  convertLegacyRollbackEntry,
} from '@agentdevjs/core';

export const SESSION_FORMAT_VERSION = SESSION_SNAPSHOT_FORMAT_VERSION;
const MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** 本脚本接受的来源版本（2.2 已是目标版本，不在迁移范围） */
const SOURCE_VERSIONS = new Set([1, 2, 2.1]);

function defaultUserDataRoot() {
  return resolve(homedir(), '.agentdev', 'AgentDevClaw');
}

function fail(originalBytes, reason, kind = 'unsupported') {
  return { ok: false, originalBytes, migratedBytes: 0, reason, kind };
}

/**
 * 加载期同一转换：rollbackHistory 逐条 convertLegacyRollbackEntry。
 * 锚取主 runtime.context（与 Context.restore 对无 generation 快照取 1 的
 * 行为一致）；其余字段原样。
 */
function applyLoadTimeNormalization(data) {
  const context = data?.runtime?.context;
  const anchor = context && Array.isArray(context.messages)
    ? { messagesLength: context.messages.length, generation: context.generation ?? 1 }
    : null;
  if (!Array.isArray(data?.rollbackHistory)) return data;
  return {
    ...data,
    rollbackHistory: data.rollbackHistory.map((entry) => convertLegacyRollbackEntry(entry ?? {}, anchor)),
  };
}

function countLegacyFullSnapshotEntries(history) {
  if (!Array.isArray(history)) return 0;
  return history.filter((entry) => entry
    && (entry.kind === 'legacy-full-snapshot' || (entry.kind === undefined && entry.runtime))).length;
}

/**
 * 纯函数：v1/v2/v2.1 会话文件内容 → v2.2 内容，内含 roundtrip 校验。
 * 返回 { ok, content?, originalBytes, migratedBytes, fromVersion?, reason?,
 *        stats?: { legacyBefore, legacyAfter, matched, verbatim, droppedReasoning } }
 */
export function migrateSessionContent(rawContent) {
  const originalBytes = Buffer.byteLength(rawContent);
  let data;
  try {
    data = JSON.parse(rawContent);
  } catch (err) {
    return fail(originalBytes, `JSON 解析失败: ${err.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return fail(originalBytes, '非会话文件（顶层不是对象）');
  }
  if (!SOURCE_VERSIONS.has(data.version)) {
    return fail(originalBytes, `不支持的来源版本（version=${JSON.stringify(data.version) ?? 'undefined'}）`);
  }
  if (!data.runtime || typeof data.runtime !== 'object') {
    return fail(originalBytes, '缺少 runtime 字段，结构异常');
  }

  const fromVersion = data.version;
  const legacyBefore = countLegacyFullSnapshotEntries(data.rollbackHistory);
  const normalized = applyLoadTimeNormalization(data);
  const legacyAfter = countLegacyFullSnapshotEntries(normalized.rollbackHistory);

  const { snapshot: encoded, stats } = encodeSessionSnapshotDetailed(normalized);
  const compact = JSON.stringify(encoded);

  // roundtrip：迁移产物解码 == 原文+加载期转换的 JSON 形态解码（version 除外）。
  // expected 先过一轮 JSON 序列化是刻意的：比较在「落盘后再读回」的值域进行，
  // undefined 值键按 JSON 语义剔除，与迁移产物的实际形态一致。
  let expected;
  let actual;
  try {
    expected = decodeSessionSnapshot(JSON.parse(JSON.stringify({ ...normalized })));
    actual = decodeSessionSnapshot(JSON.parse(compact));
  } catch (err) {
    return fail(originalBytes, `roundtrip 解码失败: ${err.message}`);
  }
  const { version: _expectedVersion, ...expectedRest } = expected;
  const { version: _actualVersion, ...actualRest } = actual;
  try {
    deepStrictEqual(actualRest, expectedRest);
  } catch (err) {
    return fail(originalBytes, `roundtrip 校验失败: ${err.message}`, 'roundtrip');
  }

  return {
    ok: true,
    content: compact,
    originalBytes,
    migratedBytes: Buffer.byteLength(compact),
    fromVersion,
    stats: {
      legacyBefore,
      legacyAfter,
      matched: stats.matchedEnrichedMessages,
      verbatim: stats.verbatimEnrichedMessages,
      droppedReasoning: stats.droppedReasoningMessages,
    },
  };
}

/** 原子重写（对齐框架 FileSessionStore 的 tmp + rename 模式，含 Windows EPERM 处理） */
async function atomicWrite(filePath, content) {
  const tmpPath = `${filePath}.migrate-tmp`;
  await writeFile(tmpPath, content, 'utf8');
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      await unlink(filePath).catch(() => {});
      await rename(tmpPath, filePath);
    } else {
      throw err;
    }
  }
}

/** 读文件头探测 version（version 字段固定在最前面，256 字节足够）；null = 未知 */
async function probeVersion(filePath) {
  const handle = await open(filePath, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
    const head = buffer.toString('utf8', 0, bytesRead);
    const match = head.match(/"version"\s*:\s*([\d.]+)/);
    return match ? Number(match[1]) : null;
  } finally {
    await handle.close();
  }
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

/** 列出一个会话存放位置下的会话文件（内容探测由调用方做） */
async function listSessionFiles(dir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => /^session-.*\.json$/.test(name))
    .map((name) => join(dir, name));
}

/**
 * 扫描 + 迁移一个数据根下的全部会话文件。
 * 返回汇总对象（按来源版本分组 + 结构性计数），main 负责打印。
 */
export async function migrateSessionTree({
  dataRoot,
  agentId = null,
  limit = Infinity,
  dryRun = false,
  minAgeMs = MIN_AGE_MS,
  now = Date.now(),
  onFileResult = () => {},
}) {
  const root = resolve(dataRoot);
  const backupRoot = join(root, 'backups', 'session-format-v2.2');

  // 会话存放位置：workspaces/<agent>/sessions 与 prebuilt-sessions/<agent>
  const locations = [];
  for (const kind of ['workspaces', 'prebuilt-sessions']) {
    const base = join(root, kind);
    let agents;
    try {
      agents = agentId ? [agentId] : await readdir(base);
    } catch {
      continue;
    }
    for (const agent of agents) {
      const dir = kind === 'workspaces' ? join(base, agent, 'sessions') : join(base, agent);
      const files = await listSessionFiles(dir);
      if (files.length > 0) locations.push({ kind, agent, dir, files });
    }
  }

  // 候选筛选：内容探测 version ∈ {1,2,2.1}；24h 保护（dry-run 豁免）
  const summary = {
    dataRoot: root,
    dryRun,
    scannedLocations: locations.length,
    byVersion: {},
    protectedSkipped: 0,
    unsupported: 0,
    roundtripFailures: 0,
    writeFailures: 0,
    migrated: 0,
    totalBefore: 0,
    totalAfter: 0,
    legacyBefore: 0,
    legacyAfter: 0,
    matched: 0,
    verbatim: 0,
    droppedReasoning: 0,
  };

  const candidates = [];
  for (const location of locations) {
    for (const filePath of location.files) {
      let version = null;
      let fileStat = null;
      try {
        fileStat = await stat(filePath);
        version = await probeVersion(filePath);
        if (version === null || !SOURCE_VERSIONS.has(version)) {
          // 头探测不出的文件回退全文解析（version 可能不在头部）
          const data = JSON.parse(await readFile(filePath, 'utf8'));
          version = data?.version ?? null;
        }
      } catch {
        version = null;
      }
      if (version === null || !SOURCE_VERSIONS.has(version)) {
        summary.unsupported += 1;
        continue;
      }
      if (!dryRun && now - fileStat.mtimeMs < minAgeMs) {
        summary.protectedSkipped += 1;
        continue;
      }
      candidates.push({ ...location, filePath, version, size: fileStat.size, mtimeMs: fileStat.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.size - a.size);
  const selected = candidates.slice(0, limit);

  for (const item of selected) {
    const raw = await readFile(item.filePath, 'utf8');
    const result = migrateSessionContent(raw);
    if (!result.ok) {
      if (result.kind === 'roundtrip') summary.roundtripFailures += 1;
      else summary.unsupported += 1;
      onFileResult({ item, result });
      continue;
    }
    summary.totalBefore += result.originalBytes;
    summary.totalAfter += result.migratedBytes;
    const bucket = summary.byVersion[result.fromVersion] ??= {
      files: 0, migrated: 0, beforeBytes: 0, afterBytes: 0,
    };
    bucket.files += 1;
    bucket.beforeBytes += result.originalBytes;
    bucket.afterBytes += result.migratedBytes;
    summary.legacyBefore += result.stats.legacyBefore;
    summary.legacyAfter += result.stats.legacyAfter;
    summary.matched += result.stats.matched;
    summary.verbatim += result.stats.verbatim;
    summary.droppedReasoning += result.stats.droppedReasoning;
    if (dryRun) {
      onFileResult({ item, result });
      continue;
    }
    try {
      const backupDir = join(backupRoot, item.kind, item.agent);
      await mkdir(backupDir, { recursive: true });
      const fileName = item.filePath.split(/[\\/]/).pop();
      await copyFile(item.filePath, join(backupDir, fileName));
      await atomicWrite(item.filePath, result.content);
      summary.migrated += 1;
      bucket.migrated += 1;
      onFileResult({ item, result });
    } catch (err) {
      summary.writeFailures += 1;
      onFileResult({ item, result: { ok: false, reason: `写入失败: ${err.message}`, originalBytes: result.originalBytes, migratedBytes: 0 } });
    }
  }
  return summary;
}

function printSummary(summary) {
  console.log(`\n数据根: ${summary.dataRoot}${summary.dryRun ? '（dry-run，未写入）' : ''}`);
  const versions = Object.keys(summary.byVersion).sort();
  if (versions.length === 0) {
    console.log('没有可迁移的 v1/v2/v2.1 会话文件。');
  }
  for (const version of versions) {
    const bucket = summary.byVersion[version];
    console.log(`v${version}: ${bucket.files} 个文件，${fmtBytes(bucket.beforeBytes)} -> ${fmtBytes(bucket.afterBytes)}（已落盘 ${bucket.migrated} 个）`);
  }
  console.log(`legacy-full-snapshot 条目: ${summary.legacyBefore} -> ${summary.legacyAfter}（转换 ${summary.legacyBefore - summary.legacyAfter} 条为 context-boundary）`);
  console.log(`enrichedMessages 差量化: 按下标落盘 ${summary.matched} 条，原样落盘 ${summary.verbatim} 条`);
  console.log(`思考文本去重: 去掉一份的条数 ${summary.droppedReasoning}`);
  console.log(`roundtrip 失败: ${summary.roundtripFailures}`);
  if (summary.writeFailures > 0) console.log(`写入失败: ${summary.writeFailures} 个（原文件已备份）`);
  if (summary.protectedSkipped > 0) console.log(`24h 保护跳过: ${summary.protectedSkipped} 个`);
  if (summary.unsupported > 0) console.log(`非候选/不支持跳过: ${summary.unsupported} 个`);
  if (!summary.dryRun && summary.migrated > 0) {
    console.log('提示: session index 中的 fileSize 在下次保存/列表刷新时自愈，无需手工处理。');
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      agent: { type: 'string' },
      limit: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'data-root': { type: 'string' },
    },
  });
  const limit = values.limit === undefined ? Infinity : Math.max(1, Number(values.limit) || 0);
  const dataRoot = values['data-root'] ?? defaultUserDataRoot();

  const summary = await migrateSessionTree({
    dataRoot,
    agentId: values.agent ?? null,
    limit,
    dryRun: values['dry-run'],
    onFileResult: ({ item, result }) => {
      const name = item.filePath.split(/[\\/]/).pop();
      if (!result.ok) {
        console.error(`[跳过] ${item.kind}/${item.agent}/${name}: ${result.reason}`);
      } else {
        console.log(`[${values['dry-run'] ? 'dry-run' : '完成'}] ${item.kind}/${item.agent}/${name}: v${result.fromVersion} ${fmtBytes(result.originalBytes)} -> ${fmtBytes(result.migratedBytes)}`);
      }
    },
  });
  printSummary(summary);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
