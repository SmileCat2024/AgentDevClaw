// 面板布局状态 owner。本域唯一的状态键 featurePanelWidth 已无生产消费方经桥读写，
// 初值按 ESM 收敛步骤 2 搬到这里（与撤桥前 app-core 注册行的 460 一致），
// 因此本域不再有桥键，claim 已整体删除。
const state = {
  featurePanelWidth: 460,
};

export function getFeaturePanelWidth() {
  return state.featurePanelWidth;
}

export function setFeaturePanelWidth(value) {
  state.featurePanelWidth = value;
}
