import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createFrontendSandbox } from './helpers/frontend-vm.js';
import { transformEsmPluginSource } from './helpers/load-esm-plugin.js';
import { defaultDesktopLayout, emptyDesktopLayout } from '../public/src/modules/home-desktop-store.js';

/**
 * 在沙箱里执行一个 ESM 模块（源码变换与 loadEsmPluginInSandbox 同一套），返回导出面；
 * 调用方把它并入沙箱全局，供下游模块裸引用。
 */
function loadEsm(ctx, relativePath) {
  const source = readFileSync(path.join(import.meta.dirname, '..', relativePath), 'utf8');
  let out = transformEsmPluginSource(source);
  // 变换尾部无条件引用 __pluginDefault；无默认导出的模块把它从导出面里摘掉
  if (!/export\s+default/.test(source)) out = out.replace('{ __pluginDefault, ', '{ ');
  // 用函数作用域还原模块作用域：各模块的模块级 const / 状态互不可见，只经导出面（window.__pluginModule）流出
  ctx.run('(function () {\n' + out + '\n})();');
  return ctx.run('window.__pluginModule');
}

/**
 * 首页桌面壳（home-desktop.js）的行为契约：
 *   装载链  清单 → 模块装载器 → 注册表（claw 走 primitive 层、工作空间走 plugin 层）；
 *           一个提供方装载失败只影响它自己，弹窗里可见。
 *   数据链  逐卡取数；单卡 load 失败 / render 抛错只画那张卡的失败态；失败按 TTL
 *           节流不重复打端点；refreshMs: 0 配异步 load 是契约错误（否则死循环）。
 *   布局链  切尺寸 / 移除 / 添加 / 拖动 / 重置 / 组件自管状态全部经 PUT 整节落盘，
 *           顺序与尺寸以落盘数据为准；required 组件恒在最前、不可移除；未自定义时
 *           按清单稳定序、placement:'end' 收尾。
 *   可见性  工作空间组件随工作空间可见性隐藏，系统组件恒可见；应用入口只列可见工作空间。
 *
 * 装载路线：classic 宿主走 frontend-vm；ESM 模块（store / ui-prefs 客户端 / widget-ui /
 * agent-icons / 清单 / 壳 / claw.js）经源码变换进同一沙箱，裸引用的 fetch、document、
 * 宿主桥都从沙箱解析——被测的是生产代码本身，不是测试里的复刻。
 */

const BLOCK = { id: 'desktop', type: 'desktop' };

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** 等宏任务队列跑空几轮（布局读取 → 重绘 → 取数结算 → 重绘 都是宏任务去抖）。 */
async function flush(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 8));
}

