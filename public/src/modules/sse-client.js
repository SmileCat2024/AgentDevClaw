/**
 * sse-client.js — /protoclaw/events SSE 推送通道的浏览器端消费模块。
 *
 * 设计依据 docs/sse-migration-bcd-preparation.md §5.1/§5.5/§5.6：
 * - 单条聚合流（每 tab 1 连接），事件按 kind+agentId 分发；焦点判定后走与
 *   fetch 响应完全相同的消费链（captureSessionViewToken + commitSessionViewPatch）
 * - messages 事件只唤醒同步；正文和版本统一由 /messages 响应提供（ADR-0013）
 * - 熔断（连续 3 次致命失败冷却 60s）+ 401 探测闭环（停止重连，交登录流程）
 * - 30s 静默看门狗：事件帧静默超阈值 → forceFullPollOnce 一次全量对账
 *   （§6.5 第 c 层兜底；poll 的 SSE 分支不拉 notification，全量形态才有对账能力）
 * - 排队气泡乐观对账（§5.5）：POST /user-turn 响应携带服务端排队 id 作为
 *   锚点，SSE 快照按 id 确认，10s TTL 兜底移除（已被消费/转交）
 * - URL 开关：?sse=0 禁用（灰度回退）、?sse=1 强制（调试），缺省自动
 *
 * 模式切换语义：isSseActive() = 连接已收到 hello 且当前健康。poll 循环与
 * refreshAgentCallStates 等按该谓词切换行为；断连（CLOSED）即置 false，
 * 全量轮询自动恢复，事件通道恢复后由 hello 重新激活。
 *
 * ESM 迁移（P2 W2-2）：连接状态 / 排队快照缓存 / thread 订阅表是模块私有状态；
 * 对 classic 消费方只保留 isSseActive 桥键与既有 window.ClawFW.SseClient 公开
 * 命名空间协议（persistent-input / thread-store 读排队快照与订阅 thread 事件）。
 * - 已迁 ESM 依赖走 import：currentRuntimeAgentId（orchestration-state）、
 *   allAgents（agent-store-state）、currentLanguage（i18n-environment-state）、
 *   调用状态应用（agent-call-states-host）、元数据提交（metadata-commit-host）、
 *   消息同步（message-sync-host）、列表加载（agent-snapshot-loader-host）、
 *   404 恢复（runtime-not-found-host）、toast（toast-notify）、排队气泡投影
 *   （p2-w2-3a-queue-projection 的 applyQueuedInputsTexts）。
 *   与 queue-projection 的双向静态环：两侧对端绑定都只在函数体内调用，
 *   模块求值期零解引用；本模块只 import 一个具名函数，队列快照缓存的公开
 *   读取面仍以 window.ClawFW.SseClient 供 classic 消费方使用。
 * - app-notification 呈现仍由 desktop-notify 提供：该模块保持唯一
 *   classic 实现（桌面壳原生 toast 激活入口必须在经典相同轮次可投递，见
 *   desktop-notify 头注），本模块按其**既有 window 函数协议**
 *   （window._presentAppNotification）调用，不 import classic 文件、
 *   不复制通知业务。
 * - 仍 classic 的函数按调用时点显式 window 晚绑定：updateNotificationStatus
 *   （runtime-status）、captureSessionViewToken（session-view-state）、
 *   getRuntimeRecord（app-core）、renderAgentList（sidebar-render）。
 *
 * 启动链路不变：鉴权就绪（window.__clawAuthReady）后才建连；模块转 ESM 后
 * 顶层语句在 deferred 执行相运行，而 __clawAuthReady 本身等待
 * DOMContentLoaded（= 静态非 async ESM 执行完成），启动时序与 classic 相等价。
 */

import { currentRuntimeAgentId } from './orchestration-state.js';
import { allAgents } from './agent-store-state.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { callActivity } from './p2-bootstrap-call-activity.js';
import { applyAgentCallStateFromNotification } from './agent-call-states-host.js';
import { commitMetadataUpdate } from './metadata-commit-host.js';
import { synchronizeRuntimeMessages } from './message-sync-host.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { handleCoreResponsesNotFound } from './runtime-not-found-host.js';
import { commitSessionViewPatch } from './session-view-commit-host.js';
import { ClawToast } from './toast-notify.js';
import { applyQueuedInputsTexts } from './p2-w2-3a-queue-projection.js';

