import { mkdir, open, appendFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isChildProcessRunning } from './agent-access.js';
import { requestChildAck } from './ipc.js';
import { createProcessResourceSampler, RESOURCE_REQUEST, RESOURCE_RESULT } from './process-resource-sample.js';

const INTERVAL = 3000;
const MAX_FILE = 256 * 1024;
const MAX_PENDING = 24;
const RECENT = 24;
const round = (ms) => Math.round(ms * 10) / 10;
const num = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const token = (value) => typeof value === 'string' && /^[\w.+:-]{1,100}$/.test(value) ? value : null;

function parseJson(line) {
  try { return JSON.parse(line); } catch { return null; }
}

async function readTail(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, MAX_FILE);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    if (size > length) lines.shift();
    lines.pop(); // A writer may not yet have finished the last line.
    return lines;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  } finally { await handle?.close(); }
}

function projectStartup(row) {
  if (!row || !['service', 'runtime', 'workbench'].includes(row.kind) || !num(row.at)) return null;
  return {
    kind: row.kind, at: row.at, version: token(row.version), mode: token(row.mode),
    agentId: token(row.agentId), outcome: token(row.outcome),
    phases: Array.isArray(row.phases) ? row.phases.slice(0, 30).flatMap(p => token(p?.name) && num(p.ms) !== null ? [{ name: p.name, ms: p.ms, offset: p.offset === true, ...(p.nested === true && { nested: true }) }] : []) : [],
  };
}

function workbench(line) {
  const row = parseJson(line);
  if (!row) return null;
  return projectStartup({ kind: 'workbench', at: row.timeOriginMs, version: row.version, outcome: 'interactive', phases: [
    ['auth-ready', row.authReadyMs], ['startup-begin', row.startupBeginMs], ['snapshot-ready', row.snapshotReadyMs], ['document-loaded', row.loadMs], ['interactive', row.interactiveMs],
  ].map(([name, ms]) => ({ name, ms, offset: true })) });
}

function desktopStarts(lines) {
  const active = new Map();
  const runs = [];
  const marks = /^(?:desktop-setup|first-screen-chosen|supervisor-spawn(?:ed|-started|-failed)|health-(?:ready|wait-started|wait-succeeded|wait-timed-out)|(?:startup-page|workbench-load)-[\w-]+|workbench-navigation-[\w-]+|webview-build-[\w-]+)$/;
  for (const line of lines) {
    const match = /^(\d+) desktopPid=(\d+) elapsedMs=(\d+) ([\w-]+)(?: (.*))?$/.exec(line);
    if (!match) continue;
    const [,at, pid, elapsed, event, detail] = match;
    if (event === 'desktop-setup') {
      const run = { kind: 'desktop', at: +at, version: null, mode: null, outcome: null, phases: [] };
      active.set(pid, run);
      runs.push(run);
    }
    const run = active.get(pid);
    if (!run) continue;
    if (event === 'first-screen-chosen') run.mode = /^screen=([\w-]+)$/.exec(detail || '')?.[1] ?? null;
    if (event === 'desktop-version' && token(/^version=(.+)$/.exec(detail || '')?.[1])) run.version = detail.slice(8);
    if (event === 'supervisor-spawn-failed') run.outcome ??= 'spawn-failed';
    if (event === 'health-wait-timed-out') run.outcome ??= 'readiness-timeout';
    if (event === 'workbench-load-finished' && run.outcome !== 'interactive-observed') run.outcome = 'document-loaded';
    const interactive = event === 'service-phase' && parseJson(detail)?.name === 'workbench-interactive';
    if (interactive) run.outcome = 'interactive-observed';
    if ((marks.test(event) || interactive) && run.phases.length < 30) run.phases.push({ name: interactive ? 'workbench-interactive' : event, ms: +elapsed, offset: true });
  }
  return runs;
}

