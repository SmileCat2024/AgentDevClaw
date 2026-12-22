/**
 * 共享端在转发上游前还原托管引用（ADR-0076 D3/D4）。
 *
 * 只在约定的原生图片字段里识别本服务保留的引用，不在文本中做全局替换；
 * 普通外部 URL 原样透传。引用缺失（含属于其他 Key 分区——对当前分区而言
 * 同样是缺失）、格式不合法或展开后总大小超限时，在调用上游前整体拒绝，
 * 不把不完整请求发出去。
 */

import { parseMediaReference, toMediaDataUri } from './shared/model-relay-media.js';

export class MediaReferenceError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'MediaReferenceError';
    this.code = code;
    this.status = status;
  }
}

/**
 * @param {object} body 原生请求体（就地改写图片字段）
 * @param {'messages'|'chat'|'responses'} surface 请求格式
 * @param {{ partition: string, store: import('./model-relay-media-store.js').MediaStore, maxTotalBytes: number }} options
 */
export async function restoreHostedMedia(body, surface, { partition, store, maxTotalBytes }) {
  const cache = new Map();
  let restored = 0;
  let expandedBytes = 0;

  async function objectFor(value) {
    const parsed = parseMediaReference(value);
    if (parsed.kind === 'external') return null;
    if (parsed.kind === 'invalid') {
      throw new MediaReferenceError('invalid_media_reference', 400, 'Hosted media reference is malformed');
    }
    let object = cache.get(parsed.hash);
    if (!object) {
      object = await store.getObject(partition, parsed.hash, { touch: true });
      if (!object) {
        throw new MediaReferenceError('media_unavailable', 409, 'Hosted media is missing or unavailable to this key');
      }
      cache.set(parsed.hash, object);
    }
    expandedBytes += object.size;
    if (expandedBytes > maxTotalBytes) {
      throw new MediaReferenceError('media_expansion_limit', 413, 'Restored media exceeds the per-request size limit');
    }
    restored += 1;
    return object;
  }

  async function restoreAnthropicBlock(block) {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'image' && block.source?.type === 'url' && typeof block.source.url === 'string') {
      const object = await objectFor(block.source.url);
      if (object) {
        block.source = { type: 'base64', media_type: object.mediaType, data: object.data.toString('base64') };
      }
      return;
    }
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      for (const nested of block.content) await restoreAnthropicBlock(nested);
    }
  }

  async function restoreUrlField(part) {
    if (!part || typeof part !== 'object') return;
    if (typeof part.image_url === 'string') {
      const object = await objectFor(part.image_url);
      if (object) part.image_url = toMediaDataUri(object.mediaType, object.data.toString('base64'));
      return;
    }
    if (part.image_url && typeof part.image_url === 'object' && typeof part.image_url.url === 'string') {
      const object = await objectFor(part.image_url.url);
      if (object) part.image_url = { ...part.image_url, url: toMediaDataUri(object.mediaType, object.data.toString('base64')) };
    }
  }

  if (surface === 'messages') {
    for (const message of Array.isArray(body?.messages) ? body.messages : []) {
      if (!message || !Array.isArray(message.content)) continue;
      for (const block of message.content) await restoreAnthropicBlock(block);
    }
  } else if (surface === 'chat') {
    for (const message of Array.isArray(body?.messages) ? body.messages : []) {
      if (!message || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part?.type === 'image_url') await restoreUrlField(part);
      }
    }
  } else if (surface === 'responses') {
    for (const item of Array.isArray(body?.input) ? body.input : []) {
      if (!item) continue;
      // 约定的图片位置：消息 content 数组，以及原生 function_call_output 的输出数组
      const lists = [];
      if (Array.isArray(item.content)) lists.push(item.content);
      if (item.type === 'function_call_output' && Array.isArray(item.output)) lists.push(item.output);
      for (const parts of lists) {
        for (const part of parts) {
          if (part?.type === 'input_image') await restoreUrlField(part);
        }
      }
    }
  }

  return { restored, expandedBytes };
}
