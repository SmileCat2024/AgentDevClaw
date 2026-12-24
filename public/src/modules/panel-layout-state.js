/**
 * panel-layout-state.js — 右栏布局状态的唯一持有者（ADR-0067）
 *
 * 三类性质不同的状态各归其主（ADR-0067 决策 1）：
 *   - 页面的面板偏好（是否打开、打开哪个面板）：每个页面一条记录，只在本模块
 *     内存里；服务端布局记录的 `openPage` 是其中一条刷新种子（镜像写出、加载后
 *     应用一次），不是权威。
 *   - 右栏宽度：全局一个值，模块内存 + 浏览器本地 `agentdev-feature-panel-width`。
 *   - 屏幕上打开的面板（render-entry-state 的 activeFeaturePanel）：只读投影，
 *     只由本模块的对账写入。
 *
 * 叶子边界：只 import render-entry-state（写投影）与 panel-instance-identity
 * （算页面身份）。不 import 面板宿主 / 布局存储 / rail-customize——呈现动作与
 * 镜像写入经注入进来（与 panel-layout-store 的 provider 注入同一做法），避免
 * import 环。
 *
 * 页面身份（ADR-0059 §4 的范围键）：对话页面取当前对话的范围键（有线程按线程
 * `thread:<工作空间>:<线程>`，无线程按会话 `session:<工作空间>:<会话>`），其余页面
 * 取 `ws:<工作空间>`。`pageByIdentity` 让同一次访问始终对应同一个页面对象：线程
 * 索引到达后页面键从会话键迁到线程键，记录随之迁移，同一条记录不会裂成两个页面。
 *
 * 刷新种子（ADR-0067 不变量 6）：只在页面生命周期内、当前页面仍是启动落点时应用
 * 一次。启动落点是「第一次拿到非空 agentId 的那次对账」算出的页面；同一工作空间
 * 内的页面键跟进（线程索引迟到、首屏工作空间页面随后细化到对话）不算离开，跨
 * 工作空间切换一律算离开（种子作废）——后者若也当作细化，用户从首页主动点开别的
 * 空间的对话时，会在对方布局取回后迟到展开面板（先关后开）。
 *
 * 时序：本模块在模块相求值（kernel-entry 的 import 链），宽度从 localStorage
 * 读一次；对账发生在主视图渲染等调用期，全部同步，不依赖网络。
 */

import { activeFeaturePanel, setActiveFeaturePanel } from './render-entry-state.js';
import { currentConversationScope, scopeKey } from './panel-instance-identity.js';

// ── 宽度（全局一个值）──────────────────────────────────────────────

const WIDTH_STORAGE_KEY = 'agentdev-feature-panel-width';
/** 右栏宽度的上下限：唯一来源，拖动钳制与级联收窄都取这里（app-ui 不再写数字）。 */
export const PANEL_WIDTH_MIN = 300;
export const PANEL_WIDTH_MAX = 750;
const WIDTH_DEFAULT = 460;

/**
 * 右栏在本窗口允许收到的最小宽度：窄窗口（≤1100px）放宽 100px，让面板在更窄
 * 的窗口里也放得下。手动拖动、级联收窄与窗口变化的钳制共用这一条。
 */
export function panelMinWidthForWindow(innerWidth) {
  return Number(innerWidth) <= 1100 ? PANEL_WIDTH_MIN : 400;
}

// 本模块是 ESM，可能被无 window 的宿主（node 测试）调用期求值；裸 window 在
// 那里是未声明标识符。宿主能力一律经 hostWindow() 取。
const hostWindow = () => (typeof window === 'undefined' ? null : window);

/** 读回用户设定的宽度：合法有限数（300–750）才采用，否则回默认值。 */
function readStoredWidth() {
  try {
    const raw = hostWindow()?.localStorage?.getItem?.(WIDTH_STORAGE_KEY);
    if (raw == null) return WIDTH_DEFAULT;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < PANEL_WIDTH_MIN || value > PANEL_WIDTH_MAX) return WIDTH_DEFAULT;
    return value;
  } catch {
    return WIDTH_DEFAULT; // 浏览器存储不可用（隐私模式等）按默认值渲染
  }
}

let featurePanelWidth = readStoredWidth();

export function getFeaturePanelWidth() {
  return featurePanelWidth;
}

