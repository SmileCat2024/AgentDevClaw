/**
 * creative-workshop.js — 创意工坊向首页桌面提供的小组件
 *
 * 边界：只表达创意工坊自己的东西。模块只依赖注入的 ctx 与共用小件（widget-ui），
 * 不 import 桌面壳，也不 import 工坊的界面模块；端点与数据归本模块：
 *   creative-workshop.projects  最近的项目：封面铺满格子，名称与最近活动时间压在底部。
 *     跨项目走 /protoclaw/creative_workshop/recent_projects（按最近活动排，带封面
 *     来源）；封面图经 cover_file 按项目取，与工坊首页项目卡片是同一张图。
 *   creative-workshop.covers    作品封面墙：只看画面，名称压在图上（默认不上桌）。
 *     跨项目走 /protoclaw/creative_workshop/recent_works（只读产出账）。
 * 首页只读：换封面、预览与整理在工坊里做。
 */
import { escapeHtml } from '../modules/widget-ui.js';

const AGENT_ID = 'creative-workshop';
const PROJECT_LIMIT = 8;
const WORK_LIMIT = 8;
const TOOL_ICON = { photo: 'image', remotion: 'video' };
const TONES = 6;

// ── 最近的项目 ──────────────────────────────────────────────────────────

const coverPath = (id) => `/protoclaw/creative_workshop/cover_file?project=${encodeURIComponent(id)}`;
// <img src> 不经 bootstrap 的 fetch 补丁，子路径部署下地址须过宿主注入的前缀映射。
const coverUrl = (id, ctx) => (typeof ctx?.assetUrl === 'function' ? ctx.assetUrl(coverPath(id)) : coverPath(id));

async function loadProjects() {
  const res = await fetch(`/protoclaw/creative_workshop/recent_projects?limit=${PROJECT_LIMIT}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return { projects: Array.isArray(body?.projects) ? body.projects.filter((project) => project && typeof project.id === 'string') : [] };
}

// 「默认」卡片在服务端没有名字（它不是项目实体），名字由界面给——与工坊首页同一叫法。
function projectName(project, ctx) {
  const name = String(project.name || '').trim();
  return name || (ctx.isZh ? '默认' : 'Default');
}

/**
 * 一格项目：封面铺满格子，名称与最近活动时间压在底部；没有封面的格子用桌面自己的
 * 色阶（tone-N），文字按桌面常规颜色落位，不压暗层。
 */
function projectTile(project, ctx, index) {
  const name = projectName(project, ctx);
  const hasCover = !!project.cover && project.cover !== 'none';
  const tone = hasCover ? '' : ` tone-${(index % TONES) + 1}`;
  const when = project.at ? ctx.timeAgo(project.at) : '';
  return `<button class="hd-project${hasCover ? ' is-cover' : tone}" type="button" data-action="${ctx.action('open')}" title="${escapeHtml(name)}">`
    + (hasCover ? `<img class="hd-project-cover" src="${coverUrl(project.id, ctx)}" alt="" loading="lazy">` : '')
    + '<span class="hd-project-text">'
      + `<b>${escapeHtml(name)}</b>`
      + (when ? `<small>${escapeHtml(when)}</small>` : '')
    + '</span>'
  + '</button>';
}

function renderProjects(data, ctx) {
  const zh = ctx.isZh;
  const projects = Array.isArray(data?.projects) ? data.projects : [];
  // 2×1 → 2 格（一行）；2×2 → 4 格（2×2）；4×2 → 8 格（4×2）
  const cols = ctx.span.cols >= 4 ? 4 : 2;
  const count = ctx.span.rows >= 2 ? cols * 2 : cols;
  const empty = `<div class="hd-sub">${escapeHtml(zh ? '还没有项目。' : 'No projects yet.')}</div>`;
  return `<h3 class="hd-title">${escapeHtml(zh ? '最近的项目' : 'Recent projects')}</h3>`
    + (projects.length
      ? `<div class="hd-projects is-c${cols}">${projects.slice(0, count).map((project, index) => projectTile(project, ctx, index)).join('')}</div>`
      : empty);
}

const projectsWidget = {
  id: 'creative-workshop.projects',
  title: { zh: '最近的项目', en: 'Recent projects' },
  description: { zh: '最近在用的项目，封面铺满格子', en: 'Recently used projects, covers first' },
  sizes: ['2x1', '2x2', '4x2'],
  defaultSize: '2x1',
  // 由「最近作品」（creative-workshop.works）改来：存档布局里旧 id 的位置、尺寸与去留沿用到这一张
  replaces: ['creative-workshop.works'],
  refreshMs: 30000,
  load: loadProjects,
  render: renderProjects,
  actions: {
    open: (el, event, ctx) => ctx?.navigate(AGENT_ID),
  },
};

// ── 作品封面墙（同一份产出记录的封面形态；默认不上桌，由用户在「添加组件」里加）──

async function loadWorks() {
  const res = await fetch(`/protoclaw/creative_workshop/recent_works?limit=${WORK_LIMIT}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return { works: Array.isArray(body?.works) ? body.works.filter((work) => work && work.name) : [] };
}

function projectLabel(work, ctx) {
  return work.project ? (String(work.projectName || '').trim() || work.project) : (ctx.isZh ? '默认' : 'Default');
}

function coverTile(work, ctx, index) {
  const tone = (index % TONES) + 1;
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
  widgets: [projectsWidget, coversWidget],
};

// 仅测试引用
export const __creativeWorkshopWidgets = { projectsWidget, coversWidget, renderProjects, renderCovers };
