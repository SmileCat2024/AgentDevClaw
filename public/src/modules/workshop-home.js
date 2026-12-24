import { invoke } from './transport.js';

import { getCurrentLanguage } from './i18n-environment-state.js';
import { fullPath, showWork } from './workshop-works.js';
import {
  creativeWorkshopProjects,
  ensureCreativeWorkshopProjectsLoaded,
  upsertCreativeWorkshopProject,
} from './workshop-projects.js';

// The workshop's home has two levels, the same as what a person has on disk:
// the workshop holds projects, a project holds chats and what it made. Chats
// that belong to no project sit in the "Default" project, which is a card like
// the others.
const ID = 'creative-workshop';
// Which project page is open lives in memory only: a fresh page starts at the
// workshop's home, and "back" from a project always leads there.
// null = the home page, '' = the Default project. Keeping them apart is what
// makes the Default card open like any other card.
let page = null;
let failure = '';
let busy = false;
// Card → { source, at }: whether the card has a cover picture (the one a person
// chose, else the newest it made) and when that was last looked at. By card,
// not by folder: two cards over one folder may each have their own.
const covers = new Map();
let coversBusy = false;
// Card → what the project page shows under 作品, as the workshop last read it
// from its records: { data | error, at, stamp }. `stamp` is the latest update
// among the card's chats: once it changes, something was made there and the
// works are read again.
const recorded = new Map();
const reading = new Set();
// For the page that is open: whether what the switcher shows is every tile or
// two rows, and which work's path was just copied.
let expanded = false;
// Which of the two the project page shows: 'outputs', 'works', or null for
// whichever a card has (作品 when it has any).
let tab = null;
let copied = null;
const KEPT = 2000;
const api = '/protoclaw/creative_workshop/';

const current = () => window.getCurrentAgentRecord()?.id === ID;
const refresh = () => { if (current()) window.renderCurrentMainView(); };
const text = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;
const defaultName = () => text('默认', 'Default');
const baseDir = agent => agent.workspace_state?.forms?.['startup-form']?.work_dir || '';
const project = id => creativeWorkshopProjects.projects?.find(item => item.id === id);
// A chat runs in its project's folder, else in the workshop's.
const directory = (agent, id = page) => project(id)?.defaultDirectory || baseDir(agent);
// The workshop's routes. A file is asked for by an entry's id in the records.
// <img src> 不经 bootstrap 的 fetch 补丁，子路径部署下要过站点前缀映射。
const url = (route, query) => {
  const path = api + route + '?' + new URLSearchParams(query);
  return window.__PROTOCLAW_APP_URL__?.(path) || path;
};
const stampOf = list => list.reduce((m, s) => String(s.updatedAt) > m ? String(s.updatedAt) : m, '');

async function authorize(path) {
  if (!window.confirm(text(`允许 PhotoCraft 无头引擎持续读取和写入此目录及其子目录？\n${path}\n取消不影响普通对话。`, `Allow PhotoCraft to read and write this directory and its contents?\n${path}`))) return;
  const r = await fetch('/protoclaw/creative_workshop/photo_authorize', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workshop-Consent': 'photo-read-write' }, body: JSON.stringify({ path }),
  });
  if (!r.ok) throw new Error((await r.json()).error || `HTTP ${r.status}`);
}

// `consent` is the header by which the page says a write is a person's doing.
async function request(endpoint, body, consent) {
  const response = await fetch('/protoclaw/creative_workshop/' + endpoint, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(consent ? { 'X-Workshop-Consent': consent } : {}) }, body: JSON.stringify(body),
  } : {});
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(result?.error || `HTTP ${response.status}`);
  return result;
}

async function load() {
  if (busy) return;
  busy = true;
  failure = '';
  try {
    const projects = await ensureCreativeWorkshopProjectsLoaded(true);
    if (!Array.isArray(projects)) throw new Error(text('项目列表无效', 'Invalid projects'));
    if (page !== null && page !== '' && !project(page)) page = null;
  } catch (e) { failure = e.message; }
  finally { busy = false; refresh(); }
}