/** 只改内存：拖动过程中每帧都会调用，落盘留给松手（ADR-0067 不变量 4）。 */
export function setFeaturePanelWidth(value) {
  featurePanelWidth = value;
}

/** 用户拖动分割条松手时调用：写浏览器本地，跨刷新保留。 */
export function persistFeaturePanelWidth() {
  const storage = hostWindow()?.localStorage;
  if (!storage || typeof storage.setItem !== 'function') return;
  try {
    storage.setItem(WIDTH_STORAGE_KEY, String(featurePanelWidth));
  } catch { /* 写不进去就只用内存值，不影响本次会话 */ }
}

// ── 「放得下」的唯一规则（纯计算，不读 DOM）──────────────────────────

/**
 * 纯计算：右栏按打开计时，让中央区回到下限需要哪些动作。顺序与成本同用户手动
 * 拖动：先收左栏，再把右栏收窄（下限与手动拖动一致）。
 * 返回 null 表示右栏收到下限也放不下——调用方据此置「空间不足」。
 *
 * 输入全部由调用方量好：`chromeWidth` 是右栏图标条宽度（56），`panelWidth` 是
 * 右栏此刻占的宽度，`panelMinWidth` 是它允许收到的最小宽度。
 */
export function planPanelFit({
  innerWidth,
  sidebarOccupied,
  sidebarCollapsible,
  panelWidth,
  panelMinWidth,
  centralMinWidth,
  chromeWidth,
}) {
  const centralOf = (sidebar, panel) => innerWidth - sidebar - panel - chromeWidth;
  let central = centralOf(sidebarOccupied, panelWidth);
  if (central >= centralMinWidth) {
    return { collapseSidebar: false, panelWidth };
  }

  // 1) 收起左栏（左栏是抽屉 / 已收起 / 用户刚展开时跳过）
  let collapseSidebar = false;
  let sidebar = sidebarOccupied;
  if (sidebarCollapsible && sidebarOccupied > 0) {
    collapseSidebar = true;
    sidebar = 0;
    central = centralOf(sidebar, panelWidth);
    if (central >= centralMinWidth) return { collapseSidebar, panelWidth };
  }

  // 2) 右栏收窄到下限，仍不足 → 放不下
  const nextPanelWidth = Math.max(panelMinWidth, panelWidth - (centralMinWidth - central));
  if (centralOf(sidebar, nextPanelWidth) < centralMinWidth) return null;
  return { collapseSidebar, panelWidth: nextPanelWidth };
}

// ── 页面偏好（每个页面一条记录）────────────────────────────────────

/** 记录与身份表的容量上限：壳层内部状态，正常数量远低于此。 */
const PAGE_RECORD_LIMIT = 200;

const pagePanels = new Map(); // pageKey → { panelId, agentId }
// 空间不足是窗口级的环境条件（ADR-0067 不变量 3）：为真时任何页面都不投影面板。
// 它不由页面记录表达——「放不放得下」只取决于窗口、左栏与右栏下限。
let spaceBlocked = false;
const pageByIdentity = new Map(); // `${agentId}|${sessionId}` → 当前页面对象（身份粘滞）
let current = null; // { key, agentId, sessionId, threadId }
let lastContext = null; // { agentId, surface, availablePanelIds }
let presentationHidden = new Set();
let presenter = null;
let openPageSink = null;
let lastMirror = null; // { page, panel }：上次写出的镜像
let presenting = false;
let presentPending = false;

// 刷新种子（ADR-0067 不变量 6）：服务端布局记录的 openPage，只在页面生命周期
// 内、当前页面仍是启动落点时应用一次。
let seed = null; // { page, panel, agentId }
let seedApplied = false;
let seedVoid = false;
let bootTarget = null; // 启动落点页面

function trimInsertionOrder(map, keepKey) {
  while (map.size > PAGE_RECORD_LIMIT) {
    let dropped = null;
    for (const key of map.keys()) {
      if (key === keepKey) continue;
      dropped = key;
      break;
    }
    if (dropped === null) break;
    map.delete(dropped);
  }
}

/** 记录随页面键迁移（会话键 → 线程键）：目标键已有记录则保留目标、丢弃旧记录。 */
function promotePageRecord(fromKey, toKey) {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const record = pagePanels.get(fromKey);
  if (!record) return;
  if (!pagePanels.has(toKey)) pagePanels.set(toKey, record);
  pagePanels.delete(fromKey);
}

