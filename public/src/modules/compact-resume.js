// The server owns succession. This client preserves request policy, remote
// identity conversion and operation diagnostics without a live-command shortcut.
// 手动接续的 toast 反馈统一经 `host.feedback(operationId, kind)` 给出
// （app-main 注入 succession-feedback）：所有手动入口（右键总结/summary、
// /trim、精简页）都经过本函数，提示的时机与措辞只剩这一处（ADR-0078）。
export function createCompactResume(host) {
  async function createCompactedResumeSession(agentId, sessionId, strategy = 'summarized-nine-section',
    keepRecentTurns = null, fullPreserveFromTurn = null, extraPolicy = null, options = {}) {
    const policy = strategy ? { strategy } : {};
    if (keepRecentTurns != null && keepRecentTurns >= 1) policy.keepRecentTurns = keepRecentTurns;
    if (fullPreserveFromTurn != null && fullPreserveFromTurn >= 0) policy.fullPreserveFromTurn = fullPreserveFromTurn;
    if (extraPolicy && typeof extraPolicy === 'object') Object.assign(policy, extraPolicy);
    const remote = host.isRemote(sessionId) || host.isRemote(agentId);
    const requestAgentId = remote ? (host.remote()?.getHostNamespaceIdForSession?.(sessionId, agentId) || agentId) : agentId;
    const operationId = options.operationId || host.createOperationId(options.reason === 'trim' ? 'trim' : 'summary');
    const feedback = options.feedback === false ? null : (host.feedback?.(operationId, options.reason === 'trim' ? 'trim' : 'summary') || null);
    const startedAt = host.now();
    const stopObservation = host.observe(operationId);
    const body = { agentId: requestAgentId, sessionId, detached: false, policy,
      ...(options.archiveOriginal ? { archiveOriginal: true } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.appendSummary ? { appendSummary: true } : {}), operationId, responseMode: 'delta' };
    feedback?.begin?.();
    try {
      const operation = !remote && host.submitThreadHandoff?.(body);
      host.checkpoint(operationId, 'request_dispatched');
      if (operation) {
        const result = await operation;
        host.refreshThreads();
        feedback?.settle?.(result);
        return result;
      }
      const response = await host.fetch('/protoclaw/context_handoffs/compact_and_resume', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-idempotency-key': host.idempotencyKey() },
        body: JSON.stringify(body),
      });
      const headersAt = host.now();
      const responseBytes = Number(response.headers?.get?.('content-length')) || 0;
      host.checkpoint(operationId, 'response_headers_received', { requestWaitMs: headersAt - startedAt, responseBytes });
      if (!response.ok) throw new Error(await response.text().catch(() => 'compacted resume failed'));
      const result = await response.json();
      const converted = remote ? (host.remote()?.namespaceMutationResult?.(sessionId, result) || result) : result;
      host.checkpoint(operationId, 'response_body_parsed', { bodyParseMs: host.now() - headersAt, responseBytes });
      host.refreshThreads();
      feedback?.settle?.(converted);
      return converted;
    } catch (error) {
      feedback?.fail?.(error);
      throw error;
    } finally {
      stopObservation();
    }
  }
  return { createCompactedResumeSession };
}
