/**
 * files-scenes.js — 文件面板「对话页签」域（宿主 scenes 能力的首个实现）
 *
 * 页签模型：面板标题恒为「文件」；上方一排对话页签——已固定的对话各占
 * 一个页签（对话标题 + 关闭，任何视角下都能认出所属对话），末尾是「当前
 * 对话」页签（字面标注，hover 提示当前对话名），跟随当前对话并带图钉按钮，
 * 点图钉即把当前对话固定成页签；当前对话已固定时当前页签隐藏（那个固定
 * 页签就是它）。固定页签的现场（目录树 + 打开文件 + 分栏）在切对话、切
 * 面板、收起右栏时保活；接续按线程 head session 重新寻址文件请求，绝不
 * 改投当前焦点对话。分支是另一条线程，天然不会被接走（身份按 threadId 认）。
 *
 * 分工：本模块只管文件域的事实与页签 UI（哪些对话固定了、选中谁、怎么
 * 固定、怎么解析线程 head）；实例的保活/暂存/恢复/卸载由 debug-panel-host
 * 的实例登记按归属范围（binding）通用处理，宿主不感知「文件」语义。
 *
 * 现场身份：agentId + threadId（无线程的会话退化为 sessionId，此时不跟随
 * 接续——head 无从解析）。固定页签跨页面刷新持久化（ADR-0060 决策 5）：固
 * 定/关闭/线程删除都同步进布局记录（panel-layout-store 的 instances 条目，
 * 地址通道随实例 setAddress 流动），刷新后本模块从记录惰性重建页签事实——
 * 实例不预先创建，页签首次显示时按常规渲染路径挂载，壳层把记录里的内容地
 * 址经上下文 address 下发，React 面板按地址还原页签/分栏。恢复前先刷新线
 * 程事实：记录指向的线程已删除的条目不恢复成页签并从记录删掉（加载时清理）；
 * 页面打开期间的线程删除经 SSE thread.deleted 在线清理（同样走关闭路径）。
 */
import { escapeHtml } from './markdown-utils.js';
import { activeFeaturePanel } from './render-entry-state.js';
import { readConversationVisit } from './conversation-visit.js';
import {
  renderFeaturePanel,
  toggleFeaturePanel,
  adoptSceneInstance,
  releaseSceneInstance,
} from './debug-panel-host.js';
import { getThreadById, getThreadForSession, refreshThreads, ClawThreads } from './thread-store.js';
import { currentConversationScope, currentWorkspaceScope, instanceKeyOf } from './panel-instance-identity.js';
import {
  notifyRegistryChanged,
  setLazyRecordKeys,
  setLayoutRecordsListener,
  deleteRecordEntry,
  getLayoutInstancesSnapshot,
} from './panel-layout-store.js';

const PANEL_ID = 'files';

// 创意工坊的目录不属于对话：一个项目（卡片）一个创作目录，对话共用它。按对话
// 分页签、把某个对话固定成页签在那里没有意义——工坊的面板就是一个目录现场，
// 跟随当前对话所属的项目。页签条不画，图钉不出现，面板上下文直接给当前身份。
const SINGLE_SCENE_AGENTS = new Set(['creative-workshop']);
function singleScene(identity = currentIdentity()) {
  return SINGLE_SCENE_AGENTS.has(identity.agentId);
}

// 「固定此对话」入口图标：正立图钉，与侧栏会话 pin（sidebar-render.js）同一字形。
// 这里必须是 SVG 而不是「+」文字——加号会被读成「新建」（设计系统 §6.3 也禁止
// 用文字符号冒充图标）。
const PIN_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1"/></svg>';

const pinnedScenes = new Map(); // key → { key, agentId, threadId, sessionId, label }
let selectedSceneKey = ''; // '' = 当前页签（跟随当前对话）

// ── 身份与标签 ────────────────────────────────────────────────────

function currentIdentity() {
  return currentConversationScope() || { agentId: currentWorkspaceScope()?.agentId || '', sessionId: '', threadId: '' };
}

function sessionLabel(identity) {
  const session = (window.allAgents || []).find?.((item) => item.sessionId === identity.sessionId);
  const thread = identity.agentId && identity.sessionId
    ? getThreadForSession(identity.agentId, identity.sessionId) : null;
  return thread?.title || session?.title || '对话';
}

