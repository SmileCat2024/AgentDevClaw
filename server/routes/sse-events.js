/**
 * SSE 推送通道：ViewerWorker 会话事件 → 浏览器。
 *
 * 设计依据 docs/sse-migration-bcd-preparation.md §4：
 * - 事件经全局合并窗口（默认 250ms）去抖后组装快照 payload（与 GET 端点
 *   同构），同一 (kind, agentId) 窗口内只发最后一帧；快照在 flush 时组装，
 *   被合并掉的中间事件不浪费组装开销
 * - eid 单调递增 + 环形缓冲（默认 512 帧）支持 Last-Event-ID 重放；缓冲
 *   超界或 eid 大于当前值（服务端重启归零）发 resync 信号，客户端回退
 *   一次全量拉取
 * - 连接时序（无丢帧无重复）：注册连接（live=false，publish 只进环形缓冲
 *   不直写）→ 同步重放 → hello → live=true；publish 与重放同线程同步执行，
 *   天然互斥
 * - 心跳为 SSE 注释帧（不触发客户端事件、不动 lastEventId），写失败即清理
 * - 兼容性：X-Accel-Buffering: no 禁用 Nginx 代理缓冲；compression 需配合
 *   createSseCompressionFilter 排除 text/event-stream（见 server.js 挂载点）
 * - 启动探测：worker 无 onSessionEvent（旧框架）时端点返回 501，前端推送
 *   特性整体关闭、保持轮询
 */

export const SSE_DEFAULTS = {
  coalesceMs: 250,
  heartbeatMs: 15000,
  ringSize: 512,
  maxClients: 64,
};

/**
 * compression 过滤器：SSE 响应绝不压缩（压缩会滞留事件帧），其余交给
 * compression 自带的默认 filter。
 */
export function createSseCompressionFilter(baseFilter) {
  return (req, res) => {
    const type = res.getHeader('Content-Type');
    if (typeof type === 'string' && type.startsWith('text/event-stream')) return false;
    return baseFilter(req, res);
  };
}

// ── thread 事件发布（模块级入口，ADR-0024 PR-2）──────────────────────
// 线程事件的事实源在 server 侧线程事务（创建 / 交接开始 / head 推进 /
// 归档 / 删除），不在 ViewerWorker 会话事件总线——发布入口因此是模块级
// 函数：线程事务模块直接 import 调用，不经 worker 转发。实际投递由
// createSseEventsModule 实例注册（生产单实例）；未创建实例（服务未启动 /
// 纯单测装配）时发布为 no-op，不报错。
let _threadPublisher = null;

/**
 * 发布线程事实事件：payload.kind 为 SSE 事件名（最小集 thread.created /
 * thread.handoff-started / thread.handoff-failed / thread.head-advanced /
 * thread.archived / thread.deleted），threadId 由参数提供并合入帧 data。只投递到经
 * ?threads= 订阅该 threadId 或 * 全线程的连接；无订阅者时 no-op。
 */
export function publishThreadEvent(threadId, payload) {
  if (typeof _threadPublisher === 'function') _threadPublisher(threadId, payload);
}

// ── app-notification 帧发布（模块级入口，ADR-0030）────────────────────
// 面向用户的桌面通知统一出口的 SSE 载体。事实源在 server 侧通知出口
// （app-notification.js：权限判定 + 事件级去重），不在 ViewerWorker 会话
// 事件总线——发布入口因此是模块级函数（照 thread 事件先例）。全局帧：
// 不按 thread 过滤，进环形缓冲、参与 Last-Event-ID 重放。严禁与既有
// notification 快照帧（call 状态感知）混淆——两者语义不同。
let _appNotificationPublisher = null;

/** 发布 app-notification 帧：payload 由通知出口组装（agentId/type/素材）。 */
export function publishAppNotification(payload) {
  if (typeof _appNotificationPublisher === 'function') _appNotificationPublisher(payload);
}

