import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { listenHttp } from '../local-features/http-test-listener.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { createPhotoDesk, desktopLaunch, desktopProgram, startDesktop } from '../server/creative-workshop/photo.js';
import { createWorkshopRuns } from '../server/creative-workshop/runs.js';
import { workshopFeature } from '../prebuilt-agents/official/creative-workshop/workshop-feature.js';

test('Desktop ownership, revision mismatch, disconnect without quitting', async () => {
  const doc = { index: 0, name: 'test', revision: 1 };
  const replied = Promise.withResolvers();
  const status = { session: { active: 0, documents: [doc] } };
  const desk = createPhotoDesk(null, { bridge: {}, connect: async () => ({ status, done: replied.promise,
    async call(tool) { assert.equal(tool, 'session_list'); return status; },
    close() { replied.resolve(); return { released: true }; } }) });
  await desk.execute('a', tmpdir(), 'desktop', doc);
  await assert.rejects(desk.execute('b', tmpdir(), 'desktop', doc), /already in use/);
  doc.revision++;
  await assert.rejects(desk.execute('a', null, 'edit'), /changed/);
  await desk.execute('a', null, 'close');
  assert.equal(desk.list().length, 0);
});

// Stands in for PhotoCraft: headless editors, and a desktop window the workshop
// starts, answering the tool calls the bridge would forward. Any other call,
// such as a quit, fails loudly so a test notices it.
function fakePhoto() {
  const world = { launches: [], connections: [], plain: [], documents: [], saves: [], disconnected: 0, refused: 0, exitOnRefuse: 0 };
  const session = () => ({ active: world.documents.length - 1, documents: world.documents.map(d => ({ ...d })) });
  const connect = async (_runs, { bridge, cwd }) => {
    if (!bridge) return { status: { read_folder: cwd, write_folder: cwd }, done: new Promise(() => {}),
      async call(tool, args = {}) {
        if (tool === 'doc_new') return {};
        if (tool === 'doc_save') { world.saves.push(args.path); await writeFile(join(cwd, args.path), 'saved'); return {}; }
        throw new Error('headless ' + tool);
      },
      async close() { return { released: true }; } };
    if (world.refused) {
      world.refused--;
      if (world.exitOnRefuse) Object.assign(world.launches.at(-1), { exited: true, code: world.exitOnRefuse });
      throw new Error('connection refused');
    }
    world.connections.push(bridge);
    return { status: { session: session() }, done: new Promise(() => {}),
      async call(tool, args = {}) {
        if (tool === 'session_list') return { session: session() };
        if (tool === 'doc_open') { world.documents.push({ name: basename(args.path), index: world.documents.length, revision: 0 }); return {}; }
        throw new Error('desktop ' + tool);
      },
      async close() { world.disconnected++; return { released: true }; } };
  };
  const launch = async ({ cwd }) => { const window = { cwd, port: 48000 + world.launches.length, tokenFile: 'C:/profile/control.token', exited: false, code: null }; world.launches.push(window); return window; };
  const open = async (...args) => { world.plain.push(args); };
  return { world, connect, launch, open };
}
const CLI = 'C:/pc/photocraft-cli.exe';
const recipe = { file: CLI, desktop: { program: 'C:/pc/photocraft.exe', tokenFile: 'C:/profile/control.token' } };
async function saved(desk, cwd, sessionId = 'a') {
  await desk.execute(sessionId, cwd, 'new', { name: 'test.pcraft', width: 640, height: 360 }, { file: CLI });
}

