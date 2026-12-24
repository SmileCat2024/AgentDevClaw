import { readConversationVisit, selectEditableConversation } from './conversation-visit.js';

// Navigation owns the synchronous view binding; network completion may only
// finish the switch whose epoch is still current.
export function createRuntimeSwitch(host) {
  const state = host.state;

  function flushPendingSwitch(serial, resolve) {
    if (!state.pendingSwitchTarget || state.pendingSwitchTarget.serial !== serial) {
      resolve({ switched: false, reason: 'superseded' });
      return;
    }
    const { runtimeId, navEpoch, options } = state.pendingSwitchTarget;
    state.pendingSwitchTarget = null;
    if (navEpoch !== state.navigationEpoch) {
      resolve({ switched: false, reason: 'nav-guard-stale' });
      return;
    }
    host.switchAgent(runtimeId, options).then(
      resolve,
      error => resolve({ switched: false, reason: error?.message }),
    );
  }

  function requestSwitch(runtimeId, source, options) {
    const serial = ++state.pendingSwitchSerial;
    state.pendingSwitchTarget = { runtimeId, serial, source, options, navEpoch: state.navigationEpoch };
    return new Promise(resolve => host.setTimeout(() => flushPendingSwitch(serial, resolve), 0));
  }

  async function switchAgent(newAgentId, options = {}) {
    const hadPendingNavigation = host.hasPendingNavigation();
    host.bumpNavigationGuard();
    state.pendingSwitchTarget = null;
    ++state.switchEpoch;
    const navigationEpoch = state.navigationEpoch;
    host.closeContextMenu();
    const target = host.findAgent(newAgentId);
    const requestedRuntime = !!(target && host.isWorkspaceHost(target) && newAgentId
      && newAgentId !== target.id && host.runtimeId(target) === newAgentId);
    const runtimeId = requestedRuntime ? newAgentId : (target ? host.agentRuntimeId(target)
      : (host.isRemote(newAgentId) ? (host.remote()?.resolveRuntimeRef?.(newAgentId) || newAgentId) : newAgentId));

    // The conversation being left commits its reading position before anything
    // changes page identity, so even the go-home branch below keeps it.
    host.commitReadingPosition();
    // Leaving a historical record precedes even the already-at-home early return.
    host.closeReadOnlySession();
    if (host.isWorkspaceSurface(target) && !requestedRuntime) {
      const awaitingSame = options.awaitSessionId && target?.id === state.focusedAgentId
        && !state.runtimeId && host.hasPendingNavigation(target);
      if (!awaitingSame && (target?.id !== state.focusedAgentId || state.runtimeId || options.awaitSessionId
        || readConversationVisit())) {
        host.selectWorkspace(target.id, options.awaitSessionId ? { awaitSession: options.awaitSessionId } : undefined);
      }
      return { switched: true };
    }
    if (!runtimeId) return { switched: false, reason: 'missing-runtime' };
    if (target?.id === state.focusedAgentId && runtimeId === state.runtimeId) return { switched: true };
    const isCurrent = () => navigationEpoch === state.navigationEpoch
      && host.normalize(state.runtimeId) === host.normalize(runtimeId);
    host.storeDraft();
    host.saveWorkspaceScroll();
    if (state.runtimeId && !state.readOnlyMode) host.saveCache(state.runtimeId);

    try {
      state.focusedAgentId = target ? (host.logicalId(target) || runtimeId)
        : (host.isRemote(newAgentId) ? (host.remote()?.getEntryHostNamespaceId?.(runtimeId) || newAgentId) : runtimeId);
      if (state.runtimeId && host.normalize(state.runtimeId) !== host.normalize(runtimeId)) {
        host.clearFinished(state.runtimeId);
      }
      state.runtimeId = runtimeId;
      // Derive before binding: an unknown session must stay absent, not freeze
      // a host's unrelated active session into the selected runtime.
      const sessionId = host.deriveSession(runtimeId);
      const hostId = String(target?.parent_id || target?.id || state.focusedAgentId || runtimeId).trim();
      host.bindSession(runtimeId, sessionId);
      state.readOnlyMode = target ? target.input_accepted === false
        : (host.isRemote(newAgentId) || host.isRemote(runtimeId))
          && host.remote()?.isRemoteWriteEnabled?.(newAgentId) !== true;
      if (host.browseOnly()) state.readOnlyMode = true;
      const currentVisit = readConversationVisit();
      const threadId = options.threadId ?? host.threadForSession?.(hostId, sessionId)?.threadId;
      // The create/open receipt may have already opened this exact target. A
      // runtime arriving for it is not a second visit (even to the same key).
      const continuesVisit = options.continueVisit && !state.readOnlyMode && currentVisit?.agentId === hostId
        && (threadId ? currentVisit.threadId === threadId && currentVisit.initialSessionId === sessionId
          : currentVisit.kind === 'session' && currentVisit.sessionId === sessionId);
      const visit = continuesVisit ? currentVisit
        : selectEditableConversation({ agentId: hostId, sessionId, readOnly: state.readOnlyMode, threadId });
      host.updateThreadIndicators();
      host.resetSurface();
      // 没有可编辑对话的运行时保留原语义（进入即重置过程显隐）；可编辑对话的显隐
      // 来自它自己的记录，重置会覆盖这个选择。
      host.resetScroll({ editableConversation: Boolean(visit) });
      host.resetStatus();
      host.activateCollapse(host.contextKey(runtimeId));
      const restored = host.restoreCache(runtimeId);
      // Follow mode and the pending reading anchor both come from the arrival
      // action: the cached entry carries the session body only.
      host.openReadingPosition(sessionId);
      if (restored) {
        state.lastRenderedWorkspaceHtml = '';
        host.render();
        host.renderPanel();
      } else {
        host.patch({ identity: { agentId: hostId, sessionId }, messages: [],
          overview: host.emptyOverview(), todoPlan: host.emptyTodo(), sessionMeta: undefined });
        host.render();
      }
      host.beginFollowWindows();
      host.renderAgents();

      // The same Runtime can be selected again before the body is parsed.
      // A matching Runtime ID cannot authorize work from a navigation that has
      // already been left.
      host.fetch(`/api/agents/${encodeURIComponent(runtimeId)}/notification`)
        .then(res => isCurrent() && res.ok ? res.json() : null)
        .then(data => {
          if (!data || !isCurrent()) return;
          host.applyCalling(runtimeId, host.isCalling(data));
          host.syncActionButton();
          host.renderAgents();
        })
        .catch(error => { if (isCurrent()) host.warn(error); });
      host.persistFocus(host.isRemote(newAgentId) ? newAgentId : runtimeId);
      await host.loadData(runtimeId);
      if (!isCurrent()) return { switched: false, reason: 'superseded' };
      host.loadAgents().catch(error => host.error('Failed to refresh agents after switch:', error));
      if (hadPendingNavigation) {
        host.clearLoading();
        host.render();
      }
      return { switched: true };
    } catch (error) {
      host.error('Failed to switch agent:', error);
      if (navigationEpoch !== state.navigationEpoch) return { switched: false, reason: 'superseded' };
      const reason = error?.message || String(error);
      host.alert(`Switch failed: ${reason}`);
      return { switched: false, reason };
    }
  }

  return { switchAgent, requestSwitch };
}
