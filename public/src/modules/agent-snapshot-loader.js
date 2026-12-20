import { readConversationVisit } from './conversation-visit.js';
import { markWorkbenchStartup } from './startup-report.js';

// One authoritative connected snapshot plus Viewer liveness. Empty or rejected
// reads must not erase previously confirmed workspace identities.
export function createAgentSnapshotLoader(host) {
  const { state } = host;
  // 首页预载每个 loader 实例只触发一次（首次 loadAgents）。它不在 Promise.all
  // 里，也不 await：预载只是提前把首页请求发出去，与侧栏快照无关。
  let homePreloadStarted = false;
  // 项目列表与侧栏快照无关：它失败只记警告，不能让一个并行分支把整次快照拖
  // 进 catch。宿主实现 ensurePhProjectEntitiesLoaded 自带错误收敛（失败保留旧
  // 清单、loaded 不置位、下次重试），这里兜的是适配器层面的同步异常。
  const loadProjectsSafely = () => {
    try {
      return Promise.resolve(host.loadProjects()).catch((error) => host.warn(error));
    } catch (error) {
      host.warn(error);
      return undefined;
    }
  };

  async function loadAgents() {
    if (state.inFlight) return state.inFlight;
    const started = host.now();
    const token = host.captureToken();
    const task = (async () => {
      try {
        if (!homePreloadStarted) {
          homePreloadStarted = true;
          try {
            void Promise.resolve(host.preloadHome?.()).catch((error) => host.warn(error));
          } catch (error) {
            // 同步抛错的预载同样不能影响 loadAgents。
            host.warn(error);
          }
        }
        const ownership = host.ownership((Array.isArray(state.agents) ? state.agents : [])
          .find((agent) => agent.id === 'programming-helper') || null);
        // 项目列表并入第一批并行请求：原先「先等已连接列表、确认有编程小助手
        // 才请求项目」的串行等待是首屏的主要空转之一。并行后无法再按已连接
        // 列表做条件，因此无条件发出——项目清单本就与 agent 存活无关，多拉一
        // 次空清单的代价远小于一个完整往返。ensurePhProjectEntitiesLoaded 自身
        // 收敛错误（失败保留旧清单，loaded 不置位，下次重试），不会让本函数失败。
        const [connected, response] = await Promise.all([
          host.connected(ownership), host.viewer(), host.loadLayout(), loadProjectsSafely(),
        ]);
        const data = response.ok ? await response.json().catch(() => ({ agents: [] })) : { agents: [] };
        if (token && !host.isTokenCurrent(token)) {
          host.schedule(() => loadAgents().catch((error) => host.warn(error)), 25);
          return { stale: true };
        }
        if (connected.__sidebarDiagnostic) {
          host.warn('[sidebar] retaining snapshot after failed authoritative read', connected.__sidebarDiagnostic);
          return { unavailable: true };
        }
        markWorkbenchStartup('snapshotReadyMs');
        // 权威快照刚落定：记下刷新时刻，轮询的 agent 节流据此跳过首屏后
        // 紧接着的一次重复拉取（get_connected_agents + /api/agents）。
        host.markAgentRefresh?.();
        const runtimes = data.agents || [];
        const runtimeById = new Map(runtimes.map((agent) => [agent.id, agent]));
        const previousById = new Map(state.agents.map((agent) => [agent.id, agent]));
        if (connected.length === 0) {
          const previous = Array.isArray(state.agents) ? state.agents : [];
          const diagnose = (phase) => {
            host.diagnostic({ kind: 'system', operation: 'sidebar_snapshot',
              phase: `empty-connected-${phase}`, errorCode: 'empty-connected-snapshot', result: 'degraded',
              agentCount: previous.length, runtimeCount: runtimes.length });
            host.warn(`[sidebar] empty connected snapshot (${phase}): prev=${previous.length} viewerRuntime=${runtimes.length}`);
          };
          if (runtimes.length === 0) {
            diagnose('both-sources-empty');
          } else if (previous.some((agent) => agent?.source === 'prebuilt')) {
            state.agents = previous.map((agent) => {
              const runtimeId = host.runtimeId(agent);
              const runtime = runtimeById.get(runtimeId || agent.id);
              const connected = runtime?.connected ?? agent.connected ?? false;
              return { ...agent, status: connected ? 'running' : 'stopped',
                message_count: runtime?.messageCount ?? agent.message_count ?? 0, connected };
            });
            diagnose('preserved-identity');
          } else {
            state.agents = runtimes.map((agent) => ({
              id: agent.id, name: agent.name, description: agent.description || '',
              status: agent.connected ? 'running' : 'stopped', source: 'external',
              parent_id: agent.parentAgentId || null,
              connection_info: agent.connectionInfo || 'viewer://127.0.0.1:2026',
              pid: agent.pid || null, runtime_session_id: agent.id, message_count: agent.messageCount ?? 0,
              created_at: agent.createdAt || null, connected: agent.connected ?? false,
            }));
            diagnose('external-fallback-no-history');
          }
        } else {
          host.reconcileStops(connected);
          state.agents = connected.map((agent) => {
            const runtimeId = host.runtimeId(agent);
            const runtime = runtimeById.get(runtimeId || agent.id);
            const connected = runtime?.connected ?? agent.connected ?? false;
            const previous = previousById.get(agent.id);
            const detailLoaded = host.detailIds.has(agent.id);
            let detail = {};
            if (previous && detailLoaded) {
              detail = { workspace_data: previous.workspace_data,
                workspace_state: previous.workspace_state,
                workspace_sessions: host.mergeSessions(previous.workspace_sessions, agent.workspace_sessions, agent.id) };
            } else if (previous?.workspace_sessions?.sessions?.length > 0
              && !(agent.workspace_sessions?.sessions?.length > 0)) {
              detail = { workspace_sessions: previous.workspace_sessions };
            }
            if (!detailLoaded && agent.workspace_sessions?.sessions?.length > 0 && previous?.workspace_sessions) {
              const current = agent.workspace_sessions;
              const prior = previous.workspace_sessions;
              const needLength = !(Number.isFinite(current.contextLength) && current.contextLength > 0)
                && Number.isFinite(prior.contextLength) && prior.contextLength > 0;
              const needRatio = !(Number.isFinite(current.compressRatio) && current.compressRatio > 0 && current.compressRatio <= 100)
                && Number.isFinite(prior.compressRatio) && prior.compressRatio > 0 && prior.compressRatio <= 100;
              if (needLength || needRatio) detail.workspace_sessions = { ...current,
                ...(needLength ? { contextLength: prior.contextLength } : {}),
                ...(needRatio ? { compressRatio: prior.compressRatio } : {}) };
            }
            return { ...agent, status: connected ? 'running' : (agent.status || 'stopped'),
              message_count: runtime?.messageCount ?? agent.message_count ?? 0, connected, ...detail };
          });
        }
        host.pruneCallStates(state.agents);
        if (!state.suppressRender) {
          host.renderList();
          if (!['resources', 'viewer', 'settings'].includes(state.activePanel)) host.renderPanel();
        }
        await host.refreshCalls(state.agents);
        if (readConversationVisit()) return;
        if (state.focused && !host.isRemote(state.focused)
          && !state.agents.some((agent) => agent.id === state.focused || host.agentRuntimeId(agent) === state.focused)) {
          const fallback = host.fallback();
          if (fallback) {
            const focused = state.focused;
            await host.loadDetail(fallback);
            if (!readConversationVisit() && state.focused === focused) {
              host.selectSurface(fallback, { skipFeaturePanel: true });
            }
            return;
          }
        }
        if (!state.focused) {
          // A reload re-opens the conversation this page had open, through the
          // same navigation entry as an explicit open. A default landing
          // applies only when there is none.
          if (await host.restoreConversation()) return;
          const home = state.agents.find((agent) => agent.id === 'home' && agent.source === 'prebuilt');
          if (home) {
            host.preferHome(home);
            await host.loadDetail(home.id);
            if (!readConversationVisit() && !state.focused) {
              host.selectSurface(home.id, { skipFeaturePanel: true });
            }
            return;
          }
          if (!state.focused) {
            const restore = host.resolveFocus(state.agents);
            if (restore) {
              if (restore.agentId && restore.source === 'prebuilt') {
                void host.clickPrebuilt(restore.id);
              } else if (restore.source !== 'prebuilt' && host.conversationKey?.(restore)) {
                // A runtime entry that owns an editable conversation opens through the
                // same navigation entry as clicking it (the visit is created there);
                // loading its data directly would show a conversation no visit owns.
                await host.switchRuntime(host.agentRuntimeId(restore));
              } else {
                state.focused = host.logicalId(restore) || null;
                await host.loadData(host.agentRuntimeId(restore));
              }
            }
          }
        }
      } catch (error) {
        host.error('Failed to load agents:', error);
      }
    })();
    state.inFlight = task;
    try {
      return await task;
    } finally {
      if (state.inFlight === task) {
        state.inFlight = null;
        host.log(`[PERF-CLIENT] loadAgents complete (${(host.now() - started).toFixed(0)}ms)`);
      }
    }
  }
  return { loadAgents };
}
