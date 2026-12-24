import {getCurrentLanguage} from '../modules/i18n-environment-state.js';
const api = '/protoclaw/creative_workshop/';
const panels = new WeakMap();
const t = (zh,en) => getCurrentLanguage()==='zh' ? zh : en;

function player(bundle,assets) {
  const frame = document.createElement('iframe');
  frame.title = 'Remotion Player';
  frame.setAttribute('sandbox','allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  const files = bundle.map(({css,text})=>css ? `<style>${text.replaceAll('<','\\3c ')}</style>` : `<script>${text.replace(/<\/script/gi,'<\\/script')}</script>`);
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data: blob:; base-uri 'none'; form-action 'none'"><style>html,body,#player{margin:0;width:100%;height:100%;background:#111;color:white}</style><div id="player"></div><script>window.remotion_staticFiles=${JSON.stringify(assets).replaceAll('<','\\u003c')};
    for (const file of window.remotion_staticFiles) {
      if (!file.src.startsWith('data:audio/') && !file.src.startsWith('data:video/')) continue;
      const bytes = Uint8Array.from(atob(file.src.slice(file.src.indexOf(',')+1)), ch=>ch.charCodeAt(0));
      file.src = URL.createObjectURL(new Blob([bytes],{type:file.src.slice(5,file.src.indexOf(';'))}));
    }
    window.onerror=m=>document.body.textContent=m;</script>${files.join('')}`;
  return frame;
}

function mountBody(body,ctx) {
  const sessionId = ctx.identity?.sessionId;
  if (!sessionId || !ctx.visible) return;
  const controller = new AbortController();
  const {signal} = controller;
  const storageKey = `creative-workshop-preview:${encodeURIComponent(ctx.identity?.agentId || '')}:${encodeURIComponent(sessionId)}`;
  let timer, revision = '', refresh = false, listed = '', currentWork = null, stageVersion = 0;
  function readView() {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || 'null');
      if (value?.mode === 'film' && typeof value.id === 'string') return { mode:'film', id:value.id };
    } catch {}
    return { mode:'work' };
  }
  let view = readView();
  function saveView() {
    try { localStorage.setItem(storageKey, JSON.stringify(view)); } catch {}
  }
  panels.set(body,{sessionId,dispose(){ controller.abort(); clearTimeout(timer); body.replaceChildren(); }});
  body.innerHTML = `<style>
    :host{display:block;color:var(--text-primary)}
    *{box-sizing:border-box}
    [hidden]{display:none!important}
    .cw-panel{display:grid;gap:18px;padding:14px 16px 20px;font-size:13px;min-width:0}
    .cw-stage{display:grid;gap:10px;min-width:0}
    .cw-stage-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
    .cw-stage-copy{display:grid;gap:3px;min-width:0}
    .cw-view-path{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;color:var(--text-secondary)}
    .cw-view-home{color:inherit}
    .cw-view-home-back{display:inline-flex;align-items:center;gap:4px;padding:0;background:transparent;color:inherit;text-align:left}
    .cw-view-home-back:hover{color:var(--accent-text)}
    .cw-view-separator{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
    .cw-view-current{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .cw-stage-title{display:block;max-width:100%;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    button{font:inherit;color:inherit;border:0;cursor:pointer}
    button:focus-visible{outline:2px solid var(--accent-text);outline-offset:2px}
    .cw-icon-button{display:inline-grid;place-items:center;flex:none;width:32px;height:32px;padding:0;border-radius:999px;background:transparent;color:var(--text-secondary);transition:background-color .15s,color .15s}
    .cw-icon-button:hover{background:var(--hover-bg);color:var(--text-primary)}
    .cw-icon-button[aria-pressed=true]{background:var(--accent-bg);color:var(--accent-text)}
    .cw-icon-button svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
    .cw-icon-button .cw-icon-fill{fill:currentColor;stroke:none}
    .cw-stage-actions{display:flex;align-items:center;gap:4px;flex:none}
    .cw-run-action{display:inline-grid;place-items:center;flex:none;width:30px;height:30px;padding:0;border-radius:999px;background:transparent;color:var(--text-secondary)}
    .cw-run-action:hover{background:var(--hover-bg);color:var(--text-primary)}
    .cw-run-action[aria-pressed=true]{background:var(--accent-bg);color:var(--accent-text)}
    .cw-run-action svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
    .cw-run-action .cw-icon-fill{fill:currentColor;stroke:none}
    .cw-stage-view{display:grid;place-items:center;position:relative;min-height:150px;aspect-ratio:16/10;overflow:hidden;border:1px solid var(--border-color);border-radius:12px;background:var(--bg-secondary)}
    .cw-stage-view>img,.cw-stage-view>iframe,.cw-stage-view>video{display:block;width:100%;height:100%;max-height:54dvh;object-fit:contain;border:0;margin:0;background:#111}
    .cw-stage-view>iframe{aspect-ratio:auto}
    .cw-stage-view>video{object-fit:contain}
    .cw-placeholder{padding:20px;text-align:center;color:var(--text-secondary);line-height:1.6}
    .cw-warning{margin:0;padding:8px 10px;border-radius:8px;background:var(--warning-bg,transparent);color:var(--warning-color,var(--text-secondary));line-height:1.5;overflow-wrap:anywhere}
    .cw-warning:empty{display:none}
    .cw-feed{display:grid;gap:12px;min-width:0;border-top:1px solid var(--border-color);padding-top:14px}
    .cw-feed-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .cw-feed-head strong{font-size:13px;font-weight:600}
    .cw-count{color:var(--text-secondary);font-size:11px}
    .cw-list{display:grid;min-width:0}
    .cw-empty{padding:4px 0;color:var(--text-secondary);font-size:12px;line-height:1.5}
    .cw-run{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;padding:9px 0;border-top:1px solid var(--border-color)}
    .cw-run-main{display:grid;gap:3px;min-width:0}
    .cw-run-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:550}
    .cw-run-detail{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-secondary);font-size:11px}
    .cw-state{display:inline-flex;align-items:center;gap:5px;color:var(--text-secondary);font-size:11px;white-space:nowrap}
    .cw-state::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--text-muted)}
    .cw-state[data-state=running]::before,.cw-state[data-state=starting]::before{background:var(--accent-text)}
    .cw-state[data-state=failed]::before{background:var(--error-color)}
    .cw-state[data-state=completed]::before{background:var(--success-color)}
    .cw-change{padding-top:8px;border-top:1px solid var(--border-color);color:var(--text-secondary);font-size:11px;line-height:1.5}
    @media(max-width:420px){.cw-panel{padding:12px}.cw-stage-view{min-height:130px}.cw-run{gap:5px}}
  </style>
  <section class="cw-panel" aria-label="${t('创作预览与进展','Creative preview and activity')}">
    <div class="cw-stage">
      <div class="cw-stage-head">
        <div class="cw-stage-copy">
          <div class="cw-view-path"><span class="cw-view-home" hidden>${t('当前画面','Current view')}</span><button class="cw-view-home-back" type="button" aria-label="${t('返回当前画面','Return to current preview')}" title="${t('返回当前画面','Return to current preview')}" hidden><svg class="cw-view-separator" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg><span>${t('当前画面','Current view')}</span></button><svg class="cw-view-separator cw-view-crumb" viewBox="0 0 24 24" aria-hidden="true" hidden><path d="m9 18 6-6-6-6"/></svg><span class="cw-view-current" hidden>${t('成片回看','Rendered video')}</span></div>
          <strong class="cw-stage-title"></strong>
        </div>
        <div class="cw-stage-actions"><button class="cw-icon-button cw-refresh" type="button" aria-label="${t('刷新画面','Refresh preview')}" title="${t('刷新画面','Refresh preview')}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5"/><path d="M19 12a7 7 0 1 1-2.05-4.95L20 12"/></svg></button></div>
      </div>
      <div class="cw-stage-view" aria-live="polite"></div>
      <p class="cw-warning" role="status"></p>
    </div>
    <div class="cw-feed">
      <div class="cw-feed-head"><strong>${t('创作进展','Activity')}</strong><span class="cw-count"></span></div>
      <div class="cw-list cw-active-list"></div>
      <div class="cw-feed-head"><strong>${t('最近产物','Recent outputs')}</strong></div>
      <div class="cw-list cw-output-list"></div>
      <small class="cw-change" hidden></small>
    </div>
  </section>`;
  const node = selector=>body.querySelector(selector);
  const stage = node('.cw-stage-view');
  const viewHome = node('.cw-view-home');
  const viewHomeBack = node('.cw-view-home-back');
  const viewCrumb = node('.cw-view-crumb');
  const viewCurrent = node('.cw-view-current');
  const stageTitle = node('.cw-stage-title');
  const warning = node('.cw-warning');
  const activeList = node('.cw-active-list');
  const outputList = node('.cw-output-list');
  const stageHeading = title => {
    stageTitle.textContent = title || t('等待创作','Waiting for work');
    const showingFilm = view.mode === 'film';
    viewHome.hidden = showingFilm;
    viewHomeBack.hidden = !showingFilm;
    viewCrumb.hidden = !showingFilm;
    viewCurrent.hidden = !showingFilm;
  };
  const taskName = run => ({
    'remotion-install':t('安装工程依赖','Install project dependencies'),
    'remotion-still':t('生成静帧','Render still'),
    'remotion-render':t('渲染成片','Render video'),
    'remotion-preview':t('构建预览','Build preview'),
    'remotion-tools-install':t('准备渲染工具','Prepare render tools'),
    'remotion-browser':t('准备渲染浏览器','Prepare render browser'),
    'photo-install':t('准备 PhotoCraft','Prepare PhotoCraft'),
  }[run.kind] || run.kind || t('创作任务','Creative task'));
  const stateName = state => ({
    starting:t('启动中','Starting'),running:t('进行中','In progress'),stopping:t('正在停止','Stopping'),draining:t('正在收尾','Finishing'),
    completed:t('已完成','Completed'),failed:t('失败','Failed'),cancelled:t('已停止','Stopped'),
  }[state] || state || '');
  function makeRow(run, output = false) {
    const row = document.createElement('div');
    row.className = 'cw-run';
    const main = document.createElement('div');
    main.className = 'cw-run-main';
    const title = document.createElement('strong');
    title.className = 'cw-run-title';
    const detail = document.createElement('span');
    detail.className = 'cw-run-detail';
    const state = document.createElement('span');
    state.className = 'cw-state';
    state.dataset.state = run.state || '';
    const file = run.output ? run.output.split(/[\\/]/).pop() : '';
    if (output) {
      title.textContent = file || taskName(run);
      detail.textContent = `${taskName(run)} · ${stateName(run.state)}`;
    } else {
      title.textContent = taskName(run);
      detail.textContent = run.error || run.progress || file || '';
      state.textContent = stateName(run.state);
    }
    main.append(title,detail);
    row.append(main);
    if (output && run.kind === 'remotion-render' && run.state === 'completed') {
      const selected = view.mode === 'film' && view.id === run.id;
      const action = document.createElement('button');
      action.className = 'cw-run-action';
      action.type = 'button';
      action.title = selected ? t('正在播放','Currently viewing') : t('播放成片','Play video');
      action.setAttribute('aria-label', action.title);
      action.setAttribute('aria-pressed', String(selected));
      action.innerHTML = selected
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect class="cw-icon-fill" x="7" y="6" width="4" height="12" rx="1"/><rect class="cw-icon-fill" x="13" y="6" width="4" height="12" rx="1"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="cw-icon-fill" d="M8 5.8c0-.8.9-1.3 1.6-.9l10 6.1a1.2 1.2 0 0 1 0 2L9.6 19a1.1 1.1 0 0 1-1.6-.9z"/></svg>';
      action.onclick = async () => {
        view = {mode:'film',id:run.id};
        saveView();
        renderFilm(run);
        renderOutputs(outputRuns);
        const video = stage.querySelector('video');
        try { await video?.play(); }
        catch { warning.textContent = t('浏览器未能自动播放，请点视频中的播放键。','The browser blocked autoplay. Use the video controls to start playback.'); }
      };
      row.append(action);
    } else if (!output && !run.finishedAt && run.cancellable && run.state === 'running') {
      const action = document.createElement('button');
      action.className = 'cw-run-action';
      action.type = 'button';
      action.title = t('停止任务','Stop task');
      action.setAttribute('aria-label', action.title);
      action.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect class="cw-icon-fill" x="6" y="6" width="12" height="12" rx="2"/></svg>';
      action.onclick = async () => { try { await call('runs/cancel',{id:run.id}); } catch(e) { if (!signal.aborted) warning.textContent = e.message; } };
      row.append(action);
    } else if (!output && run.state) {
      row.append(state);
    }
    return row;
  }
  let outputRuns = [];
  function renderOutputs(rows) {
    outputRuns = rows;
    outputList.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = t('完成的静帧和成片会留在这里。','Completed stills and videos appear here.');
      outputList.append(empty);
      return;
    }
    for (const run of rows) outputList.append(makeRow(run,true));
  }
  function renderActivity(rows) {
    activeList.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = t('当前没有进行中的任务。','Nothing is running right now.');
      activeList.append(empty);
      return;
    }
    for (const run of rows) activeList.append(makeRow(run,false));
  }
  function renderWork(work) {
    const token = ++stageVersion;
    if (!work) {
      stageHeading(t('等待创作','Waiting for work'));
      stage.replaceChildren();
      const empty = document.createElement('div');
      empty.className = 'cw-placeholder';
      empty.textContent = t('编辑图片或生成 Remotion 预览后，画面会显示在这里。','Edit an image or build a Remotion preview to see it here.');
      stage.append(empty);
      warning.textContent = '';
      return;
    }
    stageHeading(work.name || t('作品预览','Work preview'));
    warning.textContent = work.error || '';
    if (work.image && ['image/png','image/jpeg'].includes(work.image.mime)) {
      const img = document.createElement('img');
      img.alt = work.name || t('当前作品预览','Current work preview');
      img.src = `data:${work.image.mime};base64,${work.image.data}`;
      stage.replaceChildren(img);
      return;
    }
    if (work.video) {
      const loading = document.createElement('div');
      loading.className = 'cw-placeholder';
      loading.textContent = t('正在准备画面预览…','Preparing preview…');
      stage.replaceChildren(loading);
      void call('player',{sessionId,revision:work.revision}).then(({bundle,assets})=>{
        if (!signal.aborted && view.mode === 'work' && token === stageVersion) stage.replaceChildren(player(bundle,assets));
      }).catch(error=>{
        if (!signal.aborted && view.mode === 'work' && token === stageVersion) {
          const message = document.createElement('div');
          message.className = 'cw-placeholder';
          message.textContent = error.message;
          stage.replaceChildren(message);
        }
      });
      return;
    }
    const empty = document.createElement('div');
    empty.className = 'cw-placeholder';
    empty.textContent = work.error || t('当前预览不可用。','Preview is unavailable.');
    stage.replaceChildren(empty);
  }
  function renderFilm(run) {
    ++stageVersion;
    if (!run) {
      view = {mode:'work'};
      saveView();
      renderWork(currentWork);
      return;
    }
    const file = run.output ? run.output.split(/[\\/]/).pop() : taskName(run);
    stageHeading(file);
    warning.textContent = '';
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = api + 'film?' + new URLSearchParams({sessionId,id:run.id});
    stage.replaceChildren(video);
  }
  viewHomeBack.onclick = () => {
    view = {mode:'work'};
    saveView();
    renderWork(currentWork);
    renderOutputs(outputRuns);
  };
  node('.cw-refresh').onclick = () => {
    view = {mode:'work'};
    saveView();
    revision = '';
    refresh = true;
    renderWork(currentWork);
  };
  async function call(route,payload) {
    const r = await fetch(api+route,{signal,cache:'no-store',...(payload?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}:{})});
    const data = await r.json();
    if (!r.ok || !data.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }
  async function tick() {
    try {
      if (refresh) { revision=''; refresh=false; }
      const query = new URLSearchParams({sessionId,revision});
      if (view.mode === 'film') query.set('filmId',view.id);
      const state = await call('preview?'+query);
      if (signal.aborted) return;
      if (state.work) {
        currentWork = {...state.work,revision:state.revision};
        revision = state.revision;
      }
      if (view.mode === 'film') {
        const selected = state.film?.id === view.id ? state.film : null;
        if (selected) {
          const filmNode = stage.querySelector('video');
          if (!filmNode || !filmNode.src.includes(encodeURIComponent(view.id))) renderFilm(selected);
        } else {
          view = {mode:'work'};
          saveView();
          renderWork(currentWork);
        }
      } else if (state.work) renderWork(currentWork);
      node('.cw-count').textContent = state.runs.some(r=>!r.finishedAt) ? t('有任务进行中','Running') : '';
      const active = state.runs.filter(run=>!run.finishedAt).slice().reverse();
      const completed = state.runs.filter(run=>run.finishedAt).slice().sort((a,b)=>(b.finishedAt||0)-(a.finishedAt||0));
      const outputs = (state.outputs || completed.filter(run=>['remotion-render','remotion-still'].includes(run.kind)).slice(0,4)).slice();
      if (state.film && !outputs.some(run=>run.id === state.film.id)) outputs.unshift(state.film);
      const activity = active.length ? active : completed.filter(run=>!['remotion-render','remotion-still'].includes(run.kind)).slice(0,3);
      const shape = JSON.stringify([activity.map(r=>[r.id,r.state,r.error||r.progress,r.finishedAt,r.cancellable]),outputs.map(r=>[r.id,r.state,r.output,r.finishedAt]),view]);
      if (shape !== listed) {
        listed = shape;
        renderActivity(activity);
        renderOutputs(outputs);
      }
      const change = state.change;
      const changeNode = node('.cw-change');
      if (change) {
        changeNode.hidden = false;
        changeNode.textContent = `${change.actor} · ${change.undo?t('撤销设置','Reverted'):t('更改设置','Changed')} · ${change.fields.join(', ')}`;
      } else { changeNode.hidden = true; changeNode.textContent = ''; }
      warning.textContent = state.document?.dirty
        ? state.document.error || t('有未保存的修改','Unsaved changes')
        : view.mode === 'film' ? '' : currentWork?.error || '';
    } catch(e) {
      if (!signal.aborted) warning.textContent = e.message;
    } finally {
      if (!signal.aborted) timer = setTimeout(tick,1800);
    }
  }
  if (view.mode === 'film') stageHeading(t('正在恢复成片…','Restoring video…'));
  else renderWork(null);
  void tick();
}
function unmountBody(body){panels.get(body)?.dispose();panels.delete(body);}
export default {
  id:'panel-workshop-preview', panels:{'workshop-preview':{
    when:{surfaces:['chat'],agentIds:['creative-workshop']}, binding:{level:'conversation'}, isolation:'shadow',
    label:{zh:'创作预览',en:'Creative preview'},title:()=>t('创作预览','Creative preview'),order:15,
    icon:'<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="M10 9l5 3-5 3z"/></svg>',
    mountBody,unmountBody,onContextUpdate(body,ctx){
      if (!ctx.visible || panels.get(body)?.sessionId!==ctx.identity?.sessionId) { unmountBody(body); mountBody(body,ctx); }
    },
  }},
};
