/**
 * 使用端远程 Claw 模型适配器（ADR-0076）。
 *
 * 包装远程预设的原生 LLM：在 `chat()` 内先准备好本次请求实际会发给视觉
 * 模型的本地图片——按内容哈希去重、向当前共享端与当前 Key 分区批量确认
 * 缺失对象、只补传缺失项（分片独立请求、可幂等重发），全部确认后只在本次
 * 请求的副本里把本地图片替换成托管引用，再交给原生适配器编译、gzip、发送。
 *
 * 不改会话、不改原图、不维护本地上传账本；任何一步失败都明确抛错，不回退
 * 到内联 base64，也不会发出正式模型请求。
 */

import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import {
  MEDIA_CHUNK_SIZE, MEDIA_MAX_QUERY_HASHES, MEDIA_PROTOCOL_VERSION, MEDIA_VERSION_HEADER,
  buildMediaReference, isValidMediaHash, isValidMediaType, sniffImageMediaType,
} from './shared/model-relay-media.js';

export class RemoteMediaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RemoteMediaError';
    this.code = code;
  }
}

class TransientMediaError extends Error {}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason !== undefined) throw reason;
  throw new DOMException('This operation was aborted', 'AbortError');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function isAbort(error, signal) {
  return signal?.aborted || error?.name === 'AbortError';
}

function isExplicitHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function responseError(status, data) {
  const code = typeof data?.error?.code === 'string' ? data.error.code : '';
  const detail = typeof data?.error?.message === 'string' ? data.error.message : '';
  if (status === 429 || status >= 500) {
    return new TransientMediaError(detail || `HTTP ${status}`);
  }
  if (code === 'media_hosting_disabled') {
    return new RemoteMediaError('media_hosting_disabled', 'Media hosting is disabled on the shared host');
  }
  if (code === 'media_version_unsupported') {
    return new RemoteMediaError('media_version_unsupported',
      `Incompatible media hosting protocol version on the shared host: ${detail || code}`);
  }
  if (code === 'sharing_disabled') {
    return new RemoteMediaError('sharing_disabled', 'Model sharing is disabled on the shared host');
  }
  if (status === 401) {
    return new RemoteMediaError('media_key_rejected', 'The shared host did not accept this API Key for media hosting');
  }
  if (status === 403) {
    return new RemoteMediaError(code || 'media_forbidden', detail || 'Media hosting is not allowed for this key');
  }
  if (code) {
    // 带本协议错误码（如 upload_not_found）时保留业务错误码，交给调用方处理
    return new RemoteMediaError(code, detail || `Media hosting request failed (${code})`);
  }
  if (status === 404 || status === 405) {
    return new RemoteMediaError('media_hosting_unsupported', 'The shared host does not support media hosting');
  }
  return new RemoteMediaError('media_request_rejected',
    `Media hosting request failed: ${detail || `HTTP ${status}`}`);
}

/**
 * 读取本地图片元数据：按内容流式计算哈希与大小，只保留头部字节用于识别
 * 图片类型；之后补传时再按分片从磁盘读取，不把整张图长期留在内存。
 */
async function analyzeLocalImage(img, index, signal) {
  throwIfAborted(signal);
  if (typeof img.base64 === 'string' && img.base64) {
    const bytes = Buffer.from(img.base64, 'base64');
    if (bytes.length) {
      return { hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length,
        head: bytes.subarray(0, 16), bytes };
    }
  }
  if (img.path) {
    let handle;
    try {
      handle = await open(img.path, 'r');
    } catch {
      throw new RemoteMediaError('media_source_missing',
        `Cannot upload image ${describeImage(img, index)}: the local file is missing or unreadable`);
    }
    try {
      const digest = createHash('sha256');
      const head = Buffer.alloc(16);
      let headLength = 0;
      let size = 0;
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        throwIfAborted(signal);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        const chunk = buffer.subarray(0, bytesRead);
        digest.update(chunk);
        if (headLength < head.length) {
          const take = Math.min(head.length - headLength, bytesRead);
          chunk.copy(head, headLength, 0, take);
          headLength += take;
        }
        size += bytesRead;
      }
      if (!size) {
        throw new RemoteMediaError('media_source_missing',
          `Cannot upload image ${describeImage(img, index)}: the local file is empty`);
      }
      return { hash: digest.digest('hex'), size, head: head.subarray(0, headLength), path: img.path };
    } catch (error) {
      if (error instanceof RemoteMediaError || isAbort(error, signal)) throw error;
      throw new RemoteMediaError('media_source_missing',
        `Cannot upload image ${describeImage(img, index)}: the local file is missing or unreadable`);
    } finally {
      await handle.close();
    }
  }
  throw new RemoteMediaError('media_source_missing',
    `Cannot upload image ${describeImage(img, index)}: no local data is available`);
}

