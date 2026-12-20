// Use the original unwrapped transport, including the non-HTTP desktop fallback.
export function createViewerReadiness(host) {
  return async function waitForViewerReady(timeoutMs = 15000) {
    const startedAt = host.now();
    while (host.now() - startedAt < timeoutMs) {
      try {
        const response = await host.fetch(host.url(), { cache: 'no-store' });
        if (response.ok) {
          // 就绪探测命中的就是 loadAgents 要的同一份 /api/agents 快照：交宿主持有，
          // 启动链不再串行请求第二遍。读体失败不影响就绪判定。
          if (typeof response.json === 'function') {
            try {
              host.remember?.(await response.json());
            } catch { /* body unreadable: readiness still stands */ }
          }
          return true;
        }
      } catch {
        // Startup tolerates temporary Viewer unavailability within this deadline.
      }
      await host.wait(300);
    }
    return false;
  };
}
