/**
 * runtime-mode-menu（「新建对话」运行模式右键菜单）行为测试。
 *
 * 装载路线：esm-module-loader 的真实 import + 自定义 document/window 桩
 * （模块无导出面，行为只能经 document 级委托监听驱动）。依赖链
 * markdown-utils / i18n-environment-state 的全局需求（renderer /
 * marked / KernelState）按 p2-w1-1-batch1 的同配方装桩。
 *
 * 覆盖面：右键立即展开、悬停不再展开（触发方式已改）、收起路径（外部
 * 点击 / Esc / Tab / 失焦 / 别处右键 / 锚点失活）、菜单内右键不收起、
 * 选中注入 runtimeMode、键盘导航。模块内没有定时器，不需要时钟控制。
 * 每个用例装载全新模块实例（唯一 query 绕缓存）并清空监听表与 body
 * 子元素，旧实例闭包的 handler 不跨用例泄漏。
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs, loadModuleOnce } from './helpers/esm-module-loader.js';

const MENU_CLASS = 'ph-runtime-mode-menu';

/** document 级委托监听表：type → handlers（驱动点，也是清旧实例的复位面）。 */
const docHandlers = new Map();
/** window 级监听表（blur / resize）。 */
const winHandlers = new Map();
/** body.appendChild 捕获表：菜单元素的唯一落点。 */
const bodyChildren = [];

function track(map, type, fn) { (map.get(type) ?? map.set(type, []).get(type)).push(fn); }
function untrack(map, type, fn) {
  const arr = map.get(type) || [];
  const index = arr.indexOf(fn);
  if (index !== -1) arr.splice(index, 1);
}

function makeElement({ isEntry = false } = {}) {
  const el = {
    className: '',
    style: {},
    dataset: {},
    tabIndex: 0,
    disabled: false,
    isConnected: true,
    children: [],
    listeners: {},
    removed: false,
    parent: null,
    setAttribute() {},
    addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
    removeEventListener() {},
    appendChild(child) { child.parent = el; el.children.push(child); },
    getBoundingClientRect() {
      return { left: 200, top: 100, right: 320, bottom: 140, width: 120, height: 40 };
    },
    querySelectorAll() { return [...el.children]; },
    focus() { document.activeElement = el; },
    remove() { el.removed = true; },
    closest(selector) {
      let node = el;
      while (node) {
        if (selector === '[data-runtime-mode-entry]' && node.isEntry) return node;
        if (selector === '.' + MENU_CLASS && node.className === MENU_CLASS) return node;
        node = node.parent;
      }
      return null;
    },
  };
  if (isEntry) el.isEntry = true;
  return el;
}

/** 入口按钮（带运行模式菜单需要的 data-workspace-action 载荷）。 */
function makeEntryButton() {
  const button = makeElement({ isEntry: true });
  // 载荷形态对齐真实渲染（escapeHtml(JSON.stringify(action)) 的产物，
  // 路径分隔符已是合法 JSON 转义）；choose 会 JSON.parse 它。
  button.dataset.workspaceAction = '{"kind":"open-directory","path":"D:/proj"}';
  return button;
}

/** 装载一个全新模块实例，同时复位监听表 / body（隔离旧实例）。 */
async function loadFresh() {
  docHandlers.clear();
  winHandlers.clear();
  bodyChildren.length = 0;
  document.activeElement = null;
  return (await loadModuleOnce('public/src/modules/runtime-mode-menu.js', {
    installGlobals: false,
  })).module;
}

/** 以注册顺序触发 document 级监听。 */
function dispatch(type, event) {
  for (const fn of [...(docHandlers.get(type) || [])]) fn(event);
}
function dispatchWindow(type, event) {
  for (const fn of [...(winHandlers.get(type) || [])]) fn(event);
}

