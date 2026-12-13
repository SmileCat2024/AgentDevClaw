const api = '/protoclaw/creative_workshop/';
const previewable = /\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|wav|mp3)$/i;
const elementFor = name => /\.(mp4|webm|mov)$/i.test(name) ? 'video' : /\.(wav|mp3)$/i.test(name) ? 'audio' : 'img';
export function showWorks(project, request, t) {
  const dialog = document.createElement('dialog');
  dialog.className = 'feature-detail-window cw-dialog';
  dialog.setAttribute('aria-labelledby','cw-works-title');
  dialog.innerHTML = `<header><strong id="cw-works-title">${t('查看作品','Browse works')}</strong><button class="feature-detail-close" aria-label="${t('关闭','Close')}"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.5"/></svg></button></header>
    <small role="status"></small><div class="cw-works"></div><footer><button class="settings-btn" data-back>${t('返回列表','Back to list')}</button><button class="settings-btn" data-copy>${t('复制路径','Copy path')}</button><button class="settings-btn" data-up>${t('上一级','Up')}</button><button class="settings-btn" data-refresh>${t('刷新','Refresh')}</button></footer>`;
  const list = dialog.querySelector('.cw-works');
  const status = dialog.querySelector('small');
  const [back, copy, up, refresh] = ['back','copy','up','refresh'].map(name => dialog.querySelector(`[data-${name}]`));
  let path = [], revision = 0, viewed;
  async function copyPath(full, note) {
    try { await navigator.clipboard.writeText(full); note.textContent = t('路径已复制','Path copied'); }
    catch { status.textContent = full; }
  }
  async function load(next) {
    const key = ++revision;
    path = next;
    viewed = undefined;
    dialog.classList.remove('cw-viewing');
    up.disabled = !path.length;
    list.replaceChildren();
    status.textContent = t('正在读取目录…','Reading directory…');
    try {
      const data = await request(`works?${new URLSearchParams({project,path:path.join('/')})}`);
      if (key !== revision || !dialog.open) return;
      status.textContent = data.dir;
      if (!data.items.length) list.textContent = t('暂无可显示的作品','No works found');
      for (const item of data.items) {
        const row = document.createElement('button');
        const meta = document.createElement('small');
        const full = data.dir + (data.dir.includes('\\') ? '\\' : '/') + item.name;
        const preview = !item.folder && previewable.test(item.name);
        row.textContent = item.name;
        meta.textContent = item.folder ? t('文件夹 ›','Folder ›') : `${new Date(item.modified).toLocaleDateString()} · ${preview ? t('预览','Preview') : t('复制路径','Copy path')}`;
        row.title = full;
        row.append(meta);
        row.onclick = () => item.folder ? load([...path,item.name]) : preview ? show(item, full, key) : copyPath(full, meta);
        list.append(row);
      }
    } catch (e) { if (key === revision) status.textContent = e.message; }
  }
  // One work inside the dialog. Its bytes come from the workshop's own read-only
  // route, so only this creation folder can be addressed.
  function show(item, full, key) {
    const figure = document.createElement('figure');
    const media = document.createElement(elementFor(item.name));
    const caption = document.createElement('figcaption');
    const title = document.createElement('strong');
    const facts = document.createElement('small');
    const size = item.size >= 1048576 ? `${(item.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(item.size / 1024))} KB`;
    viewed = full;
    copy.textContent = t('复制路径','Copy path');
    title.textContent = item.name;
    facts.textContent = `${new Date(item.modified).toLocaleDateString()} · ${size}`;
    media.onerror = () => { if (key === revision) status.textContent = t('无法预览，可复制路径后用其他程序打开：','Cannot preview it here; copy the path and open it elsewhere: ') + item.name; };
    if (media.tagName === 'IMG') media.alt = item.name;
    else media.controls = true;
    caption.append(title, facts);
    figure.append(media, caption);
    list.replaceChildren(figure);
    status.textContent = full;
    dialog.classList.add('cw-viewing');
    media.src = api + 'work_file?' + new URLSearchParams({ project, path: [...path, item.name].join('/') });
  }
  back.onclick = () => load(path);
  copy.onclick = () => { if (viewed) copyPath(viewed, copy); };
  up.onclick = () => load(path.slice(0,-1));
  refresh.onclick = () => load(path);
  dialog.querySelector('.feature-detail-close').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  void load([]);
}