/**
 * 算当前页面。`agentId` 为空 → 没有当前页面（投影为空）。
 * 对话页面的范围由 currentConversationScope() 给出；范围的工作空间与上下文
 * 不一致时（切换瞬态的错位）按工作空间页面处理，避免把记录写到别的工作空间的键上。
 */
function resolvePage(agentId, surface) {
  if (!agentId) return null;
  if (surface === 'chat') {
    const scope = currentConversationScope();
    if (scope && scope.agentId === agentId) {
      const identityKey = `${agentId}|${scope.sessionId || ''}`;
      const known = pageByIdentity.get(identityKey);
      if (known) {
        // 身份粘滞 + 提升：线程索引到达后把记录迁到线程键，页面对象原地更新
        if (!known.threadId && scope.threadId) {
          const nextKey = scopeKey(scope);
          promotePageRecord(known.key, nextKey);
          known.key = nextKey;
          known.threadId = scope.threadId;
        }
        return known;
      }
      const page = {
        key: scopeKey(scope) || `ws:${agentId}`,
        agentId,
        sessionId: String(scope.sessionId || ''),
        threadId: String(scope.threadId || ''),
      };
      pageByIdentity.set(identityKey, page);
      trimInsertionOrder(pageByIdentity, identityKey);
      return page;
    }
  }
  return { key: `ws:${agentId}`, agentId, sessionId: '', threadId: '' };
}

/**
 * 与启动落点是否同一目标：工作空间相同，且页面键、会话号、线程号有一项相同
 * （允许线程索引迟到：同一对话先按会话键、后按线程键到达）。
 */
function isSameBootTarget(page) {
  if (!bootTarget || !page || bootTarget.agentId !== page.agentId) return false;
  return bootTarget.key === page.key
    || (!!bootTarget.sessionId && bootTarget.sessionId === page.sessionId)
    || (!!bootTarget.threadId && bootTarget.threadId === page.threadId);
}

/**
 * 启动落点还停在工作空间页面（首屏先渲染工作空间 surface，随后才进入对话）。
 * 只有同一工作空间内「先按工作空间、后细化到对话」才算同一次启动落点：细化时
 * 把落点换成对话页面，见 syncPanelToView 的到达处理。
 *
 * 判据只回答「这个落点是不是工作空间页面」；「细化到的对话仍属同一工作空间」
 * 由调用处比较两者的 agentId——本函数拿不到目标页面，无法单独认定「仍在启动
 * 落点」。
 */
function isWorkspaceBootTarget(page) {
  return !!page && !page.sessionId && !page.threadId;
}

/** 种子应用：条件不满足就保持关闭，不重试、不加时间窗口（ADR-0067 §4.5）。 */
function tryApplySeed() {
  if (!seed || seedApplied || seedVoid || !current) return;
  if (seed.agentId !== current.agentId) return;
  if (seed.page !== current.key) return;
  if (pagePanels.has(current.key)) {
    // 内存记录优先于种子。标记已应用：否则用户随后显式关闭该页面的面板，
    // 下一次对账会把种子重新写回去，等于撤销用户的明确决定。
    seedApplied = true;
    return;
  }
  seedApplied = true;
  if (seed.panel) pagePanels.set(current.key, { panelId: seed.panel, agentId: current.agentId });
}

/** 面板在当前视图是否可用：可用集合、呈现配置、注册表三道过滤。 */
function isPanelUsable(panelId, context) {
  const available = context?.availablePanelIds;
  if (available && typeof available.has === 'function' && !available.has(panelId)) return false;
  if (presentationHidden.has(panelId)) return false;
  const registry = hostWindow()?.ClawPanels;
  if (registry && typeof registry.get === 'function') return !!registry.get(panelId);
  return true; // 测试宿主没有注册表：跳过注册表这一项
}

/**
 * 没有新上下文的对账（显式开关、摘除、呈现配置变化）沿用上次渲染的上下文。
 * 可用集合是渲染时刻的快照，注册表在两次渲染之间仍可能变（插件装载后面板
 * 才出现，而按钮已由 notifyRegistryChanged 重建）——这时按注册表现算一次，
 * 否则用户点开刚装载的面板会被过期快照挡掉。
 */