// A card's cover picture: the one a person chose, else the newest the card
// made. One look per card, kept for a minute so re-rendering the home costs
// nothing. The picture itself comes from the workshop's cover route, which
// knows which one it is.
async function loadCovers(items) {
  if (coversBusy) return;
  const stale = items.filter(item => !(covers.get(item.id)?.at > Date.now() - 60000));
  if (!stale.length) return;
  coversBusy = true;
  try {
    await Promise.all(stale.map(async item => {
      let source = 'none';
      try { source = (await request('cover?project=' + encodeURIComponent(item.id))).source || 'none'; }
      catch (e) { console.warn('[creative-workshop] cover:', e.message); }
      covers.set(item.id, { source, at: Date.now() });
    }));
  } finally { coversBusy = false; }
  if (current() && page === null) refresh();
}

// What the project page shows under 作品: read when the page opens, again when
// one of the card's chats was updated since (something may have been made),
// and once a minute while the page stays open (a render may finish in the
// background). A failed read is kept as the reason, with a way to try again.
async function loadWorks(id, list) {
  const stamp = stampOf(list);
  const kept = recorded.get(id);
  if (reading.has(id) || kept && kept.stamp === stamp && kept.at > Date.now() - 60000) return;
  reading.add(id);
  let entry;
  try { entry = { data: await request('works?project=' + encodeURIComponent(id)) }; }
  catch (e) { entry = { error: e.message }; }
  finally { reading.delete(id); }
  recorded.set(id, { ...entry, at: Date.now(), stamp });
  if (current() && page === id) refresh();
}

// Choosing a cover and giving the choice up are a person's doing: the page says
// so with its own header, and the workshop refuses a tool's call. The answer
// is what the card shows now, so the page keeps it instead of reading again.
// The card is named in the request: without its id the workshop would look for
// the picture among the default card's, and change that card's cover instead.
async function chooseCover(id, body) {
  const cover = await request('project_cover', { project: id, ...body }, 'works');
  const kept = recorded.get(id);
  if (kept?.data) kept.data = { ...kept.data, cover };
  covers.delete(id);
}

async function saveBase(agent, path) {
  const { persistWorkspaceState } = await import('./assembly-data.js');
  const forms = agent.workspace_state?.forms || {};
  await persistWorkspaceState(agent, { ...forms, 'startup-form': { ...forms['startup-form'], work_dir: path } });
}

async function run(el) {
  if (!current() || busy) return;
  const { op, id } = el.dataset;
  const root = el.closest('.cw-home');
  root.querySelectorAll(':popover-open').forEach(menu => menu.hidePopover());
  if (op === 'retry') return load();
  if (op === 'home' || op === 'open') { page = op === 'open' ? id : null; expanded = false; tab = null; refresh(); return; }
  const agent = window.getCurrentAgentRecord();
  const target = page;
  busy = true;
  root.inert = true;
  try {
    if (op === 'add') {
      const name = window.prompt(text('新建项目 · 输入项目名称', 'New project name'))?.trim();
      if (!name) return;
      if (name === defaultName() || (creativeWorkshopProjects.projects || []).some(p => p.name === name)) throw new Error(text('名称已使用，请换一个名称。', 'Name already in use.'));
      const result = await request('project_create', { name });
      upsertCreativeWorkshopProject(result.project);
      page = result.project.id;
      return;
    }
    if (op === 'works-retry') { recorded.delete(target); return; }
    if (op === 'works-all' || op === 'works-fold') { expanded = op === 'works-all'; return; }
    if (op === 'tab') { tab = id; expanded = false; return; }
    // Over a picture: make it the card's cover; for the cover, go back to the newest.
    if (op === 'cover') {
      const cover = recorded.get(target)?.data?.cover;
      return await chooseCover(target, cover?.source === 'pinned' && cover.item === id ? { clear: true } : { item: id });
    }
    if (op === 'copy') {
      const work = recorded.get(target)?.data?.works.find(item => item.id === id);
      if (!work) return;
      const full = fullPath(work.dir, work.file);
      try { await navigator.clipboard.writeText(full); }
      catch { throw new Error(full); }
      copied = { id, until: Date.now() + KEPT };
      return;
    }
    if (op === 'work') {
      const kept = recorded.get(target)?.data;
      const output = kept?.outputs.find(item => item.id === id);
      if (!output) return;
      showWork(target, output, kept.cover, { text, onCover: async body => { await chooseCover(target, body); refresh(); } });
      return;
    }
    let path = directory(agent);
    if (op === 'clear') path = null;
    else if (op !== 'create' || !path) {
      const pick = await invoke('select_directory');
      if (pick?.cancelled || !pick?.path || !root.isConnected || !current()) return;
      path = pick.path;
      if (typeof window.confirm === 'function') await authorize(path);
      if (!current() || !root.isConnected) return;
    }
    if (op === 'set' || op === 'clear') {
      if (!target) await saveBase(agent, path);
      else {
        const result = await request('project_directory', { projectId: target, defaultDirectory: path });
        upsertCreativeWorkshopProject(result.project);
      }
      // The card stands for another folder now: what it showed was read for the old one.
      recorded.delete(target);
      covers.delete(target);
      return;
    }
    if (op === 'create' && !directory(agent)) {
      await saveBase(agent, path);
      recorded.delete(target);
      covers.delete(target);
    }
    if (!current() || !root.isConnected) return;
    await window.runWorkspaceAction({ type: 'create_session', openDirectory: path,
      ...(target ? { workshopProjectId: target } : {}) }, el);
  } catch (e) { window.alert(e.message); }
  finally { busy = false; root.inert = false; refresh(); }
}

