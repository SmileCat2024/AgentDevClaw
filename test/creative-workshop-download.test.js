import assert from 'node:assert/strict';
import test from 'node:test';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

// 只够用的页面替身。断言落在「向工作坊发了什么」和「窗口的哪一行写了什么」，
// 不依赖标记怎么写。
function page() {
  const appended = [];
  const make = tag => {
    const node = { tag, className: '', dataset: {}, listeners: {}, slots: new Map(), open: false, removed: false, textContent: '', innerHTML: '',
      setAttribute() {}, showModal() { this.open = true; }, remove() { this.removed = true; },
      close() { this.open = false; for (const fn of this.listeners.close || []) fn(); },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      querySelector(selector) { if (!this.slots.has(selector)) this.slots.set(selector, make('div')); return this.slots.get(selector); } };
    return node;
  };
  return { document: { createElement: make, body: { append: node => appended.push(node) } }, dialog: () => appended[appended.length - 1] };
}
const on = data => ({ closest: selector => selector in data ? { dataset: data[selector] } : null });

// 工作坊引擎接口的替身：记下每次请求，按人的点击把引擎置为已就绪。
function workshop() {
  const server = { engines: { photo: null, browser: null }, supported: true, calls: [], fail: {}, unreadable: false, gate: null };
  server.fetch = async (url, options = {}) => {
    const endpoint = url.replace('/protoclaw/creative_workshop/', '');
    server.calls.push([endpoint, options.method || 'GET', options.headers?.['X-Workshop-Consent'] || '']);
    const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
    if (endpoint === 'engines') return server.unreadable ? reply({ ok: false, error: 'engines unavailable' }, 409)
      : reply({ ok: true, photo: server.engines.photo, photoVersion: '0.24.6', photoSupported: server.supported, browser: server.engines.browser });
    if (server.gate) await server.gate;
    const name = endpoint === 'photo_prepare' ? 'photo' : 'browser';
    if (server.fail[name]) return reply({ ok: false, error: server.fail[name] }, 409);
    server.engines[name] = name === 'photo' ? { source: 'managed', version: '0.24.6', file: 'C:/engines/photocraft-cli.exe' } : 'C:/engines/chrome-headless-shell.exe';
    return reply({ ok: true });
  };
  return server;
}

async function opened(server, { confirm = () => true } = {}, check) {
  const dom = page();
  await withP2EsmCase({ globals: { fetch: server.fetch, document: dom.document, confirm } }, async c => {
    const mod = await c.load('public/src/modules/workshop-download.js');
    mod.showWorkshopDownload();
    await settle();
    await settle();
    const dialog = dom.dialog();
    const line = name => dialog.querySelector(`[data-engine="${name}"]`);
    await check({
      dialog,
      note: name => line(name).querySelector('[data-note]').textContent,
      side: name => line(name).querySelector('[data-side]').innerHTML,
      click: name => { for (const fn of dialog.listeners.click) fn({ target: on({ '[data-download]': { download: name } }) }); },
      close: () => { for (const fn of dialog.listeners.click) fn({ target: on({ '.feature-detail-close': {} }) }); },
      settle,
    });
  });
}

test('打开下载窗口只读取引擎状态；缺哪个给哪个的下载入口；Remotion 依赖写明自动安装、没有入口', async () => {
  const server = workshop();
  await opened(server, {}, async ({ dialog, note, side }) => {
    assert.deepEqual(server.calls, [['engines', 'GET', '']], '读状态不下载任何东西');
    assert.equal(dialog.open, true);
    assert.match(side('photo'), /data-download="photo"/);
    assert.match(side('browser'), /data-download="browser"/);
    assert.match(note('photo'), /216 MB/, '写明下载的是什么、多大');
    assert.match(note('browser'), /300 MB/);
    assert.match(dialog.innerHTML, /Remotion dependencies and runtime[\s\S]*?Installed by the workshop when a video is made[\s\S]*?Automatic/);
    assert.equal(dialog.innerHTML.split('data-download=').length - 1, 0, '依赖与运行环境没有下载入口');
  });
});

