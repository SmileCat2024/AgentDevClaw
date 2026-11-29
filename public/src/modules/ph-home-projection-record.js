/**
 * ph-home-projection-record.js — PH 首页投影记录槽（工单 002）。
 *
 * renderCurrentMainView 工作空间分支「就地更新 vs 整页重建」的裁决输入：
 * PH 首页每次投影（session-list-render 的编程小助手分支）在这里发布一份
 * { kind, agentId, lang, structureSig, items } 记录（整体结构签名 + 逐条
 * 会话易变签名），由渲染入口在同一同步块内取走裁决或采纳为会话快照。
 *
 * 槽是单次渲染的交接点：任何会话列表渲染开始时先重置，PH 分支产出主列表
 * HTML 时发布——采纳（adopt）因此总能如实反映「上一次渲染是否为 PH 首页」，
 * 非 PH 渲染采纳到 null 即清快照、走保守整页重建。
 *
 * 独立成模块的原因：记录的发布方（session-list-render）与采纳方
 * （app-ui / ph-project-actions）分属不同依赖方向，槽内聚在此可避免
 * session-list-render ⇄ ph-project-actions 的静态环。
 */

import { setLastWorkspaceSessionSnapshot } from './render-entry-state.js';

let _record = null;

/** 发布本轮投影记录（PH 首页分支产出主列表 HTML 时调用）。 */
export function publishPhHomeProjectionRecord(record) {
  _record = record;
}

/** 重置记录槽（每次会话列表渲染开始时调用；非 PH 渲染保持 null）。 */
export function resetPhHomeProjectionRecord() {
  _record = null;
}

/** 取走当前投影记录（读后清空；供渲染入口裁决与快照采纳）。 */
export function takePhHomeProjectionRecord() {
  const record = _record;
  _record = null;
  return record;
}

/** 非破坏性读取当前投影记录（裁决先行：拒绝时记录留槽给回退重建的采纳）。 */
export function peekPhHomeProjectionRecord() {
  return _record;
}

/**
 * 采纳当前投影记录为会话快照（render-entry-state）：整页重建 / 列表原地
 * 落地后调用——容器内容与本轮投影一一对应，快照从此描述容器现状；非 PH
 * 渲染记录为 null，采纳即清快照（保守）。
 */
export function adoptPhHomeRenderRecord() {
  setLastWorkspaceSessionSnapshot(takePhHomeProjectionRecord());
}
