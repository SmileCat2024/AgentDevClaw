import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';

// An empty machine: no PhotoCraft of the user's own, so "ready" below depends
// only on what the test says.
const cwd = await mkdtemp(join(tmpdir(),'cw-engines-'));
process.env.AGENTDEV_DATA_DIR = cwd;
process.env.LOCALAPPDATA = join(cwd,'none');
process.env.ProgramFiles = join(cwd,'none');
const { setupWorkshopEngines } = await import('../server/creative-workshop/engines.js');
test.after(()=>rm(cwd,{recursive:true,force:true}));

const prefix = '/protoclaw/creative_workshop';
async function listen(t, options) {
  const app = express();
  setupWorkshopEngines(app, express, { runs: {}, lookup: () => ({ openDirectory: cwd }), lifecycle: { onAgentExit() {} }, ...options });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}${prefix}`;
}

test('下载窗口读的是两台引擎的状态，读的时候不下载任何东西', async t => {
  let ready = false;
  const prepared = [];
  const origin = await listen(t, {
    browsers: { discover: async () => ready ? 'engines/chrome.exe' : null, prepare: async input => { prepared.push(input); ready = true; return 'engines/chrome.exe'; } },
    tools: { ensure: async () => 'engines/remotion-cli.js' },
  });
  const before = await (await fetch(`${origin}/engines`)).json();
  assert.deepEqual([before.ok, before.photo, before.photoSupported, before.browser, prepared.length],
    [true, null, process.platform === 'win32' && process.arch === 'x64', null, 0]);
});

test('下载窗口的点击：没有同意头的请求一律拒绝，下载用工坊自己的 Remotion 命令行', async t => {
  let ready = false;
  const prepared = [];
  const origin = await listen(t, {
    browsers: { discover: async () => ready ? 'engines/chrome.exe' : null, prepare: async input => { prepared.push(input); ready = true; return 'engines/chrome.exe'; } },
    tools: { ensure: async () => { prepared.push('tools'); return 'engines/remotion-cli.js'; } },
  });
  const download = headers => fetch(`${origin}/browser_prepare`, { method: 'POST', ...(headers ? { headers } : {}) });
  assert.equal((await download()).status, 403);
  assert.equal((await download({ 'X-Workshop-Consent': 'settings' })).status, 403);
  assert.deepEqual(prepared, []);
  const done = await (await download({ 'X-Workshop-Consent': 'browser-download' })).json();
  assert.deepEqual([done.ok, done.file, prepared], [true, 'engines/chrome.exe',
    ['tools', { cli: 'engines/remotion-cli.js', sessionId: 'creative-workshop' }]]);
  assert.equal((await (await fetch(`${origin}/engines`)).json()).browser, 'engines/chrome.exe');
});

test('下载失败时把原因交给下载窗口，状态仍是未就绪', async t => {
  const origin = await listen(t, {
    browsers: { discover: async () => null, prepare: async () => { throw new Error('无法连接下载源'); } },
    tools: { ensure: async () => 'engines/remotion-cli.js' },
  });
  const response = await fetch(`${origin}/browser_prepare`, { method: 'POST', headers: { 'X-Workshop-Consent': 'browser-download' } });
  assert.deepEqual([response.status, await response.json()], [409, { ok: false, error: '无法连接下载源' }]);
  assert.equal((await (await fetch(`${origin}/engines`)).json()).browser, null);
});

test('Agent 读设置时同时看到两台引擎是否就绪，读的时候不下载任何东西', async t => {
  let ready = false;
  const prepared = [];
  const origin = await listen(t, {
    browsers: { discover: async () => ready ? 'engines/chrome.exe' : null, prepare: async input => { prepared.push(input); ready = true; return 'engines/chrome.exe'; } },
    tools: { ensure: async () => 'engines/remotion-cli.js' },
  });
  // The Agent calls with the internal token, as every tool call does.
  const read = async () => (await fetch(`${origin}/engine`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PROTOCLAW_INTERNAL_TOKEN}` },
    body: JSON.stringify({ sessionId: 's1', engine: 'workshop', op: 'settings' }) })).json();
  const empty = await read();
  assert.deepEqual([empty.ok, empty.result.engines, Object.hasOwn(empty.result, 'values'), prepared.length],
    [true, { photo: false, browser: false }, true, 0], '一项都没有、也没有为了读而下载');
  ready = true;
  assert.deepEqual((await read()).result.engines, { photo: false, browser: true });
  // A program of the user's own counts the same way it does for the download window.
  process.env.CLAW_PHOTOCRAFT_CLI = fileURLToPath(import.meta.url);
  t.after(() => { delete process.env.CLAW_PHOTOCRAFT_CLI; });
  assert.deepEqual((await read()).result.engines, { photo: true, browser: true });
});

