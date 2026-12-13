import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { createWorkshopRuns } from '../server/creative-workshop/runs.js';

const spec = { kind: 'probe', sessionId: 'source', cwd: process.cwd(), file: process.execPath };

test('重复使用进程号不会让旧任务取消新任务；握手前取消不发启动参数', async () => {
  const stops = [], launches = [];
  const runs = createWorkshopRuns({ spawn: (_, opts) => {
    const child = Object.assign(new EventEmitter(), { pid: 33, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on('data', () => launches.push(child));
    opts.getProcessTracker()({ stop() { stops.push(child); child.emit('close', 1); }, hasExited: () => true });
    queueMicrotask(() => child.stdout.write('ready\n'));
    return child;
  } });
  const first = runs.start(spec);
  assert.equal(runs.cancel(first.id).state, 'stopping');
  assert.equal(stops.length, 0);
  assert.equal((await first.done).state, 'cancelled');
  const next = runs.start(spec);
  await Promise.resolve();
  assert.equal(launches.length, 1);
  assert.equal(runs.cancel('33'), null);
  runs.cancel(first.id);
  assert.equal(stops.length, 1);
  await runs.shutdown();
  assert.equal(stops[1], launches[0]);
  assert.equal((await next.done).released, true);
  assert.throws(() => runs.start(spec));
});

test('带前置步骤的任务：先登记可取消，前置完成才启动；等待中取消不启动，前置失败带原因', async t => {
  const sent = [];
  const runs = createWorkshopRuns({ spawn: (_, opts) => {
    const child = Object.assign(new EventEmitter(), { pid: 0, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on('data', chunk => sent.push(JSON.parse(String(chunk))));
    opts.getProcessTracker()({ stop() { queueMicrotask(() => child.emit('close', 1)); }, hasExited: () => true });
    queueMicrotask(() => child.stdout.write('ready\n'));
    return child;
  } });
  t.after(() => runs.shutdown());
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const browser = Promise.withResolvers();
  const waiting = runs.start({ ...spec, before: browser.promise, waiting: '等待渲染浏览器下载', args: path => ['--browser-executable=' + path] });
  const cancelled = runs.start({ ...spec, before: browser.promise, args: ['never sent'] });
  await tick();
  assert.deepEqual(sent, [], '前置未完成时不启动引擎');
  const [view] = runs.list();
  assert.ok(view.state === 'starting' && view.progress === '等待渲染浏览器下载', JSON.stringify(view));
  assert.equal(runs.cancel(cancelled.id).state, 'stopping');
  browser.resolve('/hosted/chrome.exe');
  await tick();
  assert.deepEqual(sent, [{ file: process.execPath, args: ['--browser-executable=/hosted/chrome.exe'] }], '启动参数取前置的结果，被取消的任务不启动');
  runs.cancel(waiting.id);
  assert.deepEqual((await Promise.all([waiting.done, cancelled.done])).map(r => r.state), ['cancelled', 'cancelled']);
  const broken = Promise.withResolvers();
  const task = runs.start({ ...spec, before: broken.promise, args: ['never sent'] });
  await tick();
  broken.reject(new Error('渲染浏览器下载失败'));
  const result = await task.done;
  assert.deepEqual([result.state, result.error, sent.length], ['failed', '渲染浏览器下载失败', 1]);
});

test('真实进程：只停目标，保留另一任务和外部进程，收尾时可查询', { timeout: 9000 }, async t => {
  const runs = createWorkshopRuns();
  const external = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true });
  t.after(async () => { external.stdin.end(); await runs.shutdown(); });
  await once(external, 'spawn');
  function start() {
    const ready = Promise.withResolvers();
    const task = runs.start({ ...spec, args: ['-e', `console.log('working'); process.stdin.once('data',()=>process.exit(0))`], onLine: line => { ready.resolve(); return line; } });
    return { ...task, ready: Promise.race([ready.promise, task.done.then(r => { throw Error(JSON.stringify(r)); })]) };
  }
  const a = start(), b = start();
  await Promise.all([a.ready, b.ready]);
  assert.equal(runs.cancel(a.id).state, 'stopping');
  assert.equal(runs.list().find(r => r.id === b.id).progress, 'working');
  assert.equal((await a.done).state, 'cancelled');
  b.send('finish');
  assert.equal((await b.done).state, 'completed');
  assert.equal(external.exitCode, null);
  // Create a browser-like descendant immediately before shutdown. Its pipe
  // remains open until the entire group exits, not merely the launch process.
  const spawned = Promise.withResolvers();
  const c = runs.start({ ...spec, args: ['-e', `
    const leaf = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'inherit'});
    leaf.once('spawn', () => console.log('spawned'));
  `], onLine: () => spawned.resolve() });
  await spawned.promise;
  const stopping = runs.shutdown();
  assert.equal(runs.list().find(r => r.id === c.id).state, 'stopping');
  await stopping;
  assert.equal((await c.done).released, true);
  assert.equal(external.exitCode, null);
});