function sceneKey(agentId, threadId, sessionId) {
  return `${agentId}:${threadId || sessionId}`;
}

/**
 * 生效的选中页签：显式选中优先；未显式选中而当前对话已固定时，选中它的固
 * 定页签（当前页签此刻是隐藏的——那个固定页签就是「当前对话」的视图）。
 * 这让刷新后恢复出的页签按地址还原内容，而不是悄悄落回跟随实例。
 */
function effectiveSelectedKey() {
  if (selectedSceneKey) return selectedSceneKey;
  const identity = currentIdentity();
  if (!identity.agentId || !identity.sessionId) return '';
  const key = sceneKey(identity.agentId, identity.threadId, identity.sessionId);
  return pinnedScenes.has(key) ? key : '';
}

/** 现场的文件请求目标：线程 head session（接续换代后自动指向新一代）。 */
function headSessionIdOf(scene) {
  if (!scene.threadId) return scene.sessionId;
  // 固定的是正在访问的线程时，和当前页签一起切换到已提交的正文，
  // 不受线程列表先到或迟到影响。只读历史没有可编辑访问，不参与此判断。
  const visit = readConversationVisit();
  if (visit?.agentId === scene.agentId && visit.threadId === scene.threadId) {
    const current = currentConversationScope();
    if (current) return current.sessionId;
  }
  return getThreadById(scene.threadId)?.headSessionId || scene.sessionId;
}

/** 固定现场登记给宿主的归属范围：线程号以固定时为准，sessionId 用当前 head。 */
function sceneScope(scene) {
  return {
    level: 'conversation',
    agentId: scene.agentId,
    threadId: scene.threadId || '',
    sessionId: headSessionIdOf(scene),
  };
}

// ── 页签操作 ───────────────────────────────────────────────────────

function refreshView() {
  renderStripIntoSlot();
  if (activeFeaturePanel === PANEL_ID) renderFeaturePanel();
  else toggleFeaturePanel(PANEL_ID);
}

function renderStripIntoSlot() {
  const slot = document.getElementById('feature-panel-scenes');
  if (slot) renderStrip(slot);
}

/**
 * 固定当前对话：刷新线程事实 → 以 threadId 登记页签 → 宿主把在位实例原地
 * 转正（DOM 不重建）。仅在当前页签（未选中固定页签）时可调用；重复固定
 * 同一对话是幂等的选中。
 */
export async function pinCurrentScene() {
  if (selectedSceneKey) return;
  await refreshThreads(true).catch(() => {});
  ensureThreadDeletionWatch();
  pruneDeletedThreadScenes(); // 固定前先对齐线程事实：已删线程的页签此刻收掉
  const identity = currentIdentity();
  if (!identity.agentId || !identity.sessionId) return;
  const threadId = identity.threadId;
  const key = sceneKey(identity.agentId, threadId, identity.sessionId);
  if (!pinnedScenes.has(key)) {
    pinnedScenes.set(key, {
      key,
      agentId: identity.agentId,
      threadId,
      sessionId: identity.sessionId,
      label: getThreadForSession(identity.agentId, identity.sessionId)?.title || sessionLabel(identity),
    });
  }
  selectedSceneKey = key;
  adoptSceneInstance(PANEL_ID, sceneScope(pinnedScenes.get(key)));
  refreshView();
}

export function selectCurrentScene() {
  selectedSceneKey = '';
  refreshView();
}

export function selectPinnedScene(key) {
  if (!pinnedScenes.has(key)) return false;
  selectedSceneKey = key;
  refreshView();
  return true;
}

export function closePinnedScene(key) {
  const scene = pinnedScenes.get(key);
  if (!scene) return false;
  pinnedScenes.delete(key);
  if (selectedSceneKey === key) selectedSceneKey = '';
  releaseSceneInstance(PANEL_ID, sceneScope(scene)); // 精确卸载该现场实例（暂存或在位）
  // 保护解除 → 布局记录里的条目随之删除（ADR-0060 决策 5：关页签删记录；
  // 无实例时 releaseSceneInstance 不动登记表，这里的通知就是对账删除的触发点）
  notifyRegistryChanged();
  refreshView();
  return true;
}

export function listPinnedScenes() {
  return [...pinnedScenes.values()];
}

