/**
 * 首屏可用上报：每次页面加载只发一次 POST /protoclaw/startup-report。
 *
 * 服务端据此记录「本机首个首屏可用时刻」（[startup-phase] name=workbench-interactive），
 * 桌面冷启动计时用它区分「服务就绪」与「用户真正能操作」。
 *
 * 计时上报属于纯观测：失败静默、不重试、不产生任何 UI 反馈——上报失败不该
 * 影响启动结果，也不该在离线 / 鉴权失败时制造额外请求风暴。
 * keepalive 让页面在导航 / 关闭途中的请求仍能送达。
 */
let reported = false;

export function reportWorkbenchInteractive(fetchImpl) {
  if (reported) return;
  reported = true;
  // 请求体为空：服务端忽略请求体，路径本身即语义。
  try {
    const request = (fetchImpl || window.fetch)('/protoclaw/startup-report', {
      method: 'POST',
      keepalive: true,
    });
    // 未处理拒绝会让一次失败的上报污染控制台；语义上它没有调用方。
    Promise.resolve(request).catch(() => {});
  } catch {
    // 同步抛错（fetch 补丁异常）同样按静默处理。
  }
}
