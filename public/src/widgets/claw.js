/**
 * claw.js — Claw 系统小组件提供方（provider: claw）
 *
 * 首页桌面上「Claw 自己提供」的组件，与工作空间组件走同一套契约、同一张注册表
 * （ClawHost.widgets 的 primitive 层）。边界：只表达 Claw 自己的资源与运行状态——
 * 页头与走时、跨工作空间的模型用量、服务运行状态、在线运行时、已安装工作空间的
 * 应用入口。IM 线路、Coder 线程这类属于某个工作空间的东西不在这里，由各自工作
 * 空间的 public/src/widgets/<agentId>.js 提供。
 *
 * 模块只依赖注入的 ctx 与共用小件（widget-ui），不 import 桌面壳，不知道别的组件
 * 存在。端点与数据形状归本模块：这里不建服务端聚合接口，各组件自己 fetch。
 *
 * 尺寸：组件按 ctx.span 的 { cols, rows } 分档（尺寸词表 1x1 … 4x2 归桌面所有），
 * 需要按容器容量分页的组件用 ctx.box（卡片正文可用像素尺寸，由桌面壳按容器宽度
 * 换算）计算每页数量——组件不猜卡片几何。
 */
import { escapeHtml, formatMb, formatTokens, formatUptime, icon, smoothLinePath } from '../modules/widget-ui.js';

// ── 页头 claw.hero · 无边界、不可删除的系统组件 ─────────────────────
// 占网格位置（4×1 / 4×2）但在外观上没有卡片边线：标题 + slogan + 内部按钮
// （添加组件 / 整理桌面）。required 由桌面布局的合成规则保证恒在最前、不可移除，
// 因此它独占网格第一行（4×2 连第二行），行高按内容定而不套卡片的 200px。
// 文字左右边线与卡片正文同一条内边线（home-desktop.css 的 is-borderless 规则）。

const HERO_SLOGAN = {
  zh: '以 Agent 为中心的可扩展工作台',
  en: 'An extensible workbench built around agents',
};

/** 按本地时段的问候（4×2 用；只看小时，不依赖网络）。 */
function greetWords(now, zh) {
  const hour = now.getHours();
  if (hour < 6) return zh ? '夜深了' : 'Working late';
  if (hour < 12) return zh ? '早上好' : 'Good morning';
  if (hour < 14) return zh ? '中午好' : 'Good noon';
  if (hour < 18) return zh ? '下午好' : 'Good afternoon';
  return zh ? '晚上好' : 'Good evening';
}

// 构图：左侧文字块（4×2 多一行问候）与右侧按钮同一行，整体在自己那一行里垂直
// 居中——留白平分在文字上下，不再全部堆在标题上方。
function renderHero(data, ctx) {
  const tall = ctx.span.rows >= 2;
  const now = new Date(Number.isFinite(data) ? data : Date.now());
  const slogan = HERO_SLOGAN[ctx.isZh ? 'zh' : 'en'];
  const editing = ctx.editing;
  return `<div class="hd-hero${tall ? ' is-tall' : ''}">`
    + '<div class="hd-hero-text">'
      + (tall ? `<p class="hd-hero-greet">${escapeHtml(greetWords(now, ctx.isZh))}</p>` : '')
      + '<h1 class="hd-hero-title">AgentDevClaw</h1>'
      + `<p class="hd-hero-slogan">${escapeHtml(slogan)}</p>`
    + '</div>'
    + '<div class="hd-hero-actions">'
      + `<button class="hd-btn" type="button" data-action="${ctx.action('openPicker')}">${icon('plus')}${escapeHtml(ctx.isZh ? '添加组件' : 'Add widgets')}</button>`
      + `<button class="hd-btn${editing ? ' is-on' : ''}" type="button" data-action="${ctx.action('toggleEdit')}">`
        + (editing ? icon('check') + escapeHtml(ctx.isZh ? '完成整理' : 'Done') : icon('arrange') + escapeHtml(ctx.isZh ? '整理桌面' : 'Arrange'))
      + '</button>'
    + '</div>'
  + '</div>';
}

const heroWidget = {
  id: 'claw.hero',
  title: { zh: '页头', en: 'Header' },
  description: { zh: '标题与 slogan，含添加组件与整理桌面', en: 'Title and slogan, with Add widgets and Arrange inside' },
  sizes: ['4x1', '4x2'],
  defaultSize: '4x1',
  required: true,
  borderless: true,
  // 只给问候取本地时间：refreshMs: 0 表示每次渲染直接画（桌面刷新节拍重绘时重新取）。
  refreshMs: 0,
  load: () => Date.now(),
  render: renderHero,
  actions: {
    openPicker: (el, event, ctx) => ctx?.openPicker(),
    toggleEdit: (el, event, ctx) => ctx?.toggleEdit(),
  },
};

// ── 时钟 claw.clock · 1×1 大日期块 / 2×1 大时间 + 日期 + 表盘 ─────────

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WEEKDAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad2 = (n) => String(n).padStart(2, '0');

