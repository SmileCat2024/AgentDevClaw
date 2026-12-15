import { getCurrentLanguage } from './i18n-environment-state.js';

const text = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;

async function call(endpoint, consent) {
  const response = await fetch('/protoclaw/creative_workshop/' + endpoint, consent ? { method: 'POST', headers: { 'X-Workshop-Consent': consent } } : {});
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(result?.error || `HTTP ${response.status}`);
  return result;
}

// The engine's mark: a drawn shape, not a trademark file. PhotoCraft is a lens
// (concentric rings with one highlight); Remotion is one frame with a play mark.
const MARKS = {
  photo: '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="32" cy="32" r="24"/><circle cx="32" cy="32" r="12"/><circle cx="43" cy="21" r="3.5" fill="currentColor" stroke="none"/></svg>',
  browser: '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="13" width="46" height="38" rx="8"/><path d="M27 24l14 8-14 8z" fill="currentColor" stroke="none"/></svg>',
};
const ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8v5M12 16h.01"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  close: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13"/></svg>',
};

// The home page's download window: the engines the workshop hosts, which are
// in place and which are not. Reading the state downloads nothing; each
// download is the person's own click after a confirmation, and the agent has
// no route to it.
export function showWorkshopDownload() {
  const dialog = document.createElement('dialog');
  dialog.className = 'feature-detail-window cw-dialog cw-download';
  dialog.setAttribute('aria-labelledby', 'cw-download-title');
  // The head is a div, not a header: the page's top bar style is written on
  // the bare `header` element (glass fill, rule, 56px), and it reaches any
  // header on the page.
  dialog.innerHTML = `<div class="cw-dl-head"><strong id="cw-download-title">${text('下载创作引擎', 'Download engines')}</strong>
      <button type="button" class="feature-detail-close" aria-label="${text('关闭', 'Close')}">${ICONS.close}</button></div>
    <div class="cw-dl-grid">
      <article class="cw-engine-card" data-engine="photo"><div class="cw-download-face pcy">${MARKS.photo}</div>
        <div class="cw-download-body"><h3>PhotoCraft</h3><p>${text('开源图像编辑器。修图、调色、合成、文字排版，直接打开和保存 PSD。', 'Open-source image editor. Retouch, color grade, composite and set type; opens and saves PSD.')}</p><div class="cw-download-state" data-state></div></div></article>
      <article class="cw-engine-card" data-engine="browser"><div class="cw-download-face rmo">${MARKS.browser}</div>
        <div class="cw-download-body"><h3>Remotion</h3><p>${text('用代码制作视频的框架。动效、字幕、转场、批量出片。', 'The framework for making videos with code. Motion graphics, captions, transitions, batch renders.')}</p><div class="cw-download-state" data-state></div></div></article>
    </div>`;
  const card = name => dialog.querySelector(`[data-engine="${name}"]`);
  const state = name => card(name).querySelector('[data-state]');
  const pill = (kind, icon, label) => `<span class="cw-pill ${kind}">${icon}${label}</span>`;
  const button = (name, label) => `<button type="button" class="settings-btn settings-btn-primary" data-download="${name}">${label}</button>`;
  let facts = null;                       // the last reading from the server
  const busy = { photo: false, browser: false };
  const errors = { photo: '', browser: false };

  function render() {
    if (!facts) {
      for (const name of ['photo', 'browser']) state(name).textContent = text('读取中…', 'Reading…');
      return;
    }
    const photo = state('photo'), browser = state('browser');
    if (errors.photo) {
      photo.innerHTML = `<div class="cw-col">${button('photo', text('重试', 'Retry'))}<p class="cw-err">${escape(errors.photo)}</p></div>`;
      card('photo').classList.add('pending');
    } else if (busy.photo) {
      photo.innerHTML = `${pill('warn', '', text('下载中…', 'Downloading…'))}<button type="button" class="settings-btn" disabled>${text('下载中…', 'Downloading…')}</button>`;
      card('photo').classList.add('pending', 'loading');
    } else if (facts.photo) {
      photo.innerHTML = `${pill('ok', ICONS.check, text('已就绪', 'Ready'))}<span class="cw-meta">${escape(facts.photo.version)}</span>`;
    } else if (facts.photoSupported) {
      photo.innerHTML = `<span class="cw-meta">${text('216 MB', '216 MB')}</span>${button('photo', text('下载', 'Download'))}`;
      card('photo').classList.add('pending');
    } else {
      photo.innerHTML = `${pill('warn', ICONS.alert, text('无法下载', 'Unavailable'))}<span class="cw-meta">${text('这台电脑无法自动下载，可在设置里指定程序位置', 'This computer cannot download it; set its location in Settings')}</span>`;
      card('photo').classList.add('pending');
    }
    if (errors.browser) {
      browser.innerHTML = `<div class="cw-col">${button('browser', text('重试', 'Retry'))}<p class="cw-err">${escape(errors.browser)}</p></div>`;
      card('browser').classList.add('pending');
    } else if (busy.browser) {
      browser.innerHTML = `${pill('warn', '', text('下载中…', 'Downloading…'))}<button type="settings-btn" class="settings-btn" disabled>${text('下载中…', 'Downloading…')}</button>`;
      card('browser').classList.add('pending', 'loading');
    } else if (facts.browser) {
      browser.innerHTML = `${pill('ok', ICONS.check, text('已就绪', 'Ready'))}`;
    } else {
      browser.innerHTML = `<span class="cw-meta">${text('300 MB', '300 MB')}</span>${button('browser', text('下载', 'Download'))}`;
      card('browser').classList.add('pending');
    }
  }

  const confirmations = {
    photo: version => text(`下载 PhotoCraft ${version}（216 MB）？不会改动你的任何文件夹。`, `Download PhotoCraft ${version} (216 MB)? None of your folders are touched.`),
    browser: () => text('下载 Remotion 渲染浏览器（300 MB）？不会改动你的任何文件夹。', 'Download the Remotion render browser (300 MB)? None of your folders are touched.'),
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
    for (const name of ['photo', 'browser']) state(name).textContent = e.message;
  });
}