// ── 固定页签的记录恢复与线程清理（ADR-0060 决策 5）───────────────
//
// 布局记录里本面板的 conversation 条目是固定页签的持久事实。恢复是惰性的：
// 这里只重建页签事实（pinnedScenes），实例等页签首次显示时由壳层按常规渲染
// 路径创建，创建时记录里的内容地址经上下文下发（React 面板按地址还原页签/
// 分栏）。条目在实例创建前由 store 的惰性键保护（setLazyRecordKeys），
// closePinnedScene 解除保护并删记录。

function threadsLoaded() {
  // thread-store 首次成功拉取后才写 lastThreadsSig（空列表也是 '[]'）。
  // 「还没加载」绝不能误判成「已删除」，清理与恢复都以它为前提。
  return String(ClawThreads?.lastThreadsSig || '') !== '';
}

/** 线程已删除的固定页签走用户关闭的同一条路径：页签、实例、记录一并清掉。 */
function pruneDeletedThreadScenes() {
  if (!threadsLoaded()) return;
  for (const scene of [...pinnedScenes.values()]) {
    if (scene.threadId && !getThreadById(scene.threadId)) closePinnedScene(scene.key);
  }
}

/**
 * 从布局记录恢复固定页签。返回 true = 完成过一次有效对账（无论恢复了几条），
 * false = 前提不满足（记录未加载 / 线程事实拉取失败），调用方择机重试。
 * 无线程的旧形态条目（按会话成键）原样恢复；scope.threadId 非空而线程已不
 * 存在的条目不恢复成页签，并从记录里删掉（加载时清理）。
 */
async function restorePinnedScenesFromRecords() {
  const records = getLayoutInstancesSnapshot();
  if (!records) return false;
  await refreshThreads(true).catch(() => {});
  if (!threadsLoaded()) return false;
  const dropped = [];
  for (const [instanceKey, record] of Object.entries(records)) {
    if (record?.panelId !== PANEL_ID || record.scope?.level !== 'conversation') continue;
    const threadId = String(record.scope.threadId || '');
    if (threadId && !getThreadById(threadId)) {
      dropped.push(instanceKey);
      continue;
    }
    const key = sceneKey(record.scope.agentId, threadId, record.scope.sessionId);
    if (pinnedScenes.has(key)) continue;
    pinnedScenes.set(key, {
      key,
      agentId: record.scope.agentId,
      threadId,
      sessionId: String(record.scope.sessionId || ''),
      label: (threadId && getThreadById(threadId)?.title) || '对话',
    });
  }
  if (dropped.length) {
    for (const instanceKey of dropped) deleteRecordEntry(instanceKey);
    notifyRegistryChanged(); // 记录删除的对账兜底（deleteRecordEntry 已落盘）
  }
  pruneDeletedThreadScenes(); // 记录之外：本次刷新发现的已删线程页签也一并收掉
  renderStripIntoSlot();
  if (activeFeaturePanel === PANEL_ID) renderFeaturePanel();
  return true;
}

let restoreChain = null;
let restoreChainAgent = null; // 在途恢复所属空间（恢复用的是它启动时的记录）
let restoreQueuedAgent; // 在途期间到达的别的空间，在途结束后补跑（undefined = 无）
let restoreSucceeded = false;
let restoreDoneAgent = null;
let currentRecordsAgent = null; // 当前已加载布局记录的空间（惰性保护判定用）

function settleRestore(runAgent, done) {
  restoreChain = null;
  restoreChainAgent = null;
  if (done) {
    restoreSucceeded = true;
    restoreDoneAgent = runAgent || null;
  }
  if (restoreQueuedAgent !== undefined) {
    const queuedAgent = restoreQueuedAgent;
    restoreQueuedAgent = undefined;
    // 补跑重新过入口：记录一致性门与幂等记账都在那里判（排队期间空间可能
    // 又切走了，或该空间记账已被在途恢复覆盖）
    tryRestorePinnedScenes(queuedAgent);
  }
}

