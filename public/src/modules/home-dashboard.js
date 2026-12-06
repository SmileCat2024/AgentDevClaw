/**
 * home-dashboard.js — 首页 Dashboard 渲染模块
 *
 * 当 agent 为 home 时，取代原来的 hero + launcher-grid blocks，
 * 展示全局概览 Dashboard：模型用量、IM 渠道、最近会话。
 *
 * 数据来源：
 *   - allAgents (全局)：agent 运行状态
 *   - GET /protoclaw/usage/summary：今日 token 用量
 *   - GET /protoclaw/im_workspace_bundle：IM 线路绑定
 *   - GET /protoclaw/prebuilt_sessions?agentId=programming-helper&limit=8&ownership=all
 *     ：编程小助手最近会话（按更新时间倒序的 8 条，带版本游标做条件刷新）
 *
 * 依赖（全局变量，声明于 app-core.js / app-main.js）：
 *   - escapeHtml, allAgents, renderCurrentMainView
 *
 * 导出: renderHomeDashboard（窗口函数）；`hdLoadData(force, { render: false })`
 * 是启动链路的新首页预载入口（只取数据、不设置重绘标记）。
 */

// ══════════════════════════════════════════════════════════════
//  数据缓存
// ══════════════════════════════════════════════════════════════

let hdState = {
  usageSummary: null,
  imBundle: null,
  phSessions: null,       // programming-helper 会话（最近 8 条）
  // 条件刷新游标：只对下面这个固定请求范围成立
  // （agentId=programming-helper&limit=8&ownership=all）。请求范围一旦改变，
  // 旧游标描述的就是另一份数据，必须一并作废——这里范围是常量，因此游标不
  // 单独存范围键，改范围时连带清空 phSessionsCursor 即可。
  phSessionsCursor: null, // { revision, threadListVersion }
  loadPromise: null,      // 在飞加载（并发调用合流到同一份）
  loading: false,
  loadedAt: 0,
  // 首页正在显示且在等数据：每次加载请求结算后据此决定是否重绘
  // （用户在别的视图上时数据照常更新，只是不打扰）。
  renderPending: false,
};

let HD_TTL = 15000;

function hdIsStale() {
  return !hdState.loadedAt || (Date.now() - hdState.loadedAt > HD_TTL);
}

/**
 * 加载首页数据。
 *
 * `options.render === false` 是启动链路的预载形态：只取数据，不设置重绘标记
 * （首页此刻可能根本没显示）。默认形态（`render` 为真）在结算后重绘首页。
 * 重绘的实际执行还看 `hdState.renderPending`——「首页正在显示且在等数据」的
 * 标记，由 `renderHomeDashboard` 设置、重绘执行后清除，因此预载期间首页开始
 * 渲染时，预载数据到达后照样会重绘一次。
 */
