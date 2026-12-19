/**
 * ph-session-list.js — PH 会话列表 UI 交互
 * 从 app-main.js 拆出（S+A3）
 * 拆出日期：2026-07-13
 *
 * ESM 化：P2 W2-8（2026-11-17）。原位转换，渲染模板、搜索状态机与请求隔离语义零变化。
 *
 * 依赖（ESM，装载顺序由 import 图确定）:
 *   - session-list-render：renderPhSessionItemHtml（正常列表与搜索共用骨架）
 *   - ctx-menu-items：getCtxMenuItems；time-format-host：formatWorkspaceDate
 *   - ctx-menu-view：closeCtxMenu / showCtxMenu（统一 ctx 菜单几何入口）
 *   - context-menu：closeAgentContextMenu / closeCompactMenu / closeProjectContextMenu
 *   - ph-topic-detail：openPhTopicDetail（卡片点开的主题详情页，工作空间二级页）
 *   - i18n-environment-state：实时语言；markdown-utils：escapeHtml / splitMarkdownFrontmatter
 *   - p2-bootstrap-ph-session：phSessionUi.phSearchQuery / phSessionUi._phSearchTimer / phSessionUi.phSessionSortMode /
 *     savedPhTabState（owner 仍是 app-core 的词法状态，经 classic 工厂适配）
 *
 * 仍 classic（调用时点显式 window 晚绑定，各域收敛时改 import）:
 *   - app-main：getCurrentAgentRecord；app-ui：renderCurrentMainView
 *   - vendor：window.marked
 *
 * 模块状态：话题分组缓存与搜索状态从 `window.ClawFW` 收回模块作用域
 * （`phTopicGroups` 私有、`_phSearch` 命名导出供 ph-search-locate 读写），
 * 全仓无其它消费方（grep 证据见批次报告）。
 *
 * 时序（R1/R2/R4）：首屏同步链零触达（实测探针）；顶层只注册动作与初始化
 * 两份模块状态，动作处理器在用户交互时执行。
 */

import { escapeHtml, splitMarkdownFrontmatter } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { formatWorkspaceDate } from './time-format-host.js';
import { getCtxMenuItems, dispatchCtxAction } from './ctx-menu-items.js';
import { renderPhSessionItemHtml } from './session-list-render.js';
import { phSessionUi } from './p2-bootstrap-ph-session.js';
import { closeAgentContextMenu, closeCompactMenu, closeProjectContextMenu } from './context-menu.js';
import { openPhTopicDetail, renderTopicConversationStatHtml } from './ph-topic-detail.js';
import { closeCtxMenu, showCtxMenu } from './ctx-menu-view.js';

const phTopicGroups = new Map();

/**
 * 卡片主体的点击是不是落在卡内自成一体的区域上：折叠块（details，含折叠
 * 标题与展开后的条目）、链接、按钮——这些都不是「点开卡片看详情」，标题与
 * 简介区域才是点开详情的热区。鼠标点击还要排除一次拖选文字后的松开；键盘
 * 激活（Enter / 空格）不看选区，页面上残留的选区不影响它。
 */
function _phTopicCardClickHitsInnerControl(card, event) {
  const target = event?.target;
  if (!target || typeof target.closest !== 'function') return true;
  const control = target.closest('details, a, button, input, textarea, select, [data-action]');
  if (control && control !== card) return true;
  if (event?.type !== 'click') return false;
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
  return Boolean(selection && String(selection));
}

function _phTopicKeyFromAttrs(agentId, projectId, directory) {
  return [agentId || '', projectId || '', directory || ''].join('|');
}

function _phTopicKey(panel) {
  return _phTopicKeyFromAttrs(panel?.dataset?.topicAgentId, panel?.dataset?.topicProjectId, panel?.dataset?.topicDirectory);
}

/** 状态按「agent|project|directory」身份键共享（跨面板元素）：面板元素随工作区
 *  innerHTML 重建会被整体替换，状态若挂在元素上则每次重建都清零、缓存失效。 */
function _phTopicStateByKey(key) {
  let state = phTopicGroups.get(key);
  if (!state) {
    state = { key, loading: false, loaded: false, error: false, groups: [] };
    phTopicGroups.set(key, state);
  }
  return state;
}

function _phTopicState(panel) {
  return _phTopicStateByKey(_phTopicKey(panel));
}

