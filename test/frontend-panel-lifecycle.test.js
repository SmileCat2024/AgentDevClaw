/**
 * 面板生命周期分发（ADR-0044 P2）行为钉子 —— P4 T2 批次后走真实 import 路线。
 *
 * 钉什么：toggle 打开/关闭/切换面板时，onOpen / onClose 钩子经注册表
 * 元数据（ClawPanels）分发——打开调 onOpen、关闭调 onClose、切换先旧
 * 面板 onClose 再新面板 onOpen；钩子缺失时开关不抛错；钩子抛错不中断
 * 面板状态切换。
 *
 * 装载路线（debug-panel-host 已转 ESM）：一个用例 = 一份真实 classic 沙箱
 * （action-dispatcher / claw-host / right-panel-registry / app-core）+
 * 真实 import 的 debug-panel-host。面板 body 与 rail 元素由
 * dom-harness 的真实节点树提供（DOM 引用在 app-core 装载期被捕获）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Renderer } from 'marked';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { createDomHarness } from './helpers/dom-harness.js';
import { APP_CORE_DOMAIN, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

const PANEL_HOST = 'public/src/modules/debug-panel-host.js';
const STATE_MODULE = 'public/src/modules/panel-layout-state.js';
const markedStub = { Renderer, setOptions() {} };

/** 面板宿主用到的 DOM 引用（id 与 index.html 一致）+ rail 容器。 */
function createDocumentHarness() {
  const harness = createDomHarness();
  const document = harness.document;
  const nodes = new Map();
  for (const id of ['feature-panel', 'feature-panel-title', 'feature-panel-body', 'right-rail', 'feature-panel-scenes']) {
    const el = document.createElement('div');
    el.id = id;
    document.body.appendChild(el);
    nodes.set(id, el);
  }
  // 舞台结构（ADR-0060）：body 与实例层在同一个 grid 单格里重叠，实例层是
  // 全部声明实例唯一的父节点（节点从创建到销毁不搬动）。
  const stage = document.createElement('div');
  stage.className = 'feature-panel-stage';
  const panel = nodes.get('feature-panel');
  panel.removeChild(nodes.get('feature-panel-body'));
  stage.appendChild(nodes.get('feature-panel-body'));
  const instanceLayer = document.createElement('div');
  instanceLayer.id = 'feature-panel-instance-layer';
  instanceLayer.className = 'feature-panel-instance-layer';
  // 复刻 index.html 的初始态：无在位实例时对辅助技术隐藏，由 syncStageVisibility 维护
  instanceLayer.setAttribute('aria-hidden', 'true');
  stage.appendChild(instanceLayer);
  panel.appendChild(stage);
  nodes.set('feature-panel-stage', stage);
  nodes.set('feature-panel-instance-layer', instanceLayer);
  // dom-harness 的 style 是普通对象：面板宿主经 setProperty 写面板宽度变量。
  for (const el of nodes.values()) el.style.setProperty = () => {};
  // dom-harness 的 innerHTML 只记录空串（它的用例断言子节点树）。面板宿主的
  // 字符串面板路径以 innerHTML 为渲染出口，这里给面板 / body / 标题三个节点
  // 装可读写的 innerHTML（子节点只做一个占位，供「body 非空」判定使用）。
  for (const id of ['feature-panel', 'feature-panel-title', 'feature-panel-body', 'feature-panel-scenes']) {
    const el = nodes.get(id);
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,
      get() { return this._html ?? ''; },
      set(value) {
        this._html = String(value ?? '');
        this.children = this._html ? [{ children: [], dataset: {}, classList: { contains: () => false } }] : [];
      },
    });
  }
  const spacer = document.createElement('div');
  spacer.className = 'rail-spacer';
  nodes.get('right-rail').appendChild(spacer);
  return { harness, document, nodes };
}

/**
 * 一个用例 = 一份 classic 沙箱 + 真实 import 的面板宿主。
 * `classic` 钩子在标准先行链之后追加用例专用装载（如 rail-customize 替身）。
 */
async function withPanelHost(fn, { beforeModules } = {}) {
  const dom = createDocumentHarness();
  return withP2EsmCase({
    globals: {
      marked: markedStub,
      hljs: { getLanguage: () => null },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      document: dom.document,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      requestAnimationFrame: (callback) => { callback(); return 0; },
    },
    classic: (sandbox) => {
      sandbox.window.marked = markedStub;
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      sandbox.loadSource('public/src/modules/claw-host.js');
      sandbox.loadSource('public/src/modules/right-panel-registry.js');
      prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      // 打开面板的 deferBody 路径经双 rAF 提交：本文件同步化 rAF，body 挂载可同步断言。
      sandbox.requestAnimationFrame = (callback) => { callback(); return 0; };
      sandbox.window.requestAnimationFrame = sandbox.requestAnimationFrame;
      if (typeof beforeModules === 'function') beforeModules(sandbox, dom);
      else {
        sandbox.window.ClawThreads = { threads: [], byId: {}, sessionIndex: {}, activeConversation: null };
        // 身份模块经 window 桥读线程索引（thread-store 的活绑定语义）：
        // 桩从 ClawThreads 现读，用例改写线程数据即刻生效
        sandbox.window.getThreadForSession = (agentId, sessionId) =>
          sandbox.window.ClawThreads.sessionIndex[`${agentId}::${sessionId}`] || null;
        sandbox.window.getCurrentHostAgentRecord = () => ({ id: 'programming-helper' });
        sandbox.window.focusedAgentId = 'programming-helper';
        sandbox.window.currentRuntimeAgentId = 'runtime-current';
        sandbox.window.allAgents = [{ sessionId: 'session-current', title: 'Current' }];
      }
    },
  }, async (c) => {
    const state = await c.load(STATE_MODULE);
    const mod = await c.load(PANEL_HOST);
    // 会话视图身份走生产同一条路（applySessionViewPatch 经桥写入 owner）：
    // 对话页面的身份来自 session-view-state 的活绑定，直接赋 window 属性不会
    // 到达它。显式布置成一次导航的结果。
    c.window.applySessionViewPatch({
      identity: { agentId: 'programming-helper', sessionId: 'session-current' },
    });
    /**
     * 模拟一次主视图渲染的右栏对账（ADR-0067）：页面身份取自壳层事实，
     * 可用集合取自注册表。生产里 rail 按钮只在对账之后才可点，显式开关
     * 因此总是有一个当前页面。
     */
    const render = (context = {}) => {
      const agentId = context.agentId ?? (c.window.getCurrentHostAgentRecord?.()?.id || c.window.focusedAgentId || null);
      const surface = context.surface || 'chat';
      const available = context.availablePanelIds
        || new Set(c.window.ClawPanels.getAvailable({ agentId, surface }).map((panel) => panel.id));
      return state.syncPanelToView({ agentId, surface, availablePanelIds: available });
    };
    render();
    return fn({
      c,
      mod,
      state,
      render,
      window: c.window,
      panel: dom.nodes.get('feature-panel'),
      panelBody: dom.nodes.get('feature-panel-body'),
      instanceLayer: dom.nodes.get('feature-panel-instance-layer'),
      stage: dom.nodes.get('feature-panel-stage'),
      panelTitle: dom.nodes.get('feature-panel-title'),
      rail: dom.nodes.get('right-rail'),
      document: dom.document,
    });
  });
}

/** 注册带生命周期钩子的面板；调用日志按序记在 case 数组里。 */
function registerTracedPanels(c, calls, ids) {
  for (const id of ids) {
    c.window.ClawPanels.register(id, {
      when: { surfaces: ['chat'] },
      title: () => id,
      render: () => '<div></div>',
      onOpen: () => calls.push(id + ':onOpen'),
      onClose: () => calls.push(id + ':onClose'),
    });
  }
}

test('opens 按类型唯一认领，claimant 必须容器挂载并实现导航，stub 替换也受冲突检查', async () => {
  await withPanelHost(async ({ c }) => {
    const claimant = { mountBody() {}, onNavigate() {} };
    c.window.ClawPanels.register('file-owner', { ...claimant, opens: ['file'], title: 'File', render: () => '' });
    assert.equal(c.window.ClawPanels.getOpenHandler('file').id, 'file-owner');
    assert.throws(() => c.window.ClawPanels.register('second-owner', {
      ...claimant, opens: ['file'], title: 'Other', render: () => '',
    }), /already claimed/);
    assert.throws(() => c.window.ClawPanels.register('incomplete', {
      opens: ['image'], title: 'Image', render: () => '',
    }), /mountBody and onNavigate/);
    c.window.ClawHost.panels.declare('lazy-owner', { opens: ['image'] }, { pluginId: 'lazy', url: '/lazy.js' });
    await assert.rejects(c.window.ClawHost.activatePlugin('lazy', {
      id: 'lazy', panels: { 'lazy-owner': { ...claimant, opens: ['file'], title: 'Lazy', render: () => '' } },
    }), /already claimed/);
  });
});

test('openPanelRequest 按类型打开并只投递一次到容器，且给出可区分的失败结果', async () => {
  await withPanelHost(async ({ c, mod }) => {
    const calls = [];
    const panel = { mountBody(host) { assert.strictEqual(host, c.document.getElementById('feature-panel-body')); },
      onNavigate(receivedNode, request) { calls.push({ receivedNode, request }); } };
    c.window.ClawPanels.register('file-target', { ...panel, opens: ['file'], when: { agentIds: ['programming-helper'], surfaces: ['chat'] }, scenes: { selectForNavigation: (request) => request.identity.agentId === 'programming-helper' }, title: 'Files' });
    const request = { type: 'file', identity: { agentId: 'programming-helper', sessionId: 'session-current' }, target: { path: 'src/main.js' } };
    assert.deepEqual(await mod.openPanelRequest({ ...request, target: null }), { ok: false, reason: 'invalid_request' });
    assert.deepEqual(await mod.openPanelRequest({ ...request, type: 'missing' }), { ok: false, reason: 'no_panel' });
    c.window.ClawPanels.register('unavailable-file', { opens: ['other-file'], ...panel, when: { agentIds: ['different'], surfaces: ['chat'] }, title: 'Unavailable' });
    assert.deepEqual(await mod.openPanelRequest({ ...request, type: 'other-file' }), { ok: false, reason: 'panel_unavailable' });
    assert.deepEqual(await mod.openPanelRequest({ ...request, params: { line: 0 } }), { ok: false, reason: 'invalid_request' });
    assert.deepEqual(await mod.openPanelRequest({ ...request, identity: { agentId: 'elsewhere', sessionId: 'other' } }), { ok: false, reason: 'no_scene' });
    assert.deepEqual(await mod.openPanelRequest(request), { ok: true, panelId: 'file-target' });
    mod.toggleFeaturePanel('file-target');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].receivedNode, '容器引用应传给面板导航回调');
    assert.strictEqual(calls[0].request, request);
  });
});

test('toggle 打开面板时经注册表调用 onOpen，关闭时调用 onClose', async () => {
  await withPanelHost(async ({ c, mod }) => {
    const calls = [];
    registerTracedPanels(c, calls, ['git']);
    mod.toggleFeaturePanel('git');
    assert.deepEqual(calls, ['git:onOpen']);
    assert.equal(c.window.activeFeaturePanel, 'git');
    calls.length = 0;
    mod.toggleFeaturePanel('git');
    assert.deepEqual(calls, ['git:onClose']);
    assert.equal(c.window.activeFeaturePanel, null);
  });
});

test('两个页面开着同一面板：切页只换正文，不发 onClose / onOpen', async () => {
  await withPanelHost(async ({ c, mod, render }) => {
    const calls = [];
    let currentSessionId = 'session-a';
    c.window.applySessionViewPatch({ identity: { agentId: 'programming-helper', sessionId: currentSessionId } });
    c.window.ClawPanels.register('git', {
      when: { surfaces: ['chat'] },
      title: () => 'git',
      render: () => '<div></div>',
      onOpen: () => calls.push('git:onOpen'),
      onClose: () => calls.push('git:onClose'),
    });
    render();
    mod.toggleFeaturePanel('git');
    assert.deepEqual(calls, ['git:onOpen']);

    // 切到另一个对话：目标页面没有记录 → 关闭（记录不跨页面带走）
    currentSessionId = 'session-b';
    c.window.applySessionViewPatch({ identity: { agentId: 'programming-helper', sessionId: currentSessionId } });
    render();
    assert.deepEqual(calls, ['git:onOpen', 'git:onClose'], '切换页面时关闭前一个页面的面板');
    mod.toggleFeaturePanel('git');
    assert.deepEqual(calls, ['git:onOpen', 'git:onClose', 'git:onOpen'], '目标页面自己打开一次');

    // 两个页面都开着同一面板：切回 A 时容器不收起、不重开，只换正文
    calls.length = 0;
    currentSessionId = 'session-a';
    c.window.applySessionViewPatch({ identity: { agentId: 'programming-helper', sessionId: currentSessionId } });
    render();
    assert.equal(c.window.activeFeaturePanel, 'git', '回到 A 仍是打开');
    assert.deepEqual(calls, [], '同一面板跨页面切换不发 onClose / onOpen');
  });
});
test('切换面板时先关旧面板 onClose，再开新面板 onOpen', async () => {
  await withPanelHost(async ({ c, mod }) => {
    const calls = [];
    registerTracedPanels(c, calls, ['bg', 'genui']);
    mod.toggleFeaturePanel('bg');
    calls.length = 0;
    mod.toggleFeaturePanel('genui');
    // 顺序是承诺：先 bg:onClose（旧面板收尾，如断开订阅）再 genui:onOpen
    assert.deepEqual(calls, ['bg:onClose', 'genui:onOpen']);
    assert.equal(c.window.activeFeaturePanel, 'genui');
  });
});

test('级联在打开动作内部收起：屏幕上不留下打开态，也不发生命周期钩子', async () => {
  await withPanelHost(async ({ c, mod, state, panel, rail }) => {
    const calls = [];
    c.window.ClawPanels.register('git', {
      when: { surfaces: ['chat'] },
      label: { zh: '源代码管理', en: 'Source Control' },
      title: () => 'git',
      render: () => '<div></div>',
      icon: '<svg></svg>',
      order: 30,
      onOpen: () => calls.push('git:onOpen'),
      onClose: () => calls.push('git:onClose'),
    });
    mod.syncRailButtons();
    // 空间不足：级联在打开动作内部把投影改回关闭
    c.window._cascadeCentralWidth = () => state.setSpaceBlocked(true);

    mod.toggleFeaturePanel('git');

    assert.equal(c.window.activeFeaturePanel, null, '投影是关闭');
    assert.equal(panel.classList.contains('open'), false, '屏幕上也必须是关闭（不留空面板）');
    assert.equal(rail.querySelector('#rail-git')?.className.includes('active'), false, '按钮不高亮');
    assert.deepEqual(calls, [], '从未真正打开：不发 onOpen，也不发 onClose');
  });
});

