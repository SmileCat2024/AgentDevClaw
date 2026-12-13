export function showWorks(project, request, t) {
  const dialog = document.createElement('dialog');
  dialog.className = 'feature-detail-window cw-dialog';
  dialog.setAttribute('aria-labelledby','cw-works-title');
  dialog.innerHTML = `<header><strong id="cw-works-title">${t('查看作品','Browse works')}</strong><button class="feature-detail-close" aria-label="${t('关闭','Close')}"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.5"/></svg></button></header>
    <small role="status"></small><div class="cw-works"></div><footer><button class="settings-btn" data-up>${t('上一级','Up')}</button><button class="settings-btn" data-refresh>${t('刷新','Refresh')}</button></footer>`;
  const list = dialog.querySelector('.cw-works');
  const status = dialog.querySelector('small');
  const up = dialog.querySelector('[data-up]');
  let path = [], revision = 0;
  async function load(next) {
    const key = ++revision;
    path = next;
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
        row.textContent = item.name;
        meta.textContent = item.folder ? t('文件夹 ›','Folder ›') : `${new Date(item.modified).toLocaleDateString()} · ${t('复制路径','Copy path')}`;
        row.title = full;
        row.append(meta);
        row.onclick = async () => {
          if (item.folder) return load([...path,item.name]);
          try { await navigator.clipboard.writeText(full); meta.textContent = t('路径已复制','Path copied'); }
          catch { status.textContent = full; }
        };
        list.append(row);
      }
    } catch (e) { if (key === revision) status.textContent = e.message; }
  }
  up.onclick = () => load(path.slice(0,-1));
  dialog.querySelector('[data-refresh]').onclick = () => load(path);
  dialog.querySelector('.feature-detail-close').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  void load([]);
}
