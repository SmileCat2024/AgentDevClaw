/**
 * home-desktop.js — 首页「桌面」壳（ADR-0043 小组件契约的容器）
 *
 * 首页工作空间是一张桌面：卡片是各工作空间自己提供的小组件，Claw 只提供系统
 * 组件（模型用量 / 系统状态 / 应用入口）。本模块只管摆放——装载提供方、读布局、
 * 逐卡渲染、整理模式、添加组件弹窗、取数调度与重绘。它不认识任何具体工作空间
 * （唯一的例外是清单 plugin-manifest.js 里「哪个提供方在哪个模块」那一行），不
 * 认识任何端点，也不画任何一张卡片的内容。
 *
 * 三条链：
 *   装载链  清单 → 动态 import 提供方模块 → ClawHost.widgets.register（Claw 系统
 *           组件走 primitive 层）。清单即「已安装」，全部装载；工作空间当下是否
 *           可见只决定卡片画不画。装载失败记显式失败态，本页不自动重试（与插件
 *           装载语义一致），添加组件弹窗里可见。
 *   数据链  渲染时按卡片逐个取数：load 失败或 render 抛错只画那张卡的失败态，
 *           不拖垮整页；取数结算后只在「首页正在显示且在等数据」时重绘一次
 *           （renderPending 标记，与旧首页同一口径），整理模式下不重绘（拖动会
 *           被打断），退出整理时补一次。refreshMs: 0 表示每次渲染重新取数，
 *           只允许同步返回的廉价投影（宿主内存投影）：异步取数配 0 会形成
 *           「结算 → 重绘 → 再取数」的循环，按契约错误处理。
 *   布局链  home-desktop-store：拖动 / 切尺寸 / 移除 / 添加 / 重置全部经
 *           store.apply 这一个入口改布局数据，再重绘；不直接操作 DOM 表达布局。
 *
 * 卡片头由桌面统一画（提供方图标与名称、「系统组件」标签、打开提供方、整理控件），
 * 卡片正文由组件 render 产出；宿主能力经 ctx 注入（escapeHtml / 语言 / 导航 /
 * 工作空间投影 / widgetState），组件不裸引用宿主内部符号。交互一律
 * data-action + ClawFW.actions，按 owner 注册。
 *
 * 测试注入面：setWidgetModuleLoader 替换动态 import；__resetHomeDesktopForTest
 * 清空模块级状态（提供方装载态、取数缓存、整理态、布局 store）。
 */
import { resolveWidgetProviders } from './plugin-manifest.js';
import { getAgentIconHtml } from './agent-icons.js';
import {
  SIZE_LABEL,
  SIZE_SPAN,
  cardBox,
  createDesktopLayoutStore,
  emptyDesktopLayout,
  effectiveOrder,
  isOnDesktop,
  moveItem,
  nextSize,
  resolveDesktopCards,
  sortWidgetEntries,
  toggleWidget,
  withWidgetState,
} from './home-desktop-store.js';
import { escapeHtml, formatTokens, icon, pick, timeAgo } from './widget-ui.js';

const DESKTOP_AGENT_ID = 'home';
const SYSTEM_PROVIDER_ID = 'claw';
const ACTION_OWNER = 'home-desktop';
// 组件未声明 refreshMs 时的刷新间隔；声明 0 表示每次渲染重新取数（廉价投影）。
const DEFAULT_REFRESH_MS = 15000;
// 桌面没有测量到宽度（首帧 DOM 未生成）时用的网格基准宽（.hd-desk 的上限）。
const DEFAULT_DESK_WIDTH = 1136;
// 卡片数据自动刷新的节拍：到点（TTL 已过）的卡片触发一次重绘；时钟这类
// refreshMs: 0 的组件也靠它走时。
const REFRESH_TICK_MS = 30000;

// 清单声明顺序 = 未自定义布局时卡片默认分组顺序。
const providers = resolveWidgetProviders();
const providerRank = new Map(providers.map((provider, index) => [provider.id, index]));
// providerId → { state: 'loading' | 'ready' | 'failed', promise, error }
const providerStates = new Map();
// 子路径部署收口（docs/plans/2026-11-14-frontend-basepath-unification.md）：
// 清单声明的是应用内路径（相对站点根），动态 import 不经 window.fetch patch、
// 也不跟随 <base>，须在此统一过 base-path 映射，否则脱离部署前缀 404。
function importProviderModule(url) {
  return import(window.__PROTOCLAW_APP_URL__?.(url) || url);
}
let moduleLoader = importProviderModule;

// widgetId → { data, hasData, error, loading, loadedAt, generation, pending }
const runtime = new Map();

const ui = {
  editing: false,       // 整理模式（不持久化：是本次浏览的临时状态）
  pickerOpen: false,    // 添加组件弹窗打开中
  renderPending: false, // 首页正在显示且在等数据；结算后据此重绘
  redrawTimer: null,
  resizeTimer: null,
  deskWidth: 0,         // 最近一次量到的桌面容器宽（卡片几何 ctx.box 的输入）
  drag: null,           // { kind: 'card' | 'item', widgetId, id }
};
let store = null;

