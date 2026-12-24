import assert from 'node:assert/strict';
import test from 'node:test';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
const KEYS = ['cli', 'port', 'tokenFile', 'browser', 'cache'];
// 工作坊返回的一份读数：保存过 npm 缓存目录和桌面控制端口，浏览器路径来自环境变量。
const reading = { revision: 'r1', values: { cache: 'C:/cache', port: '9000' }, inherited: { browser: 'D:/chrome.exe', port: '' },
  change: { actor: 'user', at: Date.UTC(2026, 11, 13), fields: ['cache'] } };
const tasks = [
  { id: 'render-1', kind: 'remotion-render', state: 'running', cancellable: true, progress: 'frame 30/150' },
  { id: 'install-1', kind: 'remotion-install', state: 'running', cancellable: false },
  { id: 'still-1', kind: 'remotion-still', state: 'failed', finishedAt: 1, error: 'no browser' },
  { id: 'old-1', kind: 'remotion-still', state: 'completed', finishedAt: 2, output: 'out/frame.png' },
];
const drafts = [{ sessionId: 's1', name: '海报.pcraft', dirty: true }, { sessionId: 's2', name: '干净的.pcraft', dirty: false }];

// 工作坊接口的替身：记下提交了什么，并按提交给出新的读数。规则本身（版本不一致
// 就拒绝、路径必须存在）由 creative-workshop-settings.test.js
// 对真实实现验证，这里只需要一个会回答的工作坊。
function workshop(initial) {
  const server = { view: structuredClone(initial), posts: [], refuse: null, gate: null, runs: [], documents: [], cancelled: [], recovered: [], refuseRecover: null };
  const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
  server.fetch = async (url, options = {}) => {
    const endpoint = url.replace('/protoclaw/creative_workshop/', '');
    const body = options.body ? JSON.parse(options.body) : null;
    if (endpoint === 'settings' && options.method !== 'POST') return reply({ ok: true, ...server.view });
    if (endpoint === 'runs') return reply({ ok: true, runs: server.runs });
    if (endpoint === 'documents') return reply({ ok: true, documents: server.documents });
    if (endpoint === 'runs/cancel') { server.cancelled.push(body); return reply({ ok: true }); }
    if (endpoint === 'recover') {
      if (server.refuseRecover) return reply({ ok: false, error: server.refuseRecover }, 409);
      server.recovered.push(body);
      return reply({ ok: true });
    }
    server.posts.push({ body, consent: options.headers['X-Workshop-Consent'] });
    if (server.gate) await server.gate;
    const reason = typeof server.refuse === 'function' ? server.refuse(body) : server.refuse;
    if (reason) return reply({ ok: false, error: reason }, 409);
    const values = body.undo ? server.view.previous : { ...server.view.values, ...body.patch };
    server.view = { ...server.view, revision: `r${server.posts.length + 1}`, values, previous: body.undo ? undefined : server.view.values, canUndo: !body.undo,
      change: { actor: 'user', at: Date.UTC(2026, 11, 13), fields: Object.keys(body.patch || {}), undo: !!body.undo } };
    return reply({ ok: true, ...server.view });
  };
  return server;
}

// 装载 markdown-utils（页签用它转义文字）所需的宿主面。
const hostGlobals = { ClawFW: { actions: { registerMany() {} } }, KernelState: { defineKey() {}, claim() {} } };

// 「创作引擎」页容器的替身：表单里的五个字段、状态行和它所在的那一行（没话可说时整行隐藏）。
function engineHost() {
  const inputs = Object.fromEntries(KEYS.map(key => [key, { value: '', placeholder: '', options: [{ text: '' }] }]));
  const form = { elements: { namedItem: key => inputs[key] }, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
  const status = { textContent: '' }, row = { hidden: true };
  const host = { isConnected: true, dataset: {}, innerHTML: '', querySelectorAll: () => [] };
  host.querySelector = selector => ({ form, '[data-status]': status, '[data-status-row]': row })[selector];
  return { host, inputs, form, status, row };
}

// 「运行记录」页容器的替身：只记下画出来的内容和点下去的目标。
function runsHost() {
  const host = { isConnected: true, dataset: { page: 'workshop-runs' }, innerHTML: '', listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); } };
  host.click = data => { for (const fn of host.listeners.click) fn({ target: { closest: selector => selector in data ? { dataset: data[selector] } : null } }); };
  return host;
}

