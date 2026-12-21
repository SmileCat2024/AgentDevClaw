/**
 * widget-ui.js — 首页桌面小组件共用的小件：内联图标与展示格式化
 *
 * 纯函数、无宿主依赖、无状态。桌面壳（home-desktop.js）与各小组件提供方模块
 * （public/src/widgets/*.js）都可以 import；提供方经桌面注入的 ctx 也能拿到同一套
 * （ctx.icon / ctx.timeAgo / ctx.formatTokens），两种取法等价。
 *
 * 图标是 24 网格的线性描边（stroke: currentColor），与设计系统里其他内联图标
 * 同规格；新增图标在这里登记名字，不要在提供方里各画一份。
 */
const ICONS = {
  code: '<path d="m8 8-5 4 5 4M16 8l5 4-5 4M14 5l-4 14"/>',
  bot: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4M9 12h.01M15 12h.01M9 16h6"/>',
  layers: '<path d="m12 4 9 5-9 5-9-5zM3 14l9 5 9-5"/>',
  chat: '<path d="M4 5h16v11H9l-5 4zM8 10h8M8 13h5"/>',
  note: '<path d="M5 4h14v16H5zM9 9h6M9 13h5"/>',
  brush: '<path d="m4 16 12-12 4 4L8 20l-5 1zM14 6l4 4"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4 2c-1 .8-1.5 1.3-1.5 2.5M12 17h.01"/>',
  system: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>',
  arrow: '<path d="M7 17 17 7M9 7h8v8"/>',
  grip: '<path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01"/>',
  resize: '<path d="M4 9V4h5M20 15v5h-5M4 4l7 7M20 20l-7-7"/>',
  close: '<path d="M6 6l12 12M6 18 18 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z"/>',
  arrange: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 16 5-4 4 3 3-2 6 5"/><circle cx="8.5" cy="9.5" r="1.3"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 8.5 6 3.5-6 3.5z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  warning: '<path d="M12 3 2 20h20zM12 9v5M12 17h.01"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  chevronLeft: '<path d="m14 6-6 6 6 6"/>',
  chevronRight: '<path d="m10 6 6 6-6 6"/>',
  chart: '<path d="M4 20h16M7 16v-5M12 16V6M17 16v-8"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
};

/** 内联 svg 字符串；未登记的名字返回空 svg（不抛错，图标缺失不该拖垮卡片）。 */
export function icon(name) {
  return '<svg viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 双语文案取值：{ zh, en } 按语言取，非对象原样返回。 */
export function pick(label, lang) {
  if (label && typeof label === 'object') return String(label[lang === 'zh' ? 'zh' : 'en'] ?? label.zh ?? '');
  return String(label ?? '');
}

/** 相对时间：刚刚 / 5m / 3h / 2d（中文与英文只差「刚刚 / now」）。无效输入返回空串。 */
export function timeAgo(value, lang = 'zh') {
  if (value === undefined || value === null || value === '') return '';
  const ts = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ts)) return '';
  const diff = Date.now() - ts;
  if (diff < 0) return '';
  const min = Math.floor(diff / 60000);
  if (min < 1) return lang === 'zh' ? '刚刚' : 'now';
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

/** token 数缩写：1.20K / 1.84M / 2.00B；千以下原样。 */
export function formatTokens(value) {
  const n = Number.isFinite(value) ? value : 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

/** 运行时长：3h 12m / 12m 05s。 */
export function formatUptime(totalSeconds) {
  const s = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m ${String(sec).padStart(2, '0')}s`;
}

/** 兆字节：412 MB。 */
export function formatMb(mb) {
  const n = Number(mb);
  return Number.isFinite(n) ? `${Math.round(n)} MB` : '—';
}

/**
 * 折线图的平滑 SVG 路径：points 为 [[x, y], ...]，返回 path 的 d 串（空数组返回 ''）。
 * 三次贝塞尔（切线取相邻斜率均值、极值点归零、限幅防过冲），与用量信息页的趋势图
 * 同一算法（那边经 usageInfoSmoothPath 复用这里），两处曲线形状保持一致。
 */
export function smoothLinePath(points) {
  if (!Array.isArray(points) || !points.length) return '';
  if (points.length < 3) {
    return 'M ' + points.map((point) => point.map((value) => value.toFixed(2)).join(' ')).join(' L ');
  }
  const slopes = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const dx = points[index + 1][0] - points[index][0] || 1;
    slopes.push((points[index + 1][1] - points[index][1]) / dx);
  }
  const tangents = points.map((_, index) => {
    if (index === 0) return slopes[0];
    if (index === points.length - 1) return slopes[slopes.length - 1];
    if (slopes[index - 1] * slopes[index] <= 0) return 0;
    return (slopes[index - 1] + slopes[index]) / 2;
  });
  for (let index = 0; index < slopes.length; index += 1) {
    if (slopes[index] === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = tangents[index] / slopes[index];
    const b = tangents[index + 1] / slopes[index];
    const sum = a * a + b * b;
    if (sum > 9) {
      const scale = 3 / Math.sqrt(sum);
      tangents[index] = scale * a * slopes[index];
      tangents[index + 1] = scale * b * slopes[index];
    }
  }
  const commands = ['M ' + points[0][0].toFixed(2) + ' ' + points[0][1].toFixed(2)];
  for (let index = 0; index < points.length - 1; index += 1) {
    const p1 = points[index];
    const p2 = points[index + 1];
    const dx = p2[0] - p1[0];
    const c1x = p1[0] + dx / 3;
    const c1y = p1[1] + (tangents[index] * dx) / 3;
    const c2x = p2[0] - dx / 3;
    const c2y = p2[1] - (tangents[index + 1] * dx) / 3;
    commands.push(
      'C ' + c1x.toFixed(2) + ' ' + c1y.toFixed(2)
      + ' ' + c2x.toFixed(2) + ' ' + c2y.toFixed(2)
      + ' ' + p2[0].toFixed(2) + ' ' + p2[1].toFixed(2)
    );
  }
  return commands.join(' ');
}

/**
 * 卡片正文里的一行（hd-row 原子）。给 action 时是可点击的 button（data-action
 * 走分发器），否则是 div。title / meta / leading 按已转义的 HTML 原样拼入——
 * 调用方负责 escapeHtml；attrs 是调用方自己的 data-* 属性串（值也要转义）。
 */
export function rowHtml({ action = '', attrs = '', leading = '', title = '', titleClass = '', meta = '', metaClass = '', cls = '' }) {
  const tag = action ? 'button' : 'div';
  const actionAttr = action ? ` type="button" data-action="${escapeHtml(action)}"` : '';
  return `<${tag} class="hd-row${cls ? ` ${cls}` : ''}"${actionAttr}${attrs ? ` ${attrs}` : ''}>`
    + leading
    + `<span class="hd-row-main"><span class="hd-row-title${titleClass ? ` ${titleClass}` : ''}">${title}</span></span>`
    + (meta ? `<span class="hd-meta${metaClass ? ` ${metaClass}` : ''}">${meta}</span>` : '')
    + `</${tag}>`;
}

/** 状态点（hd-dot 原子）：state 取 on / bad / todo / idle 之一，其他为普通灰点。 */
export function dotHtml(state) {
  const modifier = ['on', 'bad', 'todo', 'idle'].includes(state) ? ` is-${state}` : '';
  return `<span class="hd-dot${modifier}"></span>`;
}

export const __widgetUiIcons = Object.keys(ICONS);
