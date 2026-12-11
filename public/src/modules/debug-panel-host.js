/**
 * debug-panel-host.js — 面板编排入口（P4 T2 渲染层批次：classic → ESM）
 *
 * 从 debug-panels.js 拆出。必须是 debug 面板族的编排层。包含：
 *   - renderFeaturePanel（经 ClawPanels 注册表调用各面板 render；
 *     mountBody 型容器面板经挂载/卸载通道，不走 innerHTML；
 *     stub 型懒面板显示装载态并触发按需装载，ADR-0044 P3）
 *   - toggleFeaturePanel
 *   - syncRailButtons（rail 按钮注册表派生，ADR-0044 P2b）
 *
 * 依赖形态：
 *   - 已迁 ESM 直接 import：翻译（t）、转义 / 公式增强（markdown-utils）、
 *     DOM 引用（domRefs）、右栏布局状态（panel-layout-state 的宽度、显式开关、
 *     摘除清记录与呈现动作注入）与布局存储的镜像通道（panel-layout-store 的
 *     setLayoutOpenPage / setOpenPageListener）、渲染入口状态
 *     （render-entry-state 的 activeFeaturePanel，只读）、语言
 *     （getCurrentLanguage）、Feature 详情弹窗清理（debug-features-hooks 的
 *     renderFeatureDetailOverlay；两模块只互相调用、顶层不求值，属调用期环）。
 *   - 右栏打开状态只有一个写入口（ADR-0067）：`activeFeaturePanel` 在本模块
 *     只读，投影由 panel-layout-state 的对账写入；本模块提供呈现动作与镜像
 *     写出，经模块相注入交给状态模块。
 *   - 仍 classic 的显式 window 晚绑定（行尾注明定义域）：getFeaturePanelEmptyHtml
 *     （app-core）、_cascadeCentralWidth（app-ui）、chat-viewport 的视口锚点族、
 *     applyRailConfig（rail-customize）。
 *   - 注册表与宿主命名空间：window.ClawPanels（right-panel-registry 转发壳，
 *     唯一注册表）、window.ClawHost（插件宿主）、window.ClawSelect（下拉增强）。
 *
 * 时序审计（R4，首屏链已在模块相由 boot.js 触发）：
 *   - 顶层语句共四处，全部从加载相推迟到模块求值相：
 *     1. featurePanelBody 的 scroll 监听（顶部渐隐遮罩）——只在用户滚动时触发；
 *     2. window.ClawFW.panelBodyContentEl 挂载（面板自刷内容层的宿主 API）；
 *     3. ClawHost.setPanelTeardownHook / onPluginLoadSettled 订阅——插件装载 / 卸载
 *        都发生在 boot 之后，订阅晚于它们不可能的早于模块求值；
 *     4. 兼容桥注册（见文件尾）。
 *     四处均无 classic 相触达点：首屏渲染（applyLanguage → renderCurrentMainView
 *     → syncRailButtons）本身就在模块相、且晚于本模块求值（boot.js 是最后一个
 *     module 标签）。
 */
import { t } from '../i18n.js';
import { escapeHtml, enhanceMathInElement } from './markdown-utils.js';
import { domRefs } from './p2-bootstrap-dom.js';
import {
  getFeaturePanelWidth,
  setPanelPresenter,
  setOpenPageSink,
  setPanelForCurrentPage,
  clearPanelRecordsOf,
  onLayoutLoaded as onLayoutOpenPageLoaded,
} from './panel-layout-state.js';
import { activeFeaturePanel } from './render-entry-state.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { renderFeatureDetailOverlay } from './debug-features-hooks.js';
import {
  resolveBinding,
  isBindingDeclared,
  currentWorkspaceScope,
  currentConversationScope,
  instanceKeyOf,
} from './panel-instance-identity.js';
import {
  setRegistryProvider,
  notifyRegistryChanged,
  setLayoutOpenPage,
  setOpenPageListener,
  getRecordedAddress,
} from './panel-layout-store.js';

const { featurePanel, featurePanelTitle, featurePanelBody } = domRefs;

// ═══════════════════════════════════════════════════════════════
// 面板入口
// ═══════════════════════════════════════════════════════════════

let featurePanelRenderVersion = 0;

// 上次呈现的投影值（presentPanelTransition 的去重基准）。初值 null = 还没呈现过。
let lastPresented = null;

// 顶部渐隐遮罩：面板 body 向上滚动（上方有滚走的内容）时显示，与底部
// scrollable 渐隐对称。程序设置 scrollTop 同样触发 scroll 事件，class 自动同步。
featurePanelBody.addEventListener('scroll', () => {
  featurePanel.classList.toggle('scrolled', featurePanelBody.scrollTop > 4);
}, { passive: true });

// 面板内容签名缓存：panelId → 上次提交的 HTML。
// 轮询携带相同数据时跳过 innerHTML 替换，保住滚动位置、details 展开、
// ClawSelect 增强层与输入焦点（防打断的关键）。
const _panelBodyHtmlCache = new Map();

// ═══════════════════════════════════════════════════════════════
// 内容层契约：容器（.feature-panel-body）是无留白的通用滚动壳，
// 字符串面板默认包一层 .feature-panel-content（24px / 窄屏 16px 留白），
// 与容器瘦身前的视觉等价。全幅面板（threads / git 这类自带边距设计的）
// 在元数据上声明 fullBleed:true 豁免；容器型面板（mountBody）天然全幅，
// 不经 innerHTML 路径。面板侧自刷内容时应写入内容层而不是 body 本身
// （宿主提供 panelBodyContentEl() 定位）。
// ═══════════════════════════════════════════════════════════════

function wrapPanelContent(html) {
  return '<div class="feature-panel-content">' + html + '</div>';
}

/** 定位当前面板应写入的内容层（字符串面板在位时为 .feature-panel-content）。 */
function panelBodyContentEl() {
  return featurePanelBody.querySelector('.feature-panel-content') || featurePanelBody;
}

// 面板自刷后重算签名缓存用（内容层形态对调用方透明）。
window.ClawFW = window.ClawFW || {};
window.ClawFW.panelBodyContentEl = panelBodyContentEl;

/**
 * 面板自行原地更新了 body 内的部分内容（不经 renderFeaturePanel 全量替换）
 * 之后调用：重新求值当前面板的 render() 并记入签名缓存，使下一次
 * renderFeaturePanel 的内容签名对比视为"未变"而跳过 innerHTML 替换——
 * 否则滞后一拍的签名会让轮询 repaint 把面板整体重建（打断滚动/焦点）。
 * 面板未打开或 body 已归属其他面板时不做任何事。
 */
function syncPanelBodyHtmlCache() {
  const panelId = activeFeaturePanel;
  const panel = panelId && window.ClawPanels.get(panelId);
  if (!panel || featurePanelBody.dataset.panel !== panelId) return;
  if (panel.stub) return; // 懒面板无 render 可求值，签名缓存不适用
  if (typeof panel.mountBody === 'function') return; // 容器型面板不参与签名缓存
  try {
    _panelBodyHtmlCache.set(panelId, panel.render());
  } catch (_) { /* 求值失败保留旧签名，下一次 repaint 全量替换自愈 */ }
}

function runAfterPanelOpenFrame(callback) {
  const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : (fn) => setTimeout(fn, 0);
  raf(() => raf(callback));
}

// ═══════════════════════════════════════════════════════════════
// 容器型面板（ADR-0044 P2c）+ 现场实例（scene）通用机制
// ═══════════════════════════════════════════════════════════════
//
// 面板元数据声明 mountBody(bodyEl, ctx) 时，body 的渲染权移交面板：
// 打开时宿主给出容器（featurePanelBody）调 mountBody，轮询重渲染对它
// 是 no-op，关闭/切换时调 unmountBody 后宿主收回容器。innerHTML 路径
// 永远不触碰它的 DOM——这是 React 等自管渲染库挂进右栏的通道。
// 与字符串型面板的关键区别：不参与内容签名去重/preserveOnReRender
//（天然保留），刷新节奏由面板自管（onOpen 里启动，unmountBody 里清理）。
//
// ── 实例身份与现场（ADR-0059 / ADR-0060）─────────────────────────
//
// 声明了 binding 的容器面板（见 panel-instance-identity.js）由壳层登记
// 实例：实例的身份 = 单元 + 归属范围，键由壳层在创建时确定、存活期间不变，
// 面板上下文里的 instanceKey / keepAlive / pinned / visible 都由壳层给出。
// pin 面板经 scenes.overlayContext 只回答「这次显示哪个对话」（identity +
// pinned，固定页签额外给 scope）。保活实例只存在于登记表：暂存、接回、卸载
// 各只有一个实现。实例节点从创建到销毁都挂在实例层（#feature-panel-instance-
// layer，与 body 在同一 grid 单格重叠）下不搬动——搬动含 iframe 的父节点
// 会让 iframe 重载；暂存 = 原地 visibility:hidden（ADR-0060 决策 1/2）。
// 未声明的面板只有「在位容器」一个变量（谁占着共用 body），离开即卸载，
// 不承担保活；其 overlayContext 即便返回 instanceKey / keepAlive 也被忽略：
//   - overlayContext(base) → 覆盖字段（identity / panelTitle 等 + 面板域
//     自有字段），null/缺席 = 无现场形态（默认）
//   - renderStrip(stripEl) → 自绘头部现场页签条（宿主只提供槽位）
//   - activateDefault() → rail 图标点击时的「回默认现场」接管，返回
//     false = 走常规开关
// onContextUpdate(node, context) 的去重由壳层负责：原地重渲染时上下文逐键
// 与上次下发比较，没有实际变化就不回调（轮询噪声不进面板）。保证回调的场
// 合：上下文实际变化（接续换代）、可见性翻转（context.visible，隐藏先隐藏
// 再通知、显示先显示再通知）、暂存实例接回。

