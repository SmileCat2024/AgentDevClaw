import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import express from 'express';

const cwd = await mkdtemp(join(tmpdir(),'cw-settings-'));
process.env.AGENTDEV_DATA_DIR = cwd;
process.env.CLAW_PHOTOCRAFT_PORT = '9010';
const { workshopSettings } = await import('../server/creative-workshop/settings.js');
const { setupWorkshopEngines } = await import('../server/creative-workshop/engines.js');
const { workshopFeature } = await import('../prebuilt-agents/official/creative-workshop/workshop-feature.js');
test.after(()=>rm(cwd,{recursive:true,force:true}));
test('only patch shared engine fields, reject stale writes and malformed layers',async()=>{
  const file = join(cwd,'settings.json');
  await writeFile(file,'{"other":42}');
  const s = workshopSettings(file,{});
  const revision = s.get().revision;
  for (const patch of [{cache:file},{cli:cwd},{browser:'relative'},{port:'0'},{grant:cwd}]) await assert.rejects(s.update({revision,patch},'user'));
  const results = await Promise.allSettled(['browser','cli'].map(k=>s.update({revision,patch:{[k]:process.execPath}},'user')));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(JSON.parse(await readFile(file)).other,42);
  await writeFile(file,'{');
  await assert.rejects(s.update({revision,patch:{port:'1234'}},'user'));
  assert.equal(await readFile(file,'utf8'),'{');
});
test('user → Agent A → Agent B → user undo across sessions',async t=>{
  const app = express();
  setupWorkshopEngines(app, express,{runs:{},lookup:(_id,id)=>({openDirectory:cwd,workshopProjectId:id}),lifecycle:{onAgentExit(){}}});
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const serverOrigin=`http://127.0.0.1:${server.address().port}`;
  const url=serverOrigin+'/protoclaw/creative_workshop/settings';
  const user=async body=>(await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Workshop-Consent':'settings'},body:JSON.stringify(body)})).json();
  const agent=(sessionId,op,input)=>workshopFeature({serverOrigin,sessionId,imagesDir:join(cwd,'images')}).getTools().find(t=>t.name==='workshop_'+op).execute(input);
  const initial=await (await fetch(url)).json();
  const first=await user({revision:initial.revision,patch:{cache:cwd}});
  assert.equal((await agent('a','settings')).effective?.cache,cwd);
  const second=await agent('a','configure',{revision:first.revision,patch:{port:'9011'}});
  assert.equal(second.change.actor,'agent');
  assert.equal((await agent('b','settings')).effective.port,'9011');
  assert.equal((await user({revision:first.revision,undo:true})).ok,false);
  const restored=await user({revision:second.revision,undo:true});
  assert.equal(restored.effective.port,'9010');
  assert.equal(restored.effective.cache,cwd);
  assert.equal(restored.canUndo,false);
});

test('路径写错时说明是哪一项、该怎么办，不把 Node 的原始报错摆到设置页上', async t => {
  const root = await mkdtemp(join(tmpdir(),'cw-settings-msg-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const settings = workshopSettings(join(root,'layer.json'), {});
  const { revision } = settings.get();
  const missing = join(root,'nope','cache');
  await assert.rejects(settings.update({ revision, patch:{ cache: missing } }, 'user'), error => {
    assert.match(error.message, /npm 缓存目录/, '写出是哪一项');
    assert.match(error.message, /找不到/, '说明发生了什么');
    assert.doesNotMatch(error.message, /ENOENT|stat '/, '不漏原始错误');
    return true;
  });
  // 类型不对同样用人能看懂的说法点名是哪一项、该填什么
  const file = join(root,'not-a-dir.txt');
  await writeFile(file,'');
  await assert.rejects(settings.update({ revision, patch:{ cache: file } }, 'user'), /npm 缓存目录.*文件夹/);
});
