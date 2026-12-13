import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, truncate, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import express from 'express';
import { playerAssets, setupPreviews } from '../server/creative-workshop/preview.js';

async function project(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(),'cw-assets-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,'public','海报'),{recursive:true});
  return dir;
}

test('Only project media, in staticFile paths, with a total size limit',async t=>{
  const root = await project(t);
  const file = join(root,'public','海报','a b.PNG');
  await writeFile(file,'x');
  for (const name of ['.hidden.jpg','private.json','src.js']) await writeFile(join(root,'public',name),'secret');
  const files = await playerAssets(root);
  assert.equal(files.length,1);
  assert.equal(files[0].name,'海报/a b.PNG');
  assert.equal(files[0].src,'data:image/png;base64,eA==');
  await truncate(file,33*1024*1024);
  await assert.rejects(playerAssets(root),/32 MiB/);
});

test('Preview isolates conversations and drops obsolete builds without losing older active tasks',async t=>{
  const root = await project(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const runs = {
    list:()=>[{sessionId:'b'}, {id:'active',sessionId:'a'}, ...Array.from({length:8},()=>({sessionId:'a',finishedAt:1}))],
    start({args}) { started.resolve(args[1]); return {done:finish.promise}; },
  };
  const app = express();
  const previews = setupPreviews(app,express,{prefix:'',runs,settings:{get:()=>({})},documents:()=>[]});
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const origin=`http://127.0.0.1:${server.address().port}`;
  const get=async q=>(await fetch(`${origin}/preview?sessionId=${q}`)).json();
  previews.publish('a',{root,name:'demo'});
  const {revision,work,runs:visible}=await get('a');
  assert.equal(work.video,true);
  assert.ok(visible.some(r=>r.id==='active'));
  assert.ok(visible.every(r=>r.sessionId==='a'));
  assert.equal((await get('b')).work,undefined);
  assert.equal((await get(`a&revision=${revision}`)).work,undefined);
  const post=sessionId=>fetch(`${origin}/player`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId,revision})});
  assert.equal((await post('b')).status,409);
  const pending=post('a');
  await writeFile(await started.promise,'[]');
  previews.publish('a',{name:'new',previewError:'unavailable'});
  finish.resolve({state:'completed'});
  assert.equal((await pending).status,409);
  assert.equal((await get('a')).work.error,'unavailable');
});

test('成片按任务记录取回：只认本对话已完成的渲染，可分段读取，不按路径取文件',async t=>{
  const root = await project(t);
  await mkdir(join(root,'out'));
  const film = join(root,'out','Main-1.mp4'), bytes = Buffer.alloc(250000, 9);
  await writeFile(film, bytes);
  await writeFile(join(root,'public','别的.png'),'not a film');
  const done = (id, sessionId, kind) => ({ id, sessionId, kind, state:'completed', output:film, finishedAt:1 });
  const runs = { list: () => [
    { id:'running', sessionId:'a', kind:'remotion-render', state:'running' },
    done('still','a','remotion-still'), done('film','a','remotion-render'), done('other','b','remotion-render'),
  ] };
  const app = express();
  setupPreviews(app,express,{prefix:'',runs,settings:{get:()=>({})},documents:()=>[]});
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fetchFilm = (query, headers={}) => fetch(`${origin}/film?${new URLSearchParams(query)}`,{headers});
  // What the panel learns from the conversation it is open on.
  const state = await (await fetch(`${origin}/preview?sessionId=a`)).json();
  assert.deepEqual([state.film.id, state.runs.map(r=>r.id)], ['film', ['running','still','film']]);
  assert.equal((await (await fetch(`${origin}/preview?sessionId=none`)).json()).film, undefined);
  const whole = await fetchFilm({sessionId:'a', id:'film'});
  assert.deepEqual([whole.status, whole.headers.get('content-type'), whole.headers.get('content-disposition'), Buffer.from(await whole.arrayBuffer()).equals(bytes)],
    [200,'video/mp4','inline',true]);
  const part = await fetchFilm({sessionId:'a', id:'film'}, {Range:'bytes=100-199'});
  assert.deepEqual([part.status, part.headers.get('content-range'), (await part.arrayBuffer()).byteLength], [206,`bytes 100-199/${bytes.length}`,100]);
  // A still, another conversation's film, an unknown id, or a path instead of a record: nothing is served.
  for (const query of [{sessionId:'a', id:'still'}, {sessionId:'a', id:'other'}, {sessionId:'b', id:'film'}, {sessionId:'a', id:'missing'},
    {sessionId:'a'}, {id:'film'}, {sessionId:'a', id:'still', path:join(root,'public','别的.png')}]) {
    const refused = await fetchFilm(query);
    assert.equal(refused.status, 404, JSON.stringify(query));
    assert.ok((await refused.arrayBuffer()).byteLength < 1024, '只回状态说明，不回传成片：' + JSON.stringify(query));
  }
  await rm(film);
  assert.equal((await fetchFilm({sessionId:'a', id:'film'})).status, 404, '文件被删后不再回传');
});
