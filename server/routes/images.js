/**
 * Image attachment storage routes.
 *
 * Host-scoped global resource (ADR-0006): images are persisted under the local
 * user data root, deduped by content hash, and referenced by absolute path in
 * messages — never by page focus or an Agent identity.
 *
 * Remote awareness (ADR-0011): an upload whose agent identity carries the
 * `remote:` namespace is forwarded to the remote host's own upload route, so
 * the returned `path` resolves on the machine the agent runtime actually runs
 * on. The response `url` is rewritten to the /r/<connectionId> asset route so
 * the browser keeps loading previews through this host's proxy.
 *
 * 落盘走框架的 persistImageSnapshot：上传、read_image、MCP 图片与工具产图共用
 * 同一份入库实现，字节相同的图片无论来自哪条路径都落到同一个文件。进对话的
 * 图片必须先入这个目录，界面才取得到（docs/protocols/image-attachments.md）。
 */
import { existsSync, createReadStream, statSync } from 'fs';
import path from 'path';
import { persistImageSnapshot } from '@agentdevjs/core';
import {
  resolveForwardHostTarget,
  readForwardTargetError,
} from '../shared/remote-forward.js';
import {
  getProxyConnectionLookup,
  getProxyRemoteAuthSessions,
  REMOTE_ASSET_ROUTE_PREFIX,
} from '../shared/proxy.js';
import { buildLocalFailureResponse } from '../shared/operation-contract.js';

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
};

const EXT_TO_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ico: 'image/x-icon',
};

/**
 * Forward an upload to the remote host's own image storage (ADR-0011). The
 * message later references the path the remote agent can actually read; the
 * `url` field is rewritten to the /r/<connectionId> asset route so the
 * browser keeps fetching bytes through this host.
 */
async function forwardRemoteImageUpload(res, hostTarget, payload) {
  const authSessions = getProxyRemoteAuthSessions();
  const findConnection = getProxyConnectionLookup();
  const connection = authSessions && findConnection
    ? (typeof findConnection === 'function'
      ? findConnection(hostTarget.connectionId)
      : findConnection.getConnection?.(hostTarget.connectionId))
    : null;
  const requestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  };
  let response;
  try {
    response = connection && authSessions
      ? await authSessions.fetchWithAuth(connection, `${hostTarget.origin}/protoclaw/images/upload`, requestInit)
      : await fetch(`${hostTarget.origin}/protoclaw/images/upload`, requestInit);
  } catch (error) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(buildLocalFailureResponse({
      code: 'transport_unavailable',
      status: 503,
      retryable: true,
      message: 'Remote connection transport is unavailable',
    })));
    return;
  }
  const uploadPayload = await response.json().catch(() => null);
  if (uploadPayload === null || typeof uploadPayload !== 'object') {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(buildLocalFailureResponse({
      code: 'operation_rejected',
      status: 502,
      retryable: false,
      message: `Remote image upload returned an unparseable response body (HTTP ${response.status})`,
    })));
    return;
  }
  // 远程返回的 url 是远程自身的相对路由，改写为本机的 /r/<connId> 资产路由，
  // 与历史渲染的派生寻址共用同一前缀。失败响应原样透传，不产生可用的 path。
  if (typeof uploadPayload.url === 'string' && uploadPayload.url.startsWith('/')) {
    uploadPayload.url = `${REMOTE_ASSET_ROUTE_PREFIX}${hostTarget.connectionId}${uploadPayload.url}`;
  }
  res.writeHead(response.status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(uploadPayload));
}

export function setupImageRoutes(app, { imagesDir }) {
  app.post('/protoclaw/images/upload', async (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      try {
        const { base64, mediaType, source, agentId } = JSON.parse(body);
        if (!base64 || typeof base64 !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Missing or invalid base64' }));
          return;
        }

        // ADR-0011：远程命名空间身份 → 图片必须落在 agent 所在主机（消息中的
        // path 由该机 runtime 按绝对路径读取，跨机路径不可解析）。本地身份
        // 走下方既有落盘路径，行为字节级不动。
        try {
          const hostTarget = resolveForwardHostTarget(typeof agentId === 'string' ? agentId : '');
          if (hostTarget.scope === 'remote') {
            // agentId 只在本机用于连接解析，不进入转发 body。
            return await forwardRemoteImageUpload(res, hostTarget, { base64, mediaType, source });
          }
        } catch (error) {
          res.writeHead(readForwardTargetError(error), { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(buildLocalFailureResponse(error)));
          return;
        }

        const mime = mediaType || 'image/png';
        const ext = MIME_TO_EXT[mime] || 'png';

        // 入库与 read_image / MCP 图片共用同一份实现：按内容哈希命名，库内已有
        // 字节一致的文件时不重写，所以重复上传不会多占空间。扩展名沿用本路由
        // 原有约定（未知类型按 png、SVG 保留 .svg），响应字段与路径不变。
        const snapshot = persistImageSnapshot({
          storageDir: imagesDir,
          data: Buffer.from(base64, 'base64'),
          ext,
        });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          path: snapshot.path,
          mediaType: mime,
          source: source || `image.${ext}`,
          size: snapshot.size,
          url: `/protoclaw/images/${snapshot.filename}`,
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message || 'Upload failed' }));
      }
    });
  });

  // Serve stored images for frontend preview
  app.get('/protoclaw/images/:filename', (req, res) => {
    const filename = path.basename(req.params.filename);
    // Prevent path traversal
    if (filename !== req.params.filename || filename.includes('..')) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid filename' }));
      return;
    }
    const filePath = path.join(imagesDir, filename);
    if (!existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Image not found' }));
      return;
    }
    const ext = path.extname(filename).slice(1);
    const mimeEntry = Object.entries(MIME_TO_EXT).find(([, e]) => e === ext);
    const mime = mimeEntry ? mimeEntry[0] : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
    createReadStream(filePath).pipe(res);
  });

  // Serve a local image by filesystem path (Markdown 里的本机绝对/相对路径图片经
  // 前端改写后走这里)。base 用于解析相对 path（会话工作目录），绝对 path 直接读。
  // 按设计不做目录白名单：能读到 Claw 主机上的文件就返回，读不到即 404。鉴权由
  // 全局 authMiddleware 统一负责（访问保护开启时要求登录 Cookie）。
  app.get('/protoclaw/local-image', (req, res) => {
    const rawPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    const rawBase = typeof req.query.base === 'string' ? req.query.base.trim() : '';
    if (!rawPath) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Missing path' }));
      return;
    }
    let filePath;
    if (path.isAbsolute(rawPath)) {
      filePath = path.normalize(rawPath);
    } else if (rawBase && path.isAbsolute(rawBase)) {
      filePath = path.resolve(rawBase, rawPath);
    } else {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Relative path requires an absolute base' }));
      return;
    }
    let stat;
    try {
      stat = statSync(filePath);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Image not found' }));
      return;
    }
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const mime = EXT_TO_MIME[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Cache-Control': 'private, max-age=0, must-revalidate',
      // 任意本地文件直接访问时的兜底：禁止 SVG 等主动内容在本站源下执行脚本，
      // 作为 <img> 子资源加载不受影响。
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    createReadStream(filePath).on('error', () => {
      if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.destroy();
    }).pipe(res);
  });
}
