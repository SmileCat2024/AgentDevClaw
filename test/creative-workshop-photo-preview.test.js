import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { isWithImagesResult } from '@agentdevjs/core';
import { createReadImageTool } from '@agentdevjs/image-reader-feature';
import { workshopFeature } from '../prebuilt-agents/official/creative-workshop/workshop-feature.js';
import { setupImageRoutes } from '../server/routes/images.js';
import { closeListener, listenHttp } from '../local-features/http-test-listener.mjs';

/**
 * 工具产图的寻址链（docs/protocols/image-attachments.md）：photo_preview 产出的
 * 图片先入宿主图片库，再以库内路径进对话，界面按文件名经 /protoclaw/images/
 * 取回。工坊引擎用桩（不依赖 PhotoCraft CLI）；图片库、上传路由、取图路由与
 * read_image 都是真实实现。
 */

// PNG 1x1 transparent pixel（与 remote-images.test.js 同一份样本）
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');
// 库内文件名 = sha256(字节的 base64 文本) 前 32 位十六进制 + 扩展名。这条命名
// 约定由上传、read_image、MCP 图片、工具产图共用，固定值把它钉死：任何一方
// 改了算法，跨来源去重都会失效，这里应当失败。
const PNG_NAME = 'abbd4841ba31f4d7195c0bae44b30cbe.png';
const ENGINE_ORIGIN = 'http://workshop-engine.test';

/** 真实图片库 + 真实图片路由；工坊引擎的 preview 固定回一张 PNG。 */
async function startImageStore(t) {
  const imagesDir = mkdtempSync(path.join(tmpdir(), 'cw-preview-images-'));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => String(url).startsWith(ENGINE_ORIGIN)
    ? Promise.resolve({
      ok: true, status: 200,
      json: async () => ({ ok: true, result: { source: '当前画面 640x360', mime: 'image/png', data: PNG_BASE64 } }),
    })
    : realFetch(url, init);
  const app = express();
  setupImageRoutes(app, { imagesDir });
  const server = await listenHttp(app);
  t.after(async () => {
    globalThis.fetch = realFetch;
    await closeListener(server);
    rmSync(imagesDir, { recursive: true, force: true });
  });
  return { imagesDir, origin: `http://127.0.0.1:${server.address().port}` };
}

const previewTool = (imagesDir) => workshopFeature({ serverOrigin: ENGINE_ORIGIN, sessionId: 's1', imagesDir }, 'token')
  .getTools().find((tool) => tool.name === 'photo_preview');

test('photo_preview 入图片库后再引用，界面按文件名取回的是同一张图', async (t) => {
  const { imagesDir, origin } = await startImageStore(t);

  const first = await previewTool(imagesDir).execute({});
  assert.ok(isWithImagesResult(first), JSON.stringify(first));
  assert.equal(first.text, '当前画面 640x360');
  const image = first.images[0];
  // 引用必须落在图片库内，文件名遵守共用约定；盘上是原始字节
  assert.deepEqual({ path: image.path, mediaType: image.mediaType }, {
    path: path.join(imagesDir, PNG_NAME), mediaType: 'image/png',
  });
  assert.deepEqual(readFileSync(image.path), PNG_BYTES);

  // 界面的派生寻址：只取文件名拼 /protoclaw/images/<文件名>，必须取回原字节
  const res = await fetch(`${origin}/protoclaw/images/${path.basename(image.path)}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_BYTES);

  // 同一画面再预览：引用同一个文件，库里不新增
  const second = await previewTool(imagesDir).execute({});
  assert.equal(second.images[0].path, first.images[0].path);
  assert.deepEqual(readdirSync(imagesDir), [PNG_NAME]);
});

test('字节相同的图片经上传、read_image、photo_preview 入库，库里只有一个文件', async (t) => {
  const { imagesDir, origin } = await startImageStore(t);
  const sourceDir = mkdtempSync(path.join(tmpdir(), 'cw-preview-source-'));
  t.after(() => rmSync(sourceDir, { recursive: true, force: true }));
  const source = path.join(sourceDir, 'shot.png');
  writeFileSync(source, PNG_BYTES);

  const upload = await fetch(`${origin}/protoclaw/images/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ base64: PNG_BASE64, mediaType: 'image/png', source: 'shot.png' }),
  }).then((res) => res.json());
  const read = await createReadImageTool({ storageDir: imagesDir }).execute({ path: source });
  const preview = await previewTool(imagesDir).execute({});

  assert.equal(read.images[0].path, upload.path, 'read_image 与上传引用同一个文件');
  assert.equal(preview.images[0].path, upload.path, '工具产图与上传引用同一个文件');
  assert.equal(upload.url, `/protoclaw/images/${PNG_NAME}`);
  assert.deepEqual(readdirSync(imagesDir), [PNG_NAME]);
});

test('装配时缺少图片库目录直接报错，不留到调用预览才暴露', () => {
  assert.throws(() => workshopFeature({ serverOrigin: ENGINE_ORIGIN, sessionId: 's1' }, 'token'), /imagesDir/);
});
