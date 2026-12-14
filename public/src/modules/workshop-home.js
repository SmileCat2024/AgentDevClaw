import { invoke } from './transport.js';

import { getCurrentLanguage } from './i18n-environment-state.js';

// The workshop's home has two levels, the same as what a person has on disk:
// the workshop holds projects, a project holds chats. Chats that belong to no
// project sit in the "Default" project, which is a card like the others.
const ID = 'creative-workshop';
// Which project page is open lives in memory only: a fresh page starts at the
// workshop's home, and "back" from a project always leads there.
// null = the home page, '' = the Default project. Keeping them apart is what
// makes the Default card open like any other card.
let page = null;
let projects = null;
let failure = '';
let busy = false;
// Creation folder → { path, at }. path null = the folder has no picture yet.
const covers = new Map();
let coversBusy = false;

const current = () => window.getCurrentAgentRecord()?.id === ID;
const refresh = () => { if (current()) window.renderCurrentMainView(); };
const text = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;
const defaultName = () => text('默认', 'Default');
const baseDir = agent => agent.workspace_state?.forms?.['startup-form']?.work_dir || '';
const project = id => projects?.find(item => item.id === id);
// A chat runs in its project's folder, else in the workshop's.
const directory = (agent, id = page) => project(id)?.defaultDirectory || baseDir(agent);
const fileUrl = (id, path) => '/protoclaw/creative_workshop/work_file?project=' + encodeURIComponent(id)
  + '&path=' + encodeURIComponent(path).replaceAll('%2F', '/');

async function authorize(path) {
  if (!window.confirm(text(`允许 PhotoCraft 无头引擎持续读取和写入此目录及其子目录？\n${path}\n取消不影响普通对话。`, `Allow PhotoCraft to read and write this directory and its contents?\n${path}`))) return;
  const r = await fetch('/protoclaw/creative_workshop/photo_authorize', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workshop-Consent': 'photo-read-write' }, body: JSON.stringify({ path }),
  });
  if (!r.ok) throw new Error((await r.json()).error || `HTTP ${r.status}`);
}

async function request(endpoint, body) {
  const response = await fetch('/protoclaw/creative_workshop/' + endpoint, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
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
    const result = await request('projects');
    if (!Array.isArray(result.projects)) throw new Error(text('项目列表无效', 'Invalid projects'));
    projects = result.projects;
    if (page !== null && page !== '' && !project(page)) page = null;
  } catch (e) { failure = e.message; }
  finally { busy = false; refresh(); }
}

// A project's cover is the newest picture in its creation folder. One bounded
// look per folder, kept for a minute so re-rendering the home costs nothing.
async function loadCovers(agent, items) {
  if (coversBusy) return;
  const folder = item => item.id ? directory(agent, item.id) : baseDir(agent);
  const stale = items.filter(item => folder(item) && !(covers.get(folder(item))?.at > Date.now() - 60000));
  if (!stale.length) return;
  coversBusy = true;
  try {
    await Promise.all(stale.map(async item => {
      let path = null;
      try { path = (await request('cover?project=' + encodeURIComponent(item.id))).path || null; }
      catch (e) { console.warn('[creative-workshop] cover:', e.message); }
      covers.set(folder(item), { path, at: Date.now() });
    }));
  } finally { coversBusy = false; }
  if (current() && page === null) refresh();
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
  if (op === 'home' || op === 'open') { page = op === 'open' ? id : null; refresh(); return; }
  const agent = window.getCurrentAgentRecord();
  const target = page;
  busy = true;
  root.inert = true;
  try {
    if (op === 'add') {
      const name = window.prompt(text('新建项目 · 输入项目名称', 'New project name'))?.trim();
      if (!name) return;
      if (name === defaultName() || projects.some(p => p.name === name)) throw new Error(text('名称已使用，请换一个名称。', 'Name already in use.'));
      const result = await request('project_create', { name });
      projects.push(result.project);
      page = result.project.id;
      return;
    }
    let path = directory(agent);
    if (op === 'works') {
      const {showWorks} = await import('./workshop-works.js');
      if (current() && root.isConnected) showWorks(target, request, text);
      return;
    }
    if (op === 'grant') return await authorize(path);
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
        projects = projects.map(p => p.id === target ? result.project : p);
      }
      return;
    }
    if (op === 'create' && !directory(agent)) await saveBase(agent, path);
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
const button = (op, label, attrs = '') => `<button type="button" data-action="workshop.run" data-op="${op}" ${attrs}>${label}</button>`;
const menu = (id, content) => `<div class="cw-menu" id="cw-${id}" popover>${content}</div>`;
const trigger = (id, label, attrs = '') => `<button type="button" data-action="workshop.menu" aria-controls="cw-${id}" ${attrs}>${label}${down}</button>`;
const normalize = path => String(path || '').replaceAll('\\', '/').replace(/\/$/, '');

