/**
 * Thread Routes — 工作线程 HTTP API
 *
 * 提供线程的创建 / 查询 / 指令追加 / head 推进 / 投递尝试 / 取消，
 * 以及归档（收纳语义：线程层标记，成员会话不动，拒绝新投递）。
 *
 * 线程寻址输入（POST /:threadId/input）：threadId 即路由事实，交给统一输入
 * 网关（ADR-0024 决策 3）完成接受性判定与入箱，不看 head runtime 是否存在；
 * 调用方不计算目标 session / viewer id。head runtime 的唤起与补投是接受之后
 * 的承接点保障，成败只作为事实回报，不改变「输入已被接住」这一结果。
 *
 * 宿主判定是会话级的（host-agents.js：agent + sessionType 组合）；
 * 生命状态为推导值（thread-life-state.js 四态合成），随列表/详情响应附带。
 *
 * 错误约定：not_found → 404；revision/head 冲突 → 409；参数问题 → 400；
 * 已归档线程收新指令 → 409 thread_archived。运行中归档：生产装配注入
 * thread-lifecycle.js（archiveThread 归档即打断收纳，不做 busy 拒绝）；
 * 本文件的无 lifecycle 兜底实现拒绝 409 thread_busy（缺 seal 事务，busy
 * 拒绝是兜底安全闸，不是生产行为——前端不得据此置灰归档入口）。
 */

import { createHash } from 'node:crypto';
import { synthesizeThreadLifeState } from './thread-life-state.js';
import { deliverThreadInput } from './input-gateway.js';
import { commitThreadHead } from './thread-integration.js';
import { abortPendingSuccession } from './thread-succession.js';
import { publishHandoffFailed } from './handoff-failed-event.js';
import { publishThreadEvent as publishThreadEventDefault } from '../routes/sse-events.js';

/**
 * 是否可以自己拼好 JSON 正文交给 res.send（跳过 res.json 的二次序列化）。
 *
 * 拼接只在「序列化行为完全默认」时等价：express 的 json spaces / replacer /
 * escape 任一被设置，res.json 的输出就与 JSON.stringify 不同。响应对象缺少
 * send / type（测试桩）时同样回退，保持既有桩可驱动。
 */
function _canSendSerializedJson(res) {
  if (typeof res?.send !== 'function' || typeof res?.type !== 'function') return false;
  const app = res.app;
  if (!app || typeof app.get !== 'function') return false;
  return !app.get('json spaces') && !app.get('json replacer') && !app.get('json escape');
}

/**
 * 调用方是否显式请求轻量回执。
 *
 * 刻意不做通用 Prefer 解析：唯一支持的形态是整头恰好等于裸 `return=minimal`
 * （大小写不敏感，允许首尾空白）。带参数（`;`）、多偏好（`,`）、任何引号、
 * 等号两侧空白，都一律视为未请求——完整回执。理由是本产品唯一的新调用方
 * （runtime 的 thread_events 上报）发送的就是这一个独立头，而放宽成子集
 * 匹配会把别的偏好值里出现的同样文字（例如 `foo="x, return=minimal"`）
 * 误认成显式协商，与「未识别请求保持完整旧响应」的兼容承诺冲突。
 */
function _prefersMinimalReceipt(req) {
  const raw = req?.headers?.prefer;
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'return=minimal';
}

/** 轮次终态事件 type → 事实状态（ADR-0042 决策 4；仅终态，item.* 与 turn.started 不发布）。 */
const TURN_TERMINAL_FACT_STATUS = Object.freeze({
  'turn.completed': 'completed',
  'turn.failed': 'failed',
  'turn.cancelled': 'cancelled',
});

/**
 * @param {import('express').Express} app
 * @param {typeof import('express').json} express
 * @param {object} options
 * @param {{ core: import('@agentdevjs/core').WorkThread, board: import('@agentdevjs/core').WorkThreadBoard, archive: import('./thread-archive.js').ThreadArchiveIndex }} options.control
 * @param {{ archiveThread: Function, unarchiveThread: Function }} options.lifecycle
 * @param {Function} [options.tryDeliver] 指令追加后的即时投递（经 delivery-consumer 消费面；不传则只入箱不投递）
 * @param {Function} [options.ensureHeadRuntime] head runtime 就绪闸：head runtime 不在时
 *   由宿主唤起（startManagedAgent + ready 等待）；返回 { ok: true } 或 { ok: false, code, message }。
 *   就绪闸失败时指令仍入箱（等下一次触发点），但响应带 runtimeWake 失败事实。
 * @param {Function} [options.deliverInput] 线程寻址输入端点的投递入口（默认统一
 *   网关 deliverThreadInput；测试注入替身）。生产语义：接受性判定（closed /
 *   归档 / 删除中 / 参数问题）与入箱由网关以 Thread 记录为路由事实完成，
 *   不依赖 head runtime 是否存在——runtime 唤起的成败只是承接点事实。
 * @param {Function} [options.publishThreadEvent] thread 事件发布（DI；缺省模块级
 *   publishThreadEvent，无订阅者时 no-op）
 * @param {Function} [options.onTurnTerminalFact] 轮次终态事实订阅钩子（ADR-0042
 *   决策 4）：async (fact) => void，fact 携带 {threadId, agentId, sessionId,
 *   runtimeInstanceId, status: completed|failed|cancelled, turn, turnId?, source?,
 *   sourceRef?, resultText?, error?, usage?, suspended?, pendingWakeups?}。
 *   SSE 事实帧（thread.turn-*）由本模块直接发布；领域订阅方（OS 通知、IM
 *   relay）经此钩子接入，同步调用（订阅方自管理异步与错误），不传则无订阅方。
 *
 * @param {{ deleteThread: Function }} [options.threadDelete] - T005 删除级联服务
 * @param {Function} [options.resolveSessionChainMeta] 会话代际元数据批量解析
 *   （ticket 050）：async (agentId, sessionIds[]) => Array<{ sessionId, title,
 *   updatedAt, messageCount, archived } | null>，按入参顺序返回，会话不存在为
 *   null。供详情端点组装 sessionChainMeta（历史存档面板的时间锚 / 标题 /
 *   规模）；不注入则详情响应不含该字段。
 * @param {Function} [options.resolveHeadSessionFields] head 会话字段批量解析
 *   （列表端点热路径）：async (agentId, sessionIds[]) =>
 *   Map<string, { openDirectory: string|null, title: string|null }>。
 *   列表逐线程解析 head 的目录 / 标题时按 agentId 分组一次取回——逐线程调用
 *   resolveSessionOpenDirectory + resolveSessionTitle 会让每个请求按线程数
 *   重复读索引（PH 线程化后 1400+ 线程 → 近 3000 次 mkdir+stat），是列表
 *   延迟的主要组成。不注入时回退逐线程解析（保持既有注入方兼容）。
 */
