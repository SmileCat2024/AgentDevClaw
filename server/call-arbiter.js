/**
 * CallArbiter — single entry point for agent.onCall().
 *
 * Guarantees that only one onCall() is active at a time per runtime.
 * All sources (user input, dispatch, IM) must enqueue envelopes here
 * instead of calling agent.onCall() directly.
 *
 * Extracted from scripts/run-prebuilt-agent.js to enable direct unit testing.
 */

import { DebugHub, defineStateMachine, reduce } from '@agentdevjs/core';

import { CONTINUATION_BUDGET } from './shared/constants.js';
import { viewerFetch } from './shared/viewer-fetch.js';

/**
 * Envelope 状态转换表（ADR-0021 阶段 1）：envelope.status 的唯一求值来源。
 *
 * 词汇 queued / deferred / running / completed / failed / cancelled，后三者为终态；
 * deferred 表示准入暂缓，不是完成状态。
 * `enqueued` 不设转换行——envelope 在构造前不存在，entry 字面量
 * `status: 'queued'` 是初始状态而非转换。
 *
 * 外壳策略（与 WorkThread 的 no-op 外壳不同，ADR-0021 决策 3）：reduce
 * 返回 unhandled / rejected 即 throw——未知事件或非法 from 是 bug，显式
 * 暴露。transitioned 携带的 lifecycleEvent 本期不消费（CallArbiter 无
 * 落盘事件日志，后续 inspection 通道再接）。
 */
const envelopeMachine = defineStateMachine({
  id: 'call-arbiter-envelope',
  statusField: 'status',
  states: {
    queued: {},
    running: {},
    deferred: {},
    completed: { terminal: true },
    failed: { terminal: true },
    cancelled: { terminal: true },
  },
  transitions: [
    { event: 'started', from: ['queued'], to: 'running' },
    { event: 'deferred', from: ['queued'], to: 'deferred' },
    { event: 'resumed', from: ['deferred'], to: 'queued' },
    { event: 'completed', from: ['running'], to: 'completed' },
    // Admission itself can fail (for example, a leased input loses to cancellation).
    { event: 'failed', from: ['queued', 'running'], to: 'failed' },
    // from '*' = 全部非终态；终态由内核先行拦截
    { event: 'cancelled', from: '*', to: 'cancelled' },
  ],
});

/**
 * 对 envelope 求值一次状态转换；非 transitioned 即 throw（显式暴露 bug）。
 * event 名与终态词汇对齐：outcome 观察分支直接以 outcome.status 作为事件名。
 */
function applyEnvelopeEvent(envelope, event) {
  const result = reduce(envelopeMachine, envelope, { type: event });
  if (result.type !== 'transitioned') {
    const detail = result.type === 'rejected' ? ` (reason=${result.reason})` : '';
    throw new Error(
      `[CallArbiter] envelope ${envelope.id} state machine ${result.type}${detail}: ` +
      `event "${event}" not applicable from status "${envelope.status}"`,
    );
  }
}

export class CallArbiter {
  /**
   * @param {object} agentInstance — must have async onCall(text)
   * @param {object} [options.turnControl] — bound host permitSegment(turnId, segment)
   * and finishTurn(turnId, outcome). Transport failures must reject, not grant.
   */
  constructor(agentInstance, { turnControl, runInTurn = (_envelope, run) => run() } = {}) {
    this._agent = agentInstance;
    this._turnControl = turnControl;
    this._runInTurn = runInTurn;
    this._queue = [];
    this._deferred = [];
    this._active = false;
    this._activeEnvelope = null;
    this._closing = false;
    this._closePromise = null;
    this._execution = null;
    // Interrupt events targeting the active envelope (C3): arbiter-owned
    // queue — interruptActive() never mutates the envelope; _runEnvelope
    // closes it via _drainInterrupts() at the checkpoint positions.
    this._interruptEvents = [];
    // Receiver decisions survive reconnect to this arbiter; the host persists
    // the reports it receives and fences the entire receiver on retirement.
    this._stopDecisions = new Map();
    this._stopSignal = null;
    this._unreportedTurn = null;
    this._status = 'idle'; // idle | queued | running
    // `interrupted` 只看本进程刚下过的打断决定（cause 随载荷给出），不是轮次结局。
    this._listeners = { callStarted: [], callFinished: [], interrupted: [] };
    // callFinished effects are detached from queue admission, but close() still
    // waits for them so shutdown cannot discard persistence/projection work.
    this._completionEffects = new Set();
    // Completion trackers: envelopeId → resolve callback
    this._completionCallbacks = new Map();
    this._terminalEnvelopes = new Map();

    // ── Continuation support ──
    // Session save callback for checkpoint/rollback barriers.
    // Set via `arbiter.sessionSaveFn = async () => { ... }`.
    this.sessionSaveFn = null;

    // Continuation budget limits (per envelope).
    this.continuationBudget = { ...CONTINUATION_BUDGET };
  }

