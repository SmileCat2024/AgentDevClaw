/**
 * Attempt Loop — 摘要类变换的重试循环（ADR-0077 D4）
 *
 * 摘要 / 精简+摘要共用一份重试语义，避免两份几乎逐行相同的循环各自漂移：
 *   - 次数钳制到 1–5，缺省 3；
 *   - 每次尝试独立 AbortController + deadline：超时只中止当前尝试，不剥夺后续
 *     尝试的预算（对标 react-loop 每步 LLM 调用各自持有完整 deadline）；
 *   - caller 级 signal 立即中止全部尝试并原样传播其原因；
 *   - 逐次失败告警，全部失败后抛最后一次错误。
 */

export async function runAttempts({
  attempts,
  timeoutMs,
  signal = null,
  label = 'Attempt',
  logTag = '',
  fallbackMessage = 'Unknown attempt failure',
  onFailure = null,
  runAttempt,
}) {
  const total = Number.isFinite(attempts) ? Math.max(1, Math.min(5, Number(attempts))) : 3;

  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    abortFromCaller();
  } else if (signal) {
    signal.addEventListener('abort', abortFromCaller, { once: true });
  }

  try {
    let lastFailure = null;
    for (let attempt = 1; attempt <= total; attempt += 1) {
      if (controller.signal.aborted) {
        throw controller.signal.reason || new DOMException('Aborted', 'AbortError');
      }
      const attemptSignal = new AbortController();
      const abortAttemptFromCaller = () => attemptSignal.abort(controller.signal.reason);
      controller.signal.addEventListener('abort', abortAttemptFromCaller, { once: true });
      const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
          attemptSignal.abort(new Error(`${label} attempt ${attempt}/${total} timed out after ${timeoutMs}ms`));
        }, timeoutMs)
        : null;
      try {
        return await runAttempt(attemptSignal.signal, attempt);
      } catch (error) {
        // caller 级中止直接传播；attempt 自身超时属于本次尝试失败，进入重试。
        if (controller.signal.aborted) throw error;
        lastFailure = error;
        if (typeof onFailure === 'function') {
          onFailure(error, { attempt, attempts: total });
        } else if (logTag) {
          console.warn(`[${logTag}] attempt ${attempt}/${total} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        if (timer) clearTimeout(timer);
        controller.signal.removeEventListener('abort', abortAttemptFromCaller);
      }
    }
    throw lastFailure instanceof Error ? lastFailure : new Error(String(lastFailure || fallbackMessage));
  } finally {
    signal?.removeEventListener('abort', abortFromCaller);
  }
}