window.ClawFW.actions.registerMany({
  'workshop.run': run,
  'workshop.download': () => import('./workshop-download.js').then(m => m.showWorkshopDownload()),
  'workshop.menu': el => {
    const menu = document.getElementById(el.getAttribute('aria-controls'));
    if (menu.matches(':popover-open')) return menu.hidePopover();
    menu.showPopover();
    const r = el.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(r.bottom + 6, innerHeight - menu.offsetHeight - 8)) + 'px';
    menu.querySelector('button')?.focus({ preventScroll: true });
  },
});

const icon = path => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const down = icon('m6 9 6 6 6-6');
const back = icon('M15 18l-6-6 6-6');
const plus = icon('M5 12h14M12 5v14');
const folder = icon('M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2zM2 10h20');
const bubble = icon('M21 15a4 4 0 0 1-4 4H9l-6 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4zM8 9h8M8 13h5');
const download = icon('M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 20h14');
const gear = icon('M12 8.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4zM19.1 14.4a1.6 1.6 0 0 0 .3 1.8 2 2 0 1 1-2.8 2.8 1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.4 2 2 0 1 1-4 0 1.6 1.6 0 0 0-1-1.4 1.6 1.6 0 0 0-1.8.3 2 2 0 1 1-2.8-2.8 1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.4-1 2 2 0 1 1 0-4 1.6 1.6 0 0 0 1.4-1 1.6 1.6 0 0 0-.3-1.8 2 2 0 1 1 2.8-2.8 1.6 1.6 0 0 0 1.8.3 1.6 1.6 0 0 0 1-1.4 2 2 0 1 1 4 0 1.6 1.6 0 0 0 1 1.4 1.6 1.6 0 0 0 1.8-.3 2 2 0 1 1 2.8 2.8 1.6 1.6 0 0 0-.3 1.8 1.6 1.6 0 0 0 1.4 1 2 2 0 1 1 0 4 1.6 1.6 0 0 0-1.4 1z');
const play = icon('m8 5 11 7-11 7z');
const film = icon('M3 5h18v14H3zM7 5v14M17 5v14M3 9h4M3 15h4M17 9h4M17 15h4');
const sound = icon('M4 9v6h4l5 4V5L8 9H4zM16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12');
const file = icon('M6 3h8l4 4v14H6zM14 3v4h4');
const button = (op, label, attrs = '') => `<button type="button" data-action="workshop.run" data-op="${op}"${attrs ? ' ' + attrs : ''}>${label}</button>`;
const menu = (id, content) => `<div class="cw-menu" id="cw-${id}" popover>${content}</div>`;
const trigger = (id, label, attrs = '') => `<button type="button" data-action="workshop.menu" aria-controls="cw-${id}" ${attrs}>${label}${down}</button>`;
const normalize = path => String(path || '').replaceAll('\\', '/').replace(/\/$/, '');
// What a person sees an output as, by what the tool that made it did.
const MADE = { export: ['导出', 'Export'], render: ['成片', 'Film'], still: ['抽帧', 'Still'] };

