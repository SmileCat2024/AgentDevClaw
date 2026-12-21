/**
 * creative-workshop.js — 创意工坊向首页桌面提供的小组件
 *
 * 边界：只表达创意工坊自己的东西——产出记录里最近的成品。模块只依赖注入的 ctx
 * 与共用小件（widget-ui），不 import 桌面壳，也不 import 工坊的界面模块；端点
 * 与数据归本模块：跨项目的最近作品走 /protoclaw/creative_workshop/recent_works
 * （只读账，不核对文件；文件在不在由项目页打开时核对）。首页只读：作品的封面、
 * 预览与整理在工坊里做。
 *
 * 两个组件是同一份数据的两张脸：
 *   creative-workshop.works    最近作品（带名称与项目信息的作品格）
 *   creative-workshop.covers   作品封面墙（只看画面，名称压在图上；默认不上桌）
 */
import { escapeHtml } from '../modules/widget-ui.js';

const AGENT_ID = 'creative-workshop';
const LIMIT = 8;
const TOOL_ICON = { photo: 'image', remotion: 'video' };

async function loadWorks() {
  const res = await fetch(`/protoclaw/creative_workshop/recent_works?limit=${LIMIT}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return { works: Array.isArray(body?.works) ? body.works.filter((work) => work && work.name) : [] };
}

function projectLabel(work, ctx) {
  return work.project ? (String(work.projectName || '').trim() || work.project) : (ctx.isZh ? '默认' : 'Default');
}

function toolLabel(work, ctx) {
  return work.tool === 'remotion' ? (ctx.isZh ? '视频' : 'Video') : (ctx.isZh ? '海报' : 'Image');
}

// 打开工坊走卡头右上角的悬停按钮；卡片正文不放重复的入口链接与排序说明。

function workTile(work, ctx) {
  return `<button class="hd-cover" type="button" data-action="${ctx.action('open')}" title="${escapeHtml(String(work.name))}">`
    + ctx.icon(TOOL_ICON[work.tool] || 'brush')
    + `<b>${escapeHtml(String(work.name))}</b>`
    + `<small>${escapeHtml(`${toolLabel(work, ctx)} · ${projectLabel(work, ctx)}`)}</small>`
  + '</button>';
}

function renderWorks(data, ctx) {
  const zh = ctx.isZh;
  const works = Array.isArray(data?.works) ? data.works : [];
  const empty = `<div class="hd-sub">${escapeHtml(zh ? '还没有作品。' : 'No works yet.')}</div>`;
  if (ctx.span.rows >= 2) {
    return `<h3 class="hd-title">${escapeHtml(zh ? '最近作品' : 'Recent works')}</h3>`
      + (works.length
        ? `<div class="hd-covers n4">${works.slice(0, 4).map((work) => workTile(work, ctx)).join('')}</div>`
        : empty);
  }
  return `<h3 class="hd-title">${escapeHtml(zh ? '最近作品' : 'Recent works')}</h3>`
    + (works.length
      ? `<div class="hd-covers n2">${works.slice(0, 2).map((work) => workTile(work, ctx)).join('')}</div>`
      : empty);
}

const worksWidget = {
  id: 'creative-workshop.works',
  title: { zh: '作品', en: 'Works' },
  description: { zh: '各项目最近的成品', en: 'Recent finished works across projects' },
  sizes: ['2x1', '2x2'],
  defaultSize: '2x1',
  refreshMs: 30000,
  load: loadWorks,
  render: renderWorks,
  actions: {
    open: (el, event, ctx) => ctx?.navigate(AGENT_ID),
  },
};

// ── 作品封面墙（同一份产出记录的封面形态；默认不上桌，由用户在「添加组件」里加）──

function coverTile(work, ctx, index) {
  const tone = (index % 6) + 1;
  const name = String(work.name);
  return `<button class="hd-cover-tile tone-${tone}" type="button" data-action="${ctx.action('open')}" title="${escapeHtml(`${name} · ${projectLabel(work, ctx)}`)}">`
    + `<span class="hd-cover-glyph">${ctx.icon(TOOL_ICON[work.tool] || 'brush')}</span>`
    + `<span class="hd-cover-name">${escapeHtml(name)}</span>`
  + '</button>';
}

function renderCovers(data, ctx) {
  const zh = ctx.isZh;
  const works = Array.isArray(data?.works) ? data.works : [];
  const empty = `<div class="hd-sub">${escapeHtml(zh ? '还没有作品。' : 'No works yet.')}</div>`;
  // 2×1 → 2 张（一行）；2×2 → 4 张（2×2）；4×2 → 8 张（4×2）
  const count = ctx.span.cols >= 4 ? 8 : ctx.span.rows >= 2 ? 4 : 2;
  const cols = ctx.span.cols >= 4 ? 4 : 2;
  const rows = count / cols;
  return (works.length
    ? `<div class="hd-wall is-c${cols}" style="grid-template-columns:repeat(${cols},minmax(0,1fr));grid-template-rows:repeat(${rows},minmax(0,1fr))">${works.slice(0, count).map((work, i) => coverTile(work, ctx, i)).join('')}</div>`
    : empty);
}

const coversWidget = {
  id: 'creative-workshop.covers',
  title: { zh: '作品封面墙', en: 'Cover wall' },
  description: { zh: '同一份产出记录的封面墙：只看画面，名称压在图上', en: 'The same works as a cover wall: pictures first, names on the covers' },
  sizes: ['2x1', '2x2', '4x2'],
  defaultSize: '2x2',
  defaultHidden: true,
  refreshMs: 30000,
  load: loadWorks,
  render: renderCovers,
  actions: {
    open: (el, event, ctx) => ctx?.navigate(AGENT_ID),
  },
};

export default {
  id: AGENT_ID,
  label: { zh: '创意工坊', en: 'Creative Workshop' },
  icon: 'brush',
  widgets: [worksWidget, coversWidget],
};

// 仅测试引用
export const __creativeWorkshopWidgets = { worksWidget, coversWidget, renderWorks, renderCovers };