function _phTopicHtmlByKey(key) {
  const state = _phTopicStateByKey(key);
  const isZh = getCurrentLanguage() === 'zh';
  if (state.loading && !state.loaded) return '<div class="ph-topic-status">' + escapeHtml(isZh ? '正在加载 Topic…' : 'Loading topics…') + '</div>';
  if (state.error) return '<div class="ph-topic-status ph-topic-error">' + escapeHtml(isZh ? 'Topic 加载失败，请稍后重试' : 'Failed to load topics. Try again later.') + '</div>';
  // 未触发过加载（模板首渲染、懒加载尚未挂上）才是「切换后加载」；
  // 已加载且为空才是「暂无主题」——两者不能混用。
  if (!state.loaded) return '<div class="ph-topic-status">' + escapeHtml(isZh ? '切换到 Topics 后加载' : 'Switch to Topics to load') + '</div>';
  if (!state.groups.length) return '<div class="ph-topic-status">' + escapeHtml(isZh ? '暂无关联主题' : 'No related topics yet') + '</div>';
  const columns = [[], []];
  state.groups.forEach((group, index) => {
    // 保留服务端的新旧顺序，同时让相邻主题分居左右两列；每列内部
    // 独立纵向堆叠，避免 Grid 行高被另一列较高卡片撑开。
    columns[index % 2].push(group);
  });
  return '<div class="ph-topic-list">' + columns.map((groups) => '<div class="ph-topic-column">' + groups.map((group) => {
    // 卡片只呈现主题、简介与对话数；完整资料收进工作空间内的详情页。
    const title = group.title || (isZh ? '未命名主题' : 'Untitled topic');
    const summary = group.summary || '';
    const threads = Array.isArray(group.threads) ? group.threads : [];
    // 卡片可拖拽为对话的主题引用（draggable 属性 + topic-reference-picker
    // 的委托 dragstart 读 payload：topicId / 标题 / 面板归属 agentId）。
    // 整张卡片可打开详情；拖拽仍作为输入框主题引用源。
    const conversationCount = Number.isFinite(Number(group.memberCount))
      ? Number(group.memberCount)
      : threads.length;
    return '<article class="ph-topic-card" draggable="true" data-topic-id="' + escapeHtml(group.id) + '"'
      + ' tabindex="0" data-action="phSessions.openTopic" data-event="click keydown" data-key-activate>'
      + '<div class="ph-topic-card-head"><div class="ph-topic-card-title">' + escapeHtml(title) + '</div>'
      + renderTopicConversationStatHtml('ph-topic-card-count', conversationCount, isZh) + '</div>'
      + '<p class="ph-topic-summary' + (summary ? '' : ' ph-topic-summary-empty') + '">' + escapeHtml(summary || (isZh ? '暂无简介' : 'No summary yet')) + '</p>'
      + '<div class="ph-topic-card-footer"><span>' + escapeHtml(formatWorkspaceDate(group.updatedAt)) + '</span>'
      + '<span class="ph-topic-card-open">' + escapeHtml(isZh ? '查看主题详情' : 'View topic') + '</span></div>'
      + '</article>';
  }).join('') + '</div>').join('') + '</div>';
}

/** 把某身份键的状态渲染进「当前挂在 DOM 里」的面板。
 * 面板元素不能作为渲染目标被捕获跨 await 使用：切回工作空间时加载在途、
 * 会话数据到达触发工作区 innerHTML 重建，捕获的旧面板已被替换，数据写进
 * 脱离 DOM 的元素，新面板停在占位文案（真实缺陷：回放加载「未修复」）。
 *
 * 重绘会换掉面板里的全部卡片元素。焦点正落在本面板的某张卡片上时（从主题
 * 详情页返回，焦点刚回到来源卡片；随后首页的记忆回放又刷新了一次面板），
 * 按主题号把焦点接到新卡片上，不然焦点会掉到页面上。焦点不在卡片上时不动。
 */
function _phTopicRenderKey(key) {
  document.querySelectorAll('.ph-topic-panel').forEach((el) => {
    if (_phTopicKey(el) !== key) return;
    const active = document.activeElement;
    const focusedTopicId = active?.classList?.contains('ph-topic-card') && el.contains(active)
      ? String(active.dataset?.topicId || '')
      : '';
    el.innerHTML = _phTopicHtmlByKey(key);
    if (!focusedTopicId) return;
    const card = [...el.querySelectorAll('.ph-topic-card')].find((node) => node.dataset?.topicId === focusedTopicId);
    card?.focus?.({ preventScroll: true });
  });
}

/** 模板首渲染取面板初始内容（session-list-render.js）：未加载占位 / 在途加载中 /
 * 已加载直接呈现缓存卡片（工作区轮询重渲染不再闪占位）。 */
export const phTopicPanelInnerHtml = (agentId, projectId, directory) =>
  _phTopicHtmlByKey(_phTopicKeyFromAttrs(agentId, projectId, directory));

