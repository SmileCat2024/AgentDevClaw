/**
 * home-desktop-store.js — 首页桌面布局：纯函数 + 持久化编排
 *
 * 布局是数据（ADR-0061「布局是数据，变更是操作」）：桌面上有哪些小组件、各占
 * 哪一档尺寸、哪些被移除，以及组件自管的一小块状态，是一份存在工作空间数据区
 * 的 JSON（home 的 ui-prefs.json `desktop` 节，经 /api/feature-ui/ui-prefs 读取、
 * /api/feature-ui/desktop-layout 整节覆写）。拖动排序、切尺寸、移除、添加、重置
 * 都是对这份数据的一次修改，全部经唯一入口 `store.apply(mutator)`：
 * 校验归一化 → 乐观更新 → 通知 → 串行落盘。桌面壳不直接改 DOM 表达布局。
 *
 * 两层职责分开：
 *   - 纯函数（本文件上半）：不依赖浏览器与网络，桌面壳与服务端校验同口径
 *     （server/routes/feature-ui-prefs.js 的 sanitizeDesktopLayout 是同一形态的
 *     服务端副本，改形态时两处同步）。
 *   - 编排（createDesktopLayoutStore）：读合并、串行写、缓存失效。
 *
 * 尺寸词表归桌面所有，按「列×行」命名（1x1 … 4x2）：提供方只声明支持哪几档；
 * 存档里的尺寸若不在组件声明集内，退回该组件的默认档。旧的命名档（sm / md /
 * lg / wide）读入时换算成新名（写出一律新名），已落盘的用户数据不用迁移。
 *
 * 布局字段：
 *   order       用户排的卡片顺序
 *   sizes       每张卡当前选的尺寸档
 *   hidden      用户移除的普通组件
 *   added       用户添加的 defaultHidden 组件（默认不上桌，添加后才显示）
 *   widgetState 组件自管的小块状态
 * 组件描述符的 required / defaultHidden / placement 是桌面合成卡片时的固定规则，
 * 由 resolveDesktopCards 统一裁决，不写进存档。
 */
import { defaultDesktopLayout } from './home-desktop-default-layout.js';
import { fetchUiPrefs, invalidateUiPrefs } from './ui-prefs-client.js';

export const DESKTOP_SIZES = ['1x1', '2x1', '2x2', '3x2', '4x1', '4x2'];
export const SIZE_LABEL = { '1x1': '1×1', '2x1': '2×1', '2x2': '2×2', '3x2': '3×2', '4x1': '4×1', '4x2': '4×2' };
export const SIZE_SPAN = {
  '1x1': { cols: 1, rows: 1 },
  '2x1': { cols: 2, rows: 1 },
  '2x2': { cols: 2, rows: 2 },
  '3x2': { cols: 3, rows: 2 },
  '4x1': { cols: 4, rows: 1 },
  '4x2': { cols: 4, rows: 2 },
};
export const DESKTOP_AGENT_ID = 'home';

// 旧命名档 → 列×行（读入时换算；只用于兼容已落盘数据，新代码一律用新名）。
const LEGACY_SIZE = { sm: '1x1', md: '2x1', lg: '2x2', wide: '4x1' };

/** 尺寸名归一化：认新名与旧名，其余返回 null。 */
export function normalizeSize(value) {
  if (typeof value !== 'string') return null;
  if (DESKTOP_SIZES.includes(value)) return value;
  return LEGACY_SIZE[value] || null;
}

// 桌面网格的几何常数（与 home-desktop.css 的 .hd-board 对齐；改一侧必须改另一侧）。
// cardBox 据此把「卡片占几列几行」换算成卡片正文可用的像素尺寸，提供给组件
// （ctx.box）做分页与分档——组件不自己猜卡片几何。
// 折列断点按桌面容器宽度（CSS 侧是 .hd-desk 上的容器查询，改一侧必须改另一侧）。
const GRID = { cols: 4, gap: 24, rowHeight: 200, stackBreakpoint: 700, singleBreakpoint: 480 };
const CARD_CHROME = { border: 2, padX: 32, padY: 26, head: 22, gap: 8 };

