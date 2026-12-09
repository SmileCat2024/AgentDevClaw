/**
 * Tests for the two front-end memory-leak conclusions (public/src, Claw 管线 1420).
 *
 * A. generative-ui chart ResizeObserver leak:
 *    _renderChart creates one ResizeObserver per render. The panel
 *    (generative-ui-panel.js _populateMount) fully replaces the mount content on
 *    every spec revision change / tab switch / agent switch, so old chart
 *    elements become detached while their observers hold them (and the whole SVG
 *    subtree) strongly. Fix under test: the observer self-disconnects once its
 *    element is no longer connected to the document. _renderSparkline has no
 *    observer and must stay untouched.
 *
 * B. Per-context Map growth:
 *    _userCollapseStateByContext (app-core.js) and the reading-position store
 *    (modules/chat-viewport.js) are keyed by the conversation key — one entry per
 *    conversation ever visited. Two separate bounds keep them in check:
 *    the LRU eviction branch of saveCurrentRuntimeToCache drops the collapse
 *    state of the evicted context (except the active one), while the reading
 *    positions manage their own capacity (ADR-0064: the viewport module owns
 *    them; the view cache no longer carries viewport state).
 *
 * Load routes (ESM 迁移配方第三节):
 *   - Part A: generative-ui-renderer.js 已迁 ESM —— 真实 `import`（withP2EsmCase
 *     的 c.load，每 case 整图隔离），渲染入口用命名导出直接调用；
 *   - Part B: chat-viewport 已迁 ESM（P4 T2）——真实 `import`；app-core（视口状态
 *     owner 与 runtime 视图缓存宿主工厂）仍按真实加载序 `sandbox.loadSource`。
 *     阅读位置记录是模块私有，用公开的两个导航动作（提交 / 恢复）观测：恢复动作
 *     设定跟随模式并暴露待恢复锚点，因此「有记录」可判。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { installRuntimeViewCache } from './helpers/runtime-view-cache.js';
import { APP_CORE_DOMAIN, prepareEsmModules } from './p2-classic-hosts.js';

// ═══════════════════════════════════════════════════════════════
// Part A — generative-ui chart ResizeObserver
// ═══════════════════════════════════════════════════════════════

function makeClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle(name, force) {
      const enable = force === undefined ? !set.has(name) : Boolean(force);
      if (enable) set.add(name); else set.delete(name);
      return enable;
    },
    contains: (name) => set.has(name),
  };
}

// Minimal element stub covering the DOM surface _renderChart touches:
// appendChild / setAttribute / style / classList / dataset / textContent
// (setter clears children, like the real DOM) / isConnected (test-controlled).
function makeChartElement(tag) {
  const el = {
    tagName: tag,
    children: [],
    parentNode: null,
    isConnected: true,
    style: {},
    dataset: {},
    className: '',
    classList: makeClassList(),
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  Object.defineProperty(el, 'textContent', {
    get() { return this._text || ''; },
    set(value) { this._text = value == null ? '' : String(value); this.children = []; },
    configurable: true,
  });
  return el;
}

const roInstances = [];

class FakeResizeObserver {
  constructor(callback) {
    this.callback = callback;
    this.observed = new Set();
    this.disconnectCalls = 0;
    roInstances.push(this);
  }
  observe(target) { this.observed.add(target); }
  unobserve(target) { this.observed.delete(target); }
  disconnect() { this.disconnectCalls += 1; this.observed.clear(); }
  // Mimic the browser: no delivery after disconnect. Detached elements are
  // delivered with an empty contentRect (0x0), like display:none.
  deliver(target, width) {
    if (this.disconnectCalls > 0) return;
    this.callback.call(this, [{ target, contentRect: { width } }]);
  }
}

function createChartDocument() {
  return {
    createElement: (tag) => makeChartElement(tag),
    createElementNS: (_ns, tag) => makeChartElement(tag),
    createTextNode: (text) => ({ text: String(text) }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: { contains: () => true },
  };
}

/**
 * 渲染器已迁 ESM：真实 import 拿到命名导出 `renderGenUISpec`，渲染期读到的
 * `document` / `ResizeObserver` 由本 case 的沙箱与注入面提供（浏览器里它们是
 * window/globalThis 上的平台能力，每个 case 独立一份）。
 */