test('切换面板时被级联收起：只发旧面板的 onClose，新面板不 onOpen', async () => {
  await withPanelHost(async ({ c, mod, state, panel }) => {
    const calls = [];
    registerTracedPanels(c, calls, ['git', 'genui']);
    mod.toggleFeaturePanel('git');
    assert.deepEqual(calls, ['git:onOpen']);
    calls.length = 0;

    c.window._cascadeCentralWidth = () => state.setSpaceBlocked(true);
    mod.toggleFeaturePanel('genui');

    assert.deepEqual(calls, ['git:onClose'], '新面板从未打开，不发它的 onOpen');
    assert.equal(c.window.activeFeaturePanel, null);
    assert.equal(panel.classList.contains('open'), false, '屏幕等于投影');
  });
});

test('无生命周期钩子的面板正常开关，不抛错', async () => {
  await withPanelHost(async ({ c, mod }) => {
    c.window.ClawPanels.register('plain', {
      when: { surfaces: ['chat'] },
      title: () => 'plain',
      render: () => '<div></div>',
    });
    mod.toggleFeaturePanel('plain');
    assert.equal(c.window.activeFeaturePanel, 'plain');
    mod.toggleFeaturePanel('plain');
    assert.equal(c.window.activeFeaturePanel, null);
  });
});

test('生命周期钩子抛错不中断面板状态切换', async () => {
  await withPanelHost(async ({ c, mod }) => {
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args);
    try {
      c.window.ClawPanels.register('boom', {
        when: { surfaces: ['chat'] },
        title: () => 'boom',
        render: () => '<div></div>',
        onOpen: () => { throw new Error('boom-onOpen'); },
      });
      mod.toggleFeaturePanel('boom');
      assert.equal(c.window.activeFeaturePanel, 'boom', 'onOpen 抛错后面板仍应打开');
      assert.ok(errors.length >= 1, '钩子异常应被记录');
    } finally {
      console.error = origError;
    }
  });
});

// ═══════════════════════════════════════════════════════════════
// syncRailButtons（ADR-0044 P2b）：rail 按钮从注册表派生
// ═══════════════════════════════════════════════════════════════

test('syncRailButtons 为带 icon 的注册面板生成按钮，无 icon 的不生成', async () => {
  await withPanelHost(async ({ c, mod, document }) => {
    c.window.ClawPanels.register('git', {
      when: { surfaces: ['chat'] },
      label: { zh: '源代码管理', en: 'Source Control' },
      title: () => '源代码管理',
      render: () => '',
      icon: '<svg viewBox="0 0 24 24"></svg>',
      order: 30,
      badge: true,
    });
    c.window.ClawPanels.register('preflight', {
      when: { surfaces: ['chat'] },
      title: () => '装配预检',
      render: () => '',
    });
    mod.syncRailButtons();
    const gitBtn = document.getElementById('rail-git');
    assert.ok(gitBtn, '带 icon 的面板应生成按钮');
    assert.equal(gitBtn.dataset.panel, 'git');
    assert.equal(gitBtn.title, '源代码管理', 'title 从 label 派生（zh）');
    assert.ok(!document.getElementById('rail-preflight'), '无 icon 的面板不生成按钮');
    // 注：按钮 HTML 内容（icon SVG / badge span）不经本沙箱断言——dom-harness
    // 的 innerHTML setter 不解析子树；视觉内容归浏览器冒烟验证。
  });
});

test('面板从注册表摘除后按钮消失，语言切换后 title 重算', async () => {
  await withPanelHost(async ({ c, mod, document }) => {
    c.window.ClawPanels.register('git', {
      when: { surfaces: ['chat'] },
      label: { zh: '源代码管理', en: 'Source Control' },
      title: () => '源代码管理',
      render: () => '',
      icon: '<svg></svg>',
      order: 30,
    });
    mod.syncRailButtons();
    // 语言切换：currentLanguage 影响标题派生（app-core 注册的桥键 → 语言域状态）
    c.window.currentLanguage = 'en';
    mod.syncRailButtons();
    assert.equal(document.getElementById('rail-git').title, 'Source Control');
    // 摘除面板（模拟插件卸载）：unregister 后 sync，按钮应消失
    c.window.ClawHost.panels.unregister('git');
    mod.syncRailButtons();
    assert.ok(!document.getElementById('rail-git'), '面板摘除后其 rail 按钮应被清理');
  });
});

test('syncRailButtons 按钮集合变化后重放 rail-customize 配置，无变化不重放', async () => {
  await withPanelHost(async ({ c, mod }) => {
    // 回归锚：按钮动态化后，rail-customize 的初始化早于首次按钮生成，
    // 用户自定义排序/可见性与 custBtn 归位若不重放，会出现「用户隐藏的
    // 面板重新显示」「自定义面板按钮滞留 rail 顶部」两类回归。
    let applyCalls = 0;
    // rail-customize 仍是 classic（配置重放的唯一实现），此处按契约给替身。
    c.window.applyRailConfig = () => { applyCalls += 1; };
    c.window.ClawPanels.register('git', {
      when: { surfaces: ['chat'] },
      label: { zh: '源代码管理', en: 'Source Control' },
      title: () => '源代码管理',
      render: () => '',
      icon: '<svg></svg>',
      order: 30,
    });
    mod.syncRailButtons();
    assert.equal(applyCalls, 1, '首次生成按钮（集合变化）应重放 rail 配置');
    mod.syncRailButtons();
    mod.syncRailButtons();
    assert.equal(applyCalls, 1, '集合无变化（幂等调用）不应重放');
    c.window.ClawHost.panels.unregister('git');
    mod.syncRailButtons();
    assert.equal(applyCalls, 2, '按钮摘除（集合变化）应再次重放');
  });
});

// ── 容器型面板（ADR-0044 P2c）──────────────────────────────────────
// 钉什么：mountBody 型面板的 body 渲染权移交——打开挂载、轮询重渲染
// no-op、切换/关闭卸载且 unmountBody 必被调用、innerHTML 路径不触碰
// 其 DOM；卸载回调抛错不阻断容器收回。这是 React 类插件进右栏的通道。

function registerContainerPanels(c, log) {
  c.window.ClawPanels.register('island', {
    when: { surfaces: ['chat'] },
    title: () => '容器面板',
    // 注意：无 render —— 容器型面板不提供 HTML 字符串
    mountBody(bodyEl, ctxInfo) {
      log.push('mount:' + ctxInfo.panelId);
      bodyEl.innerHTML = '<div data-island></div>';
    },
    unmountBody() { log.push('unmount'); },
  });
  c.window.ClawPanels.register('plain', {
    when: { surfaces: ['chat'] },
    title: () => '字符串面板',
    render: () => '<div data-plain></div>',
  });
}

test('固定文件现场在右栏切换后保留原 DOM，重新选择并关闭时精确卸载', async () => {
  await withPanelHost(async ({ c, mod, _panelBody, instanceLayer, document }) => {
    const scenes = await c.load('public/src/modules/files-scenes.js');
    const mounts = [];
    const activations = [];
    const unmounts = [];
    let currentSessionId = 'session-a';
    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: currentSessionId });
    c.window.ClawThreads = {
      threads: [], byId: { 'thread-a': { threadId: 'thread-a', headSessionId: 'session-a', title: 'A' } },
      sessionIndex: { 'programming-helper::session-a': { threadId: 'thread-a', title: 'A' } },
      activeConversation: null,
    };
    c.window.ClawPanels.register('files', {
      when: { surfaces: ['chat'] },
      title: () => '文件',
      // ADR-0059：文件面板声明对话级可固定，实例身份与保活由壳层登记
      binding: { level: 'conversation', pin: true },
      scenes: scenes.filesSceneCapability,
      mountBody(host, context) {
        mounts.push({ host, context });
        host.dataset.renderedFor = context.identity.sessionId;
      },
      unmountBody(host) { unmounts.push(host); },
      onContextUpdate(host, context) { activations.push({ host, context }); },
    });
    mod.toggleFeaturePanel('files');
    const originalHost = instanceLayer.children[0];
    assert.equal(originalHost.dataset.renderedFor, 'session-a');
    const strip = document.getElementById('feature-panel-scenes');
    // 固定入口是图钉图标钮：按钮内容是 SVG（不是会被读成「新建」的「+」文字），
    // 并带可访问名称与 hover 提示。
    const pinButton = strip.innerHTML.match(/<button([^>]*)data-pin-scene>([\s\S]*?)<\/button>/);
    assert.ok(pinButton, '未固定对话的当前页签应带固定按钮');
    assert.match(pinButton[2], /^<svg[\s\S]*<\/svg>$/, '固定入口的图标是 SVG 图钉');
    assert.match(pinButton[1], /aria-label="固定此对话"/);
    assert.match(pinButton[1], /title="固定此对话"/);
    await scenes.pinCurrentScene();
    assert.doesNotMatch(strip.innerHTML, /data-pin-scene/, '当前对话固定后当前页签隐藏');
    assert.equal(scenes.listPinnedScenes().length, 1, '固定入口应登记一个 A 文件现场');

    currentSessionId = 'session-b';
    scenes.selectCurrentScene();
    assert.match(strip.innerHTML, /data-pin-scene/, '切到未固定对话后当前页签（带固定按钮）重新出现');
    // A 暂存原地留在实例层（children[0]），B 是随后追加的在位节点
    const currentHost = instanceLayer.children[instanceLayer.children.length - 1];
    assert.notEqual(currentHost, originalHost, '当前对话入口应创建 B 的独立文件现场');
    assert.ok(instanceLayer.contains(originalHost), '固定现场 A 应原地留在实例层（不搬动）');
    assert.equal(originalHost.parentNode, instanceLayer, '暂存前后父节点是同一个对象');
    assert.ok(originalHost.classList.contains('is-stashed'), '固定现场 A 暂存 = 原地隐藏');
    assert.equal(unmounts.length, 0, '切换对话不能卸载已固定现场');

    assert.equal(mounts.length, 2);
    assert.equal(mounts[1].context.identity.sessionId, 'session-b', '文件入口应按当前焦点建立 B 现场');
    c.window.ClawThreads.byId['thread-a'].headSessionId = 'session-a-2';
    assert.equal(scenes.selectPinnedScene('programming-helper:thread-a'), true);
    assert.equal(instanceLayer.children[0], originalHost, '选择 A 页签应恢复原文件面板实例');
    assert.equal(activations.at(-1).context.identity.sessionId, 'session-a-2', '接续后固定现场应解析到线程 head session');
    assert.equal(instanceLayer.children[0].dataset.renderedFor, 'session-a');
    assert.equal(scenes.closePinnedScene('programming-helper:thread-a'), true);
    assert.equal(unmounts.filter(host => host === originalHost).length, 1, '关闭 A 固定页签应恰好卸载 A 现场一次');
    assert.equal(unmounts.length, 2, '切换到 A 时已释放未固定的 B 现场，关闭 A 再释放 A');
    assert.equal(scenes.listPinnedScenes().length, 0);
  });
});

// ── 实例登记（ADR-0059 §4 / ADR-0060 决策 2）───────────────────────
// 钉什么：声明 binding 的容器面板由壳层登记实例——身份 = 单元 + 归属范围，
// 键创建时确定；workspace 级保活暂存、对话级跟随换对话即卸载；接续同线程
// 换会话与线程索引晚到都不重挂；取不到范围挂临时实例；shadow 隔离拿到
// 自有节点的 shadow root；面板摘除时暂存实例一并卸载。

test('工作空间级声明面板：切走暂存保活，切回原样接回，换对话不重挂', async () => {
  await withPanelHost(async ({ c, mod, _panelBody, instanceLayer, document }) => {
    const mounts = [];
    const updates = [];
    const unmounts = [];
    c.window.ClawPanels.register('ws-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'WS',
      binding: { level: 'workspace' },
      mountBody(host, context) { mounts.push(context); },
      onContextUpdate(host, context) { updates.push(context); },
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('ws-panel');
    const node = instanceLayer.children[0];
    assert.equal(mounts.length, 1);
    assert.equal('identity' in mounts[0], false, '工作空间级实例的上下文不含 identity');
    assert.equal(mounts[0].keepAlive, true);
    assert.equal(mounts[0].visible, true, 'mountBody 收到的上下文 visible 为 true');
    assert.equal(mounts[0].instanceKey, 'ws-panel@ws:programming-helper');
    assert.equal(node.parentNode, instanceLayer, '实例节点挂在实例层');

    c.window.ClawPanels.register('other', { when: { surfaces: ['chat'] }, title: () => 'o', render: () => '<div></div>' });
    mod.toggleFeaturePanel('other');
    assert.equal(unmounts.length, 0, '切走时保活实例暂存而不是卸载');
    assert.equal(node.parentNode, instanceLayer, '暂存不搬动节点：仍在实例层');
    assert.ok(node.classList.contains('is-stashed'), '暂存 = 原地隐藏（is-stashed）');
    assert.equal(updates.length, 1, '切走时可见性翻转通知一次');
    assert.equal(updates[0].visible, false, '隐藏通知先隐藏后发、visible 为 false');
    assert.ok(document.body.contains(node), '节点仍在文档里（实例层在面板内）');

    mod.toggleFeaturePanel('ws-panel');
    assert.equal(mounts.length, 1, '接回不得重挂');
    assert.equal(instanceLayer.children[0], node, '同一节点对象原样接回');
    assert.equal(unmounts.length, 0);
    assert.equal(updates.length, 2, '接回时可见性翻转再通知一次');
    assert.equal(updates[1].visible, true, '显示通知先显示后发、visible 为 true');

    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: 'session-other' });
    mod.renderFeaturePanel();
    assert.equal(mounts.length, 1, '工作空间级实例与对话无关，换对话不重挂');
    assert.equal(instanceLayer.children[0], node);
    assert.equal(updates.length, 2, '无可见性翻转不多通知');
  });
});

test('对话级跟随声明面板：换对话卸载恰好一次，回来是新实例', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer }) => {
    const mounts = [];
    const unmounted = [];
    let currentSessionId = 'session-a';
    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: currentSessionId });
    c.window.ClawThreads = {
      threads: [], byId: {},
      sessionIndex: { 'programming-helper::session-a': { threadId: 'thread-follow', title: 'A' } },
      activeConversation: null,
    };
    c.window.ClawPanels.register('follow-panel', {
      when: { surfaces: ['chat'] },
      title: () => '跟随',
      binding: { level: 'conversation' },
      mountBody(host) { mounts.push(host); },
      unmountBody(host) { unmounted.push(host); },
    });
    mod.toggleFeaturePanel('follow-panel');
    const nodeA = instanceLayer.children[0];
    assert.equal(mounts.length, 1);

    currentSessionId = 'session-b'; // 无线程索引 → 按会话认
    mod.renderFeaturePanel();
    assert.deepEqual(unmounted, [nodeA], '换对话时跟随实例卸载恰好一次');
    const nodeB = instanceLayer.children[0];
    assert.notEqual(nodeB, nodeA, '目标对话是新实例');
    assert.equal(mounts.length, 2);

    currentSessionId = 'session-a';
    mod.renderFeaturePanel();
    assert.equal(unmounted.length, 2, '切回旧对话同样先卸载当前跟随实例');
    assert.notEqual(instanceLayer.children[0], nodeA, '跟随实例不暂存，回来是全新实例');
    assert.equal(mounts.length, 3);
  });
});

