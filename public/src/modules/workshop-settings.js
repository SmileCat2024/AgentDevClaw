export function showWorkshopSettings(state, t) {
  const labels = {
    cli: t('PhotoCraft 命令行程序','PhotoCraft CLI'), port:t('桌面控制端口','Desktop control port'),
    tokenFile:t('桌面凭证文件路径（非密钥）','Desktop token file path'), browser:t('Remotion 渲染浏览器','Remotion browser'),
    cache:t('npm 缓存目录','npm cache'), download:t('未指定浏览器时允许下载','Allow browser download when missing'),
  };
  const dialog = document.createElement('dialog');
  dialog.className = 'feature-detail-window cw-dialog';
  dialog.setAttribute('aria-labelledby','cw-settings-title');
  dialog.innerHTML = `<form><header><strong id="cw-settings-title">${t('工坊共享引擎设置','Shared engine settings')}</strong><button type="button" class="feature-detail-close" aria-label="${t('关闭','Close')}"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.5"/></svg></button></header>
    <small>${t('填写绝对路径，留空使用环境默认值。仅影响新连接和新任务；保存时检查路径，不启动引擎。','Absolute paths only. Clear to inherit. Saving checks paths without starting an engine. Applies to new connections and tasks.')}</small>
    ${Object.entries(labels).map(([key,label])=>`<label>${label}${key === 'download' ? `<select name="download"><option value=""></option><option value="1">${t('允许','Allow')}</option><option value="0">${t('禁止','Deny')}</option></select>` : `<input autocomplete="off" name="${key}" class="settings-input">`}</label>`).join('')}
    <small role="status"></small><footer><button type="button" class="settings-btn" data-undo>${t('撤销上次更改','Undo last change')}</button><button class="settings-btn settings-btn-primary">${t('保存','Save')}</button></footer></form>`;
  const form = dialog.querySelector('form');
  const status = dialog.querySelector('[role=status]');
  const undo = dialog.querySelector('[data-undo]');
  function fill() {
    for (const key of Object.keys(labels)) {
      const input = form.elements.namedItem(key);
      input.value = state.values[key] || '';
      if (key === 'download') input.options[0].text = t('继承：','Inherited: ') + (state.inherited.download === '1' ? t('允许','Allow') : t('禁止','Deny'));
      else input.placeholder = state.inherited[key] || t('未指定','Not specified');
    }
    undo.disabled = !state.canUndo;
    const c = state.change;
    status.textContent = c ? [c.actor === 'agent' ? 'Agent' : t('用户','User'), new Date(c.at).toLocaleString(), c.undo ? t('已撤销','Undone') : t('已保存','Saved'), c.fields.map(k=>labels[k]).join(' / ')].join(' · ') : '';
  }
  async function save(revert) {
    if (form.inert) return;
    const patch = Object.fromEntries([...new FormData(form)].filter(([k,v])=>v !== (state.values[k] || '')));
    form.inert = true;
    try {
      const response = await fetch('/protoclaw/creative_workshop/settings',{method:'POST', headers:{'Content-Type':'application/json','X-Workshop-Consent':'settings'},body:JSON.stringify({revision:state.revision,patch,undo:revert})});
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`);
      state = data;
      fill();
    } catch (e) { status.textContent = e.message; }
    finally { form.inert = false; }
  }
  form.onsubmit = e => { e.preventDefault(); void save(false); };
  undo.onclick = () => save(true);
  dialog.querySelector('.feature-detail-close').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  fill();
  document.body.append(dialog);
  dialog.showModal();
}