async function _loadPhTopicGroups(panel) {
  if (!panel) return;
  const state = _phTopicState(panel);
  if (state.loading) return;
  state.loading = true;
  // 只在面板内容会变时重绘。已加载的成功态在请求期间内容不变，此时的重绘
  // 是空操作，却会换掉面板里全部卡片元素——鼠标下方的卡片丢失 :hover 后
  // 重新淡入。整页重建后的记忆回放、切回页签都会走到这里。
  const wasError = state.error === true;
  state.error = false;
  if (!state.loaded || wasError) _phTopicRenderKey(state.key);
  try {
    const params = new URLSearchParams({ agentId: panel.dataset.topicAgentId || 'programming-helper' });
    if (panel.dataset.topicProjectId) params.set('projectId', panel.dataset.topicProjectId);
    else if (panel.dataset.topicDirectory) params.set('openDirectory', panel.dataset.topicDirectory);
    const response = await fetch('/protoclaw/topic_groups?' + params.toString());
    if (!response.ok) throw new Error('topic groups failed: ' + response.status);
    const payload = await response.json();
    const groups = Array.isArray(payload.groups) ? payload.groups : [];
    // 数据同理：呈现 HTML 没变就不写（重建后回放的重拉多半拿到相同数据）。
    const before = _phTopicHtmlByKey(state.key);
    state.groups = groups;
    state.loaded = true;
    state.loading = false;
    if (_phTopicHtmlByKey(state.key) !== before) _phTopicRenderKey(state.key);
  } catch {
    state.error = true;
  } finally {
    // 出错态要等 loading 复位后再呈现：未加载过时「加载中」优先于错误文案。
    state.loading = false;
    if (state.error) _phTopicRenderKey(state.key);
  }
}

export const ensurePhTopicGroups = (panel) => _loadPhTopicGroups(panel);

/** 将 tab group 呈现为指定 tab（active class + tab 专属副作用）。
 * 点击切换（switchPhSessionTab）与工作区重建后的记忆恢复（app-ui.js
 * savedPhTabState 回放）共用：topics 面板的懒加载在这两条路径下等价。 */
