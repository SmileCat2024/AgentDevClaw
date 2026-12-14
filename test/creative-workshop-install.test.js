import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { photoInstaller } from '../server/creative-workshop/photo-install.js';
import { createWorkshopRuns } from '../server/creative-workshop/runs.js';

// The real task record: the download is the task's waiting step, so a failed
// download must fail the task before anything is unpacked.
function runs(t) {
  const record = createWorkshopRuns();
  t.after(() => record.shutdown());
  return record;
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cw-install-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('显式配置失效时不改用其他程序、不自动下载', async t => {
  const root = await fixture(t);
  let downloads = 0;
  const manager = photoInstaller(runs(t),root,{ env: { CLAW_PHOTOCRAFT_CLI: join(root,'missing.exe') }, download: () => downloads++ });
  await assert.rejects(manager.prepare(), { code:'ENOENT' });
  assert.equal(downloads,0);
});

test('发现不下载；并行准备只下载一次，截断包让任务失败、不进入解压或安装目录', {skip:process.platform !== 'win32' || process.arch !== 'x64'}, async t => {
  const root = await fixture(t);
  let downloads = 0;
  const record = runs(t);
  const manager = photoInstaller(record,root,{ env:{ SystemRoot: process.env.SystemRoot },download: () => { downloads++; return new Response('invalid'); } });
  assert.equal(await manager.discover(), null);
  assert.equal(downloads,0);
  const results = await Promise.allSettled([manager.prepare({ sessionId: 'a' }), manager.prepare({ sessionId: 'b' })]);
  assert.equal(downloads,1);
  for (const r of results) assert.match(r.reason.message,/verification failed/);
  assert.deepEqual(await readdir(root),[]);
  const [task] = record.list();
  assert.deepEqual([task.kind, task.state, task.sessionId, task.error], ['photo-install', 'failed', 'a', 'PhotoCraft archive verification failed'], '失败的是这个对话的任务，原因就是下载这一步的原因');
});

test('GitHub 连不上：说明是网络、可以稍后重试或从首页重试，不留半成品，再试一次会重新下载', {skip:process.platform !== 'win32' || process.arch !== 'x64'}, async t => {
  const root = await fixture(t);
  let downloads = 0;
  const offline = () => { downloads++; throw Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }); };
  const manager = photoInstaller(runs(t),root,{ env:{ SystemRoot: process.env.SystemRoot }, download: offline });
  await assert.rejects(manager.prepare(), { message:/下载失败（UND_ERR_CONNECT_TIMEOUT）：无法连接 GitHub.*首页点「下载」重试/ });
  assert.deepEqual(await readdir(root),[]);
  assert.equal(await manager.discover(), null);
  await assert.rejects(manager.prepare(), /无法连接 GitHub/);
  assert.equal(downloads,2);
});