test('接续换代：同线程换会话不重挂，onContextUpdate 拿到新 identity', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer }) => {
    const mounts = [];
    const updates = [];
    const unmounts = [];
    let currentSessionId = 'session-a';
    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: currentSessionId });
    c.window.ClawThreads = {
      threads: [], byId: { 'thread-cont': { threadId: 'thread-cont', headSessionId: 'session-a', title: 'C' } },
      sessionIndex: { 'programming-helper::session-a': { threadId: 'thread-cont', title: 'C' } },
      activeConversation: null,
    };
    c.window.ClawPanels.register('cont-panel', {
      when: { surfaces: ['chat'] },
      title: () => '接续',
      binding: { level: 'conversation' },
      mountBody(host) { mounts.push(host); },
      onContextUpdate(host, context) { updates.push(context); },
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('cont-panel');
    const node = instanceLayer.children[0];
    assert.equal(mounts.length, 1);

    // 接续：同一条线程换代到 session-a-2（视图切到新一代会话）
    c.window.ClawThreads.sessionIndex['programming-helper::session-a-2'] = { threadId: 'thread-cont', title: 'C' };
    currentSessionId = 'session-a-2';
    mod.renderFeaturePanel();
    assert.deepEqual(unmounts, [], '接续换代不换线程，不得重挂');
    assert.equal(mounts.length, 1);
    assert.equal(instanceLayer.children[0], node);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].identity.sessionId, 'session-a-2', 'onContextUpdate 应拿到新 identity');
    assert.equal(updates[0].instanceKey, 'cont-panel@thread:programming-helper:thread-cont');
  });
});

test('接续期间右栏跟随对话访问：运行时退役不关闭，新正文先于线程索引到达时原地更新文件现场', async () => {
  await withPanelHost(async ({ c, mod, render, panel, instanceLayer }) => {
    const visit = await c.load('public/src/modules/conversation-visit.js');
    const scenes = await c.load('public/src/modules/files-scenes.js');
    const agentId = 'programming-helper';
    const threadId = 'thread-cont';
    const identity = { agentId, sessionId: 'session-a' };
    visit.selectEditableConversation({ ...identity, threadId });
    c.window.applySessionViewPatch({ identity });
    c.window.ClawThreads.sessionIndex[`${agentId}::session-a`] = { threadId };
    const events = [];
    c.window.ClawPanels.register('files', {
      when: { surfaces: ['chat'] }, title: () => '文件',
      binding: { level: 'conversation', pin: true }, scenes: scenes.filesSceneCapability,
      mountBody(host, context) { events.push(['mount', context.identity]); },
      onContextUpdate(host, context) { events.push(['update', context.identity]); },
      unmountBody() { events.push(['unmount']); },
      onClose() { events.push(['close']); },
    });
    render();
    mod.toggleFeaturePanel('files');
    const node = instanceLayer.children[0];
    c.window.currentRuntimeAgentId = '';
    render();
    assert.equal(panel.classList.contains('open'), true);
    mod.renderFeaturePanel(); // 独立的面板刷新也不能切换为临时实例
    assert.deepEqual(events, [['mount', identity]]);

    const successor = { agentId, sessionId: 'session-b' };
    c.window.applySessionViewPatch({ identity: successor });
    render();
    assert.deepEqual(events, [['mount', identity], ['update', successor]]);
    c.window.currentRuntimeAgentId = 'runtime-b';
    c.window.ClawThreads.sessionIndex[`${agentId}::session-b`] = { threadId };
    render();
    mod.renderFeaturePanel();
    assert.equal(instanceLayer.children[0], node);
    assert.deepEqual(events, [['mount', identity], ['update', successor]]);

    // 固定当前页签；第二次接续时线程列表还停在上一代。
    c.window.ClawThreads.byId[threadId] = { threadId, headSessionId: successor.sessionId };
    await scenes.pinCurrentScene();
    c.window.currentRuntimeAgentId = '';
    const third = { agentId, sessionId: 'session-c' };
    c.window.applySessionViewPatch({ identity: third });
    render();
    assert.deepEqual(events.at(-1), ['update', third]);
    assert.equal(instanceLayer.children[0], node);
    visit.closeConversationVisit();
    c.window.currentRuntimeAgentId = '';
    render({ surface: 'workspace' });
    assert.equal(panel.classList.contains('open'), false);
  });
});

test('有设置绑定的插件在运行时退役后仍按当前对话请求设置，不重挂到工作空间', async () => {
  await withPanelHost(async ({ c, mod, render }) => {
    const visit = await c.load('public/src/modules/conversation-visit.js');
    const agentId = 'programming-helper';
    const sessionId = 'session-current';
    visit.selectEditableConversation({ agentId, sessionId, threadId: 't1' });
    c.window.location = new URL('http://localhost/');
    const url = '/plugins/probe/index.js';
    const scopes = [];
    c.window.ClawHost.panels.declare('probe', {
      title: 'Probe', when: { agentIds: [agentId] }, pluginSettings: { packageName: 'probe', digest: 'abc' },
    }, { pluginId: 'probe', url });
    await c.window.ClawHost.activatePlugin('probe', {
      id: 'probe', mount() {}, unmount() {},
      panels: { probe: { mountBody(host, context) {
        const request = new URL(context.pluginRequestUrl('/protoclaw/plugin_settings'), c.window.location.href);
        scopes.push(request.searchParams.get('sessionId'));
      } } },
    }, url);
    render();
    mod.toggleFeaturePanel('probe');
    c.window.currentRuntimeAgentId = '';
    render();
    mod.renderFeaturePanel();
    assert.deepEqual(scopes, [sessionId]);
    c.window.applySessionViewPatch({ identity: { agentId, sessionId: 'session-next' } });
    render();
    assert.deepEqual(scopes, [sessionId, 'session-next'], '新会话仍按自身地址重新绑定插件设置');
    visit.closeConversationVisit();
  });
});

test('线程索引晚到：不重挂，面板拿到的实例键不变', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer }) => {
    const mounts = [];
    const updates = [];
    const unmounts = [];
    let currentSessionId = 'session-late';
    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: currentSessionId });
    c.window.ClawThreads = { threads: [], byId: {}, sessionIndex: {}, activeConversation: null };
    c.window.ClawPanels.register('late-panel', {
      when: { surfaces: ['chat'] },
      title: () => '晚到',
      binding: { level: 'conversation' },
      mountBody(host, context) { mounts.push(context); },
      onContextUpdate(host, context) { updates.push(context); },
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('late-panel');
    const node = instanceLayer.children[0];
    const initialKey = mounts[0].instanceKey;
    assert.equal(initialKey, 'late-panel@session:programming-helper:session-late', '创建时线程索引没跟上，键按会话');

    c.window.ClawThreads.sessionIndex['programming-helper::session-late'] = { threadId: 'thread-late', title: 'L' };
    mod.renderFeaturePanel();
    assert.deepEqual(unmounts, [], '线程索引晚到不得重挂（会话相同判同一实例）');
    assert.equal(mounts.length, 1);
    assert.equal(instanceLayer.children[0], node);
    assert.equal(updates.length, 0, '上下文无实际变化（键与 identity 都没变）不得多通知');
    assert.equal(mounts[0].instanceKey, initialKey, 'R5：实例键存活期间不变');
  });
});

test('没有当前对话：临时实例可挂载，对话出现后按新实例处理', async () => {  await withPanelHost(async ({ c, mod, _panelBody }) => {
    const mounts = [];
    const unmounts = [];
    let view = null;
    c.window.getCurrentSessionViewIdentity = () => view;
    c.window.ClawPanels.register('tmp-panel', {
      when: { surfaces: ['chat'] },
      title: () => '临时',
      binding: { level: 'conversation' },
      mountBody(host, context) { mounts.push(context); },
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('tmp-panel');
    assert.equal(mounts.length, 1);
    assert.equal('identity' in mounts[0], false, '取不到范围时上下文不含 identity');
    assert.equal(mounts[0].keepAlive, false, '临时实例不保活');
    assert.equal(mounts[0].instanceKey, 'tmp-panel@pending', '临时实例用保留形式键');

    view = { agentId: 'programming-helper', sessionId: 'session-t' };
    c.window.ClawThreads = {
      threads: [], byId: {},
      sessionIndex: { 'programming-helper::session-t': { threadId: 'thread-t', title: 'T' } },
      activeConversation: null,
    };
    mod.renderFeaturePanel();
    assert.deepEqual(unmounts, [1], '范围出现后临时实例被卸载');
    assert.equal(mounts.length, 2, '按新实例挂载');
    assert.equal(mounts[1].instanceKey, 'tmp-panel@thread:programming-helper:thread-t');
  });
});

test('shadow 隔离的声明面板拿到自有节点的 shadow root，节点带 data-panel-instance', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer, document }) => {
    enableAttachShadow(document);
    let received = null;
    let mountCount = 0;
    c.window.ClawPanels.register('shad', {
      when: { surfaces: ['chat'] },
      title: () => '隔离',
      binding: { level: 'workspace' },
      isolation: 'shadow',
      mountBody(bodyEl) { received = bodyEl; mountCount += 1; },
    });
    mod.toggleFeaturePanel('shad');
    assert.ok(received, 'mountBody 应被调用');
    const host = instanceLayer.children.find((child) => child.shadowRoot === received);
    assert.ok(host, 'mountBody 收到的应是自有节点的 shadow root（R7）');
    assert.ok(host.className.includes('feature-panel-instance'));
    assert.equal(host.dataset.panelInstance, 'shad@ws:programming-helper');
    mod.toggleFeaturePanel('shad');
    mod.toggleFeaturePanel('shad');
    assert.equal(mountCount, 1, 'workspace 级声明面板接回不重挂');
    assert.equal(instanceLayer.children.find((child) => child.shadowRoot === received), host);
  });
});

test('隔离声明面板的四个回调拿到同一个 shadow root（F5）', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer, document }) => {
    enableAttachShadow(document);
    const mountBodies = [];
    const updateBodies = [];
    const navigateBodies = [];
    let currentSessionId = 'session-a';
    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: currentSessionId });
    c.window.ClawPanels.register('ws-shadow', {
      when: { surfaces: ['chat'] },
      title: () => '隔离',
      binding: { level: 'workspace' },
      isolation: 'shadow',
      opens: ['note'],
      mountBody(bodyEl) { mountBodies.push(bodyEl); },
      onContextUpdate(bodyEl) { updateBodies.push(bodyEl); },
      onNavigate(bodyEl) { navigateBodies.push(bodyEl); return true; },
    });
    mod.toggleFeaturePanel('ws-shadow');
    assert.equal(mountBodies.length, 1);
    const mountBody = mountBodies[0];

    // 原地更新（换对话不换实例）：workspace 级上下文不含会话，内容无变化不回调
    currentSessionId = 'session-b';
    mod.renderFeaturePanel();
    assert.equal(updateBodies.length, 0, 'workspace 级换对话上下文无变化，不得多通知');

    // 暂存接回（切走再切回）：暂存通知 visible:false、接回通知 visible:true
    const contexts = [];
    c.window.ClawPanels.get('ws-shadow').onContextUpdate = (bodyEl, context) => contexts.push({ bodyEl, visible: context.visible });
    c.window.ClawPanels.register('stayer', { when: { surfaces: ['chat'] }, title: () => 's', render: () => '<div></div>' });
    mod.toggleFeaturePanel('stayer');
    mod.toggleFeaturePanel('ws-shadow');
    assert.deepEqual(contexts.map((x) => x.visible), [false, true], '暂存与接回各通知一次 visible 翻转');
    assert.equal(contexts.every((x) => x.bodyEl === mountBody), true, '翻转通知也拿同一节点');

    // 打开请求导航
    const request = { type: 'note', identity: { agentId: 'programming-helper', sessionId: 'session-b' }, target: { path: 'x' } };
    const result = await mod.openPanelRequest(request);
    assert.deepEqual(result, { ok: true, panelId: 'ws-shadow' });

    // mountBody、接回通知、onNavigate 拿到同一对象，且是包装元素的 shadow root
    assert.ok(mountBody === contexts[0].bodyEl, '暂存通知的节点应与 mountBody 一致');
    assert.ok(mountBody === contexts[1].bodyEl, '接回通知的节点应与 mountBody 一致');
    assert.ok(mountBody === navigateBodies[0], 'onNavigate 的节点应与 mountBody 一致');
    const host = instanceLayer.children.find((child) => child.shadowRoot === mountBody);
    assert.ok(host, '回调拿到的应是包装元素的 shadow root');
    assert.equal(host.dataset.panelInstance, 'ws-shadow@ws:programming-helper');
  });
});

test('工作空间级临时实例离开时卸载，不滞留暂存区（F6）', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer, _document }) => {
    const mounts = [];
    const unmounts = [];
    let hostResolved = false;
    c.window.getCurrentHostAgentRecord = () => (hostResolved ? { id: 'programming-helper' } : null);
    c.window.focusedAgentId = hostResolved ? 'programming-helper' : '';
    c.window.ClawPanels.register('ws-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'WS',
      binding: { level: 'workspace' },
      mountBody(host, context) { mounts.push(context); },
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('ws-panel');
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].instanceKey, 'ws-panel@pending', '取不到工作空间时挂临时实例');

    // 工作空间出现：临时实例卸载恰好一次，正式实例新建
    const node = instanceLayer.children[0];
    hostResolved = true;
    c.window.focusedAgentId = 'programming-helper';
    mod.renderFeaturePanel();
    assert.deepEqual(unmounts, [1], '临时实例应卸载而不是滞留暂存区');
    assert.equal(mounts.length, 2, '范围出现后按新实例新建');
    assert.equal(mounts[1].instanceKey, 'ws-panel@ws:programming-helper');
    const formalNode = instanceLayer.children.find((child) => child !== node);
    assert.ok(formalNode, '正式实例节点在实例层');

    // 正式实例切走暂存、切回接回：仍然只有这一个实例
    c.window.ClawPanels.register('stayer', { when: { surfaces: ['chat'] }, title: () => 's', render: () => '<div></div>' });
    mod.toggleFeaturePanel('stayer');
    assert.equal(unmounts.length, 1, '正式实例保活暂存');
    assert.equal(formalNode.parentNode, instanceLayer, '暂存不搬动节点');
    assert.ok(formalNode.classList.contains('is-stashed'), '暂存 = 原地隐藏');
    mod.toggleFeaturePanel('ws-panel');
    assert.equal(mounts.length, 2, '接回不重挂');
    assert.deepEqual(unmounts, [1], '全程只有临时实例被卸载一次');
  });
});

