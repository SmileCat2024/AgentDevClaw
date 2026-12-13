import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, rename, link, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function openDesktop(file, path) {
  const child = spawn(join(dirname(file), process.platform === 'win32' ? 'photocraft.exe' : 'photocraft'), [path], { detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref(); // The interactive application belongs to the user.
}
import { connectPhoto } from './photo-mcp.js';

async function fingerprint(path) {
  try { return createHash('sha256').update(await readFile(path)).digest('hex'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function filename(name, suffix) {
  if (!name || basename(name) !== name || /[\\/:*?"<>|]/.test(name) || !name.endsWith(suffix)) throw new Error(`Use a filename ending in ${suffix} in the authorized directory`);
  return name;
}

export function createPhotoDesk(runs, { file: defaultFile, bridge: defaultBridge, connect = connectPhoto }) {
  const docs = new Map(), busy = new Set(), publishing = new Set();
  let desktopOwner;
  async function save(d, alternate) {
    const name = alternate ? filename(alternate, '.pcraft') : d.name;
    const path = join(d.cwd, name);
    const expected = alternate ? null : d.hash;
    const key = path.toLowerCase();
    if (publishing.has(key)) throw new Error('Another document is saving here');
    publishing.add(key);
    const stage = `${randomUUID()}.pcraft`;
    const temp = join(d.cwd, stage);
    try {
      const result = await d.pc.call('doc_save', { path: stage });
      if (result.warnings?.length) throw new Error(result.warnings.join('; '));
      const hash = await fingerprint(temp);
      if (!hash || (await fingerprint(path)) !== expected) throw new Error('File changed or already exists. Save under a new name.');
      if (expected) await rename(temp, path);
      else await link(temp, path);
      Object.assign(d, { name, hash, dirty: false, error: undefined });
    } catch (e) { d.error = e.message; throw e; }
    finally { publishing.delete(key); await unlink(temp).catch(() => {}); }
  }
  async function execute(sessionId, cwd, op, input = {}, connection = {}) {
    const { file = defaultFile, bridge = defaultBridge } = connection;
    if (busy.has(sessionId)) throw new Error('PhotoCraft busy');
    busy.add(sessionId);
    try {
      let d = docs.get(sessionId);
      if (cwd && d && cwd !== d.cwd) throw new Error('Document directory changed');
      if (op === 'desktop_status') {
        if (!bridge) throw new Error('Desktop control connection not configured');
        const probe = await connect(runs, { sessionId, cwd, file, bridge });
        try { return probe.status.session; } finally { await probe.close(); }
      }
      if (['new','open','desktop'].includes(op)) {
        if (d) throw new Error('Close the current document first');
        const desktop = op === 'desktop';
        if (desktop && !bridge) throw new Error('Desktop control connection not configured');
        const root = await realpath(cwd);
        if (desktop && desktopOwner) throw new Error('Desktop already in use');
        if (desktop) desktopOwner = sessionId;
        let pc;
        try { pc = await connect(runs, { sessionId, cwd: root, file, bridge: desktop ? bridge : null }); }
        catch (e) { if (desktop) desktopOwner = null; throw e; }
        pc.done.then(() => {
          if (docs.get(sessionId)?.pc === pc) docs.delete(sessionId);
          if (desktop && desktopOwner === sessionId) desktopOwner = null;
        });
        d = { cwd: root, pc, desktop, file, hash: null };
        try {
          if (desktop) {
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
        if (!desktop) { d.dirty = true; await save(d); }
        return { name: d.name, version: pc.version, desktop };
      }
      if (!d) throw new Error('Open a document first');
      if (op === 'view' || op === 'handoff') {
        if (d.desktop || d.dirty) throw new Error('Use a saved headless document');
        const path = join(d.cwd, d.name);
        if (await fingerprint(path) !== d.hash) throw new Error('File changed; verify before opening');
        await openDesktop(d.file, path);
        if (op === 'view') return { path, editing: 'headless' };
      }
      if (op === 'close' || op === 'handoff') {
        if (d.dirty) throw new Error('Unsaved edits: use photo_save_as before closing');
        const result = await d.pc.close();
        if (!result.released) throw new Error('Engine release not confirmed');
        docs.delete(sessionId);
        return { name: d.name, released: true };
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