function makeDesktop(options = {}) {
  const {
    prefs = {},
    allAgents = [],
    providers = [{ id: 'claw', url: '/src/widgets/claw.js' }],
    modules = {},
    currentAgent = { id: 'home' },
    lang = 'zh',
    responses = {},
    defaultLoader = false,
  } = options;
  const calls = { fetch: [], puts: [], renders: 0, navigate: [], logs: [] };
  const listeners = new Map();
  let dialog = null;
  let html = '';
  let renderError = null;

  const ctx = createFrontendSandbox({
    fetch: async (url, init = {}) => {
      const href = String(url);
      calls.fetch.push({ url: href, init });
      if (init.method === 'PUT') {
        calls.puts.push(JSON.parse(init.body));
        return jsonResponse(200, { ok: true });
      }
      const { pathname } = new URL(href, 'http://claw.test');
      if (pathname === '/api/feature-ui/ui-prefs') return jsonResponse(200, { prefs });
      for (const [prefix, response] of Object.entries(responses)) {
        if (pathname.startsWith(prefix)) {
          if (response instanceof Error) throw response;
          return jsonResponse(response.status ?? 200, response.body ?? {});
        }
      }
      return jsonResponse(404, {});
    },
    getCurrentAgentRecord: () => currentAgent,
    currentLanguage: lang,
  });
  // 壳的失败日志（取数失败、渲染失败、装载失败）收进数组：用例可断言，也不刷屏
  ctx.window.console = { ...console, error: (...args) => calls.logs.push(args), warn: (...args) => calls.logs.push(args) };
  ctx.window.allAgents = allAgents;
  ctx.loadSource('public/src/modules/claw-host.js');
  ctx.loadSource('public/src/modules/action-dispatcher.js');

  // 壳在求值期挂 document 级拖放委托：记录下来，用例用合成事件驱动。
  ctx.window.document.addEventListener = (type, handler) => { listeners.set(type, handler); };
  ctx.window.document.getElementById = (id) => (id === 'hd-picker' ? dialog : null);
  ctx.window.document.createElement = (tag) => {
    const el = {
      id: '', innerHTML: '', className: '', dataset: {}, open: false,
      setAttribute() {}, addEventListener() {}, body: null,
      showModal() { this.open = true; },
      close() { this.open = false; },
    };
    if (tag === 'dialog') dialog = el;
    return el;
  };

  // 依赖模块按源码变换进沙箱（导出面进入沙箱全局供壳裸引用）
  for (const file of ['widget-ui.js', 'agent-icons.js', 'ui-prefs-client.js', 'home-desktop-default-layout.js', 'home-desktop-store.js']) {
    Object.assign(ctx.window, loadEsm(ctx, `public/src/modules/${file}`));
  }
  Object.assign(ctx.window, loadEsm(ctx, 'public/src/modules/plugin-manifest.js'));
  // 清单由测试注入：壳只认 resolveWidgetProviders 的返回，不认识具体工作空间
  ctx.window.resolveWidgetProviders = () => providers;

  const clawModule = loadEsm(ctx, 'public/src/widgets/claw.js');
  const shell = loadEsm(ctx, 'public/src/modules/home-desktop.js');
  // 模块装载器（生产里是动态 import）：返回带 default 的模块命名空间；值是 Error 时模拟装载失败
  // defaultLoader 保留生产默认装载器，用于验证装载入口的 base-path 映射。
  if (!defaultLoader) {
    shell.setWidgetModuleLoader((url) => {
      if (url === '/src/widgets/claw.js') return Promise.resolve({ default: clawModule.__pluginDefault });
      const mod = modules[url];
      if (mod instanceof Error) return Promise.reject(mod);
      if (!mod) return Promise.reject(new Error(`Cannot find module ${url}`));
      return Promise.resolve({ default: mod.module });
    });
  }

  // 宿主桥：整页重渲染入口与导航
  ctx.window.renderCurrentMainView = () => {
    calls.renders += 1;
    try {
      html = shell.__homeDesktopInternals.renderDesktop({ id: 'home' }, BLOCK);
    } catch (err) {
      renderError = err;
    }
  };
  ctx.window.handlePrebuiltAgentClick = (agentId) => { calls.navigate.push(agentId); return Promise.resolve(true); };
  ctx.window.navigateToWorkspaceSession = (agentId, sessionId) => { calls.navigate.push(`${agentId}/${sessionId}`); return Promise.resolve(true); };
  // 线程桥：按线程打开与线程投影读取（与 thread-store 的 window 桥同名）
  calls.openThread = [];
  ctx.window.openConversationTarget = (target) => { calls.openThread.push(target); return Promise.resolve({ ok: true }); };
  ctx.window.getThreadById = (threadId) => (threadId === 'th1' ? { title: '备忘线程' } : null);

  const render = () => {
    html = shell.__homeDesktopInternals.renderDesktop({ id: 'home' }, BLOCK);
    return html;
  };
  const click = (action, dataset = {}, ...args) => ctx.window.ClawFW.actions.invoke(action, { dataset }, null, ...args);
  const fire = (type, target) => listeners.get(type)?.({ type, target, preventDefault() {}, dataTransfer: null });
  /** 当前 HTML 里卡片的 [id, size] 序（只取 <article class="hd-card hd-size-…">）。 */
  const cards = () => [...html.matchAll(/<article class="hd-card hd-size-([0-9x]+)[^"]*" data-widget="([^"]+)"/g)].map((m) => [m[2], m[1]]);

  return { ctx, shell, calls, render, click, fire, cards, get html() { return html; }, get dialog() { return dialog; }, get renderError() { return renderError; } };
}

const workspace = (id, extra = {}) => ({ id, source: 'prebuilt', name: { zh: id, en: id }, sortOrder: 10, ...extra });

/** 假的工作空间提供方：记录取数与收到的 ctx，带组件动作与内部排序。 */
function memoModule() {
  const seen = { loads: [], actions: [] };
  const module = {
    id: 'memo',
    label: { zh: 'Memo', en: 'Memo' },
    widgets: [
      {
        id: 'memo.reminders',
        title: { zh: '提醒', en: 'Reminders' },
        sizes: ['1x1', '2x1'],
        defaultSize: '2x1',
        load: async (ctx) => { seen.loads.push({ id: 'memo.reminders', size: ctx.size }); return [{ id: 'r1', text: '买牛奶 <b>' }, { id: 'r2', text: '回邮件' }]; },
        render: (data, ctx) => `<ul class="memo">${data.map((d) => `<li data-action="${ctx.action('open')}" data-args='["${d.id}"]'>${ctx.escapeHtml(d.text)}</li>`).join('')}</ul>`
          + `<span class="probe">${ctx.size}:${ctx.lang}:${ctx.editing}:${ctx.widgetState ? ctx.widgetState.order.join('>') : 'none'}</span>`,
        actions: { open: (el, event, ctx, id) => seen.actions.push({ id, ctx }) },
        onReorder: (from, to, ctx) => ctx.setWidgetState({ order: [from, to] }),
      },
      {
        id: 'memo.bad',
        title: { zh: '坏卡', en: 'Bad' },
        sizes: ['1x1'],
        defaultSize: '1x1',
        load: async () => { throw new Error('memo 端点挂了'); },
        render: () => '<never/>',
      },
      {
        id: 'memo.throws',
        title: { zh: '渲染抛错', en: 'Throws' },
        sizes: ['1x1'],
        defaultSize: '1x1',
        load: async () => ({}),
        render: () => { throw new Error('render bug'); },
      },
    ],
  };
  return { module, seen };
}

const usageResponse = { status: 200, body: { totals: { totalTokens: 1200000, cacheReadTokens: 600000, requests: 9 }, groups: [{ label: 'glm-5', totals: { totalTokens: 900000 } }, { label: 'gpt', totals: { totalTokens: 300000 } }] } };
const healthResponse = { status: 200, body: { ok: true, state: 'ready', appPort: 14200, uptimeSeconds: 3720, memoryMb: { rss: 412 } } };
const appInfoResponse = { status: 200, body: { version: '1.2.3', framework: { version: '0.9.0' } } };
const clawResponses = { '/protoclaw/usage/summary': usageResponse, '/protoclaw/health': healthResponse, '/protoclaw/app_info': appInfoResponse };

/**
 * 测通用合成规则时显式给「空布局（没有任何自定义）」：无存档（没有 desktop 节）会用系统
 * 默认布局（defaultDesktopLayout，产品编排的序与尺寸），那是单独一条用例考的。
 */
const EMPTY_PREFS = { desktop: emptyDesktopLayout() };

/** claw 提供方 + memo 假提供方时，空布局下的卡片序（required 页头最前、apps 收尾）。 */
const DEFAULT_CARDS = [
  ['claw.hero', '4x1'], ['claw.clock', '1x1'], ['claw.usage', '2x1'], ['claw.usage-trend', '2x1'],
  ['claw.system', '1x1'], ['claw.runtimes', '1x1'], ['memo.reminders', '2x1'], ['memo.bad', '1x1'],
  ['memo.throws', '1x1'], ['claw.apps', '4x1'],
];

describe('首页桌面壳 · 装载与数据链', () => {
  it('提供方装载必经 base-path 映射：清单的应用内路径先过 __PROTOCLAW_APP_URL__', async () => {
    const seen = [];
    const desk = makeDesktop({
      defaultLoader: true,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }],
    });
    desk.ctx.window.__PROTOCLAW_APP_URL__ = (url) => {
      seen.push(url);
      return '/advclaw' + url;
    };
    desk.shell.__homeDesktopInternals.ensureProviders();
    await flush();
    assert.deepEqual(seen, ['/src/widgets/claw.js'], 'helper 收到清单声明的应用内路径（相对站点根）');
    const state = desk.shell.__homeDesktopInternals.providerStates.get('claw');
    assert.equal(state.state, 'failed');
    assert.match(String(state.error?.message || state.error), /dynamic import callback/, '映射后的 URL 传给 import（沙箱无动态 import 回调而失败）');
  });

  it('组件 ctx.assetUrl 过部署前缀：子路径部署下 <img src> 这类不走 fetch 补丁的地址也能落到应用前缀内', async () => {
    const memo = memoModule();
    const desk = makeDesktop({
      responses: clawResponses,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('home'), workspace('memo')],
    });
    desk.ctx.window.__PROTOCLAW_APP_URL__ = (url) => '/advclaw' + url;
    desk.render();
    await flush();
    desk.render();
    desk.click('memo.reminders.open', {}, 'r1');
    assert.equal(memo.seen.actions[0].ctx.assetUrl('/protoclaw/x.png'), '/advclaw/protoclaw/x.png');
  });

  it('首屏：先骨架，布局落定后按清单稳定序画卡（required 页头最前、应用入口收尾）；数据到达后重绘画出内容；全程只读布局不写', async () => {
    const memo = memoModule();
    const desk = makeDesktop({
      responses: clawResponses,
      prefs: EMPTY_PREFS,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('home'), workspace('memo')],
    });
    desk.render();
    assert.match(desk.html, /正在读取桌面布局/, '布局未落定先画骨架');
    assert.match(desk.html, /正在装载组件/, '提供方装载中给出提示');
    await flush();

    assert.equal(desk.renderError, null);
    const registry = desk.ctx.window.ClawHost.widgets;
    assert.equal(registry.isPrimitive('claw.usage'), true, 'claw 提供方进 primitive 层');
    assert.equal(registry.isPrimitive('claw.hero'), true, '系统组件全在 primitive 层');
    assert.equal(registry.isPrimitive('memo.reminders'), false, '工作空间提供方进 plugin 层');
    assert.equal(registry.get('memo.reminders').owner, 'memo');
    assert.deepEqual(memo.seen.loads.map((call) => [call.id, call.size]), [['memo.reminders', '2x1']], '每卡取一轮数，ctx.size 是卡片尺寸');
    assert.ok(desk.calls.renders >= 2, '布局落定与数据结算各触发重绘');

    const html = desk.render();
    assert.deepEqual(desk.cards(), DEFAULT_CARDS, 'required 最前 → 清单稳定序 → placement:end 收尾；未自定义布局时用默认档');
    assert.match(html, /<h1 class="hd-hero-title">AgentDevClaw<\/h1>/, '页头是 required 无边界系统组件，不是独立的桌面页头');
    assert.doesNotMatch(html, /<h1>首页<\/h1>/, 'block 的 title 不再单独渲染');
    assert.match(html, /<article class="hd-card hd-size-4x1 is-borderless is-required" data-widget="claw\.hero">/, '页头无边界、required、不可拖');
    assert.match(html, /买牛奶 &lt;b&gt;/, '组件经注入的 escapeHtml 转义');
    assert.match(html, /class="probe">2x1:zh:false:none<\/span>/, '注入的 ctx：尺寸、语言、整理态、组件自管状态');
    assert.match(html, /data-action="memo\.reminders\.open" data-args='\["r1"\]'/, '动作全名由 ctx.action 生成');
    assert.match(html, /系统组件/, '系统组件卡片带标签');
    assert.match(html, /今日模型用量/);
    assert.match(html, /运行正常/);
    assert.match(html, /hd-app hd-app-row" type="button" data-action="claw\.apps\.open" data-agent="memo"/, '应用入口只列可见工作空间（不含首页自己）');
    assert.equal(desk.calls.puts.length, 0, '纯浏览不写布局');
    const fetched = desk.calls.fetch.map((call) => new URL(call.url, 'http://x').pathname);
    assert.equal(fetched.filter((p) => p === '/api/feature-ui/ui-prefs').length, 1, '布局读取经 ui-prefs 客户端合并，只落网一次');
  });

  it('单卡 load 失败 / render 抛错只画那张卡的失败态，其他卡照常；失败按 TTL 节流不重复打端点', async () => {
    const memo = memoModule();
    const desk = makeDesktop({
      responses: clawResponses,
      prefs: EMPTY_PREFS,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('memo')],
    });
    desk.render();
    await flush();
    const html = desk.render();
    assert.equal(desk.cards().length, DEFAULT_CARDS.length, `整页仍是 ${DEFAULT_CARDS.length} 张卡`);
    assert.match(html, /买牛奶/, '正常卡照常');
    const badCard = html.match(/<article class="hd-card hd-size-1x1" data-widget="memo\.bad">[\s\S]*?<\/article>/)[0];
    assert.match(badCard, /这张卡片暂时无法显示/);
    assert.match(badCard, /memo 端点挂了/);
    const throwsCard = html.match(/<article class="hd-card hd-size-1x1" data-widget="memo\.throws">[\s\S]*?<\/article>/)[0];
    assert.match(throwsCard, /这张卡片暂时无法显示/);
    assert.match(throwsCard, /render bug/);
    assert.equal(desk.calls.logs.filter((args) => String(args[0]).includes('取数失败')).length, 1, '取数失败留一条错误日志');
    assert.equal(desk.calls.logs.filter((args) => String(args[0]).includes('渲染失败')).length >= 1, true, '渲染失败留错误日志');
    // 再渲染几次：失败卡不会每次渲染都重试
    const loadsBefore = memo.seen.loads.length;
    desk.render(); desk.render();
    assert.equal(memo.seen.loads.length, loadsBefore, '15s TTL 内不重新取数');
    assert.equal(desk.calls.fetch.filter((c) => c.url.includes('groupBy=model')).length, 1, '系统组件同样节流');
  });

  it('refreshMs: 0 配异步 load 是契约错误：画失败态并说明原因，不死循环重绘', async () => {
    const desk = makeDesktop({
      responses: clawResponses,
      providers: [{ id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': { module: { id: 'memo', label: { zh: 'Memo', en: 'Memo' }, widgets: [{ id: 'memo.loop', title: { zh: '循环', en: 'Loop' }, sizes: ['1x1'], defaultSize: '1x1', refreshMs: 0, load: async () => 1, render: () => 'x' }] } } },
      allAgents: [workspace('memo')],
    });
    desk.render();
    await flush();
    const html = desk.render();
    assert.match(html, /refreshMs: 0 的小组件 load 必须同步返回数据/);
    const rendersAfterSettle = desk.calls.renders;
    await flush(6);
    assert.ok(desk.calls.renders - rendersAfterSettle <= 1, '没有形成重绘循环');
  });

  it('一个提供方装载失败只影响它自己：其他照常，弹窗里可见失败项', async () => {
    const desk = makeDesktop({
      responses: clawResponses,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'ghost', url: '/src/widgets/ghost.js' }],
      modules: { '/src/widgets/ghost.js': new Error('404') },
    });
    desk.render();
    await flush();
    const html = desk.render();
    assert.match(html, /data-widget="claw\.usage"/);
    assert.doesNotMatch(html, /ghost\./);
    desk.click('home-desktop.openPicker');
    assert.match(desk.dialog.innerHTML, /组件装载失败/);
    assert.match(desk.dialog.innerHTML, /ghost · 刷新页面后重试/);
  });

  it('首页不在前台时数据结算不触发重绘', async () => {
    const desk = makeDesktop({
      responses: clawResponses,
      currentAgent: { id: 'programming-helper' },
    });
    desk.render();
    await flush();
    assert.equal(desk.calls.renders, 0);
  });

  it('预载：启动链路一次把提供方、布局与各卡数据取齐，首页首开直接有数据', async () => {
    const memo = memoModule();
    const desk = makeDesktop({
      responses: clawResponses,
      prefs: { desktop: { sizes: { 'memo.reminders': '1x1' } } },
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('memo')],
    });
    await desk.ctx.window.ClawHost.widgets.preload();
    assert.deepEqual(memo.seen.loads, [{ id: 'memo.reminders', size: '1x1' }], '预载按存档尺寸取数');
    const html = desk.render();
    assert.match(html, /买牛奶/, '首开即有数据，不经加载态');
    assert.doesNotMatch(html, /加载中/);
    assert.match(html, /今日模型用量/);
    assert.equal(desk.calls.renders, 0, '预载不触发重绘');
    await flush();
    assert.equal(memo.seen.loads.length, 1, '首开渲染复用预载数据，不重复取数');
  });
});