/**
 * 恢复尝试入口（幂等、可高频调用）：同一空间成功过一次后恒为 no-op，换空间
 * 的触发会解除记账重新恢复；前提不满足时由下一次触发重试（布局加载监听器 /
 * 页签条渲染 / 固定动作）。并发触发合并成单次在途尝试；在途期间别的空间布局
 * 加载完成的话，在途结束后为那个空间补跑一次。
 *
 * 记录一致性门：触发先于该空间的布局加载完成时（内存快照还是别的空间的），
 * 立刻恢复只会对着错记录记账、把真正的布局加载挡死在幂等上——直接不动，
 * 等该空间的布局监听器 / 页签条渲染稍后再触发。
 */
function tryRestorePinnedScenes(agentId) {
  if (agentId && currentRecordsAgent !== agentId) return;
  if (restoreChain) {
    const space = agentId || null;
    if (space && space !== restoreChainAgent && restoreQueuedAgent === undefined) {
      restoreQueuedAgent = space;
    }
    return;
  }
  if (restoreSucceeded) {
    if (!agentId || agentId === restoreDoneAgent) return;
    restoreSucceeded = false;
    restoreDoneAgent = null;
  }
  restoreChainAgent = agentId || null;
  restoreChain = restorePinnedScenesFromRecords(agentId)
    .then((done) => settleRestore(agentId, done))
    .catch(() => settleRestore(agentId, false));
}

// 线程删除的在线清理：SSE thread.deleted → 强制刷新线程事实 → 对账清页签。
// 订阅惰性建立（SseClient 就绪才挂），失败静默——加载时清理兜底。
let deletionWatched = false;
function ensureThreadDeletionWatch() {
  if (deletionWatched) return;
  const client = window.ClawFW?.SseClient;
  if (typeof client?.subscribeThreadEvents !== 'function') return;
  deletionWatched = true;
  client.subscribeThreadEvents('*', (event) => {
    if (event?.type !== 'thread.deleted') return;
    void (async () => {
      await refreshThreads(true).catch(() => {});
      pruneDeletedThreadScenes();
    })();
  });
}

// 惰性键保护：还没被首次显示的固定页签条目（无实例）在对账中保留，直到页签
// 关闭解除保护（closePinnedScene → notifyRegistryChanged）。当前空间的恢复
// 尚未成功时（reload 后「记录已加载、线程事实未就绪」窗口、在途恢复与补跑期
// 间），记录里本面板的全部对话条目也按惰性键保护——此刻 pinnedScenes 还不
// 完整，不保护的话窗口内任何一次登记表通知都会把待恢复条目当孤儿对账清掉。
// 当前空间恢复成功后保护收敛为页签派生键（该丢弃的条目恢复路径已自己删掉，
// 不会误保护）。
setLazyRecordKeys(() => {
  const keys = [...pinnedScenes.values()]
    .map((scene) => instanceKeyOf(PANEL_ID, sceneScope(scene)))
    .filter(Boolean);
  if (restoreSucceeded && restoreDoneAgent
    && restoreDoneAgent === currentRecordsAgent) {
    return keys;
  }
  const records = getLayoutInstancesSnapshot() || {};
  for (const [instanceKey, record] of Object.entries(records)) {
    if (record?.panelId === PANEL_ID && record.scope?.level === 'conversation'
      && !keys.includes(instanceKey)) {
      keys.push(instanceKey);
    }
  }
  return keys;
});

// 布局记录每次加载完成（含切工作空间）都通知这里。恢复入口自己按空间幂等：
// 换空间的触发会解除旧空间的「已恢复」记账（如在途竞态下，记账被在途的首页
// 恢复占着，布局不会再加载第二次时，页签条渲染等触发也能解除）。这里只记当
// 前记录空间（惰性保护按它收敛）并触发恢复。
setLayoutRecordsListener((records, agentId) => {
  ensureThreadDeletionWatch();
  currentRecordsAgent = agentId || null;
  tryRestorePinnedScenes(agentId);
});

// ── scenes 能力面（交给面板注册元数据）──────────────────────────

/**
 * 宿主构建面板上下文时的现场覆盖（ADR-0059：overlay 只回答「这次显示哪个
 * 对话」）。当前页签给出跟随当前对话的 identity；固定页签按线程 head session
 * 寻址（接续换代时 identity 更新、归属范围不变 → 实例原地保留、请求重定向
 * 到新 head），并给出面板自己登记的归属范围 scope。pinned 标记面板内部
 * 「跟随当前会话」还是「钉住目标」。instanceKey / keepAlive 由壳层按登记
 * 实例给出，不再由本模块提供。
 */
