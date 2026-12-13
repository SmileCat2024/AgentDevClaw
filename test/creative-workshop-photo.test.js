import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import express from 'express';
import { createPhotoDesk } from '../server/creative-workshop/photo.js';
import { createWorkshopRuns } from '../server/creative-workshop/runs.js';
import { workshopFeature } from '../prebuilt-agents/official/creative-workshop/workshop-feature.js';

test('Desktop ownership, revision mismatch, disconnect without quitting', async () => {
  const doc = { index: 0, name: 'test', revision: 1 };
  const replied = Promise.withResolvers();
  const status = { session: { active: 0, documents: [doc] } };
  const desk = createPhotoDesk(null, { bridge: {}, connect: async () => ({ status, done: replied.promise,
    async call(tool) { assert.equal(tool, 'session_list'); return status; },
    close() { replied.resolve(); return { released: true }; } }) });
  await desk.execute('a', tmpdir(), 'desktop', doc);
  await assert.rejects(desk.execute('b', tmpdir(), 'desktop', doc), /already in use/);
  doc.revision++;
  await assert.rejects(desk.execute('a', null, 'edit'), /changed/);
  await desk.execute('a', null, 'close');
  assert.equal(desk.list().length, 0);
});

test('PhotoCraft CLI: feature → HTTP → isolated headless editor → recover after exit', { skip: !process.env.CLAW_PHOTOCRAFT_CLI }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'cw-photo-'));
  process.env.AGENTDEV_DATA_DIR = await mkdtemp(join(tmpdir(), 'cw-auth-'));
  const { setupWorkshopEngines } = await import('../server/creative-workshop/engines.js');
  const runs = createWorkshopRuns();
  let exit;
  const app = express();
  setupWorkshopEngines(app, express, { runs, lookup: () => ({ openDirectory: cwd }), lifecycle: { onAgentExit(fn) { exit = fn; } } });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => { server.close(); await runs.shutdown(); });
  await once(server, 'listening');
  const serverOrigin = `http://127.0.0.1:${server.address().port}`;
  const url = serverOrigin + '/protoclaw/creative_workshop/';
  const sessionId = 'photo-test';
  const imagesDir = await mkdtemp(join(tmpdir(), 'cw-images-'));
  const tools = workshopFeature({ serverOrigin, sessionId, imagesDir }).getTools();
  const call = (op, args) => tools.find(x => x.name === 'photo_' + op).execute(args);
  const input = { name: 'test.pcraft', width: 640, height: 360 };
  assert.match((await call('new',input)).error, /授权/);
  const post = (op, body) => fetch(url + op, { method: 'POST', headers: { 'Content-Type':'application/json', 'X-Workshop-Consent':'photo-read-write' }, body: JSON.stringify(body) });
  assert.equal((await post('photo_authorize', { path: cwd })).status, 200);
  const created = await call('new',input);
  assert.equal(created.name, input.name, JSON.stringify(created));
  const edit = () => call('edit',{ id:'layer.new.layer', params:{name:'example'} });
  assert.equal((await edit()).saved,true);
  const preview=await call('preview');
  assert.ok(preview.__withImages);
  assert.ok(preview.images[0].path.startsWith(imagesDir),JSON.stringify(preview.images));
  await writeFile(join(cwd,input.name),'external');
  assert.match((await edit()).error,/File changed/);
  exit('creative-workshop',sessionId);
  assert.ok((await (await fetch(url+'documents')).json()).documents[0].dirty);
  assert.equal((await post('recover',{sessionId,name:'saved.pcraft'})).status,200);
  assert.equal(await readFile(join(cwd,input.name),'utf8'),'external');
  assert.ok(runs.list().every(r=>r.released));
});