describe('首页桌面壳 · 布局链与整理模式', () => {
  function arrangeDesk(prefs = EMPTY_PREFS) {
    const memo = memoModule();
    const desk = makeDesktop({
      responses: clawResponses,
      prefs,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('home'), workspace('memo'), workspace('coder', { sortOrder: 30 }), workspace('studio', { name: { zh: 'Agent Studio', en: 'Agent Studio' }, sortOrder: 20 })],
    });
    return { desk, memo };
  }

  it('存档布局驱动渲染：顺序、尺寸、移除清单；已下线组件的 id 被跳过但保留在存档', async () => {
    const { desk } = arrangeDesk({ desktop: { order: ['ghost.thing', 'memo.reminders', 'claw.usage'], sizes: { 'claw.usage': '1x1', 'memo.reminders': '1x1' }, hidden: ['claw.system'] } });
    desk.render();
    await flush();
    desk.render();
    assert.deepEqual(desk.cards().map(([id, size]) => `${id}:${size}`), [
      'claw.hero:4x1', 'memo.reminders:1x1', 'claw.usage:1x1', 'claw.clock:1x1', 'claw.usage-trend:2x1',
      'claw.runtimes:1x1', 'memo.bad:1x1', 'memo.throws:1x1', 'claw.apps:4x1',
    ]);
    await desk.click('home-desktop.toggleWidget', { widget: 'claw.system' });
    assert.equal(desk.html.includes('data-widget="claw.system"'), true, '弹窗里添加后立即上桌面');
    assert.deepEqual(desk.calls.puts.at(-1), {
      agentId: 'home',
      desktop: { order: ['ghost.thing', 'memo.reminders', 'claw.usage'], sizes: { 'claw.usage': '1x1', 'memo.reminders': '1x1' }, hidden: [], added: [], widgetState: {} },
    }, '移除清单更新，已下线 id 原样保留');
  });

  it('整理模式：卡片露出切尺寸与移除控件（单档组件没有切尺寸）；页头只有「固定」没有移除；退出后复原', async () => {
    const { desk } = arrangeDesk();
    desk.render();
    await flush();
    assert.doesNotMatch(desk.render(), /is-editing/);
    desk.click('home-desktop.toggleEdit');
    const html = desk.html;
    assert.match(html, /完成整理/);
    assert.match(html, /<article class="hd-card hd-size-2x1 is-editing" data-widget="claw\.usage"[^>]* draggable="true"/);
    assert.match(html, /data-action="home-desktop\.cycleSize" data-widget="claw\.usage"[^>]*>(?:<[^>]+>)*2×1/, '多档组件有切尺寸，显示当前档');
    const memoBad = html.match(/<article class="hd-card hd-size-1x1 is-editing" data-widget="memo\.bad"[^>]*>[\s\S]*?<\/article>/)[0];
    assert.doesNotMatch(memoBad, /home-desktop\.cycleSize/, '单档组件没有切尺寸按钮');
    assert.match(memoBad, /data-action="home-desktop\.remove" data-widget="memo\.bad"/);
    const hero = html.match(/<article class="hd-card hd-size-4x1 is-borderless is-required is-editing" data-widget="claw\.hero">[\s\S]*?<\/article>/);
    assert.ok(hero, '页头在整理态仍是同一张 required 卡');
    assert.match(hero[0], /hd-lock[^>]*>.*固定/, '页头不可移除，只显示固定');
    assert.doesNotMatch(hero[0], /home-desktop\.remove/);
    assert.doesNotMatch(hero[0], /hd-prov/, '无边界组件不画卡片头');
    desk.click('home-desktop.toggleEdit');
    assert.doesNotMatch(desk.html, /is-editing/);
    assert.equal(desk.calls.puts.length, 0, '进出整理模式不写布局');
  });

  it('切尺寸：按组件声明集循环并落盘；渲染随即采用新尺寸', async () => {
    const { desk, memo } = arrangeDesk();
    desk.render();
    await flush();
    await desk.click('home-desktop.cycleSize', { widget: 'memo.reminders' });
    assert.match(desk.html, /<article class="hd-card hd-size-1x1" data-widget="memo\.reminders"/);
    assert.match(desk.html, /class="probe">1x1:zh/, '组件拿到的 ctx.size 已更新');
    await desk.click('home-desktop.cycleSize', { widget: 'memo.reminders' });
    assert.match(desk.html, /<article class="hd-card hd-size-2x1" data-widget="memo\.reminders"/);
    assert.deepEqual(desk.calls.puts.map((put) => put.desktop.sizes), [{ 'memo.reminders': '1x1' }, { 'memo.reminders': '2x1' }], '每次切换整节落盘');
    assert.equal(memo.seen.loads.length, 1, '切尺寸不重新取数');
  });

  it('移除与重置：移除写 hidden，重置整份换成系统默认布局', async () => {
    const { desk } = arrangeDesk({ desktop: { order: ['memo.reminders', 'claw.usage'], sizes: { 'claw.usage': '1x1' } } });
    desk.render();
    await flush();
    await desk.click('home-desktop.remove', { widget: 'memo.reminders' });
    assert.equal(desk.html.includes('data-widget="memo.reminders"'), false);
    assert.deepEqual(desk.calls.puts.at(-1).desktop, { order: ['memo.reminders', 'claw.usage'], sizes: { 'claw.usage': '1x1' }, hidden: ['memo.reminders'], added: [], widgetState: {} });
    desk.click('home-desktop.openPicker');
    assert.match(desk.dialog.innerHTML, /data-action="home-desktop\.toggleWidget" data-widget="memo\.reminders"[^>]*>添加/);
    await desk.click('home-desktop.resetLayout');
    assert.deepEqual(desk.calls.puts.at(-1).desktop, defaultDesktopLayout());
    assert.match(desk.html, /<article class="hd-card hd-size-2x2" data-widget="claw\.usage"/, '重置后采用系统默认布局选的 2×2');
    assert.match(desk.dialog.innerHTML, /data-action="home-desktop\.toggleWidget" data-widget="memo\.reminders"[^>]*>移除/, '弹窗同步');
  });

  it('无存档（没有 desktop 节）：按系统默认布局画卡——产品编排的序与尺寸、默认不用的组件不上桌；读取失败同样回落默认布局', async () => {
    const memo = memoModule();
    const withFake = (prefs) => makeDesktop({
      responses: clawResponses,
      prefs,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('memo')],
    });
    for (const prefs of [{}, { desktop: 'broken' }, null]) {
      const desk = withFake(prefs);
      desk.render();
      await flush();
      desk.render();
      // 默认布局里的 order：hero → usage(2x2) → apps(2x1) → memo.reminders(1x1) → usage-trend → system → runtimes；
      // clock 默认不上桌；未列进 order 的 memo.bad / memo.throws 按清单稳定序追加
      assert.deepEqual(desk.cards(), [
        ['claw.hero', '4x1'], ['claw.usage', '2x2'], ['claw.apps', '2x1'], ['memo.reminders', '1x1'],
        ['claw.usage-trend', '2x1'], ['claw.system', '1x1'], ['claw.runtimes', '1x1'],
        ['memo.bad', '1x1'], ['memo.throws', '1x1'],
      ], '无有效存档时用系统默认布局');
      assert.equal(desk.calls.puts.length, 0, '读取默认布局不写回');
    }
  });

  it('defaultHidden 组件（默认不上桌）：不在桌面、弹窗里是「添加」，添加进 added 后上桌并把「移除」写回 added', async () => {
    const hiddenCard = {
      id: 'memo.extra',
      title: { zh: '另一种形态', en: 'Extra' },
      description: { zh: '默认不上桌', en: 'Hidden by default' },
      sizes: ['1x1'],
      defaultSize: '1x1',
      defaultHidden: true,
      load: async () => ({}),
      render: () => '<i>extra</i>',
    };
    const memo = memoModule();
    memo.module.widgets.push(hiddenCard);
    const desk = makeDesktop({
      responses: clawResponses,
      prefs: EMPTY_PREFS,
      providers: [{ id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('memo')],
    });
    desk.render();
    await flush();
    desk.render();
    assert.equal(desk.html.includes('data-widget="memo.extra"'), false, '默认不上桌');
    desk.click('home-desktop.openPicker');
    assert.match(desk.dialog.innerHTML, /data-action="home-desktop\.toggleWidget" data-widget="memo\.extra"[^>]*>添加</);
    await desk.click('home-desktop.toggleWidget', { widget: 'memo.extra' });
    assert.equal(desk.html.includes('data-widget="memo.extra"'), true, '添加后上桌');
    assert.deepEqual(desk.calls.puts.at(-1).desktop.added, ['memo.extra'], '添加记进 added 而不是清 hidden');
    assert.deepEqual(desk.calls.puts.at(-1).desktop.hidden, [], '默认隐藏的组件不进 hidden');
    assert.match(desk.dialog.innerHTML, /data-action="home-desktop\.toggleWidget" data-widget="memo\.extra"[^>]*>移除</);
    await desk.click('home-desktop.toggleWidget', { widget: 'memo.extra' });
    assert.equal(desk.html.includes('data-widget="memo.extra"'), false);
    assert.deepEqual(desk.calls.puts.at(-1).desktop.added, []);
  });

  it('拖动整卡：按落下位置改顺序并落盘；required 页头不参与拖动；非整理模式的拖动被忽略', async () => {
    const { desk } = arrangeDesk();
    desk.render();
    await flush();
    const card = (id) => {
      const el = { dataset: { widget: id }, classList: { add() {}, remove() {} } };
      el.closest = (selector) => (selector.includes('hd-card') ? el : null);
      return el;
    };
    desk.fire('dragstart', card('memo.reminders'));
    desk.fire('drop', card('claw.usage'));
    await flush(1);
    assert.equal(desk.calls.puts.length, 0, '未进整理模式不响应拖动');
    desk.click('home-desktop.toggleEdit');
    desk.fire('dragstart', card('memo.reminders'));
    desk.fire('drop', card('claw.usage'));
    await flush(1);
    assert.deepEqual(desk.calls.puts.at(-1).desktop.order, [
      'claw.hero', 'claw.clock', 'memo.reminders', 'claw.usage', 'claw.usage-trend',
      'claw.system', 'claw.runtimes', 'memo.bad', 'memo.throws', 'claw.apps',
    ], '拖动卡落到目标卡原来的位置，其余顺延；整份可见序落盘');
    desk.render();
    assert.deepEqual(desk.cards().slice(0, 4).map(([id]) => id), ['claw.hero', 'claw.clock', 'memo.reminders', 'claw.usage'], '渲染随即采用新顺序，页头仍最前');
    // 反向拖：claw.apps（末尾）拖到 claw.usage 的位置 → 占其下标，原下标起的顺延
    desk.fire('dragstart', card('claw.apps'));
    desk.fire('drop', card('claw.usage'));
    await flush(1);
    assert.deepEqual(desk.calls.puts.at(-1).desktop.order, [
      'claw.hero', 'claw.clock', 'memo.reminders', 'claw.apps', 'claw.usage',
      'claw.usage-trend', 'claw.system', 'claw.runtimes', 'memo.bad', 'memo.throws',
    ]);
  });

  it('组件内部条目拖动：交给组件的 onReorder，组件写自管状态经同一入口落盘', async () => {
    const { desk } = arrangeDesk();
    desk.render();
    await flush();
    desk.click('home-desktop.toggleEdit');
    const item = (widgetId, id) => {
      const el = { dataset: { hdDrag: widgetId, hdDragId: id } };
      el.closest = (selector) => (selector === '[data-hd-drag]' ? el : null);
      return el;
    };
    desk.fire('dragstart', item('memo.reminders', 'r1'));
    desk.fire('drop', item('memo.reminders', 'r2'));
    await flush(1);
    assert.deepEqual(desk.calls.puts.at(-1).desktop.widgetState, { 'memo.reminders': { order: ['r1', 'r2'] } });
    assert.match(desk.html, /class="probe">2x1:zh:true:r1>r2<\/span>/, '组件重渲染时读到新状态');
    // 拖到另一张卡内的条目上：不是同一组件，忽略
    const puts = desk.calls.puts.length;
    desk.fire('dragstart', item('memo.reminders', 'r1'));
    desk.fire('drop', item('other.widget', 'x'));
    await flush(1);
    assert.equal(desk.calls.puts.length, puts);
  });

  it('落盘失败不回滚本地布局、不阻塞后续整理', async () => {
    const { desk } = arrangeDesk();
    desk.render();
    await flush();
    // 首次 PUT 返回 500，其后恢复
    let failNext = true;
    const baseFetch = desk.ctx.window.fetch;
    desk.ctx.window.fetch = async (url, init) => {
      if (init?.method === 'PUT' && failNext) { failNext = false; return jsonResponse(500, {}); }
      return baseFetch(url, init);
    };
    await desk.click('home-desktop.remove', { widget: 'claw.system' });
    assert.equal(desk.html.includes('data-widget="claw.system"'), false, '本地已是新值');
    assert.equal(desk.calls.logs.filter((args) => String(args[0]).includes('落盘失败')).length, 1, '失败留一条告警');
    await desk.click('home-desktop.remove', { widget: 'claw.usage' });
    assert.deepEqual(desk.calls.puts.at(-1).desktop.hidden, ['claw.system', 'claw.usage'], '下次写入整节自愈');
  });
});