// 未声明面板的在位容器（唯一变量，只表达「谁占着共用 body」，不承担保活）：
// { id, node?, settingsKey?, implementation?, unmount }。保活实例只存在于下方
// 登记表——overlay 即便返回 instanceKey / keepAlive 也被忽略（ADR-0059 §4：
// 实例键由壳层按归属范围计算）。
//
// implementation 是「这份已挂载的容器属于哪个实现」的版本指纹（面板的寿命
// 边界 scope，懒加载即「插件 id + 模块 url」）。同一面板 id 可以在不同工作
// 空间各钉一版（服务端按身份拆声明、注册键带 @工作空间 后缀），切换工作空间
// 时注册表给出的 panel 对象换了实现，但面板仍是打开的——只按 id + settingsKey
// 判定「同一容器」会沿用上一个工作空间挂上去的 DOM，正文永远停在旧版本。
// 版本变了就卸载重挂，与「关闭再打开」走同一条复工路径。
let mountedContainer = null;

// ── 实例登记（ADR-0059 §4 / ADR-0060 决策 2）──────────────────────
//
// 声明了 binding 的容器面板不再用「面板自己给 instanceKey / keepAlive」的
// 现场实例机制，改由壳层计算身份并登记实例：实例的身份 = 单元 + 归属范围，
// 键在实例创建时确定、存活期间不变（面板以它做内部缓存键）。一张登记表
// 同时承载在位与暂存实例（stashed 标记区分），挂载、暂存、接回、卸载各只
// 有一个实现——不再有「当前挂载变量 + 另一张保活表」的两套结构。
//
// 记录形状（R1）：{ panelId, binding, scope, keepAlive, instanceKey, address,
// node, bodyEl, settingsKey, unmount, stashed, visible, lastContext }。scope 是归属
// 范围的事实对象（level / agentId / threadId / sessionId，取不到时为 null——
// 临时实例）。address 是面板域报告的内容地址（ADR-0060 决策 5，null = 无现场），
// 对账时写进布局记录、创建实例时经上下文回传做恢复输入。node 是壳层用来显隐、
// 移除的包装元素（从创建到销毁留在实例层不搬动）；bodyEl 是面板回调拿到的节点
//（隔离时为 node 的 shadow root，否则就是 node 本身）——四个回调必须拿到同一个。
// visible / lastContext 服务可见性通知（ADR-0060 决策 2）。
const panelInstances = new Map(); // `${panelId}::${instanceKey}` → 实例记录

/** 是不是同一个实例（R4）：按事实判定，不比较键字符串。 */
function isSameInstanceScope(a, b) {
  if (!a || !b || a.level !== b.level || a.agentId !== b.agentId) return false;
  if (a.level === 'workspace') return true;
  const aThread = String(a.threadId || '');
  const bThread = String(b.threadId || '');
  // 双方线程号都非空时按线程认（接续换代不换线程 → 不换实例）；
  // 一方缺线程号（线程索引没跟上）退化为按会话认，命中后由
  // syncRecordedScope 把线程号补进记录
  if (aThread && bThread) return aThread === bThread;
  return a.sessionId === b.sessionId;
}

/**
 * 匹配成功后把记录同步到最新事实；键不变（R5）。合并而非替换：新范围缺
 * 线程号（线程索引短暂查不到）时保留记录里的——能走到这里必是同一实例
 * （会话号相同），丢了线程号会让之后的接续（同线程换会话）被误判成换
 * 实例而重挂。
 */
function syncRecordedScope(entry, scope) {
  if (!entry.scope || !scope) return;
  const next = { ...scope };
  if (!next.threadId && entry.scope.threadId) next.threadId = entry.scope.threadId;
  entry.scope = next;
}

function findMountedInstanceEntry(panelId) {
  for (const entry of panelInstances.values()) {
    if (entry.stashed) continue;
    if (panelId !== undefined && entry.panelId !== panelId) continue;
    return entry;
  }
  return null;
}

/** 暂存区里找同面板、同归属、同设置绑定的实例（接回判定，R4 + R8）。 */
function findStashedEntry(panelId, plan) {
  if (!plan.scope) return null; // 临时实例不暂存，也没有可匹配的范围
  for (const entry of panelInstances.values()) {
    if (entry.panelId !== panelId || !entry.stashed) continue;
    if ((entry.settingsKey ?? '') !== (plan.settingsKey ?? '')) continue;
    if (!isSameInstanceScope(entry.scope, plan.scope)) continue;
    return entry;
  }
  return null;
}

/** 实例层：全部声明实例唯一的父节点（ADR-0060 决策 1/2 的结构前提）。 */
function instanceLayerEl() {
  return document.getElementById('feature-panel-instance-layer');
}

function featurePanelStageEl() {
  return document.querySelector('.feature-panel-stage');
}

/**
 * 实例层与 body 的互斥显示：有可见的在位声明实例时实例层可见、body 隐藏；
 * 其余情况 body 可见、实例层整体 visibility:hidden（层内的暂存实例额外
 * 单独隐藏）。幂等，随时可调。
 */
function syncStageVisibility() {
  const layer = instanceLayerEl();
  const stage = featurePanelStageEl();
  if (!layer || !stage) return;
  const hasMounted = !!findMountedInstanceEntry();
  layer.classList.toggle('is-active', hasMounted);
  stage.classList.toggle('has-instance', hasMounted);
  // 辅助技术可见性随显示状态同步：index.html 里的初始 aria-hidden="true"
  // 只描述「初始没有在位实例」，此后由这里维护。
  if (hasMounted) layer.removeAttribute('aria-hidden');
  else layer.setAttribute('aria-hidden', 'true');
}

/**
 * 可见性翻转通知（ADR-0060 决策 2）：壳层把「可见与否」告诉实例，是否暂停
 * 运行由面板决定。翻转只在暂存（隐藏）与接回（显示）两处发生，各通知一次；
 * context 复用该实例最近一次下发的上下文，只覆写 visible。
 */
function notifyInstanceVisibility(entry, visible) {
  entry.visible = visible;
  if (entry.lastContext) entry.lastContext = { ...entry.lastContext, visible };
  const panel = window.ClawPanels.get(entry.panelId);
  if (!panel || typeof panel.onContextUpdate !== 'function' || !entry.lastContext) return;
  panel.onContextUpdate(entry.bodyEl, { ...entry.lastContext, visible });
}

/** 上下文逐键比较：原始值用 ===，函数（setAddress）视作稳定通道，对象走 JSON。 */
function isSamePanelContext(a, b) {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => {
    if (!(k in b)) return false;
    if (a[k] === b[k]) return true;
    if (typeof a[k] === 'function' && typeof b[k] === 'function') return true;
    if (typeof a[k] !== 'object' || typeof b[k] !== 'object' || a[k] === null || b[k] === null) return false;
    return JSON.stringify(a[k]) === JSON.stringify(b[k]);
  });
}

function stashRegisteredEntry(entry) {
  entry.stashed = true;
  // 原地隐藏：节点不搬动（搬动含 iframe 的父节点会让 iframe 重载），
  // 靠 .feature-panel-instance.is-stashed 的 visibility 规则隐藏
  entry.node.classList.add('is-stashed');
  syncStageVisibility();
  notifyInstanceVisibility(entry, false); // 先隐藏再通知
}

function unstashRegisteredEntry(entry) {
  entry.stashed = false;
  entry.node.classList.remove('is-stashed');
  syncStageVisibility();
  // 显示通知由接回处合并上下文后统一发（先显示，回调里带 visible: true），
  // 避免与上下文更新各发一次同内容回调。
}

/** 精确卸载一条实例（卸载 + 节点移除 + 移出登记表）；在位时收回 body。 */
function destroyRegisteredEntry(entry, reason) {
  const inPlace = !entry.stashed;
  panelInstances.delete(`${entry.panelId}::${entry.instanceKey}`);
  try { entry.unmount?.(); } catch (err) {
    console.error(`[panel:${entry.panelId}] unmountBody failed (${reason})`, err);
  }
  entry.node.remove();
  if (inPlace) {
    featurePanelBody.innerHTML = '';
    delete featurePanelBody.dataset.panel;
  }
  syncStageVisibility();
  notifyRegistryChanged(); // 登记表变化 → 布局记录同步（ADR-0060 决策 6）
}

/**
 * 收回在位的登记实例（R2 的暂存/卸载单实现）：保活且有归属范围的暂存，
 * 其余卸载。没有范围的实例（取不到当前工作空间/对话时的临时实例，R6）不
 * 暂存——暂存区按范围匹配，空范围永远接不回，暂存只会留一条永不卸载的
 * 隐藏实例，其定时器和订阅会一直跑到面板被摘除。
 */