/** 卡片正文可用尺寸：由尺寸档与桌面容器宽度算出（宽度 ≤700 折两列、≤480 折一列）。 */
export function cardBox(span, deskWidth) {
  const w = Number.isFinite(deskWidth) && deskWidth > 0 ? deskWidth : 1136;
  const gridCols = w <= GRID.singleBreakpoint ? 1 : w <= GRID.stackBreakpoint ? 2 : GRID.cols;
  const colW = (w - (gridCols - 1) * GRID.gap) / gridCols;
  const spanCols = Math.min(Math.max(1, span?.cols || 1), gridCols);
  const rows = Math.max(1, span?.rows || 1);
  const outerW = spanCols * colW + (spanCols - 1) * GRID.gap;
  const outerH = rows * GRID.rowHeight + (rows - 1) * GRID.gap;
  return {
    width: Math.max(0, Math.round(outerW - CARD_CHROME.border - CARD_CHROME.padX)),
    height: Math.max(0, Math.round(outerH - CARD_CHROME.border - CARD_CHROME.padY - CARD_CHROME.head - CARD_CHROME.gap)),
  };
}

// 与服务端同一上限（见 feature-ui-prefs.js）：桌面卡片数远低于此，超限说明状态异常。
const MAX_ITEMS = 100;
const WIDGET_STATE_MAX_CHARS = 16 * 1024;
// 合法 id：非空、不含路径分隔符、长度受限（服务端 isSafeFragment 同规则 + 长度上限）。
const ID_MAX_LENGTH = 128;

function isWidgetId(value) {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('/') && value.length <= ID_MAX_LENGTH;
}

export function emptyDesktopLayout() {
  return { order: [], sizes: {}, hidden: [], added: [], widgetState: {} };
}

/**
 * 系统默认布局是产品数据，单独放在 home-desktop-default-layout.js（它引用清单里带提供方
 * 前缀的组件 id；本模块与桌面壳保持通用，不认识具体工作空间）。这里转发导出，调用方
 * 仍从本模块取。
 */
export { defaultDesktopLayout };

/**
 * 布局归一化：非法字段剔除、非法条目丢弃、重复去重、损坏按空处理，不抛错。
 * 只认得形态，不认得「组件是否存在」——那由 resolveDesktopCards 按注册表裁决，
 * 存档里已下线的组件 id 原样保留，用户重装后自定义不丢。
 */
export function sanitizeDesktopLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyDesktopLayout();
  const clean = emptyDesktopLayout();
  for (const key of ['order', 'hidden', 'added']) {
    const seen = new Set();
    for (const id of Array.isArray(raw[key]) ? raw[key] : []) {
      if (clean[key].length >= MAX_ITEMS) break;
      if (!isWidgetId(id) || seen.has(id)) continue;
      seen.add(id);
      clean[key].push(id);
    }
  }
  if (raw.sizes && typeof raw.sizes === 'object' && !Array.isArray(raw.sizes)) {
    for (const [id, value] of Object.entries(raw.sizes)) {
      const size = normalizeSize(value);
      if (isWidgetId(id) && size) clean.sizes[id] = size;
    }
  }
  if (raw.widgetState && typeof raw.widgetState === 'object' && !Array.isArray(raw.widgetState)) {
    for (const [id, value] of Object.entries(raw.widgetState)) {
      if (!isWidgetId(id) || value === undefined || typeof value === 'function') continue;
      let serialized;
      try {
        serialized = JSON.stringify(value);
      } catch (error) {
        continue;
      }
      if (typeof serialized !== 'string' || serialized.length > WIDGET_STATE_MAX_CHARS) continue;
      clean.widgetState[id] = JSON.parse(serialized);
    }
  }
  return clean;
}

/**
 * 组件改过名时（描述符 replaces 列出旧 id），存档里的旧 id 按现在的 id 读：位置、
 * 尺寸与去留都沿用，用户不必重新摆放。只换读法，不改存档本身；首次重排时存档
 * 写回的就是新 id。
 */
