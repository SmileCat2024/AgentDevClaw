const STORAGE_KEY = 'claw:pending-manual-stops';
const inFlightQueries = new Map();
// The same helper is imported by workspace plugins. Read the shell language
// at call time (as i18n.js does), without installing shell state on import.
const isZh = () => window.currentLanguage === 'zh';
const targetKey = ({ runtimeId, target, turnOnly }) => JSON.stringify([
  runtimeId, target.scope, target.epoch, target.runtimeInstanceId, target.sessionId,
  target.headGeneration, target.turnId, turnOnly,
]);

function pendingRequests() {
  const pending = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)) ?? [];
  if (!Array.isArray(pending)) throw new Error('Invalid pending stop journal');
  return pending;
}

function isPending(operationId) {
  try { return pendingRequests().some(intent => intent.operationId === operationId); }
  catch { return false; }
}

const unknownToastId = operationId => `manual-stop-unconfirmed-${operationId}`;

function showUnconfirmedReceipt(intent) {
  const zh = isZh();
  window.ClawToast?.show?.({ id: unknownToastId(intent.operationId), status: 'warning', autoDismiss: 0,
    title: zh ? '停止请求结果未确认' : 'Stop request result is unconfirmed',
    description: zh ? '可查询原停止回执，不会重新发起停止。' : 'Check the original receipt without sending another stop.',
    action: { label: zh ? '查询回执' : 'Check receipt', onClick: () => void checkReceipt(intent) } });
}

function settleRequest(operationId) {
  try {
    const pending = pendingRequests().filter(intent => intent.operationId !== operationId);
    if (pending.length) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch { /* The confirmed response is still valid; a leftover intent can only replay the same operation. */ }
  window.ClawToast?.dismiss?.(unknownToastId(operationId));
}

// 宿主回执已经给出取消范围：清掉这些输入的本地乐观锚点并触发一次刷新，
// 让排队/线程暂存气泡按服务端权威视图重投影（不直接判定气泡该不该留）。
function applyCancelledInputs(receipt) {
  const ids = Array.isArray(receipt?.cancelledInputIds) ? receipt.cancelledInputIds : [];
  if (ids.length === 0) return;
  window.ClawFW?.SseClient?.forgetQueuedOptimistic?.(ids);
  window.refreshThreads?.(true);
  window.ClawFW?.requestImmediatePoll?.();
}

async function requestStop({ runtimeId, operationId, target, turnOnly }, query) {
  let response;
  let body;
  try {
    response = await fetch(`/api/agents/${encodeURIComponent(runtimeId)}/manual-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': operationId },
      body: JSON.stringify({ operationId, target, query, turnOnly }),
    });
    body = await response.json();
  } catch { /* No usable response is not evidence of rejection. */ }

  const receipt = body?.receipt;
  if (response?.ok && body?.ok === true && receipt?.operationId === operationId
      && receipt.target?.epoch === target.epoch && receipt.target?.turnId === target.turnId
      && Array.isArray(receipt.cancelledInputIds) && ['accepted', 'ended', 'retired'].includes(receipt.admission)) {
    settleRequest(operationId);
    applyCancelledInputs(receipt);
    return receipt;
  }
  if (!query && body?.ok === false && (
    (response.status === 400 && body.code === 'invalid_stop_request')
    || (response.status === 409 && body.code === 'stop_operation_conflict')
    || (response.status === 404 && body.code === 'stop_target_or_receipt_not_found')
  )) {
    settleRequest(operationId);
    throw new Error(body.message || body.code);
  }
  throw Object.assign(new Error(isZh() ? '停止请求结果未确认' : 'Stop request result is unconfirmed'), { unconfirmed: true });
}

export function createManualStopRequest(runtimeId, target, { turnOnly = false } = {}) {
  if (!runtimeId || !target?.turnId) return null;
  const address = { runtimeId, target: { ...target }, turnOnly };
  return async () => {
    let intent;
    try {
      const pending = pendingRequests();
      const key = targetKey(address);
      intent = pending.find(candidate => targetKey(candidate) === key);
      if (!intent) {
        const operationId = globalThis.crypto?.randomUUID?.()
          ?? `stop-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        intent = { ...address, operationId };
        // Persist before sending. Reloading while fetch is still in flight must
        // not lose the only address for the receipt.
        window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...pending, intent]));
      }
    } catch {
      throw new Error(isZh() ? '无法保存停止请求，未发送。请检查浏览器存储设置。'
        : 'Could not save the stop request. Nothing was sent. Check browser storage settings.');
    }
    try {
      return await requestStop(intent, false);
    } catch (error) {
      if (error.unconfirmed && isPending(intent.operationId)) showUnconfirmedReceipt(intent);
      throw error;
    }
  };
}

