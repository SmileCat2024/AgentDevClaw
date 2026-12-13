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
    // srcdoc inherits Claw's media-src. Create object URLs inside this opaque frame only.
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
  let timer, revision = '', refresh = false, listed;
  panels.set(body,{sessionId,dispose(){ controller.abort(); clearTimeout(timer); body.replaceChildren(); }});
  body.innerHTML = `<style>
    section{padding:16px;color:var(--text-primary);font-size:13px;overflow-wrap:anywhere} header{display:flex;align-items:center;justify-content:space-between;gap:8px}button{background:var(--hover-bg);border:0;border-radius:8px;padding:6px 10px;color:var(--accent-text);cursor:pointer;flex:none}img,iframe,video{width:100%;border:0;display:block;margin:12px 0}iframe{aspect-ratio:16/9}video{max-height:70dvh;border-radius:8px;background:#111}small,p{color:var(--text-secondary);line-height:1.6}article{padding:12px 0;border-top:1px solid var(--border-color,#8993a444)}article button{float:right}</style>
    <section><header><strong></strong><button>${t('刷新','Refresh')}</button></header><div></div><p role="status"></p><small></small><aside></aside></section>`;
  const node = tag=>body.querySelector(tag);
  const media = node('div');
  // A finished film is fetched by the id of the render that made it; the panel
  // never puts together a path of its own.
  const film = id => {
    const video=document.createElement('video');
    video.controls=true;
    video.src=api+'film?'+new URLSearchParams({sessionId,id});
    return video;
  };
  node('strong').textContent=t('等待创作','Waiting for work');
  node('button').onclick=()=>{refresh=true;};
  async function call(route, payload) {
    const r=await fetch(api+route,{signal,cache:'no-store',...(payload?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}:{})});
    const data=await r.json();
    if (!r.ok || !data.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  }
  async function tick(){
    try {
      if (refresh) { revision=''; refresh=false; }
      const state=await call('preview?'+new URLSearchParams({sessionId,revision}));
      if (signal.aborted) return;
      const {work,change,runs}=state;
      node('small').textContent=change ? `${change.actor} · ${change.undo?t('撤销设置','Reverted'):t('更改设置','Changed')} · ${change.fields.join(', ')}` : '';
      node('p').textContent=state.document?.dirty ? state.document.error || t('有未保存的修改','Unsaved changes') : '';
      const aside=node('aside');
      // The finished film stays reachable after it has left the list of recent tasks.
      const rows=runs.slice();
      if (state.film && !rows.some(r=>r.id===state.film.id)) rows.push(state.film);
      // Redrawn only when what it shows changed: a list replaced every second
      // swallows a click that lands between two redraws.
      const shape=JSON.stringify(rows.map(r=>[r.id,r.kind,r.state,r.error || r.progress || r.output,r.finishedAt,r.cancellable]));
      if (shape!==listed) {
        listed=shape;
        aside.replaceChildren();
        for (const run of rows.slice().reverse()) {
          const row=document.createElement('article');
          const file=run.output ? run.output.split(/[\\/]/).pop() : '';
          row.textContent=[run.kind,run.state,run.error || run.progress || file].filter(Boolean).join(' · ');
          if (run.kind==='remotion-render' && run.state==='completed' && run.id) {
            const play=document.createElement('button');
            play.textContent=t('播放','Play');
            play.onclick=()=>{ node('strong').textContent=file; media.replaceChildren(film(run.id)); };
            row.append(play);
          }
          if (!run.finishedAt && run.cancellable && run.state==='running') {
            const stop=document.createElement('button');
            stop.textContent=t('停止','Stop');
            stop.onclick=async()=>{try{await call('runs/cancel',{id:run.id});}catch(e){if(!signal.aborted) row.textContent=e.message;}};
            row.prepend(stop);
          }
          aside.append(row);
        }
      }
      if (work) {
        revision=state.revision;
        node('strong').textContent=work.name;
        media.replaceChildren();
        if (work.image && ['image/png','image/jpeg'].includes(work.image.mime)) {
          const img=document.createElement('img');
          img.alt=work.name;
          img.src=`data:${work.image.mime};base64,${work.image.data}`;
          media.append(img);
        } else if (work.video) {
          media.textContent=t('正在构建预览…','Building preview…');
          try {
            const {bundle,assets}=await call('player',{sessionId,revision});
            if (!signal.aborted) media.replaceChildren(player(bundle,assets));
          } catch(e) { if(!signal.aborted) media.textContent=e.message; }
        } else media.textContent=work.error || t('预览不可用','Preview unavailable');
      } else if (!state.revision) {
        media.textContent=t('编辑图片或调用 remotion_preview 后，画面会显示在这里。','Edit an image or run remotion_preview.');
      }
    } catch(e) { if(!signal.aborted) node('p').textContent=e.message; }
    finally { if (!signal.aborted) timer=setTimeout(tick,1500); }
  }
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
