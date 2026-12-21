/**
 * 首页桌面小组件数据面的 HTTP 契约替身（供走真实 index.html 的浏览器回归共用）。
 *
 * 为什么抽出来：首页（home 工作空间）的桌面在**启动链预载**时就装载小组件提供方
 * 并各取一轮数据（sidebar-render 的 `preloadHome` → `ClawHost.widgets.preload()`），
 * 因此任何加载真实 index.html 的脚本都会请求这些接口——包括并不测首页的脚本。
 * 请求失败时首页卡片画失败态、console 打 error、未 mock 路径进 unhandled 清单，
 * 三处都会让无关断言变红。逐个脚本各抄一份的结果是它们随产品演进而各自过期
 * （历史上就是三个接口一起漏掉），所以形状集中在这里维护。
 *
 * 替身只换网络对端：形状对齐真实路由（`server/usage-ledger.js` 的
 * `queryUsageSummary`、`server/routes/agent-lifecycle.js` 的 health / app_info、
 * `server/routes/im-workspace-bundle.js` 的 `buildIMWorkspaceBundle`、
 * `server/routes/session.js` 的 prebuilt_sessions 分页信封），页面里的 fetch 仍是
 * 生产实现（各小组件模块 public/src/widgets/*.js）。
 *
 * 用法：在 mock server 的分支表里最先调用，命中即返回 true。
 *
 * ```js
 * const home = createHomeDesktopResponses({ sessions: [{ id: 's1', ... }] });
 * if (home({ pathname, method: req.method, url, sendJson, res })) return;
 * ```
 */

/** 用量聚合的零值（对齐 `usage-ledger.js` 的 `emptyTotals()`）。 */
const EMPTY_USAGE_TOTALS = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  reasoningTokens: 0,
  audioTokens: 0,
  requests: 0,
  cacheHitRequests: 0,
  events: 0,
};

/**
 * @param {object} [options]
 * @param {string} [options.agentId] 「最近对话」组件固定请求的 agentId（widgets/programming-helper.js 里是常量）。
 * @param {Array<object>} [options.sessions] 会话切片：字段形状对齐
 *   `buildLightPrebuiltSessionRecord`（id / title / updatedAt / openDirectory 等）。
 * @param {number} [options.revision] 会话索引 revision（条件刷新游标）。
 * @param {string} [options.threadListVersion] 线程清单版本（同上）。
 * @param {string} [options.activeSessionId] 信封里的当前会话。
 * @returns {(request: {pathname: string, method: string, url: URL, sendJson: Function}) => boolean}
 */
export function createHomeDesktopResponses(options = {}) {
  const {
    agentId = 'programming-helper',
    sessions = [],
    revision = 1,
    threadListVersion = 'threads.1',
    activeSessionId = sessions[0]?.id ?? null,
  } = options;

  return ({ pathname, method, url, sendJson }) => {
    if (pathname === '/protoclaw/usage/summary') {
      sendJson({
        from: url.searchParams.get('from') || '',
        to: url.searchParams.get('to') || '',
        groupBy: url.searchParams.get('groupBy') || 'model',
        search: '',
        totals: { ...EMPTY_USAGE_TOTALS },
        groups: [],
        daily: [],
        events: [],
        recentEvents: [],
        eventCount: 0,
      });
      return true;
    }

    // 系统状态组件（widgets/claw.js）：健康检查与应用信息。
    if (pathname === '/protoclaw/health') {
      sendJson({
        ok: true,
        state: 'ready',
        pid: 4242,
        appPort: 14200,
        viewerPort: 2026,
        uptimeSeconds: 3720,
        memoryMb: { rss: 412, heapUsed: 180 },
      });
      return true;
    }

    if (pathname === '/protoclaw/app_info') {
      sendJson({
        ok: true,
        name: 'AgentDevClaw',
        version: '0.0.0-test',
        framework: { name: '@agentdevjs/core', version: '0.0.0-test' },
        capabilities: { write: true, sessionOps: true, workspaceCreate: true },
      });
      return true;
    }

    // 线程组件（widgets/coder.js）与提醒组件（widgets/memo.js）。线程清单在多数脚本里
    // 有自己的分支（带测试数据），这里只接管 coder 的只读请求，不抢别的 agentId。
    if (pathname === '/protoclaw/threads' && method === 'GET' && url.searchParams.get('agentId') === 'coder') {
      sendJson({ ok: true, threads: [], contentHash: 'empty' });
      return true;
    }

    if (pathname === '/protoclaw/memo-app/reminders') {
      sendJson({ ok: true, reminders: [] });
      return true;
    }

    // 最近项目组件（widgets/creative-workshop.js）：跨项目读账的只读路由；封面图走
    // cover_file（没有封面时组件不会请求），空列表下不会触发。
    if (pathname === '/protoclaw/creative_workshop/recent_projects') {
      sendJson({ ok: true, projects: [] });
      return true;
    }

    // 作品封面墙组件（widgets/creative-workshop.js，默认不上桌）：跨项目读产出账。
    if (pathname === '/protoclaw/creative_workshop/recent_works') {
      sendJson({ ok: true, works: [] });
      return true;
    }

    if (pathname === '/protoclaw/im_workspace_bundle') {
      sendJson({
        workspaceConfig: { lines: [], channels: {}, operatorThreadId: '' },
        qqConfig: {},
        weixinConfig: { configured: false },
        feishuConfig: { configured: false },
        wecomConfig: { configured: false },
        rokidConfig: { configured: false },
        binding: null,
        sessions: [],
        operatorThread: null,
      });
      return true;
    }

    // 首页「最近活跃项目」卡片与聚焦工作空间的会话列表轮询共用这一个路由。
    // 信封字段对齐分页路径：revision + activeSessionId + 分页元信息 + sessions。
    if (pathname === '/protoclaw/prebuilt_sessions' && method === 'GET') {
      sendJson({
        agentId: url.searchParams.get('agentId') || agentId,
        revision,
        activeSessionId,
        threadListVersion,
        sessionTotal: sessions.length,
        sessionOffset: 0,
        sessionHasMore: false,
        sessions,
      });
      return true;
    }

    return false;
  };
}