async function enginePage(server, check) {
  const ui = engineHost();
  await withP2EsmCase({ globals: { fetch: server.fetch, document: { activeElement: null }, ...hostGlobals } }, async c => {
    const mod = await c.load('public/src/modules/workshop-settings.js');
    mod.mountWorkshopPage(ui.host);
    await settle();
    await check({ ...ui, settle, change: () => ui.form.listeners.change() });
  });
}

async function runsPage(server, globals, check) {
  const host = runsHost();
  await withP2EsmCase({ globals: { fetch: server.fetch, ...hostGlobals, ...globals } }, async c => {
    const mod = await c.load('public/src/modules/workshop-settings.js');
    mod.mountWorkshopPage(host);
    await settle();
    await settle();
    await check({ host, settle, click: host.click });
  });
}

test('创作引擎页：显示已保存的值，没保存的把继承来的值作为提示；状态行写明最近一次是谁改了哪几项；页面上没有保存按钮', async () => {
  const server = workshop(reading);
  await enginePage(server, async ({ inputs, status, host }) => {
    assert.equal(inputs.cache.value, 'C:/cache');
    assert.equal(inputs.port.value, '9000', '保存过的「桌面控制端口」要显示出来');
    assert.equal(inputs.browser.value, '', '继承来的值不显示成已保存');
    assert.equal(inputs.browser.placeholder, 'D:/chrome.exe');
    assert.equal(inputs.cli.placeholder, 'Not specified');
    assert.match(status.textContent, /User.*npm cache/);
    assert.doesNotMatch(host.innerHTML, /type="submit"/);
    assert.deepEqual(server.posts, [], '打开页面不写任何东西');
  });
});

test('改一个字段就自动保存：只提交这一项，带上读到的版本和本人的同意标识；保存后状态行变成这次更改', async () => {
  const server = workshop(reading);
  await enginePage(server, async ({ inputs, change, status, settle }) => {
    inputs.cli.value = 'C:/pc/cli.exe';
    change();
    await settle();
    assert.deepEqual(server.posts, [{ body: { revision: 'r1', patch: { cli: 'C:/pc/cli.exe' } }, consent: 'settings' }]);
    assert.match(status.textContent, /User.*PhotoCraft CLI/);
  });
});

test('一次保存还没完成时又改了另一项：后一处改动保留下来，并在前一次完成后保存，不会被回填冲掉', async () => {
  const server = workshop(reading);
  let release;
  server.gate = new Promise(resolve => { release = resolve; });
  await enginePage(server, async ({ inputs, change, settle }) => {
    inputs.cli.value = 'C:/pc/cli.exe';
    change();
    inputs.cache.value = 'C:/cache-2';
    change();
    await settle();
    assert.equal(inputs.cache.value, 'C:/cache-2', '等待保存期间，正在改的字段保持输入的内容');
    assert.equal(server.posts.length, 1, '同一时刻只有一次保存在进行');
    release();
    await settle();
    await settle();
    assert.deepEqual(server.posts.map(p => p.body), [
      { revision: 'r1', patch: { cli: 'C:/pc/cli.exe' } },
      { revision: 'r2', patch: { cache: 'C:/cache-2' } },
    ]);
    assert.equal(inputs.cache.value, 'C:/cache-2');
    assert.equal(inputs.cli.value, 'C:/pc/cli.exe');
  });
});