function supervisorEvent(line) {
  const match = /^(\S+) \[pid (\d+)\] (.*)$/.exec(line);
  if (!match || !Number.isFinite(Date.parse(match[1]))) return null;
  const [, at, pid, event] = match;
  const exit = /^child exited: code (\d+|null) signal ([\w-]+) pid (\d+|undefined) uptime (\d+)ms$/.exec(event);
  if (exit) return { at: Date.parse(at), supervisorPid: +pid, pid: exit[3] === 'undefined' ? null : +exit[3], event: 'exit', code: exit[1], signal: exit[2], uptimeMs: +exit[4] };
  const recovery = /^health reachable again after (\d+)ms$/.exec(event);
  if (recovery) return { at: Date.parse(at), supervisorPid: +pid, event: 'reachable-again', downtimeMs: +recovery[1] };
  if (event === 'health unreachable after ready (observation only)') return { at: Date.parse(at), supervisorPid: +pid, event: 'unreachable' };
  return null;
}

export function createSystemDiagnostics({ dataDir, version, getState, listRuntimes, enabled = process.env.CLAW_SYSTEM_DIAGNOSTICS !== '0', now = Date.now, readResources = createProcessResourceSampler(), ask = requestChildAck }) {
  const file = join(dataDir, 'diagnostics', 'startup.jsonl');
  let pending = 0;
  let dropped = 0;
  let writes = Promise.resolve();
  let sampleInFlight = false;
  let attemptedAt = -Infinity;
  let nextProcess = 0;
  const samples = new WeakMap(); // Keyed by child object, never by a reusable PID.
  const failed = new WeakSet();
  const ids = new WeakMap();
  const serverSample = {};
  const write = (row) => {
    const line = `${JSON.stringify(row)}\n`;
    const bytes = Buffer.byteLength(line);
    if (pending >= MAX_PENDING || bytes > MAX_FILE) { dropped++; return; }
    pending++;
    writes = writes.then(async () => {
      await mkdir(join(dataDir, 'diagnostics'), { recursive: true });
      const size = await stat(file).then(info => info.size).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return 0;
      });
      if (size + bytes > MAX_FILE) await rename(file, `${file}.1`);
      await appendFile(file, line);
    }).catch(() => { dropped++; }).finally(() => { pending--; });
  };

  function recordStartup(row) {
    if (!enabled) return;
    const record = projectStartup({ at: now(), version, ...row });
    if (record) write(record);
  }

  function groups() {
    const grouped = new Map();
    for (const rt of listRuntimes()) {
      const child = rt.process;
      if (rt.stopped || !isChildProcessRunning(child)) continue;
      if (!ids.has(child)) ids.set(child, ++nextProcess);
      if (!grouped.has(child)) grouped.set(child, {
        id: ids.get(child), pid: child.__isContainerRuntime ? null : child.pid ?? null,
        scope: child.__isContainerRuntime ? 'container' : 'local', runtimes: [],
      });
      grouped.get(child).runtimes.push({ agentId: rt.agentId || rt.id, state: rt.stopping ? 'stopping' : rt.ready ? 'ready' : 'starting' });
    }
    return grouped;
  }

  function store(target, value) {
    const rssBytes = num(value?.rssBytes);
    if (rssBytes === null) return false;
    const point = { sampledAt: now(), rssBytes, cpuPercent: num(value?.cpuPercent) };
    const trend = (target.trend ??= []);
    trend.push(point);
    if (trend.length > 20) trend.shift();
    Object.assign(target, point);
    return true;
  }

  function sample(grouped) {
    if (sampleInFlight || now() - attemptedAt < INTERVAL) return;
    sampleInFlight = true;
    attemptedAt = now();
    try { store(serverSample, readResources()); } catch { /* The last good value ages out. */ }
    const requests = [];
    for (const [child, group] of grouped) {
      if (group.scope !== 'local' || !child.connected || typeof child.send !== 'function') continue;
      requests.push(Promise.resolve().then(() => ask(child, { type: RESOURCE_REQUEST }, RESOURCE_RESULT, { timeoutMs: 700 })).then(result => {
        if (!result.ok || !isChildProcessRunning(child)) { failed.add(child); return; }
        const value = samples.get(child) ?? {};
        if (!store(value, result.meta)) { failed.add(child); return; }
        samples.set(child, value);
        failed.delete(child);
      }).catch(() => { failed.add(child); }));
    }
    void Promise.all(requests).finally(() => { sampleInFlight = false; });
  }

  const fields = (value, supported, missed = false) => ({
    status: !supported ? 'unavailable' : value?.sampledAt === undefined ? (missed ? 'no-response' : 'sampling') : missed || now() - value.sampledAt > INTERVAL * 3 ? 'stale' : 'sampled',
    sampledAt: value?.sampledAt ?? null, rssBytes: value?.rssBytes ?? null, cpuPercent: value?.cpuPercent ?? null,
    trend: value?.trend?.slice() ?? [],
  });

  function snapshot(sampleNow) {
    const grouped = groups();
    if (sampleNow && enabled) sample(grouped);
    return {
      enabled,
      service: { state: getState(), pid: process.pid, ...fields(serverSample, true), ...(!enabled && { status: 'disabled' }) },
      processes: [...grouped].map(([child, group]) => ({
        ...group, ...fields(samples.get(child), group.scope === 'local' && typeof child.send === 'function', failed.has(child) || child.connected === false && samples.has(child)),
        ...(!enabled && group.scope === 'local' && { status: 'disabled' }),
        ...(enabled && child.connected === false && !samples.has(child) && group.scope === 'local' && { status: 'unavailable' }),
      })),
      dropped,
    };
  }

  return {
    recordStartup,
    flush: () => writes,
    snapshot: () => snapshot(true),
    selfCheck: () => snapshot(false),
    async history() {
      const logs = join(dataDir, 'logs');
      const sources = [file, join(logs, 'workbench-startup.jsonl'), join(logs, 'desktop-startup.log'), join(logs, 'supervisor.log')];
      const results = await Promise.allSettled(sources.map(async source => (await Promise.all([readTail(`${source}.1`), readTail(source)])).flat()));
      const [startup, page, desktop, supervisor] = results.map(result => result.status === 'fulfilled' ? result.value : []);
      const counts = new Map();
      const starts = [...startup.map(line => projectStartup(parseJson(line))), ...page.map(workbench), ...desktopStarts(desktop)]
        .filter(Boolean).sort((a, b) => b.at - a.at).filter(row => {
          const count = counts.get(row.kind) ?? 0;
          counts.set(row.kind, count + 1);
          return count < RECENT;
        });
      return {
        starts,
        events: supervisor.map(supervisorEvent).filter(Boolean).slice(-RECENT).reverse(),
        incomplete: results.some(result => result.status === 'rejected'), dropped,
      };
    },
  };
}

// The observer never changes admission, readiness, or the startup result.
export function observeRuntimeStart(record, agentId, mode, start) {
  const phases = [];
  let cursor = start;
  let finished = false;
  return {
    phase(name) {
      if (!record || finished) return;
      const at = performance.now();
      phases.push({ name, ms: round(at - cursor) });
      cursor = at;
    },
    finish(outcome, timings) {
      if (!record || finished) return;
      finished = true;
      const measured = [['runtime-module-load', timings?.moduleMs], ['runtime-assembly', timings?.assemblyMs], ['runtime-readiness', timings?.readinessMs]]
        .filter(([, ms]) => num(ms) !== null).map(([name, ms]) => ({ name, ms: round(ms), nested: true }));
      try { record({ kind: 'runtime', agentId, mode, outcome, phases: [...phases, ...measured, { name: 'total', ms: round(performance.now() - start), offset: true }] }); } catch { /* Observation only. */ }
    },
  };
}
