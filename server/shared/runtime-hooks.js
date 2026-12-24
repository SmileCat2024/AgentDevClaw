const _readyCallbacks = new Set();

export function onRuntimeReady(cb) {
  _readyCallbacks.add(cb);
  return () => _readyCallbacks.delete(cb);
}

export function notifyRuntimeReady(agentId, sessionId) {
  for (const cb of _readyCallbacks) {
    try { cb(agentId, sessionId); } catch (e) { console.error('[runtime-hook]', e); }
  }
}