// ── 连接状态（模块局部）────────────────────────────────────────────
let _mode = 'auto';            // 'off' | 'on' | 'auto'（boot 时从 URL 解析）
let _source = null;            // EventSource 实例
let _active = false;           // 已收到 hello 且连接健康
let _hasReceivedHello = false;
let _fatalFailures = 0;        // 连续致命失败（CLOSED）计数，hello 清零
let _cooldownUntil = 0;        // 熔断冷却截止时间戳
let _unauthorized = false;     // 401：停止重连，等待登录流程 / 页面重载
let _lastFrameAt = 0;          // 最近一次事件帧到达时间（心跳注释帧不触发回调，天然不计）
let _watchdogTimer = null;
let _retryTimer = null;
// 服务端在 hello 里声明的推送能力集（滚动升级的兼容闸门）：前端文件先换、
// 服务端要等重启，这段窗口里没有 session-index 帧，降频必须以此为准。
let _serverFeatures = new Set();

// 各 runtime 最近一次 queued-inputs 快照。非焦点期间队列变化也要缓存，
// 否则切回该 runtime 时只能复用旧快照，已消费的排队消息会继续显示。
const _lastQueuedSnapshots = new Map(); // runtimeId -> { runtimeId, items, at }

// 排队气泡乐观锚点：服务端排队 id -> { text, ts, runtimeId }。锚点归属
// 提交目标 runtime，对账只作用于同 runtime 的快照——提交后切走的乐观
// 文本不得拼进其他会话的排队气泡（TTL 兜底回收）。
const _optimisticQueued = new Map();
// 保留已观察到的排队身份：排队→消费事件可能都早于 POST 回执。
// 最新空快照只说明现在已排空，不能抹掉这条输入已经被观察的事实。
const _observedQueuedIds = new Map(); // id -> runtimeId
const OPTIMISTIC_QUEUED_TTL_MS = 10000;

// ── thread 事件订阅（ADR-0024 PR-2：仅订阅层，流视图后续工单消费）──
// 服务端按连接的 ?threads= 参数过滤投递，订阅集在连接存续期间固定——
// 订阅集变化时按新参数重建连接。重建窗口内丢帧可接受：thread 事件只是
// 交接开始 / 换头 / 归档 / 删除的发现信号，contentHash 轮询是断连兜底，
// 不是数据通道。
const THREAD_EVENT_NAMES = [
  'thread.created', 'thread.handoff-started', 'thread.head-advanced',
  'thread.archived', 'thread.deleted',
];
const _threadHandlers = new Map(); // threadId -> Set<(evt) => void>
let _threadsParamOnConnect = null;  // 本次连接使用的 ?threads= 值（null = 未带）

// ── session-index 事件订阅（会话列表从轮询改推送）──────────────────
// 帧是"该 agent 的会话索引变了"的信号，不带数据；消费方（poll-maintenance-host）
// 收到后按 agentId 立即刷新聚焦工作空间的会话列表。这里只做分发——不 import
// poll-maintenance，避免与轮询域形成静态环。
const _sessionIndexHandlers = new Set();

// 全量对账后置事件的订阅（重连 / resync / 看门狗）。同样让消费方订阅而不
// 反向 import：会话列表在降频后需要立即补刷一次，否则盲窗变化要等 30s 兜底。
const _reconcileHandlers = new Set();

function threadsQueryParam() {
  if (_threadHandlers.has('*')) return '*';
  const ids = Array.from(_threadHandlers.keys());
  return ids.length > 0 ? ids.map(encodeURIComponent).join(',') : null;
}

function handleThreadEvent(type, event) {
  _lastFrameAt = Date.now();
  let frame;
  try { frame = JSON.parse(event.data); } catch { return; }
  const threadId = String(frame?.threadId || '').trim();
  if (!threadId) return;
  const handlers = new Set([
    ...(_threadHandlers.get('*') || []),
    ...(_threadHandlers.get(threadId) || []),
  ]);
  for (const handler of handlers) {
    try { handler({ type, threadId, payload: frame }); }
    catch (e) { console.warn('[sse] thread event handler failed:', e); }
  }
}

/**
 * 订阅 session-index 事件（会话索引提交的推送信号，全局帧）。
 *
 * handler 收到 `{ agentId, revision }`：帧不带会话数据，消费方按 agentId 走
 * 既有的条件请求路径重新拉取。
 * @param {(evt: {agentId: string, revision: number|null}) => void} handler
 * @returns {() => void} 取消订阅函数
 */
export function subscribeSessionIndexEvents(handler) {
  if (typeof handler !== 'function') return () => {};
  _sessionIndexHandlers.add(handler);
  return () => { _sessionIndexHandlers.delete(handler); };
}

