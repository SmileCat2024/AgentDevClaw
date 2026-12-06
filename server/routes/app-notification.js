/**
 * App Notification Outlet — 面向用户的桌面通知统一投递出口（ADR-0030）
 *
 * 一切通知经此出口：投递请求（带 agentId 身份）→ 权限判定 → SSE
 * app-notification 帧 → 前端呈现器弹 toast。事件源两类，同走一出口：
 * - runtime 状态类（完成 / 输入请求）：sse-events 在既有感知链上调用
 *   observeCallStatusSnapshot（经 server.js 装配为 onCallStatusSnapshot
 *   钩子），判定权限后发布；
 * - 主动投递类（APP 侧发起）：POST /protoclaw/app_notifications 端点，
 *   internal 鉴权照 feature-communication 先例（runtime 子进程经
 *   PROTOCLAW_INTERNAL_TOKEN 持内部服务 token）。
 *
 * 判定链（三层，ADR-0027/0030）：用户覆盖（workspace-settings
 * resourcePolicy，按 agentId 键控）> 作者默认（metadata permissionDefaults）
 * > 兜底 off。值域是三态呈现模式（off / auto / persistent，ADR-0030 修订：
 * 布尔退役，历史 true/false 读路径归一为 auto/off）。完成通知按焦点子场景
 * 细分三键（focused / elsewhere / background）独立判定（信息层级目标，
 * 子键声明见 FINISH_FOCUS_PERMISSION_IDS），其余类型三键同值；三键全 off
 * 静默跳过（deliverAppNotification 返回 false 供调用方观测，不报错），
 * 否则随帧下发（帧 modes 字段）——server 不感知页面焦点，前端呈现器按
 * 当下焦点态选键呈现（off 不弹 / auto 轻提示 / persistent 常驻）。
 *
 * 完成通知在 server 与设备端均按轮次去重（ADR-0065），choice 按 requestId。
 * SSE 使用环形缓冲支持 Last-Event-ID 重放，不落全局通知历史、不做离线补投。
 */

import { resolveRequestAuth } from '../auth.js';
import { readWorkspaceResourcePolicies } from './workspace-settings.js';
import { publishAppNotification } from './sse-events.js';
import {
  normalizeNotificationModeValue,
  FINISH_FOCUS_MODE_KEYS,
  FINISH_FOCUS_PERMISSION_IDS,
} from '../shared/permission-registry.js';
import { CONTEXT_ROTATION_INTERRUPT_CAUSE } from '../../local-features/dist/context-guard/src/index.js';

/** 通知 type → 权限项 ID。枚举外的自定义 type 不允许（工单裁决）。 */
export const APP_NOTIFICATION_TYPES = Object.freeze({
  finish: 'notifications.finish',
  reminder: 'notifications.reminder',
  input: 'notifications.input',
});

// 事件级去重表（`${type}:${dedupeKey}`）。容量照 bell seen 集合先例：
// 有界在线去重，不是通知历史或持久交付账本。
const _deliveredFactKeys = new Set();
const DEDUP_MAX_KEYS = 500;

/**
 * 三层判定链（纯函数，可测）：用户覆盖 > 作者默认 > 兜底 off。历史布尔值
 * （true/false）就地归一为模式（true→auto、false→off）——布尔值域退役前的
 * 存量覆盖与旧调用方仍可能携带；非模式非布尔返回 null（未配置）。
 */
export function resolveNotificationPermissionValue({ userValue, authorDefault } = {}) {
  const user = normalizeNotificationModeValue(userValue);
  if (user) return user;
  const author = normalizeNotificationModeValue(authorDefault);
  if (author) return author;
  return 'off';
}

/** 读 metadata 作者默认值。requireAgent 缺失或 agent 未知时按空表处理。 */
async function readAuthorDefaults(agentId, requireAgent) {
  if (typeof requireAgent !== 'function') return {};
  try {
    const agent = await requireAgent(agentId);
    const defaults = agent?.permissionDefaults;
    return defaults && typeof defaults === 'object' ? defaults : {};
  } catch {
    return {};
  }
}