// The workshop's home: every project as a card, and what belongs to no project
// in particular — downloading engines and the workshop's settings — at hand.
function renderHome(agent, sessions, { escapeHtml: esc, getSessionShortTime: time }) {
  const items = [{ id: '', name: defaultName() }, ...projects];
  void loadCovers(agent, items);
  const cards = items.map(item => {
    const own = item.id && project(item.id).defaultDirectory;
    const dir = item.id ? directory(agent, item.id) : baseDir(agent);
    const chats = sessions.filter(s => (s.workshopProjectId || '') === item.id);
    const latest = chats.reduce((m, s) => String(s.updatedAt) > m ? String(s.updatedAt) : m, '');
    const cover = dir && covers.get(dir)?.path;
    const where = own || !item.id
      ? (dir ? esc(dir) : text('尚未选择目录', 'No folder yet'))
      : (dir ? text('沿用「默认」的目录', 'Uses the Default folder') : text('尚未选择目录', 'No folder yet'));
    return `<button type="button" class="cw-card" data-action="workshop.run" data-op="open" data-id="${esc(item.id)}">
      ${cover ? `<img class="cw-cover" src="${esc(fileUrl(item.id, cover))}" alt="" loading="lazy">` : '<span class="cw-cover cw-blank" aria-hidden="true"></span>'}
      <span class="cw-body"><strong>${esc(item.name)}</strong>
      <span>${[chats.length ? text(`${chats.length} 个对话`, `${chats.length} chats`) : text('还没有对话', 'No chats yet'), esc(time(latest) || '')].filter(Boolean).join(' · ')}</span>
      <span title="${esc(dir)}">${where}</span></span></button>`;
  }).join('');
  return `<section class="cw-home"><div class="cw-bar"><b class="cw-title">${text('项目', 'Projects')} <small>${items.length}</small></b>
    <div class="cw-tools">
      <button type="button" class="settings-btn settings-btn-secondary" data-action="workshop.download">${download}${text('下载', 'Download')}</button>
      <button type="button" class="ph-model-settings" data-action="sessions.openWorkspaceSettings" data-tab="workshop-engine" aria-label="${text('设置', 'Settings')}" title="${text('设置', 'Settings')}">${gear}</button>
    </div></div>
    <div class="cw-cards">${cards}
      <button type="button" class="cw-card cw-new" data-action="workshop.run" data-op="add">${plus}<span class="cw-body"><strong>${text('新建项目', 'New project')}</strong><span>${text('一个项目对应一个创作目录', 'A project is one creation folder')}</span></span></button>
    </div></section>`;
}

// A project page: its folder and what concerns that folder, then its chats.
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
    <button type="button" class="feature-detail-close" data-action="workshop.run" data-op="home" aria-label="${text('所有项目', 'All projects')}" title="${text('所有项目', 'All projects')}">${back}</button>
    <h1 class="cw-name">${esc(project(page)?.name || defaultName())}</h1>
    ${trigger('directory', folder + `<span>${esc(dir || text('选择创作目录', 'Choose directory'))}</span>`, `class="cw-dir" title="${esc(dir)}"`)}
    ${menu('directory', (dir ? button('works', text('查看作品', 'Browse works')) : '') + button('set', page ? text('更改项目目录', 'Change project folder') : text('更改「默认」的目录', 'Change the Default folder')) +
      (project(page)?.defaultDirectory ? button('clear', text('恢复沿用「默认」的目录', 'Use the Default folder')) : '') +
      (dir ? button('grant', text('授权 PhotoCraft 读写此目录', 'Grant PhotoCraft access')) : ''))}
    </div><div class="cw-split">
      ${button('create', plus + text('新建对话', 'New chat'), 'class="settings-btn settings-btn-primary"')}
      ${trigger('more', '', `class="settings-btn settings-btn-primary" aria-label="${text('更多新建方式', 'More creation options')}"`)}
      ${menu('more', button('once', text('在其他目录新建对话', 'New chat in another directory')))}
    </div></div>
    <div class="cw-heading"><b>${text('对话', 'Chats')} <small>${list.length}</small></b>${text('最近更新', 'Last updated')}</div>
    ${rows || `<p class="cw-empty">${text('这里还没有对话。点右上角「新建对话」开始创作。', 'No conversations yet. Choose New chat to begin.')}</p>`}</section>`;
}

export function renderWorkshopHome(agent, sessions, view) {
  if (!projects && !busy && !failure) void load();
  if (!projects) return `<div class="cw-home">${failure ? view.escapeHtml(failure) + button('retry', text('重试', 'Retry')) : text('加载项目…', 'Loading projects…')}</div>`;
  return page === null ? renderHome(agent, sessions, view) : renderProject(agent, sessions, view);
}
