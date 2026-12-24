/**
 * Tests for syncProjectBarPinned — public/src/modules/chat-scroll.js
 *
 * 悬浮导航条（.ph-project-bar）的 pinned 是派生 DOM 态：工作空间表面每次
 * innerHTML 重建后新节点不带 class，恢复同一 scrollTop 又不派发 scroll 事件，
 * 所以只靠 scroll 监听必然卡在最小尺寸（工单：ph-home-refresh）。修复后 pinned
 * 由单一幂等同步函数按几何计算，scroll、表面挂载后恢复（app-ui 调用）、
 * ResizeObserver（容器/内容尺寸变化）都只是它的输入。
 *
 * 覆盖工单 P0 验收点 1–3：
 *   1. 表面重建、不派发 scroll 事件、scrollTop 不变 → class 正确（直接调同步）；
 *   2. 手动滚动到吸顶 / 离开吸顶 → class 正确（scroll 监听）；
 *   3. 容器或内容尺寸变化、无 scroll 事件 → class 重算正确（ResizeObserver）。
 * 另覆盖：padding-top 不再永久缓存（几何过期即错）、入场动画祖先 translate
 * 不污染几何、非工作空间表面廉价空操作与条缺失安全，以及 app-ui 挂载后恢复
 * 入口的接线（源码断言，契约见 restoreWorkspaceSurfaceAfterMount 头注）。
 *
 * 装载路线：chat-scroll 是 ESM → withP2EsmCase 真实 import；几何全部用可配置
 * 桩表达（rect / paddingTop / transform），ResizeObserver 用受控 fake 手动触发。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const CHAT_SCROLL = 'public/src/modules/chat-scroll.js';

/** 条目转义用的最小元素：textContent → innerHTML（生产里就是浏览器解析）。 */
function makeEscapeElement() {
  let text = '';
  return {
    set textContent(value) {
      text = String(value);
      this.innerHTML = text
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    },
    get textContent() { return text; },
    innerHTML: '',
  };
}


// 几何基准：容器顶 0、padding 16 → sticky 边缘 16，判定容差 1（吸顶判定
// barTop <= containerTop + padTop + 1）。吸顶位 rect.top = 16；吸顶下方 30。
const CONTAINER_TOP = 0;
const PAD_TOP = 16;
const EDGE_TOP = CONTAINER_TOP + PAD_TOP; // 16

/** 真实 classList 语义的最小桩（toggle/contains 需要真实状态）。 */
function makeClassList() {
  const set = new Set();
  return {
    add: (name) => set.add(name),
    remove: (name) => set.delete(name),
    toggle: (name, force) => {
      const next = force === undefined ? !set.has(name) : Boolean(force);
      if (next) set.add(name); else set.delete(name);
      return next;
    },
    contains: (name) => set.has(name),
  };
}

function makeBar(top) {
  const reads = { offsetHeight: 0, reflowAtTransitionNone: null };
  return {
    dataset: {},
    parentElement: null,
    getBoundingClientRect: () => ({ top }),
    classList: makeClassList(),
    style: {},
    // 定型窗口内的 class 应用会强制一次排版（工单 002 R1）：getter 记录
    // 该次排版发生时过渡是否已被关掉。
    get offsetHeight() {
      reads.offsetHeight += 1;
      reads.reflowAtTransitionNone = (this.style.transition === 'none');
      return 10;
    },
    __reads: reads,
  };
}

function makeSurface(container) {
  const surface = { dataset: { surfaceRoot: 'true' }, parentElement: container };
  return surface;
}

/**
 * 建一个 syncProjectBarPinned 用例环境并真实 import 模块。
 *
 * 初始挂载：surface（.workspace-surface 桩）内含一条 barTop 位置的条。
 * opts.paddingTop：容器 padding-top（判定边缘 = containerTop + padTop）。
 * opts.surfaceTransform：表面根元素的 computed transform（入场动画 fadeUp）。
 * opts.workspace：是否停在渲染工作空间页的单元上（经真实状态驱动，不是函数替身）。
 */
