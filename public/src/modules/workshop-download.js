import { getCurrentLanguage } from './i18n-environment-state.js';

const text = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;

async function call(endpoint, consent) {
  const response = await fetch('/protoclaw/creative_workshop/' + endpoint, consent ? { method: 'POST', headers: { 'X-Workshop-Consent': consent } } : {});
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(result?.error || `HTTP ${response.status}`);
  return result;
}

// The home page's download window: the engines the workshop hosts, which are
// in place and which are not. Reading the state downloads nothing; each
// download is the person's own click after a confirmation, and the agent has
// no route to it.
export function showWorkshopDownload() {
  const dialog = document.createElement('dialog');
  dialog.className = 'feature-detail-window cw-dialog cw-download';
  dialog.setAttribute('aria-labelledby', 'cw-download-title');
  dialog.innerHTML = `<header class="cw-dl-head"><div><strong id="cw-download-title">${text('下载创作引擎', 'Download engines')}</strong>
      <small>${text('引擎由工坊下载和保管，每个只下载一次，所有项目共用。还没准备的，对话里第一次用到时会自动装好；也可以在这里先准备好。装好后不需要再配置。', 'The workshop downloads and keeps each engine once, for every project. A missing one is installed when it is first needed in a conversation; you can also get it ready here. Nothing to set up afterwards.')}</small></div>
      <button type="button" class="feature-detail-close" aria-label="${text('关闭', 'Close')}"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.5"/></svg></button></header>
    <div class="ph-mc-list">
      <div class="ph-mc-row" data-engine="photo"><div class="ph-mc-role"><div class="ph-mc-role-name">PhotoCraft</div><div class="ph-mc-role-desc" data-note></div></div><div class="ph-mc-control" data-side></div></div>
      <div class="ph-mc-row" data-engine="browser"><div class="ph-mc-role"><div class="ph-mc-role-name">${text('Remotion 渲染浏览器', 'Remotion render browser')}</div><div class="ph-mc-role-desc" data-note></div></div><div class="ph-mc-control" data-side></div></div>
      <div class="ph-mc-row"><div class="ph-mc-role"><div class="ph-mc-role-name">${text('Remotion 依赖与运行环境', 'Remotion dependencies and runtime')}</div>
      <div class="ph-mc-role-desc">${text('做视频时由工坊自动安装，不需要你操作。', 'Installed by the workshop when a video is made. Nothing for you to do.')}</div></div>
      <div class="ph-mc-control"><span class="ci-badge">${text('自动', 'Automatic')}</span></div></div>
    </div>`;
  const row = name => dialog.querySelector(`[data-engine="${name}"]`);
  const parts = name => ({ note: row(name).querySelector('[data-note]'), side: row(name).querySelector('[data-side]') });
  const badge = (kind, label) => `<span class="ci-badge ${kind}">${label}</span>`;
  const button = (name, label) => `<button type="button" class="settings-btn settings-btn-primary" data-download="${name}">${label}</button>`;
  const sources = { managed: text('工坊托管', 'Kept by the workshop'), installed: text('本机已安装', 'Installed on this computer'), configured: text('自定义路径', 'Your own path') };
  let facts = null;                       // the last reading from the server
  const busy = { photo: false, browser: false };
  const errors = { photo: '', browser: '' };

  function render() {
    if (!facts) {
      for (const name of ['photo', 'browser']) parts(name).note.textContent = text('读取中…', 'Reading…');
      return;
    }
    const photo = parts('photo'), browser = parts('browser');
    photo.note.textContent = errors.photo || (facts.photo
      ? [facts.photo.version, sources[facts.photo.source]].filter(Boolean).join(' · ') + '\n' + facts.photo.file
      : facts.photoSupported ? text('做图要用。官方便携版，约 216 MB，下载后校验。还没准备的话，第一次做图时会自动下载。', 'For making pictures. Official portable build, about 216 MB, verified after download. If it is not here yet, it is downloaded when you first make a picture.')
      : text('这台机器不能自动下载 PhotoCraft。', 'PhotoCraft cannot be downloaded automatically on this machine.'));
    photo.side.innerHTML = busy.photo ? badge('', text('下载中…', 'Downloading…'))
      : facts.photo ? badge('ok', text('已就绪', 'Ready'))
      : facts.photoSupported ? button('photo', errors.photo ? text('重试', 'Retry') : text('下载', 'Download'))
      : badge('warn', text('需在设置里填写路径', 'Set the path in Settings'));
    browser.note.textContent = errors.browser || (facts.browser
      ? sources.managed + '\n' + facts.browser
      : text('出片要用。约 300 MB，所有视频共用。还没准备的话，第一次出片时会自动下载。', 'For rendering videos. About 300 MB, shared by every video. If it is not here yet, it is downloaded when you first render.'));
    browser.side.innerHTML = busy.browser ? badge('', text('下载中…', 'Downloading…'))
      : facts.browser ? badge('ok', text('已就绪', 'Ready'))
      : button('browser', errors.browser ? text('重试', 'Retry') : text('下载', 'Download'));
  }

  const confirmations = {
    photo: version => text(`从 GitHub 下载 PhotoCraft ${version} 官方便携版（约 216 MB）并校验？只安装在工坊内，不授予创作目录的访问权限。`,
      `Download and verify PhotoCraft ${version} from GitHub (about 216 MB)? It is installed for the workshop only and grants no access to creation folders.`),
    browser: () => text('从 Remotion 官方源下载命令行与渲染浏览器（约 300 MB）？只安装在工坊内，所有视频共用。',
      'Download the command line and the render browser from Remotion (about 300 MB)? They are installed for the workshop only and shared by every video.'),
  };

  async function start(name) {
    if (busy[name] || !window.confirm(confirmations[name](facts?.photoVersion))) return;
    busy[name] = true;
    errors[name] = '';
    render();
    try {
      if (name === 'photo') await call('photo_prepare', `install-${facts.photoVersion}`);
      else await call('browser_prepare', 'browser-download');
    } catch (e) { errors[name] = e.message; }
    finally {
      busy[name] = false;
      try { facts = await call('engines'); } catch (e) { errors[name] ||= e.message; }
      if (dialog.open) render();
    }
  }

  dialog.addEventListener('click', event => {
    const target = event.target.closest('[data-download]');
    if (target) return void start(target.dataset.download);
    if (event.target.closest('.feature-detail-close')) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  render();
  call('engines').then(result => { facts = result; if (dialog.open) render(); }, e => {
    for (const name of ['photo', 'browser']) parts(name).note.textContent = e.message;
  });
}
