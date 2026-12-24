import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, link, unlink, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { connectPhoto } from './photo-mcp.js';

export const desktopProgram = file => join(dirname(file), process.platform === 'win32' ? 'photocraft.exe' : 'photocraft');
async function openDesktop(file, path) {
  const child = spawn(desktopProgram(file), [path], { detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref(); // The interactive application belongs to the user.
}

// How the workshop's own window is started. PhotoCraft also reads PHOTOCRAFT_*
// variables (a token next to a token file is a usage error), so none are
// inherited: this launch is the only source of its port, token file and folders.
export function desktopLaunch({ port, tokenFile, cwd }, env = process.env) {
  return { args: ['--control', String(port), '--control-token-file', tokenFile, '--automation-read-root', cwd, '--automation-write-root', cwd],
    env: Object.fromEntries(Object.entries(env).filter(([key]) => !/^PHOTOCRAFT_/i.test(key))) };
}

// A PhotoCraft window the workshop started: it picks the loopback port, keeps the
// token in a file inside the user's profile (the app creates it, and reuses it
// next time), and grants the engine the one folder the headless mode already
// got. Once open the window is the user's: nothing here ever quits it.
export async function startDesktop({ program, tokenFile, cwd }) {
  await mkdir(dirname(tokenFile), { recursive: true });
  // The port is read before the listener closes: once closed, address() is null
  // and the caller would wait forever for a window that never starts.
  const port = await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const picked = server.address().port;
      server.close(error => error ? reject(error) : resolve(picked));
    });
  });
  const plan = desktopLaunch({ port, tokenFile, cwd });
  const child = spawn(program, plan.args, { detached: true, stdio: 'ignore', env: plan.env });
  const window = { cwd, port, tokenFile, exited: false, code: null };
  child.once('error', () => { window.exited = true; });
  child.once('exit', code => { window.exited = true; window.code = code; });
  try { await once(child, 'spawn'); }
  catch (e) { throw new Error(`无法启动 PhotoCraft 桌面程序：${e.message}`, { cause: e }); }
  child.unref();
  return window;
}

