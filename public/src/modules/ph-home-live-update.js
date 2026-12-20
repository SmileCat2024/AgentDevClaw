/**
 * ph-home-live-update.js — 编程小助手首页易变字段就地更新（工单 002）。
 *
 * 链路背景：停在 PH 首页时，后台对话每次落盘都会经轮询触发
 * renderCurrentMainView 工作空间分支。修复前任何预览更新都走「整页
 * innerHTML 重建」，悬浮吸顶条（chat-scroll.syncProjectBarPinned）随之
 * 重放放大动画；conversation-export 的实时预览放大了这一可见成本。
 *
 * 三条行为规则（裁决点在 app-ui 的 renderCurrentMainView 工作空间分支）：
 *   R1 条挂载即定型 —— 悬浮条形态由挂载后的滚动位置直接确定，定型期的
 *      class 应用不播过渡动画（见 chat-scroll.js 的 settle 窗口）；
 *   R2 易变字段就地更新 —— 仅会话卡内易变字段（预览 / 标题 / 徽标 /
 *      时间指示器 / token bar 等）变化时，只替换对应卡片的易变节点，
 *      不重建表面；
 *   R3 结构变化才整页重建 —— 结构面（分区、目标、导航、页签计数、
 *      多选、搜索等）变化或裁决不成立时，回退既有整页重建路径。
 *   搜索态 / 主题态零写入采纳（工单 003，R2/R3 之间的第三种裁决结果）：
 *      searchSig / topicsSig 单独变化时容器已由各自的 DOM 局部更新链同步，
 *      零写入推进缓存与快照。
 *   会话列表区局部刷新（tryPhHomeListRefresh，整页重建前的第二级裁决）：
 *      骨架（chromeSig：目标 / 导航 / 模型 / 多选 / 排序…）没变、只有会话
 *      列表区变了（排序换位 / 新增 / 归档 / 页签计数）时，只替换页签计数
 *      徽标与 main / archived 列表面板，不整页重建——banner 里的目录 / 项目
 *      下拉、悬停子菜单与搜索输入框得以存活。
 *
 * 裁决输入是 session-list-render.js 在 PH 首页投影时发布的记录：
 *   { kind, agentId, lang, searchSig, topicsSig, chromeSig, structureSig,
 *     items[{ id, nsId, type, opts, session, volatileSig }] }。searchSig
 *     （工单 003）与 topicsSig 独立于 structureSig：搜索面板与主题面板由 DOM
 *     局部更新维护，其一致性由容器守卫兜底。chromeSig 是 structureSig 去掉
 *     列表区（counts / items）后的骨架部分。
 * 本模块负责比较（diff）、DOM 应用（apply）与编排（try），并维护
 * render-entry-state 的渲染缓存 / 会话快照一致性。
 *
 * 缓存不变量（对 app-ui 去重与快照采纳的契约）：
 *   - 容器语义 == lastRenderedWorkspaceHtml；就地更新成功时由本模块把
 *     缓存推进到新 HTML 并采纳新快照；
 *   - setLastRenderedWorkspaceHtml 的任何失效都会同步清空快照
 *     （render-entry-state），回退路径的整页重建随后重新采纳；
 *   - 快照记录只在本模块与 ph-home-projection-record.adoptPhHomeRenderRecord
 *     两处写入，均为「取走当轮投影记录」。
 */

import {
  lastWorkspaceSessionSnapshot,
  setLastRenderedWorkspaceHtml,
  setLastWorkspaceSessionSnapshot,
} from './render-entry-state.js';
import { renderPhSessionItemHtml } from './session-list-render.js';
import { peekPhHomeProjectionRecord, takePhHomeProjectionRecord } from './ph-home-projection-record.js';

/**
 * 逐条比较两次 PH 首页投影（工单 002 R2/R3 的纯决策函数）：
 *   - 任一前置不成立（缺记录 / 非 PH 首页 / 结构签名不同 / 条目序列不同）
 *     → null（调用方回退整页重建）；
 *   - 仅易变签名不同的条目 → Map<index, freshItem>（就地更新清单）；
 *   - 完全一致 → null（无变化，调用方由 HTML 去重拦截，0 写入）。
 * 条目按数组下标对齐：两侧来自同一排序函数的相邻两次投影，顺序变化即
 * 结构变化（排序模式 / updatedAt 变化都会先体现在 structureSig）。
 */