function handleSessionIndexEvent(event) {
  _lastFrameAt = Date.now();
  let frame;
  try { frame = JSON.parse(event.data); } catch { return; }
  const agentId = String(frame?.agentId || '').trim();
  if (!agentId) return;
  const revision = Number(frame?.revision);
  const payload = { agentId, revision: Number.isFinite(revision) ? revision : null };
  for (const handler of _sessionIndexHandlers) {
    try { handler(payload); } catch (e) { console.warn('[sse] session-index handler failed:', e); }
  }
}

/**
 * 服务端是否声明支持会话索引推送（hello 帧 features 含 'session-index'）。
 *
 * 这是降频闸门：只有连接健康 **且** 该谓词为真时才把会话列表轮询降到 30s。
 * 滚动升级期（前端已换、服务端未重启）谓词为假，维持 3s。
 */
export function sessionIndexPushSupported() {
  return _active && _serverFeatures.has('session-index');
}

/**
 * 订阅 thread 事件（thread.created / thread.handoff-started /
 * thread.head-advanced / thread.archived / thread.deleted，服务端 ?threads= 过滤）。
 * @param {string|string[]} threadIds - threadId 集合；'*' 显式订阅全部线程
 * @param {(evt: {type: string, threadId: string, payload: object}) => void} handler
 * @returns {() => void} 取消订阅函数（移除该 handler 的全部订阅 id）
 */
export function subscribeThreadEvents(threadIds, handler) {
  const ids = Array.from(new Set((Array.isArray(threadIds) ? threadIds : [threadIds])
    .map((v) => String(v ?? '').trim())
    .filter(Boolean)));
  if (typeof handler !== 'function' || ids.length === 0) return () => {};
  for (const id of ids) {
    if (!_threadHandlers.has(id)) _threadHandlers.set(id, new Set());
    _threadHandlers.get(id).add(handler);
  }
  refreshThreadSubscription();
  return () => {
    for (const id of ids) {
      const handlers = _threadHandlers.get(id);
      if (!handlers) continue;
      handlers.delete(handler);
      if (handlers.size === 0) _threadHandlers.delete(id);
    }
    refreshThreadSubscription();
  };
}

/** 订阅集变化 → 按新 ?threads= 参数重建连接；参数未变或未连接则不动。 */
function refreshThreadSubscription() {
  const param = threadsQueryParam();
  if (param === _threadsParamOnConnect) return;
  if (!_source) return; // 未连接：下次 connect() 自然携带新参数
  _source.close();
  _source = null;
  connect();
}

export function isSseActive() {
  return _active;
}

function sseModeFromUrl() {
  try {
    const value = new URLSearchParams(window.location.search || '').get('sse');
    if (value === '0') return 'off';
    if (value === '1') return 'on';
  } catch { /* location 不可用（测试沙箱）时保持 auto */ }
  return 'auto';
}

function isSameRuntime(a, b) {
  const norm = (v) => String(v || '').trim();
  return norm(a) !== '' && norm(a) === norm(b);
}

// ── 事件帧分发 ─────────────────────────────────────────────────────

function handleNotificationEvent(frame) {
  const payload = frame?.data;
  if (!payload || typeof payload !== 'object') return;
  if (isSameRuntime(frame.agentId, currentRuntimeAgentId)) {
    // 焦点：捕获当前 SessionView，确保通知按事件抵达时的身份提交。
    const token = window.captureSessionViewToken(frame.agentId);
    // 桥接期：updateNotificationStatus 定义于 runtime-status（classic，
    // 运行时状态域收敛时改 import）
    window.updateNotificationStatus(payload, frame.agentId, token);
  } else {
    // 非焦点：只更新侧栏级 call 状态（转圈、true→false 完成通知）。
    // 边沿变化（calling / suspended）必须即时渲染——否则唤醒轮的转圈
    // 与挂起绿灯依赖"恰好有别的渲染事件"才显形（历史 bug：唤醒轮转圈
    // 从未显示，直接从绿灯跳到完成蓝灯）
    const changed = applyAgentCallStateFromNotification(frame.agentId, payload);
    // 桥接期：renderAgentList 定义于 sidebar-render（classic，侧栏域收敛时改 import）
    if (changed && typeof window.renderAgentList === 'function') window.renderAgentList();
  }
}