// The workshop's home: every project as a card, and what belongs to no project
// in particular — downloading engines and the workshop's settings — at hand.
function renderHome(agent, sessions, { escapeHtml: esc, getSessionShortTime: time }) {
  const items = [{ id: '', name: defaultName() }, ...(creativeWorkshopProjects.projects || [])];
  void loadCovers(items);
  const cards = items.map(item => {
    const own = item.id && project(item.id).defaultDirectory;
    const dir = item.id ? directory(agent, item.id) : baseDir(agent);
    const chats = sessions.filter(s => (s.workshopProjectId || '') === item.id);
    const latest = chats.reduce((m, s) => String(s.updatedAt) > m ? String(s.updatedAt) : m, '');
    const cover = covers.get(item.id)?.source;
    const where = own || !item.id
      ? (dir ? esc(dir) : text('尚未选择目录', 'No folder yet'))
      : (dir ? text('沿用「默认」的目录', 'Uses the Default folder') : text('尚未选择目录', 'No folder yet'));
    return `<button type="button" class="cw-card" data-action="workshop.run" data-op="open" data-id="${esc(item.id)}">
      ${cover && cover !== 'none' ? `<img class="cw-cover" src="${esc(url('cover_file', { project: item.id }))}" alt="" loading="lazy">` : '<span class="cw-cover cw-blank" aria-hidden="true"></span>'}
      <span class="cw-body"><strong>${esc(item.name)}</strong>
      <span>${[chats.length ? text(`${chats.length} 个对话`, `${chats.length} chats`) : text('还没有对话', 'No chats yet'), esc(time(latest) || '')].filter(Boolean).join(' · ')}</span>
      <span title="${esc(dir)}">${where}</span></span></button>`;
  }).join('');
  return `<section class="cw-home"><div class="cw-heading"><h1 class="cw-name">${text('项目', 'Projects')} <small>${items.length}</small></h1>
    <div class="cw-tools">
      <button type="button" class="settings-btn settings-btn-secondary" data-action="workshop.download">${download}${text('下载', 'Download')}</button>
      <button type="button" class="ph-model-settings" data-action="sessions.openWorkspaceSettings" data-tab="workshop-engine" aria-label="${text('设置', 'Settings')}" title="${text('设置', 'Settings')}">${gear}</button>
    </div></div>
    <div class="cw-cards">${cards}
      <button type="button" class="cw-card cw-new" data-action="workshop.run" data-op="add">${plus}<span class="cw-body"><strong>${text('新建项目', 'New project')}</strong><span>${text('一个项目对应一个创作目录', 'A project is one creation folder')}</span></span></button>
    </div></section>`;
}

// What a project page shows of what it made, as a switcher on the label row:
// 作品 — what a person can take away (pictures, films, sound) — or 工程, the
// files to go on working in. The one shown is a grid of tiles, two rows at most.
// A tile is the picture that stands for one entry with its name under it; over
// a picture sits the one thing a person does to it here: make it the card's
// cover or, for the cover, go back to the newest.
// How many tiles two rows hold follows the grid's columns, which follow the
// width; the stylesheet holds back what is over and shows the way to all of
// them by these marks of how many there are.
const manyOf = n => ['cw-many-3', 'cw-many-5', 'cw-many-7', 'cw-many-9'].filter((_, i) => n > 2 + 2 * i).join(' ');

