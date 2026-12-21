/**
 * memo.js — Memo 向首页桌面提供的小组件
 *
 * 边界：只表达 Memo 自己的东西——还没到期的提醒。模块只依赖注入的 ctx 与共用
 * 小件（widget-ui），不 import 桌面壳，也不 import Memo 的界面插件；端点与数据
 * 归本模块：提醒条目走 /protoclaw/memo-app/reminders（与 Memo 便签墙同一份
 * 数据面）。首页只读不写：完成 / 删除是写操作，在 Memo 里做。
 */
import { dotHtml, escapeHtml, rowHtml } from '../modules/widget-ui.js';

const AGENT_ID = 'memo';
const ROWS = 4;

const DAY_MS = 86400000;
const ZH_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const EN_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function fireAtOf(entry) {
  const t = new Date(entry?.fire_at).getTime();
  return Number.isFinite(t) ? t : NaN;
}

function startOfDay(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function humanSpan(ms, zh) {
  const min = Math.floor(ms / 60000);
  if (min < 60) return zh ? `${Math.max(min, 1)} 分钟` : `${Math.max(min, 1)}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return zh ? `${hr} 小时` : `${hr}h`;
  return zh ? `${Math.floor(hr / 24)} 天` : `${Math.floor(hr / 24)}d`;
}

/**
 * 到期时间的相对表述（与 Memo 提醒墙同一口径）：已过期 / 今天 N 分钟后 /
 * 明天 HH:mm / 周X HH:mm / MM-DD HH:mm。返回 { text, overdue }；fire_at 不可
 * 解析时 text 为空串。
 */
export function dueBadge(entry, nowMs = Date.now(), zh = true) {
  const t = fireAtOf(entry);
  if (!Number.isFinite(t)) return { text: '', overdue: false };
  const diff = t - nowMs;
  if (diff < 0) {
    const span = humanSpan(-diff, zh);
    return { text: zh ? `已过期 ${span}` : `${span} overdue`, overdue: true };
  }
  const date = new Date(t);
  const clock = date.toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' });
  const dayDiff = Math.round((startOfDay(t) - startOfDay(nowMs)) / DAY_MS);
  if (dayDiff === 0) {
    const span = humanSpan(diff, zh);
    return { text: zh ? `${span}后` : `in ${span}`, overdue: false };
  }
  if (dayDiff === 1) return { text: (zh ? '明天 ' : 'Tomorrow ') + clock, overdue: false };
  if (dayDiff < 7) {
    const wd = zh ? `周${ZH_WEEKDAYS[date.getDay()]}` : EN_WEEKDAYS[date.getDay()];
    return { text: `${wd} ${clock}`, overdue: false };
  }
  const opts = { month: '2-digit', day: '2-digit' };
  if (date.getFullYear() !== new Date(nowMs).getFullYear()) opts.year = 'numeric';
  return { text: date.toLocaleDateString(zh ? 'zh-CN' : 'en-US', opts) + ' ' + clock, overdue: false };
}

/** 未完成的提醒（status 不是 fired），按到期时间升序；不可解析的排在最后。 */
function pendingOf(list) {
  return (Array.isArray(list) ? list : [])
    .filter((entry) => entry && entry.status !== 'fired' && String(entry.content || '').trim())
    .sort((a, b) => {
      const ta = fireAtOf(a);
      const tb = fireAtOf(b);
      if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : Number.isFinite(tb) ? 1 : 0;
      return ta - tb;
    });
}

async function loadReminders() {
  const res = await fetch('/protoclaw/memo-app/reminders');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return { reminders: pendingOf(body?.reminders) };
}

function reminderRow(entry, ctx) {
  const badge = dueBadge(entry, Date.now(), ctx.isZh);
  return rowHtml({
    leading: dotHtml(badge.overdue ? 'bad' : 'todo'),
    title: escapeHtml(String(entry.content || '').trim()),
    meta: escapeHtml(badge.text),
    metaClass: badge.overdue ? 'is-bad' : '',
  });
}

function renderReminders(data, ctx) {
  const zh = ctx.isZh;
  const reminders = Array.isArray(data?.reminders) ? data.reminders : [];
  if (ctx.span.cols === 1) {
    const next = reminders[0];
    const badge = next ? dueBadge(next, Date.now(), zh) : null;
    return `<div class="hd-stat"><strong>${reminders.length}</strong><small>${escapeHtml(zh ? '条提醒' : 'reminders')}</small></div>`
      + (next
        ? `<div class="hd-sub">${escapeHtml(String(next.content || '').trim())}</div>`
          + `<div class="hd-foot"><span class="hd-meta${badge.overdue ? ' is-bad' : ''}">${escapeHtml(badge.text)}</span></div>`
        : `<div class="hd-sub">${escapeHtml(zh ? '没有待办的提醒。' : 'Nothing due.')}</div>`);
  }
  const rows = reminders.length
    ? reminders.slice(0, ROWS).map((entry) => reminderRow(entry, ctx)).join('')
    : `<div class="hd-sub">${escapeHtml(zh ? '没有待办的提醒。' : 'Nothing due.')}</div>`;
  return `<div class="hd-list">${rows}</div>`;
}

const remindersWidget = {
  id: 'memo.reminders',
  title: { zh: '提醒', en: 'Reminders' },
  description: { zh: '还没到期的提醒，最近的在前', en: 'Reminders not yet done, soonest first' },
  sizes: ['1x1', '2x1'],
  defaultSize: '2x1',
  refreshMs: 30000,
  load: loadReminders,
  render: renderReminders,
};

export default {
  id: AGENT_ID,
  label: { zh: 'Memo 智能备忘录', en: 'Memo' },
  icon: 'note',
  widgets: [remindersWidget],
};

// 仅测试引用
export const __memoWidgets = { remindersWidget, dueBadge, pendingOf, renderReminders };
