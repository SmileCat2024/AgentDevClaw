/**
 * 产出记录（ADR-0073）：工坊给自己记的一本「产出账」。
 *
 * 官方工具（PhotoCraft、Remotion）每做成一件事，工坊把产出的位置记一笔。
 * 不存文件副本：文件在哪就在哪，账上只有路径和几个事实。写入是工具成功的
 * 副作用，Agent 不需要做任何事；没经过官方工具的产出只是不在账上，不算错。
 *
 * 账按项目卡片归（'' 是「默认」），存在工坊自己的数据区
 * `workspaces/creative-workshop/works.json`；工程截图落在同级的 `shots/`。
 * 每张卡片的封面固定（人选定的那张图）记在同一份账里。
 *
 * 写入沿用仓库既有约定（参照 routes/creative-workshop-projects.js）：进程内
 * 读-改-写串行，落盘先写唯一临时文件、再单次 rename。串行只保证本服务进程
 * （账本的唯一写方）。文件存在但损坏一律显式报错，绝不当空账返回——否则
 * 下一次写入会用空账覆盖掉真实数据。
 */

import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { PREBUILT_WORKSPACES_ROOT } from '../shared/constants.js';
import { ensureDir } from '../shared/fs-helpers.js';

const SCHEMA_VERSION = 1;
// What a card keeps: the newest of each, so a long project cannot grow without end.
export const LEDGER_LIMITS = Object.freeze({ outputs: 300, stills: 60 });
const KINDS = new Set(['work', 'export', 'render', 'still']);
const TOOLS = new Set(['photo', 'remotion']);
const FIELDS = ['kind', 'tool', 'file', 'dir', 'name', 'work', 'shot', 'poster', 'frame', 'sessionId'];
const ID = /^wko_[0-9a-f]{12}$/;
const PROJECT = /^cwp_[0-9a-f]{12}$/;

export const isValidLedgerProject = key => key === '' || (typeof key === 'string' && PROJECT.test(key));

