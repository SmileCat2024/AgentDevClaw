import { createHash, randomUUID } from 'node:crypto';
import { bridgeParamsToSubmitTurnArgs } from './thread-control/thread-controller.js';

const threadScope = threadId => `thread:${threadId}`;
const keyedId = (prefix, key) => `${prefix}-${createHash('sha256').update(key).digest('hex')}`;
export const sourceInputId = (source, ref) => keyedId('input', JSON.stringify([source ?? null, ref]));
const reject = (code, error, retryable) => ({ success: false, code, error, retryable });

/** One durable input authority. A mailbox/turn adapter is granted only by the
 * host supplying a binding; Viewer registration cannot create or change it. */
export function createManualStopInputAuthority(ledger) {
  function describeDirectInput(input) {
    const { sessionId: _session, commandIdentity: _identity, ...turn } = input;
    return { payload: { turn }, policy: turn.kind === 'reminder' && turn.retainOnInterrupt === true ? 'retain' : 'cancel' };
  }

  function projectSubmission(scope, { inputId, state, duplicate }) {
    if (state === 'cancelled') return { ...reject('command_cancelled', 'Input was cancelled by a committed stop', false), id: inputId };
    if (state === 'consumed') return { success: true, delivery: 'consumed', id: inputId, duplicate: true };
    return { success: true, delivery: 'queued', id: inputId, queueLength: ledger.countPendingInputs(scope),
      ...(duplicate ? { duplicate } : {}) };
  }

  function submissionId(input) {
    return input.idempotencyKey && !input.commandIdentity && input.source !== 'thread'
      ? keyedId('submission', input.idempotencyKey) : null;
  }

  function readSessionSubmission(scope, input) {
    const inputId = submissionId(input);
    if (!inputId) return null;
    try {
      const row = ledger.readMatchingInput(scope, { inputId, ...describeDirectInput(input) });
      return row ? projectSubmission(scope, row) : null;
    } catch (error) {
      if (error.code === 'input_conflict') return reject('input_conflict', 'Input identity is already in use', false);
      throw error;
    }
  }

  const commandJournal = {
    admit(command, { preserveId = false } = {}) {
      const { threadId, idempotencyKey, commandId, kind, text, source, images, metadata, capabilityActivations, originSourceRef } = command;
      const scope = threadScope(threadId);
      const inputId = !preserveId && idempotencyKey ? keyedId('cmd', idempotencyKey) : commandId;
      const prior = ledger.readInputPayload(scope, inputId);
      if (prior) return { command: commandProjection(prior), duplicate: true };
      const args = bridgeParamsToSubmitTurnArgs({ kind, text, images, metadata, capabilityActivations });
      const payload = {
        command: { threadId, idempotencyKey, kind, text, source, images, metadata, capabilityActivations, originSourceRef },
        turn: { text: args.text, kind: args.kind, images: args.images, metadata: args.turnMetadata,
          capabilityActivations: args.capabilityActivations, source: 'thread', sourceRef: inputId },
      };
      const outcome = ledger.admitInput(scope, { inputId, payload, requiresOffer: true,
        policy: kind === 'system_continuation' ? 'retain' : 'cancel' });
      return { command: commandProjection({ ...outcome, payload }), duplicate: outcome.duplicate };
    },
    state(threadId, inputId) {
      return ledger.readInput(threadScope(threadId), inputId)?.state;
    },
    hasPending(threadId) {
      return ledger.pendingInputs(threadScope(threadId), 1).length > 0;
    },
    needsReoffer(threadId, inputId) {
      const scope = threadScope(threadId);
      const binding = ledger.readBinding(scope);
      return Boolean(binding?.binding && ledger.needsOffer(scope, binding.epoch, inputId));
    },
    pending(threadId) {
      return ledger.pendingInputs(threadScope(threadId)).filter(row => row.payload.command).map(commandProjection);
    },
    isCancelled(threadId, inputId) {
      return ledger.readInput(threadScope(threadId), inputId)?.state === 'cancelled';
    },
    sealArchive(threadId, decision) {
      return ledger.sealThreadArchive(threadScope(threadId), decision).map(commandProjection);
    },
    releaseArchive(threadId) {
      ledger.releaseThreadArchive(threadScope(threadId));
    },
    archivedThreads() {
      return ledger.listThreadArchives().map(scope => scope.slice('thread:'.length));
    },
    threadsWithPendingCommands() {
      return ledger.listPendingThreadCommandScopes().map(scope => scope.slice('thread:'.length));
    },
    reconcileCancelled(threadId, commands) {
      return ledger.reconcileCancelledThreadCommands(threadScope(threadId), commands);
    },
  };

  function commandProjection(row) {
    return { ...row.payload.command, commandId: row.inputId, status: row.state === 'cancelled' ? 'cancelled'
      : row.state === 'consumed' ? 'delivered' : 'pending',
    attempts: 0, envelopeId: null, lastReason: row.state === 'cancelled'
      ? row.archiveCancellation?.reason ?? 'cancelled_by_interrupt' : null,
    createdAt: row.timestamp, updatedAt: row.archiveCancellation?.at ?? row.timestamp, deliveredAt: null };
  }

  function forBinding(scope, epoch, binding, { threadId = null } = {}) {
    const { runtimeInstanceId, sessionId, headGeneration } = binding;
    const target = turnId => ({ epoch, turnId });
    const turnControl = {
      permitSegment: (turnId, segment) => ledger.permitSegment(scope, target(turnId), segment),
      finishTurn: (turnId, outcome) => ledger.finishTurn(scope, target(turnId), outcome),
    };
    function isCurrent() {
      const actual = ledger.readBinding(scope);
      return actual?.epoch === epoch && actual.binding?.runtimeInstanceId === runtimeInstanceId
        && actual.binding.sessionId === sessionId && actual.binding.headGeneration === headGeneration;
    }
    function matches(identity) {
      return identity.runtimeInstanceId === runtimeInstanceId && identity.workSessionId === sessionId
        && (identity.threadId ?? null) === threadId && (identity.headGeneration ?? null) === headGeneration;
    }
    function project({ inputId, timestamp, payload }) {
      return { ...payload.turn, sessionId, id: inputId, timestamp };
    }
    const mailbox = {
      submit(input) {
        if (!isCurrent() || (input.sessionId !== undefined && input.sessionId !== sessionId)) {
          return reject('runtime_not_accepting_input', 'Mailbox binding is no longer current', true);
        }
        const identity = input.commandIdentity;
        if (identity && (identity.threadId !== threadId || identity.headGeneration !== headGeneration
          || identity.commandId !== input.sourceRef)) {
          return reject('runtime_not_accepting_input', 'WorkThread binding does not match', true);
        }
        const { sourceRef, idempotencyKey } = input;
        if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 512)) {
          return reject('invalid_input', 'Invalid input idempotency key', false);
        }
        const sessionSubmissionId = threadId === null ? submissionId(input) : null;
        const inputId = identity?.commandId ?? sessionSubmissionId ?? (input.source === 'thread' && sourceRef ? sourceRef
          : sourceRef ? sourceInputId(input.source, sourceRef)
            : idempotencyKey ? keyedId('submission', idempotencyKey) : randomUUID());
        let state;
        let duplicate = false;
        if (identity || input.source === 'thread') {
          state = ledger.offerInput(scope, epoch, inputId);
          if (state === 'stale-binding' || state === 'unknown-input') {
            return reject('runtime_not_accepting_input', 'Command not admitted for this mailbox', true);
          }
        } else {
          let outcome;
          try {
            outcome = ledger.admitInput(scope, { inputId, ...describeDirectInput(input) });
          } catch (error) {
            if (error.code === 'input_conflict') return reject(
              sessionSubmissionId ? 'input_conflict' : 'invalid_input', 'Input identity is already in use', false);
            if (error.code === 'thread_archived') return reject('thread_archived', 'Thread is archived', false);
            throw error;
          }
          if (threadId === null) return projectSubmission(scope, outcome);
          ({ state, duplicate } = outcome);
        }
        if (state === 'cancelled') return { ...reject('command_cancelled', 'Input was cancelled by the host', false), id: inputId };
        if (state === 'consumed') return { success: true, delivery: 'consumed', id: inputId, duplicate: true };
        return { success: true, delivery: 'queued', id: inputId, queueLength: mailbox.list().length, ...(duplicate ? { duplicate } : {}) };
      },
      list: () => isCurrent() ? ledger.listOfferedInputs(scope, epoch).map(project) : [],
      claim({ runtimeInstanceId: caller, turnId, idle }) {
        if (caller !== runtimeInstanceId || !isCurrent()) return null;
        const row = ledger.claimInput(scope, target(turnId), undefined, { idle });
        if (row.result !== 'claimed') return null;
        return { ...project(row), inputLease: { threadId: threadId ?? scope, headGeneration: headGeneration ?? 0,
          commandId: row.inputId, leaseId: row.leaseId, sessionId, runtimeInstanceId, hostTurn: target(turnId) } };
      },
      confirm(receipt) {
        if (!isCurrent() || receipt.hostTurn?.epoch !== epoch || receipt.sessionId !== sessionId
          || receipt.runtimeInstanceId !== runtimeInstanceId || receipt.threadId !== (threadId ?? scope)
          || receipt.headGeneration !== (headGeneration ?? 0)) return false;
        const result = ledger.confirmInput(scope, receipt.hostTurn, receipt.commandId, receipt.leaseId);
        return result === 'consumed' || result === 'already-consumed';
      },
    };
    return { turnControl, mailbox, matches };
  }

  return { commandJournal, forBinding, readSessionSubmission };
}