describe('首页桌面壳 · 打开与动作上下文', () => {
  it('卡片「打开」：工作空间组件缺省导航到提供方；系统组件缺省无按钮、声明了 open 的有', async () => {
    const memo = memoModule();
    const desk = makeDesktop({
      responses: clawResponses,
      prefs: EMPTY_PREFS,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('memo')],
    });
    desk.render();
    await flush();
    const html = desk.render();
    assert.match(html, /data-action="home-desktop\.open" data-widget="memo\.reminders"/);
    const clockCard = html.match(/<article class="hd-card hd-size-1x1"[^>]* data-widget="claw\.clock"[\s\S]*?<\/article>/);
    assert.ok(clockCard, '时钟卡存在');
    assert.doesNotMatch(clockCard[0], /home-desktop\.open/, '系统组件缺省不显示打开按钮（时钟未声明 open）');
    assert.match(html, /data-action="home-desktop\.open" data-widget="claw\.usage"/, '声明了 open 的系统组件有按钮');
    assert.match(html, /data-action="home-desktop\.open" data-widget="claw\.system"/, '系统状态悬停「打开」进设置');
    desk.click('home-desktop.open', { widget: 'memo.reminders' });
    assert.deepEqual(desk.calls.navigate, ['memo']);
    // 组件自己的动作：处理器第三参是 ctx、第四参起是 data-args
    // 与分发器一致：data-args 数组的每个元素是一个参数
    desk.click('memo.reminders.open', {}, 'r2');
    assert.equal(memo.seen.actions.length, 1);
    assert.equal(memo.seen.actions[0].id, 'r2');
    assert.equal(memo.seen.actions[0].ctx.widgetState, null, '动作 ctx 与 render 的 ctx 同形（widgetState 可读）');
    assert.equal(memo.seen.actions[0].ctx.action('x'), 'memo.reminders.x');
  });

  it('工作空间被隐藏时它的组件不上桌面也不进弹窗；系统组件不受影响', async () => {
    const memo = memoModule();
    const desk = makeDesktop({
      responses: clawResponses,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('home'), workspace('memo', { visibility: 'on-demand' }), workspace('coder', { visibility: 'on-demand', sidebarVisible: true })],
    });
    desk.render();
    await flush();
    const html = desk.render();
    assert.doesNotMatch(html, /data-widget="memo\./);
    assert.match(html, /data-widget="claw\.apps"/);
    assert.match(html, /data-agent="coder"/, '用户找回的 on-demand 工作空间可见');
    assert.doesNotMatch(html, /data-agent="memo"/);
    assert.equal(memo.seen.loads.length, 0, '隐藏的工作空间组件不取数');
    desk.click('home-desktop.openPicker');
    assert.doesNotMatch(desk.dialog.innerHTML, /memo\.reminders/);
    assert.match(desk.dialog.innerHTML, /系统组件 · Claw 自己提供/);
    desk.click('home-desktop.closePicker');
    assert.equal(desk.dialog.open, false);
  });

  it('英文界面：标题、控件与组件 ctx.lang 跟随', async () => {
    const memo = memoModule();
    const desk = makeDesktop({
      lang: 'en',
      responses: clawResponses,
      prefs: EMPTY_PREFS,
      providers: [{ id: 'claw', url: '/src/widgets/claw.js' }, { id: 'memo', url: '/src/widgets/memo.js' }],
      modules: { '/src/widgets/memo.js': memo },
      allAgents: [workspace('memo')],
    });
    desk.render();
    await flush();
    const html = desk.render();
    assert.match(html, /An extensible workbench built around agents/, '页头 slogan 跟随英文');
    assert.match(html, /Add widgets/);
    assert.match(html, /Arrange/);
    assert.match(html, /class="probe">2x1:en:false:none<\/span>/);
    assert.match(html, /Model usage today/);
  });

  it('宿主能力注入：组件可判断工作空间是否在线、读线程投影、按线程打开；卡片头与弹窗的提供方名取宿主投影里的工作空间名', async () => {
    const module = {
      id: 'qqbot',
      label: { zh: '模块里的名字', en: '模块里的名字' },
      widgets: [{
        id: 'qqbot.lines', title: { zh: '线路', en: 'Lines' }, sizes: ['1x1'], defaultSize: '1x1', refreshMs: 60000,
        load: async (ctx) => ({ online: ctx.isAgentConnected('qqbot'), offline: ctx.isAgentConnected('memo'), title: ctx.thread('th1')?.title ?? '?', missing: ctx.thread('nope') }),
        render: (data, ctx) => `<span class="probe">${data.online}:${data.offline}:${data.title}:${data.missing}</span>`
          + `<button class="x" type="button" data-action="${ctx.action('openLine')}" data-thread="th1">open</button>`,
        actions: { openLine: (el, event, ctx) => ctx.openThread('qqbot', el.dataset.thread) },
      }],
    };
    const desk = makeDesktop({
      responses: clawResponses,
      providers: [{ id: 'qqbot', url: '/src/widgets/qqbot.js' }],
      modules: { '/src/widgets/qqbot.js': { module } },
      allAgents: [workspace('qqbot', { name: { zh: 'IM 渠道', en: 'IM Channels' }, connected: true })],
    });
    desk.render();
    await flush();
    const html = desk.render();
    assert.match(html, /class="probe">true:false:备忘线程:null<\/span>/, '在线投影按 agentId 判定；线程投影取不到时是 null');
    assert.match(html, /由 IM 渠道 提供/, '卡片头的提供方名来自宿主投影（与侧栏同一份）');
    assert.doesNotMatch(html, /模块里的名字/, '不再从模块 label 取第二份名字');
    desk.click('home-desktop.openPicker');
    assert.match(desk.dialog.innerHTML, /工作空间组件 · IM 渠道/, '弹窗分组名同源');
    desk.click('qqbot.lines.openLine', { thread: 'th1' });
    // 沙箱 realm 构造的对象与断言 realm 的原型不同，逐字段比
    assert.equal(desk.calls.openThread.length, 1, '按线程打开经宿主桥');
    assert.equal(desk.calls.openThread[0].agentId, 'qqbot');
    assert.equal(desk.calls.openThread[0].threadId, 'th1');
  });
});
