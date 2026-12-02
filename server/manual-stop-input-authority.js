import { createHash, randomUUID } from 'node:crypto';
import { bridgeParamsToSubmitTurnArgs } from './thread-control/thread-controller.js';

const threadScope = threadId => `thread:${threadId}`;
const keyedId = (prefix, key) => `${prefix}-${createHash('sha256').update(key).digest('hex')}`;
const reject = (code, error, retryable) => ({ success: false, code, error, retryable });

/** One durable input authority. A mailbox/turn adapter is granted only by the
 * host supplying a binding; Viewer registration cannot create or change it. */
export function createManualStopInputAuthority(ledger) {
  const commandJournal = {
    admit(command) {
      const { threadId, idempotencyKey, commandId, kind, text, source, images, metadata, capabilityActivations, originSourceRef } = command;
      const scope = threadScope(threadId);
      const inputId = idempotencyKey ? keyedId('cmd', idempotencyKey) : commandId;
      const prior = ledger.readInputPayload(scope, inputId);
      if (prior) return { command: commandProjection(prior), duplicate: true };
      const args = bridgeParamsToSubmitTurnArgs({ kind, text, images, metadata, capabilityActivations });
      const payload = {
        command: { threadId, idempotencyKey, kind, text, source, images, metadata, capabilityActivations, originSourceRef },
        turn: { text: args.text, kind: args.kind, images: args.images, metadata: args.turnMetadata,
          capabilityActivations: args.capabilityActivations, source: 'thread', sourceRef: inputId },
      };
      const outcome = ledger.admitInput(scope, { inputId, payload, requiresOffer: true });
      return { command: commandProjection({ ...outcome, payload }), duplicate: outcome.duplicate };
    },
    pending(threadId) {
      return ledger.pendingInputs(threadScope(threadId)).filter(row => row.payload.command).map(commandProjection);
    },
    isCancelled(threadId, inputId) {
      return ledger.readInput(threadScope(threadId), inputId)?.state === 'cancelled';
    },
  };

  function commandProjection(row) {
    return { ...row.payload.command, commandId: row.inputId, status: row.state === 'cancelled' ? 'cancelled' : 'pending',
      attempts: 0, envelopeId: null, lastReason: row.state === 'cancelled' ? 'cancelled_by_interrupt' : null,
      createdAt: row.timestamp, updatedAt: row.timestamp, deliveredAt: null };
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
        && (identity.threadId ?? null) === threadId && identity.headGeneration === headGeneration;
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
        const sourceRef = input.sourceRef;
        const inputId = identity?.commandId ?? (input.source === 'thread' && sourceRef ? sourceRef
          : sourceRef ? keyedId('input', JSON.stringify([input.source ?? null, sourceRef])) : randomUUID());
        let state;
        let duplicate = false;
        if (identity || input.source === 'thread') {
          state = ledger.offerInput(scope, epoch, inputId);
          if (state === 'stale-binding' || state === 'unknown-input') {
            return reject('runtime_not_accepting_input', 'Command not admitted for this mailbox', true);
          }
        } else {
          const { sessionId: _session, commandIdentity: _identity, ...turn } = input;
          let outcome;
          try {
            outcome = ledger.admitInput(scope, { inputId, payload: { turn },
              policy: turn.kind === 'reminder' && turn.retainOnInterrupt === true ? 'retain' : 'cancel' });
          } catch (error) {
            if (error.code === 'input_conflict') return reject('invalid_input', 'Input identity is already in use', false);
            throw error;
          }
          ({ state, duplicate } = outcome);
        }
        if (state === 'cancelled') return reject('command_cancelled', 'Input was cancelled by a committed stop', false);
        if (state === 'consumed') return { success: true, delivery: 'consumed', duplicate: true };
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

  return { commandJournal, forBinding };
}