function handleConnectionEvent(frame) {
  const connected = frame?.connected !== false;
  if (isSameRuntime(frame.agentId, currentRuntimeAgentId)) {
    // 桥接期：captureSessionViewToken 定义于 session-view-state（classic，
    // 会话视图域收敛时改 import）
    const token = window.captureSessionViewToken(frame.agentId);
    commitSessionViewPatch(token, { connected }, () => {
      // 桥接期：getRuntimeRecord 定义于 app-core（工作空间单元域收敛时改 import）
      const record = typeof window.getRuntimeRecord === 'function' ? window.getRuntimeRecord(frame.agentId) : null;
      if (record) record.connected = connected;
    });
  }
  // connection 事件触发即时 agent 列表刷新（§5.2：替代 3s 轮询的即时路径）
  loadAgents().catch((e) => console.warn('[sse] loadAgents on connection failed:', e));
  // UDS 层断连恢复（§6.5 层 2）：register 重连对账尾部的事件携带
  // reconnected:true，对该 agent 做一次全量对账兜底
  if (frame?.reconnected) requestFullReconcile();
}

/**
 * 订阅全量对账事件（重连 / resync / 30s 看门狗触发）。
 *
 * 消费方是会话列表维护域：轮询降到 30s 兜底之后，盲窗期间的变化必须在重连
 * 的那一刻补刷一次会话列表，而不是等下一个兜底周期。订阅而不是反向 import，
 * 避免 sse-client → poll-maintenance 的静态环（连接层不认识会话列表）。
 * @param {() => void} handler
 * @returns {() => void} 取消订阅函数
 */
export function subscribeFullReconcile(handler) {
  if (typeof handler !== 'function') return () => {};
  _reconcileHandlers.add(handler);
  return () => { _reconcileHandlers.delete(handler); };
}

/** 全量对账：既有 forceFullPollOnce + 通知订阅方（会话列表立即补刷）。 */
function requestFullReconcile() {
  if (typeof window.ClawFW?.forceFullPollOnce === 'function') window.ClawFW.forceFullPollOnce();
  for (const handler of _reconcileHandlers) {
    try { handler(); } catch (e) { console.warn('[sse] full-reconcile handler failed:', e); }
  }
}

function handleTodoEvent(frame) {
  if (!isSameRuntime(frame.agentId, currentRuntimeAgentId)) return;
  // 桥接期：captureSessionViewToken 定义于 session-view-state（classic）
  const token = window.captureSessionViewToken(frame.agentId);
  commitMetadataUpdate(token, { todoRaw: frame?.data ?? null });
}

function handleOverviewEvent(frame) {
  if (!isSameRuntime(frame.agentId, currentRuntimeAgentId)) return;
  // 桥接期：同上（session-view-state classic）
  const token = window.captureSessionViewToken(frame.agentId);
  commitMetadataUpdate(token, { overviewJson: frame?.data ?? null });
}

function handleInputRequestsEvent(frame) {
  const requests = Array.isArray(frame?.data) ? frame.data : [];
  if (isSameRuntime(frame.agentId, currentRuntimeAgentId)) {
    // 桥接期：captureSessionViewToken 定义于 session-view-state（classic）
    const token = window.captureSessionViewToken(frame.agentId);
    commitMetadataUpdate(token, { inputRequestsRaw: requests });
    // choice 的桌面通知不经此处触发：server 统一出口判定 notifications.input
    // 权限后发布 app-notification 帧（desktop-notify.js 呈现，ADR-0030）。
  } else {
    // 与服务端 /protoclaw/choice_alerts 聚合同一谓词（mode=choices 且含
    // 问题项）：普通文本输入请求不进 choice toast（F1）
    notifyChoiceAlerts(requests
      .filter((lease) => lease?.mode === 'choices'
        && Array.isArray(lease?.questions) && lease.questions.length > 0)
      .map((lease) => ({
        requestId: lease?.requestId,
        agentId: frame.agentId,
      })));
  }
}

// 队列快照对线程临时消息行的裁决交给渲染器（它是临时行的唯一持有方）：
// 等待中的命令让位给排队气泡，已被运行时领取的命令仍在处理中。带上运行时 ID：
// 渲染器按运行时保存最近一次队列观察，事件与轮询两条路径写同一份记录。
export function reconcileThreadEchoesWithQueue(items, runtimeId) {
  window.ClawFW?.reconcileOptimisticThreadQueue?.(items, runtimeId);
}

function handleQueuedInputsEvent(frame) {
  const runtimeId = String(frame?.agentId || '').trim();
  if (!runtimeId) return;
  const items = Array.isArray(frame?.data) ? frame.data : [];
  reconcileThreadEchoesWithQueue(items, runtimeId);
  const snapshot = { runtimeId, items, at: Date.now() };
  _lastQueuedSnapshots.set(runtimeId, snapshot);
  // 非焦点快照也确认乐观锚点，避免离开期间已消费、切回后气泡复活。
  const texts = reconcileQueuedTexts(items, Date.now(), runtimeId);
  if (!isSameRuntime(runtimeId, currentRuntimeAgentId)) return;
  applyQueuedInputsTexts(runtimeId, texts, items.filter(isQueuedItemPendingDisplay).length);
}

