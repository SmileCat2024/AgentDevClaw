/**
 * viewer-bootstrap.js — 启动链首次 `/api/agents` 快照的交接。
 *
 * waitViewer 的就绪探测本身就是一次 GET /api/agents（探测 ViewerWorker 已应答）。
 * 探测成功时把响应体留在这里，loadAgents 的首次 viewer() 直接取走——同一份
 * 快照不再串行请求第二遍。取走即作废；之后轮询 / 刷新照常请求 /api/agents。
 */
let firstSnapshot = null;

/** 就绪探测成功后持有快照（仅接受 `{ agents: [] }` 形态）。 */
export function rememberViewerSnapshot(payload) {
  firstSnapshot = payload && Array.isArray(payload.agents) ? payload : null;
}

/** loadAgents 首次读取：取走快照并作废，未持有返回 null。 */
export function takeViewerSnapshot() {
  const snapshot = firstSnapshot;
  firstSnapshot = null;
  return snapshot;
}

/** 测试用：丢弃未取走的快照。 */
export function __resetViewerBootstrapForTest() {
  firstSnapshot = null;
}