/** 带 preventDefault 记录的事件对象。 */
function makeEvent(target, { button = 0, key = '', relatedTarget = null } = {}) {
  return {
    target,
    button,
    key,
    relatedTarget,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
}

const rightClick = (target) => dispatch('contextmenu', makeEvent(target, { button: 2 }));
const hover = (target) => dispatch('pointerover', makeEvent(target));
const press = (target, button = 0) => dispatch('pointerdown', makeEvent(target, { button }));
/** 当前展开的菜单元素（body 最后一个未移除的子元素），未展开时为 undefined。 */
function currentMenu() {
  return bodyChildren.filter((el) => !el.removed).at(-1);
}
/** 右键入口并返回展开的菜单。 */
function openAt(button) {
  rightClick(button);
  const menu = currentMenu();
  assert.ok(menu, '右键入口后菜单应立即挂在 body 下');
  return menu;
}

let cleanupGlobals;

before(async () => {
  cleanupGlobals = installBrowserStubs({
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 0,
      escapeHtml: (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
      renderer: {},
      marked: { parse: () => '', setOptions() {}, use() {}, Renderer: class {} },
      ClawFW: { actions: { registerMany() {} } },
      ClawToast: { show() {} },
      addEventListener(type, fn) { track(winHandlers, type, fn); },
      removeEventListener(type, fn) { untrack(winHandlers, type, fn); },
    },
    document: {
      addEventListener(type, fn) { track(docHandlers, type, fn); },
      removeEventListener(type, fn) { untrack(docHandlers, type, fn); },
      createElement: () => makeElement(),
      body: {
        appendChild(el) { bodyChildren.push(el); },
        removeChild(el) {
          const index = bodyChildren.indexOf(el);
          if (index !== -1) bodyChildren.splice(index, 1);
        },
      },
      querySelectorAll() { return []; },
      activeElement: null,
    },
  });
  await loadModuleOnce('public/src/modules/kernel-state.js', { installGlobals: false });
  window.KernelState.defineKey('i18n-environment', 'currentLanguage', 'zh');
});

after(() => {
  cleanupGlobals();
});

// ── 触发方式 ──────────────────────────────────────────────────────

test('右键入口立即展开菜单：两个菜单项、接管浏览器默认菜单、焦点落在第一项', async () => {
  await loadFresh();
  const button = makeEntryButton();
  const event = makeEvent(button, { button: 2 });
  dispatch('contextmenu', event);
  assert.equal(event.defaultPrevented, true, '入口右键不得弹浏览器默认菜单');

  const menu = currentMenu();
  assert.ok(menu, '右键后菜单应立即挂在 body 下（无延时）');
  assert.equal(menu.className, MENU_CLASS);
  assert.equal(menu.children.length, 2, '普通 / 容器两个菜单项');
  assert.deepEqual(menu.children.map((item) => item.dataset.runtimeMode), ['standard', 'container']);
  assert.equal(document.activeElement, menu.children[0], '打开后焦点交给第一个菜单项');
});

test('悬停入口不再展开菜单（触发方式已改为右键）', async () => {
  await loadFresh();
  hover(makeEntryButton());
  hover(makeEntryButton().children[0]);
  assert.equal(currentMenu(), undefined, '悬停不得展开菜单');
});

test('入口右键的目标是按钮内的子元素：同样展开', async () => {
  await loadFresh();
  const button = makeEntryButton();
  const icon = makeElement();
  icon.parent = button;
  rightClick(icon);
  assert.ok(currentMenu(), 'closest 命中入口即可展开');
});

// ── 收起路径 ──────────────────────────────────────────────────────

test('菜单展开期间点击页面其他位置立即收起，点击菜单内部不收起', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());

  press(menu.children[0]); // 菜单项上按下：不收起
  assert.equal(menu.removed, false);

  press(makeElement()); // 菜单外任意位置按下：立即收起
  assert.equal(menu.removed, true);
  assert.equal(currentMenu(), undefined);
});

test('右键按下不先收起：交给松开时的 contextmenu 裁决（避免先关后开闪动）', async () => {
  await loadFresh();
  const button = makeEntryButton();
  const menu = openAt(button);
  press(button, 2);
  assert.equal(menu.removed, false, '右键按下阶段菜单应保持');
});

test('菜单内部右键：接管默认菜单，菜单保持不收起也不重开', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());
  const event = makeEvent(menu.children[1], { button: 2 });
  dispatch('contextmenu', event);
  assert.equal(event.defaultPrevented, true, '菜单内右键不得弹浏览器默认菜单');
  assert.equal(menu.removed, false, '菜单内右键不收起');
  assert.equal(currentMenu(), menu, '菜单内右键不重开新菜单');
});

test('别处右键：收起菜单，不拦截该处的默认菜单', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());
  const event = makeEvent(makeElement(), { button: 2 });
  dispatch('contextmenu', event);
  assert.equal(menu.removed, true, '别处右键 = 注意力转移，应收起');
  assert.equal(event.defaultPrevented, false, '别处的默认菜单不被拦截');
  assert.equal(currentMenu(), undefined);
});

test('菜单开着时在另一入口右键：关闭旧菜单、锚定新入口', async () => {
  await loadFresh();
  const first = openAt(makeEntryButton());
  const secondButton = makeEntryButton();
  secondButton.getBoundingClientRect = () => ({ left: 600, top: 300, right: 720, bottom: 340, width: 120, height: 40 });
  const second = openAt(secondButton);
  assert.equal(first.removed, true, '旧菜单应移除');
  assert.notEqual(second, first);
  assert.equal(currentMenu(), second);
});

test('Esc 收起菜单', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());
  const event = makeEvent(menu.children[0], { key: 'Escape' });
  dispatch('keydown', event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(menu.removed, true, 'Esc 应立即收起');
  assert.equal(currentMenu(), undefined);
});

test('Tab 离开菜单项序列时收起，不拦截焦点移动', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());
  const event = makeEvent(menu.children[0], { key: 'Tab' });
  dispatch('keydown', event);
  assert.equal(event.defaultPrevented, false, 'Tab 的焦点移动不被拦截');
  assert.equal(menu.removed, true, 'Tab 应收起菜单');
});