function handleMessagesEvent(frame) {
  if (!isSameRuntime(frame.agentId, currentRuntimeAgentId)) return;
  // The stream only tells us when to ask; the HTTP reply owns the version.
  const token = window.captureSessionViewToken(frame.agentId);
  synchronizeRuntimeMessages(token, { onNotFound: handleCoreResponsesNotFound })
    .catch((error) => console.warn('[sse] Message reconciliation failed:', error));
}

// ── app-notification 帧（ADR-0030：统一通知出口的 SSE 载体）──────────
// 全局帧（不按 thread 过滤、不按焦点会话分流）：server 侧已判权限并做
// 事件级去重，呈现策略（前台判定 / 宽限期 / 呈现级去重 / 文案组装）在
// desktop-notify.js。与既有 notification 快照帧（call 状态感知）语义不同，
// 严禁混淆。
function handleAppNotificationEvent(event) {
  _lastFrameAt = Date.now();
  let frame;
  try { frame = JSON.parse(event.data); } catch { return; }
  if (!frame || typeof frame.agentId !== 'string') return;
  // 桥接期：_presentAppNotification 定义于 desktop-notify（classic 顶层函数，
  // 通知域收敛时改 import）
  if (typeof window._presentAppNotification === 'function') {
    window._presentAppNotification(frame);
  }
}

// ── 非焦点 choice 提醒（§4.3：ClawToast 迁移为事件驱动）─────────────
// 与 checkGlobalChoiceAlerts 共享 _seenChoiceAlertIds 去重：事件路径与
// 轮询降级路径（SSE 断连恢复期）谁先处理谁标记，不会重复 toast。
// 桌面通知不在此触发：choice 通知由 server 统一出口的 app-notification
// 帧驱动（desktop-notify.js，ADR-0030）；此处只承担应用内 toast。

function notifyChoiceAlerts(alerts) {
  if (!Array.isArray(alerts)) return;
  for (const alert of alerts) {
    const requestId = alert?.requestId;
    if (!requestId) continue;
    // 「已提醒」容器是 app-core 的 classic 顶层 Set（经 bootstrap 适配对象按引用交出）
    const seenChoiceAlertIds = callActivity._seenChoiceAlertIds;
    if (seenChoiceAlertIds.has(requestId)) continue;
    if (seenChoiceAlertIds.size > 500) seenChoiceAlertIds.clear();
    seenChoiceAlertIds.add(requestId);
    if (!ClawToast?.show) continue;
    const matched = (Array.isArray(allAgents) ? allAgents : []).find(
      (a) => (a.runtime_session_id || a.runtimeSessionId) === alert.agentId
    );
    const displayName = matched?.active_workspace_display_name
      || matched?.active_workspace_session_title
      || matched?.name
      || alert.agentName
      || alert.agentId;
    const isZh = getCurrentLanguage() === 'zh';
    ClawToast.show({
      id: 'choice-alert-' + requestId,
      title: isZh ? '等待用户选择' : 'Waiting for user choice',
      description: (isZh ? '会话：' : 'Session: ') + displayName,
      status: 'warning',
    });
  }
}

// ── 排队气泡乐观对账（§5.5）────────────────────────────────────────
// 纯逻辑（可测）：快照确认乐观 id、TTL 过期清除、保留未决乐观文本。
// 输出为展示文本序列：快照文本在前，未决乐观文本追加在后。

// 排队快照里 user 与 reminder（机器通报）同队存放（viewer 邮箱不分会话），
// 但待发送气泡只承载用户输入：展示文本与待发送计数都按 kind 过滤。
function isUserQueuedItem(item) {
  return item?.kind !== 'reminder';
}

// 已 claim（带 inputLease）的 durable 命令正被 runtime 执行，ack 前仍留在
// 队列快照里（claim 不移除是 ADR-0047 状态机语义）。它不是「等待领取」，
// 不进排队气泡与待发计数——空闲发送时该窗口可达数百毫秒（ack 要等快照
// 落盘），渲染它就是「发出去前卡一下」的观感来源。锚点确认不受此过滤
// 影响：项在快照中即是「服务端已收到」的事实。
function isClaimedQueuedItem(item) {
  return !!item?.inputLease;
}