test('不能自动下载 PhotoCraft 的机器：PhotoCraft 这一行没有下载入口，告诉人去设置里填路径；渲染浏览器不受影响', async () => {
  const server = workshop();
  server.supported = false;
  await opened(server, {}, async ({ note, side }) => {
    assert.doesNotMatch(side('photo'), /data-download/);
    assert.match(side('photo'), /Set the path in Settings/);
    assert.match(note('photo'), /cannot be downloaded automatically/);
    assert.match(side('browser'), /data-download="browser"/);
  });
});

test('点下载先问本人：取消什么都不发；同意后带着本人点击的标识发出，下载中显示下载中，完成后显示已就绪且不再给入口', async () => {
  const server = workshop();
  const answers = { ok: false }, asked = [];
  await opened(server, { confirm: message => { asked.push(message); return answers.ok; } }, async ({ side, click, settle }) => {
    click('photo');
    await settle();
    await settle();
    assert.deepEqual(server.calls, [['engines', 'GET', '']], '取消询问不发出下载');
    assert.match(asked[0], /PhotoCraft 0\.24\.6[\s\S]*216 MB/, '询问写明下载什么、多大');
    answers.ok = true;
    let release;
    server.gate = new Promise(resolve => { release = resolve; });
    click('photo');
    await settle();
    assert.deepEqual(server.calls.at(-1), ['photo_prepare', 'POST', 'install-0.24.6']);
    assert.match(side('photo'), /Downloading/);
    release();
    await settle();
    await settle();
    assert.deepEqual(server.calls.at(-1), ['engines', 'GET', ''], '完成后重新读状态，而不是假定成功');
    assert.match(side('photo'), /Ready/);
    assert.doesNotMatch(side('photo'), /data-download/);
  });
});

test('渲染浏览器同样要本人同意：同意标识与 PhotoCraft 分开', async () => {
  const server = workshop();
  await opened(server, {}, async ({ side, click, settle }) => {
    click('browser');
    await settle();
    await settle();
    assert.deepEqual(server.calls.slice(1), [['browser_prepare', 'POST', 'browser-download'], ['engines', 'GET', '']]);
    assert.match(side('browser'), /Ready/);
    assert.doesNotMatch(side('photo'), /Ready/, '只准备了渲染浏览器');
  });
});

test('下载失败：原因写在这一行，入口变成重试，状态仍是未就绪', async () => {
  const server = workshop();
  server.fail.photo = '无法连接 GitHub';
  await opened(server, {}, async ({ note, side, click, settle }) => {
    click('photo');
    await settle();
    await settle();
    assert.match(note('photo'), /无法连接 GitHub/);
    assert.match(side('photo'), /data-download="photo"[^>]*>Retry</);
    assert.doesNotMatch(side('photo'), /Ready/);
  });
});

test('状态读不出来：两行都写明原因，不给任何下载入口', async () => {
  const server = workshop();
  server.unreadable = true;
  await opened(server, {}, async ({ note, side }) => {
    assert.match(note('photo'), /engines unavailable/);
    assert.match(note('browser'), /engines unavailable/);
    assert.equal(side('photo') + side('browser'), '');
  });
});

test('关闭窗口即移除；下载进行中关掉，下载完成后窗口不会被重新画出来', async () => {
  const server = workshop();
  await opened(server, {}, async ({ dialog, click, close, settle, side }) => {
    let release;
    server.gate = new Promise(resolve => { release = resolve; });
    click('browser');
    await settle();
    close();
    assert.equal(dialog.open, false);
    assert.equal(dialog.removed, true);
    assert.doesNotMatch(side('browser'), /Ready/, '已关闭的窗口不再被更新');
    release();
    await settle();
    await settle();
    assert.equal(dialog.open, false);
    assert.equal(dialog.removed, true);
  });
});