test('方向键在菜单项间循环导航', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());
  assert.equal(document.activeElement, menu.children[0]);
  dispatch('keydown', makeEvent(menu.children[0], { key: 'ArrowDown' }));
  assert.equal(document.activeElement, menu.children[1]);
  dispatch('keydown', makeEvent(menu.children[1], { key: 'ArrowDown' }));
  assert.equal(document.activeElement, menu.children[0], '末项向下回到首项');
  dispatch('keydown', makeEvent(menu.children[0], { key: 'ArrowUp' }));
  assert.equal(document.activeElement, menu.children[1], '首项向上回到末项');
  assert.equal(menu.removed, false);
});

test('窗口失焦收起菜单', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());
  dispatchWindow('blur', makeEvent(null));
  assert.equal(menu.removed, true);
});

test('入口被移除或处于禁用态时右键：接管默认菜单但不弹菜单', async () => {
  await loadFresh();
  const detached = makeEntryButton();
  detached.isConnected = false;
  const detachedEvent = makeEvent(detached, { button: 2 });
  dispatch('contextmenu', detachedEvent);
  assert.equal(detachedEvent.defaultPrevented, true);
  assert.equal(currentMenu(), undefined, 'detached 入口不得展开');

  const disabled = makeEntryButton();
  disabled.disabled = true;
  const disabledEvent = makeEvent(disabled, { button: 2 });
  dispatch('contextmenu', disabledEvent);
  assert.equal(disabledEvent.defaultPrevented, true);
  assert.equal(currentMenu(), undefined, '禁用入口不得展开');
});

// ── 选中 ──────────────────────────────────────────────────────────

test('选中菜单项：注入 runtimeMode 后走 runWorkspaceAction，菜单收起', async () => {
  await loadFresh();
  const button = makeEntryButton();
  const menu = openAt(button);

  const calls = [];
  window.runWorkspaceAction = (raw, anchor) => { calls.push({ raw, anchor }); };
  try {
    menu.children[1].listeners.click[0](); // 容器模式菜单项
    assert.equal(menu.removed, true, '选中后菜单应收起');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].anchor, button, '动作锚点是入口按钮');
    const action = JSON.parse(calls[0].raw);
    assert.equal(action.kind, 'open-directory', '原动作字段保留');
    assert.equal(action.runtimeMode, 'container', 'runtimeMode 已注入');
  } finally {
    delete window.runWorkspaceAction;
  }
});

test('菜单项键盘回车选择：与点击同一条路径', async () => {
  await loadFresh();
  const menu = openAt(makeEntryButton());
  const calls = [];
  window.runWorkspaceAction = (raw) => { calls.push(JSON.parse(raw)); };
  try {
    const event = makeEvent(menu.children[0], { key: 'Enter' });
    menu.children[0].listeners.keydown[0](event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].runtimeMode, 'standard');
    assert.equal(menu.removed, true);
  } finally {
    delete window.runWorkspaceAction;
  }
});

// ── 锚点失活防线 ───────────────────────────────────────────────────

test('菜单已展开后锚点被移除：任一 pointerover 直接收起', async () => {
  await loadFresh();
  const button = makeEntryButton();
  const menu = openAt(button);

  button.isConnected = false; // detached 元素收不到指针事件（常规收起路径失效）
  hover(makeElement()); // 鼠标移动到普通元素
  assert.equal(menu.removed, true, '锚点失活后鼠标一动菜单应收起');
});

test('菜单已展开后锚点被移除：滚动/resize 收起而不是按全零 rect 甩位', async () => {
  await loadFresh();
  const button = makeEntryButton();
  const menu = openAt(button);
  const leftBefore = menu.style.left;

  button.isConnected = false;
  dispatch('scroll', makeEvent(null));
  assert.equal(menu.removed, true, '锚点失活时滚动应收起菜单');
  assert.equal(menu.style.left, leftBefore, '收起前不得按 detached 锚点重定位');

  const resizeButton = makeEntryButton();
  const resizeMenu = openAt(resizeButton);
  resizeButton.isConnected = false;
  dispatchWindow('resize', makeEvent(null));
  assert.equal(resizeMenu.removed, true, '锚点失活时 resize 应收起菜单');
});

test('锚点仍在文档内时滚动：只重新定位，不收起', async () => {
  await loadFresh();
  const button = makeEntryButton();
  const menu = openAt(button);
  const leftBefore = menu.style.left;
  button.getBoundingClientRect = () => ({ left: 100, top: 20, right: 220, bottom: 60, width: 120, height: 40 });
  dispatch('scroll', makeEvent(null));
  assert.equal(menu.removed, false, '锚点存活时滚动不应收起');
  assert.notEqual(menu.style.left, leftBefore, '菜单跟随锚点重新定位');
});
