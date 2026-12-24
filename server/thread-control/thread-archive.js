/**
 * Thread Archive Index — 线程归档标记（Claw 侧叠加域）
 *
 * 归档是「用户宣告一项工作结束」的收纳语义（Q11：线程层标记、成员会话
 * 数据不动、视图按所属线程归档态折叠），属于产品 filing 概念而非连续性
 * 锚点概念——因此落在本层而非框架 WorkThreadRecord。存储为 threads 根下
 * 的 archive-index.json（threadId → archivedAt），原子写 + 串行锁，
 * 与框架 store 的 revision 乐观并发互不干扰。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

export class ThreadArchiveIndex {
  #snapshot = null;
  #loading = null;
  #writeGeneration = 0;

  /** @param {{ rootDir: string }} options */
  constructor({ rootDir }) {
    if (!rootDir) throw new Error('ThreadArchiveIndex requires rootDir');
    this.rootDir = rootDir;
    this.indexPath = path.join(rootDir, 'archive-index.json');
    this._lock = Promise.resolve();
  }

  async _read() {
    try {
      const raw = await fsp.readFile(this.indexPath, 'utf8');
      const data = JSON.parse(raw);
      return data?.threads && typeof data.threads === 'object' ? data.threads : {};
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      throw err;
    }
  }

  async #fileVersion() {
    try {
      const { dev, ino, size, mtimeNs, ctimeNs } = await fsp.stat(this.indexPath, { bigint: true });
      return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async #readSnapshot() {
    // 热路径每次核对文件版本，不用 TTL，也不把一次调度扫描中的归档状态冻结。
    // 带文件身份是为了识别内容等长、mtime 相同的原子替换。
    const generation = this.#writeGeneration;
    const version = await this.#fileVersion();
    if (version === null) return {};
    if (this.#snapshot?.version === version) return this.#snapshot.entries;
    if (this.#loading?.version === version && this.#loading.generation === generation) {
      return this.#loading.promise;
    }

    const promise = (async () => {
      const entries = await this._read();
      const latest = await this.#fileVersion();
      // 与写入重叠的读取可以返回它读到的快照，但不能把它发布为当前缓存。
      if (version === latest && generation === this.#writeGeneration) {
        this.#snapshot = { version, entries };
      }
      return entries;
    })();
    this.#loading = { generation, version, promise };
    try {
      return await promise;
    } finally {
      if (this.#loading?.promise === promise) this.#loading = null;
    }
  }

  async _write(entries) {
    await fsp.mkdir(this.rootDir, { recursive: true });
    const tmp = `${this.indexPath}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, threads: entries }, null, 2));
    await fsp.rename(tmp, this.indexPath);
    this.#snapshot = null;
    this.#writeGeneration++;
  }

  async _mutate(fn) {
    const prev = this._lock;
    let release;
    this._lock = new Promise((resolve) => { release = resolve; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** @returns {Promise<Record<string, { archivedAt: number }>>} */
  async list() {
    return this._read();
  }

  async isArchived(threadId) {
    // 仅点查共享缓存；list() 和写事务保留各自可变的独立副本。
    const entries = await this.#readSnapshot();
    return Boolean(entries[threadId]);
  }

  /**
   * 归档拒收的统一事实（单一判定点，四个入口共享）：
   * 归档线程的 runtime 已停且无投递触发点，指令入箱只会在 unarchive 前
   * 永久滞留——与 closed 同为「线程域禁入」的客观事实，不是状态窗口裁决。
   * @returns {Promise<{ code: 'thread_archived', status: 409 } | null>}
   *   未归档返回 null；message 由各入口按自己的呈现层拼装。
   */
  async resolveCommandRejection(threadId) {
    if (!(await this.isArchived(threadId))) return null;
    return { code: 'thread_archived', status: 409 };
  }

  /** 幂等：已归档时保留时间戳，并允许更新清理结果。archivedAt 仅在
   *  首次写入时生效（迁移补记历史归档时间；已存在条目不覆盖）。 */
  async archive(threadId, options = {}) {
    return this._mutate(async () => {
      const entries = await this._read();
      const initialArchivedAt = Number(options.archivedAt);
      const existing = entries[threadId]
        || { archivedAt: Number.isFinite(initialArchivedAt) && initialArchivedAt > 0 ? initialArchivedAt : Date.now() };
      if (options.decision !== undefined) existing.decision = options.decision;
      if (options.cleanup !== undefined) existing.cleanup = options.cleanup;
      entries[threadId] = existing;
      await this._write(entries);
      return existing;
    });
  }

  /** 幂等：未归档时无操作。 */
  async unarchive(threadId) {
    return this._mutate(async () => {
      const entries = await this._read();
      if (entries[threadId]) {
        delete entries[threadId];
        await this._write(entries);
      }
      return null;
    });
  }
}