function refreshAvailability() {
  if (!lastContext) return;
  const registry = hostWindow()?.ClawPanels;
  if (!registry || typeof registry.getAvailable !== 'function') return;
  const panels = registry.getAvailable({ agentId: lastContext.agentId, surface: lastContext.surface });
  lastContext.availablePanelIds = new Set(Array.isArray(panels) ? panels.map((panel) => panel.id) : []);
}

function writeProjection(next) {
  if (activeFeaturePanel === next) return false;
  setActiveFeaturePanel(next);
  return true;
}

/** 镜像写出：`{ page, panel }` 反映「本空间最后到达的页面及其当时打开的面板」。 */
function emitMirror() {
  if (!current || typeof openPageSink !== 'function') return;
  const panel = pagePanels.get(current.key)?.panelId ?? null;
  if (lastMirror && lastMirror.page === current.key && lastMirror.panel === panel) return;
  lastMirror = { page: current.key, panel };
  openPageSink({ ...lastMirror });
}

/**
 * 投影变化后的呈现。呈现期间（presenter 调用栈内）再次发生的对账只记待办，
 * 不重入 presenter；退出后按最终投影补调一次。presenter 以 activeFeaturePanel
 * 的当前值为准，不信任这里算出的值。
 */
function presentTransition(options) {
  if (typeof presenter !== 'function') return;
  if (presenting) {
    presentPending = true;
    return;
  }
  presenting = true;
  try {
    let userAction = options.userAction === true;
    let anchor = options.anchor ?? null;
    let arrived = options.arrived === true;
    let guard = 0;
    presentPending = true;
    while (presentPending && guard < 8) {
      presentPending = false;
      guard += 1;
      presenter({ userAction, anchor, arrived });
      // 补调只补呈现，不重复用户动作的滚动锚定与到达语义
      userAction = false;
      anchor = null;
      arrived = false;
    }
  } finally {
    presenting = false;
  }
}

/**
 * 对账：投影的唯一写入口（ADR-0067 不变量 2）。同步计算，不依赖网络。
 *
 * @param {{agentId: string|null, surface: 'chat'|'workspace', availablePanelIds: Set<string>}} [context]
 *   省略时沿用上一次的上下文与当前页面，只重算投影。
 * @param {{userAction?: boolean, anchor?: object|null}} [options]
 * @returns {{active: string|null, previous: string|null, changed: boolean, userAction: boolean}}
 */
export function syncPanelToView(context, options = {}) {
  const previous = activeFeaturePanel;
  if (context) {
    lastContext = {
      agentId: context.agentId || null,
      surface: context.surface === 'workspace' ? 'workspace' : 'chat',
      availablePanelIds: context.availablePanelIds || new Set(),
    };
  } else {
    refreshAvailability();
  }
  const page = lastContext ? resolvePage(lastContext.agentId, lastContext.surface) : null;
  const previousKey = current ? current.key : null;
  const arrived = (page ? page.key : null) !== previousKey;
  // 同线程换代不算离开页面（种子与开关偏好不变），但面板的数据地址要随正文更新。
  const contentChanged = arrived || page?.sessionId !== current?.sessionId;
  current = page;

  if (!page) {
    // 没有当前页面（页面加载中 / 没有聚焦工作空间）：投影为空，镜像不动
    const changed = writeProjection(null);
    if (changed) presentTransition(options);
    return { active: activeFeaturePanel, previous, changed, userAction: options.userAction === true };
  }

  if (arrived) {
    if (!bootTarget) {
      bootTarget = page;
    } else if (isSameBootTarget(page)) {
      // 线程索引迟到等情形：页面键变了但仍是同一目标，落点跟进新键
      bootTarget = page;
    } else if (isWorkspaceBootTarget(bootTarget) && bootTarget.agentId === page.agentId) {
      // 首屏先落在工作空间页面、随后在同一工作空间内细化到对话：同一次启动落点。
      // 跨工作空间不是细化——那是离开启动落点，种子作废（不变量 6）。
      bootTarget = page;
    } else {
      seedVoid = true; // 离开启动落点 → 种子作废
    }
  }

  tryApplySeed();

  const wanted = pagePanels.get(page.key)?.panelId ?? null;
  const next = wanted && isPanelUsable(wanted, lastContext) && !spaceBlocked
    ? wanted
    : null;
  const changed = writeProjection(next);
  emitMirror();
  // 面板不变时，跨页换实例、同页换代更新上下文；两者都不触发开关生命周期。
  if (changed || (contentChanged && next)) presentTransition({ ...options, arrived: contentChanged && next === previous });
  return { active: activeFeaturePanel, previous, changed, userAction: options.userAction === true };
}