// ── session-index 帧发布（模块级入口，会话列表从轮询改推送）────────────
// 事实源是会话索引的提交点（server/shared/session-access.js 的
// updateSessionIndex → commitIndexToDb COMMIT）。该模块不认识传输层，经
// onSessionIndexCommitted 反向注册到本入口（server.js 装配）。
// 帧语义 = "这个 agent 的会话列表该重新拉了"：不带会话数据、不带增量，
// 数据仍由 GET /protoclaw/prebuilt_sessions 条件请求提供。全局帧（无
// threadId）：投递全部 live 连接、进环形缓冲、参与 Last-Event-ID 重放。
let _sessionIndexPublisher = null;

/** 发布会话索引变更信号：{ agentId, revision }。发布永不抛错。 */
export function publishSessionIndexChanged(commit) {
  if (typeof _sessionIndexPublisher === 'function') _sessionIndexPublisher(commit);
}

// ── queued-inputs 快照刷新（模块级入口）────────────────────────────────
// 宿主停止在账本里取消排队输入后，Viewer 队列快照已经变化，但没有对应的
// Viewer 会话事件可转发；由停止受理方经本入口请求一次同构快照帧。与
// worker 的 queued-inputs 事件共用合并窗口与组装点，避免取消后前端继续
// 持有旧快照（乐观锚点也会把它保留成滞留气泡）。
let _queuedInputsPublisher = null;

/** 请求向订阅端发布指定 runtime 的最新排队输入快照。 */
export function publishQueuedInputsChanged(agentId) {
  if (typeof _queuedInputsPublisher === 'function') _queuedInputsPublisher(agentId);
}

