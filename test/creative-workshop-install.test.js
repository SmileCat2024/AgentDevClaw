import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { photoInstaller } from '../server/creative-workshop/photo-install.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cw-install-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('显式配置失效时不改用其他程序、不自动下载', async t => {
  const root = await fixture(t);
  let downloads = 0;
  const manager = photoInstaller(null,root,{ env: { CLAW_PHOTOCRAFT_CLI: join(root,'missing.exe') }, download: () => downloads++ });
  await assert.rejects(manager.prepare(), { code:'ENOENT' });
  assert.equal(downloads,0);
});

test('发现不下载；并行准备只下载一次，截断包不能进入解压或安装目录', {skip:process.platform !== 'win32' || process.arch !== 'x64'}, async t => {
  const root = await fixture(t);
  let downloads = 0;
  const manager = photoInstaller(null,root,{ env:{}, download: () => { downloads++; return new Response('invalid'); } });
  assert.equal(await manager.discover(), null);
  assert.equal(downloads,0);
  const results = await Promise.allSettled([manager.prepare(), manager.prepare()]);
  assert.equal(downloads,1);
  for (const r of results) assert.match(r.reason.message,/verification failed/);
  assert.deepEqual(await readdir(root),[]);
});

test('GitHub 连不上：说明是网络并给出两条出路，不留半成品，再点一次会重新下载', {skip:process.platform !== 'win32' || process.arch !== 'x64'}, async t => {
  const root = await fixture(t);
  let downloads = 0;
  const offline = () => { downloads++; throw Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }); };
  const manager = photoInstaller(null,root,{ env:{}, download: offline });
  await assert.rejects(manager.prepare(), { message:/下载失败（UND_ERR_CONNECT_TIMEOUT）：无法连接 GitHub.*用命令行从 https:\/\/github\.com\/storytold\/photocraft\/.*首页点「下载」重试/ });
  assert.deepEqual(await readdir(root),[]);
  assert.equal(await manager.discover(), null);
  await assert.rejects(manager.prepare(), /无法连接 GitHub/);
  assert.equal(downloads,2);
});
