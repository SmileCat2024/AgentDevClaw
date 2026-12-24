// The ledger is scoped to a thread, not to a page visit or Runtime: the saved
// intent can safely be submitted again even after a lost POST response, and a
// replay is refused while the same operation is still pending. Presentation is
// scoped to the visit that submitted or adopted the operation: a later visit
// never inherits the outcome of an earlier one, it re-reads the authority.
const operations = new Map();
// 手动接续失败已经由统一 toast 报过的线程：thread-store 观察到同一失败转换时
// 跳过自动失败 toast，避免一次失败出现两条提示（ADR-0078）。
const failureNotices = new Set();
const storageKey = threadId => `claw:manual-handoff:${threadId}`;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const requestTimeout = () => AbortSignal.timeout(8000);
const operationError = (message, code) => Object.assign(new Error(message), { code, manualHandoff: true });
const terminal = new Set(['committed', 'failed', 'interrupted']);

function save(threadId, intent) {
  try {
    if (intent) window.sessionStorage.setItem(storageKey(threadId), JSON.stringify(intent));
    else window.sessionStorage.removeItem(storageKey(threadId));
  } catch { /* The in-memory operation still supports reconnection. */ }
}

export function readManualHandoff(visit) {
  if (visit?.kind !== 'thread') return null;
  const record = operations.get(visit.threadId);
  return record?.visit === visit ? record : null;
}

/** 该线程是否有正在提交/轮询的手动接续（失败将由它自己的 toast 报出）。 */
export function isManualHandoffRunning(threadId) {
  return operations.get(threadId)?.running === true;
}

/** 读取并清除「该线程手动失败已提示」标记（thread-store 的失败转换去重用）。 */
export function consumeManualHandoffFailureNotice(threadId) {
  const seen = failureNotices.has(threadId);
  failureNotices.delete(threadId);
  return seen;
}

export function manualHandoffPresentation(request, fact) {
  if (!request) return null;
  if (request.phase === 'committed') return fact?.revision >= request.revision ? null : 'loading';
  return request.phase;
}

function run(threadId, intent, { fetch, changed, pause = wait, signal = requestTimeout, feedback = null }, firstMethod, visit) {
  failureNotices.delete(threadId);
  const record = { phase: intent.accepted ? 'accepted' : 'submitting', intent, running: true, visit };
  operations.set(threadId, record);
  save(threadId, intent);
  const url = `/protoclaw/threads/${encodeURIComponent(threadId)}/manual_handoffs/${encodeURIComponent(intent.operationId)}`;
  const publish = (phase, revision) => {
    if (record.phase === phase && record.revision === revision) return;
    record.phase = phase;
    record.revision = revision;
    changed(threadId);
  };
  // 恢复路径（页面刷新后重放账本意图）自己驱动统一接续反馈（ADR-0078）：
  // 提交路径的反馈由 compact-resume 驱动（这里不传 feedback），两条路同一套
  // toast 文案、同一个 toast id（operationId 相同）。
  const notice = typeof feedback === 'function'
    ? feedback(intent.operationId, intent.body?.reason === 'trim' ? 'trim' : 'summary')
    : null;
  changed(threadId);
  return (async () => {
    let method = firstMethod;
    let failures = 0;
    notice?.begin?.();
    try {
      for (;;) {
        let response;
        let data;
        try {
          const options = { method, signal: signal() };
          if (method === 'POST') {
            options.headers = { 'Content-Type': 'application/json' };
            options.body = JSON.stringify(intent.body);
          }
          response = await fetch(url, options);
          data = await response.json();
        } catch { /* A lost or malformed response is not an operation result. */ }
        if (method === 'GET' && response?.status === 404 && data?.code === 'handoff_not_found' && !intent.accepted) {
          if (failures < 3) {
            method = 'POST';
            await pause(1500 * (2 ** failures++));
            continue;
          }
        } else if (method === 'POST' && [400, 409].includes(response?.status) && data?.ok === false) {
          save(threadId, null);
          record.intent = null;
          publish('failed');
          throw operationError(data.message || 'Handoff rejected', data.code);
        }
        const op = data?.operation;
        if (response?.ok && op?.operationId === intent.operationId && op.threadId === threadId
            && op.agentId === intent.body.agentId && op.expectedHead === intent.body.sessionId) {
          if (terminal.has(op.state)) {
            save(threadId, null);
            record.intent = null;
            publish(op.state, op.revision);
            if (op.state !== 'committed') {
              // 终局失败：统一接续反馈会为这次操作弹失败 toast；记下标记供
              // thread-store 的失败转换检测去重（同一失败只提示一次）。
              failureNotices.add(threadId);
              throw operationError(op.error?.message || 'Handoff failed', op.error?.code);
            }
            const result = op.result || { operationId: op.operationId, session: { id: op.successorSessionId },
              threadSuccession: { applied: true, thread: { revision: op.revision } } };
            notice?.settle?.(result);
            return result;
          }
          if (op.state === 'accepted') {
            failures = 0;
            if (!intent.accepted) {
              intent.accepted = true;
              save(threadId, intent);
            }
            publish('accepted');
            method = 'GET';
            await pause(1500);
            continue;
          }
        }
        publish('unconfirmed');
        if (++failures >= 4) {
          publish('paused');
          throw operationError('Could not confirm the result. Try again to check the same handoff.', 'handoff_check_paused');
        }
        method = 'GET';
        await pause(1500 * (2 ** Math.max(0, failures - 1)));
      }
    } catch (error) {
      notice?.fail?.(error);
      throw error;
    } finally { record.running = false; }
  })();
}

export function submitManualHandoff(threadId, body, host, visit) {
  const previous = operations.get(threadId);
  if (previous?.running) throw operationError('A handoff submission is already pending confirmation', 'handoff_submission_pending');
  if (previous?.intent) return run(threadId, previous.intent, host, 'GET', visit);
  return run(threadId, { operationId: body.operationId, body }, host, 'POST', visit);
}

function savedIntent(threadId) {
  try { return JSON.parse(window.sessionStorage.getItem(storageKey(threadId))); } catch { return null; }
}

// A visit adopts the live state of its thread only: an operation still in
// flight, or one whose outcome is unconfirmed. A settled operation belongs to
// the visit that observed it.
export function restoreManualHandoff(visit, host) {
  if (visit?.kind !== 'thread') return;
  const previous = operations.get(visit.threadId);
  if (previous?.visit === visit) return;
  if (previous?.running) {
    previous.visit = visit;
    return;
  }
  const intent = previous?.intent || savedIntent(visit.threadId);
  if (intent?.operationId && intent.body?.agentId === visit.agentId) {
    // 恢复的接续同样给统一反馈（host.feedback 提供句柄工厂，ADR-0078）：
    // 成功与失败都提示，与页内提交一致；不再只靠顶栏显示失败。
    void run(visit.threadId, intent, host, 'GET', visit).catch(() => {});
  }
}