/** 模拟表盘（小时 / 分钟两根指针；随刷新节拍转动）。 */
function clockFace(now) {
  const minute = now.getMinutes() + now.getSeconds() / 60;
  const hour = (now.getHours() % 12) + minute / 60;
  const ticks = Array.from({ length: 12 }, (_, i) => {
    const angle = (i * 30 * Math.PI) / 180;
    const inner = i % 3 === 0 ? 40 : 44;
    return `<line x1="${(50 + inner * Math.sin(angle)).toFixed(2)}" y1="${(50 - inner * Math.cos(angle)).toFixed(2)}"`
      + ` x2="${(50 + 47 * Math.sin(angle)).toFixed(2)}" y2="${(50 - 47 * Math.cos(angle)).toFixed(2)}"`
      + ` stroke-width="${i % 3 === 0 ? 1.8 : 0.8}" opacity="${i % 3 === 0 ? 1 : 0.5}"/>`;
  }).join('');
  const hand = (deg, len, width) => {
    const angle = (deg * Math.PI) / 180;
    return `<line x1="50" y1="50" x2="${(50 + len * Math.sin(angle)).toFixed(2)}" y2="${(50 - len * Math.cos(angle)).toFixed(2)}" stroke-width="${width}"/>`;
  };
  return `<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="49"/>${ticks}${hand(hour * 30, 26, 2.6)}${hand(minute * 6, 38, 1.6)}<circle cx="50" cy="50" r="1.8" fill="currentColor" stroke="none"/></svg>`;
}

function renderClock(data, ctx) {
  const now = new Date(Number.isFinite(data) ? data : Date.now());
  const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const weekday = ctx.isZh ? WEEKDAY_ZH[now.getDay()] : WEEKDAY_EN[now.getDay()];
  const bigDate = `${now.getMonth() + 1}/${now.getDate()}`;
  const sub = `${weekday} · ${time}`;
  if (ctx.span.rows >= 2 || ctx.span.cols >= 2) {
    const dateLine = ctx.isZh
      ? `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${weekday}`
      : `${weekday}, ${MONTH_EN[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`;
    return `<div class="hd-clock is-wide">`
      + `<div class="hd-clock-digital"><b class="hd-clock-time">${time}</b><span class="hd-clock-sub">${escapeHtml(dateLine)}</span></div>`
      + `<div class="hd-clock-face">${clockFace(now)}</div>`
    + '</div>';
  }
  // 1×1：沿用页头 4×2 的大日期块（大号日月在上，星期与时间在下）
  return `<div class="hd-clock is-square">`
    + `<b class="hd-clock-big">${bigDate}</b>`
    + `<span class="hd-clock-sub">${escapeHtml(sub)}</span>`
  + '</div>';
}

const clockWidget = {
  id: 'claw.clock',
  title: { zh: '时钟', en: 'Clock' },
  description: { zh: '时间与日期，本地走时无网络请求', en: 'Time and date, local with no network requests' },
  sizes: ['1x1', '2x1'],
  defaultSize: '1x1',
  refreshMs: 0,
  // 同步返回时间戳：桌面刷新节拍（30s）重绘时重新取一次时间。
  load: () => Date.now(),
  render: renderClock,
};

// ── claw.usage · 今日模型用量（1×1 / 2×1 / 2×2：上各模型用量条、下今日分时；
//    条数按卡片可用高度算，见 usageRowCount）──────────────────────────────

function todayRange() {
  const now = new Date();
  const day = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  return { from: day, to: day };
}