async function withChartCase(fn) {
  roInstances.length = 0;
  return withP2EsmCase({
    classic: (sandbox) => { sandbox.document = createChartDocument(); },
    globals: { ResizeObserver: FakeResizeObserver },
  }, async (c) => {
    const { renderGenUISpec } = await c.load('public/src/modules/generative-ui-renderer.js');
    return fn(renderGenUISpec);
  });
}

const CHART_SPEC = {
  root: 'chart1',
  elements: {
    chart1: {
      type: 'Chart',
      props: {
        chartType: 'line',
        labels: ['a', 'b', 'c'],
        series: [{ label: 'S', values: [1, 2, 3] }],
      },
    },
  },
};

function firstSvg(el) {
  return el.children.find((child) => child.tagName === 'svg') || null;
}

describe('generative-ui chart ResizeObserver lifecycle', () => {
  it('observes its own element; connected resizes still redraw; detach self-disconnects', async () => {
    await withChartCase((renderGenUISpec) => {
      const chartEl = renderGenUISpec(CHART_SPEC, {}, {});

      assert.equal(roInstances.length, 1, 'one observer per chart render');
      const observer = roInstances[0];
      assert.equal(observer.observed.size, 1);
      assert.strictEqual([...observer.observed][0], chartEl, 'observed target is the chart element');
      assert.equal(observer.disconnectCalls, 0);

      // While connected, a real-width delivery redraws (behavior unchanged).
      const svgBefore = firstSvg(chartEl);
      assert.ok(svgBefore, 'initial fallback draw produced an svg');
      observer.deliver(chartEl, 600);
      assert.notStrictEqual(firstSvg(chartEl), svgBefore, 'width delivery redraws the chart');
      assert.equal(observer.disconnectCalls, 0, 'connected charts must not disconnect');

      // Panel rebuild detaches the element; the next delivery must self-disconnect.
      chartEl.isConnected = false;
      observer.deliver(chartEl, 0);
      assert.equal(observer.disconnectCalls, 1, 'detached element releases its observer');
      assert.equal(observer.observed.size, 0);
    });
  });

  it('repeated panel rebuilds do not accumulate observed targets (leak regression)', async () => {
    await withChartCase((renderGenUISpec) => {
      let previous = null;
      for (let i = 0; i < 5; i++) {
        if (previous) {
          // generative-ui-panel _populateMount does `mount.innerHTML = ''` — the old
          // chart element leaves the document and the observer is delivered a 0x0
          // entry on the next rendering frame.
          previous.isConnected = false;
          const previousObserver = roInstances[i - 1];
          previousObserver.deliver(previous, 0);
          assert.equal(previousObserver.disconnectCalls, 1,
            `observer #${i - 1} must disconnect after its element was detached`);
        }
        previous = renderGenUISpec(CHART_SPEC, {}, {});
        previous.isConnected = true; // appended into the freshly rebuilt mount
        roInstances[i].deliver(previous, 400); // initial observe delivery
        assert.equal(roInstances[i].disconnectCalls, 0);
      }
      const liveObserved = roInstances.reduce((sum, obs) => sum + obs.observed.size, 0);
      assert.equal(liveObserved, 1, 'only the current chart stays observed');
    });
  });

  it('undefined isConnected (legacy stub harnesses) keeps the legacy redraw path', async () => {
    // Older stub harnesses (e.g. frontend-generative-ui-renderer.test.js) build
    // elements without an isConnected property. The self-disconnect must only
    // trigger on a definitive false, never on undefined.
    await withChartCase((renderGenUISpec) => {
      const chartEl = renderGenUISpec(CHART_SPEC, {}, {});
      const observer = roInstances[0];
      delete chartEl.isConnected;
      observer.deliver(chartEl, 640);
      assert.equal(observer.disconnectCalls, 0, 'undefined must not be treated as detached');
      const svg = firstSvg(chartEl);
      assert.ok(svg, 'chart redraws');
      assert.equal(svg.attrs.viewBox, '0 0 640 220', 'real-width redraw still happens');
    });
  });

  it('sparkline renders without any ResizeObserver (out of fix scope, stays untouched)', async () => {
    await withChartCase((renderGenUISpec) => {
      const spec = {
        root: 's1',
        elements: { s1: { type: 'Sparkline', props: { values: [1, 2, 3, 4] } } },
      };
      const el = renderGenUISpec(spec, {}, {});
      assert.ok(el, 'sparkline renders');
      assert.equal(roInstances.length, 0, 'sparkline path never creates observers');
    });
  });
});

