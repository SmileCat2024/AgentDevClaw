/**
 * 工具结果行的图片附件：渲染 / 懒加载属性 / 末行 patch 同步 / 加载失败占位。
 *
 * 装载路线（P4 T2 批次）：chat-renderer 已迁 ESM——前两条仍是源码契约断言
 * （直接读文件），第三条改真实 import 调 `syncMessageImages`（原先把该函数切片
 * 进 vm 并替换 renderUserImages 桩；迁 ESM 后模块内部实现不可替换，改成断言真实
 * 渲染产物里的图片 URL 与容器类名）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { prepareClassicSandbox } from './p2-classic-hosts.js';

const CHAT_RENDERER = 'public/src/modules/chat-renderer.js';
const rendererSource = fs.readFileSync(
  new URL('../public/src/modules/chat-renderer.js', import.meta.url),
  'utf8',
);

function makeDocument() {
  const element = () => ({
    style: {}, dataset: {}, children: [], innerHTML: '', textContent: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, appendChild() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, matches() { return false; }, remove() {},
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; },
  });
  return {
    getElementById: () => element(),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => element(),
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {}, removeEventListener() {},
    body: element(), head: element(), documentElement: element(),
  };
}

test('appended tool result rows render their image attachments', () => {
  const start = rendererSource.indexOf("} else if (msg.role === 'tool') {");
  const end = rendererSource.indexOf('// 追加到容器', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  assert.match(rendererSource.slice(start, end), /renderUserImages\(msg\.images\)/);
});

test('chat image thumbnails defer loading and decoding', () => {
  const start = rendererSource.indexOf('function renderUserImages(images) {');
  const end = rendererSource.indexOf('/**', start);
  const imageRenderer = rendererSource.slice(start, end);
  assert.match(imageRenderer, /loading="lazy"/);
  assert.match(imageRenderer, /decoding="async"/);
});

test('last-message patch synchronizes tool result images into the existing row', async () => {
  await withP2EsmCase({
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
    },
    globals: {
      document: makeDocument(),
      marked: { Renderer: class { constructor() {} }, setOptions() {}, parse: (value) => String(value ?? '') },
      createPollCoordinatorHost: () => ({
        run: () => Promise.resolve(),
        fastInterval: () => 2000,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (id) => clearTimeout(id),
      }),
    },
  }, async (c) => {
    const renderer = await c.load(CHAT_RENDERER);
    const inserted = [];
    const row = {
      querySelector(selector) {
        if (selector === '.message-images') return null;
        if (selector === '.message-content') {
          return { insertAdjacentHTML: (position, html) => inserted.push({ position, html }) };
        }
        return null;
      },
    };

    renderer.syncMessageImages(row, [{ path: 'managed.png' }]);
    assert.equal(inserted.length, 1, 'image container is inserted once');
    assert.equal(inserted[0].position, 'afterend');
    assert.match(inserted[0].html, /message-images/);
    assert.match(inserted[0].html, /managed\.png/, 'thumbnail URL derives from the attachment path');
  });
});

/** 从真实渲染出的标签构造伪元素：属性表取自模板输出，不手写。 */
function elementFromTag(tag, parent) {
  const attrs = {};
  for (const [, key, value] of tag.matchAll(/([a-z-]+)="([^"]*)"/g)) attrs[key] = value;
  return {
    attrs, parentNode: parent, replacedWith: null,
    getAttribute: (key) => (key in attrs ? attrs[key] : null),
    hasAttribute: (key) => key in attrs,
    dataset: Object.fromEntries(Object.entries(attrs)
      .filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase()), value])),
    matches(selector) { return selector === '.message-img-thumb' && this.attrs.class === 'message-img-thumb'; },
    closest(selector) { for (let node = this; node; node = node.parentNode) if (node.matches(selector)) return node; return null; },
    replaceWith(node) { this.replacedWith = node; },
  };
}

test('clicking an image opens its zoom view and a load failure replaces it with a placeholder', async () => {
  const appended = [];
  const listeners = [];
  const document = makeDocument();
  document.createElement = (tag) => ({
    tag, style: {}, dataset: {}, children: [], classList: { add() {} },
    appendChild(node) { this.children.push(node); },
    remove() { this.removed = true; },
    addEventListener() {},
  });
  document.body.appendChild = (node) => appended.push(node);
  document.addEventListener = (type, _handler, capture) => listeners.push({ type, capture });
  await withP2EsmCase({
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
    },
    globals: {
      document,
      marked: { Renderer: class { constructor() {} }, setOptions() {}, parse: (value) => String(value ?? '') },
      createPollCoordinatorHost: () => ({
        run: () => Promise.resolve(),
        fastInterval: () => 2000,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (id) => clearTimeout(id),
      }),
    },
  }, async (c) => {
    const renderer = await c.load(CHAT_RENDERER);
    // 地址落在图片库之外的附件（修复前 photo_preview 的临时目录路径）：界面取不到
    const html = renderer.renderUserImages([{ path: '/tmp/cw-preview-x/preview.png', mediaType: 'image/png', source: 'PhotoCraft' }]);
    const thumb = elementFromTag(html.match(/<div class="message-img-thumb"[^>]*>/)[0], null);
    const img = elementFromTag(html.match(/<img [^>]*>/)[0], thumb);
    const actions = c.window.ClawFW.actions;

    // error 不冒泡：必须以 capture 委托，document 冒泡阶段收不到
    assert.ok(listeners.some((entry) => entry.type === 'error' && entry.capture === true), JSON.stringify(listeners));

    actions.dispatch({ type: 'click', target: img, preventDefault() {} });
    assert.equal(appended.length, 1, '点击真实渲染的图片应创建放大层');
    assert.equal(appended[0].id, 'image-zoom-overlay');
    assert.equal(appended[0].children[0].src, img.getAttribute('data-zoom-src'), '放大层显示同一张图片');

    appended[0].remove();
    appended.length = 0;
    assert.equal(actions.dispatch({ type: 'error', target: img, preventDefault() {} }), true);
    const placeholder = thumb.replacedWith;
    assert.equal(placeholder?.className, 'message-img-unavailable', '失败的缩略图被占位取代');
    assert.ok(['图片不可用', 'Image unavailable'].includes(placeholder.textContent), placeholder.textContent);
    assert.match(placeholder.title, /PhotoCraft/, '占位保留附件来源与地址，供排查');
    assert.equal(appended.length, 0, '加载失败只换占位，不创建放大层');
  });
});
