import { escapeHtml } from './markdown-utils.js';
import { enhanceAll } from './claw-select.js';
import { getCurrentLanguage } from './i18n-environment-state.js';

// Two pages of the workspace settings window, both the workshop's own.
// 「创作引擎」: the shared engine settings — a field is saved the moment it
// changes, so there is no save button. 「运行记录」: what the workshop is
// running, a stop for a single task, and a way out for an unsaved draft.

const text = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;
const pick = ([zh, en]) => text(zh, en);

async function call(endpoint, body, consent) {
  const response = await fetch('/protoclaw/creative_workshop/' + endpoint, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(consent ? { 'X-Workshop-Consent': consent } : {}) }, body: JSON.stringify(body),
  } : {});
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(result?.error || `HTTP ${response.status}`);
  return result;
}

const fields = [
  ['cli', 'PhotoCraft 命令行程序', 'PhotoCraft CLI', '做图用的程序。留空用工坊下载的那一份。', 'The program that makes pictures. Leave empty for the one the workshop downloaded.'],
  ['port', '桌面控制端口', 'Desktop control port', '用自己的桌面 PhotoCraft 时，它监听的端口。', 'The port your own desktop PhotoCraft listens on.'],
  ['tokenFile', '桌面凭证文件路径', 'Desktop token file path', '用自己的桌面 PhotoCraft 时，它的凭证文件（不是密钥）。', 'Its token file (not a key), when using your own desktop PhotoCraft.'],
  ['browser', 'Remotion 渲染浏览器', 'Remotion render browser', '留空用工坊下载的那一份。', 'Leave empty for the one the workshop downloaded.'],
  ['cache', 'npm 缓存目录', 'npm cache', '留空用工坊保管的缓存。', 'Leave empty for the cache the workshop keeps.'],
  ['download', '出片时自动下载缺少的渲染浏览器', 'Download a missing render browser when rendering',
    '关闭时，缺渲染浏览器的出片会停下来，等你去首页下载。', 'Off: a render that finds no browser stops and waits for you to download it from the home page.'],
];

