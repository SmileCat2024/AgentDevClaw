/**
 * 作品与封面（ADR-0073）。
 *
 * 项目页看到的「作品」来自产出记录这本账（ledger.js）：成品按时间在前，
 * 工程按最近使用在前，各自带着位置。账由官方工具在做成时写入，这里只读；
 * 文件还在不在由这里核对，确认不在的条目不显示，并从账上去掉。
 *
 * 没经过官方工具的产出不在账上，作品页不列。
 *
 * 首页小组件看的是跨项目的那一面：recent_projects 是最近在用的项目卡片（按最近
 * 活动排，带封面来源），recent_works 是跨项目最近的成品（只读账、新的在前，带上
 * 项目名）；两者都不核对文件（那是项目页打开时的事），封面图由 cover_file 按项目取。
 *
 * 封面：人选定的一张图优先；没选就取账上最新的一张图（导出、抽帧、成片
 * 配图、工程截图都算）；账上没有图，退回旧办法——目录里最新的一张图片。
 * 人也可以把目录里的这张图固定下来。目录浏览有上限（两层、400 项）、
 * 不跟随链接。
 *
 * 读取文件只能经这里：账上的条目按编号取；封面是账上的图，或目录里逐段
 * 都是普通名字、沿途和目标都不是链接的一张图。
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { authenticateInternalToken } from '../auth.js';
import { getCreativeWorkshopProject, listCreativeWorkshopProjects } from '../routes/creative-workshop-projects.js';
import { readSessionIndexShared } from '../shared/session-access.js';
import { createWorkshopLedger, isValidLedgerProject } from './ledger.js';

// What the workshop shows itself. The other formats keep "copy the path".
const shown = { png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', svg:'image/svg+xml', mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime', wav:'audio/wav', mp3:'audio/mpeg' };
const kind = name => ({ png:'image', jpg:'image', jpeg:'image', gif:'image', webp:'image', mp4:'video', webm:'video', mov:'video', wav:'audio', mp3:'audio' })[extname(name).slice(1).toLowerCase()] || null;
// A cover is a picture. An SVG carries scripts and is not one.
const picture = name => /\.(png|jpe?g|webp|gif)$/i.test(name);
const allowed = name => !name.startsWith('.') && name !== 'node_modules' && !/[\\/:\0]/.test(name);
const newest = (a, b) => b.at - a.at;

// One bounded look into a creation folder: two levels deep, at most 400 entries,
// never through a link. `visit` gets a file's path relative to the folder.
async function walk(root, visit) {
  let seen = 0;
  async function step(dir, rel, depth) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++seen > 400) return;
      if (!allowed(entry.name) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (depth < 2 && entry.name !== 'src' && entry.name !== 'public') await step(join(dir, entry.name), rel + entry.name + '/', depth + 1); }
      else if (entry.isFile()) await visit(join(dir, entry.name), rel + entry.name);
    }
  }
  await step(root, '', 0);
}

export function setupWorkshopWorks(app, readWorkspaceState, express, { ledger = createWorkshopLedger() } = {}) {
  const json = express.json();
  // The folder a card stands for: a project's own, else the workshop's default.
  // Given as the real path, which is how the tools record it: a chosen cover is
  // compared with it to tell whether the card's folder changed.
  async function folder(project) {
    const item = project && await getCreativeWorkshopProject(project);
    const root = item?.defaultDirectory || (await readWorkspaceState('creative-workshop')).forms?.['startup-form']?.work_dir;
    if (!root || !isAbsolute(root)) return null;
    return realpath(root).catch(() => root);
  }
  // A creation folder and a path inside it. Every part is an ordinary name, and
  // nothing on the way is a link.
  async function locate(project, path) {
    const root = await folder(project);
    if (!root) throw new Error('请先选择创作目录');
    const parts = path ? path.split('/') : [];
    if (parts.some(x => !x || !allowed(x))) throw new Error('Invalid folder');
    const target = resolve(root, ...parts);
    // Not there any more is its own answer; a link on the way is another.
    const real = await realpath(target).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw Object.assign(new Error('文件已不存在，请刷新列表'), { code: 'ENOENT' });
      throw error;
    });
    if (real !== target) throw new Error('请选择实际目录，不进入链接');
    return target;
  }
  const keyOf = project => {
    if (!isValidLedgerProject(project)) throw Object.assign(new Error(`Invalid projectId: ${project}`), { statusCode: 400 });
    return project;
  };

  // ── What an entry in the ledger points at ─────────────────────────────────
  // The file itself: what a viewer opens. A Remotion work is a folder.
  const mainOf = item => join(item.dir, item.file);
  // The picture that stands for an entry in a grid or as a cover, if it has one:
  // an export, a still or a collected picture is its own; a film has the frame
  // made for it; a PhotoCraft work has its latest screenshot.
  function pictureOf(item) {
    if (item.kind === 'work') return item.shot ? ledger.shotPath(item.shot) : null;
    if (item.kind === 'render') return item.poster ? join(item.dir, item.poster) : null;
    return picture(item.file) ? mainOf(item) : null;
  }
  // Size of what is there, or null when the file is gone for certain. A folder
  // (a Remotion work) counts as present with no size.
  async function sizeOf(target) {
    try { const info = await stat(target); return info.isFile() ? info.size : -1; }
    catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? null : -1; }
  }
  // The card's entries whose files are still there, with each file's size.
  // Entries whose files are gone for certain leave the ledger; a folder that
  // cannot be read right now keeps its entries.
  async function present(key) {
    const { items, cover } = await ledger.section(key);
    const alive = [], gone = [], sizes = new Map();
    for (const item of items) {
      const size = await sizeOf(mainOf(item));
      (size === null ? gone : alive).push(item);
      sizes.set(item.id, size);
    }
    if (gone.length) await ledger.drop(key, gone.map(item => item.id));
    return { items: alive, cover, sizes };
  }

  // The picture a card shows: the one a person chose while it is still there,
  // else the newest picture among the card's entries, else the newest picture
  // in the folder (how it was before there was a ledger). `stale` says why a
  // chosen picture is not being shown: its file is gone, or the card's folder
  // changed under it (a screenshot the workshop keeps itself is not tied to
  // the folder and stays).
  async function coverOf(key, dir, { cover, items }) {
    let stale = null;
    if (cover) {
      if (cover.dir === dir || cover.dir === ledger.shotsDir) {
        const target = join(cover.dir, cover.file);
        if (await sizeOf(target) !== null) {
          const chosen = items.find(item => pictureOf(item) === target);
          return { source: 'pinned', target, item: chosen?.id, path: chosen ? undefined : cover.file, stale };
        }
        stale = 'missing';
      } else stale = 'moved';
    }
    const newestPicture = items.filter(item => pictureOf(item)).sort(newest)[0];
    if (newestPicture) {
      const target = pictureOf(newestPicture);
      if (await sizeOf(target) !== null) return { source: 'auto', item: newestPicture.id, target, stale };
    }
    if (dir) {
      let best = null;
      await walk(dir, async (file, rel) => {
        if (!picture(rel)) return;
        const info = await stat(file).catch(() => null);
        if (info && (!best || info.mtimeMs > best.modified)) best = { target: file, path: rel, modified: info.mtimeMs };
      });
      if (best) return { source: 'auto', path: best.path, target: best.target, stale };
    }
    return { source: 'none', stale };
  }
  const said = cover => ({ ok: true, source: cover.source, stale: cover.stale,
    ...(cover.item ? { item: cover.item } : {}), ...(cover.path ? { path: cover.path } : {}) });

  // ── Routes ────────────────────────────────────────────────────────────────
  const prefix = '/protoclaw/creative_workshop';
  const fail = (res, error) => res.status(error.code === 'ENOENT' ? 404 : error.statusCode || 400)
    .json({ ok: false, error: error.code === 'ENOENT' ? '文件已不存在，请刷新列表' : error.message });
  // The bytes of one file. Opened as a page of its own, a file (an SVG carries
  // scripts) runs in a sandbox, never with the workshop's origin. Range requests
  // are what let a video start before it is fully loaded.
  async function send(res, target, owned = false) {
    const type = shown[extname(target).slice(1).toLowerCase()];
    if (!type) throw new Error('这个文件不能在工坊内预览，请复制路径后用其他程序打开');
    // The workshop's own screenshots sit under a name it made up. Anything in a
    // creation folder must be an ordinary file, not a link. Not there any more
    // is its own answer; a link is another.
    if (!owned) {
      const real = await realpath(target).catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw Object.assign(new Error('文件已不存在，请刷新列表'), { code: 'ENOENT' });
        throw error;
      });
      if (real !== target) throw new Error('请选择实际文件，不进入链接');
    }
    if (!(await stat(target)).isFile()) throw new Error('Not a file');
    res.sendFile(target, { headers: { 'Content-Type': type, 'Content-Disposition': 'inline', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" } },
      error => { if (error && !res.headersSent) res.status(404).json({ ok: false, error: '文件已不存在，请刷新列表' }); });
  }
  const isShot = target => dirname(target) === ledger.shotsDir;

  // What a project page shows under 作品: outputs newest first, works most
  // recently used first.
  app.get(`${prefix}/works`, async (req, res) => {
    try {
      const { project = '' } = req.query;
      const key = keyOf(project);
      const dir = await folder(key);
      const { items, cover, sizes } = await present(key);
      const outputs = [];
      for (const item of items.filter(item => item.kind !== 'work').sort(newest)) {
        outputs.push({ id: item.id, kind: item.kind, file: item.file, dir: item.dir, at: item.at, work: item.work ?? null, size: Math.max(sizes.get(item.id), 0),
          image: picture(item.file), video: kind(item.file) === 'video', audio: kind(item.file) === 'audio',
          poster: item.kind === 'render' && !!item.poster && await sizeOf(join(item.dir, item.poster)) !== null });
      }
      const works = [];
      for (const item of items.filter(item => item.kind === 'work').sort(newest)) {
        works.push({ id: item.id, tool: item.tool, name: item.name, file: item.file, dir: item.dir, at: item.at,
          shot: !!item.shot && await sizeOf(ledger.shotPath(item.shot)) !== null,
          outputs: outputs.filter(output => output.work === item.name && output.dir === item.dir).length });
      }
      res.set('Cache-Control', 'no-store').json({ ok: true, works, outputs, cover: said(await coverOf(key, dir, { cover, items })) });
    } catch (e) { fail(res, e); }
  });

  // The newest finished works across every project: what a cover wall shows.
  // A project page's `works` looks at one project; this one reads the book only
  // and does not check the files (a project page does that when it opens).
  // `limit` is 1–20, 6 by default.
  app.get(`${prefix}/recent_works`, async (req, res) => {
    try {
      const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 6));
      const found = [];
      for (const [project, section] of Object.entries(await ledger.sections())) {
        if (!isValidLedgerProject(project) || !Array.isArray(section?.items)) continue;
        for (const item of section.items) if (item.kind === 'work') found.push({ project, item });
      }
      found.sort((a, b) => newest(a.item, b.item));
      const names = new Map((await listCreativeWorkshopProjects()).map(project => [project.id, project.name]));
      res.set('Cache-Control', 'no-store').json({ ok: true, works: found.slice(0, limit).map(({ project, item }) => ({
        id: item.id, tool: item.tool, name: item.name, file: item.file, dir: item.dir, at: item.at, project, projectName: names.get(project) || '' })) });
    } catch (e) { fail(res, e); }
  });

  // The cards a person was last in, newest first: what the home page's desktop
  // shows. "Last in" is the latest of what happened on a card — one of its chats
  // was updated, something was made in it, or the card's own record changed —
  // so a project with nothing made yet still sorts by its chats. The Default
  // card is listed like the others, under an empty id and name. Each comes with
  // whether it has a cover picture (`cover` and `stale`, the answer `cover`
  // gives); the picture itself is asked for by `cover_file`. `limit` is 1–20,
  // 4 by default.
  app.get(`${prefix}/recent_projects`, async (req, res) => {
    try {
      const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 4));
      const when = value => (typeof value === 'number' ? value : Date.parse(value)) || 0;
      const chats = new Map();
      for (const session of (await readSessionIndexShared('creative-workshop')).sessions) {
        const key = isValidLedgerProject(session.workshopProjectId) ? session.workshopProjectId : '';
        chats.set(key, Math.max(chats.get(key) || 0, when(session.updatedAt)));
      }
      const sections = await ledger.sections();
      const found = [{ id: '', name: '' }, ...await listCreativeWorkshopProjects()].map(item => {
        const items = sections[item.id]?.items;
        const made = Array.isArray(items) ? items.reduce((latest, entry) => Math.max(latest, when(entry.at)), 0) : 0;
        return { item, at: Math.max(made, chats.get(item.id) || 0, when(item.updatedAt), when(item.createdAt)) };
      });
      found.sort((a, b) => b.at - a.at);
      const projects = [];
      for (const { item, at } of found.slice(0, limit)) {
        const key = keyOf(item.id);
        const cover = await coverOf(key, await folder(key), await present(key));
        projects.push({ id: item.id, name: item.name, at, cover: cover.source, stale: cover.stale });
      }
      res.set('Cache-Control', 'no-store').json({ ok: true, projects });
    } catch (e) { fail(res, e); }
  });

  // Choosing a cover is a person's doing. The page says so with a header of its
  // own; a call with the internal token (a tool's) is refused whatever headers
  // it carries. No tool changes a cover.
  const persons = req => !authenticateInternalToken(req) && req.get('X-Workshop-Consent') === 'works';

  // A person chooses the card's cover: the picture of one of the card's entries,
  // or — when the newest picture in the folder is what the card has been showing
  // — a picture in the folder, given as its path there. `clear` gives the choice
  // up and the card goes back to the newest picture.
  app.post(`${prefix}/project_cover`, json, async (req, res) => {
    const { project = '', item, path, clear } = req.body || {};
    try {
      if (!persons(req)) return res.sendStatus(403);
      const key = keyOf(project);
      if (clear) await ledger.setCover(key, null);
      else if (typeof item === 'string') {
        const found = (await present(key)).items.find(other => other.id === item);
        const target = found && pictureOf(found);
        if (!target) throw new Error('这张图不能做封面');
        await ledger.setCover(key, isShot(target) ? { file: found.shot, dir: ledger.shotsDir } : { file: found.kind === 'render' ? found.poster : found.file, dir: found.dir });
      } else if (typeof path === 'string') {
        if (!picture(path)) throw new Error('封面只能是图片');
        const dir = await folder(key);
        await locate(key, path);
        await ledger.setCover(key, { file: path, dir });
      } else throw new Error('Specify an entry, a path, or clear');
      res.json(said(await coverOf(key, await folder(key), await present(key))));
    } catch (e) { fail(res, e); }
  });

  app.get(`${prefix}/cover`, async (req, res) => {
    try {
      const { project = '' } = req.query;
      const key = keyOf(project);
      res.set('Cache-Control', 'no-store').json(said(await coverOf(key, await folder(key), await present(key))));
    } catch (e) { fail(res, e); }
  });
  app.get(`${prefix}/cover_file`, async (req, res) => {
    try {
      const { project = '' } = req.query;
      const key = keyOf(project);
      const cover = await coverOf(key, await folder(key), await present(key));
      if (cover.source === 'none') return res.sendStatus(404);
      await send(res, cover.target, isShot(cover.target));
    } catch (e) { fail(res, e); }
  });

  // One entry's file, asked for by its id in the card's ledger; `picture` asks
  // for the picture that stands for the entry (a film's poster frame, a work's
  // screenshot).
  app.get(`${prefix}/work_file`, async (req, res) => {
    try {
      const { project = '', item, picture: asPicture } = req.query;
      const key = keyOf(project);
      if (typeof item !== 'string') throw Object.assign(new Error('Specify an entry'), { statusCode: 400 });
      const found = (await ledger.section(key)).items.find(other => other.id === item);
      if (!found) throw Object.assign(new Error('Unknown entry'), { statusCode: 404 });
      const target = found.kind === 'work' || asPicture === '1' ? pictureOf(found) : mainOf(found);
      if (!target) throw Object.assign(new Error('No picture'), { statusCode: 404 });
      await send(res, target, isShot(target));
    } catch (e) { fail(res, e); }
  });
}
