import { invoke } from './transport.js';

import { getCurrentLanguage } from './i18n-environment-state.js';

const ID = 'creative-workshop';
const KEY = 'claw.creative-workshop.current-project';
let projects = null;
let failure = '';
let busy = false;
let selected = '';
try { selected = localStorage.getItem(KEY) || ''; } catch { /* memory only */ }

const current = () => window.getCurrentAgentRecord()?.id === ID;
const refresh = () => { if (current()) window.renderCurrentMainView(); };
const text = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;
const defaultName = () => text('默认', 'Default');
const baseDir = agent => agent.workspace_state?.forms?.['startup-form']?.work_dir || '';
const project = () => projects?.find(item => item.id === selected);
const directory = agent => project()?.defaultDirectory || baseDir(agent);

function select(id) {
  selected = id;
  try { localStorage.setItem(KEY, id); } catch { /* memory only */ }
}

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
    if (!project()) select('');
  } catch (e) { failure = e.message; }
  finally { busy = false; refresh(); }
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
  if (op === 'select') { select(id); refresh(); return; }
  const agent = window.getCurrentAgentRecord();
  const target = selected;
  busy = true;
  root.inert = true;
  try {
    if (op === 'add') {
      const name = window.prompt(text('新建项目 · 输入项目名称', 'New project name'))?.trim();
      if (!name) return;
      if (name === defaultName() || projects.some(p => p.name === name)) throw new Error(text('名称已使用，请换一个名称。', 'Name already in use.'));
      const result = await request('project_create', { name });
      projects.push(result.project);
      select(result.project.id);
      return;
    }
    let path = directory(agent);
    if (op === 'works') {
      const {showWorks} = await import('./workshop-works.js');
      if (current() && root.isConnected) showWorks(target, request, text);
      return;
    }
    if (op === 'settings') {
      const [{showWorkshopSettings}, state] = await Promise.all([import('./workshop-settings.js'),request('settings')]);
      if (current() && root.isConnected) showWorkshopSettings(state,text);
      return;
    }
    if (op === 'prepare') {
      const { program, version, supported } = await request('photo_program');
      if (!current() || !root.isConnected) return;
      if (program) return window.alert(`${text('已找到 PhotoCraft', 'Found PhotoCraft')} ${program.version || ''}\n${program.file}`);
      if (!supported) throw new Error(text('请配置 CLAW_PHOTOCRAFT_CLI，自动准备仅支持 Windows x64。', 'Set CLAW_PHOTOCRAFT_CLI. Automatic setup requires Windows x64.'));
      if (!window.confirm(text(`从 GitHub 下载 PhotoCraft ${version} 官方便携版（约 216 MB）并校验？仅安装在工坊内，不授予创作目录权限。`, `Download and verify PhotoCraft ${version} from GitHub (216 MB)? This does not grant folder access.`))) return;
      const response = await fetch('/protoclaw/creative_workshop/photo_prepare', { method: 'POST', headers: { 'X-Workshop-Consent': `install-${version}` } });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) throw new Error(result?.error || `HTTP ${response.status}`);
      if (current()) window.alert(`${text('程序已准备好', 'Program installed')}\n${result.program.file}`);
      return;
    }
    if (op === 'grant') return await authorize(path);
    if (op === 'tasks') {
      const [{ documents }, { runs }] = await Promise.all([request('documents'), request('runs')]);
      for (const d of documents.filter(x => x.dirty)) {
        const name = window.prompt(`${d.name} · ${d.error || text('未保存','Unsaved')}\n${text('另存并释放编辑器（取消保留）','Save as and release (cancel to keep)')}`, `recover-${Date.now()}.pcraft`);
        if (name) await request('recover', { sessionId: d.sessionId, name });
      }
      const running = runs.filter(r => !r.finishedAt);
      const stoppable = running.filter(r => r.cancellable && ['starting','running'].includes(r.state));
      const summary = [...running, ...runs.filter(r => r.finishedAt).slice(-8).reverse()].map(r => {
        const index = stoppable.indexOf(r);
        return `${index < 0 ? '' : `${index + 1}. `}${r.kind} · ${r.state} · ${r.id.slice(0,8)}\n${r.error || r.output || r.progress || ''}`;
      }).join('\n');
      if (!stoppable.length) window.alert(summary || text('暂无运行记录', 'No runs yet'));
      else {
        const choice = window.prompt(summary + '\n' + text('要停止任务请输入对应序号，取消仅关闭。','Enter a task number to stop, or cancel to close.'));
        const task = stoppable[Number(choice) - 1];
        if (task && window.confirm(`${text('停止此任务？','Stop this task?')} ${task.kind} · ${task.id}`)) {
          const { run } = await request('runs/cancel', { id: task.id });
          window.alert(`${run.kind} · ${run.state}`);
        }
      }
      return;
    }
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
const folder = icon('M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2zM2 10h20');
const bubble = icon('M21 15a4 4 0 0 1-4 4H9l-6 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4zM8 9h8M8 13h5');
const button = (op, label, attrs = '') => `<button type="button" data-action="workshop.run" data-op="${op}" ${attrs}>${label}</button>`;
const menu = (id, content) => `<div class="cw-menu" id="cw-${id}" popover>${content}</div>`;
const trigger = (id, label, attrs = '') => `<button type="button" data-action="workshop.menu" aria-controls="cw-${id}" ${attrs}>${label}${down}</button>`;
// 模型设置不是工坊操作，是宿主通用入口（与侧栏工作空间菜单「模型设置」同一动作，
// 落工作空间设置的模型配置页，按 agentId 读写本工作空间的模型预设）：不走
// workshop.run，直接挂既有 action；popovertarget 让点击后菜单自行收起。
const modelSettings = () => `<button type="button" popovertarget="cw-directory" data-action="sessions.openModelSettings">${text('模型设置', 'Model settings')}</button>`;
const normalize = path => String(path || '').replaceAll('\\', '/').replace(/\/$/, '');