function reclaimRegisteredInstance(reason) {
  const entry = findMountedInstanceEntry();
  if (!entry) {
    // 无在位声明实例（可能在位的只有暂存实例或 body 内容）：body 恢复可见。
    // 切到未声明/字符串面板时暂存实例保持暂存、没有任何其他同步点，靠这里。
    syncStageVisibility();
    return;
  }
  if (entry.keepAlive && entry.scope) {
    stashRegisteredEntry(entry);
    delete featurePanelBody.dataset.panel;
  } else {
    destroyRegisteredEntry(entry, reason);
  }
}

/**
 * 离开在位内容：一切要清空共用 body 的路径（切换面板、关闭右栏、stub 占位、
 * defer）统一走这里。旧结构（未声明面板的在位容器）与登记表的在位实例都要
 * 收——声明面板与未声明面板可能先后在位，只收一边会让另一边的 unmountBody
 * 拖到未来某次切换才被补调用，期间定时器和订阅都在跑。
 */
function leaveInPlaceContent(reason) {
  unmountContainerPanel(reason);
  reclaimRegisteredInstance(reason);
}

// ── 布局记录的登记表侧能力（panel-layout-store 的 provider）────────
// 布局模块（存储与恢复编排）经这组函数读取登记表事实、按记录重建实例；
// 注入方向见 panel-layout-store.js 文件头（本模块 import 它，反向能力注入，
// 避免 import 环）。登记表每次实质变化（创建/固定/销毁）都通知重建。

/** 保活实例清单（布局记录只收 keepAlive 且有归属范围的实例；跟随不进记录）。 */
function listAliveInstances() {
  const result = [];
  for (const entry of panelInstances.values()) {
    if (!entry.keepAlive || !entry.scope) continue;
    result.push({
      panelId: entry.panelId,
      scope: { ...entry.scope },
      instanceKey: entry.instanceKey,
      address: entry.address ?? null,
    });
  }
  return result;
}

/**
 * 浮出节点的原位宿主属于哪个实例（openFloating 记录的 home：节点浮出前的父节点）。
 * 挂账按祖先链归属：home 可能位于面板内部包装层之下（body > div.wrap > node 是
 * 真实面板最常见的结构），沿祖先链向上命中任一登记实例的 node 即归属该实例；
 * 跨 Shadow DOM 边界——元素的 parentElement 为空时取 getRootNode() 的 host，
 * home 本身是 ShadowRoot 时取它的 host。身份比较用 instanceKey。
 */
function findEntryByHostNode(home) {
  if (!home) return null;
  let current = home.host || home; // home 是 ShadowRoot 时从宿主元素起走
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    for (const entry of panelInstances.values()) {
      if (current === entry.node) return entry;
    }
    const root = typeof current.getRootNode === 'function' ? current.getRootNode() : null;
    const acrossShadow = root && root.host ? root.host : null;
    current = current.parentElement || acrossShadow || null;
  }
  return null;
}

function findEntryByInstanceKey(instanceKey) {
  for (const entry of panelInstances.values()) {
    if (entry.instanceKey === instanceKey) return entry;
  }
  return null;
}

/**
 * 按布局记录的归属范围创建实例（恢复浮动实例用，ADR-0060 决策 6）：
 * 记录只收保活实例，keepAlive 恒 true；scope 用记录事实（不走 overlay）；
 * settingsKey 与正常渲染同源（pluginPanelContext），后续在位判定（R4+R8）
 * 不因恢复路径而漂移。创建为隐藏形态（不占共用 body、不影响显示状态——
 * 记录面板是当前打开面板时在位实例已由 restoreActivePanel 先行创建，这里
 * 只会以隐藏形态重建），mount 上下文 visible 与传入一致（默认 false）。
 * address（决策 5）：记录里的内容地址，经上下文 address 下发为恢复输入。
 */
function createInstanceFromRecord(panelId, scope, { visible = false, address = null } = {}) {
  const panel = window.ClawPanels.get(panelId);
  if (!panel || !isBindingDeclared(panel) || typeof panel.mountBody !== 'function') return null;
  const instanceKey = instanceKeyOf(panelId, scope);
  if (!instanceKey) return null;
  const baseContext = pluginPanelContext(panelId, { skipOverlay: true });
  const plan = {
    scope: { ...scope },
    identity: scope.level === 'conversation' ? { agentId: scope.agentId, sessionId: scope.sessionId } : null,
    pinned: scope.level === 'conversation',
    keepAlive: true,
    instanceKey,
    settingsKey: baseContext.settingsKey ?? null,
  };
  const node = document.createElement('div');
  node.className = 'feature-panel-instance is-stashed'; // 隐藏形态：原地隐藏，接回时才移除类
  node.dataset.panelInstance = instanceKey;
  let bodyEl = node;
  if (panel.isolation === 'shadow') bodyEl = node.attachShadow({ mode: 'open' });
  instanceLayerEl().appendChild(node);
  const entry = {
    panelId,
    binding: resolveBinding(panel),
    scope: { ...scope },
    keepAlive: true,
    instanceKey,
    address: address ?? null,
    node,
    bodyEl,
    settingsKey: plan.settingsKey,
    visible,
    lastContext: null,
    unmount: () => panel.unmountBody?.(bodyEl),
    stashed: true, // 隐藏形态：不占共用 body，显示状态不受影响
  };
  const mountContext = buildInstanceContext(baseContext, plan, entry);
  entry.lastContext = mountContext;
  panelInstances.set(`${panelId}::${instanceKey}`, entry);
  try {
    const started = performance.now();
    panel.mountBody(bodyEl, mountContext);
    entry.mountMs = performance.now() - started;
  } catch (err) {
    console.error(`[panel:${panelId}] mountBody failed (restore)`, err);
    panelInstances.delete(`${panelId}::${instanceKey}`);
    node.remove();
    return null;
  }
  notifyRegistryChanged();
  return { bodyEl, context: mountContext };
}

setRegistryProvider({
  listAliveInstances,
  findEntryByHostNode,
  findEntryByInstanceKey,
  createInstanceFromRecord,
});

/** 面板从注册表消失时（摘除钩子）清掉它的全部实例，含暂存（R9）。 */
function releaseAllRegisteredInstances(panelId) {
  for (const [key, entry] of [...panelInstances]) {
    if (entry.panelId !== panelId) continue;
    panelInstances.delete(key);
    try { entry.unmount?.(); } catch (err) {
      console.error(`[panel:${panelId}] unmountBody failed (teardown)`, err);
    }
    entry.node.remove();
  }
  syncStageVisibility();
  notifyRegistryChanged(); // 登记表变化 → 布局记录同步（ADR-0060 决策 6）
}

/**
 * 只释放归属该工作空间的面板实例（同 id 的其他工作空间实例原样保留）。
 *
 * 归属判定读实例记录的 scope 事实对象上的 agentId——面板实例的范围就是
 * { level, agentId, threadId?, sessionId? }（见 panel-instance-identity 的
 * resolveBinding / scopeKey 调用方），工作空间级与对话级都带 agentId，不必
 * 解析实例键字符串（scopeKey 的 `ws:` / `thread:` / `session:` 前缀是壳层
 * 内部形态，面板机制不应依赖它）。没有范围的临时实例（取不到当前工作空间
 * 或对话）不属于任何工作空间，只在整体摘除时释放。
 */
function releaseRegisteredInstancesForWorkspace(panelId, agentId) {
  const targets = [];
  for (const entry of panelInstances.values()) {
    if (entry.panelId !== panelId) continue;
    if (String(entry.scope?.agentId || '') !== agentId) continue;
    targets.push(entry);
  }
  for (const entry of targets) destroyRegisteredEntry(entry, 'teardown-workspace');
  return targets.length;
}

/**
 * 卸载在位容器（未声明面板专用）：调 unmountBody 清理定时器/订阅后收回
 * 包装节点。「显式关闭现场」不走这里——未声明面板没有实例登记，不存在
 * 按范围精确释放的语义。
 */
function unmountContainerPanel(reason) {
  if (!mountedContainer) return;
  const mounted = mountedContainer;
  mountedContainer = null;
  if (typeof mounted.unmount === 'function') {
    try {
      mounted.unmount();
    } catch (err) {
      console.error(`[panel:${mounted.id}] unmountBody failed (${reason})`, err);
    }
  }
  mounted.cleanupNode?.remove();
  featurePanelBody.innerHTML = '';
  delete featurePanelBody.dataset.panel;
}

/**
 * 显式释放该面板的某个实例（面板域关闭现场时调用）：按同一实例的事实判定
 * （R4）在暂存与在位记录里找目标，精确卸载一次，不影响其他实例。返回是否
 * 找到了该实例。
 */
export function releaseSceneInstance(panelId, scope) {
  if (!panelId || !scope) return false;
  const mounted = findMountedInstanceEntry(panelId);
  if (mounted && isSameInstanceScope(mounted.scope, scope)) {
    destroyRegisteredEntry(mounted, 'release-scene');
    return true;
  }
  for (const entry of panelInstances.values()) {
    if (entry.panelId !== panelId || !entry.stashed) continue;
    if (!isSameInstanceScope(entry.scope, scope)) continue;
    destroyRegisteredEntry(entry, 'release-scene');
    return true;
  }
  return false;
}