/**
 * 判定 agentId 对某通知 type 的呈现模式组（判定链全链，焦点细分）。
 * 返回 { focused, elsewhere, background } 三键（信息层级目标：完成通知
 * 按焦点子场景独立配置；无细分的类型三键同值）。server 不感知页面焦点，
 * 三键全部随帧下发，前端按当下焦点态选键呈现。settingsPath 是测试缝
 * （隔离用户数据目录），生产调用不传。
 */
export async function resolveNotificationModes({
  agentId,
  type,
  requireAgent = null,
  settingsPath = undefined,
} = {}) {
  const permissionId = APP_NOTIFICATION_TYPES[type];
  const normalizedAgentId = String(agentId || '').trim();
  if (!permissionId || !normalizedAgentId) {
    return { focused: 'off', elsewhere: 'off', background: 'off' };
  }
  const [policies, authorDefaults] = await Promise.all([
    readWorkspaceResourcePolicies({ settingsPath }),
    readAuthorDefaults(normalizedAgentId, requireAgent),
  ]);
  const userPolicy = policies[normalizedAgentId] || {};
  const resolveOne = (pid) => resolveNotificationPermissionValue({
    userValue: userPolicy[pid],
    authorDefault: authorDefaults[pid],
  });

  if (permissionId !== 'notifications.finish') {
    const mode = resolveOne(permissionId);
    return { focused: mode, elsewhere: mode, background: mode };
  }

  // 完成通知：作者默认声明了焦点子键（focus-keyed agent，如编程小助手）
  // 即按子键独立判定；用户无任何子键覆盖但存在旧单键覆盖时，单键值复制
  // 三键（存量迁移语义：用户确认过的行为压过作者默认，不因层级升级漂移）。
  // 作者未声明子键（coder 形态）按单键判定——用户数据中误写的子键覆盖
  // 不在声明集内，忽略。
  const isFocusKeyed = FINISH_FOCUS_PERMISSION_IDS.some((pid) => authorDefaults[pid] !== undefined);
  if (permissionId === 'notifications.finish' && isFocusKeyed) {
    const hasUserFocusOverride = FINISH_FOCUS_PERMISSION_IDS.some((pid) => userPolicy[pid] !== undefined);
    if (!hasUserFocusOverride) {
      const legacyUser = normalizeNotificationModeValue(userPolicy[permissionId]);
      if (legacyUser) {
        return { focused: legacyUser, elsewhere: legacyUser, background: legacyUser };
      }
    }
    return Object.fromEntries(
      FINISH_FOCUS_MODE_KEYS.map((key, index) => [key, resolveOne(FINISH_FOCUS_PERMISSION_IDS[index])]),
    );
  }
  const mode = resolveOne(permissionId);
  return { focused: mode, elsewhere: mode, background: mode };
}

/**
 * 统一投递入口：判定权限 → 通过则发布 app-notification SSE 帧。
 * dedupeKey 提供事件级去重（同一事实只发一帧）；去重标记在判定之前写入
 * （并发防护对齐 desktop-notify 教训：标记晚于 await 则并发调用都能通过
 * 检查），权限拒绝即该事实终局——在线投递语义下不补投。
 * runtimeAgentId：帧的会话粒度定位（SSE 快照原始 agentId，runtime 形态）。
 * agentId 用于权限与身份（prebuilt/workspace 形态）；多会话工作空间（如
 * 编程小助手）下两者不同——前端焦点判定与导航用 runtimeAgentId，丢失
 * 它会把"哪个会话完成"抹平成"哪个工作空间完成"。
 * @returns {Promise<boolean>} 是否实际发布（供调用方观测，不报错）
 */
