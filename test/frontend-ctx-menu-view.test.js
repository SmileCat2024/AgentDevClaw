/**
 * Tests for public/src/modules/ctx-menu-view.js
 *
 * 覆盖菜单呈现面从 app-ui 迁出后的三条契约（前端 ESM 步骤 3 D 组）：
 *   1. 动作目标是模块内单一状态：show 写入、close 清空、未打开时为 null，
 *      且不再有 window._ctxTarget 副本；
 *   2. 几何：先量尺寸再按视口钳制到 margin 内，右侧空间不足时挂 flip-submenu；
 *   3. 关闭清理：去掉 open / flip-submenu 两个类并清空条目内容。
 *
 * 装载路线：真实 import（模块只依赖 dom-refs），DOM 用带真实 classList / style /
 * getBoundingClientRect 的 #ctx-menu 桩；元素引用由 dom-refs 在求值期查询得到。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const CTX_MENU_VIEW = 'public/src/modules/ctx-menu-view.js';
const DOM_REFS = 'public/src/modules/dom-refs.js';

function makeClassList() {
  const classes = new Set();
  return {
    classes,
    add: (name) => classes.add(name),
    remove: (name) => classes.delete(name),
    toggle: (name) => { classes.has(name) ? classes.delete(name) : classes.add(name); },
    contains: (name) => classes.has(name),
  };
}

/** #ctx-menu 桩：几何宽度随条目内容模拟（rect 宽度用于钳制计算）。 */
function makeMenuElement({ width = 200, height = 120 } = {}) {
  const el = {
    id: 'ctx-menu',
    innerHTML: '',
    style: {},
    classList: makeClassList(),
    getBoundingClientRect() {
      const left = parseFloat(el.style.left) || 0;
      const top = parseFloat(el.style.top) || 0;
      return { left, top, width, height, right: left + width, bottom: top + height };
    },
  };
  return el;
}

/**
 * 建一个用例：document 只解析 #ctx-menu（其余 id 交给 dom-refs 的空引用路径），
 * 返回真实模块命名空间与元素桩。
 */
