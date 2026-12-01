import { closeConversationVisit, readConversationVisit, readRememberedConversation } from './conversation-visit.js';

// Re-opens the conversation this page had open before a reload. The input is the
// navigation owner's own record: neither a sidebar entry nor a runtime decides
// what opens, and the runtime binding follows from the presentation chain, so a
// dead runtime is not a reason to leave the conversation.
export function createConversationRestore(host) {
  // Three outcomes: the authority's thread record, an authoritative "no such
  // thread", or nothing readable right now. The ending is stated in the body of
  // the 404, so the body is read whatever the status.
  async function readThread(threadId) {
    try {
      const response = await host.fetch(`/protoclaw/threads/${encodeURIComponent(threadId)}/presentation`,
        { signal: AbortSignal.timeout(5000) });
      let data = null;
      try { data = await response.json(); } catch { /* a body that is not JSON states nothing */ }
      if (response.ok && data?.ok === true && data.thread) return { thread: data.thread };
      return response.status === 404 && data?.code === 'thread_not_found' ? { gone: true } : {};
    } catch {
      return {};
    }
  }

  // Ended by the authority. Anything merely unreadable, or a record without a
  // head, is left to the presentation read of the opened visit.
  function ended(thread, target) {
    return !!thread && (thread.agentId !== target.agentId || thread.archived === true || thread.status === 'closed');
  }

  async function openThread(target) {
    const { thread, gone } = await readThread(target.threadId);
    if (gone || ended(thread, target)) {
      closeConversationVisit();
      return false;
    }
    // A click during the read is the user's navigation and wins.
    if (!host.mayOpen()) return false;
    host.open(target.agentId, { threadId: target.threadId, sessionId: thread?.headSessionId || target.sessionId });
    return readConversationVisit()?.kind === 'thread';
  }

  async function restoreConversation() {
    const target = readRememberedConversation();
    if (!target) return false;
    // Without the workspace in the catalog there is nothing to open through. The
    // record is kept: a snapshot that lacks the entry is not its deletion.
    if (!host.findWorkspace(target.agentId) || !host.mayOpen()) return false;
    if (target.kind === 'thread') return openThread(target);
    // A Session that has since joined a thread is that thread's conversation,
    // resolved from the thread catalog the way a click resolves it.
    try { await host.loadThreads(); } catch { /* the catalog read reports its own failure; the Session path still applies */ }
    if (!host.mayOpen()) return false;
    const threadId = host.findThread(target.agentId, target.sessionId);
    if (threadId) return openThread({ ...target, threadId });
    // An independent Session has no readable baseline without its Runtime.
    const runtimeId = host.findRuntime(target.agentId, target.sessionId);
    return runtimeId ? (await host.switchAgent(runtimeId))?.switched === true : false;
  }

  return { restoreConversation };
}