function hdLoadData(force, options) {
  let wantsRedraw = !(options && options.render === false);
  if (hdState.loadPromise && !force) return hdState.loadPromise;
  if (!force && !hdIsStale()) return Promise.resolve();

  if (wantsRedraw) hdState.renderPending = true;
  hdState.loading = true;

  let today = new Date();
  let todayStr = today.getFullYear() + '-' +
    String(today.getMonth() + 1).padStart(2, '0') + '-' +
    String(today.getDate()).padStart(2, '0');
  let usageParams = 'from=' + todayStr + '&to=' + todayStr + '&groupBy=model';

  // 会话请求只取首页卡片要显示的 8 条，并带上次的版本游标：范围不变时
  // 服务端回 `{ unchanged: true, sessions: [] }`，此时 sessions 为空数组
  // 只表示「没有变化」，不能当作「没有会话」。
  let sessionParams = new URLSearchParams({
    agentId: 'programming-helper', limit: '8', ownership: 'all',
  });
  let cursor = hdState.phSessionsCursor;
  if (cursor) {
    sessionParams.set('sinceRevision', String(cursor.revision));
    if (cursor.threadListVersion) {
      sessionParams.set('sinceThreadListVersion', cursor.threadListVersion);
    }
  }

  // 三个请求各自结算：成功的更新自己那张卡片的数据并安排重绘；失败的只保留
  // 该项旧值，不影响其它卡片。
  let requests = [
    {
      url: '/protoclaw/usage/summary?' + usageParams,
      apply: function (data) { hdState.usageSummary = data; },
    },
    {
      url: '/protoclaw/im_workspace_bundle',
      apply: function (data) { hdState.imBundle = data; },
    },
    {
      url: '/protoclaw/prebuilt_sessions?' + sessionParams.toString(),
      apply: function (data) {
        if (!data) return;
        if (data.unchanged === true) {
          // 只推进游标，数据保持上一次的结果。
          if (cursor) {
            let revision = Number(data.revision);
            if (Number.isFinite(revision)) cursor.revision = revision;
            if (data.threadListVersion !== undefined) cursor.threadListVersion = data.threadListVersion;
          }
          return;
        }
        hdState.phSessions = data;
        let revision = Number(data.revision);
        if (Number.isFinite(revision)) {
          hdState.phSessionsCursor = {
            revision: revision,
            threadListVersion: data.threadListVersion,
          };
        }
      },
    },
  ];

  // 同一批请求先后结算时合并为一次重绘：宏任务（setTimeout 0）去抖。
  // 选宏任务而非按帧——首页重绘不依赖布局读值，宏任务把同一轮里先后到达的
  // 响应合成一次重绘，实现也比按帧调度简单。是否真的重绘只看
  // hdState.renderPending（首页正在显示且在等数据）；预载（render: false）不设
  // 它，纯预载结算时这个定时器空转一次、不重绘。
  let redrawTimer = null;
  let scheduleRedraw = function () {
    if (redrawTimer !== null) return;
    redrawTimer = setTimeout(function () {
      redrawTimer = null;
      if (!hdState.renderPending) return;
      // 还有请求没结算（本批或后续一批）：首页仍在等数据，标记复原，等下一
      // 个响应到达时再重绘（同一轮到达的仍被上面的宏任务合并成一次）。
      hdState.renderPending = hdState.loading;
      if (typeof renderCurrentMainView === 'function') renderCurrentMainView();
    }, 0);
  };

  let settle = requests.map(function (request) {
    return fetch(request.url).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }).then(function (data) {
      request.apply(data);
      scheduleRedraw();
    }).catch(function (err) {
      console.error('[HomeDashboard] request failed:', request.url, err);
    });
  });

  // 全部请求结算（含失败）后结束加载状态、更新 loadedAt；force 触发的重叠加载
  // 只认最后一代，先结算的旧一代不覆盖新一代的在飞状态。
  let batch = Promise.all(settle).then(function () {
    if (hdState.loadPromise !== batch) return;
    hdState.loading = false;
    hdState.loadedAt = Date.now();
    hdState.loadPromise = null;
  });

  hdState.loadPromise = batch;
  return batch;
}

// ══════════════════════════════════════════════════════════════
//  数据提取辅助
// ══════════════════════════════════════════════════════════════

function hdGetAgent(agentId) {
  return (allAgents || []).find(function (a) { return a.id === agentId && a.source === 'prebuilt'; }) || null;
}

function hdGetUsageTotals() {
  let s = hdState.usageSummary;
  if (!s || !s.totals) return { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 };
  let t = s.totals;
  return {
    totalTokens: t.totalTokens || 0,
    inputTokens: t.inputTokens || 0,
    outputTokens: t.outputTokens || 0,
    cacheReadTokens: t.cacheReadTokens || 0,
    requests: t.requests || 0,
  };
}

function hdGetUsageGroups() {
  let s = hdState.usageSummary;
  if (!s || !Array.isArray(s.groups)) return [];
  return s.groups.slice().sort(function (a, b) {
    return (b.totals && b.totals.totalTokens || 0) - (a.totals && a.totals.totalTokens || 0);
  });
}