test('工具需要 PhotoCraft 而它缺失：只说明缺什么，不替 Agent 装；Agent 调 workshop_prepare 才装，装完重试即可', async t => {
  const installed = [], executed = [];
  const program = { file: 'engines/photocraft-cli.exe' };
  const origin = await listen(t, {
    installer: { discover: async () => installed.length ? program : null, prepare: async () => { installed.push('photo'); return program; } },
    photos: { list: () => [], execute: async (sessionId, cwd, op, input, connection) => { executed.push({ op, file: connection?.file }); return {}; } },
  });
  // The Agent calls with the internal token, as every tool call does.
  const call = (engine, op, input) => fetch(`${origin}/engine`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PROTOCLAW_INTERNAL_TOKEN}` },
    body: JSON.stringify({ sessionId: 's2', engine, op, input }) }).then(r => r.json());
  assert.match((await call('photo', 'new', {})).error, /PhotoCraft 还没装.*workshop_prepare/);
  assert.deepEqual([installed, executed], [[], []], '一个做图的工具不替 Agent 装任何东西');
  const grant = await fetch(`${origin}/photo_authorize`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workshop-Consent': 'photo-read-write' }, body: JSON.stringify({ path: cwd }) });
  assert.equal(grant.status, 200);
  assert.equal((await call('photo', 'new', {})).ok, false, '装之前仍然做不了');
  assert.deepEqual([(await call('workshop', 'prepare', { engine: 'photo' })).result, installed], [program, ['photo']]);
  const created = await call('photo', 'new', {});
  assert.deepEqual([created.ok, executed], [true, [{ op: 'new', file: program.file }]], '装完直接重试，不需要任何配置');
  await call('photo', 'view', {});
  assert.equal(installed.length, 1, '只装一次');
});

test('workshop_prepare 装渲染浏览器：用工坊自己的 Remotion 命令行，记在工坊名下；engine 填别的直接说明', async t => {
  const prepared = [];
  let ready = false;
  const origin = await listen(t, {
    browsers: { discover: async () => ready ? 'engines/chrome.exe' : null, prepare: async input => { prepared.push(input); ready = true; return 'engines/chrome.exe'; } },
    tools: { ensure: async () => 'engines/remotion-cli.js' },
  });
  const call = input => fetch(`${origin}/engine`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.PROTOCLAW_INTERNAL_TOKEN}` },
    body: JSON.stringify({ sessionId: 's3', engine: 'workshop', op: 'prepare', input }) }).then(r => r.json());
  assert.deepEqual([await call({ engine: 'other' }), prepared], [{ ok: false, error: 'engine 应填 photo 或 browser' }, []]);
  assert.deepEqual([(await call({ engine: 'browser' })).result, prepared, (await (await fetch(`${origin}/engines`)).json()).browser],
    [{ file: 'engines/chrome.exe' }, [{ cli: 'engines/remotion-cli.js', sessionId: 'creative-workshop' }], 'engines/chrome.exe']);
  assert.deepEqual([(await call({ engine: 'browser' })).result, prepared.length], [{ file: 'engines/chrome.exe' }, 1], '已经有了就不再下载');
});
