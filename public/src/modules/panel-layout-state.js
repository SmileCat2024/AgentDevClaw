// 面板布局状态 owner。本域唯一的状态键 featurePanelWidth 是纯模块状态，不经桥
// 读写，初值写在这里；域内没有桥键，因此不需要 claim。
const state = {
  featurePanelWidth: 460,
};

export function getFeaturePanelWidth() {
  return state.featurePanelWidth;
}

export function setFeaturePanelWidth(value) {
  state.featurePanelWidth = value;
}