/**
 * 把该面板的在位实例原地转为保活（用户点「固定」时面板域调用）：节点不
 * 重建，React DOM 与内部状态原样保留；scope 与在位实例不是同一对话时拒绝
 * （返回 false）。实例键在创建时已按归属范围定死，转正只改寿命标记。
 */
export function adoptSceneInstance(panelId, scope) {
  if (!panelId || !scope) return false;
  const mounted = findMountedInstanceEntry(panelId);
  if (!mounted || !isSameInstanceScope(mounted.scope, scope)) return false;
  mounted.keepAlive = true;
  notifyRegistryChanged(); // 转正（跟随 → 保活）→ 布局记录收进该实例
  return true;
}

function pluginPanelContext(panelId, { skipOverlay = false } = {}) {
  const spec = window.ClawHost?.panels.getSettingsBinding?.(panelId);
  if (!spec) {
    const minimal = { panelId };
    if (skipOverlay) return minimal;
    return mergePanelOverlay(minimal, panelId);
  }
  const agentId = window.getCurrentHostAgentRecord?.()?.id || window.focusedAgentId;
  const view = window.getCurrentSessionViewIdentity?.();
  const runtimeId = window.currentRuntimeAgentId;
  const sessionId = runtimeId && view?.agentId === agentId ? view.sessionId : '';
  const query = new URLSearchParams({ agentId: agentId || '', digest: spec.digest });
  if (sessionId) query.set('sessionId', sessionId);
  const ready = !!agentId && (!runtimeId || !!sessionId) && !window.RemoteConnections?.getEntryHostAgentId?.(runtimeId);
  const bind = (url) => {
    if (!ready) throw new Error('Plugin settings require a resolved local view');
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin) throw new Error('Plugin requests must use the local origin');
    target.searchParams.delete('sessionId');
    for (const [key, value] of query) target.searchParams.set(key, value);
    return target.pathname + target.search;
  };
  const context = {
    panelId,
    settingsKey: JSON.stringify([spec.packageName, runtimeId, query.toString(), ready]),
    async getPluginSettings() {
      const url = `/protoclaw/plugin_settings?packageName=${encodeURIComponent(spec.packageName)}`;
      const response = await window.fetch(bind(url));
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || `Plugin settings: ${response.status}`);
      return body.settings;
    },
    pluginRequestUrl: bind,
  };
  if (skipOverlay) return context;
  return mergePanelOverlay(context, panelId);
}

/**
 * 未声明面板的 overlay 合流：面板域自有字段（identity / panelTitle 等）
 * 覆盖进上下文。instanceKey / keepAlive 不再合流——实例键与寿命自本步起
 * 由壳层按归属范围计算（ADR-0059 §4），未声明面板即便在 overlay 里返回
 * 这两个字段也一律忽略。
 */
function mergePanelOverlay(context, panelId) {
  const overlay = window.ClawPanels.get(panelId)?.scenes?.overlayContext?.(context);
  if (!overlay) return context;
  const { instanceKey: _ignoredKey, keepAlive: _ignoredKeep, ...rest } = overlay;
  return { ...context, ...rest };
}

// ── 实例登记的渲染编排（ADR-0059 §4）─────────────────────────────
// 身份由壳层计算（R3）：工作空间级取当前工作空间（保活）；对话级跟随取
// 当前对话（不保活）；pin 面板的 overlayContext 只回答「这次显示哪个对话」
// （identity + pinned，固定页签额外给面板自己登记的 scope），overlay 返回
// 的 instanceKey / keepAlive 一律忽略。取不到归属范围时挂临时实例（R6）：
// 键用保留形式 @pending；临时实例不参与保活暂存，离开即卸载，范围出现后
// 按新实例处理。

/** 面板 overlay 给的固定范围 defensively 归一；形状不对视为未给（回退跟随）。 */
function normalizeConversationScope(raw) {
  if (!raw || typeof raw !== 'object' || raw.level !== 'conversation') return null;
  if (typeof raw.agentId !== 'string' || !raw.agentId) return null;
  return {
    level: 'conversation',
    agentId: raw.agentId,
    threadId: typeof raw.threadId === 'string' ? raw.threadId : '',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
  };
}

/**
 * 计算本次渲染的实例计划：归属范围、面板可见身份、寿命标记与实例键。
 * settingsKey 原样取自基础上下文（有设置绑定时与 R4 叠加参与实例判定）。
 */
function resolveInstancePlan(panel, panelId, baseContext) {
  const binding = resolveBinding(panel);
  const settingsKey = baseContext.settingsKey ?? null;
  if (binding.level === 'workspace') {
    const scope = currentWorkspaceScope();
    return {
      scope,
      identity: null, // 工作空间级实例的上下文不含 identity
      pinned: false,
      keepAlive: true,
      instanceKey: scope ? instanceKeyOf(panelId, scope) : `${panelId}@pending`,
      settingsKey,
    };
  }
  if (binding.pin && typeof panel.scenes?.overlayContext === 'function') {
    const overlay = panel.scenes.overlayContext(baseContext) || {};
    const pinned = overlay.pinned === true;
    const scope = pinned ? normalizeConversationScope(overlay.scope) : currentConversationScope();
    if (pinned && !scope) {
      // 固定页签没给出可用范围：按跟随处理（与 pin:false 同口径）
      const fallback = currentConversationScope();
      return {
        scope: fallback,
        identity: overlay.identity
          || (fallback ? { agentId: fallback.agentId, sessionId: fallback.sessionId } : null),
        pinned: false,
        keepAlive: false,
        instanceKey: fallback ? instanceKeyOf(panelId, fallback) : `${panelId}@pending`,
        settingsKey,
      };
    }
    return {
      scope,
      identity: overlay.identity
        || (scope ? { agentId: scope.agentId, sessionId: scope.sessionId } : null),
      pinned,
      keepAlive: pinned,
      instanceKey: scope ? instanceKeyOf(panelId, scope) : `${panelId}@pending`,
      settingsKey,
    };
  }
  // 对话级跟随（含 pin:false 声明——不进 overlay 协议，忽略固定信息）
  const scope = currentConversationScope();
  return {
    scope,
    identity: scope ? { agentId: scope.agentId, sessionId: scope.sessionId } : null,
    pinned: false,
    keepAlive: false,
    instanceKey: scope ? instanceKeyOf(panelId, scope) : `${panelId}@pending`,
    settingsKey,
  };
}

/**
 * 实例条目的地址更新（上下文 setAddress 的落点，ADR-0060 决策 5）：地址是
 * 请求形状的普通对象（ADR-0057），壳层只校验可序列化、不解释内容。null =
 * 清除（面板回到无可恢复现场）。非法或不可序列化 warn 忽略；同值报告合并
 * 成一次登记表通知。
 */
function setInstanceAddress(entry, next) {
  if (next === null) {
    if (entry.address === null) return;
    entry.address = null;
    notifyRegistryChanged(); // 地址变化 → 布局记录同步
    return;
  }
  if (!next || typeof next !== 'object' || Array.isArray(next)) {
    console.warn(`[panel:${entry.panelId}] setAddress 忽略非法地址（须为普通对象或 null）`);
    return;
  }
  let json;
  try { json = JSON.stringify(next); } catch (err) {
    console.warn(`[panel:${entry.panelId}] setAddress 忽略不可序列化的地址`, err);
    return;
  }
  if (entry.address !== null && JSON.stringify(entry.address) === json) return; // 同值合并
  entry.address = JSON.parse(json); // 存结构化副本，序列化两次换后续比较的稳定性
  notifyRegistryChanged();
}

/**
 * 面板上下文：形状与旧机制一致，instanceKey / keepAlive / pinned / visible
 * 都由壳层给出（visible 见 notifyInstanceVisibility，创建时恒为 true）。
 * address 是恢复输入（按记录创建时为记录里的地址，否则 null），setAddress
 * 是面板域的报告通道——只进登记表实例的上下文，未声明面板不给。
 */
function buildInstanceContext(baseContext, plan, entry) {
  const context = {
    ...baseContext,
    instanceKey: entry.instanceKey,
    keepAlive: plan.keepAlive,
    pinned: plan.pinned,
    visible: entry.visible ?? true,
    address: entry.address ?? null,
    setAddress: (next) => setInstanceAddress(entry, next),
  };
  if (plan.identity) context.identity = plan.identity;
  return context;
}