test('没有外部桌面连接：工坊为自己的窗口选端口和凭证，桌面工具连的是同一个窗口，断开只断连接', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-desk-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const f = fakePhoto();
  f.world.documents.push({ name: '别的作品', index: 0, revision: 5 });
  f.world.refused = 1; // the window is still opening its port
  const desk = createPhotoDesk(null, { ...f, retryMs: 1 });
  await saved(desk, cwd);
  // PhotoCraft keeps the name of the file a work is saved to as the work's own
  // name, so the work is saved under its real name and nothing else stays behind.
  assert.deepEqual([f.world.saves.map(path => basename(path)), await readdir(cwd)], [['test.pcraft'], ['test.pcraft']]);
  const view = await desk.execute('a', cwd, 'view', {}, recipe);
  assert.deepEqual([view.editing, view.window, desk.list().length, desk.list()[0].desktop], ['headless', 'workshop', 1, false], '查看不转移编辑权');
  assert.deepEqual(f.world.launches.map(w => w.cwd), [cwd], '窗口只为这次创作的目录启动');
  assert.deepEqual([f.world.connections, f.world.documents.map(d => d.name)], [[{ port: 48000, tokenFile: 'C:/profile/control.token' }], ['别的作品', 'test.pcraft']], '文档经桥接打开在工坊启动的窗口里');
  const status = await desk.execute('a', cwd, 'desktop_status', {}, recipe);
  assert.deepEqual([status.documents.length, f.world.launches.length, f.world.disconnected], [2, 1, 2], '桌面工具复用同一个窗口，每次用完只断开连接');
  const handoff = await desk.execute('a', cwd, 'handoff', {}, recipe);
  assert.deepEqual([handoff.window, handoff.released, desk.list().length], ['workshop', true, 0], '交接后后台不再持有编辑状态');
  f.world.launches[0].exited = true; // the person closed the window
  await desk.execute('a', cwd, 'desktop_status', {}, recipe);
  assert.deepEqual([f.world.launches.length, f.world.plain.length], [2, 0], '窗口关了就重新启动一个，不另开不受控的窗口');
});

test('用户自己的桌面连接优先：只连接不启动；查看仍按原样用普通窗口打开', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-desk-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const f = fakePhoto();
  const desk = createPhotoDesk(null, f);
  const own = { file: CLI, bridge: { port: 7878, tokenFile: 'C:/mine.token' }, desktop: { program: 'C:/pc/photocraft.exe', tokenFile: 'C:/profile/control.token' } };
  await saved(desk, cwd);
  const status = await desk.execute('a', cwd, 'desktop_status', {}, own);
  assert.deepEqual([status.documents, f.world.connections, f.world.launches.length], [[], [{ port: 7878, tokenFile: 'C:/mine.token' }], 0]);
  const view = await desk.execute('a', cwd, 'view', {}, own);
  assert.deepEqual([view.window, f.world.plain.map(([file, path]) => [file, basename(path)])], ['external', [[CLI, 'test.pcraft']]]);
});

test('目录没有授权也没有外部连接：说明缺什么，不启动窗口；窗口起不来时报告并允许重试', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-desk-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const f = fakePhoto();
  const desk = createPhotoDesk(null, { ...f, retryMs: 1, reachMs: 50 });
  const none = { file: CLI, reason: '需要目录授权' };
  await assert.rejects(desk.execute('a', cwd, 'desktop_status', {}, none), /需要目录授权/);
  await assert.rejects(desk.execute('a', cwd, 'desktop', { index: 0, name: 'x' }, none), /需要目录授权/);
  assert.equal(f.world.launches.length, 0);
  [f.world.refused, f.world.exitOnRefuse] = [1, 2];
  await assert.rejects(desk.execute('a', cwd, 'desktop_status', {}, recipe), /未能启动（退出码 2）/);
  await desk.execute('a', cwd, 'desktop_status', {}, recipe);
  assert.equal(f.world.launches.length, 2);
});

test('工坊自己的窗口按 PhotoCraft 的控制协议启动：端口、凭证文件和目录授权都只来自这次启动', () => {
  // control-protocol: photocraft --control <port> --control-token-file <file> --automation-read-root <dir> --automation-write-root <dir>.
  // A PHOTOCRAFT_* variable of the service would change or break that launch, so none is passed on.
  const env = { PATH: 'x', LOCALAPPDATA: 'C:/u/a', PHOTOCRAFT_CONTROL_TOKEN: 'secret', photocraft_control_port: '99' };
  const { args, env: passed } = desktopLaunch({ port: 48001, tokenFile: 'C:/profile/control.token', cwd: 'D:/works/poster' }, env);
  assert.deepEqual(args, ['--control','48001','--control-token-file','C:/profile/control.token','--automation-read-root','D:/works/poster','--automation-write-root','D:/works/poster']);
  assert.deepEqual(passed, { PATH: 'x', LOCALAPPDATA: 'C:/u/a' });
  assert.equal(desktopProgram('C:/pc/photocraft-cli.exe'), join('C:/pc', 'photocraft.exe'));
});

