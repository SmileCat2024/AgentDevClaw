import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// ADR-0063. Trusted Coder host only: the caller resolves the originating
// WorkThread and next execution slot. Do not expose these methods as routes.
// The runtime/WorkThread fencing seam is separate from this storage slice.
const SCHEMA = `
  CREATE TABLE jobs (
    seq INTEGER PRIMARY KEY,
    job_id TEXT NOT NULL UNIQUE,
    recipient_thread_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    target_thread_id TEXT NOT NULL,
    request TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    execution_id TEXT UNIQUE,
    uncertainty TEXT,
    result TEXT,
    UNIQUE (recipient_thread_id, request_key),
    CHECK (state IN ('queued', 'running', 'uncertain', 'completed', 'failed', 'canceled')),
    CHECK ((result IS NOT NULL) = (state IN ('completed', 'failed', 'canceled'))),
    CHECK ((uncertainty IS NOT NULL) = (state = 'uncertain')),
    CHECK (state NOT IN ('running', 'uncertain') OR execution_id IS NOT NULL),
    CHECK (state <> 'queued' OR execution_id IS NULL)
  ) STRICT;
  CREATE UNIQUE INDEX jobs_execution_slot ON jobs(target_thread_id)
    WHERE state IN ('running', 'uncertain');
  CREATE INDEX jobs_queue ON jobs(target_thread_id, seq) WHERE state = 'queued';
  CREATE INDEX jobs_recipient ON jobs(recipient_thread_id, seq) WHERE result IS NOT NULL;
  -- Presence of this row IS the durable acceptance receipt. There is no
  -- independently writable accepted flag on jobs.
  CREATE TABLE job_followups (
    job_id TEXT PRIMARY KEY REFERENCES jobs(job_id)
  ) STRICT;
  -- This is the job protocol's admitted runtime, not a WorkThread head copy.
  CREATE TABLE execution_targets (
    target_thread_id TEXT PRIMARY KEY,
    runtime_identity TEXT NOT NULL
  ) STRICT;
  CREATE TABLE execution_handoffs (
    handoff_id TEXT PRIMARY KEY,
    target_thread_id TEXT NOT NULL REFERENCES execution_targets(target_thread_id),
    job_id TEXT REFERENCES jobs(job_id),
    retired_execution_id TEXT UNIQUE,
    checkpoint TEXT,
    head_transition TEXT,
    predecessor_identity TEXT NOT NULL,
    successor_identity TEXT NOT NULL,
    phase TEXT NOT NULL DEFAULT 'sealed',
    CHECK (phase IN ('sealed', 'activated')),
    CHECK ((job_id IS NULL) = (retired_execution_id IS NULL)),
    CHECK (checkpoint IS NULL OR job_id IS NOT NULL)
  ) STRICT;
  -- Fence the entire slot, including a Coder thread with no active job.
  CREATE UNIQUE INDEX execution_target_fence ON execution_handoffs(target_thread_id) WHERE phase = 'sealed';
  PRAGMA user_version = 1;
`;

const viewSql = `SELECT j.*, f.job_id IS NOT NULL AS accepted
  FROM jobs j LEFT JOIN job_followups f ON f.job_id = j.job_id`;
const terminalStates = new Set(['completed', 'failed', 'canceled']);

class CoderJobLedgerError extends Error {
  constructor(code) {
    super(`Coder job ledger: ${code}`);
    this.code = code;
  }
}

function refuse(code) {
  throw new CoderJobLedgerError(code);
}

function string(value, field, max, { identity = false } = {}) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()
      || value.length > max || (identity && (value !== value.trim() || value.includes('\0')))) {
    refuse(`invalid_${field}`);
  }
  return value;
}

const id = (value, field) => string(value, field, 256, { identity: true });
const text = (value, field) => string(value, field, 1024 * 1024);

function encodeHeadTransition(transition) {
  if (transition === null) return null;
  if (!transition || typeof transition !== 'object') refuse('invalid_head_transition');
  const { fromSessionId, toSessionId, fromGeneration } = transition;
  id(fromSessionId, 'from_session_id');
  id(toSessionId, 'to_session_id');
  if (fromSessionId === toSessionId || !Number.isSafeInteger(fromGeneration) || fromGeneration < 1
      || fromGeneration === Number.MAX_SAFE_INTEGER) refuse('invalid_head_transition');
  return JSON.stringify({ fromSessionId, toSessionId, fromGeneration });
}

