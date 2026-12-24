/**
 * chat-scroll.js — Chat Scroll / Wheel 恢复模块（classic → ESM，P4 T2 批次）
 * 从 app-main.js 域 AC 提取；拆出日期：2026-07-04。
 *
 * 包含：
 *   - normalizeWheelDeltaY: wheel 事件 deltaY 归一化
 *   - canElementScrollVertically: 判断元素是否可纵向滚动
 *   - hasScrollableWheelTarget: 判断 wheel 目标链是否有可滚动元素
 *   - isChromeWithoutEdge: UA 检测（Chrome 非 Edge）
 *   - shouldUseManualWheelScroll: 是否需要手动 wheel 滚动补偿
 *   - markChatPageResumed: 标记页面恢复（Chrome wheel 恢复标记）
 *   - 事件监听器：wheel, touchmove, pointerdown, keydown, scroll (follow), scroll (sticky), followLatestButton click, visibilitychange, focus, pageshow
 *   - syncProjectBarPinned：悬浮导航条 pinned 派生态的幂等同步（单一入口，
 *     消费方：本文件 scroll 监听 / ResizeObserver 回调 / app-ui 挂载后恢复）
 *
 * 迁移要点（R4 审计）：
 *   - 顶层语句只有两处 DOM 查询与事件注册。classic 相（解析末尾）与模块相
 *     （DOMContentLoaded 前求值）之间浏览器尚未处理输入事件，因此监听对象与
 *     注册语义完全相同；首屏渲染链已由 `boot.js` 在模块相触发（P4 时序切换
 *     提交），本文件不再有 classic 相同步触达约束。
 *   - `container` / `followLatestButton` 原为 app-core 的 classic 顶层 const
 *     （全局词法绑定，ESM 侧取不到）→ 模块求值期等价重建查询：元素从不替换，
 *     取得的是同一节点。dom-refs 域落地后改为 import。
 *   - 本文件七个导出函数中，六个纯/近纯函数在生产代码里零跨文件消费方
 *     （只有测试与既有内联调用）；`syncProjectBarPinned` 由 app-ui.js 静态
 *     import（工作空间表面挂载后恢复的唯一调用点），因此**不注册桥键、不
 *     claim**；模块私有状态（恢复标记 / pinned 观察器）同理。
 *   - 状态读写边界：跟随开关与滚动事件抑制标志是 app-core 的 classic 顶层
 *     let（未上桥，ESM 取不到 window 属性），统一经 `chatSurface` 宿主适配模块
 *     （p2-bootstrap-chat-surface）；视口域的同步入口（registerManualScrollIntent /
 *     hasRecentManualScrollIntent / setFollowLatest / isNearBottom）仍是 classic
 *     实现（chat-viewport.js 保留唯一 classic 实现），经 window 晚绑定调用；
 *     `closeCtxMenu` 由 ctx-menu-view 具名 import（菜单呈现与动作目标同住该模块）。
 * 表面判定（isChatSurfaceActive / shouldRenderWorkspaceSurface）已下沉到
 * workspace-surface-mode，本文件具名 import。
 */
import { chatSurface } from './p2-bootstrap-chat-surface.js';
import { closeCtxMenu } from './ctx-menu-view.js';
import { isChatSurfaceActive, shouldRenderWorkspaceSurface } from './workspace-surface-mode.js';

// 等价重建 app-core 的两个 DOM 引用（见头注：元素从不替换）。
const container = document.getElementById('chat-container');
const followLatestButton = document.getElementById('follow-latest-btn');

function normalizeWheelDeltaY(event) {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY * 40;
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * Math.max(1, container.clientHeight);
  return event.deltaY;
}

function canElementScrollVertically(element, deltaY) {
  if (!element || element === container || element === document.body || element === document.documentElement) {
    return false;
  }
  const style = window.getComputedStyle(element);
  const overflowY = style.overflowY;
  if (overflowY !== 'auto' && overflowY !== 'scroll' && overflowY !== 'overlay') {
    return false;
  }
  const maxTop = element.scrollHeight - element.clientHeight;
  if (maxTop <= 1) {
    return false;
  }
  if (deltaY > 0) {
    return element.scrollTop < maxTop - 1;
  }
  if (deltaY < 0) {
    return element.scrollTop > 1;
  }
  return false;
}

