/**
 * programming-helper.js — 编程小助手向首页桌面提供的小组件
 *
 * 边界：只表达编程小助手自己的东西——最近的对话。模块只依赖注入的 ctx 与共用
 * 小件（widget-ui），不 import 桌面壳，不知道别的组件存在。端点与数据形状归
 * 本模块：最近对话走 prebuilt_sessions（ownership=all：跨全部目录与项目，与
 * 项目目录过滤互斥），不另建聚合接口。
 */
import { escapeHtml, rowHtml } from '../modules/widget-ui.js';

const AGENT_ID = 'programming-helper';
const LIMIT = 8;

/** 最近的对话，按更新时间倒序的至多 8 条。响应是带版本游标的信封（{ revision, sessions }），这里只取列表。 */
async function loadRecent() {
  const res = await fetch(`/protoclaw/prebuilt_sessions?agentId=${AGENT_ID}&limit=${LIMIT}&ownership=all`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  const list = Array.isArray(body?.sessions) ? body.sessions : [];
  return { sessions: list.filter((session) => session && session.id) };
}

function sessionRow(session, ctx) {
  const zh = ctx.isZh;
  const title = String(session.title || '').trim() || (zh ? '未命名会话' : 'Untitled');
  return rowHtml({
    action: ctx.action('open'),
    attrs: `data-session="${escapeHtml(String(session.id))}"`,
    title: escapeHtml(title),
    meta: escapeHtml(ctx.timeAgo(session.updatedAt)),
  });
}

function renderRecent(data, ctx) {
  const zh = ctx.isZh;
  const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
  const square = ctx.span.cols === 1;
  const count = square ? 2 : 4;
  const empty = `<div class="hd-sub">${escapeHtml(zh ? '还没有对话。' : 'No conversations yet.')}</div>`;
  const list = sessions.length
    ? `<div class="hd-list">${sessions.slice(0, count).map((session) => sessionRow(session, ctx)).join('')}</div>`
    : empty;
  if (square) {
    return `<h3 class="hd-title">${escapeHtml(zh ? '最近对话' : 'Recent')}</h3>` + list;
  }
  return list;
}

const recentWidget = {
  id: 'programming-helper.recent',
  title: { zh: '最近对话', en: 'Recent conversations' },
  description: { zh: '跨目录与项目最近更新的对话', en: 'Recently updated conversations across directories and projects' },
  sizes: ['1x1', '2x1'],
  defaultSize: '2x1',
  refreshMs: 15000,
  load: loadRecent,
  render: renderRecent,
  actions: {
    open: (el, event, ctx) => {
      const sessionId = String(el?.dataset?.session || '');
      if (sessionId && ctx) return ctx.openSession(AGENT_ID, sessionId);
      return undefined;
    },
  },
};

export default {
  id: AGENT_ID,
  label: { zh: '智能编码空间', en: 'Programming Helper' },
  icon: 'code',
  widgets: [recentWidget],
};

// 仅测试引用
export const __programmingHelperWidgets = { recentWidget, renderRecent, loadRecent };