function mountEngine(host) {
  const control = key => key === 'download'
    ? `<select class="ph-mc-select" id="cw-engine-${key}" name="${key}" data-claw-select><option value=""></option><option value="1">${text('允许', 'Allow')}</option><option value="0">${text('禁止', 'Deny')}</option></select>`
    : `<input class="settings-input" id="cw-engine-${key}" name="${key}" autocomplete="off" spellcheck="false">`;
  host.innerHTML = `<form class="ph-mc-list cw-engine" data-engine>
    ${fields.map(([key, zh, en, noteZh, noteEn]) => `<div class="ph-mc-row"><div class="ph-mc-role"><div class="ph-mc-role-name"><label for="cw-engine-${key}">${text(zh, en)}</label></div>
      <div class="ph-mc-role-desc">${text(noteZh, noteEn)}</div></div><div class="ph-mc-single">${control(key)}</div></div>`).join('')}
    <div class="ph-mc-row" data-status-row hidden><div class="ph-mc-role"><div class="ph-mc-role-desc" data-status role="status"></div></div></div>
    </form>`;
  const form = host.querySelector('form');
  const status = host.querySelector('[data-status]');
  const row = host.querySelector('[data-status-row]');
  // The line only exists while it has something to say.
  const say = message => { status.textContent = message; row.hidden = !message; };
  const input = key => form.elements.namedItem(key);
  let state = null, saving = false, again = false;
  // Why the workshop refused the last value. It stays until the person edits
  // again: a later save of another field must not wash it away.
  let refused = '';
  // What each field showed after the last sync. A field that differs from it
  // holds an edit the person made since: a sync must not wipe it. (A focus
  // test alone does not cover this — a text field reports its change on blur.)
  const shown = Object.fromEntries(fields.map(([key]) => [key, String(input(key).value)]));

  // Put the saved values back. Fields named in `restore` are put back whatever
  // they hold now: those are values the workshop refused.
  function fill(restore = []) {
    for (const [key] of fields) {
      const field = input(key);
      const saved = state.values[key] || '';
      if (key === 'download') field.options[0].text = text('继承', 'Inherited') + (state.inherited.download === '1' ? text('（当前允许）', ' (allowed)') : text('（当前禁止）', ' (denied)'));
      if (restore.includes(key) || String(field.value) === shown[key]) field.value = saved;
      // In sync as soon as the field shows the saved value, whichever side moved.
      if (String(field.value) === saved) shown[key] = saved;
      if (key !== 'download') field.placeholder = state.inherited[key] || text('未指定', 'Not specified');
    }
    const c = state.change;
    if (!refused) say(c ? [c.actor === 'agent' ? 'Agent' : text('用户', 'User'), new Date(c.at).toLocaleString(), c.undo ? text('已撤销', 'Undone') : text('已保存', 'Saved'),
      c.fields.map(key => text(fields.find(f => f[0] === key)?.[1], fields.find(f => f[0] === key)?.[2])).join(' / ')].join(' · ') : '');
  }

  async function save(patch) {
    if (saving) { again = true; return; }
    saving = true;
    if (!refused) say(text('正在保存…', 'Saving…'));
    try {
      state = await call('settings', { revision: state.revision, patch }, 'settings');
      fill();
    } catch (e) {
      // A value the workshop refused is not saved: put the saved one back and
      // say why, so the field never looks saved when it is not.
      try { state = await call('settings'); } catch { /* the next change reports this again */ }
      fill(Object.keys(patch || {}));
      refused = e.message;
      say(refused);
    } finally {
      saving = false;
      // A change that came in while this one was in flight is applied now.
      if (again) { again = false; changed(false); }
    }
  }
  // `edited` is false for a change that was only waiting for its save: that is
  // not the person editing again, so it does not clear what they were told.
  const changed = (edited = true) => {
    if (!state) return;
    if (edited) { refused = ''; say(''); }
    const patch = Object.fromEntries(fields.map(([key]) => [key, String(input(key).value)]).filter(([key, value]) => value !== (state.values[key] || '')));
    if (Object.keys(patch).length) void save(patch);
  };

  form.addEventListener('submit', event => event.preventDefault());
  form.addEventListener('change', () => changed());
  // The dropdown is drawn after the first fill: its inherited option carries
  // the inherited value in its text.
  return call('settings').then(result => { if (host.isConnected) { state = result; fill(); enhanceAll(host); } },
    e => { say(text('读取设置失败：', 'Could not load settings: ') + e.message); });
}

const kinds = {
  'photo-install': ['下载 PhotoCraft', 'Download PhotoCraft'],
  'photo-headless': ['PhotoCraft 引擎', 'PhotoCraft engine'],
  'photo-bridge': ['PhotoCraft 桌面连接', 'PhotoCraft desktop link'],
  'remotion-install': ['安装视频工程依赖', 'Install video dependencies'],
  'remotion-still': ['抽帧', 'Extract a frame'],
  'remotion-render': ['渲染成片', 'Render video'],
  'remotion-preview': ['构建面板预览', 'Build panel preview'],
  'remotion-browser': ['下载渲染浏览器', 'Download render browser'],
  'remotion-tools-install': ['下载 Remotion 命令行', 'Download Remotion tools'],
};
const states = {
  starting: ['正在启动', 'Starting'], running: ['进行中', 'Running'], stopping: ['正在停止', 'Stopping'], draining: ['正在收尾', 'Finishing'],
  completed: ['已完成', 'Completed'], failed: ['失败', 'Failed'], cancelled: ['已取消', 'Cancelled'],
};
const name = kind => kinds[kind] ? pick(kinds[kind]) : kind;
const state = value => states[value] ? pick(states[value]) : value;