function createInstanceEntry(panel, panelId, plan, baseContext) {
  const node = document.createElement('div');
  node.className = 'feature-panel-instance';
  node.dataset.panelInstance = plan.instanceKey;
  // R7：声明面板一律有自己的节点；shadow 隔离时该节点即 shadow host，面板
  // 拿到的是 shadow root，不隔离时拿到的就是节点本身
  let bodyEl = node;
  if (panel.isolation === 'shadow') bodyEl = node.attachShadow({ mode: 'open' });
  // 实例层是全部声明实例唯一的父节点（ADR-0060 决策 1/2）：从创建到销毁
  // 不再搬动——暂存/接回都是原地显隐。
  const layer = instanceLayerEl();
  featurePanelBody.innerHTML = '';
  delete featurePanelBody.dataset.panel;
  layer.appendChild(node);
  const entry = {
    panelId,
    binding: resolveBinding(panel),
    scope: plan.scope ? { ...plan.scope } : null,
    keepAlive: plan.keepAlive,
    instanceKey: plan.instanceKey,
    // 恢复输入：记录里已有本实例的地址（如刷新后的固定页签首次显示）就下发，
    // 否则 null（面板按无现场初始化）
    address: getRecordedAddress(plan.instanceKey),
    node,
    bodyEl, // 面板回调拿到的节点：与 mountBody 收到的一致（隔离时是 shadow root）
    settingsKey: plan.settingsKey,
    visible: true, // mountBody 收到的上下文里 visible 是 true
    lastContext: null,
    unmount: () => panel.unmountBody?.(bodyEl),
    stashed: false,
  };
  const mountContext = buildInstanceContext(baseContext, plan, entry);
  entry.lastContext = mountContext;
  panelInstances.set(`${panelId}::${plan.instanceKey}`, entry);
  try {
    const started = performance.now();
    panel.mountBody(bodyEl, mountContext);
    entry.mountMs = performance.now() - started;
  } catch (err) {
    console.error(`[panel:${panelId}] mountBody failed`, err);
    panelInstances.delete(`${panelId}::${plan.instanceKey}`);
    node.remove(); // 挂载失败视作未挂载，防幽灵 unmount
  }
  syncStageVisibility();
  notifyRegistryChanged(); // 登记表变化 → 布局记录同步（ADR-0060 决策 6）
}

/** 声明 binding 的容器面板渲染：原地更新 / 暂存接回 / 新建，单实现（R2）。 */
function renderRegisteredInstance(panel, panelId, context) {
  const plan = resolveInstancePlan(panel, panelId, context);
  const mounted = findMountedInstanceEntry();
  const sameInstance = mounted && mounted.panelId === panelId
    && (mounted.settingsKey ?? '') === (plan.settingsKey ?? '')
    && (plan.scope
      ? isSameInstanceScope(mounted.scope, plan.scope)
      : mounted.scope === null); // 双方都取不到范围：同一个临时实例（R6）
  if (sameInstance) {
    syncRecordedScope(mounted, plan.scope);
    featurePanel.classList.add('body-ready');
    const contextForUpdate = buildInstanceContext(context, plan, mounted);
    // 无可见性翻转时，上下文没有实际变化就不多回调（可见性通知的契约）。
    // identity / pinned 每次重建但内容稳定，逐键比较（对象走 JSON）。
    if (!mounted.lastContext || !isSamePanelContext(contextForUpdate, mounted.lastContext)) {
      mounted.lastContext = contextForUpdate;
      panel.onContextUpdate?.(mounted.bodyEl, contextForUpdate);
    }
    return;
  }
  leaveInPlaceContent('switch'); // 同时收旧结构在位容器与登记表在位实例
  const stashed = findStashedEntry(panelId, plan);
  if (stashed) {
    unstashRegisteredEntry(stashed); // 先显示
    syncRecordedScope(stashed, plan.scope);
    // 接回 = 可见性翻转 true + 可能的上下文推进（固定页签的 head 接续），
    // 合并成一次回调（先显示再通知）。
    const contextForUpdate = { ...buildInstanceContext(context, plan, stashed), visible: true };
    stashed.visible = true;
    stashed.lastContext = contextForUpdate;
    panel.onContextUpdate?.(stashed.bodyEl, contextForUpdate);
  } else {
    createInstanceEntry(panel, panelId, plan, context);
  }
  featurePanel.classList.add('body-ready');
  // 底部渐变与字符串面板同口径，但量的是在位实例（实例不在 body 里）；
  // 内层滚动容器同样检查
  const mountedNow = findMountedInstanceEntry();
  const instanceRoot = mountedNow ? mountedNow.bodyEl : null;
  const innerScroll = instanceRoot?.querySelector?.('.logf-list') || null;
  featurePanel.classList.toggle('scrollable',
    (instanceRoot && instanceRoot.scrollHeight > instanceRoot.clientHeight + 4)
    || (innerScroll && innerScroll.scrollHeight > innerScroll.clientHeight + 4));
}

/**
 * 面板当前实现的版本指纹：优先用注册项的寿命边界（scope——懒加载实现是
 * 「插件 id + 模块 url」，非懒加载即插件 id），占位用它的模块 url 兜底。
 * 同一面板 id 在各工作空间钉不同版本时，这份指纹不同，据此决定是否重挂。
 */
function panelImplementationOf(panel) {
  if (!panel) return '';
  return String(panel.scope || panel.stub?.url || '');
}

function mountContainerPanel(panel, panelId, context) {
  // 共用容器可能残留上一个字符串面板的 innerHTML 内容（容器→字符串→容器的
  // 切换链），挂载前清空，与声明面板实例入口同口径。
  featurePanelBody.innerHTML = '';
  // 换实现重挂（同一面板、另一版本的模块）时 unmountContainerPanel 会清掉
  // dataset.panel；这里随挂载重新认领，body 归属仍是这个面板。
  featurePanelBody.dataset.panel = panelId;
  // ADR-0056 §4：shadow 隔离面板拿到的 bodyEl 是 shadow root。shadow root 只能随宿主
  // 元素一起消失，而 featurePanelBody 由全部面板共用——挂上去之后其余面板写进来的
  // 普通子节点全部不可见。所以 shadow 面板各占一个包装元素作 shadow host，卸载时随
  // 下面的 innerHTML 清空一并移除；宿主自有容器样式（.feature-panel-body）留在外层。
  let bodyEl = featurePanelBody;
  let shadowHost = null;
  if (panel.isolation === 'shadow') {
    shadowHost = document.createElement('div');
    shadowHost.className = 'feature-panel-shadow-host';
    featurePanelBody.appendChild(shadowHost);
    bodyEl = shadowHost.attachShadow({ mode: 'open' });
  }
  mountedContainer = {
    id: panelId,
    node: bodyEl,
    ...(shadowHost ? { cleanupNode: shadowHost } : {}),
    settingsKey: context.settingsKey,
    // 版本指纹：同一面板 id 在不同工作空间可能是另一版实现（注册键带
    // @工作空间 后缀、scope 不同）。切工作空间时据此判定要不要重挂。
    implementation: panelImplementationOf(panel),
    unmount: panel.unmountBody || null,
  };
  try {
    const started = performance.now();
    panel.mountBody(bodyEl, context);
    if (mountedContainer?.node === bodyEl) mountedContainer.mountMs = performance.now() - started;
  } catch (err) {
    console.error(`[panel:${panelId}] mountBody failed`, err);
    shadowHost?.remove();
    mountedContainer = null; // 挂载失败视作未挂载，防幽灵 unmount
  }
  featurePanel.classList.add('body-ready');
}

// Read-only projection of the current window; floating content belongs to its original instance.
export function readPanelDiagnostics() {
  const floating = new Set();
  const detached = [];
  for (const { id, home } of window.ClawHost.getFloatLayoutState()) {
    const entry = findEntryByHostNode(home);
    if (entry) floating.add(entry);
    else if (mountedContainer?.node && home && (mountedContainer.node === home || mountedContainer.node.contains?.(home))) floating.add(mountedContainer);
    else detached.push({ id, state: 'floating-component', mountMs: null });
  }
  const rows = [...panelInstances.values()].map(entry => ({
    id: entry.panelId, state: floating.has(entry) ? 'floating' : entry.stashed ? 'hidden' : 'visible', mountMs: entry.mountMs ?? null,
  }));
  if (mountedContainer) rows.push({ id: mountedContainer.id, state: floating.has(mountedContainer) ? 'floating' : 'visible', mountMs: mountedContainer.mountMs ?? null });
  else if (!findMountedInstanceEntry() && activeFeaturePanel && featurePanelBody.dataset.panel === activeFeaturePanel && featurePanel.classList.contains('body-ready')) {
    rows.push({ id: activeFeaturePanel, state: 'visible', mountMs: null });
  }
  return [...rows, ...detached];
}

