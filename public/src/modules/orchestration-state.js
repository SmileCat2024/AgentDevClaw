// ESM owner for orchestration mutable slots. Existing switch/navigation
// functions remain classic and keep using the window accessors until migrated.
//
// 初值归属（ESM 收敛步骤 2）：_chatLoadingSession / _navigationGuardEpoch /
// _pendingSessionNavigation / _restoredScrollTop / pendingSwitchSerial /
// pendingSwitchTarget 已无生产消费方经桥读写，app-core 的注册行已删除，它们也
// 不再出现在下方 claim 的分支里——初值写在这里，与撤桥前注册行逐个一致。
// 仍上桥的两键（currentRuntimeAgentId / _switchEpoch）初值来自 app-core 的注册行。
// _chatLoadingTimeout 更早即为 ESM 唯一持有，从未上桥。
export let currentRuntimeAgentId;
export let _switchEpoch;
export let pendingSwitchTarget = null;   // { runtimeId, serial, source, navEpoch }
export let pendingSwitchSerial = 0;      // monotonically increasing
export let _navigationGuardEpoch = 0;
export let _pendingSessionNavigation = null;
export let _chatLoadingSession = false;  // true while waiting for a just-opened session's messages to arrive
export let _chatLoadingTimeout = null;
export let _restoredScrollTop = null;    // set by restoreRuntimeFromCache, consumed by switchAgent

window.KernelState.claim('orchestration', {
  get(key) {
    switch (key) {
      case 'currentRuntimeAgentId': return currentRuntimeAgentId;
      case '_switchEpoch': return _switchEpoch;
    }
  },
  set(key, value) {
    switch (key) {
      case 'currentRuntimeAgentId': currentRuntimeAgentId = value; break;
      case '_switchEpoch': _switchEpoch = value; break;
    }
  },
});

export const setCurrentRuntimeAgentId = (value) => { currentRuntimeAgentId = value; };
export const setSwitchEpoch = (value) => { _switchEpoch = value; };
export const setPendingSwitchTarget = (value) => { pendingSwitchTarget = value; };
export const setPendingSwitchSerial = (value) => { pendingSwitchSerial = value; };
export const setNavigationGuardEpoch = (value) => { _navigationGuardEpoch = value; };
export const setPendingSessionNavigation = (value) => { _pendingSessionNavigation = value; };
export const setChatLoadingSession = (value) => { _chatLoadingSession = value; };
export const setChatLoadingTimeout = (value) => { _chatLoadingTimeout = value; };
export const setRestoredScrollTop = (value) => { _restoredScrollTop = value; };