function mountRuns(host) {
  let current = { runs: [], drafts: [] }, last = '';
  function render() {
    const running = current.runs.filter(r => !r.finishedAt);
    const finished = current.runs.filter(r => r.finishedAt).slice(-8).reverse();
    const task = r => `<div class="ph-mc-row"><div class="ph-mc-role"><div class="ph-mc-role-name">${escapeHtml(name(r.kind))}</div>
        <div class="ph-mc-role-desc cw-wrap">${escapeHtml(r.error || r.progress || r.output || '')}</div></div>
        <div class="ph-mc-single">${r.cancellable && ['starting', 'running'].includes(r.state)
          ? `<button type="button" class="settings-btn settings-btn-secondary" data-stop="${escapeHtml(r.id)}">${text('停止', 'Stop')}</button>`
          : `<span class="ci-badge ${r.state === 'failed' ? 'bad' : r.state === 'completed' ? 'ok' : ''}">${escapeHtml(state(r.state))}</span>`}</div></div>`;
    const draft = d => `<div class="ph-mc-row"><div class="ph-mc-role"><div class="ph-mc-role-name">${escapeHtml(d.name)}</div>
        <div class="ph-mc-role-desc cw-wrap">${escapeHtml(d.error || text('编辑器已经退出，这些改动还没存盘。', 'The editor has exited and these changes are not on disk yet.'))}</div></div>
        <div class="ph-mc-single"><button type="button" class="settings-btn settings-btn-secondary" data-recover="${escapeHtml(d.sessionId)}">${text('另存并释放', 'Save as')}</button></div></div>`;
    host.innerHTML = `<div class="ph-mc-list cw-runs">
      <section><div class="cw-runs-title">${text('进行中', 'Running')}</div>${running.map(task).join('') || `<div class="ph-settings-empty">${text('此刻没有任务在跑。', 'Nothing is running.')}</div>`}</section>
      ${current.drafts.length ? `<section><div class="cw-runs-title">${text('未保存的稿件', 'Unsaved drafts')}</div>${current.drafts.map(draft).join('')}</section>` : ''}
      <section><div class="cw-runs-title">${text('最近结束', 'Recently finished')}</div>${finished.map(task).join('') || `<div class="ph-settings-empty">${text('还没有记录。', 'Nothing yet.')}</div>`}</section>
    </div>`;
  }
  async function tick() {
    if (!host.isConnected) return clearInterval(timer);
    try {
      const [{ runs }, { documents }] = await Promise.all([call('runs'), call('documents')]);
      current = { runs, drafts: documents.filter(d => d.dirty) };
      const seen = JSON.stringify(current);
      if (seen === last) return;
      last = seen;
      render();
    } catch (e) {
      const message = text('读取运行记录失败：', 'Could not load runs: ') + e.message;
      if (message === last) return;
      last = message;
      host.innerHTML = `<div class="ph-settings-empty">${escapeHtml(message)}</div>`;
    }
  }
  host.addEventListener('click', async event => {
    const stop = event.target.closest('[data-stop]');
    const recover = event.target.closest('[data-recover]');
    if (!stop && !recover) return;
    try {
      if (stop) {
        const run = current.runs.find(r => r.id === stop.dataset.stop);
        if (run && window.confirm(`${text('停止这个任务？', 'Stop this task?')} ${name(run.kind)}`)) await call('runs/cancel', { id: run.id });
      } else {
        const draft = current.drafts.find(d => d.sessionId === recover.dataset.recover);
        // Cancel keeps the draft as it is: the document is not closed unsaved.
        const file = draft && window.prompt(text('另存为（取消则保留现状）', 'Save as (cancel to keep it as it is)'), `recover-${Date.now()}.pcraft`);
        if (file) await call('recover', { sessionId: draft.sessionId, name: file });
      }
    } catch (e) { window.alert(e.message); }
    void tick();
  });
  const timer = setInterval(() => void tick(), 2000);
  void tick();
}

export function mountWorkshopPage(host) {
  if (!host) return;
  if (host.dataset.page === 'workshop-runs') mountRuns(host);
  else mountEngine(host);
}
