import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, extname } from 'node:path';
import { getCreativeWorkshopProject } from '../routes/creative-workshop-projects.js';

const formats = new Set(['.pcraft','.psd','.png','.jpg','.jpeg','.gif','.webp','.mp4','.webm','.mov','.wav','.mp3','.svg','.pdf']);
const allowed = name => !name.startsWith('.') && name !== 'node_modules' && !/[\\/:\0]/.test(name);
export function setupWorkshopWorks(app, readWorkspaceState) {
  app.get('/protoclaw/creative_workshop/works', async (req,res) => {
    try {
      const { project = '', path = '' } = req.query;
      if (typeof project !== 'string' || typeof path !== 'string') throw new Error('Invalid path');
      const item = project && await getCreativeWorkshopProject(project);
      const root = item?.defaultDirectory || (await readWorkspaceState('creative-workshop')).forms?.['startup-form']?.work_dir;
      if (!root || !isAbsolute(root)) throw new Error('请先选择创作目录');
      const parts = path ? path.split('/') : [];
      if (parts.some(x => !x || !allowed(x))) throw new Error('Invalid folder');
      const dir = resolve(root,...parts);
      if (await realpath(dir) !== dir) throw new Error('请选择实际目录，不进入链接');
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
}
