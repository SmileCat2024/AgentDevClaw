/**
 * image-asset-url.js — 图片库路径 → 浏览器可取地址（叶模块，ESM）。
 *
 * 图片资源按宿主机落盘寻址（ADR-0006/0011）：本地会话的附件取自本机
 * IMAGES_DIR，远程会话的附件在连接对端主机的同名存储里，经 /r/<connId>
 * 资产路由由本机代理转发取回。url 与 path 都是上传宿主机上的引用。
 * 附件必须已落在受管目录：这里只按文件名寻址，目录外的文件取不到
 * （契约见 docs/protocols/image-attachments.md）。
 *
 * 从 chat-renderer 的 imageUrlFromImage 抽出：聊天缩略图与回退草稿的图片
 * 预取校验必须拼出同一个地址，远程前缀规则只保留一份实现。
 */
import { currentRuntimeAgentId } from './orchestration-state.js';

/** 图片库内路径 → 应用内相对地址（只取文件名，库内文件名是内容哈希，唯一）。 */
export function libraryImageUrl(path) {
  return '/protoclaw/images/' + encodeURIComponent(String(path).replace(/\\/g, '/').split('/').pop());
}

/**
 * 应用内相对地址 → 浏览器最终请求地址：远程会话加 `/r/<连接ID>` 资产前缀，
 * 再过部署前缀（子路径部署 / 反向代理）。本地会话两者皆为空，原样返回。
 */
export function resolveImageAssetUrl(path) {
  let resolved = path;
  const remotePrefix = (typeof window.RemoteConnections?.getRemoteAssetPrefix === 'function'
    && typeof currentRuntimeAgentId === 'string')
    ? window.RemoteConnections.getRemoteAssetPrefix(currentRuntimeAgentId)
    : '';
  if (remotePrefix && resolved.startsWith('/protoclaw/images/')) {
    resolved = remotePrefix + resolved;
  }
  return window.__PROTOCLAW_APP_URL__?.(resolved) || resolved;
}
