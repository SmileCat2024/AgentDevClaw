// Focused-runtime transaction shared by normal fallback and SSE reconciliation.
// The caller retains the global/no-focus work and the failure scheduling boundary.
export function createRuntimePoll(host) {
  const now = host.now ?? Date.now;
  let lastReconciledAt = -Infinity;
  async function runRuntimePoll() {
    const token = host.capture();
    const runtimeId = token.runtimeId;
    const forceFull = host.consumeForceFull();
    const sse = host.sseActive() && !forceFull && !String(runtimeId).startsWith('remote:');
    // Body sync starts before the auxiliary requests. With live notifications,
    // this also checks for a missed last event even if other SSE events arrive.
    const bodyReconcile = host.syncMessages(token, {
      wake: forceFull, minInterval: sse ? 30_000 : 0, onNotFound: host.notFound,
    }).catch(error => { host.warn?.(error); return 'unavailable'; });
    const reconcile = sse && now() - lastReconciledAt >= 30_000;
    const statusTask = sse && !reconcile ? host.guard(runtimeId, token) : host.status(runtimeId, token);
    if (sse) {
      if (reconcile) lastReconciledAt = now();
      const focused = await statusTask;
      await host.refreshCalls(host.agents(), {
        includeSseLocals: reconcile,
        reuseNotification: focused?.notifData ? { runtimeId, payload: focused.notifData } : null,
      });
      if (!host.commit(token, () => host.syncInput(runtimeId))) {
        host.schedule(host.fastInterval());
        return;
      }
      host.commit(token, () => host.title(runtimeId));
      const tailOk = await host.tail(token);
      host.schedule(tailOk ? host.interval() : host.fastInterval());
      return;
    }
    const [inputRes, overviewRes, todoRes] = await Promise.all([
      host.fetch(`/api/agents/${runtimeId}/input-requests`),
      host.fetch(`/api/agents/${runtimeId}/overview`),
      host.fetch(`/api/agents/${runtimeId}/todo`),
    ]);
    if (!host.isCurrent(token)) { host.schedule(host.fastInterval()); return; }
    if ([inputRes, overviewRes].some(response => response.status === 404)) {
      await host.notFound(token);
      return;
    }
    const overviewJson = await overviewRes.json();
    if (!host.isCurrent(token)) { host.schedule(host.fastInterval()); return; }
    if (await bodyReconcile === 'handled404' || !host.isCurrent(token)) {
      host.schedule(host.fastInterval());
      return;
    }
    // Messages have already painted before waiting for auxiliary status work.
    const focusedStatus = await statusTask;
    await host.refreshCalls(host.agents(), {
      includeSseLocals: forceFull,
      reuseNotification: focusedStatus?.notifData ? { runtimeId, payload: focusedStatus.notifData } : null,
    });
    if (!host.commit(token, () => host.syncInput(runtimeId))) {
      host.schedule(host.fastInterval());
      return;
    }
    const [todoRaw, inputRequestsRaw] = await Promise.all([
      todoRes.ok ? todoRes.json() : Promise.resolve(null), inputRes.json(),
    ]);
    if (!host.metadata(token, { todoRaw, overviewJson, inputRequestsRaw })) {
      host.schedule(host.fastInterval());
      return;
    }
    host.commit(token, () => host.title(runtimeId));
    if (!await host.tail(token)) { host.schedule(host.fastInterval()); return; }
    host.schedule(host.fastInterval());
  }
  return { runRuntimePoll };
}
