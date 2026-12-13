// Manual integration: CLAW_REMOTION_BROWSER must point to a compatible local shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';

if (process.argv[2] === 'submit') {
  const { workshopFeature } = await import('../prebuilt-agents/official/creative-workshop/workshop-feature.js');
  const feature = workshopFeature({sessionId:'source',serverOrigin:process.argv[3]});
  const result = await feature.getTools().find(x=>x.name==='remotion_render').execute({project:'demo'});
  process.stdout.write(JSON.stringify(result));
} else test('Independent caller exits; real renders report progress, cancellation is targeted', async t => {
  assert.ok(process.env.CLAW_REMOTION_BROWSER);
  const cwd = await mkdtemp(join(tmpdir(),'cw-video-'));
  process.env.AGENTDEV_DATA_DIR = await mkdtemp(join(tmpdir(),'cw-video-data-'));
  const { setupWorkshopEngines } = await import('../server/creative-workshop/engines.js');
  const { setupWorkshopRuns } = await import('../server/creative-workshop/runs.js');
  const { videoTask } = await import('../server/creative-workshop/remotion.js');
  const app = express(), runs = setupWorkshopRuns(app,express);
  let exit;
  setupWorkshopEngines(app,express,{runs,lookup:()=>({openDirectory:cwd}),lifecycle:{onAgentExit(fn){exit=fn;}}});
  const server = app.listen(0,'127.0.0.1');
  t.after(async()=>{server.close(); await runs.shutdown();});
  await once(server,'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = origin+'/protoclaw/creative_workshop/runs';
  const op = (action,input={})=>videoTask(runs,'source',cwd,action,{project:'demo',...input});
  const {root} = await op('create');
  console.log(root);
  async function wait(id, test = r=>r.finishedAt) {
    const end = Date.now()+120000;
    while (Date.now()<end) {
      const r = (await (await fetch(url)).json()).runs.find(x=>x.id===id);
      if (r.state==='failed') throw new Error(JSON.stringify(r));
      if (test(r)) return r;
      assert.ok(!r.finishedAt, JSON.stringify(r));
      await delay(100);
    }
    throw new Error('Task did not reach expected state');
  }
  const pkgFile = join(root,'package.json');
  const pkg = JSON.parse(await readFile(pkgFile));
  pkg.dependencies.three = '0.187.0';
  await writeFile(pkgFile,JSON.stringify(pkg));
  // Reuse a verified smoke project's resolution to exercise rendering offline.
  if (process.env.CW_TEST_LOCKFILE) {
    const lock = JSON.parse(await readFile(process.env.CW_TEST_LOCKFILE, 'utf8'));
    assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
    await writeFile(join(root,'package-lock.json'),JSON.stringify(lock));
  }
  const scene = join(root,'src/Root.tsx');
  // Project a real 3D box to SVG. No GPU, wall clock or mutable scene across frames.
  await writeFile(scene, `import {BoxGeometry, EdgesGeometry, PerspectiveCamera, Vector3} from 'three';
const camera = new PerspectiveCamera(45, 1, 0.1, 100);
camera.position.z = 5;
camera.updateMatrixWorld();
const vertices = new EdgesGeometry(new BoxGeometry(2,2,2)).getAttribute('position');
function Cube({frame}) {
  const path = Array.from({length:vertices.count}, (_,i) => {
    const v = new Vector3().fromBufferAttribute(vertices,i)
      .applyAxisAngle(new Vector3(0,1,0),frame * Math.PI / 75)
      .applyAxisAngle(new Vector3(1,0,0),0.4).project(camera);
    return (i % 2 ? 'L' : 'M') + v.x + ' ' + (-v.y);
  }).join(' ');
  return <svg width="420" height="420" viewBox="-1 -1 2 2"><path d={path} stroke="#ffab48" strokeWidth="0.02" fill="none"/></svg>;
}
` + (await readFile(scene,'utf8')).replace('<div style=', '<Cube frame={frame}/><div style='));
  console.log(await wait((await op('install')).id));
  console.log(await wait((await op('still',{frame:40})).id));
  const caller = spawn(process.execPath,[process.argv[1],'submit',origin],{stdio:['ignore','pipe','inherit']});
  let raw = '';
  caller.stdout.on('data',b=>raw+=b);
  assert.equal((await once(caller,'close'))[0],0);
  exit('creative-workshop','source');
  const first = JSON.parse(raw);
  assert.ok(first.id,raw);
  const before = runs.list().find(r=>r.id===first.id).progress;
  const other = await op('render');
  console.log('after exit',await wait(first.id,r=>r.progress && r.progress!==before));
  await wait(other.id,r=>r.progress);
  const cancel = await fetch(url+'/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:other.id})});
  assert.equal((await cancel.json()).run.state,'stopping');
  const stopped = await wait(other.id);
  assert.equal(stopped.state,'cancelled');
  assert.ok(stopped.released);
  await assert.rejects(stat(other.output),{code:'ENOENT'});
  const completed = await wait(first.id);
  assert.equal(completed.state,'completed');
  assert.ok(completed.released);
  const bytes = await readFile(completed.output);
  for (const box of ['mdat','moov','avc1']) assert.ok(bytes.includes(Buffer.from(box)));
  console.log(completed,bytes.length);
});
