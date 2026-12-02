import { attachMessagesTimestamps } from './message-timestamps.js';

// One state per visit; a body request has no authority after the visit or its
// observed head changes. A failing read never publishes an empty baseline.
export function createThreadHeadPresentation(host) {
  const states = new WeakMap();

  function status(visit) {
    const state = states.get(visit);
    return state && { fact: state.fact, failed: state.failed,
      awaitingBaseline: visit.loadBaseline === true && !state.publishedSessionId };
  }

  function reconcile(visit, fact, observation) {
    if (visit?.kind !== 'thread' || visit !== host.visit() || fact?.threadId !== visit.threadId
        || fact.agentId !== visit.agentId || !fact.headSessionId
        || !Number.isSafeInteger(fact.revision) || fact.revision < 0) return;
    let state = states.get(visit);
    if (!state) {
      state = { fact, observation, request: null, failed: false };
      states.set(visit, state);
    } else {
      if (fact.revision < state.fact.revision
          || (fact.revision === state.fact.revision
            && (fact.headSessionId !== state.fact.headSessionId || observation < state.observation))) return;
      state.observation = observation;
      if (state.fact.headSessionId !== fact.headSessionId) {
        state.request = null;
        state.failed = false;
      }
      state.fact = fact;
    }
    if (fact.status === 'closed' || fact.archived === true) {
      state.request = null;
      return;
    }
    const displayed = host.displayed();
    if (displayed?.agentId !== visit.agentId) return;
    if (displayed.sessionId === fact.headSessionId && (!visit.loadBaseline || state.publishedSessionId === fact.headSessionId)) {
      host.reconcileRuntime(visit, fact);
      return;
    }
    if (state.request) return state.request.done;
    const sessionId = fact.headSessionId;
    const request = {};
    const current = () => host.visit() === visit && state.request === request
      && state.fact.headSessionId === sessionId;
    state.request = request;
    request.done = (async () => {
      let data;
      try {
        const query = new URLSearchParams({ agentId: visit.agentId, sessionId });
        const response = await host.fetch(`/protoclaw/prebuilt_sessions/session_messages?${query}`);
        data = response.ok ? await response.json() : null;
      } catch {
        data = null;
      }
      if (!current()) return;
      state.request = null;
      if (data?.snapshotAvailable !== true || data.agentId !== visit.agentId
          || data.sessionId !== sessionId || !Array.isArray(data.messages)) {
        state.failed = true;
        host.feedback();
        return;
      }
      const outgoing = host.displayed();
      const replacesBaseline = outgoing?.agentId === visit.agentId && !!outgoing.sessionId
        && outgoing.sessionId !== sessionId
        && (outgoing.hasBody || state.publishedSessionId === outgoing.sessionId);
      state.failed = false;
      state.publishedSessionId = sessionId;
      host.publish(visit, state.fact, attachMessagesTimestamps(data.messages, data.timestamps), replacesBaseline);
    })();
    return request.done;
  }

  return { reconcile, status };
}
