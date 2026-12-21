/**
 * coder.js — Coder 向首页桌面提供的小组件
 *
 * 边界：只表达 Coder 自己的东西——线程。模块只依赖注入的 ctx 与共用小件
 * （widget-ui），不 import 桌面壳，也不 import Coder 的界面插件；端点与数据
 * 形状归本模块：线程清单走 /protoclaw/threads（线程事实的权威读取面）。
 * 只列活着的线程（执行中 / 待投递 / 空闲）；已归档与已关闭的线程在 Coder 的
 * 线程列表里看，首页只给「现在在跑什么」。
 */
import { dotHtml, escapeHtml, rowHtml } from '../modules/widget-ui.js';

const AGENT_ID = 'coder';
const LIFE_ORDER = ['executing', 'pending-commands', 'idle'];
const LIFE_LABEL = {
  executing: { zh: '执行中', en: 'Executing' },
  'pending-commands': { zh: '待投递', en: 'Pending' },
  idle: { zh: '空闲', en: 'Idle' },
};
const LIFE_DOT = { executing: 'on', 'pending-commands': 'todo', idle: 'idle' };

function lastEventAt(thread) {
  const n = Number(thread?.lastEventAt);
  return Number.isFinite(n) ? n : Date.parse(thread?.updatedAt) || 0;
}

/** 活着的线程：按 执行中 → 待投递 → 空闲，同状态内最近有事件的在前。 */
function activeThreadsOf(list) {
  return (Array.isArray(list) ? list : [])
    .filter((thread) => thread && LIFE_ORDER.includes(thread.lifeState))
    .sort((a, b) => (LIFE_ORDER.indexOf(a.lifeState) - LIFE_ORDER.indexOf(b.lifeState)) || (lastEventAt(b) - lastEventAt(a)));
}

async function loadThreads() {
  const res = await fetch(`/protoclaw/threads?agentId=${AGENT_ID}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return { threads: activeThreadsOf(body?.threads) };
}

function threadRow(thread, ctx) {
  const zh = ctx.isZh;
  const label = LIFE_LABEL[thread.lifeState];
  const title = String(thread.headSessionTitle || thread.title || '').trim() || (zh ? '未命名线程' : 'Untitled thread');
  const time = ctx.timeAgo(lastEventAt(thread));
  return rowHtml({
    action: ctx.action('open'),
    attrs: `data-thread="${escapeHtml(String(thread.threadId || ''))}"`,
    leading: dotHtml(LIFE_DOT[thread.lifeState]),
    title: escapeHtml(title),
    meta: escapeHtml(`${label ? (zh ? label.zh : label.en) : thread.lifeState}${time ? ` · ${time}` : ''}`),
  });
}

function renderThreads(data, ctx) {
  const zh = ctx.isZh;
  const threads = Array.isArray(data?.threads) ? data.threads : [];
  const count = (state) => threads.filter((thread) => thread.lifeState === state).length;
  if (ctx.span.cols === 1) {
    const running = count('executing');
    return `<h3 class="hd-title"><span class="hd-status">${dotHtml(running > 0 ? 'on' : 'idle')}${escapeHtml(running > 0 ? (zh ? `${running} 个线程执行中` : `${running} running`) : (zh ? '没有线程在执行' : 'Nothing running'))}</span></h3>`
      + `<div class="hd-sub">${escapeHtml(`${zh ? `${count('pending-commands')} 个待投递 · ${count('idle')} 个空闲` : `${count('pending-commands')} pending · ${count('idle')} idle`}`)}</div>`;
  }
  const rows = threads.length
    ? threads.slice(0, 4).map((thread) => threadRow(thread, ctx)).join('')
    : `<div class="hd-sub">${escapeHtml(zh ? '还没有线程。' : 'No threads yet.')}</div>`;
  return `<div class="hd-list">${rows}</div>`;
}

const threadsWidget = {
  id: 'coder.threads',
  title: { zh: '线程', en: 'Threads' },
  description: { zh: '正在执行、待投递与空闲的线程', en: 'Executing, pending and idle threads' },
  sizes: ['1x1', '2x1'],
  defaultSize: '2x1',
  refreshMs: 10000,
  load: loadThreads,
  render: renderThreads,
  actions: {
    open: (el, event, ctx) => {
      const threadId = String(el?.dataset?.thread || '');
      if (threadId && ctx) return ctx.openThread(AGENT_ID, threadId);
      return undefined;
    },
  },
};

export default {
  id: AGENT_ID,
  label: { zh: 'Coder', en: 'Coder' },
  icon: 'bot',
  widgets: [threadsWidget],
};

// 仅测试引用
export const __coderWidgets = { threadsWidget, activeThreadsOf, renderThreads };
