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
