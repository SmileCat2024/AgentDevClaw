/**
 * Local image route tests: GET /protoclaw/local-image?path=...&base=...
 *
 * 前端把 Markdown 里的本机图片路径改写为该路由地址；服务端按绝对 path 读取，
 * 相对 path 以 base（会话工作目录）解析。这里用真实临时的文件验证：
 *   1. 绝对路径、相对路径 + base 都能取回原字节与对应 MIME；
 *   2. 带空格与中文的路径经 URL 编码后可用；
 *   3. 缺 path / 相对路径缺 base → 400，文件或目录不存在 → 404；
 *   4. 响应带私有缓存与主动内容沙箱头。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { listenHttp } from '../local-features/http-test-listener.mjs';
import { setupImageRoutes } from '../server/routes/images.js';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('local image route', () => {
  let tempDir;
  let imagesDir;
  let server;
  let baseUrl;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'claw-local-image-'));
    imagesDir = join(tempDir, 'images');
    mkdirSync(imagesDir);
    writeFileSync(join(tempDir, 'picture.png'), Buffer.from(PNG_BASE64, 'base64'));
    writeFileSync(join(tempDir, '我的 照片.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const app = express();
    setupImageRoutes(app, { imagesDir });
    server = await listenHttp(app);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const get = (pathValue, base) => {
    const query = `path=${encodeURIComponent(pathValue)}${base ? `&base=${encodeURIComponent(base)}` : ''}`;
    return fetch(`${baseUrl}/protoclaw/local-image?${query}`);
  };

  it('serves an absolute path with its mime and private cache headers', async () => {
    const res = await get(join(tempDir, 'picture.png'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('base64'), PNG_BASE64);
    assert.equal(res.headers.get('cache-control'), 'private, max-age=0, must-revalidate');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  });

  it('resolves a relative path against the base directory', async () => {
    const res = await get('picture.png', tempDir);
    assert.equal(res.status, 200);
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('base64'), PNG_BASE64);
  });

  it('handles spaces and unicode in the encoded path', async () => {
    const res = await get(join(tempDir, '我的 照片.jpg'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
  });

  it('rejects a missing path or a relative path without a base', async () => {
    const missing = await fetch(`${baseUrl}/protoclaw/local-image`);
    assert.equal(missing.status, 400);
    const relative = await get('picture.png');
    assert.equal(relative.status, 400);
  });

  it('answers 404 for missing files and directories', async () => {
    const absent = await get(join(tempDir, 'missing.png'));
    assert.equal(absent.status, 404);
    const directory = await get(tempDir);
    assert.equal(directory.status, 404);
  });
});