export async function deliverAppNotification({
  agentId,
  type,
  title = '',
  body = '',
  threadId = null,
  requestId = null,
  finishTs = null,
  turnKey = null,
  outcomeStatus = null,
  outcomeReason = null,
  errorMessage = null,
  dedupeKey = null,
  runtimeAgentId = null,
  requireAgent = null,
  settingsPath = undefined,
} = {}) {
  const normalizedAgentId = String(agentId || '').trim();
  const normalizedRuntimeAgentId = String(runtimeAgentId || '').trim();
  if (!normalizedAgentId || !APP_NOTIFICATION_TYPES[type]) return false;
  const factKey = type === 'finish' ? (turnKey ?? dedupeKey) : dedupeKey;
  if (factKey != null && factKey !== '') {
    const key = `${type}:${factKey}`;
    if (_deliveredFactKeys.has(key)) return false;
    if (_deliveredFactKeys.size >= DEDUP_MAX_KEYS) _deliveredFactKeys.clear();
    _deliveredFactKeys.add(key);
  }
  const modes = await resolveNotificationModes({ agentId: normalizedAgentId, type, requireAgent, settingsPath });
  // 三键全 off = 该场景整体关闭（server 感知的极限粒度）：不发布帧。
  // 部分子场景 off 照常发布——焦点态在设备端，由前端呈现器选键后静默。
  if (FINISH_FOCUS_MODE_KEYS.every((key) => modes[key] === 'off')) return false;
  publishAppNotification({
    kind: 'app-notification',
    agentId: normalizedAgentId,
    type,
    // 呈现模式组随帧下发（判定链按焦点子场景解析）：server 不感知页面
    // 焦点，三键全量下发，前端按当下焦点态选键决定不弹 / 轻提示 / 常驻。
    modes,
    ...(normalizedRuntimeAgentId ? { runtimeAgentId: normalizedRuntimeAgentId } : {}),
    ...(title ? { title: String(title) } : {}),
    ...(body ? { body: String(body) } : {}),
    ...(threadId ? { threadId: String(threadId) } : {}),
    ...(requestId ? { requestId: String(requestId) } : {}),
    ...(finishTs ? { finishTs } : {}),
    ...(type === 'finish' && turnKey ? { turnKey } : {}),
    ...(outcomeStatus ? { outcomeStatus: String(outcomeStatus) } : {}),
    ...(outcomeReason ? { outcomeReason: String(outcomeReason) } : {}),
    ...(errorMessage ? { errorMessage: String(errorMessage).slice(0, 500) } : {}),
  });
  return true;
}

// ── runtime 状态类感知（完成 / 输入请求）────────────────────────────
// 事实键提取照 desktop-notify 现状判定逐字对齐（工单：勿发明新键）。

function normalizeTs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1000000000000 ? n * 1000 : n;
}

/** notification 快照的生效侧（event 较新取 event，否则 state）。 */
function notificationAction(notifData) {
  const state = notifData?.state && typeof notifData.state === 'object' ? notifData.state : null;
  const event = notifData?.event && typeof notifData.event === 'object' ? notifData.event : null;
  if (event && (!state || normalizeTs(event.timestamp) >= normalizeTs(state.timestamp))) return event;
  return state;
}

/** 完成事实时间戳：call.finish 事件时间戳优先，runtime settled 的 updatedAt 兜底。 */
export function extractFinishTimestamp(notifData) {
  const action = notificationAction(notifData);
  if (String(action?.type || '').trim() === 'call.finish') {
    const actionTs = normalizeTs(action.timestamp);
    if (actionTs) return actionTs;
  }
  const runtime = notifData?.runtime && typeof notifData.runtime === 'object' ? notifData.runtime : null;
  const settled = runtime && runtime.callActive === false
    && ['completed', 'failed', 'cancelled'].includes(String(runtime.stage || '').trim());
  if (settled) return normalizeTs(runtime.updatedAt);
  return 0;
}

/** 挂起不是完成（ADR-0019）：continued+suspended 任一命中即视为挂起。 */
export function isSuspendedFinish(notifData) {
  const suspended = (data) => !!(data && typeof data === 'object'
    && String(data.status || '').trim() === 'continued'
    && String(data.reason || '').trim() === 'suspended');
  const action = notificationAction(notifData);
  if (String(action?.type || '').trim() === 'call.finish' && suspended(action.data)) return true;
  return suspended(notifData?.runtime?.lastOutcome);
}