test('工作坊拒绝的值：字段退回已保存的值，原因写在状态行；别的字段里正在改的内容不受影响并随后保存，原因不会被它的成功提示盖掉', async () => {
  const server = workshop(reading);
  // 只拒绝这一个值：不是绝对路径。别的字段照常保存。
  server.refuse = body => body.patch?.cli === 'relative/path' ? 'cli: 请填写绝对路径' : null;
  let release;
  server.gate = new Promise(resolve => { release = resolve; });
  await enginePage(server, async ({ inputs, change, status, settle }) => {
    inputs.cli.value = 'relative/path';
    change();
    inputs.port.value = '9011';
    change();
    await settle();
    release();
    await settle();
    await settle();
    assert.equal(inputs.cli.value, '', '被拒绝的值退回去');
    assert.equal(inputs.port.value, '9011', '别的字段里正在改的内容还在');
    assert.deepEqual(server.posts.map(p => p.body), [
      { revision: 'r1', patch: { cli: 'relative/path' } },
      { revision: 'r1', patch: { port: '9011' } },
    ], '被拒绝不改变版本，等待中的改动随后保存');
    assert.equal(status.textContent, 'cli: 请填写绝对路径', '拒绝的原因留着，直到本人再改');
    server.gate = null;
    inputs.port.value = '9012';
    change();
    await settle();
    assert.match(status.textContent, /Saved/, '本人再改并保存后，状态行回到正常的保存记录');
    assert.doesNotMatch(status.textContent, /绝对路径/, '本人再改时，先前的原因让位');
  });
});

test('运行记录页：进行中且可停止的任务带「停止」，未保存的稿件带「另存并释放」，最近结束的带结果或原因', async () => {
  const server = workshop(reading);
  server.runs = tasks;
  server.documents = drafts;
  await runsPage(server, {}, async ({ host }) => {
    const html = host.innerHTML;
    assert.deepEqual([...html.matchAll(/data-stop="([^"]+)"/g)].map(m => m[1]), ['render-1'], '只有进行中且可停止的任务能停');
    assert.match(html, /Render video[\s\S]*?frame 30\/150/);
    assert.match(html, /Unsaved drafts[\s\S]*?海报\.pcraft[\s\S]*?data-recover="s1"/);
    assert.doesNotMatch(html, /干净的/, '已保存的文档不算稿件');
    assert.match(html, /no browser[\s\S]*?Failed/);
    assert.match(html, /out\/frame\.png[\s\S]*?Completed/);
  });
});

test('停止任务：确认后只提交这一个任务的编号；取消确认不提交', async () => {
  const server = workshop(reading);
  server.runs = tasks;
  const answers = { ok: false }, asked = [];
  await runsPage(server, { confirm: message => { asked.push(message); return answers.ok; } }, async ({ click, settle }) => {
    click({ '[data-stop]': { stop: 'render-1' } });
    await settle();
    assert.deepEqual(server.cancelled, []);
    answers.ok = true;
    click({ '[data-stop]': { stop: 'render-1' } });
    await settle();
    await settle();
    assert.deepEqual(server.cancelled, [{ id: 'render-1' }]);
    assert.match(asked[0], /Render video/, '询问里说明停的是哪个任务');
  });
});

test('另存稿件：给了文件名才提交；取消则不提交，稿件保持原状', async () => {
  const server = workshop(reading);
  server.runs = tasks;
  server.documents = drafts;
  const answers = { name: null };
  await runsPage(server, { prompt: () => answers.name }, async ({ click, settle }) => {
    click({ '[data-recover]': { recover: 's1' } });
    await settle();
    assert.deepEqual(server.recovered, []);
    answers.name = '海报-找回.pcraft';
    click({ '[data-recover]': { recover: 's1' } });
    await settle();
    await settle();
    assert.deepEqual(server.recovered, [{ sessionId: 's1', name: '海报-找回.pcraft' }]);
  });
});

test('另存被工作坊拒绝时，把原因告诉用户', async () => {
  const server = workshop(reading);
  server.runs = tasks;
  server.documents = drafts;
  server.refuseRecover = 'No pending draft or editor busy';
  const alerts = [];
  await runsPage(server, { prompt: () => 'x.pcraft', alert: message => alerts.push(message) }, async ({ click, settle }) => {
    click({ '[data-recover]': { recover: 's1' } });
    await settle();
    await settle();
    assert.deepEqual([server.recovered, alerts], [[], ['No pending draft or editor busy']]);
  });
});
