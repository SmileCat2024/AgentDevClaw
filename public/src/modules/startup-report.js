// 每页一次，所有耗时均相对当前页面的单调时钟。上报不参与启动裁决。
const phases = {};
let reported = false;

export function markWorkbenchStartup(phase) {
  if (!reported) phases[phase] ??= performance.now();
}

export function reportWorkbenchInteractive(fetchImpl) {
  if (reported) return;
  reported = true;
  try {
    const interactiveMs = performance.now();
    const loadMs = performance.getEntriesByType('navigation')[0]?.loadEventEnd;
    const body = JSON.stringify({
      timeOriginMs: Math.round(performance.timeOrigin),
      ...(loadMs > 0 ? { loadMs } : {}),
      ...phases,
      interactiveMs,
    });
    const request = (fetchImpl || window.fetch)('/protoclaw/startup-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    });
    // 未处理拒绝会让一次失败的上报污染控制台；语义上它没有调用方。
    Promise.resolve(request).catch(() => {});
  } catch {
    // 同步抛错（fetch 补丁异常）同样按静默处理。
  }
}
