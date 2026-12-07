/**
 * Runtime 退出与线程业务状态之间的语义边界。
 *
 * `runtime.stopped` 只说明执行载体已停止，不能单独证明用户放弃了当前工作。
 * 宿主整体关闭和意外退出保留看板的最后一条轮次事实；单独显式停止会话
 * 才将看板收敛到空闲。历史 running 记录不是重启时的执行授权。
 */

export const RUNTIME_STOP_REASON = Object.freeze({
  HOST_SHUTDOWN: 'host_shutdown',
});

/** 标注整机关闭意图，再停止 runtime 执行载体。 */
export function markRuntimeForHostShutdown(runtime) {
  if (!runtime || typeof runtime !== 'object') return false;
  runtime.stopReason = RUNTIME_STOP_REASON.HOST_SHUTDOWN;
  runtime.stopped = true;
  return true;
}

/** 只有显式停止且非整机关闭，才把活动线程收敛为空闲。 */
export function shouldConvergeThreadAfterRuntimeExit(runtime) {
  return runtime?.stopped === true
    && runtime.stopReason !== RUNTIME_STOP_REASON.HOST_SHUTDOWN;
}
