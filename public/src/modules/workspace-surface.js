import { closeConversationVisit, selectEditableConversation } from './conversation-visit.js';

// Synchronous navigation into a workspace or its waiting-conversation surface.
export function createWorkspaceSurface(host) {
  function selectWorkspaceSurface(agentId, options = {}) {
    host.bumpNavigationGuard();
    host.closeReadOnlySession();
    if (agentId && !host.hasDetail(agentId)) {
      host.loadDetail(agentId).then(() => {
        host.render();
        host.refreshPanels(host.findAgent(agentId));
      });
    }
    const target = host.findAgent(agentId);
    const agent = target || host.currentAgent();
    const key = host.preferenceKey(agent);
    const tabs = host.tabs(agent);
    const preferred = key ? host.surfacePreference(key) : null;
    let tab = host.defaultMode(agent);
    if (tab === 'chat') {
      tab = preferred && tabs.some(item => item.id === preferred) ? preferred
        : tabs.find(item => item.id !== 'chat')?.id || host.ui(agent)?.entry || 'home';
    }
    const previousAgent = host.focusedAgentId();
    const runtime = host.runtimeId();
    const context = host.contextKey(runtime);
    host.saveScroll();
    if (runtime && !host.readOnlyMode()) host.saveCache(runtime, context);
    closeConversationVisit();
    host.bindWorkspace(agentId, tab, previousAgent, runtime);
    host.setFollowLatest(true);
    // 渲染缓存交由内容去重裁决：表面 HTML 是 agent + scope + 数据的纯投影，
    // 同目标重入 HTML 相同（0 次重建），跨目标/从对话切回 HTML 不同（1 次必
    // 要重建）。其余 runtime backed 会话态照常重置。
    host.resetRuntimeState({ keepWorkspaceRenderCache: true });
    if (options.conversation) {
      host.clearPending();
      const visit = selectEditableConversation({ agentId, ...options.conversation, loadBaseline: true });
      if (visit) {
        host.setTab('chat');
        host.bindConversation(agentId, options.conversation.sessionId);
      }
    } else if (options.awaitSession) {
      host.beginPending(agentId, options.awaitSession, 'committing');
      host.setTab('chat');
      host.beginLoading();
    } else host.clearPending();
    host.renderAgents();
    host.render();
    if (!options.skipFeaturePanel) host.renderPanel();
    host.refreshPanels(target);
  }
  return { selectWorkspaceSurface };
}