function renderWorks(esc, list) {
  void loadWorks(page, list);
  const kept = recorded.get(page);
  const t = text;
  const data = kept?.data;
  const cover = data?.cover;
  // Why a chosen cover is not the one shown.
  const said = { missing: t('选定的封面已不在，已改回最新的一张。', 'The chosen cover is gone; the newest picture is shown again.'),
    moved: t('项目换了目录，之前选定的封面不再使用，已改回最新的一张。', 'The folder changed, so the chosen cover no longer counts; the newest picture is shown.') };
  if (!kept) return `<p class="cw-note">${t('正在读取作品…', 'Reading works…')}</p>`;
  if (!data) return `<p class="cw-note">${esc(kept.error)}${button('works-retry', t('重试', 'Retry'))}</p>`;
  if (!data.outputs.length && !data.works.length) return `<p class="cw-empty cw-empty-works">${t('还没有作品。在对话里导出图片或渲染视频后，会出现在这里。', 'No works yet. Pictures exported or films rendered in a chat show up here.')}</p>`;
  if (copied && Date.now() > copied.until) copied = null;
  // The page opens on 作品; a card with none of those opens on what it has.
  const which = tab || (data.outputs.length ? 'outputs' : 'works');
  const items = which === 'outputs' ? data.outputs : data.works;
  const tabOf = (id, zh, en, count) => `<button type="button" class="cw-tab" role="tab" aria-selected="${which === id}" data-action="workshop.run" data-op="tab" data-id="${id}">${t(zh, en)}<small>${count}</small></button>`;
  const head = `<div class="cw-heading"><div class="cw-tabs" role="tablist">${tabOf('outputs', '作品', 'Works', data.outputs.length)}${tabOf('works', '工程', 'Project files', data.works.length)}</div>
    <span class="cw-cover-ctl">${cover?.stale ? `<span class="cw-note">${said[cover.stale] || ''}</span>` : ''}${items.length > 2 ? button(expanded ? 'works-fold' : 'works-all',
      expanded ? t('收起', 'Show fewer') : t(`显示全部 ${items.length} 个`, `Show all ${items.length}`), 'class="cw-more"') : ''}</span></div>`;
  if (!items.length) return `<div class="cw-block">${head}<p class="cw-empty cw-empty-works">${which === 'outputs'
    ? t('还没有作品。在对话里导出图片或渲染视频后，会出现在这里。', 'No works yet. Pictures exported or films rendered in a chat show up here.')
    : t('还没有工程文件。在对话里新建或打开工程后，会出现在这里。', 'No project files yet. They show up here once a chat makes or opens one.')}</p></div>`;
  // The cover's pill reads 封面 and is always shown; over any picture the pill
  // turns into what a click does there.
  const shown = cover?.source && cover.source !== 'none' && cover.item;
  const pill = item => {
    if (!(item.shot || item.image || item.poster)) return '';
    const pinned = shown && cover.item === item.id && cover.source === 'pinned';
    const doing = pinned ? t('恢复自动', 'Use the newest') : t('固定为封面', 'Use as cover');
    return `<button type="button" class="cw-badge${shown && cover.item === item.id ? ' cw-badge-now' : ''}" data-action="workshop.run" data-op="cover" data-id="${item.id}" aria-label="${esc(t('封面', 'Cover') + '：' + doing)}"><span class="cw-badge-is">${t('封面', 'Cover')}</span><span class="cw-badge-do">${doing}</span></button>`;
  };
  // One entry as a tile. What the tile does (open it; copy a work file's path)
  // is one button laid over the whole tile, so the pill over the picture is a
  // button of its own and never sits inside another. What has no picture of its
  // own gets a wash of colour; the washes go round along the grid.
  let washes = 0;
  const tile = (item, { op, tip, label, body, blank }) => `<div class="cw-work" title="${esc(tip)}">
    <button type="button" class="cw-work-main" data-action="workshop.run" data-op="${op}" data-id="${item.id}" aria-label="${esc(label)}"></button>
    <span class="cw-shot">${item.shot || item.image || item.poster
      ? `<img class="cw-thumb" src="${esc(url('work_file', { project: page, item: item.id, ...(item.poster && !item.image ? { picture: '1' } : {}) }))}" alt="" loading="lazy">${item.video ? `<span class="cw-play">${play}</span>` : ''}`
      : `<span class="cw-thumb cw-blank cw-wash-${washes % 5} cw-shape-${washes++ % 3}" aria-hidden="true">${blank}</span>`}${pill(item)}</span>
    <span class="cw-work-body">${body}</span></div>`;
  const name = item => item.file.slice(item.file.lastIndexOf('/') + 1);
  const tiles = which === 'outputs'
    ? data.outputs.map(item => tile(item, { op: 'work', tip: item.file, label: t(`打开 ${name(item)}`, `Open ${name(item)}`), blank: item.video ? film : sound,
      body: `<strong>${esc(name(item))}</strong><small>${esc(new Date(item.at).toLocaleDateString())} · ${t(...(MADE[item.kind] || ['', '']))}</small>` }))
    : data.works.map(item => tile(item, { op: 'copy', tip: fullPath(item.dir, item.file), label: t(`复制路径：${item.name}`, `Copy path: ${item.name}`), blank: file,
      body: `<strong>${esc(item.name)}</strong><small>${item.tool === 'photo' ? 'PhotoCraft' : 'Remotion'} · ${t(`${item.outputs} 个成品`, `${item.outputs} outputs`)}</small><small>${copied?.id === item.id ? t('已复制路径', 'Path copied') : t('点击复制路径', 'Copy path')}</small>` }));
  return `<div class="cw-block${expanded ? ' cw-all' : ''} ${manyOf(items.length)}">${head}<div class="cw-works">${tiles.join('')}</div></div>`;
}

