/**
 * Passive Mailbox Loop — extracted from run-prebuilt-agent.js (passive branch).
 *
 * Agents without UserInputFeature run in "passive event mode": no input loop,
 * therefore no input lease is ever opened. External user-turns (thread
 * commands, CLI sends, chat composer) can only land in ViewerWorker's
 * per-session mailbox (queuedInputs). The framework consumes that mailbox
 * only while/after a call is in flight (react-loop step boundaries +
 * CallArbiter's post-envelope drain). When the runtime is idle, nothing
 * consumes it — the session hangs with the message staged forever.
 *
 * This loop wires the mailbox as one more external event source into the
 * CallArbiter, same as the dispatch / IM bridges:
 *  - only dequeues when the arbiter is idle (busy-time messages belong to
 *    react-loop's in-call injection and the arbiter's safety-net drain);
 *  - consumes serially: waits for each envelope to finish before polling again;
 *  - transparently forwards the original source / sourceRef so thread
 *    commands keep their identity for delivery tracking.
 *
 * Latency: the poll interval is the fallback discovery cadence, not the
 * expected one. ViewerWorker notifies the runtime (queued-input-available
 * frame via debug-hub) right after an input is durably enqueued; the host
 * wires that signal to `poke()`, which wakes the loop immediately. The
 * signal carries no data — consumption always goes through the full
 * claim/dequeue protocol; a lost signal only costs one poll interval.
 *
 * The factory receives a mutable context object (same pattern as
 * createIMBridge); all hooks are injectable for unit testing.
 */

import { randomUUID } from 'node:crypto';

export const PASSIVE_MAILBOX_POLL_INTERVAL_MS = 1000;

/**
 * @param {object} ctx - runtime context
 * @param {object|null} ctx.agent - agent instance; must expose agentId
 *   (viewerAgentId, available after withViewer)
 * @param {object|null} ctx.callArbiter - CallArbiter; must expose
 *   getStatus() / enqueue() / waitForCompletion()
 * @param {() => boolean} ctx.isDisposed - returns true once the session is removed
 * @param {number} [ctx.pollIntervalMs]
 * @param {string} [ctx.viewerOrigin] - full origin override (test injection)
 * @param {number|string} [ctx.viewerPort] - loopback port fallback (host injects
 *   the resolved ViewerWorker port; not an address decision)
 * @param {typeof fetch} [ctx.fetchImpl]
 */
