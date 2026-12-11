import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';

// Desktop only captures the stdout of the service it started. Persist a separate
// page trace server-side so that a window attaching to an existing service is measured too.
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_PENDING_WRITES = 32;
const REQUIRED_PHASES = ['authReadyMs', 'startupBeginMs', 'interactiveMs'];

function parseTiming(body) {
  const timeOriginMs = body?.timeOriginMs;
  if (!Number.isSafeInteger(timeOriginMs) || timeOriginMs <= 0) return null;
  const phases = {};
  let previous = 0;
  for (const field of ['authReadyMs', 'startupBeginMs', 'snapshotReadyMs', 'interactiveMs']) {
    const value = body[field];
    if (value == null && !REQUIRED_PHASES.includes(field)) continue;
    if (!Number.isFinite(value) || value < previous || value > 86_400_000) return null;
    phases[field] = Math.round(value * 10) / 10;
    previous = value;
  }
  if (Number.isFinite(body.loadMs) && body.loadMs > 0 && body.loadMs <= body.interactiveMs) {
    phases.loadMs = Math.round(body.loadMs * 10) / 10;
  }
  return { timeOriginMs, ...phases };
}

function createPageTraceWriter(dataDir) {
  const logDir = join(dataDir, 'logs');
  const file = join(logDir, 'workbench-startup.jsonl');
  let queue = Promise.resolve();
  let pending = 0;
  return (record) => {
    if (pending >= MAX_PENDING_WRITES) return;
    pending++;
    queue = queue.then(async () => {
      const line = `${JSON.stringify(record)}\n`;
      await mkdir(logDir, { recursive: true });
      const current = await stat(file).catch(() => null);
      if (current && current.size + Buffer.byteLength(line) > MAX_LOG_BYTES) {
        await rename(file, `${file}.1`);
      }
      await appendFile(file, line, 'utf8');
    }).catch(() => {}).finally(() => { pending--; });
  };
}

/** TCP 对端是否为回环地址（含 IPv4 映射形式，与 workbench-document-request 同口径）。 */
export function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::ffff:127.0.0.1';
}

export function setupStartupReportRoutes(app, express, options = {}) {
  // 每进程一次的判定随装配实例走（server.js 每进程只装配一次），
  // 也让测试可以各自装配独立实例。
  let reported = false;
  const emit = options.emit || ((line) => console.log(line));
  const writePageTrace = options.writePageTrace || (options.dataDir ? createPageTraceWriter(options.dataDir) : null);
  const parseBody = express.json({ limit: '1kb' });

  // Registered after authMiddleware; do not trust proxy-declared peer addresses.
  app.post('/protoclaw/startup-report', (req, res) => {
    const finish = () => res.status(204).end();
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      req.resume();
      return finish();
    }
    parseBody(req, res, (error) => {
      if (error) return finish();
      const page = parseTiming(req.body);
      if (!page && req.is('application/json')) return finish();
      const receivedAtUnixMs = Date.now();
      if (page) writePageTrace?.({ pid: process.pid, receivedAtUnixMs, ...(options.version ? { version: options.version } : {}), ...page });
      // Keep the original stdout marker for the desktop that launched the service.
      if (!reported) {
        reported = true;
        emit(`[startup-phase] ${JSON.stringify({
          pid: process.pid,
          name: 'workbench-interactive',
          atUnixMs: receivedAtUnixMs,
        })}`);
      }
      return finish();
    });
  });
}
