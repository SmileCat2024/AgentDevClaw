type ExecutionState = 'queued' | 'running' | 'uncertain' | 'interrupted' | 'completed' | 'failed' | 'canceled';

/**
 * 追加指令的生效方式：工单执行中经会话输入队列在步骤边界并入（input），
 * 工单尚未开始时随工单一起下发（batch）。
 */
export type CoderSupplementMode = 'batch' | 'input';

/** 一条指令被并入目标线程上尚未结束的自有工单时的回执（不产生新工单）。 */
export interface CoderSupplementReceipt {
  appended: { supplementId: string; jobId: string; mode: CoderSupplementMode; duplicate: boolean };
}

export interface CoderJobClient {
  (operation: 'submit', input: { targetThreadId: string; requestKey: string; instruction: string; dispatchOnly: boolean }): Promise<
    { jobId: string; duplicate: boolean } | CoderSupplementReceipt | { legacy: true }>;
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

/**
 * 追加回执的模型可见文案。
 *
 * 首行与普通派发一样是 `key=value` 结构，模型可稳定解析；用 `appended` 前缀
 * 区分「这条指令并入了已有工单，没有新工单」。生效方式按 mode 写明，结果仍随
 * 所属工单通知。
 */
export function describeSupplement(
  threadId: string,
  appended: { supplementId: string; jobId: string; mode: CoderSupplementMode; duplicate: boolean },
  { dispatchOnly = false }: { dispatchOnly?: boolean } = {},
): string {
  const effect = appended.mode === 'input'
    ? '工单执行中，将在下一个步骤边界并入'
    : '工单尚未开始，将随工单一起下发';
  const lines = [
    `appended ${appended.supplementId} jobId=${appended.jobId} mode=${appended.mode} duplicate=${appended.duplicate}`,
    `追加指令：并入工单 ${appended.jobId}，没有新工单。${effect}；结果随该工单通知，不另开工单。`,
  ];
  if (appended.duplicate) lines.push('同键重试：此前已受理这条追加指令，本次没有重复追加。');
  lines.push(dispatchOnly
    ? 'dispatch-only：本轮不等待；结果出来后随该工单自动通知，需要立即等待可用 watch。'
    : describeDispatch(threadId, { commandId: appended.jobId, state: appended.mode === 'input' ? 'running' : 'queued' }));
  return lines.join('\n');
}

export function describeDispatch(threadId: string, command: { commandId: string; state: ExecutionState; report?: string }): string {
  const identity = `threadId=${threadId} commandId=${command.commandId}`;
  if (command.state === 'queued' || command.state === 'running') return `monitoring ${identity}；重要事件将自动通知，可继续工作。`;
  const reason = { completed: 'completed', failed: 'execution_failed', canceled: 'execution_cancelled', uncertain: 'execution_interrupted', interrupted: 'execution_interrupted' }[command.state];
  return `observed ${identity} reason=${reason}\n${command.report || '执行已中断，无法确认完成。请查看线程和已留下的结果，不要直接重发。'}`;
}