async function withPinnedBar(opts = {}, fn) {
  let barTop = opts.barTop ?? EDGE_TOP;
  let surfaceTransform = opts.surfaceTransform ?? 'none';
  let paddingTop = opts.paddingTop ?? PAD_TOP;
  let currentBar = null;
  let currentSurface = null;

  const container = {
    listeners: new Map(),
    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) || new Map();
      listeners.set(listener, true);
      this.listeners.set(type, listeners);
    },
    removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); },
    scrollTop: 0,
    clientHeight: 600,
    scrollHeight: 2000,
    getBoundingClientRect: () => ({ top: CONTAINER_TOP }),
    querySelector(selector) {
      if (selector === '.ph-project-bar') return currentBar;
      if (selector === '.workspace-surface') return currentSurface;
      return null;
    },
  };

  function mount() {
    currentSurface = makeSurface(container);
    currentBar = makeBar(barTop);
    currentBar.parentElement = currentSurface;
    currentSurface.parentElement = container;
  }
  mount();

  const resizeObservers = [];
  class FakeResizeObserver {
    constructor(cb) { this.cb = cb; resizeObservers.push(this); }
    observe(el) { (this.observed ||= []).push(el); }
    unobserve(el) { (this.unobserved ||= []).push(el); }
    disconnect() {}
  }

  // #ctx-menu：chat-scroll 的 wheel 关闭走真实 ctx-menu-view（dom-refs 求值期
  // 查询该元素）。给真实 classList / style / innerHTML 语义，关闭才可观察。
  const ctxMenu = {
    id: 'ctx-menu',
    innerHTML: '',
    style: {},
    classList: {
      _set: new Set(),
      add(name) { this._set.add(name); },
      remove(name) { this._set.delete(name); },
      toggle(name) { this._set.has(name) ? this._set.delete(name) : this._set.add(name); },
      contains(name) { return this._set.has(name); },
    },
    getBoundingClientRect() { return { width: 200, height: 120, right: 200, bottom: 120 }; },
  };
  const document = {
    createElement: () => makeEscapeElement(),
    getElementById(id) {
      if (id === 'ctx-menu') return ctxMenu;
      if (id === 'chat-container') return container;
      if (id === 'follow-latest-btn') return { addEventListener() {} };
      return null;
    },
    body: {},
    documentElement: {},
    addEventListener() {},
  };

  return withP2EsmCase({
    globals: {
      document,
      ResizeObserver: FakeResizeObserver,
      navigator: { userAgent: '' },
      getComputedStyle: (el) => {
        if (el === container) return { paddingTop: `${paddingTop}px`, transform: 'none' };
        if (el?.dataset?.surfaceRoot) return { paddingTop: '0px', transform: surfaceTransform };
        return { paddingTop: '0px', transform: 'none' };
      },
      createP2BootstrapChatSurfaceHost: () => ({
        followLatestEnabled: true,
        suppressFollowScrollEvent: false,
        showChatProcess: false,
      }),
      // 同容器上并存两条 scroll 监听：跟随判定链按最小语义打桩（本文件只驱动
      // pinned 链），详见 frontend-chat-helpers.test.js 的同款注入。
      isNearBottom: () => false,
      hasRecentManualScrollIntent: () => false,
      setFollowLatest: () => {},
      registerManualScrollIntent: () => {},
    },
  }, async (c) => {
    const controls = {
      /** 调整条几何（滚动/内容变化在真实浏览器里的效果）。 */
      setBarTop(value) {
        barTop = value;
        currentBar.getBoundingClientRect = () => ({ top: value });
      },
      setPaddingTop(value) { paddingTop = value; },
      setSurfaceTransform(value) { surfaceTransform = value; },
      /** 模拟表面换代：新表面节点 + 新条节点（都不带 class，无事件）。 */
      remountSurface() {
        mount();
        return currentBar;
      },
      /** 触发 ResizeObserver 回调（尺寸变化、无 scroll 事件）。 */
      fireResize() { for (const ro of resizeObservers) ro.cb(); },
      /** 派发容器 scroll 事件。 */
      dispatchScroll() { for (const listener of [...container.listeners.get('scroll').keys()]) listener(); },
      currentBar: () => currentBar,
      observedTargets: () => resizeObservers.flatMap((ro) => ro.observed || []),
      unobservedTargets: () => resizeObservers.flatMap((ro) => ro.unobserved || []),
    };
    const module = await c.load(CHAT_SCROLL);
    // syncProjectBarPinned 的表面判定已具名 import（workspace-surface-mode），
    // 用真实状态摆形状：opts.workspace 为真时让当前单元停在被动工作空间页。
    // 状态必须在整图装载之后写：装载期接入的状态域访问器会按沙箱现值回写 owner。
    const store = await c.load('public/src/modules/agent-store-state.js');
    const entry = await c.load('public/src/modules/render-entry-state.js');
    if (opts.workspace ?? true) {
      store.setAllAgents([{
        id: 'tabbed-host', source: 'prebuilt',
        ui: { entry: 'home', tabs: [{ id: 'home' }, { id: 'chat' }] },
        workspace_sessions: { sessions: [] },
      }]);
      store.setFocusedAgentId('tabbed-host');
      entry.setCurrentWorkspaceTab('home');
    } else {
      // 没有可解析的单元记录 ⇒ 聊天表面（工作空间页不渲染）。
      store.setAllAgents([]);
      store.setFocusedAgentId('');
    }
    return fn({ c, module, container, ...controls });
  });
}