function hasScrollableWheelTarget(target, deltaY) {
  let node = target instanceof Element ? target : target?.parentElement;
  while (node && node !== container) {
    if (canElementScrollVertically(node, deltaY)) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

function isChromeWithoutEdge() {
  const ua = navigator.userAgent || '';
  return /\bChrome\//.test(ua) && !/\bEdg\//.test(ua);
}

let chatScrollNeedsWheelRecovery = false;

function shouldUseManualWheelScroll() {
  if (!isChromeWithoutEdge()) return false;
  if (!chatScrollNeedsWheelRecovery) return false;

  chatScrollNeedsWheelRecovery = false;
  container.removeEventListener('wheel', recoverChatWheelScroll);
  return true;
}

// Only the first eligible wheel after Chrome resumes needs cancellation.
// Keep this blocking listener detached during ordinary compositor scrolling.
function recoverChatWheelScroll(e) {
  if (!chatScrollNeedsWheelRecovery || !isChatSurfaceActive()
    || shouldRenderWorkspaceSurface() || e.ctrlKey || e.metaKey) return;
  const rawDeltaY = normalizeWheelDeltaY(e);
  if (Math.abs(rawDeltaY) <= Math.abs(e.deltaX || 0)
    || hasScrollableWheelTarget(e.target, rawDeltaY)
    || !shouldUseManualWheelScroll()) return;
  const beforeTop = container.scrollTop;
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const nextTop = Math.max(0, Math.min(maxTop, beforeTop + rawDeltaY));
  e.preventDefault();
  if (Math.abs(nextTop - beforeTop) > 0.5) {
    container.scrollTop = nextTop;
  }
}

container.addEventListener('wheel', (e) => {
  if (e.deltaY < 0) {
    // Scrolling up — always cancel follow
    window.registerManualScrollIntent({ interrupt: true }); // 桥接期：定义于 chat-viewport（视口域收敛时改 import）
  } else {
    // Scrolling down — don't immediately interrupt; let the scroll handler
    // decide via isNearBottom(). When already at the bottom, an involuntary
    // downward scroll shouldn't cancel follow mode.
    window.registerManualScrollIntent();
  }
}, { passive: true });
container.addEventListener('wheel', () => closeCtxMenu(), { passive: true });
container.addEventListener('touchmove', () => window.registerManualScrollIntent({ interrupt: true }), { passive: true });
container.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'mouse' || event.pointerType === 'touch' || event.pointerType === 'pen') {
    window.registerManualScrollIntent();
  }
}, { passive: true });
container.addEventListener('keydown', (event) => {
  if (['ArrowUp', 'PageUp', 'Home', ' '].includes(event.key)) {
    window.registerManualScrollIntent({ interrupt: true });
  }
});
// ── 跟随最新判定（方向感知）──
// 跟随的字面语义是"钉在底部"：向上滚动（哪怕只滚一点点、仍在底部容差
// 阈值内）就退出跟随；退出后只有向下滚回底部附近才恢复跟随。
// 方向只记录有实际位移的滚动；无位移的 scroll 事件（同一滚动被重复派
// 发、程序补发）沿用上次方向，避免一次滚动拆成两次事件时第二次丢失方
// 向、被误判为"已滚回底部"而恢复跟随。suppress 期间是程序写 scrollTop，
// 同样更新基准但不做判定，防止后续真实滚动事件与过期基准比较。
// 例外：位移向上、但位移之后视口仍贴在底部的事件不是用户滚动，而是内容
// 收缩（收起工具块 / 思考块）后浏览器把 scrollTop 钳制到新底部。点击按钮
// 的 pointerdown 已登记手动意图，而 scroll 事件异步派发、晚于 suppress 窗口，
// 不豁免就会把这次钳制当成上滚而关掉跟随（展开只增高、无此位移，所以无感）。
function isViewportAtBottom() {
  // scrollHeight / clientHeight 是取整值，钳制后距底可能残留亚像素误差。
  return container.scrollHeight - container.scrollTop - container.clientHeight <= 1;
}
(() => {
  let prevTop = container.scrollTop;
  let direction = 0; // -1 = 向上, 1 = 向下

  container.addEventListener('scroll', () => {
    const top = container.scrollTop;
    if (Math.abs(top - prevTop) > 0.5) {
      direction = top < prevTop ? -1 : 1;
      prevTop = top;
    }
    if (chatSurface.suppressFollowScrollEvent) {
      return;
    }
    const scrolledUp = direction === -1;
    if (chatSurface.followLatestEnabled) {
      // Follow is on — cancel if user scrolled away from bottom; an upward
      // scroll cancels immediately even within the bottom threshold, since
      // following means staying pinned to the very bottom. An upward event
      // that still leaves the viewport at the very bottom is a layout clamp,
      // not a user scroll (see the note above isViewportAtBottom).
      const scrolledAway = !isViewportAtBottom();
      if ((!window.isNearBottom() || (scrolledUp && scrolledAway)) && window.hasRecentManualScrollIntent()) {
        window.setFollowLatest(false);
      }
    } else {
      // Follow is off — re-enable only when the latest movement brought the
      // viewport down to the bottom; scrolling up must not re-enable follow.
      if (window.isNearBottom() && !scrolledUp && window.hasRecentManualScrollIntent()) {
        window.setFollowLatest(true);
      }
    }
  });
})();
// ── Sticky bar: pinned 是派生 DOM 态，幂等同步 ──
// 「吸顶放大」(is-pinned) 由几何判定唯一决定，收敛到 syncProjectBarPinned：
// scroll 事件、表面挂载后恢复（app-ui 在恢复 visibility 前调用）、容器/内容
// 尺寸变化（ResizeObserver）都只是它的输入，任何输入得到同一结果。判定所需
// 几何全部实时读取、不缓存（旧实现把 padding-top 只算一次并永久缓存，表面
// 换代或断点切换后就是错的）；条到滚动容器之间的祖先若带 transform（表面
// 入场动画 fadeUp 的 translateY），rect 会呈现层偏移——sticky 与否是布局
// 事实，比较前先扣除这段位移。非工作空间表面第一条即返回，廉价空操作。
let _projectBarResizeObserver = null;
let _observedWorkspaceSurface = null;

