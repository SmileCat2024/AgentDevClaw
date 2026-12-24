// One output opened from a project page: the picture or the film itself, what it
// is and where it is, and what a person can do with it — copy its path, or make
// its picture the card's cover. The bytes come from the workshop's own read-only
// route, asked for by the entry's id in the workshop's records.
const api = '/protoclaw/creative_workshop/';
const nameOf = file => file.slice(file.lastIndexOf('/') + 1);
const day = at => new Date(at).toLocaleDateString();
const size = bytes => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

// A path as the person's system writes it: the folder, the system's own
// separator, then the file. The workshop records a folder as the system gave it
// and a file as a path inside it with `/`.
export function fullPath(dir, file) {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir + sep + file.replaceAll('/', sep);
}

/**
 * `output` is one entry of the card's outputs as the project page read them;
 * `cover` is the card's cover as it was read then ({ source, item, stale }).
 * `onCover` has the page choose this output's picture (`{ item }`) or give the
 * choice up (`{ clear: true }`); it rejects with the reason when that fails.
 */
export function showWork(project, output, cover, { text: t, onCover }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'feature-detail-window cw-dialog cw-view';
  dialog.setAttribute('aria-labelledby', 'cw-view-name');
  dialog.innerHTML = `<header><strong id="cw-view-name"></strong><button class="feature-detail-close" aria-label="${t('关闭', 'Close')}"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.5"/></svg></button></header>
    <div class="cw-stage"></div><small data-facts></small><small class="selectable-text" data-path></small>
    <footer><small role="status" data-note></small><span class="cw-view-actions"><button class="settings-btn" data-copy>${t('复制路径', 'Copy path')}</button><button class="settings-btn" data-cover></button></span></footer>`;
  const stage = dialog.querySelector('.cw-stage');
  const note = dialog.querySelector('[data-note]');
  const [copy, choose] = ['copy', 'cover'].map(name => dialog.querySelector(`[data-${name}]`));
  const name = nameOf(output.file);
  const full = fullPath(output.dir, output.file);

  const media = document.createElement(output.video ? 'video' : output.audio ? 'audio' : 'img');
  media.onerror = () => { note.textContent = t('这里无法预览，可以复制路径后用其他程序打开。', 'Cannot be previewed here; copy the path and open it elsewhere.'); };
  if (media.tagName === 'IMG') media.alt = name;
  else media.controls = true;
  // A film shows the frame made for it until it plays.
  if (output.video && output.poster) media.poster = api + 'work_file?' + new URLSearchParams({ project, item: output.id, picture: '1' });
  media.src = api + 'work_file?' + new URLSearchParams({ project, item: output.id });
  stage.append(media);
  dialog.querySelector('#cw-view-name').textContent = name;
  dialog.querySelector('[data-facts]').textContent = `${day(output.at)} · ${size(output.size)}`;
  dialog.querySelector('[data-path]').textContent = full;

  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(full); note.textContent = t('路径已复制', 'Path copied'); }
    catch { note.textContent = full; }
  };
  // Only a picture can be the cover: an exported picture, or the frame made for
  // a film. The one chosen now offers to give the choice up instead.
  const chosen = cover?.source === 'pinned' && cover.item === output.id;
  choose.hidden = !(output.image || output.poster);
  choose.textContent = chosen ? t('恢复自动封面', 'Use the newest picture') : t('设为封面', 'Use as cover');
  choose.onclick = async () => {
    choose.disabled = true;
    try { await onCover(chosen ? { clear: true } : { item: output.id }); dialog.close(); }
    catch (e) { note.textContent = e.message; choose.disabled = false; }
  };
  dialog.querySelector('.feature-detail-close').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
