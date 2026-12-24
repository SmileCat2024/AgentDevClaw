/**
 * p2-w2-3a-call-elapsed-state.js — 上次对话结束时间状态 owner（P2 第二波 3a）。
 *
 * 域：`input-call-elapsed`。唯一状态 `lastCallFinishTime`（毫秒时间戳，
 * 0 = 本轮还没有结束时间）。
 *
 * 逐键消费证据（grep public/，排除定义方）：
 *   - `lastCallFinishTime` ← persistent-input.js 的 `_renderLastCallElapsed`
 *     （1s tick 读取）与 `resetCallElapsedForSwitch`（会话切换归零）、
 *     runtime-status.js（call.finish 写入时间戳）、app-ui.js（输入面胶囊可读性
 *     判定）。全部消费方都经本模块的活绑定与 setter 读写，不在 window 上注册。
 *
 * 同一域内 `_runCapsuleStartAt` / `_runCapsuleStartConfirmed` 未迁：它们只有
 * 本域读者（`_renderLastCallElapsed` 与 reset），零跨文件消费面，按配方
 * 「消费面为零 → 保持模块私有」留在 classic 文件里。
 */

export let lastCallFinishTime = 0;

export const setLastCallFinishTime = (value) => { lastCallFinishTime = value; };

/** 语义 clear：会话切换/无焦点时把结束时间归零（与 resetCallElapsedForSwitch 同语义）。 */
export const clearLastCallFinishTime = () => { lastCallFinishTime = 0; };

// 状态键不在 window 上注册：消费方（persistent-input / runtime-status / app-ui）
// 都经本模块的活绑定与 setter 读写。
