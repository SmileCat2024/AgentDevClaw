/**
 * 接续失败事实帧（ADR-0078）的唯一发布入口。
 *
 * 凡是把线程落成 rotation_failed 的路径都经这里发布 `thread.handoff-failed`：
 *   - 自动失败的收口钩子（thread-integration 的 failSessionSuccession）；
 *   - 提交换头失败的收敛分支（thread-integration 的 applySessionSuccession）；
 *   - 手动换头路由提交失败的收敛（thread-routes 的 /head）；
 *   - CLI handoff-failed 端点（thread-routes 的 /handoff-failed）；
 *   - 重启 / 幽灵挡板的清扫收敛（thread-succession 的 convergeInterruptedThread）。
 * 前端 thread-store 据此立即刷新线程事实并提示失败，不等 20s 轮询；帧只携带
 * 事务事实（reason / stage / error），不承载派生视图数据。
 *
 * 发布通道由调用方传入（装配层把 publishThreadEvent 作为 DI 注入，测试以此
 * 观察帧）；未传或未装配时无操作。
 */
export function publishHandoffFailed(publish, threadId, {
  agentId = '',
  reason = 'handoff_failed',
  stage = 'unknown',
  error = null,
} = {}) {
  if (typeof publish !== 'function') return;
  const normalizedThreadId = String(threadId || '').trim();
  if (!normalizedThreadId) return;
  const normalizedAgentId = String(agentId || '').trim();
  return publish(normalizedThreadId, {
    kind: 'thread.handoff-failed',
    ...(normalizedAgentId ? { agentId: normalizedAgentId } : {}),
    threadId: normalizedThreadId,
    reason: String(reason || 'handoff_failed'),
    stage: String(stage || 'unknown'),
    error: error == null ? null : String(error),
  });
}