// 正由临时消息行呈现的线程命令同样不进气泡：空闲时发送的线程命令先入
// Viewer 队列再被领取，这段等待由临时行代表；同一输入再画成气泡，领取稍慢
// 时就会「消息行 → 气泡 → 消息行」。渲染器按命令 ID 应答，不按正文匹配。
function isRepresentedByThreadEcho(item) {
  const commandId = item?.commandIdentity?.commandId;
  return !!commandId && window.ClawFW?.threadEchoRepresentsCommand?.(commandId) === true;
}

// 进排队气泡与待发送计数的队列项：用户输入、未被领取、且没有正由临时消息行呈现。
export function isQueuedItemPendingDisplay(item) {
  return isUserQueuedItem(item) && !isClaimedQueuedItem(item) && !isRepresentedByThreadEcho(item);
}

export function reconcileQueuedTexts(items, nowMs = Date.now(), runtimeId = currentRuntimeAgentId) {
  const scopedRuntimeId = String(runtimeId || '').trim();
  const snapshotIds = new Set();
  const snapshotTexts = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isUserQueuedItem(item)) continue;
    if (typeof item?.id === 'string' && item.id) {
      snapshotIds.add(item.id);
      _observedQueuedIds.set(item.id, scopedRuntimeId);
      if (_observedQueuedIds.size > 1000) _observedQueuedIds.delete(_observedQueuedIds.keys().next().value);
    }
    if (!isQueuedItemPendingDisplay(item)) continue; // 执行中 / 临时行已呈现：可确认锚点，不渲染
    const t = typeof item?.text === 'string' ? item.text.trim() : '';
    if (t) snapshotTexts.push(t);
    else if (Array.isArray(item?.images) && item.images.length > 0) snapshotTexts.push('🖼');
  }
  const preservedTexts = [];
  for (const [id, entry] of Array.from(_optimisticQueued.entries())) {
    // 归属过滤：其他 runtime 的乐观锚点（提交后切走）不属于本快照，不
    // 确认也不拼入，仅由 TTL 统一回收。
    if (scopedRuntimeId && entry.runtimeId && entry.runtimeId !== scopedRuntimeId) continue;
    if (snapshotIds.has(id)) {
      // 服务端快照已含该排队项：确认，乐观标记清除
      _optimisticQueued.delete(id);
    } else if (nowMs - entry.ts > OPTIMISTIC_QUEUED_TTL_MS) {
      // 连续快照不含且超时：已被消费/转交，移除
      _optimisticQueued.delete(id);
    } else {
      // POST 响应先到、快照尚未包含（或快照是 POST 处理前的旧帧）：保留乐观气泡
      preservedTexts.push(entry.text);
    }
  }
  return [...snapshotTexts, ...preservedTexts];
}

export function noteQueuedOptimistic(id, text, runtimeId) {
  if (!id) return false;
  const scopedRuntimeId = String(runtimeId ?? currentRuntimeAgentId ?? '').trim();
  if (_observedQueuedIds.get(id) === scopedRuntimeId) return false;
  _optimisticQueued.set(id, {
    text: text || ' ',
    ts: Date.now(),
    runtimeId: scopedRuntimeId,
  });
  return true;
}

/**
 * 丢弃宿主回执明确取消的排队项乐观锚点：后续空快照到达时乐观文本不再
 * 被保留进气泡（否则要等 TTL 10s 才消失）。取消事实仍以服务端快照为准；
 * 移除锚点后按最近缓存快照重投影，使先到的新快照立即生效。
 */
export function forgetQueuedOptimistic(ids) {
  let removed = false;
  const affectedRuntimeIds = new Set();
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    if (typeof id !== 'string' || !id) continue;
    const entry = _optimisticQueued.get(id);
    if (!entry) continue;
    if (entry.runtimeId) affectedRuntimeIds.add(entry.runtimeId);
    _optimisticQueued.delete(id);
    removed = true;
  }
  // 新快照可能早于停止回执到达（当时乐观锚点还在，文本被保留下来）：
  // 去掉锚点后按最近缓存快照重新投影一次，避免要等下一次队列事件才消失。
  for (const runtimeId of affectedRuntimeIds) {
    const snapshot = _lastQueuedSnapshots.get(runtimeId);
    if (!snapshot || !Array.isArray(snapshot.items)) continue;
    const texts = reconcileQueuedTexts(snapshot.items, Date.now(), runtimeId);
    if (!isSameRuntime(runtimeId, currentRuntimeAgentId)) continue;
    applyQueuedInputsTexts(runtimeId, texts, snapshot.items.filter(isQueuedItemPendingDisplay).length);
  }
  return removed;
}

export function getLastQueuedSnapshot(runtimeId) {
  if (runtimeId) return _lastQueuedSnapshots.get(String(runtimeId).trim()) || null;
  return _lastQueuedSnapshots.get(String(currentRuntimeAgentId || '').trim()) || null;
}

