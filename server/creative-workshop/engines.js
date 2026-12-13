import { realpath, stat, writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PREBUILT_WORKSPACES_ROOT } from '../shared/constants.js';
import { isAbsolute, resolve } from 'node:path';
import { authenticateInternalToken } from '../auth.js';
import { videoTask } from './remotion.js';
import { createPhotoDesk } from './photo.js';

export function setupWorkshopEngines(app, express, { runs, lookup, lifecycle }) {
  const file = process.env.CLAW_PHOTOCRAFT_CLI;
  const port = Number(process.env.CLAW_PHOTOCRAFT_PORT);
  const tokenFile = process.env.CLAW_PHOTOCRAFT_TOKEN_FILE;
  const bridge = Number.isInteger(port) && port > 0 && port <= 65535 && tokenFile ? { port, tokenFile } : null;
  const photos = createPhotoDesk(runs, { file, bridge });
  const prefix = '/protoclaw/creative_workshop';
  const grants = join(PREBUILT_WORKSPACES_ROOT, 'creative-workshop', 'photo-grants');
  const grant = root => join(grants, createHash('sha256').update(root).digest('hex'));
  async function authorized(root) {
    try { return await readFile(grant(root), 'utf8') === root; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  const closed = new Set();
  async function release(sessionId) {
    const doc = photos.list().find(item => item.sessionId === sessionId);
    if (!doc || doc.dirty) return;
    try { await photos.execute(sessionId, null, 'close'); }
    catch (error) { console.warn('[creative-workshop] release:', error.message); }
  }
  const active = new Set();
  lifecycle.onAgentExit((agentId, sessionId) => {
    if (agentId !== 'creative-workshop') return;
    if (active.has(sessionId)) closed.add(sessionId);
    else void release(sessionId);
  });
  app.get(`${prefix}/documents`, (_req, res) => res.json({ ok: true, documents: photos.list() }));
  app.post(`${prefix}/recover`, express.json(), async (req, res) => {
    const { sessionId, name } = req.body || {};
    try {
      if (active.has(sessionId) || !photos.list().some(d => d.sessionId === sessionId && d.dirty)) throw new Error('No pending draft or editor busy');
      const result = await photos.execute(sessionId, null, 'save_as', { name });
      await release(sessionId);
      res.json({ ok: true, result });
    } catch (e) { res.status(409).json({ ok: false, error: e.message }); }
  });
  app.post(`${prefix}/photo_authorize`, express.json(), async (req, res) => {
    if (authenticateInternalToken(req) || req.get('X-Workshop-Consent') !== 'photo-read-write') return res.sendStatus(403);
    try {
      const path = req.body?.path;
      if (!isAbsolute(path)) throw new Error('Choose an absolute directory');
      const root = await realpath(path);
      if (resolve(path) !== root) throw new Error('Choose the real directory, not a link');
      if (!(await stat(root)).isDirectory()) throw new Error('Not a directory');
      await mkdir(grants, { recursive: true });
      await writeFile(grant(root), root, { mode: 0o600 });
      res.json({ ok: true, root });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.post(`${prefix}/engine`, express.json(), async (req, res) => {
    if (!authenticateInternalToken(req)) return res.sendStatus(403);
    const { sessionId, op, input } = req.body || {};
    if (!sessionId || typeof sessionId !== 'string' || active.has(sessionId)) return res.status(409).json({ error: 'Invalid or busy session' });
    active.add(sessionId);
    try {
      const session = await lookup('creative-workshop', sessionId);
      if (!session?.openDirectory || session.archived) throw new Error('No active workshop directory');
      const cwd = await realpath(session.openDirectory);
      if (req.body.engine === 'remotion') {
        const result = await videoTask(runs, sessionId, cwd, op, input);
        return res.json({ ok: true, result });
      }
      if (req.body.engine !== 'photo') throw new Error('Unknown engine');
      if (!file || !isAbsolute(file)) throw new Error('请设置 CLAW_PHOTOCRAFT_CLI 指向兼容版本的 photocraft-cli');
      if (['open','new'].includes(op) && !(await authorized(cwd))) throw new Error('请在创意工坊目录菜单授权 PhotoCraft 读写此目录：' + cwd);
      const result = await photos.execute(sessionId, cwd, op, input);
      res.json({ ok: true, result });
    } catch (e) { res.status(409).json({ ok: false, error: e.message }); }
    finally {
      active.delete(sessionId);
      if (closed.delete(sessionId)) void release(sessionId);
    }
  });
}
