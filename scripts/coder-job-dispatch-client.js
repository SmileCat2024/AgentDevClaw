import { randomUUID } from 'node:crypto';

// This channel is bound to the hosted session, not to tool arguments or the
// process-wide internal HTTP credential shared by sibling runtimes.
export function createCoderJobDispatchClient(sessionId, getViewerId) {
  const pending = new Map();
  let closed = false;
  const request = (operation, input) => new Promise((resolve, reject) => {
    const viewerAgentId = getViewerId();
    if (closed || !sessionId || !viewerAgentId || !process.connected) {
      reject(new Error('当前会话不支持持久 Coder 工单；请从本地编程小助手对话派发。没有提交工单。'));
      return;
    }
    const requestId = randomUUID();
    const lost = () => finish(new Error(operation === 'submit'
      ? '未收到工单回执；原请求可能已受理。用完全相同的 send 和请求键重试，不要换键。'
      : operation === 'registerReport' ? '未收到报告登记回执；原报告可能已登记。'
        : '未收到工单查询响应；可按原工单 ID 重试。'));
    function finish(error, value) {
      if (!pending.delete(requestId)) return;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    }
    const timer = setTimeout(lost, 5000);
    pending.set(requestId, { finish, lost });
    try {
      process.send({ type: 'coder-job-dispatch-request', requestId, sessionId, viewerAgentId, operation, input },
        error => { if (error) lost(); });
    } catch { lost(); }
  });
  function receive(msg) {
    if (msg?.type !== 'coder-job-dispatch-response' || msg.__targetSessionId !== sessionId) return;
    const waiting = pending.get(msg.requestId);
    if (!waiting) return;
    if (msg.ok) waiting.finish(null, msg.value);
    else waiting.finish(Object.assign(new Error(msg.message), { code: msg.code }));
  }
  function close() {
    closed = true;
    for (const waiting of pending.values()) waiting.lost();
  }
  return { request, receive, close };
}