test('面板被摘除时，暂存实例也被卸载（R9）', async () => {  await withPanelHost(async ({ c, mod, instanceLayer, document }) => {    const unmounts = [];
    c.window.ClawPanels.register('gone-panel', {
      when: { surfaces: ['chat'] },
      title: () => '将摘除',
      binding: { level: 'workspace' },
      mountBody() {},
      unmountBody() { unmounts.push(1); },
    });
    c.window.ClawPanels.register('stayer', { when: { surfaces: ['chat'] }, title: () => 's', render: () => '<div></div>' });
    mod.toggleFeaturePanel('gone-panel');
    const node = instanceLayer.children[0];
    mod.toggleFeaturePanel('stayer'); // gone-panel 暂存
    assert.ok(document.body.contains(node));
    assert.equal(unmounts.length, 0);
    c.window.ClawHost.panels.unregister('gone-panel');
    assert.deepEqual(unmounts, [1], '摘除钩子应卸载暂存实例');
    assert.equal(document.body.contains(node), false, '暂存节点应从实例层移除');
  });
});

test('摘除只波及被摘那份注册的工作空间：A 退场时 B 里打开的 P 与实例都还在（F1）', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer, render }) => {
    const unmounts = [];
    // P 是一个按工作空间钉版本的懒面板：A、B 各一条声明，各接自己的真实现。
    c.window.ClawHost.panels.declare('scoped-p', { title: 'P', when: { agentIds: ['agent-a'] } }, { pluginId: 'scoped', url: '/plugins/scoped/a.js' });
    c.window.ClawHost.panels.declare('scoped-p', { title: 'P', when: { agentIds: ['agent-b'] } }, { pluginId: 'scoped', url: '/plugins/scoped/b.js' });
    const impl = {
      id: 'scoped', mount() {}, unmount() {},
      panels: { 'scoped-p': { binding: { level: 'workspace' }, mountBody() {}, unmountBody() { unmounts.push(1); } } },
    };
    await c.window.ClawHost.activatePlugin('scoped', impl, '/plugins/scoped/a.js');
    await c.window.ClawHost.activatePlugin('scoped', impl, '/plugins/scoped/b.js');

    const focusWorkspace = (agentId) => {
      c.window.focusedAgentId = agentId;
      c.window.getCurrentHostAgentRecord = () => ({ id: agentId });
    };

    // A 里打开 P → 建 A 的实例；切到 B 再打开 P → A 实例暂存、建 B 实例
    // （ADR-0067：打开状态按页面归属，B 要自己打开一次）
    focusWorkspace('agent-a');
    render();
    mod.toggleFeaturePanel('scoped-p');
    assert.equal(instanceLayer.children.length, 1, 'A 的实例已登记');
    focusWorkspace('agent-b');
    render();
    mod.toggleFeaturePanel('scoped-p');
    // A 的实例暂存保活（仍在实例层）+ B 新实例：两个节点并存
    assert.equal(instanceLayer.children.length, 2, 'A 的实例暂存，B 另建一个');
    assert.ok(Array.from(instanceLayer.children).some((node) => node.dataset.panelInstance.includes('agent-a')
      && node.classList.contains('is-stashed')), 'A 的实例进入暂存态');
    assert.equal(c.window.activeFeaturePanel, 'scoped-p', 'B 里 P 保持打开');
    const bInstanceKey = Array.from(instanceLayer.children)
      .map((node) => node.dataset.panelInstance)
      .find((key) => key.includes('agent-b'));
    assert.ok(bInstanceKey, 'B 的实例已登记');
    unmounts.length = 0;

    // A 的声明退场（同时把该工作空间的实例与真实现摘除）
    c.window.ClawHost.panels.undeclare('scoped-p', ['agent-a']);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const keysAfter = Array.from(instanceLayer.children).map((node) => node.dataset.panelInstance);
    assert.ok(keysAfter.every((key) => !key.includes('agent-a')), 'A 的实例已释放');
    assert.ok(keysAfter.includes(bInstanceKey), 'B 的实例仍在');
    assert.equal(c.window.activeFeaturePanel, 'scoped-p', 'B 里打开着的 P 不被关闭（当前工作空间是 B）');
    assert.equal(unmounts.length, 1, '只卸载了 A 那一个实例');
  });
});

test('裸键面板（没有工作空间维度）摘除行为与原来一致：实例全清、打开则关闭（F1）', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer }) => {
    const unmounts = [];
    c.window.ClawPanels.register('plain-hosted', {
      when: { surfaces: ['chat'] },
      title: () => 'P',
      binding: { level: 'workspace' },
      mountBody() {},
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('plain-hosted');
    assert.equal(c.window.activeFeaturePanel, 'plain-hosted');
    assert.equal(instanceLayer.children.length, 1);

    // 内置 / APP 插件路径：裸键注册，摘除钩子收到空串 → 与原来完全一致
    c.window.ClawHost.panels.unregister('plain-hosted');
    assert.deepEqual(unmounts, [1], '实例已卸载');
    assert.equal(instanceLayer.children.length, 0, '实例层已清空');
    assert.equal(c.window.activeFeaturePanel, null, '当前打开的面板被关闭');
  });
});

test('visible 通知序列：打开、切走、切回、关闭右栏、再打开', async () => {
  await withPanelHost(async ({ c, mod, _instanceLayer }) => {
    const updates = [];
    c.window.ClawPanels.register('ws-vis', {
      when: { surfaces: ['chat'] },
      title: () => 'V',
      binding: { level: 'workspace' },
      mountBody(host, context) { updates.push({ phase: 'mount', visible: context.visible }); },
      onContextUpdate(host, context) { updates.push({ phase: 'update', visible: context.visible }); },
      unmountBody() { updates.push({ phase: 'unmount' }); },
    });
    c.window.ClawPanels.register('stayer', { when: { surfaces: ['chat'] }, title: () => 's', render: () => '<div></div>' });

    mod.toggleFeaturePanel('ws-vis'); // 打开
    mod.toggleFeaturePanel('stayer'); // 切走
    mod.toggleFeaturePanel('ws-vis'); // 切回
    mod.toggleFeaturePanel('ws-vis'); // 关闭右栏（同面板再 toggle）
    mod.toggleFeaturePanel('ws-vis'); // 再打开
    assert.deepEqual(updates, [
      { phase: 'mount', visible: true },
      { phase: 'update', visible: false }, // 切走：先隐藏再通知
      { phase: 'update', visible: true }, // 切回：先显示再通知
      { phase: 'update', visible: false }, // 关闭右栏：隐藏
      { phase: 'update', visible: true }, // 再打开：接回
    ], '每步可见性翻转各通知一次，无翻转不多通知，全程不卸载');
  });
});

test('离开入口清单：字符串面板接管与关闭右栏都不卸载工作空间级实例', async () => {
  await withPanelHost(async ({ c, mod, panelBody, instanceLayer, document }) => {
    const unmounts = [];
    c.window.ClawPanels.register('ws-leave', {
      when: { surfaces: ['chat'] },
      title: () => 'L',
      binding: { level: 'workspace' },
      mountBody() {},
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('ws-leave');
    const node = instanceLayer.children[0];

    // 入口 1：切到字符串面板（innerHTML 接管 body）
    c.window.ClawPanels.register('plain', { when: { surfaces: ['chat'] }, title: () => 'p', render: () => '<div>plain</div>' });
    mod.toggleFeaturePanel('plain');
    assert.deepEqual(unmounts, [], '字符串面板接管不得卸载保活实例');
    assert.ok(document.body.contains(node) && node.classList.contains('is-stashed'), '节点仍在文档且处于隐藏态');
    assert.equal(node.parentNode, instanceLayer, '隐藏 = 原地在实例层，不搬动');
    assert.match(panelBody.innerHTML, /plain/, 'body 已被字符串内容接管且可见');

    // 入口 2：关闭右栏（同面板再 toggle）
    mod.toggleFeaturePanel('plain');
    assert.deepEqual(unmounts, [], '关闭右栏不得卸载保活实例');
    assert.ok(node.classList.contains('is-stashed'), '关闭后仍处隐藏态');

    // 再打开右栏回到该面板：同一实例接回
    mod.toggleFeaturePanel('ws-leave');
    assert.deepEqual(unmounts, [], '接回不卸载');
    assert.equal(instanceLayer.children[0], node, '同一节点对象');
    assert.ok(!node.classList.contains('is-stashed'), '接回后取消隐藏');
  });
});

test('隐藏保活区已退役：页面不出现 scene-stash，body 与实例层互斥可见', async () => {
  await withPanelHost(async ({ c, mod, _panelBody, instanceLayer, document }) => {
    c.window.ClawPanels.register('ws-mutex', {
      when: { surfaces: ['chat'] },
      title: () => 'M',
      binding: { level: 'workspace' },
      mountBody() {},
      unmountBody() {},
    });
    c.window.ClawPanels.register('legacy', { when: { surfaces: ['chat'] }, title: () => 'l', mountBody() {}, unmountBody() {} });

    mod.toggleFeaturePanel('ws-mutex');
    const _node = instanceLayer.children[0];
    const stage = document.querySelector('.feature-panel-stage');
    assert.ok(stage, '舞台容器存在');
    assert.ok(document.getElementById('feature-panel-scene-stash') === null, '不再出现隐藏保活区');
    assert.ok(instanceLayer.classList.contains('is-active'), '声明实例在位：实例层可见');
    assert.ok(stage.classList.contains('has-instance'), '舞台标记实例在位（CSS 据此隐藏 body）');
    assert.equal(instanceLayer.getAttribute('aria-hidden'), null, '有在位实例时实例层不得标记 aria-hidden');

    mod.toggleFeaturePanel('legacy');
    assert.ok(!instanceLayer.classList.contains('is-active'), '未声明面板在位：实例层隐藏');
    assert.ok(!stage.classList.contains('has-instance'), 'body 恢复可见');
    assert.equal(instanceLayer.getAttribute('aria-hidden'), 'true', '无在位实例时实例层标记 aria-hidden');
    assert.ok(document.getElementById('feature-panel-scene-stash') === null);

    mod.toggleFeaturePanel('ws-mutex');
    assert.equal(instanceLayer.getAttribute('aria-hidden'), null, '接回后 aria-hidden 随显示状态移除');
  });
});

test('浮层场景：切走切回与关闭再打开，实例节点同一且 mountBody 只调一次', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer }) => {
    const mounts = [];
    const unmounts = [];
    // 浮层（ADR-0058）持有的就是面板内的同一个 DOM 节点；壳层的义务是
    // 切走/关闭时节点不销毁、不搬动，浮层因此一直存活。这里钉壳层行为。
    c.window.ClawPanels.register('ws-float', {
      when: { surfaces: ['chat'] },
      title: () => 'F',
      binding: { level: 'workspace' },
      mountBody() { mounts.push(1); },
      unmountBody() { unmounts.push(1); },
    });
    c.window.ClawPanels.register('stayer', { when: { surfaces: ['chat'] }, title: () => 's', render: () => '<div></div>' });

    mod.toggleFeaturePanel('ws-float');
    const node = instanceLayer.children[0];
    mod.toggleFeaturePanel('stayer');
    mod.toggleFeaturePanel('ws-float'); // 切走再切回
    assert.deepEqual(mounts, [1]);
    assert.deepEqual(unmounts, []);
    assert.equal(instanceLayer.children[0], node, '切走切回后同一节点（浮层继续存活）');

    mod.toggleFeaturePanel('ws-float'); // 关闭右栏
    mod.toggleFeaturePanel('ws-float'); // 再打开
    assert.deepEqual(mounts, [1], '关闭再打开仍不重挂');
    assert.deepEqual(unmounts, []);
    assert.equal(instanceLayer.children[0], node, '同一节点对象');
  });
});

// ── 跨结构收回（leaveInPlaceContent）与旧现场实例路径退役 ────────────
// 钉什么：在位内容可能来自旧结构（未声明面板的在位容器）或登记表（声明
// 面板），任何清空 body 的路径都要把两边一并收回——只收一边会让 unmountBody
// 拖到未来某次切换才被补调用，期间定时器和订阅都在跑。未声明面板 overlay
// 返回的 instanceKey / keepAlive 被忽略（实例身份只由壳层计算）。

test('未声明容器在位切到声明面板：前者的 unmountBody 当下恰好一次', async () => {
  await withPanelHost(async ({ c, mod, _panelBody, instanceLayer }) => {
    const legacyUnmounts = [];
    c.window.ClawPanels.register('legacy-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'legacy',
      mountBody() {},
      unmountBody() { legacyUnmounts.push(1); },
    });
    c.window.ClawPanels.register('bound-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'bound',
      binding: { level: 'workspace' },
      mountBody() {},
      unmountBody() {},
    });
    mod.toggleFeaturePanel('legacy-panel');
    assert.equal(legacyUnmounts.length, 0);
    mod.toggleFeaturePanel('bound-panel');
    assert.deepEqual(legacyUnmounts, [1], '切换当下必须卸载旧结构的在位容器');
    assert.ok(instanceLayer.children.length > 0, '声明面板随后正常挂载');
  });
});

test('声明容器在位切到未声明面板：前者的 unmountBody 当下恰好一次', async () => {
  await withPanelHost(async ({ c, mod }) => {
    const boundUnmounts = [];
    const legacyMounts = [];
    c.window.ClawPanels.register('bound-follow', {
      when: { surfaces: ['chat'] },
      title: () => 'bound',
      binding: { level: 'conversation' }, // 跟随实例不保活，切走即卸载
      mountBody() {},
      unmountBody() { boundUnmounts.push(1); },
    });
    c.window.ClawPanels.register('legacy-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'legacy',
      mountBody() { legacyMounts.push(1); },
      unmountBody() {},
    });
    mod.toggleFeaturePanel('bound-follow');
    assert.equal(boundUnmounts.length, 0);
    mod.toggleFeaturePanel('legacy-panel');
    assert.deepEqual(boundUnmounts, [1], '切走时跟随实例卸载恰好一次');
    assert.deepEqual(legacyMounts, [1], '未声明面板随后正常挂载');
  });
});

