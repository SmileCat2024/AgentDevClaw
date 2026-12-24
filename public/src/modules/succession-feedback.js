/**
 * succession-feedback.js — 手动接续的统一 toast 反馈（JavaScript 侧单点）
 *
 * 所有手动接续入口（右键总结/summary、/trim、精简页）都经
 * `createCompactedResumeSession` 提交，由该调用经 `host.feedback` 消费本模块，
 * 各入口不再各自写 toast 或 alert（ADR-0078）：
 *   - 加载中：按类型「正在总结会话历史…」/「正在精简会话…」；
 *   - 成功：「会话总结完成」/「精简完成」；归档失败时改报错误并附原因；
 *   - 失败：「总结失败」/「精简失败」+ 原始错误；未确认/中断沿用顶栏同一措辞。
 *
 * 自动接续不走这里：过程零 toast（ADR-0040 决策 6），失败由 thread-store 经
 * 线程状态变化提示一次；手动失败已由本模块提示，不重复（见 manual-thread-handoff
 * 的失败通知标记）。
 *
 * ClawToast 走 `window.ClawToast` 晚绑定（与 thread-store 的同一约定）：本模块
 * 被 thread-store 的恢复路径引入，静态 import toast-notify 会在模块求值期重写
 * `window.ClawToast`，冲掉加载前注入的替身（standalone 装载 thread-store 的
 * 用例因此失灵）。
 */
import { getCurrentLanguage } from './i18n-environment-state.js';

function toastShow(options) {
  window.ClawToast?.show?.(options);
}

function toastUpdate(id, changes) {
  window.ClawToast?.update?.(id, changes);
}

function labels(kind) {
  const zh = getCurrentLanguage() === 'zh';
  if (kind === 'trim') {
    return {
      loading: zh ? '正在精简会话…' : 'Trimming session…',
      success: zh ? '精简完成' : 'Trim completed',
      failure: zh ? '精简失败' : 'Trim failed',
      archiveFailed: zh ? '精简完成，但原会话归档失败' : 'Trim completed, but archiving the original failed',
    };
  }
  return {
    loading: zh ? '正在总结会话历史…' : 'Summarizing session history…',
    success: zh ? '会话总结完成' : 'Session summary completed',
    failure: zh ? '总结失败' : 'Summary failed',
    archiveFailed: zh ? '总结完成，但原会话归档失败' : 'Summary completed, but archiving the original failed',
  };
}

/**
 * 一次手动接续操作的提示句柄。`kind`：'summary'（默认）或 'trim'。
 * @param {string} operationId 操作身份（toast id 与请求共用）
 * @param {'summary'|'trim'} [kind]
 */
export function createManualSuccessionFeedback(operationId, kind = 'summary') {
  const toastId = `succession-${operationId}`;
  return {
    begin() {
      toastShow({ id: toastId, title: labels(kind).loading, status: 'loading' });
    },
    settle(result) {
      const copy = labels(kind);
      const archiveFailed = result?.archive?.requested === true && result.archive.succeeded === false;
      if (archiveFailed) {
        toastUpdate(toastId, {
          status: 'error',
          title: copy.archiveFailed,
          description: result?.archive?.error || '',
        });
        return;
      }
      toastUpdate(toastId, { status: 'success', title: copy.success });
    },
    fail(error) {
      const zh = getCurrentLanguage() === 'zh';
      const copy = labels(kind);
      const code = error?.code || '';
      // 与 top bar 手动接续文案同源，避免同一状态两处措辞不同。
      const title = code === 'handoff_check_paused' ? (zh ? '接续结果尚未确认' : 'Handoff outcome not confirmed')
        : code === 'handoff_interrupted' ? (zh ? '接续因服务重启中断' : 'Handoff interrupted by service restart')
          : copy.failure;
      toastUpdate(toastId, {
        status: 'error',
        title,
        description: error?.message || String(error),
      });
    },
  };
}