/** 测试注入：替换提供方模块的动态 import。 */
export function setWidgetModuleLoader(loader) {
  moduleLoader = (typeof loader === 'function') ? loader : importProviderModule;
}

/** 测试用：清空模块级状态（页面生命周期内不会调用）。 */
export function __resetHomeDesktopForTest() {
  providerStates.clear();
  runtime.clear();
  ui.editing = false;
  ui.renderPending = false;
  ui.deskWidth = 0;
  if (ui.redrawTimer !== null) clearTimeout(ui.redrawTimer);
  ui.redrawTimer = null;
  if (ui.resizeTimer !== null) clearTimeout(ui.resizeTimer);
  ui.resizeTimer = null;
  ui.drag = null;
  store = null;
  closePicker();
}

function layoutStore() {
  if (!store) store = createDesktopLayoutStore({ agentId: DESKTOP_AGENT_ID });
  return store;
}

function host() {
  return window.ClawHost;
}

function currentLang() {
  const env = host()?.env;
  return typeof env?.language === 'string' ? env.language : 'zh';
}

function text(zh, en) {
  return currentLang() === 'zh' ? zh : en;
}

function isHomeCurrent() {
  return window.getCurrentAgentRecord?.()?.id === DESKTOP_AGENT_ID;
}

// ── 工作空间投影（给应用入口组件与提供方可见性判定）─────────────────

function prebuiltAgents() {
  return (Array.isArray(window.allAgents) ? window.allAgents : [])
    .filter((agent) => agent && agent.source === 'prebuilt');
}

/** 与侧栏同一可见性规则（app-main isPrebuiltAppVisible）：on-demand 的 APP 只在用户找回后可见。 */
function isVisibleWorkspace(agent) {
  return agent.visibility !== 'on-demand' || agent.sidebarVisible === true;
}

/**
 * 可见工作空间清单（不含首页自己），按 metadata sortOrder。应用入口组件据此
 * 画图标；工作空间组件的卡片是否可见也据此判定——已隐藏的工作空间不画死卡。
 */
export function visibleWorkspaces() {
  const lang = currentLang();
  return prebuiltAgents()
    .filter((agent) => agent.id !== DESKTOP_AGENT_ID && isVisibleWorkspace(agent))
    .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0))
    .map((agent) => ({
      id: agent.id,
      name: localizeValue(agent.name, agent.id),
      iconHtml: getAgentIconHtml(agent.id),
    }));
}

function localizeValue(value, fallback = '') {
  if (typeof window.localizeWorkspaceValue === 'function') {
    return String(window.localizeWorkspaceValue(value, fallback) ?? fallback);
  }
  return pick(value, currentLang()) || String(fallback);
}

// ── 容器测量与运行时投影 ────────────────────────────────────────────

/** 桌面容器当前宽度（没有 DOM 或首帧未生成时为 0）；组件几何经 ctx.box 由此换算。 */
function measuredDeskWidth() {
  try {
    const el = typeof document !== 'undefined' && document.querySelector ? document.querySelector('[data-hd-desktop]') : null;
    const width = el && typeof el.clientWidth === 'number' ? el.clientWidth : 0;
    return width > 0 ? width : 0;
  } catch {
    return 0;
  }
}

/**
 * 在线运行时投影（宿主内存，只读）：已连接的非 prebuilt 子 runtime 条目。运行时
 * 组件据此画计数，不另建接口；无投影时为空数组。
 */
function connectedRuntimes() {
  const agents = Array.isArray(window.allAgents) ? window.allAgents : [];
  return agents
    .filter((agent) => agent && agent.connected === true && agent.source !== 'prebuilt')
    .map((agent) => ({
      id: String(agent.id || ''),
      name: String(agent.name || agent.id || ''),
      workspaceId: String(agent.parent_id || agent.sidebar_entry_id || ''),
      sessionTitle: String(agent.active_workspace_session_title || ''),
    }));
}

// ── 提供方装载 ──────────────────────────────────────────────────────

/**
 * 按清单装载全部提供方（幂等、每提供方只装一次）。清单就是「已安装」的组件集，
 * 装载不看工作空间当下是否可见——可见性只决定卡片画不画（sortedEntries），
 * 不决定模块装不装：启动预载时工作空间清单还没到，按可见性装载会让预载落空。
 */
function ensureProviders() {
  for (const provider of providers) {
    if (providerStates.has(provider.id)) continue;
    const state = { state: 'loading', promise: null, error: null };
    providerStates.set(provider.id, state);
    state.promise = Promise.resolve()
      .then(() => moduleLoader(provider.url))
      .then((mod) => {
        const def = mod?.default;
        if (!def) throw new Error(`提供方模块 ${provider.url} 没有 default export`);
        if (provider.id === SYSTEM_PROVIDER_ID) host().widgets.registerPrimitive(def);
        else host().widgets.register(def, provider.id);
        state.state = 'ready';
      })
      .catch((err) => {
        console.error('[home-desktop] 小组件提供方装载失败：', provider.id, err);
        state.state = 'failed';
        state.error = err;
      })
      .then(() => {
        requestRedraw(true);
      });
  }
}