test('字符串面板在位切到未声明的隔离容器面板：共用容器先清空旧内容', async () => {
  await withPanelHost(async ({ c, mod, panelBody, document }) => {
    enableAttachShadow(document, panelBody);
    const legacyMounts = [];
    c.window.ClawPanels.register('string-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'string',
      render: () => '<div>old-content</div>',
    });
    c.window.ClawPanels.register('legacy-shadow', {
      when: { surfaces: ['chat'] },
      title: () => 'legacy-shadow',
      isolation: 'shadow',
      mountBody(host) { legacyMounts.push(host); },
      unmountBody() {},
    });
    mod.toggleFeaturePanel('string-panel');
    assert.ok(panelBody.children.length > 0, '字符串面板内容已在共用容器里');
    mod.toggleFeaturePanel('legacy-shadow');
    assert.equal(legacyMounts.length, 1);
    assert.equal(panelBody.children.length, 1, '共用容器里只有新面板的包装元素');
    assert.equal(panelBody.children[0].className, 'feature-panel-shadow-host', '新面板的 shadow host 是唯一子节点');
  });
});

test('声明容器在位切到字符串面板：前者的 unmountBody 当下恰好一次', async () => {
  await withPanelHost(async ({ c, mod }) => {
    const boundUnmounts = [];
    c.window.ClawPanels.register('bound-follow', {
      when: { surfaces: ['chat'] },
      title: () => 'bound',
      binding: { level: 'conversation' },
      mountBody() {},
      unmountBody() { boundUnmounts.push(1); },
    });
    c.window.ClawPanels.register('string-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'string',
      render: () => '<div>plain</div>',
    });
    mod.toggleFeaturePanel('bound-follow');
    mod.toggleFeaturePanel('string-panel');
    assert.deepEqual(boundUnmounts, [1], 'innerHTML 路径接管前必须先卸载声明容器');
  });
});

test('未声明面板 overlay 返回的 instanceKey 与 keepAlive 被忽略', async () => {
  await withPanelHost(async ({ c, mod, _panelBody }) => {
    const contexts = [];
    c.window.ClawPanels.register('legacy-scene', {
      when: { surfaces: ['chat'] },
      title: () => 'legacy-scene',
      scenes: {
        overlayContext(base) {
          return { ...base, instanceKey: 'legacy-key', keepAlive: true, identity: { agentId: 'a', sessionId: 's' } };
        },
      },
      mountBody(host, context) { contexts.push(context); },
    });
    mod.toggleFeaturePanel('legacy-scene');
    assert.equal(contexts.length, 1);
    assert.equal('instanceKey' in contexts[0], false, '实例键由壳层计算，overlay 的 instanceKey 被忽略');
    assert.equal('keepAlive' in contexts[0], false, '寿命由归属范围决定，overlay 的 keepAlive 被忽略');
    assert.deepEqual(contexts[0].identity, { agentId: 'a', sessionId: 's' }, '其余 overlay 字段照常合流');
  });
});

test('线程索引短暂查不到：记录保留线程号，之后接续不重挂', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer }) => {
    const mounts = [];
    const updates = [];
    const unmounts = [];
    let currentSessionId = 'session-a';
    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: currentSessionId });
    const sessionIndex = { 'programming-helper::session-a': { threadId: 'thread-t', title: 'T' } };
    c.window.ClawThreads = {
      threads: [], byId: { 'thread-t': { threadId: 'thread-t', headSessionId: 'session-a', title: 'T' } },
      sessionIndex, activeConversation: null,
    };
    c.window.ClawPanels.register('flaky-panel', {
      when: { surfaces: ['chat'] },
      title: () => 'flaky',
      binding: { level: 'conversation' },
      mountBody(host) { mounts.push(host); },
      onContextUpdate(host, context) { updates.push(context); },
      unmountBody() { unmounts.push(1); },
    });
    mod.toggleFeaturePanel('flaky-panel');
    const node = instanceLayer.children[0];
    assert.equal(mounts.length, 1);

    // 同一会话的轮询渲染，线程索引短暂查不到：仍判同一实例，不得重挂
    delete sessionIndex['programming-helper::session-a'];
    mod.renderFeaturePanel();
    assert.deepEqual(unmounts, [], '同会话查不到线程号仍判同一实例');
    assert.equal(mounts.length, 1);
    assert.equal(instanceLayer.children[0], node);

    // 接续：同线程换代。若上一步把记录里的线程号丢了，这里会被误判成换实例
    sessionIndex['programming-helper::session-a'] = { threadId: 'thread-t', title: 'T' };
    sessionIndex['programming-helper::session-a-2'] = { threadId: 'thread-t', title: 'T' };
    currentSessionId = 'session-a-2';
    mod.renderFeaturePanel();
    assert.deepEqual(unmounts, [], '记录线程号保留后，接续（同线程换会话）不得重挂');
    assert.equal(mounts.length, 1);
    assert.equal(updates.length, 1, '索引短暂查不到时不重复通知，接续换代通知恰好一次');
    assert.equal(updates[0].identity.sessionId, 'session-a-2');
  });
});


test('按打开请求跳到已固定的对话：接回同一实例并投递导航', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer, _document }) => {
    const scenes = await c.load('public/src/modules/files-scenes.js');
    const navigations = [];
    const unmounts = [];
    let currentSessionId = 'session-a';
    c.window.getCurrentSessionViewIdentity = () => ({ agentId: 'programming-helper', sessionId: currentSessionId });
    c.window.ClawThreads = {
      threads: [], byId: { 'thread-a': { threadId: 'thread-a', headSessionId: 'session-a', title: 'A' } },
      sessionIndex: { 'programming-helper::session-a': { threadId: 'thread-a', title: 'A' } },
      activeConversation: null,
    };
    c.window.ClawPanels.register('files', {
      when: { surfaces: ['chat'] },
      title: () => '文件',
      binding: { level: 'conversation', pin: true },
      opens: ['file'],
      scenes: scenes.filesSceneCapability,
      mountBody() {},
      unmountBody() { unmounts.push(1); },
      onNavigate(host, request) { navigations.push({ host, request }); },
    });
    mod.toggleFeaturePanel('files');
    const originalHost = instanceLayer.children[0];
    await scenes.pinCurrentScene();
    currentSessionId = 'session-b';
    scenes.selectCurrentScene(); // 切到 B 的跟随实例，A 暂存原地留在首位
    // 在位节点是最后追加的 B
    assert.notEqual(instanceLayer.children[instanceLayer.children.length - 1], originalHost);
    assert.ok(originalHost.classList.contains('is-stashed'), 'A 暂存 = 原地隐藏');

    // 接续换代后按新 head 请求 A 现场（文件请求改投新 head）
    c.window.ClawThreads.byId['thread-a'].headSessionId = 'session-a-2';
    c.window.ClawThreads.sessionIndex['programming-helper::session-a-2'] = { threadId: 'thread-a', title: 'A' };
    const request = { type: 'file', identity: { agentId: 'programming-helper', sessionId: 'session-a-2' }, target: { path: 'src/x.ts' } };
    const result = await mod.openPanelRequest(request);
    assert.deepEqual(result, { ok: true, panelId: 'files' });
    assert.equal(instanceLayer.children[0], originalHost, '应接回 A 的固定实例');
    assert.deepEqual(unmounts, [1], '只有 B 的跟随实例被卸载');
    assert.deepEqual(navigations, [{ host: originalHost, request }], '导航投给接回的实例');
  });
});

test('切工作空间时同一面板的另一版本实现接管正文（P5F-R3 失败 1）', async () => {
  // 同一个面板 id 在两个工作空间各钉一版（url 不同）。打开状态下切走再切回时，
  // 编排层必须为当前工作空间换装对应的实现——只按面板 id 复用已挂载容器会让正文
  // 永远停在先挂那一版（历史现象：切回后正文仍是上一个工作空间的版本）。
  // ADR-0067 后打开状态按页面归属：每个工作空间各自打开一次，切回时按该页面的
  // 记录仍在打开态，正文换装语义不变。
  await withPanelHost(async ({ c, mod, render }) => {
    const log = [];
    const URL_A = '/plugins/demo/1.0.0/index.js';
    const URL_B = '/plugins/demo/1.1.0/index.js';
    c.window.ClawHost.panels.declare('demo-panel', { title: 'P', when: { agentIds: ['agent-a'] } },
      { pluginId: 'demo', url: URL_A });
    c.window.ClawHost.panels.declare('demo-panel', { title: 'P', when: { agentIds: ['agent-b'] } },
      { pluginId: 'demo', url: URL_B });
    const impl = (version) => ({
      id: 'demo', mount() {}, unmount() {},
      panels: {
        'demo-panel': {
          mountBody(body) { log.push(`mount:${version}`); body.innerHTML = `<div>VERSION ${version}</div>`; },
          unmountBody() { log.push(`unmount:${version}`); },
        },
      },
    });
    await c.window.ClawHost.activatePlugin('demo', impl('1.0.0'), URL_A);
    await c.window.ClawHost.activatePlugin('demo', impl('1.1.0'), URL_B);

    const focusWorkspace = (agentId) => {
      c.window.focusedAgentId = agentId;
      c.window.getCurrentHostAgentRecord = () => ({ id: agentId });
    };

    focusWorkspace('agent-a');
    render();
    mod.toggleFeaturePanel('demo-panel');
    assert.deepEqual(log, ['mount:1.0.0'], 'A 里打开用的是 A 的版本');

    // 切到 B 并在 B 打开：正文必须换成 B 的版本
    focusWorkspace('agent-b');
    render();
    mod.toggleFeaturePanel('demo-panel');
    assert.deepEqual(log, ['mount:1.0.0', 'unmount:1.0.0', 'mount:1.1.0'],
      '切到 B 时先卸载 A 的容器、再挂 B 的实现');

    // 切回 A（A 的页面记录仍是打开）：正文换回 A 的版本
    focusWorkspace('agent-a');
    render();
    assert.deepEqual(log, ['mount:1.0.0', 'unmount:1.0.0', 'mount:1.1.0', 'unmount:1.1.0', 'mount:1.0.0'],
      '切回 A 时正文换回 A 的实现');

    // 同一工作空间内的重渲染不重复挂载（既有语义不变）
    mod.renderFeaturePanel();
    assert.equal(log.length, 5, '同版本重渲染仍是 no-op');
  });
});

test('容器面板打开时 mountBody 收到 body 容器与 panelId，轮询重渲染不重复挂载', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    const log = [];
    registerContainerPanels(c, log);
    mod.toggleFeaturePanel('island');
    assert.equal(log.join(','), 'mount:island');
    assert.equal(panelBody.innerHTML, '<div data-island></div>',
      'body DOM 由 mountBody 全权构建');
    // 轮询触发的重渲染（同面板）：mountBody 不再调用，DOM 不被触碰
    mod.renderFeaturePanel();
    mod.renderFeaturePanel();
    assert.equal(log.join(','), 'mount:island', '重渲染不得重复挂载或卸载');
    assert.equal(panelBody.innerHTML, '<div data-island></div>',
      '重渲染不得触碰容器面板的 DOM');
  });
});

test('容器面板切换到字符串面板：unmountBody 先清理，body 随后被 render HTML 接管', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    const log = [];
    registerContainerPanels(c, log);
    mod.toggleFeaturePanel('island');
    mod.toggleFeaturePanel('plain');
    assert.equal(log.join(','), 'mount:island,unmount',
      '切换时容器面板必须收到 unmountBody（innerHTML 路径会销毁其 DOM，先给清理机会）');
    // 容器无留白契约：字符串面板内容由宿主包在 .feature-panel-content 内容层
    assert.equal(panelBody.innerHTML,
      '<div class="feature-panel-content"><div data-plain></div></div>');
  });
});

test('fullBleed 字符串面板不吃内容层包装（自带边距设计的全幅面板）', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    c.window.ClawPanels.register('edge', {
      when: { surfaces: ['chat'] },
      title: () => '全幅',
      fullBleed: true,
      render: () => '<div data-edge></div>',
    });
    mod.toggleFeaturePanel('edge');
    assert.equal(panelBody.innerHTML, '<div data-edge></div>',
      'fullBleed 面板直接占用 body，不包 .feature-panel-content');
  });
});

test('容器面板关闭：unmountBody 被调用，body 收回回空态', async () => {
  await withPanelHost(async ({ c, mod, panelBody, panel }) => {
    const log = [];
    registerContainerPanels(c, log);
    mod.toggleFeaturePanel('island');
    mod.toggleFeaturePanel('island');
    assert.equal(log.join(','), 'mount:island,unmount');
    // 容器无留白契约：关闭后 body 由宿主空态接管（空态经内容层展示）。
    // 面板 DOM 必须清除。
    assert.match(panelBody.innerHTML, /^<div class="feature-panel-content">/,
      '关闭后宿主收回容器，body 只余空态内容层');
    assert.equal(panelBody.innerHTML.includes('data-island'), false, '容器面板 DOM 必须被清除');
    assert.equal(panel.classList.contains('open'), false);
  });
});

test('容器面板卸载只移除面板自己的节点，共用的 feature-panel-body 留在文档里', async () => {
  await withPanelHost(async ({ c, mod, panelBody, document }) => {
    const parent = panelBody.parentNode;
    const log = [];
    registerContainerPanels(c, log);
    mod.toggleFeaturePanel('island');
    mod.toggleFeaturePanel('plain');
    assert.equal(document.getElementById('feature-panel-body'), panelBody,
      '切换面板后共用容器必须仍是文档里的同一个节点');
    assert.equal(panelBody.parentNode, parent);
    mod.toggleFeaturePanel('island');
    mod.toggleFeaturePanel('island');
    assert.equal(document.getElementById('feature-panel-body'), panelBody,
      '关闭容器面板不得把共用容器从文档摘除');
    assert.equal(panelBody.parentNode, parent);
    // 使用者看到的结果：关闭容器面板后，下一个面板的内容仍渲染进这个在文档里的容器
    mod.toggleFeaturePanel('plain');
    assert.match(panelBody.innerHTML, /data-plain/);
    assert.equal(document.getElementById('feature-panel-body'), panelBody);
  });
});

// ── shadow 隔离面板（ADR-0056 §4）──────────────────────────────────
// 钉什么：声明 isolation: 'shadow' 的容器面板，mountBody 收到的 bodyEl 是 shadow
// root；shadow host 是面板独占的包装元素——共用的 feature-panel-body 不挂 shadow
// root（挂上摘不掉，之后所有面板的内容都不可见）；卸载调用 unmountBody，包装元素
// 随容器清空一并移除，容器可被后续面板正常接管。

// 夹具元素没有 attachShadow，补最小实现。浏览器里任何元素都支持它，所以预先创建的
// 面板容器也要补：否则「shadow root 挂错元素」的缺陷会以异常而非断言失败暴露。
function enableAttachShadow(document, ...existingElements) {
  const createElement = document.createElement;
  const supportShadow = (element) => {
    element.attachShadow = () => {
      element.shadowRoot = createElement('shadow-root');
      return element.shadowRoot;
    };
    return element;
  };
  document.createElement = (tagName) => supportShadow(createElement(tagName));
  for (const element of existingElements) supportShadow(element);
}

