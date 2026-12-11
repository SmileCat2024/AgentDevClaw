import { listenHttp } from '../local-features/http-test-listener.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { get } from 'node:http';
import express from 'express';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-workspace-files-index-'));
process.env.AGENTDEV_DATA_DIR = dataDir;
const { createWorkspaceFileService, setupWorkspaceFileRoutes } = await import('../server/routes/workspace-files.js');
const { closeAllSessionDbs, writeSessionIndex } = await import('../server/shared/session-access.js');
after(async () => {
  closeAllSessionDbs();
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-workspace-files-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'main.js'), 'export const answer = 42;');
  await fs.writeFile(path.join(root, 'image.png'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(root, 'photo.avif'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(root, 'blob.bin'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(root, 'doc.pdf'), Buffer.from('%PDF-1.4'));
  await fs.writeFile(path.join(root, 'clip.mp4'), Buffer.from([0, 0, 0, 24]));
  await fs.writeFile(path.join(root, 'tone.mp3'), Buffer.from([0xFF, 0xFB]));
  await fs.writeFile(path.join(root, 'data.csv'), 'name,value\nalpha,1\nbeta,"two, part"');
  await fs.writeFile(path.join(root, 'page.html'), '<!doctype html><p>hi</p>');
  await fs.writeFile(path.join(root, 'note.docx'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  await fs.writeFile(path.join(root, 'sheet.xlsx'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  // 补充：老格式 Office（转换器）、文本兜底后缀、已知二进制容器
  await fs.writeFile(path.join(root, 'legacy.doc'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
  await fs.writeFile(path.join(root, 'old.xls'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
  await fs.writeFile(path.join(root, 'slides.pptx'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  await fs.writeFile(path.join(root, 'app.conf'), 'port = 8080\nname = claw\n');
  await fs.writeFile(path.join(root, 'font.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]));
  const service = createWorkspaceFileService({ resolveRoot: async (agentId, sessionId) => {
    assert.equal(agentId, 'programming-helper');
    assert.equal(sessionId, 'session-1');
    return { root };
  }, officeConverter: fakeConverter() });
  return { root, service };
}

/** 免装 LibreOffice 的转换器替身：read() 的可用性探测与 office-pdf 端点共用。 */
function fakeConverter({ available = true, pdf = Buffer.from('%PDF-1.4 fake') } = {}) {
  return {
    calls: [],
    async available() { return available; },
    async toPdf(absolutePath, identity) {
      this.calls.push({ absolutePath, identity });
      if (!available) { const error = new Error('no engine'); error.code = 'office_engine_unavailable'; throw error; }
      return pdf;
    },
  };
}

function response() {
  return {
    statusCode: 200,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    setHeader(name, value) { this.headers[name] = value; return this; },
    end(value) { this.body = value; return this; }
  };
}

test('HTTP routes parse session identity and return the authorized directory listing', async t => {
  const { root } = await fixture(t);
  await writeSessionIndex('programming-helper', { sessions: [
    { id: 'session.1', openDirectory: root },
    { id: 'session-1', openDirectory: root, archived: true },
  ] });
  const app = express();
  setupWorkspaceFileRoutes(app, { requireAgentLight: async agentId => ({ id: agentId }) });
  const server = await listenHttp(app);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const { port } = server.address();
  const request = (action, filePath, sessionId = 'session.1') => fetch(`http://127.0.0.1:${port}/protoclaw/workspace-files/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: 'programming-helper', sessionId, path: filePath }),
  });
  for (const id of ['session-1', 'session--1']) {
    const denied = await request('read', 'src/main.js', id);
    assert.equal(denied.status, 404);
    assert.deepEqual(await denied.json(), { error: 'session_not_found' });
  }
  const listing = await request('list', '');
  assert.equal(listing.status, 200);
  assert.deepEqual((await listing.json()).entries.map(entry => entry.name), [
    'src', 'app.conf', 'blob.bin', 'clip.mp4', 'data.csv', 'doc.pdf', 'font.woff2', 'image.png',
    'legacy.doc', 'note.docx', 'old.xls', 'page.html', 'photo.avif', 'sheet.xlsx', 'slides.pptx', 'tone.mp3',
  ]);
  const file = await request('read', 'src/main.js');
  assert.equal(file.status, 200);
  assert.match((await file.json()).content, /answer = 42/);
  const pdf = await request('read', 'doc.pdf');
  assert.equal(pdf.status, 200);
  assert.equal((await pdf.json()).kind, 'pdf');
});

test('lists only direct children and identifies directories and previewable files', async t => {
  const { service, root } = await fixture(t);
  const res = response();
  await service.list({ agentId: 'programming-helper', sessionId: 'session-1', path: '' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.entries.find(entry => entry.name === 'blob.bin').absolutePath, path.join(root, 'blob.bin'));
  assert.equal(res.body.entries.find(entry => entry.name === 'src').absolutePath, path.join(root, 'src'));
  // 白名单外一律可预览（文本兜底）；只有已知二进制容器保持 supported:false
  assert.deepEqual(res.body.entries.map(item => [item.name, item.kind, item.supported]), [
    ['src', 'directory', undefined],
    ['app.conf', 'file', true],
    ['blob.bin', 'file', false],
    ['clip.mp4', 'file', true],
    ['data.csv', 'file', true],
    ['doc.pdf', 'file', true],
    ['font.woff2', 'file', false],
    ['image.png', 'file', true],
    ['legacy.doc', 'file', true],
    ['note.docx', 'file', true],
    ['old.xls', 'file', true],
    ['page.html', 'file', true],
    ['photo.avif', 'file', true],
    ['sheet.xlsx', 'file', true],
    ['slides.pptx', 'file', true],
    ['tone.mp3', 'file', true],
  ]);
});

test('reads text and image files by preview kind and rejects unsupported or oversized content', async t => {
  const { root, service } = await fixture(t);
  const text = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: 'src/main.js' }, text);
  assert.equal(text.body.kind, 'text');
  assert.match(text.body.content, /answer = 42/);
  // 读取结果带回服务端解析的绝对路径：文件面板的页签靠它生成文件引用
  assert.equal(text.body.absolutePath, path.join(root, 'src', 'main.js'));
  const image = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: 'image.png' }, image);
  assert.equal(image.statusCode, 200);
  assert.equal(image.body.kind, 'image');
  assert.equal(image.body.mimeType, 'image/png');
  assert.match(image.body.dataUrl, /^data:image\/png;base64,/);
  // `.bin` 在已知二进制清单里：按扩展名直接判不可预览，不读字节
  const unsupported = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: 'blob.bin' }, unsupported);
  assert.equal(unsupported.statusCode, 400);
  assert.equal(unsupported.body.error, 'unsupported_file_type');
  // 白名单之外但内容是文本：按纯文本打开（DSH 同口径）
  const fallback = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: 'app.conf' }, fallback);
  assert.equal(fallback.statusCode, 200);
  assert.equal(fallback.body.kind, 'text');
  assert.match(fallback.body.content, /port = 8080/);
  // 二进制内容撞上未知后缀：按内容拒绝，而不是把乱码塞进代码视图
  await fs.writeFile(path.join(root, 'mystery.dat'), Buffer.from([0x00, 0x01, 0x02]));
  const mystery = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: 'mystery.dat' }, mystery);
  assert.equal(mystery.statusCode, 415);
  assert.equal(mystery.body.error, 'binary_content');
  await fs.writeFile(path.join(root, 'large.txt'), Buffer.alloc(1024 * 1024 + 1));
  const large = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: 'large.txt' }, large);
  assert.equal(large.body.error, 'file_too_large');
});

test('reads csv and html as text and pdf/video/audio as raw-url handshake', async t => {
  const { service, root } = await fixture(t);
  const cases = [
    { path: 'data.csv', kind: 'text', expect: body => assert.match(body.content, /"two, part"/) },
    { path: 'page.html', kind: 'text', expect: body => assert.match(body.content, /doctype html/) },
    { path: 'photo.avif', kind: 'image', expect: body => assert.equal(body.mimeType, 'image/avif') },
    { path: 'doc.pdf', kind: 'pdf', expect: body => { assert.equal(body.mimeType, 'application/pdf'); assert.equal(body.dataUrl, undefined); } },
    { path: 'clip.mp4', kind: 'video', expect: body => { assert.equal(body.mimeType, 'video/mp4'); assert.equal(body.dataUrl, undefined); } },
    { path: 'tone.mp3', kind: 'audio', expect: body => { assert.equal(body.mimeType, 'audio/mpeg'); assert.equal(body.dataUrl, undefined); } },
    { path: 'note.docx', kind: 'docx', expect: body => {
      assert.equal(body.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      assert.equal(body.content, undefined); assert.equal(body.dataUrl, undefined);
    } },
    { path: 'sheet.xlsx', kind: 'xlsx', expect: body => {
      assert.equal(body.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      assert.equal(body.content, undefined); assert.equal(body.dataUrl, undefined);
    } },
    { path: 'old.xls', kind: 'xlsx', expect: body => {
      assert.equal(body.mimeType, 'application/vnd.ms-excel');
      assert.equal(body.content, undefined);
    } },
    { path: 'legacy.doc', kind: 'office-pdf', expect: body => {
      assert.equal(body.mimeType, 'application/pdf');
      assert.equal(body.content, undefined); assert.equal(body.dataUrl, undefined);
    } },
    { path: 'slides.pptx', kind: 'office-pdf', expect: body => assert.equal(body.mimeType, 'application/pdf') },
  ];
  for (const item of cases) {
    const res = response();
    await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: item.path }, res);
    assert.equal(res.statusCode, 200, item.path);
    assert.equal(res.body.kind, item.kind, item.path);
    // 每一种预览形态都带绝对路径（文件页签不区分文件类型，都可被拖去引用）
    assert.equal(res.body.absolutePath, path.join(root, item.path), item.path);
    item.expect(res.body);
  }
});

test('raw endpoint streams media bytes without buffering whole files and rejects non-media kinds', async t => {
  const { root } = await fixture(t);
  const app = express();
  const service = createWorkspaceFileService({
    resolveRoot: async () => ({ root }),
    fsApi: {
      ...fs,
      readFile() { assert.fail('binary preview must not buffer the whole file'); },
    },
  });
  app.get('/protoclaw/workspace-files/raw', (req, res) => service.raw(req.query, res));
  const server = await listenHttp(app);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const { port } = server.address();
  const params = new URLSearchParams({ agentId: 'programming-helper', sessionId: 'session-1', path: 'doc.pdf' });
  const pdf = await fetch(`http://127.0.0.1:${port}/protoclaw/workspace-files/raw?${params}`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.headers.get('x-content-type-options'), 'nosniff');
  // 嵌框例外契约：仅允许自身源嵌框（供应用内 PDF 查看器），不放开外站
  assert.equal(pdf.headers.get('content-security-policy'), "frame-ancestors 'self'");
  assert.equal(pdf.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(await pdf.text(), await fs.readFile(path.join(root, 'doc.pdf'), 'utf8'));
  const textParams = new URLSearchParams({ agentId: 'programming-helper', sessionId: 'session-1', path: 'data.csv' });
  const text = await fetch(`http://127.0.0.1:${port}/protoclaw/workspace-files/raw?${textParams}`);
  assert.equal(text.status, 400);
  // office 字节流经 raw 端点输出（前端 fetch arrayBuffer 交给渲染库）
  const docxParams = new URLSearchParams({ agentId: 'programming-helper', sessionId: 'session-1', path: 'note.docx' });
  const docx = await fetch(`http://127.0.0.1:${port}/protoclaw/workspace-files/raw?${docxParams}`);
  assert.equal(docx.status, 200);
  assert.equal(docx.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.deepEqual(Buffer.from(await docx.arrayBuffer()), await fs.readFile(path.join(root, 'note.docx')));
  // 旧版 xls 与 xlsx 共用 raw 字节流，Content-Type 按后缀区分
  const xlsParams = new URLSearchParams({ agentId: 'programming-helper', sessionId: 'session-1', path: 'old.xls' });
  const xls = await fetch(`http://127.0.0.1:${port}/protoclaw/workspace-files/raw?${xlsParams}`);
  assert.equal(xls.status, 200);
  assert.equal(xls.headers.get('content-type'), 'application/vnd.ms-excel');
});

test('closing a preview response releases its file without draining it', { timeout: 2000 }, async t => {
  const { root } = await fixture(t);
  const previewPath = path.join(root, 'large.pdf');
  const fixtureFile = await fs.open(previewPath, 'w');
  try { await fixtureFile.truncate(32 * 1024 * 1024); }
  finally { await fixtureFile.close(); }
  const closed = Promise.withResolvers();
  let bytesRead = 0;
  const service = createWorkspaceFileService({
    resolveRoot: async () => ({ root }),
    fsApi: {
      ...fs,
      async open(...args) {
        const file = await fs.open(...args);
        return {
          stat: () => file.stat(),
          createReadStream(options) {
            const stream = file.createReadStream(options);
            stream.on('data', chunk => { bytesRead += chunk.length; });
            return stream;
          },
          async close() { await file.close(); closed.resolve(); },
        };
      },
    },
  });
  const app = express();
  app.get('/raw', (req, res) => service.raw(req.query, res));
  const server = await listenHttp(app);
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const params = new URLSearchParams({ agentId: 'programming-helper', sessionId: 'session-1', path: 'large.pdf' });
  const request = get(`http://127.0.0.1:${server.address().port}/raw?${params}`);
  t.after(() => { request.destroy(); });
  const response = await new Promise((resolve, reject) => {
    request.once('response', resolve);
    request.once('error', reject);
  });
  assert.equal(response.statusCode, 200);
  await new Promise((resolve, reject) => {
    response.once('error', reject);
    response.once('data', () => { response.destroy(); resolve(); });
  });
  await closed.promise;
  assert.ok(bytesRead > 0 && bytesRead < 32 * 1024 * 1024, `read ${bytesRead} bytes`);
});

test('office-pdf endpoint converts doc/ppt/pptx through the injected converter', async t => {
  const { root } = await fixture(t);
  const converter = fakeConverter();
  const app = express();
  setupWorkspaceFileRoutes(app, { resolveRoot: async () => ({ root }), officeConverter: converter });
  const server = await listenHttp(app);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const { port } = server.address();
  const officePdf = (filePath) => fetch(`http://127.0.0.1:${port}/protoclaw/workspace-files/office-pdf?${new URLSearchParams({
    agentId: 'programming-helper', sessionId: 'session-1', path: filePath,
  })}`);
  const doc = await officePdf('legacy.doc');
  assert.equal(doc.status, 200);
  assert.equal(doc.headers.get('content-type'), 'application/pdf');
  assert.equal(doc.headers.get('content-security-policy'), "frame-ancestors 'self'");
  assert.equal(doc.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(Buffer.from(await doc.arrayBuffer()).toString(), '%PDF-1.4 fake');
  assert.equal(converter.calls.length, 1);
  assert.equal(converter.calls[0].identity.size, (await fs.stat(path.join(root, 'legacy.doc'))).size);
  // 非转换后缀与不可预览后缀都不进转换器
  assert.equal((await officePdf('note.docx')).status, 400);
  assert.equal((await officePdf('blob.bin')).status, 400);
  assert.equal(converter.calls.length, 1);
});

test('office-pdf reports a missing engine instead of hanging the panel', async t => {
  const { root } = await fixture(t);
  const missing = fakeConverter({ available: false });
  const service = createWorkspaceFileService({ resolveRoot: async () => ({ root }), officeConverter: missing });
  const handshake = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: 'legacy.doc' }, handshake);
  assert.equal(handshake.statusCode, 503);
  assert.equal(handshake.body.error, 'office_engine_unavailable');
  const res = response();
  await service.officePdf({ agentId: 'programming-helper', sessionId: 'session-1', path: 'legacy.doc' }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'office_engine_unavailable');
});

test('rejects traversal while allowing local absolute files only through read-capable endpoints', async t => {
  const { root, service } = await fixture(t);
  const traversal = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: '../outside.txt' }, traversal);
  assert.equal(traversal.statusCode, 400);
  assert.equal(traversal.body.error, 'invalid_path');
  const externalDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-absolute-files-'));
  t.after(() => fs.rm(externalDirectory, { recursive: true, force: true }));
  const absolutePath = path.join(externalDirectory, 'outside.txt');
  await fs.writeFile(absolutePath, 'outside workspace');
  const absoluteRead = response();
  await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: absolutePath }, absoluteRead);
  assert.equal(absoluteRead.statusCode, 200);
  assert.equal(absoluteRead.body.path, absolutePath);
  assert.equal(absoluteRead.body.absolutePath, absolutePath);
  assert.equal(absoluteRead.body.kind, 'text');
  assert.equal(absoluteRead.body.content, 'outside workspace');
  const mediaPath = path.join(externalDirectory, 'outside.pdf');
  const mediaBytes = Buffer.from('%PDF outside');
  await fs.writeFile(mediaPath, mediaBytes);
  const app = express();
  setupWorkspaceFileRoutes(app, { resolveRoot: async () => ({ root }) });
  const server = await listenHttp(app);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const params = new URLSearchParams({ agentId: 'programming-helper', sessionId: 'session-1', path: mediaPath });
  const rawAbsolute = await fetch(`http://127.0.0.1:${server.address().port}/protoclaw/workspace-files/raw?${params}`);
  assert.equal(rawAbsolute.status, 200);
  assert.equal(rawAbsolute.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await rawAbsolute.arrayBuffer()), mediaBytes);
  const officePath = path.join(externalDirectory, 'outside.doc');
  await fs.writeFile(officePath, Buffer.from('office document'));
  const converter = fakeConverter();
  const officeService = createWorkspaceFileService({ resolveRoot: async () => ({ root }), officeConverter: converter });
  const absoluteOffice = response();
  await officeService.officePdf({ agentId: 'programming-helper', sessionId: 'session-1', path: officePath }, absoluteOffice);
  assert.equal(absoluteOffice.body.toString(), '%PDF-1.4 fake');
  assert.equal(converter.calls[0].absolutePath, officePath);
  const absoluteList = response();
  await service.list({ agentId: 'programming-helper', sessionId: 'session-1', path: absolutePath }, absoluteList);
  assert.equal(absoluteList.statusCode, 400);
  assert.equal(absoluteList.body.error, 'invalid_path');
  for (const rejectedPath of ['\\\\server\\share\\secret.txt', '\\\\?\\C:\\secret.txt', '\\\\.\\COM1']) {
    const rejected = response();
    await service.read({ agentId: 'programming-helper', sessionId: 'session-1', path: rejectedPath }, rejected);
    assert.equal(rejected.statusCode, 400, rejectedPath);
    assert.equal(rejected.body.error, 'invalid_path', rejectedPath);
  }
  await t.test('symbolic links cannot expose another directory', async t => {
    const link = path.join(root, 'escape');
    try {
      await fs.symlink(externalDirectory, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('link creation is not permitted');
      throw error;
    }
    try {
      const res = response();
      await service.list({ agentId: 'programming-helper', sessionId: 'session-1', path: 'escape' }, res);
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.error, 'symlink_not_allowed');
    } finally {
      await fs.unlink(link);
    }
  });
});