async function withMenuView({ width, height, innerWidth = 1280, innerHeight = 720 } = {}, fn) {
  const menu = makeMenuElement({ width, height });
  const document = {
    getElementById: (id) => (id === 'ctx-menu' ? menu : null),
    createElement: () => {
      const el = { textContent: '', innerHTML: '' };
      return {
        set textContent(value) { el.textContent = String(value); el.innerHTML = String(value); },
        get textContent() { return el.textContent; },
        get innerHTML() { return el.innerHTML; },
      };
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    body: {},
    documentElement: {},
    readyState: 'complete',
  };
  return withP2EsmCase({ globals: { document } }, async (c) => {
    const view = await c.load(CTX_MENU_VIEW);
    const domRefs = (await c.load(DOM_REFS)).domRefs;
    c.window.innerWidth = innerWidth;
    c.window.innerHeight = innerHeight;
    return fn({ view, domRefs, menu });
  });
}

const ITEMS = [
  { label: '重命名', action: 'rename', submenu: [{ label: 'AI 生成标题', action: 'generate-title' }] },
  { type: 'separator' },
  { label: '删除对话', action: 'delete-session', danger: true },
];

describe('ctx-menu-view: 动作目标', () => {
  it('show 写入目标、close 清空、未打开时为 null', async () => {
    await withMenuView({}, ({ view }) => {
      assert.equal(view.getCtxMenuTarget(), null, '初始无目标');
      const target = { role: 'session', ns: 'ph', id: 's1', variant: 'default', sessionId: 's1' };
      view.showCtxMenu(10, 20, ITEMS, target);
      assert.deepEqual(view.getCtxMenuTarget(), target, '目标即最近一次 show 的入参');
      view.closeCtxMenu();
      assert.equal(view.getCtxMenuTarget(), null, '关闭后目标清空');
    });
  });

  it('不再发布 window._ctxTarget 副本（目标只有模块内一份）', async () => {
    await withMenuView({}, ({ view }) => {
      view.showCtxMenu(10, 20, ITEMS, { role: 'session', ns: 'ph', id: 's1' });
      assert.equal(Object.prototype.hasOwnProperty.call(view, '_ctxTarget'), false);
      assert.equal('_ctxTarget' in window, false, 'window 上不应出现目标副本');
      assert.deepEqual(view.getCtxMenuTarget(), { role: 'session', ns: 'ph', id: 's1' });
      view.closeCtxMenu();
    });
  });
});

describe('ctx-menu-view: 几何', () => {
  it('先量尺寸再钳制到 margin=8 之内（越界坐标被推回）', async () => {
    await withMenuView({ width: 200, height: 120, innerWidth: 1000, innerHeight: 600 },
      ({ view, menu }) => {
        view.showCtxMenu(2000, 1500, ITEMS, { role: 'session' });
        assert.equal(menu.style.left, '792px', '左边界 = innerWidth - 宽 - margin');
        assert.equal(menu.style.top, '472px', '上边界 = innerHeight - 高 - margin');
        assert.equal(menu.classList.contains('open'), true);
        view.closeCtxMenu();
      });
  });

  it('坐标小于 margin 时贴住 margin（负坐标不外溢）', async () => {
    await withMenuView({ width: 200, height: 120 }, ({ view, menu }) => {
      view.showCtxMenu(-40, -10, ITEMS, { role: 'session' });
      assert.equal(menu.style.left, '8px');
      assert.equal(menu.style.top, '8px');
      view.closeCtxMenu();
    });
  });

  it('右侧空间不足以放下子菜单时挂 flip-submenu，足够时摘掉', async () => {
    // 钳制后 left = 1000（未触上限 1072），right = 1200；1200 + 160 > 1280 - 8 → 反向
    await withMenuView({ width: 200, height: 120, innerWidth: 1280 }, ({ view, menu }) => {
      view.showCtxMenu(1000, 10, ITEMS, { role: 'session' });
      assert.equal(menu.classList.contains('flip-submenu'), true);

      // 同一模块第二次 show 且空间充足：位置与 flip 都得按新入参重算
      view.showCtxMenu(10, 10, ITEMS, { role: 'session' });
      assert.equal(menu.classList.contains('flip-submenu'), false, '空间充足时摘掉反向类');
      assert.equal(menu.style.left, '10px');
      view.closeCtxMenu();
    });
  });
});

describe('ctx-menu-view: 关闭清理', () => {
  it('close 去掉 open / flip-submenu 并清空条目内容', async () => {
    await withMenuView({ width: 200, height: 120, innerWidth: 1280 }, ({ view, menu }) => {
      view.showCtxMenu(1000, 10, ITEMS, { role: 'session' });
      assert.equal(menu.classList.contains('open'), true);
      assert.equal(menu.classList.contains('flip-submenu'), true);
      assert.ok(menu.innerHTML.length > 0, '打开时渲染出条目');

      view.closeCtxMenu();
      assert.equal(menu.classList.contains('open'), false);
      assert.equal(menu.classList.contains('flip-submenu'), false);
      assert.equal(menu.innerHTML, '', '条目内容清空');
    });
  });

  it('重复 close 是幂等的（不抛错、状态仍是关闭）', async () => {
    await withMenuView({}, ({ view, menu }) => {
      view.closeCtxMenu();
      view.closeCtxMenu();
      assert.equal(menu.classList.contains('open'), false);
      assert.equal(view.getCtxMenuTarget(), null);
    });
  });
});

describe('ctx-menu-view: 条目渲染', () => {
  it('分隔条 / 子菜单 / danger 标记按声明渲染', async () => {
    await withMenuView({}, ({ view, menu }) => {
      view.showCtxMenu(10, 20, ITEMS, { role: 'session' });
      assert.match(menu.innerHTML, /<div class="ctx-menu-sep"><\/div>/);
      assert.match(menu.innerHTML, /class="ctx-menu-item has-submenu" data-ctx-action="rename"/);
      assert.match(menu.innerHTML, /aria-haspopup="true"/);
      assert.match(menu.innerHTML, /class="ctx-menu-item danger" type="button" data-ctx-action="delete-session"/);
      view.closeCtxMenu();
    });
  });
});
