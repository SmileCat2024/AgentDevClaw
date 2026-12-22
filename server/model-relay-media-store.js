/**
 * 共享端模型共享媒体存储（ADR-0076）。
 *
 * 每个共享 Key 一个分区（分区 id 由 Key id 派生，改名不改分区，删除 Key 时整区
 * 回收）。对象按内容寻址：`<分区>/objects/<sha256>` 保存原始字节，同名 `.json`
 * 保存 `{ size, mediaType, createdAt }`；上传先落在 `<分区>/uploads/<uploadId>/`，
 * 分片独立写入，合并校验通过后才原子发布为不可变对象。
 *
 * 所有入口都以「当前已鉴权 Key 的分区」为准，调用方不能传入路径；分区 id 与
 * 上传 id 都先过定长十六进制校验，避免路径穿越。
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { APP_CONFIG_ROOT } from './shared/constants.js';
import {
  MEDIA_CHUNK_SIZE, MEDIA_MAX_OBJECT_BYTES, MEDIA_OBJECT_TTL_MS, MEDIA_PER_KEY_STORAGE_BYTES,
  MEDIA_TYPES, MEDIA_UPLOAD_TTL_MS, isValidMediaHash, isValidMediaType, isValidPartitionId,
  isValidUploadId, sniffImageMediaType,
} from './shared/model-relay-media.js';

export const MEDIA_STORE_DIR_NAME = 'model-relay-media';

export class MediaStoreError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'MediaStoreError';
    this.code = code;
    this.status = status;
  }
}

function publicObject(meta) {
  return { hash: meta.hash, size: meta.size, mediaType: meta.mediaType };
}

function chunkCount(size, chunkSize) {
  return Math.ceil(size / chunkSize);
}

function expectedChunkLength(meta, index) {
  const chunks = chunkCount(meta.size, meta.chunkSize);
  return index === chunks - 1 ? meta.size - index * meta.chunkSize : meta.chunkSize;
}

async function writeAtomic(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temp, data);
  await rename(temp, filePath);
}

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export class MediaStore {
  constructor({
    root = join(APP_CONFIG_ROOT, MEDIA_STORE_DIR_NAME),
    objectTtlMs = MEDIA_OBJECT_TTL_MS,
    uploadTtlMs = MEDIA_UPLOAD_TTL_MS,
    storageLimitBytes = MEDIA_PER_KEY_STORAGE_BYTES,
    maxObjectBytes = MEDIA_MAX_OBJECT_BYTES,
    now = () => Date.now(),
  } = {}) {
    this.root = root;
    this.objectTtlMs = objectTtlMs;
    this.uploadTtlMs = uploadTtlMs;
    this.storageLimitBytes = storageLimitBytes;
    this.maxObjectBytes = maxObjectBytes;
    this.now = now;
    this.locks = new Map();
  }

  /** 同一分区的配额检查与发布串行执行，避免并发上传绕过上限或互相覆盖。 */
  async withPartitionLock(partition, fn) {
    const previous = this.locks.get(partition) || Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.catch(() => {});
    this.locks.set(partition, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(partition) === settled) this.locks.delete(partition);
    }
  }

  partitionDir(partition) {
    if (!isValidPartitionId(partition)) {
      throw new MediaStoreError('invalid_partition', 400, 'Invalid media partition');
    }
    return join(this.root, partition);
  }

  objectsDir(partition) {
    return join(this.partitionDir(partition), 'objects');
  }

  uploadsDir(partition) {
    return join(this.partitionDir(partition), 'uploads');
  }

  objectPath(partition, hash) {
    return join(this.objectsDir(partition), hash);
  }

  metaPath(partition, hash) {
    return join(this.objectsDir(partition), `${hash}.json`);
  }

  uploadDir(partition, uploadId) {
    return join(this.uploadsDir(partition), uploadId);
  }

  /** 读取已发布对象的元数据；过期对象视为不存在并顺手清理。对象字节缺失也视为不存在。 */
  async readObjectMeta(partition, hash) {
    if (!isValidMediaHash(hash)) return null;
    const objectPath = this.objectPath(partition, hash);
    const metaPath = this.metaPath(partition, hash);
    const [meta, info] = await Promise.all([readJson(metaPath), stat(objectPath).catch(() => null)]);
    if (!meta || !info || !info.isFile()) return null;
    const age = this.now() - info.mtimeMs;
    if (age > this.objectTtlMs) {
      await Promise.all([rm(objectPath, { force: true }), rm(metaPath, { force: true })]);
      return null;
    }
    return { hash, size: meta.size, mediaType: meta.mediaType, createdAt: meta.createdAt };
  }

  /** 查询当前分区已完成的对象（已完成 = 对象字节与元数据都存在且未过期）。 */
  async query(partition, hashes) {
    await this.purge(partition);
    const present = [];
    for (const hash of hashes) {
      if (await this.readObjectMeta(partition, hash)) present.push(hash);
    }
    return present;
  }

  /** 当前分区已发布对象占用的总字节数。 */
  async usage(partition) {
    const dir = this.objectsDir(partition);
    let entries;
    try {
      entries = await readdir(dir);
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    let total = 0;
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const meta = await readJson(join(dir, entry));
      if (meta && Number.isFinite(meta.size)) total += meta.size;
    }
    return total;
  }

  /** 未完成上传按声明大小预留的字节数（临时上传也计入每 Key 配额）。 */
  async pendingUsage(partition, excludeUploadId = null) {
    const dir = this.uploadsDir(partition);
    let entries;
    try {
      entries = await readdir(dir);
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    let total = 0;
    for (const entry of entries) {
      if (entry === excludeUploadId) continue;
      const meta = await readJson(join(dir, entry, 'meta.json'));
      if (!meta || !Number.isFinite(meta.size)) continue;
      if (this.now() - meta.createdAt > this.uploadTtlMs) continue;
      total += meta.size;
    }
    return total;
  }

  /**
   * 开始一次补传。对象已存在时直接返回完成态（同一分区并发补传在此与 finish 两处
   * 收敛为一个对象）；声明的哈希、大小、类型由服务端在 finish 时最终校验。
   */
  async beginUpload(partition, payload) {
    this.partitionDir(partition);
    return this.withPartitionLock(partition, () => this.beginUploadLocked(partition, payload));
  }

  async beginUploadLocked(partition, { hash, size, mediaType }) {
    if (!isValidMediaHash(hash)) throw new MediaStoreError('invalid_media_hash', 400, 'Invalid media hash');
    if (!isValidMediaType(mediaType)) throw new MediaStoreError('invalid_media_type', 400, 'Unsupported media type');
    if (!Number.isInteger(size) || size <= 0 || size > this.maxObjectBytes) {
      throw new MediaStoreError('invalid_media_size', 413, 'Media size is outside the allowed range');
    }
    await this.purge(partition);
    const existing = await this.readObjectMeta(partition, hash);
    if (existing) {
      if (existing.size !== size) throw new MediaStoreError('size_mismatch', 400, 'Declared size does not match the stored object');
      if (existing.mediaType !== mediaType) throw new MediaStoreError('media_type_mismatch', 400, 'Declared media type does not match the stored object');
      return { complete: true, object: publicObject(existing) };
    }
    const used = (await this.usage(partition)) + (await this.pendingUsage(partition));
    if (used + size > this.storageLimitBytes) {
      throw new MediaStoreError('storage_quota_exceeded', 413, 'Media storage quota for this key is full');
    }
    const uploadId = randomBytes(16).toString('hex');
    const meta = { uploadId, hash, size, mediaType, chunkSize: MEDIA_CHUNK_SIZE,
      chunks: chunkCount(size, MEDIA_CHUNK_SIZE), createdAt: this.now() };
    const dir = this.uploadDir(partition, uploadId);
    await mkdir(join(dir, 'chunks'), { recursive: true });
    await writeFile(join(dir, 'meta.json'), JSON.stringify(meta));
    return { complete: false, uploadId, chunkSize: meta.chunkSize, chunks: meta.chunks };
  }

  async readUploadMeta(partition, uploadId) {
    if (!isValidUploadId(uploadId)) {
      throw new MediaStoreError('invalid_upload_id', 400, 'Invalid upload identifier');
    }
    const dir = this.uploadDir(partition, uploadId);
    const meta = await readJson(join(dir, 'meta.json'));
    if (!meta) throw new MediaStoreError('upload_not_found', 404, 'Upload session not found or expired');
    if (this.now() - meta.createdAt > this.uploadTtlMs) {
      await rm(dir, { recursive: true, force: true });
      throw new MediaStoreError('upload_not_found', 404, 'Upload session not found or expired');
    }
    return { dir, meta };
  }

  /** 写入单个分片；同一 index 重发覆盖旧分片，保持幂等。 */
  async putChunk(partition, uploadId, indexRaw, buffer) {
    const { dir, meta } = await this.readUploadMeta(partition, uploadId);
    const index = Number(indexRaw);
    if (!Number.isInteger(index) || index < 0 || index >= chunkCount(meta.size, meta.chunkSize)) {
      throw new MediaStoreError('invalid_chunk_index', 400, 'Chunk index is outside the upload');
    }
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
    const expected = expectedChunkLength(meta, index);
    if (data.length !== expected) {
      throw new MediaStoreError('invalid_chunk_size', 400, 'Chunk does not match the expected byte length');
    }
    await writeAtomic(join(dir, 'chunks', String(index)), data);
    return { ok: true, index, size: data.length };
  }

  /**
   * 合并分片并发布对象：服务端自行计算内容哈希，核对声明哈希、总大小与图片
   * 类型（按字节头识别）后原子落位；未完成的临时目录在成功或失败后回收。
   */
  async finishUpload(partition, uploadId, payload) {
    this.partitionDir(partition);
    return this.withPartitionLock(partition, () => this.finishUploadLocked(partition, uploadId, payload));
  }

  async finishUploadLocked(partition, uploadId, { hash }) {
    const { dir, meta } = await this.readUploadMeta(partition, uploadId);
    if (hash !== meta.hash) throw new MediaStoreError('hash_mismatch', 400, 'Finish hash does not match the upload');
    const chunks = chunkCount(meta.size, meta.chunkSize);
    for (let i = 0; i < chunks; i++) {
      const info = await stat(join(dir, 'chunks', String(i))).catch(() => null);
      if (!info || !info.isFile() || info.size !== expectedChunkLength(meta, i)) {
        throw new MediaStoreError('incomplete_upload', 409, `Chunk ${i} is missing or incomplete`);
      }
    }
    const mergedPath = join(dir, 'merged.bin');
    const digest = createHash('sha256');
    let total = 0;
    let head = Buffer.alloc(0);
    const handle = await open(mergedPath, 'w');
    try {
      for (let i = 0; i < chunks; i++) {
        const data = await readFile(join(dir, 'chunks', String(i)));
        digest.update(data);
        if (head.length < 16) head = Buffer.concat([head, data.subarray(0, 16 - head.length)]);
        for (let offset = 0; offset < data.length;) {
          const { bytesWritten } = await handle.write(data, offset, data.length - offset, total + offset);
          if (!bytesWritten) throw new MediaStoreError('storage_unavailable', 500, 'Could not merge upload chunks');
          offset += bytesWritten;
        }
        total += data.length;
      }
    } finally {
      await handle.close();
    }
    try {
      if (total !== meta.size) throw new MediaStoreError('size_mismatch', 400, 'Merged size does not match the declared size');
      if (digest.digest('hex') !== meta.hash) throw new MediaStoreError('content_mismatch', 400, 'Content hash does not match the declared hash');
      const sniffed = sniffImageMediaType(head);
      if (!sniffed || !MEDIA_TYPES.includes(sniffed)) throw new MediaStoreError('invalid_media_type', 400, 'Content is not a supported image');
      if (sniffed !== meta.mediaType) throw new MediaStoreError('media_type_mismatch', 400, 'Declared media type does not match the content');
      const existing = await this.readObjectMeta(partition, meta.hash);
      if (existing) {
        await rm(dir, { recursive: true, force: true });
        return { object: publicObject(existing) };
      }
      const used = (await this.usage(partition)) + (await this.pendingUsage(partition, uploadId));
      if (used + meta.size > this.storageLimitBytes) {
        throw new MediaStoreError('storage_quota_exceeded', 413, 'Media storage quota for this key is full');
      }
      const objectPath = this.objectPath(partition, meta.hash);
      const metaPath = this.metaPath(partition, meta.hash);
      await mkdir(dirname(objectPath), { recursive: true });
      const metaTemp = join(dir, 'object-meta.json');
      await writeFile(metaTemp, JSON.stringify({ size: meta.size, mediaType: meta.mediaType, createdAt: this.now() }));
      await rename(mergedPath, objectPath);
      await rename(metaTemp, metaPath);
      // mtime 是保留期判断依据；写成存储时钟而非墙钟，保证注入时钟的场景与生产一致。
      const publishedAt = new Date(this.now());
      await Promise.all([
        utimes(objectPath, publishedAt, publishedAt).catch(() => {}),
        utimes(metaPath, publishedAt, publishedAt).catch(() => {}),
      ]);
      await rm(dir, { recursive: true, force: true });
      return { object: { hash: meta.hash, size: meta.size, mediaType: meta.mediaType } };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async abortUpload(partition, uploadId) {
    if (!isValidUploadId(uploadId)) throw new MediaStoreError('invalid_upload_id', 400, 'Invalid upload identifier');
    await rm(this.uploadDir(partition, uploadId), { recursive: true, force: true });
    return { ok: true };
  }

  /** 读取对象字节供还原；成功读取会刷新保留期（把「被用到」视为续期）。 */
  async getObject(partition, hash, { touch = true } = {}) {
    const meta = await this.readObjectMeta(partition, hash);
    if (!meta) return null;
    let data;
    try {
      data = await readFile(this.objectPath(partition, hash));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (touch) {
      const now = new Date(this.now());
      await Promise.all([
        utimes(this.objectPath(partition, hash), now, now).catch(() => {}),
        utimes(this.metaPath(partition, hash), now, now).catch(() => {}),
      ]);
    }
    return { hash, size: meta.size, mediaType: meta.mediaType, data };
  }

  /** 回收过期对象、孤儿字节与过期上传临时目录。 */
  async purge(partition) {
    const now = this.now();
    const dir = this.objectsDir(partition);
    let entries = [];
    try {
      entries = await readdir(dir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const metaHashes = new Set();
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const hash = entry.slice(0, -'.json'.length);
      if (!isValidMediaHash(hash)) continue;
      metaHashes.add(hash);
      const info = await stat(join(dir, hash)).catch(() => null);
      const metaInfo = await stat(join(dir, entry)).catch(() => null);
      const expired = !info || !metaInfo || now - info.mtimeMs > this.objectTtlMs;
      if (expired) {
        await Promise.all([rm(join(dir, hash), { force: true }), rm(join(dir, entry), { force: true })]);
      }
    }
    for (const entry of entries) {
      if (entry.endsWith('.json') || metaHashes.has(entry)) continue;
      const info = await stat(join(dir, entry)).catch(() => null);
      if (info && now - info.mtimeMs > this.objectTtlMs) await rm(join(dir, entry), { force: true });
    }
    const uploads = this.uploadsDir(partition);
    let uploadEntries = [];
    try {
      uploadEntries = await readdir(uploads);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const uploadId of uploadEntries) {
      const uploadPath = join(uploads, uploadId);
      const meta = await readJson(join(uploadPath, 'meta.json'));
      const info = await stat(uploadPath).catch(() => null);
      const createdAt = meta?.createdAt ?? info?.mtimeMs ?? 0;
      if (now - createdAt > this.uploadTtlMs) await rm(uploadPath, { recursive: true, force: true });
    }
  }

  /** 撤销 Key 时回收整个分区。 */
  async deletePartition(partition) {
    await rm(this.partitionDir(partition), { recursive: true, force: true });
  }
}

export function createMediaStore(options) {
  return new MediaStore(options);
}

// 仅供测试与诊断判断目录是否存在
export async function mediaStoreHasPartition(store, partition) {
  return exists(store.partitionDir(partition));
}