function hdFormatTokens(value) {
  let n = Number.isFinite(value) ? value : 0;
  if (n >= 1000000000) return (n / 1000000000).toFixed(2) + 'B';
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

function hdGetPHSessions() {
  if (hdState.phSessions && Array.isArray(hdState.phSessions.sessions)) {
    return hdState.phSessions.sessions;
  }
  let agent = hdGetAgent('programming-helper');
  if (agent && agent.workspace_sessions && Array.isArray(agent.workspace_sessions.sessions)) {
    return agent.workspace_sessions.sessions;
  }
  return [];
}

/**
 * 门户当前渠道（ADR-0042 决策 1）：接线员线路里第一条选了 carrier 的渠道。
 * 与 server 的 operatorCarrierOf 同构——首页不再读已退役的 selectedChannel
 * （该字段归一后恒不存在，读它只会恒显示默认值）。
 */
function hdGetIMChannelLabel() {
  let labels = { qq: 'QQ', weixin: '微信', feishu: '飞书', wecom: '企业微信', rokid: 'Rokid 眼镜' };
  if (!hdState.imBundle) return '';
  let wc = hdState.imBundle.workspaceConfig || {};
  let operatorThreadId = String(wc.operatorThreadId || '').trim();
  if (!operatorThreadId) return '';
  let operatorLine = (Array.isArray(wc.lines) ? wc.lines : []).find(function (line) {
    return String(line?.boundTarget?.threadId || '') === operatorThreadId
      && typeof line?.carrier === 'string' && line.carrier.trim();
  });
  if (!operatorLine) return '';
  let carrier = operatorLine.carrier.trim();
  return labels[carrier] || carrier;
}

function hdGetIMLines() {
  if (!hdState.imBundle) return [];
  let wc = hdState.imBundle.workspaceConfig || {};
  return Array.isArray(wc.lines) ? wc.lines : [];
}

/**
 * 线程标题解析：优先用线程 store（本模块先于 thread-store.js 加载，因此只在
 * 渲染时按函数存在性取用，不在模块顶部捕获），取不到时退回 threadId——
 * 首页卡片只需要「绑到哪」，不因线程清单未就绪而显示空白。
 */
function hdFindThreadLabel(agentId, threadId) {
  if (!threadId) return '';
  if (typeof window.getThreadById === 'function') {
    let thread = window.getThreadById(threadId);
    if (thread && (thread.title || thread.headSessionTitle)) {
      return thread.title || thread.headSessionTitle;
    }
  }
  return String(threadId);
}

function hdTimeAgo(updatedAt) {
  if (!updatedAt) return '';
  let ts = typeof updatedAt === 'number' ? updatedAt : Date.parse(updatedAt);
  if (!ts || isNaN(ts)) return '';
  let diff = Date.now() - ts;
  if (diff < 0) return '';
  let min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + 'm';
  let hr = Math.floor(min / 60);
  if (hr < 24) return hr + 'h';
  let day = Math.floor(hr / 24);
  return day + 'd';
}

// ══════════════════════════════════════════════════════════════
//  导航辅助
// ══════════════════════════════════════════════════════════════

function hdNavigate(agentId) {
  if (typeof window.handlePrebuiltAgentClick === 'function') {
    return window.handlePrebuiltAgentClick(agentId);
  } else if (typeof selectWorkspaceSurface === 'function') {
    selectWorkspaceSurface(agentId);
  }
  return Promise.resolve();
}

function hdOpenSession(sessionId) {
  if (typeof window.navigateToWorkspaceSession === 'function') {
    window.navigateToWorkspaceSession('programming-helper', sessionId).catch(function (err) {
      console.error('[HomeDashboard] open session error:', err);
    });
  } else if (typeof window.handlePrebuiltAgentClick === 'function') {
    hdNavigate('programming-helper').then(function () {
      if (typeof window.runWorkspaceAction === 'function') {
        window.runWorkspaceAction(JSON.stringify({ type: 'open_session', sessionId: sessionId }));
      }
    }).catch(function (err) {
      console.error('[HomeDashboard] open session error:', err);
    });
  }
}

function hdOpenSettings() {
  if (typeof openSettings === 'function') {
    openSettings();
  }
}

function hdOpenUsageInfo() {
  if (typeof window.openUsageInfo === 'function') {
    window.openUsageInfo();
  } else if (typeof openSettings === 'function') {
    openSettings();
  }
}

window.hdNavigate = hdNavigate;
window.hdOpenSession = hdOpenSession;
window.hdOpenSettings = hdOpenSettings;
window.hdOpenUsageInfo = hdOpenUsageInfo;

// ══════════════════════════════════════════════════════════════
//  子渲染函数
// ══════════════════════════════════════════════════════════════

function renderUsageCard() {
  let totals = hdGetUsageTotals();
  let groups = hdGetUsageGroups();
  let cacheRate = totals.totalTokens > 0
    ? Math.round((totals.cacheReadTokens / totals.totalTokens) * 100) + '%'
    : '—';

  let maxTokens = groups.length > 0 ? (groups[0].totals && groups[0].totals.totalTokens || 1) : 1;
  let barsHtml = groups.slice(0, 3).map(function (g) {
    let tokens = (g.totals && g.totals.totalTokens) || 0;
    let label = g.label || g.modelName || g.key || '未知';
    let percent = Math.max(4, Math.round((tokens / maxTokens) * 100));
    return '<div class="hd-bar-row">' +
      '<div class="hd-bar-label">' + escapeHtml(label) + '</div>' +
      '<div class="hd-bar-value">' + hdFormatTokens(tokens) + '</div>' +
      '<div class="hd-bar-track"><div class="hd-bar-fill" style="width:' + percent + '%"></div></div>' +
    '</div>';
  }).join('');

  return '' +
    '<article class="hd-card hd-usage-card">' +
      '<div class="hd-card-header">' +
        '<div>' +
          '<div class="hd-label">全局</div>' +
          '<h2 class="hd-card-title">今日模型用量</h2>' +
        '</div>' +
        '<button class="small-btn" type="button" onclick="hdOpenUsageInfo()">查看详情</button>' +
      '</div>' +
      '<div class="hd-usage-top">' +
        '<div class="hd-usage-value">' + hdFormatTokens(totals.totalTokens) + '</div>' +
        '<div class="hd-usage-stats">' +
          '<span><strong>' + totals.requests + '</strong> 请求</span>' +
          '<span><strong>' + escapeHtml(cacheRate) + '</strong> 缓存命中</span>' +
        '</div>' +
      '</div>' +
      (barsHtml ? '<div class="hd-bars">' + barsHtml + '</div>' : '<div class="hd-subtle hd-usage-empty">暂无今日用量</div>') +
    '</article>';
}

function renderIMCard() {
  let agent = hdGetAgent('qqbot');
  let isActive = !!(agent && agent.connected);
  let channelLabel = hdGetIMChannelLabel();
  let lines = hdGetIMLines();
  let agentLabels = { 'programming-helper': '编程小助手', 'qqbot': 'IM 渠道' };
  let bigStatus = isActive ? (channelLabel ? channelLabel + ' 门户运行中' : '门户运行中') : '门户未启动';

  let linesHtml = lines.map(function (line) {
    let bound = line.boundTarget;
    let value;
    if (bound && bound.agentId) {
      // 线路绑定的是线程（ADR-0042），不是会话；标题取自可绑线程清单，
      // 清单尚未拉到的时候退回 threadId，避免整行显示成空白。
      let label = hdFindThreadLabel(bound.agentId, bound.threadId);
      value = '绑定 ' + escapeHtml(label || agentLabels[bound.agentId] || bound.agentId);
    } else {
      value = '<span class="dim">空闲</span>';
    }
    return '<div class="hd-table-row">' +
      '<div class="th">' + escapeHtml(line.label || line.id) + '</div>' +
      '<div class="td">' + value + '</div>' +
    '</div>';
  }).join('');

  let channelsHtml = '';
  if (!linesHtml && hdState.imBundle) {
    let wc = hdState.imBundle.workspaceConfig || {};
    let ch = wc.channels || {};
    let parts = [];
    if (ch.qq && ch.qq.label) parts.push('QQ');
    if (hdState.imBundle.weixinConfig && hdState.imBundle.weixinConfig.configured) parts.push('微信');
    if (hdState.imBundle.feishuConfig && hdState.imBundle.feishuConfig.configured) parts.push('飞书');
    if (hdState.imBundle.rokidConfig && hdState.imBundle.rokidConfig.configured) parts.push('Rokid 眼镜');
    channelsHtml = '<div class="hd-subtle">' + (parts.length ? '已配置渠道：' + escapeHtml(parts.join(' · ')) : '暂无渠道配置') + '</div>';
  }

  return '' +
    '<article class="hd-card hd-im-card">' +
      '<div class="hd-card-header">' +
        '<div>' +
          '<div class="hd-label">通信线路</div>' +
          '<h2 class="hd-card-title">IM 渠道</h2>' +
        '</div>' +
        '<button class="small-btn" type="button" onclick="hdNavigate(\'qqbot\')">进入 IM</button>' +
      '</div>' +
      '<div class="hd-big-status' + (isActive ? '' : ' dim') + '">' + escapeHtml(bigStatus) + '</div>' +
      '<div class="hd-subtle">' + (channelLabel ? '主渠道：' + escapeHtml(channelLabel) : '点击进入 IM 工作空间进行配置') + '</div>' +
      (linesHtml ? '<div class="hd-table">' + linesHtml + '</div>' : channelsHtml) +
    '</article>';
}

/**
 * 渲染编程小助手最近会话 — 两栏网格布局。
 */
function renderSessionsSection() {
  let sessions = hdGetPHSessions();

  let sorted = sessions.slice().sort(function (a, b) {
    let ta = typeof a.updatedAt === 'number' ? a.updatedAt : Date.parse(a.updatedAt || '');
    let tb = typeof b.updatedAt === 'number' ? b.updatedAt : Date.parse(b.updatedAt || '');
    return (tb || 0) - (ta || 0);
  }).slice(0, 8);

  let itemsHtml = sorted.map(function (s) {
    let title = s.title || s.id || '未命名会话';
    let time = hdTimeAgo(s.updatedAt);
    let cwd = s.cwd || s.openDirectory || '';
    return '<div class="hd-session" onclick="hdOpenSession(\'' + escapeHtml(s.id) + '\')">' +
      '<div class="hd-session-top">' +
        '<strong>' + escapeHtml(title) + '</strong>' +
        '<span class="hd-session-time">' + escapeHtml(time) + '</span>' +
      '</div>' +
      (cwd ? '<div class="hd-session-sub">' + escapeHtml(cwd) + '</div>' : '') +
    '</div>';
  }).join('');

  if (!itemsHtml) {
    itemsHtml = '<div class="hd-subtle" style="padding:16px 0">暂无会话，进入编程小助手开始新对话。</div>';
  }

  return '' +
    '<section class="hd-card hd-sessions">' +
      '<div class="hd-card-header">' +
        '<div>' +
          '<div class="hd-label">编程小助手</div>' +
          '<h2 class="hd-card-title">最近活跃项目</h2>' +
        '</div>' +
        '<button class="small-btn primary" type="button" onclick="hdNavigate(\'programming-helper\')">进入工作空间</button>' +
      '</div>' +
      '<div class="hd-session-grid">' + itemsHtml + '</div>' +
    '</section>';
}

// ══════════════════════════════════════════════════════════════
//  主渲染入口
// ══════════════════════════════════════════════════════════════

function renderHomeDashboard() {
  // 首页正在显示：缓存过期就设重绘标记并发起加载（在飞加载会合流，含启动链路
  // 的预载）。标记保证那次加载结算后把新数据画出来——所以在飞加载期间首页被
  // 再次渲染时，无需重新发请求也能拿到结算后的重绘。
  if (hdIsStale()) {
    hdState.renderPending = true;
    hdLoadData(false);
  }

  return '' +
    '<main class="hd-page">' +
      '<section class="hd-hero">' +
        '<div class="hd-hero-content">' +
          '<div class="hd-eyebrow">HOMEPAGE</div>' +
          '<h1>欢迎使用 AgentDevClaw</h1>' +
          '<p>查看模型用量、IM 线路和编程小助手近期活跃的项目。</p>' +
        '</div>' +
        '<div class="hd-hero-actions">' +
          '<button class="primary" type="button" onclick="hdOpenSettings()">模型配置</button>' +
        '</div>' +
      '</section>' +

      '<section class="hd-grid">' +
        '<div class="hd-col-left">' +
          renderUsageCard() +
          renderIMCard() +
        '</div>' +
      '</section>' +

      renderSessionsSection() +
    '</main>';
}