test('shadow 隔离面板拿到的 bodyEl 是 shadow root，卸载后共用容器与后续面板不受影响', async () => {
  await withPanelHost(async ({ c, mod, panelBody, document }) => {
    enableAttachShadow(document, panelBody);
    const mounts = [];
    let unmounts = 0;
    c.window.ClawPanels.register('shadowed', {
      when: { surfaces: ['chat'] },
      title: () => '隔离面板',
      isolation: 'shadow',
      mountBody(bodyEl) {
        mounts.push(bodyEl);
        bodyEl.appendChild(document.createElement('style'));
      },
      unmountBody() { unmounts += 1; },
    });
    mod.toggleFeaturePanel('shadowed');
    assert.equal(mounts.length, 1);
    const shadowHost = panelBody.children.find((child) => child.shadowRoot === mounts[0]);
    assert.ok(shadowHost, 'mountBody 的 bodyEl 是 shadow root，其宿主元素位于面板容器内（内容才会显示在面板里）');
    assert.equal(panelBody.shadowRoot, undefined, '共用的面板容器不得挂 shadow root');
    mod.renderFeaturePanel();
    assert.equal(mounts.length, 1, '重渲染不得重复挂载');
    mod.toggleFeaturePanel('shadowed');
    assert.equal(unmounts, 1);
    assert.equal(panelBody.children.includes(shadowHost), false, '卸载后 shadow host 不得留在共用容器里');
    // 关闭后共用容器可被后续面板正常接管
    c.window.ClawPanels.register('after-shadow', {
      when: { surfaces: ['chat'] },
      title: () => '后续面板',
      render: () => '<div data-after-shadow></div>',
    });
    mod.toggleFeaturePanel('after-shadow');
    assert.equal(panelBody.innerHTML,
      '<div class="feature-panel-content"><div data-after-shadow></div></div>');
  });
});

test('unmountBody 抛错不阻断容器收回与后续面板状态', async () => {
  await withPanelHost(async ({ c, mod, panelBody, panel }) => {
    const log = [];
    c.window.ClawPanels.register('bad', {
      when: { surfaces: ['chat'] },
      title: () => '坏面板',
      mountBody(bodyEl) { log.push('mount'); bodyEl.innerHTML = '<div></div>'; },
      unmountBody() { log.push('unmount-throw'); throw new Error('cleanup boom'); },
    });
    mod.toggleFeaturePanel('bad');
    const origError = console.error;
    console.error = () => {};
    try {
      assert.doesNotThrow(() => mod.toggleFeaturePanel('bad'), '卸载回调抛错不得炸面板编排');
    } finally {
      console.error = origError;
    }
    assert.equal(log.join(','), 'mount,unmount-throw');
    assert.equal(panel.classList.contains('open'), false, '抛错后宿主仍收回容器');
    // 收回的容器可被后续面板正常接管（状态可继续流转）
    c.window.ClawPanels.register('plain-after-bad', {
      when: { surfaces: ['chat'] },
      title: () => '恢复',
      render: () => '<div data-recovered-from-bad></div>',
    });
    mod.toggleFeaturePanel('plain-after-bad');
    assert.equal(panelBody.innerHTML,
      '<div class="feature-panel-content"><div data-recovered-from-bad></div></div>',
      '抛错后容器仍可被后续面板接管');
  });
});

test('mountBody 抛错不僵尸化：不挂幽灵 unmount，面板状态可继续流转', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    const log = [];
    c.window.ClawPanels.register('boom', {
      when: { surfaces: ['chat'] },
      title: () => '挂载失败',
      mountBody() { log.push('mount-throw'); throw new Error('mount boom'); },
      unmountBody() { log.push('unmount-should-not-run'); },
    });
    const origError = console.error;
    console.error = () => {};
    try {
      mod.toggleFeaturePanel('boom');
    } finally {
      console.error = origError;
    }
    assert.equal(log.join(','), 'mount-throw', '挂载失败后不得调幽灵 unmount');
    // 状态可继续流转：切到字符串面板正常渲染
    c.window.ClawPanels.register('plain2', {
      when: { surfaces: ['chat'] },
      title: () => '恢复',
      render: () => '<div data-recovered></div>',
    });
    mod.toggleFeaturePanel('plain2');
    // 容器无留白契约：恢复渲染同样包内容层
    assert.equal(panelBody.innerHTML,
      '<div class="feature-panel-content"><div data-recovered></div></div>');
  });
});

// ═══════════════════════════════════════════════════════════════
// 懒面板按需装载（ADR-0044 P3）
// ═══════════════════════════════════════════════════════════════

test('懒面板声明后 stub 立即可寻址（按钮与显隐过滤在实现装载前可用）', async () => {
  await withPanelHost(async ({ c }) => {
    c.window.ClawHost.panels.declare('lazy-demo', {
      when: { surfaces: ['chat'] },
      title: () => '懒面板',
      icon: '<svg></svg>', order: 30,
    }, { pluginId: 'panel-lazy-demo', url: '/src/panel-plugins/lazy-demo.js' });
    assert.ok(c.window.ClawPanels.has('lazy-demo'), 'stub 应已注册');
    const stub = c.window.ClawPanels.get('lazy-demo');
    assert.ok(stub.stub, 'stub 条目应带 stub 标记');
    assert.equal(stub.stub.pluginId, 'panel-lazy-demo');
    assert.ok(!stub.render && !stub.mountBody, 'stub 不带实现');
    const available = c.window.ClawPanels.getAvailable({ surface: 'chat' });
    assert.ok(available.some((p) => p.id === 'lazy-demo'), 'stub 进可用面板清单（按钮可生成）');
  });
});

test('打开懒面板显示装载占位；装载失败显式错误态且不自动重试', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    c.window.ClawHost.panels.declare('lazy-fail', {
      when: { surfaces: ['chat'] },
      title: () => '会失败',
    }, { pluginId: 'panel-lazy-fail', url: '/definitely/missing.js' });
    mod.toggleFeaturePanel('lazy-fail');
    assert.match(panelBody.innerHTML, /面板加载中/,
      '打开时应显示装载占位');
    // ensurePlugin 异步落定（import 失败）→ failed；等微任务池排空
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(c.window.ClawHost.getPluginLoadState('panel-lazy-fail'), 'failed');
    mod.renderFeaturePanel();
    assert.match(panelBody.innerHTML, /面板模块装载失败/,
      '失败后重渲染应显示显式错误态');
    // 不自动重试：failed 态下 ensurePlugin 返回 false
    assert.equal(
      c.window.ClawHost.ensurePlugin('panel-lazy-fail', '/definitely/missing.js'),
      false,
      'failed 后不得自动重试',
    );
  });
});

test('实现装载后 real 替换 stub，渲染切真内容；卸载后 stub 恢复可再装载', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    c.window.ClawHost.panels.declare('lazy-ok', {
      when: { surfaces: ['chat'] },
      title: () => '懒面板',
    }, { pluginId: 'panel-lazy-ok', url: '/src/panel-plugins/lazy-ok.js' });
    mod.toggleFeaturePanel('lazy-ok');
    assert.match(panelBody.innerHTML, /面板加载中/);
    // 模拟模块装载落定（activatePlugin 是 ensurePlugin 内部同一条注册路径）
    await c.window.ClawHost.activatePlugin('panel-lazy-ok', {
      id: 'panel-lazy-ok',
      panels: {
        'lazy-ok': {
          when: { surfaces: ['chat'] },
          title: () => '真实面板',
          render: () => '<div data-lazy-real>已装载</div>',
        },
      },
    });
    const real = c.window.ClawPanels.get('lazy-ok');
    assert.ok(!real.stub && typeof real.render === 'function', 'real 应替换 stub');
    assert.equal(real.owner, 'panel-lazy-ok', 'real 归属插件 owner');
    mod.renderFeaturePanel();
    assert.match(panelBody.innerHTML, /data-lazy-real/,
      '装载落定后渲染切真内容');
    // 卸载：real 摘除、stub 恢复、loadState 清空（可再次装载）
    await c.window.ClawHost.unloadPlugin('panel-lazy-ok');
    const restored = c.window.ClawPanels.get('lazy-ok');
    assert.ok(restored && restored.stub, '卸载后 stub 应回到占位态');
    assert.equal(c.window.ClawHost.getPluginLoadState('panel-lazy-ok'), null,
      '卸载后 loadState 应清空（渲染路径可重新拉起）');
    // 再次装载成功（loadState 清空使 ensurePlugin 可再发起）
    await c.window.ClawHost.activatePlugin('panel-lazy-ok', {
      id: 'panel-lazy-ok',
      panels: { 'lazy-ok': { render: () => '<div data-lazy-real-2></div>' } },
    });
    assert.ok(!c.window.ClawPanels.get('lazy-ok').stub, 'stub 面板可再次装载');
  });
});

test('real 之间的注册冲突保护不变（stub→real 是唯一替换路径）', async () => {
  await withPanelHost(async ({ c }) => {
    c.window.ClawPanels.register('dup', { render: () => '' });
    assert.throws(
      () => c.window.ClawPanels.register('dup', { render: () => '' }),
      /already registered/,
      '两个 real 抢同一面板仍是冲突',
    );
    // 声明已注册 real 的 id 为懒面板也应被拒
    assert.throws(
      () => c.window.ClawHost.panels.declare('dup', {}, { pluginId: 'p', url: '/u.js' }),
      /already registered/,
    );
  });
});

test('过期装载落定不得污染已卸载插件的 loadState（懒面板卸载后再打开不卡死）', async () => {
  await withPanelHost(async ({ c, mod }) => {
    c.window.ClawHost.panels.declare('lazy-race', {
      when: { surfaces: ['chat'] },
      title: () => '竞态',
    }, { pluginId: 'panel-lazy-race', url: '/missing-race.js' });
    mod.toggleFeaturePanel('lazy-race');
    // loading 中插件被显式装载又卸载（loadState 已清空），import 失败才姗姗来迟
    await c.window.ClawHost.activatePlugin('panel-lazy-race', {
      id: 'panel-lazy-race',
      panels: { 'lazy-race': { render: () => '<div></div>' } },
    });
    await c.window.ClawHost.unloadPlugin('panel-lazy-race');
    await new Promise((resolve) => setImmediate(resolve)); // 过期落定在此之后到达
    assert.notEqual(
      c.window.ClawHost.getPluginLoadState('panel-lazy-race'),
      'failed',
      '卸载后的过期失败落定不得写入 failed（否则 stub 被拦截、懒面板卡死）',
    );
  });
});

// ═══════════════════════════════════════════════════════════════
// 懒面板装载落定联动（ADR-0044 P3 / P4 迁移事故回归）
// ═══════════════════════════════════════════════════════════════
// 背景：git 面板模块导出 id:'git' 与清单 pluginId 'panel-git' 不一致——
// activatePlugin 以 mod.id 作 owner，落定回调按 owner===pluginId 匹配失败，
// 首开永远卡在 loading 占位；且 stub 期 onOpen 是 no-op，落定后无人补发。
// 下面两测试分别钉住「清单契约」与「落定链路」。

test('panel-plugins 已迁 ESM（P4 L1）：求值即注册懒面板声明，stub 立即可寻址', async () => {
  await withP2EsmCase({
    globals: {
      requestAnimationFrame: (callback) => { callback(); return 0; },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    },
    classic: (sandbox) => {
      // 面板注册表：claw-host 的宿主注册表 + 其 classic 转发壳（right-panel-registry）。
      sandbox.loadSource('public/src/modules/claw-host.js');
      sandbox.loadSource('public/src/modules/right-panel-registry.js');
    },
  }, async (c) => {
    await c.load('public/src/modules/panel-plugins.js');
    for (const [panelId, pluginId, url] of [
      ['session-controls', 'panel-session-controls', '/src/panel-plugins/session-controls.js'],
      ['git', 'panel-git', '/src/panel-plugins/git.js'],
    ]) {
      assert.equal(c.window.ClawPanels.has(panelId), true,
        `${panelId} 声明后 stub 应立即可寻址`);
      const entry = c.window.ClawPanels.get(panelId);
      assert.equal(entry.stub.pluginId, pluginId);
      assert.equal(entry.stub.url, url);
      // 元数据 title 是函数：语言经 i18n-environment-state 命名导出读取
      assert.equal(typeof entry.title(), 'string');
    }
  });
});

test('清单声明的 pluginId 必须与实现模块 default export 的 id 一致', () => {
  const manifest = fs.readFileSync(
    new URL('../public/src/modules/panel-plugins.js', import.meta.url), 'utf8');
  const entries = [...manifest.matchAll(/pluginId:\s*'([^']+)'\s*,\s*url:\s*'([^']+)'/g)];
  assert.ok(entries.length >= 2, '至少应有两个已迁移的懒面板声明');
  for (const [, pluginId, url] of entries) {
    // 只核对手写实现模块（panel-plugins/）；React 等构建产物是打包格式，
    // 模块 id 无法用源码字面量核对，其一致性由装载后的运行行为保证
    if (!url.startsWith('/src/panel-plugins/')) continue;
    const filePath = new URL('../public' + url, import.meta.url);
    const src = fs.readFileSync(filePath, 'utf8');
    const decl = src.indexOf('export default {');
    assert.ok(decl >= 0, `${url} 应有 default export 声明块`);
    const head = src.slice(decl, decl + 600);
    const idMatch = head.match(/id:\s*'([^']+)'/);
    assert.ok(idMatch, `${url} default export 应声明 id`);
    assert.equal(idMatch[1], pluginId,
      `${url} 模块 id '${idMatch[1]}' 与清单 pluginId '${pluginId}' 不一致`
      + '——owner 匹配失败会让懒面板首开卡在 loading 占位');
  }
});

/** 打开懒面板并同步激活真实现：vm 里动态 import 必然失败（Node 门禁），
 *  但 toggle 的 import 拒绝只挂在微任务队列——在其落定前同步 activatePlugin
 *  注册 real（loaded 表就位），落定（catch 分支）驱动同一条
 *  notifyLoadSettled → 编排层回调链。回调对 then/catch 落定无分支差异，
 *  成功装载的真实链路在此等价驱动。moduleId 与 pluginId 不一致即事故形态。 */
function openLazyPanelWithRealModule({ c, mod, calls }, { pluginId, panelId, moduleId, realHtml, onOpen }) {
  c.window.ClawHost.panels.declare(panelId, {
    when: { surfaces: ['chat'] },
    title: () => '懒面板',
  }, { pluginId, url: '/src/panel-plugins/' + panelId + '.js' });
  mod.toggleFeaturePanel(panelId);
  c.window.ClawHost.activatePlugin(pluginId, {
    id: moduleId,
    panels: {
      [panelId]: {
        when: { surfaces: ['chat'] },
        title: () => '真实面板',
        render: () => realHtml,
        ...(onOpen ? { onOpen: () => calls.push(panelId + ':onOpen') } : {}),
      },
    },
  });
  // activatePlugin 是异步函数但 happy path 无 await：同步段内完成 stub→real
}

