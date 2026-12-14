import { realpath, stat, writeFile, mkdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { PREBUILT_WORKSPACES_ROOT } from '../shared/constants.js';
import { isAbsolute, join, resolve } from 'node:path';
import { photoInstaller } from './photo-install.js';
import { authenticateInternalToken } from '../auth.js';
import { createRemotionTools, REMOTION_VERSION, videoTask } from './remotion.js';
import { createRemotionBrowser } from './remotion-browser.js';
import { createPhotoDesk, desktopProgram } from './photo.js';

import { setupPreviews } from './preview.js';
import { workshopSettings } from './settings.js';

export function setupWorkshopEngines(app, express, { runs, lookup, lifecycle, photos = createPhotoDesk(runs, {}), browsers, tools, installer }) {
  const settings = workshopSettings();
  // Programs and shared resources the workshop owns, independent of temp folders.
  const engines = join(PREBUILT_WORKSPACES_ROOT, 'creative-workshop', 'engines');
  installer ??= photoInstaller(runs, engines, {
    env: { SystemRoot: process.env.SystemRoot, get CLAW_PHOTOCRAFT_CLI() { return settings.get().effective.cli; }, LOCALAPPDATA: process.env.LOCALAPPDATA, ProgramFiles: process.env.ProgramFiles },
  });
  browsers ??= createRemotionBrowser(runs, engines, { version: REMOTION_VERSION });
  tools ??= createRemotionTools(runs, engines, { cache: join(engines, 'npm-cache') });
  const documents = () => photos?.list() ?? [];
  const prefix = '/protoclaw/creative_workshop';
  const previews = setupPreviews(app,express,{prefix,runs,settings,documents});
  app.get(`${prefix}/settings`, (_req,res) => res.json({ok:true, ...settings.get()}));
  app.post(`${prefix}/settings`, express.json(), async (req,res) => {
    if (authenticateInternalToken(req) || req.get('X-Workshop-Consent') !== 'settings') return res.sendStatus(403);
    try { res.json({ok:true, ...await settings.update(req.body,'user')}); }
    catch (e) { res.status(409).json({ok:false,error:e.message}); }
  });
  app.get(`${prefix}/photo_program`, async (_req, res) => {
    try { res.json({ ok: true, program: await installer.discover(), version: installer.version, supported: installer.supported }); }
    catch (e) { res.status(409).json({ ok: false, error: e.message }); }
  });
  // What the home page's download window shows: which engines are in place and
  // which are not. Nothing is downloaded by reading this.
  app.get(`${prefix}/engines`, async (_req, res) => {
    try {
      const photo = await installer.discover();
      res.json({ ok: true, photo, photoVersion: installer.version, photoSupported: installer.supported, browser: await browsers.discover() });
    } catch (e) { res.status(409).json({ ok: false, error: e.message }); }
  });
  // These two routes are the confirmed click in the home page's download window:
  // how a person prepares an engine ahead of time. An agent never calls them —
  // it has workshop_prepare, which is the same work without the click.
  app.post(`${prefix}/browser_prepare`, async (req, res) => {
    if (authenticateInternalToken(req) || req.get('X-Workshop-Consent') !== 'browser-download') return res.sendStatus(403);
    try { res.json({ ok: true, file: await browsers.prepare({ cli: await tools.ensure(), sessionId: 'creative-workshop' }) }); }
    catch (e) { res.status(409).json({ ok: false, error: e.message }); }
  });
  app.post(`${prefix}/photo_prepare`, express.json(), async (req, res) => {
    if (authenticateInternalToken(req) || req.get('X-Workshop-Consent') !== `install-${installer.version}`) return res.sendStatus(403);
    try { res.json({ ok: true, program: await installer.prepare() }); }
    catch (e) { res.status(409).json({ ok: false, error: e.message }); }
  });
  const grants = join(PREBUILT_WORKSPACES_ROOT, 'creative-workshop', 'photo-grants');
  const grant = root => join(grants, createHash('sha256').update(root).digest('hex'));
  async function authorized(root) {
    try { return await readFile(grant(root), 'utf8') === root; }
    catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  const closed = new Set();
  async function release(sessionId) {
    const doc = documents().find(item => item.sessionId === sessionId);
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
  app.get(`${prefix}/documents`, (_req, res) => res.json({ ok: true, documents: documents() }));
  app.post(`${prefix}/recover`, express.json(), async (req, res) => {
    const { sessionId, name } = req.body || {};
    try {
      if (active.has(sessionId) || !documents().some(d => d.sessionId === sessionId && d.dirty)) throw new Error('No pending draft or editor busy');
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
      if (req.body.engine === 'workshop') {
        // What the model reads before starting, or when a tool said something is
        // missing: whether both engines are in place. Reading installs nothing.
        if (op === 'settings') {
          const [photo, browser] = await Promise.all([installer.discover(), browsers.discover()]);
          return res.json({ ok: true, result: { ...settings.get(), engines: { photo: !!photo, browser: !!browser } } });
        }
        // The Agent's own step when an engine is missing: the same work as the
        // download window's click, without the click. It waits for the result.
        if (op === 'prepare') {
          if (input?.engine === 'photo') return res.json({ ok: true, result: await installer.prepare() });
          if (input?.engine === 'browser') {
            const cli = await tools.ensure();
            return res.json({ ok: true, result: { file: await browsers.discover() ?? await browsers.prepare({ cli, sessionId: 'creative-workshop' }) } });
          }
          throw new Error('engine 应填 photo 或 browser');
        }
        // Paths are the agent's to fix (a stale one is cleared the same way). Undo
        // is a person's action in the settings window.
        if (op !== 'configure' || input?.undo) throw new Error('Unsupported settings operation');
        return res.json({ok:true,result:await settings.update(input,'agent')});
      }
      const cwd = await realpath(session.openDirectory);
      if (req.body.engine === 'remotion') {
        const result = await videoTask(runs, sessionId, cwd, op, input, settings.environment(), { browsers, cache: join(engines, 'npm-cache') });
        if (op === 'preview' || (['still','render'].includes(op) && (!input.composition || input.composition === 'Main'))) {
          previews.publish(sessionId,{name:input.project,root:result.root});
        }
        return res.json({ ok: true, result });
      }
      if (req.body.engine !== 'photo') throw new Error('Unknown engine');
      let connection;
      if (['new','open','desktop','desktop_status','view','handoff'].includes(op)) {
        const {port: rawPort, tokenFile} = settings.get().effective;
        const port = Number(rawPort);
        // Missing, the Agent installs it itself (workshop_prepare); a tool only says so.
        const program = await installer.discover();
        if (!program) throw new Error('PhotoCraft 还没装：调用 workshop_prepare（engine 填 photo）下载，约 216 MB，装好后重试，不需要配置');
        const bridge = Number.isInteger(port) && port > 0 && port <= 65535 && tokenFile ? { port, tokenFile } : null;
        // Without a desktop connection of the user's own, the workshop opens its own
        // PhotoCraft window, for a folder the user already granted to the engine.
        const granted = await authorized(cwd);
        connection = { file: program.file, bridge,
          desktop: bridge || !granted ? null : { program: desktopProgram(program.file), tokenFile: join(PREBUILT_WORKSPACES_ROOT, 'creative-workshop', 'desktop', 'control.token') },
          reason: bridge || granted ? undefined : '桌面协作需要这个目录的 PhotoCraft 授权：请用户在所属项目的项目页点目录按钮，选「授权 PhotoCraft 读写此目录」' };
      }
      if (['open','new'].includes(op) && !(await authorized(cwd))) throw new Error('PhotoCraft 还不能读写这个目录：请用户在所属项目的项目页点目录按钮，选「授权 PhotoCraft 读写此目录」。目录：' + cwd);
      const result = await photos.execute(sessionId, cwd, op, input, connection);
      if (['preview','edit','place','new','open'].includes(op)) {
        const doc = documents().find(d=>d.sessionId===sessionId);
        if (doc && (!doc.desktop || op === 'preview')) {
          try {
            const image = op === 'preview' ? result : await photos.execute(sessionId,cwd,'preview');
            previews.publish(sessionId,{name:doc.name,image});
          } catch (e) {
            result.previewError = e.message;
            previews.publish(sessionId,{name:doc.name,previewError:e.message});
          }
        }
      }
      res.json({ ok: true, result });
    } catch (e) { res.status(409).json({ ok: false, error: e.message }); }
    finally {
      active.delete(sessionId);
      if (closed.delete(sessionId)) void release(sessionId);
    }
  });
}
