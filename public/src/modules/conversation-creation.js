// Local create and branch share a receipt, a sidebar handover and a guarded
// navigation. Only the last of these belongs to the current visit (ADR-0014).
import { _navigationGuardEpoch, currentRuntimeAgentId } from './orchestration-state.js';
import { getRuntimeId } from './identity.js';
import { getPathLeaf } from './project-data.js';
import { applySessionMutationDelta, beginSidebarOperation, finishSidebarOperation,
  updateSidebarOperation, waitForSidebarTargetRuntime } from './sidebar-operations.js';
import { beginChatLoadingSession, clearChatLoadingSession } from './chat-loading-host.js';
import { requestSwitch } from './runtime-switch-host.js';
import { loadAgents } from './agent-snapshot-loader-host.js';

export function beginConversationCreation({ agentId, kind, sourceSessionId, projectId, workshopProjectId,
  openDirectory, title, operation, epoch = _navigationGuardEpoch }) {
  const from = currentRuntimeAgentId;
  const ownsView = () => epoch === _navigationGuardEpoch && (!from || currentRuntimeAgentId === from);
  const { operationId } = operation || beginSidebarOperation({
    type: 'create', kind, phase: kind === 'branch' ? 'generating' : 'committing', agentId,
    sourceSessionId, sourceRuntimeId: from, projectId, workshopProjectId, projectDir: openDirectory,
    projectName: getPathLeaf(openDirectory || ''), title,
  });

  async function handOver(result, sessionId, threadId) {
    let target;
    try {
      target = await waitForSidebarTargetRuntime(operationId, agentId, sessionId, result, kind === 'branch' ? 300 : 50);
    } catch (error) {
      if (error.code !== 'target_runtime_stopped') throw error;
      updateSidebarOperation(operationId, { phase: 'degraded', errorCode: error.code });
      return;
    }
    const runtimeId = getRuntimeId(target);
    if (!runtimeId) {
      updateSidebarOperation(operationId, { phase: 'degraded', errorCode: 'target_runtime_timeout' });
      return;
    }
    // Publish before removing the placeholder. finish also invalidates reads
    // started before this exact child was known, even when the user left.
    window.upsertConnectedAgent(target);
    finishSidebarOperation(operationId, 'settled', { targetRuntimeId: runtimeId });
    if (!ownsView()) return;
    window.setPreferredUnitMode('chat', target);
    beginChatLoadingSession();
    await requestSwitch(runtimeId, kind, { threadId, continueVisit: kind === 'create' });
  }

  function commit(result, onSelected) {
    const sessionId = String(result?.newSessionId || result?.session?.id || result?.targetSessionId || '').trim();
    if (!sessionId) throw new Error('Creation receipt has no session id');
    const session = result.session || result.sessionDelta?.upsert?.find(item => item.id === sessionId);
    const threadId = result.target?.threadId ?? result.threadId ?? undefined;
    updateSidebarOperation(operationId, { phase: 'target-starting', targetSessionId: sessionId,
      ...(session ? { projectId: session.projectId || '', workshopProjectId: session.workshopProjectId || '',
        projectDir: session.openDirectory || '', projectName: getPathLeaf(session.openDirectory || '') } : {}),
      title: result.branchTitle || session?.title || title, serverRevision: result.revision });
    applySessionMutationDelta(agentId, result);
    // Install completion before any optional view work. A committed creation
    // must survive navigation cancellation and an independently failing switch.
    const completion = handOver(result, sessionId, threadId).catch(error => {
      updateSidebarOperation(operationId, { phase: 'degraded', errorCode: 'creation_handover_error' });
      console.error('Conversation handover failed:', error);
    }).finally(() => {
      if (!ownsView()) return;
      if (kind === 'create') window.clearPendingSessionNavigation();
      else window.clearSessionLoading(agentId);
      clearChatLoadingSession();
      window.renderCurrentMainView();
    });
    if (ownsView()) onSelected?.({ sessionId, threadId });
    void loadAgents().catch(error => console.warn('Refreshing created conversation failed:', error));
    return completion;
  }
  return { operationId, commit };
}

export async function postBranch({ agentId, sourceSessionId, cutMsgIndexEnd, snapshotRevision, archiveOriginal = false, operationId }) {
  const res = await fetch('/protoclaw/sessions/branch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-idempotency-key': globalThis.crypto?.randomUUID?.() || operationId },
    body: JSON.stringify({ agentId, sourceSessionId, cutMsgIndexEnd, snapshotRevision, archiveOriginal, responseMode: 'delta', operationId }),
  });
  if (!res.ok) throw new Error(await res.text().catch(() => 'branch request failed'));
  return res.json();
}
