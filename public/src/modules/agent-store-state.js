// ESM owner for app-core agent-store mutable slots. Classic functions keep
// using the accessors until they migrate; claim absorbs their early writes.
//
// 初值分两类：allAgents / focusedAgentId / readOnlyMode 仍在桥上，初值来自 app-core.js
// 的注册行，claim 吸收 classic 相的早写；其余键是纯模块状态，不经桥读写，初值写在
// 本文件的声明里。
export let allAgents;
export let focusedAgentId;
export let readOnlyMode;
export let loadAgentsInFlight = null;
export let lastAgentListRefreshAt = 0;
export let lastCallStateRefreshAt = 0;
export let expandedProjectIds = new Set();

window.KernelState.claim('agent-store', {
  get(key) {
    switch (key) {
      case 'allAgents': return allAgents;
      case 'focusedAgentId': return focusedAgentId;
      case 'readOnlyMode': return readOnlyMode;
    }
  },
  set(key, value) {
    switch (key) {
      case 'allAgents': allAgents = value; break;
      case 'focusedAgentId': focusedAgentId = value; break;
      case 'readOnlyMode': readOnlyMode = value; break;
    }
  },
});

export const setAllAgents = (value) => { allAgents = value; };
export const setFocusedAgentId = (value) => { focusedAgentId = value; };
export const setReadOnlyMode = (value) => { readOnlyMode = value; };
export const setLoadAgentsInFlight = (value) => { loadAgentsInFlight = value; };
export const setLastAgentListRefreshAt = (value) => { lastAgentListRefreshAt = value; };
export const setLastCallStateRefreshAt = (value) => { lastCallStateRefreshAt = value; };
export const setExpandedProjectIds = (value) => { expandedProjectIds = value; };
