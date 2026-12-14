import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnBackgroundProcess } from '@agentdevjs/shell-feature';

const gate = fileURLToPath(new URL('./launch.cjs', import.meta.url));
const terminal = new Set(['failed', 'completed', 'cancelled']);

// Never pass the Claw runtime token or provider credentials into a work's JS.
function environment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|home|userprofile|systemroot|windir|temp|tmp|appdata|localappdata|programfiles|programfiles\(x86\)|comspec|lang|display|ld_library_path)$/i.test(key)));
}

export function createWorkshopRuns({ spawn = spawnBackgroundProcess, drainMs = 5000 } = {}) {
  const entries = new Map();
  let closing = false;
  function list() { return [...entries.values()].map(e => ({ ...e.info })); }
  function cancel(id) {
    const entry = entries.get(id);
    if (!entry || entry.info.cancellable === false) return null;
    entry.stop();
    return { ...entry.info };
  }
  // `before` is a prerequisite the caller owns (e.g. a shared download): the
  // task is registered and cancellable at once, but the engine starts only once
  // it resolves. `args` may then be a function of the resolved value.
  function start({ kind, sessionId, cwd, file, args = [], before, waiting, onLine, onReady, verify, env = {}, cancellable = true }) {
    if (closing) throw new Error('Workshop shutting down');
    if (!sessionId || !kind || !cwd || !file) throw new Error('Missing workshop launch parameters');
    const info = { id: randomUUID(), kind, sessionId, cancellable, state: 'starting', startedAt: Date.now() };
    let owner, ready = false, exiting = false, cancelled = false, error, tail = '';
    const child = spawn('', { workdir: cwd, getProcessTracker: () => handle => { owner = handle; },
      buildInvocation: () => ({ execPath: process.execPath, args: [gate], env: { ...environment(), ...env } }) });
    const { promise: done, resolve } = Promise.withResolvers();
    function stop() {
      if (terminal.has(info.state) || cancelled || exiting) return;
      cancelled = true;
      info.state = 'stopping';
      // Before ready the framework may still be assigning a Job. Do not call
      // stop() during that interval: it could use a PID-tree fallback.
      if (ready) owner.stop();
    }
    function send(message) {
      if (!ready || cancelled || exiting) throw new Error('Engine not running');
      child.stdin.write(JSON.stringify(message) + '\n');
    }
    // A prerequisite may settle before the gate is ready — a download that fails
    // at once. Its outcome is taken from the start, so a fast failure is never an
    // unhandled rejection; it is applied once the task is ready to launch.
    const prerequisite = before && before.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    function launch(value) {
      if (cancelled || exiting) return;
      info.state = 'running';
      try { send({ file, args: typeof args === 'function' ? args(value) : args }); }
      catch (e) { error = e.message; return stop(); }
      onReady?.();
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (exiting) return;
      if (!ready) {
        if (line !== 'ready') return;
        ready = true;
        if (cancelled) return owner.stop();
        if (!prerequisite) return launch();
        if (waiting) info.progress = waiting;
        prerequisite.then(outcome => { if (!outcome.ok) throw outcome.error; return outcome.value; })
          .then(launch, e => { if (!cancelled) { error = e?.message || String(e); stop(); } });
        return;
      }
      if (!cancelled) {
        try {
          const progress = onLine?.(line);
          if (typeof progress === 'string') info.progress = progress.slice(-256);
        } catch (e) { error = e.message; stop(); }
      }
    });
    child.stderr.on('data', chunk => { tail = (tail + chunk).slice(-2048); });
    child.stdin.on('error', e => { if (!cancelled) error = e.message; });
    child.once('error', e => { error = e.message; });
    async function finish(code) {
      exiting = true;
      info.state = 'draining';
      info.exitCode = code;
      const until = Date.now() + drainMs;
      while (!owner.hasExited()) {
        if (Date.now() >= until) throw new Error('Engine cleanup not confirmed');
        await delay(20);
      }
      info.released = true;
      if (error) throw new Error(error);
      if (cancelled) { info.state = 'cancelled'; return; }
      if (!ready || code !== 0) throw new Error(tail.trim() || `Engine exited (${code})`);
      if (verify) info.output = await verify();
      info.state = 'completed';
    }
    child.once('close', code => {
      finish(code).catch(e => { info.state = 'failed'; info.error = e.message; }).finally(() => {
        info.finishedAt = Date.now();
        entries.set(info.id, { info, done, stop() {} });
        resolve({ ...info });
        const history = list().filter(r => terminal.has(r.state));
        for (const old of history.slice(0, -100)) entries.delete(old.id);
      });
    });
    entries.set(info.id, { info, done, stop });
    return { id: info.id, done, send, stop };
  }
  async function shutdown() {
    closing = true;
    const active = [...entries.values()];
    for (const entry of active) entry.stop();
    const results = await Promise.all(active.map(e => e.done));
    if (results.some(r => !r.released)) throw new Error('Workshop cleanup not confirmed');
  }
  return { start, list, cancel, shutdown };
}

export function setupWorkshopRuns(app, express) {
  const runs = createWorkshopRuns();
  const path = '/protoclaw/creative_workshop/runs';
  app.get(path, (_req, res) => res.json({ ok: true, runs: runs.list() }));
  app.post(`${path}/cancel`, express.json(), (req, res) => {
    const run = runs.cancel(req.body?.id);
    if (!run) return res.status(404).json({ ok: false, error: 'Unknown workshop task' });
    res.json({ ok: true, run });
  });
  return runs;
}
