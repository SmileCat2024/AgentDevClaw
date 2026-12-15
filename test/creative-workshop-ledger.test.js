import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { listenHttp } from '../local-features/http-test-listener.mjs';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';

// 产出记录（ADR-0073）：官方工具做成之后，工坊自己把产出的位置记一笔。
const data = await realpath(await mkdtemp(join(tmpdir(), 'cw-ledger-')));
process.env.AGENTDEV_DATA_DIR = data;
const { createWorkshopLedger, getCreativeWorkshopLedgerPath, getCreativeWorkshopShotsDir } = await import('../server/creative-workshop/ledger.js');
const { setupWorkshopEngines } = await import('../server/creative-workshop/engines.js');
const { createWorkshopRuns } = await import('../server/creative-workshop/runs.js');
const { videoTask } = await import('../server/creative-workshop/remotion.js');
test.after(() => rm(data, { recursive: true, force: true }));

// Files that pass as a picture and as a film: at least 32 bytes, the signature where it belongs.
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(24)]);
const PROJECT = 'cwp_aaaaaaaaaaaa';
// The ledger is a durable store: each test keeps its own book, in its own folder.
const own = name => createWorkshopLedger({ file: join(data, name, 'works.json'), shots: join(data, name, 'shots') });
const token = { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PROTOCLAW_INTERNAL_TOKEN}` };
async function until(check, what) {
  for (let i = 0; i < 600 && !await check(); i++) await delay(5);
  assert.ok(await check(), what);
}
async function listen(t, app) {
  const server = await listenHttp(app);
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/protoclaw/creative_workshop/`;
}
const call = (origin, sessionId, engine, op, input = {}) => fetch(origin + 'engine', { method: 'POST', headers: token,
  body: JSON.stringify({ sessionId, engine, op, input }) }).then(r => r.json());

// Stands in for the photo desk: the calls the route sees, and which document a
// conversation has open. An opened file is saved by PhotoCraft under a working
// name; the route is told both.
function fakePhoto() {
  const docs = new Map();
  return {
    list: () => [...docs].map(([sessionId, { name }]) => ({ sessionId, name })),
    async execute(sessionId, cwd, op, input = {}) {
      if (op === 'new') { docs.set(sessionId, { name: input.name }); return { name: input.name }; }
      if (op === 'open') { docs.set(sessionId, { name: input.name.replace('.pcraft', '-work-12345678.pcraft') }); return { name: docs.get(sessionId).name }; }
      if (op === 'save_as') { docs.set(sessionId, { name: input.name }); return { name: input.name }; }
      if (op === 'preview') return { mime: 'image/png', data: png.toString('base64') };
      if (op === 'export') { await writeFile(join(cwd, input.name), png); return {}; }
      if (op === 'edit') return { result: { ok: true } };
      throw new Error('photo ' + op);
    },
  };
}