async function readFileChunk(handle, offset, length) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
    if (!bytesRead) {
      throw new RemoteMediaError('media_source_missing',
        'Cannot upload image: the local file changed while uploading');
    }
    read += bytesRead;
  }
  return buffer;
}

function describeImage(img, index) {
  return img.source || img.path || `#${index + 1}`;
}

function mediaTypeFor(img, head, index) {
  const sniffed = sniffImageMediaType(head);
  if (sniffed && isValidMediaType(sniffed)) return sniffed;
  if (isValidMediaType(img.mediaType)) return img.mediaType;
  throw new RemoteMediaError('media_type_unsupported',
    `Cannot host image ${describeImage(img, index)}: unsupported media type ${img.mediaType || '(unknown)'}`);
}

function linkRequestSignal(signal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener?.('abort', onAbort, { once: true });
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(new DOMException('Media request timed out', 'TimeoutError')), timeoutMs)
    : null;
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    },
  };
}

async function requestMedia(ctx, method, path, { json, body, signal }) {
  throwIfAborted(signal);
  const headers = {
    Authorization: `Bearer ${ctx.apiKey}`,
    [MEDIA_VERSION_HEADER]: String(MEDIA_PROTOCOL_VERSION),
  };
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  if (body !== undefined) headers['Content-Type'] = 'application/octet-stream';
  // 单条媒体请求自带上限：超时按暂时性故障重试；调用方取消仍然直接中止。
  const link = linkRequestSignal(signal, ctx.timeoutMs);
  let response;
  let data = null;
  try {
    try {
      response = await ctx.fetchImpl(`${ctx.baseUrl}/media${path}`, {
        method,
        headers,
        ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
        ...(body !== undefined ? { body } : {}),
        redirect: 'error',
        signal: link.signal,
      });
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      if (link.signal.aborted) throw new TransientMediaError('Media request timed out');
      throw new TransientMediaError(error?.message || 'Network error while preparing media');
    }
    try {
      data = await response.json();
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      if (link.signal.aborted && !signal?.aborted) {
        throw new TransientMediaError('Media request timed out while reading the response');
      }
    }
  } finally {
    link.cleanup();
  }
  if (!response.ok) {
    // 旧共享端没有媒体路由时返回非 JSON 的 404/405；带本协议错误码的 404
    // （例如 upload_not_found）按业务错误交给调用方处理。
    if ((response.status === 404 || response.status === 405) && !data?.error?.code) {
      throw new RemoteMediaError('media_hosting_unsupported', 'The shared host does not support media hosting');
    }
    throw responseError(response.status, data);
  }
  if (!data || typeof data !== 'object') {
    throw new RemoteMediaError('media_protocol_invalid', 'The shared host returned an invalid media hosting response');
  }
  if (data.version !== MEDIA_PROTOCOL_VERSION) {
    throw new RemoteMediaError('media_version_unsupported',
      `Incompatible media hosting protocol version on the shared host (got ${String(data.version)})`);
  }
  return data;
}