/** 今日按模型分组的用量信封（server/usage-ledger.js queryUsageSummary）；失败时原样抛出，卡片画失败态。 */
async function loadUsage() {
  const { from, to } = todayRange();
  const res = await fetch(`/protoclaw/usage/summary?from=${from}&to=${to}&groupBy=model`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function usageTotalsOf(data) {
  const totals = data?.totals || {};
  return {
    totalTokens: Number(totals.totalTokens) || 0,
    cacheReadTokens: Number(totals.cacheReadTokens) || 0,
    requests: Number(totals.requests) || 0,
  };
}

function usageGroupsOf(data) {
  if (!Array.isArray(data?.groups)) return [];
  return data.groups.slice().sort((a, b) => (
    (Number(b?.totals?.totalTokens) || 0) - (Number(a?.totals?.totalTokens) || 0)
  ));
}

function modelLabelOf(group, zh) {
  return String(group?.label || group?.modelName || group?.key || (zh ? '未知' : 'unknown'));
}

/**
 * 模型用量条：按用量降序最多 limit 行。fold 为真时，放不下的合并成末行「另 N 个模型」
 * （合计），不再静默丢弃。
 */
function modelBarsHtml(groups, limit, zh, { fold = false } = {}) {
  if (groups.length === 0) return `<div class="hd-sub">${escapeHtml(zh ? '暂无今日用量' : 'No usage today')}</div>`;
  const max = Number(groups[0]?.totals?.totalTokens) || 1;
  const row = (label, tokens) => {
    const percent = Math.max(4, Math.round((tokens / max) * 100));
    return `<div class="hd-bar-row"><span class="hd-bar-label">${escapeHtml(label)}</span>`
      + `<span class="hd-bar-track"><i style="width:${percent}%"></i></span><span class="hd-bar-val">${formatTokens(tokens)}</span></div>`;
  };
  const foldable = fold && groups.length > limit;
  const shown = foldable ? groups.slice(0, limit - 1) : groups.slice(0, limit);
  const rest = groups.slice(shown.length);
  const rows = shown.map((group) => row(modelLabelOf(group, zh), Number(group?.totals?.totalTokens) || 0));
  if (foldable) {
    const restTokens = rest.reduce((sum, group) => sum + (Number(group?.totals?.totalTokens) || 0), 0);
    rows.push(row(zh ? `另 ${rest.length} 个模型` : `${rest.length} more model${rest.length > 1 ? 's' : ''}`, restTokens));
  }
  return '<div class="hd-bars">' + rows.join('') + '</div>';
}

/** 今日事件按小时分桶（24 格，tokens 合计）；events 由 usage summary 附带回传（最多最近 1000 条）。 */
function hourlyBuckets(events) {
  const buckets = new Array(24).fill(0);
  for (const event of Array.isArray(events) ? events : []) {
    const ts = Number(event?.timestamp);
    if (!Number.isFinite(ts)) continue;
    const hour = new Date(ts).getHours();
    if (hour < 0 || hour > 23) continue;
    buckets[hour] += Number(event?.usage?.totalTokens) || 0;
  }
  return buckets;
}

/** 分时折线图的几何（viewBox 单位）：左侧留给 Y 轴刻度，底部留给 X 轴小时标签。 */
const HOURS_CHART = { width: 400, height: 112, left: 36, right: 8, top: 10, bottom: 18 };
const HOURS_LABELS = [0, 6, 12, 18, 23];

/**
 * 今日分时折线图：24 个小时各一点（无用量的小时落在基线上），平滑曲线与用量
 * 信息页的趋势图同一算法。每小时一条透明命中区承载 tooltip 与悬停参考线（纯
 * CSS，不需要 JS）；当前小时的参考线常显、数据点为蓝色。
 *
 * box 给出时按卡片正文的像素尺寸 1:1 出图（viewBox 即像素，文字与线条不缩放），
 * svg 以内联高度落位；不给时沿用 400×112 按宽等比缩放。
 */
function hoursChartHtml(events, nowHour, zh, box = null) {
  const buckets = hourlyBuckets(events);
  const max = Math.max(...buckets, 1);
  const { left, right, top, bottom } = HOURS_CHART;
  const width = box?.width > 0 ? Math.round(box.width) : HOURS_CHART.width;
  const height = box?.height > 0 ? Math.round(box.height) : HOURS_CHART.height;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const xFor = (hour) => left + (hour / 23) * plotWidth;
  const yFor = (tokens) => top + (1 - tokens / max) * plotHeight;
  const points = buckets.map((tokens, hour) => [xFor(hour), yFor(tokens)]);
  const grid = [1, 0.5, 0].map((ratio) => {
    const y = yFor(max * ratio);
    return `<line class="hd-line-grid" x1="${left}" x2="${width - right}" y1="${y.toFixed(2)}" y2="${y.toFixed(2)}"></line>`
      + `<text class="hd-line-axis" x="${left - 6}" y="${(y + 3).toFixed(2)}">${escapeHtml(formatTokens(Math.round(max * ratio)))}</text>`;
  }).join('');
  const half = plotWidth / 46;
  const columns = buckets.map((tokens, hour) => {
    const x = xFor(hour);
    const hitX = Math.max(left, x - half);
    const hitRight = Math.min(width - right, x + half);
    const label = `${String(hour).padStart(2, '0')}:00 · ${formatTokens(tokens)}`;
    return `<g${hour === nowHour ? ' class="hd-line-col is-now"' : ' class="hd-line-col"'}>`
      + `<rect class="hd-line-hit" x="${hitX.toFixed(2)}" y="${top}" width="${(hitRight - hitX).toFixed(2)}" height="${plotHeight}"><title>${escapeHtml(label)}</title></rect>`
      + `<line class="hd-line-guide" x1="${x.toFixed(2)}" x2="${x.toFixed(2)}" y1="${top}" y2="${top + plotHeight}"></line>`
    + '</g>';
  }).join('');
  const dots = buckets.map((tokens, hour) => (tokens > 0
    ? `<circle class="hd-line-point${hour === nowHour ? ' is-now' : ''}" cx="${points[hour][0].toFixed(2)}" cy="${points[hour][1].toFixed(2)}" r="${hour === nowHour ? 3.5 : 2.5}"></circle>`
    : '')).join('');
  const labels = HOURS_LABELS.map((hour) => {
    const anchor = hour === 0 ? 'start' : hour === 23 ? 'end' : 'middle';
    return `<text class="hd-line-label" x="${xFor(hour).toFixed(2)}" y="${height - 4}" text-anchor="${anchor}">${String(hour).padStart(2, '0')}</text>`;
  }).join('');
  const sizing = box ? ` style="aspect-ratio: auto; height: ${height}px"` : '';
  return `<div class="hd-hours-wrap">`
    + `<div class="hd-sub">${escapeHtml(zh ? '今日分时（24 小时）' : 'Hourly today (24h)')}</div>`
    + `<svg class="hd-line"${sizing} viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(zh ? '今日分时用量折线图' : 'Hourly usage line chart')}">`
      + grid + columns
      + `<path class="hd-line-path" d="${smoothLinePath(points)}"></path>`
      + dots + labels
    + '</svg>'
  + '</div>';
}

// 卡片不重复放「详情」链接：打开用量信息页是卡头右上角的悬停按钮（open + openLabel）。

/**
 * 2×2 的纵向预算与 2×1 的行数上限（CSS px）。各常量与 home-desktop.css 的对应规则是
 * 一份约定（改一侧必须改另一侧）：标题 14×1.4、正文间距 8、大数字 28×1.1、正文间距 8；
 * 分栏上边距 2、分栏间距 12、图表小标题 12×1.5、小标题与图的间距 6；模型条每行 16px、
 * 行距 6px，没有模型时是「暂无今日用量」一行。分时图填满列表与卡底之间的剩余高度，
 * 夹在上下限之间（太矮读不出刻度；空数据时列表只剩一行，图不至于撑成一整张空图）。
 */
const USAGE_ROWS = {
  above: 14 * 1.4 + 8 + 28 * 1.1 + 8,
  chartBlock: 2 + 12 + 12 * 1.5 + 6,
  chartMin: 96,
  chartMax: 180,
  emptyLine: 12 * 1.5,
  rowHeight: 16,
  rowGap: 6,
  max: 6,
};

/** 放得下几行模型条：正文高度减去标题、大数字与（chart 时）分时图整块按最小高度，再按行取整。 */
function usageRowCount(ctx, { chart = false } = {}) {
  const box = ctx?.box;
  if (!box || !(box.height > 0)) return chart ? 5 : 3;
  const fixed = USAGE_ROWS.above + (chart ? USAGE_ROWS.chartBlock + USAGE_ROWS.chartMin : 0);
  // 减 2 作字体度量误差的余量；放不下整行就少一行
  const rows = Math.floor((box.height - fixed - 2 + USAGE_ROWS.rowGap) / (USAGE_ROWS.rowHeight + USAGE_ROWS.rowGap));
  return Math.min(USAGE_ROWS.max, Math.max(1, rows));
}

/** 分时图高度：正文高度减去标题、大数字、图表小标题与列表后的剩余，夹在上下限之间。 */
function usageChartHeight(ctx, listRows, empty) {
  const box = ctx?.box;
  if (!box || !(box.height > 0)) return null;
  const listHeight = empty ? USAGE_ROWS.emptyLine : listRows * (USAGE_ROWS.rowHeight + USAGE_ROWS.rowGap) - USAGE_ROWS.rowGap;
  const rest = box.height - USAGE_ROWS.above - USAGE_ROWS.chartBlock - listHeight - 2;
  return Math.round(Math.min(USAGE_ROWS.chartMax, Math.max(USAGE_ROWS.chartMin, rest)));
}

function renderUsage(data, ctx) {
  const zh = ctx.isZh;
  const totals = usageTotalsOf(data);
  const cacheRate = totals.totalTokens > 0 ? `${Math.round((totals.cacheReadTokens / totals.totalTokens) * 100)}%` : '—';
  if (ctx.span.cols === 1) {
    return '<div class="hd-stat"><strong>' + formatTokens(totals.totalTokens) + '</strong><small>tokens</small></div>'
      + `<div class="hd-sub">${escapeHtml(zh ? `${totals.requests} 请求 · 缓存命中 ${cacheRate}` : `${totals.requests} requests · cache ${cacheRate}`)}</div>`;
  }
  const groups = usageGroupsOf(data);
  if (ctx.span.rows >= 2) {
    const nowHour = new Date().getHours();
    const limit = usageRowCount(ctx, { chart: true });
    const empty = groups.length === 0;
    const chartHeight = usageChartHeight(ctx, Math.min(groups.length, limit), empty);
    const chartBox = ctx.box?.width > 0 && chartHeight ? { width: ctx.box.width, height: chartHeight } : null;
    return `<h3 class="hd-title">${escapeHtml(zh ? '今日模型用量' : 'Model usage today')}</h3>`
      + `<div class="hd-stat"><strong>${formatTokens(totals.totalTokens)}</strong><small>${escapeHtml(zh ? `tokens · ${totals.requests} 请求 · 缓存 ${cacheRate}` : `tokens · ${totals.requests} req · cache ${cacheRate}`)}</small></div>`
      + '<div class="hd-usage-split">'
        // 条目不另起小标题：卡头标题已说明「模型用量」，省下的一行留给条目
        + `<div class="hd-usage-models">${modelBarsHtml(groups, limit, zh, { fold: true })}</div>`
        + `<div class="hd-usage-hours">${hoursChartHtml(data?.events, nowHour, zh, chartBox)}</div>`
      + '</div>';
  }
  return `<h3 class="hd-title">${escapeHtml(zh ? '今日模型用量' : 'Model usage today')}</h3>`
    + `<div class="hd-stat"><strong>${formatTokens(totals.totalTokens)}</strong><small>${escapeHtml(zh ? `tokens · ${totals.requests} 请求 · 缓存 ${cacheRate}` : `tokens · ${totals.requests} req · cache ${cacheRate}`)}</small></div>`
    + modelBarsHtml(groups, usageRowCount(ctx), zh);
}

const usageWidget = {
  id: 'claw.usage',
  title: { zh: '今日模型用量', en: 'Model usage today' },
  description: { zh: '跨工作空间的全局模型资源消耗', en: 'Model usage across all workspaces' },
  sizes: ['1x1', '2x1', '2x2'],
  defaultSize: '2x1',
  refreshMs: 15000,
  load: loadUsage,
  render: renderUsage,
  open: (ctx) => ctx.openUsageInfo(),
  openLabel: { zh: '用量详情', en: 'Usage details' },
};

// ── claw.usage-trend · 用量趋势（2×1 近 7 日 / 2×2 近 14 日）─────────────

const TREND_DAYS = 14;

function localDayString(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 近 14 日的每日用量：summary 的 daily 缺省无事件的日子补 0，保证柱列连续。 */
async function loadUsageTrend() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (TREND_DAYS - 1));
  const from = localDayString(start);
  const to = localDayString(now);
  const res = await fetch(`/protoclaw/usage/summary?from=${from}&to=${to}&groupBy=date`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  const byDate = new Map();
  for (const day of Array.isArray(body?.daily) ? body.daily : []) {
    const date = String(day?.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    byDate.set(date, Number(day?.totals?.totalTokens) || 0);
  }
  const days = [];
  for (let i = 0; i < TREND_DAYS; i += 1) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const date = localDayString(d);
    days.push({ date, month: d.getMonth() + 1, day: d.getDate(), tokens: byDate.get(date) || 0 });
  }
  return { days };
}

function trendChartHtml(days, { labelEvery, showValue }) {
  const max = Math.max(...days.map((d) => d.tokens), 1);
  return '<div class="hd-trend">' + days.map((d, i) => {
    const today = i === days.length - 1;
    const peak = !today && d.tokens === max && d.tokens > 0;
    const height = d.tokens > 0 ? Math.max(6, Math.round((d.tokens / max) * 100)) : 0;
    const value = showValue && (today || peak) ? `<b>${formatTokens(d.tokens)}</b>` : '';
    const label = (i % labelEvery === 0 || today) ? `<span>${d.month}/${d.day}</span>` : '';
    return `<div class="hd-trend-col${today ? ' is-today' : ''}">${value}<i style="height:${height}%"></i>${label}</div>`;
  }).join('') + '</div>';
}

// 今日值标在柱顶、峰值在分段块里，脚注不再重复；打开用量信息页走卡头悬停按钮。
function renderUsageTrend(data, ctx) {
  const zh = ctx.isZh;
  const all = Array.isArray(data?.days) ? data.days : [];
  const sum = (list) => list.reduce((acc, d) => acc + d.tokens, 0);
  if (ctx.span.rows >= 2) {
    const total = sum(all);
    const today = all.length ? all[all.length - 1].tokens : 0;
    const peak = all.reduce((best, d) => (d.tokens > best.tokens ? d : best), { tokens: 0, month: 0, day: 0 });
    return `<h3 class="hd-title">${escapeHtml(zh ? `近 ${all.length || TREND_DAYS} 日 tokens` : `Last ${all.length || TREND_DAYS} days`)}</h3>`
      + trendChartHtml(all, { labelEvery: 2, showValue: true })
      + '<div class="hd-seg">'
        + `<div><strong>${formatTokens(total)}</strong><span>${escapeHtml(zh ? `${all.length} 日合计` : `${all.length}-day total`)}</span></div>`
        + `<div><strong>${formatTokens(today)}</strong><span>${escapeHtml(zh ? '今日' : 'Today')}</span></div>`
        + `<div><strong>${peak.tokens > 0 ? `${peak.month}/${peak.day}` : '—'}</strong><span>${escapeHtml(zh ? '峰值日' : 'Peak day')}</span></div>`
      + '</div>';
  }
  const week = all.slice(-7);
  return `<h3 class="hd-title">${escapeHtml(zh ? '近 7 日' : 'Last 7 days')}</h3>`
    + trendChartHtml(week, { labelEvery: 1, showValue: true });
}

const usageTrendWidget = {
  id: 'claw.usage-trend',
  title: { zh: '用量趋势', en: 'Usage trend' },
  description: { zh: '近 7 / 14 天每日 tokens', en: 'Daily tokens over the last 7 / 14 days' },
  sizes: ['2x1', '2x2'],
  defaultSize: '2x1',
  refreshMs: 60000,
  load: loadUsageTrend,
  render: renderUsageTrend,
  open: (ctx) => ctx.openUsageInfo(),
  openLabel: { zh: '用量详情', en: 'Usage details' },
};

// ── claw.system · 系统状态（仅 1×1）───────────────────────────────────

/** 健康检查（/protoclaw/health，非 ready 时 503 但仍回 JSON）+ 应用信息；两者独立结算，缺一项不拖另一项。 */
async function loadSystem(ctx) {
  const [health, appInfo] = await Promise.all([
    fetch('/protoclaw/health').then(async (res) => {
      const body = await res.json().catch(() => null);
      if (!body) throw new Error(`HTTP ${res.status}`);
      return body;
    }),
    fetch('/protoclaw/app_info').then((res) => (res.ok ? res.json() : null)).catch(() => null),
  ]);
  return {
    ok: health?.ok === true,
    state: String(health?.state || 'unknown'),
    appPort: health?.appPort ?? null,
    uptimeSeconds: Number(health?.uptimeSeconds) || 0,
    memoryMb: health?.memoryMb || null,
    version: String(appInfo?.version || ''),
    frameworkVersion: String(appInfo?.framework?.version || ''),
    runtimes: ctx.connectedRuntimeCount(),
  };
}

function renderSystem(data, ctx) {
  const zh = ctx.isZh;
  const statusLabel = data.ok
    ? (zh ? '运行正常' : 'All systems normal')
    : (zh ? `状态：${data.state}` : `State: ${data.state}`);
  const status = `<span class="hd-status"><span class="hd-dot${data.ok ? ' is-on' : ' is-bad'}"></span>${escapeHtml(statusLabel)}</span>`;
  const uptime = data.uptimeSeconds > 0 ? formatUptime(data.uptimeSeconds) : (zh ? '刚刚启动' : 'just started');
  const memory = data.memoryMb ? formatMb(data.memoryMb.rss) : '—';
  // 运行时数量由旁边的「运行时」卡表达，这里不重复
  return `<h3 class="hd-title">${status}</h3>`
    + `<div class="hd-sub">${escapeHtml(zh ? `已运行 ${uptime}` : `up ${uptime}`)}<br>${escapeHtml(`${zh ? '内存' : 'memory'} ${memory}`)}</div>`;
}

const systemWidget = {
  id: 'claw.system',
  title: { zh: '系统状态', en: 'System status' },
  description: { zh: '服务运行与资源占用', en: 'Service health and resource usage' },
  sizes: ['1x1'],
  defaultSize: '1x1',
  refreshMs: 15000,
  load: loadSystem,
  render: renderSystem,
  // 卡头右上角的悬停按钮：打开设置（open + openLabel 由桌面壳统一画）。
  open: (ctx) => ctx.openSettings(),
  openLabel: { zh: '打开设置', en: 'Open settings' },
};

// ── claw.runtimes · 在线运行时（仅 1×1）────────────────────────────────

function renderRuntimes(list, ctx) {
  const zh = ctx.isZh;
  const runtimes = Array.isArray(list) ? list : [];
  const workspaces = new Set(runtimes.map((rt) => rt.workspaceId).filter(Boolean)).size;
  return `<div class="hd-stat"><strong>${runtimes.length}</strong><small>${escapeHtml(zh ? '个运行时在线' : 'runtimes online')}</small></div>`
    + `<div class="hd-sub">${escapeHtml(runtimes.length
      ? (zh ? `覆盖 ${workspaces} 个工作空间` : `across ${workspaces} workspaces`)
      : (zh ? '当前没有运行中的 runtime' : 'No runtimes running'))}</div>`;
}

const runtimesWidget = {
  id: 'claw.runtimes',
  title: { zh: '运行时', en: 'Runtimes' },
  description: { zh: '当前在线的 runtime 计数', en: 'Count of online runtimes' },
  sizes: ['1x1'],
  defaultSize: '1x1',
  // 宿主内存投影（allAgents），取数零成本：每次渲染重新取。
  refreshMs: 0,
  load: (ctx) => ctx.runtimes(),
  render: renderRuntimes,
  open: (ctx) => ctx.openSettings(),
  openLabel: { zh: '打开设置', en: 'Open settings' },
};

// ── claw.apps · 应用入口（4×1 / 2×1 / 2×2 / 3×2，按容器分页）─────────────

/** 图标顺序存在桌面布局的 widgetState 里（Claw 维护），有效序 = 自定义序在前、其余按默认序追加。 */
function appsOrder(widgetState, workspaces) {
  const ids = new Set(workspaces.map((workspace) => workspace.id));
  const custom = Array.isArray(widgetState?.order) ? widgetState.order.filter((id) => ids.has(id)) : [];
  const seen = new Set(custom);
  const rest = workspaces.map((workspace) => workspace.id).filter((id) => !seen.has(id));
  return [...custom, ...rest];
}

// 分页浏览态：不落盘（翻页是纯浏览动作，写布局数据会每翻一页就 PUT 一次）。
let appsPage = 0;

// 分页几何：单行档是「图标 + 名称」的固定格宽分页行（从左往右排，不随卡片拉伸），
// 双行档是「图标 + 名称」的密排芯片网格。
const APPS_ROW = { tile: 100, gap: 8 };
// 芯片 = 图标 + 完整名称：最小格宽按「AgentDevClaw 指南」这类最长的名称不省略来定。
const APPS_GRID = { minTile: 172, gap: 6, tileHeight: 54 };
const APPS_PAGER_H = 26;

/**
 * 按卡片正文可用尺寸算一页放几个（纯函数，供渲染与测试共用）。
 * 返回 { mode: 'row' | 'grid', perPage: number, cols: number, tileWidth: number }；
 * 单行档 tileWidth 是固定格宽（0 表示网格按列均分）。
 */
export function appsPageLayout(span, box, total) {
  const width = Math.max(0, Number(box?.width) || 0);
  const height = Math.max(0, Number(box?.height) || 0);
  const count = Math.max(0, Number(total) || 0);
  if ((span?.rows || 1) >= 2) {
    const fit = Math.max(1, Math.floor((width + APPS_GRID.gap) / (APPS_GRID.minTile + APPS_GRID.gap)));
    const cols = count > 0 ? Math.min(fit, count) : fit;
    const rowsFull = Math.max(1, Math.floor((height + APPS_GRID.gap) / (APPS_GRID.tileHeight + APPS_GRID.gap)));
    if (count <= cols * rowsFull) return { mode: 'grid', perPage: cols * rowsFull, cols, tileWidth: 0 };
    const rowsPaged = Math.max(1, Math.floor((height - APPS_PAGER_H + APPS_GRID.gap) / (APPS_GRID.tileHeight + APPS_GRID.gap)));
    return { mode: 'grid', perPage: cols * rowsPaged, cols, tileWidth: 0 };
  }
  const perPage = Math.max(1, Math.floor((width + APPS_ROW.gap) / (APPS_ROW.tile + APPS_ROW.gap)));
  return { mode: 'row', perPage, cols: perPage, tileWidth: APPS_ROW.tile };
}

function appsTile(workspace, ctx, editing, mode) {
  const dragAttrs = editing ? ' ' + ctx.draggable(workspace.id) : '';
  const title = escapeHtml(workspace.name);
  return `<button class="hd-app hd-app-${mode}${editing ? ' is-editing' : ''}" type="button" data-action="${ctx.action('open')}" data-agent="${escapeHtml(workspace.id)}"${dragAttrs} title="${title}">`
    + `<span class="hd-app-tile">${workspace.iconHtml || icon('system')}${editing ? `<span class="hd-app-grip">${icon('grip')}</span>` : ''}</span>`
    + `<span class="hd-app-name">${title}</span>`
  + '</button>';
}

function appsPager(page, pages, ctx) {
  if (pages <= 1) return '';
  const zh = ctx.isZh;
  const dots = Array.from({ length: pages }, (_, i) => (
    `<button class="hd-apps-dot${i === page ? ' is-on' : ''}" type="button" data-action="${ctx.action('goPage')}" data-page="${i}" aria-label="${escapeHtml(zh ? `第 ${i + 1} 页` : `Page ${i + 1}`)}"></button>`
  )).join('');
  const prev = ctx.action('prevPage');
  const next = ctx.action('nextPage');
  return '<div class="hd-apps-pager">'
    + `<button class="hd-icon-btn hd-apps-arrow" type="button" data-action="${prev}" data-pages="${pages}"${page <= 0 ? ' disabled' : ''} aria-label="${escapeHtml(zh ? '上一页' : 'Previous page')}">${icon('chevronLeft')}</button>`
    + `<span class="hd-apps-dots">${dots}</span>`
    + `<button class="hd-icon-btn hd-apps-arrow" type="button" data-action="${next}" data-pages="${pages}"${page >= pages - 1 ? ' disabled' : ''} aria-label="${escapeHtml(zh ? '下一页' : 'Next page')}">${icon('chevronRight')}</button>`
    + '</div>';
}

function renderApps(workspaces, ctx) {
  const zh = ctx.isZh;
  const list = Array.isArray(workspaces) ? workspaces : [];
  const order = appsOrder(ctx.widgetState, list);
  const byId = new Map(list.map((workspace) => [workspace.id, workspace]));
  const ordered = order.map((id) => byId.get(id)).filter(Boolean);
  const editing = ctx.editing;
  const custom = Array.isArray(ctx.widgetState?.order) && ctx.widgetState.order.length > 0;
  const resetRow = editing && custom
    ? `<div class="hd-foot"><button class="hd-link" type="button" data-action="${ctx.action('resetOrder')}">${escapeHtml(zh ? '恢复默认顺序' : 'Reset order')}</button><span class="hd-meta">${escapeHtml(zh ? '拖动图标排序' : 'Drag icons to reorder')}</span></div>`
    : '';
  if (ordered.length === 0) {
    return `<div class="hd-apps is-empty"><div class="hd-sub">${escapeHtml(zh ? '还没有可用的工作空间。' : 'No workspaces available.')}</div></div>` + resetRow;
  }
  const layout = appsPageLayout(ctx.span, ctx.box, ordered.length);
  const pages = Math.max(1, Math.ceil(ordered.length / layout.perPage));
  const page = Math.min(Math.max(0, appsPage), pages - 1);
  appsPage = page;
  const slice = ordered.slice(page * layout.perPage, (page + 1) * layout.perPage);
  const tiles = slice.map((workspace) => appsTile(workspace, ctx, editing, layout.mode)).join('');
  const style = ` style="--hd-apps-cols:${layout.cols}${layout.mode === 'row' ? `;--hd-apps-tile:${layout.tileWidth}px` : ''}"`;
  return `<div class="hd-apps is-${layout.mode}" data-page="${page}" data-pages="${pages}"${style}>`
    + `<div class="hd-apps-view">${tiles}</div>`
    + appsPager(page, pages, ctx)
  + '</div>' + resetRow;
}

const appsWidget = {
  id: 'claw.apps',
  title: { zh: '应用', en: 'Apps' },
  description: { zh: '已安装工作空间的入口；整理桌面时可拖动排序', en: 'Entry points to installed workspaces; drag to reorder while arranging' },
  sizes: ['4x1', '2x1', '2x2', '3x2'],
  defaultSize: '4x1',
  // 未显式排序时排在所有组件之后（Dock 收尾）；用户拖动过就按存档 order。
  placement: 'end',
  // 工作空间清单是宿主内存投影，取数零成本：每次渲染都重新取，可见性变化立即反映。
  refreshMs: 0,
  load: (ctx) => ctx.workspaces(),
  render: renderApps,
  actions: {
    open: (el, event, ctx) => {
      // 整理态下点击不导航：此时卡片正文用于拖动排序。
      if (ctx?.editing) return undefined;
      const agentId = String(el?.dataset?.agent || '');
      if (agentId && ctx) return ctx.navigate(agentId);
      return undefined;
    },
    prevPage: (el, event, ctx) => {
      if (appsPage > 0) {
        appsPage -= 1;
        ctx?.refresh();
      }
    },
    nextPage: (el, event, ctx) => {
      const pages = Number(el?.dataset?.pages) || 1;
      if (appsPage + 1 < pages) {
        appsPage += 1;
        ctx?.refresh();
      }
    },
    goPage: (el, event, ctx) => {
      const page = Number(el?.dataset?.page);
      if (Number.isFinite(page) && page >= 0) {
        appsPage = page;
        ctx?.refresh();
      }
    },
    resetOrder: (el, event, ctx) => ctx?.setWidgetState(null),
  },
  // 整理模式下拖动图标：把新顺序写回组件自管状态（布局数据，经桌面唯一入口落盘）。
  onReorder: (fromId, toId, ctx) => {
    const order = appsOrder(ctx.widgetState, ctx.workspaces());
    const from = order.indexOf(fromId);
    const to = order.indexOf(toId);
    if (from < 0 || to < 0 || from === to) return;
    order.splice(from, 1);
    order.splice(to, 0, fromId);
    ctx.setWidgetState({ order });
  },
};

// 触控板横向滚动翻页：文档级委托（重绘会换掉卡片节点），点到「下一页 / 上一页」按钮。
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('wheel', (event) => {
    if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    const target = event.target;
    const host = target && typeof target.closest === 'function' ? target.closest('.hd-apps') : null;
    if (!host) return;
    const action = event.deltaX > 0 ? 'nextPage' : 'prevPage';
    const button = host.querySelector(`[data-action="${appsWidget.id}.${action}"]`);
    if (button && !button.disabled) {
      event.preventDefault();
      button.click();
    }
  }, { passive: false });
}

export default {
  id: 'claw',
  label: { zh: 'Claw 系统', en: 'Claw' },
  icon: 'system',
  widgets: [heroWidget, clockWidget, usageWidget, usageTrendWidget, systemWidget, runtimesWidget, appsWidget],
};

// 仅测试引用
export const __clawWidgets = {
  heroWidget,
  clockWidget,
  usageWidget,
  usageTrendWidget,
  systemWidget,
  runtimesWidget,
  appsWidget,
  appsOrder,
  appsPageLayout,
  hourlyBuckets,
  clockFace,
  renderClock,
  resetAppsPage: () => { appsPage = 0; },
};