async function fingerprint(path) {
  try { return createHash('sha256').update(await readFile(path)).digest('hex'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function filename(name, suffix) {
  if (!name || basename(name) !== name || /[\\/:*?"<>|]/.test(name) || !name.endsWith(suffix)) throw new Error(`Use a filename ending in ${suffix} in the authorized directory`);
  return name;
}

export function createPhotoDesk(runs, { file: defaultFile, bridge: defaultBridge, connect = connectPhoto, launch = startDesktop, open: openSaved = openDesktop, reachMs = 45000, retryMs = 500 } = {}) {
  const docs = new Map(), busy = new Set(), publishing = new Set(), windows = new Map();
  let desktopOwner;
  // The window this workshop started for a creation folder, started on first use.
  async function window(root, desktop) {
    const known = windows.get(root);
    if (known instanceof Promise) return known;
    if (known && !known.exited) return known;
    const started = launch({ ...desktop, cwd: root });
    windows.set(root, started);
    started.catch(() => { if (windows.get(root) === started) windows.delete(root); });
    const live = await started;
    windows.set(root, live);
    return live;
  }
  // The window may still be opening its port. Keep asking until the engine itself
  // answers, the window is gone, or time runs out; only this read is repeated.
  async function reach(spec, live) {
    const until = Date.now() + reachMs;
    for (;;) {
      try { return await connect(runs, spec); }
      catch (e) {
        if (!live) throw e;
        if (live.exited) throw new Error(`PhotoCraft 桌面窗口未能启动（退出码 ${live.code ?? '未知'}）。请确认程序完整，或改用自己打开的 PhotoCraft：在创意工坊设置的「创作引擎」页填写桌面控制端口和凭证文件路径`, { cause: e });
        if (Date.now() >= until) throw new Error(`PhotoCraft 桌面窗口没有在 ${Math.round(reachMs / 1000)} 秒内响应：${e.message}`, { cause: e });
        await delay(retryMs);
      }
    }
  }
  async function save(d, alternate) {
    const name = alternate ? filename(alternate, '.pcraft') : d.name;
    const path = join(d.cwd, name);
    const expected = alternate ? null : d.hash;
    const key = path.toLowerCase();
    if (publishing.has(key)) throw new Error('Another document is saving here');
    publishing.add(key);
    // PhotoCraft names a document after the file it is saved to and keeps that
    // name inside the file. The work is therefore saved under its own name in a
    // holding folder and published from there: saved under a made-up file name,
    // that name is what the person sees once the work opens in PhotoCraft.
    const holding = join(d.cwd, `.${randomUUID()}`);
    const temp = join(holding, name);
    try {
      await mkdir(holding);
      const result = await d.pc.call('doc_save', { path: `${basename(holding)}/${name}` });
      if (result.warnings?.length) throw new Error(result.warnings.join('; '));
      const hash = await fingerprint(temp);
      if (!hash || (await fingerprint(path)) !== expected) throw new Error('File changed or already exists. Save under a new name.');
      if (expected) await rename(temp, path);
      else await link(temp, path);
      Object.assign(d, { name, hash, dirty: false, error: undefined });
    } catch (e) { d.error = e.message; throw e; }
    // Only what this save created is removed: the staged file, then the empty folder.
    finally { publishing.delete(key); await unlink(temp).catch(() => {}); await rmdir(holding).catch(() => {}); }
  }
  async function execute(sessionId, cwd, op, input = {}, connection = {}) {
    // connection.desktop: how to start a window when the user has no desktop
    // connection of their own (connection.bridge). reason: what to do instead.
    const { file = defaultFile, bridge: configured = defaultBridge, desktop, reason } = connection;
    let bridge = configured, live;
    const open = spec => reach(spec, live);
    if (busy.has(sessionId)) throw new Error('PhotoCraft busy');
    busy.add(sessionId);
    try {
      let d = docs.get(sessionId);
      if (cwd && d && cwd !== d.cwd) throw new Error('Document directory changed');
      if (['desktop_status','desktop'].includes(op) && !bridge && desktop) {
        live = await window(await realpath(cwd), desktop);
        bridge = { port: live.port, tokenFile: live.tokenFile };
      }
      if (op === 'desktop_status') {
        if (!bridge) throw new Error(reason || 'Desktop control connection not configured');
        const probe = await open({ sessionId, cwd, file, bridge });
        try { return probe.status.session; } finally { await probe.close(); }
      }
      if (['new','open','desktop'].includes(op)) {
        if (d) throw new Error('Close the current document first');
        const desktopMode = op === 'desktop';
        if (desktopMode && !bridge) throw new Error(reason || 'Desktop control connection not configured');
        const root = await realpath(cwd);
        if (desktopMode && desktopOwner) throw new Error('Desktop already in use');
        if (desktopMode) desktopOwner = sessionId;
        let pc;
        try { pc = await open({ sessionId, cwd: root, file, bridge: desktopMode ? bridge : null }); }
        catch (e) { if (desktopMode) desktopOwner = null; throw e; }
        pc.done.then(() => {
          if (docs.get(sessionId)?.pc === pc) docs.delete(sessionId);
          if (desktopMode && desktopOwner === sessionId) desktopOwner = null;
        });
        d = { cwd: root, pc, desktop: desktopMode, file, hash: null };
        try {
          if (desktopMode) {
            const s = pc.status.session;
            const doc = s.documents.find(x => x.index === s.active);
            if (!doc || s.active !== input.index || doc.name !== input.name || s.documents.filter(x => x.name === doc.name).length !== 1) throw new Error('Verify active desktop document index and unique name');
            Object.assign(d, { index: s.active, name: doc.name, revision: doc.revision });
          } else {
            if ([pc.status.read_folder, pc.status.write_folder].some(folder => resolve(folder) !== root)) throw new Error('Unexpected PhotoCraft folder grant');
            const name = filename(input.name, '.pcraft');
            d.name = name;
            if (op === 'new') {
              if (await fingerprint(join(root, name))) throw new Error('File exists');
              await pc.call('doc_new', { name, width: input.width, height: input.height });
            } else {
              const source = join(root, name);
              if (await realpath(source) !== source) throw new Error('Use an ordinary source file');
              const hash = await fingerprint(source);
              await pc.call('doc_open', { path: name });
              if (input.inPlace === true) d.hash = hash;
              else d.name = `${name.slice(0,-7)}-work-${randomUUID().slice(0,8)}.pcraft`;
            }
          }
        } catch (e) { await pc.close(); throw e; }
        docs.set(sessionId, d);
        if (!desktopMode) { d.dirty = true; await save(d); }
        return { name: d.name, version: pc.version, desktop: desktopMode };
      }
      if (!d) throw new Error('Open a document first');
      let shown;
      if (op === 'view' || op === 'handoff') {
        if (d.desktop || d.dirty) throw new Error('Use a saved headless document');
        const path = join(d.cwd, d.name);
        if (await fingerprint(path) !== d.hash) throw new Error('File changed; verify before opening');
        // In the workshop's own window the file goes through the bridge, so later
        // desktop tools reach that very window. A desktop another conversation is
        // editing keeps its active document: that file opens in a plain window.
        const shared = desktop && !configured && !desktopOwner;
        if (shared) {
          live = await window(d.cwd, desktop);
          const pc = await reach({ sessionId, cwd: d.cwd, file: d.file, bridge: { port: live.port, tokenFile: live.tokenFile } }, live);
          try {
            const before = pc.status.session.documents.length;
            await pc.call('doc_open', { path });
            if ((await pc.call('session_list')).session.documents.length <= before) throw new Error('桌面窗口没有打开这份文档');
          } finally { await pc.close(); }
          shown = { window: 'workshop' };
        } else { await openSaved(d.file, path); shown = { window: 'external' }; }
        if (op === 'view') return { path, editing: 'headless', ...shown };
      }
      if (op === 'close' || op === 'handoff') {
        if (d.dirty) throw new Error('Unsaved edits: use photo_save_as before closing');
        const result = await d.pc.close();
        if (!result.released) throw new Error('Engine release not confirmed');
        docs.delete(sessionId);
        return { name: d.name, released: true, ...shown };
      }
      if (op === 'save_as' && !d.desktop) { await save(d, filename(input.name, '.pcraft')); return { name: d.name }; }
      if (d.desktop) {
        const s = (await d.pc.call('session_list')).session;
        const doc = s.documents.find(x => x.index === s.active);
        if (s.active !== d.index || doc?.name !== d.name || doc.revision !== d.revision || s.documents.filter(x => x.name === d.name).length !== 1) throw new Error('Desktop target changed; disconnect and verify before editing');
      }
      if (op === 'inspect') return d.pc.call('doc_inspect');
      if (op === 'preview') return { source: d.desktop ? 'window' : 'canvas', ...await d.pc.call('render_preview') };
      if (op === 'commands') return d.pc.call('command_list', { search: input.search });
      if (op === 'export' && !d.desktop) {
        const path = filename(input.name, '.png');
        if (await fingerprint(join(d.cwd, path))) throw new Error('File exists');
        return d.pc.call('doc_export', { path });
      }
      if (op === 'edit') {
        if (!/^(layer|type|select|gradient|filter|image|edit|view|adjustment|shape)\./.test(input.id) || !input.params || typeof input.params !== 'object' || Array.isArray(input.params)) throw new Error('Specify an editing command id and params as an object');
      } else if (op !== 'place' || d.desktop) throw new Error('Unsupported operation for this mode');
      if (!d.desktop) d.dirty = true;
      const result = op === 'place' ? await d.pc.call('doc_place', { path: input.path, fit: true }) : await d.pc.call('command_run', { id: input.id, params: input.params });
      if (d.desktop) {
        const s = (await d.pc.call('session_list')).session;
        const doc = s.documents.find(x => x.index === s.active);
        if (s.active !== d.index || doc?.name !== d.name) throw new Error('Target changed during edit; inspect before continuing');
        d.revision = doc.revision;
      } else await save(d);
      return { result, name: d.name, saved: !d.desktop };
    } finally { busy.delete(sessionId); }
  }
  return { execute, list: () => [...docs].map(([sessionId,{name,desktop,dirty,error}]) => ({ sessionId,name,desktop,dirty,error })) };
}
