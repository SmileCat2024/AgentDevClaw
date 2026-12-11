import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createProcessResourceSampler } from '../server/shared/process-resource-sample.js';
import { createSystemDiagnostics, observeRuntimeStart } from '../server/shared/system-diagnostics.js';

const child = pid => ({ pid, exitCode: null, connected: true, send() {} });
const runtime = (process, agentId = 'sample-workspace') => ({ process, agentId, ready: true });
const diagnostics = options => createSystemDiagnostics({ dataDir: '.', version: '1.2.3', enabled: true, getState: () => 'ready', listRuntimes: () => [], ...options });

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'claw-diagnostics-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('CPU is a monotonic-time difference normalized to logical cores; the first sample is unknown', () => {
  let now = 0;
  let usage = 0;
  const read = createProcessResourceSampler({ clock: () => now, cpu: () => ({ user: usage, system: usage }), rss: () => 123, cores: 4 });
  assert.deepEqual(read(), { cpuPercent: null, rssBytes: 123 });
  now = 2000;
  usage = 500_000;
  assert.deepEqual(read(), { cpuPercent: 12.5, rssBytes: 123 });
  now = 4000;
  assert.equal(read().cpuPercent, 0);
});

test('read-only check does not start sampling; live requests share a sample and one child may hold two runtimes', async () => {
  let now = 0;
  let requests = 0;
  let complete;
  const shared = child(42);
  const container = { ...child(19), __isContainerRuntime: true };
  const runtimes = [runtime(shared), runtime(shared), runtime(container, 'container')];
  const monitor = diagnostics({ listRuntimes: () => runtimes, now: () => now, ask: () => { requests++; return new Promise(resolve => { complete = resolve; }); } });
  assert.equal(monitor.selfCheck().service.status, 'sampling');
  assert.equal(requests, 0);
  const initial = monitor.snapshot();
  monitor.snapshot();
  await setImmediate();
  assert.equal(requests, 1);
  assert.equal(initial.processes.length, 2);
  assert.equal(initial.processes[0].runtimes.length, 2);
  assert.equal(initial.processes[1].status, 'unavailable');
  assert.equal(initial.processes[1].pid, null);
  complete({ ok: true, meta: { rssBytes: 1024, cpuPercent: 0 } });
  await setImmediate();
  const first = monitor.selfCheck().processes[0];
  assert.equal(first.cpuPercent, 0);
  now = 9001;
  assert.equal(monitor.selfCheck().processes[0].status, 'stale');
  monitor.snapshot();
  await setImmediate();
  complete({ ok: false });
  await setImmediate();
  assert.equal(monitor.selfCheck().processes[0].rssBytes, 1024);
  assert.equal(monitor.selfCheck().processes[0].status, 'stale');
  shared.exitCode = 0;
  runtimes.push(runtime(child(42)));
  const replacement = monitor.selfCheck().processes.find(row => row.pid === 42);
  assert.notEqual(replacement.id, first.id);
  assert.equal(replacement.rssBytes, null);
});

test('disabled collection leaves existing history readable without taking new samples', async t => {
  const dataDir = await temp(t);
  const enabled = diagnostics({ dataDir });
  enabled.recordStartup({ kind: 'service', outcome: 'ready' });
  await enabled.flush();
  let reads = 0;
  const disabled = diagnostics({ dataDir, enabled: false, readResources: () => { reads++; } });
  disabled.recordStartup({ kind: 'runtime' });
  assert.equal(disabled.snapshot().service.status, 'disabled');
  assert.equal(reads, 0);
  assert.equal((await disabled.history()).starts.length, 1);
});

test('reads bounded history from upstream records and never publishes raw log or input fields', async t => {
  const dataDir = await temp(t);
  const logs = join(dataDir, 'logs');
  await mkdir(logs);
  await writeFile(join(logs, 'desktop-startup.log'), '1000 desktopPid=10 elapsedMs=1 desktop-setup port=14200\n1001 desktopPid=10 elapsedMs=2 desktop-version version=1.2.3\n1002 desktopPid=10 elapsedMs=3 first-screen-chosen screen=workbench\n1003 desktopPid=10 elapsedMs=4 service-phase {"name":"workbench-interactive"}\n2000 desktopPid=10 elapsedMs=1 desktop-setup port=14200\n2001 desktopPid=10 elapsedMs=2 health-wait-timed-out\nsecret tail without a newline');
  await writeFile(join(logs, 'workbench-startup.jsonl'), '{"timeOriginMs":3000,"version":"1.2.3","interactiveMs":30,"secret":"hidden"}\n');
  await writeFile(join(logs, 'supervisor.log'), '2026-12-11T00:00:00.000Z [pid 1] child exited: code null signal SIGTERM pid 42 uptime 150ms\n');
  const monitor = diagnostics({ dataDir });
  const trace = observeRuntimeStart(monitor.recordStartup, 'sample-workspace', 'reuse-process', performance.now());
  trace.phase('host');
  trace.finish('ready', { moduleMs: 1, assemblyMs: 2, readinessMs: 3 });
  trace.finish('failed');
  await monitor.flush();
  const data = await monitor.history();
  assert.equal(data.starts.length, 4);
  assert.deepEqual(data.starts.filter(row => row.kind === 'desktop').map(row => row.outcome), ['readiness-timeout', 'interactive-observed']);
  assert.equal(data.starts.find(row => row.kind === 'desktop' && row.at === 1000).version, '1.2.3');
  assert.equal(data.starts[0].mode, 'reuse-process');
  assert.equal(data.starts[0].phases.find(p => p.name === 'runtime-assembly').nested, true);
  assert.equal(data.events[0].pid, 42);
  assert.doesNotMatch(JSON.stringify(data), /secret|hidden|14200/);
});

test('startup writer bounds the queue and disk footprint and reports failed writes', async t => {
  const dataDir = await temp(t);
  const monitor = diagnostics({ dataDir });
  const file = join(dataDir, 'diagnostics', 'startup.jsonl');
  const row = { kind: 'runtime', phases: Array.from({ length: 30 }, (_, i) => ({ name: `phase-${i}-${'z'.repeat(80)}`, ms: i })) };
  for (let batch = 0; batch < 5; batch++) {
    for (let i = 0; i < 30; i++) monitor.recordStartup(row);
    await monitor.flush();
  }
  assert.equal(monitor.selfCheck().dropped, 30);
  assert.ok((await stat(file)).size <= 256 * 1024);
  assert.ok((await stat(`${file}.1`)).size <= 256 * 1024);
  assert.equal(JSON.parse((await readFile(file, 'utf8')).split('\n')[0]).version, '1.2.3');
  const broken = diagnostics({ dataDir: file });
  broken.recordStartup(row);
  await broken.flush();
  assert.equal(broken.selfCheck().dropped, 1);
  assert.equal((await broken.history()).dropped, 1);
});