export function diffPhHomeItems(prev, fresh) {
  if (!prev || !fresh) return null;
  if (prev.kind !== 'ph-home' || fresh.kind !== 'ph-home') return null;
  if (prev.structureSig !== fresh.structureSig) return null;
  if (!Array.isArray(prev.items) || !Array.isArray(fresh.items)) return null;
  if (prev.items.length !== fresh.items.length) return null;
  const changed = new Map();
  for (let i = 0; i < fresh.items.length; i++) {
    const oldItem = prev.items[i];
    const newItem = fresh.items[i];
    if (!oldItem || !newItem) return null;
    if (oldItem.id !== newItem.id || oldItem.nsId !== newItem.nsId || oldItem.type !== newItem.type) {
      return null;
    }
    if (oldItem.volatileSig !== newItem.volatileSig) {
      changed.set(i, newItem);
    }
  }
  return changed.size > 0 ? changed : null;
}

/** 会话卡的 DOM 寻址（data-prebuilt-session-id × data-prebuilt-session-agent-id）。 */
function _phCardSelector(item) {
  const esc = (value) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    ? CSS.escape(String(value))
    : String(value).replace(/[^\w-]/g, (ch) => '\\' + ch);
  return '.workspace-history-item[data-prebuilt-session-id="' + esc(item.id) + '"]'
    + '[data-prebuilt-session-agent-id="' + esc(item.nsId) + '"]';
}

/**
 * 就地换掉主列（workspace-history-main）的易变尾部：结构前缀（多选框）
 * 保留，从 title-row 起整体替换为fresh 卡片的对应节点。fresh 节点来自
 * 离线 template，appendChild 即移动（真实 DOM 语义）。
 */
function _swapVolatileTail(oldMain, freshMain) {
  const oldChildren = Array.prototype.slice.call(oldMain.children);
  const freshChildren = Array.prototype.slice.call(freshMain.children);
  const anchorIndex = (nodes) => nodes.findIndex(
    (node) => node.classList && node.classList.contains('workspace-history-title-row'));
  const oldIdx = anchorIndex(oldChildren);
  const freshIdx = anchorIndex(freshChildren);
  if (oldIdx < 0 || freshIdx < 0) return false;
  for (let i = oldChildren.length - 1; i >= oldIdx; i--) oldChildren[i].remove();
  for (let i = freshIdx; i < freshChildren.length; i++) oldMain.appendChild(freshChildren[i]);
  return true;
}

/**
 * 把易变更新清单应用到当前容器（工单 002 R2 的 DOM 面）。任一条目寻址
 * 不到、焦点在卡内（如正在双击编辑标题）、或节点结构不符合预期时返回
 * blocked —— 调用方回退整页重建（幂等：已应用的条目会被重建产出同样的
 * 节点，不产生额外副作用）。
 */
export function applyPhHomeVolatileUpdates({ container, agent, changed }) {
  let applied = 0;
  for (const item of changed.values()) {
    const oldCard = container.querySelector(_phCardSelector(item));
    if (!oldCard) return { applied, blocked: true };
    const active = document.activeElement;
    if (active && typeof oldCard.contains === 'function' && oldCard.contains(active)) {
      return { applied, blocked: true };
    }
    const template = document.createElement('template');
    template.innerHTML = renderPhSessionItemHtml(agent, item.session, item.opts);
    const freshCard = template.content && template.content.firstElementChild;
    const freshMain = freshCard && freshCard.querySelector('.workspace-history-main');
    const oldMain = oldCard.querySelector('.workspace-history-main');
    if (!freshCard || !freshMain || !oldMain) return { applied, blocked: true };
    if (!_swapVolatileTail(oldMain, freshMain)) return { applied, blocked: true };
    applied += 1;
  }
  return { applied, blocked: false };
}

/**
 * 容器一致性守卫（工单 003 R-A）：搜索面板与主题面板是首页里仅有的两个
 * 「由 DOM 局部更新维护（ph-session-list 直接改写面板 innerHTML）、同时又
 * 出现在整页 HTML 里」的区域。就地更新会把缓存推进为 newHtml，必须先确认
 * newHtml 的这两个面板与容器里当前的逐字节一致，否则缓存会替容器说谎——
 * 之后的去重让一个过期面板无法自愈。不一致时拒绝就地更新（回退整页重建，
 * 即修复前的行为）。
 * 成本：仅在实际走就地路径的轮次解析一次整页 template；稳态下两条链路与
 * 整页渲染用同一个面板构造函数，两者相等。
 */
