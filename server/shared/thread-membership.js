/**
 * Claw 只读投影的线程成员索引（ADR-0026 / ADR-0032）。
 * 会话地址是 (agentId, sessionId)；workspaceId 不参与寻址。成员来自
 * 框架从 sessionChain 写出的索引摘要，不在读路径回扫完整线程记录。
 * 生命周期操作仍由 WorkThread.findThreadBySession 校验完整记录。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { THREADS_ROOT } from './constants.js';
import { cleanSessionText } from './string-helpers.js';

const snapshots = new Map(); // threadsRoot → 最新文件版本的只读快照
const emptyMembers = new Map();

async function statVersion(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

async function readJsonOrNull(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function buildSnapshot(indexData, archiveData, version = null) {
  const threads = new Map();
  const byAgent = new Map();
  const archivedThreadIds = new Set(Object.keys(archiveData?.threads || {}));
  for (const entry of Array.isArray(indexData?.threads) ? indexData.threads : []) {
    const agentId = cleanSessionText(entry?.agentId);
    const threadId = cleanSessionText(entry?.threadId);
    if (!agentId || !/^[A-Za-z0-9_-]+$/.test(threadId)) continue;
    const title = cleanSessionText(entry.title);
    const headSessionId = cleanSessionText(entry.headSessionId);
    const sessionIds = Array.isArray(entry.sessionIds) ? entry.sessionIds.map(cleanSessionText).filter(Boolean) : [];
    const archived = archivedThreadIds.has(threadId);
    threads.set(threadId, {
      agentId, title, sessionIds,
      generations: sessionIds.length,
      updatedAt: cleanSessionText(entry.updatedAt) || cleanSessionText(entry.createdAt),
    });
    if (!byAgent.has(agentId)) byAgent.set(agentId, new Map());
    const members = byAgent.get(agentId);
    for (const sessionId of sessionIds) {
      // 同宿主重复归属不应出现；与框架索引查找及原目录一致，首条胜出。
      if (!members.has(sessionId)) members.set(sessionId, { threadId, title, isHead: sessionId === headSessionId, archived });
    }
  }
  const membersForAgent = (agentId) => byAgent.get(cleanSessionText(agentId)) ?? emptyMembers;
  return {
    version,
    threads,
    membersForAgent,
    find: (agentId, sessionId) => membersForAgent(agentId).get(cleanSessionText(sessionId)),
  };
}

/**
 * 读取共享快照：按文件版本缓存，两文件未变时不重新读取或解析。
 * 快照及其中的 Map 只读；分页以成员表对象身份缓存 SQL 临时表和列表。
 * 索引缺失或不可读时没有成员；归档索引缺失或不可读时沿用未标记归档口径。
 */
export async function readThreadMembershipSnapshot(threadsRoot = THREADS_ROOT) {
  const root = path.resolve(threadsRoot);
  const indexPath = path.join(root, 'index.json');
  const archivePath = path.join(root, 'archive-index.json');
  const readVersions = () => Promise.all([statVersion(indexPath), statVersion(archivePath)]);
  const [indexVersion, archiveVersion] = await readVersions();
  const key = `${indexVersion}|${archiveVersion}`;
  const cached = snapshots.get(root);
  if (cached?.key === key) return cached.snapshot;

  const [indexData, archiveData] = await Promise.all([
    readJsonOrNull(indexPath), readJsonOrNull(archivePath),
  ]);
  const [latestIndex, latestArchive] = await readVersions();
  // 并发装载同一版本时复用已发布的实例；读盘期间发生变化则不写缓存。
  if (latestIndex === indexVersion && latestArchive === archiveVersion) {
    const current = snapshots.get(root);
    if (current?.key === key) return current.snapshot;
    const snapshot = buildSnapshot(indexData, archiveData, key);
    snapshots.set(root, { key, snapshot });
    return snapshot;
  }
  return buildSnapshot(indexData, archiveData);
}

/** 单宿主分页用的成员表（sessionId → 成员），同一快照下引用稳定。 */
export async function readThreadMembership(agentId) {
  return (await readThreadMembershipSnapshot()).membersForAgent(agentId);
}
