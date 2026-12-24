/**
 * 模型共享媒体托管的协议常量、引用格式与图片类型识别（ADR-0076）。
 *
 * 使用端（远程模型适配器）和共享端（媒体路由、上游转发前还原）共用这一份
 * 定义，保证引用格式、哈希规则、分片大小与限额口径一致。
 */

import { MODEL_API_PATH } from './model-relay-config.js';

export { MODEL_API_PATH };

/** 媒体托管协议版本；模型目录声明与请求头必须携带同一个值。 */
export const MEDIA_PROTOCOL_VERSION = 1;

/** 目录能力与媒体接口共用的版本请求头。 */
export const MEDIA_VERSION_HEADER = 'x-claw-media-version';

/** 单个分片请求的字节上限，也是分片划分的固定大小。 */
export const MEDIA_CHUNK_SIZE = 1024 * 1024;

/** 单个图片对象的字节上限（临时上传与最终对象都受它约束）。 */
export const MEDIA_MAX_OBJECT_BYTES = 20 * 1024 * 1024;

/** 每把 Key 分区可保存的对象总字节数。 */
export const MEDIA_PER_KEY_STORAGE_BYTES = 512 * 1024 * 1024;

/** 单次请求还原后的图片总字节数（按引用出现次数累计）。 */
export const MEDIA_MAX_REQUEST_BYTES = 32 * 1024 * 1024;

/** 媒体对象自最后一次还原起保留的时长；过期后由查询/上传时的清理回收。 */
export const MEDIA_OBJECT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 未完成上传的临时目录保留时长。 */
export const MEDIA_UPLOAD_TTL_MS = 60 * 60 * 1000;

/** 一次批量查询最多携带的哈希数。 */
export const MEDIA_MAX_QUERY_HASHES = 512;

/** 首版支持的图片 MIME 类型。 */
export const MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const PARTITION_PATTERN = /^[a-f0-9]{16}$/;
const UPLOAD_ID_PATTERN = /^[a-f0-9]{32}$/;
const MEDIA_REF_MARKER = MODEL_API_PATH + '/media/';

export function isValidMediaHash(value) {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

export function isValidMediaType(value) {
  return MEDIA_TYPES.includes(value);
}

/** Key 分区标识（由 Key id 派生）与上传 id 只接受定长十六进制，杜绝路径穿越。 */
export function isValidPartitionId(value) {
  return typeof value === 'string' && PARTITION_PATTERN.test(value);
}

export function isValidUploadId(value) {
  return typeof value === 'string' && UPLOAD_ID_PATTERN.test(value);
}

/**
 * 构造托管引用。入参是模型 API 基地址（已含 `MODEL_API_PATH`，即
 * `origin + '/model-api/v1'`），引用为 `<基地址>/media/<sha256>`：框架可表达的
 * 普通 HTTP(S) URL，使用端把它写进图片的 `url` 字段，共享端只在原生图片字段里
 * 识别带本服务媒体路径的引用。
 */
export function buildMediaReference(apiBaseUrl, hash) {
  return `${String(apiBaseUrl).replace(/\/+$/, '')}/media/${hash}`;
}

/**
 * 判断一个图片字段值是否为本服务的托管引用。
 *
 * 返回：
 * - `{ kind: 'reference', hash }` 格式完整、路径以 `MODEL_API_PATH + '/media/'` 结尾且哈希合法
 * - `{ kind: 'invalid' }` 路径带本服务媒体标记但结构不合法（带查询、凭证、非小写哈希或多余段）
 * - `{ kind: 'external' }` 普通外部 URL / 非 HTTP(S) 地址，原样透传
 *
 * 共享端不校验主机名：反向代理可能改写 Host，引用是否可用由「分区里有没有
 * 这个哈希的对象」决定；哈希标识内容，不授予访问权。
 */
export function parseMediaReference(value) {
  if (typeof value !== 'string' || !value) return { kind: 'external' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { kind: 'external' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'external' };
  const markerIndex = url.pathname.lastIndexOf(MEDIA_REF_MARKER);
  if (markerIndex === -1) return { kind: 'external' };
  const prefix = url.pathname.slice(0, markerIndex);
  const hash = url.pathname.slice(markerIndex + MEDIA_REF_MARKER.length);
  // 反向代理子路径可能含百分号编码字符（空格、非 ASCII），与 normalizeRemoteModelOrigin
  // 保留的 pathname 口径一致：允许常见 URL 路径字符，只拦穿越段。
  const prefixOk = prefix === ''
    || (prefix.startsWith('/') && !prefix.includes('..') && /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(prefix));
  if (!prefixOk || url.username || url.password || url.search || url.hash || !HASH_PATTERN.test(hash)) {
    return { kind: 'invalid' };
  }
  return { kind: 'reference', hash };
}

/** 按文件头字节识别图片类型；无法识别返回 null。 */
export function sniffImageMediaType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const b = buffer;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  return null;
}

/** 由 data URI 前缀推断媒体类型；用于还原时保持与对象元数据一致。 */
export function toMediaDataUri(mediaType, base64) {
  return `data:${mediaType};base64,${base64}`;
}