/** 提供方的卡片当下是否可见：系统组件恒可见；工作空间组件随工作空间可见性。 */
function isProviderVisible(providerId) {
  if (providerId === SYSTEM_PROVIDER_ID) return true;
  return visibleWorkspaces().some((workspace) => workspace.id === providerId);
}

/**
 * 卡片头与弹窗里的提供方名：工作空间组件用宿主投影里的工作空间名（与侧栏
 * 同一份、随语言），不另从模块 label 取第二份；系统组件用模块 label。
 */
function providerNameOf(entry, lang) {
  if (entry.providerId !== SYSTEM_PROVIDER_ID) {
    const workspace = visibleWorkspaces().find((item) => item.id === entry.providerId);
    if (workspace) return workspace.name;
  }
  return pick(entry.providerLabel, lang);
}

/** 桌面当前可画的注册表条目，按稳定序（清单顺序 → 模块声明顺序）。 */
function sortedEntries() {
  return sortWidgetEntries(host().widgets.list(), providerRank)
    .filter((entry) => isProviderVisible(entry.providerId));
}

function entryOf(widgetId) {
  return host().widgets.get(widgetId);
}

// ── 取数调度 ────────────────────────────────────────────────────────

function cardOfEntry(entry) {
  const size = entry.def.defaultSize;
  return { id: entry.def.id, def: entry.def, entry, size, span: SIZE_SPAN[size] || SIZE_SPAN['1x1'] };
}

function needsLoad(rt, def) {
  if (rt.loading) return false;
  const ttl = def.refreshMs === undefined ? DEFAULT_REFRESH_MS : def.refreshMs;
  if (ttl === 0) return true;
  // 有数据或上次失败都按 TTL 节流：失败后每次渲染都重试会打爆故障端点。
  return !(rt.hasData || rt.error) || (Date.now() - rt.loadedAt) >= ttl;
}

/** 确保该卡片有数据：按 TTL 取数，结算后安排重绘。返回运行态。 */
function ensureData(card) {
  const { def } = card;
  let rt = runtime.get(def.id);
  if (!rt) {
    rt = { data: undefined, hasData: false, error: null, loading: false, loadedAt: 0, generation: 0, pending: null };
    runtime.set(def.id, rt);
  }
  if (!needsLoad(rt, def)) return rt;
  const generation = ++rt.generation;
  const settle = (err, data) => {
    if (rt.generation !== generation) return;
    rt.loading = false;
    rt.pending = null;
    rt.loadedAt = Date.now();
    if (err) {
      rt.error = err;
      console.error('[home-desktop] 小组件取数失败：', def.id, err);
    } else {
      rt.data = data;
      rt.hasData = true;
      rt.error = null;
    }
    requestRedraw();
  };
  let result;
  try {
    result = def.load(makeCtx(card, rt));
  } catch (err) {
    settle(err);
    return rt;
  }
  if (result && typeof result.then === 'function') {
    const ttl = def.refreshMs === undefined ? DEFAULT_REFRESH_MS : def.refreshMs;
    if (ttl === 0) {
      settle(new Error('refreshMs: 0 的小组件 load 必须同步返回数据（异步取数请声明刷新间隔）'));
      return rt;
    }
    rt.loading = true;
    // 在飞的取数：预载据此等一轮数据结算，不另发请求
    rt.pending = result.then((data) => settle(null, data), (err) => settle(err));
  } else {
    settle(null, result);
  }
  return rt;
}

function anyLoading() {
  for (const rt of runtime.values()) {
    if (rt.loading) return true;
  }
  return false;
}

/** 是否有一张卡到了刷新点（TTL 已过或还没取过）。 */
function anyDue(cards) {
  return cards.some((card) => {
    const rt = runtime.get(card.def.id);
    return rt ? needsLoad(rt, card.def) : true;
  });
}

/** 刷新节拍：首页正在显示、不在整理、且有用量 / 时钟这类到点的卡时重绘一次。 */
function tickRefresh() {
  if (ui.editing || !isHomeCurrent() || !store || !store.isLoaded()) return;
  const cards = resolveDesktopCards(store.get(), sortedEntries());
  if (cards.length > 0 && anyDue(cards)) rerender();
}

/**
 * 数据结算后的重绘：宏任务去抖，把同一轮先后到达的响应合成一次；只有
 * renderPending（某次渲染发现首页在等数据）时才真的重绘。整理中不重绘。
 */
function requestRedraw(force = false) {
  if (force) ui.renderPending = true;
  if (!ui.renderPending) return;
  if (ui.redrawTimer !== null) return;
  ui.redrawTimer = setTimeout(() => {
    ui.redrawTimer = null;
    if (!ui.renderPending) return;
    ui.renderPending = anyLoading();
    if (ui.editing) return;
    if (!isHomeCurrent()) return;
    rerender();
  }, 0);
}