const DOM_MAINTAINED_PANEL_SELECTORS = ['.ph-search-panel', '.ph-topic-panel'];
function _domMaintainedPanelsConsistent(newHtml, container) {
  const template = document.createElement('template');
  template.innerHTML = newHtml;
  return DOM_MAINTAINED_PANEL_SELECTORS.every((selector) => {
    const freshPanel = template.content.querySelector(selector);
    const livePanel = container.querySelector(selector);
    return (freshPanel ? freshPanel.innerHTML : '') === (livePanel ? livePanel.innerHTML : '');
  });
}

/** 仅 DOM 局部更新维护的面板签名（searchSig / topicsSig）是否单独变化。 */
function _domMaintainedSigChanged(prev, fresh) {
  return prev.searchSig !== fresh.searchSig || prev.topicsSig !== fresh.topicsSig;
}

/**
 * 列表区骨架一致性：只比较整页 chrome（目标 / 导航 / 模型 / 多选 / 排序 /
 * 语言 / 开放会话卡…，chromeSig 由 session-list-render 与 structureSig 同一
 * 构造块发布）。相等 = 除会话列表区（页签计数徽标 + main/archived 列表面板）
 * 之外，整页骨架没有变化。
 */
function _phHomeChromeEqual(prev, fresh) {
  return typeof prev?.chromeSig === 'string'
    && typeof fresh?.chromeSig === 'string'
    && prev.chromeSig === fresh.chromeSig;
}

/**
 * 把 fresh 投影里的会话列表区写进当前容器：页签计数徽标（每个 tab 按钮的
 * innerHTML，按钮元素与 active 态保留）+ main / archived 两个列表面板
 * （面板元素与 active 态保留，innerHTML 换成 fresh 的产物）。主题面板不动
 * （由主题加载链路维护，换掉会让鼠标下方的卡片丢失 :hover）。骨架不对
 * （不是 PH 页签结构 / 两个面板不齐）返回 false，调用方回退整页重建。
 */
function _applyPhHomeListPanels(newHtml, container) {
  const liveTabsList = Array.from(container.querySelectorAll('.ph-session-tabs[data-tab-group]'));
  if (liveTabsList.length === 0) return false;
  const template = document.createElement('template');
  template.innerHTML = newHtml;
  const freshTabsList = Array.from(template.content.querySelectorAll('.ph-session-tabs[data-tab-group]'));
  let synced = 0;
  for (const liveTabs of liveTabsList) {
    const freshTabs = freshTabsList.find((el) => el.dataset.tabGroup === liveTabs.dataset.tabGroup);
    if (!freshTabs) continue;
    for (const liveTab of Array.from(liveTabs.querySelectorAll('.ph-session-tab'))) {
      const freshTab = Array.from(freshTabs.querySelectorAll('.ph-session-tab'))
        .find((el) => el.dataset.phTab === liveTab.dataset.phTab);
      if (freshTab) liveTab.innerHTML = freshTab.innerHTML;
    }
    const livePanels = liveTabs.querySelector('.ph-session-tab-panels');
    const freshPanels = freshTabs.querySelector('.ph-session-tab-panels');
    if (!livePanels || !freshPanels) continue;
    let replaced = 0;
    for (const panelName of ['main', 'archived']) {
      const selector = '.ph-session-tab-panel[data-ph-panel="' + panelName + '"]';
      const livePanel = livePanels.querySelector(selector);
      const freshPanel = freshPanels.querySelector(selector);
      if (!livePanel || !freshPanel) continue;
      livePanel.innerHTML = freshPanel.innerHTML;
      replaced += 1;
    }
    if (replaced === 2) synced += 1;
  }
  return synced > 0;
}

/**
 * 就地更新编排（工单 002 R2）：取走本轮投影记录，与快照比较；成立则
 * 应用到容器并推进渲染缓存 / 快照；不成立返回 false（app-ui 回退既有
 * 整页重建路径）。裁决先行（peek）：拒绝 / 应用受阻时记录留在槽内，回退
 * 重建的 adoptPhHomeRenderRecord 会消费它——快照簿记不因裁决失败而丢轮。
 *
 * 搜索态 / 主题态零写入采纳（工单 003）：查询词、主题面板内容只经 DOM 局部
 * 更新链改容器，数据未变而 searchSig / topicsSig 变化的轮询 diff 为空——
 * 此时容器已由链同步到新状态（面板同构造函数同状态，逐字节一致），零写入
 * 推进缓存与快照即可让去重接管；若拒绝就会整页重建并抢走搜索框焦点、换掉
 * 鼠标下方的主题卡片。面板不一致说明链没有同步（异常时序），仍回退整页
 * 重建自愈。
 */
