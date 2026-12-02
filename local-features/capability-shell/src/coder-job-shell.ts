type ExecutionState = 'queued' | 'running' | 'uncertain' | 'interrupted' | 'completed' | 'failed' | 'canceled';

export interface CoderJobClient {
  (operation: 'submit', input: { targetThreadId: string; requestKey: string; instruction: string; dispatchOnly: boolean }): Promise<{ jobId: string; duplicate: boolean } | { legacy: true }>;
  (operation: 'watch', input: { targetThreadId: string; commandId?: string }): Promise<
    { commandId: string; state: ExecutionState; report?: string } | { legacy: boolean }>;
  /** 展示投影：给人看的最近若干条，不作为状态机判定依据。 */
  (operation: 'list'): Promise<Array<{ jobId: string; targetThreadId: string; state: ExecutionState }>>;
  /**
   * 挂起判定的权威口径（ADR-0019）：本条收件线程「还会收到一次唤醒」的工单。
   *
   * 与 `list` 分开是因为两者回答不同问题：`list` 是面板上显示什么，
   * `undelivered` 是这条会话还算不算「没做完」。口径由账本一处定义，
   * feature 不自己按状态枚举另算一遍。
   */
  (operation: 'undelivered'): Promise<Array<{ jobId: string; state: ExecutionState }>>;
}

export function describeDispatch(threadId: string, command: { commandId: string; state: ExecutionState; report?: string }): string {
  const identity = `threadId=${threadId} commandId=${command.commandId}`;
  if (command.state === 'queued' || command.state === 'running') return `monitoring ${identity}；重要事件将自动通知，可继续工作。`;
  const reason = { completed: 'completed', failed: 'execution_failed', canceled: 'execution_cancelled', uncertain: 'execution_interrupted', interrupted: 'execution_interrupted' }[command.state];
  return `observed ${identity} reason=${reason}\n${command.report || '执行已中断，无法确认完成。请查看线程和已留下的结果，不要直接重发。'}`;
}