describe('syncProjectBarPinned: pinned derived state after surface mount (P0 acceptance 1)', () => {
  it('bar at the sticky edge gets is-pinned with no scroll event and unchanged scrollTop', async () => {
    // 重建后新节点不带 class；挂在吸顶位的条（scrollTop 恢复值未变、无 scroll
    // 事件）经一次同步即正确——修复前这是「卡在最小尺寸」的主场景。
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, currentBar }) => {
      assert.equal(currentBar().classList.contains('is-pinned'), false);
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
    });
  });

  it('bar below the sticky edge stays unpinned and the sync is idempotent', async () => {
    await withPinnedBar({ barTop: EDGE_TOP + 14 }, ({ module, currentBar }) => {
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), false);
      // 幂等：重复同步不改变结果、不报错。
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), false);
    });
  });

  it('a pinned bar scrolled back below the edge loses the class on the next sync', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, currentBar, setBarTop }) => {
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
      setBarTop(EDGE_TOP + 20);
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), false);
    });
  });

  it('after a surface rebuild the freshly mounted bar gets the correct class with zero events', async () => {
    // 换代场景端到端：旧条已吸顶 → 表面重建（新条、无 class）→ 挂载后同步一次
    // → 新条立即正确。全程无 scroll 事件（scrollTop 恢复值不变）。
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, currentBar, remountSurface }) => {
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
      const freshBar = remountSurface();
      assert.equal(freshBar.classList.contains('is-pinned'), false);
      module.syncProjectBarPinned();
      assert.equal(freshBar.classList.contains('is-pinned'), true);
    });
  });
});

describe('syncProjectBarPinned: scroll listener (P0 acceptance 2)', () => {
  it('scrolling to the sticky edge pins the bar via the scroll listener alone', async () => {
    await withPinnedBar({ barTop: EDGE_TOP + 100 }, ({ container, currentBar, setBarTop, dispatchScroll }) => {
      dispatchScroll(container);
      assert.equal(currentBar().classList.contains('is-pinned'), false);
      // 手动滚动：条到达吸顶位（真实浏览器里随 scrollTop 变化）。
      setBarTop(EDGE_TOP);
      dispatchScroll();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
    });
  });

  it('scrolling away from the edge unpins via the scroll listener', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ currentBar, setBarTop, dispatchScroll }) => {
      dispatchScroll();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
      setBarTop(EDGE_TOP + 6);
      dispatchScroll();
      assert.equal(currentBar().classList.contains('is-pinned'), false);
    });
  });
});

describe('syncProjectBarPinned: ResizeObserver inputs (P0 acceptance 3)', () => {
  it('container resize recomputes the class with no scroll event', async () => {
    // 容器 padding 变化（右栏开关/断点切换改变几何）→ 观察器回调重算。
    await withPinnedBar({ barTop: EDGE_TOP + 30, paddingTop: PAD_TOP }, ({ module, currentBar, fireResize, setPaddingTop }) => {
      module.syncProjectBarPinned(); // 30 > 16+1 → 未吸顶；同时挂上观察器
      assert.equal(currentBar().classList.contains('is-pinned'), false);
      setPaddingTop(48); // 边缘变为 48：条已在吸顶位
      fireResize();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
    });
  });

  it('content resize above the bar recomputes without any scroll event', async () => {
    // 横幅高度变化（内容增减/图片加载）把条从吸顶位推下去 → 观察器重算解除。
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, currentBar, fireResize, setBarTop }) => {
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
      setBarTop(EDGE_TOP + 24);
      fireResize();
      assert.equal(currentBar().classList.contains('is-pinned'), false);
    });
  });

  it('observes container and surface, and re-observes the new surface after a rebuild', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, remountSurface, observedTargets, unobservedTargets }) => {
      module.syncProjectBarPinned();
      const targets = observedTargets();
      assert.equal(targets.length, 2, 'scroll container + surface root observed');
      const surface1 = targets[1];
      const freshBar = remountSurface(); // 新表面节点换代
      module.syncProjectBarPinned();
      assert.equal(freshBar.classList.contains('is-pinned'), true);
      assert.deepEqual(unobservedTargets(), [surface1], 'old surface node released');
      const latest = observedTargets();
      assert.equal(latest[latest.length - 1].dataset.surfaceRoot, 'true', 'new surface observed');
      // 滚动容器只被观察一次（观察器单例，不随换代重建）。
      assert.equal(targets[0] === latest[0], true);
    });
  });
});