export function renderWorkshopHome(agent, sessions, { escapeHtml: esc, getSessionShortTime: time, renderSessionArchivedBadge }) {
  if (!projects && !busy && !failure) void load();
  if (!projects) return `<div class="cw-home">${failure ? esc(failure) + button('retry', text('重试', 'Retry')) : text('加载项目…', 'Loading projects…')}</div>`;
  const dir = directory(agent);
  const list = sessions.filter(s => (s.workshopProjectId || '') === selected)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const name = project()?.name || defaultName();
  const options = [{ id: '', name: defaultName() }, ...projects].map(p => button('select',
    `<span>${esc(p.name)}</span>` + (p.id === selected ? icon('m4 12 5 5L20 6') : ''),
    `data-id="${esc(p.id)}" aria-pressed="${p.id === selected}"`)).join('');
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
    ${trigger('projects', `<span>${esc(name)}</span>`, 'class="cw-project"')}
    ${menu('projects', options + '<hr>' + button('add', text('＋ 新建项目', '+ New project')))}
    ${trigger('directory', folder + `<span>${esc(dir || text('选择创作目录', 'Choose directory'))}</span>`, `class="cw-dir" title="${esc(dir)}"`)}
    ${menu('directory', (dir ? button('works', text('查看作品', 'Browse works')) : '') + button('set', selected ? text('更改项目默认目录', 'Change project default') : text('更改工坊默认目录', 'Change workspace default')) +
      (project()?.defaultDirectory ? button('clear', text('恢复使用工坊默认目录', 'Use workspace default')) : '') +
      modelSettings() +
      button('settings', text('工坊共享引擎设置', 'Shared engine settings')) +
      button('prepare', text('准备 PhotoCraft', 'Set up PhotoCraft')) +
      (dir ? button('grant', text('授权 PhotoCraft 读写此目录', 'Grant PhotoCraft access')) : '') +
      button('tasks', text('运行记录与未保存稿件', 'Runs and unsaved drafts')))}
    </div><div class="cw-split">
      ${button('create', icon('M5 12h14M12 5v14') + text('新建对话', 'New chat'), 'class="settings-btn settings-btn-primary"')}
      ${trigger('more', '', `class="settings-btn settings-btn-primary" aria-label="${text('更多新建方式', 'More creation options')}"`)}
      ${menu('more', button('once', text('在其他目录新建对话', 'New chat in another directory')))}
    </div></div>
    <div class="cw-heading"><b>${text('对话', 'Chats')} <small>${list.length}</small></b>${text('最近更新', 'Last updated')}</div>
    ${rows || `<p class="cw-empty">${text('这里还没有对话。点右上角「新建对话」开始创作。', 'No conversations yet. Choose New chat to begin.')}</p>`}</section>`;
}