function rerender() {
  if (typeof window.renderCurrentMainView === 'function') window.renderCurrentMainView();
}

// ── 注入给组件的 ctx ────────────────────────────────────────────────

function makeCtx(card, rt = runtime.get(card.def.id)) {
  const { def } = card;
  const lang = currentLang();
  const span = card.span || SIZE_SPAN[card.size] || SIZE_SPAN['1x1'];
  return {
    size: card.size,
    span,
    /** 卡片正文可用的像素尺寸（分页 / 分档用；口径见 home-desktop-store 的 cardBox）。 */
    box: cardBox(span, ui.deskWidth || DEFAULT_DESK_WIDTH),
    lang,
    isZh: lang === 'zh',
    editing: ui.editing,
    escapeHtml,
    icon,
    timeAgo: (value) => timeAgo(value, lang),
    formatTokens,
    localize: localizeValue,
    /** 动作全名：模板里写 data-action="${ctx.action('open')}"。 */
    action: (name) => `${def.id}.${name}`,
    /** 应用内根路径 → 浏览器最终地址（子路径部署前缀映射）。fetch / EventSource 由 bootstrap 补丁覆盖，<img src> 等标签属性没有补丁，须显式过这里。 */
    assetUrl: (path) => (typeof window.__PROTOCLAW_APP_URL__ === 'function' ? window.__PROTOCLAW_APP_URL__(path) : path),
    /** 组件自管状态（如应用入口的图标顺序），存在桌面布局的 widgetState 节。 */
    get widgetState() { return layoutStore().get().widgetState[def.id] ?? null; },
    setWidgetState(value) {
      layoutStore().apply((layout) => withWidgetState(layout, def.id, value));
      rerender();
    },
    /** 不落盘的重绘（翻页这类纯浏览态变更用；布局数据变更走 setWidgetState）。 */
    refresh: () => rerender(),
    /** 标出一个组件内部可拖动条目（整理模式下由桌面识别拖放并调 onReorder）。 */
    draggable: (itemId) => `draggable="true" data-hd-drag="${escapeHtml(def.id)}" data-hd-drag-id="${escapeHtml(itemId)}"`,
    // 宿主导航与能力（经注入，组件不裸引用宿主符号）
    navigate: (agentId) => Promise.resolve(
      typeof window.handlePrebuiltAgentClick === 'function' ? window.handlePrebuiltAgentClick(agentId) : undefined,
    ),
    openSession: (agentId, sessionId) => {
      if (typeof window.navigateToWorkspaceSession !== 'function') return;
      window.navigateToWorkspaceSession(agentId, sessionId).catch((err) => {
        console.error('[home-desktop] 打开会话失败：', agentId, sessionId, err);
      });
    },
    /** 打开一个线程宿主会话（coder / IM 线路这类以线程寻址的会话）。 */
    openThread: (agentId, threadId) => {
      if (typeof window.openConversationTarget !== 'function') return Promise.resolve({ ok: false, reason: 'unsupported' });
      return Promise.resolve(window.openConversationTarget({ agentId, threadId })).catch((err) => {
        console.error('[home-desktop] 打开线程失败：', agentId, threadId, err);
        return { ok: false, reason: 'error' };
      });
    },
    /** 线程投影（只读，宿主内存）：线程清单未就绪时为 null。 */
    thread: (threadId) => (typeof window.getThreadById === 'function' ? (window.getThreadById(threadId) ?? null) : null),
    /** 某工作空间的 runtime 是否在线（门户类组件据此画运行状态）。 */
    isAgentConnected: (agentId) => (Array.isArray(window.allAgents) ? window.allAgents : [])
      .some((agent) => agent && agent.id === agentId && agent.connected),
    openSettings: () => { if (typeof window.openSettings === 'function') window.openSettings(); },
    openUsageInfo: () => { if (typeof window.openUsageInfo === 'function') window.openUsageInfo(); },
    /** 桌面壳自己的两个入口：页头组件（无边界、required）把「添加组件 / 整理桌面」作为内部组成。 */
    openPicker: () => openPicker(),
    toggleEdit: () => { ui.editing = !ui.editing; rerender(); },
    workspaces: visibleWorkspaces,
    runtimes: connectedRuntimes,
    connectedRuntimeCount: () => connectedRuntimes().length,
    /** 上次取数的运行态（loading / error / loadedAt），组件据此画刷新中的提示。 */
    state: rt ? { loading: rt.loading, error: rt.error, loadedAt: rt.loadedAt } : { loading: false, error: null, loadedAt: 0 },
  };
}

// ── 渲染 ────────────────────────────────────────────────────────────