// ── 挂载定型窗口（工单 002 R1：条挂载即定型）──
// 表面整页重建后的恢复期（innerHTML 写入 → 滚动位置恢复 → visibility 恢复）
// 里条节点是新的、尚无 is-pinned；首次同步把 class 从无到有切到放大态时，
// 浏览器会在两次排版之间看到 margin 变化而启动过渡——表现为「悬浮条重新
// 展开一次」。窗口内的 class 应用先关过渡、强制一次排版让变更落地、再恢复
// 过渡设置（真实吸顶/离开的状态变化发生在窗口外，照常播动画）。窗口由
// 表面挂载后的恢复入口（app-ui restoreWorkspaceSurfaceAfterMount）开启，
// 在首个 rAF 同步完成后关闭；仅覆盖挂载恢复，不做通用动画开关。
let _projectBarSettleDepth = 0;

export function beginProjectBarSettle() {
  _projectBarSettleDepth += 1;
}

export function endProjectBarSettle() {
  _projectBarSettleDepth = Math.max(0, _projectBarSettleDepth - 1);
}

function applyProjectBarPinnedClass(bar, isPinned) {
  if (_projectBarSettleDepth <= 0) {
    bar.classList.toggle('is-pinned', isPinned);
    return;
  }
  bar.style.transition = 'none';
  bar.classList.toggle('is-pinned', isPinned);
  void bar.offsetHeight; // 强制一次排版：无过渡的 class 变更先落地
  bar.style.transition = '';
}

function _computedTranslateY(element) {
  const transform = window.getComputedStyle(element).transform;
  if (!transform || transform === 'none') return 0;
  const match = transform.match(/^matrix\(([^)]*)\)$/);
  if (!match) return 0;
  const ty = parseFloat(match[1].split(',')[5]);
  return Number.isFinite(ty) ? ty : 0;
}

// 观察滚动容器（窗口缩放 / 侧栏拖宽 / 右栏开关）与表面根元素（列表增减、
// 字体或图片加载、分页切换改变条上方高度）。表面每次重建都是新节点，由
// syncProjectBarPinned 在同步时换观察目标，旧节点解除观察。
function ensureProjectBarResizeObserver() {
  if (typeof ResizeObserver === 'undefined') return;
  if (!_projectBarResizeObserver) {
    _projectBarResizeObserver = new ResizeObserver(() => syncProjectBarPinned());
    _projectBarResizeObserver.observe(container);
  }
  const surface = container.querySelector('.workspace-surface');
  if (surface && surface !== _observedWorkspaceSurface) {
    if (_observedWorkspaceSurface) _projectBarResizeObserver.unobserve(_observedWorkspaceSurface);
    _observedWorkspaceSurface = surface;
    _projectBarResizeObserver.observe(surface);
  }
}

export function syncProjectBarPinned() {
  if (!shouldRenderWorkspaceSurface()) return;
  const bar = container.querySelector('.ph-project-bar');
  if (!bar) return;
  const padTop = parseFloat(window.getComputedStyle(container).paddingTop) || 0;
  let barTop = bar.getBoundingClientRect().top;
  for (let node = bar.parentElement; node && node !== container; node = node.parentElement) {
    barTop -= _computedTranslateY(node);
  }
  const isPinned = barTop <= container.getBoundingClientRect().top + padTop + 1;
  if (isPinned !== bar.classList.contains('is-pinned')) {
    applyProjectBarPinnedClass(bar, isPinned);
  }
  ensureProjectBarResizeObserver();
}

container.addEventListener('scroll', () => syncProjectBarPinned(), { passive: true });
followLatestButton.addEventListener('click', () => {
  window.setFollowLatest(true, { scroll: true, behavior: 'smooth' }); // 桥接期：定义于 chat-viewport
});

function markChatPageResumed() {
  if (isChromeWithoutEdge() && isChatSurfaceActive()) {
    chatScrollNeedsWheelRecovery = true;
    container.addEventListener('wheel', recoverChatWheelScroll, { passive: false });
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    markChatPageResumed();
  }
});

window.addEventListener('focus', () => {
  markChatPageResumed();
});

window.addEventListener('pageshow', () => {
  markChatPageResumed();
});

export {
  normalizeWheelDeltaY,
  canElementScrollVertically,
  hasScrollableWheelTarget,
  isChromeWithoutEdge,
  shouldUseManualWheelScroll,
  markChatPageResumed,
};
