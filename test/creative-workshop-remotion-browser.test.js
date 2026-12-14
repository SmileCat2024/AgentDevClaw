import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createRemotionBrowser } from '../server/creative-workshop/remotion-browser.js';
import { createWorkshopRuns } from '../server/creative-workshop/runs.js';
import { createRemotionTools, videoTask } from '../server/creative-workshop/remotion.js';

// Stands in for the engine's command line. `browser ensure` lands a browser under
// the working directory, which is how the real one resolves its download folder.
function fakeEngine({ download = 'ok' } = {}) {
  const calls = [], gate = Promise.withResolvers();
  const runs = createWorkshopRuns({ spawn: (_, opts) => {
    const child = Object.assign(new EventEmitter(), { pid: 0, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    opts.getProcessTracker()({ stop() { queueMicrotask(() => child.emit('close', 1)); }, hasExited: () => true });
    child.stdin.on('data', async chunk => {
      const { args } = JSON.parse(String(chunk));
      const cwd = opts.workdir;
      if (args[0].endsWith('remotion-cli.js') && args[1] === 'browser') {
        calls.push({ op: 'ensure', cwd, args });
        await gate.promise;
        if (download === 'fail') {
          await mkdir(join(cwd, 'node_modules', '.remotion', 'chrome-headless-shell', 'half'), { recursive: true });
          child.stderr.write('Could not download Chrome Headless Shell: fetch failed\n');
          return child.emit('close', 1);
        }
        const revision = join(cwd, 'node_modules', '.remotion', 'chrome-headless-shell', 'r1');
        const shell = join(revision, 'win64', 'chrome-headless-shell-win64');
        await mkdir(shell, { recursive: true });
        await writeFile(join(shell, 'chrome-headless-shell.exe'), 'MZ');
        await writeFile(join(revision, 'VERSION'), 'r1');
        child.stdout.write(`Has browser at ${join(shell, 'chrome-headless-shell.exe')}\n`);
        return child.emit('close', 0);
      }
      calls.push({ op: args[1], cwd, args });
      if (args[1] === 'install') await writeFile(join(cwd, 'package-lock.json'), '{}');
      else await writeFile(args[4], Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]));
      child.emit('close', 0);
    });
    queueMicrotask(() => child.stdout.write('ready\n'));
    return child;
  } });
  return { runs, calls, release: () => gate.resolve() };
}

// A work whose dependencies are already in place, plus the workshop's own folder.
async function setup(t, options) {
  const engine = fakeEngine(options);
  t.after(() => engine.runs.shutdown());
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'cw-host-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { root } = await videoTask(engine.runs, 's', cwd, 'create', { project: 'demo' });
  const { dependencies } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  await mkdir(join(root, 'node_modules', '@remotion', 'cli'), { recursive: true });
  await writeFile(join(root, 'node_modules', '@remotion', 'cli', 'remotion-cli.js'), '');
  for (const [name, version] of Object.entries(dependencies)) {
    await mkdir(join(root, 'node_modules', name), { recursive: true });
    await writeFile(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ version }));
  }
  const engines = join(cwd, 'engines');
  const host = { browsers: createRemotionBrowser(engine.runs, engines, { version: dependencies.remotion }), cache: join(engines, 'npm-cache') };
  const allow = { CLAW_REMOTION_ALLOW_BROWSER_DOWNLOAD: '1' };
  const still = (input = {}, env = allow) => videoTask(engine.runs, 's', cwd, 'still', { project: 'demo', ...input }, env, host);
  const settled = async id => {
    for (let i = 0; i < 600 && !engine.runs.list().find(r => r.id === id)?.finishedAt; i++) await delay(5);
    const run = engine.runs.list().find(r => r.id === id);
    assert.ok(run?.finishedAt, JSON.stringify(run));
    return run;
  };
  const downloading = async () => { for (let i = 0; i < 200 && !engine.calls.some(c => c.op === 'ensure'); i++) await delay(5); assert.equal(engine.calls.filter(c => c.op === 'ensure').length, 1); };
  return { ...engine, cwd, root, engines, ...host, version: dependencies.remotion, still, settled, downloading };
}

test('没有可用浏览器且用户未允许下载：说明怎么办，不下载、不启动渲染', async t => {
  const s = await setup(t);
  await assert.rejects(s.still({}, {}), error => {
    // 指到首页的下载入口；不向模型透露可通过改环境变量绕过的途径
    assert.match(error.message, /渲染浏览器.*请用户在创意工坊首页点「下载」/);
    assert.doesNotMatch(error.message, /CLAW_/);
    return true;
  });
  assert.deepEqual([s.calls.length, s.runs.list().length, await s.browsers.discover()], [0, 0, null]);
});