// A path inside a creation folder: ordinary names only, never a link target, a
// hidden entry or a way out of the folder.
const inside = name => typeof name === 'string' && name.length > 0
  && name.split('/').every(part => part && !part.startsWith('.') && part !== 'node_modules' && !/[\\/:*?"<>|\0]/.test(part));
const absolute = dir => typeof dir === 'string' && path.isAbsolute(dir) && !dir.includes('\0');
const extension = mime => ({ 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' })[mime] || 'png';

function corrupt(detail) {
  return Object.assign(new Error(`Creative workshop ledger is corrupted: ${detail}`), { statusCode: 500 });
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || !ID.test(raw.id || '') || !KINDS.has(raw.kind)) return null;
  if (!inside(raw.file) || !absolute(raw.dir) || typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
  if (raw.kind === 'work' && (!TOOLS.has(raw.tool) || typeof raw.name !== 'string' || !raw.name)) return null;
  if (raw.shot !== undefined && !inside(raw.shot)) return null;
  if (raw.poster !== undefined && !inside(raw.poster)) return null;
  return raw;
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw corrupt('root is not an object');
  if (raw.schemaVersion !== SCHEMA_VERSION) throw corrupt(`unsupported schemaVersion ${JSON.stringify(raw.schemaVersion)}`);
  if (!raw.projects || typeof raw.projects !== 'object' || Array.isArray(raw.projects)) throw corrupt('projects is not an object');
  for (const [key, section] of Object.entries(raw.projects)) {
    if (!isValidLedgerProject(key) || !section || !Array.isArray(section.items)) throw corrupt(`invalid section ${JSON.stringify(key)}`);
    const seen = new Set();
    for (const item of section.items) {
      if (!normalizeItem(item)) throw corrupt(`invalid item ${JSON.stringify(item)}`);
      if (seen.has(item.id)) throw corrupt(`duplicate item id: ${item.id}`);
      seen.add(item.id);
    }
    const cover = section.cover;
    if (cover !== undefined && (!cover || !inside(cover.file) || !absolute(cover.dir))) throw corrupt(`invalid cover in ${JSON.stringify(key)}`);
  }
  // Unknown fields are kept: a read-modify-write must not wash out what a later
  // version writes in.
  return raw;
}

// Gone for certain (deleted, renamed, folder moved). Anything else — a drive
// that is momentarily unreachable, a file that cannot be read — is not "gone":
// the entry stays and is asked about again next time.
export async function isGone(target) {
  try { await stat(target); return false; }
  catch (error) { return error.code === 'ENOENT' || error.code === 'ENOTDIR'; }
}

export function getCreativeWorkshopLedgerPath() {
  return path.join(PREBUILT_WORKSPACES_ROOT, 'creative-workshop', 'works.json');
}

export function getCreativeWorkshopShotsDir() {
  return path.join(PREBUILT_WORKSPACES_ROOT, 'creative-workshop', 'shots');
}

// Windows may keep a file that was just written open for a moment (an antivirus
// scan, the indexer), and replacing it then fails with a sharing violation. That
// passes; the replace is asked for again a few times before it counts as failed.
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
async function replace(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(from, to); }
    catch (error) {
      if (attempt >= 8 || !BUSY.has(error.code)) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

export function createWorkshopLedger({ file = getCreativeWorkshopLedgerPath(), shots = getCreativeWorkshopShotsDir(), limits = LEDGER_LIMITS } = {}) {
  // In-process serial lock. The chain holds each holder's release, which never
  // rejects, so one failed write cannot jam the next one.
  const lock = { chain: Promise.resolve() };
  function serialized(fn) {
    const previous = lock.chain;
    let release;
    lock.chain = new Promise(resolve => { release = resolve; });
    return previous.then(fn).finally(release);
  }

  async function read() {
    let raw;
    try { raw = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { schemaVersion: SCHEMA_VERSION, projects: {} };
      throw corrupt(error.message);
    }
    return normalize(raw);
  }

  async function write(store) {
    const temporary = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
    try {
      await ensureDir(path.dirname(file));
      await writeFile(temporary, JSON.stringify(store, null, 2), 'utf8');
      await replace(temporary, file);
    } catch (error) {
      await unlink(temporary).catch(() => null);
      throw error;
    }
  }

  function trim(section) {
    const works = section.items.filter(item => item.kind === 'work');
    const outputs = section.items.filter(item => item.kind !== 'work').sort((a, b) => b.at - a.at);
    let stills = 0;
    section.items = [...works, ...outputs.filter(item => item.kind !== 'still' || ++stills <= limits.stills).slice(0, limits.outputs)];
  }

  // One read-modify-write of a card's section. `change` returns what the caller
  // is told back.
  function update(key, change) {
    if (!isValidLedgerProject(key)) return Promise.reject(Object.assign(new Error(`Invalid projectId: ${key}`), { statusCode: 400 }));
    return serialized(async () => {
      const store = await read();
      const section = store.projects[key] ??= { items: [] };
      const result = await change(section);
      trim(section);
      await write(store);
      return result;
    });
  }

  const clean = item => Object.fromEntries(FIELDS.filter(name => item[name] !== undefined).map(name => [name, item[name]]));

  // When it was made. A caller that knows (a task that finished a moment ago)
  // says so; otherwise now.
  const when = item => Number.isFinite(item.at) ? item.at : Date.now();

  /**
   * 记一笔。`work`（工程）按「工具 + 目录 + 名字」只保留一条，再用时更新时间。
   * 其余种类每次追加一条。
   */
  function record(key, item) {
    if (!KINDS.has(item?.kind) || !inside(item.file) || !absolute(item.dir)) {
      return Promise.reject(Object.assign(new Error('Invalid ledger item'), { statusCode: 400 }));
    }
    if (item.kind === 'work' && (!TOOLS.has(item.tool) || !item.name)) {
      return Promise.reject(Object.assign(new Error('A work needs a tool and a name'), { statusCode: 400 }));
    }
    return update(key, section => {
      const found = item.kind === 'work'
        && section.items.find(other => other.kind === 'work' && other.tool === item.tool && other.dir === item.dir && other.name === item.name);
      if (found) {
        Object.assign(found, clean(item), { at: when(item) });
        return { ...found };
      }
      const made = { id: `wko_${randomBytes(6).toString('hex')}`, at: when(item), ...clean(item) };
      section.items.push(made);
      return { ...made };
    });
  }

  // Add a fact to an entry already in the ledger (a film gets its poster).
  function attach(key, id, patch) {
    return update(key, section => {
      const item = section.items.find(other => other.id === id);
      if (item) Object.assign(item, clean(patch));
      return item ? { ...item } : null;
    });
  }

  function drop(key, ids) {
    const gone = new Set(ids);
    return update(key, section => { section.items = section.items.filter(item => !gone.has(item.id)); });
  }

  // null clears the pin: the card goes back to the newest picture.
  function setCover(key, cover) {
    if (cover && (!inside(cover.file) || !absolute(cover.dir))) {
      return Promise.reject(Object.assign(new Error('Invalid cover'), { statusCode: 400 }));
    }
    return update(key, section => {
      if (cover) section.cover = { file: cover.file, dir: cover.dir };
      else delete section.cover;
      return cover ?? null;
    });
  }

  // A card's section as stored. Callers check the files themselves.
  async function section(key) {
    if (!isValidLedgerProject(key)) throw Object.assign(new Error(`Invalid projectId: ${key}`), { statusCode: 400 });
    return (await read()).projects[key] ?? { items: [] };
  }

  // Every card's section as stored, keyed by project: the view across projects
  // (what the home page shows). Same rule as `section`: callers check the files.
  async function sections() {
    return (await read()).projects;
  }

  /**
   * 工程截图：PhotoCraft 的「看画面」是内存里的图片数据，不是磁盘文件。
   * 工坊把它存成自己的一张图，每份工程只留最新一张；画面没变就不重写。
   * 写入发生在工具返回之后，同一份工程的两次看画面可能前后脚到：同一张
   * 图的写入按先后排队，最新的画面一定最后落盘。
   */
  const lastShot = new Map(), writings = new Map();
  function shot(key, work, image) {
    if (!image?.data) return Promise.resolve(null);
    const bytes = Buffer.from(image.data, 'base64');
    const digest = createHash('sha1').update(bytes).digest('hex');
    const name = `${createHash('sha1').update(`${work.dir}\0${work.tool}\0${work.name}`).digest('hex')}.${extension(image.mime)}`;
    const writing = (writings.get(name) ?? Promise.resolve()).then(async () => {
      if (lastShot.get(name) === digest) return;
      await ensureDir(shots);
      const staged = path.join(shots, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
      try { await writeFile(staged, bytes); await replace(staged, path.join(shots, name)); }
      catch (error) { await unlink(staged).catch(() => null); throw error; }
      lastShot.set(name, digest);
    });
    writings.set(name, writing.catch(() => {}));
    return writing.then(() => record(key, { kind: 'work', tool: work.tool, name: work.name, file: work.file ?? work.name, dir: work.dir, shot: name, sessionId: work.sessionId }));
  }

  return { record, attach, drop, setCover, section, sections, shot, shotsDir: shots, shotPath: name => path.join(shots, name) };
}
