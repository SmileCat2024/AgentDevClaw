import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const schema = `
  CREATE TABLE IF NOT EXISTS stop_domains (
    scope TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0,
    epoch INTEGER NOT NULL DEFAULT 0, active_turn TEXT, sealed INTEGER NOT NULL DEFAULT 0,
    archive_id TEXT
  );
  CREATE TABLE IF NOT EXISTS stop_bindings (
    scope TEXT NOT NULL, epoch INTEGER NOT NULL, binding TEXT NOT NULL,
    PRIMARY KEY (scope, epoch)
  );
  CREATE INDEX IF NOT EXISTS stop_session_bindings_by_address ON stop_bindings(
    json_extract(binding, '$.viewerId'), json_extract(binding, '$.sessionId')) WHERE scope LIKE 'session:%';
  CREATE TABLE IF NOT EXISTS stop_turns (
    scope TEXT NOT NULL, id TEXT NOT NULL, epoch INTEGER NOT NULL,
    segment INTEGER NOT NULL DEFAULT 1, outcome TEXT, first_stop TEXT,
    PRIMARY KEY (scope, id)
  );
  CREATE TABLE IF NOT EXISTS stop_inputs (
    scope TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
    policy TEXT NOT NULL CHECK (policy IN ('cancel', 'retain')),
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'consumed', 'cancelled')),
    lease TEXT, lease_turn TEXT, lease_epoch INTEGER, lease_until INTEGER, cancelled_by TEXT,
    admitted_at INTEGER NOT NULL, requires_offer INTEGER NOT NULL DEFAULT 0, offered_epoch INTEGER,
    archive_cancellation TEXT,
    PRIMARY KEY (scope, id), UNIQUE (scope, seq)
  );
  CREATE TABLE IF NOT EXISTS stop_input_imports (legacy_id TEXT PRIMARY KEY);
  CREATE INDEX IF NOT EXISTS stop_input_pending ON stop_inputs(scope, seq) WHERE state = 'pending';
  CREATE INDEX IF NOT EXISTS stop_input_cancelled ON stop_inputs(scope, cancelled_by, seq) WHERE cancelled_by IS NOT NULL;
  CREATE TABLE IF NOT EXISTS stop_operations (
    scope TEXT NOT NULL, id TEXT NOT NULL, turn TEXT NOT NULL, epoch INTEGER NOT NULL,
    admission TEXT NOT NULL CHECK (admission IN ('unconfirmed', 'retired', 'ended', 'accepted')),
    cutoff INTEGER, handoff TEXT CHECK (handoff IN ('accepted', 'joined')),
    mode TEXT NOT NULL DEFAULT 'manual',
    PRIMARY KEY (scope, id)
  );
  CREATE INDEX IF NOT EXISTS stop_operations_pending ON stop_operations(scope, epoch, turn)
    WHERE admission = 'accepted' AND handoff IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS stop_operations_receiver_owner ON stop_operations(scope, turn)
    WHERE handoff = 'accepted';
`;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function requireId(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 512) fail('invalid_identity');
  return id;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function encodePayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_payload');
  return JSON.stringify(canonical(value));
}

/**
 * Host-owned write authority for a conversation. Queue placement is not a fact
 * in this ledger. Adapters must use the same scope and input ID for all copies.
 * Only the host may bind/retire an instance; reconnect does not change binding.
 * A successful retried write returns its existing decision, not a new permit.
 * This module neither dispatches work nor reports an execution outcome itself.
 */