test('允许下载：并发出片只下载一次到工坊目录，之后所有作品共用；npm 缓存落工坊目录', async t => {
  const s = await setup(t);
  const a = await s.still(), b = await s.still({ frame: 30 });
  const install = await videoTask(s.runs, 's', s.cwd, 'install', { project: 'demo' }, {}, s);
  await s.downloading();
  s.release();
  assert.deepEqual([(await s.settled(a.id)).state, (await s.settled(b.id)).state, (await s.settled(install.id)).state], ['completed', 'completed', 'completed']);
  const [ensure] = s.calls.filter(c => c.op === 'ensure');
  assert.equal(ensure.cwd, join(s.engines, `remotion-browser-${s.version}`), '下载落在工坊按版本管理的目录，不在某件作品里');
  const exe = await s.browsers.discover();
  assert.ok(exe.startsWith(ensure.cwd), exe);
  const renders = s.calls.filter(c => c.op === 'still');
  assert.deepEqual(renders.map(c => c.args.includes(`--browser-executable=${exe}`)), [true, true]);
  assert.equal((await stat(a.output)).size, 48, '出片文件来自核实过的渲染输出');
  assert.deepEqual(s.runs.list().filter(r => r.kind === 'remotion-browser').map(r => [r.state, r.sessionId]), [['completed', 's']]);
  assert.ok((await videoTask(s.runs, 's', s.cwd, 'status')).some(r => r.kind === 'remotion-browser'), '对话自己的任务列表里看得到这次下载');
  const npm = s.calls.find(c => c.op === 'install').args;
  assert.deepEqual(npm.slice(npm.indexOf('--cache')), ['--cache', s.cache, '--prefer-offline']);
  const later = await s.still({ frame: 60 });
  assert.equal((await s.settled(later.id)).state, 'completed');
  assert.equal(s.calls.filter(c => c.op === 'ensure').length, 1, '已有托管浏览器后不再下载');
});

test('用户自己的设置优先：指定了浏览器和缓存目录就不下载托管浏览器', async t => {
  const s = await setup(t);
  const own = join(s.cwd, 'my-chrome.exe'), cache = join(s.cwd, 'my-cache');
  await writeFile(own, 'MZ');
  await mkdir(cache);
  const task = await s.still({}, { CLAW_REMOTION_ALLOW_BROWSER_DOWNLOAD: '1', CLAW_REMOTION_BROWSER: own, CLAW_REMOTION_NPM_CACHE: cache });
  const install = await videoTask(s.runs, 's', s.cwd, 'install', { project: 'demo' }, { CLAW_REMOTION_NPM_CACHE: cache }, s);
  assert.equal((await s.settled(task.id)).state, 'completed');
  await s.settled(install.id);
  assert.deepEqual(s.calls.map(c => c.op), ['still', 'install']);
  assert.ok(s.calls[0].args.includes(`--browser-executable=${own}`));
  assert.deepEqual(s.calls[1].args.slice(s.calls[1].args.indexOf('--cache')), ['--cache', cache, '--prefer-offline']);
  assert.equal(await s.browsers.discover(), null);
});

test('下载失败：出片记为失败并带上原因，不留半成品，作品目录里也没有另一份浏览器', async t => {
  const s = await setup(t, { download: 'fail' });
  const a = await s.still();
  await s.downloading();
  s.release();
  const run = await s.settled(a.id);
  assert.equal(run.state, 'failed');
  assert.match(run.error, /渲染浏览器下载失败.*Could not download Chrome Headless Shell/);
  assert.deepEqual([s.calls.some(c => c.op === 'still'), await s.browsers.discover()], [false, null]);
  for (const path of [a.output, join(s.engines, 'remotion-browser-4.0.549', 'node_modules'), join(s.root, 'node_modules', '.remotion')]) {
    await assert.rejects(stat(path), { code: 'ENOENT' }, path);
  }
});

