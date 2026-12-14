import { mkdtemp, readFile, rm, realpath, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const media = {png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',svg:'image/svg+xml',mp3:'audio/mpeg',wav:'audio/wav',mp4:'video/mp4',webm:'video/webm',woff2:'font/woff2',woff:'font/woff',ttf:'font/ttf',otf:'font/otf'};
// Give the opaque frame media bytes only, never a Claw URL or an access token.
export async function playerAssets(root) {
  const files = [];
  let total = 0;
  async function visit(dir,prefix) {
    if (await realpath(dir) !== dir) throw new Error('Invalid asset directory');
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const path = join(dir,entry.name), name = prefix + entry.name;
      if (entry.isDirectory()) { await visit(path,name+'/'); continue; }
      const ext = entry.name.split('.').pop().toLowerCase();
      if (!entry.isFile() || !Object.hasOwn(media,ext)) continue;
      const {size,mtimeMs} = await stat(path);
      total += size;
      if (total > 32*1024*1024) throw new Error('预览素材超过 32 MiB，请使用 Studio 检查完整工程');
      files.push({name,size,lastModified:mtimeMs,src:`data:${media[ext]};base64,${(await readFile(path)).toString('base64')}`});
    }
  }
  await visit(join(root,'public'),'');
  return files;
}

export async function buildPlayer(runs, sessionId, root) {
  if (await realpath(root) !== root) throw new Error('Invalid project directory');
  const temp = await mkdtemp(join(tmpdir(),'cw-player-'));
  const output = join(temp,'player.json');
  try {
    const job = runs.start({ sessionId, cwd:root, kind:'remotion-preview', file:process.execPath,
      args:[fileURLToPath(new URL('./player-build.cjs',import.meta.url)),output] });
    const r = await job.done;
    if (r.state !== 'completed') throw new Error(r.error || r.state);
    if ((await stat(output)).size > 16*1024*1024) throw new Error('Preview bundle exceeds 16 MB');
    return JSON.parse(await readFile(output,'utf8'));
  } finally { await rm(temp,{recursive:true,force:true}); }
}

export function setupPreviews(app,express,{prefix,runs,settings,documents}) {
  const current = new Map();
  // Finished films are reached through their task record, never through a path.
  const films = sessionId => runs.list().filter(r => r.sessionId === sessionId && r.kind === 'remotion-render' && r.state === 'completed' && r.output);
  function publish(id,item) {
    current.delete(id);
    current.set(id,{ ...item, revision:randomUUID() });
    if (current.size > 12) current.delete(current.keys().next().value);
  }
  app.get(`${prefix}/preview`,(req,res)=>{
    const {sessionId:id, revision, filmId} = req.query;
    const item = current.get(id);
    const tasks = runs.list().filter(r=>r.sessionId===id && r.kind !== 'remotion-preview');
    const recent = new Set(tasks.filter(r=>r.finishedAt).slice(-3));
    const availableFilms = films(id);
    const film = typeof filmId === 'string'
      ? availableFilms.find(run => run.id === filmId)
      : availableFilms.at(-1);
    res.set('Cache-Control','no-store').json({ok:true,revision:item?.revision,
      work:item && revision !== item.revision ? { name:item.name, image:item.image, error:item.previewError, video:!!item.root } : undefined,
      runs:tasks.filter(r=>!r.finishedAt || recent.has(r)),
      outputs:tasks.filter(r=>r.finishedAt && r.state === 'completed' && r.output && ['remotion-render','remotion-still'].includes(r.kind)).slice(-4).reverse(),
      film, change:settings.get().change,
      document:documents().find(d=>d.sessionId===id) });
  });
  // The film of a conversation, by the id of the render that made it. Range
  // requests let playback start and seek before the whole file is loaded.
  app.get(`${prefix}/film`,(req,res)=>{
    const {sessionId, id} = req.query;
    // A film belongs to one conversation: its id alone does not fetch it.
    const record = typeof sessionId === 'string' && typeof id === 'string' ? films(sessionId).find(r => r.id === id) : null;
    if (!record) return res.sendStatus(404);
    res.sendFile(record.output,{ headers:{ 'Content-Type':'video/mp4', 'Content-Disposition':'inline', 'Cache-Control':'no-store' } },
      error => { if (error && !res.headersSent) res.sendStatus(404); });
  });
  const builds = new Map();
  app.post(`${prefix}/player`,express.json(),async(req,res)=>{
    const {sessionId,revision} = req.body || {};
    const item = current.get(sessionId);
    if (!item?.root || item.revision !== revision) return res.sendStatus(409);
    try {
      if (!builds.has(revision)) builds.set(revision,buildPlayer(runs,sessionId,item.root).finally(()=>builds.delete(revision)));
      const bundle = await builds.get(revision);
      if (item !== current.get(sessionId)) return res.sendStatus(409);
      const assets = await playerAssets(item.root);
      if (item !== current.get(sessionId)) return res.status(409).json({error:'Preview changed'});
      res.set('Cache-Control','no-store').json({ok:true,bundle,assets});
    } catch(e) { res.status(409).json({ok:false,error:e.message}); }
  });
  return { publish, clear:id=>current.delete(id) };
}