// A project page: its folder and what concerns that folder, what it made, then
// its chats.
function renderProject(agent, sessions, { escapeHtml: esc, getSessionShortTime: time, renderSessionArchivedBadge }) {
  const dir = directory(agent);
  const list = sessions.filter(s => (s.workshopProjectId || '') === page)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const rows = list.map(s => {
    const id = esc(s.id);
    const action = esc(JSON.stringify({ type: 'open_session', sessionId: s.id }));
    const other = s.openDirectory && normalize(s.openDirectory) !== normalize(dir);
    return `<button class="cw-row" type="button" data-prebuilt-session-agent-id="creative-workshop" data-prebuilt-session-id="${id}" data-ctx-role="session" data-ctx-ns="creative-workshop" data-ctx-id="${id}" data-ctx-variant="default" data-action="sessions.workspaceAction" data-workspace-action="${action}">
      ${bubble}<span class="cw-copy"><strong>${esc(s.title || s.id)}</strong>${renderSessionArchivedBadge(s)}
      ${s.preview ? `<span>${esc(s.preview)}</span>` : ''}${other ? `<span class="cw-other" title="${esc(s.openDirectory)}">${esc(s.openDirectory)}</span>` : ''}</span>
      <time>${esc(time(s.updatedAt) || '')}</time></button>`;
  }).join('');
  return `<section class="cw-home"><div class="cw-bar"><div class="cw-context">
    <button type="button" class="cw-back" data-action="workshop.run" data-op="home">${back}${text('所有项目', 'All projects')}</button>
    <h1 class="cw-name">${esc(project(page)?.name || defaultName())}</h1>
    ${trigger('directory', folder + `<span>${esc(dir || text('选择创作目录', 'Choose directory'))}</span>`, `class="cw-dir" title="${esc(dir)}"`)}
    ${menu('directory', button('set', page ? text('更改项目目录', 'Change project folder') : text('更改「默认」的目录', 'Change the Default folder')) +
    (project(page)?.defaultDirectory ? button('clear', text('恢复沿用「默认」的目录', 'Use the Default folder')) : ''))}
    </div>
    ${button('create', plus + text('新建对话', 'New chat'), 'class="cw-new-chat"')}</div>
    ${renderWorks(esc, list)}
    <div class="cw-heading"><b>${text('对话', 'Chats')} <small>${list.length}</small></b>${text('最近更新', 'Last updated')}</div>
    ${rows || `<p class="cw-empty">${text('这里还没有对话。点右上角「新建对话」开始创作。', 'No conversations yet. Choose New chat to begin.')}</p>`}</section>`;
}

export function renderWorkshopHome(agent, sessions, view) {
  const projects = creativeWorkshopProjects.projects;
  if (!projects && !busy && !failure) void load();
  if (!projects) return `<div class="cw-home">${failure ? view.escapeHtml(failure) + button('retry', text('重试', 'Retry')) : text('加载项目…', 'Loading projects…')}</div>`;
  return page === null ? renderHome(agent, sessions, view) : renderProject(agent, sessions, view);
}