export function createSseEventsModule(deps = {}) {
  const {
    viewerWorker,
    coalesceMs = SSE_DEFAULTS.coalesceMs,
    heartbeatMs = SSE_DEFAULTS.heartbeatMs,
    ringSize = SSE_DEFAULTS.ringSize,
    maxClients = SSE_DEFAULTS.maxClients,
    // bell 双入口所需宿主依赖：playSound 为发声函数（server.js 的
    // playSoundOnServer，函数声明提升可直接传引用）；seenChoiceRequestIds
    // 为惰性取共享去重集合（server.js 中该 const 声明晚于模块创建，
    // 必须延迟到调用时取值），与 /protoclaw/choice_alerts 路由共享，
    // 跨入口（事件帧 / hello / 轮询降级）去重不重响。
    playSound = null,
    seenChoiceRequestIds = null,
    // ADR-0030：runtime 状态类通知感知钩子（server.js 装配为通知出口的
    // observeCallStatusSnapshot）。notification / input-requests 快照组装
    // 后异步调用（不 await、自捕获错误），判定权限并发布 app-notification 帧。
    onCallStatusSnapshot = null,
  } = deps;

  const supported = !!viewerWorker && typeof viewerWorker.onSessionEvent === 'function';

  // ── 全局发布管线（所有连接共享）──
  let eidSeq = 0;
  const ring = []; // [{ eid, frame }]，frame 为已序列化 SSE 文本
  const pendingByAgent = new Map(); // `${kind}:${agentId}` -> 合并窗口条目
  // session-index 的合并窗口（按 agentId，与上面 worker 事件表分开存：
  // 键语义不同——那张表的键是 `${kind}:${agentId}`，值是快照组装条目）。
  const pendingSessionIndex = new Map(); // agentId -> { revision, timer }
  const clients = new Set();

  function formatFrame(eid, eventName, data) {
    return `id: ${eid}\nevent: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  /** 组装单点：与 GET 端点同构的快照（worker 内部 GET 走同一实现）。 */
  function snapshotPayload(kind, agentId) {
    switch (kind) {
      case 'notification': return viewerWorker.getNotificationSnapshot(agentId);
      case 'overview': return viewerWorker.getOverviewSnapshot(agentId);
      case 'todo': return viewerWorker.getTodoSnapshot(agentId);
      case 'input-requests': return viewerWorker.getInputRequestsSnapshot(agentId);
      case 'queued-inputs': return viewerWorker.getQueuedInputsSnapshot(agentId);
      default: return null;
    }
  }

  function publish(eventName, data) {
    const eid = ++eidSeq;
    const frame = formatFrame(eid, eventName, data);
    ring.push({ eid, frame });
    if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
    for (const conn of clients) {
      if (conn.live) writeConn(conn, frame);
    }
    return eid;
  }

  /**
   * thread 事件发布（模块级 publishThreadEvent 的实例侧实现）：
   * - 事件名取 payload.kind；帧 data 合入 threadId；
   * - ?threads=id1,id2 定向订阅，?threads=* 全线程发现；缺省不收 thread 帧；
   * - 帧进环形缓冲并携带 threadId（非 thread 帧无该字段），Last-Event-ID
   *   重放同样按连接的订阅集过滤——重放与 live 路由一致，不会把别的
   *   thread 的事件补投给未订阅的重连客户端。
   */
  function publishThreadEventInternal(threadId, payload) {
    try {
      const id = String(threadId || '').trim();
      const kind = String(payload?.kind || '').trim();
      if (!id || !kind) return;
      const eid = ++eidSeq;
      const frame = formatFrame(eid, kind, { ...(payload || {}), threadId: id });
      ring.push({ eid, frame, threadId: id });
      if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
      for (const conn of clients) {
        if (conn.live && acceptsThread(conn, id)) writeConn(conn, frame);
      }
    } catch (err) {
      // 发布永不打断线程事务：帧组装失败只丢这一帧并留痕
      console.warn('[sse-events] publishThreadEvent failed:', err?.message || err);
    }
  }

  /**
   * app-notification 帧发布（模块级 publishAppNotification 的实例侧实现）：
   * 全局帧——无 threadId，投递到全部 live 连接，Last-Event-ID 重放自然覆盖
   * （重放过滤只对带 threadId 的帧按订阅集收窄）。发布永不抛错：通知帧
   * 组装失败只丢这一帧并留痕。
   */
  function publishAppNotificationInternal(payload) {
    try {
      const data = payload && typeof payload === 'object' ? payload : {};
      const eid = ++eidSeq;
      const frame = formatFrame(eid, 'app-notification', data);
      ring.push({ eid, frame });
      if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
      for (const conn of clients) {
        if (conn.live) writeConn(conn, frame);
      }
    } catch (err) {
      console.warn('[sse-events] publishAppNotification failed:', err?.message || err);
    }
  }

  /**
   * session-index 帧发布（模块级 publishSessionIndexChanged 的实例侧实现）：
   * 同一 agent 在 coalesceMs 窗口内的多次提交只发一帧，帧带窗口内最新
   * revision（合并掉中间版本——前端要的是"再拉一次"，不是版本序列）。
   * 定时器与既有合并窗口同生命周期：closeAll 清掉未 flush 的条目。
   */
  function publishSessionIndexChangedInternal(commit) {
    try {
      const agentId = String(commit?.agentId || '').trim();
      if (!agentId) return;
      const revision = Number(commit?.revision);
      const pending = pendingSessionIndex.get(agentId);
      if (pending) {
        // 窗口内后到提交覆盖 revision：只发最新一版
        if (Number.isFinite(revision)) pending.revision = revision;
        return;
      }
      const entry = { revision: Number.isFinite(revision) ? revision : null, timer: null };
      entry.timer = setTimeout(() => {
        pendingSessionIndex.delete(agentId);
        publish('session-index', { kind: 'session-index', agentId, revision: entry.revision });
      }, coalesceMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();
      pendingSessionIndex.set(agentId, entry);
    } catch (err) {
      console.warn('[sse-events] publishSessionIndexChanged failed:', err?.message || err);
    }
  }

  /**
   * queued-inputs 快照刷新（模块级 publishQueuedInputsChanged 的实例侧实现）：
   * 走 worker 事件同一合并入口，窗口内多次请求只组装最后一版快照。
   */
  function publishQueuedInputsChangedInternal(agentId) {
    try {
      const id = String(agentId || '').trim();
      if (!id) return;
      onWorkerEvent({ kind: 'queued-inputs', agentId: id });
    } catch (err) {
      console.warn('[sse-events] publishQueuedInputsChanged failed:', err?.message || err);
    }
  }

  function flushPending(entry) {
    pendingByAgent.delete(entry.key);
    try {
      if (entry.kind === 'connection') {
        publish('connection', {
          kind: 'connection', agentId: entry.agentId,
          connected: entry.connected, reconnected: entry.reconnected,
        });
        return;
      }
      if (entry.kind === 'messages') {
        publish('messages', { kind: 'messages', agentId: entry.agentId });
        return;
      }
      const snapshot = snapshotPayload(entry.kind, entry.agentId);
      if (snapshot == null) return; // agent 已不存在：connection 事件已覆盖清理
      if (entry.kind === 'input-requests' && Array.isArray(snapshot)) {
        // bell 双入口之二（事件路径）：谓词与 scanChoiceAlerts 同源
        bellForChoiceAlerts(snapshot
          .filter((lease) => lease && lease.mode === 'choices'
            && Array.isArray(lease.questions) && lease.questions.length > 0
            && typeof lease.requestId === 'string')
          .map((lease) => ({ requestId: lease.requestId })));
      }
      publish(entry.kind, { kind: entry.kind, agentId: entry.agentId, data: snapshot });
      // 通知出口的 runtime 状态感知（ADR-0030）：异步判定权限并发布
      // app-notification 帧；不 await、自捕获错误，绝不阻断 SSE 管线。
      if ((entry.kind === 'input-requests' || (entry.kind === 'notification' && snapshot.executionBinding === undefined))
        && typeof onCallStatusSnapshot === 'function') {
        Promise.resolve(onCallStatusSnapshot(entry.kind, entry.agentId, snapshot))
          .catch((err) => console.warn(`[sse-events] onCallStatusSnapshot ${entry.kind}:${entry.agentId} failed:`, err?.message || err));
      }
    } catch (err) {
      // 组装失败只丢这一帧：快照方法不应抛错，真抛了也不该断掉整条管线
      console.warn(`[sse-events] flush ${entry.kind}:${entry.agentId} failed:`, err?.message || err);
    }
  }

  function onWorkerEvent(event) {
    if (!event || typeof event.kind !== 'string') return;
    if (event.kind === 'execution-finished') {
      const { turnId, runtimeInstanceId, outcome } = event.notification.data;
      Promise.resolve(onCallStatusSnapshot?.('notification', event.agentId, {
        authoritativeExecutionFinish: true,
        executionTurnKey: `${runtimeInstanceId}:${turnId}`,
        state: { type: 'call.finish', timestamp: event.notification.timestamp, data: outcome },
      })).catch(err => console.warn('[sse-events] execution finish notification failed:', err));
      // New runtimes publish the authoritative finish directly. Do not fetch a
      // stale snapshot here: asynchronous publication may race a later turn.
      return;
    }
    const key = `${event.kind}:${event.agentId}`;
    const existing = pendingByAgent.get(key);
    if (existing) {
      // 窗口内后到事件覆盖先到：中间态不值得逐帧送达
      if (event.kind === 'connection') {
        existing.connected = event.connected;
        existing.reconnected = existing.reconnected || !!event.reconnected;
      }
      return;
    }
    const entry = {
      key, kind: event.kind, agentId: event.agentId,
      connected: event.connected,
      reconnected: !!event.reconnected,
    };
    entry.timer = setTimeout(() => flushPending(entry), coalesceMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    pendingByAgent.set(key, entry);
  }

  /** bell 双入口之一：首连快照扫描当前挂起的 choice 请求（另一入口为后续事件）。 */
  function scanChoiceAlerts() {
    const alerts = [];
    let agents;
    try { agents = viewerWorker.listAgentStates() || []; } catch { return alerts; }
    for (const agent of agents) {
      if (!agent || agent.connected === false) continue;
      try {
        const leases = viewerWorker.getInputRequestsSnapshot(agent.id);
        if (!Array.isArray(leases)) continue;
        for (const lease of leases) {
          const isChoice = lease && lease.mode === 'choices'
            && Array.isArray(lease.questions) && lease.questions.length > 0
            && typeof lease.requestId === 'string';
          if (isChoice) {
            alerts.push({
              requestId: lease.requestId,
              agentId: agent.id,
              agentName: agent.name || agent.id,
            });
          }
        }
      } catch { /* skip individual agent errors */ }
    }
    return alerts;
  }

  function agentSummaries() {
    try {
      return viewerWorker.listAgentStates() || [];
    } catch { return []; }
  }

  /** bell：新 choice 请求到达时服务端提示音。与 /protoclaw/choice_alerts
   * 路由共享 seen 集合跨入口去重；每批至多响一次（与路由 one bell per
   * cycle 对齐）；无已连接客户端时不响（基线语义：无人轮询则无人听）。 */
  const localSeenChoiceIds = new Set();

  function bellForChoiceAlerts(alerts) {
    if (typeof playSound !== 'function' || !Array.isArray(alerts) || alerts.length === 0) return;
    if (clients.size === 0) return;
    const seen = (typeof seenChoiceRequestIds === 'function' && seenChoiceRequestIds())
      || localSeenChoiceIds;
    for (const alert of alerts) {
      const requestId = alert?.requestId;
      if (!requestId) continue;
      if (!seen.has(requestId)) {
        if (seen.size > 500) seen.clear();
        seen.add(requestId);
        playSound('terminal-bell.mp3');
        return;
      }
    }
  }

  function acceptsThread(conn, threadId) {
    return !!conn.threadFilter && (conn.threadFilter.has('*') || conn.threadFilter.has(threadId));
  }

  function writeConn(conn, text) {
    if (conn.closed || conn.res.writableEnded || conn.res.destroyed) return false;
    if (conn.res.socket && conn.res.socket.destroyed) return false;
    try { return conn.res.write(text); } catch { return false; }
  }

  function closeConn(conn) {
    if (conn.closed) return;
    conn.closed = true;
    conn.live = false;
    if (conn.hbTimer) clearInterval(conn.hbTimer);
    clients.delete(conn);
    if (!conn.res.writableEnded) { try { conn.res.end(); } catch { /* already gone */ } }
  }

  function handleEvents(req, res) {
    if (!supported) {
      res.status(501).json({ error: 'sse-unsupported' });
      return;
    }
    if (clients.size >= maxClients) {
      res.status(503).json({ error: 'sse_unavailable', maxClients });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(': connected\n\n');

    // thread 事件订阅过滤（opt-in）：?threads=id1,id2 或 *；缺省 = 不订阅任何
    // thread 事件。订阅集在连接存续期间固定，live 投递与重放共用。
    const rawThreads = req.query?.threads;
    const threadsParam = Array.isArray(rawThreads) ? rawThreads.join(',') : rawThreads;
    const threadFilter = typeof threadsParam === 'string' && threadsParam.trim() !== ''
      ? new Set(threadsParam.split(',').map((s) => s.trim()).filter(Boolean))
      : null;

    const conn = { req, res, live: false, closed: false, hbTimer: null, threadFilter };
    clients.add(conn);

    // 重放决策。与 publish 同线程同步执行：注册后到 live 放行之间，任何
    // publish 只会进环形缓冲（live=false 不直写），由下方重放统一补齐。
    // thread 帧按本连接订阅集过滤（未订阅该 threadId 的帧不补投）。
    let replay = [];
    let resync = false;
    const rawHeader = req.headers['last-event-id'];
    const raw = Array.isArray(rawHeader) ? rawHeader[0] : (rawHeader ?? req.query?.lastEventId);
    const lastEventId = Number(raw);
    if (Number.isInteger(lastEventId)) {
      if (lastEventId !== eidSeq) {
        // 需要的帧是 (lastEventId, eidSeq]，缓冲起始 eid <= lastEventId+1 才完整
        if (lastEventId < 0 || lastEventId > eidSeq
          || ring.length === 0 || ring[0].eid > lastEventId + 1) {
          resync = true;
        } else {
          replay = ring.filter((f) => f.eid > lastEventId
            && (!f.threadId || acceptsThread(conn, f.threadId)));
        }
      }
    }
    if (resync) {
      res.write(formatFrame(eidSeq, 'resync', {
        reason: lastEventId > eidSeq ? 'eid-from-newer-server' : 'ring-overflow',
      }));
    }
    for (const f of replay) res.write(f.frame);

    // hello 收尾：id 取当前 eidSeq，客户端断线重连带该值即可从此处续传
    const helloChoiceAlerts = scanChoiceAlerts();
    // bell 双入口之一（首连快照）：重连场景由共享 seen 集合去重不重响；
    // 服务端重启后集合清空，挂起 choice 响一次（与基线轮询行为对齐）
    bellForChoiceAlerts(helloChoiceAlerts);
    res.write(formatFrame(eidSeq, 'hello', {
      hello: true,
      resynced: resync,
      resumed: replay.length > 0,
      heartbeatMs,
      coalesceMs,
      choiceAlerts: helloChoiceAlerts,
      agents: agentSummaries(),
      // 服务端能力声明：前端据此把会话列表轮询从 3s 降到 30s 兜底。
      // 滚动升级期前端先换、服务端后换——没有这条声明的服务端不发
      // session-index 帧，前端必须维持 3s（否则变化最多晚 30s 才出现）。
      features: ['session-index'],
    }));

    conn.hbTimer = setInterval(() => {
      if (!writeConn(conn, ': hb\n\n')) closeConn(conn);
    }, heartbeatMs);
    if (typeof conn.hbTimer.unref === 'function') conn.hbTimer.unref();
    conn.live = true;
    req.on('close', () => closeConn(conn));
    res.on('error', () => closeConn(conn));
  }

  const unsubscribe = supported ? viewerWorker.onSessionEvent(onWorkerEvent) : null;

  // 模块级发布入口注册：后创建的实例接管（生产单实例；测试逐实例注册 /
  // closeAll 反注册，互不串扰）。
  _threadPublisher = publishThreadEventInternal;
  _appNotificationPublisher = publishAppNotificationInternal;
  _sessionIndexPublisher = publishSessionIndexChangedInternal;
  _queuedInputsPublisher = publishQueuedInputsChangedInternal;

  return {
    setupRoutes(app) {
      app.get('/protoclaw/events', handleEvents);
    },
    /** 收口：清合并窗口、通知客户端 shutdown、结束全部连接。 */
    closeAll() {
      for (const entry of pendingByAgent.values()) clearTimeout(entry.timer);
      pendingByAgent.clear();
      for (const entry of pendingSessionIndex.values()) clearTimeout(entry.timer);
      pendingSessionIndex.clear();
      for (const conn of [...clients]) {
        if (!conn.res.writableEnded) writeConn(conn, formatFrame(eidSeq, 'shutdown', {}));
        closeConn(conn);
      }
      if (typeof unsubscribe === 'function') unsubscribe();
      if (_threadPublisher === publishThreadEventInternal) _threadPublisher = null;
      if (_appNotificationPublisher === publishAppNotificationInternal) _appNotificationPublisher = null;
      if (_sessionIndexPublisher === publishSessionIndexChangedInternal) _sessionIndexPublisher = null;
      if (_queuedInputsPublisher === publishQueuedInputsChangedInternal) _queuedInputsPublisher = null;
    },
    stats() {
      return {
        supported, eidSeq,
        ringFrames: ring.length,
        clients: clients.size,
        pending: pendingByAgent.size,
        pendingSessionIndex: pendingSessionIndex.size,
        coalesceMs, heartbeatMs,
      };
    },
  };
}