export function renderFeaturePanel(options = {}) {
  // ── 泛化焦点保持：任何 featurePanelBody 内的 input/textarea 都保护 ──
  const activeElement = document.activeElement;
  let focusRestore = null;
  if (activeElement && featurePanelBody.contains(activeElement)) {
    const tag = activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      // 构建 CSS 选择器，在 innerHTML 替换后重新定位元素
      let selector = tag.toLowerCase();
      const role = activeElement.getAttribute('data-files-role');
      const id = activeElement.id;
      const cls = typeof activeElement.className === 'string' ? activeElement.className.trim() : '';
      if (role) {
        selector += `[data-files-role="${role}"]`;
      } else if (id) {
        selector += `#${id}`;
      } else if (cls) {
        selector += '.' + cls.split(/\s+/).join('.');
      }
      focusRestore = {
        selector,
        value: activeElement.value,
        selectionStart: typeof activeElement.selectionStart === 'number' ? activeElement.selectionStart : null,
        selectionEnd: typeof activeElement.selectionEnd === 'number' ? activeElement.selectionEnd : null,
      };
    }
  }

  if (!activeFeaturePanel || !window.ClawPanels.get(activeFeaturePanel)) {
    featurePanelRenderVersion += 1;
    _panelBodyHtmlCache.clear();
    leaveInPlaceContent('close'); // 保活登记实例暂存，其余在位内容卸载
    featurePanel.classList.remove('open');
    featurePanel.classList.remove('body-ready');
    document.querySelector('.main-content')?.classList.remove('panel-open');
    featurePanelTitle.textContent = t('panel_structure');
    const closedStrip = document.getElementById('feature-panel-scenes');
    if (closedStrip) closedStrip.innerHTML = '';
    featurePanelBody.innerHTML = wrapPanelContent(window.getFeaturePanelEmptyHtml()); // 桥接期：定义于 app-core
    document.querySelectorAll('.rail-button[data-panel]').forEach(button => button.classList.remove('active'));
    // 清理可能残留的 Feature 详情弹窗 portal
    renderFeatureDetailOverlay(null);
    return;
  }

  const panel = window.ClawPanels.get(activeFeaturePanel);
  const panelId = activeFeaturePanel;
  // 切换到非 hooks 面板时，清理 Feature 详情弹窗
  if (panelId !== 'hooks') {
    renderFeatureDetailOverlay(null);
  }
  const prevPanelId = featurePanelBody.dataset.panel;
  featurePanelBody.dataset.panel = panelId;
  const renderVersion = featurePanelRenderVersion + 1;
  featurePanelRenderVersion = renderVersion;
  // 仅在面板打开转换时同步宽度变量：打开状态下的重渲染（如 poll 数据更新）
  // 不得覆写宽度，否则拖动调整中会被闪回全局 featurePanelWidth（尤其收回区拖动）。
  const wasOpen = featurePanel.classList.contains('open');
  featurePanel.classList.add('open');
  document.querySelector('.main-content')?.classList.add('panel-open');
  if (!wasOpen) {
    featurePanel.style.setProperty('--feature-panel-width', getFeaturePanelWidth() + 'px');
  }
  const isContainerPanel = typeof panel.mountBody === 'function';
  // 声明 binding 的面板：overlay 在实例计划内部消费，基础上下文不再合并
  const panelContext = isContainerPanel
    ? pluginPanelContext(panelId, { skipOverlay: isBindingDeclared(panel) })
    : null;
  featurePanelTitle.textContent = panelContext?.panelTitle
    ?? (typeof panel.title === 'function' ? panel.title() : panel.title);
  // 现场页签槽位：声明 scenes.renderStrip 的面板自绘内容，其余面板清空
  const scenesStrip = document.getElementById('feature-panel-scenes');
  if (scenesStrip) {
    if (isContainerPanel && panel.scenes?.renderStrip) panel.scenes.renderStrip(scenesStrip);
    else scenesStrip.innerHTML = '';
  }
  document.querySelectorAll('.rail-button[data-panel]').forEach(button => {
    button.classList.toggle('active', button.dataset.panel === activeFeaturePanel);
  });

  const commitPanelBody = () => {
    if (renderVersion !== featurePanelRenderVersion || activeFeaturePanel !== panelId) {
      return;
    }

    // ── 懒面板（ADR-0044 P3）：stub 占位，真实现随插件按需装载 ──
    // 加载中显示占位并发起 ensurePlugin；失败显式错误态（不自动重试，
    // 恢复靠刷新页面——与 APP 插件装载失败同口径）。装载落定后
    // onPluginLoadSettled 订阅触发重渲染，real 已替换 stub，走正常路径。
    if (panel.stub) {
      leaveInPlaceContent('stub'); // 防御：stub 面板不应有挂载中的容器
      // 带上 stub.url 查这一版的状态：同一插件可能按工作空间钉了多个版本，
      // 省略 url 只能任取一个实例的状态，另一版失败会让本版被误报成错误态。
      const loadState = window.ClawHost
        && window.ClawHost.getPluginLoadState(panel.stub.pluginId, panel.stub.url);
      if (loadState === 'failed') {
        featurePanelBody.innerHTML = wrapPanelContent(
          '<div class="feature-panel-empty"><div>' + escapeHtml(t('panel_lazy_failed')) + '</div></div>');
        featurePanel.classList.add('body-ready');
        return;
      }
      featurePanelBody.innerHTML = wrapPanelContent(
        '<div class="feature-panel-empty"><div>' + escapeHtml(t('panel_lazy_loading')) + '</div></div>');
      featurePanel.classList.add('body-ready');
      if (window.ClawHost) window.ClawHost.ensurePlugin(panel.stub.pluginId, panel.stub.url);
      return;
    }

    // ── 容器型面板（ADR-0044 P2c / ADR-0059 实例登记）──
    const context = panelContext;
    // 声明 binding 的面板走实例登记：原地更新 / 暂存接回 / 新建由
    // renderRegisteredInstance 单实现处理（含旧在位实例的收回）。
    if (isContainerPanel && isBindingDeclared(panel)) {
      renderRegisteredInstance(panel, panelId, context);
      return;
    }
    // 挂载中的容器面板与当前面板/设置绑定不一致时先卸载。覆盖「容器→容器」
    // 切换，也覆盖「容器→字符串」切换（innerHTML 路径会销毁其 DOM，必须先
    // 给 unmountBody 清理定时器/订阅的机会）。「字符串→容器」无挂载，直挂。
    reclaimRegisteredInstance('switch'); // 登记实例在位而本面板未声明：切走即收回
    if (mountedContainer
      && (mountedContainer.id !== panelId
        || mountedContainer.settingsKey !== context.settingsKey
        || mountedContainer.implementation !== panelImplementationOf(panel))) {
      unmountContainerPanel('switch');
    }
    if (typeof panel.mountBody === 'function') {
      if (!mountedContainer) {
        mountContainerPanel(panel, panelId, context);
      } else {
        // 已挂载的重渲染（轮询/接续触发）：上下文交给面板自行 diff
        panel.onContextUpdate?.(mountedContainer.node, context);
        featurePanel.classList.add('body-ready');
      }
      return;
    }

    // 面板声明 preserveOnReRender 时，如果当前 body 已经属于该面板且有内容，
    // 跳过 innerHTML 替换以保留交互状态（事件监听器、输入焦点等）。
    // 注意：必须用 prevPanelId 判断，因为 dataset.panel 已经被设为新值。
    // 切换面板时 prevPanelId !== panelId，不会跳过首次渲染。
    if (panel.preserveOnReRender && prevPanelId === panelId && featurePanelBody.children.length > 0) {
      featurePanel.classList.add('body-ready');
      return;
    }

    // ── 滚动位置保持：innerHTML 替换会重置所有 scrollTop ──
    // 日志面板等使用内部滚动容器（.logf-list）的面板，body 本身不滚，
    // 必须一并保存/恢复内层滚动位置，否则全量重建后视图跳回顶部。
    const _savedBodyScrollTop = featurePanelBody.scrollTop;
    const _prevInnerScroll = featurePanelBody.querySelector('.logf-list');
    const _savedInnerScrollTop = _prevInnerScroll ? _prevInnerScroll.scrollTop : null;

    const nextHtml = panel.render();

    // 内容签名去重：同面板、HTML 未变且 body 非空时跳过 DOM 替换。
    // 面板切换（prevPanelId !== panelId）与 deferBody 清空（children 为 0）不适用。
    if (prevPanelId === panelId && featurePanelBody.children.length > 0 && _panelBodyHtmlCache.get(panelId) === nextHtml) {
      featurePanel.classList.add('body-ready');
      return;
    }
    _panelBodyHtmlCache.set(panelId, nextHtml);

    featurePanelBody.innerHTML = panel.fullBleed ? nextHtml : wrapPanelContent(nextHtml);
    if (featurePanelBody.querySelector('.markdown-body')) {
      enhanceMathInElement(featurePanelBody);
    }

    // ClawSelect 增强：渲染后接管 data-claw-select 下拉
    if (window.ClawSelect && featurePanelBody.querySelector('select[data-claw-select]')) {
      window.ClawSelect.enhanceAll(featurePanelBody);
    }

    // 恢复滚动位置
    featurePanelBody.scrollTop = _savedBodyScrollTop;
    if (_savedInnerScrollTop != null) {
      const innerScroll = featurePanelBody.querySelector('.logf-list');
      if (innerScroll) innerScroll.scrollTop = _savedInnerScrollTop;
    }

    if (focusRestore) {
      const el = featurePanelBody.querySelector(focusRestore.selector);
      if (el) {
        // 恢复用户正在输入的值（重新渲染的 HTML 可能带有过期值）
        if (focusRestore.value != null && el.value !== focusRestore.value) {
          el.value = focusRestore.value;
        }
        el.focus();
        if (focusRestore.selectionStart != null && focusRestore.selectionEnd != null && typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(focusRestore.selectionStart, focusRestore.selectionEnd);
        }
      }
    }

    featurePanel.classList.add('body-ready');

    // 底部渐变：内容溢出时显示渐隐遮罩。
    // 日志面板使用内部滚动容器（.logf-list），body 本身不再溢出，需一并检查内层。
    const innerScroll = featurePanelBody.querySelector('.logf-list');
    featurePanel.classList.toggle('scrollable',
      featurePanelBody.scrollHeight > featurePanelBody.clientHeight + 4
      || (innerScroll && innerScroll.scrollHeight > innerScroll.clientHeight + 4));
  };

  if (options.deferBody === true) {
    featurePanel.classList.remove('body-ready');
    leaveInPlaceContent('defer'); // body 将被清空，在位内容（含登记实例）先收回
    featurePanelBody.innerHTML = '';
    runAfterPanelOpenFrame(commitPanelBody);
    return;
  }

  commitPanelBody();
}