// ═══════════════════════════════════════════════════════════════
// Part B — per-context Map eviction linkage
// ═══════════════════════════════════════════════════════════════

async function createEvictionSandbox(fn) {
  return withP2EsmCase({
    classic: (sandbox) => {
      // readCurrentSessionViewState lives in modules/session-view-state.js; only
      // its read shape is needed by saveCurrentRuntimeToCache.
      sandbox.readCurrentSessionViewState = () => ({
        messages: [],
        inputRequests: [],
        toolRenderConfigs: {},
        toolNames: {},
        hookInspector: null,
        overview: null,
        todoPlan: null,
        sessionMeta: null,
        connected: true,
      });
      // 分发器先于一切声明 data-action 的模块装载（markdown-utils 求值期注册动作）。
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      installRuntimeViewCache(sandbox);
    },
    // captureChatViewportAnchor requires an active chat surface and non-follow
    // mode to persist a (pixel) anchor per context key.
    globals: {
      isChatSurfaceActive: () => true,
      shouldRenderWorkspaceSurface: () => false,
    },
  }, async (c) => {
    const viewport = await c.load('public/src/modules/chat-viewport.js');
    // 会话身份绑定不再上桥：用例按生产调用形态使用 identity 的命名导出。
    const identity = await c.load('public/src/modules/identity.js');
    c.expose('setViewerSessionBinding', identity.setViewerSessionBinding);
    // 跟随开关是 app-core 的模块绑定：经它自家的 chatSurface 宿主面写（ESM 消费方同一入口）。
    c.window.createP2BootstrapChatSurfaceHost().followLatestEnabled = false;
    return fn({ c, viewport, run: (expr) => c.read(expr) });
  });
}

// 视图缓存容器：与 saveCurrentRuntimeToCache 同一个 Map（生产宿主按引用交出）。
function runtimeViewCache(ctx) {
  return ctx.run('createRuntimeViewCacheHost()').cache;
}

// 激活某上下文的折叠状态，并交回 app-core 为该上下文持有的三个 Set 之一
// （chatSurface 宿主面按引用交出当前激活的那份）。
function collapseSet(ctx, contextKey) {
  ctx.run(`activateUserCollapseStateForContext(${JSON.stringify(contextKey)})`);
  return ctx.run('createP2BootstrapChatSurfaceHost()')._userExpandedMsgs;
}

// Simulates one session visit: switch focus, activate collapse state,
// record a reading position, and save the runtime view into the LRU cache.
function activateContext(ctx, runtimeId) {
  ctx.run(`currentRuntimeAgentId = ${JSON.stringify(runtimeId)}`);
  const key = ctx.run(`getRuntimeContextKey(${JSON.stringify(runtimeId)})`);
  ctx.run(`activateUserCollapseStateForContext(${JSON.stringify(key)})`);
  recordReadingPosition(ctx, runtimeId, `sess-${runtimeId}`);
  ctx.run(`saveCurrentRuntimeToCache(${JSON.stringify(runtimeId)}, ${JSON.stringify(key)})`);
  return key;
}

// 上翻后离开：恢复动作设定代次，随后的提交把记录写进该对话的键。
function recordReadingPosition(ctx, runtimeId, sessionId) {
  ctx.run(`currentRuntimeAgentId = ${JSON.stringify(runtimeId)}`);
  ctx.viewport.openChatReadingPosition(sessionId);
  ctx.run('createP2BootstrapChatSurfaceHost().followLatestEnabled = false');
  ctx.viewport.commitChatReadingPosition();
}