export function tryPhHomeVolatileUpdate(agent, newHtml, container) {
  const fresh = peekPhHomeProjectionRecord();
  const prev = lastWorkspaceSessionSnapshot;
  const changed = diffPhHomeItems(prev, fresh);
  if (!changed) {
    if (prev && fresh
      && prev.structureSig === fresh.structureSig
      && _domMaintainedSigChanged(prev, fresh)
      && _domMaintainedPanelsConsistent(newHtml, container)) {
      takePhHomeProjectionRecord(); // 该记录已采纳为快照
      setLastRenderedWorkspaceHtml(newHtml);
      setLastWorkspaceSessionSnapshot(fresh);
      return true; // 容器未写：语义上已等于新 HTML（面板由各自的链维护）
    }
    return false;
  }
  if (!_domMaintainedPanelsConsistent(newHtml, container)) return false;
  const result = applyPhHomeVolatileUpdates({ container, agent, changed });
  if (result.blocked) return false;
  takePhHomeProjectionRecord(); // 清槽：该记录已采纳为快照
  // 缓存一致性：容器在语义上已等于新 HTML——未触碰的条目是「结构不变且
  // 数据相同」的确定性输出（逐字节稳定），易变条目已替换为新 HTML 的产物。
  setLastRenderedWorkspaceHtml(newHtml);
  setLastWorkspaceSessionSnapshot(fresh);
  return true;
}

/**
 * 第二级裁决：会话列表区局部刷新（整页重建前的最后一层）。
 *
 * 适用场景：整页骨架（chromeSig）没变、只有会话列表区变了——后台对话
 * 落盘把某张卡顶到列表前面（updatedAt 换位）、新建 / 归档 / 删除会话、
 * 页签计数变化……此时整页 innerHTML 重建会销毁 banner 里的目录 / 项目
 * 下拉（open 态丢失）、悬停子菜单锚点与搜索输入框；而这些变化只需要替换
 * 列表面板与页签计数徽标。裁决成立时只写这部分 DOM 并推进缓存 / 快照；
 * 不成立返回 false（app-ui 回退整页重建），记录留在槽内供回退重建采纳。
 *
 * 拒绝条件：缺上一轮快照或本轮记录 / 非 PH 首页 / 宿主不一致（agentId）/
 * 骨架签名变化 / DOM 局部维护面板（搜索 / 主题）与投影不一致 / 焦点在列表
 * 区内（如正在双击编辑标题）/ 容器不是 PH 页签结构。
 */
export function tryPhHomeListRefresh(agent, newHtml, container) {
  const fresh = peekPhHomeProjectionRecord();
  const prev = lastWorkspaceSessionSnapshot;
  if (!prev || !fresh) return false;
  if (prev.kind !== 'ph-home' || fresh.kind !== 'ph-home') return false;
  if (prev.agentId !== fresh.agentId) return false;
  if (!_phHomeChromeEqual(prev, fresh)) return false;
  // 结构签名没变：这是就地更新 / 零写入采纳的职责范围，不在这里重复裁决。
  if (prev.structureSig === fresh.structureSig) return false;
  if (!_domMaintainedPanelsConsistent(newHtml, container)) return false;
  const active = document.activeElement;
  if (active && typeof container.contains === 'function' && container.contains(active)
    && typeof active.closest === 'function' && active.closest('.feature-project-session-list')) {
    return false;
  }
  if (!_applyPhHomeListPanels(newHtml, container)) return false;
  takePhHomeProjectionRecord();
  setLastRenderedWorkspaceHtml(newHtml);
  setLastWorkspaceSessionSnapshot(fresh);
  // 列表分页哨兵随面板替换重建：重挂滚动自动加载观察器（与整页重建路径一致）。
  if (typeof window !== 'undefined' && typeof window.phSetupLoadMoreAutoScroll === 'function') {
    window.phSetupLoadMoreAutoScroll();
  }
  return true;
}
