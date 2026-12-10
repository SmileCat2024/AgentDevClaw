/**
 * 首屏可用计时上报（纯观测端点，桌面冷启动诊断用）。
 *
 * 前端在「首屏首次带数据渲染完成」时上报一次；本端点只记录每个服务进程收到的
 * 第一次、且 TCP 对端为回环地址的上报。之后的上报（重复上报、经反向代理进来
 * 的上报）一律静默丢弃——计时只关心本机首次可操作时刻。
 *
 * 记录格式与 server.js 的 workbench-document-request 一致：一行
 * `[startup-phase] {json}`，桌面壳按前缀转存到 logs/desktop-startup.log。
 * 只写阶段名与时间戳，不写 URL、凭证或请求内容；请求体忽略。
 *
 * 访问保护与同源校验不在此处特判：本路由与其它 POST 接口一样注册在
 * authMiddleware 之后，由它统一裁决（不新增豁免）。
 */

/** TCP 对端是否为回环地址（含 IPv4 映射形式，与 workbench-document-request 同口径）。 */
export function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::ffff:127.0.0.1';
}

export function setupStartupReportRoutes(app, express, options = {}) {
  // 每进程一次的判定随装配实例走（server.js 每进程只装配一次），
  // 也让测试可以各自装配独立实例。
  let reported = false;
  const emit = options.emit || ((line) => console.log(line));

  app.post('/protoclaw/startup-report', (req, res) => {
    // 请求体无意义：排空后直接结束，避免 keep-alive 连接上残留未读数据。
    req.resume();
    if (isLoopbackAddress(req.socket?.remoteAddress) && !reported) {
      reported = true;
      emit(`[startup-phase] ${JSON.stringify({
        pid: process.pid,
        name: 'workbench-interactive',
        atUnixMs: Date.now(),
      })}`);
    }
    res.status(204).end();
  });
}