function withRenamedWidgets(raw, entries) {
  const rename = new Map();
  for (const entry of entries) {
    for (const old of Array.isArray(entry?.def?.replaces) ? entry.def.replaces : []) {
      if (isWidgetId(old) && old !== entry.def.id && !rename.has(old)) rename.set(old, entry.def.id);
    }
  }
  if (!rename.size || !raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const swap = (id) => rename.get(id) || id;
  const list = (value) => (Array.isArray(value) ? value.map(swap) : value);
  return {
    ...raw,
    order: list(raw.order),
    hidden: list(raw.hidden),
    added: list(raw.added),
    sizes: raw.sizes && typeof raw.sizes === 'object' && !Array.isArray(raw.sizes)
      ? Object.fromEntries(Object.entries(raw.sizes).map(([id, size]) => [swap(id), size]))
      : raw.sizes,
  };
}

/**
 * 把布局与注册表合成桌面卡片清单。
 *
 * 这张卡在不在桌面上由描述符与布局共同裁决：
 *   required       恒在桌面（不可移除），排在最前
 *   defaultHidden  默认不上桌，只有 id 在存档 added 里才显示
 *   其余           默认上桌，id 在存档 hidden 里则不显示
 *
 * 顺序规则：required 组件按稳定序在最前；存档 order 里仍注册且在桌面的组件按
 * 存档顺序居中；其余在桌面的组件按注册表的稳定序追加（placement:'end' 的排在
 * 最后——应用入口这类 Dock 默认收尾）。`entries` 需先按稳定序排好
 * （sortWidgetEntries）。尺寸取存档值，不在组件声明集内时退回默认档。
 *
 * 返回 [{ id, def, entry, size, span }]。
 */
export function resolveDesktopCards(layout, entries) {
  const safe = sanitizeDesktopLayout(withRenamedWidgets(layout, entries));
  const hidden = new Set(safe.hidden);
  const added = new Set(safe.added);
  const byId = new Map(entries.map((entry) => [entry.def.id, entry]));
  const onDesktop = (def) => {
    if (def.required) return true;
    if (def.defaultHidden) return added.has(def.id);
    return !hidden.has(def.id);
  };
  const cards = [];
  const seen = new Set();
  const cardOf = (entry) => {
    const id = entry.def.id;
    const saved = safe.sizes[id];
    const size = entry.def.sizes.includes(saved) ? saved : entry.def.defaultSize;
    return { id, def: entry.def, entry, size, span: SIZE_SPAN[size] || SIZE_SPAN['1x1'] };
  };
  for (const entry of entries) {
    if (!entry.def.required) continue;
    seen.add(entry.def.id);
    cards.push(cardOf(entry));
  }
  for (const id of safe.order) {
    const entry = byId.get(id);
    if (!entry || seen.has(id) || !onDesktop(entry.def)) continue;
    seen.add(id);
    cards.push(cardOf(entry));
  }
  const rest = entries.filter((entry) => !seen.has(entry.def.id) && onDesktop(entry.def));
  for (const entry of rest) {
    if (entry.def.placement === 'end') continue;
    cards.push(cardOf(entry));
  }
  for (const entry of rest) {
    if (entry.def.placement !== 'end') continue;
    cards.push(cardOf(entry));
  }
  return cards;
}

/** 组件当下是否在桌面上（弹窗按钮态与卡片合成同一口径）。 */
export function isOnDesktop(layout, def) {
  if (!def) return false;
  if (def.required) return true;
  const safe = sanitizeDesktopLayout(withRenamedWidgets(layout, [{ def }]));
  return def.defaultHidden ? safe.added.includes(def.id) : !safe.hidden.includes(def.id);
}

/**
 * 切换组件在桌面上的去留：required 无操作；defaultHidden 切 added；其余切 hidden。
 * force 是「要在桌面上」：true = 放上桌面，false = 从桌面移除（与两种组件的存储方向
 * 各自换算，调用方不用关心它记在 added 还是 hidden）。
 */
export function toggleWidget(layout, def, force) {
  if (!def || def.required) return layout;
  // 存档里若还记着旧 id（hidden / added），先按现在的 id 读，切换才落得到同一项上
  const current = withRenamedWidgets(layout, [{ def }]);
  if (def.defaultHidden) {
    const added = new Set(Array.isArray(current.added) ? current.added : []);
    const next = typeof force === 'boolean' ? force : !added.has(def.id);
    if (next) added.add(def.id); else added.delete(def.id);
    return { ...current, added: [...added] };
  }
  return toggleHidden(current, def.id, typeof force === 'boolean' ? !force : undefined);
}

/** 注册表条目的稳定序：提供方按清单声明顺序，提供方内按模块声明顺序。 */
export function sortWidgetEntries(entries, providerRank) {
  const rank = (entry) => {
    const value = providerRank.get(entry.providerId);
    return value === undefined ? Number.MAX_SAFE_INTEGER : value;
  };
  return entries.slice().sort((a, b) => (rank(a) - rank(b)) || ((a.index ?? 0) - (b.index ?? 0)));
}

/** 当前可见卡片的 id 序（含未在存档 order 里、按默认序追加的组件）。 */
export function effectiveOrder(layout, entries) {
  return resolveDesktopCards(layout, entries).map((card) => card.id);
}

/** 把 fromId 移到 toId 所在位置（toId 及之后整体后移）；两者任一不在列表则原样返回。 */
export function moveItem(order, fromId, toId) {
  const list = Array.isArray(order) ? order.slice() : [];
  const from = list.indexOf(fromId);
  const to = list.indexOf(toId);
  if (from < 0 || to < 0 || from === to) return list;
  list.splice(from, 1);
  list.splice(to, 0, fromId);
  return list;
}

/** 下一档尺寸（循环）。 */
export function nextSize(def, current) {
  const sizes = Array.isArray(def?.sizes) ? def.sizes : [];
  if (sizes.length < 2) return current;
  return sizes[(sizes.indexOf(current) + 1) % sizes.length];
}

/** 切换组件的移除状态；force 指定时按其值设置。 */
export function toggleHidden(layout, id, force) {
  const hidden = new Set(layout.hidden);
  const next = typeof force === 'boolean' ? force : !hidden.has(id);
  if (next) hidden.add(id); else hidden.delete(id);
  return { ...layout, hidden: [...hidden] };
}

/** 写入组件自管状态（整块替换）。 */
export function withWidgetState(layout, id, value) {
  return { ...layout, widgetState: { ...layout.widgetState, [id]: sanitizeDesktopLayout({ widgetState: { [id]: value } }).widgetState[id] } };
}

/** 服务端默认落盘实现：整节 PUT，成功后作废 ui-prefs 读缓存。 */
async function putDesktopLayout(agentId, desktop) {
  const res = await fetch('/api/feature-ui/desktop-layout', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId, desktop }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  invalidateUiPrefs(agentId);
  return desktop;
}

/**
 * 布局编排：读取（复用 ui-prefs 首屏合并缓存）+ 唯一变更入口。
 *
 *   load()        首次从服务端取回并归一化；存档里没有 desktop 节、或读取失败，都按
 *                 系统默认布局（defaultDesktopLayout）处理——偏好数据不阻塞渲染，下次
 *                 load 重试。已加载后同步命中。
 *   get()         当前布局（未加载时为空布局）。
 *   isLoaded()    是否已取回过（桌面壳据此决定画骨架还是画卡片）。
 *   apply(fn)     fn(current) → next；归一化后乐观更新、通知 onChange、串行落盘。
 *                 连续多次修改按序写入，每次都发送当时的最新整节。
 *   reset()       恢复系统默认布局（整份替换为 defaultDesktopLayout 并落盘）。
 */
export function createDesktopLayoutStore({
  agentId = DESKTOP_AGENT_ID,
  fetchPrefs = fetchUiPrefs,
  saveDesktop = putDesktopLayout,
  onChange = null,
} = {}) {
  let layout = emptyDesktopLayout();
  let loaded = false;
  let loading = null;
  let writeChain = Promise.resolve();

  function load() {
    if (loaded) return Promise.resolve(layout);
    if (loading) return loading;
    loading = Promise.resolve()
      .then(() => fetchPrefs(agentId))
      .then((prefs) => {
        const saved = prefs?.desktop;
        const hasSaved = saved !== undefined && saved !== null && typeof saved === 'object' && !Array.isArray(saved);
        layout = sanitizeDesktopLayout(hasSaved ? saved : defaultDesktopLayout());
      })
      .catch((err) => {
        console.warn(`[home-desktop] 读取 ${agentId} 的桌面布局失败（按默认布局处理）：`, err);
        layout = defaultDesktopLayout();
      })
      .then(() => {
        loaded = true;
        loading = null;
        return layout;
      });
    return loading;
  }

  function apply(mutator) {
    if (typeof mutator !== 'function') throw new TypeError('apply 需要一个 (current) => next 的修改函数');
    const next = sanitizeDesktopLayout(mutator(layout));
    layout = next;
    if (typeof onChange === 'function') onChange(next);
    // 串行写：前一次失败不阻塞后一次；失败时本地已是新值，下次写入整节自愈。
    writeChain = writeChain
      .then(() => saveDesktop(agentId, layout))
      .catch((err) => {
        console.warn('[home-desktop] 桌面布局落盘失败（下次写入重试）：', err);
      });
    return writeChain.then(() => layout);
  }

  function reset() {
    return apply(() => defaultDesktopLayout());
  }

  return {
    load,
    apply,
    reset,
    get: () => layout,
    isLoaded: () => loaded,
  };
}