test('装载落定自动切真内容并补发 onOpen（owner 匹配是重渲染前提）', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    const calls = [];
    openLazyPanelWithRealModule({ c, mod, calls }, {
      pluginId: 'panel-lazy-live', panelId: 'lazy-live', moduleId: 'panel-lazy-live',
      realHtml: '<div data-lazy-live-real>已装载</div>', onOpen: true,
    });
    // toggle 打开：stub 无 onOpen 钩子，此时不得有生命周期调用
    assert.match(panelBody.innerHTML, /面板加载中/);
    assert.deepEqual(calls, [], 'stub 期 onOpen 落在占位元数据上，必须是 no-op');
    // 装载落定（微任务排空后 notifyLoadSettled → 编排层回调）
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(panelBody.innerHTML, /data-lazy-live-real/,
      '落定后无需再 toggle，回调应自动把占位换成真内容（首开卡占位回归）');
    assert.deepEqual(calls, ['lazy-live:onOpen'],
      'stub→real 落定应补发一次 onOpen（auto-refresh 等随打开启动的资源）');
  });
});

test('模块 id 与 pluginId 不一致时落定回调不认领（该形态被清单契约测试拦截）', async () => {
  await withPanelHost(async ({ c, mod, panelBody }) => {
    const calls = [];
    openLazyPanelWithRealModule({ c, mod, calls }, {
      pluginId: 'panel-lazy-wrong', panelId: 'lazy-wrong', moduleId: 'wrong-owner',
      realHtml: '<div data-lazy-wrong-real></div>',
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(panelBody.innerHTML, /面板加载中/,
      'owner 不匹配时回调不重渲染——占位滞留即首开卡死形态');
  });
});

// ═══════════════════════════════════════════════════════════════
// 布局记录与刷新恢复（ADR-0060 决策 4/6）——真实面板宿主 + panel-layout-store
// 全流程。store 自身的串行写队列、过期响应、迁移见 frontend-panel-layout.test.js。
// fetch 路由挂在 node 侧 globalThis（真实 import 的 store 读的是它），用例内
// 替换、finally 恢复。
// ═══════════════════════════════════════════════════════════════

/** 给 withPanelHost 场景装可编程 fetch：GET 返回给定布局，PUT 记录请求体。 */
function routeLayoutFetch(puts, prefsLayout) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') {
      puts.push({ url, body: JSON.parse(opts.body) });
      return { ok: true };
    }
    return { ok: true, status: 200, json: async () => ({ prefs: { layout: prefsLayout } }) };
  };
  return () => { globalThis.fetch = realFetch; };
}

const drainLayout = () => new Promise((resolve) => setImmediate(resolve));

test('布局记录随登记表同步：创建写实例条目、摘除清空并改写 openPage', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer, render }) => {
    const puts = [];
    const restoreFetch = routeLayoutFetch(puts, null);
    try {
      c.window.ClawPanels.register('probe', {
        when: { surfaces: ['chat'] },
        title: () => 'P',
        binding: { level: 'workspace' },
        mountBody() {},
      });
      // 布局先加载（镜像写出要求布局已加载且是当前聚焦空间），再渲染对账
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper' });
      await drainLayout();
      render({ availablePanelIds: new Set(['probe']) });

      mod.toggleFeaturePanel('probe');
      await drainLayout();
      const openPut = puts.at(-1)?.body;
      assert.deepEqual(openPut?.layout?.openPage,
        { page: 'session:programming-helper:session-current', panel: 'probe' }, '明确打开写 openPage');
      assert.deepEqual(openPut?.layout?.instances?.['probe@ws:programming-helper']?.scope,
        { level: 'workspace', agentId: 'programming-helper' }, '实例条目取登记表事实');

      c.window.ClawHost.panels.unregister('probe'); // 摘除：销毁唯一实例且它正是当前面板
      await drainLayout();
      const teardownPut = puts.at(-1)?.body;
      assert.deepEqual(teardownPut?.layout?.instances, {}, '摘除后实例条目清空');
      assert.equal(teardownPut?.layout?.openPage?.panel, null, '被摘除的正是记录面板 → 镜像改写为 null');
      assert.equal(instanceLayer.children.length, 0, '节点从实例层移除');
    } finally {
      restoreFetch();
    }
  });
});

test('页面清空不改写页面记录：环境约束只影响投影，回到可用后恢复', async () => {
  await withPanelHost(async ({ c, mod, _instanceLayer, render }) => {
    const puts = [];
    const restoreFetch = routeLayoutFetch(puts, null);
    try {
      c.window.ClawPanels.register('probe', {
        when: { surfaces: ['chat'] },
        title: () => 'P',
        binding: { level: 'workspace' },
        mountBody() {},
      });
      c.window.ClawPanels.register('stayer', { when: { surfaces: ['chat'] }, title: () => 's', render: () => '<div></div>' });
      // 布局先加载（镜像写出要求布局已加载且是当前聚焦空间），再渲染对账
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper' });
      await drainLayout();
      render({ availablePanelIds: new Set(['probe']) });

      mod.toggleFeaturePanel('probe');
      await drainLayout();
      const openPut = puts.at(-1)?.body;
      assert.equal(openPut?.layout?.openPage?.panel, 'probe');

      // 环境约束清空路径：面板在当前视图不可用（如窗口过窄级联收起），
      // 只影响投影，页面记录与镜像都保留期望面板。
      render({ availablePanelIds: new Set(['stayer']) });
      await drainLayout();
      assert.equal(c.window.activeFeaturePanel, null, '不可用 → 投影收起');
      assert.equal(puts.at(-1)?.body?.layout?.openPage?.panel, 'probe',
        '被清空不算关闭——记录保留期望面板，回到可用时恢复');
      render({ availablePanelIds: new Set(['probe']) });
      assert.equal(c.window.activeFeaturePanel, 'probe', '恢复可用后自动回到打开');
      assert.deepEqual(puts.at(-1)?.body?.layout?.instances?.['probe@ws:programming-helper']?.scope,
        { level: 'workspace', agentId: 'programming-helper' }, '保活实例仍登记（离开视野不销毁）');
      // 用例内摘干净：helper 的清理期 unloadPlugin 是异步的，摘除联动链若留到
      // 那时才跑，store 对账读到的 window 已被恢复，会以 uncaughtException 收场
      c.window.ClawHost.panels.unregister('probe');
      await drainLayout();
    } finally {
      restoreFetch();
    }
  });
});

test('浮动恢复全流程：预置布局 → 创建实例 → restore(bodyEl) → 钳制后浮出', async () => {
  await withPanelHost(async ({ c, _mod, instanceLayer, document }) => {
    const puts = [];
    const restoreCalls = [];
    const scope = { level: 'workspace', agentId: 'programming-helper' };
    const restoreFetch = routeLayoutFetch(puts, {
      activePanel: null,
      instances: {
        'probe@ws:programming-helper': {
          panelId: 'probe',
          scope,
          float: { component: 'probe-float', left: 15, top: 25 },
        },
      },
    });
    try {
      let mountContext = null;
      let mountedBody = null;
      c.window.ClawPanels.register('probe', {
        when: { surfaces: ['chat'] },
        title: () => 'P',
        binding: { level: 'workspace' },
        mountBody(host, context) { mountedBody = host; mountContext = context; },
      });
      const unregisterFloat = c.window.ClawHost.floats.register('probe-float', {
        label: () => '探针',
        panel: 'probe',
        restore: (bodyEl, context) => {
          restoreCalls.push({ bodyEl, context });
          const node = document.createElement('div');
          node.className = 'probe-float-node';
          return node;
        },
      });

      assert.equal(typeof c.window.ClawFW.panelLayoutRecheck, 'function', '恢复入口已挂载');
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['probe']) });
      await drainLayout();
      await drainLayout();

      // 实例按记录创建（隐藏形态：activePanel 不是它）
      const node = instanceLayer.querySelector('[data-panel-instance="probe@ws:programming-helper"]');
      assert.ok(node, '实例节点在实例层');
      assert.ok(node.classList.contains('is-stashed'), 'activePanel 不是它 → 隐藏形态');
      assert.equal(mountContext?.visible, false, 'mount 上下文可见性与实际一致');
      // restore 契约：实例已创建后调用，bodyEl 与面板回调拿到的是同一个节点
      assert.equal(restoreCalls.length, 1);
      assert.equal(restoreCalls[0].bodyEl, mountedBody);
      // 浮层外壳已在页面上，坐标是有限数（dom 桩矩形为 0，钳制结果不定但必须有限）
      const shell = document.querySelector('.claw-float[data-float="probe-float"]');
      assert.ok(shell, '浮动外壳已浮出');
      assert.ok(Number.isFinite(Number.parseFloat(shell.style.left)), '坐标经钳制后有限');
      // 记录写回：实例条目 + float 坐标保留（恢复浮出无原位宿主，按组件对回）
      console.log('DIAG puts=', JSON.stringify(puts), 'floats=', JSON.stringify(c.window.ClawHost.getFloatLayoutState()));
      const floatRecord = puts.at(-1)?.body?.layout?.instances?.['probe@ws:programming-helper']?.float;
      assert.equal(floatRecord?.component, 'probe-float', 'float 记录保留在写回集合');
      assert.ok(Number.isFinite(floatRecord?.left) && Number.isFinite(floatRecord?.top), '坐标经钳制后有限');
      // 幂等：再次 recheck 不重复创建实例、不重复浮出
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['probe']) });
      await drainLayout();
      await drainLayout();
      assert.equal(restoreCalls.length, 1, '已恢复的条目不重复发起');
      assert.ok(
        instanceLayer.querySelector('[data-panel-instance="probe@ws:programming-helper"]'),
        '不重复创建实例（同一节点仍在实例层）');
      // 用例内摘干净（teardown 链当期排空）：见 B2 用例尾说明
      unregisterFloat();
      c.window.ClawHost.panels.unregister('probe');
      await drainLayout();
      console.log('DIAG-RES', JSON.stringify(process.getActiveResourcesInfo()));
    } finally {
      restoreFetch();
    }
  });
});

test('浮出节点在面板内部包装层之下也能挂账（祖先链归属，R1）', async () => {
  await withPanelHost(async ({ c, mod, instanceLayer, document }) => {
    const puts = [];
    const restoreFetch = routeLayoutFetch(puts, null);
    try {
      c.window.ClawPanels.register('wrap', {
        when: { surfaces: ['chat'] },
        title: () => 'W',
        binding: { level: 'workspace' },
        mountBody(bodyEl) {
          // 真实面板形态：chip 在两层包装 div 之下——修正前 findEntryByHostNode
          // 只认 home === node/bodyEl，此形态的 float 记录永远收集不到。
          // shadow 边界的跨根归属由浏览器场景覆盖（沙箱 DOM 不实现 shadow 语义）。
          const wrapEl = document.createElement('div');
          wrapEl.className = 'wrap';
          const innerEl = document.createElement('div');
          innerEl.className = 'inner';
          const chip = document.createElement('div');
          chip.dataset.chip = '1';
          chip.style.width = '20px';
          chip.style.height = '12px';
          innerEl.appendChild(chip);
          wrapEl.appendChild(innerEl);
          bodyEl.appendChild(wrapEl);
        },
      });
      // 触发布局加载（GET）——没有它 hasLayout 为假，任何变化都不落盘
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['wrap']) });
      await drainLayout();
      c.window.ClawHost.floats.register('wrap-float', { label: 'W 浮层', panel: 'wrap', restore: () => null });
      mod.toggleFeaturePanel('wrap');
      const host = instanceLayer.children.find((child) => child.dataset.panelInstance?.startsWith('wrap@'));
      assert.ok(host, '实例已创建');
      const chip = host.querySelector('[data-chip="1"]');
      assert.ok(chip, '包装层里的节点可查到');
      const diagnosticRows = () => mod.readPanelDiagnostics().filter(row => row.id === 'wrap' || row.id === 'wrap-float');
      const [mounted] = diagnosticRows();
      assert.equal(mounted.state, 'visible');
      assert.ok(Number.isFinite(mounted.mountMs));
      mod.toggleFeaturePanel('wrap');
      assert.deepEqual(diagnosticRows(), [{ ...mounted, state: 'hidden' }]);
      mod.toggleFeaturePanel('wrap');
      assert.equal(
        c.window.ClawHost.floats.tearOff('wrap-float', chip),
        true,
        'chip 的原父是 .inner（包装层），祖先链归属后 tearOff 成功',
      );
      await drainLayout();
      const record = puts.at(-1)?.body?.layout?.instances?.['wrap@ws:programming-helper'];
      assert.ok(record?.float, '包装层下的浮出节点 float 记录挂账');
      assert.equal(record?.float?.component, 'wrap-float');
      mod.toggleFeaturePanel('wrap');
      assert.deepEqual(diagnosticRows(), [{ ...mounted, state: 'floating' }], '浮出后收起右栏仍算原实例，不重复计数');
      c.window.ClawHost.panels.unregister('wrap');
      await drainLayout();
      assert.equal(diagnosticRows().some(row => row.id === 'wrap'), false, '已销毁的面板实例不再报告为存活');
    } finally {
      restoreFetch();
    }
  });
});

// ═══════════════════════════════════════════════════════════════
// 内容地址通道（ADR-0060 决策 5）——mountBody 上下文 + 记录恢复输入 +
// files-scenes 固定页签的记录恢复与线程清理（全流程走真实宿主与 store）。
// ═══════════════════════════════════════════════════════════════

test('内容地址通道：mountBody 带 address/setAddress，报告写进记录、null 清除、非法忽略', async () => {
  await withPanelHost(async ({ c, mod }) => {
    const puts = [];
    const restoreFetch = routeLayoutFetch(puts, null);
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    try {
      const contexts = [];
      c.window.ClawPanels.register('probe', {
        when: { surfaces: ['chat'] },
        title: () => 'P',
        binding: { level: 'workspace' },
        mountBody(_body, context) { contexts.push(context); },
      });
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['probe']) });
      await drainLayout();
      mod.toggleFeaturePanel('probe');
      await drainLayout();
      assert.equal(contexts.length, 1);
      assert.equal(contexts[0].address, null, '无记录地址时上下文 address 是 null');
      assert.equal(typeof contexts[0].setAddress, 'function', '登记实例的上下文带报告通道');

      contexts[0].setAddress({ type: 'probe', v: 1 });
      await drainLayout();
      const record = () => puts.at(-1)?.body?.layout?.instances?.['probe@ws:programming-helper'];
      assert.deepEqual(record()?.address, { type: 'probe', v: 1 }, '报告的地址写进布局记录');

      const writesBefore = puts.length;
      contexts[0].setAddress({ type: 'probe', v: 1 });
      await drainLayout();
      assert.equal(puts.length, writesBefore, '同值报告合并，不产生新写入');

      contexts[0].setAddress(['not-an-object']);
      await drainLayout();
      assert.equal(puts.length, writesBefore, '非法地址不产生写入');
      assert.ok(warnings.some((w) => w.includes('setAddress')), '非法地址有告警');

      contexts[0].setAddress(null);
      await drainLayout();
      assert.equal(record()?.address, undefined, 'null 清除记录里的地址');

      c.window.ClawHost.panels.unregister('probe');
      await drainLayout();
    } finally {
      console.warn = origWarn;
      restoreFetch();
    }
  });
});