function describeReceipt(receipt, zh) {
  const count = receipt.cancelledInputIds.length;
  const admission = receipt.admission === 'accepted'
    ? (zh ? `宿主已受理，取消 ${count} 条排队输入。` : `Accepted by the host. ${count} queued input(s) cancelled.`)
    : receipt.admission === 'ended'
      ? (zh ? '受理前原轮已结束，未取消排队输入。' : 'The original turn had already ended. No queued inputs were cancelled.')
      : (zh ? '受理时原执行实例已退役，未取消排队输入。' : 'The original runtime was already retired. No queued inputs were cancelled.');
  const handoff = receipt.admission === 'accepted'
    ? (receipt.handoff
      ? (zh ? '执行端已接手。' : 'The runtime acknowledged the stop.')
      : (zh ? '执行端未确认接手。' : 'The runtime has not acknowledged the stop.'))
    : '';
  const outcomes = zh ? { cancelled: '已取消', completed: '已完成', failed: '失败', suspended: '已挂起', continued: '已移交' }
    : { cancelled: 'cancelled', completed: 'completed', failed: 'failed', suspended: 'suspended', continued: 'transferred' };
  const { status, reason } = receipt.outcome ?? {};
  const outcomeKey = status === 'continued' && reason === 'suspended' ? 'suspended' : status;
  const outcome = Object.hasOwn(outcomes, outcomeKey) ? outcomes[outcomeKey] : (zh ? '未确认' : 'unconfirmed');
  return [admission, handoff, zh ? `原轮结局：${outcome}。` : `Original turn outcome: ${outcome}.`].filter(Boolean).join(zh ? '' : ' ');
}

function checkReceipt(intent) {
  const { operationId } = intent;
  if (inFlightQueries.has(operationId)) return inFlightQueries.get(operationId);
  const task = (async () => {
    try {
      if (!isPending(operationId)) return;
      const receipt = await requestStop(intent, true);
      const zh = isZh();
      window.ClawToast?.show?.({ id: `manual-stop-recovered-${operationId}`, status: 'success', autoDismiss: 0,
        title: zh ? '已找回停止回执' : 'Stop receipt recovered', description: describeReceipt(receipt, zh) });
    } catch (error) {
      // A concurrent explicit retry may have read the confirmed receipt first.
      if (error.unconfirmed && isPending(operationId)) showUnconfirmedReceipt(intent);
    }
  })().finally(() => inFlightQueries.delete(operationId));
  inFlightQueries.set(operationId, task);
  return task;
}

// Boot reconciliation is read-only, even if another runtime is now focused or
// this operation was never admitted. Only an explicit stop action may submit.
export async function recoverManualStopReceipts() {
  let pending;
  try { pending = pendingRequests(); } catch { return; }
  await Promise.all(pending.map(checkReceipt));
}

export async function stopObservedTurn(runtimeId, target, options) {
  const request = createManualStopRequest(runtimeId, target, options);
  if (!request) throw new Error('当前没有已确认的停止目标 / No confirmed turn to stop');
  return request();
}
