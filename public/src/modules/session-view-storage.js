/**
 * ESM owner for the session-view compatibility storage keys.
 *
 * app-core registers the original values before deferred modules run. Claiming
 * this domain absorbs those exact values; it deliberately does not initialize,
 * normalize, or clone them. The window accessors remain the compatibility
 * surface for classic readers and writers until their consumers migrate.
 */
// 初值分两类：currentHookInspector 及其签名、currentOverviewSignature、
// currentTodoPlanSignature 仍在桥上，初值来自 app-core.js 的注册行，claim 吸收
// classic 相的早写；其余键是纯模块状态，不经桥读写，初值写在本文件的声明里
// （都是独立字面量，没有跨文件共享的引用）。
let currentMessages = [];
let currentInputRequests = [];
let toolRenderConfigs = {};
let TOOL_NAMES = {};
let currentHookInspector;
let currentHookInspectorSignature;
let currentOverviewSnapshot = {
  updatedAt: 0,
  context: {
    messageCount: 0,
    charCount: 0,
    toolCallCount: 0,
    turnCount: 0,
  },
  usageStats: {
    totalUsage: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
    calls: [],
    totalRequests: 0,
    totalCacheHitRequests: 0,
  },
};
let currentOverviewSignature;
let currentTodoPlan = {
  feature: 'todo',
  updatedAt: 0,
  counter: 0,
  tasks: [],
  summary: { total: 0, pending: 0, inProgress: 0, completed: 0, cancelled: 0, blocked: 0 },
};
let currentTodoPlanSignature;

window.KernelState.claim('session-view-storage', {
  get(key) {
    switch (key) {
      case 'currentHookInspector': return currentHookInspector;
      case 'currentHookInspectorSignature': return currentHookInspectorSignature;
      case 'currentOverviewSignature': return currentOverviewSignature;
      case 'currentTodoPlanSignature': return currentTodoPlanSignature;
    }
  },
  set(key, value) {
    switch (key) {
      case 'currentHookInspector': currentHookInspector = value; break;
      case 'currentHookInspectorSignature': currentHookInspectorSignature = value; break;
      case 'currentOverviewSignature': currentOverviewSignature = value; break;
      case 'currentTodoPlanSignature': currentTodoPlanSignature = value; break;
    }
  },
});

export {
  currentMessages,
  currentInputRequests,
  toolRenderConfigs,
  TOOL_NAMES,
  currentHookInspector,
  currentHookInspectorSignature,
  currentOverviewSnapshot,
  currentOverviewSignature,
  currentTodoPlan,
  currentTodoPlanSignature,
};

export const setCurrentMessages = (value) => { currentMessages = value; };
export const setCurrentInputRequests = (value) => { currentInputRequests = value; };
export const setToolRenderConfigs = (value) => { toolRenderConfigs = value; };
export const setToolNames = (value) => { TOOL_NAMES = value; };
export const setCurrentHookInspector = (value) => { currentHookInspector = value; };
export const setCurrentHookInspectorSignature = (value) => { currentHookInspectorSignature = value; };
export const setCurrentOverviewSnapshot = (value) => { currentOverviewSnapshot = value; };
export const setCurrentOverviewSignature = (value) => { currentOverviewSignature = value; };
export const setCurrentTodoPlan = (value) => { currentTodoPlan = value; };
export const setCurrentTodoPlanSignature = (value) => { currentTodoPlanSignature = value; };