describe('syncProjectBarPinned: geometry freshness', () => {
  it('padding-top is read per sync, not cached across surface generations', async () => {
    // 回归：旧实现把 padding-top 只算一次并永久缓存，表面换代/断点切换后
    // 用旧边缘判定（30 > 16+1 恒判未吸顶）。换代后必须按新边缘 48 判吸顶。
    await withPinnedBar({ barTop: EDGE_TOP + 30, paddingTop: PAD_TOP }, ({ module, setPaddingTop, remountSurface }) => {
      module.syncProjectBarPinned();
      setPaddingTop(48);
      const freshBar = remountSurface();
      module.syncProjectBarPinned();
      assert.equal(freshBar.classList.contains('is-pinned'), true,
        'stale padding cache would keep this unpinned');
    });
  });

  it('ancestor transform from the entrance animation does not skew the geometry', async () => {
    // fadeUp 入场动画 translateY(10px) 期间条 rect 偏移 +10px：sticky 与否是
    // 布局事实，必须扣除祖先呈现层位移再比较（不扣除会把吸顶判成未吸顶，
    // 动画结束后无事件再纠正 → 卡最小尺寸的第二个成因）。
    await withPinnedBar({ barTop: EDGE_TOP + 10, surfaceTransform: 'matrix(1, 0, 0, 1, 0, 10)' },
      ({ module, currentBar }) => {
        module.syncProjectBarPinned();
        assert.equal(currentBar().classList.contains('is-pinned'), true, 'translateY(10px) compensated');
      });
  });

  it('a matrix with no translate component contributes zero offset', async () => {
    await withPinnedBar({ barTop: EDGE_TOP + 30, surfaceTransform: 'matrix(1, 0, 0, 1, 0, 0)' },
      ({ module, currentBar }) => {
        module.syncProjectBarPinned();
        assert.equal(currentBar().classList.contains('is-pinned'), false);
      });
  });
});

describe('syncProjectBarPinned: cheap no-op off surface', () => {
  it('is a no-op off the workspace surface (chat view, sub pages)', async () => {
    await withPinnedBar({ barTop: EDGE_TOP, workspace: false }, ({ module, currentBar }) => {
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), false);
    });
  });

  it('does not throw when the bar is absent (non-PH workspaces, topic detail sub page)', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, container }) => {
      container.querySelector = () => null;
      assert.doesNotThrow(() => module.syncProjectBarPinned());
    });
  });
});

