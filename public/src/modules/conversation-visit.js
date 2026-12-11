// Explicit editable chat navigation. Runtime and catalog observers can read this
// target, but only navigation opens/closes it. The object is the visit token;
// the key belongs to the conversation and is reusable across visits.
let activeVisit = null;

// The target, not the token, survives a reload of this page: the boot sequence
// re-opens it as a new visit before any default landing. It is scoped to the
// page (sessionStorage), so a new tab starts without an open conversation.
// A thread target keeps its last known Session only for the case where the
// authority cannot be read at boot; the presentation read reconciles the head.
const REMEMBERED_TARGET = 'claw:conversationTarget';
const identifier = (value) => (typeof value === 'string' && value.trim() ? value : '');

function rememberTarget(target) {
  try { window.sessionStorage.setItem(REMEMBERED_TARGET, JSON.stringify(target)); } catch { /* The visit does not depend on storage. */ }
}

function forgetTarget() {
  try { window.sessionStorage.removeItem(REMEMBERED_TARGET); } catch { /* ignore */ }
}

// The key belongs to the conversation: a thread keeps one key across its
// Sessions, an independent Session is keyed by its own identity.
export function conversationKey({ agentId, sessionId, threadId }) {
  return threadId ? `thread:${threadId}` : `host:${agentId}|session:${sessionId}`;
}

// The key an editable conversation owns once opened, derived from the target
// alone — the same derivation navigation applies, so state filed for a
// conversation that is not open yet (a reference dropped on its sidebar
// entry) lands in the bucket the open conversation reads. Null when the
// target cannot own an editable conversation.
export function editableConversationKey({ agentId, sessionId, threadId }) {
  if (agentId !== 'programming-helper' || !sessionId) return null;
  return conversationKey({ agentId, sessionId, threadId });
}

// The host's connected snapshot carries sidebar membership for its live
// Sessions. This is not the independently refreshed thread board.
export function findProjectedConversationThread(agents, agentId, { sessionId, threadId }) {
  if (agentId !== 'programming-helper' || (!sessionId && !threadId)) return undefined;
  const workspace = agents?.find(agent => agent.id === agentId);
  return workspace?.sidebar_threads?.find(thread => thread.agentId === agentId
    && (threadId ? thread.threadId === threadId
      : thread.headSessionId === sessionId || thread.sessionIds?.includes(sessionId)));
}

// The first migration covers local Programming Helper conversations only.
export function selectEditableConversation({ agentId, sessionId, threadId, readOnly, loadBaseline = false }) {
  const key = editableConversationKey({ agentId, sessionId, threadId });
  if (key === null || readOnly) {
    closeConversationVisit();
    return null;
  }
  const conversation = threadId ? { kind: 'thread', agentId, threadId, initialSessionId: sessionId, ...(loadBaseline ? { loadBaseline } : {}) }
    : { kind: 'session', agentId, sessionId };
  activeVisit = Object.freeze({ ...conversation, key });
  rememberTarget(threadId ? { kind: 'thread', agentId, threadId, sessionId } : { kind: 'session', agentId, sessionId });
  return activeVisit;
}

export function readConversationVisit() { return activeVisit; }

export function closeConversationVisit() {
  activeVisit = null;
  forgetTarget();
}

// The navigation owner's own record of what this page had open. Returns null
// when nothing was remembered or the record is not a usable target.
export function readRememberedConversation() {
  let target;
  try { target = JSON.parse(window.sessionStorage.getItem(REMEMBERED_TARGET)); } catch { return null; }
  const agentId = identifier(target?.agentId);
  if (target?.kind === 'thread') {
    const threadId = identifier(target.threadId);
    return agentId && threadId ? { kind: 'thread', agentId, threadId, sessionId: identifier(target.sessionId) } : null;
  }
  const sessionId = identifier(target?.sessionId);
  return target?.kind === 'session' && agentId && sessionId ? { kind: 'session', agentId, sessionId } : null;
}

// An invalidation, not a head fact: every phase change of a manual handoff on
// the open thread asks the presentation to re-read the authority. Do not wake
// the selected chat for a mutation performed on a different thread.
export function notifyConversationHandoffChanged(threadId) {
  if (activeVisit?.kind !== 'thread' || activeVisit.threadId !== threadId) return;
  window.dispatchEvent(new window.CustomEvent('claw:conversation-handoff-changed'));
}