/** 卡片右上角「打开提供方」：组件可自带 open；工作空间组件缺省导航到提供方；系统组件无。 */
function openHandlerOf(entry) {
  const def = entry.def;
  if (typeof def.open === 'function') return (ctx) => def.open(ctx);
  if (entry.providerId !== SYSTEM_PROVIDER_ID) return (ctx) => ctx.navigate(entry.providerId);
  return null;
}

/** 「打开」按钮的提示语：自带 open 的组件可用 openLabel 说明去向（如「用量详情」），缺省是打开提供方。 */
function openTitleOf(entry, lang) {
  if (typeof entry.def.open === 'function') {
    return pick(entry.def.openLabel, lang) || text('打开', 'Open');
  }
  return text('打开', 'Open ') + providerNameOf(entry, lang);
}

function renderErrorCard(err) {
  const detail = err && err.message ? String(err.message) : String(err ?? '');
  return '<div class="hd-card-error">' + icon('warning')
    + '<div><b>' + escapeHtml(text('这张卡片暂时无法显示', 'This card failed to load')) + '</b>'
    + (detail ? '<small>' + escapeHtml(detail) + '</small>' : '') + '</div></div>';
}

function renderCard(card) {
  const { def, entry, size } = card;
  const lang = currentLang();
  const rt = runtime.get(def.id);
  const ctx = makeCtx(card, rt);
  let body;
  if (rt?.hasData) {
    try {
      body = String(def.render(rt.data, ctx) ?? '');
    } catch (err) {
      console.error('[home-desktop] 小组件渲染失败：', def.id, err);
      body = renderErrorCard(err);
    }
  } else if (rt?.error) {
    body = renderErrorCard(rt.error);
  } else {
    body = '<div class="hd-card-loading">' + escapeHtml(text('加载中…', 'Loading…')) + '</div>';
  }

  const open = openHandlerOf(entry);
  const editing = ui.editing;
  const required = def.required === true;
  const borderless = def.borderless === true;
  const title = pick(def.title, lang);
  const providerName = providerNameOf(entry, lang);
  const widgetAttr = escapeHtml(def.id);
  const editControls = editing
    ? '<span class="hd-edit-ctl">'
      + (def.sizes.length > 1
        ? `<button class="hd-icon-btn hd-size-btn" type="button" data-action="home-desktop.cycleSize" data-widget="${widgetAttr}" title="${escapeHtml(text('切换尺寸', 'Cycle size'))}">${icon('resize')}${SIZE_LABEL[size]}</button>`
        : '')
      + (required
        ? `<span class="hd-lock" title="${escapeHtml(text('固定在桌面，不可移除', 'Fixed on the desktop, cannot be removed'))}">${icon('lock')}${escapeHtml(text('固定', 'Fixed'))}</span>`
        : `<button class="hd-icon-btn is-danger" type="button" data-action="home-desktop.remove" data-widget="${widgetAttr}" title="${escapeHtml(text('从桌面移除', 'Remove from desktop'))}">${icon('close')}</button>`
          + `<span class="hd-icon-btn" aria-hidden="true" title="${escapeHtml(text('拖动排序', 'Drag to reorder'))}">${icon('grip')}</span>`)
      + '</span>'
    : '';
  // 「打开」浮在卡片右上角，悬停卡片才出现（样式见 .hd-card-open）；整理态不画。
  const openTitle = escapeHtml(openTitleOf(entry, lang));
  const openButton = open && !editing
    ? `<button class="hd-icon-btn hd-card-open" type="button" data-action="home-desktop.open" data-widget="${widgetAttr}" title="${openTitle}" aria-label="${openTitle}">${icon('arrow')}</button>`
    : '';

  // 不用 <header>：全局样式对 header 元素有顶栏规则（56px 高、玻璃底、底边线），
  // 会把卡片头压扁；标题语义由卡片正文的 aria-label 与页头组件的 h1 承担。
  // 无边界组件（页头）不画卡片头；整理态的控件浮在右上角。
  const head = borderless
    ? (editing ? `<div class="hd-card-head is-float"><span class="hd-card-actions">${editControls}</span></div>` : '')
    : `<div class="hd-card-head">`
      + `<span class="hd-prov" title="${escapeHtml(text('由 ', 'Provided by ') + providerName + text(' 提供', ''))}">${icon(entry.providerIcon)}<span class="hd-prov-name">${escapeHtml(providerName)}</span>${entry.primitive ? `<span class="hd-tag">${escapeHtml(text('系统组件', 'System'))}</span>` : ''}</span>`
      + `<span class="hd-card-actions">${editControls}</span>`
    + `</div>`;
  const classes = ['hd-card', `hd-size-${size}`];
  if (borderless) classes.push('is-borderless');
  if (required) classes.push('is-required');
  if (editing) classes.push('is-editing');
  const draggable = editing && !required ? ' draggable="true"' : '';

  return `<article class="${classes.join(' ')}" data-widget="${widgetAttr}"${draggable}>`
    + head
    + openButton
    + `<div class="hd-body" data-widget-body="${widgetAttr}" aria-label="${escapeHtml(title)}">${body}</div>`
  + `</article>`;
}