test('等待浏览器时取消出片则不渲染；取消的是下载本身，等待的出片说明原因', async t => {
  const first = await setup(t);
  const a = await first.still();
  await first.downloading();
  first.runs.cancel(a.id);
  first.release();
  assert.deepEqual([(await first.settled(a.id)).state, first.calls.some(c => c.op === 'still')], ['cancelled', false]);
  assert.equal((await first.settled(first.runs.list().find(r => r.kind === 'remotion-browser').id)).state, 'completed', '取消一件出片不打断共用的下载');
  assert.ok(await first.browsers.discover());
  const second = await setup(t);
  const b = await second.still();
  await second.downloading();
  second.runs.cancel(second.runs.list().find(r => r.kind === 'remotion-browser').id);
  const failed = await second.settled(b.id);
  assert.deepEqual([failed.state, failed.error, second.calls.some(c => c.op === 'still')], ['failed', '渲染浏览器下载已取消', false]);
});

test('中断的下载不算就绪：缺版本标记的浏览器目录不会被使用', async t => {
  const s = await setup(t);
  const revision = join(s.browsers.dir, 'node_modules', '.remotion', 'chrome-headless-shell', 'r1');
  const exe = join(revision, 'win64', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
  await mkdir(join(revision, 'win64', 'chrome-headless-shell-win64'), { recursive: true });
  await writeFile(exe, 'MZ');
  assert.equal(await s.browsers.discover(), null);
  await writeFile(join(revision, 'VERSION'), 'r1');
  assert.equal(await s.browsers.discover(), exe);
});

// Stands in for npm: puts the command line where a real install would, from
// the versions the folder asks for. Like the real one, start returns at once
// and `done` settles later.
function fakeNpm(calls, outcome = 'completed') {
  return { start: spec => ({ id: 'tools', done: (async () => {
    calls.push(spec);
    if (outcome !== 'completed') return { state: outcome, error: 'npm ERR! network' };
    const pkg = JSON.parse(await readFile(join(spec.cwd, 'package.json'), 'utf8'));
    const dir = join(spec.cwd, 'node_modules', '@remotion', 'cli');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ version: pkg.dependencies['@remotion/cli'] }));
    await writeFile(join(dir, 'remotion-cli.js'), '');
    return { state: 'completed' };
  })() }) };
}

test('从首页下载渲染浏览器：工坊给自己装一份与作品同版本的 Remotion 命令行，装进工坊目录而不是某件作品，装过就不再装', async t => {
  const s = await setup(t);
  const calls = [];
  const tools = createRemotionTools(fakeNpm(calls), s.engines, { version: s.version, cache: s.cache, npm: 'workshop/npm-cli.js' });
  assert.equal(await tools.ready(), null);
  const cli = await tools.ensure();
  assert.equal(cli, join(s.engines, `remotion-tools-${s.version}`, 'node_modules', '@remotion', 'cli', 'remotion-cli.js'));
  assert.deepEqual(JSON.parse(await readFile(join(tools.dir, 'package.json'), 'utf8')).dependencies, { remotion: s.version, '@remotion/cli': s.version }, '版本与作品用的一致');
  const [install] = calls;
  assert.deepEqual([install.kind, install.sessionId, install.cwd], ['remotion-tools-install', 'creative-workshop', tools.dir], '任务记在工坊名下，目录是工坊的');
  assert.deepEqual(install.args, ['workshop/npm-cli.js', 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--maxsockets=4', '--cache', s.cache, '--prefer-offline'], '用工坊的 npm 与缓存');
  assert.equal(await tools.ensure(), cli);
  assert.equal(calls.length, 1, '已装好就不再安装');
  // 用它下载：浏览器落在工坊的共享目录，之后的出片直接用它
  const pending = s.browsers.prepare({ cli, sessionId: 'creative-workshop' });
  await s.downloading();
  s.release();
  assert.ok((await pending).startsWith(s.browsers.dir));
  assert.deepEqual(s.calls.filter(c => c.op === 'ensure').map(c => [c.args[0], c.cwd]), [[cli, s.browsers.dir]]);
  const still = await s.still({ frame: 3 });
  assert.equal((await s.settled(still.id)).state, 'completed');
  assert.equal(s.calls.filter(c => c.op === 'ensure').length, 1, '出片时不再下载');
});

test('命令行装不上：把原因交给下载窗口，不留下看似可用的命令行', async t => {
  const s = await setup(t);
  const tools = createRemotionTools(fakeNpm([], 'failed'), s.engines, { version: s.version, cache: s.cache, npm: 'workshop/npm-cli.js' });
  await assert.rejects(tools.ensure(), /npm ERR! network/);
  assert.equal(await tools.ready(), null);
});
