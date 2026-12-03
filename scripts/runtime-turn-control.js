import { setTimeout as delay } from 'node:timers/promises';

// Runtime side of the host-owned stop protocol. Polling the durable intent is
// also the recovery path when delivery or the handoff reply is lost.
export function createRuntimeTurnControl({ post, getBinding, getViewerId, getArbiter, onError }) {
  let running = false;
  let closed = false;
  const turnBindings = new Map();
  const handoffs = new Map();
  const flushHandoffs = async () => {
    for (const [key, { binding, fields }] of handoffs) {
      await request(binding, 'handoff', fields);
      handoffs.delete(key);
    }
  };
  const lifetime = new AbortController();
  const request = (binding, action, fields, signal) => post('/protoclaw/runtime/turn-control', {
    viewerId: getViewerId(), scope: binding.scope, epoch: binding.epoch, runtimeInstanceId: binding.runtimeInstanceId,
    action, ...fields,
  }, signal).then(reply => reply.result);
  function current() {
    const binding = getBinding();
    if (!binding) throw new Error('No host turn binding');
    return binding;
  }
  const handle = setInterval(async () => {
    const binding = getBinding();
    if (closed || running || !binding || !getArbiter()) return;
    running = true;
    try {
      await flushHandoffs();
      const pending = await request(binding, 'pending');
      if (closed || binding !== getBinding()) return;
      for (const { operationId, target } of pending) {
        if (closed || binding !== getBinding()) return;
        const decision = getArbiter().stopTurn({ operationId, turnId: target.turnId });
        if (decision === 'accepted' || decision === 'joined') {
          handoffs.set(JSON.stringify([binding.scope, binding.epoch, operationId]), {
            binding, fields: { operationId, turnId: target.turnId, decision },
          });
          await flushHandoffs();
        }
      }
      await getArbiter().flushTurnOutcome();
    } catch (err) {
      onError?.(err);
    } finally { running = false; }
  }, 250);
  handle.unref();
  return {
    signal: lifetime.signal,
    close() { closed = true; lifetime.abort(); clearInterval(handle); },
    async waitForInputResult(inputId, signal = lifetime.signal) {
      const binding = current();
      while (!closed) {
        signal.throwIfAborted();
        const result = await request(binding, 'input-result', { inputId }, signal);
        if (!['pending', 'running'].includes(result?.status)) return result;
        await delay(250, undefined, { signal, ref: false });
      }
      throw new Error('Runtime closed before the input settled');
    },
    permitSegment(turnId, segment) {
      const binding = turnBindings.get(turnId) ?? current();
      turnBindings.set(turnId, binding);
      return request(binding, 'permit', { turnId, segment });
    },
    async finishTurn(turnId, outcome) {
      const binding = turnBindings.get(turnId);
      if (!binding) return 'unknown-turn';
      const result = await request(binding, 'finish', { turnId, outcome });
      turnBindings.delete(turnId);
      return result;
    },
  };
}