/**
 * primitive block `desktop` 的渲染器（home metadata 声明该 block）。
 *
 * 桌面没有独立的页头：标题、slogan 与「添加组件 / 整理桌面」由 required 且
 * borderless 的系统组件 claw.hero 画在网格第一格，与卡片走同一套合成与渲染。
 */
function renderDesktop(agent, block) {
  ensureProviders();
  const storeRef = layoutStore();
  const ready = storeRef.isLoaded();
  // 布局首次读取是异步的：落定后要有人重绘，否则骨架会一直停到别的渲染发生。
  if (!ready) storeRef.load().then(() => requestRedraw(true));
  // 先量容器宽（旧 DOM 还在时不变量一变），卡片几何（ctx.box）按它算。
  const measured = measuredDeskWidth();
  if (measured > 0) ui.deskWidth = measured;
  const usedWidth = ui.deskWidth || DEFAULT_DESK_WIDTH;
  const entries = sortedEntries();
  const cards = ready ? resolveDesktopCards(storeRef.get(), entries) : [];
  for (const card of cards) ensureData(card);
  if (anyLoading()) ui.renderPending = true;

  let board;
  if (!ready) {
    board = `<div class="hd-board-skeleton">${escapeHtml(text('正在读取桌面布局…', 'Loading desktop layout…'))}</div>`;
  } else if (cards.length === 0) {
    board = `<div class="hd-board-empty">${escapeHtml(text('桌面上还没有组件。', 'No widgets on the desktop yet.'))}`
      + ` <button class="hd-link" type="button" data-action="home-desktop.openPicker">${escapeHtml(text('添加组件', 'Add widgets'))}</button></div>`;
  } else {
    board = cards.map(renderCard).join('');
  }
  const pending = providerStates.size > 0 && [...providerStates.values()].some((state) => state.state === 'loading');
  // 首帧 DOM 还没生成时用的是基准宽：HTML 落进容器后量一次真实宽度，不同则重绘
  // 一次（按容器宽度分页的组件因此得到正确容量）。宽度相等即停，不会循环。
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(() => {
      if (ui.editing || !isHomeCurrent()) return;
      const actual = measuredDeskWidth();
      if (actual > 0 && Math.abs(actual - usedWidth) > 2) rerender();
    });
  }
  return '<main class="hd-desk" data-hd-desktop>'
    + `<section class="hd-board" data-hd-board aria-label="${escapeHtml(text('桌面小组件', 'Desktop widgets'))}">${board}</section>`
    + (pending ? `<div class="hd-desk-note">${escapeHtml(text('正在装载组件…', 'Loading widgets…'))}</div>` : '')
  + '</main>';
}

/**
 * 启动链路预载：装载全部提供方、读布局、按卡片各自的存档尺寸各取一轮数据，
 * 等这一轮取数结算（成功或失败）后才算完成——首页首开时数据已在缓存里。
 * 不设重绘标记（首页此刻未必显示）。
 */
function preload() {
  ensureProviders();
  const loads = [...providerStates.values()].map((state) => state.promise);
  return Promise.all([layoutStore().load().catch(() => null), Promise.all(loads)]).then(([layout]) => {
    const cards = resolveDesktopCards(layout || emptyDesktopLayout(), sortedEntries());
    const pending = [];
    for (const card of cards) {
      const rt = ensureData(card);
      if (rt.pending) pending.push(rt.pending);
    }
    return Promise.all(pending);
  });
}

host().blocks.registerPrimitive('desktop', renderDesktop);
host().widgets.setPreloader(preload);
// 组件动作处理器第三参的 ctx：按 widget id 现取，与 render 时的注入同形。
host().widgets.setActionContextResolver((widgetId) => {
  const entry = entryOf(widgetId);
  return entry ? makeCtx(cardOfEntry(entry)) : null;
});

// ── 添加组件弹窗（挂 body，整页重渲染不影响它）──────────────────────

function pickerDialog() {
  let dialog = document.getElementById('hd-picker');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'hd-picker';
    dialog.className = 'hd-picker';
    dialog.setAttribute('aria-labelledby', 'hd-picker-title');
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closePicker();
    });
    dialog.addEventListener('close', () => { ui.pickerOpen = false; });
    document.body.appendChild(dialog);
  }
  return dialog;
}