export function createPassiveMailboxLoop(ctx) {
  const pollIntervalMs = Number.isFinite(ctx.pollIntervalMs) && ctx.pollIntervalMs > 0
    ? ctx.pollIntervalMs
    : PASSIVE_MAILBOX_POLL_INTERVAL_MS;
  // runtime → 平台 HTTP 面寻址（ADR-0037 决策 3）：AGENTDEV_VIEWER_ORIGIN
  // 是宿主/部署注入的完整 origin（容器/远程时 runtime 与平台不在同一网络
  // 命名空间）；未注入时回退本机回环 + 端口。托管本地 runtime 由宿主剥
  // 离该 env（childProcessEnv），固定走回环——不消费平台面向外部 runtime
  // 的 origin 配置。
  const viewerUrl = ctx.viewerOrigin
    ?? process.env.AGENTDEV_VIEWER_ORIGIN
    ?? `http://127.0.0.1:${ctx.viewerPort ?? (process.env.AGENTDEV_VIEWER_PORT || '2026')}`;
  // 内部 token 存在时随请求携带 Bearer：回环模式服务端不校验（行为不变），
  // 非回环监听启用后直接生效——与框架 react-loop dequeue 同一口径。
  const internalToken = process.env.PROTOCLAW_INTERNAL_TOKEN;
  const fetchImpl = typeof ctx.fetchImpl === 'function' ? ctx.fetchImpl : fetch;

  // ── 可中断轮询间隔（poke 加速信号）──────────────────────────────
  // viewer 在输入入队落盘后经 queued-input-available 帧提醒 runtime 立即
  // 消费（debug-hub 分发 → poke()）。信号只是把「下一次轮询」提前，不参与
  // 任何正确性：丢失时最多回到纯轮询节奏。单一循环结构保证同一时刻只有
  // 一轮消费在跑，poke 不会造成并发 claim。
  //
  // 信号保持到被消费：唤醒后本轮可能因 arbiter 仍在收尾（上一轮 call 的
  // 结束窗口）而无法领取。若此时就把信号作废，指令要等满一个轮询周期
  // （1s）才被看见——交互场景下正是可见的延迟。因此信号在「未消费」期间
  // 保持有效，循环改用短间隔重试，直到领取成功或队列为空；超过
  // SIGNAL_HOLD_MS 仍无法消费则放弃加速、回退常规轮询，避免长时间忙转。
  const SIGNAL_RETRY_MS = 50;
  const SIGNAL_HOLD_MS = 3000;
  let _wake = null; // () => void：当前处于间隔等待时的提前唤醒句柄
  let _signalPending = false; // 有已到达但尚未消费完的信号
  let _signalDeadline = 0;

  function _waitPollInterval(ms) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        _wake = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      _wake = finish;
    });
  }
  function poke() {
    _signalPending = true;
    _signalDeadline = Date.now() + SIGNAL_HOLD_MS;
    if (_wake) _wake();
  }
  function _signalHeld() {
    return _signalPending && Date.now() < _signalDeadline;
  }
  function _clearSignal() {
    _signalPending = false;
    _signalDeadline = 0;
  }

  async function dequeueInput(agentId, turnId) {
    // Thread commands use a durable claim that remains in Viewer until the
    // Agent snapshot is saved and CallArbiter acknowledges the exact lease.
    const identity = ctx.agent?.getRuntimeInputIdentity?.();
    if (ctx.hostOwned || (identity?.threadId && Number.isInteger(identity.headGeneration))) {
      const claim = await fetchImpl(
        `${viewerUrl}/api/agents/${encodeURIComponent(agentId)}/command-input/claim`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(internalToken ? { Authorization: `Bearer ${internalToken}` } : {}),
          },
          ...(identity.runtimeInstanceId ? { body: JSON.stringify({ runtimeInstanceId: identity.runtimeInstanceId, turnId, idle: true }) } : {}),
        },
      );
      if (claim.status === 200 && claim.ok) {
        const data = await claim.json();
        if (data?.input?.inputLease) return data.input;
        throw new Error('Viewer returned a command claim without a durable input lease');
      }
      if (ctx.hostOwned && claim.status === 204) return null;
      if (!claim.ok && (ctx.hostOwned || claim.status !== 404)) {
        throw new Error(`Command input claim failed: ${claim.status}`);
      }
    }

    const res = await fetchImpl(
      `${viewerUrl}/api/agents/${encodeURIComponent(agentId)}/dequeue-input`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(internalToken ? { Authorization: `Bearer ${internalToken}` } : {}),
        },
      },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data?.input || null;
  }

  async function acknowledgeInput(agentId, receipt) {
    const res = await fetchImpl(
      `${viewerUrl}/api/agents/${encodeURIComponent(agentId)}/command-input/ack`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(internalToken ? { Authorization: `Bearer ${internalToken}` } : {}),
        },
        body: JSON.stringify({ receipt }),
      },
    );
    if (!res.ok) throw new Error(`Command input acknowledgement failed: ${res.status}`);
  }

  async function run() {
    while (!ctx.isDisposed()) {
      // 信号保持期间用短间隔重试：让「arbiter 忙 → 空闲」的转变被及时捕捉，
      // 而不必等满整个轮询周期。超窗后回退常规间隔。
      await _waitPollInterval(_signalHeld() ? SIGNAL_RETRY_MS : pollIntervalMs);
      if (ctx.isDisposed()) break;

      const agentId = ctx.agent?.agentId;
      if (!agentId || !ctx.callArbiter) continue;

      // Idle-only consumption: while a call is in flight the mailbox belongs
      // to react-loop's step-boundary drain and the arbiter's safety net.
      // 信号保持有效：本轮领不到不代表队列里没有，等它空闲后重试。
      if (ctx.callArbiter.getStatus().status !== 'idle') continue;

      const turnId = randomUUID();
      let input = null;
      try {
        await ctx.callArbiter.flushTurnOutcome?.();
        input = await dequeueInput(agentId, turnId);
      } catch {
        continue;
      }
      // 队列已空（领取无果）：信号目的已达成，不再加速轮询。
      if (!input || typeof input.text !== 'string' || (input.text.length === 0 && input.kind !== 'resume')) {
        _clearSignal();
        continue;
      }

      const receipt = input.inputLease;
      // 归属轮次（ADR-0066）：仅提醒使用；非字符串剔除，空数组不携带。
      const ownerTurnIds = input.kind === 'reminder' && Array.isArray(input.ownerTurnIds)
        ? input.ownerTurnIds.filter((turnId) => typeof turnId === 'string')
        : [];

      const entry = ctx.callArbiter.enqueue({
        ...(receipt?.hostTurn ? { id: receipt.hostTurn.turnId } : {}),
        ...(input.kind === 'resume' ? { kind: 'resume' } : {}),
        source: typeof input.source === 'string' && input.source ? input.source : 'queued-input',
        ...(typeof input.sourceRef === 'string' && input.sourceRef ? { sourceRef: input.sourceRef } : {}),
        ...(receipt ? { inputReceipt: receipt, acknowledgeInputReceipt: (identity) => acknowledgeInput(agentId, identity) } : {}),
        text: input.text,
        ...(input.kind === 'reminder' ? { kind: 'reminder',
          ...(input.retainOnInterrupt === true ? { retainOnInterrupt: true } : {}),
          // 归属轮次（ADR-0066）：任一轮继续权已撤销时，提醒在准入前被拒绝。
          ...(ownerTurnIds.length > 0 ? { ownerTurnIds } : {}) } : {}),
        ...(Array.isArray(input.images) && input.images.length > 0 ? { images: input.images } : {}),
        ...(Array.isArray(input.capabilityActivations) && input.capabilityActivations.length > 0
          ? { capabilityActivations: input.capabilityActivations.filter((a) => typeof a === 'string') }
          : {}),
        ...(input.metadata && typeof input.metadata === 'object' && Object.keys(input.metadata).length > 0
          ? { metadata: input.metadata }
          : {}),
      });
      // Serial consumption: don't poll again until this envelope settles.
      await ctx.callArbiter.waitForCompletion(entry.id);
    }
  }

  // The session sets isDisposed first; wake the loop so its idle timer does
  // not keep a retired runtime alive until the next polling tick.
  function stop() {
    _wake?.();
  }

  return { run, poke, stop };
}