  /**
   * Enqueue a call envelope and kick the processing loop.
   *
   * @param {{ id?: string, source: string, sourceRef?: string, text: string, kind?: 'user' | 'reminder', images?: Array<{base64?:string,mediaType?:string,source?:string}>, capabilityActivations?: string[], metadata?: Record<string, unknown> }} envelope
   *   metadata 为随消息流动的自由元数据（user-turn 契约），只随首段传给
   *   onCall 并最终到达 CallStartContext.metadata（框架只透传不解释）。
   *   kind='reminder' 表示机器通报唤醒的 call，触发消息落为带 source 的
   *   system 消息而非 user 消息。
   * @returns {object} The envelope with assigned id and status
   */
  enqueue(envelope) {
    if (this._closing) throw Object.assign(new Error('Session is closing'), { code: 'session_closing' });
    const hasImages = Array.isArray(envelope.images) && envelope.images.length > 0;
    // 归属轮次（ADR-0066）：仅提醒使用；非字符串剔除，空数组不携带。
    const ownerTurnIds = Array.isArray(envelope.ownerTurnIds)
      ? envelope.ownerTurnIds.filter((turnId) => typeof turnId === 'string')
      : [];

    const entry = {
      id: envelope.id || `arbiter-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      source: envelope.source || 'unknown',
      ...(envelope.inputReceipt ? { inputReceipt: envelope.inputReceipt } : {}),
      ...(typeof envelope.acknowledgeInputReceipt === 'function'
        ? { acknowledgeInputReceipt: envelope.acknowledgeInputReceipt }
        : {}),
      sourceRef: envelope.sourceRef || '',
      text: envelope.text,
      ...(envelope.kind === 'reminder' ? { kind: 'reminder',
        ...(envelope.retainOnInterrupt === true ? { retainOnInterrupt: true } : {}) } : {}),
      // 归属轮次（ADR-0066）：任一轮继续权已撤销时，提醒在准入前被拒绝。
      ...(ownerTurnIds.length > 0 ? { ownerTurnIds } : {}),
      ...(envelope.kind === 'resume' ? { kind: 'resume' } : {}),
      ...(envelope.deferOnDenied === false ? { deferOnDenied: false } : {}),
      ...(envelope.consumeQueuedInputs === false ? { consumeQueuedInputs: false } : {}),
      status: 'queued',
      createdAt: Date.now(),
      result: null,
      error: null,
      ...(Array.isArray(envelope.images) && envelope.images.length > 0 ? { images: envelope.images } : {}),
      ...(Array.isArray(envelope.capabilityActivations) && envelope.capabilityActivations.length > 0
        ? { capabilityActivations: envelope.capabilityActivations }
        : {}),
      ...(envelope.metadata && typeof envelope.metadata === 'object' && Object.keys(envelope.metadata).length > 0
        ? { metadata: envelope.metadata }
        : {}),
    };
    this._queue.push(entry);
    this._status = 'queued';
    console.log(`[CallArbiter] enqueued ${entry.id} (source=${entry.source}, queue=${this._queue.length}${hasImages ? `, images=${envelope.images.length}` : ''}${this._active ? ', waiting-for-active' : ''})`);
    this._kick();
    return entry;
  }

  /**
   * Drain all pending supplements (kept for backward compatibility —
   * the supplement mechanism has been removed; queued-input now flows
   * through the HTTP dequeue path in react-loop).
   * @returns {Array} Always empty
   */
  drainSupplements() {
    return [];
  }

  /**
   * Register a lifecycle event listener.
   *
   * `interrupted` 不是轮次生命周期事件，而是「仲裁器刚下过一次打断」的
   * notice：载荷是 `{ reason, cause }`，与 interruptActive() 收到的参数一致。
   * 订阅者据此得知「本进程已经决定不再继续」，而不是从某一轮的结局反推
   * ——被打断的可能是一轮与该订阅者无关的轮次（ADR-0063 2026-12-06
   * 补充修订）。只增不改：轮次事件与状态机都不受它影响。
   *
   * @param {'callStarted'|'callFinished'|'interrupted'} event
   * @param {function} fn
   */
  on(event, fn) {
    if (this._listeners[event]) {
      this._listeners[event].push(fn);
    }
  }

  /**
   * Wait for a specific envelope to reach a terminal status (completed, failed, or cancelled).
   * Returns a promise that resolves with the finished envelope.
   *
   * @param {string} envelopeId
   * @returns {Promise<object>}
   */
  waitForCompletion(envelopeId) {
    const terminal = this._terminalEnvelopes.get(envelopeId);
    if (terminal) {
      this._terminalEnvelopes.delete(envelopeId);
      return Promise.resolve(terminal);
    }
    let completion = this._completionCallbacks.get(envelopeId);
    if (!completion) {
      completion = Promise.withResolvers();
      this._completionCallbacks.set(envelopeId, completion);
    }
    return completion.promise;
  }

  _resolveCompletion(envelope) {
    const completion = this._completionCallbacks.get(envelope.id);
    this._completionCallbacks.delete(envelope.id);
    completion?.resolve(envelope);
  }

  /** Get current arbiter status */
  getStatus() {
    return {
      status: this._status === 'idle' && this._deferred.length > 0 ? 'queued' : this._status,
      queueLength: this._queue.length + this._deferred.length,
      deferredCount: this._deferred.length,
      activeEnvelopeId: this._activeEnvelope?.id || null,
    };
  }

  defer(envelopeId, reason = 'call admission denied') {
    const index = this._queue.findIndex((item) => item.id === envelopeId);
    if (index < 0) return false;
    const [envelope] = this._queue.splice(index, 1);
    applyEnvelopeEvent(envelope, 'deferred');
    envelope.error = reason;
    this._deferred.push(envelope);
    this._status = this._active || this._queue.length > 0 ? (this._active ? 'running' : 'queued') : 'idle';
    return true;
  }

  _resumeDeferred() {
    if (this._deferred.length === 0) return;
    const resumed = this._deferred.splice(0, this._deferred.length);
    for (const envelope of resumed) applyEnvelopeEvent(envelope, 'resumed');
    this._queue.unshift(...resumed);
  }

  clearQueued(reason = 'cancelled by interrupt', { retainReminders = false, cause } = {}) {
    const removed = [];
    const retain = queue => queue.filter(envelope => {
      if (retainReminders && envelope.retainOnInterrupt) return true;
      removed.push(envelope);
      return false;
    });
    this._queue = retain(this._queue);
    this._deferred = retain(this._deferred);
    for (const envelope of removed) {
      applyEnvelopeEvent(envelope, 'cancelled');
      envelope.error = reason;
      // A cleared envelope never runs, so _drainInterrupts never touches it:
      // record the cause here too, so an observer can tell a rotation sweep
      // from a sweep of its own (ADR-0063 2026-12-06 修订).
      if (cause) envelope.interruptedBy = cause;
      this._resolveCompletion(envelope);
    }
    this._status = this._active ? 'running' : this._queue.length ? 'queued' : 'idle';
    return removed.length;
  }

  /**
   * Interrupt the active logical envelope in addition to clearing AgentDev's
   * current step. This closes the gap where agent.interrupt() ends one onCall
   * segment but the arbiter immediately launches its continuation.
   *
   * C3: the interrupt is recorded as an arbiter-level event — the envelope
   * itself is not mutated here (single-writer: all envelope mutations live in
   * the _runEnvelope loop, which drains the queue via _drainInterrupts() at
   * its checkpoint positions). clearQueued() keeps its synchronous sweep
   * semantics, and stamps the same `cause` on every envelope it clears so an
   * observer sees the reason on both the running and the queued turns.
   * Returns { active, cleared } synchronously as before.
   *
   * ADR-0066: this is the single place that revokes the turn's continuation
   * authority, so every interrupt path triggers the hand-over through the
   * framework primitive (idempotent per turn). A hosted turn matches by
   * envelope id; unmanaged calls match the currently active call per A2.
   */
  interruptActive(reason = 'cancelled by interrupt', { clearQueue = true, retainReminders = false, cause } = {}) {
    const envelope = this._activeEnvelope;
    if (envelope) {
      this._interruptEvents.push({ target: envelope, reason, cause });
      this._agent.revokeExecutionTurn?.(envelope.id, cause ?? null);
    }
    const cleared = clearQueue ? this.clearQueued(reason, { retainReminders, cause }) : 0;
    // 打断决定本身也是事实：订阅者无需等到某一轮收场，也不必假设被打断的
    // 那一轮与自己有关（ADR-0063 2026-12-06 补充修订）。
    this._emit('interrupted', { reason, cause: cause ?? null });
    return { active: Boolean(envelope), cleared };
  }

  /** Handle a committed manual stop for this bound runtime, never a queue sweep. */
  stopTurn({ operationId, turnId }) {
    if (!this._turnControl || typeof operationId !== 'string' || !operationId || typeof turnId !== 'string' || !turnId) {
      throw new Error('A targeted stop requires a bound arbiter, operation ID, and turn ID');
    }
    const previous = this._stopDecisions.get(operationId);
    if (previous) return previous.turnId === turnId ? previous.decision : 'conflict';
    const target = this._activeEnvelope;
    if (target?.id !== turnId || (target.status !== 'queued' && target.status !== 'running')) return 'not-active';
    const signal = this._stopSignal;
    if (!signal) return 'not-active';
    const decision = signal.signal.aborted ? 'joined' : 'accepted';
    this._stopDecisions.set(operationId, { turnId, decision });
    if (decision === 'accepted') {
      // ADR-0066: revoke first and keep the record; callActive decides whether
      // input requests must be cancelled. The abort signal itself is raised by
      // the framework primitive, so no direct agent.interrupt() call remains.
      const revocation = this._agent.revokeExecutionTurn?.(target.id, 'user') ?? null;
      this.interruptActive('cancelled by interrupt', { clearQueue: false, cause: 'user' });
      signal.abort(new Error('cancelled by interrupt'));
      if (revocation?.callActive) {
        DebugHub.getInstance().cancelInputRequests(this._agent.agentId, 'The bound turn was stopped');
      }
    }
    return decision;
  }

  /** Reconcile a lost terminal write before granting another segment. */
  async flushTurnOutcome() {
    const pending = this._unreportedTurn;
    if (!pending) return;
    const result = await this._turnControl.finishTurn(pending.turnId, pending.outcome);
    if (!['finished', 'already-finished', 'unknown-turn'].includes(result)) {
      throw new Error(`Host refused turn outcome: ${result}`);
    }
    if (this._unreportedTurn === pending) this._unreportedTurn = null;
  }

  /** Close admission synchronously; settle the logical turn and its listeners. */
  close(reason = 'session closed') {
    if (this._closePromise) return this._closePromise;
    this._closing = true;
    this.interruptActive(reason);
    // Framework owns call cancellation; the arbiter owns continuation/queue admission.
    const quiesced = this._agent.quiesce();
    this._closePromise = (async () => {
      await quiesced;
      await this._execution;
      while (this._completionEffects.size > 0) {
        await Promise.all([...this._completionEffects]);
      }
    })();
    return this._closePromise;
  }

  // -- Internal --

  /**
   * Drain all queued inputs from ViewerWorker and enqueue them as new envelopes.
   * Called after each envelope completes, as a safety net for messages that
   * arrived during the call but weren't consumed by react-loop's step-boundary
   * or post-completion queue checks (e.g., maxTurns reached, call errored).
   */
  async _drainViewerQueuedInputs() {
    if (this._closing || this._turnControl || !this._agent?.agentId) return;
    const viewerPort = process.env.AGENTDEV_VIEWER_PORT || '2026';
    const viewerUrl = `http://127.0.0.1:${viewerPort}`;
    let count = 0;

    while (true) {
      try {
        const res = await viewerFetch(
          viewerUrl,
          `/api/agents/${encodeURIComponent(this._agent.agentId)}/dequeue-input`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' } },
        );
        if (!res.ok) break;
        const data = await res.json();
        if (!data.input || this._closing) break;

        this.enqueue({
          // source 透传原始来源（reminder 落地为 system 消息时它就是
          // Message.source）；无 source 的项沿用邮箱兜底标识
          source: typeof data.input.source === 'string' && data.input.source ? data.input.source : 'queued-input',
          // 输入身份（ADR-0031 步骤一）：安全网转正的排队项保留 sourceRef，
          // 其执行随新 envelope 的 turn 事件可被关联回原提交
          ...(typeof data.input.sourceRef === 'string' && data.input.sourceRef
            ? { sourceRef: data.input.sourceRef }
            : {}),
          text: data.input.text,
          ...(data.input.kind === 'reminder' ? { kind: 'reminder',
            ...(data.input.retainOnInterrupt ? { retainOnInterrupt: true } : {}),
            ...(Array.isArray(data.input.ownerTurnIds) ? { ownerTurnIds: data.input.ownerTurnIds } : {}) } : {}),
          ...(Array.isArray(data.input.images) && data.input.images.length > 0
            ? { images: data.input.images }
            : {}),
          ...(Array.isArray(data.input.capabilityActivations) && data.input.capabilityActivations.length > 0
            ? { capabilityActivations: data.input.capabilityActivations }
            : {}),
          ...(data.input.metadata && typeof data.input.metadata === 'object' && Object.keys(data.input.metadata).length > 0
            ? { metadata: data.input.metadata }
            : {}),
        });
        count++;
      } catch {
        break;
      }
    }

    if (count > 0) {
      console.log(`[CallArbiter] drained ${count} leftover queued input(s) after envelope completion`);
    }
  }

  _emit(event, envelope) {
    return Promise.all((this._listeners[event] || []).map(async (fn) => {
      try { await fn(envelope); } catch (err) {
        console.error(`[CallArbiter] ${event} listener error:`, err);
      }
    }));
  }

  _kick() {
    if (this._closing || this._active || this._queue.length === 0) return;
    // Dequeue and run
    this._active = true;
    this._activeEnvelope = this._queue.shift();
    this._status = 'running';

    const envelope = this._activeEnvelope;

    // Track continuation counters for this envelope
    envelope._segmentCount = 0;
    envelope._checkpointCount = 0;
    envelope._rollbackCount = 0;

    console.log(`[CallArbiter] preparing ${envelope.id} (source=${envelope.source})`);
    let started = Promise.resolve();
    let executionStartedAt;
    let permitRequested = false;
    const stopSignal = this._turnControl ? new AbortController() : null;
    this._stopSignal = stopSignal;
    const beforeInputConfirmation = this._turnControl ? async () => {
      await this.flushTurnOutcome();
      stopSignal.signal.throwIfAborted();
      permitRequested = true;
      const decision = await this._turnControl.permitSegment(envelope.id, envelope._segmentCount);
      if (decision === 'stopping') {
        this.interruptActive('cancelled by interrupt', { clearQueue: false, cause: 'user' });
        throw new Error('Turn no longer permits continuation');
      }
      if (decision !== 'permitted' && decision !== 'already-permitted') {
        throw new Error(`Host denied turn segment: ${decision}`);
      }
      // ADR-0066: the permit was requested, so the outcome is reported truthfully
      // through flushTurnOutcome; the catch path below drains it as a cancellation.
      if (this._rejectOrphanedReminder(envelope)) {
        throw new Error('Reminder owner turn was revoked');
      }
    } : undefined;
    const onAdmitted = async () => {
      stopSignal?.signal.throwIfAborted();
      if (envelope.status === 'running') return;
      applyEnvelopeEvent(envelope, 'started');
      executionStartedAt = Date.now();
      this._agent.beginExecutionTurn?.(envelope.id);
      if (envelope.kind !== 'reminder') this._resumeDeferred();
      started = this._emit('callStarted', envelope);
      await started;
    };

    // Run asynchronously so enqueue() returns immediately
    const admission = { onAdmitted, beforeInputConfirmation, startSignal: stopSignal?.signal };
    this._execution = this._runInTurn(envelope, async () => this._runEnvelope(envelope, admission))
      .catch((err) => {
        if (this._turnControl && this._drainInterrupts(envelope)) {
          if (executionStartedAt === undefined) envelope.sourceRef = '';
          return;
        }
        if (err?.code === 'call_admission_denied' && envelope.status === 'queued' && envelope.deferOnDenied !== false) {
          envelope._segmentCount = Math.max(0, envelope._segmentCount - 1);
          applyEnvelopeEvent(envelope, 'deferred');
          envelope.error = err.reason || err.message;
          this._deferred.push(envelope);
          console.log(`[CallArbiter] deferred ${envelope.id} by PreCallStart admission`);
          return;
        }
        // A leased input rejected before admission has no execution evidence.
        // The thread's terminal event also treats sourceRef as a consumption reference.
        if (envelope.inputReceipt && executionStartedAt === undefined) envelope.sourceRef = '';
        applyEnvelopeEvent(envelope, 'failed');
        envelope.error = err instanceof Error ? err.message : String(err);
        console.error(`[CallArbiter] envelope ${envelope.id} failed:`, err);
      })
      .finally(async () => {
        this._stopSignal = null;
        if (envelope.status === 'deferred') {
          // 被拒 reminder 继续留在 deferred；若人工输入已经排队，
          // 让它先走。人工输入获准时 onAdmitted 才恢复 deferred。
          this._status = this._queue.length > 0 ? 'queued' : 'idle';
          this._active = false;
          this._activeEnvelope = null;
          this._drainViewerQueuedInputs().catch(() => {}).finally(() => this._kick());
          return;
        }
        if (envelope.status === 'running') {
          // _runEnvelope completed without setting status (normal completion)
          applyEnvelopeEvent(envelope, 'completed');
        }
        console.log(`[CallArbiter] finished ${envelope.id} (status=${envelope.status}, segments=${envelope._segmentCount || 0}, remaining=${this._queue.length})`);
        await started;
        // The enclosing turn settles here, not when an individual framework segment returns.
        // ADR-0066: every envelope settles its turn, including one that never started
        // executing (pre-segment stop / rejected reminder).
        // Without prior evidence (never executed, never permitted) this yields
        // { steps: 0, startedAt: envelope.createdAt, response: '' }.
        const prior = envelope.outcome;
        const status = envelope.status === 'cancelled' || envelope.status === 'failed'
          ? envelope.status
          : prior?.status === 'continued' && prior.reason === 'suspended' ? 'continued' : 'completed';
        const outcome = {
          ...prior,
          status,
          reason: status === prior?.status ? prior.reason
            : status === 'cancelled' ? 'interrupted' : status === 'failed' ? 'error' : 'completed',
          steps: prior?.steps ?? 0,
          startedAt: executionStartedAt ?? envelope.createdAt,
          finishedAt: Date.now(),
          response: envelope.result ?? '',
          ...(envelope.interruptedBy ? { interruptedBy: envelope.interruptedBy } : {}),
        };
        if (permitRequested) {
          this._unreportedTurn = { turnId: envelope.id, outcome };
          try { await this.flushTurnOutcome(); } catch (error) {
            // Keep the exact same evidence for reconnect or the next admission.
            console.warn(`[CallArbiter] turn outcome awaiting host confirmation (${envelope.id}):`, error);
          }
        }
        // Settle before callFinished listeners: they persist and project the turn,
        // and owned background work must observe the settled authority first.
        await this._agent.finishExecutionTurn?.(envelope.id, outcome);
        // Completion listeners perform persistence and projection side effects.
        // Their promises must not hold the execution gate: a slow external
        // effect must not keep the runtime non-idle and block mailbox wakeups.
        // close() still awaits the tracked effects before shutdown completes.
        const completionEffect = this._emit('callFinished', envelope)
          .then(() => undefined, () => undefined);
        this._completionEffects.add(completionEffect);
        completionEffect.then(() => this._completionEffects.delete(completionEffect));
        this._active = false;
        this._status = this._queue.length > 0 ? 'queued' : 'idle';
        // Resolve any waitForCompletion() promises for this envelope
        this._resolveCompletion(envelope);
        this._activeEnvelope = null;
        // Drain any queued inputs that weren't consumed during the call
        // (e.g., a call errored before the step-boundary queue check could run).
        // React-loop handles the common case (natural completion); this is a
        // safety net for edge cases.
        this._drainViewerQueuedInputs()
          .catch(() => {})
          .finally(() => this._kick());
      });
  }

  /**
   * Reject a reminder whose owner turn was already revoked (ADR-0066 decision 4).
   * Pushes an interrupt event for the envelope so the caller's usual drain path
   * closes it as a cancellation. Returns true when the reminder must not run.
   */
  _rejectOrphanedReminder(envelope) {
    if (envelope.kind !== 'reminder' || !Array.isArray(envelope.ownerTurnIds)) return false;
    const revoked = envelope.ownerTurnIds.some((turnId) =>
      typeof turnId === 'string' && this._agent.isExecutionTurnRevoked?.(turnId));
    if (!revoked) return false;
    console.log(`[CallArbiter] rejected reminder ${envelope.id}: owner turn revoked`);
    this._interruptEvents.push({
      target: envelope,
      reason: 'reminder owner turn revoked',
      cause: 'owner_revoked',
    });
    return true;
  }

  /**
   * Execute a logical envelope, which may consist of multiple sequential
   * onCall segments connected by checkpoint/rollback continuation requests.
   *
   * Each segment is a complete, non-recursive onCall().  Between segments,
   * the arbiter applies a barrier (checkpoint commit or rollback restore)
   * and then starts the next segment with an internal continuation input.
   *
   * The envelope is only "done" when a segment completes without registering
   * a continuation request, or when the continuation budget is exhausted.
   */
  async _runEnvelope(envelope, admission) {
    const { onAdmitted, beforeInputConfirmation, startSignal } = admission;
    let input = envelope.text;

    // No host turn control: there is no admission callback, so reject here and
    // let the loop head drain it into a cancellation.
    if (!this._turnControl) this._rejectOrphanedReminder(envelope);

    while (true) {
      if (this._drainInterrupts(envelope)) return;

      // ── Budget enforcement ──
      envelope._segmentCount += 1;
      if (envelope._segmentCount > this.continuationBudget.maxSegments) {
        throw new Error(`Continuation budget exhausted: maxSegments=${this.continuationBudget.maxSegments} reached for envelope ${envelope.id}`);
      }

      // ── Execute one onCall segment ──
      // capabilityActivations / metadata 只随首段携带：后续段复用已消费的上下文。
      // 原始输入身份（kind/source/sourceRef）也只属于首段；失败重试段显式使用
      // kind='resume'，让框架不追加新消息，直接凭现有上下文续跑。
      // sourceRef 随 CallTurnOptions 进框架，供 turn 事件关联原始提交。
      const activations = envelope._segmentCount === 1 ? envelope.capabilityActivations : undefined;
      const turnMetadata = envelope._segmentCount === 1 ? envelope.metadata : undefined;
      const isResume = envelope._resume === true || (envelope._segmentCount === 1 && envelope.kind === 'resume');
      const turnOptions = {
        ...(envelope.consumeQueuedInputs === false ? { consumeQueuedInputs: false } : {}),
        ...(envelope._segmentCount === 1 && envelope.kind === 'reminder' ? { kind: 'reminder' } : {}),
        ...(envelope._segmentCount === 1 && envelope.source ? { source: envelope.source } : {}),
        ...(envelope._segmentCount === 1 && envelope.sourceRef ? { sourceRef: envelope.sourceRef } : {}),
        ...(envelope._segmentCount === 1 && envelope.inputReceipt ? { inputReceipt: envelope.inputReceipt } : {}),
        ...(envelope._segmentCount === 1 && envelope.acknowledgeInputReceipt
          ? { acknowledgeInputReceipt: envelope.acknowledgeInputReceipt }
          : {}),
        ...(isResume ? { kind: 'resume' } : {}),
      };
      envelope._resume = false;
      const options = Object.keys(turnOptions).length > 0 ? turnOptions : undefined;
      let result;
      if (typeof this._agent.onCallDetailed === 'function') {
        result = await this._agent.onCallDetailed(input, envelope.images, activations, turnMetadata, options, admission);
      } else {
        if (beforeInputConfirmation) await beforeInputConfirmation();
        await onAdmitted();
        startSignal?.throwIfAborted();
        result = await this._agent.onCall(input, envelope.images, activations, turnMetadata, options);
      }
      if (envelope.status === 'queued') await onAdmitted();
      // 交付文本：onCallDetailed 返回的是 CallOutcome 对象，最终文本在
      // outcome.response；只有旧 onCall 路径直接返回字符串。两条路径统一
      // 落到 envelope.result，供 IM 网关 / 结果镜像 / 线程轮次事件消费。
      const deliveredText = typeof result === 'string'
        ? result
        : (result && typeof result.response === 'string' ? result.response : '');
      envelope.result = deliveredText;

      // ── Observe the structured call outcome ──
      // onCall() does not throw for in-call terminal states (model request
      // failure, user interrupt, step limit reached). The structured
      // CallOutcome from the framework is the authoritative terminal fact;
      // record it on the envelope instead of assuming completion whenever
      // onCall() returns without throwing.
      const outcome = typeof this._agent.getLastCallOutcome === 'function'
        ? this._agent.getLastCallOutcome()
        : null;
      if (outcome) {
        // 跨段合并（ADR-0031 步骤一）：每段 onCall 的 outcome 会覆盖本对象。
        // consumedSourceRefs 跨段累积（去重）——已消费身份是历史事实，不随段
        // 更替丢失。pendingWakeups 以当前段事实为准：框架只在仍有待唤醒工作
        // 时携带该字段，新段不带 = 当前无 pending，终态不得继承先前段的
        // 过时快照（一度 suspended 不等于永远 pending）。
        const priorConsumed = Array.isArray(envelope.outcome?.consumedSourceRefs)
          ? envelope.outcome.consumedSourceRefs
          : [];
        const mergedConsumed = [...priorConsumed];
        if (Array.isArray(outcome.consumedSourceRefs)) {
          for (const ref of outcome.consumedSourceRefs) {
            if (!mergedConsumed.includes(ref)) mergedConsumed.push(ref);
          }
        }
        envelope.outcome = {
          status: outcome.status,
          reason: outcome.reason,
          steps: outcome.steps,
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(outcome.interruptedBy ? { interruptedBy: outcome.interruptedBy } : {}),
          ...(outcome.model ? { model: outcome.model } : {}),
          // 输入身份透传（ADR-0031 步骤一）：sourceRef 关联回触发提交，
          // consumedSourceRefs 是本回合 busy 排队消费的输入身份列表
          ...(outcome.sourceRef ? { sourceRef: outcome.sourceRef } : {}),
          ...(mergedConsumed.length > 0 ? { consumedSourceRefs: mergedConsumed } : {}),
          ...(Array.isArray(outcome.pendingWakeups) && outcome.pendingWakeups.length > 0
            ? { pendingWakeups: outcome.pendingWakeups }
            : {}),
        };
      }

      // AgentDev's abort and onCall completion are intentionally asynchronous.
      // Re-check the logical envelope before observing/starting continuation.
      if (this._drainInterrupts(envelope)) return;

      if (outcome && (outcome.status === 'failed' || outcome.status === 'cancelled')) {
        // Terminal segment state that did not throw: discard any continuation
        // registered just before termination so it cannot leak into a later
        // envelope (mirrors the guard in _drainInterrupts).
        if (typeof this._agent.consumeContinuationRequest === 'function') {
          try { this._agent.consumeContinuationRequest(); } catch {}
        }
        // Network failures may be retried by the session API retry policy.
        // Step limits and output-budget errors are never recovered here.
        if (outcome.status === 'failed') {
          const shouldResume = this._requestForcedContinuationInput(outcome);
          if (shouldResume) {
            console.log(`[CallArbiter] force continuation after ${outcome.reason} (envelope=${envelope.id})`);
            // Retry the existing transcript without adding a synthetic user prompt.
            input = '';
            envelope._resume = true;
            continue;
          }
        }
        applyEnvelopeEvent(envelope, outcome.status);
        envelope.error = outcome.error?.message || envelope.error || `call terminated: ${outcome.reason}`;
        return;
      }

      // ── Check for continuation request ──
      const continuation = typeof this._agent.consumeContinuationRequest === 'function'
        ? this._agent.consumeContinuationRequest()
        : null;

      if (!continuation) {
        // Normal completion — no continuation requested
        applyEnvelopeEvent(envelope, 'completed');
        return;
      }

      console.log(`[CallArbiter] continuation request: kind=${continuation.kind}, checkpointId=${continuation.checkpointId} (envelope=${envelope.id})`);

      // ── Apply continuation barrier ──
      if (continuation.kind === 'checkpoint') {
        envelope._checkpointCount += 1;
        if (envelope._checkpointCount > this.continuationBudget.maxCheckpoints) {
          throw new Error(`Continuation budget exhausted: maxCheckpoints=${this.continuationBudget.maxCheckpoints} reached for envelope ${envelope.id}`);
        }

        await this._checkpointBarrier(continuation, envelope);
        if (this._drainInterrupts(envelope)) return;
        this._injectContinuationSystemMessage('checkpoint', continuation);
        input = this._buildCheckpointContinuationInput(continuation);

      } else if (continuation.kind === 'rollback') {
        envelope._rollbackCount += 1;
        if (envelope._rollbackCount > this.continuationBudget.maxRollbacks) {
          throw new Error(`Continuation budget exhausted: maxRollbacks=${this.continuationBudget.maxRollbacks} reached for envelope ${envelope.id}`);
        }

        await this._rollbackBarrier(continuation, envelope);
        if (this._drainInterrupts(envelope)) return;
        this._injectContinuationSystemMessage('rollback', continuation);
        input = this._buildRollbackContinuationInput(continuation);
      }
    }
  }

  /**
   * Ask the session force-continuation Feature whether this failed Call is
   * host-recoverable, and if so return the continuation input. Each recovery
   * is gated by the network policy and shared retry budget.
   * Step limits and non-network errors remain terminal.
   */
  _requestForcedContinuationInput(outcome) {
    const forceContinuation = this._agent?.features?.get?.('force-continuation');
    if (!forceContinuation) return null;
    if (outcome.reason === 'error' && outcome.error?.retryable === true
      && typeof forceContinuation.requestApiErrorContinuation === 'function') {
      return forceContinuation.requestApiErrorContinuation(outcome);
    }
    return null;
  }

  /**
   * Drain the arbiter-level interrupt queue for one envelope (C3).
   *
   * Only events targeting `envelope` are honored; unmatched entries are
   * late interrupts whose target envelope already closed (or was replaced)
   * — silently dropped, not thrown at the state machine. Multiple events
   * for the same envelope resolve to the LAST reason (equivalent to the
   * old flag semantics where each interruptActive() call overwrote
   * envelope.error). The whole queue is emptied on every drain: a target
   * that didn't match can never become active again.
   */
  _drainInterrupts(envelope) {
    if (this._interruptEvents.length === 0) return false;
    let reason;
    let cause;
    let matched = false;
    for (const event of this._interruptEvents) {
      if (event.target === envelope) {
        matched = true;
        reason = event.reason;
        cause = event.cause;
      }
    }
    this._interruptEvents.length = 0;
    if (!matched) return false;
    // A continuation may have been registered just before abort completed.
    // Consume and discard it so it cannot leak into a later envelope.
    if (typeof this._agent.consumeContinuationRequest === 'function') {
      try { this._agent.consumeContinuationRequest(); } catch {}
    }
    applyEnvelopeEvent(envelope, 'cancelled');
    envelope.error = reason || envelope.error || 'cancelled by interrupt';
    if (cause) envelope.interruptedBy = cause;
    return true;
  }

  /**
   * Checkpoint barrier: capture named runtime snapshot and persist session.
   */
  async _checkpointBarrier(continuation, envelope) {
    const checkpointId = continuation.checkpointId;

    if (typeof this._agent.createNamedCheckpoint === 'function') {
      // Single-checkpoint model: clear existing checkpoints before creating a new one
      if (typeof this._agent.clearNamedCheckpoints === 'function') {
        this._agent.clearNamedCheckpoints();
      }
      await this._agent.createNamedCheckpoint(checkpointId);
      console.log(`[CallArbiter] checkpoint committed: ${checkpointId} (envelope=${envelope.id})`);
    }

    // Save session and wait for completion
    if (this.sessionSaveFn) {
      await this.sessionSaveFn();
    }
  }

  /**
   * Rollback barrier: restore named checkpoint and persist session.
   */
  async _rollbackBarrier(continuation, envelope) {
    const checkpointId = continuation.checkpointId;

    if (typeof this._agent.rollbackToNamedCheckpoint === 'function') {
      await this._agent.rollbackToNamedCheckpoint(checkpointId);
      console.log(`[CallArbiter] rollback completed: ${checkpointId} (envelope=${envelope.id})`);
    }

    // Save session and wait for completion
    if (this.sessionSaveFn) {
      await this.sessionSaveFn();
    }
  }

  /**
   * Inject a system message before the continuation user input.
   *
   * The system message carries the detailed continuation context (checkpoint
   * info or rollback summary + side-effects warning), while the user message
   * that onCall will add afterwards is kept short and auto-generated in tone.
   */
  _injectContinuationSystemMessage(kind, continuation) {
    const ctx = typeof this._agent.getContext === 'function'
      ? this._agent.getContext()
      : null;
    if (!ctx || typeof ctx.add !== 'function') return;

    if (kind === 'checkpoint') {
      const note = continuation.metadata?.note ? `\n备注: ${continuation.metadata.note}` : '';
      ctx.add({
        role: 'system',
        content: `检查点 "${continuation.checkpointId}" 已建立并提交。当前对话上下文已保存。${note}\n\n后续视需要可调用 rollback_to_checkpoint 回退到此处。`,
      });
    } else if (kind === 'rollback') {
      ctx.add({
        role: 'system',
        content: [
          `会话已回退到检查点 "${continuation.checkpointId}"。`,
          '',
          '以下是被回退会话的摘要：',
          continuation.summary,
          '',
          '注意：回退仅恢复对话上下文和部分工具状态。外部执行（文件写入、命令执行、API 调用等）不会被撤销——请验证所修改的外部资源的真实状态。',
        ].join('\n'),
      });
    }
  }

  /**
   * Build the continuation user input for a checkpoint segment.
   * Kept short — the detailed context is in the preceding system message.
   */
  _buildCheckpointContinuationInput(_continuation) {
    return '[本条消息由系统自动发送] 检查点已生效。请从此处继续执行当前任务——可以自由探索，如果方向不对可随时回退。';
  }

  /**
   * Build the continuation user input for a rollback segment.
   * Kept short — the detailed context (summary, warnings) is in the
   * preceding system message.
   */
  _buildRollbackContinuationInput(_continuation) {
    return '[本条消息由系统自动发送] 刚才会话发生了回退，以上为相关信息。请从恢复的检查点继续原始任务。';
  }
}