function renderPicker() {
  const dialog = pickerDialog();
  const lang = currentLang();
  const entries = sortedEntries();
  const layout = layoutStore().get();
  const row = (entry) => {
    const added = isOnDesktop(layout, entry.def);
    const description = pick(entry.def.description, lang);
    const providerName = providerNameOf(entry, lang);
    const sizes = (Array.isArray(entry.def.sizes) ? entry.def.sizes : [])
      .map((size) => `<i${size === entry.def.defaultSize ? ' class="is-default"' : ''}>${escapeHtml(SIZE_LABEL[size] || size)}</i>`).join('');
    const tail = entry.def.required
      ? `<span class="hd-pick-fixed" title="${escapeHtml(text('固定在桌面，不可移除', 'Fixed on the desktop, cannot be removed'))}">${icon('lock')}${escapeHtml(text('固定在桌面', 'Fixed'))}</span>`
      : `<button class="hd-pick-btn${added ? ' is-added' : ''}" type="button" data-action="home-desktop.toggleWidget" data-widget="${escapeHtml(entry.def.id)}">${escapeHtml(added ? text('移除', 'Remove') : text('添加', 'Add'))}</button>`;
    return '<div class="hd-pick-row">' + icon(entry.providerIcon)
      + `<div class="hd-pick-main"><b>${escapeHtml(pick(entry.def.title, lang))}</b><small>${escapeHtml(providerName + (description ? ' · ' + description : ''))}</small></div>`
      + `<span class="hd-pick-sizes" aria-label="${escapeHtml(text('支持的尺寸', 'Supported sizes'))}">${sizes}</span>`
      + tail
      + '</div>';
  };
  const system = entries.filter((entry) => entry.primitive);
  const groups = [];
  if (system.length > 0) {
    groups.push({ label: text('系统组件 · Claw 自己提供', 'System widgets · provided by Claw'), rows: system.map(row).join('') });
  }
  const byProvider = new Map();
  for (const entry of entries) {
    if (entry.primitive) continue;
    if (!byProvider.has(entry.providerId)) byProvider.set(entry.providerId, []);
    byProvider.get(entry.providerId).push(entry);
  }
  for (const [providerId, list] of byProvider) {
    groups.push({ label: text('工作空间组件 · ', 'Workspace widgets · ') + providerNameOf(list[0], lang), rows: list.map(row).join('') });
  }
  const failed = [...providerStates.entries()].filter(([, state]) => state.state === 'failed');
  const failedHtml = failed.map(([providerId]) => `<div class="hd-pick-row is-failed">${icon('warning')}<div class="hd-pick-main"><b>${escapeHtml(text('组件装载失败', 'Widget provider failed to load'))}</b><small>${escapeHtml(providerId + text(' · 刷新页面后重试', ' · reload the page to retry'))}</small></div></div>`).join('');

  dialog.innerHTML = '<div class="hd-pick-head">'
      + `<h2 id="hd-picker-title">${escapeHtml(text('添加组件', 'Add widgets'))}</h2>`
      + `<button class="hd-link" type="button" data-action="home-desktop.resetLayout">${escapeHtml(text('恢复默认布局', 'Reset layout'))}</button>`
      + `<button class="hd-icon-btn" type="button" data-action="home-desktop.closePicker" aria-label="${escapeHtml(text('关闭', 'Close'))}">${icon('close')}</button>`
    + '</div>'
    + '<div class="hd-pick-scroll">'
      + groups.map((group) => `<section class="hd-pick-group"><h3>${escapeHtml(group.label)}</h3>${group.rows}</section>`).join('')
      + failedHtml
    + '</div>';
}

function openPicker() {
  ensureProviders();
  renderPicker();
  const dialog = pickerDialog();
  ui.pickerOpen = true;
  if (!dialog.open) dialog.showModal();
}

function refreshPicker() {
  const dialog = document.getElementById('hd-picker');
  if (dialog?.open) renderPicker();
}

function closePicker() {
  const dialog = document.getElementById('hd-picker');
  if (dialog?.open) dialog.close();
  ui.pickerOpen = false;
}

// ── 动作（data-action 分发）────────────────────────────────────────
// 对象字面量直接传给 registerMany：门禁（frontend-inline-events-gate）按
// registerMany 的字面量键核对 data-action 是否都有注册点。分发器是 classic
// 脚本、先于模块相执行；缺了就是装配错误，让它抛，不要静默留下一批死动作。
// 写布局的动作返回落盘 Promise：先乐观重绘，程序化调用方（宿主转发、测试）
// 可 await 到落盘完成；DOM 分发不看返回值。
window.ClawFW.actions.registerMany({
  'home-desktop.toggleEdit': () => {
    ui.editing = !ui.editing;
    rerender();
  },
  'home-desktop.openPicker': () => openPicker(),
  'home-desktop.closePicker': () => closePicker(),
  'home-desktop.resetLayout': () => {
    const done = layoutStore().reset();
    rerender();
    refreshPicker();
    return done;
  },
  'home-desktop.open': (el) => {
    const entry = entryOf(el.dataset.widget);
    const open = entry ? openHandlerOf(entry) : null;
    if (entry && open) open(makeCtx(cardOfEntry(entry)));
  },
  'home-desktop.cycleSize': (el) => {
    const id = el.dataset.widget;
    const entry = entryOf(id);
    if (!entry) return;
    const current = resolveDesktopCards(layoutStore().get(), [entry]).find((card) => card.id === id)?.size || entry.def.defaultSize;
    const done = layoutStore().apply((layout) => ({ ...layout, sizes: { ...layout.sizes, [id]: nextSize(entry.def, current) } }));
    rerender();
    return done;
  },
  'home-desktop.remove': (el) => {
    const entry = entryOf(el.dataset.widget);
    if (!entry || entry.def.required) return;
    const done = layoutStore().apply((layout) => toggleWidget(layout, entry.def, false));
    rerender();
    refreshPicker();
    return done;
  },
  'home-desktop.toggleWidget': (el) => {
    const entry = entryOf(el.dataset.widget);
    if (!entry || entry.def.required) return;
    const done = layoutStore().apply((layout) => toggleWidget(layout, entry.def));
    rerender();
    refreshPicker();
    return done;
  },
}, ACTION_OWNER);

