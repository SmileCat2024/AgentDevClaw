/**
 * ph-topic-detail.js — Topic 看板的「主题详情」页：编程小助手工作空间的二级页。
 *
 * 层级：工作空间首页 → 主题详情。打开后替换工作空间主区域的全部内容——首页
 * 的横幅、项目栏、会话分页都不渲染，只留这一页；左侧导航与右侧功能栏照常
 * 可用。页头的返回按钮回到首页（离开时的分页与滚动位置都还在）；焦点在页内
 * 时按 Escape 等同返回。
 *
 * 渲染归属：详情页是工作空间 surface 的一种形态，由 app-ui 的
 * renderWorkspaceSurface 经 renderOpenPhTopicDetailPage 输出。打开状态是本模块
 * 的模块状态（主题簇、范围、所属工作空间、选中节点），轮询重渲染、语言切换
 * 都走同一条渲染路径，所以详情页不会被首页数据刷新冲掉，选中态也不丢。
 * 主视图切到对话或别的工作空间时由 app-ui 调 closePhTopicDetail 关闭。
 * 只有挂载后才做得了的事（关系图按图区实际宽度定稿、焦点落到页标题）收在
 * mountPhTopicDetailPage，由 app-ui 在把页面写进主视图后调用。
 *
 * 入口：看板卡片主体点击（ph-session-list 注册的 phSessions.openTopic 动作）
 * 调 openPhTopicDetail(group, scope)。数据就是看板列表接口已经返回的那个
 * 主题簇对象，详情页不再发请求：卡片上看到的是什么，详情就是同一份数据的
 * 完整呈现（简介全文、参考文档、相关提交、对话关系图、对话列表）。
 *
 * 对话关系图：节点是对话线程，箭头是显式引用（左边的对话引用了右边的
 * 对话）。当前范围外的成员（其他目录 / 项目 / 工作空间）照常画出来，只是
 * 变暗并标注来源——不画的话，经它们中转的关系在图上会断开。图的几何在
 * topic-graph-layout.js（纯计算），这里只做 HTML 组装与交互。
 *
 * 设计系统约束（docs/reference/design-system.md §6.1）：带文字的图不能用
 * viewBox 等比缩放的 SVG 承载。所以节点用 HTML 绝对定位叠在画布上，SVG
 * 只画连线。画布比图区宽时先收窄列间距与节点宽（文字不缩放），收到下限
 * 仍放不下就保持下限度量、图区横向滚动——整图始终横向展开，列的语义
 * （引用链纵深）不被换行打断。
 *
 * 页内交互全部经 data-action 分发器（phTopic.*）：页面 DOM 随主视图重渲染
 * 整体重建，声明式的分发不依赖挂载后逐个绑定。
 *
 * 依赖（ESM）: markdown-utils（escapeHtml）、i18n-environment-state
 *   （实时语言）、time-format-host（formatWorkspaceDate 完整时间、
 *   formatRelativeTime 节点上的紧凑日期）、topic-graph-layout（模型与布局）。
 * 仍 classic（调用时点 window 晚绑定）: app-ui 的 window.renderCurrentMainView、
 *   app-main 的 window.getCurrentAgentRecord、workspace-actions 的
 *   window.runWorkspaceAction（打开对话，与看板卡片「打开」同一入口）。
 */

import { escapeHtml } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { formatWorkspaceDate, formatRelativeTime } from './time-format-host.js';
import { buildTopicGraphModel, layoutTopicGraph, fitTopicGraphMetrics, floorTopicGraphMetrics } from './topic-graph-layout.js';

const DETAIL_TITLE_ID = 'ph-topic-detail-title';
const PAGE_SELECTOR = '.ph-topic-detail-page';
const ARROW_MARKER_ID = 'ph-topic-graph-arrow';
const ARROW_MARKER_ACTIVE_ID = 'ph-topic-graph-arrow-active';

const BACK_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"></path><path d="M9 12h12"></path></svg>';

/** 对话气泡线稿：取自会话列表空状态图标（同线宽 1.8），随所在容器 currentColor 着色。 */
const CONVERSATION_ICON = '<svg class="ph-topic-stat-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';