async function withTransientRetry(ctx, operation, signal) {
  let lastError;
  for (let attempt = 0; attempt <= ctx.retries; attempt++) {
    throwIfAborted(signal);
    try {
      return await operation();
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      if (!(error instanceof TransientMediaError)) throw error;
      lastError = error;
      if (attempt < ctx.retries) await sleep(ctx.retryDelayMs * (attempt + 1), signal);
    }
  }
  throw new RemoteMediaError('media_retries_exhausted',
    `Media hosting did not respond after ${ctx.retries + 1} attempts: ${lastError?.message || 'temporary failure'}`);
}

async function queryPresent(ctx, hashes, signal) {
  const present = new Set();
  // 共享端单次查询上限 512：长会话里的图片哈希按批确认，避免整次调用因数量超限失败
  for (let start = 0; start < hashes.length; start += MEDIA_MAX_QUERY_HASHES) {
    const batch = hashes.slice(start, start + MEDIA_MAX_QUERY_HASHES);
    const data = await withTransientRetry(ctx, () => requestMedia(ctx, 'POST', '/query', {
      json: { hashes: batch }, signal,
    }), signal);
    const requested = new Set(batch);
    if (!Array.isArray(data.present) || data.present.some((hash) => !isValidMediaHash(hash) || !requested.has(hash))) {
      throw new RemoteMediaError('media_protocol_invalid', 'The shared host returned an invalid media query response');
    }
    for (const hash of data.present) present.add(hash);
  }
  return present;
}

