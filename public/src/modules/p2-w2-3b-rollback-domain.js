/**
 * p2-w2-3b-rollback-domain.js — 部分压缩 / 回退对话框域 owner（P2 第二波 3b）。
 *
 * 域：`rollback-dialog`。本模块是五个跨文件状态键的**唯一物理持有方**（活绑定 +
 * setter），并持有「部分压缩记账」这一支（存储键拼装、开始时间读写、状态清理）。
 * 对话框装配、运行期回退编排与 toast 文案在 rollback-dialog-runtime.js。
 *
 * 零桥键：全部状态与函数都只经具名 import 消费——
 *   - `rollbackDialogOpen` / `partialCompactInFlight` / `partialCompactRuntimeId` /
 *     `compactTimerInterval` / `partialCompactContextKey` ← input-render /
 *     input-composer / app-main（后两者读活绑定，写经 setter）；
 *   - `readPartialCompactStartedAt` / `writePartialCompactStartedAt` ← input-render /
 *     rollback-dialog-runtime；
 *   - `clearPartialCompactState` ← app-main。
 *   `getPartialCompactStorageKey` / `clearPartialCompactStartedAt` 零跨文件消费方，
 *   保持模块私有。
 */

// ── 状态（唯一真相源；域内逻辑直读直写，不再经 window）──────────────────

export let partialCompactInFlight = false;
export let partialCompactRuntimeId = null;
export let partialCompactContextKey = null;
export let compactTimerInterval = null;
export let rollbackDialogOpen = false;

export const setPartialCompactInFlight = (value) => { partialCompactInFlight = value; };
export const setPartialCompactRuntimeId = (value) => { partialCompactRuntimeId = value; };
export const setPartialCompactContextKey = (value) => { partialCompactContextKey = value; };
export const setCompactTimerInterval = (value) => { compactTimerInterval = value; };
export const setRollbackDialogOpen = (value) => { rollbackDialogOpen = value; };

// ── 部分压缩记账（存储键拼装 / 开始时间读写 / 状态清理）─────────────────────

// 存储键拼装：零跨文件消费方（只服务本模块的开始时间读写与清理），模块私有。
function getPartialCompactStorageKey(contextKey = window._getSessionInputCacheKey()) {
  return contextKey ? `agentdev-partial-compact-start:${contextKey}` : '';
}

export function readPartialCompactStartedAt(contextKey = window._getSessionInputCacheKey()) {
  const storageKey = getPartialCompactStorageKey(contextKey);
  if (!storageKey) return null;
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const startedAt = Number(raw);
    return Number.isFinite(startedAt) ? startedAt : null;
  } catch {
    return null;
  }
}

export function writePartialCompactStartedAt(startedAt, contextKey = window._getSessionInputCacheKey()) {
  const storageKey = getPartialCompactStorageKey(contextKey);
  if (!storageKey || !Number.isFinite(startedAt)) return;
  try {
    sessionStorage.setItem(storageKey, String(startedAt));
  } catch {
    // 存储不可用（隐私模式 / 配额）不是错误：开始时间只是展示用时长，缺失时
    // 渲染路径按「从当前时刻起算」补齐（原实现同样静默忽略）。
  }
}

function clearPartialCompactStartedAt(contextKey = partialCompactContextKey || window._getSessionInputCacheKey()) {
  const storageKey = getPartialCompactStorageKey(contextKey);
  if (!storageKey) return;
  try {
    sessionStorage.removeItem(storageKey);
  } catch {
    // 同上：清理失败不影响状态归零本身。
  }
}

/**
 * 压缩结束（成功 / 失败 / 会话切走）的状态归零：清在飞标志、runtime 归属、
 * 上下文键与计时器，并抹掉持久化的开始时间。跨上下文键的迟到清理只处理自己
 * 那一份，不得清掉已切到新会话的压缩态。
 *
 * 「发起压缩的 SessionView」自判语义原样保留：`ownsCurrentView` 为真时才声明
 * 输入面变更——旧 lease 的结束不重渲染新会话输入面。
 */
export function clearPartialCompactState(contextKey = partialCompactContextKey || window._getSessionInputCacheKey()) {
  if (partialCompactContextKey && contextKey !== partialCompactContextKey) return;
  const ownsCurrentView = !partialCompactContextKey
    || partialCompactContextKey === window._getSessionInputCacheKey();
  partialCompactInFlight = false;
  partialCompactRuntimeId = null;
  partialCompactContextKey = null;
  if (compactTimerInterval) {
    clearInterval(compactTimerInterval);
    compactTimerInterval = null;
  }
  clearPartialCompactStartedAt(contextKey);
  // 桥接期：notifyInputSurfaceChanged 定义于 input-render（classic 输入面批次
  // 收敛时改 import）；原实现就是无守卫直调。
  if (ownsCurrentView) window.notifyInputSurfaceChanged();
}