/**
 * 接续打断不是完成（与挂起排除同构）：cancelled + interruptedBy 为接续原因
 * 标识（守卫过界打断时经 Agent.interrupt(cause) 申报）时，轮次已移交
 * successor 接力，工作在继续——用户关心的完成事实由 successor 的 finish
 * 通知承载，此处跳过，避免误导性的「已取消」。用户手动打断（无申报原因）
 * 不在此列，finish 通知照常。
 */
export function isRotationHandoffFinish(notifData) {
  const handoff = (data) => !!(data && typeof data === 'object'
    && String(data.status || '').trim() === 'cancelled'
    && String(data.interruptedBy || '').trim() === CONTEXT_ROTATION_INTERRUPT_CAUSE);
  const action = notificationAction(notifData);
  if (String(action?.type || '').trim() === 'call.finish' && handoff(action.data)) return true;
  return handoff(notifData?.runtime?.lastOutcome);
}

/**
 * 终态是否构成「完成新闻」（finish 通知的投递资格）——两条输入路径共用的
 * 单一权威判定。挂起（等后台任务唤醒，ADR-0019）与接续移交（cancelled +
 * interruptedBy=context_rotation，轮次由 successor 承载完成事实）都不是
 * 完成：工作已移交给后续单元，完成通知随终局轮次再来。
 *
 * 输入是归一形态，两条路径各自完成形态归一后调用——事实源同为运行时的
 * CallOutcome（框架轮次盖戳），出口不做第二套语义（历史回归：2026-11-10
 * 线程事实路径漏检挂起，「等后台任务」的轮次结束被弹成「已完成」）：
 * - runtime 快照路径：isSuspendedFinish / isRotationHandoffFinish 从
 *   CallOutcome 形态（status+reason / interruptedBy）归一；
 * - 线程轮次事实路径：fact.status / fact.suspended 布尔形态归一
 *   （session-events 已把 outcome.reason='suspended' 翻译为布尔标志）。
 */
export function isFinishNews({ status = '', suspended = false, rotationHandoff = false } = {}) {
  if (suspended) return false;
  if (String(status).trim() === 'cancelled' && rotationHandoff) return false;
  return true;
}

/** 只透传运行时明确记录的 CallOutcome，绝不从断连或 active=false 猜结果。 */
export function extractCallOutcome(notifData) {
  const action = notificationAction(notifData);
  const eventOutcome = String(action?.type || '').trim() === 'call.finish'
    && action.data && typeof action.data === 'object' ? action.data : null;
  const outcome = eventOutcome || notifData?.runtime?.lastOutcome;
  if (!outcome || typeof outcome !== 'object') return null;
  const status = String(outcome.status || '').trim();
  if (!['completed', 'failed', 'cancelled', 'continued'].includes(status)) return null;
  return {
    outcomeStatus: status,
    ...(outcome.reason ? { outcomeReason: String(outcome.reason) } : {}),
    ...(status === 'completed' && typeof outcome.response === 'string' ? { body: outcome.response.slice(0, 200) } : {}),
    ...(outcome.error?.message ? { errorMessage: String(outcome.error.message) } : {}),
  };
}

/** input-requests 快照中的 choice lease 谓词（与 sse-events bell 过滤同源）。 */
function isChoiceLease(lease) {
  return Boolean(lease && lease.mode === 'choices'
    && Array.isArray(lease.questions) && lease.questions.length > 0
    && typeof lease.requestId === 'string');
}

/**
 * runtime 状态类通知感知：notification 快照 → 完成判定（挂起排除 + finishTs
 * 事实键去重）；input-requests 快照 → choice 请求（requestId 事实键去重）。
 * 判定权限后经统一出口发布。由 server.js 装配进 createSseEventsModule 的
 * onCallStatusSnapshot 钩子；opts 透传 requireAgent / settingsPath /
 * resolveAgentId（SSE 快照的 agentId 为 runtime 形态，权限表按
 * prebuilt/workspace id 键控，判定前归一；未注入或未命中透传原值）。
 * 自捕获错误：感知失败只留痕，绝不打断 SSE 管线。
 */