// Runs the real start of the workshop's own window; the fake PhotoCraft above
// never reaches it. Found by starting the real program: the start never completed.
test('工坊启动自己的窗口：选定的端口随即让出，程序起不来有明确错误，程序退出会被记下', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cw-window-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'profile', 'control.token');
  await assert.rejects(startDesktop({ program: join(dir, 'missing.exe'), tokenFile, cwd: dir }), /无法启动 PhotoCraft 桌面程序/);
  // node refuses the window's arguments and exits at once: a program that exists, starts and is gone.
  const live = await startDesktop({ program: process.execPath, tokenFile, cwd: dir });
  assert.deepEqual([Number.isInteger(live.port) && live.port > 0 && live.port < 65536, live.cwd, live.tokenFile], [true, dir, tokenFile]);
  // The port handed to the window is free for the window to take.
  const probe = createServer();
  probe.listen(live.port, '127.0.0.1');
  await once(probe, 'listening');
  await new Promise(resolve => probe.close(resolve));
  for (let i = 0; !live.exited && i < 300; i++) await delay(10);
  assert.deepEqual([live.exited, typeof live.code], [true, 'number']);
});

test('另一个对话正在经桌面编辑时，查看不改它的活动文档', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-desk-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const f = fakePhoto();
  f.world.documents.push({ name: '别的作品', index: 0, revision: 5 });
  const desk = createPhotoDesk(null, f);
  await saved(desk, cwd);
  await desk.execute('b', cwd, 'desktop', { index: 0, name: '别的作品' }, recipe);
  const view = await desk.execute('a', cwd, 'view', {}, recipe);
  assert.deepEqual([view.window, f.world.documents.length, f.world.plain.length], ['external', 1, 1]);
});

test('PhotoCraft CLI: feature → HTTP → isolated headless editor → recover after exit', { skip: !process.env.CLAW_PHOTOCRAFT_CLI }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'cw-photo-'));
  process.env.AGENTDEV_DATA_DIR = await mkdtemp(join(tmpdir(), 'cw-auth-'));
  const { setupWorkshopEngines } = await import('../server/creative-workshop/engines.js');
  const runs = createWorkshopRuns();
  let exit;
  const app = express();
  setupWorkshopEngines(app, express, { runs, lookup: () => ({ openDirectory: cwd }), lifecycle: { onAgentExit(fn) { exit = fn; } } });
  const server = await listenHttp(app);
  t.after(async () => { server.close(); await runs.shutdown(); });
  const serverOrigin = `http://127.0.0.1:${server.address().port}`;
  const url = serverOrigin + '/protoclaw/creative_workshop/';
  const sessionId = 'photo-test';
  const imagesDir = await mkdtemp(join(tmpdir(), 'cw-images-'));
  const tools = workshopFeature({ serverOrigin, sessionId, imagesDir }).getTools();
  const call = (op, args) => tools.find(x => x.name === 'photo_' + op).execute(args);
  const input = { name: 'test.pcraft', width: 640, height: 360 };
  assert.match((await call('new',input)).error, /授权/);
  const post = (op, body) => fetch(url + op, { method: 'POST', headers: { 'Content-Type':'application/json', 'X-Workshop-Consent':'photo-read-write' }, body: JSON.stringify(body) });
  assert.equal((await post('photo_authorize', { path: cwd })).status, 200);
  const created = await call('new',input);
  assert.equal(created.name, input.name, JSON.stringify(created));
  const edit = () => call('edit',{ id:'layer.new.layer', params:{name:'example'} });
  assert.equal((await edit()).saved,true);
  assert.equal(/"name":\s*"([^"]*)"/.exec(await readFile(join(cwd,input.name),'utf8'))?.[1], input.name, 'the name kept inside the work is the work\'s file name');
  const preview=await call('preview');
  assert.ok(preview.__withImages);
  assert.ok(preview.images[0].path.startsWith(imagesDir),JSON.stringify(preview.images));
  await writeFile(join(cwd,input.name),'external');
  assert.match((await edit()).error,/File changed/);
  exit('creative-workshop',sessionId);
  assert.ok((await (await fetch(url+'documents')).json()).documents[0].dirty);
  assert.equal((await post('recover',{sessionId,name:'saved.pcraft'})).status,200);
  assert.equal(await readFile(join(cwd,input.name),'utf8'),'external');
  assert.ok(runs.list().every(r=>r.released));
});