/**
 * 对话数统计：看板卡片与详情页头共用同一套——气泡线稿 + 数字 + 单位，三件在
 * 同一条中线上居中；单位文案只在这里定义。
 *
 * @param {string} className 外层类名（卡片与详情页各自的布局类，数字与单位样式共用）
 * @param {number} count 对话数
 * @param {boolean} isZh 当前界面是否中文
 */
export function renderTopicConversationStatHtml(className, count, isZh) {
  const unit = isZh ? '个对话' : (count === 1 ? 'conversation' : 'conversations');
  return '<div class="' + className + '">' + CONVERSATION_ICON
    + '<strong>' + escapeHtml(String(count)) + '</strong><span>' + unit + '</span></div>';
}


function _texts(isZh) {
  if (!isZh) {
    return {
      untitled: 'Untitled topic', back: 'Back to topics',
      summary: 'Summary', noSummary: 'No summary yet',
      docs: 'Docs', commits: 'Commits', graph: 'Conversation graph', list: 'Conversations',
      conversations: (n) => n + ' ' + (n === 1 ? 'conversation' : 'conversations'),
      outside: (n) => n + ' outside the current scope', latest: (date) => 'Last updated ' + date,
      legendArrow: 'Arrow: the conversation on the left references the one on the right',
      legendBack: 'Dashed: the return edge of a mutual reference',
      legendOutside: 'Dimmed: outside the current directory / project',
      graphUnavailable: 'Conversation relations are not available yet. Restart the Claw service and try again.',
      open: 'Open', generations: (n) => n + ' generations', otherProject: 'Another project', outsideScope: 'Outside scope',
      edgeTitle: (source, target, count, date) => `${source} references ${target} · ${count} time(s)` + (date ? ` · ${date}` : ''),
    };
  }
  return {
    untitled: '未命名主题', back: '返回主题列表',
    summary: '简介', noSummary: '暂无简介',
    docs: '参考文档', commits: '相关提交', graph: '对话关系', list: '对话列表',
    conversations: (n) => n + ' 个对话',
    outside: (n) => '其中 ' + n + ' 个不在当前范围', latest: (date) => '最近更新 ' + date,
    legendArrow: '箭头：左边的对话引用了右边的对话',
    legendBack: '虚线：互相引用时回指的那一条',
    legendOutside: '变暗：不在当前目录 / 项目范围内',
    graphUnavailable: '对话关系数据尚未就绪，请重启 Claw 服务后重试。',
    open: '打开', generations: (n) => n + ' 代', otherProject: '其他项目', outsideScope: '范围外',
    edgeTitle: (source, target, count, date) => `${source} 引用 ${target} · ${count} 次` + (date ? ` · ${date}` : ''),
  };
}

const _currentLang = () => (getCurrentLanguage() === 'zh' ? 'zh' : 'en');