/**
 * 面板生命周期统一经注册表元数据分发（ADR-0044 P2）：onOpen / onClose
 * 声明在 panels.register 的元数据上，编排层按事件名取钩子调用。
 * 钩子抛错只记录不中断——面板生命周期的失败不应拖垮开关面板本身。
 */
function notifyPanelLifecycle(panelId, hookName) {
  if (!panelId) return;
  const meta = window.ClawPanels.get(panelId);
  const hook = meta && typeof meta[hookName] === 'function' ? meta[hookName] : null;
  if (!hook) return;
  try {
    hook();
  } catch (err) {
    console.error(`[panel:${panelId}] ${hookName} failed`, err);
  }
}

export async function openPanelRequest(request) {
  const fail = (reason) => ({ ok: false, reason });
  if (!request || typeof request !== 'object' || typeof request.type !== 'string' || !request.type.trim()
      || !request.identity || typeof request.identity.agentId !== 'string' || !request.identity.agentId.trim()
      || typeof request.identity.sessionId !== 'string' || !request.identity.sessionId.trim()
      || !request.target || typeof request.target.path !== 'string' || !request.target.path.trim()
      || (request.params?.line != null && (!Number.isInteger(request.params.line) || request.params.line < 1))) {
    return fail('invalid_request');
  }
  const panel = window.ClawPanels.getOpenHandler(request.type);
  if (!panel) return fail('no_panel');
  const agentId = window.getCurrentHostAgentRecord?.()?.id || window.focusedAgentId;
  const available = window.ClawPanels.getAvailable({ agentId, surface: 'chat' }).some((item) => item.id === panel.id);
  if (!available || panel.stub) return fail('panel_unavailable');
  const scene = panel.scenes?.selectForNavigation;
  if (scene) {
    try { if (scene(request) !== true) return fail('no_scene'); }
    catch (error) { console.error(`[panel:${panel.id}] selectForNavigation failed`, error); return fail('panel_error'); }
  }
  if (pendingPanelRequest) {
    pendingPanelRequest.resolve(fail('superseded'));
    pendingPanelRequest = null;
  }
  const registeredPanel = isBindingDeclared(panel);
  let expectedScope = null;
  let expectedInstanceKey = '';
  if (registeredPanel) {
    const plan = resolveInstancePlan(panel, panel.id, pluginPanelContext(panel.id, { skipOverlay: true }));
    expectedScope = plan.scope;
    expectedInstanceKey = plan.instanceKey;
  }
  const version = ++pendingPanelRequestVersion;
  const promise = new Promise((resolve) => {
    pendingPanelRequest = { version, request, panelId: panel.id, expectedScope, expectedInstanceKey, resolve };
  });
  if (activeFeaturePanel !== panel.id) toggleFeaturePanel(panel.id);
  else renderFeaturePanel();
  runAfterPanelOpenFrame(() => {
    const pending = pendingPanelRequest;
    if (pending?.version !== version) return;
    const currentPanel = window.ClawPanels.get(pending.panelId);
    if (pending.panelId !== panel.id || activeFeaturePanel !== panel.id) {
      pendingPanelRequest = null;
      pending.resolve(fail('superseded'));
      return;
    }
    // 在位校验（ADR-0059）：登记实例按归属范围做同一实例判定（R4），
    // 双方都取不到范围视为同一个临时实例；未声明面板只看在位容器身份。
    let inPlaceNode;
    if (registeredPanel) {
      const entry = findMountedInstanceEntry(panel.id);
      if (!entry || entry.node.isConnected === false) {
        pendingPanelRequest = null;
        pending.resolve(fail('panel_error'));
        return;
      }
      const scopeOk = pending.expectedScope
        ? isSameInstanceScope(entry.scope, pending.expectedScope)
        : entry.scope === null && (entry.instanceKey || '') === pending.expectedInstanceKey;
      if (!scopeOk) {
        pendingPanelRequest = null;
        pending.resolve(fail('superseded'));
        return;
      }
      inPlaceNode = entry.bodyEl;
    } else {
      const mounted = mountedContainer;
      if (!mounted || mounted.id !== panel.id || mounted.node?.isConnected === false) {
        pendingPanelRequest = null;
        pending.resolve(fail('panel_error'));
        return;
      }
      inPlaceNode = mounted.node;
    }
    if (!currentPanel || currentPanel.stub) {
      pendingPanelRequest = null;
      pending.resolve(fail('panel_unavailable'));
      return;
    }
    if (pendingPanelRequest !== pending) return;
    let result;
    try { currentPanel.onNavigate(inPlaceNode, pending.request); result = { ok: true, panelId: currentPanel.id }; }
    catch (error) { console.error(`[panel:${currentPanel.id}] onNavigate failed`, error); result = fail('panel_error'); }
    pendingPanelRequest = null;
    pending.resolve(result);
  });
  return promise;
}

let pendingPanelRequest = null;
let pendingPanelRequestVersion = 0;

/**
 * 呈现当前的右栏投影（ADR-0067 §4.2）：以 `activeFeaturePanel` 为准，可重复调用。
 *
 * 不变量：函数返回时屏幕等于投影。打开动作内部可能被级联（空间不足）改回
 * 关闭，此时在同一调用里把最终状态渲染出来，绝不留下「内部关闭、屏幕打开」。
 *
 * 生命周期矩阵由此统一：关→开 `onOpen`；开→关 `onClose`；X→Y 是
 * `onClose(X)` + `onOpen(Y)`；级联在打开动作内部收起时，刚打开的面板从未真正
 * 打开，不发它的 `onOpen`，也不补发 `onClose`（切换时只发已经发出的
 * `onClose(X)`）。从全关到打开才延迟正文（一次宽度突变的入场动画），其余路径
 * 同步提交。
 *
 * 注入给 panel-layout-state（setPanelPresenter）：对账只算投影，呈现动作在这。
 */
function presentPanelTransition({ userAction = false, anchor = null, arrived = false } = {}) {
  const next = activeFeaturePanel;
  const previous = lastPresented;
  // 到达页面而投影值未变（两个页面开着同一个面板）：容器保持展开，正文要按
  // 新页面的实例重算——呈现一次，但不发 onClose/onOpen（不是开关，是换内容）。
  if (next === previous) {
    if (arrived && next) renderFeaturePanel();
    return;
  }
  if (previous && previous !== next) notifyPanelLifecycle(previous, 'onClose');
  renderFeaturePanel({ deferBody: !previous && !!next });
  // 面板打开使中央区低于阈值时做级联适配（收左栏 → 缩右栏 → 仍不足则记
  // 空间不足）。级联会改写投影，所以之后必须以投影为准重新呈现。
  if (next && typeof window._cascadeCentralWidth === 'function') { // 桥接期：定义于 app-ui
    window._cascadeCentralWidth();
  }
  const shown = activeFeaturePanel; // 级联可能已强制收起
  // 级联在本次动作内部收起：屏幕上还留着打开态，同一调用里渲染最终状态。
  if (shown !== next) renderFeaturePanel();
  // 只有真正打开过的面板才发 onOpen：刚打开就被收起时它从未呈现给用户。
  if (shown && shown !== previous && shown === next) notifyPanelLifecycle(shown, 'onOpen');
  lastPresented = shown;
  // 用户动作引起的宽度突变：下一帧布局应用后恢复阅读位置（跟随模式锁底 /
  // 非跟随锚定到正在读的行），并恢复拖动期间抑制的观察器。
  if (!userAction || !anchor || typeof window.applyChatViewportAnchor !== 'function') return;
  requestAnimationFrame(() => {
    window.applyChatViewportAnchor(anchor);
    if (typeof window.resumeChatViewportObservers === 'function') {
      window.resumeChatViewportObservers();
    }
    if (anchor.mode === 'follow' && typeof window.scheduleFollowLatestSettlePass === 'function') {
      window.scheduleFollowLatestSettlePass();
    }
  });
}

export function toggleFeaturePanel(panelId) {
  // 捕获滚动锚点：panel 开/关是一次重大宽度突变，需要在布局应用后
  // 恢复阅读位置（跟随模式锁底 / 非跟随锚定到正在读的行）。
  const _anchor = (typeof window.captureChatViewportAnchor === 'function') // 桥接期：定义于 chat-viewport
    ? window.captureChatViewportAnchor() : null;
  let _suppressApplied = false;
  if (_anchor && typeof window.suppressChatViewportObservers === 'function') {
    window.suppressChatViewportObservers(500);
    _suppressApplied = true;
  }

  // 用户明确打开 / 切换 / 关闭：写当前页面的记录再对账（ADR-0067 不变量 3）。
  const wasOpen = activeFeaturePanel === panelId;
  const result = setPanelForCurrentPage(wasOpen ? null : panelId, { anchor: _anchor });

  // 投影没变（面板在当前页面不可用等）时不经过呈现动作，观察器得由这里恢复，
  // 否则抑制窗口会挂满 500ms。
  if (_anchor && _suppressApplied && !result?.changed && typeof window.resumeChatViewportObservers === 'function') {
    window.resumeChatViewportObservers();
  }
}

