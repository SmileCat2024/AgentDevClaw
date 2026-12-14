import { readdir, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { getCreativeWorkshopProject } from '../routes/creative-workshop-projects.js';

const formats = new Set(['.pcraft','.psd','.png','.jpg','.jpeg','.gif','.webp','.mp4','.webm','.mov','.wav','.mp3','.svg','.pdf']);
// What the workshop shows itself. The other formats keep "copy the path".
const shown = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', svg:'image/svg+xml', mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime', wav:'audio/wav', mp3:'audio/mpeg' };
const allowed = name => !name.startsWith('.') && name !== 'node_modules' && !/[\\/:\0]/.test(name);
const pictures = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
// The newest picture in a creation folder becomes the project's cover on the
// home page: a poster's export or a video's frame, both are pictures on disk.
// The look is bounded — two levels deep, at most 400 entries — so a large
// folder cannot hold the home page back, and links are never followed.
async function cover(root) {
  let best = null, seen = 0;
  async function walk(dir, rel, depth) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++seen > 400) return;
      if (!allowed(entry.name) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (depth < 2) await walk(join(dir, entry.name), rel + entry.name + '/', depth + 1); }
      else if (entry.isFile() && pictures.has(extname(entry.name).toLowerCase())) {
        const info = await stat(join(dir, entry.name)).catch(() => null);
        if (info && (!best || info.mtimeMs > best.modified)) best = { path: rel + entry.name, modified: info.mtimeMs };
      }
    }
  }
  await walk(root, '', 0);
  return best;
}
export function setupWorkshopWorks(app, readWorkspaceState) {
  // A creation folder (a project's, else the workshop default) and a path inside
  // it. Every part is an ordinary name, and nothing on the way is a link.
  async function locate(project, path) {
    const item = project && await getCreativeWorkshopProject(project);
    const root = item?.defaultDirectory || (await readWorkspaceState('creative-workshop')).forms?.['startup-form']?.work_dir;
    if (!root || !isAbsolute(root)) throw new Error('请先选择创作目录');
    const parts = path ? path.split('/') : [];
    if (parts.some(x => !x || !allowed(x))) throw new Error('Invalid folder');
    const target = resolve(root,...parts);
    if (await realpath(target) !== target) throw new Error('请选择实际目录，不进入链接');
    return target;
  }
  app.get('/protoclaw/creative_workshop/works', async (req,res) => {
    try {
      const { project = '', path = '' } = req.query;
      if (typeof project !== 'string' || typeof path !== 'string') throw new Error('Invalid path');
      const dir = await locate(project, path);
      const entries = await readdir(dir,{withFileTypes:true});
      const items = [];
      for (const entry of entries) {
        const {name} = entry;
        if (!allowed(name) || entry.isSymbolicLink()) continue;
        const folder = entry.isDirectory();
        if (!folder && !(entry.isFile() && formats.has(extname(name).toLowerCase()))) continue;
        const info = await stat(join(dir,name));
        items.push({name,folder,modified:info.mtimeMs,size:info.size});
      }
      items.sort((a,b)=>Number(b.folder)-Number(a.folder) || b.modified-a.modified);
      res.set('Cache-Control','no-store').json({ok:true,dir,items});
    } catch (e) { res.status(e.statusCode || 400).json({ok:false,error:e.message}); }
  });
  app.get('/protoclaw/creative_workshop/cover', async (req, res) => {
    try {
      const { project = '' } = req.query;
      if (typeof project !== 'string') throw new Error('Invalid project');
      const found = await cover(await locate(project, ''));
      res.set('Cache-Control', 'no-store').json({ ok: true, path: found?.path || null });
    } catch (e) { res.status(e.statusCode || 400).json({ ok: false, error: e.message }); }
  });
  app.get('/protoclaw/creative_workshop/work_file', async (req,res) => {
    let file, type;
    try {
      const { project = '', path = '' } = req.query;
      if (typeof project !== 'string' || typeof path !== 'string') throw new Error('Invalid path');
      file = await locate(project, path);
      type = shown[extname(file).slice(1).toLowerCase()];
      if (!type || !(await stat(file)).isFile()) throw new Error('这个文件不能在工坊内预览，请复制路径后用其他程序打开');
    } catch (e) {
      const gone = e.code === 'ENOENT';
      return res.status(gone ? 404 : e.statusCode || 400).json({ok:false,error: gone ? '文件已不存在，请刷新列表' : e.message});
    }
    // Range requests are what let a video start before it is fully loaded.
    // Opened as a page of its own, a file (an SVG carries scripts) runs in a
    // sandbox, never with the workshop's origin.
    res.sendFile(file, { headers: { 'Content-Type': type, 'Content-Disposition': 'inline', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" } },
      error => { if (error && !res.headersSent) res.status(404).json({ok:false,error:'文件已不存在，请刷新列表'}); });
  });
}