export function openManualStopLedger(directory, { now = Date.now } = {}) {
  const db = new DatabaseSync(join(directory, 'manual-stop.db'), { timeout: 1000 });
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec(schema);
    // The initial ledger shipped before mailbox offers were represented. Do not
    // discard existing stop receipts when opening one of those databases.
    db.exec('BEGIN IMMEDIATE');
    const columns = new Set(db.prepare('PRAGMA table_info(stop_inputs)').all().map(row => row.name));
    for (const [name, type] of Object.entries({
      lease_epoch: 'INTEGER', admitted_at: 'INTEGER NOT NULL DEFAULT 0',
      requires_offer: 'INTEGER NOT NULL DEFAULT 0', offered_epoch: 'INTEGER', archive_cancellation: 'TEXT',
    })) {
      if (!columns.has(name)) db.exec(`ALTER TABLE stop_inputs ADD COLUMN ${name} ${type}`);
    }
    if (!columns.has('lease_epoch')) db.exec(`UPDATE stop_inputs SET lease_epoch = (
      SELECT epoch FROM stop_turns WHERE stop_turns.scope = stop_inputs.scope AND stop_turns.id = stop_inputs.lease_turn
    ) WHERE lease_turn IS NOT NULL`);
    const domainColumns = new Set(db.prepare('PRAGMA table_info(stop_domains)').all().map(row => row.name));
    if (!domainColumns.has('sealed')) db.exec('ALTER TABLE stop_domains ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0');
    if (!domainColumns.has('archive_id')) db.exec('ALTER TABLE stop_domains ADD COLUMN archive_id TEXT');
    const operationColumns = new Set(db.prepare('PRAGMA table_info(stop_operations)').all().map(row => row.name));
    if (!operationColumns.has('mode')) db.exec("ALTER TABLE stop_operations ADD COLUMN mode TEXT NOT NULL DEFAULT 'manual'");
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  function tx(action, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  const domain = scope => get(`SELECT d.*, b.binding FROM stop_domains d
    LEFT JOIN stop_bindings b ON b.scope = d.scope AND b.epoch = d.epoch
    WHERE d.scope = ?`, requireId(scope));
  const turn = (scope, turnId) => get('SELECT * FROM stop_turns WHERE scope = ? AND id = ?', scope, requireId(turnId));
  const input = (scope, inputId) => get('SELECT * FROM stop_inputs WHERE scope = ? AND id = ?', scope, requireId(inputId));
  const operation = (scope, operationId) => get('SELECT * FROM stop_operations WHERE scope = ? AND id = ?', scope, requireId(operationId));
  const publicInput = row => ({ inputId: row.id, seq: row.seq, state: row.state, policy: row.policy,
    cancelledBy: row.cancelled_by, ...(row.state === 'consumed' ? { consumedBy: row.lease_turn } : {}) });
  function createDomain(scope) {
    run('INSERT OR IGNORE INTO stop_domains(scope) VALUES (?)', requireId(scope));
    return domain(scope);
  }
  function currentTurn(scope, { epoch, turnId }) {
    const owner = domain(scope);
    if (!owner || !owner.binding || owner.epoch !== epoch || owner.active_turn !== turnId) return null;
    return turn(scope, turnId);
  }
  const inputPayload = row => ({ ...publicInput(row), timestamp: row.admitted_at, payload: JSON.parse(row.payload),
    ...(row.archive_cancellation ? { archiveCancellation: JSON.parse(row.archive_cancellation) } : {}) });
  function readInput(scope, inputId) {
    const row = input(requireId(scope), inputId);
    return row ? publicInput(row) : null;
  }
  function stopReceipt(scope, row) {
    if (!row) return null;
    const candidate = turn(scope, row.turn);
    const target = candidate?.epoch === row.epoch ? candidate : null;
    const owner = domain(scope);
    const targetRetired = Boolean(owner && owner.epoch > row.epoch);
    const outcome = target?.outcome ? JSON.parse(target.outcome) : null;
    const delivery = row.admission !== 'accepted' || row.handoff !== null ? null
      : outcome !== null ? 'ended' : targetRetired ? 'retired' : 'pending';
    return { operationId: row.id, target: { epoch: row.epoch, turnId: row.turn }, admission: row.admission,
      cutoff: row.cutoff,
      cancelledInputIds: row.cutoff === null ? [] : all(
        'SELECT id FROM stop_inputs WHERE scope = ? AND cancelled_by = ? ORDER BY seq', scope, row.id,
      ).map(entry => entry.id),
      handoff: row.handoff, delivery, outcome, targetRetired };
  }

  return {
    close: () => db.close(),

    // Binding is a compare-and-set. The host must pass positive local binding
    // evidence, not Viewer connectivity. Retirement/replacement fences even a
    // lease whose original runtime has not received its disconnect yet.
    bind(scope, expectedEpoch, binding) {
      if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) fail('invalid_binding');
      return tx(() => {
        const row = createDomain(scope);
        if (row.epoch !== expectedEpoch) return { result: 'stale-binding', epoch: row.epoch };
        let encoded = null;
        if (binding !== null) {
          const { runtimeInstanceId, sessionId, headGeneration = null, viewerId } = binding;
          if (headGeneration !== null && (!Number.isSafeInteger(headGeneration) || headGeneration < 1)) fail('invalid_binding');
          encoded = JSON.stringify({ runtimeInstanceId: requireId(runtimeInstanceId), sessionId: requireId(sessionId), headGeneration,
            ...(viewerId ? { viewerId: requireId(viewerId) } : {}) });
        }
        if (encoded === row.binding) return { result: 'unchanged', epoch: row.epoch };
        if (encoded !== null && row.sealed) {
          const retired = JSON.parse(row.binding);
          if (binding.sessionId === retired?.sessionId || binding.headGeneration <= retired?.headGeneration) {
            return { result: 'sealed-binding', epoch: row.epoch };
          }
        }
        const epoch = row.epoch + 1;
        if (encoded !== null) run('INSERT INTO stop_bindings(scope, epoch, binding) VALUES (?, ?, ?)', scope, epoch, encoded);
        run('UPDATE stop_domains SET epoch = ?, active_turn = NULL, sealed = 0 WHERE scope = ?', epoch, scope);
        // Do not manufacture a receiver decision or outcome for the retired turn.
        return { result: 'bound', epoch };
      });
    },
    sealBinding(scope, expectedEpoch, sealed) {
      return tx(() => run('UPDATE stop_domains SET sealed = ? WHERE scope = ? AND epoch = ? AND sealed = ?',
        Number(sealed), requireId(scope), expectedEpoch, Number(!sealed)).changes === 1);
    },
    hasUnsettledConsumption(scope) {
      return Boolean(get(`SELECT 1 FROM stop_turns t WHERE t.scope = ? AND t.outcome IS NULL
        AND (t.first_stop IS NOT NULL OR EXISTS (SELECT 1 FROM stop_inputs i
          WHERE i.scope = t.scope AND i.state = 'consumed' AND i.lease_epoch = t.epoch AND i.lease_turn = t.id)) LIMIT 1`,
      requireId(scope)));
    },
    listBindings() {
      return all(`SELECT d.scope, d.epoch, d.sealed, b.binding FROM stop_domains d
        JOIN stop_bindings b ON b.scope = d.scope AND b.epoch = d.epoch`)
        .map(row => ({ scope: row.scope, epoch: row.epoch, sealed: Boolean(row.sealed), binding: JSON.parse(row.binding) }));
    },
    readBinding(scope, epoch) {
      if (epoch === undefined) {
        const row = domain(scope);
        return row ? { epoch: row.epoch, binding: JSON.parse(row.binding), turnId: row.active_turn,
          ...(row.sealed ? { sealed: true } : {}) } : null;
      }
      const row = get('SELECT binding FROM stop_bindings WHERE scope = ? AND epoch = ?', requireId(scope), epoch);
      return row ? { epoch, binding: JSON.parse(row.binding) } : null;
    },

    resolveHistoricalSessionScope(viewerId, sessionId) {
      const matches = all(`SELECT DISTINCT scope FROM stop_bindings WHERE scope LIKE 'session:%'
        AND json_extract(binding, '$.viewerId') = ? AND json_extract(binding, '$.sessionId') = ? LIMIT 2`, viewerId, sessionId);
      if (matches.length > 1) fail('ambiguous_input_binding');
      return matches[0]?.scope ?? null;
    },
    countPendingInputs(scope) {
      return get("SELECT count(*) AS n FROM stop_inputs WHERE scope = ? AND state = 'pending'", requireId(scope)).n;
    },
    readMatchingInput(scope, { inputId, payload, policy }) {
      const existing = input(scope, inputId);
      if (!existing) return null;
      if (existing.payload !== encodePayload(payload) || existing.policy !== policy || existing.requires_offer) fail('input_conflict');
      return { ...publicInput(existing), duplicate: true, timestamp: existing.admitted_at };
    },
    admitInput(scope, { inputId, payload, policy = 'cancel', requiresOffer = false, legacyId }) {
      requireId(inputId);
      if (policy !== 'cancel' && policy !== 'retain') fail('invalid_input_policy');
      const encoded = encodePayload(payload);
      return tx(() => {
        if (legacyId && !run('INSERT OR IGNORE INTO stop_input_imports(legacy_id) VALUES (?)', legacyId).changes) {
          return { duplicate: true };
        }
        const row = createDomain(scope);
        const existing = input(scope, inputId);
        if (existing) {
          if (!legacyId && (existing.payload !== encoded || existing.policy !== policy || Boolean(existing.requires_offer) !== requiresOffer)) fail('input_conflict');
          return { ...publicInput(existing), duplicate: true, timestamp: existing.admitted_at };
        }
        if (row.archive_id) {
          throw Object.assign(new Error('Thread is archived'), { code: 'thread_archived', status: 409 });
        }
        const seq = row.seq + 1;
        const timestamp = now();
        run('UPDATE stop_domains SET seq = ? WHERE scope = ?', seq, scope);
        run(`INSERT INTO stop_inputs(scope, id, seq, payload, policy, admitted_at, requires_offer)
          VALUES (?, ?, ?, ?, ?, ?, ?)`, scope, inputId, seq, encoded, policy, timestamp, Number(requiresOffer));
        return { ...readInput(scope, inputId), duplicate: false, timestamp };
      });
    },
    readInputPayload(scope, inputId) {
      const row = input(requireId(scope), inputId);
      return row ? inputPayload(row) : null;
    },
    // A Thread Inbox offer can only make an already-admitted input visible to
    // the current binding. It cannot revive a cancelled or consumed input.
    offerInput(scope, epoch, inputId) {
      return tx(() => {
        const owner = domain(scope);
        if (!owner?.binding || owner.epoch !== epoch) return 'stale-binding';
        const row = input(scope, inputId);
        if (!row || !row.requires_offer) return 'unknown-input';
        if (row.state !== 'pending') return row.state;
        if (owner.archive_id) return 'stale-binding';
        run('UPDATE stop_inputs SET offered_epoch = ? WHERE scope = ? AND id = ?', epoch, scope, inputId);
        return 'offered';
      });
    },
    readInput,

    // The archive intent is owned by Thread Lifecycle. Its fence is independent
    // of a runtime binding and survives retirement/rebind. Only Inbox inputs
    // (requires_offer) are cancelled; direct mailbox traffic is not an Inbox.
    sealThreadArchive(scope, decision) {
      const { id, reason, at } = decision;
      requireId(id);
      return tx(() => {
        const owner = createDomain(scope);
        if (owner.archive_id !== null && owner.archive_id !== id) fail('archive_conflict');
        run('UPDATE stop_domains SET archive_id = ? WHERE scope = ?', id, scope);
        const cancellation = JSON.stringify({ id, reason, at });
        run(`UPDATE stop_inputs SET state = 'cancelled', archive_cancellation = ?
          WHERE scope = ? AND requires_offer = 1 AND state = 'pending'`, cancellation, scope);
        return all(`SELECT * FROM stop_inputs WHERE scope = ? AND archive_cancellation = ? ORDER BY seq`, scope, cancellation)
          .map(inputPayload);
      });
    },
    listThreadArchives() {
      return all('SELECT scope FROM stop_domains WHERE archive_id IS NOT NULL').map(row => row.scope);
    },
    releaseThreadArchive(scope) {
      return tx(() => run('UPDATE stop_domains SET archive_id = NULL WHERE scope = ? AND archive_id IS NOT NULL',
        requireId(scope)).changes === 1);
    },
    listPendingThreadCommandScopes() {
      return all("SELECT DISTINCT scope FROM stop_inputs WHERE state = 'pending' AND requires_offer = 1").map(row => row.scope);
    },
    reconcileCancelledThreadCommands(scope, commands) {
      if (!commands.length) return [];
      return tx(() => {
        const consumed = [];
        for (const { commandId, lastReason, updatedAt } of commands) {
          const row = input(scope, commandId);
          if (!row?.requires_offer) continue;
          if (row.state === 'consumed') consumed.push(commandId);
          else if (row.state === 'pending') {
            run("UPDATE stop_inputs SET state = 'cancelled', archive_cancellation = ? WHERE scope = ? AND id = ?",
              JSON.stringify({ reason: lastReason, at: updatedAt }), scope, commandId);
          }
        }
        return consumed;
      });
    },
    cancelPendingInput(scope, inputId) {
      return tx(() => run("UPDATE stop_inputs SET state = 'cancelled' WHERE scope = ? AND id = ? AND state = 'pending'",
        requireId(scope), requireId(inputId)).changes === 1);
    },
    cancelUnlinkedLegacyDispatchInputs(shouldCancel) {
      return tx(() => {
        const rows = all(`SELECT scope, id, json_extract(payload, '$.turn.sourceRef') AS ref FROM stop_inputs
          WHERE state = 'pending' AND requires_offer = 0
          AND json_extract(payload, '$.turn.source') = 'dispatch'
          AND json_extract(payload, '$.turn.kind') = 'reminder'`);
        for (const { scope, id, ref } of rows) {
          if (typeof ref !== 'string' || !/^env-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(ref)
            || !shouldCancel(scope, id)) continue;
          run("UPDATE stop_inputs SET state = 'cancelled' WHERE scope = ? AND id = ?", scope, id);
        }
      });
    },
    inputResult(scope, inputId, isLive = () => true) {
      const row = input(requireId(scope), inputId);
      if (!row) return { status: 'unknown' };
      if (row.state !== 'consumed') return { status: row.state };
      const consumed = row.lease_turn && turn(scope, row.lease_turn);
      const owner = domain(scope);
      if (consumed?.outcome) {
        const { status, response, error, reason } = JSON.parse(consumed.outcome);
        return { status, ...(response !== undefined ? { response } : {}), ...(error ? { error } : {}), ...(reason ? { reason } : {}) };
      }
      return { status: owner?.epoch === row.lease_epoch && isLive(row.lease_epoch, JSON.parse(owner.binding)) ? 'running' : 'uncertain' };
    },
    needsOffer(scope, epoch, inputId) {
      const row = input(scope, inputId);
      return row?.state === 'pending' && row.requires_offer === 1 && row.offered_epoch !== epoch;
    },
    listOfferedInputs(scope, epoch) {
      const owner = domain(scope);
      if (!owner?.binding || owner.epoch !== epoch || owner.archive_id) return [];
      return all(`SELECT * FROM stop_inputs WHERE scope = ? AND state = 'pending'
        AND (requires_offer = 0 OR offered_epoch = ?) ORDER BY seq`, scope, epoch)
        .map(row => ({ ...publicInput(row), timestamp: row.admitted_at, payload: JSON.parse(row.payload) }));
    },
    // Recover a lost delivery offer from the durable payload, not from a
    // surviving Viewer copy. This list never grants execution.
    pendingInputs(scope, limit = -1) {
      if (!Number.isSafeInteger(limit) || (limit !== -1 && limit < 1)) fail('invalid_limit');
      return all("SELECT * FROM stop_inputs WHERE scope = ? AND state = 'pending' ORDER BY seq LIMIT ?",
        requireId(scope), limit).map(row => ({ ...publicInput(row), timestamp: row.admitted_at, offeredEpoch: row.offered_epoch, payload: JSON.parse(row.payload) }));
    },

    permitSegment(scope, target, segment) {
      if (!Number.isSafeInteger(segment) || segment < 1) fail('invalid_segment');
      requireId(target.turnId);
      return tx(() => {
        const row = domain(scope);
        if (!row?.binding || row.epoch !== target.epoch || row.sealed) return 'stale-binding';
        const previous = turn(scope, target.turnId);
        if (row.archive_id && !previous) return 'stale-binding';
        if (previous) {
          if (previous.epoch !== target.epoch || row.active_turn !== target.turnId) return 'inactive-turn';
          if (previous.first_stop !== null) return 'stopping';
          if (segment <= previous.segment) return 'already-permitted';
          if (segment !== previous.segment + 1) return 'out-of-order';
          run('UPDATE stop_turns SET segment = ? WHERE scope = ? AND id = ?', segment, scope, target.turnId);
        } else {
          if (segment !== 1 || row.active_turn !== null) return 'out-of-order';
          run('INSERT INTO stop_turns(scope, id, epoch) VALUES (?, ?, ?)', scope, target.turnId, target.epoch);
          run('UPDATE stop_domains SET active_turn = ? WHERE scope = ?', target.turnId, scope);
        }
        return 'permitted';
      });
    },

    finishTurn(scope, target, outcome) {
      const encoded = encodePayload(outcome);
      return tx(() => {
        const previous = turn(scope, target.turnId);
        if (!previous || previous.epoch !== target.epoch) return 'unknown-turn';
        if (previous.outcome !== null) {
          if (previous.outcome !== encoded) fail('outcome_conflict');
          return 'already-finished';
        }
        // Authenticated late evidence may settle the historical row but must
        // never clear the successor's active turn.
        run('UPDATE stop_turns SET outcome = ? WHERE scope = ? AND id = ?', encoded, scope, target.turnId);
        run('UPDATE stop_domains SET active_turn = NULL WHERE scope = ? AND epoch = ? AND active_turn = ?',
          scope, target.epoch, target.turnId);
        // A turn may refuse its own input before consuming it (ADR-0066 decision 4:
        // a reminder whose owner turn was revoked must not wake anyone). The
        // runtime claims such a reminder under the probe turn and enqueues it
        // under the same id, so lease_turn identifies it here. Settling the row
        // as cancelled is what keeps it from being claimed again: the lease
        // points at a now-existing turn, so claimInput's stale-lease guard no
        // longer protects it and every poll would restart the same refusal.
        // The lease columns stay untouched, matching the stop-cutover UPDATE.
        if (outcome.status === 'cancelled' && outcome.interruptedBy === 'owner_revoked') {
          run("UPDATE stop_inputs SET state = 'cancelled', cancelled_by = 'owner_revoked' WHERE scope = ? AND lease_turn = ? AND lease_epoch = ? AND state = 'pending'",
            scope, target.turnId, target.epoch);
        }
        return 'finished';
      });
    },

    // Claiming reserves FIFO delivery, not authority to publish input. The
    // same runtime can retry its live claim; an expired/replaced lease cannot
    // commit consumption. A retain-policy input is still subject to FIFO.
    claimInput(scope, target, inputId, { leaseMs = 30_000, idle = false } = {}) {
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) fail('invalid_lease_duration');
      requireId(target.turnId);
      return tx(() => {
        const owner = domain(scope);
        const active = currentTurn(scope, target);
        if (owner?.sealed || owner?.archive_id || (!active && !(idle && owner?.binding && owner.epoch === target.epoch
          && owner.active_turn === null && !turn(scope, target.turnId)))) return { result: 'inactive-turn' };
        if (active?.first_stop != null) return { result: 'stopping' };
        const first = get("SELECT * FROM stop_inputs WHERE scope = ? AND state = 'pending' ORDER BY seq LIMIT 1", scope);
        const row = inputId === undefined ? first : input(scope, inputId);
        if (!row || row.state !== 'pending') return { result: row?.state ?? 'unknown-input' };
        if (first.id !== row.id) return { result: 'not-queue-head' };
        if (row.requires_offer && row.offered_epoch !== target.epoch) return { result: 'not-offered' };
        const payload = JSON.parse(row.payload);
        if (active && payload.turn?.startOnly === true) return { result: 'requires-new-turn' };
        let leaseId = row.lease;
        const time = now();
        const sameLease = row.lease_epoch === target.epoch && row.lease_turn === target.turnId && row.lease_until > time;
        if (idle && !sameLease && row.lease_epoch === target.epoch && row.lease_until > time && !turn(scope, row.lease_turn)) {
          return { result: 'leased' };
        }
        if (!sameLease) {
          leaseId = randomUUID();
          run('UPDATE stop_inputs SET lease = ?, lease_turn = ?, lease_epoch = ?, lease_until = ? WHERE scope = ? AND id = ?',
            leaseId, target.turnId, target.epoch, time + leaseMs, scope, row.id);
        }
        return { result: 'claimed', leaseId, inputId: row.id, timestamp: row.admitted_at, payload };
      });
    },

    confirmInput(scope, target, inputId, leaseId) {
      requireId(leaseId);
      return tx(() => {
        const row = input(scope, inputId);
        if (!row || row.state === 'cancelled') return row?.state ?? 'unknown-input';
        if (row.state === 'consumed') {
          // This is historical evidence for the original receipt, never a
          // fresh grant (including after replacement or a missing response).
          return row.lease === leaseId && row.lease_turn === target.turnId && row.lease_epoch === target.epoch
            ? 'already-consumed' : 'stale-lease';
        }
        const active = currentTurn(scope, target);
        const owner = domain(scope);
        if (!active || owner.sealed || owner.archive_id) return 'inactive-turn';
        if (active.first_stop !== null) return 'stopping';
        if (row.lease !== leaseId || row.lease_turn !== target.turnId || row.lease_epoch !== target.epoch
          || !(row.lease_until > now())) return 'stale-lease';
        run("UPDATE stop_inputs SET state = 'consumed' WHERE scope = ? AND id = ?", scope, inputId);
        return 'consumed';
      });
    },

    submitStop(scope, operationId, target, mode = 'manual') {
      if (mode !== 'manual' && mode !== 'turn-only') fail('invalid_stop_mode');
      requireId(operationId);
      requireId(target.turnId);
      if (!Number.isSafeInteger(target.epoch) || target.epoch < 1) fail('invalid_target');
      return tx(() => {
        const prior = operation(requireId(scope), operationId);
        if (prior && (prior.turn !== target.turnId || prior.epoch !== target.epoch || prior.mode !== mode)) fail('stop_operation_conflict');
        if (prior && prior.admission !== 'unconfirmed') return stopReceipt(scope, prior);
        const owner = domain(scope);
        const observed = turn(scope, target.turnId);
        let admission = 'unconfirmed';
        if (observed?.epoch === target.epoch && observed.outcome !== null) admission = 'ended';
        else if (owner && owner.epoch > target.epoch) admission = 'retired';
        else if (!owner?.sealed && !owner?.archive_id && currentTurn(scope, target)) admission = 'accepted';
        const cutoff = admission === 'accepted' && mode === 'manual' ? owner.seq : null;
        if (!prior) {
          run('INSERT INTO stop_operations(scope, id, turn, epoch, admission, cutoff, mode) VALUES (?, ?, ?, ?, ?, ?, ?)',
            scope, operationId, target.turnId, target.epoch, admission, cutoff, mode);
        } else {
          run('UPDATE stop_operations SET admission = ?, cutoff = ? WHERE scope = ? AND id = ?',
            admission, cutoff, scope, operationId);
        }
        if (cutoff !== null) {
          run("UPDATE stop_inputs SET state = 'cancelled', cancelled_by = ? WHERE scope = ? AND seq <= ? AND state = 'pending' AND policy = 'cancel'",
            operationId, scope, cutoff);
        }
        if (admission === 'accepted') {
          run('UPDATE stop_turns SET first_stop = COALESCE(first_stop, ?) WHERE scope = ? AND id = ?', operationId, scope, target.turnId);
        }
        return stopReceipt(scope, operation(scope, operationId));
      });
    },
    // ACP owns one admitted prompt, not whichever turn happens to be active.
    // Pending cancellation and consumed-turn lookup use the same input facts.
    cancelPrompt(scope, inputId, operationId) {
      requireId(operationId);
      const decision = tx(() => {
        const prior = operation(requireId(scope), operationId);
        const row = input(scope, inputId);
        if (!row) return { status: 'unknown' };
        if (prior && (prior.mode !== 'turn-only' || prior.turn !== row.lease_turn || prior.epoch !== row.lease_epoch)) {
          fail('stop_operation_conflict');
        }
        if (row.state === 'consumed') return { target: { epoch: row.lease_epoch, turnId: row.lease_turn } };
        if (row.state === 'pending') {
          run("UPDATE stop_inputs SET state = 'cancelled' WHERE scope = ? AND id = ?", scope, inputId);
        }
        return { status: 'cancelled' };
      });
      if (!decision.target) return decision;
      // Consumption identity is immutable. The stop transaction still decides
      // whether that exact turn ended or was replaced before stop admission.
      return { status: 'turn', receipt: this.submitStop(scope, operationId, decision.target, 'turn-only') };
    },
    readStop(scope, operationId) {
      // Read both the operation and its attached outcome/cancellation facts in one snapshot.
      return tx(() => stopReceipt(requireId(scope), operation(scope, operationId)), false);
    },
    pendingStops(scope) {
      return all(`SELECT op.id, op.epoch, op.turn FROM stop_operations op
        JOIN stop_domains d ON d.scope = op.scope AND d.epoch = op.epoch AND d.active_turn = op.turn
        WHERE op.scope = ? AND op.admission = 'accepted' AND op.handoff IS NULL ORDER BY op.rowid`, requireId(scope))
        .map(row => ({ operationId: row.id, target: { epoch: row.epoch, turnId: row.turn } }));
    },

    // Only the original receiver can attest what it did. Its report may
    // arrive after a terminal report, a joined report, or a rebind; none of
    // those may cause the host to infer or reorder the receiver's decision.
    recordStopHandoff(scope, operationId, target, decision) {
      if (decision !== 'accepted' && decision !== 'joined') fail('invalid_handoff');
      return tx(() => {
        const row = operation(requireId(scope), operationId);
        if (row?.admission !== 'accepted' || row.epoch !== target.epoch || row.turn !== target.turnId) return null;
        if (row.handoff !== null && row.handoff !== decision) fail('handoff_conflict');
        if (row.handoff === null) {
          if (decision === 'accepted' && get("SELECT 1 FROM stop_operations WHERE scope = ? AND turn = ? AND handoff = 'accepted'", scope, row.turn)) {
            fail('handoff_conflict');
          }
          run('UPDATE stop_operations SET handoff = ? WHERE scope = ? AND id = ?', decision, scope, operationId);
        }
        return stopReceipt(scope, operation(scope, operationId));
      });
    },
  };
}