// ═══════════════════════════════════════════════════════════════
// rail 按钮注册表派生（ADR-0044 P2b）
// ═══════════════════════════════════════════════════════════════
//
// 右栏按钮不再手写于 index.html：注册元数据带 icon 的面板在此生成按钮。
// id 约定 rail-<panelId>、徽标 rail-<panelId>-badge（todo-plan / bg-panel /
// generative-ui-panel 经 getElementById 引用，不可破坏）。order 字段标记
// 可自定义面板（进自定义弹窗、可拖拽排序），无 order 的面板按钮生成但由
// rail-customize 强制隐藏（行为等价此前的 CUSTOMIZABLE_PANEL_ORDER 屏蔽）。

function railButtonTitle(panel) {
  const lang = getCurrentLanguage() === 'en' ? 'en' : 'zh';
  const meta = panel.label;
  if (meta && typeof meta === 'object') return meta[lang] || meta.en || panel.id;
  return typeof panel.title === 'function' ? panel.title() : panel.title;
}

function createRailButton(panel) {
  const btn = document.createElement('button');
  btn.className = 'rail-button';
  btn.id = 'rail-' + panel.id;
  btn.type = 'button';
  btn.title = railButtonTitle(panel);
  btn.dataset.panel = panel.id;
  btn.innerHTML = panel.icon + (panel.badge
    ? '<span class="rail-badge" id="rail-' + panel.id + '-badge"></span>'
    : '');
  btn.addEventListener('click', () => {
    // scenes 面板可接管图标点击（如「回到默认现场」）；返回 false 走常规开关
    if (panel.scenes?.activateDefault?.()) return;
    toggleFeaturePanel(panel.id);
  });
  return btn;
}

/**
 * 按注册表同步 rail 按钮（幂等，轻量，可高频调用）：
 *   - 注册面板带 icon 且按钮缺席 → 生成并按序插入（customizable 的 order
 *     在前，其余按注册序垫底，统一插到 rail-spacer 之前）
 *   - 按钮指向的面板已不在注册表（或不再有 icon）→ 移除按钮
 * 面板可用性（when 过滤）不在此处管——renderCurrentMainView 对按钮
 * display 的控制照旧。语言切换后 title 重算经再次调用本函数完成。
 */
export function syncRailButtons() {
  const rail = document.getElementById('right-rail');
  if (!rail) return;
  const panels = window.ClawPanels.getAll().filter((p) => p.icon);
  const panelById = new Map(panels.map((p) => [p.id, p]));

  let domChanged = false;

  // 孤儿按钮清理：面板被摘除（如插件卸载）时按钮随之消失
  rail.querySelectorAll('.rail-button[data-panel]').forEach((btn) => {
    const meta = panelById.get(btn.dataset.panel);
    if (!meta || btn.id !== 'rail-' + meta.id) {
      btn.remove();
      domChanged = true;
    }
  });

  const anchor = rail.querySelector('.rail-spacer');
  const insertAt = (el) => rail.insertBefore(el, anchor || null);

  // 生成顺序先按插件默认 order；applyRailConfig 随后依据工作空间服务端配置重放用户排序。
  const ordered = [...panels].sort((a, b) =>
    (a.order ?? Infinity) - (b.order ?? Infinity) || 0);
  for (const panel of ordered) {
    let btn = document.getElementById('rail-' + panel.id);
    if (!btn || !rail.contains(btn)) {
      btn = createRailButton(panel);
      insertAt(btn);
      domChanged = true;
      continue;
    }
    // 已存在的按钮刷新 title（语言切换）
    btn.title = railButtonTitle(panel);
  }

  // 按钮集合变化后重放 rail-customize 配置：用户的自定义排序与可见性
  // （localStorage）只作用于 DOM 里的按钮，而 rail-customize 的初始化
  // 早于首次按钮生成，新生成的按钮不经 applyConfig 处理——否则会出现
  // 「用户隐藏的面板重新显示」与「自定义面板按钮滞留 rail 顶部」两类
  // 回归（applyConfig 同时负责 custBtn 在面板区末尾的归位）。
  if (domChanged && typeof window.applyRailConfig === 'function') { // 桥接期：定义于 rail-customize
    window.applyRailConfig();
  }
}

// ═══════════════════════════════════════════════════════════════
// 面板摘除联动（ADR-0044 效果归属）
// ═══════════════════════════════════════════════════════════════

// 面板从注册表被摘除（如所属插件卸载）时，若它正打开，走空面板渲染把
// body 清空、open class 撤下、按钮 active 态复位。注册表不知道打开状态，
// 这层清理只能由编排层完成，经 setPanelTeardownHook 注入给 claw-host。
if (window.ClawHost && typeof window.ClawHost.setPanelTeardownHook === 'function') {
  // agentId 是被摘除的那份注册所属的工作空间（裸键为空串）。面板按工作空间
  // 各用各的版本，A 的声明退场不得波及 B 里的同名面板：实例只释放被摘那份
  // 工作空间的（空串 = 内置面板 / APP 插件，没有工作空间维度，全部释放），
  // 记录也只清该工作空间的所有页面。当前打开的面板若还可用（别的工作空间
  // 的同名注册仍在），对账不会收起它——它的投影由对账按可用性自行决定。
  window.ClawHost.setPanelTeardownHook((panelId, { agentId } = {}) => {
    const workspaceId = String(agentId || '');
    if (!workspaceId) {
      // R9：面板从注册表消失时，它的全部登记实例（含暂存）都要卸载并移除，
      // 不只是当前打开的那个
      releaseAllRegisteredInstances(panelId);
    } else {
      // 只收这个工作空间的实例（含暂存的）。其他工作空间的实例原样保留。
      releaseRegisteredInstancesForWorkspace(panelId, workspaceId);
    }
    // 被摘除的面板的记录全部清掉（ADR-0067 不变量 3）；对账随即把投影
    // 收起来并呈现关闭态，不需要这里再手动重渲染。
    clearPanelRecordsOf(panelId, workspaceId || undefined);
  });
}

// 懒面板装载落定联动（ADR-0044 P3）：打开中的面板若由刚落定的插件提供，
// 重渲染一次——成功落定时 stub 已被 real 替换（real.owner === pluginId），
// 切真面板内容；失败落定时 stub 仍在（stub.pluginId === pluginId），进错误态。
// 其他插件的装载落定与当前面板无关，不触发。
if (window.ClawHost && typeof window.ClawHost.onPluginLoadSettled === 'function') {
  window.ClawHost.onPluginLoadSettled((pluginId) => {
    if (!activeFeaturePanel) return;
    const panel = window.ClawPanels.get(activeFeaturePanel);
    if (!panel) return;
    if ((panel.stub && panel.stub.pluginId === pluginId) || panel.owner === pluginId) {
      // stub→real 落定：打开时的 onOpen 落在 stub 元数据上（无钩子，no-op），
      // 真实现就位后补发一次——auto-refresh 等随打开启动的资源由此启动
      // （行为等价迁移的关键一环；失败落定 panel 仍是 stub，不补发）
      if (panel.owner === pluginId) {
        notifyPanelLifecycle(activeFeaturePanel, 'onOpen');
      }
      renderFeaturePanel();
    }
  });
}

// ── 兼容桥（仍有 classic / 未迁移消费方的入口）────────────────────────
// renderFeaturePanel ← app-ui.js（面板入口闭包与 renderCurrentMainView 链）、
//   i18n-environment-state（ESM，applyLanguage 的 window 调用）、todo-plan /
//   debug-preflight（ESM，按 window 取）、悬置域（resources-viewer / wg-*）。
// syncRailButtons ← app-ui.js、i18n-environment-state、feature-ui-registry。
// syncPanelBodyHtmlCache ← panel-plugins/git.js（面板自刷后重算签名缓存）。
// 注册相位：模块顶层（deferred ESM 相）。上述消费点全部在函数体内、且都在
// boot 之后；首屏渲染的 syncRailButtons 调用发生在 boot（晚于本模块求值），
// classic 相（加载期顶层）对本域零读写。
// 注销条件：app-ui / rail-customize / 悬置域迁移后改 import；
// i18n-environment-state / todo-plan / debug-preflight / git 面板的窗口取用改 import。
// openPanelRequest 不上桥：唯一调用方 chat-renderer 直接 import，没有经 window 取用的
// 消费方。桥键新增须伴随 classic 消费方（桥债 ratchet，
// test/kernel-bridge-debt-gate.test.js），出现时再随消费方登记。
// toggleFeaturePanel 的位置只经具名 import 消费（files-scenes 的面板切换与
// 本模块内部调用），不上桥。
// ── 右栏布局状态的注入（ADR-0067 §4.2）─────────────────────────────
// 状态模块不 import 面板宿主与布局存储（否则成环）：呈现动作、镜像写出、
// 种子回调由这里在模块相注入。时序与本文件其他顶层语句一致（模块求值相），
// 都早于首屏渲染。
setPanelPresenter(presentPanelTransition);
setOpenPageSink(setLayoutOpenPage);
setOpenPageListener(onLayoutOpenPageLoaded);

const bridged = { renderFeaturePanel, syncRailButtons, syncPanelBodyHtmlCache };

window.KernelState.defineKey('debug-panel-host', 'renderFeaturePanel', renderFeaturePanel);
window.KernelState.defineKey('debug-panel-host', 'syncRailButtons', syncRailButtons);
window.KernelState.defineKey('debug-panel-host', 'syncPanelBodyHtmlCache', syncPanelBodyHtmlCache);
window.KernelState.claim('debug-panel-host', {
  get: (key) => bridged[key],
  set: (key, value) => { bridged[key] = value; },
});