// ── 连接生命周期 ───────────────────────────────────────────────────

function onHello(event) {
  const reconnected = _hasReceivedHello;
  _hasReceivedHello = true;
  _fatalFailures = 0;
  _active = true;
  _lastFrameAt = Date.now();
  let payload = null;
  try { payload = JSON.parse(event.data); } catch { /* hello 帧异常按无负载处理 */ }
  // 服务端能力声明（滚动升级闸门）：每帧覆盖，旧服务端没有该字段即视为空集。
  _serverFeatures = new Set(
    (Array.isArray(payload?.features) ? payload.features : [])
      .map((name) => String(name ?? ''))
      .filter(Boolean),
  );
  // bell 双入口之一（§4.2）：首连/重连快照扫描已 pending 的 choice 请求
  if (Array.isArray(payload?.choiceAlerts)) {
    notifyChoiceAlerts(payload.choiceAlerts);
  }
  // 服务端重启（eid 归零）或缓冲超界：一次全量对账
  if (reconnected || payload?.resynced) requestFullReconcile();
}

function onResync() {
  _lastFrameAt = Date.now();
  requestFullReconcile();
}

function onShutdown() {
  // 服务端主动收口（重启/维护）：立即降级轮询，等浏览器自动重连（retry 3s）
  _active = false;
}

function scheduleRetry(delayMs) {
  if (_retryTimer !== null) return;
  _retryTimer = window.setTimeout(() => {
    _retryTimer = null;
    connect();
  }, Math.max(0, Number(delayMs) || 0));
}

/**
 * 401 探测闭环（§5.1.2）：致命断开后先探一次受保护轻量 GET——
 * 401 说明会话已过期，停止重连交由登录过期流程接管；其余情况正常重试。
 */
async function probeAuthThenRetry(delayMs) {
  try {
    const res = await window.fetch('/protoclaw/choice_alerts');
    if (res && res.status === 401) {
      _unauthorized = true;
      _active = false;
      return;
    }
  } catch { /* 探测失败（网络不可达）不阻断重试节奏 */ }
  scheduleRetry(delayMs);
}

function onSourceError() {
  if (!_source) return;
  // CONNECTING：浏览器按 retry 自动重连（携带 Last-Event-ID），不干预；
  // 期间 _active 保持，事件盲窗由 30s 看门狗兜底。
  if (_source.readyState === 0) return;
  // CLOSED：致命（501 未部署 / 503 连接满 / 401 / 网络彻底失败）。
  // 501（服务端不支持）会反复失败，由熔断计数收敛到冷却降级。
  _source.close();
  _source = null;
  _fatalFailures += 1;
  _active = false;
  if (_fatalFailures >= 3) {
    _cooldownUntil = Date.now() + 60000;
    _fatalFailures = 0;
    scheduleRetry(60000);
    return;
  }
  probeAuthThenRetry(3000);
}

function connect() {
  if (_mode === 'off' || _unauthorized) return;
  if (typeof window.EventSource === 'undefined') return;
  if (_source) return;
  const now = Date.now();
  if (now < _cooldownUntil) {
    scheduleRetry(_cooldownUntil - now);
    return;
  }
  const threadsParam = threadsQueryParam();
  const streamUrl = `/protoclaw/events${threadsParam ? `?threads=${threadsParam}` : ''}`;
  const source = new window.EventSource(window.__PROTOCLAW_APP_URL__?.(streamUrl) || streamUrl);
  _threadsParamOnConnect = threadsParam;
  _source = source;
  source.addEventListener('hello', onHello);
  source.addEventListener('resync', onResync);
  source.addEventListener('shutdown', onShutdown);
  source.addEventListener('notification', (e) => dispatch('notification', e));
  source.addEventListener('connection', (e) => dispatch('connection', e));
  source.addEventListener('todo', (e) => dispatch('todo', e));
  source.addEventListener('overview', (e) => dispatch('overview', e));
  source.addEventListener('input-requests', (e) => dispatch('input-requests', e));
  source.addEventListener('queued-inputs', (e) => dispatch('queued-inputs', e));
  source.addEventListener('messages', (e) => dispatch('messages', e));
  source.addEventListener('app-notification', handleAppNotificationEvent);
  source.addEventListener('session-index', handleSessionIndexEvent);
  for (const name of THREAD_EVENT_NAMES) {
    source.addEventListener(name, (e) => handleThreadEvent(name, e));
  }
  source.onerror = onSourceError;
}