test('记录地址在实例创建时下发（openPage 刷新种子恢复的常规渲染路径）', async () => {
  // 刷新恢复：布局记录的 openPage 是种子，服务端只保存「本空间最后到达的页面」。
  // 种子的 page 必须等于当前页面键（ADR-0067 不变量 6）。
  await withPanelHost(async ({ c, render }) => {
    const puts = [];
    const address = { type: 'files-scene', target: { panes: [['tree', 'a.js']] }, params: { selected: ['a.js'], activePane: 0, splitRatio: 0.5, splitDirection: 'horizontal' } };
    const restoreFetch = routeLayoutFetch(puts, {
      openPage: { page: 'session:programming-helper:session-current', panel: 'probe' },
      instances: {
        'probe@ws:programming-helper': {
          panelId: 'probe',
          scope: { level: 'workspace', agentId: 'programming-helper' },
          address,
        },
      },
    });
    try {
      const contexts = [];
      c.window.ClawPanels.register('probe', {
        when: { surfaces: ['chat'] },
        title: () => 'P',
        binding: { level: 'workspace' },
        mountBody(_body, context) { contexts.push(context); },
      });
      // 先渲染（启动落点），再触发布局加载：种子在加载完成时应用一次
      render({ availablePanelIds: new Set(['probe']) });
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper' });
      await drainLayout();
      await drainLayout();
      assert.equal(c.window.activeFeaturePanel, 'probe', 'openPage 种子应用 → 页面打开该面板');
      assert.equal(contexts.length, 1, 'openPage 种子应用 → 实例按记录创建');
      assert.deepEqual(contexts[0].address, address, '记录地址经上下文下发为恢复输入');
      c.window.ClawHost.panels.unregister('probe');
      await drainLayout();
    } finally {
      restoreFetch();
    }
  });
});

test('固定页签从布局记录惰性恢复：活线程条目还原页签、已删线程条目删记录、关页签删记录', async () => {
  await withPanelHost(async ({ c }) => {
    const puts = [];
    const liveKey = 'files@thread:programming-helper:t-live';
    const goneKey = 'files@thread:programming-helper:t-gone';
    const address = { type: 'files-scene', target: { panes: [['tree', 'a.js']] }, params: { selected: ['a.js'], activePane: 0, splitRatio: 0.5, splitDirection: 'horizontal' } };
    const restoreFetch = routeLayoutFetch(puts, {
      activePanel: null,
      instances: {
        [liveKey]: { panelId: 'files', scope: { level: 'conversation', agentId: 'programming-helper', threadId: 't-live', sessionId: 's-live' }, address },
        [goneKey]: { panelId: 'files', scope: { level: 'conversation', agentId: 'programming-helper', threadId: 't-gone', sessionId: 's-gone' } },
      },
    });
    try {
      // 线程事实预置：t-live 存在（t-gone 不存在），lastThreadsSig 已置位表示已加载。
      // 恢复内部的 refreshThreads(true) 走本用例 fetch 桩（返回 {}）→ 不覆盖预置事实。
      const threads = await c.load('public/src/modules/thread-store.js');
      threads.ClawThreads.byId['t-live'] = { threadId: 't-live', headSessionId: 's-live', title: 'Live' };
      threads.ClawThreads.lastThreadsSig = '[]';
      const scenes = await c.load('public/src/modules/files-scenes.js');

      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['files']) });
      await drainLayout();
      await drainLayout();

      const restored = scenes.listPinnedScenes();
      assert.deepEqual(restored.map((scene) => scene.key), ['programming-helper:t-live'],
        '活线程条目恢复成页签，已删线程条目不恢复');
      assert.equal(restored[0].label, 'Live', '标签取线程标题');
      const layout = puts.at(-1)?.body?.layout;
      assert.deepEqual(layout.instances[liveKey]?.address, address, '惰性条目保留（含地址）');
      assert.equal(layout.instances[goneKey], undefined, '已删线程的记录条目删掉');

      // 关闭页签 = 用户关闭同路径：保护解除 → 记录条目删除
      assert.equal(scenes.closePinnedScene('programming-helper:t-live'), true);
      await drainLayout();
      assert.deepEqual(puts.at(-1)?.body?.layout?.instances, {}, '关页签 → 记录条目删除');
    } finally {
      restoreFetch();
    }
  });
});

test('线程事实未加载时不恢复不清理（refreshThreads 失败静默保留记录）', async () => {
  await withPanelHost(async ({ c }) => {
    const puts = [];
    const liveKey = 'files@thread:programming-helper:t-live';
    const restoreFetch = routeLayoutFetch(puts, {
      activePanel: null,
      instances: {
        [liveKey]: { panelId: 'files', scope: { level: 'conversation', agentId: 'programming-helper', threadId: 't-live', sessionId: 's-live' } },
      },
    });
    try {
      // 事实未加载：lastThreadsSig 保持 ''（从未成功拉取）
      const threads = await c.load('public/src/modules/thread-store.js');
      threads.ClawThreads.byId['t-live'] = { threadId: 't-live', headSessionId: 's-live', title: 'Live' };
      const scenes = await c.load('public/src/modules/files-scenes.js');
      const store = await c.load('public/src/modules/panel-layout-store.js');
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['files']) });
      await drainLayout();
      await drainLayout();
      assert.deepEqual(scenes.listPinnedScenes(), [], '事实未加载 → 不恢复成页签');
      assert.ok(store.getLayoutInstancesSnapshot()?.[liveKey], '记录条目原样保留（不误判成已删除）');
    } finally {
      restoreFetch();
    }
  });
});

test('恢复等待窗口内的对账不清待恢复记录（记录已加载、线程拉取在途）', async () => {
  await withPanelHost(async ({ c }) => {
    const puts = [];
    const liveKey = 'files@thread:programming-helper:t-live';
    const address = { type: 'files-scene', target: { panes: [['a.js']] }, params: { selected: ['a.js'], activePane: 0 } };
    const realFetch = globalThis.fetch;
    // threads 拉取挂起（可手动放行），精确复现「记录已加载、线程事实未就绪」窗口
    let releaseThreads = null;
    globalThis.fetch = async (url, opts) => {
      if (opts?.method === 'PUT') {
        puts.push({ url, body: JSON.parse(opts.body) });
        return { ok: true };
      }
      if (String(url).includes('/threads')) {
        return new Promise((resolve) => { releaseThreads = () => resolve({
          ok: true,
          json: async () => ({ threads: [{ threadId: 't-live', agentId: 'programming-helper', headSessionId: 's-live', sessionIds: ['s-live'], title: 'Live' }] }),
        }); });
      }
      return { ok: true, status: 200, json: async () => ({ prefs: { layout: { activePanel: null, instances: { [liveKey]: { panelId: 'files', scope: { level: 'conversation', agentId: 'programming-helper', threadId: 't-live', sessionId: 's-live' }, address } } } } }) };
    };
    try {
      const scenes = await c.load('public/src/modules/files-scenes.js');
      const store = await c.load('public/src/modules/panel-layout-store.js');
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['files']) });
      await drainLayout();
      // 窗口内：记录已加载、恢复在途（pinnedScenes 还空）。登记表通知触发的
      // 对账（rebuildInstances）不得把待恢复条目当孤儿清掉——保护在此被真实
      // 行使（recheck 本身只做布局加载与面板恢复，不对账）。
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['files']) });
      await drainLayout();
      store.notifyRegistryChanged();
      await drainLayout();
      assert.ok(store.getLayoutInstancesSnapshot()?.[liveKey], '窗口内的对账保留待恢复条目');
      releaseThreads();
      await drainLayout();
      await drainLayout();
      assert.deepEqual(scenes.listPinnedScenes().map((s) => s.key), ['programming-helper:t-live'], '放行后恢复成页签');
      assert.equal(store.getLayoutInstancesSnapshot()?.[liveKey]?.address, address, '恢复完成记录与地址原样保留');
    } finally {
      if (releaseThreads) releaseThreads();
      globalThis.fetch = realFetch;
    }
  });
});

test('恢复成功按空间记账：首页空布局先对账后，真实工作空间的记录仍会恢复', async () => {
  await withPanelHost(async ({ c }) => {
    const puts = [];
    const liveKey = 'files@thread:programming-helper:t-live';
    const address = { type: 'files-scene', target: { panes: [['a.js']] }, params: { selected: ['a.js'], activePane: 0 } };
    const record = { panelId: 'files', scope: { level: 'conversation', agentId: 'programming-helper', threadId: 't-live', sessionId: 's-live' }, address };
    const realFetch = globalThis.fetch;
    // GET 按 agentId 分流：home 是空布局（首页门户），真实空间带记录
    globalThis.fetch = async (url, opts) => {
      if (opts?.method === 'PUT') {
        puts.push({ url, body: JSON.parse(opts.body) });
        return { ok: true };
      }
      if (String(url).includes('/threads')) return { ok: true, json: async () => ({}) };
      const agentId = String(url).match(/agentId=([^&]+)/)?.[1] || '';
      const layout = agentId === 'home'
        ? { activePanel: null, instances: {} }
        : { activePanel: null, instances: { [liveKey]: record } };
      return { ok: true, status: 200, json: async () => ({ prefs: { layout } }) };
    };
    try {
      // 线程事实预置并置位 sig（恢复内部的 refreshThreads(true) 走空响应桩不覆盖）
      const threads = await c.load('public/src/modules/thread-store.js');
      threads.ClawThreads.byId['t-live'] = { threadId: 't-live', headSessionId: 's-live', title: 'Live' };
      threads.ClawThreads.lastThreadsSig = '[]';
      const scenes = await c.load('public/src/modules/files-scenes.js');
      const store = await c.load('public/src/modules/panel-layout-store.js');

      // 首页门户：真实切到 home（窗口聚焦空间同步改，否则布局响应会被当过期丢弃，
      // 恢复入口一次都不跑）。空布局的空对账把「已恢复」记账记在 home 上。
      c.window.focusedAgentId = 'home';
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'home', availablePanelIds: new Set() });
      await drainLayout();
      await drainLayout();
      await drainLayout();
      assert.deepEqual(store.getLayoutInstancesSnapshot(), {}, '首页布局已真实加载进内存（空记录）');
      assert.deepEqual(scenes.listPinnedScenes(), [], '首页空布局无可恢复条目');

      // 进入真实工作空间：换空间必须解除 home 的记账，记录照常恢复
      c.window.focusedAgentId = 'programming-helper';
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['files']) });
      await drainLayout();
      await drainLayout();
      await drainLayout();
      assert.deepEqual(scenes.listPinnedScenes().map((s) => s.key), ['programming-helper:t-live'],
        '首页先对账过，真实空间的记录仍恢复成页签');
      assert.equal(store.getLayoutInstancesSnapshot()?.[liveKey]?.address, address, '记录与地址原样保留');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test('恢复在途时切换工作空间：在途结束后为新空间补跑恢复', async () => {
  await withPanelHost(async ({ c }) => {
    const puts = [];
    const liveKey = 'files@thread:programming-helper:t-live';
    const address = { type: 'files-scene', target: { panes: [['a.js']] }, params: { selected: ['a.js'], activePane: 0 } };
    const record = { panelId: 'files', scope: { level: 'conversation', agentId: 'programming-helper', threadId: 't-live', sessionId: 's-live' }, address };
    const realFetch = globalThis.fetch;
    // 首次 threads 拉取挂起（首页的恢复在途），放行后的拉取立即返回
    let threadsPending = true;
    let releaseThreads = null;
    globalThis.fetch = async (url, opts) => {
      if (opts?.method === 'PUT') {
        puts.push({ url, body: JSON.parse(opts.body) });
        return { ok: true };
      }
      if (String(url).includes('/threads')) {
        const respond = () => ({ ok: true, json: async () => ({ threads: [{ threadId: 't-live', agentId: 'programming-helper', headSessionId: 's-live', sessionIds: ['s-live'], title: 'Live' }] }) });
        if (!threadsPending) return respond();
        return new Promise((resolve) => {
          releaseThreads = () => { threadsPending = false; resolve(respond()); };
        });
      }
      const agentId = String(url).match(/agentId=([^&]+)/)?.[1] || '';
      const layout = agentId === 'home'
        ? { activePanel: null, instances: {} }
        : { activePanel: null, instances: { [liveKey]: record } };
      return { ok: true, status: 200, json: async () => ({ prefs: { layout } }) };
    };
    try {
      const threads = await c.load('public/src/modules/thread-store.js');
      threads.ClawThreads.lastThreadsSig = '[]';
      const scenes = await c.load('public/src/modules/files-scenes.js');
      const store = await c.load('public/src/modules/panel-layout-store.js');

      // ① 首页门户：布局加载、恢复在途（线程拉取挂起），记账将记在 home 上
      c.window.focusedAgentId = 'home';
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'home', availablePanelIds: new Set() });
      await drainLayout();
      await drainLayout();
      await drainLayout();
      assert.deepEqual(store.getLayoutInstancesSnapshot(), {}, '首页布局已真实加载进内存（空记录）');

      // ② 恢复还在途时切到真实工作空间：布局加载完成，记录进入内存
      c.window.focusedAgentId = 'programming-helper';
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['files']) });
      await drainLayout();
      await drainLayout();
      await drainLayout();
      assert.deepEqual(scenes.listPinnedScenes(), [], '在途期间页签还没恢复');
      assert.equal(store.getLayoutInstancesSnapshot()?.[liveKey]?.address, address, '记录已进入内存且保留');

      // ③ 放行：在途恢复（首页的空记录）结束后，必须为真实工作空间补跑一次
      releaseThreads();
      await drainLayout();
      await drainLayout();
      await drainLayout();
      await drainLayout();
      assert.deepEqual(scenes.listPinnedScenes().map((s) => s.key), ['programming-helper:t-live'],
        '在途恢复结束后为新空间补跑，页签恢复');
      assert.equal(store.getLayoutInstancesSnapshot()?.[liveKey]?.address, address, '记录与地址原样保留');

      // ④ 之后的常规触发不再重复恢复，也不丢页签
      c.window.ClawFW.panelLayoutRecheck({ agentId: 'programming-helper', availablePanelIds: new Set(['files']) });
      await drainLayout();
      await drainLayout();
      assert.deepEqual(scenes.listPinnedScenes().map((s) => s.key), ['programming-helper:t-live'],
        '常规触发后页签保持');
    } finally {
      if (releaseThreads) releaseThreads();
      globalThis.fetch = realFetch;
    }
  });
});
