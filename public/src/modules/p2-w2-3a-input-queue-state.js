/**
 * p2-w2-3a-input-queue-state.js — 输入面排队投影状态 owner（P2 第二波 3a）。
 *
 * 域：`input-queue`。owner 唯一物理持有方是这里的模块绑定（`export let` 是
 * 活绑定：ESM 消费方 import 后读到的是当前值），消费者一律经具名 import 读写；
 * 这些状态键不在 window 上注册。
 *
 * 逐键消费证据（grep public/，排除定义方；详见批次交付报告）：
 *   - `_pendingQueuedCount` ← input-composer.js（readInputSurfaceModeState）、
 *     runtime-status.js（call.finish / step_start 归零）
 *   - `_queuedTexts`         ← input-composer.js（readInputSurfaceModeState）、
 *     runtime-status.js
 *   - `_localQueuedInputPending` ← input-composer.js（readInputSurfaceModeState）
 *   - `_lastQueueBubbleSignature` ← input-composer.js（detachTransientInputContent
 *     清理气泡后重置签名，跨文件写）
 *   - `_queuedProjectionRuntimeId` ← persistent-input.js 的
 *     `rebindQueueProjectionForRuntime` 与 p2-w2-3a-queue-projection.js 的写入
 *     路径共享同一归属判定
 *
 * 函数键（`_renderQueueBubbles` 等 behavior 桥键）也落在这个域的 owner 里：
 * 域内既持有状态也持有本域 API 引用，避免状态与 API 分属两个 claim。
 */

export let pendingQueuedCount = 0;
export let queuedTexts = [];
export let localQueuedInputPending = false;
export let lastQueueBubbleSignature = '';
export let queuedProjectionRuntimeId = null;

export const setPendingQueuedCount = (value) => { pendingQueuedCount = value; };
export const setQueuedTexts = (value) => { queuedTexts = value; };
export const setLocalQueuedInputPending = (value) => { localQueuedInputPending = value; };
export const setLastQueueBubbleSignature = (value) => { lastQueueBubbleSignature = value; };
export const setQueuedProjectionRuntimeId = (value) => { queuedProjectionRuntimeId = value; };

/**
 * 队列投影清空（语义 clear）：气泡文本、待发送计数、本地乐观态与渲染签名
 * 一起归零。**不动** `queuedProjectionRuntimeId`——投影归属身份（哪个 runtime
 * 的队列）由调用方按会话切换自行重绑，清空不等同于换绑。
 */
export const clearQueuedInputProjection = () => {
  pendingQueuedCount = 0;
  queuedTexts = [];
  localQueuedInputPending = false;
  lastQueueBubbleSignature = '';
};

// 认领后补注册的函数键（behavior 桥键）落这里：它们与状态同域，但不需要
// typed setter（值是函数引用，原样转发）。
const apiKeys = new Map();

window.KernelState.claim('input-queue', {
  get(key) {
    return apiKeys.get(key);
  },
  set(key, value) {
    apiKeys.set(key, value);
  },
});