export async function observeCallStatusSnapshot(kind, agentId, snapshot, opts = {}) {
  try {
    // ID 归一（runtime → prebuilt/workspace）：两分支共用；非 runtime 形态
    // （如测试直传 prebuilt id）反查未命中即透传，行为不变。
    let targetAgentId = String(agentId || '').trim();
    if (targetAgentId && typeof opts.resolveAgentId === 'function') {
      targetAgentId = String(await opts.resolveAgentId(targetAgentId) || '') || targetAgentId;
    }
    if (!targetAgentId) return;
    if (kind === 'notification') {
      // 线程宿主优先使用带执行轮次身份的即时快照；它会先于轮后消息/元数据
      // 投影抵达。稍后的线程终态事实复用相同 turnKey，由 deliverAppNotification
      // 去重。旧 runtime 没有轮次身份时仍让位给线程事实，避免无法对齐的双通知。
      // input-requests 不受影响：轮次事实不覆盖输入请求。
      const isThreadHost = typeof opts.isThreadHostAgentId === 'function'
        && opts.isThreadHostAgentId(targetAgentId);
      const executionTurnKey = snapshot.executionTurnKey
        || (snapshot.state?.type === 'call.finish' && snapshot.state.data?.turnId && snapshot.state.data?.runtimeInstanceId
          ? `${snapshot.state.data.runtimeInstanceId}:${snapshot.state.data.turnId}`
          : null);
      if (isThreadHost && !executionTurnKey) return;
      const finishTs = extractFinishTimestamp(snapshot);
      if (!finishTs) return; // 非结束态快照（call.start / calling 中）：无结束事实
      const outcome = extractCallOutcome(snapshot);
      // 完成新闻判定单一权威（isFinishNews）：挂起与接续移交不是完成，
      // 形态归一由两个既有谓词承担（CallOutcome 形态 → 归一布尔）。
      if (!isFinishNews({
        status: outcome?.outcomeStatus,
        suspended: isSuspendedFinish(snapshot),
        rotationHandoff: isRotationHandoffFinish(snapshot),
      })) return;
      await deliverAppNotification({
        agentId: targetAgentId,
        runtimeAgentId: agentId, // 会话粒度定位：多会话工作空间下与 agentId 不同
        type: 'finish',
        finishTs,
        ...(outcome || {}),
        turnKey: executionTurnKey ? `execution:${executionTurnKey}` : null,
        // Legacy runtimes do not emit execution-finished. Preserve their existing dedup scope.
        dedupeKey: `legacy:${agentId}:${finishTs}`,
        ...opts,
      });
      return;
    }
    if (kind === 'input-requests' && Array.isArray(snapshot)) {
      for (const lease of snapshot) {
        if (!isChoiceLease(lease)) continue; // 普通文本输入请求不触发通知
        await deliverAppNotification({
          agentId: targetAgentId,
          runtimeAgentId: agentId,
          type: 'input',
          requestId: lease.requestId,
          dedupeKey: `${targetAgentId}:${lease.requestId}`,
          ...opts,
        });
      }
    }
  } catch (error) {
    console.warn(`[app-notification] observe ${kind}:${agentId} failed:`, error?.message || error);
  }
}

/**
 * 线程轮次终态事实感知（ADR-0042 决策 4 的非 IM 首订阅者）：thread_events
 * 落板后的 turn 终态事实 → finish 通知（带线程身份与交付文本摘要）。
 * cancelled 不是完成新闻（用户/宿主自己打断的），跳过；suspended（等后台
 * 任务唤醒的挂起轮次，ADR-0019）同理跳过——判定经 isFinishNews，与快照
 * 路径同源（见 isFinishNews 头注）；completed 与 failed 照 finish 语义
 * 投递。轮次键使用执行实例和整轮 ID，避免回滚后复用历史轮号造成误去重。
 * 旧上报缺少整轮 ID 时，兼容使用会话内的历史轮号，不跨会话合并。
 *
 * 运行实例和会话标题由宿主补齐，供设备端焦点判定和导航。查不到时仍可用
 * threadId 和帧内摘要呈现。感知失败只留痕，不打断上报链。
 */