export function setupThreadRoutes(app, express, { control, lifecycle, threadDelete, resolveSessionOpenDirectory, resolveSessionTitle, resolveSessionChainMeta, resolveHeadSessionFields, tryDeliver, ensureHeadRuntime, rotationService, deliverInput = deliverThreadInput, publishThreadEvent = publishThreadEventDefault, onTurnTerminalFact, adoptHeadIdentity, stopManagedAgent, retiredSessionSnapshotLoader = null, coderJobHandoff = null, appendCoderDispatch = null, coderCommandCounts = null, deliverCoderCommands = null, resolveStopTarget = () => null } = {}) {
  if (!control?.core || !control?.board || !control?.archive) {
    throw new Error('setupThreadRoutes requires a control ({core, board, archive})');
  }
  const { core, board, archive } = control;
  // ADR-0047 阶段 2b：head 推进与退役棒指令消费判定合并为框架原子事务
  // commitSessionSuccession（与接续编排 applySessionSuccession 同一权威
  // 实现），宿主侧判定闸已退役；证据快照构建复用 integration 的
  // buildSuccessionEvidence（ok / missing / corrupt / unreadable 四态）。
  const lifecycleService = lifecycle || {
    archiveThread: async (threadId) => {
      const thread = await core.getThread(threadId);
      if (!thread) throw Object.assign(new Error('Thread not found'), { code: 'thread_not_found', status: 404 });
      const boardState = await board.getState(threadId).catch(() => null);
      const life = synthesizeThreadLifeState({ thread, boardState });
      if (life.lifeState === 'executing' || life.lifeState === 'pending-commands') {
        throw Object.assign(new Error(`线程当前状态为 ${life.lifeState}，请先中断再归档`), { code: 'thread_busy', status: 409 });
      }
      const entry = await archive.archive(threadId);
      return { threadId, archivedAt: entry.archivedAt };
    },
    unarchiveThread: async (threadId) => {
      const thread = await core.getThread(threadId);
      if (!thread) throw Object.assign(new Error('Thread not found'), { code: 'thread_not_found', status: 404 });
      await archive.unarchive(threadId);
      return { threadId, archivedAt: null, runtimeStarted: false };
    },
  };

  /**
   * 为线程附带合成生命状态（归档标记 + 看板状态 + 锚点指令拼装）。
   *
   * 批量路径（列表端点）经 `opts.boardState` / `opts.headViewerAgentId` 传入
   * 预取结果，避免逐线程重复 I/O 与全表扫描；两参数缺席时按单线程路径自取
   * （详情端点用）。
   */
  const _attachLifeState = async (thread, archiveEntries, opts = {}) => {
    const boardState = Object.prototype.hasOwnProperty.call(opts, 'boardState')
      ? opts.boardState
      : await board.getState(thread.threadId).catch(() => null);
    const dispatch = thread.workspaceId === 'coder' ? coderCommandCounts?.(thread.threadId) : null;
    const life = synthesizeThreadLifeState({
      thread,
      boardState,
      archiveEntry: archiveEntries?.[thread.threadId] || null,
      dispatch,
    });
    // head runtime 进程存活事实（managed runtimes 扫描：运行中且当前绑定
    // head 会话）：watch 侧 stalled 判定的直接死亡证据。事件停滞只说明
    // 无新 turn/item 事件，长工具调用（跑实验 / 构建，可达小时级）期间
    // 同样停滞——进程不在才是孤儿执行的直接事实。
    const headRuntimeRunning = Object.prototype.hasOwnProperty.call(opts, 'headViewerAgentId')
      ? (typeof control.resolveSessionViewerId === 'function' ? opts.headViewerAgentId !== null : undefined)
      : (typeof control.resolveSessionViewerId === 'function'
        ? control.resolveSessionViewerId(thread.agentId, thread.headSessionId) !== null
        : undefined);
    // 交接挡板开始时间（前端顶栏「接力中」指示器 / 输入路由守卫 / 侧栏
    // 交接占位共用，5min 陈旧线与框架 stale TTL 同口径；无挡板为 0）。
    // listThreads 返回 index 摘要（不含 pendingSuccession）——只有
    // status='rotating' 的线程（接续窗口内，通常 0-1 条）需要一次 getThread
    // 补读 startedAt，不把全量线程的记录读放上 20s 轮询热路径。
    let handoffStartedAt = 0;
    if (thread.status === 'rotating') {
      const full = await core.getThread(thread.threadId).catch(() => null);
      handoffStartedAt = Number(full?.pendingSuccession?.startedAt) || 0;
    }
    return {
      ...thread,
      ...life,
      ...(dispatch?.total ? { commandCounts: { total: dispatch.total, pending: dispatch.pending } } : {}),
      headRuntimeRunning,
      handoffStartedAt,
    };
  };

  const _getArchiveEntries = () => archive.list().catch(() => ({}));

  const _headFieldKey = (agentId, sessionId) => `${agentId}::${sessionId}`;

  /**
   * 批量解析线程 head 的会话字段（目录 / 标题）。
   *
   * 注入 resolveHeadSessionFields 时按 agentId 分组一次取回；未注入时回退到
   * 逐线程调用 resolveSessionOpenDirectory / resolveSessionTitle（既有注入方
   * 与测试装配保持兼容）。返回 Map<`agentId::sessionId`, {openDirectory, title}>。
   */
  const _resolveHeadFieldsBulk = async (threads) => {
    const out = new Map();
    const grouped = new Map();
    for (const thread of threads) {
      const agent = String(thread?.agentId || '');
      const head = String(thread?.headSessionId || '');
      if (!agent || !head) continue;
      if (!grouped.has(agent)) grouped.set(agent, new Set());
      grouped.get(agent).add(head);
    }
    if (grouped.size === 0) return out;

    if (typeof resolveHeadSessionFields === 'function') {
      const entries = await Promise.all(
        Array.from(grouped, async ([agent, heads]) => {
          const fields = await resolveHeadSessionFields(agent, Array.from(heads)).catch(() => null);
          return [agent, fields];
        }),
      );
      for (const [agent, fields] of entries) {
        if (!fields || typeof fields.forEach !== 'function') continue;
        fields.forEach((value, sessionId) => {
          out.set(_headFieldKey(agent, sessionId), value);
        });
      }
      return out;
    }

    // 回退：逐线程解析（无批量注入方的兼容路径）。
    const hasDir = typeof resolveSessionOpenDirectory === 'function';
    const hasTitle = typeof resolveSessionTitle === 'function';
    if (!hasDir && !hasTitle) return out;
    await Promise.all(
      Array.from(grouped, ([agent, heads]) => Promise.all(Array.from(heads, async (sessionId) => {
        const openDirectory = hasDir
          ? (await resolveSessionOpenDirectory(agent, sessionId).catch(() => null)) || null
          : null;
        const title = hasTitle
          ? (await resolveSessionTitle(agent, sessionId).catch(() => null)) || null
          : null;
        out.set(_headFieldKey(agent, sessionId), { openDirectory, title });
      }))),
    );
    return out;
  };

  const _assertNotArchived = async (threadId) => {
    // 归档判定走 archive 单点（与 gateway / ACP resume 共享同一事实）
    const rejection = await archive.resolveCommandRejection(threadId);
    if (rejection) {
      const err = new Error('线程已归档，拒绝新投递（如需继续请新建线程或先取消归档）');
      err.status = rejection.status;
      err.code = rejection.code;
      throw err;
    }
  };

  // T005：删除 seal 把线程置为 closed（terminal）但 record 尚未删（含 partial
  // 失败残留窗口）。框架 appendCommand 不检查 terminal 状态——路由层必须
  // 显式拒绝向 closed 线程追加新指令（与 deliverPendingCommands 的
  // thread_closed 语义对齐），否则删除期间新 command 会写进正在销毁的 Inbox。
  const _assertNotClosed = async (threadId) => {
    const thread = await core.getThread(threadId);
    if (!thread) {
      const err = new Error('Thread not found');
      err.status = 404;
      err.code = 'thread_not_found';
      throw err;
    }
    if (thread.status === 'closed') {
      const err = new Error('线程已关闭，拒绝新指令写入（删除 / 关闭后的线程不再接受派发）');
      err.status = 409;
      err.code = 'thread_closed';
      throw err;
    }
  };

  // T005：删除 begin 事务（hold + deleting 标记）后、seal（closed）前的窗口，
  // 线程未 closed（看板事件需照常收敛，自然收尾才可达），框架 appendCommand /
  // deliverPendingCommands 不拒绝 deleting 线程——入口层必须显式停止新写入与
  // 派发（实施要求 2：删除前停止新的 command 写入和自动投递）。与
  // _assertNotClosed 互补：deleting 窗口（begin 后 / seal 前）由本守卫拦，
  // seal 后（closed）由 _assertNotClosed 拦，record 删除后返回 404。
  const _assertNotDeleting = async (threadId) => {
    const thread = await core.getThread(threadId);
    if (thread && thread.deleting === true) {
      const err = new Error('线程正在删除中，拒绝新指令写入与投递');
      err.status = 409;
      err.code = 'thread_deleting';
      throw err;
    }
  };

  const jsonMiddleware = express.json({ limit: '256kb' });

  // ── 轮次终态事实发布（ADR-0042 决策 4）──────────────────────────
  // 落板成功后把 turn 终态广播为两类消费：SSE 事实帧（thread.turn-*，只
  // 报告事实不触发行为）与 onTurnTerminalFact 订阅钩子（OS 通知现在接入，
  // IM relay 随里程碑 1 切片 E 接入）。事实身份 = 看板落定结果携带的
  // workThreadId（board 内部 session→thread 解析，此处不二次解析）；
  // applied=false（无线程 / closed / 非终态事件）不发布。
  const _publishTurnTerminalFact = ({ agentId, sessionId, runtimeInstanceId, event }, result) => {
    try {
      const status = result?.applied ? TURN_TERMINAL_FACT_STATUS[String(event?.type || '')] : null;
      const threadId = status ? result?.state?.workThreadId : null;
      if (!status || !threadId) return;
      const fact = {
        threadId,
        agentId: String(agentId || '').trim(),
        sessionId: String(sessionId || '').trim(),
        runtimeInstanceId: typeof runtimeInstanceId === 'string' && runtimeInstanceId ? runtimeInstanceId : null,
        status,
        turn: Number.isInteger(event?.turn) ? event.turn : null,
        ...(typeof event?.turnId === 'string' && event.turnId ? { turnId: event.turnId } : {}),
        ...(typeof event?.source === 'string' && event.source ? { source: event.source } : {}),
        ...(typeof event?.sourceRef === 'string' && event.sourceRef ? { sourceRef: event.sourceRef } : {}),
        ...(typeof event?.resultText === 'string' && event.resultText ? { resultText: event.resultText } : {}),
        ...(event?.suspended === true ? { suspended: true } : {}),
        ...(Array.isArray(event?.pendingWakeups) && event.pendingWakeups.length > 0 ? { pendingWakeups: event.pendingWakeups } : {}),
        ...(event?.usage && typeof event.usage === 'object' ? { usage: event.usage } : {}),
        ...(event?.error && typeof event.error === 'object' ? {
          error: {
            message: String(event.error.message || ''),
            reason: String(event.error.reason || ''),
            category: String(event.error.category || ''),
            ...(typeof event.error.retryable === 'boolean' ? { retryable: event.error.retryable } : {}),
          },
        } : {}),
      };
      // SSE 事实帧：帧名与 payload.kind 同源（publishThreadEvent 合入 threadId）
      publishThreadEvent(threadId, { kind: `thread.turn-${status}`, ...fact });
      // 订阅钩子：同步调用（订阅方自管理异步与错误），不阻塞上报响应
      if (typeof onTurnTerminalFact === 'function') onTurnTerminalFact(fact);
    } catch (err) {
      // 发布永不打断上报链：丢这一帧只留痕
      console.warn('[thread-routes] publishTurnTerminalFact failed:', err?.message || err);
    }
  };

  const _errorResponse = (res, err) => {
    const status = Number(err?.status) || 500;
    const body = {
      ok: false,
      code: err?.code || 'internal_error',
      message: err instanceof Error ? err.message : String(err),
    };
    if (err?.code === 'thread_not_found' || err?.code === 'workthread_not_found') {
      return res.status(404).json(body);
    }
    // 流快照冲突（ADR-0024 决策 4）：附读取期间推进到的当前 head 事实，
    // 调用方据此直接重取新一致快照
    if (err?.code === 'thread_stream_conflict' && err?.currentHeadSessionId != null) {
      body.currentHeadSessionId = err.currentHeadSessionId;
    }
    return res.status(status).json(body);
  };

  // ── 列表 ─────────────────────────────────────────────────────────

  app.get('/protoclaw/threads', async (req, res) => {
    try {
      const agentId = String(req.query.agentId || '').trim();
      const threads = await core.listThreads({ agentId: agentId || undefined });
      const archiveEntries = await _getArchiveEntries();
      // head 会话字段批量解析：按 agentId 分组一次取回该 agent 全部 head 的
      // 目录 / 标题。注入方（server.js）走一次共享索引读 + Map 查找；此前
      // 逐线程调 resolveSessionOpenDirectory / resolveSessionTitle 会让每个
      // 请求按线程数重复读索引（PH 线程化后 1400+ 线程 ≈ 3000 次 mkdir+stat），
      // 是列表端点秒级延迟的主要组成。
      const headFields = await _resolveHeadFieldsBulk(threads);
      // 批量预取（逐线程成本 → 每请求一次）：
      //  - 看板读态：本端点只用看板的 status / updatedAt 合成生命状态。优先经
      //    board.getSummaries 读标量摘要——完整看板状态带着每个线程最近一批
      //    运行时事件（含消息与工具输出全文），经 getStates 读取会让看板把全部
      //    线程的完整状态留在它的读缓存里，首屏加载时还有同量级的瞬时分配。
      //    没有看板文件的线程占多数（惰性创建），逐线程 getState 会各自发起
      //    一次 stat；两条批量路径都先读一次目录跳过它们。旧版框架没有
      //    getSummaries 时回退 getStates，两者都没有则逐线程 getState。
      //  - 运行时查找：每线程要问两次，经请求级索引把每次全表扫描降为两次
      //    Map 查找（逐线程全表扫描是本端点最大的单项开销）。
      // 两者都在缺少对应能力时回退逐线程路径，语义不变。
      const boardThreadIds = threads.map((thread) => thread.threadId);
      const boardStates = typeof board.getSummaries === 'function'
        ? await board.getSummaries(boardThreadIds).catch(() => null)
        : typeof board.getStates === 'function'
          ? await board.getStates(boardThreadIds).catch(() => null)
          : null;
      const runtimeLookup = typeof control.createRuntimeLookup === 'function'
        ? control.createRuntimeLookup()
        : null;
      const resolveViewerId = runtimeLookup
        || (typeof control.resolveSessionViewerId === 'function'
          ? control.resolveSessionViewerId.bind(control)
          : null);
      const withLife = await Promise.all(
        threads.map(async (thread) => {
          const headViewerAgentId = resolveViewerId
            ? resolveViewerId(thread.agentId, thread.headSessionId)
            : null;
          const withState = await _attachLifeState(thread, archiveEntries, {
            ...(boardStates ? { boardState: boardStates.get(thread.threadId) ?? null } : {}),
            headViewerAgentId,
          });
          // head 会话的项目目录（PH 项目卡片的 coder tab 按此归属线程）与
          // head 会话标题（会话索引事实：侧栏线程条目跟随换代，如「(精简)A」，
          // 不停在创建时的线程标题）。解析缺席为 null，前端回退线程标题。
          const fields = headFields.get(_headFieldKey(withState.agentId, withState.headSessionId)) || null;
          const headProjectDir = fields?.openDirectory ?? null;
          const headSessionTitle = fields?.title ?? null;
          const headProjectId = fields?.projectId ?? '';
          const candidate = headViewerAgentId ? resolveStopTarget(headViewerAgentId) : null;
          const headStopTarget = candidate?.scope === `thread:${thread.threadId}`
            && candidate.sessionId === thread.headSessionId && candidate.headGeneration === core.headGeneration(thread)
            ? candidate : null;
          return { ...withState, headViewerAgentId, headStopTarget, headProjectDir, headProjectId, headSessionTitle };
        }),
      );
      // 条件刷新（20s 轮询路径）：threads 无天然整数 revision——数据源是线程
      // 文件 + 看板 + 归档索引 + 派生字段（headViewerAgentId / headProjectDir 随
      // runtime 上下线变），故以聚合结果的内容哈希为门：调用方带相同
      // sinceContentHash 即返回 unchanged 短路，跳过 ~100KB 传输与前端重建
      // （先例：session.js 的 sinceRevision 短路）。内容驱动，无失效风险。
      const threadsJson = JSON.stringify(withLife);
      const contentHash = createHash('sha1').update(threadsJson).digest('hex');
      if (typeof req.query.sinceContentHash === 'string' && req.query.sinceContentHash === contentHash) {
        return res.json({ ok: true, unchanged: true, contentHash });
      }
      // 哈希已经需要整份序列化结果，响应直接复用它，省掉 res.json 的第二次
      // 序列化（约 15ms / 1.9MB）。拼接结果与
      // JSON.stringify({ ok: true, threads, contentHash }) 逐字节相同（键序固定）；
      // 仅在 express JSON 设置保持默认、且 res.send 可用时走这条路，否则回退
      // res.json——任何序列化定制都会让拼接与框架行为分叉。
      if (_canSendSerializedJson(res)) {
        return res.type('json').send(
          `{"ok":true,"threads":${threadsJson},"contentHash":${JSON.stringify(contentHash)}}`,
        );
      }
      res.json({ ok: true, threads: withLife, contentHash });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 创建 ─────────────────────────────────────────────────────────

  app.post('/protoclaw/threads', jsonMiddleware, async (req, res) => {
    try {
      // ADR-0041：建线请求的 title 不再写入线程记录（标题的唯一来源是
      // Session 索引）。保留解构以避免调用方误以为可以省略，但值被忽略。
      const { agentId, sessionId, mode, workspaceId } = req.body || {};
      // 锚点创建走 core.start（sessionRef 重组，Q6 清单第 1 项）；
      // mode 归看板（board.setMode）。
      const thread = await core.start({
        sessionRef: { agentId, sessionId },
        workspaceId,
      });
      if (mode) {
        await board.setMode(thread.threadId, mode);
      }
      // 创建事务落定后发布事实事件（PR-3 补挂：PR-2 时因与 SSE 线程并行
      // 回避；模式与 thread-integration.onSessionCreated 一致——DI
      // publishThreadEvent，无订阅者时 no-op）
      publishThreadEvent(thread.threadId, {
        kind: 'thread.created',
        agentId: thread.agentId,
        rootSessionId: thread.rootSessionId,
        headSessionId: thread.headSessionId,
        status: thread.status,
      });
      res.status(201).json({ ok: true, thread });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 详情 ─────────────────────────────────────────────────────────

  // Read one selected thread without building the sidebar or its history metadata.
  app.get('/protoclaw/threads/:threadId/presentation', async (req, res) => {
    try {
      const thread = await core.getThread(req.params.threadId);
      if (!thread) {
        return res.status(404).json({ ok: false, code: 'thread_not_found' });
      }
      const archived = await archive.isArchived(thread.threadId);
      res.json({ ok: true, thread: {
        agentId: thread.agentId, threadId: thread.threadId, revision: thread.revision,
        headSessionId: thread.headSessionId, status: thread.status, archived,
        handoffStartedAt: Number(thread.pendingSuccession?.startedAt) || 0,
        headViewerAgentId: control.resolveSessionViewerId?.(thread.agentId, thread.headSessionId) ?? null,
      } });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  app.get('/protoclaw/threads/:threadId', async (req, res) => {
    try {
      const thread = await core.getThread(req.params.threadId);
      if (!thread) {
        return res.status(404).json({ ok: false, code: 'thread_not_found', message: 'Thread not found' });
      }
      const withState = await _attachLifeState(thread, await _getArchiveEntries());
      // head Session 标题（ADR-0041）：对话名称的唯一来源是当前 head 的会话
      // 索引标题。线程记录自带的 title 是历史实现残留，不再对外消费。
      let headSessionTitle = null;
      if (typeof resolveSessionTitle === 'function' && withState.headSessionId) {
        headSessionTitle = await resolveSessionTitle(withState.agentId, withState.headSessionId)
          .catch(() => null) ?? null;
      }
      // 代际元数据（ticket 050 历史存档面板）：sessionChain 事实（时间锚 /
      // 触发方式来自线程记录）合并会话索引元数据（标题 / 规模 / 归档态），
      // 索引查不到的代保留链事实、其余字段为 null。按代倒序（最新在前）
      // 返回——面板按时间倒序呈现存档。
      let sessionChainMeta = undefined;
      if (typeof resolveSessionChainMeta === 'function' && Array.isArray(thread.sessionChain)) {
        const metas = await resolveSessionChainMeta(thread.agentId, thread.sessionChain.map((e) => e.sessionId));
        sessionChainMeta = thread.sessionChain.map((entry, idx) => {
          const meta = Array.isArray(metas) ? metas[idx] : null;
          return {
            sessionId: entry.sessionId,
            role: entry.role || null,
            startedAt: entry.startedAt ?? null,
            endedAt: entry.endedAt ?? null,
            endKind: entry.endKind || null,
            title: meta?.title ?? null,
            updatedAt: meta?.updatedAt ?? null,
            messageCount: Number.isFinite(meta?.messageCount) ? meta.messageCount : null,
            archived: meta?.archived === true,
          };
        }).reverse();
      }
      res.json({ ok: true, thread: { ...withState, headSessionTitle }, ...(sessionChainMeta ? { sessionChainMeta } : {}) });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── runtime session events ───────────────────────────────────────
  // The payload uses the same turn.* event shape consumed by the headless
  // single-session CLI. Only the board interprets state changes (Q6 第 3 项：
  // recordRuntimeEvent 移层看板)。
  app.post('/protoclaw/thread_events', jsonMiddleware, async (req, res) => {
    try {
      const { agentId, sessionId, runtimeInstanceId, event } = req.body || {};
      const result = await board.recordRuntimeEvent({
        agentId,
        sessionId,
        runtimeInstanceId,
        event,
      });
      // 轻量回执（Prefer: return=minimal）：runtime 逐条上报，postJson 解析回包
      // 但不使用其中任何字段，而 result.state 是整份看板（含全部执行事件正文）。
      // 这里的裁剪只发生在响应正文——result 原样交给下游终态发布，发布依赖
      // result.state.workThreadId（ADR-0042 决策 4），绝不能拿裁剪后的对象顶替。
      // 落板、事件顺序与游标、异常形态、报错语义全部不变；未协商的调用方仍拿到
      // 完整响应。判定刻意只认整头裸偏好，多偏好 / 带参数 / 含引号一律按未协商
      // 处理，避免把同一头里其它偏好值中的同名文字误读成协商。
      if (_prefersMinimalReceipt(req)) {
        res.set('Preference-Applied', 'return=minimal');
        res.json(result.applied === true
          ? { ok: true, applied: true }
          : { ok: true, applied: false, ...(result.reason ? { reason: result.reason } : {}) });
      } else {
        res.json({ ok: true, ...result });
      }
      // 轮次终态事实发布在响应之后：观测扇出（SSE 帧 + 订阅钩子）不得
      // 阻塞上报响应，也不得上报失败的反向路径。
      _publishTurnTerminalFact({ agentId, sessionId, runtimeInstanceId, event }, result);
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  app.get('/protoclaw/threads/:threadId/events', async (req, res) => {
    try {
      // 加法式附加 eventId / receivedAt（ticket 018）：board 查询 API 只返回
      // 裸事件（信封字段被剥掉），这里直接读看板状态并按与
      // board.getExecutionEvents 相同的绝对游标窗口语义（ticket 017：
      // cursor = baseOffset + 窗口长度；after 落后于窗口起点时 clamp 到 0）
      // 切片，逐事件附加上信封字段。单次读状态，避免两次查询间的竞态；
      // 游标语义变更时与 board.getExecutionEvents 同步。
      const state = await board.getState(req.params.threadId);
      if (!state) {
        // 新线程在首条 runtime 事件落盘前没有 board，仍返回完整的空窗口契约。
        res.json({ ok: true, events: [], baseOffset: 0, cursor: 0 });
        return;
      }
      const entries = Array.isArray(state.executionEvents) ? state.executionEvents : [];
      const baseOffset = Math.max(0, Number(state.executionEventBaseOffset) || 0);
      const after = Math.max(0, Number(req.query.after) || 0);
      const from = after < baseOffset ? 0 : after - baseOffset;
      res.json({
        ok: true,
        events: entries.slice(from).map((entry) => ({
          ...(entry?.event || {}),
          eventId: entry?.eventId,
          receivedAt: entry?.receivedAt,
          sessionId: entry?.sessionId,
          runtimeInstanceId: entry?.runtimeInstanceId,
        })),
        baseOffset,
        cursor: baseOffset + entries.length,
      });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 指令追加 ─────────────────────────────────────────────────────

  app.post('/protoclaw/threads/:threadId/commands', jsonMiddleware, async (req, res) => {
    try {
      const { kind, text, source, idempotencyKey, capabilityActivations, metadata } = req.body || {};
      await _assertNotArchived(req.params.threadId);
      await _assertNotDeleting(req.params.threadId);
      await _assertNotClosed(req.params.threadId);
      const thread = await core.getThread(req.params.threadId);
      if (!thread) {
        return res.status(404).json({ ok: false, code: 'thread_not_found', message: 'Thread not found' });
      }
      // head runtime 就绪闸：runtime 消失（进程退出 / server 重启清空）后
      // 指令入箱只会滞留——投递触发点全部依赖"runtime 会 ready"的事件，
      // 而进程死亡后不会再有该事件。入箱前先经宿主唤起 head runtime；
      // 唤起失败时指令仍入箱（幂等键保留），响应携带失败事实供调用方
      // 区分"已投递"与"滞留无承接"，不再静默等待一个不会来的 ready。
      let runtimeWake = null;
      if (typeof ensureHeadRuntime === 'function' && thread.headSessionId) {
        const wake = await ensureHeadRuntime(thread.agentId, thread.headSessionId).catch((error) => ({
          ok: false,
          code: 'runtime_wake_failed',
          message: String(error?.message || error),
        }));
        if (!wake?.ok) {
          runtimeWake = { ok: false, code: wake?.code || 'runtime_wake_failed', message: wake?.message || 'head runtime not available' };
        }
      }
      const append = typeof source === 'string' && source.trim() === 'coder_shell' && appendCoderDispatch
        ? appendCoderDispatch : input => core.appendCommand(input);
      const result = await append({
        threadId: req.params.threadId,
        kind,
        text,
        source,
        idempotencyKey,
        // 随指令流动的附件字段：前端 submitThreadCommand 早已发送，此前路由未
        // 解构导致静默丢弃（skill 激活在线程快路径上丢失）
        ...(Array.isArray(capabilityActivations) && capabilityActivations.length > 0
          ? { capabilityActivations: capabilityActivations.filter((a) => typeof a === 'string' && a) }
          : {}),
        ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata)
          && Object.keys(metadata).length > 0 ? { metadata } : {}),
      });
      // head runtime 已就绪时即时投递（successor 已接棒的场景）；
      // 未就绪保持 pending，等 head 推进时投递。即时投递统一经
      // delivery-consumer 消费面（线程级退避 / 水位检查同源），与
      // gateway / runtime-ready / advance 后投递共享同一套行为。
      let delivery = null;
      if (!result.duplicate && typeof tryDeliver === 'function') {
        delivery = await tryDeliver(req.params.threadId);
      }
      res.status(result.duplicate ? 200 : 201).json({
        ok: true,
        ...result,
        delivery,
        ...(runtimeWake ? { runtimeWake } : {}),
      });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 线程寻址输入（ADR-0024 决策 3：threadId → Thread → 统一网关）──────

  /** head runtime 的 viewer id（运行中且当前绑定 head 会话）；无则 null。 */
  const _resolveHeadViewerId = (thread) => (thread && typeof control.resolveSessionViewerId === 'function'
    ? control.resolveSessionViewerId(thread.agentId, thread.headSessionId)
    : null);

  app.post('/protoclaw/threads/:threadId/input', jsonMiddleware, async (req, res) => {
    try {
      const { text, images, source, sourceRef, kind, capabilityActivations, metadata } = req.body || {};
      // 接受性判定与入箱在网关内、以 Thread 记录为路由事实完成：本端点不先
      // 反查 head runtime 再决定收不收。接续窗口里旧 head 已退役、新 head 未
      // ready 是正常状态，runtime 不存在不该让输入无法被接住——否则「暂存等
      // 接续」的能力恰好在最需要它的时候失效。
      const result = await deliverInput({
        threadId: req.params.threadId,
        text: typeof text === 'string' ? text : '',
        ...(Array.isArray(images) ? { images } : {}),
        ...(typeof source === 'string' ? { source } : {}),
        ...(typeof sourceRef === 'string' ? { sourceRef } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(Array.isArray(capabilityActivations)
          ? { capabilityActivations: capabilityActivations.filter((a) => typeof a === 'string') }
          : {}),
        ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata)
          ? { turnMetadata: metadata }
          : {}),
      });
      // 接受之后的承接点保障（best-effort，不参与接受判定，也不同步等待）：
      // head runtime 不在时把会话拉起来，就绪后由 runtime-ready 触发点补投。
      //
      // 不 await：ensureHeadRuntime 会等到 runtime READY（最长 20s），同步等待
      // 会让「发送」按钮转 20s、输入框迟迟不清空——输入其实早已被接住。回应
      // 立即返回送达事实（多为 delivered:0），前端据此提示「已暂存」，随后由
      // 既有的 runtime-ready / head 推进触发点把指令送出去。
      //
      // 交接进行中（status='rotating'）跳过：此时 runtime 的更换由接力事务自己
      // 编排，外部再拉起旧 head 只会产生一个即将退役的实例。
      const thread = await core.getThread(req.params.threadId).catch(() => null);
      if (thread && thread.status !== 'rotating' && !result.deliveryAttempt?.delivered
        && typeof ensureHeadRuntime === 'function' && thread.headSessionId
        && !_resolveHeadViewerId(thread)) {
        void Promise.resolve()
          .then(() => ensureHeadRuntime(thread.agentId, thread.headSessionId))
          .catch((error) => {
            console.warn(
              `[thread-input] head runtime wake failed for thread=${thread.threadId} session=${thread.headSessionId}:`,
              error?.message || error,
            );
          });
      }
      res.json({
        ok: true,
        ...result,
        // head 事实：本次服务端判定的投递目标基础，供调用方对账（线程域
        // 事实 threadId / commandId 由网关结果自带）
        agentId: thread?.agentId,
        headSessionId: thread?.headSessionId,
        headViewerAgentId: _resolveHeadViewerId(thread),
      });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── head 推进（会话接力事务入口）────────────────────────────────

  app.post('/protoclaw/threads/:threadId/head', jsonMiddleware, async (req, res) => {
    try {
      const { toSessionId, fromSessionId, expectedRevision, endKind } = req.body || {};
      const threadId = req.params.threadId;
      const targetSessionId = String(toSessionId || '').trim();
      const current = await core.getThread(threadId);
      if (!current) {
        return res.status(404).json({ ok: false, code: 'thread_not_found', message: 'Thread not found' });
      }
      if (!targetSessionId) {
        return res.status(400).json({ ok: false, code: 'invalid_succession', message: 'toSessionId is required' });
      }
      // 终态前置校验（先于 READY 门的副作用）：closed 线程的换头请求在
      // 拉起 runtime 之前拒绝——唤起闸会真实 startManagedAgent 并等待
      // READY（最长 20s），不能让注定被 commit 以 thread_closed 拒绝的
      // 请求先产生外部可见的 runtime 副作用。
      if (current.status === 'closed') {
        return res.status(409).json({ ok: false, code: 'thread_closed', message: 'Thread is closed' });
      }
      // 这个 HTTP 端点是完整的手动接力入口，不要求调用方先访问内部 begin
      // API。先建立挡板，再等待 successor READY，最后由 commit 原子换头；这样
      // READY 等待期间旧 head 不会继续接收交接期积压指令。
      // expectedRevision 约束的是调用方看到的换头前快照；begin 会使 revision
      // 增加一次，因此提交时使用 begin 返回的新 revision。
      const requestedRevision = Number.isInteger(expectedRevision) ? expectedRevision : undefined;
      if (requestedRevision !== undefined && requestedRevision !== Number(current.revision)) {
        throw Object.assign(new Error('Revision conflict on workthread ' + threadId), {
          code: 'revision_conflict',
          status: 409,
          expectedRevision: requestedRevision,
          currentRevision: current.revision,
        });
      }
      let handoffStarted = false;
      let committed = null;
      let begun = null;
      let retiring = '';
      try {
        begun = await core.beginSessionHandoff({
        threadId,
        fromSessionId: String(fromSessionId || '').trim() || current.headSessionId,
        reason: String(endKind || 'manual').trim() || 'manual',
        seedContinuation: false,
      });
      handoffStarted = true;

      // 与自动 / 手动接力共用 READY 门：target runtime 必须可服务，且归属
      // 线程身份仍由框架原子事务在提交时校验。未配置或未就绪都要收敛挡板，
      // 不把线程遗留在 rotating。
      if (typeof ensureHeadRuntime !== 'function') {
        throw Object.assign(new Error('Successor readiness gate is not configured'), {
          code: 'successor_runtime_unavailable',
          status: 503,
        });
      }
      const readiness = await ensureHeadRuntime(current.agentId, targetSessionId).catch((error) => ({
        ok: false, code: 'runtime_wake_failed', message: String(error?.message || error),
      }));
      if (readiness?.ok === false) {
        throw Object.assign(new Error(readiness.message || 'Successor runtime did not reach READY'), {
          code: 'successor_runtime_not_ready',
          status: 409,
          reason: readiness.code || 'runtime_wake_failed',
        });
      }

      // ADR-0047 阶段 2b：head 推进走框架原子事务（分类 + 推进 +
      // unresolved 持久化同一次提交）。退役 head 取显式 fromSessionId
      // （CAS 契约），省略时读当前 head（兼容省略调用方，错误 from 由
      // 框架 CAS 拒绝）。证据 unreadable（瞬时读取失败）→ 409 可重试、
      // head 不动；结构性缺失（missing / corrupt）→ unresolved 随换头
      // 持久，端点响应携带清单（调用方按需呈现/处置）。
      retiring = String(fromSessionId || '').trim();
      if (!retiring) {
        // READY 门等待窗口内 head 可能已被并发推进，重读一次取新鲜值；
        // from 不符仍由框架 CAS 兜底拒绝（外层 current 不遮蔽）。
        const freshThread = await core.getThread(threadId);
        retiring = freshThread?.headSessionId || current.headSessionId || '';
      }
      committed = await commitThreadHead({
        core,
        board,
        agentId: current.agentId,
        snapshotLoader: retiredSessionSnapshotLoader,
        coderJobHandoff,
        threadId,
        toSessionId: targetSessionId,
        fromSessionId: retiring,
        // begin 已经推进过一次 revision，提交必须使用 begin 后的快照。
        expectedRevision: begun.revision,
        endKind,
      });
      // 换头编排收尾（ADR-0047 阶段 4）：head 推进事实对订阅方可见
      // （SSE 投影）；pending 指令（含此前等待旧 head 的）即时触发
      // 投递——新 head runtime 已在运行时没有 ready 事件可依赖。
      // 身份采纳（阶段 5）：successor 拉起早于提交（READY 门），spawn 身份
      // 不含线程；采纳失败不回滚换头（指令保持 retryable-pending，重启
      // 路径 spawn 注入身份收敛）。
      if (typeof adoptHeadIdentity === 'function') {
        try {
          const adopted = await adoptHeadIdentity(current.agentId, targetSessionId, {
            threadId,
            headGeneration: committed.record?.headGeneration,
          });
          if (adopted?.ok !== true) {
            req.app?.locals?.clawLogger?.warn?.(`head identity adoption not confirmed (thread=${threadId} session=${targetSessionId}): ${adopted?.error || 'unknown'}`);
          }
        } catch (adoptError) {
          req.app?.locals?.clawLogger?.warn?.(`head identity adoption failed (thread=${threadId} session=${targetSessionId}): ${adoptError?.message || adoptError}`);
        }
      }
      // 退役旧 head runtime（对齐自动接力 thread-rotation 的 stopManagedAgent
      // 语义）：换头后旧 runtime 若仍在运行，其 Viewer 注册身份自洽，可继续
      // claim 队列里的指令——已分类 unresolved 的指令会被旧棒事后执行。
      // 停止失败只告警不回滚（换头事实已持久；旧 runtime 的滞留指令由
      // fencing + 重启收敛兜底），但必须先于向新 head 的补投递。
      if (typeof stopManagedAgent === 'function' && retiring && retiring !== targetSessionId) {
        try {
          await stopManagedAgent(current.agentId, retiring, { waitForPersistence: true });
        } catch (stopError) {
          req.app?.locals?.clawLogger?.warn?.(`retired head runtime stop failed after manual advance (thread=${threadId} session=${retiring}): ${stopError?.message || stopError}`);
        }
      }
      try {
        // 事件契约（sse-events 格式帧取 payload.kind；前端 thread-store 要求
        // from/to 同时在场）：与 thread-integration 的自动换头同形状。
        await publishThreadEvent(threadId, {
          kind: 'thread.head-advanced',
          agentId: current.agentId,
          fromSessionId: retiring,
          toSessionId: targetSessionId,
          reason: 'manual',
        });
      } catch (eventError) {
        req.app?.locals?.clawLogger?.warn?.(`head-advanced 事件发布失败: ${eventError?.message || eventError}`);
      }
      let delivery = null;
      if (typeof tryDeliver === 'function') {
        delivery = await tryDeliver(threadId).catch((error) => ({
          attempted: 0, delivered: 0, reason: 'error', error: error?.message || String(error),
        }));
      }
      res.json({ ok: true, thread: committed.record, unresolved: committed.unresolved, ...(delivery ? { delivery } : {}) });
      } catch (err) {
        // begin 已成功但 commit 未成功时，显式留下失败事实并收敛挡板。
        // 不能把 READY / 证据读取 / CAS 失败遗留成永久 rotating。
        if (handoffStarted && !committed) {
          const failure = {
            reason: err?.code || 'manual_head_commit_failed',
            stage: err?.code || 'manual_head_commit',
            error: err?.message || String(err),
          };
          const failed = await core.failSessionHandoff(threadId, failure).catch(() => null);
          await abortPendingSuccession(core, threadId, failure).catch(() => {});
          // 失败事实帧（与自动接续同一发布入口，ADR-0078）：前端据此立即提示。
          if (failed?.status === 'rotation_failed') {
            publishHandoffFailed(publishThreadEvent, threadId, { agentId: current.agentId, ...failure });
          }
        }
        throw err;
      }
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 未决指令（ADR-0047 阶段 2b API 面）：手动免播接续的发现与处置 ──

  app.get('/protoclaw/threads/:threadId/unresolved', async (req, res) => {
    try {
      const includeResolved = String(req.query.includeResolved || '') === 'true';
      const unresolved = await core.listUnresolved(req.params.threadId, { includeResolved });
      res.json({ ok: true, unresolved });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  app.post('/protoclaw/threads/:threadId/unresolved/:unresolvedId/resolve', jsonMiddleware, async (req, res) => {
    try {
      const { resolution, note } = req.body || {};
      const { record, command } = await core.resolveUnresolved({
        threadId: req.params.threadId,
        unresolvedId: req.params.unresolvedId,
        resolution,
        note,
      });
      // reissue 产出新 pending 指令后尝试即时投递（投递失败不回滚处置：
      // 处置事实已持久，指令保持 pending 等下一个触发点）
      let delivery = null;
      if (command && typeof tryDeliver === 'function') {
        delivery = await tryDeliver(req.params.threadId).catch((error) => ({
          reason: 'error',
          error: String(error?.message || error),
        }));
      }
      res.json({ ok: true, thread: record, command, delivery });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 投递尝试（显式触发；交接中 / runtime 未就绪时指令保持 pending）──

  app.post('/protoclaw/threads/:threadId/deliver', jsonMiddleware, async (req, res) => {
    try {
      await _assertNotArchived(req.params.threadId);
      await _assertNotDeleting(req.params.threadId);
      await _assertNotClosed(req.params.threadId);
      const coderDelivery = await deliverCoderCommands?.(req.params.threadId);
      if (coderDelivery) return res.json({ ok: true, ...coderDelivery });
      // 显式投递绕过 delivery-consumer，投递后对账在这里补上（同一职责）：
      // 作废 / 取消的指令要落到宿主输入账本，否则会占住按序领取的队头。
      // 对账失败不改变投递结果，由下一次投递或启动对账重试。
      const deliver = async () => {
        const outcome = await core.deliverPendingCommands(req.params.threadId);
        await lifecycleService.reconcileSettledCommands?.(req.params.threadId).catch(error => {
          console.error(`[thread-routes] ledger reconcile failed on thread ${req.params.threadId}:`, error?.message || error);
        });
        return outcome;
      };
      let result = await deliver();
      // 与 send 同源的恢复闸：裸投递撞上 runtime_not_accepting（head runtime
      // 不在）时先唤起再重投一次，deliver 从"只会重复报错的手动动作"变成
      // 与 send 一致的恢复路径。唤起失败时保留首次结果并附 runtimeWake 事实。
      let runtimeWake = null;
      const notAccepting = result?.reason === 'runtime_not_accepting' || (result?.results || []).some((r) => r.reason === 'runtime_not_accepting');
      if (notAccepting && typeof ensureHeadRuntime === 'function') {
        const thread = await core.getThread(req.params.threadId);
        if (thread?.headSessionId && thread?.status === 'open') {
          const wake = await ensureHeadRuntime(thread.agentId, thread.headSessionId).catch((error) => ({
            ok: false,
            code: 'runtime_wake_failed',
            message: String(error?.message || error),
          }));
          if (wake?.ok) {
            result = await deliver();
          } else {
            runtimeWake = { ok: false, code: wake?.code || 'runtime_wake_failed', message: wake?.message || 'head runtime not available' };
          }
        }
      }
      res.json({ ok: true, ...result, ...(runtimeWake ? { runtimeWake } : {}) });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 交接失败 / 恢复 ───────────────────────────────────────────────

  app.post('/protoclaw/threads/:threadId/handoff-failed', jsonMiddleware, async (req, res) => {
    try {
      const { reason, stage, error } = req.body || {};
      const thread = await core.failSessionHandoff(req.params.threadId, { reason, stage, error });
      // CLI（claw threads handoff-failed）落失败事实后同样发布事实帧（ADR-0078）：
      // 终端操作与网页同时打开时，网页立即看到失败态。K3 守卫拒绝（无挡板 /
      // closed）时状态未变，不发布。
      if (thread?.status === 'rotation_failed') {
        publishHandoffFailed(publishThreadEvent, thread.threadId || req.params.threadId, {
          agentId: thread.agentId, reason, stage, error,
        });
      }
      res.json({ ok: true, thread });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // 恢复（Q6 第 2 项：移层看板，board 只允许 failed / waiting_input 恢复；
  // 锚点域 rotation_failed 的残局收拾由宿主接力路径负责，不经此端点）
  app.post('/protoclaw/threads/:threadId/resume', jsonMiddleware, async (req, res) => {
    try {
      const boardState = await board.resume(req.params.threadId, {
        source: req.body?.source || 'api',
      });
      res.json({ ok: true, board: boardState });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  /**
   * 线程接续恢复：对一条接续失败（rotation_failed / 挡板已收敛）的线程
   * 重做一次接力。执行体是宿主接力的 rotate()，与自动接续同一条链路、
   * 同一套策略解析，因此「手动触发一次」与自动接续结果一致。
   *
   * 与上面 resume 的分工：resume 收拾看板执行域（failed / waiting_input），
   * 本端点收拾锚点接续域（rotation_failed）。两者互不替代——接续失败时
   * 看板通常停在 idle，board.resume 会以 board_not_resumable 拒绝。
   *
   * 前置：旧 head 会话存在且可启动；接力进行中（挡板未收敛）返 409，
   * 由调用方等待既有接续完成，不在此重入。
   */
  app.post('/protoclaw/threads/:threadId/resume-rotation', jsonMiddleware, async (req, res) => {
    try {
      if (!rotationService || typeof rotationService.resumeRotation !== 'function') {
        return res.status(503).json({
          ok: false,
          code: 'rotation_resume_unavailable',
          message: 'Thread rotation service is not wired on this host',
        });
      }
      const thread = await core.getThread(req.params.threadId);
      if (!thread) {
        return res.status(404).json({ ok: false, code: 'thread_not_found', message: 'Thread not found' });
      }
      if (thread.deleting === true) {
        return res.status(409).json({
          ok: false,
          code: 'thread_deleting',
          message: `Thread ${thread.threadId} is being deleted`,
        });
      }
      if (thread.status === 'closed') {
        return res.status(409).json({
          ok: false,
          code: 'thread_closed',
          message: `Thread ${thread.threadId} is closed`,
        });
      }
      if (thread.status === 'rotating') {
        return res.status(409).json({
          ok: false,
          code: 'thread_handoff_in_progress',
          message: `Thread ${thread.threadId} 正在接续，无需重复发起`,
          threadId: thread.threadId,
          headSessionId: thread.headSessionId,
        });
      }
      const headSessionId = String(thread.headSessionId || '').trim();
      if (!headSessionId) {
        return res.status(409).json({
          ok: false,
          code: 'head_session_missing',
          message: `Thread ${thread.threadId} has no head session`,
        });
      }
      const result = await rotationService.resumeRotation({
        agentId: thread.agentId,
        sessionId: headSessionId,
        strategy: typeof req.body?.strategy === 'string' ? req.body.strategy : null,
        // 两个增强开关与策略同口径：人工重试按请求携带值（缺省关闭），
        // 与自动接续的会话级选项语义一致。
        rotationOptions: {
          attachSummary: req.body?.attachSummary === true,
          attachRecentUserInput: req.body?.attachRecentUserInput === true,
        },
        ensureHeadRuntime,
      });
      // applied=false 是「接续未完成」的业务结果，不是请求错误：调用方需要
      // 拿到 reason / stage 才能判断是条件不满足（head 起不来）还是接续本身
      // 失败。HTTP 层保持 200，让读取方按结构消费。
      res.json({
        ok: true,
        threadId: thread.threadId,
        applied: result?.applied === true,
        ...(result?.headSessionId ? { headSessionId: result.headSessionId } : {}),
        ...(result?.reason ? { reason: result.reason } : {}),
        ...(result?.stage ? { stage: result.stage } : {}),
        ...(result?.code ? { code: result.code } : {}),
        ...(result?.error ? { error: result.error } : {}),
      });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 归档（跨 Thread / Board / Runtime 的生命周期事务）────────────
  app.post('/protoclaw/threads/:threadId/archive', jsonMiddleware, async (req, res) => {
    try {
      const result = await lifecycleService.archiveThread(req.params.threadId, {
        reason: req.body?.reason || 'user_archive',
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  app.post('/protoclaw/threads/:threadId/unarchive', jsonMiddleware, async (req, res) => {
    try {
      const result = await lifecycleService.unarchiveThread(req.params.threadId);
      res.json({ ok: true, ...result });
    } catch (err) {
      _errorResponse(res, err);
    }
  });

  // ── 删除（T005：直接级联清理，带确认的破坏性操作，服务端是最终安全边界）──
  app.post('/protoclaw/threads/:threadId/delete', jsonMiddleware, async (req, res) => {
    try {
      if (!threadDelete || typeof threadDelete.deleteThread !== 'function') {
        throw Object.assign(new Error('Thread delete is not wired on this server'), {
          code: 'delete_not_available',
          status: 503,
        });
      }
      const result = await threadDelete.deleteThread(req.params.threadId, {
        forceWaitMs: Number.isFinite(Number(req.body?.forceWaitMs)) ? Number(req.body?.forceWaitMs) : undefined,
        reason: typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'user_delete',
      });
      // partial（存在结构化残留）不伪装成功；ok 仅当清理完全收敛。
      res.json({ ok: result.status === 'complete', ...result });
    } catch (err) {
      _errorResponse(res, err);
    }
  });
}
