import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import express from 'express';

// The data root, the program and the grants all live in a temporary folder.
const data = await realpath(await mkdtemp(join(tmpdir(),'cw-desktop-')));
process.env.AGENTDEV_DATA_DIR = data;
const program = join(data,'pc','photocraft-cli.exe');
await mkdir(join(data,'pc'),{recursive:true});
await writeFile(program,'');
process.env.CLAW_PHOTOCRAFT_CLI = program;
for (const name of ['CLAW_PHOTOCRAFT_PORT','CLAW_PHOTOCRAFT_TOKEN_FILE']) delete process.env[name];
const { setupWorkshopEngines } = await import('../server/creative-workshop/engines.js');
test.after(()=>rm(data,{recursive:true,force:true}));

test('桌面连接由服务决定：用户自己的连接优先；目录已授权时用工坊自己的窗口；否则说明缺什么', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(),'cw-works-')));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const seen = [];
  const photos = { list:()=>[], execute:async(_sessionId,_cwd,op,_input,connection)=>{ seen.push([op,connection]); return {}; } };
  const app = express();
  setupWorkshopEngines(app,express,{runs:{},lookup:(_id,id)=>({openDirectory:id==='other'?data:cwd}),lifecycle:{onAgentExit(){}},photos});
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const origin = `http://127.0.0.1:${server.address().port}/protoclaw/creative_workshop/`;
  // The Agent calls with the internal token; a person's consent is a header the Agent cannot send.
  const post = async (route,body,consent) => {
    const response = await fetch(origin+route,{method:'POST',headers:{'Content-Type':'application/json',
      ...(consent?{'X-Workshop-Consent':consent}:{Authorization:`Bearer ${process.env.PROTOCLAW_INTERNAL_TOKEN}`})},body:JSON.stringify(body)});
    return { status:response.status, body:await response.json() };
  };
  const connection = async op => {
    const { status, body } = await post('engine',{sessionId:'s',engine:'photo',op,input:op==='desktop'?{index:0,name:'x'}:{}});
    assert.equal(status,200,JSON.stringify(body));
    return seen.pop()[1];
  };
  const own = { program:join(data,'pc','photocraft.exe'), tokenFile:join(data,'workspaces','creative-workshop','desktop','control.token') };

  // 1. Nothing granted and no connection of the user's: no window is offered, and
  //    the reason names the one thing missing (the folder's grant) and where the
  //    person grants it. It does not send the model off to configure a port.
  for (const op of ['desktop_status','desktop','view','handoff']) {
    const { reason, ...rest } = await connection(op);
    assert.deepEqual(rest, { file:program, bridge:null, desktop:null }, op);
    assert.match(reason ?? '', /授权[\s\S]*项目页点目录按钮/, op);
    assert.doesNotMatch(reason ?? '', /端口/, op);
  }
  // 2. The folder is granted: the workshop offers its own window, nothing is missing.
  assert.equal((await post('photo_authorize',{path:cwd},'photo-read-write')).status,200);
  assert.deepEqual(await connection('desktop_status'), { file:program, bridge:null, desktop:own, reason:undefined });
  // 3. A desktop connection of the user's own wins, and counts only when both parts are set.
  const tokenFile = join(data,'mine.token');
  await writeFile(tokenFile,'');
  const current = await (await fetch(origin+'settings')).json();
  const saved = await post('settings',{revision:current.revision,patch:{port:'7878',tokenFile}},'settings');
  assert.equal(saved.body.ok,true,JSON.stringify(saved.body));
  assert.deepEqual(await connection('desktop_status'), { file:program, bridge:{port:7878,tokenFile}, desktop:null, reason:undefined });
  assert.equal((await post('settings',{revision:saved.body.revision,patch:{tokenFile:''}},'settings')).body.ok,true);
  assert.deepEqual(await connection('desktop_status'), { file:program, bridge:null, desktop:own, reason:undefined });
  // 4. Editing without a window still needs the grant: the error names the folder,
  //    and the request never reaches the engine.
  const before = seen.length;
  const denied = await post('engine',{sessionId:'other',engine:'photo',op:'new',input:{name:'a.pcraft',width:640,height:360}});
  assert.deepEqual([denied.status, denied.body.error.includes(data)], [409, true]);
  assert.equal(seen.length, before);
});
