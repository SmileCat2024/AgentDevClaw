import fsp from 'node:fs/promises';
import { managedAgents, isManagedRuntimeRunning } from '../shared/agent-access.js';
import { createVersionStampedMemo } from '../shared/version-stamped-memo.js';

// One read transaction for sidebar identity and runtime presence. This is a
// projection of existing authorities, not another thread lifecycle store.

// ── 线程清单投影缓存（按文件版本失效）──────────────────────────────────
// 剖析（2026-12-06）：整接口约两成时间花在这里——每次调用把线程清单读两遍，
// 每遍重新解析 archive-index.json（约 350 KB），再把两份结果各自
// JSON.stringify（每份约 650 KB）做一致性比对。
//
// 版本依据（工单第 4 条要求先确认输出只取决于哪几个文件）：框架
// `WorkThreadStore.list()` 只读 `<root>/index.json`（其内部按 mtime+size
// 缓存），Claw 的 `ThreadArchiveIndex.list()` 只读 `<root>/archive-index.json`。
// 因此 `readSidebarThreads` 的输出只取决于这两个文件，用它们的 mtime+size
// 作版本即可——不引入任何新的权威。
//
// 唯一例外是 rotating 线程：它要读完整记录（`getThread`）才能拿到
// sessionChain / pendingSuccession，而记录文件没有廉价版本权威（一遍目录
// stat 的成本与收益不成比例，且续接期它频繁变化）。存在 rotating 线程时
// 直接绕过缓存、逐次现读，行为与无缓存时逐字节一致。
//
// 没有版本依据时（测试注入的 stub 只有 listThreads / list 两个函数，
// 没有 indexPath），同样不缓存——找不到廉价版本权威就不跨请求缓存。
const SIDEBAR_THREADS_CACHE_MAX_ENTRIES = 8;
const _sidebarThreadsCache = createVersionStampedMemo({ maxEntries: SIDEBAR_THREADS_CACHE_MAX_ENTRIES });

async function statVersion(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * 线程清单的两个事实源文件（框架 store 与 Claw 归档索引的公开路径字段）。
 * 任一缺失返回 null——调用方据此决定是否允许跨请求缓存。
 */
function threadSourcePaths(control) {
  const threadsIndexPath = control?.store?.indexPath;
  const archiveIndexPath = control?.archive?.indexPath;
  if (typeof threadsIndexPath !== 'string' || !threadsIndexPath) return null;
  if (typeof archiveIndexPath !== 'string' || !archiveIndexPath) return null;
  return { threadsIndexPath, archiveIndexPath };
}

export async function readSidebarThreads(control) {
  const sources = threadSourcePaths(control);
  // 版本先于读取：命中时连 listThreads / archive.list 都不必调用。
  // rotating 线程状态本身就在 index.json 的摘要里，所以 index.json 未变
  // 即「没有新的 rotating 出现」，无需先读摘要再判断。
  let version = null;
  if (sources) {
    version = JSON.stringify(await Promise.all([
      statVersion(sources.threadsIndexPath), statVersion(sources.archiveIndexPath),
    ]));
    const cached = _sidebarThreadsCache.get(sources.threadsIndexPath, version);
    if (cached !== undefined) return cached;
  }
  const [summaries, archived] = await Promise.all([
    control.core.listThreads({}), control.archive.list(),
  ]);
  const rotatingIds = summaries
    .filter(summary => summary.status === 'rotating')
    .map(summary => summary.threadId);
  // rotating 线程的完整记录：sessionChain / pendingSuccession 只在记录文件里。
  const rotatingRecords = new Map();
  if (rotatingIds.length > 0) {
    await Promise.all(rotatingIds.map(async threadId => {
      rotatingRecords.set(threadId, await control.core.getThread(threadId));
    }));
  }
  const threads = summaries.map(summary => {
    const full = rotatingRecords.get(summary.threadId) || null;
    const thread = full || summary;
    return {
      threadId: thread.threadId, agentId: thread.agentId,
      headSessionId: thread.headSessionId,
      sessionIds: full ? (full.sessionChain || []).map(entry => entry.sessionId) : (summary.sessionIds || []),
      title: thread.title || '', status: thread.status, revision: thread.revision,
      archivedAt: archived[thread.threadId]?.archivedAt || null,
      deleting: thread.deleting === true,
      handoffStartedAt: full ? Number(full.pendingSuccession?.startedAt) || 0 : Number(summary.handoffStartedAt) || 0,
    };
  });
  // 找不到版本依据（测试 stub）或存在 rotating 线程时不落缓存：前者没有
  // 廉价权威，后者依赖没有廉价权威的记录文件。
  if (!sources || rotatingIds.length > 0) return threads;
  return _sidebarThreadsCache.set(sources.threadsIndexPath, version, threads);
}

function runtimeStamp() {
  return JSON.stringify([...managedAgents.values()].map(runtime => [
    runtime.key, runtime.agentId, runtime.selectedSessionId, runtime.viewerAgentId,
    isManagedRuntimeRunning(runtime), runtime.ready === true,
  ]));
}

/** 测试缝：清空线程清单投影缓存（等价性对照与用例隔离）。 */
export function clearSidebarSnapshotCaches() {
  _sidebarThreadsCache.clear();
}

/** 测试缝：缓存开关（`false` = 一律 miss，用于关缓存与开缓存的深度等值对照）。 */
export function setSidebarSnapshotCacheEnabled(enabled) {
  _sidebarThreadsCache.enabled = enabled !== false;
}

export async function readSidebarSnapshot(control, project) {
  // Retry only when an observed authority actually changed across the read.
  // Sustained mutation is an explicit failed read, never an empty/partial frame.
  for (let attempt = 0; attempt < 3; attempt++) {
    const runtimesBefore = runtimeStamp();
    const threads = await readSidebarThreads(control);
    const result = await project(threads);
    const after = await readSidebarThreads(control);
    // 两次读取各自重新校验了两个文件的版本：版本未变时缓存返回同一份投影
    // 对象，值相等由构造保证，跳过两次大对象序列化；版本变了则是两个不同
    // 对象，仍走完整比对——一致性检查不会被缓存绕过。
    if (runtimesBefore === runtimeStamp()
      && (threads === after || JSON.stringify(threads) === JSON.stringify(after))) return result;
  }
  throw Object.assign(new Error('Sidebar state changed during projection'), {
    code: 'sidebar_snapshot_changed', status: 409, statusCode: 409,
  });
}