function overlayContext() {
  const identity = currentIdentity();
  if (singleScene(identity)) return { identity: { agentId: identity.agentId, sessionId: identity.sessionId }, pinned: false };
  const selectedKey = effectiveSelectedKey();
  const scene = selectedKey ? pinnedScenes.get(selectedKey) : null;
  if (!scene) {
    return { identity: { agentId: identity.agentId, sessionId: identity.sessionId }, pinned: false };
  }
  return {
    identity: { agentId: scene.agentId, sessionId: headSessionIdOf(scene) },
    pinned: true,
    scope: sceneScope(scene),
  };
}

/** 头部对话页签条：固定页签在前，当前页签垫底（当前对话已固定则隐藏）。 */
function renderStrip(stripEl) {
  const identity = currentIdentity();
  if (singleScene(identity)) { stripEl.innerHTML = ''; return; }
  tryRestorePinnedScenes(identity.agentId); // 同空间已恢复后 no-op；换空间触发解除记账并补恢复
  const selectedKey = effectiveSelectedKey();
  const showCurrent = !!identity.sessionId
    && !pinnedScenes.has(sceneKey(identity.agentId, identity.threadId, identity.sessionId));
  stripEl.innerHTML = [...pinnedScenes.values()].map((scene) => {
    const active = scene.key === selectedKey;
    return `<div class="feature-panel-scene${active ? ' is-active' : ''}" role="presentation">`
      + `<button type="button" class="feature-panel-scene-select" role="tab" aria-selected="${active}" data-scene-key="${escapeHtml(scene.key)}">${escapeHtml(scene.label)}</button>`
      + `<button type="button" class="feature-panel-scene-close" aria-label="关闭 ${escapeHtml(scene.label)}" data-close-scene="${escapeHtml(scene.key)}">×</button></div>`;
  }).join('') + (showCurrent
    ? `<div class="feature-panel-scene${!selectedKey ? ' is-active' : ''}" role="presentation">`
      + `<button type="button" class="feature-panel-scene-select" role="tab" aria-selected="${!selectedKey}" data-scene-current title="${escapeHtml(sessionLabel(identity))}">当前对话</button>`
      + `<button type="button" class="feature-panel-scene-pin" aria-label="固定此对话" title="固定此对话" data-pin-scene>${PIN_ICON_SVG}</button></div>`
    : '');
  stripEl.querySelector('[data-scene-current]')?.addEventListener('click', selectCurrentScene);
  stripEl.querySelectorAll('[data-scene-key]').forEach((button) => {
    button.addEventListener('click', () => selectPinnedScene(button.dataset.sceneKey));
  });
  stripEl.querySelectorAll('[data-close-scene]').forEach((button) => {
    button.addEventListener('click', () => closePinnedScene(button.dataset.closeScene));
  });
  stripEl.querySelector('[data-pin-scene]')?.addEventListener('click', () => { void pinCurrentScene(); });
}

/**
 * rail 图标点击接管：选中固定页签时，图标点击永远回到当前页签（「文件
 * 入口打开当前对话的文件树」契约）；在当前页签时返回 false 走常规开关。
 */
function activateDefault() {
  if (!selectedSceneKey) return false;
  selectedSceneKey = '';
  refreshView();
  return true;
}

/** 按请求会话选择已固定现场；仅当前视图会话可落到默认页签。 */
function selectForNavigation(request) {
  const { agentId, sessionId } = request.identity;
  const threadId = getThreadForSession(agentId, sessionId)?.threadId || '';
  const pinned = [...pinnedScenes.values()].find((scene) => scene.agentId === agentId
    && (threadId ? scene.threadId === threadId : !scene.threadId && scene.sessionId === sessionId));
  if (pinned) {
    selectedSceneKey = pinned.key;
    if (activeFeaturePanel === PANEL_ID) renderFeaturePanel();
    return true;
  }
  const current = currentIdentity();
  if (current.agentId === agentId && current.sessionId === sessionId) {
    selectedSceneKey = '';
    if (activeFeaturePanel === PANEL_ID) renderFeaturePanel();
    return true;
  }
  return false;
}

export const filesSceneCapability = { overlayContext, renderStrip, activateDefault, selectForNavigation };