describe('app-ui wiring: workspace surface post-mount restore drives the sync', () => {
  const uiSource = fs.readFileSync(new URL('../public/src/app-ui.js', import.meta.url), 'utf8');

  it('restoreWorkspaceSurfaceAfterMount syncs pinned before restoring visibility and after every scrollTop write', () => {
    const start = uiSource.indexOf('function restoreWorkspaceSurfaceAfterMount(');
    assert.notEqual(start, -1, 'post-mount restore entry exists');
    const body = uiSource.slice(start, uiSource.indexOf('\n}', start));
    // R1 挂载即定型（工单 002）：恢复入口开启定型窗口，且在首个 rAF 之前
    // 就有一次同步的 scrollTop 写 + pinned 同步——条 class 第一次应用就落在
    // 定型形态（首帧正确、不播放大过渡）。
    assert.ok(body.includes('beginProjectBarSettle()'), 'settle window opens at restore entry');
    const firstRaf = body.indexOf('requestAnimationFrame(');
    assert.notEqual(firstRaf, -1);
    const firstSyncWrite = body.indexOf('.scrollTop = savedWsScrollTop');
    assert.ok(firstSyncWrite > -1 && firstSyncWrite < firstRaf,
      'first scrollTop write + pinned sync happen synchronously before the rAF chain');
    const syncBeforeFirstRaf = body.indexOf('syncProjectBarPinned()', firstSyncWrite);
    assert.ok(syncBeforeFirstRaf > -1 && syncBeforeFirstRaf < firstRaf,
      'the synchronous write is followed by a pinned sync before the rAF chain');
    const visibilityRestore = body.indexOf("style.visibility = ''", firstRaf);
    const syncBeforeVisibility = body.indexOf('syncProjectBarPinned()', firstRaf);
    assert.notEqual(visibilityRestore, -1);
    assert.notEqual(syncBeforeVisibility, -1);
    assert.ok(syncBeforeVisibility < visibilityRestore,
      'pinned sync must run before visibility restore (first frame correct, no jump)');
    const writes = [...body.matchAll(/\.scrollTop = savedWsScrollTop/g)].length;
    assert.equal(writes, 3, 'synchronous first write plus both rAF writes covered');
    assert.equal([...body.matchAll(/syncProjectBarPinned\(\)/g)].length, 3,
      'each scrollTop write is followed by a pinned sync');
    assert.equal([...body.matchAll(/endProjectBarSettle\(\)/g)].length, 2,
      'settle window closes in the last rAF and on the synchronous error path');
    // 由写 HTML 的那一处调用一次（唯一挂载后恢复入口）：调用点恰一次，且紧跟
    // innerHTML 写入之后的渲染簿记（含投影记录采纳）。
    const callSites = [...uiSource.matchAll(/(?<!function )restoreWorkspaceSurfaceAfterMount\(agent,/g)];
    assert.equal(callSites.length, 1, 'exactly one call site');
    const bookkeeping = uiSource.indexOf('setLastRenderedWorkspaceScrollKey(workspaceScrollKey);');
    assert.ok(bookkeeping > -1 && bookkeeping < callSites[0].index,
      'called right after the render bookkeeping that follows the innerHTML write');
    const adopt = uiSource.indexOf('adoptPhHomeRenderRecord();');
    assert.ok(adopt > bookkeeping && adopt < callSites[0].index,
      'projection record is adopted between the cache bookkeeping and the restore call');
  });
});

describe('settle window: bar settles at mount without playing the expand transition (工单 002 R1)', () => {
  it('class application inside the settle window suppresses the transition and forces a reflow first', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, remountSurface, currentBar }) => {
      const freshBar = remountSurface(); // 表面换代：新条不带 class
      module.beginProjectBarSettle();
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), true, 'class lands within the window');
      const reads = freshBar.__reads;
      assert.equal(reads.offsetHeight, 1, 'exactly one forced reflow');
      assert.equal(reads.reflowAtTransitionNone, true, 'reflow happens with the transition disabled');
      assert.equal(freshBar.style.transition, '', 'transition setting restored afterwards');
      module.endProjectBarSettle();
    });
  });

  it('syncs outside the settle window take the regular path (no style writes, no forced reflow)', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, currentBar }) => {
      module.syncProjectBarPinned();
      const bar = currentBar();
      assert.equal(bar.classList.contains('is-pinned'), true);
      assert.equal(bar.style.transition, undefined, 'regular path never touches the transition');
      assert.equal(bar.__reads.offsetHeight, 0, 'regular path never forces a reflow');
    });
  });

  it('first sync settles the fresh node, later real toggles play the regular path', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, remountSurface, setBarTop, currentBar }) => {
      const freshBar = remountSurface();
      module.beginProjectBarSettle();
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
      module.endProjectBarSettle();

      // 窗口关闭后的真实状态变化（滚动离开吸顶位）：常规路径，无样式改动。
      setBarTop(EDGE_TOP + 20);
      module.syncProjectBarPinned();
      assert.equal(currentBar().classList.contains('is-pinned'), false, 'real unpin still works');
      assert.equal(freshBar.style.transition, '', 'transition setting stays restored (untouched)');
      assert.equal(freshBar.__reads.offsetHeight, 1, 'no extra reflow outside the window');
    });
  });

  it('settle depth counts: begin twice needs two ends, extra ends clamp at zero', async () => {
    await withPinnedBar({ barTop: EDGE_TOP }, ({ module, remountSurface, currentBar }) => {
      const freshBar = remountSurface();
      module.beginProjectBarSettle();
      module.beginProjectBarSettle();
      module.syncProjectBarPinned();
      assert.equal(freshBar.__reads.reflowAtTransitionNone, true, 'still settling at depth 2');
      module.endProjectBarSettle();
      // 深度 1：仍在窗口内（下一次 class 变化仍被抑制）。
      freshBar.classList.remove('is-pinned');
      module.syncProjectBarPinned();
      assert.equal(freshBar.__reads.offsetHeight, 2);
      module.endProjectBarSettle();
      // 窗口已关：常规路径。
      freshBar.classList.remove('is-pinned');
      module.syncProjectBarPinned();
      assert.equal(freshBar.style.transition, '', 'transition setting stays restored');
      assert.equal(freshBar.__reads.offsetHeight, 2);
      // 多余的 end 钳制在 0，不抛错、不产生负深度。
      module.endProjectBarSettle();
      module.endProjectBarSettle();
      assert.equal(currentBar().classList.contains('is-pinned'), true);
    });
  });
});