// ── 拖放（document 级委托：整页重渲染会换掉容器节点，监听不能挂在容器上）──
// 两种拖动：整理模式下的整卡拖动（改 order）与组件内部条目拖动（调 onReorder）。
// 条目拖动优先识别：条目在卡片内部，不识别就会把卡内排序当成整卡换位。

function dragTargetOf(event, selector) {
  const node = event.target;
  return node && typeof node.closest === 'function' ? node.closest(selector) : null;
}

function clearDragMarks() {
  document.querySelectorAll('.hd-card.is-dragging, .hd-card.is-target, [data-hd-drag].is-target').forEach((node) => {
    node.classList.remove('is-dragging', 'is-target');
  });
}

document.addEventListener('dragstart', (event) => {
  if (!ui.editing) return;
  const item = dragTargetOf(event, '[data-hd-drag]');
  if (item) {
    ui.drag = { kind: 'item', widgetId: item.dataset.hdDrag, id: item.dataset.hdDragId };
  } else {
    const card = dragTargetOf(event, '.hd-card.is-editing');
    if (!card) return;
    ui.drag = { kind: 'card', widgetId: card.dataset.widget };
    card.classList.add('is-dragging');
  }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', ui.drag.widgetId);
  }
});

document.addEventListener('dragover', (event) => {
  if (!ui.editing || !ui.drag) return;
  if (!dragTargetOf(event, '.hd-board')) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
});

document.addEventListener('dragenter', (event) => {
  if (!ui.editing || !ui.drag) return;
  if (ui.drag.kind === 'item') {
    const item = dragTargetOf(event, '[data-hd-drag]');
    if (!item || item.dataset.hdDrag !== ui.drag.widgetId || item.dataset.hdDragId === ui.drag.id) return;
    clearDragMarks();
    item.classList.add('is-target');
    return;
  }
  const card = dragTargetOf(event, '.hd-card');
  if (!card || card.dataset.widget === ui.drag.widgetId) return;
  clearDragMarks();
  card.classList.add('is-target');
});

document.addEventListener('drop', (event) => {
  if (!ui.editing || !ui.drag) return;
  if (ui.drag.kind === 'item') {
    const item = dragTargetOf(event, '[data-hd-drag]');
    if (!item || item.dataset.hdDrag !== ui.drag.widgetId) return;
    event.preventDefault();
    const from = ui.drag.id;
    const to = item.dataset.hdDragId;
    ui.drag = null;
    if (from === to) return;
    const entry = entryOf(item.dataset.hdDrag);
    if (entry && typeof entry.def.onReorder === 'function') {
      entry.def.onReorder(from, to, makeCtx(cardOfEntry(entry)));
    }
    return;
  }
  const card = dragTargetOf(event, '.hd-card');
  if (!card) return;
  event.preventDefault();
  const from = ui.drag.widgetId;
  const to = card.dataset.widget;
  ui.drag = null;
  if (from !== to) {
    layoutStore().apply((layout) => ({ ...layout, order: moveItem(effectiveOrder(layout, sortedEntries()), from, to) }));
    rerender();
  }
});

document.addEventListener('dragend', () => {
  ui.drag = null;
  clearDragMarks();
});

// ── 刷新节拍与尺寸变化 ──────────────────────────────────────────────

let refreshTimer = null;
function startRefreshTicker() {
  if (refreshTimer !== null) return;
  refreshTimer = setInterval(tickRefresh, REFRESH_TICK_MS);
  // Node 测试环境：定时器不栓住事件循环（浏览器里 setInterval 返回数字，无 unref）。
  if (refreshTimer && typeof refreshTimer.unref === 'function') refreshTimer.unref();
}
startRefreshTicker();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('resize', () => {
    if (ui.resizeTimer !== null) clearTimeout(ui.resizeTimer);
    ui.resizeTimer = setTimeout(() => {
      ui.resizeTimer = null;
      if (isHomeCurrent()) rerender();
    }, 180);
    if (ui.resizeTimer && typeof ui.resizeTimer.unref === 'function') ui.resizeTimer.unref();
  });
}

export const __homeDesktopInternals = {
  renderDesktop,
  ensureProviders,
  preload,
  visibleWorkspaces,
  providerStates,
  runtime,
  ui,
  sortedEntries,
  tickRefresh,
};