function _dirName(openDirectory) {
  const parts = String(openDirectory || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * 范围外成员的来源标注——回答「它为什么变暗」：项目范围下的其他项目给
 * 「其他项目」；其他目录给目录名；其余回落到工作空间名或目录名。
 */
function _originLabel(node, scope, t) {
  const directory = _dirName(node.openDirectory);
  if (scope.projectId && node.projectId && node.projectId !== scope.projectId) return t.otherProject;
  if (directory && directory.toLowerCase() !== _dirName(scope.openDirectory).toLowerCase()) return directory;
  if (node.agentId && node.agentId !== scope.agentId) return node.agentId;
  return directory || t.outsideScope;
}

function _originTitle(node) {
  return [
    node.projectId ? 'projectId: ' + node.projectId : '',
    node.openDirectory,
    node.agentId ? 'agentId: ' + node.agentId : '',
  ].filter(Boolean).join(' · ');
}

const _displayTitle = (node) => node.title || node.id;

function _formatDate(value) {
  return value ? formatWorkspaceDate(value) : '';
}

/**
 * 节点上的日期：会话列表同款的紧凑写法（今年的只给月日，最近的给「今天下午 8 点」
 * 一类相对说法）。节点宽度固定，完整时间放不下——英文界面下「2 generations」
 * 加完整时间会压到节点边框上。精确到秒的时间在节点悬停提示与下方对话列表里。
 */
function _compactDate(value) {
  return value ? formatRelativeTime(value) : '';
}

/** 「打开」按钮：与看板卡片同一入口。别的工作空间的线程没有可靠的打开路径，只展示。 */
function _openButtonHtml(node, scope, t) {
  if (!node.headSessionId) return '';
  if (node.agentId && scope.agentId && node.agentId !== scope.agentId) return '';
  return '<button type="button" class="workspace-action secondary ph-topic-open"'
    + ' data-event="click" data-action="phTopic.openConversation"'
    + ' data-open-session="' + escapeHtml(node.headSessionId) + '">' + escapeHtml(t.open) + '</button>';
}

/**
 * 选中态的判定。首次渲染与之后每次点选（原地改 class，不重绘整页）共用这
 * 一份规则：选中的节点和与它有引用关系的节点保持强调，其余节点变暗；边按
 * 端点是否触及选中节点区分。节点号不在图里按未选中处理。
 */
function _selectionView(model, selectedId) {
  const related = new Set();
  if (selectedId) {
    for (const link of model.links) {
      if (link.source === selectedId) related.add(link.target);
      if (link.target === selectedId) related.add(link.source);
    }
  }
  const has = model.nodes.some((node) => node.id === selectedId);
  return {
    node: {
      selected: (id) => has && id === selectedId,
      dimmed: (id) => has && id !== selectedId && !related.has(id),
    },
    edge: {
      active: (source, target) => has && (source === selectedId || target === selectedId),
      dimmed: (source, target) => has && source !== selectedId && target !== selectedId,
    },
  };
}

/** 节点尺寸取自实际使用的布局度量（画布按可用宽度收窄时节点会比默认窄）。 */
function _nodeHtml(node, scope, t, size, view) {
  const meta = [];
  if (node.generations > 1) meta.push('<span>' + escapeHtml(t.generations(node.generations)) + '</span>');
  const date = _compactDate(node.updatedAt);
  if (date) meta.push('<span>' + escapeHtml(date) + '</span>');
  const origin = node.inScope ? '' : '<span class="feature-cap-badge" title="' + escapeHtml(_originTitle(node)) + '">'
    + escapeHtml(_originLabel(node, scope, t)) + '</span>';
  // 悬停提示：对话标题，加精确到秒的最近更新时间（节点上只有紧凑日期）
  const fullDate = _formatDate(node.updatedAt);
  const tooltip = _displayTitle(node) + (fullDate ? ' · ' + fullDate : '');
  const selected = view.node.selected(node.id);
  return '<button type="button" class="ph-topic-node' + (node.inScope ? '' : ' is-outside')
    + (selected ? ' is-selected' : '') + (view.node.dimmed(node.id) ? ' is-dimmed' : '') + '"'
    + ' style="left:' + node.x + 'px;top:' + node.y + 'px;width:' + size.nodeWidth + 'px;height:' + size.nodeHeight + 'px"'
    + ' data-node-id="' + escapeHtml(node.id) + '" title="' + escapeHtml(tooltip) + '" aria-pressed="' + (selected ? 'true' : 'false') + '"'
    + ' data-event="click" data-action="phTopic.toggleNode">'
    + '<span class="ph-topic-node-title">' + escapeHtml(_displayTitle(node)) + '</span>'
    + '<span class="ph-topic-node-meta">' + meta.join('') + origin + '</span></button>';
}

/**
 * 一条边的 SVG path（含悬停说明：谁引用谁、几次、最近一次时间）。次数只进
 * 悬停说明，不在图面上计数——多次引用在视觉上就是一条线，简洁优先。
 */
function _edgePath(edge, byId, t, view) {
  const source = _displayTitle(byId.get(edge.source) || { id: edge.source });
  const target = _displayTitle(byId.get(edge.target) || { id: edge.target });
  const tooltip = escapeHtml(t.edgeTitle(source, target, edge.count, _formatDate(edge.lastSeenAt)));
  const attrs = ' data-source="' + escapeHtml(edge.source) + '" data-target="' + escapeHtml(edge.target) + '"';
  const state = (view.edge.active(edge.source, edge.target) ? ' is-active' : '')
    + (view.edge.dimmed(edge.source, edge.target) ? ' is-dimmed' : '');
  return '<path class="ph-topic-edge' + (edge.kind === 'backward' ? ' is-backward' : '') + state + '"' + attrs + ' d="' + edge.path + '">'
    + '<title>' + tooltip + '</title></path>';
}

const _legendGlyph = {
  forward: '<svg class="ph-topic-legend-glyph" width="28" height="10" viewBox="0 0 28 10" aria-hidden="true"><path class="ph-topic-legend-line" d="M1 5H23" marker-end="url(#' + ARROW_MARKER_ID + ')"></path></svg>',
  backward: '<svg class="ph-topic-legend-glyph" width="28" height="10" viewBox="0 0 28 10" aria-hidden="true"><path class="ph-topic-legend-line is-backward" d="M27 5H5" marker-end="url(#' + ARROW_MARKER_ID + ')"></path></svg>',
  outside: '<svg class="ph-topic-legend-glyph" width="28" height="10" viewBox="0 0 28 10" aria-hidden="true"><rect class="ph-topic-legend-node" x="1" y="1" width="26" height="8" rx="3"></rect></svg>',
};

/**
 * 关系图画布：连线层（SVG）+ 节点（HTML），尺寸即布局尺寸（不缩放）。
 * 整个图区声明了清除选中的动作：点在画布或滚动容器的空白处取消选中；节点
 * 与连线各自有归属（节点自带动作，连线层不接收指针事件）。
 */
export function renderTopicGraphHtml(model, layout, { scope = {}, lang = 'zh', selectedId = null } = {}) {
  const t = _texts(lang === 'zh');
  const byId = new Map(model.nodes.map((node) => [node.id, node]));
  const view = _selectionView(model, selectedId);
  const markers = [
    [ARROW_MARKER_ID, 'ph-topic-graph-arrow'],
    [ARROW_MARKER_ACTIVE_ID, 'ph-topic-graph-arrow-active'],
  ].map(([id, cls]) => '<marker id="' + id + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
    + '<path class="' + cls + '" d="M0 0L10 5L0 10z"></path></marker>').join('');
  return '<div class="ph-topic-graph-scroll" data-event="click" data-action="phTopic.clearSelection">'
    + '<div class="ph-topic-graph-canvas" style="width:' + layout.width + 'px;height:' + layout.height + 'px">'
    + '<svg class="ph-topic-graph-edges" width="' + layout.width + '" height="' + layout.height + '" aria-hidden="true"><defs>' + markers + '</defs>'
    + layout.edges.map((edge) => _edgePath(edge, byId, t, view)).join('')
    + '</svg>'
    + layout.nodes.map((node) => _nodeHtml(node, scope, t, layout.metrics, view)).join('')
    + '</div></div>';
}

/**
 * 详情页内容按连续阅读流排列：返回 / 标题 / 元信息、简介与参考资料、关系图、
 * 对话列表。点击节点只做图内高亮（选中节点与相邻节点），不展开文字说明区。
 */
export function renderTopicDetailHtml(group, { scope = {}, lang = 'zh', selectedId = null } = {}) {
  const isZh = lang === 'zh';
  const t = _texts(isZh);
  const model = buildTopicGraphModel(group);
  const layout = model.ready ? layoutTopicGraph(model) : null;
  const textList = (value) => (Array.isArray(value) ? value.map((item) => String(item ?? '').trim()).filter(Boolean) : []);
  const title = String(group?.title || '').trim() || t.untitled;
  const summary = String(group?.summary || '').trim();
  const docs = textList(group?.docs);
  const commits = textList(group?.commits);

  // 对话总数按关系图口径（含范围外的成员）；范围外数量、更新时间与总数
  // 合并到标题下的内联元信息行。时间文案的格式归 time-format。
  const count = model.ready ? model.nodes.length : (Array.isArray(group?.threads) ? group.threads.length : 0);
  const meta = [];
  if (model.ready) {
    const outside = model.nodes.filter((node) => !node.inScope).length;
    if (outside) meta.push(t.outside(outside));
  }
  const updatedAt = _formatDate(group?.updatedAt);
  if (updatedAt) meta.push(t.latest(updatedAt));
  const stat = count ? renderTopicConversationStatHtml('ph-topic-detail-stat', count, isZh) : '';

  // 区段：标题行右侧可带附加内容（关系图图例）；不用 settings-section 的外框样式。
  const section = (heading, inner, aside = '') => '<section class="ph-topic-detail-section ph-topic-detail-card"><div class="ph-topic-detail-section-head">'
    + '<h2 class="ph-topic-detail-section-title">' + escapeHtml(heading) + '</h2>' + aside + '</div>' + inner + '</section>';

  // 锚点条目：http(s) 开头渲染为外链，其余纯文本（与看板卡片同规则，这里不截断）。
  const anchorList = (items) => '<div class="ph-topic-detail-anchor-list">' + items.map((item) => {
    const safe = escapeHtml(item);
    return /^https?:\/\//i.test(item)
      ? '<a class="ph-topic-detail-anchor-item" href="' + safe + '" target="_blank" rel="noopener noreferrer">' + safe + '</a>'
      : '<span class="ph-topic-detail-anchor-item">' + safe + '</span>';
  }).join('') + '</div>';
  const anchors = (docs.length || commits.length)
    ? '<div class="ph-topic-detail-anchors">'
      + (docs.length ? '<div class="ph-topic-detail-anchor-group"><div class="ph-topic-detail-anchor-label">' + escapeHtml(t.docs) + '</div>' + anchorList(docs) + '</div>' : '')
      + (commits.length ? '<div class="ph-topic-detail-anchor-group"><div class="ph-topic-detail-anchor-label">' + escapeHtml(t.commits) + '</div>' + anchorList(commits) + '</div>' : '')
      + '</div>'
    : '';
  const overview = '<section class="ph-topic-detail-overview ph-topic-detail-card">'
    + '<div class="ph-topic-detail-overview-main"><div class="ph-topic-detail-section-title">' + escapeHtml(t.summary) + '</div>'
    + '<p class="ph-topic-detail-summary' + (summary ? '' : ' ph-topic-detail-summary-empty') + '">'
    + escapeHtml(summary || t.noSummary) + '</p></div>' + anchors + '</section>';

  const legend = '<div class="ph-topic-detail-legend">'
    + '<span class="ph-topic-detail-legend-item">' + _legendGlyph.forward + escapeHtml(t.legendArrow) + '</span>'
    + '<span class="ph-topic-detail-legend-item">' + _legendGlyph.backward + escapeHtml(t.legendBack) + '</span>'
    + '<span class="ph-topic-detail-legend-item">' + _legendGlyph.outside + escapeHtml(t.legendOutside) + '</span>'
    + '</div>';
  const graph = model.ready
    ? '<div data-topic-graph>' + renderTopicGraphHtml(model, layout, { scope, lang, selectedId }) + '</div>'
    : '<div class="ph-topic-status">' + escapeHtml(t.graphUnavailable) + '</div>';

  const view = _selectionView(model, selectedId);
  const rows = model.nodes.map((node) => '<div class="ph-topic-detail-row' + (node.inScope ? '' : ' is-outside')
    + (view.node.selected(node.id) ? ' is-selected' : '') + '" data-node-id="' + escapeHtml(node.id) + '"'
    + ' data-event="click" data-action="phTopic.selectRow">'
    + '<span class="ph-topic-detail-row-title" title="' + escapeHtml(_displayTitle(node)) + '">' + escapeHtml(_displayTitle(node)) + '</span>'
    + (node.generations > 1 ? '<span class="feature-cap-badge">' + escapeHtml(t.generations(node.generations)) + '</span>' : '')
    + (node.inScope ? '' : '<span class="feature-cap-badge" title="' + escapeHtml(_originTitle(node)) + '">' + escapeHtml(_originLabel(node, scope, t)) + '</span>')
    + (node.updatedAt ? '<span class="ph-topic-thread-time">' + escapeHtml(_formatDate(node.updatedAt)) + '</span>' : '')
    + _openButtonHtml(node, scope, t)
    + '</div>').join('');

  const backLabel = escapeHtml(t.back);
  return '<section class="ph-topic-detail-page" aria-labelledby="' + DETAIL_TITLE_ID + '" data-lang="' + (isZh ? 'zh' : 'en') + '">'
    + '<div class="ph-topic-detail-page-body"><div class="ph-topic-detail-body-inner">'
    + '<div class="ph-topic-detail-intro">'
    + '<button type="button" class="feature-detail-close" aria-label="' + backLabel + '" title="' + backLabel + '"'
    + ' data-event="click" data-action="phTopic.close">' + BACK_ICON + '</button>'
    + '<div class="ph-topic-detail-heading">'
    + '<div class="feature-detail-title" id="' + DETAIL_TITLE_ID + '" tabindex="-1">' + escapeHtml(title) + '</div>'
    + '<div class="ph-topic-detail-meta">'
    + (meta.length ? '<span class="feature-detail-subtitle">' + escapeHtml(meta.join(' · ')) + '</span>' : '')
    + stat + '</div>'
    + '</div></div>'
    + overview
    + section(t.graph, graph, model.ready ? legend : '')
    + (rows.length ? section(t.list, '<div class="ph-topic-detail-list">' + rows + '</div>') : '')
    + '</div></div>'
    + '</section>';
}

// 打开中的详情页：{ group, scope, agentId, model, selectedId, enter }。
// agentId 是打开它的工作空间（主视图当时显示的那个），归属判定见
// isPhTopicDetailOpenFor；model 是建好关系图的模型，渲染与点选共用。
let _open = null;

/** 这个工作空间的首页上是否有打开的主题详情页。 */
export const isPhTopicDetailOpenFor = (agent) => Boolean(_open) && _open.agentId === agent?.id;

/** 当前打开的主题详情（没有则 null）。 */
export const getOpenPhTopicDetail = () => _open;

/** 打开中的详情页的 HTML（不是这个工作空间的、或没有打开的，返回空串）。 */
export function renderOpenPhTopicDetailPage() {
  if (!_open) return '';
  return renderTopicDetailHtml(_open.group, { scope: _open.scope, lang: _currentLang(), selectedId: _open.selectedId });
}

/**
 * 打开一个主题簇的详情页：替换当前工作空间首页的整个主区域。
 *
 * @param {object} group 看板列表接口返回的主题簇对象（含 relations）
 * @param {{ agentId?: string, projectId?: string, openDirectory?: string }} scope
 *   看板面板当前的范围（决定哪些成员算「范围内」、谁能打开）
 */
export function openPhTopicDetail(group, scope = {}) {
  if (!_open) document.addEventListener('keydown', _onKeydown);
  _open = {
    group,
    scope,
    // 归属按「此刻显示的工作空间」记，不按看板面板的范围记：面板的 agentId 是
    // 会话的所有者（远程目录视图下是远程空间），页面却是开在本地工作空间的首页上。
    agentId: window.getCurrentAgentRecord?.()?.id ?? scope.agentId,
    model: buildTopicGraphModel(group),
    selectedId: null,
    enter: true,
  };
  window.renderCurrentMainView();
}

/**
 * 关闭详情页、回到首页。rerender 为 false 时只清状态不动主视图——主视图本来
 * 就要切去别处（进对话、切空间）时用，省掉一次首页渲染。
 */
export function closePhTopicDetail({ rerender = true } = {}) {
  if (!_open) return;
  const topicId = String(_open.group?.id || '');
  _open = null;
  document.removeEventListener('keydown', _onKeydown);
  if (!rerender) return;
  window.renderCurrentMainView();
  // 焦点回到来源卡片：首页刚整体重建，按主题号找。
  const card = [...document.querySelectorAll('.ph-topic-card')].find((el) => el.dataset?.topicId === topicId);
  if (card) card.focus?.({ preventScroll: true });
}

function _onKeydown(event) {
  if (event.key !== 'Escape') return;
  const active = document.activeElement;
  const inPage = document.querySelector(PAGE_SELECTOR)?.contains(active);
  // 焦点在页内、或没有落点时才返回。焦点在左侧导航、右侧功能栏的控件上时，
  // Escape 归那个控件（关下拉、清输入），不拿它做页面导航。
  if (active && active !== document.body && !inPage) return;
  event.preventDefault();
  closePhTopicDetail();
}

/** 把选中态原地写到页面上（节点 / 列表行 / 连线的 class），不重绘整页。 */
function _applySelectionToPage() {
  const page = document.querySelector(PAGE_SELECTOR);
  if (!page || !_open) return;
  const { model, selectedId } = _open;
  const view = _selectionView(model, selectedId);
  page.querySelectorAll('.ph-topic-node, .ph-topic-detail-row').forEach((el) => {
    const id = el.dataset.nodeId;
    const selected = view.node.selected(id);
    el.classList.toggle('is-selected', selected);
    if (!el.classList.contains('ph-topic-node')) return;
    el.classList.toggle('is-dimmed', view.node.dimmed(id));
    el.setAttribute('aria-pressed', selected ? 'true' : 'false');
  });
  page.querySelectorAll('[data-source]').forEach((el) => {
    const active = view.edge.active(el.dataset.source, el.dataset.target);
    el.classList.toggle('is-active', active);
    el.classList.toggle('is-dimmed', view.edge.dimmed(el.dataset.source, el.dataset.target));
  });
}

/**
 * 改变选中节点（图内高亮）。toggle：再点一次已选中的节点即取消；reveal：把图
 * 里的节点滚进视野（从对话列表行发起的选中用它——列表在图外，看不到选中结果）。
 */
function _selectNode(nodeId, { toggle = false, reveal = false } = {}) {
  if (!_open) return;
  const next = toggle && nodeId === _open.selectedId ? null : nodeId;
  if (next === _open.selectedId) return;
  _open.selectedId = next;
  _applySelectionToPage();
  if (!reveal || !next) return;
  const node = [...document.querySelectorAll('.ph-topic-node')].find((el) => el.dataset.nodeId === next);
  if (typeof node?.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** 打开对话：先回到首页，再走与看板卡片「打开」相同的工作空间动作。 */
function _openConversation(sessionId) {
  if (!sessionId) return;
  closePhTopicDetail();
  if (typeof window.runWorkspaceAction === 'function') {
    window.runWorkspaceAction(JSON.stringify({ type: 'open_session', sessionId }));
  }
}

/**
 * 页面挂载后置逻辑（app-ui 在把页面写进主视图后调用；页面不在时什么也不做）。
 * - 关系图按图区实际宽度定稿，宽度只有挂载后才量得到。顺序：默认度量放得下
 *   就不动；放不下先收窄列间距 / 节点宽（文字不缩放）；收到下限仍放不下
 *   （列很多）就保持下限度量，图区横向滚动——列的语义是引用链的纵深，整图
 *   始终横向展开，不换行成竖向堆叠。
 * - 刚打开（enter）：焦点落到页标题，Escape 立刻可用，读屏也会念出页面主题。
 */
export function mountPhTopicDetailPage() {
  const page = document.querySelector(PAGE_SELECTOR);
  if (!page || !_open) return;
  const { model, scope } = _open;
  const lang = _currentLang();
  const graphBox = page.querySelector('[data-topic-graph]');
  if (graphBox && model.ready) {
    const available = graphBox.querySelector('.ph-topic-graph-scroll')?.clientWidth;
    const base = layoutTopicGraph(model);
    if (available > 0 && base.width > available) {
      // 收窄放得下就收窄（减少滚动量）；收到底仍放不下（fitted 为 null）就
      // 保持下限度量——画布完整横向展开，超出部分由图区的横向滚动承载。
      const fitted = fitTopicGraphMetrics(base.columns, available);
      const metrics = fitted || floorTopicGraphMetrics();
      graphBox.innerHTML = renderTopicGraphHtml(model, layoutTopicGraph(model, metrics), { scope, lang, selectedId: _open.selectedId });
    }
  }
  if (!_open.enter) return;
  _open.enter = false;
  page.classList.add('is-entering');
  page.querySelector('#' + DETAIL_TITLE_ID)?.focus?.({ preventScroll: true });
}

window.ClawFW.actions.registerMany({
  'phTopic.close': () => closePhTopicDetail(),
  'phTopic.toggleNode': (el) => _selectNode(el.dataset.nodeId, { toggle: true }),
  'phTopic.selectRow': (el) => _selectNode(el.dataset.nodeId, { reveal: true }),
  'phTopic.clearSelection': () => _selectNode(null),
  'phTopic.openConversation': (el) => _openConversation(el.dataset.openSession),
});