/**
 * 显式动作发生时的当前页面。动作要落在「此刻」的页面上：视图身份可能在两次
 * 主视图渲染之间已经变了（切换对话后第一次开关），沿用缓存的页面会把记录写到
 * 上一个页面的键上。这里按上次渲染的上下文重新解析（身份粘滞由 pageByIdentity
 * 保证），并刷新可用集合。
 */
function resolveActionPage() {
  if (!lastContext || !lastContext.agentId) return null;
  refreshAvailability();
  return resolvePage(lastContext.agentId, lastContext.surface);
}

/**
 * 显式开关（用户点击 / 程序发起的打开 / 拖拽收回）：写当前页面的记录，再对账。
 * 没有当前页面时不做任何事——显式动作总是发生在某次主视图渲染之后。
 */
export function setPanelForCurrentPage(panelId, options = {}) {
  const page = resolveActionPage();
  if (!page) return null;
  if (!panelId) {
    pagePanels.delete(page.key);
  } else {
    pagePanels.set(page.key, { panelId, agentId: page.agentId });
    trimInsertionOrder(pagePanels, page.key);
  }
  // 显式动作 = 「按标准级联重新评估」：先假定放得下再对账，仍放不下时呈现
  // 函数里的级联会重新置位并收起（屏幕上不出现打开态）。
  spaceBlocked = false;
  return syncPanelToView(undefined, { userAction: true, ...options });
}

/**
 * 空间不足（窗口级，ADR-0067 不变量 3）：环境约束只影响投影，不写页面记录。
 * 值没变时直接返回；值变了先记下，再按上次上下文对账，返回对账结果。
 * 为真时任何页面都不投影面板；解除时当前页面按自己的记录恢复。
 */
export function setSpaceBlocked(blocked) {
  const next = blocked === true;
  if (next === spaceBlocked) return { active: activeFeaturePanel, previous: activeFeaturePanel, changed: false, userAction: false };
  spaceBlocked = next;
  return syncPanelToView();
}

/** 面板被摘除：清掉指向它的记录（给了 workspaceId 时只清该工作空间的）。 */
export function clearPanelRecordsOf(panelId, workspaceId) {
  const target = String(panelId || '');
  if (!target) return null;
  for (const [key, record] of [...pagePanels]) {
    if (record.panelId !== target) continue;
    if (workspaceId !== undefined && record.agentId !== workspaceId) continue;
    pagePanels.delete(key);
  }
  return syncPanelToView();
}

/** 呈现配置上报（rail-customize）：被隐藏的面板对所有页面都不可用。 */
export function setPresentationHidden(ids) {
  const next = new Set();
  for (const id of ids || []) {
    if (typeof id === 'string' && id) next.add(id);
  }
  if (next.size === presentationHidden.size) {
    let same = true;
    for (const id of next) {
      if (!presentationHidden.has(id)) { same = false; break; }
    }
    if (same) return;
  }
  presentationHidden = next;
  syncPanelToView();
}

/** 呈现动作注入（debug-panel-host：presentPanelTransition）。 */
export function setPanelPresenter(fn) {
  presenter = typeof fn === 'function' ? fn : null;
}

/** 镜像写入注入（panel-layout-store：setLayoutOpenPage）。 */
export function setOpenPageSink(fn) {
  openPageSink = typeof fn === 'function' ? fn : null;
}

/**
 * 布局记录加载完成（store 回调）：记下刷新种子，尝试应用；当前页面属于该
 * 工作空间时强制重申一次镜像（布局加载前的对账可能已写出同值）。
 */
export function onLayoutLoaded(openPage, agentId) {
  if (openPage && typeof openPage === 'object' && typeof openPage.page === 'string' && openPage.page) {
    seed = {
      page: openPage.page,
      panel: typeof openPage.panel === 'string' && openPage.panel ? openPage.panel : null,
      agentId: String(agentId || ''),
    };
  } else {
    seed = null;
  }
  tryApplySeed();
  if (!current || current.agentId !== String(agentId || '')) return;
  lastMirror = null;
  syncPanelToView();
}
