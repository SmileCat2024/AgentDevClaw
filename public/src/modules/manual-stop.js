const uncertainRequests = new Map();

export function createManualStopRequest(runtimeId, target, { turnOnly = false } = {}) {
  if (!runtimeId || !target?.turnId) return null;
  const key = JSON.stringify([runtimeId, target.scope, target.epoch, target.turnId, turnOnly]);
  const operationId = uncertainRequests.get(key) ?? globalThis.crypto?.randomUUID?.()
    ?? `stop-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const payload = { operationId, target };
  return async (query = false) => {
    uncertainRequests.set(key, operationId);
    const response = await fetch(`/api/agents/${encodeURIComponent(runtimeId)}/manual-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': operationId },
      body: JSON.stringify({ ...payload, query, turnOnly }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true || !body.receipt) {
      throw new Error(body?.message || body?.code || `HTTP ${response.status}`);
    }
    if (body.receipt.admission === 'unconfirmed') throw new Error('Stop admission not confirmed');
    if (uncertainRequests.get(key) === operationId) uncertainRequests.delete(key);
    return body.receipt;
  };
}

export async function stopObservedTurn(runtimeId, target, options) {
  const request = createManualStopRequest(runtimeId, target, options);
  if (!request) throw new Error('当前没有已确认的停止目标 / No confirmed turn to stop');
  return request();
}