function dispatch(kind, event) {
  _lastFrameAt = Date.now();
  let frame;
  try { frame = JSON.parse(event.data); } catch { return; }
  if (!frame || typeof frame.agentId !== 'string') return;
  switch (kind) {
    case 'notification': handleNotificationEvent(frame); break;
    case 'connection': handleConnectionEvent(frame); break;
    case 'todo': handleTodoEvent(frame); break;
    case 'overview': handleOverviewEvent(frame); break;
    case 'input-requests': handleInputRequestsEvent(frame); break;
    case 'queued-inputs': handleQueuedInputsEvent(frame); break;
    case 'messages': handleMessagesEvent(frame); break;
    default: break;
  }
}

// ── 30s 静默看门狗（§5.1.5 / §6.5 第 c 层）─────────────────────────
// 事件帧静默 30s（空闲 agent 的正常态）→ 一次全量 poll 对账（顺带经
// authMiddleware 刷新 idle 时钟，§6.11）。检查粒度 5s；连接不健康时
// 先降级再触发，保证对账走全量形态。

const WATCHDOG_SILENT_MS = 30000;
const WATCHDOG_INTERVAL_MS = 5000;

/**
 * 看门狗判定（纯函数，可测）：返回 { poll, deactivate }。
 * - 连接未激活（未收到 hello / 已断连）：无事可做
 * - 静默未超阈值：空闲 agent 的正常态，不扰动
 * - 静默超阈值且连接已死（onerror 未收敛的半开态）：先降级，再全量对账
 * - 静默超阈值且连接健康：只触发全量对账
 */
export function watchdogDecide(active, lastFrameAt, nowMs, readyState) {
  if (!active) return { poll: false, deactivate: false };
  if (nowMs - lastFrameAt < WATCHDOG_SILENT_MS) return { poll: false, deactivate: false };
  return { poll: true, deactivate: readyState !== 1 };
}

function startWatchdog() {
  if (_watchdogTimer !== null) return;
  _watchdogTimer = window.setInterval(() => {
    const decision = watchdogDecide(_active, _lastFrameAt, Date.now(), _source ? _source.readyState : -1);
    if (decision.poll) {
      _lastFrameAt = Date.now(); // 防止 5s 粒度内重复触发
      if (decision.deactivate) _active = false; // 连接已死但未被 onerror 收敛：降级，poll 自动回全量
      requestFullReconcile();
    }
  }, WATCHDOG_INTERVAL_MS);
  if (typeof _watchdogTimer.unref === 'function') _watchdogTimer.unref();
}

// ── 自举 ───────────────────────────────────────────────────────────

export function bootSseClient() {
  _mode = sseModeFromUrl();
  if (_mode === 'off') return;
  if (typeof window.EventSource === 'undefined') return;
  connect();
  startWatchdog();
}

// 既有公开命名空间协议（桥接期）：persistent-input / thread-store 仍以
// window.ClawFW.SseClient.* 读取排队快照、对账乐观文本、订阅 thread 事件。
// 这些消费方迁移为 import 后删除本节；isSseActive 另有桥键服务裸标识符消费方
// （app-main / persistent-input / sidebar-render）。
window.ClawFW = window.ClawFW || {};
window.ClawFW.SseClient = {
  isSseActive,
  noteQueuedOptimistic,
  forgetQueuedOptimistic,
  getLastQueuedSnapshot,
  reconcileThreadEchoesWithQueue,
  reconcileQueuedTexts,
  subscribeThreadEvents,
  subscribeSessionIndexEvents,
  subscribeFullReconcile,
  sessionIndexPushSupported,
};

// ── 兼容桥（桥接期）─────────────────────────────────────────────────────
// 未迁移的 classic 消费方以裸标识符判定模式切换（poll 循环 / 调用状态刷新 /
// 输入面队列同步）。调用时点晚绑定：classic 顶层无触达点，注册行放在模块
// 执行相即可。注销条件 = app-main / persistent-input / sidebar-render 改 import。
const sseBridge = { isSseActive };
window.KernelState.defineKey('sse-client', 'isSseActive', isSseActive);
window.KernelState.claim('sse-client', {
  get: (key) => sseBridge[key],
  set: (key, value) => { sseBridge[key] = value; },
});

// 鉴权就绪后再连接（EventSource 同源自动携带 Cookie，但连接早于登录
// 完成只会收到 401 徒增熔断计数）；__clawAuthReady 由 auth-client.js
// 创建（缺省时立即连接，兼容测试沙箱与旧壳）。
if (typeof window.__clawAuthReady?.then === 'function') {
  window.__clawAuthReady.then(() => bootSseClient()).catch(() => { /* 保持轮询 */ });
} else {
  bootSseClient();
}
