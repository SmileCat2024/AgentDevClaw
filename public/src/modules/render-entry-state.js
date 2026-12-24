// ESM owner for render-entry mutable slots. Render functions and their
// initialization stay in classic files; this module only claims storage.
//
// 初值分两类：activeFeaturePanel 仍在桥上，初值来自 app-core.js 的注册行，claim
// 吸收 classic 相的早写；其余键是纯模块状态，不经桥读写，初值写在本文件的声明里。
export let activeFeaturePanel;
export let currentWorkspaceTab = null;
export let shouldAnimateWorkspaceSurface = true;
export let lastRenderedWorkspaceHtml = '';
// 编程小助手首页会话快照（工单 002）：上次渲染时各会话的易变字段签名，供
// renderCurrentMainView 工作空间分支裁决「就地更新 vs 整页重建」。生命周期与
// lastRenderedWorkspaceHtml 完全一致——setLastRenderedWorkspaceHtml 的每一个
// 失效点（写入新值或清空）都同步清空快照，重建 / 就地更新路径随后采纳新快照。
export let lastWorkspaceSessionSnapshot;
export let lastRenderedWorkspaceScrollKey = '';
export let workspaceSurfaceScrollSaveRaf = 0;
export let _lastRenderedChatSig = '';
export let currentWorkspaceArtifactDetail = null;
export let currentWorkspaceDocsetDetail = null;
export let currentProjectDocsetOpen = false;
export let currentProjectRequirementEdit = null;
export let currentProjectDocsetPage = 'requirement';
export let unitModePreferences = {};

window.KernelState.claim('render-entry', {
  get(key) {
    switch (key) {
      case 'activeFeaturePanel': return activeFeaturePanel;
    }
  },
  set(key, value) {
    switch (key) {
      case 'activeFeaturePanel': activeFeaturePanel = value; break;
    }
  },
});

export const setActiveFeaturePanel = (value) => { activeFeaturePanel = value; };
export const setCurrentWorkspaceTab = (value) => { currentWorkspaceTab = value; };
export const setShouldAnimateWorkspaceSurface = (value) => { shouldAnimateWorkspaceSurface = value; };
export const setLastRenderedWorkspaceHtml = (value) => {
  lastRenderedWorkspaceHtml = value;
  // 缓存与会话快照同生命周期：缓存一失效（写入新值或清空）快照即作废，
  // 由重建 / 就地更新路径重新采纳（见 ph-home-live-update.js）。
  lastWorkspaceSessionSnapshot = null;
};
export const setLastWorkspaceSessionSnapshot = (value) => { lastWorkspaceSessionSnapshot = value; };
export const setLastRenderedWorkspaceScrollKey = (value) => { lastRenderedWorkspaceScrollKey = value; };
export const setWorkspaceSurfaceScrollSaveRaf = (value) => { workspaceSurfaceScrollSaveRaf = value; };
export const setLastRenderedChatSig = (value) => { _lastRenderedChatSig = value; };
export const setCurrentWorkspaceArtifactDetail = (value) => { currentWorkspaceArtifactDetail = value; };
export const setCurrentWorkspaceDocsetDetail = (value) => { currentWorkspaceDocsetDetail = value; };
export const setCurrentProjectDocsetOpen = (value) => { currentProjectDocsetOpen = value; };
export const setCurrentProjectRequirementEdit = (value) => { currentProjectRequirementEdit = value; };
export const setCurrentProjectDocsetPage = (value) => { currentProjectDocsetPage = value; };
export const setUnitModePreferences = (value) => { unitModePreferences = value; };