function _applyPhSessionTabDom(tabGroup, targetTab) {
  tabGroup.querySelectorAll('.ph-session-tab').forEach((t) => t.classList.toggle('active', t.dataset.phTab === targetTab));
  tabGroup.querySelectorAll('.ph-session-tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.phPanel === targetTab));
  if (targetTab === 'topics') {
    const panel = tabGroup.querySelector('.ph-topic-panel');
    if (panel) _loadPhTopicGroups(panel);
  }
}

export const applyPhSessionTabDom = _applyPhSessionTabDom;

export const switchPhSessionTab = (btn) => {
  const tabGroup = btn.closest('.ph-session-tabs');
  if (!tabGroup) return;
  const targetTab = btn.dataset.phTab;
  // Update active tab indicator (visible when search is cleared later)
  _applyPhSessionTabDom(tabGroup, targetTab);
  if (tabGroup.dataset.tabGroup) {
    phSessionUi.savedPhTabState[tabGroup.dataset.tabGroup] = targetTab;
  }
};

export const phToggleSessionSort = () => {
  phSessionUi.phSessionSortMode = phSessionUi.phSessionSortMode === 'createdAt' ? 'updatedAt' : 'createdAt';
  window.renderCurrentMainView();
};

// ── surface 远程视图覆盖（模块局部；ADR-0012 决策 1）────────────────
// 远程独有项目在 surface 选择器上的视图覆盖：纯视图状态，不写本地工作区目录
// （本地 ph_project/switch 会把工作区切到远程路径，属错误语义）。owner 收在
// 本模块（与搜索状态同址），三个消费方（ph-project-actions / ph-search-locate /
// session-list-render）直接 import，不再经 `window.ClawFW.phSurfaceViewProjectId`。
let _phSurfaceViewProjectId = null;

/** 当前远程视图覆盖的项目 id（无覆盖返回 null）。 */
export const getPhSurfaceViewProjectId = () => _phSurfaceViewProjectId;

/** 设置 / 清除远程视图覆盖（projectId 为空即清除）。 */
export const setPhSurfaceViewProjectId = (projectId) => {
  _phSurfaceViewProjectId = String(projectId || '').trim() || null;
};

// ── 搜索状态（模块局部；app-core 全局状态不增）──────────────────────
// 结果/范围/排序/分页/展开全部收敛在本模块的 `_phSearch`（命名导出，供
// ph-search-locate 共享 homeScrollTop）。异步结果按
// （查询, agentId+openDirectory 身份, 请求代次）三重隔离：响应只在该请求
// 仍是最新代次、且身份未变时落地，连续输入不覆盖新结果。
export const _phSearch = {
  epoch: 0,
  agentId: '',
  openDirectory: '',
  projectId: '',
  scope: 'all',          // 'all' | 'main' | 'archived'
  sort: 'relevance',     // 'relevance' | 'recency'
  results: [],
  total: 0,
  limit: 20,
  loading: false,
  error: false,
  expanded: new Set(),
  homeScrollTop: 0,     // 定位进入前的工作区列表滚动位置（返回时恢复）
};

function _phSearchIdentity() {
  const root = document.querySelector('.ph-session-tabs');
  return {
    identity: root?.dataset.searchAgentId || '',
    openDirectory: root?.dataset.searchDirectory || '',
    remoteOnly: root?.dataset.searchRemote === 'true',
    projectId: root?.dataset.searchProjectId || '',
    hostAgentId: root?.dataset.searchHostId || '',
  };
}

function _phSearchStateMatches(identity) {
  return _phSearch.agentId === identity.identity
    && _phSearch.openDirectory === identity.openDirectory
    && _phSearch.projectId === identity.projectId;
}

/** Split before escaping so a match can never cut an HTML entity in half. */
function _phHighlightText(text, query) {
  const raw = String(text || '');
  if (!query) return escapeHtml(raw);
  const lower = raw.toLowerCase();
  const needle = query.toLowerCase();
  let html = '';
  let from = 0;
  let at;
  while ((at = lower.indexOf(needle, from)) >= 0) {
    html += escapeHtml(raw.slice(from, at))
      + '<mark class="search-highlight">' + escapeHtml(raw.slice(at, at + query.length)) + '</mark>';
    from = at + query.length;
  }
  return html + escapeHtml(raw.slice(from));
}

function _phReadableExcerpt(source) {
  const inline = (tokens) => (tokens || []).map((token) => {
    if (token.type === 'br') return '\n';
    if (token.type === 'image') return token.text || '';
    return token.tokens ? inline(token.tokens) : (token.text || token.raw || '');
  }).join('');
  // 片段的开头若是 YAML frontmatter（消息里常整段贴 SKILL.md），元数据
  // 不该进检索摘要：只保留正文。判定复用同一套 frontmatter 规则。
  const frontmatter = splitMarkdownFrontmatter(source);
  const body = frontmatter ? frontmatter.body : source;
  return window.marked.lexer(String(body || '')).map((token) => {
    if (token.type === 'space') return '\n';
    if (token.type === 'list') return token.items.map((item) => inline(item.tokens)).join('\n');
    if (token.type === 'table') return [token.header, ...token.rows].map((row) => row.map((cell) => inline(cell.tokens)).join(' | ')).join('\n');
    return token.tokens ? inline(token.tokens) : (token.text || token.raw || '');
  }).join('\n').trim();
}

function _phRoleLabel(role) {
  const isZh = getCurrentLanguage() === 'zh';
  if (role === 'user') return isZh ? '你' : 'You';
  if (role === 'assistant') return isZh ? '助手' : 'Assistant';
  return '';
}

function _phMatchHtml(match, queryTrimmed, expanded) {
  const roleLabel = _phRoleLabel(match.role);
  const text = expanded && match.excerpt
    ? (match.excerptLeadingEllipsis ? '…' : '') + match.excerpt + (match.excerptTrailingEllipsis ? '…' : '')
    : (match.leadingEllipsis ? '…' : '') + match.snippet + (match.trailingEllipsis ? '…' : '');
  let contextHtml = '';
  if (match.context) {
    const ctxRole = _phRoleLabel(match.context.role);
    const ctxText = match.context.snippet + (match.context.truncated ? '…' : '');
    contextHtml = '<div class="ph-search-match-context">'
      + (ctxRole ? '<span class="ph-search-match-role">' + escapeHtml(ctxRole) + '</span>' : '')
      + '<span class="ph-search-match-text">' + _phHighlightText(_phReadableExcerpt(ctxText), queryTrimmed) + '</span>'
      + '</div>';
  }
  const hitHtml = '<div class="ph-search-match">'
    + (roleLabel ? '<span class="ph-search-match-role">' + escapeHtml(roleLabel) + '</span>' : '')
    + '<span class="ph-search-match-text">' + _phHighlightText(_phReadableExcerpt(text), queryTrimmed) + '</span>'
    + '</div>';
  return match.context?.relation === 'prev' ? contextHtml + hitHtml : hitHtml + contextHtml;
}

/** 搜索上下文片段区（替代普通条目的 preview + token bar）。 */
function _phSearchSnippetHtml(result, queryTrimmed) {
  const isZh = getCurrentLanguage() === 'zh';
  if (!result.matches || result.matches.length === 0) {
    return '<div class="ph-search-snippet ph-search-snippet-title-only">'
      + escapeHtml(isZh ? '标题匹配' : 'Title match') + '</div>';
  }
  const expanded = _phSearch.expanded.has(result.sessionId);
  let shown = result.matches.slice(0, 1);
  if (expanded) {
    const messages = new Map(result.matches.map((match) => [match.index, { ...match, context: null }]));
    const context = result.matches[0].context;
    if (context && Number.isInteger(context.index) && !messages.has(context.index)) {
      messages.set(context.index, { ...context, trailingEllipsis: context.truncated });
    }
    shown = [...messages.values()].sort((a, b) => a.index - b.index);
  }
  let html = shown.map((match) => '<div class="ph-search-passage">'
    + _phMatchHtml(match, queryTrimmed, expanded) + '</div>').join('');
  if (!expanded) {
    html += '<button class="ph-search-expand-btn" type="button" data-action="phSessions.searchToggleExpand" data-session-id="' + escapeHtml(result.sessionId) + '">'
      + escapeHtml(isZh ? '展开上下文' + (result.matchCount > 1 ? ' · ' + result.matchCount + ' 条匹配消息' : '') : 'Show context' + (result.matchCount > 1 ? ' · ' + result.matchCount + ' matching messages' : ''))
      + '</button>';
  } else {
    html += '<button class="ph-search-expand-btn" type="button" data-action="phSessions.searchToggleExpand" data-session-id="' + escapeHtml(result.sessionId) + '">'
      + escapeHtml(isZh ? '收起' : 'Collapse') + '</button>';
  }
  if (expanded && result.matchCount > result.matches.length) {
    html += '<div class="ph-search-status">' + escapeHtml(isZh ? '已展示前 ' + result.matches.length + ' 条匹配消息，可进入对话继续查看' : 'Showing the first ' + result.matches.length + ' matching messages; open the conversation for more') + '</div>';
  }
  return '<div class="ph-search-snippet' + (expanded ? ' expanded' : '') + '">' + html + '</div>';
}

function _phScopeLabel(scope) {
  const isZh = getCurrentLanguage() === 'zh';
  if (scope === 'main') return isZh ? '我的对话' : 'My Chats';
  if (scope === 'archived') return isZh ? '已归档' : 'Archived';
  return isZh ? '全部' : 'All';
}

function _phScopeTabsHtml() {
  const scopes = ['all', 'main', 'archived'];
  return '<div class="ph-search-tabs">' + scopes.map((scope) => {
    const active = _phSearch.scope === scope;
    return '<button class="ph-search-scope-tab' + (active ? ' active' : '') + '" type="button" data-scope="' + escapeHtml(scope) + '" data-action="phSessions.searchSetScope">' + escapeHtml(_phScopeLabel(scope)) + '</button>';
  }).join('') + '</div>';
}

function _phSortToggleHtml() {
  const isZh = getCurrentLanguage() === 'zh';
  const label = _phSearch.sort === 'relevance' ? (isZh ? '相关度' : 'Relevance') : (isZh ? '最近更新' : 'Recently updated');
  return '<button class="ph-search-sort-btn" type="button" data-action="phSessions.searchToggleSort" title="' + escapeHtml(isZh ? '切换排序方式' : 'Toggle sort order') + '">'
    + '<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M3 2v8M3 10L1.5 8.5M3 10l1.5-1.5M9 10V2M9 2L7.5 3.5M9 2l1.5 1.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    + escapeHtml(label) + '</button>';
}

function _phResultRowHtml(result, identity, agent) {
  const queryTrimmed = phSessionUi.phSearchQuery.trim();
  const sessionLike = {
    id: result.sessionId,
    title: result.title,
    updatedAt: result.updatedAt,
    archived: result.archived === true,
    todo: result.todo === true,
    sessionType: result.sessionType || 'main',
    messageCount: result.messageCount,
  };
  const variant = result.archived === true ? 'archived' : (result.sessionType || 'main');
  const primaryIndex = (result.matches && result.matches.length > 0) ? result.matches[0].index : null;
  return renderPhSessionItemHtml(agent, sessionLike, {
    type: variant,
    nsId: identity.identity,
    titleHtml: _phHighlightText(result.title || result.sessionId, queryTrimmed),
    bodyHtml: _phSearchSnippetHtml(result, queryTrimmed),
    openActionExtra: {
      ...(identity.remoteOnly ? { agentId: identity.identity } : {}),
      // 归档事实随动作下发：搜索结果可召回当前列表尚未加载的归档会话，
      // 消费端据此直接走只读浏览，不依赖会话是否已在内存列表中。
      ...(result.archived === true ? { archived: true } : {}),
      ...(Number.isInteger(primaryIndex) ? { messageIndex: primaryIndex } : {}),
    },
    extraClasses: 'ph-search-result-item',
    dragFromMeta: true,
    disableDrag: identity.remoteOnly,
  });
}

export const _buildPhSearchPanelHtml = (viewIdentity) => {
  const isZh = getCurrentLanguage() === 'zh';
  if (!phSessionUi.phSearchQuery.trim()) return '';

  const identity = viewIdentity || _phSearchIdentity();

  if (!identity.identity) {
    return '<div class="ph-search-status">' + escapeHtml(isZh ? '远程连接不可用，无法搜索该项目' : 'Remote connection unavailable; cannot search this project') + '</div>';
  }
  if ((_phSearch.loading && _phSearch.results.length === 0) || !_phSearchStateMatches(identity)) {
    return '<div class="ph-search-status">' + escapeHtml(isZh ? '搜索中...' : 'Searching...') + '</div>';
  }
  if (_phSearch.error) {
    return [
      '<div class="ph-search-status ph-search-error">',
      escapeHtml(isZh ? '搜索失败' : 'Search failed'),
      '<button class="workspace-action secondary ph-search-retry-btn" type="button" data-action="phSessions.searchRetry">' + escapeHtml(isZh ? '重试' : 'Retry') + '</button>',
      '</div>',
    ].join('');
  }

  const agent = window.getCurrentAgentRecord();
  const shown = _phSearch.results.length;
  const headerHtml = [
    '<div class="ph-search-toolbar">',
    _phScopeTabsHtml(),
    _phSortToggleHtml(),
    '</div>',
    '<div class="ph-search-status">' + escapeHtml(
      (isZh ? '共 ' + _phSearch.total + ' 个结果' : _phSearch.total + ' results')
      + (shown < _phSearch.total ? (isZh ? ' · 已显示 ' + shown : ' · showing ' + shown) : '')
      + (isZh ? ' · 范围：当前项目' + (_phSearch.scope === 'all' ? '（含归档）' : '') : ' · scope: current project' + (_phSearch.scope === 'all' ? ' (incl. archived)' : ''))
    ) + '</div>',
  ].join('');

  if (shown === 0) {
    const scopeHint = _phSearch.scope !== 'all'
      ? (isZh ? '；试试切换到「全部」范围' : '; try the All scope')
      : '';
    return headerHtml + '<div class="ph-search-status">' + escapeHtml((isZh ? '未找到匹配的对话' : 'No matching conversations found') + scopeHint) + '</div>';
  }

  let html = headerHtml;
  html += '<div class="feature-project-session-list">';
  html += _phSearch.results.map((r) => _phResultRowHtml(r, identity, agent)).join('');
  if (shown < _phSearch.total) {
    html += '<div class="ph-load-more-wrap"><button class="workspace-action secondary ph-load-more-btn" type="button" data-action="phSessions.searchLoadMore"' + (_phSearch.loading ? ' disabled' : '') + '>'
      + escapeHtml(_phSearch.loading ? (isZh ? '加载中...' : 'Loading...') : (isZh ? '加载更多（已显示 ' + shown + ' / ' + _phSearch.total + '）' : 'Load more (' + shown + ' / ' + _phSearch.total + ')'))
      + '</button></div>';
  }
  html += '</div>';
  return html;
};

function _updatePhSearchPanelDom() {
  const panel = document.querySelector('.ph-search-panel');
  if (panel) panel.innerHTML = _buildPhSearchPanelHtml();
}

function _phSearchRequestIsCurrent(token) {
  const current = _phSearchIdentity();
  return token.epoch === _phSearch.epoch
    && phSessionUi.phSearchQuery.trim() === token.query
    && current.identity === token.agentId
    && current.openDirectory === token.openDirectory
    && current.projectId === token.projectId
    && _phSearch.scope === token.scope && _phSearch.sort === token.sort;
}

async function _phSearchFetch({ replace }) {
  const identity = _phSearchIdentity();
  const queryTrimmed = phSessionUi.phSearchQuery.trim();

  if (!queryTrimmed) return;
  if (!identity.identity) {
    _phSearch.error = true;
    _updatePhSearchPanelDom();
    return;
  }

  _phSearch.epoch += 1;
  // 归属身份（045）：项目目标携带 prj_ projectId（服务端与 openDirectory
  // 互斥），目录目标携带 openDirectory；身份比较两者都参与（快速切换
  // A/B/D 时旧响应不落地）。
  const token = {
    epoch: _phSearch.epoch,
    agentId: identity.identity,
    openDirectory: identity.openDirectory,
    projectId: identity.projectId,
    query: queryTrimmed,
    scope: _phSearch.scope,
    sort: _phSearch.sort,
  };
  _phSearch.agentId = identity.identity;
  _phSearch.openDirectory = identity.openDirectory;
  _phSearch.projectId = identity.projectId;
  _phSearch.loading = true;
  _phSearch.error = false;
  if (replace) _phSearch.results = [];
  _updatePhSearchPanelDom();

  const offset = replace ? 0 : _phSearch.results.length;
  try {
    const params = new URLSearchParams({
      agentId: token.agentId,
      q: token.query,
      scope: token.scope,
      sort: token.sort,
      offset: String(offset),
      limit: String(_phSearch.limit),
    });
    if (token.projectId) params.set('projectId', token.projectId);
    else if (token.openDirectory) params.set('openDirectory', token.openDirectory);
    const resp = await fetch('/protoclaw/search_sessions?' + params.toString());
    if (!resp.ok) throw new Error('search failed: ' + resp.status);
    const data = await resp.json();
    // 三重隔离守卫：代次 + 身份 + 查询词（连续输入不覆盖新结果）。
    if (!_phSearchRequestIsCurrent(token)) return;
    const incoming = (Array.isArray(data.results) ? data.results : []).map((result) => {
      if (!identity.remoteOnly) return result;
      const namespaced = window.RemoteConnections.namespaceMutationResult(identity.identity, { session: { id: result.sessionId } });
      return { ...result, sessionId: namespaced.session.id };
    });
    _phSearch.results = replace ? incoming : _phSearch.results.concat(incoming);
    _phSearch.total = Number.isFinite(Number(data.total)) ? Number(data.total) : _phSearch.results.length;
    _phSearch.loading = false;
    _updatePhSearchPanelDom();
  } catch (err) {
    if (!_phSearchRequestIsCurrent(token)) return;
    _phSearch.loading = false;
    _phSearch.error = true;
    _updatePhSearchPanelDom();
  }
}

export const phOnSearchInput = (value) => {
  const changed = phSessionUi.phSearchQuery !== (value || '');
  phSessionUi.phSearchQuery = value || '';
  _phSearch.epoch += 1;
  if (changed) _phSearch.expanded.clear();
  if (phSessionUi._phSearchTimer) {
    clearTimeout(phSessionUi._phSearchTimer);
    phSessionUi._phSearchTimer = null;
  }
  const trimmed = phSessionUi.phSearchQuery.trim();

  // Update clear button visibility
  const clearBtn = document.querySelector('.ph-search-clear-btn');
  if (clearBtn) clearBtn.style.display = trimmed ? 'flex' : 'none';

  if (!trimmed) {
    // Clear search via DOM toggle — no full re-render
    _phSearchResetResults();
    const tabsContainer = document.querySelector('.ph-session-tabs');
    if (tabsContainer) tabsContainer.classList.remove('searching');
    // 面板与投影同步（工单 004）：删空输入与清除按钮（phClearSearch）是两条
    // 等价的清空路径，都必须清掉面板里的旧结果——否则渲染入口的容器一致性
    // 守卫会把「隐藏的旧结果 vs 空投影」判成不一致，回退整页重建并抢走焦点。
    // 空查询时 _buildPhSearchPanelHtml() 返回空串，可见行为不变（面板本就被
    // searching 类的移除隐藏）。
    _updatePhSearchPanelDom();
    return;
  }

  // Switch to searching mode via CSS class — no full re-render
  const tabsContainer = document.querySelector('.ph-session-tabs');
  if (tabsContainer) tabsContainer.classList.add('searching');
  _phSearch.loading = true;
  _phSearch.error = false;
  _phSearch.results = [];
  _updatePhSearchPanelDom();

  // Debounce the API call
  phSessionUi._phSearchTimer = setTimeout(() => {
    phSessionUi._phSearchTimer = null;
    _phSearchFetch({ replace: true });
  }, 300);
};

export const phSetSearchScopeByValue = (scope) => {
  const next = scope === 'main' || scope === 'archived' ? scope : 'all';
  if (_phSearch.scope === next) return;
  _phSearch.scope = next;
  if (phSessionUi.phSearchQuery.trim()) {
    _phSearchFetch({ replace: true });
  } else {
    _updatePhSearchPanelDom();
  }
};

/** 范围 tab 的 btn 适配器（模板 data-action 专用；ByValue 版保留 window 供测试直调）。 */
function phSetSearchScope(btn) {
  if (btn?.dataset?.scope) phSetSearchScopeByValue(btn.dataset.scope);
}

export const phToggleSearchSort = () => {
  _phSearch.sort = _phSearch.sort === 'relevance' ? 'recency' : 'relevance';
  if (phSessionUi.phSearchQuery.trim()) {
    _phSearchFetch({ replace: true });
  } else {
    _updatePhSearchPanelDom();
  }
};

export const phSearchLoadMore = () => {
  if (_phSearch.loading) return;
  if (phSessionUi.phSearchQuery.trim()) _phSearchFetch({ replace: false });
};

export const phSearchRetry = () => {
  if (phSessionUi.phSearchQuery.trim()) _phSearchFetch({ replace: true });
};

export const phSearchToggleExpand = (sessionId) => {
  if (_phSearch.expanded.has(sessionId)) {
    _phSearch.expanded.delete(sessionId);
  } else {
    _phSearch.expanded.add(sessionId);
  }
  _updatePhSearchPanelDom();
};

function _phSearchResetResults() {
  _phSearch.epoch += 1;
  _phSearch.results = [];
  _phSearch.total = 0;
  _phSearch.loading = false;
  _phSearch.error = false;
  _phSearch.expanded.clear();
}

/** 项目/宿主切换入口（ph-project-actions 调用）：搜索状态整体作废。 */
export const phSearchResetState = () => {
  _phSearchResetResults();
  _phSearch.agentId = '';
  _phSearch.openDirectory = '';
  _phSearch.projectId = '';
  _phSearch.scope = 'all';
  _phSearch.sort = 'relevance';
  if (phSessionUi._phSearchTimer) { clearTimeout(phSessionUi._phSearchTimer); phSessionUi._phSearchTimer = null; }
  const panel = document.querySelector('.ph-search-panel');
  if (panel) panel.innerHTML = '';
};

export const phClearSearch = () => {
  phSessionUi.phSearchQuery = '';
  _phSearchResetResults();
  if (phSessionUi._phSearchTimer) { clearTimeout(phSessionUi._phSearchTimer); phSessionUi._phSearchTimer = null; }
  const input = document.querySelector('.ph-search-input');
  if (input) input.value = '';
  const clearBtn = document.querySelector('.ph-search-clear-btn');
  if (clearBtn) clearBtn.style.display = 'none';
  const tabsContainer = document.querySelector('.ph-session-tabs');
  if (tabsContainer) tabsContainer.classList.remove('searching');
  const panel = document.querySelector('.ph-search-panel');
  if (panel) panel.innerHTML = '';
};

/**
 * Open the unified ctx-menu for a session list item (triggered by ⋯ button).
 * Equivalent to right-clicking the session item — both use getCtxMenuItems('session', ...).
 */
export const phShowSessionCtxMenu = (event, button, agentId, sessionId, variant) => {
  if (event) { event.stopPropagation(); }
  const items = getCtxMenuItems('session', agentId, variant, sessionId);
  if (items.length === 0) return;
  const rect = button.getBoundingClientRect();
  closeCtxMenu();
  closeAgentContextMenu();
  closeCompactMenu();
  closeProjectContextMenu();
  showCtxMenu(rect.right, rect.bottom, items, { role: 'session', ns: agentId, id: sessionId, variant, sessionId });
};

/**
 * 对话卡标题行的归档盒（data-action="sessions.toggleArchive"）：与右键菜单的
 * 「归档 / 取消归档」走同一个分发函数，不另写一套归档逻辑。方向与菜单项同口径：
 * 有线程时按线程状态走线程端点（归档 / 取消归档），无线程时交给会话归档入口
 * （它自己按会话状态定方向）。
 */
export const phToggleSessionArchive = (agentId, sessionId, variant) => {
  if (!agentId || !sessionId) return;
  const thread = (typeof window.getThreadForSession === 'function')
    ? window.getThreadForSession(agentId, sessionId) : null;
  const action = thread
    ? (thread.lifeState === 'archived' ? 'thread-unarchive' : 'thread-archive')
    : 'archive-session';
  dispatchCtxAction(action, { role: 'session', ns: agentId, id: sessionId, sessionId, variant: variant || 'main' });
};

// ── 话题看板动作（data-action="phSessions.openTopic"）──────────
// 卡片主体 → 主题详情页（替换整个工作空间首页的二级页）。数据取本模块按身份键缓存的主题簇（与卡片同一份），
// 范围取面板声明（决定关系图里哪些成员算范围内）。
window.ClawFW.actions.registerMany({
  'phSessions.openTopic': (card, event) => {
    if (_phTopicCardClickHitsInnerControl(card, event)) return;
    const panel = typeof card.closest === 'function' ? card.closest('.ph-topic-panel') : null;
    const scope = {
      agentId: panel?.dataset?.topicAgentId || 'programming-helper',
      projectId: panel?.dataset?.topicProjectId || '',
      openDirectory: panel?.dataset?.topicDirectory || '',
    };
    const state = _phTopicStateByKey(_phTopicKeyFromAttrs(scope.agentId, scope.projectId, scope.openDirectory));
    const topicId = String(card.dataset?.topicId || '');
    const group = state.groups.find((entry) => entry && entry.id === topicId);
    if (group) openPhTopicDetail(group, scope);
  },
});

// ── 搜索面板动作（data-action="phSessions.*"）───────────────
// 搜索结果片段按钮的内联事件收编。handler 直接调用本模块导出（同批消费方
// 已改 import；仍被本批之外模块引用的入口由文件末尾兼容桥兜住）。
window.ClawFW.actions.registerMany({
  'phSessions.searchToggleExpand': (el) => phSearchToggleExpand(el.dataset.sessionId),
  'phSessions.searchSetScope': (el) => phSetSearchScope(el),
  'phSessions.searchToggleSort': () => phToggleSearchSort(),
  'phSessions.searchRetry': () => phSearchRetry(),
  'phSessions.searchLoadMore': () => phSearchLoadMore(),
});

// —— 桥接期兼容面（kernel-state 访问器桥，domain: ph-session-list）——
// 保留原因：本批之外的 classic / 已 ESM 模块在调用时点取用这些 UI 入口。
// 逐键消费面：
//   applyPhSessionTabDom   ← classic app-ui（savedPhTabState 回放）
//   （phTopicPanelInnerHtml / switchPhSessionTab / phToggleSessionSort /
//    _buildPhSearchPanelHtml / phOnSearchInput / phClearSearch / phShowSessionCtxMenu
//    已由 session-list-render 直接 import，对应 defineKey 已注销）
// 无桥（唯一消费在本批内或仅动作注册块自用）：ensurePhTopicGroups /
//   phSearchResetState（ph-project-actions 已 import）/ phSearchRetry /
//   phSearchLoadMore / phSearchToggleExpand / phToggleSearchSort /
//   phSetSearchScopeByValue / phSearchLocate* 系列的搜索面板入口。
// 注销条件：上述 ESM 消费方改 import、classic app-ui 迁移后删除对应 defineKey。
const bridgeApi = {
  applyPhSessionTabDom,
};
window.KernelState.defineKey('ph-session-list', 'applyPhSessionTabDom', applyPhSessionTabDom);
window.KernelState.claim('ph-session-list', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