// Stands in for Remotion's command line: it writes a valid picture or film where
// it is told to, or fails when asked to.
function fakeEngine() {
  const calls = [];
  const runs = createWorkshopRuns({ spawn: (_, options) => {
    const child = Object.assign(new EventEmitter(), { pid: 0, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    options.getProcessTracker()({ stop() { queueMicrotask(() => child.emit('close', 1)); }, hasExited: () => true });
    child.stdin.on('data', async chunk => {
      const { args } = JSON.parse(String(chunk));
      calls.push(args);
      if (engine.failNext) { engine.failNext = false; child.stderr.write('render failed\n'); return child.emit('close', 1); }
      if (args[1] === 'install') await writeFile(join(options.workdir, 'package-lock.json'), '{}');
      else await writeFile(args[4], args[4].endsWith('.mp4') ? mp4 : png);
      child.emit('close', 0);
    });
    queueMicrotask(() => child.stdout.write('ready\n'));
    return child;
  } });
  const engine = { runs, calls, failNext: false };
  return engine;
}

test('账本：工程只留一条并更新时间，成片可以补配图，条目有上限；损坏的账本显式报错，不当空账', async () => {
  const dir = join(data, 'book'), art = join(dir, 'art');
  const file = join(dir, 'works.json');
  const ledger = createWorkshopLedger({ file, shots: join(dir, 'shots'), limits: { outputs: 3, stills: 1 } });
  const first = await ledger.record('', { kind: 'work', tool: 'photo', name: '海报.pcraft', file: '海报.pcraft', dir: art, at: 1 });
  const again = await ledger.record('', { kind: 'work', tool: 'photo', name: '海报.pcraft', file: '海报.pcraft', dir: art, at: 5 });
  assert.equal(again.id, first.id, '同一份工程再用一次还是那一条');
  assert.deepEqual((await ledger.section('')).items.map(item => [item.id, item.at]), [[first.id, 5]]);
  const film = await ledger.record('', { kind: 'render', tool: 'remotion', work: '片头', file: '片头/out/a.mp4', dir: art, at: 10 });
  assert.equal((await ledger.attach('', film.id, { poster: '片头/out/a.png' })).poster, '片头/out/a.png');
  assert.equal(await ledger.attach('', 'wko_000000000000', { poster: 'x.png' }), null, '没有的条目不报错，也没有可补的');
  await ledger.record('', { kind: 'still', tool: 'remotion', work: '片头', file: '片头/out/b.png', dir: art, at: 11 });
  await ledger.record('', { kind: 'still', tool: 'remotion', work: '片头', file: '片头/out/c.png', dir: art, at: 12 });
  await ledger.record('', { kind: 'export', tool: 'photo', file: 'd.png', dir: art, at: 13 });
  // 成品留最近 3 条，其中抽帧只留 1 条：更早的抽帧和超出条数的成片被舍去，工程不受上限影响。
  assert.deepEqual((await ledger.section('')).items.map(item => [item.kind, item.file]),
    [['work', '海报.pcraft'], ['export', 'd.png'], ['still', '片头/out/c.png'], ['render', '片头/out/a.mp4']]);
  await ledger.setCover('', { file: 'd.png', dir: art });
  assert.deepEqual((await ledger.section('')).cover, { file: 'd.png', dir: art });
  await ledger.setCover('', null);
  assert.equal((await ledger.section('')).cover, undefined);
  await assert.rejects(ledger.record('bad', { kind: 'export', file: 'a.png', dir: art }), /Invalid projectId/);
  await assert.rejects(ledger.record('', { kind: 'export', file: '../a.png', dir: art }), /Invalid ledger item/);
  await assert.rejects(ledger.record('', { kind: 'export', file: 'a.png', dir: 'relative' }), /Invalid ledger item/);
  await assert.rejects(ledger.record('', { kind: 'work', file: 'a.pcraft', dir: art }), /tool and a name/);
  assert.deepEqual(await readdir(dir), ['works.json'], '落盘后不留临时文件');
  await writeFile(file, '{ not json');
  await assert.rejects(ledger.section(''), /corrupted/, '损坏的账本报错，不当作空账');
  await assert.rejects(ledger.record('', { kind: 'export', file: 'e.png', dir: art }), /corrupted/, '损坏之后不能再写');
  assert.equal(await readFile(file, 'utf8'), '{ not json', '一次写入不能把坏掉的账本覆盖成空账');
  // The book, and the screenshots it points to, live in the workshop's own data folder.
  assert.deepEqual([relative(data, getCreativeWorkshopLedgerPath()), relative(data, getCreativeWorkshopShotsDir())],
    [join('workspaces', 'creative-workshop', 'works.json'), join('workspaces', 'creative-workshop', 'shots')]);
  assert.deepEqual(await createWorkshopLedger({ file: join(dir, 'none', 'works.json'), shots: join(dir, 'shots') }).section(''), { items: [] }, '还没有账就是空账，读的时候不落盘');
  assert.deepEqual(await readdir(dir), ['works.json']);
});

test('PhotoCraft：新建、打开、另存的文档记为工程，导出记为成品并归到打开的那份文档；看过画面留一张工程截图；记在对话所属的卡片下', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-photo-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  // Screenshots are saved after the tool has answered, so the test counts them at
  // the ledger (the seam the route writes through) to know when they are all done.
  const book = own('photo');
  const saved = [];
  const ledger = { ...book, shot: (...args) => book.shot(...args).finally(() => { saved.push(1); }) };
  const warnings = [], warned = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = warned; });
  const origin = await listen(t, (() => {
    const app = express();
    setupWorkshopEngines(app, express, { runs: {}, photos: fakePhoto(), installer: { discover: async () => ({ file: 'pc.exe' }) }, ledger,
      lookup: (_agent, id) => ({ openDirectory: cwd, workshopProjectId: id === 'in-project' ? PROJECT : undefined }), lifecycle: { onAgentExit() {} } });
    return app;
  })());
  assert.equal((await fetch(origin + 'photo_authorize', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workshop-Consent': 'photo-read-write' }, body: JSON.stringify({ path: cwd }) })).status, 200);
  const desk = () => ledger.section('');
  const entries = async () => (await desk()).items;

  assert.equal((await call(origin, 'a', 'photo', 'new', { name: '海报.pcraft', width: 640, height: 360 })).ok, true);
  assert.equal((await call(origin, 'a', 'photo', 'edit', { id: 'layer.new.layer', params: { name: 'example' } })).ok, true);
  assert.equal((await call(origin, 'a', 'photo', 'export', { name: '海报-v1.png' })).ok, true);
  await until(async () => (await entries()).some(item => item.kind === 'export'), '导出入账');
  await until(async () => (await entries()).some(item => item.kind === 'work' && item.name === '海报.pcraft' && item.shot), '看过画面的工程带上截图');
  const work = (await entries()).find(item => item.kind === 'work' && item.name === '海报.pcraft');
  const shot = (await entries()).find(item => item.kind === 'export');
  assert.deepEqual([work.name, work.file, work.dir, work.tool], ['海报.pcraft', '海报.pcraft', cwd, 'photo']);
  assert.deepEqual([shot.kind, shot.file, shot.work, shot.dir], ['export', '海报-v1.png', '海报.pcraft', cwd], '成品归到打开的那份文档');
  assert.match(work.shot, /^[0-9a-f]{40}\.png$/);
  assert.deepEqual(await readFile(ledger.shotPath(work.shot)), png, '工程截图是工坊自己存的一张图');

  // An opened file is worked on under another name; the export still belongs to the file that was opened.
  assert.equal((await call(origin, 'b', 'photo', 'open', { name: '旧稿.pcraft' })).ok, true);
  assert.equal((await call(origin, 'b', 'photo', 'export', { name: '旧稿.png' })).ok, true);
  // Saved under a new name, the exports that follow belong to that document.
  assert.equal((await call(origin, 'b', 'photo', 'save_as', { name: '定稿.pcraft' })).ok, true);
  assert.equal((await call(origin, 'b', 'photo', 'export', { name: '定稿.png' })).ok, true);
  await until(async () => (await entries()).filter(item => item.kind === 'export').length === 3, '三次导出入账');
  const names = items => items.filter(item => item.kind === 'work').map(item => item.name).sort();
  assert.deepEqual(names(await entries()), ['旧稿.pcraft', '定稿.pcraft', '海报.pcraft'].sort(), '工作稿不单列成工程');
  assert.deepEqual((await entries()).filter(item => item.kind === 'export').map(item => [item.file, item.work]).sort(),
    [['海报-v1.png', '海报.pcraft'], ['旧稿.png', '旧稿.pcraft'], ['定稿.png', '定稿.pcraft']].sort());

  assert.equal((await call(origin, 'in-project', 'photo', 'new', { name: '片头图.pcraft', width: 640, height: 360 })).ok, true);
  await until(async () => (await ledger.section(PROJECT)).items.some(item => item.name === '片头图.pcraft'), '归了项目的对话记在项目名下');
  assert.ok(!(await entries()).some(item => item.name === '片头图.pcraft'), '不记到「默认」名下');

  // Two conversations open the same document at once, and each look saves a
  // screenshot of that one work: both land, the newer picture is the one kept.
  assert.deepEqual((await Promise.all(['c', 'd'].map(id => call(origin, id, 'photo', 'open', { name: '合稿.pcraft' })))).map(result => result.ok), [true, true]);
  await until(() => saved.length === 6, '六次看画面的截图都写完');
  assert.deepEqual(warnings, [], '并发看同一份文档，两次截图都写成');
  const pictures = (await readdir(ledger.shotsDir)).sort();
  assert.ok(pictures.length === 4 && pictures.every(name => /^[0-9a-f]{40}\.png$/.test(name)), `每份看过的工程一张截图，不留临时文件：${pictures}`);
});

test('记账失败只留一条警告，工具照样算成功；工具失败就没有账', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-photo-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const warnings = [], warned = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = warned; });
  const broken = { record: async () => { throw new Error('disk full'); }, shot: async () => { throw new Error('disk full'); } };
  const origin = await listen(t, (() => {
    const app = express();
    setupWorkshopEngines(app, express, { runs: {}, photos: fakePhoto(), installer: { discover: async () => ({ file: 'pc.exe' }) }, ledger: broken,
      lookup: () => ({ openDirectory: cwd }), lifecycle: { onAgentExit() {} } });
    return app;
  })());
  assert.equal((await fetch(origin + 'photo_authorize', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workshop-Consent': 'photo-read-write' }, body: JSON.stringify({ path: cwd }) })).status, 200);
  const made = await call(origin, 'a', 'photo', 'new', { name: '海报.pcraft', width: 640, height: 360 });
  assert.deepEqual([made.ok, made.result.name], [true, '海报.pcraft'], '账写不进去，文档照样新建');
  await until(() => warnings.length >= 2, '工程和工程截图各留一条警告');
  assert.match(warnings.join('\n'), /disk full/);

  const ledger = createWorkshopLedger({ file: join(data, 'failing', 'works.json'), shots: join(data, 'failing', 'shots') });
  const desk = fakePhoto();
  const refused = { ...desk, execute: async (...args) => { if (args[2] === 'export') throw new Error('File exists'); return desk.execute(...args); } };
  const second = await listen(t, (() => {
    const app = express();
    setupWorkshopEngines(app, express, { runs: {}, photos: refused, installer: { discover: async () => ({ file: 'pc.exe' }) }, ledger,
      lookup: () => ({ openDirectory: cwd }), lifecycle: { onAgentExit() {} } });
    return app;
  })());
  assert.equal((await fetch(second + 'photo_authorize', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workshop-Consent': 'photo-read-write' }, body: JSON.stringify({ path: cwd }) })).status, 200);
  assert.equal((await call(second, 'a', 'photo', 'new', { name: '海报.pcraft', width: 640, height: 360 })).ok, true);
  // The new document's entry shows this route's bookkeeping reaches the ledger
  // read below. The export that then fails must leave nothing there.
  await until(async () => (await ledger.section('')).items.some(item => item.kind === 'work'), '新建的文档入账');
  const failed = await call(second, 'a', 'photo', 'export', { name: '海报.png' });
  assert.deepEqual([failed.ok, failed.error], [false, 'File exists']);
  assert.deepEqual((await ledger.section('')).items.map(item => item.kind), ['work'], '失败的导出没有账');
});

test('Remotion：用到的工程、完成的抽帧和成片入账，成片完成后工坊自己补一帧配图；失败的任务不入账，配图不进对话的任务列表', async t => {
  const engine = fakeEngine();
  t.after(() => engine.runs.shutdown());
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-video-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { root } = await videoTask(engine.runs, 's', cwd, 'create', { project: 'demo' });
  const { dependencies } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  await mkdir(join(root, 'node_modules', '@remotion', 'cli'), { recursive: true });
  await writeFile(join(root, 'node_modules', '@remotion', 'cli', 'remotion-cli.js'), '');
  for (const [name, version] of Object.entries(dependencies)) {
    await mkdir(join(root, 'node_modules', name), { recursive: true });
    await writeFile(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ version }));
  }
  const ledger = own('video');
  const origin = await listen(t, (() => {
    const app = express();
    setupWorkshopEngines(app, express, { runs: engine.runs, ledger, browsers: { discover: async () => 'engines/chrome.exe' },
      photos: { list: () => [], execute: async () => { throw new Error('no photo'); } }, lookup: () => ({ openDirectory: cwd }), lifecycle: { onAgentExit() {} } });
    return app;
  })());
  const entries = async () => (await ledger.section('')).items;

  const still = await call(origin, 's', 'remotion', 'still', { project: 'demo', frame: 30 });
  assert.equal(still.ok, true, JSON.stringify(still));
  assert.equal('done' in still.result, false, '任务何时完成只留给记账，不进工具的返回');
  await until(async () => (await entries()).some(item => item.kind === 'still'), '抽帧入账');
  const frame = (await entries()).find(item => item.kind === 'still');
  assert.deepEqual([frame.work, frame.frame, frame.dir, frame.sessionId], ['demo', 30, cwd, 's']);
  assert.match(frame.file, /^demo\/out\/Main-[0-9a-f-]{36}\.png$/);
  const work = (await entries()).find(item => item.kind === 'work');
  assert.deepEqual([work.tool, work.name, work.file, work.dir], ['remotion', 'demo', 'demo', cwd]);

  assert.equal((await call(origin, 's', 'remotion', 'render', { project: 'demo' })).ok, true);
  await until(async () => (await entries()).some(item => item.kind === 'render' && item.poster), '成片入账并配上配图');
  const film = (await entries()).find(item => item.kind === 'render');
  assert.match(film.file, /^demo\/out\/Main-[0-9a-f-]{36}\.mp4$/);
  assert.match(film.poster, /^demo\/out\/Main-[0-9a-f-]{36}\.png$/);
  assert.deepEqual([await readFile(join(cwd, film.file)), await readFile(join(cwd, film.poster))], [mp4, png]);
  await until(() => engine.runs.list().every(run => run.finishedAt), '任务全部结束');
  assert.deepEqual(engine.runs.list().filter(run => run.sessionId === 's').map(run => run.kind), ['remotion-still', 'remotion-render'], '配图不是对话自己的任务');
  assert.equal(engine.runs.list().filter(run => run.sessionId === 'creative-workshop').length, 1, '配图是工坊名下的一次抽帧');

  engine.failNext = true;
  const before = (await entries()).length;
  assert.equal((await call(origin, 's', 'remotion', 'render', { project: 'demo' })).ok, true, '提交时不报错，任务随后才失败');
  await until(() => engine.runs.list().filter(run => run.sessionId === 's').length === 3 && engine.runs.list().every(run => run.finishedAt), '失败的任务结束');
  assert.equal((await entries()).length, before, '失败的任务不入账');
  assert.deepEqual([engine.runs.list().length, engine.runs.list().filter(run => run.sessionId === 'creative-workshop').length],
    [4, 1], '成片没成，也就不为它配图');
});