async function uploadObject(ctx, object, signal) {
  const begin = await withTransientRetry(ctx, () => requestMedia(ctx, 'POST', '/uploads', {
    json: { hash: object.hash, size: object.size, mediaType: object.mediaType }, signal,
  }), signal);
  if (begin.complete === true) {
    if (begin.object?.hash !== object.hash) {
      throw new RemoteMediaError('media_protocol_invalid', 'The shared host returned an invalid media upload response');
    }
    return;
  }
  const { uploadId, chunkSize, chunks } = begin;
  if (typeof uploadId !== 'string' || !/^[a-f0-9]{32}$/.test(uploadId)
    || !Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize > MEDIA_CHUNK_SIZE
    || chunks !== Math.ceil(object.size / chunkSize)) {
    throw new RemoteMediaError('media_protocol_invalid', 'The shared host returned an invalid media upload plan');
  }
  const abort = async () => {
    try {
      await requestMedia(ctx, 'DELETE', `/uploads/${uploadId}`, { signal: undefined });
    } catch { /* 临时目录过期后也会被回收；中止失败不掩盖原始错误 */ }
  };
  let handle = null;
  try {
    if (!object.bytes) {
      try {
        handle = await open(object.path, 'r');
      } catch {
        throw new RemoteMediaError('media_source_missing',
          'Cannot upload image: the local file is missing or unreadable');
      }
    }
    for (let index = 0; index < chunks; index++) {
      const start = index * chunkSize;
      const length = Math.min(object.size - start, chunkSize);
      const chunk = object.bytes
        ? object.bytes.subarray(start, start + length)
        : await readFileChunk(handle, start, length);
      await withTransientRetry(ctx, () => requestMedia(ctx, 'PUT', `/uploads/${uploadId}/chunks/${index}`, {
        body: chunk, signal,
      }), signal);
    }
    let finish;
    try {
      finish = await withTransientRetry(ctx, () => requestMedia(ctx, 'POST', `/uploads/${uploadId}/finish`, {
        json: { hash: object.hash }, signal,
      }), signal);
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      // finish 已被受理但响应丢失后重试会得到 upload_not_found：以查询为准判断对象是否已发布
      if (error instanceof RemoteMediaError && error.code === 'upload_not_found') {
        const present = await queryPresent(ctx, [object.hash], signal);
        if (present.has(object.hash)) return;
      }
      throw error;
    }
    if (finish.object?.hash !== object.hash) {
      throw new RemoteMediaError('media_protocol_invalid', 'The shared host returned an invalid media publish response');
    }
  } catch (error) {
    if (!isAbort(error, signal)) await abort();
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * 准备本次调用的消息副本：把所有会随本次请求发送的本地图片替换为已确认的
 * 托管引用。没有本地图片时不产生任何媒体请求。
 */
export async function prepareMediaMessages(messages, options) {
  const { ctx, vision, signal } = options;
  if (!vision) return messages;
  throwIfAborted(signal);
  const localImages = [];
  const imageHashes = new Map();
  for (let m = 0; m < messages.length; m++) {
    const message = messages[m];
    if (!Array.isArray(message?.images) || !message.images.length) continue;
    for (let i = 0; i < message.images.length; i++) {
      throwIfAborted(signal);
      const img = message.images[i];
      if (!img || isExplicitHttpUrl(img.url)) continue;
      if (!img.path && !(typeof img.base64 === 'string' && img.base64)) continue;
      const analyzed = await analyzeLocalImage(img, i, signal);
      const mediaType = mediaTypeFor(img, analyzed.head, i);
      localImages.push({ img, hash: analyzed.hash });
      if (!imageHashes.has(analyzed.hash)) {
        imageHashes.set(analyzed.hash, {
          hash: analyzed.hash, size: analyzed.size, mediaType,
          ...(analyzed.bytes ? { bytes: analyzed.bytes } : { path: analyzed.path }),
        });
      }
    }
  }
  if (!localImages.length) return messages;
  const unique = [...imageHashes.values()];
  const present = await queryPresent(ctx, unique.map((item) => item.hash), signal);
  const missing = unique.filter((item) => !present.has(item.hash));
  // 同一请求内按哈希顺序补传，保证服务端看到确定的顺序；缺失项之外不重复上传
  missing.sort((a, b) => a.hash.localeCompare(b.hash));
  for (const object of missing) {
    throwIfAborted(signal);
    await uploadObject(ctx, object, signal);
  }
  const localByImage = new Map(localImages.map((entry) => [entry.img, entry.hash]));
  return messages.map((message) => {
    if (!Array.isArray(message?.images) || !message.images.length) return message;
    const images = message.images.map((img) => {
      const hash = localByImage.get(img);
      if (!hash) return img;
      const object = imageHashes.get(hash);
      return {
        url: buildMediaReference(ctx.baseUrl, hash),
        mediaType: object.mediaType,
        ...(img.source !== undefined ? { source: img.source } : {}),
      };
    });
    return { ...message, images };
  });
}

/**
 * 包装远程 Claw 预设的原生 LLM 客户端。
 *
 * @param {{ chat: Function, modelName?: string }} inner 原生 LLM 客户端
 * @param {{ baseUrl: string, apiKey: string, vision?: boolean, fetchImpl?: Function, retries?: number, retryDelayMs?: number }} options
 */
export function createRemoteMediaLLM(inner, options) {
  const ctx = {
    baseUrl: String(options.baseUrl).replace(/\/+$/, ''),
    apiKey: options.apiKey,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    retries: Number.isInteger(options.retries) && options.retries >= 0 ? options.retries : 2,
    retryDelayMs: Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0 ? options.retryDelayMs : 200,
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 60_000,
  };
  const vision = options.vision === true;
  const wrapper = {
    get modelName() {
      return inner.modelName;
    },
    async chat(messages, tools, chatOptions) {
      const prepared = await prepareMediaMessages(messages, { ctx, vision, signal: chatOptions?.signal });
      return inner.chat(prepared, tools, chatOptions);
    },
  };
  // 装配层（tuneMirrorLLM 等）按 hasOwnProperty 探测可调优实例字段：包装器转发这些碰口到内层实例
  for (const key of ['maxRetries', 'deadlineMs', 'firstTokenDeadlineMs', 'maxTokens',
    'thinkingEffort', 'thinkingBudgetTokens', 'thinkingKeepTurns', 'providerOptions']) {
    if (Object.prototype.hasOwnProperty.call(inner, key)) {
      Object.defineProperty(wrapper, key, {
        enumerable: true,
        configurable: true,
        get() { return inner[key]; },
        set(value) { inner[key] = value; },
      });
    }
  }
  return wrapper;
}