function view(row) {
  if (!row) return null;
  return {
    jobId: row.job_id,
    recipientThreadId: row.recipient_thread_id,
    targetThreadId: row.target_thread_id,
    request: JSON.parse(row.request),
    state: row.state,
    uncertainty: row.uncertainty === null ? null : JSON.parse(row.uncertainty),
    result: row.result === null ? null : JSON.parse(row.result),
    delivery: row.result === null ? null : row.accepted ? 'pending_followup' : 'pending_acceptance',
  };
}

/** Open the Coder workspace's ledger. No network, Viewer or runtime dependency. */
export function openCoderJobLedger(coderWorkspaceDir) {
  mkdirSync(coderWorkspaceDir, { recursive: true });
  const db = new DatabaseSync(join(coderWorkspaceDir, 'jobs.db'), { timeout: 1000 });
  function transaction(fn) {
    // Acquire the write lock before reading any authorizing predicate. A
    // process that loses the race must observe the winner or fail closed.
    db.exec('BEGIN IMMEDIATE');
    try {
      const answer = fn();
      db.exec('COMMIT');
      return answer;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
    const version = () => db.prepare('PRAGMA user_version').get().user_version;
    if (version() === 0) transaction(() => { if (version() === 0) db.exec(SCHEMA); });
    if (version() !== 1) refuse('unsupported_schema');

    const byId = db.prepare(`${viewSql} WHERE j.job_id = ?`);
    const required = (jobId) => byId.get(jobId) ?? refuse('unknown_job');
    const byKey = db.prepare('SELECT * FROM jobs WHERE recipient_thread_id = ? AND request_key = ?');
    const insert = db.prepare(`INSERT INTO jobs
      (job_id, recipient_thread_id, request_key, target_thread_id, request) VALUES (?, ?, ?, ?, ?)`);
    const occupied = db.prepare(`SELECT 1 FROM jobs WHERE target_thread_id = ? AND state IN ('running', 'uncertain')`);
    const next = db.prepare(`SELECT job_id FROM jobs WHERE target_thread_id = ? AND state = 'queued' ORDER BY seq LIMIT 1`);
    const grant = db.prepare(`UPDATE jobs SET state = 'running', execution_id = ? WHERE job_id = ?`);
    const setUncertain = db.prepare(`UPDATE jobs SET state = 'uncertain', uncertainty = ? WHERE job_id = ?`);
    const byHandoffId = db.prepare('SELECT * FROM execution_handoffs WHERE handoff_id = ?');
    const byRetiredExecution = db.prepare('SELECT * FROM execution_handoffs WHERE retired_execution_id = ?');
    const target = db.prepare('SELECT runtime_identity FROM execution_targets WHERE target_thread_id = ?');
    const admitTarget = db.prepare(`INSERT INTO execution_targets (target_thread_id, runtime_identity)
      VALUES (?, ?) ON CONFLICT (target_thread_id) DO NOTHING`);
    const advanceTarget = db.prepare('UPDATE execution_targets SET runtime_identity = ? WHERE target_thread_id = ?');
    const targetFence = db.prepare("SELECT * FROM execution_handoffs WHERE target_thread_id = ? AND phase = 'sealed'");
    const retiredIdentity = db.prepare('SELECT 1 FROM execution_handoffs WHERE target_thread_id = ? AND predecessor_identity = ?');
    const insertHandoff = db.prepare(`INSERT INTO execution_handoffs
      (handoff_id, target_thread_id, job_id, retired_execution_id, checkpoint, head_transition, predecessor_identity, successor_identity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const settleHandoff = db.prepare('UPDATE execution_handoffs SET phase = ? WHERE handoff_id = ?');
    const handoffView = (row) => ({
      handoffId: row.handoff_id, targetThreadId: row.target_thread_id, jobId: row.job_id, checkpoint: row.checkpoint,
      predecessorIdentity: row.predecessor_identity, successorIdentity: row.successor_identity, phase: row.phase,
      ...(row.head_transition === null ? {} : { headTransition: JSON.parse(row.head_transition) }),
    });
    const publish = db.prepare('UPDATE jobs SET state = ?, uncertainty = NULL, result = ? WHERE job_id = ?');
    const accept = db.prepare('INSERT INTO job_followups (job_id) VALUES (?) ON CONFLICT (job_id) DO NOTHING');
    const pending = db.prepare(`${viewSql} WHERE j.recipient_thread_id = ? AND j.result IS NOT NULL
      AND f.job_id IS NULL ORDER BY j.seq`);
    const followups = db.prepare(`${viewSql} WHERE j.recipient_thread_id = ? AND f.job_id IS NOT NULL ORDER BY j.seq`);
    const active = db.prepare(`${viewSql} WHERE j.target_thread_id = ? AND j.state IN ('running', 'uncertain')`);
    const inspect = db.prepare(`SELECT j.*, t.target_thread_id AS inspected_target_id, t.runtime_identity,
        h.job_id AS handoff_job_id, h.handoff_id, h.checkpoint, h.head_transition,
        h.predecessor_identity, h.successor_identity, h.phase, 0 AS accepted
      FROM execution_targets t
      LEFT JOIN jobs j ON j.target_thread_id = t.target_thread_id AND j.state IN ('running', 'uncertain')
      LEFT JOIN execution_handoffs h ON h.target_thread_id = t.target_thread_id AND h.phase = 'sealed'
      WHERE t.target_thread_id = ?`);

    return Object.freeze({
      close: () => db.close(),
      get: (jobId) => view(byId.get(id(jobId, 'job_id'))),
      pendingAcceptance: (recipientThreadId) => pending.all(id(recipientThreadId, 'recipient_thread_id')).map(view),
      pendingFollowups: (recipientThreadId) => followups.all(id(recipientThreadId, 'recipient_thread_id')).map(view),
      activeExecution: (targetThreadId) => view(active.get(id(targetThreadId, 'target_thread_id'))),
      // Host-only recovery lookup. This observes a grant; it must not be used
      // to start or restart execution. Model/UI queries use activeExecution/get.
      inspectExecution(targetThreadId) {
        const row = inspect.get(id(targetThreadId, 'target_thread_id'));
        if (!row) return null;
        return { runtimeIdentity: row.runtime_identity, job: row.job_id === null ? null : view(row),
          executionId: row.execution_id,
          handoff: row.handoff_id ? handoffView({ ...row, target_thread_id: row.inspected_target_id, job_id: row.handoff_job_id }) : null };
      },
      getExecutionHandoff(handoffId) {
        const row = byHandoffId.get(id(handoffId, 'handoff_id'));
        return row ? handoffView(row) : null;
      },

      submit({ recipientThreadId, requestKey, targetThreadId, instruction }) {
        id(recipientThreadId, 'recipient_thread_id');
        id(requestKey, 'request_key');
        id(targetThreadId, 'target_thread_id');
        // Explicit, fixed-order payload; preserve the instruction verbatim.
        const request = JSON.stringify({ instruction: text(instruction, 'instruction') });
        return transaction(() => {
          const existing = byKey.get(recipientThreadId, requestKey);
          if (existing) {
            if (existing.target_thread_id !== targetThreadId || existing.request !== request) refuse('request_conflict');
            return { jobId: existing.job_id, duplicate: true };
          }
          const jobId = randomUUID();
          insert.run(jobId, recipientThreadId, requestKey, targetThreadId, request);
          return { jobId, duplicate: false };
        });
      },

      admitExecutionTarget({ targetThreadId, runtimeIdentity }) {
        id(targetThreadId, 'target_thread_id');
        id(runtimeIdentity, 'runtime_identity');
        return transaction(() => {
          admitTarget.run(targetThreadId, runtimeIdentity);
          if (target.get(targetThreadId).runtime_identity !== runtimeIdentity) refuse('stale_target');
        });
      },

      claimNext({ targetThreadId, runtimeIdentity }) {
        id(targetThreadId, 'target_thread_id');
        id(runtimeIdentity, 'runtime_identity');
        return transaction(() => {
          if (target.get(targetThreadId)?.runtime_identity !== runtimeIdentity) refuse('stale_target');
          if (targetFence.get(targetThreadId) || occupied.get(targetThreadId)) return null;
          const candidate = next.get(targetThreadId);
          if (!candidate) return null;
          const executionId = randomUUID();
          grant.run(executionId, candidate.job_id);
          // This is a one-shot grant, not a lookup that reissues execution
          // permission after an ambiguous response.
          return { job: view(required(candidate.job_id)), executionId };
        });
      },

      // Storage half of the handoff. Only the host may supply the stopped
      // checkpoint and the expected successor identity. READY alone is not evidence.
      sealExecutionHandoff({ targetThreadId, predecessorIdentity, jobId = null, executionId = null,
        handoffId, checkpoint = null, successorIdentity, headTransition = null }) {
        const transition = encodeHeadTransition(headTransition);
        id(targetThreadId, 'target_thread_id');
        id(predecessorIdentity, 'predecessor_identity');
        id(handoffId, 'handoff_id');
        id(successorIdentity, 'successor_identity');
        if (jobId !== null) {
          id(jobId, 'job_id');
          id(executionId, 'execution_id');
          if (checkpoint !== null) id(checkpoint, 'checkpoint');
        } else if (executionId !== null || checkpoint !== null) refuse('invalid_handoff');
        return transaction(() => {
          const previous = byHandoffId.get(handoffId);
          if (previous) {
            if (previous.target_thread_id !== targetThreadId || previous.predecessor_identity !== predecessorIdentity
                || previous.job_id !== jobId || previous.retired_execution_id !== executionId
                || previous.checkpoint !== checkpoint || previous.head_transition !== transition
                || previous.successor_identity !== successorIdentity) {
              refuse('handoff_conflict');
            }
            return handoffView(previous);
          }
          if (target.get(targetThreadId)?.runtime_identity !== predecessorIdentity) refuse('stale_target');
          if (targetFence.get(targetThreadId)) refuse('execution_sealed');
          if (predecessorIdentity === successorIdentity || retiredIdentity.get(targetThreadId, successorIdentity)) {
            refuse('stale_successor');
          }
          if (jobId !== null) {
            const row = required(jobId);
            if (row.target_thread_id !== targetThreadId || row.execution_id !== executionId) refuse('stale_execution');
            if (row.state !== 'running') refuse('execution_not_running');
          } else if (active.get(targetThreadId)?.state === 'running') refuse('execution_slot_busy');
          insertHandoff.run(handoffId, targetThreadId, jobId, executionId, checkpoint, transition, predecessorIdentity, successorIdentity);
          if (jobId !== null && checkpoint === null) {
            setUncertain.run(JSON.stringify('handoff_without_verified_checkpoint'), jobId);
          }
          return handoffView(byHandoffId.get(handoffId));
        });
      },

      // Caller must attest the matching identity AFTER the WorkThread commit.
      // Reading a completed handoff is safe; repeating a grant is not.
      activateExecutionHandoff({ handoffId, committedIdentity, committedHead = null }) {
        id(handoffId, 'handoff_id');
        id(committedIdentity, 'committed_identity');
        return transaction(() => {
          const handoff = byHandoffId.get(handoffId) ?? refuse('unknown_handoff');
          if (handoff.successor_identity !== committedIdentity) refuse('handoff_identity_mismatch');
          if (handoff.head_transition !== null) {
            const expected = JSON.parse(handoff.head_transition);
            if (committedHead?.sessionId !== expected.toSessionId
                || committedHead?.generation !== expected.fromGeneration + 1) refuse('handoff_head_mismatch');
          }
          if (handoff.phase !== 'sealed') return { handoff: handoffView(handoff), grant: null };
          if (target.get(handoff.target_thread_id)?.runtime_identity !== handoff.predecessor_identity) refuse('stale_target');
          let nextGrant = null;
          if (handoff.job_id !== null) {
            const row = required(handoff.job_id);
            if (row.state === 'running' && row.execution_id === handoff.retired_execution_id) {
              const executionId = randomUUID();
              grant.run(executionId, handoff.job_id);
              nextGrant = { job: view(required(handoff.job_id)), executionId };
            } else if (row.state !== 'uncertain' && row.result === null) refuse('stale_execution');
          }
          advanceTarget.run(committedIdentity, handoff.target_thread_id);
          settleHandoff.run('activated', handoffId);
          return { handoff: handoffView(byHandoffId.get(handoffId)), grant: nextGrant };
        });
      },

      markExecutionUncertain({ jobId, executionId, reason }) {
        id(jobId, 'job_id');
        id(executionId, 'execution_id');
        const uncertainty = JSON.stringify(text(reason, 'reason'));
        return transaction(() => {
          const row = required(jobId);
          if (row.execution_id !== executionId) refuse('stale_execution');
          if (row.state === 'uncertain' && row.uncertainty === uncertainty) return view(row);
          if (row.state !== 'running') refuse('execution_not_running');
          setUncertain.run(uncertainty, jobId);
          // A job becoming uncertain does not release the thread fence.
          return view(required(jobId));
        });
      },

      finish({ jobId, executionId, outcome, report }) {
        id(jobId, 'job_id');
        id(executionId, 'execution_id');
        if (!terminalStates.has(outcome)) refuse('invalid_outcome');
        const payload = { outcome, report: text(report, 'report') };
        const result = JSON.stringify(payload);
        return transaction(() => {
          const row = required(jobId);
          if (row.execution_id !== executionId) refuse('stale_execution');
          if (row.result !== null) {
            if (row.result !== result) refuse('result_conflict');
          } else {
            if (row.state !== 'running') refuse('execution_not_running');
            if (byRetiredExecution.get(executionId)) refuse('execution_sealed');
            publish.run(outcome, result, jobId);
          }
          return { jobId, result: payload };
        });
      },

      // Host administration only. The caller authenticates the operator and
      // checks their evidence. Its account of the review is stored with the result.
      resolveExecution({ jobId, operatorId, outcome, report, evidence }) {
        id(jobId, 'job_id');
        id(operatorId, 'operator_id');
        if (!terminalStates.has(outcome)) refuse('invalid_outcome');
        const payload = {
          outcome, report: text(report, 'report'),
          review: { operatorId, evidence: text(evidence, 'evidence') },
        };
        return transaction(() => {
          const row = required(jobId);
          if (row.result !== null) {
            const existing = JSON.parse(row.result);
            if (!existing.review || existing.outcome !== payload.outcome || existing.report !== payload.report
                || existing.review.operatorId !== operatorId || existing.review.evidence !== payload.review.evidence) {
              refuse('result_conflict');
            }
            return { jobId, result: existing };
          }
          if (row.state !== 'uncertain') refuse('execution_not_uncertain');
          // Preserve the original uncertainty in the audit, clear the live
          // uncertainty only in the same transaction as the terminal result.
          payload.review.originalReason = JSON.parse(row.uncertainty);
          publish.run(outcome, JSON.stringify(payload), jobId);
          return { jobId, result: payload };
        });
      },

      cancelQueued({ jobId, recipientThreadId, report }) {
        id(jobId, 'job_id');
        id(recipientThreadId, 'recipient_thread_id');
        const payload = { outcome: 'canceled', report: text(report, 'report') };
        const result = JSON.stringify(payload);
        return transaction(() => {
          const row = required(jobId);
          if (row.recipient_thread_id !== recipientThreadId) refuse('wrong_recipient');
          if (row.state === 'queued') publish.run('canceled', result, jobId);
          else if (row.execution_id !== null || row.result !== result) refuse('job_not_queued');
          return { jobId, result: payload };
        });
      },

      // J1 tests the storage primitive. Before wiring this to a host in J3,
      // the same transaction must also check a persisted current receiver grant.
      acceptResult({ jobId, recipientThreadId }) {
        id(jobId, 'job_id');
        id(recipientThreadId, 'recipient_thread_id');
        return transaction(() => {
          const row = required(jobId);
          if (row.recipient_thread_id !== recipientThreadId) refuse('wrong_recipient');
          if (row.result === null) refuse('result_not_published');
          accept.run(jobId);
          return view(required(jobId));
        });
      },
    });
  } catch (error) {
    db.close();
    throw error;
  }
}
