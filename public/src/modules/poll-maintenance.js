// Low-frequency reconciliation. Runtime views are token-guarded; the workspace
// surface retains its existing no-runtime refresh and soft group update rules.
import { collectOpenSessionIds } from './runtime-open-sessions.js';
import { readConversationVisit } from './conversation-visit.js';

export function createPollMaintenance(host) {
  const revisions = new Map();
  // 已打开会话集合签名（focused workspace 宿主）：打开/关闭对话只改 runtime
  // 快照、不推进会话索引 revision，refreshWorkspace 的 sinceRevision/JSON 短路
  // 会让首页列表的绿灯残留旧状态——签名变化时绕过短路强制重绘一次。
  let lastOpenSessionsSig = '';
  // 事件驱动的立即刷新按 agent 串行：同一工作空间的刷新在飞时到达的事件只
  // 记一笔，等这一轮结束后补跑一次（多次事件合并成一次补跑，不排队）。
  const workspaceRefreshInFlight = new Set(); // agentId
  const workspaceRefreshQueued = new Set();   // agentId
  async function fetchWorkspaceSessionsForPoll(agentId, agentRecord = null) {
    const params = new URLSearchParams({ agentId });
    const agents = host.agents();
    const record = agentRecord || (Array.isArray(agents) ? agents.find(item => item?.id === agentId) : null);
    if (record && host.isPh(record)) {
      let ownership = null;
      const target = host.browsingTarget(record);
      if (target?.type === 'project') ownership = { projectId: target.id };
      else if (target?.openDirectory) ownership = { projectDir: target.openDirectory };
      if (!ownership) {
        const directory = String(host.workspaceState(record)?.openDirectory || '').trim();
        if (directory) ownership = { projectDir: directory };
      }
      if (ownership?.projectId) params.set('projectId', ownership.projectId);
      else if (ownership?.projectDir) params.set('projectDir', ownership.projectDir);
      const count = Array.isArray(record?.workspace_sessions?.sessions) ? record.workspace_sessions.sessions.length : 0;
      params.set('offset', '0');
      params.set('limit', String(Math.max(count, 60)));
    }
    // Conditional tokens describe a particular owner and loaded range, not the host alone.
    const scope = params.toString();
    const known = revisions.get(agentId);
    if (known?.scope === scope) {
      params.set('sinceRevision', String(known.revision));
      if (known.threadListVersion) params.set('sinceThreadListVersion', known.threadListVersion);
    }
    const response = await host.fetch('/protoclaw/prebuilt_sessions?' + params.toString());
    if (!response.ok) return null;
    const data = await response.json();
    if (!data || data.unchanged === true) return null;
    const revision = Number(data.revision);
    if (Number.isFinite(revision)) revisions.set(agentId, { scope, revision, threadListVersion: data.threadListVersion });
    return data;
  }

  /**
   * 会话列表轮询间隔：SSE 连接健康 **且** 服务端声明支持 session-index 推送
   * 时才降到 30s 兜底，否则维持 3s。
   *
   * 兼容约束（滚动升级）：前端文件在页面下次加载就生效，服务端要等重启。
   * 这段窗口里前端收不到 session-index 帧——若已按 30s 降频，列表变化会晚
   * 最多 30s 才出现。所以降频必须以服务端能力声明为准，不能只看连接健康。
   *
   * 宿主未提供该谓词即按「不支持」处理（保守方向 = 维持 3s），与断连时
   * sseActive 为假的语义一致，不是兜底分支。
   */
  function sessionIndexPushSupported() {
    return typeof host.sessionIndexPushSupported === 'function' && host.sessionIndexPushSupported() === true;
  }

  function sessionListPollInterval() {
    return sessionIndexPushSupported() ? 30_000 : 3000;
  }

  /** 聚焦工作空间记录的挑选：只有聚焦且已加载详情的 workspace 宿主才可刷新。 */
  function focusedWorkspaceRecord() {
    const record = host.agents().find(agent => agent.id === host.focused() && host.isWorkspace(agent));
    if (!record || !host.detailLoaded(record.id)) return null;
    return record;
  }

  /** 拉一次聚焦工作空间会话快照并合并渲染；返回 false 表示视图 token 已过期。 */
  async function pullFocusedWorkspace(record, token = null) {
    try {
      const fresh = await fetchWorkspaceSessionsForPoll(record.id, record);
      if (!fresh) return true;
      if (token && !host.isCurrent(token)) return false;
      const previous = record.workspace_sessions;
      // Only the legacy raw-record path retains its old optimistic archive rule.
      if (!Object.hasOwn(fresh, 'threadListVersion') && previous && Array.isArray(previous.sessions) && Array.isArray(fresh.sessions)) {
        const byId = new Map(previous.sessions.map(session => [session.id, session]));
        fresh.sessions = fresh.sessions.map(session => {
          const old = byId.get(session.id);
          return old && old.archived === true && session.archived !== true
            ? { ...session, archived: true, todo: false } : session;
        });
      }
      if (token) {
        // Runtime path compares before filling model values, matching the prior
        // rendering decision. Workspace-only path compares the merged snapshot.
        if (JSON.stringify(previous || {}) === JSON.stringify(fresh)) return true;
        const length = previous?.contextLength;
        const ratio = previous?.compressRatio;
        if (Number.isFinite(length) && length > 0 && !(Number.isFinite(fresh.contextLength) && fresh.contextLength > 0)) fresh.contextLength = length;
        if (Number.isFinite(ratio) && ratio > 0 && ratio <= 100 && !(Number.isFinite(fresh.compressRatio) && fresh.compressRatio > 0)) fresh.compressRatio = ratio;
        record.workspace_sessions = host.merge(previous, fresh, record.id);
      } else {
        const merged = host.merge(previous, fresh, record.id);
        if (JSON.stringify(previous || {}) === JSON.stringify(merged)) return true;
        record.workspace_sessions = merged;
      }
      // 权威会话事实落地即对账当前展示的独立会话（归档 / 取消归档），
      // 与左栏、首页列表同一事实点，不把对话区留在已改变状态的旧内容上。
      // 由浏览器装配层注入（本模块可在 Node 里脱离浏览器状态 owner 求值）。
      host.reconcileDisplayedConversation?.(record);
      host.renderWorkspace(record);
    } catch { /* Preserve the previous best-effort workspace refresh semantics. */ }
    return true;
  }

  async function refreshWorkspace(token = null) {
    if (host.now() - host.lastWorkspaceRefresh() <= sessionListPollInterval()) return true;
    const record = focusedWorkspaceRecord();
    if (!record) return true;
    host.setWorkspaceRefresh(host.now());
    return pullFocusedWorkspace(record, token);
  }

  /**
   * 推送触发的立即刷新（绕过节流）。调用方是 SSE 订阅：session-index 帧
   * （会话索引提交）与 thread.* 帧（线程清单变化，不经过索引提交）。
   *
   * - agentId 不是当前聚焦的工作空间：直接返回（每个标签页只刷新自己聚焦
   *   的工作空间，不为别的 agent 取数）。
   * - 同一 agent 的刷新串行：刷新在飞时到达的事件只置一个待跑标记，结束后
   *   补跑一次。合并成一次而不是排队：帧是「再拉一次」的信号，重复的信号
   *   没有增量价值。
   */
  async function refreshWorkspaceNow(agentId) {
    const id = String(agentId || '').trim();
    // 不是当前聚焦的工作空间：不为别人的列表取数（帧量虽小，取数不免费）。
    if (!id || id !== host.focused()) return;
    // 在飞：只记一笔待补跑，由在飞那一轮结束后的补跑循环消费。
    if (workspaceRefreshInFlight.has(id)) {
      workspaceRefreshQueued.add(id);
      return;
    }
    workspaceRefreshInFlight.add(id);
    try {
      for (;;) {
        // 聚焦目标在刷新期间被换走：剩余信号作废，不做无主刷新。
        const record = focusedWorkspaceRecord();
        if (!record || record.id !== id) return;
        host.setWorkspaceRefresh(host.now());
        await pullFocusedWorkspace(record, null);
        // 一轮结束才消费待跑标记：期间累积的多个事件合并成一次补跑。
        // 循环体到此处无 await，事件处理器不可能在此刻插入。
        if (!workspaceRefreshQueued.delete(id)) return;
      }
    } finally {
      workspaceRefreshInFlight.delete(id);
    }
  }

  async function refreshUnfocusedPoll() {
    if (!readConversationVisit()) {
      host.apply({ connected: true });
      host.notify(null);
    }
    const sse = host.sseActive();
    const interval = sse ? 30_000 : 3000;
    const reconcile = host.now() - host.lastAgentRefresh() > interval;
    if (reconcile) {
      host.setAgentRefresh(host.now());
      await host.loadAgents();
    }
    await host.refreshCalls(host.agents(), { includeSseLocals: sse && reconcile });
    const openRecord = (Array.isArray(host.agents()) ? host.agents() : []).find((agent) => agent?.id === host.focused());
    const openSig = openRecord && host.isWorkspace(openRecord)
      ? Array.from(collectOpenSessionIds(host.agents(), openRecord.id)).sort().join(',')
      : '';
    if (openSig !== lastOpenSessionsSig) {
      lastOpenSessionsSig = openSig;
      if (openRecord) host.renderWorkspace(openRecord);
    }
    await refreshWorkspace();
  }

  async function _runPollTailLowFrequency(token) {
    const runtimeId = token.runtimeId;
    const interval = host.sseActive() ? 30000 : 3000;
    if (host.now() - host.lastAgentRefresh() > interval) {
      host.setAgentRefresh(host.now());
      await host.loadAgents();
      if (!host.isCurrent(token)) return false;
      host.updateComposer();
    }
    if (!await refreshWorkspace(token)) return false;
    const panel = host.panel();
    if (panel) {
      if (panel === 'logs') await host.loadLogs();
      else if (!['resources', 'viewer', 'settings', 'plan', 'session-controls', 'bg'].includes(panel)) {
        const response = await host.fetch(`/api/agents/${runtimeId}/hooks`);
        const inspector = host.normalizeHooks(await response.json());
        const changed = host.hookSignature(inspector) !== host.currentHookSignature();
        if (!host.patch(token, changed ? { hookInspector: inspector } : {}, () => {
          if (changed) host.renderPanel();
        })) return false;
      }
    }
    return host.commit(token, () => {
      host.saveCache(runtimeId);
      host.trackRecap();
    });
  }
  return {
    fetchWorkspaceSessionsForPoll, refreshWorkspaceNow, refreshUnfocusedPoll, _runPollTailLowFrequency,
  };
}
