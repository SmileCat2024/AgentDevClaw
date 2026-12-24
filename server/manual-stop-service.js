import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { importLegacyViewerInputs } from './manual-stop-legacy-inputs.js';
import { openManualStopLedger } from './manual-stop-ledger.js';
import { createManualStopInputAuthority } from './manual-stop-input-authority.js';
import { publishQueuedInputsChanged } from './routes/sse-events.js';

// The runtime address is a transport locator. Scope is the durable conversation
// identity; the epoch orders assignments of that scope to execution instances.
const scopeOf = (agentId, sessionId, head) => head?.threadId
  ? `thread:${head.threadId}` : `session:${JSON.stringify([agentId, sessionId])}`;

export function createManualStopService(directory) {
  mkdirSync(directory, { recursive: true });
  const ledger = openManualStopLedger(directory);
  const authority = createManualStopInputAuthority(ledger);
  const bindings = new Map();
  const history = new WeakMap();
  const blockedMailbox = {
    submit: () => ({ success: false, code: 'runtime_not_accepting_input', retryable: true, error: 'Host input binding is unavailable' }),
    list: () => [], claim: () => null, confirm: () => false,
  };

  function bind(runtime, runtimeInstanceId, head = null) {
    const { agentId, selectedSessionId: sessionId, viewerAgentId } = runtime;
    if (!sessionId || !viewerAgentId) throw new Error('Managed stop binding requires a session and Viewer address');
    const scope = scopeOf(agentId, sessionId, head);
    const binding = { runtimeInstanceId, sessionId, headGeneration: head?.headGeneration ?? null, viewerId: viewerAgentId };
    const previous = bindings.get(viewerAgentId);
    if (previous && previous.runtime !== runtime) throw new Error('Viewer address already belongs to another runtime');
    if (previous?.scope === scope && previous.binding.runtimeInstanceId === runtimeInstanceId
        && previous.binding.headGeneration === binding.headGeneration) {
      return { scope, epoch: previous.epoch, ...previous.binding };
    }
    if (previous && previous.scope !== scope) retire(runtime);
    const { epoch, result } = ledger.bind(scope, ledger.readBinding(scope)?.epoch ?? 0, binding);
    if (result !== 'bound' && result !== 'unchanged') throw new Error(`Cannot bind turn control: ${result}`);
    const entry = { runtime, scope, epoch, binding,
      ...authority.forBinding(scope, epoch, binding, { threadId: head?.threadId ?? null }) };
    if (previous) {
      let entries = history.get(runtime);
      if (!entries) history.set(runtime, entries = new Map());
      entries.set(`${previous.scope}:${previous.epoch}`, previous);
    }
    bindings.set(viewerAgentId, entry);
    return { scope, epoch, ...binding };
  }

  function retire(runtime) {
    const id = runtime.viewerAgentId;
    const entry = bindings.get(id);
    if (entry?.runtime !== runtime) return;
    ledger.bind(entry.scope, entry.epoch, null);
    // The old Viewer session may still exist. Keep it fenced rather than
    // silently letting it switch back to the Viewer-owned mailbox.
    bindings.set(id, null);
  }

  function operationScope(viewerId, target) {
    if (!target || typeof target.scope !== 'string' || !target.scope.trim() || target.scope.length > 512
      || !Number.isSafeInteger(target.epoch) || target.epoch < 1
      || typeof target.runtimeInstanceId !== 'string' || typeof target.sessionId !== 'string') return null;
    const historical = ledger.readBinding(target.scope, target.epoch)?.binding;
    if (historical?.viewerId !== viewerId || historical?.runtimeInstanceId !== target.runtimeInstanceId || historical?.sessionId !== target.sessionId
      || historical?.headGeneration !== (target.headGeneration ?? null)) return null;
    return target.scope;
  }

  return {
    commandJournal: authority.commandJournal,
    bind, retire,
    fenceRetiringHead({ threadId, sessionId, headGeneration }) {
      const scope = `thread:${threadId}`;
      const current = ledger.readBinding(scope);
      if (!current?.binding) return null;
      if (current.binding.sessionId !== sessionId || current.binding.headGeneration !== headGeneration
          || !ledger.sealBinding(scope, current.epoch, true)) {
        throw Object.assign(new Error('Cannot fence the retiring head'), { code: 'head_binding_conflict', status: 409 });
      }
      return () => ledger.sealBinding(scope, current.epoch, false);
    },
    async reconcileStartupHeads(core) {
      for (const { scope, epoch, binding, sealed } of ledger.listBindings()) {
        if (!sealed || !scope.startsWith('thread:')) continue;
        // Read the committed record, not the index projection: a process can
        // die after the head file is saved but before its index is updated.
        const thread = await core.getThread(scope.slice('thread:'.length));
        if (thread?.headSessionId === binding.sessionId && core.headGeneration(thread) === binding.headGeneration) {
          ledger.sealBinding(scope, epoch, false);
        }
      }
    },
    importLegacyInputs({ resolveOwner, warn }) {
      return importLegacyViewerInputs(directory, {
        resolveOwner, warn,
        admit(owner, { id, file, turn }) {
          const legacyId = createHash('sha256').update(JSON.stringify([file, id])).digest('hex');
          if (owner.command) {
            authority.commandJournal.admit(owner.command, { preserveId: true });
            return;
          }
          ledger.admitInput(scopeOf(owner.agentId, owner.sessionId, owner), {
            inputId: `legacy-${legacyId}`, legacyId, payload: { turn },
            policy: turn.kind === 'reminder' && turn.retainOnInterrupt === true ? 'retain' : 'cancel',
          });
        },
      });
    },
    close: () => ledger.close(),
    cancelUnlinkedLegacyDispatchInputs(receipts) {
      const known = new Set(receipts.filter(({ binding }) => operationScope(binding?.viewerId, binding))
        .map(({ binding, inputId }) => JSON.stringify([binding.scope, inputId])));
      ledger.cancelUnlinkedLegacyDispatchInputs((scope, inputId) => !known.has(JSON.stringify([scope, inputId])));
    },
    inputResult(binding, inputId) {
      const scope = operationScope(binding?.viewerId, binding);
      return scope ? ledger.inputResult(scope, inputId, (epoch, current) => {
        const live = bindings.get(current?.viewerId);
        return live?.scope === scope && live.epoch === epoch;
      }) : { status: 'unknown' };
    },
    cancelPendingInput(binding, inputId) {
      const scope = operationScope(binding?.viewerId, binding);
      return scope ? ledger.cancelPendingInput(scope, inputId) : false;
    },
    readSessionSubmission(viewerId, input) {
      const entry = bindings.get(viewerId);
      const scope = input.sessionId === undefined
        ? (entry?.scope.startsWith('session:') ? entry.scope : null)
        : ledger.resolveHistoricalSessionScope(viewerId, input.sessionId);
      if (!scope) return null;
      const prior = authority.readSessionSubmission(scope, input);
      if (prior) return prior;
      if (entry?.scope !== scope || ledger.readBinding(scope)?.epoch !== entry.epoch) {
        return blockedMailbox.submit();
      }
      return null;
    },
    mailbox(viewerId, identity) {
      if (!bindings.has(viewerId)) return null;
      const entry = bindings.get(viewerId);
      return entry?.matches(identity) ? entry.mailbox : blockedMailbox;
    },
    target(viewerId, snapshot) {
      const entry = bindings.get(viewerId);
      if (!entry || snapshot?.executionAvailable !== true || snapshot.runtime?.callActive !== true
        || snapshot.runtime.runtimeInstanceId !== entry.binding.runtimeInstanceId) return null;
      const current = ledger.readBinding(entry.scope);
      if (current?.epoch !== entry.epoch || current.turnId !== snapshot.runtime.turnId) return null;
      return { scope: entry.scope, epoch: entry.epoch, ...entry.binding, turnId: current.turnId };
    },
    submit(viewerId, operationId, target, mode) {
      const scope = operationScope(viewerId, target);
      if (!scope) return null;
      const receipt = ledger.submitStop(scope, operationId, target, mode);
      if (Array.isArray(receipt?.cancelledInputIds) && receipt.cancelledInputIds.length > 0) {
        // 取消已经在账本提交；补发一次快照让前端按同一权威视图清除排队气泡。
        publishQueuedInputsChanged(viewerId);
      }
      return receipt;
    },
    cancelPrompt(threadId, commandId, operationId) {
      return ledger.cancelPrompt(`thread:${threadId}`, commandId, operationId);
    },
    read(viewerId, operationId, target) {
      const scope = operationScope(viewerId, target);
      if (!scope) return null;
      const receipt = ledger.readStop(scope, operationId);
      if (receipt?.target.epoch !== target.epoch || receipt.target.turnId !== target.turnId) return null;
      // 回执查询也是恢复路径（提交与通知之间可能崩溃/断线）：把已提交的
      // 取消范围对应的最新队列快照补发一次，页面重连后不会滞留旧气泡。
      if (receipt.admission === 'accepted'
          && Array.isArray(receipt.cancelledInputIds) && receipt.cancelledInputIds.length > 0) {
        publishQueuedInputsChanged(viewerId);
      }
      return receipt;
    },
    execution(request) {
      const { viewerId, runtimeInstanceId, scope, epoch, action, turnId, segment, outcome, operationId, decision } = request ?? {};
      const current = bindings.get(viewerId);
      const entry = current?.scope === scope && current.epoch === epoch ? current
        : current && ['finish', 'handoff'].includes(action) ? history.get(current.runtime)?.get(`${scope}:${epoch}`) : null;
      if (!entry || entry.binding.runtimeInstanceId !== runtimeInstanceId) return null;
      const target = { epoch, turnId };
      switch (action) {
        case 'input-result': {
          if (typeof request.inputId !== 'string' || !request.inputId.trim() || request.inputId.length > 512) return null;
          return ledger.inputResult(entry.scope, request.inputId);
        }
        case 'permit': return entry.turnControl.permitSegment(turnId, segment);
        case 'finish': return entry.turnControl.finishTurn(turnId, outcome);
        case 'pending': return ledger.pendingStops(entry.scope).filter(operation => operation.target.epoch === entry.epoch);
        case 'handoff': return ledger.recordStopHandoff(entry.scope, operationId, target, decision);
        default: return null;
      }
    },
  };
}