export async function observeThreadTurnFact(fact, opts = {}) {
  try {
    const agentId = String(fact?.agentId || '').trim();
    const threadId = String(fact?.threadId || '').trim();
    if (!agentId || !threadId) return;
    if (fact.status === 'cancelled') return;
    // 挂起不是完成（ADR-0019）：等后台任务唤醒的轮次，完成事实由终局
    // 轮次承载。判定经 isFinishNews——与快照路径同源（见其头注）。
    if (!isFinishNews({ status: fact.status, suspended: fact.suspended === true })) return;
    const sessionId = String(fact?.sessionId || '').trim();
    const turnKey = fact.runtimeInstanceId && fact.turnId
      ? `execution:${fact.runtimeInstanceId}:${fact.turnId}`
      : sessionId && Number.isInteger(fact.turn)
        ? `legacy-thread:${JSON.stringify([agentId, threadId, sessionId, fact.turn])}`
        : null;
    let runtimeAgentId = null;
    let sessionTitle = null;
    if (sessionId) {
      if (typeof opts.resolveRuntimeAgentId === 'function') {
        try { runtimeAgentId = String(await opts.resolveRuntimeAgentId(agentId, sessionId) || '') || null; } catch { /* 解析失败不阻塞投递 */ }
      }
      if (typeof opts.resolveSessionTitle === 'function') {
        try { sessionTitle = String(await opts.resolveSessionTitle(agentId, sessionId) || '') || null; } catch { /* 同上 */ }
      }
    }
    await deliverAppNotification({
      agentId,
      type: 'finish',
      threadId,
      finishTs: Date.now(),
      ...(runtimeAgentId ? { runtimeAgentId } : {}),
      ...(sessionTitle ? { title: sessionTitle } : {}),
      // 交付事实摘要（呈现级截断；完整文本在线程事件流里）
      ...(typeof fact.resultText === 'string' && fact.resultText
        ? { body: String(fact.resultText).slice(0, 200) }
        : {}),
      outcomeStatus: fact.status === 'failed' ? 'failed' : 'completed',
      ...(fact?.error?.message ? { errorMessage: String(fact.error.message) } : {}),
      turnKey,
      ...opts,
    });
  } catch (error) {
    console.warn('[app-notification] observeThreadTurnFact failed:', error?.message || error);
  }
}

/**
 * APP 主动投递端点。鉴权照 feature-communication 先例：resolveRequestAuth
 * 从请求自行判定（internal bearer），鉴权关闭时中间件不写 req.auth、
 * runtime 调用照常工作；浏览器 session 请求一律 403。
 */
export function setupAppNotificationRoutes(app, express, { requireAgent = null } = {}) {
  app.post('/protoclaw/app_notifications', express.json({ limit: '16kb' }), async (req, res, next) => {
    try {
      if (resolveRequestAuth(req)?.kind !== 'internal') {
        return res.status(403).json({ ok: false, code: 'internal_only' });
      }
      const body = req.body || {};
      const agentId = String(body.agentId || '').trim();
      if (!agentId) {
        return res.status(400).json({ ok: false, code: 'invalid_request', error: 'agentId is required' });
      }
      if (!APP_NOTIFICATION_TYPES[body.type]) {
        return res.status(400).json({
          ok: false,
          code: 'invalid_request',
          error: `type must be one of: ${Object.keys(APP_NOTIFICATION_TYPES).join(', ')}`,
        });
      }
      // agentId 必须为已知 prebuilt/workspace agent
      if (typeof requireAgent === 'function') {
        try {
          await requireAgent(agentId);
        } catch {
          return res.status(404).json({ ok: false, code: 'unknown_agent', error: `Unknown agent: ${agentId}` });
        }
      }
      const delivered = await deliverAppNotification({
        agentId,
        type: body.type,
        title: typeof body.title === 'string' ? body.title : '',
        body: typeof body.body === 'string' ? body.body : '',
        threadId: body.threadId ?? null,
        requestId: body.requestId ?? null,
        // input 类按 requestId 事件级去重；reminder / finish 主动投递逐条投
        dedupeKey: body.type === 'input' && body.requestId ? `${agentId}:${body.requestId}` : null,
        requireAgent,
      });
      return res.json({ ok: true, delivered });
    } catch (error) {
      next(error);
    }
  });
}