// 有记录 = 恢复动作退出跟随并交出待恢复锚点；无记录 = 进入跟随。
function hasReadingPosition(ctx, runtimeId, sessionId) {
  ctx.run(`currentRuntimeAgentId = ${JSON.stringify(runtimeId)}`);
  ctx.viewport.openChatReadingPosition(sessionId);
  const pending = ctx.viewport.consumePendingChatViewportAnchor();
  return pending !== null;
}

describe('per-context map eviction linkage', () => {
  it('context key embeds sessionId (host form) and falls back to runtime form', async () => {
    await createEvictionSandbox((ctx) => {
    // No session binding / host record → runtime-id keyed context.
    assert.equal(ctx.run('getRuntimeContextKey("rt-1")'), 'runtime:rt-1');
    // With a host + viewer session binding the key is host|session — one entry
    // per session, which is what makes the maps grow with session creation.
    ctx.run('focusedAgentId = "hostA"');
    ctx.run('setViewerSessionBinding("rt-9", "sess-9")');
    assert.equal(ctx.run('getRuntimeContextKey("rt-9")'), 'host:hostA|session:sess-9');
    });
  });

  it('LRU eviction of a runtime view drops the evicted collapse state only', async () => {
    await createEvictionSandbox((ctx) => {
    const cache = runtimeViewCache(ctx);
    for (const rt of ['rt-1', 'rt-2', 'rt-3', 'rt-4']) activateContext(ctx, rt);
    assert.equal(cache.size, 4);
    const before = Object.fromEntries(
      ['rt-1', 'rt-2', 'rt-3', 'rt-4'].map((rt) => [rt, collapseSet(ctx, `runtime:${rt}`)]),
    );

    // 5th context evicts the least-recently-saved entry (runtime:rt-1).
    activateContext(ctx, 'rt-5');
    assert.equal(cache.size, 4);
    assert.equal(cache.has('runtime:rt-1'), false);
    // 折叠状态被丢弃 = 重新激活该上下文时拿到一份全新的 Set
    assert.notStrictEqual(collapseSet(ctx, 'runtime:rt-1'), before['rt-1'],
      'evicted context must drop its collapse state');
    for (const rt of ['rt-2', 'rt-3', 'rt-4']) {
      assert.strictEqual(collapseSet(ctx, `runtime:${rt}`), before[rt],
        `survivor ${rt} keeps its collapse state`);
    }
    });
  });

  it('reading positions keep their own bound instead of riding the view cache eviction', async () => {
    await createEvictionSandbox((ctx) => {
    for (const rt of ['rt-1', 'rt-2', 'rt-3', 'rt-4', 'rt-5']) activateContext(ctx, rt);
    // 视图缓存淘汰了 rt-1，但阅读位置自己管理容量：四条最新的仍在。
    assert.equal(runtimeViewCache(ctx).has('runtime:rt-1'), false,
      'the view cache evicted the oldest entry');
    assert.equal(hasReadingPosition(ctx, 'rt-1', 'sess-rt-1'), false,
      'the reading position store dropped its own oldest entry');
    for (const rt of ['rt-2', 'rt-3', 'rt-4', 'rt-5']) {
      assert.equal(hasReadingPosition(ctx, rt, `sess-${rt}`), true,
        `survivor ${rt} keeps its reading position`);
    }
    });
  });

  it('never deletes the collapse state of the currently active context', async () => {
    await createEvictionSandbox((ctx) => {
    for (const rt of ['rt-1', 'rt-2', 'rt-3', 'rt-4']) activateContext(ctx, rt);
    // Focus is back on the oldest cached context; saving another runtime evicts
    // runtime:rt-1 from the LRU cache, but it is the active context.
    ctx.run('currentRuntimeAgentId = "rt-1"');
    ctx.run('activateUserCollapseStateForContext("runtime:rt-1")');
    const activeSet = collapseSet(ctx, 'runtime:rt-1');
    ctx.run('saveCurrentRuntimeToCache("rt-5", "runtime:rt-5")');

    assert.equal(runtimeViewCache(ctx).has('runtime:rt-1'), false,
      'cache eviction still happens');
    assert.strictEqual(collapseSet(ctx, 'runtime:rt-1'), activeSet,
      'active context collapse state is preserved');
    });
  });
});
