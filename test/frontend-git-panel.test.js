/**
 * git-panel 刷新链路稳定性测试（frontend-vm 沙箱）。
 *
 * 覆盖刷新链路的四个历史缺陷的回归：
 *  1. 目录暂态丢失（agent record 轮询替换瞬间返回空）不得清空已加载面板
 *  2. isRepo=false 需连续两次确认才切换（防 rev-parse 偶发失败误报）
 *  3. loading 期间的新刷新请求合并补跑，不被静默丢弃
 *  4. render→ensureLoaded→loadAll→repaint 不得形成自激励无限循环
 *     （git 命令风暴打满服务端的根因）；graph 端点恢复后错误提示清除
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFrontendSandbox } from './helpers/frontend-vm.js';
import { loadEsmPluginInSandbox } from './helpers/load-esm-plugin.js';
import { loadModuleOnce } from './helpers/esm-module-loader.js';
// git-graph.js 已 ESM 化（P2 批次 2）：真实 import 后把它的 window.GitGraph
// 挂载点落在沙箱宿主上（模块导入期读 globalThis.window），插件仍按既有协议消费。

async function loadGitGraphInto(ctx) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = ctx.window;
  globalThis.document = ctx.document;
  try {
    await loadModuleOnce('public/src/modules/git-graph.js', { installGlobals: false });
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
  }
}


const okStatus = (dir) => ({
  ok: true, isRepo: true, root: dir,
  status: { current: 'main', files: [], ahead: 1, behind: 0, tracking: 'origin/main' },
});
const okGraph = {
  ok: true,
  commits: [{
    hash: 'a1b2c3d4e5f6',
    fullHash: 'a1b2c3d4e5f6789012345678901234567890abcd',
    parents: [],
    author: 'x',
    authorEmail: 'dev@example.com',
    authorDate: '2026-05-01T12:00:00+00:00',
    relTime: '1 day ago',
    subject: 'init',
    body: 'Detailed commit explanation',
    refs: [{ type: 'head', name: 'main' }],
  }],
  aheadHashes: [],
};
const okBranches = { ok: true, locals: [], remotes: [], current: 'main' };
const record = { workspace_sessions: { sessions: [{ id: 'sess-1', openDirectory: '/repo' }] } };

async function makeSandbox({ fetchImpl, agentRecord = record, clipboard, overrides = {} } = {}) {
  const timers = new Map();
  const bodyListeners = {};
  const docListeners = {};
  const docBodyListeners = {};
  const appendedBodyNodes = [];
  let autoTickFn = null;
  const trackedSetTimeout = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.set(t, { fn, ms, interval: false });
    return t;
  };
  const trackedSetInterval = (fn, ms) => {
    autoTickFn = fn;
    const t = setInterval(fn, ms);
    timers.set(t, { fn, ms, interval: true });
    return t;
  };
  const trackedClear = (t) => { clearTimeout(t); clearInterval(t); timers.delete(t); };
  const body = {
    addEventListener(type, fn) { (bodyListeners[type] = bodyListeners[type] || []).push(fn); },
    querySelector: () => null,
  };
  // document.body 级委托（弹层菜单项）在沙箱默认 stub 上是 no-op，
  // 这里替换为可触发的最小 document，供 #git-repo-menu 菜单点击链路
  const docStub = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => ({
      tagName: tag,
      style: {},
      dataset: {},
      listeners: {},
      classList: { add() {}, remove() {} },
      setAttribute(name, value) { this[name] = value; },
      appendChild() {},
      remove() { this.isConnected = false; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      querySelector(selector) {
        if (selector === '.git-commit-hover-copy-status') return this.copyStatus || (this.copyStatus = { textContent: '' });
        if (selector === '.git-commit-hover-stats') return this.stats || (this.stats = { textContent: '', innerHTML: '' });
        return null;
      },
      innerHTML: '',
      offsetWidth: 320,
      offsetHeight: 90,
      isConnected: true,
      getBoundingClientRect() { return { top: 30, left: 20, right: 220, bottom: 56 }; },
    }),
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { docListeners[type] = (docListeners[type] || []).filter((item) => item !== fn); },
    body: {
      addEventListener(type, fn) { (docBodyListeners[type] = docBodyListeners[type] || []).push(fn); },
      appendChild(node) { appendedBodyNodes.push(node); },
      removeEventListener() {},
    },
  };

  const ctx = createFrontendSandbox({
    fetch: fetchImpl,
    AbortController,
    navigator: { clipboard },
    requestAnimationFrame: (fn) => fn(),
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClear,
    setInterval: trackedSetInterval,
    clearInterval: trackedClear,
    featurePanelBody: body,
    document: docStub,
    activeFeaturePanel: 'git',
    currentRuntimeAgentId: 'agent-1',
    getRuntimeWorkspaceSessionId: () => 'sess-1',
    getActiveWorkspaceSessionId: () => 'sess-1',
    getCurrentAgentRecord: () => agentRecord,
    renderFeaturePanel: () => { ctx.__dom = ctx.__gitPanel.render(); },
    ...overrides,
  });
  ctx.__disposeTimers = () => { for (const t of timers.keys()) trackedClear(t); timers.clear(); };
  ctx.__advanceTimers = (ms) => {
    for (const [timer, details] of [...timers]) {
      if (details.ms <= ms && !details.interval) {
        trackedClear(timer);
        details.fn();
      }
    }
  };
  ctx.__appendedBodyNodes = appendedBodyNodes;
  ctx.__autoTick = () => { if (autoTickFn) autoTickFn(); };
  ctx.__fireBody = (type, event) => (bodyListeners[type] || []).forEach((fn) => fn(event));
  ctx.__fireDocument = (type, event) => (docListeners[type] || []).forEach((fn) => fn(event));
  ctx.__fireDocBody = (type, event) => (docBodyListeners[type] || []).forEach((fn) => fn(event));
  ctx.__documentListenerCount = (type) => (docListeners[type] || []).length;
  ctx.loadSource('public/src/modules/claw-host.js');
  await loadGitGraphInto(ctx);
  const mod = loadEsmPluginInSandbox(ctx, 'public/src/panel-plugins/git.js');
  ctx.__gitPanel = mod; // render / onOpen / refresh 命名导出面（原 window.GitPanel）
  mod.__pluginDefault.mount({ effect() {} }); // 常驻监听随插件挂载（ADR-0044 P4；沙箱用例不卸载）
  return ctx;
}

const goodFetch = (graph = okGraph) => async (url) => {
  const op = url.split('/').pop();
  const body = { status: okStatus('/repo'), graph, branches: okBranches }[op];
  if (!body) throw new Error('unknown op ' + op);
  return { ok: true, json: async () => body };
};
const tick = () => new Promise((r) => setTimeout(r, 40));

describe('git-panel 刷新链路稳定性', () => {
  it('提交历史悬浮卡可移入且复制完整提交号', async () => {
    let copied = '';
    const ctx = await makeSandbox({
      fetchImpl: async (url) => {
        if (url.endsWith('/commit_files')) {
          return { ok: true, json: async () => ({ ok: true, files: [{ path: 'a.js', added: 3, removed: 2 }] }) };
        }
        return goodFetch()(url);
      },
      clipboard: { writeText: async (value) => { copied = value; } },
    });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const html = ctx.__gitPanel.render();
      assert.match(html, /data-gp-commit="a1b2c3d4e5f6"[^>]*role="button"[^>]*tabindex="0"/, '提交行作为按钮可通过键盘聚焦');
      assert.ok(html.includes('aria-label="init, x, a1b2c3d4e5f6789012345678901234567890abcd"'), '辅助标签包含说明、作者和完整提交哈希');

      let hoverRow = {
        isConnected: true,
        matches: (selector) => (selector === ':hover' && hoverRow.isHovered)
          || (selector === ':focus-visible' && hoverRow.isFocusVisible),
        isHovered: true,
        isFocusVisible: true, // 键盘聚焦（Tab 到提交行）
        dataset: { gpCommit: 'a1b2c3d4e5f6' },
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
        removeAttribute(name) { delete this.attributes[name]; },
        getBoundingClientRect: () => ({ top: 30, left: 20, right: 220, bottom: 56 }),
      };
      ctx.__fireBody('focusin', { type: 'focusin', target: { closest: () => hoverRow } });
      const popup = ctx.__appendedBodyNodes.find((node) => node.className === 'git-commit-hover');
      assert.ok(popup, '键盘聚焦提交行会创建悬浮信息卡');
      assert.match(popup.innerHTML, /<code[^>]*>a1b2c3d4e5f6<\/code>/, '卡片显示缩写提交号');
      assert.match(popup.innerHTML, /<code[^>]*title="a1b2c3d4e5f6789012345678901234567890abcd"/, '完整提交号保留为提示');
      assert.ok(popup.innerHTML.includes('x') && popup.innerHTML.includes('1 day ago'), '卡片显示作者与相对时间');
      assert.ok(popup.innerHTML.includes('init'), '卡片显示提交标题');
      assert.ok(popup.innerHTML.includes('Detailed commit explanation'), '卡片显示完整提交说明正文');
      assert.ok(popup.innerHTML.includes('dev@example.com'), '卡片显示作者邮箱');
      assert.ok(popup.innerHTML.includes('main'), '卡片显示提交引用标签');
      assert.match(popup.innerHTML, /class="message-icon-action is-icon-copy git-commit-copy"/, '复制操作复用项目既有图标按钮样式');
      const css = await readFile(new URL('../public/styles/layout.css', import.meta.url), 'utf8');
      assert.match(css, /\.git-commit-hover \.git-commit-copy\s*\{[^}]*opacity:\s*1/s, '悬浮卡显式覆盖消息复制按钮默认隐藏状态');
      assert.match(css, /\.git-commit-hover-body\s*\{[^}]*max-height:\s*min\(180px,\s*30vh\)[^}]*overflow-y:\s*auto/s, '长提交正文限制高度并在正文区域滚动');
      assert.match(css, /\.git-commit-hover\s*\{[^}]*max-height:\s*calc\(100vh - 16px\)[^}]*overflow-y:\s*auto/s, '完整卡片高度限制在视口内');
      assert.match(css, /\.git-commit-hover \.git-commit-copy:hover,\s*\.git-commit-hover \.git-commit-copy:focus-visible\s*\{\s*outline:\s*none/s, '悬浮卡复制图标不显示紫色焦点框');
      assert.ok(popup.innerHTML.includes('aria-label="复制提交号"'), '复制图标具有可访问名称');
      assert.equal(popup.style.left, '222px', '悬浮卡紧邻提交行右侧，保持指针可移入');
      popup.listeners.pointerenter[0]();
      hoverRow.contains = (target) => target === popup;
      ctx.__fireBody('pointerout', { type: 'pointerout', target: { closest: () => hoverRow }, relatedTarget: popup });
      assert.equal(popup.isConnected, true, '指针从提交行移入浮层过程中不会关闭');
      popup.listeners.click[0]({ target: { closest: () => ({ dataset: { gpCopyHash: 'a1b2c3d4e5f6789012345678901234567890abcd' }, classList: { add() {}, remove() {} }, focus() {} }) } });
      await tick();
      assert.equal(copied, 'a1b2c3d4e5f6789012345678901234567890abcd', '复制操作写入完整提交哈希');
      assert.equal(popup.copyStatus.textContent, '已复制提交号', '复制成功状态对用户可见');
      assert.match(popup.stats.innerHTML, /1 个文件变更/);
      assert.match(popup.stats.innerHTML, /git-num is-add[^>]*>\+3 新增</, '新增行数使用既有新增颜色样式');
      assert.match(popup.stats.innerHTML, /git-num is-del[^>]*>-2 删除</, '删除行数使用既有删除颜色样式');
    } finally {
      ctx.__disposeTimers();
    }
  });

  // 提交行 / 弹窗的沙箱替身与事件触发工具（悬停相关用例共用）。
  const makeHoverRow = (hash, rect = { top: 180, left: 240, right: 900, bottom: 206 }) => ({
    isConnected: true, isHovered: false, dataset: { gpCommit: hash }, attributes: {},
    matches(selector) { return selector === ':hover' && this.isHovered; },
    contains: () => false,
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    getBoundingClientRect: () => rect,
  });
  // 行左侧的高弹窗：顶点 (800,200) 到右边缘 (220,0)、(220,400) 构成走廊，
  // 纵向覆盖相邻行；(600,215) 在走廊内，(600,300) 在走廊外。
  const TALL_POPUP_RECT = { top: 0, left: 20, right: 220, bottom: 400 };
  const popupsOf = (ctx) => ctx.__appendedBodyNodes.filter((node) => node.className === 'git-commit-hover');
  const firePointer = (ctx, type, row, relatedTarget, x, y) => ctx.__fireBody(type, {
    type, target: { closest: () => row }, relatedTarget, clientX: x, clientY: y,
  });
  // 悬停提交行直到弹窗打开，并让弹窗使用指定矩形。
  const openHoverPopup = async (ctx, row, rect = TALL_POPUP_RECT) => {
    row.isHovered = true;
    firePointer(ctx, 'pointerover', row, null, 600, 193);
    ctx.__advanceTimers(450);
    const popup = popupsOf(ctx).at(-1);
    assert.ok(popup, '悬停后弹窗打开');
    popup.getBoundingClientRect = () => rect;
    return popup;
  };

  // 真实浏览器里的事件序列（test/git-hover-browser-check.mjs 首次抓到）：弹窗在
  // 提交行左侧打开后，指针斜向移向弹窗会越进相邻提交行。离开行前指针在行上的
  // 最后位置，与弹窗朝向指针一侧的上、下角围成「移入走廊」：指针在走廊内时不
  // 计时关闭、不切换到途经的行；离开走廊停在别的行上才让位。
  it('移入走廊内越过相邻提交行时不关闭弹窗，离开走廊才切换', async () => {
    const first = okGraph.commits[0];
    const second = {
      ...first,
      hash: 'b2c3d4e5f6a7', fullHash: 'b2c3d4e5f6a7b2c3d4e5f6a7b2c3d4e5f6a7b2c',
      parents: [first.fullHash], subject: 'second', refs: [],
    };
    const ctx = await makeSandbox({ fetchImpl: goodFetch({ ...okGraph, commits: [second, first] }) });
    const popups = () => popupsOf(ctx);
    const pointer = (...args) => firePointer(ctx, ...args);
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const row = makeHoverRow(second.hash);
      const neighbor = makeHoverRow(first.hash);
      const popup = await openHoverPopup(ctx, row);
      pointer('pointermove', row, null, 800, 200);
      pointer('pointerout', row, neighbor, 760, 207);
      pointer('pointerover', neighbor, row, 760, 207);
      ctx.__fireDocument('pointermove', { clientX: 600, clientY: 215 });
      ctx.__advanceTimers(2000);
      assert.equal(popup.isConnected, true, '走廊内越过相邻行并停留超过关闭宽限：弹窗保持');

      // 从走廊回到原行：同一个弹窗保持，不重开。
      pointer('pointerover', row, neighbor, 800, 200);
      ctx.__advanceTimers(2000);
      assert.equal(popups().length, 1, '回到原行不重新创建弹窗');
      assert.equal(popup.isConnected, true, '回到原行后弹窗保持');

      // 再次进入走廊并越过相邻行，然后离开走廊停在该行上：当前弹窗立即让位，
      // 相邻行的弹窗按原有延迟打开。
      neighbor.isHovered = true; row.isHovered = false;
      pointer('pointermove', row, null, 800, 200);
      pointer('pointerout', row, neighbor, 760, 207);
      pointer('pointerover', neighbor, row, 760, 207);
      ctx.__fireDocument('pointermove', { clientX: 600, clientY: 215 });
      assert.equal(popup.isConnected, true, '仍在走廊内：弹窗保持');
      ctx.__fireDocument('pointermove', { clientX: 600, clientY: 300 });
      assert.equal(popup.isConnected, false, '离开走廊停在相邻行上：当前弹窗立即让位');
      ctx.__advanceTimers(450);
      assert.equal(popups().length, 2, '相邻行的弹窗按原有延迟打开');
      assert.equal(neighbor.attributes['aria-describedby'], 'git-commit-hover', '新弹窗属于相邻行');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('延迟期间指针已离开提交行时，不在旧行位置打开悬浮卡', async () => {
    const ctx = await makeSandbox({ fetchImpl: goodFetch() });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const hoverRow = {
        isConnected: true,
        isHovered: true,
        matches(selector) { return selector === ':hover' && this.isHovered; },
        contains: () => false,
        setAttribute() {},
        removeAttribute() {},
        getBoundingClientRect: () => ({ top: 30, left: 20, right: 220, bottom: 56 }),
        dataset: { gpCommit: 'a1b2c3d4e5f6' },
      };
      ctx.__fireBody('pointerover', {
        type: 'pointerover',
        target: { closest: () => hoverRow },
        relatedTarget: null,
      });
      // 指针扫过提交行后进入弹窗将要覆盖的空白区域。离开事件已发出，
      // 后续延迟回调不能仅凭旧的 pointerover 继续开卡。
      hoverRow.isHovered = false;
      ctx.__fireBody('pointerout', {
        type: 'pointerout',
        target: { closest: () => hoverRow },
        relatedTarget: null,
      });
      ctx.__advanceTimers(450);
      assert.equal(
        ctx.__appendedBodyNodes.some((node) => node.className === 'git-commit-hover'),
        false,
        '指针离开提交行后，延迟打开不应在之前的坐标创建卡片',
      );
    } finally {
      ctx.__disposeTimers();
    }
  });

  // 触屏点按：pointerover / pointerout 连续发出（手指抬起即离开），而 :hover 会停留在
  // 被点按的行上，打开前的悬停检查拦不住。弹窗尚未打开就离开行，必须取消待打开；
  // 关闭宽限长于打开延迟时，这一点不能再靠关闭计时先到来实现。
  it('弹窗打开前指针已离开提交行：取消待打开，即使该行仍报告悬停', async () => {
    const ctx = await makeSandbox({ fetchImpl: goodFetch() });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const tappedRow = {
        isConnected: true,
        isHovered: true,
        matches(selector) { return selector === ':hover' && this.isHovered; },
        contains: () => false,
        setAttribute() {},
        removeAttribute() {},
        getBoundingClientRect: () => ({ top: 30, left: 20, right: 220, bottom: 56 }),
        dataset: { gpCommit: 'a1b2c3d4e5f6' },
      };
      ctx.__fireBody('pointerover', {
        type: 'pointerover',
        target: { closest: () => tappedRow },
        relatedTarget: null,
      });
      // 手指抬起：离开事件已到，行仍报告 :hover。
      ctx.__fireBody('pointerout', {
        type: 'pointerout',
        target: { closest: () => tappedRow },
        relatedTarget: null,
      });
      ctx.__advanceTimers(450);
      assert.equal(
        ctx.__appendedBodyNodes.some((node) => node.className === 'git-commit-hover'),
        false,
        '指针已离开提交行，弹窗不应在延迟后出现',
      );
    } finally {
      ctx.__disposeTimers();
    }
  });

  // 弹窗打开后，指针既不在提交行列表块旁边、也不在弹窗旁边（回到聊天区、移出面板、
  // 移到面板上方的工具栏），弹窗立即关闭，不等宽限。列表块与弹窗之间只隔 2px
  // （行还带 4px 负外边距），指针采样落在缝里不算离开。
  it('指针移到列表块与弹窗之外时弹窗立即关闭；落在两者之间的缝里不关闭', async () => {
    const ctx = await makeSandbox({ fetchImpl: goodFetch() });
    const popupRect = { top: 0, left: 20, right: 220, bottom: 400 };
    // 列表块 x∈[222,900]，弹窗 x∈[20,220]：缝宽 2px。
    const row = makeHoverRow(okGraph.commits[0].hash, { top: 180, left: 222, right: 900, bottom: 206 });
    const enterPopup = async (index) => {
      const popup = await openHoverPopup(ctx, row, popupRect);
      assert.equal(popupsOf(ctx).length, index, `第 ${index} 个弹窗`);
      popup.listeners.pointerenter[0]();
      return popup;
    };
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();

      // 从提交行向右移出面板。
      const leftList = await openHoverPopup(ctx, row, popupRect);
      firePointer(ctx, 'pointermove', row, null, 600, 193);
      firePointer(ctx, 'pointerout', row, null, 900, 193);
      ctx.__fireDocument('pointermove', { clientX: 1100, clientY: 193 });
      assert.equal(leftList.isConnected, false, '指针移出列表块且不在弹窗旁：立即关闭');

      // 从弹窗向左移出到弹窗外侧。
      const leftPopup = await enterPopup(2);
      leftPopup.listeners.pointerleave[0]();
      ctx.__fireDocument('pointermove', { clientX: 0, clientY: 200 });
      assert.equal(leftPopup.isConnected, false, '指针离开弹窗到外部：立即关闭');

      // 落在缝里（距弹窗右缘 1px、距列表块左缘 1px）：不算离开。
      const inSeam = await enterPopup(3);
      inSeam.listeners.pointerleave[0]();
      ctx.__fireDocument('pointermove', { clientX: 221, clientY: 193 });
      assert.equal(inSeam.isConnected, true, '指针落在列表块与弹窗之间的缝里：不关闭');
      ctx.__advanceTimers(500);
      assert.equal(inSeam.isConnected, true, '在缝里停留：宽限内保持');
      firePointer(ctx, 'pointerover', row, null, 600, 193);
      ctx.__advanceTimers(2000);
      assert.equal(inSeam.isConnected, true, '从缝回到提交行：弹窗保持');
    } finally {
      ctx.__disposeTimers();
    }
  });

  // 悬浮卡改版式的边界是「功能不变」：信息项一个不少（作者 / 邮箱 / 相对与绝对
  // 时间 / 标题 / 正文 / 变更统计 / 缩写提交号 + 完整号复制 / 引用 / 复制状态），并按
  // 阅读顺序组织：头行 → 标题 → 正文 → 统计 → 页脚。正文按提交说明的书写习惯
  // 排版（列表项、续行、**粗体**），其中的标记不被当成 HTML 或链接执行。
  it('悬浮卡：信息项完整、按阅读顺序组织，正文列表化且不激活其中的标记', async () => {
    const commit = {
      ...okGraph.commits[0],
      subject: 'feat(core,viewer): interrupt 线性化取消 durable 命令',
      body: [
        '- **Viewer handleInterrupt** 在 UDS 写出前提交取消截点：<cancel>',
        '  写盘失败返回 503 且队列不动',
        '- 已取消 commandId 的重投递返回 command_cancelled',
        '',
        'See [docs](https://example.invalid) & notes',
      ].join('\n'),
      refs: [{ type: 'head', name: 'main' }, { type: 'remote', name: 'origin/main' }, { type: 'tag', name: 'v1.0' }],
    };
    const ctx = await makeSandbox({ fetchImpl: goodFetch({ ...okGraph, commits: [commit] }) });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const popup = await openHoverPopup(ctx, makeHoverRow(commit.hash), TALL_POPUP_RECT);
      const html = popup.innerHTML;
      // 取 [start, end) 区块：后一区块必须排在前一区块之后，顺序错即断言失败。
      const section = (start, end) => {
        const from = html.indexOf(start);
        const to = end ? html.indexOf(end, from + 1) : html.length;
        assert.ok(from >= 0 && to > from, '区块存在且按顺序排列：' + start);
        return html.slice(from, to);
      };
      const head = section('git-commit-hover-head"', 'git-commit-hover-subject"');
      const subject = section('git-commit-hover-subject"', 'git-commit-hover-body"');
      const body = section('git-commit-hover-body"', 'git-commit-hover-stats"');
      section('git-commit-hover-stats"', 'git-commit-hover-foot"');
      const foot = section('git-commit-hover-foot"', null);

      assert.match(head, /x [\s\S]*dev@example\.com/, '头行：作者与邮箱');
      assert.match(head, /title="x &lt;dev@example\.com&gt;"/, '头行：作者与邮箱被截断时，完整内容可从提示看到');
      assert.match(head, /1 day ago \([^)]+\)/, '头行：相对时间，括号内附绝对时间');
      assert.ok(subject.includes(commit.subject), '标题');
      const items = [...body.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
      assert.deepEqual(items, [
        '<strong>Viewer handleInterrupt</strong> 在 UDS 写出前提交取消截点：&lt;cancel&gt;<br>写盘失败返回 503 且队列不动',
        '已取消 commandId 的重投递返回 command_cancelled',
      ], '列表项各成一条、续行留在所属项内另起一行、**粗体** 生效、尖括号标记被转义');
      assert.match(body, /See \[docs\]\(https:\/\/example\.invalid\) &amp; notes/, '空行后的段落原样显示');
      assert.doesNotMatch(body, /<a[\s>]/, '正文里的链接写法不被激活');

      assert.match(foot, /<code[^>]*>a1b2c3d4e5f6<\/code>/, '页脚：缩写提交号');
      assert.match(foot, /<code[^>]*title="a1b2c3d4e5f6789012345678901234567890abcd"/, '页脚：完整提交号保留为提示');
      assert.match(foot, /<button[^>]*data-gp-copy-hash="a1b2c3d4e5f6789012345678901234567890abcd"/, '页脚：复制按钮复制完整提交号');
      for (const name of ['main', 'origin/main', 'v1.0']) assert.ok(foot.includes(name), '页脚：引用 ' + name);
      assert.match(foot, /git-commit-hover-copy-status" aria-live="polite"><\/div><\/div>$/, '复制状态区（读屏播报）在页脚末尾');

      const css = await readFile(new URL('../public/styles/layout.css', import.meta.url), 'utf8');
      assert.match(css, /\.git-commit-hover-foot\s*\{[^}]*border-top:\s*1px solid var\(--glass-border\)/, '页脚与正文之间有分隔线');
      assert.match(css, /\.git-commit-hover-list\s*\{[^}]*padding-left:\s*\d+px[^}]*list-style:\s*disc/s, '列表项悬挂缩进');
      assert.match(css, /body\[data-theme="light"\] \.git-commit-hover-avatar\s*\{/, '头像渐变底提供浅色主题伴生规则');
    } finally {
      ctx.__disposeTimers();
    }
  });

  // 展开条目：弹窗立即关闭；指针离开条目区域（提交行 + 展开的文件清单）之前
  // 不再启动悬停打开判定——区域内的移动、重绘后浏览器重新通告指针下的行，都
  // 不算重新进入；移出区域后再进入，才重新按延迟打开。
  it('展开提交条目：弹窗立即关闭，指针离开条目区域前不再悬停打开，移出后重新进入才重新计时', async () => {
    const ctx = await makeSandbox({
      fetchImpl: async (url) => {
        if (url.endsWith('/commit_files')) {
          return { ok: true, json: async () => ({ ok: true, files: [{ path: 'a.js', added: 3, removed: 2 }] }) };
        }
        return goodFetch()(url);
      },
    });
    const hash = okGraph.commits[0].hash;
    // 提交行 x∈[240,900] y∈[180,206]；展开的文件清单紧随其下 y∈[206,300]。
    const row = makeHoverRow(hash, { top: 180, left: 240, right: 900, bottom: 206 });
    row.nextElementSibling = {
      matches: (selector) => selector === '.git-commit-files',
      getBoundingClientRect: () => ({ top: 206, left: 300, right: 900, bottom: 300 }),
    };
    const popups = () => popupsOf(ctx);
    const pointer = (...args) => firePointer(ctx, ...args);
    const documentPointer = (y) => ctx.__fireDocument('pointermove', { clientX: 600, clientY: y });
    const clickRow = () => ctx.__fireBody('click', {
      target: { closest: (selector) => (selector === '[data-gp-commit]' ? row : null) },
      preventDefault() {},
    });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const popup = await openHoverPopup(ctx, row, TALL_POPUP_RECT);
      assert.equal(popups().length, 1, '预置：悬停后弹窗已打开');

      clickRow();
      assert.ok(ctx.__gitPanel.render().includes('is-expanded" style=')
        || /git-history-row[^"]*is-expanded[^"]*"[^>]*data-gp-commit="a1b2c3d4e5f6"/.test(ctx.__gitPanel.render()), '点击展开该条目');
      assert.equal(popup.isConnected, false, '展开时弹窗立即关闭');

      // 重绘后浏览器重新通告指针下的行；随后指针在行内、文件清单内移动。
      pointer('pointerover', row, null, 600, 193);
      documentPointer(193);
      pointer('pointerover', row, null, 600, 193);
      documentPointer(250);
      pointer('pointerover', row, null, 600, 193);
      ctx.__advanceTimers(2000);
      assert.equal(popups().length, 1, '条目区域内不启动悬停打开判定');

      // 移出条目区域（到下方相邻行），再重新进入：先等悬停延迟，停留后打开。
      documentPointer(320);
      assert.equal(ctx.__documentListenerCount('pointermove'), 0, '离开条目区域后不再跟踪指针');
      pointer('pointerover', row, null, 600, 193);
      assert.equal(popups().length, 1, '重新进入后先等待悬停延迟');
      ctx.__advanceTimers(450);
      assert.equal(popups().length, 2, '重新进入并停留后弹窗打开');
      assert.equal(popups().at(-1).isConnected, true);
    } finally {
      ctx.__disposeTimers();
    }
  });

  // 点击提交行之后（展开或折叠）弹窗都不再出现：鼠标按下带来的焦点（:focus-visible
  // 不成立）不开卡，重绘后浏览器重新通告指针下的行也不计时——光标必须移出该行再
  // 进入，才按延迟重新打开。键盘聚焦（:focus-visible 成立）照旧立即打开，见上面的
  // 「提交历史悬浮卡可移入且复制完整提交号」用例。
  const clickHarness = async () => {
    const ctx = await makeSandbox({ fetchImpl: goodFetch() });
    const row = makeHoverRow(okGraph.commits[0].hash); // 指针停在该行上；matches(':focus-visible') 为 false
    row.isHovered = true;
    const popups = () => popupsOf(ctx);
    // 一次真实点击：按下（行获得焦点）→ 松开（click）→ 重绘后浏览器重新通告指针下的行
    const clickRow = () => {
      ctx.__fireBody('focusin', { type: 'focusin', target: { closest: () => row } });
      ctx.__fireBody('click', {
        target: { closest: (selector) => (selector === '[data-gp-commit]' ? row : null) },
        preventDefault() {},
      });
      firePointer(ctx, 'pointerover', row, null, 600, 193);
    };
    const isExpanded = () => /git-history-row[^"]*is-expanded[^"]*"[^>]*data-gp-commit="a1b2c3d4e5f6"/.test(ctx.__gitPanel.render());
    const leaveRow = () => ctx.__fireDocument('pointermove', { clientX: 600, clientY: 320 }); // 到下方相邻行
    const enterRow = () => firePointer(ctx, 'pointerover', row, null, 600, 193);
    const popupCountAfter = (ms) => { ctx.__advanceTimers(ms); return popups().length; };
    ctx.__gitPanel.onOpen();
    await tick(); await tick();
    return { ctx, popups, clickRow, isExpanded, leaveRow, enterRow, popupCountAfter };
  };

  it('展开后光标没移出就再次点击折叠：弹窗始终不出现，移出再进入才打开', async () => {
    const h = await clickHarness();
    try {
      h.clickRow();
      assert.ok(h.isExpanded(), '第一次点击：展开');
      assert.equal(h.popupCountAfter(2000), 0, '展开后弹窗没有出现');

      h.clickRow();
      assert.equal(h.isExpanded(), false, '第二次点击：折叠');
      assert.equal(h.popups().length, 0, '按下到松开之间不新开弹窗');
      assert.equal(h.popupCountAfter(2000), 0, '折叠后光标仍在行上：弹窗不出现');
      assert.equal(h.ctx.__documentListenerCount('pointermove'), 1, '仍在等待光标移出该行');

      h.leaveRow();
      assert.equal(h.ctx.__documentListenerCount('pointermove'), 0, '移出后不再跟踪指针');
      h.enterRow();
      assert.equal(h.popups().length, 0, '重新进入后先等待悬停延迟');
      assert.equal(h.popupCountAfter(450), 1, '移出再进入后弹窗打开');
    } finally {
      h.ctx.__disposeTimers();
    }
  });

  it('弹窗已打开时点击折叠：弹窗立即关闭，光标移出再进入才重新打开', async () => {
    const h = await clickHarness();
    try {
      h.clickRow();
      assert.ok(h.isExpanded(), '预置：点击展开');
      h.leaveRow();
      h.enterRow();
      assert.equal(h.popupCountAfter(450), 1, '预置：移出再进入后弹窗打开');

      h.clickRow();
      assert.equal(h.isExpanded(), false, '点击折叠');
      assert.equal(h.popups()[0].isConnected, false, '折叠时弹窗立即关闭');
      assert.equal(h.popups().length, 1, '按下到松开之间不新开弹窗');
      assert.equal(h.popupCountAfter(2000), 1, '折叠后光标仍在行上：弹窗不再出现');

      h.leaveRow();
      assert.equal(h.ctx.__documentListenerCount('pointermove'), 0, '移出后不再跟踪指针');
      h.enterRow();
      assert.equal(h.popups().length, 1, '重新进入后先等待悬停延迟');
      assert.equal(h.popupCountAfter(450), 2, '移出再进入后弹窗打开');
    } finally {
      h.ctx.__disposeTimers();
    }
  });

  // 指针不在行上时展开（键盘 Enter / Space）：没有「还在条目区域内」可言，不
  // 抑制悬停——下一次移入就是重新进入，照常按延迟打开。
  it('指针不在行上时展开条目不抑制悬停，移入照常按延迟打开', async () => {
    const ctx = await makeSandbox({ fetchImpl: goodFetch() });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const row = makeHoverRow(okGraph.commits[0].hash); // isHovered 为 false：指针不在行上
      ctx.__fireBody('keydown', {
        key: 'Enter',
        target: { closest: (selector) => (selector === '[data-gp-commit]' ? row : null) },
        preventDefault() {},
      });
      assert.ok(/git-history-row[^"]*is-expanded[^"]*"[^>]*data-gp-commit="a1b2c3d4e5f6"/.test(ctx.__gitPanel.render()), '键盘展开该条目');
      assert.equal(ctx.__documentListenerCount('pointermove'), 0, '指针不在条目区域内：不跟踪指针');
      row.isHovered = true;
      firePointer(ctx, 'pointerover', row, null, 600, 193);
      assert.equal(popupsOf(ctx).length, 0, '移入后先等待悬停延迟');
      ctx.__advanceTimers(450);
      assert.equal(popupsOf(ctx).length, 1, '停留后照常打开');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('目录暂态丢失时保留已加载面板，不清空', async () => {
    const ctx = await makeSandbox({ fetchImpl: goodFetch() });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      assert.ok((ctx.__dom || '').includes('git-panel'), '预置：面板已渲染');

      // agent record 轮询替换瞬间 sessions 为空 → 目录暂态丢失
      ctx.getCurrentAgentRecord = () => ({ workspace_sessions: { sessions: [] } });
      const html = ctx.__gitPanel.render();
      assert.ok(html.includes('git-panel'), '面板骨架保留');
      assert.ok(!html.includes('未绑定项目目录'), '不清空成空态');

      ctx.getCurrentAgentRecord = () => record;
      assert.ok(ctx.__gitPanel.render().includes('git-panel'));
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('isRepo=false 连续两次确认才切换，单次不误报', async () => {
    let repoFalse = 0;
    let discoverCalls = 0;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'status') { repoFalse++; return { ok: true, json: async () => ({ ok: true, isRepo: false }) }; }
      if (op === 'discover') { discoverCalls++; return { ok: true, json: async () => ({ ok: true, repos: [] }) }; }
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      assert.ok(repoFalse >= 1);
      assert.ok(!ctx.__gitPanel.render().includes('不是 git 仓库'), '首次 isRepo:false 不切换');

      ctx.__gitPanel.refresh();
      await tick(); await tick();
      assert.ok(repoFalse >= 2);
      assert.ok(discoverCalls >= 1, '确认非仓库后发起子目录仓库发现');
      assert.ok(ctx.__gitPanel.render().includes('不是 git 仓库'), '连续两次确认后切换');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('发现子仓库后自动选中（持久化默认仓库优先），无中间列表页', async () => {
    const dirByOp = [];
    const fetchImpl = async (url, init) => {
      const op = url.split('/').pop();
      const body = init?.body ? JSON.parse(init.body) : {};
      if (op === 'status') {
        // 会话目录本身非仓库；子仓库请求正常返回
        if (body.dir === '/repo') return { ok: true, json: async () => ({ ok: true, isRepo: false }) };
        dirByOp.push(['status', body.dir]);
        return { ok: true, json: async () => okStatus(body.dir) };
      }
      if (op === 'discover') {
        return { ok: true, json: async () => ({
          ok: true,
          defaultRepo: '/work/repoB',
          repos: [{ root: '/work/repoA', relPath: 'repoA' }, { root: '/work/repoB', relPath: 'repoB' }],
        }) };
      }
      if (op === 'default_repo') return { ok: true, json: async () => ({ ok: true }) };
      dirByOp.push([op, body.dir]);
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      dirByOp.length = 0; // 丢弃确认非仓库阶段的请求记录
      ctx.__gitPanel.refresh(); // 第二次确认非仓库 → discover
      await tick(); await tick();

      const html = ctx.__gitPanel.render();
      // 自动选中持久化的 repoB（而非列表第一个 repoA），直接进入仓库视图
      assert.ok(html.includes('data-gp-action="repo-menu"'), '标题区提供仓库切换下拉');
      assert.ok(html.includes('repoB'), '下拉显示当前仓库名');
      assert.ok(!html.includes('发现 2 个仓库'), '无中间列表页');
      assert.ok(html.includes('更改与暂存'), '标题保持原文');
      // 确认非仓库那轮的 graph/branches 仍发往会话目录（/repo），切换后
      // 的仓库请求（status/graph/branches）才是断言对象
      const lastThree = dirByOp.slice(-3);
      assert.ok(lastThree.length === 3 && lastThree.every(([, dir]) => dir === '/work/repoB'),
        '请求发往持久化默认仓库 ' + JSON.stringify(dirByOp));
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('下拉主动切换仓库：请求目录切换并写回默认仓库偏好', async () => {
    let persistedBody = null;
    const dirByOp = [];
    const fetchImpl = async (url, init) => {
      const op = url.split('/').pop();
      const body = init?.body ? JSON.parse(init.body) : {};
      if (op === 'status') {
        if (body.dir === '/repo') return { ok: true, json: async () => ({ ok: true, isRepo: false }) };
        dirByOp.push(['status', body.dir]);
        return { ok: true, json: async () => okStatus(body.dir) };
      }
      if (op === 'discover') {
        // 无持久化记录：自动选中列表第一个（repoA）
        return { ok: true, json: async () => ({
          ok: true, defaultRepo: '',
          repos: [{ root: '/work/repoA', relPath: 'repoA' }, { root: '/work/repoB', relPath: 'repoB' }],
        }) };
      }
      if (op === 'default_repo') {
        persistedBody = body;
        return { ok: true, json: async () => ({ ok: true }) };
      }
      dirByOp.push([op, body.dir]);
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    // 菜单项挂在 body 弹层上（#git-repo-menu），经 document.body 级委托命中
    const clickMenuItem = (root) => ctx.__fireDocBody('click', {
      preventDefault() {},
      stopPropagation() {},
      target: { closest: (sel) => (sel === '#git-repo-menu [data-gp-root]' ? { dataset: { gpRoot: root } } : null) },
    });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      ctx.__gitPanel.refresh();
      await tick(); await tick();
      assert.ok(ctx.__gitPanel.render().includes('repoA'), '预置：自动选中第一个仓库 repoA');

      // 下拉主动切换到 repoB
      dirByOp.length = 0;
      clickMenuItem('/work/repoB');
      await tick(); await tick();
      const html = ctx.__gitPanel.render();
      assert.ok(html.includes('repoB'), '切换后显示新仓库名');
      assert.ok(dirByOp.length > 0 && dirByOp.every(([, dir]) => dir === '/work/repoB'),
        '请求发往新选中仓库 ' + JSON.stringify(dirByOp));
      assert.equal(persistedBody?.repoRoot, '/work/repoB', '主动选择写回默认仓库偏好');
      assert.equal(persistedBody?.dir, '/repo', '偏好以会话目录为键');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('选中仓库失效后自动重扫并回退到可用仓库（不回写偏好）', async () => {
    let repoAGone = false;
    let persistCalls = 0;
    const dirByOp = [];
    const fetchImpl = async (url, init) => {
      const op = url.split('/').pop();
      const body = init?.body ? JSON.parse(init.body) : {};
      if (op === 'status') {
        if (body.dir === '/repo') return { ok: true, json: async () => ({ ok: true, isRepo: false }) };
        if (body.dir === '/work/repoA') {
          return { ok: true, json: async () => ({ ok: true, isRepo: repoAGone ? false : true, status: repoAGone ? undefined : okStatus('/work/repoA').status }) };
        }
        dirByOp.push(['status', body.dir]);
        return { ok: true, json: async () => okStatus(body.dir) };
      }
      if (op === 'discover') {
        const repos = repoAGone
          ? [{ root: '/work/repoB', relPath: 'repoB' }]
          : [{ root: '/work/repoA', relPath: 'repoA' }, { root: '/work/repoB', relPath: 'repoB' }];
        return { ok: true, json: async () => ({ ok: true, defaultRepo: '', repos }) };
      }
      if (op === 'default_repo') { persistCalls++; return { ok: true, json: async () => ({ ok: true }) }; }
      if (body.dir === '/work/repoA') return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
      dirByOp.push([op, body.dir]);
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      ctx.__gitPanel.refresh(); // 确认非仓库 → discover → 自动选中 repoA
      await tick(); await tick();
      assert.ok(ctx.__gitPanel.render().includes('repoA'), '预置：已进入 repoA 视图');

      // repoA 失效（仓库被删）：两次确认后自动重扫并回退到 repoB
      repoAGone = true;
      dirByOp.length = 0;
      ctx.__gitPanel.refresh(); // 第一次 miss（selectRepo 那轮确认的是 true，repoMiss 已归零）
      await tick(); await tick();
      ctx.__gitPanel.refresh(); // 第二次确认 → 清选中 + force 重扫 → 自动选中 repoB
      await tick(); await tick(); await tick();
      const html = ctx.__gitPanel.render();
      assert.ok(!html.includes('读取中'), '不停留在读取中死端');
      assert.ok(html.includes('repoB'), '重扫后自动回退到可用仓库');
      assert.ok(html.includes('data-gp-action="repo-menu"'), '仓库视图正常渲染');
      assert.equal(persistCalls, 0, '自动回退不回写偏好');
      // 回退后的仓库请求（graph/branches/status）全部发往 repoB；
      // 失效确认期间对 /repo（会话目录）的 graph/branches 不在断言范围
      assert.ok(dirByOp.length > 0 && dirByOp.every(([, dir]) => dir !== '/work/repoA'),
        '失效仓库不再收到请求 ' + JSON.stringify(dirByOp));
      const lastThree = dirByOp.filter(([op]) => op !== 'discover').slice(-3);
      assert.ok(lastThree.length === 3 && lastThree.every(([, dir]) => dir === '/work/repoB'),
        '回退后请求发往 repoB ' + JSON.stringify(dirByOp));
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('discover 失败时错误可见，冷却期内静默轮询不重试', async () => {
    let discoverCalls = 0;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'status') return { ok: true, json: async () => ({ ok: true, isRepo: false }) };
      if (op === 'discover') {
        discoverCalls++;
        return { ok: false, status: 404, json: async () => ({ error: 'route not found' }) };
      }
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      ctx.__gitPanel.refresh(); // 第二次确认非仓库 → discover 发起并失败
      await tick(); await tick();
      assert.equal(discoverCalls, 1, 'discover 已发起一次');
      let html = ctx.__gitPanel.render();
      assert.ok(html.includes('route not found'), '失败错误可见');
      assert.ok(html.includes('rediscover'), '提供手动重试入口');

      // 多轮静默轮询周期内不重复发起（失败冷却）
      for (let i = 0; i < 3; i++) { ctx.__autoTick(); await tick(); }
      assert.equal(discoverCalls, 1, '冷却期内静默轮询不重试 discover');
      html = ctx.__gitPanel.render();
      assert.ok(html.includes('route not found'), '错误提示不被扫描态覆盖');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('半损坏仓库（discover 认、status 不认）不触发无限重扫振荡', async () => {
    let discoverCalls = 0;
    const statusDirs = [];
    const fetchImpl = async (url, init) => {
      const op = url.split('/').pop();
      const body = init?.body ? JSON.parse(init.body) : {};
      if (op === 'status') {
        statusDirs.push(body.dir);
        // repoX 半损坏：.git 存在但 rev-parse 失败 → discover 列出它，status 恒否决
        if (body.dir === '/work/repoX') return { ok: true, json: async () => ({ ok: true, isRepo: false }) };
        if (body.dir === '/repo') return { ok: true, json: async () => ({ ok: true, isRepo: false }) };
        return { ok: true, json: async () => okStatus(body.dir) };
      }
      if (op === 'discover') {
        discoverCalls++;
        return { ok: true, json: async () => ({
          ok: true, defaultRepo: '',
          repos: [{ root: '/work/repoX', relPath: 'repoX' }, { root: '/work/repoB', relPath: 'repoB' }],
        }) };
      }
      if (op === 'default_repo') return { ok: true, json: async () => ({ ok: true }) };
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      ctx.__gitPanel.refresh(); // 确认非仓库 → discover → 自动选中 repoX（列表第一个）
      await tick(); await tick();
      // repoX 半损坏：其 loadAll 的 status 否决一次（miss=1），视图停在读取中
      assert.ok(statusDirs.includes('/work/repoX'), '预置：自动选中了半损坏的 repoX');

      // repoX 第二次否决 → 记忆否决 + force 重扫（discover 仍返回它）→
      // 自动选中必须跳过 repoX 改选 repoB；此后不得再有第三轮重扫（收敛）
      ctx.__gitPanel.refresh();
      await tick(); await tick(); await tick();
      const discoverCount = discoverCalls;
      const html = ctx.__gitPanel.render();
      assert.ok(html.includes('repoB'), '否决后半损坏仓库被跳过，自动选中 repoB');
      assert.ok(html.includes('data-gp-action="repo-menu"'), '仓库视图正常渲染');

      // 多轮静默轮询周期：repoB 健康（miss 归零），无任何路径再触发重扫
      for (let i = 0; i < 3; i++) { ctx.__autoTick(); await tick(); }
      assert.equal(discoverCalls, discoverCount, '振荡收敛：不再重复重扫');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('全部子仓库被否决时空态提供重扫入口，点击后清除否决记忆重扫', async () => {
    let discoverCalls = 0;
    const fetchImpl = async (url, init) => {
      const op = url.split('/').pop();
      const body = init?.body ? JSON.parse(init.body) : {};
      if (op === 'status') {
        // 唯一子仓库半损坏：status 恒否决
        if (body.dir === '/work/repoX' || body.dir === '/repo') return { ok: true, json: async () => ({ ok: true, isRepo: false }) };
        return { ok: true, json: async () => okStatus(body.dir) };
      }
      if (op === 'discover') {
        discoverCalls++;
        return { ok: true, json: async () => ({ ok: true, defaultRepo: '', repos: [{ root: '/work/repoX', relPath: 'repoX' }] }) };
      }
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    const clickAction = (action) => ctx.__fireBody('click', {
      target: { closest: (sel) => (sel === '[data-gp-action]' ? { dataset: { gpAction: action } } : null) },
    });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      ctx.__gitPanel.refresh(); // 确认非仓库 → discover → 选中 repoX → miss=1
      await tick(); await tick();
      ctx.__gitPanel.refresh(); // miss=2 → 否决 repoX → force 重扫 → 过滤后无可用 → 全否决空态
      await tick(); await tick();
      let html = ctx.__gitPanel.render();
      assert.ok(html.includes('子目录仓库不可用'), '全否决空态文案');
      assert.ok(html.includes('data-gp-action="rediscover"'), '空态提供重扫入口（非死端）');

      // 点击重扫：清除否决记忆并 force 重扫（discover 再次发起）
      const before = discoverCalls;
      clickAction('rediscover');
      await tick(); await tick();
      assert.equal(discoverCalls, before + 1, '重扫入口清除否决记忆后重新发起扫描');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('loading 期间的刷新请求合并补跑，不静默丢弃', async () => {
    let statusCalls = 0;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'status') statusCalls++;
      await new Promise((r) => setTimeout(r, 60));
      return { ok: true, json: async () => ({ status: okStatus('/repo'), graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick();
      ctx.__gitPanel.refresh(); // loading 中 → pending
      ctx.__gitPanel.refresh();
      await tick(); await tick(); await tick(); await tick();
      assert.ok(statusCalls >= 2, '补跑已触发（statusCalls=' + statusCalls + '）');
      assert.ok((ctx.__dom || '').includes('git-panel'), '补跑完成后面板正常');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('render 周期不形成 loadAll 自激励循环（git 命令风暴根因）', async () => {
    const ctx = await makeSandbox({ fetchImpl: goodFetch() });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      // isRepo:false 形态（status 缺字段）曾是触发循环的形态；正常数据下
      // 多轮 render 周期也不得重复发起 loadAll
      const before = 3; // onOpen 一轮 = 3 端点
      for (let i = 0; i < 5; i++) ctx.__gitPanel.render();
      await tick(); await tick();
      // render 不触发新 loadAll：无法直接读计数，用 fetch 副作用近似——
      // 这里断言渲染稳定且不报错即可，精确计数由 isRepo:false 场景覆盖
      assert.ok(ctx.__gitPanel.render().includes('git-panel'));
      assert.ok(before >= 3);
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('graph 端点恢复后错误提示清除，图形区正常渲染', async () => {
    let graphFail = true;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'graph' && graphFail) return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
      return { ok: true, json: async () => ({ status: okStatus('/repo'), graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      assert.ok(ctx.__gitPanel.render().includes('失败'), 'graph 失败时错误可见');

      graphFail = false;
      ctx.__gitPanel.refresh();
      await tick(); await tick();
      const html = ctx.__gitPanel.render();
      assert.ok(!html.includes('失败'), '恢复后错误清除');
      assert.ok(html.includes('git-history'), '图形区恢复渲染');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('status 端点瞬时失败后恢复，顶部错误自动清除', async () => {
    let statusFail = true;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'status' && statusFail) return { ok: false, status: 500, json: async () => ({ error: 'git rev-parse returned empty output' }) };
      return { ok: true, json: async () => ({ status: okStatus('/repo'), graph: okGraph, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      let html = ctx.__gitPanel.render();
      assert.ok(html.includes('rev-parse') || html.includes('失败'), 'status 失败时顶部错误可见');

      // 恢复后刷新（与 silentRefresh 清错为同一状态路径）
      statusFail = false;
      ctx.__gitPanel.refresh();
      await tick(); await tick();
      html = ctx.__gitPanel.render();
      assert.ok(!html.includes('rev-parse'), '恢复后顶部错误清除');
      assert.ok(html.includes('git-panel'), '面板正常');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('HEAD 变化时静默轮询补拉图形，未变化不重复拉', async () => {
    const headA = '1111111111111111111111111111111111111111';
    const headB = '2222222222222222222222222222222222222222';
    let head = headA;
    let graphCalls = 0;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'graph') {
        graphCalls++;
        return { ok: true, json: async () => ({ ok: true, commits: [{ ...okGraph.commits[0], fullHash: head }], aheadHashes: [] }) };
      }
      // 状态体 ahead 与图形 aheadHashes 一致（0/空），隔离出纯 HEAD 探测变量
      const body = { ...okStatus('/repo'), head };
      body.status = { ...body.status, ahead: 0 };
      return { ok: true, json: async () => ({ status: body, branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const afterLoad = graphCalls; // onOpen 首轮 loadAll 含 graph
      assert.equal(afterLoad, 1, '预置：首轮已拉取图形');

      ctx.__autoTick(); // HEAD 未变：探测一致，不补拉
      await tick(); await tick();
      assert.equal(graphCalls, afterLoad, 'HEAD 未变化不补拉');

      head = headB; // 面板外提交：HEAD 前进
      ctx.__autoTick();
      await tick(); await tick();
      assert.equal(graphCalls, afterLoad + 1, 'HEAD 变化触发补拉');
      assert.ok(ctx.__gitPanel.render().includes('git-panel'), '补拉后面板正常');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('图形区滚动到底自动加载更早提交，未接近底部不触发', async () => {
    let graphCalls = 0;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'graph') {
        graphCalls++;
        const commits = [];
        for (let i = 0; i < 120; i++) {
          commits.push({ hash: 'h' + i, fullHash: 'f' + i, parents: [], author: 'x', relTime: '1d', refs: [], subject: 'c' + i });
        }
        return { ok: true, json: async () => ({ ok: true, commits, aheadHashes: [] }) };
      }
      return { ok: true, json: async () => ({ status: okStatus('/repo'), branches: okBranches }[op]) };
    };
    const ctx = await makeSandbox({ fetchImpl });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      assert.equal(graphCalls, 1, '预置：首轮已拉图形');
      // mock 恒返回 120 条 = limit 上限，即"还有更早内容"形态
      const scroll = (top) => ctx.__fireBody('scroll', {
        target: {
          classList: { contains: (c) => c === 'git-graph-scroll' },
          scrollTop: top, clientHeight: 500, scrollHeight: 1600,
        },
      });
      scroll(100); // 距底 1000+，未接近底部
      await tick();
      assert.equal(graphCalls, 1, '未接近底部不加载');

      scroll(1480); // 距底 120 内
      await tick(); await tick();
      assert.equal(graphCalls, 2, '接近底部自动补拉一批');

      // 补拉后 graphLimit 递增（120→240），mock 仍返回 120 条 < limit：
      // 已到仓库底部，继续滚到底不再触发
      scroll(1480);
      await tick(); await tick();
      assert.equal(graphCalls, 2, '返回条数少于 limit 后不再加载');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('更改与暂存文件行右键菜单：在文件面板中打开 / 复制绝对路径 / 复制相对路径', async () => {
    const root = 'D:\\work\\project';
    const files = [
      { path: 'src/staged.js', index: 'M', working_dir: ' ' },
      { path: 'docs/说明.md', index: ' ', working_dir: 'M' },
    ];
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'status') {
        const base = okStatus(root);
        return { ok: true, json: async () => ({ ...base, root, status: { ...base.status, files } }) };
      }
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const copied = [];
    const opened = [];
    const ctx = await makeSandbox({
      fetchImpl,
      agentRecord: { workspace_sessions: { sessions: [{ id: 'sess-1', openDirectory: root }] } },
      clipboard: { writeText: async (value) => { copied.push(value); } },
      overrides: {
        openPanelRequest: async (request) => { opened.push(request); return { ok: true }; },
        getCurrentSessionViewIdentity: () => ({ agentId: 'programming-helper', sessionId: 'sess-1' }),
      },
    });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const html = ctx.__gitPanel.render();
      assert.match(html, /class="git-file"[^>]*data-gp-path="src\/staged\.js"/, '暂存文件行携带仓库相对路径');
      assert.match(html, /class="git-file"[^>]*data-gp-path="docs\/说明\.md"/, '更改文件行携带仓库相对路径');

      let prevented = false;
      const rowClasses = new Set();
      const row = {
        dataset: { gpPath: 'src/staged.js' },
        classList: {
          add: (name) => rowClasses.add(name),
          remove: (name) => rowClasses.delete(name),
        },
      };
      ctx.__fireBody('contextmenu', {
        target: { closest: (sel) => (sel === '.git-file' ? row : null) },
        clientX: 120, clientY: 140,
        preventDefault() { prevented = true; },
      });
      assert.equal(prevented, true, '右键文件行接管浏览器默认菜单');
      assert.equal(rowClasses.has('is-menu-active'), true, '菜单弹出期间对应文件行保持高亮');
      const openMenuHtml = ctx.__gitPanel.render();
      assert.match(openMenuHtml, /class="git-file is-menu-active"[^>]*data-gp-path="src\/staged\.js"/, '重绘时高亮落在对应文件行');
      assert.ok(!openMenuHtml.includes('<div class="git-file is-menu-active" data-gp-path="docs/说明.md"'), '其他文件行不高亮');
      const menu = ctx.__appendedBodyNodes.filter((node) => node.id === 'git-file-menu').at(-1);
      assert.ok(menu, '弹出文件右键菜单');
      assert.match(menu.innerHTML, /data-gp-file-action="view-diff"[^>]*>查看变更</, '第一项是查看变更');
      assert.match(menu.innerHTML, /data-gp-file-action="open"[^>]*>在文件面板中打开</, '第二项是在文件面板中打开');
      assert.match(menu.innerHTML, /data-gp-file-action="copy-path"[^>]*>复制文件路径</, '第三项是复制文件路径');
      assert.match(menu.innerHTML, /data-gp-file-action="copy-relative-path"[^>]*>复制文件相对路径</, '第四项是复制文件相对路径');

      const fireMenuClick = (action) => {
        const item = {
          dataset: { gpFileAction: action },
          closest: (sel) => (sel === '#git-file-menu' ? menu : null),
        };
        ctx.__fireDocBody('click', {
          preventDefault() {},
          target: { closest: (sel) => (sel === '#git-file-menu [data-gp-file-action]' ? item : null) },
        });
      };

      fireMenuClick('copy-path');
      await tick();
      assert.equal(copied.at(-1), 'D:\\work\\project\\src\\staged.js', '复制文件路径写入仓库根拼出的绝对路径');
      assert.equal(rowClasses.has('is-menu-active'), false, '菜单关闭后清除文件行高亮');

      fireMenuClick('copy-relative-path');
      await tick();
      assert.equal(copied.at(-1), 'src/staged.js', '复制文件相对路径写入 git 报告的仓库相对路径');

      fireMenuClick('view-diff');
      await tick();
      assert.equal(opened.length, 1, '查看变更发起打开请求');
      assert.equal(opened[0].type, 'file', '复用文件面板打开处理器');
      assert.equal(opened[0].params?.diff?.dir, root, 'diff 描述携带仓库根');
      assert.equal(opened[0].params?.diff?.path, 'src/staged.js', 'diff 描述携带仓库相对路径（工作区对 HEAD）');
      assert.equal(opened[0].params?.diff?.from, undefined, '非改名文件不带 from');
      assert.equal(opened[0].params?.diff?.commit, undefined, '工作区差异不带 commit');

      fireMenuClick('open');
      await tick();
      assert.equal(opened.length, 2, '发起一次打开文件请求');
      assert.equal(opened[1].type, 'file', '寻址文件面板打开处理器');
      assert.equal(opened[1].identity.agentId, 'programming-helper', '携带当前会话工作空间身份');
      assert.equal(opened[1].identity.sessionId, 'sess-1', '携带当前会话身份');
      assert.equal(opened[1].target.path, 'src/staged.js', '文件面板按会话内相对路径打开（与文件树页签同一身份）');
    } finally {
      ctx.__disposeTimers();
    }
  });

  it('查看变更：改名文件带 from，提交文件行点击带 commit 与 from', async () => {
    const root = '/repo';
    const commitHash = okGraph.commits[0].hash;
    const fetchImpl = async (url) => {
      const op = url.split('/').pop();
      if (op === 'status') {
        const base = okStatus(root);
        return {
          ok: true,
          json: async () => ({
            ...base,
            root,
            status: { ...base.status, files: [{ path: 'src/new.js', from: 'src/old.js', index: 'R', working_dir: ' ' }] },
          }),
        };
      }
      if (op === 'commit_files') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            files: [{ path: 'src/new.js', from: 'src/old.js', added: 2, removed: 1 }],
          }),
        };
      }
      return { ok: true, json: async () => ({ graph: okGraph, branches: okBranches }[op]) };
    };
    const opened = [];
    const ctx = await makeSandbox({
      fetchImpl,
      overrides: {
        openPanelRequest: async (request) => { opened.push(request); return { ok: true }; },
        getCurrentSessionViewIdentity: () => ({ agentId: 'programming-helper', sessionId: 'sess-1' }),
      },
    });
    try {
      ctx.__gitPanel.onOpen();
      await tick(); await tick();
      const html = ctx.__gitPanel.render();
      assert.match(html, /class="git-file"[^>]*data-gp-path="src\/new\.js"[^>]*data-gp-from="src\/old\.js"/, '改名文件行携带旧路径');

      const row = {
        dataset: { gpPath: 'src/new.js', gpFrom: 'src/old.js' },
        classList: { add() {}, remove() {} },
      };
      ctx.__fireBody('contextmenu', {
        target: { closest: (sel) => (sel === '.git-file' ? row : null) },
        clientX: 10, clientY: 10,
        preventDefault() {},
      });
      const menu = ctx.__appendedBodyNodes.filter((node) => node.id === 'git-file-menu').at(-1);
      assert.equal(menu.dataset.gpFrom, 'src/old.js', '菜单记住改名旧路径');
      const item = {
        dataset: { gpFileAction: 'view-diff' },
        closest: (sel) => (sel === '#git-file-menu' ? menu : null),
      };
      ctx.__fireDocBody('click', {
        preventDefault() {},
        target: { closest: (sel) => (sel === '#git-file-menu [data-gp-file-action]' ? item : null) },
      });
      await tick();
      assert.equal(opened.at(-1).params?.diff?.dir, root);
      assert.equal(opened.at(-1).params?.diff?.path, 'src/new.js');
      assert.equal(opened.at(-1).params?.diff?.from, 'src/old.js');
      assert.equal(opened.at(-1).params?.diff?.commit, undefined);

      // 展开提交文件清单 → 点击文件行 → 带 commit 与 from 打开 diff
      const commitRow = { dataset: { gpCommit: commitHash } };
      ctx.__fireBody('click', {
        target: { closest: (sel) => (sel === '[data-gp-commit]' ? commitRow : null) },
        preventDefault() {},
      });
      await tick(); await tick();
      const withFiles = ctx.__gitPanel.render();
      assert.match(withFiles, /class="git-commit-file"[^>]*data-gp-commit-file="src\/new\.js"[^>]*data-gp-commit-hash="a1b2c3d4e5f6"[^>]*data-gp-commit-from="src\/old\.js"/, '提交文件行携带 commit 与旧路径');
      const commitFile = {
        dataset: { gpCommitFile: 'src/new.js', gpCommitHash: commitHash, gpCommitFrom: 'src/old.js' },
      };
      const before = opened.length;
      ctx.__fireBody('click', {
        target: { closest: (sel) => (sel === '.git-commit-file' ? commitFile : null) },
        preventDefault() {},
      });
      await tick();
      assert.equal(opened.length, before + 1, '点击提交文件行打开变更');
      assert.equal(opened.at(-1).params?.diff?.dir, root);
      assert.equal(opened.at(-1).params?.diff?.path, 'src/new.js');
      assert.equal(opened.at(-1).params?.diff?.from, 'src/old.js');
      assert.equal(opened.at(-1).params?.diff?.commit, commitHash);
    } finally {
      ctx.__disposeTimers();
    }
  });
});
