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

// Migrate the original receipt rows in place: all were accepted but not started.
const FOLLOWUP_SCHEMA = `
  CREATE UNIQUE INDEX jobs_recipient_identity ON jobs(job_id, recipient_thread_id);
  ALTER TABLE job_followups RENAME TO legacy_job_followups;
  CREATE TABLE job_followups (
    job_id TEXT PRIMARY KEY,
    recipient_thread_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    grant_id TEXT UNIQUE,
    owner TEXT,
    reason TEXT,
    FOREIGN KEY (job_id, recipient_thread_id) REFERENCES jobs(job_id, recipient_thread_id),
    CHECK (state IN ('pending', 'running', 'processed', 'uncertain')),
    CHECK ((state = 'pending') = (grant_id IS NULL)),
    CHECK ((state = 'pending') = (owner IS NULL)),
    CHECK ((state = 'uncertain') = (reason IS NOT NULL))
  ) STRICT;
  INSERT INTO job_followups (job_id, recipient_thread_id)
    SELECT j.job_id, j.recipient_thread_id FROM jobs j JOIN legacy_job_followups f USING (job_id);
  DROP TABLE legacy_job_followups;
  CREATE TABLE recipient_heads (
    thread_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    session_id TEXT NOT NULL,
    runtime_identity TEXT
  ) STRICT;
  CREATE UNIQUE INDEX followup_slot ON job_followups(recipient_thread_id) WHERE state = 'running';
  CREATE INDEX followup_pending ON job_followups(recipient_thread_id) WHERE state = 'pending';
  PRAGMA user_version = 2;
`;
const RECIPIENT_FENCE_SCHEMA = `
  ALTER TABLE recipient_heads ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1));
  PRAGMA user_version = 3;
`;

const FOLLOWUP_REVIEW_SCHEMA = `
  ALTER TABLE job_followups ADD COLUMN review TEXT CHECK (review IS NULL OR state = 'processed');
  PRAGMA user_version = 4;
`;

const EXECUTION_REPORT_SCHEMA = `
  CREATE TABLE execution_reports (
    execution_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(job_id),
    payload TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version = 5;
`;

const JOB_CONTROL_SCHEMA = `
  ALTER TABLE jobs ADD COLUMN prior_job_id TEXT REFERENCES jobs(job_id);
  ALTER TABLE jobs ADD COLUMN cancellation_reason TEXT;
  CREATE TABLE execution_checkpoints (
    execution_id TEXT PRIMARY KEY,
    source_session_id TEXT NOT NULL,
    source_generation INTEGER NOT NULL,
    checkpoint TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE execution_review_notices (
    job_id TEXT PRIMARY KEY REFERENCES jobs(job_id),
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'processed', 'uncertain')),
    grant_id TEXT UNIQUE,
    owner TEXT
  ) STRICT;
  INSERT INTO execution_review_notices (job_id) SELECT job_id FROM jobs WHERE state = 'uncertain';
  CREATE TRIGGER record_execution_review_notice AFTER UPDATE OF state ON jobs
    WHEN NEW.state = 'uncertain' AND OLD.state <> 'uncertain'
    BEGIN INSERT INTO execution_review_notices (job_id) VALUES (NEW.job_id) ON CONFLICT DO NOTHING; END;
  PRAGMA user_version = 6;
`;

// observed: whether the sender waits for this job's result. Default dispatch
// sets it, `--dispatch-only` clears it, `watch` sets it. Notification does not
// depend on it: every published result and every stop notice is owed to the
// recipient thread. It only steers the suspension decision and the panel.
const OBSERVATION_SCHEMA = `
  ALTER TABLE jobs ADD COLUMN observed INTEGER NOT NULL DEFAULT 1 CHECK (observed IN (0, 1));
  ALTER TABLE execution_review_notices RENAME TO execution_stop_notices;
  CREATE INDEX jobs_dispatch_lookup ON jobs(recipient_thread_id, target_thread_id, seq);
  PRAGMA user_version = 7;
`;

const UNIFIED_OUTCOME_SCHEMA = `
  CREATE TABLE jobs_v8 (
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
    prior_job_id TEXT REFERENCES jobs(job_id),
    cancellation_reason TEXT,
    observed INTEGER NOT NULL DEFAULT 1 CHECK (observed IN (0, 1)),
    execution_review TEXT,
    UNIQUE (recipient_thread_id, request_key),
    CHECK (state IN ('queued', 'running', 'uncertain', 'interrupted', 'completed', 'failed', 'canceled')),
    CHECK ((result IS NOT NULL) = (state NOT IN ('queued', 'running'))),
    CHECK ((uncertainty IS NOT NULL) = (state IN ('uncertain', 'interrupted'))),
    CHECK ((execution_review IS NOT NULL) = (state = 'interrupted')),
    CHECK (state NOT IN ('running', 'uncertain', 'interrupted') OR execution_id IS NOT NULL),
    CHECK (state <> 'queued' OR execution_id IS NULL)
  ) STRICT;
  INSERT INTO jobs_v8 (seq, job_id, recipient_thread_id, request_key, target_thread_id, request,
    state, execution_id, uncertainty, result, prior_job_id, cancellation_reason, observed)
    SELECT seq, job_id, recipient_thread_id, request_key, target_thread_id, request,
      state, execution_id, uncertainty,
      CASE WHEN state = 'uncertain' THEN json_object('outcome', 'interrupted',
        'report', '执行已中断，无法确认完成。请核对工作现场，不要直接重发。', 'reason', json_extract(uncertainty, '$'))
        ELSE result END, prior_job_id, cancellation_reason, observed FROM jobs;
  INSERT INTO job_followups (job_id, recipient_thread_id, state, grant_id, owner, reason)
    SELECT j.job_id, j.recipient_thread_id, CASE WHEN n.state = 'processed' THEN 'processed' ELSE 'uncertain' END,
      n.grant_id, n.owner, CASE WHEN n.state <> 'processed' THEN 'legacy_stop_delivery_unconfirmed' END
    FROM execution_stop_notices n JOIN jobs j USING (job_id)
    WHERE j.state = 'uncertain' AND n.state <> 'pending';
  DROP TRIGGER record_execution_review_notice;
  DROP TABLE execution_stop_notices;
  DROP TABLE jobs;
  ALTER TABLE jobs_v8 RENAME TO jobs;
  CREATE UNIQUE INDEX jobs_execution_slot ON jobs(target_thread_id) WHERE state IN ('running', 'uncertain');
  CREATE INDEX jobs_queue ON jobs(target_thread_id, seq) WHERE state = 'queued';
  CREATE INDEX jobs_recipient ON jobs(recipient_thread_id, seq) WHERE result IS NOT NULL;
  CREATE UNIQUE INDEX jobs_recipient_identity ON jobs(job_id, recipient_thread_id);
  CREATE INDEX jobs_dispatch_lookup ON jobs(recipient_thread_id, target_thread_id, seq);
  PRAGMA user_version = 8;
`;

// ADR-0063 2026-12-05 第二批：向同一目标线程再次派发时，若发起线程在该目标
// 上还有一张未结束的自有工单，这条指令是它的追加指令，不新建工单。追加指令
// 没有独立的结算状态：工单结果覆盖原指令与已并入的追加指令（§1「追加指令」）。
// mode 记录受理时的生效方式——'batch' 随工单下发，'input' 经会话输入队列并入。
const SUPPLEMENT_SCHEMA = `
  CREATE TABLE job_supplements (
    seq INTEGER PRIMARY KEY,
    supplement_id TEXT NOT NULL UNIQUE,
    job_id TEXT NOT NULL REFERENCES jobs(job_id),
    recipient_thread_id TEXT NOT NULL,
    request_key TEXT NOT NULL,
    target_thread_id TEXT NOT NULL,
    instruction TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('batch', 'input')),
    UNIQUE (recipient_thread_id, request_key)
  ) STRICT;
  CREATE INDEX job_supplements_job ON job_supplements(job_id, seq);
  PRAGMA user_version = 9;
`;
// A published interruption and an unconfirmed exit are different facts.
const EXECUTION_DRAIN_SCHEMA = `
  CREATE TABLE execution_drains (
    target_thread_id TEXT PRIMARY KEY,
    execution_id TEXT NOT NULL UNIQUE,
    runtime_identity TEXT
  ) STRICT;
  INSERT INTO execution_drains (target_thread_id, execution_id, runtime_identity)
    SELECT j.target_thread_id, j.execution_id, h.predecessor_identity
    FROM jobs j LEFT JOIN execution_handoffs h ON h.retired_execution_id = j.execution_id
    WHERE j.state = 'uncertain';
  -- A v9 slot could be rebound without recording the interrupted grant in
  -- execution_handoffs. Never attribute such a grant to the replacement.
  CREATE TABLE execution_exit_proofs (
    execution_id TEXT PRIMARY KEY,
    target_thread_id TEXT NOT NULL,
    runtime_identity TEXT NOT NULL
  ) STRICT;
  CREATE TABLE execution_stop_attestations (
    execution_id TEXT PRIMARY KEY,
    operator_id TEXT NOT NULL,
    evidence TEXT NOT NULL
  ) STRICT;
  DROP INDEX jobs_execution_slot;
  CREATE UNIQUE INDEX jobs_execution_slot ON jobs(target_thread_id) WHERE state = 'running';
  PRAGMA user_version = 10;
`;
const viewSql = `SELECT j.*, f.state AS followup_state, f.reason AS followup_reason, f.review AS followup_review,
    f.grant_id AS followup_grant_id, f.owner AS followup_owner, f.job_id IS NOT NULL AS accepted,
    r.payload AS registered_report
  FROM jobs j LEFT JOIN job_followups f ON f.job_id = j.job_id
    LEFT JOIN execution_reports r ON r.execution_id = j.execution_id AND r.job_id = j.job_id`;
const terminalStates = new Set(['completed', 'failed', 'canceled']);
const archiveCancellationResult = JSON.stringify({ outcome: 'canceled', report: '目标线程已归档，尚未开始的指令已取消。' });

export class CoderJobLedgerError extends Error {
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

function deliveryState(hasResult, state, review) {
  if (!hasResult) return null;
  if (review) return 'followup_reviewed';
  if (!state) return 'pending_acceptance';
  return state === 'pending' ? 'pending_followup' : `followup_${state}`;
}

function view(row) {
  if (!row) return null;
  const { originalReason = row.followup_reason, ...review } = JSON.parse(row.followup_review ?? '{}');
  return {
    jobId: row.job_id,
    recipientThreadId: row.recipient_thread_id,
    targetThreadId: row.target_thread_id,
    request: JSON.parse(row.request),
    state: row.state,
    ...(row.prior_job_id ? { priorJobId: row.prior_job_id } : {}),
    ...(row.cancellation_reason ? { cancellationReason: row.cancellation_reason } : {}),
    uncertainty: row.uncertainty === null ? null : JSON.parse(row.uncertainty),
    result: JSON.parse(row.result ?? 'null'),
    ...(row.execution_review ? { executionReview: JSON.parse(row.execution_review) } : {}),
    ...(row.registered_report && row.state === 'uncertain' ? { registeredReport: JSON.parse(row.registered_report) } : {}),
    delivery: deliveryState(row.result !== null, row.followup_state, row.followup_review),
    ...(originalReason ? { followupReason: originalReason } : {}),
    ...(row.followup_review ? { followupReview: review } : {}),
  };
}

/** Open the Coder workspace's ledger. No network, Viewer or runtime dependency. */
export function openCoderJobLedger(coderWorkspaceDir, { migrate = true } = {}) {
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
    if (migrate) {
      if (version() === 0) transaction(() => { if (version() === 0) db.exec(SCHEMA); });
      if (version() === 1) transaction(() => { if (version() === 1) db.exec(FOLLOWUP_SCHEMA); });
      if (version() === 2) transaction(() => { if (version() === 2) db.exec(RECIPIENT_FENCE_SCHEMA); });
      if (version() === 3) transaction(() => { if (version() === 3) db.exec(FOLLOWUP_REVIEW_SCHEMA); });
      if (version() === 4) transaction(() => { if (version() === 4) db.exec(EXECUTION_REPORT_SCHEMA); });
      if (version() === 5) transaction(() => { if (version() === 5) db.exec(JOB_CONTROL_SCHEMA); });
      if (version() === 6) transaction(() => { if (version() === 6) db.exec(OBSERVATION_SCHEMA); });
      if (version() === 7) {
        // Rebuild the parent table without cascading into its dependent tables.
        db.exec('PRAGMA foreign_keys = OFF');
        try {
          transaction(() => {
            if (version() !== 7) return;
            db.exec(UNIFIED_OUTCOME_SCHEMA);
            if (db.prepare('PRAGMA foreign_key_check').get()) refuse('migration_foreign_key_violation');
          });
        } finally { db.exec('PRAGMA foreign_keys = ON'); }
      }
      if (version() === 8) transaction(() => { if (version() === 8) db.exec(SUPPLEMENT_SCHEMA); });
      if (version() === 9) transaction(() => { if (version() === 9) db.exec(EXECUTION_DRAIN_SCHEMA); });
    }
    if (version() !== 10) refuse('unsupported_schema');

    const byId = db.prepare(`${viewSql} WHERE j.job_id = ?`);
    const required = (jobId) => byId.get(jobId) ?? refuse('unknown_job');
    const byKey = db.prepare('SELECT * FROM jobs WHERE recipient_thread_id = ? AND request_key = ?');
    function dispatchRequest({ recipientThreadId, requestKey, targetThreadId, instruction, priorJobId = null }) {
      if (priorJobId !== null) id(priorJobId, 'prior_job_id');
      id(recipientThreadId, 'recipient_thread_id');
      id(requestKey, 'request_key');
      id(targetThreadId, 'target_thread_id');
      return JSON.stringify({ instruction: text(instruction, 'instruction') });
    }
    function submittedJob({ recipientThreadId, requestKey, targetThreadId, priorJobId = null }, request) {
      const existing = byKey.get(recipientThreadId, requestKey);
      if (!existing) return null;
      if (existing.target_thread_id !== targetThreadId || existing.request !== request
          || existing.prior_job_id !== priorJobId) refuse('request_conflict');
      return { jobId: existing.job_id, duplicate: true };
    }
    // 追加指令沿用工单的幂等规则：同键同内容返回原回执，同键异内容冲突。
    // 回执形状与首次受理一致（`{ appended: … }`），重试不会变成新工单。
    function submittedSupplement({ recipientThreadId, requestKey, targetThreadId, priorJobId = null }, instruction) {
      const existing = supplementByKey.get(recipientThreadId, requestKey);
      if (!existing) return null;
      // 追加指令没有原单关联，带 priorJobId 的同键请求只能是另一个请求。
      if (priorJobId !== null || existing.target_thread_id !== targetThreadId
          || existing.instruction !== instruction) refuse('request_conflict');
      return { appended: { supplementId: existing.supplement_id, jobId: existing.job_id,
        mode: existing.mode, duplicate: true } };
    }
    const insert = db.prepare(`INSERT INTO jobs
      (job_id, recipient_thread_id, request_key, target_thread_id, request, prior_job_id, observed) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const lastDispatch = db.prepare(`${viewSql} WHERE j.recipient_thread_id = ? AND j.target_thread_id = ? ORDER BY j.seq DESC LIMIT 1`);
    const supplementByKey = db.prepare('SELECT * FROM job_supplements WHERE recipient_thread_id = ? AND request_key = ?');
    const insertSupplement = db.prepare(`INSERT INTO job_supplements
      (supplement_id, job_id, recipient_thread_id, request_key, target_thread_id, instruction, mode)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const batchedByJob = db.prepare(`SELECT supplement_id, instruction FROM job_supplements
      WHERE job_id = ? AND mode = 'batch' ORDER BY seq`);
    const observeJob = db.prepare('UPDATE jobs SET observed = 1 WHERE job_id = ?');
    const requestCancellation = db.prepare('UPDATE jobs SET cancellation_reason = ? WHERE job_id = ?');
    const checkpointByExecution = db.prepare('SELECT * FROM execution_checkpoints WHERE execution_id = ?');
    const insertCheckpoint = db.prepare('INSERT INTO execution_checkpoints VALUES (?, ?, ?, ?)');
    const drain = db.prepare('SELECT * FROM execution_drains WHERE target_thread_id = ?');
    const insertDrain = db.prepare('INSERT INTO execution_drains VALUES (?, ?, ?)');
    const clearDrain = db.prepare(`DELETE FROM execution_drains
      WHERE target_thread_id = ? AND execution_id = ? AND runtime_identity IS ?`);
    const saveExit = db.prepare('INSERT OR IGNORE INTO execution_exit_proofs VALUES (?, ?, ?)');
    const consumeExit = db.prepare(`DELETE FROM execution_exit_proofs
      WHERE execution_id = ? AND target_thread_id = ? AND runtime_identity = ?`);
    const forgetExit = db.prepare('DELETE FROM execution_exit_proofs WHERE execution_id = ?');
    const exitProof = db.prepare(`SELECT 1 FROM execution_exit_proofs
      WHERE execution_id = ? AND target_thread_id = ? AND runtime_identity = ?`);
    const attestExit = db.prepare('INSERT INTO execution_stop_attestations VALUES (?, ?, ?)');
    const stopAttestation = db.prepare('SELECT operator_id, evidence FROM execution_stop_attestations WHERE execution_id = ?');
    const next = db.prepare(`SELECT job_id FROM jobs WHERE target_thread_id = ? AND state = 'queued' ORDER BY seq LIMIT 1`);
    const cancelTargetQueue = db.prepare(`UPDATE jobs SET state = 'canceled', result = ? WHERE target_thread_id = ? AND state = 'queued'`);
    const grant = db.prepare(`UPDATE jobs SET state = 'running', execution_id = ? WHERE job_id = ?`);
    const interrupt = db.prepare(`UPDATE jobs SET state = 'uncertain', uncertainty = ?, result = ? WHERE job_id = ? AND state = 'running'`);
    const recordExecutionReview = db.prepare(`UPDATE jobs SET state = 'interrupted', execution_review = ? WHERE job_id = ?`);
    function setUncertain(reason, jobId) {
      const payload = { outcome: 'interrupted', report: '执行已中断，无法确认完成。请核对工作现场，不要直接重发。', reason };
      const row = required(jobId);
      if (interrupt.run(JSON.stringify(reason), JSON.stringify(payload), jobId).changes) {
        const runtimeIdentity = target.get(row.target_thread_id).runtime_identity;
        if (!consumeExit.run(row.execution_id, row.target_thread_id, runtimeIdentity).changes) {
          insertDrain.run(row.target_thread_id, row.execution_id, runtimeIdentity);
        }
      }
    }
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
    const byTargetJob = db.prepare('SELECT 1 FROM jobs WHERE target_thread_id = ? LIMIT 1');
    const targetCounts = db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE state = 'queued') AS pending,
      COUNT(*) FILTER (WHERE state = 'running') AS running, COUNT(*) FILTER (WHERE state = 'uncertain') AS interrupted
      FROM jobs WHERE target_thread_id = ?`);
    const workTargets = db.prepare(`SELECT target_thread_id FROM jobs WHERE state IN ('queued', 'running')
      UNION SELECT target_thread_id FROM execution_handoffs WHERE phase = 'sealed'
      UNION SELECT target_thread_id FROM execution_drains
      ORDER BY target_thread_id`);
    const handoffView = (row) => ({
      handoffId: row.handoff_id, targetThreadId: row.target_thread_id, jobId: row.job_id, checkpoint: row.checkpoint,
      predecessorIdentity: row.predecessor_identity, successorIdentity: row.successor_identity, phase: row.phase,
      ...(row.head_transition === null ? {} : { headTransition: JSON.parse(row.head_transition) }),
    });
    const publish = db.prepare('UPDATE jobs SET state = ?, uncertainty = NULL, result = ? WHERE job_id = ?');
    const insertReport = db.prepare('INSERT INTO execution_reports (execution_id, job_id, payload) VALUES (?, ?, ?)');
    const allReports = db.prepare('SELECT execution_id, payload FROM execution_reports WHERE job_id = ? ORDER BY rowid');
    // 可发布 = 仍在运行且未被交接退役。检查点不是封存：它只是「接管前已
    // 核对过现场」的证据（ADR-0063 §1），记录之后执行照样要能收尾。把检查点
    // 当封存会让一次成功的 checkpoint 之后所有 finish / 取消 / 报告登记全部
    // 被拒，执行槽永久占用且没有自动出路。
    function assertPublishable(row) {
      if (row.state !== 'running') refuse('execution_not_running');
      if (byRetiredExecution.get(row.execution_id)) refuse('execution_sealed');
    }
    function validateExecution(jobId, executionId) {
      id(jobId, 'job_id');
      id(executionId, 'execution_id');
      const row = required(jobId);
      if (row.execution_id !== executionId) refuse('stale_execution');
      return row;
    }
    function publishResult(row, result) {
      if (row.result !== null) {
        if (row.result !== result) refuse('result_conflict');
      } else {
        assertPublishable(row);
        publish.run(JSON.parse(result).outcome, result, row.job_id);
        forgetExit.run(row.execution_id);
      }
      return { jobId: row.job_id, result: JSON.parse(result) };
    }
    // Every published result is owed to its recipient thread, however it was
    // dispatched. `--dispatch-only` only means the sender does not wait for it.
    const accept = db.prepare(`INSERT INTO job_followups (job_id, recipient_thread_id)
      SELECT j.job_id, j.recipient_thread_id FROM jobs j LEFT JOIN job_followups f USING(job_id)
       WHERE j.recipient_thread_id = ? AND j.result IS NOT NULL AND f.job_id IS NULL`);
    const recipientHead = db.prepare('SELECT * FROM recipient_heads WHERE thread_id = ?');
    const setRecipientHead = db.prepare(`INSERT INTO recipient_heads (thread_id, session_id, generation, runtime_identity, sealed)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET session_id = excluded.session_id,
      generation = excluded.generation, runtime_identity = excluded.runtime_identity, sealed = excluded.sealed`);
    const runningFollowup = db.prepare(`${viewSql} WHERE f.recipient_thread_id = ? AND f.state = 'running'`);
    const nextFollowup = db.prepare(`${viewSql} WHERE f.recipient_thread_id = ? AND f.state = 'pending' ORDER BY j.seq LIMIT 1`);
    const startFollowup = db.prepare("UPDATE job_followups SET state = 'running', grant_id = ?, owner = ? WHERE job_id = ?");
    const settleFollowup = db.prepare('UPDATE job_followups SET state = ?, reason = ? WHERE job_id = ?');
    const requeueFollowupRow = db.prepare("UPDATE job_followups SET state = 'pending', grant_id = NULL, owner = NULL WHERE job_id = ?");
    const reviewFollowup = db.prepare("UPDATE job_followups SET state = 'processed', reason = NULL, review = ? WHERE job_id = ?");
    const reviewRows = db.prepare(`SELECT j.job_id, j.target_thread_id, j.recipient_thread_id, j.state,
      f.state AS followup_state, f.reason AS followup_reason, j.result IS NOT NULL AS has_result, j.uncertainty
      FROM jobs j LEFT JOIN job_followups f USING(job_id)
      WHERE j.state = 'uncertain' OR f.state = 'uncertain' ORDER BY j.seq`);
    const recipientWork = db.prepare(`SELECT DISTINCT j.recipient_thread_id FROM jobs j LEFT JOIN job_followups f USING(job_id)
      WHERE j.result IS NOT NULL AND (f.job_id IS NULL OR f.state IN ('pending', 'running'))
      ORDER BY j.recipient_thread_id`);
    // A thread cannot be deleted while a job still owes it a notification, or
    // will owe one when it completes: the delivery loop would otherwise keep
    // a recipient that no longer exists. This is the same criterion
    // deliveryWorkRecipients uses. A job without a result also keeps its
    // target thread: work is in flight there.
    const blocksDeletion = db.prepare(`SELECT 1 FROM jobs j LEFT JOIN job_followups f USING(job_id)
      WHERE (j.recipient_thread_id = ?
          AND (j.result IS NULL OR f.job_id IS NULL OR f.state <> 'processed'))
         OR (j.target_thread_id = ? AND j.state IN ('queued', 'running')) LIMIT 1`);
    function checkRecipient({ recipientThreadId, sessionId, generation }, runtimeIdentity) {
      id(recipientThreadId, 'recipient_thread_id');
      const head = recipientHead.get(recipientThreadId);
      if (!head || head.session_id !== sessionId || head.generation !== generation
          || (runtimeIdentity !== undefined && head.runtime_identity !== runtimeIdentity)) refuse('stale_recipient');
      if (head.sealed) refuse('recipient_sealed');
      return head;
    }
    const pending = db.prepare(`${viewSql} WHERE j.recipient_thread_id = ? AND j.result IS NOT NULL
      AND f.job_id IS NULL ORDER BY j.seq`);
    const followups = db.prepare(`${viewSql} WHERE j.recipient_thread_id = ? AND f.job_id IS NOT NULL ORDER BY j.seq`);
    const panelRows = db.prepare(`SELECT job_id, target_thread_id, state, observed FROM jobs
      WHERE recipient_thread_id = ? ORDER BY seq DESC LIMIT 100`);
    // 未交付工单：派发方在等、且还没等到结果的工单（ADR-0019 挂起判定的
    // 权威口径，feature 用它决定登记，不自己另算一遍）。
    //
    // observed=1 的含义是「派发方在等这个结果」（默认派发，或经 watch 转为
    // 等待）。dispatch-only 不等：它的结果照样自动通知——通知不看 observed——
    // 但不构成「这条会话没做完」。
    //
    // 与 panelRows 的三点差别，都是判定正确性所需：
    // - 不隐含 LIMIT 100：判定不能因为工单多而漏掉早先那笔。
    // - 只看「还会来」而不看「已来过」：followup 已进入 running 说明唤醒
    //   正在投递，此刻不能算未交付，否则本轮会被判挂起，投递轮的正常收尾
    //   被自己打断（自查发现的正反馈环）。
    // - 不含「已 uncertain 且通知已交付」的工单：它等人工核对，不会再自动
    //   唤醒，把它算进来会让会话永久停在等待态。
    const undelivered = db.prepare(`SELECT j.job_id, j.state FROM jobs j
      WHERE j.recipient_thread_id = ? AND j.observed = 1
         AND (j.state IN ('queued', 'running')
           OR (j.result IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM job_followups f
            WHERE f.job_id = j.job_id AND f.state IN ('running', 'processed', 'uncertain'))))
      ORDER BY j.seq`);
    const ownsRecipient = db.prepare('SELECT 1 FROM jobs WHERE recipient_thread_id = ? LIMIT 1');
    const active = db.prepare(`${viewSql} WHERE j.target_thread_id = ? AND j.state = 'running'`);
    const inspect = db.prepare(`SELECT j.*, t.target_thread_id AS inspected_target_id, t.runtime_identity,
        h.job_id AS handoff_job_id, h.handoff_id, h.checkpoint, h.head_transition,
        h.predecessor_identity, h.successor_identity, h.phase, 0 AS accepted, r.payload AS registered_report
      FROM execution_targets t
      LEFT JOIN jobs j ON j.target_thread_id = t.target_thread_id AND state = 'running'
      LEFT JOIN execution_reports r ON r.execution_id = j.execution_id AND r.job_id = j.job_id
      LEFT JOIN execution_handoffs h ON h.target_thread_id = t.target_thread_id AND h.phase = 'sealed'
      WHERE t.target_thread_id = ?`);

    return Object.freeze({
      close: () => db.close(),
      get: (jobId) => view(byId.get(id(jobId, 'job_id'))),
      listForPanel: (recipientThreadId) => panelRows.all(id(recipientThreadId, 'recipient_thread_id')).map(row => ({
        jobId: row.job_id, targetThreadId: row.target_thread_id, state: row.state,
        observed: Boolean(row.observed),
      })),
      // 展示投影（listForPanel）与挂起判定（undelivered）刻意分开：前者是给
      // 人看的最近 100 条，后者是状态机的判定依据，口径不同不共用。
      listUndelivered: (recipientThreadId) => undelivered.all(id(recipientThreadId, 'recipient_thread_id'))
        .map(row => ({ jobId: row.job_id, state: row.state })),
      commandCounts: threadId => targetCounts.get(id(threadId, 'thread_id')),
      ownsRecipient: threadId => Boolean(ownsRecipient.get(id(threadId, 'thread_id'))),
      listNeedingReview: () => reviewRows.all().map(row => ({
        jobId: row.job_id, targetThreadId: row.target_thread_id, recipientThreadId: row.recipient_thread_id,
        state: row.state, delivery: deliveryState(row.has_result, row.followup_state),
        reason: row.followup_reason ?? JSON.parse(row.uncertainty ?? 'null'),
      })),
      pendingAcceptance: (recipientThreadId) => pending.all(id(recipientThreadId, 'recipient_thread_id')).map(view),
      pendingFollowups: (recipientThreadId) => followups.all(id(recipientThreadId, 'recipient_thread_id')).map(view),
      deliveryWorkRecipients: () => recipientWork.all().map(row => row.recipient_thread_id),
      reconcileArchivedTarget(threadId) {
        id(threadId, 'thread_id');
        return transaction(() => {
          cancelTargetQueue.run(archiveCancellationResult, threadId);
          const fence = targetFence.get(threadId);
          const row = active.get(threadId);
          if (row?.state === 'running') setUncertain('execution_target_archived', row.job_id);
          if (fence) settleHandoff.run('activated', fence.handoff_id);
        });
      },
      cancelQueuedForTarget(threadId) {
        return transaction(() => Number(cancelTargetQueue.run(archiveCancellationResult, id(threadId, 'thread_id')).changes));
      },
      hasUnsettledThreadJobs(threadId) {
        id(threadId, 'thread_id');
        return Boolean(drain.get(threadId) || blocksDeletion.get(threadId, threadId));
      },
      inspectFollowup(recipientThreadId) {
        const row = runningFollowup.get(id(recipientThreadId, 'recipient_thread_id'));
        return row ? { jobId: row.job_id, grantId: row.followup_grant_id, runtimeIdentity: row.followup_owner } : null;
      },

      // Host holds the WorkThread write lock while binding an observed head.
      // The ledger checks the exact binding on all subsequent writes.
      bindRecipient({ recipientThreadId, sessionId, generation, runtimeIdentity }, { reopenSealedHead = false } = {}) {
        id(recipientThreadId, 'recipient_thread_id');
        id(sessionId, 'session_id');
        if (!Number.isSafeInteger(generation) || generation < 1) refuse('invalid_head_generation');
        if (runtimeIdentity != null) id(runtimeIdentity, 'runtime_identity');
        return transaction(() => {
          const previous = recipientHead.get(recipientThreadId);
          if (previous && (generation < previous.generation
              || (generation === previous.generation && sessionId !== previous.session_id))) refuse('stale_recipient');
          const sameHead = previous?.generation === generation;
          if (sameHead && previous.sealed && !reopenSealedHead) refuse('recipient_sealed');
          // A head-only observation (acceptance does not inspect the runtime)
          // leaves the existing runtime binding alone. Null explicitly revokes it.
          const owner = runtimeIdentity === undefined && sameHead ? previous.runtime_identity : runtimeIdentity ?? null;
          if (sameHead && !previous.sealed && previous.runtime_identity === owner) return;
          const running = previous && runningFollowup.get(recipientThreadId);
          if (running) settleFollowup.run('uncertain', 'recipient_changed', running.job_id);

          setRecipientHead.run(recipientThreadId, sessionId, generation, owner, 0);
        });
      },

      retireRecipientRuntime(recipient) {
        id(recipient.runtimeIdentity, 'runtime_identity');
        return transaction(() => {
          const head = recipientHead.get(recipient.recipientThreadId);
          if (!head || head.session_id !== recipient.sessionId || head.generation !== recipient.generation
              || head.runtime_identity !== recipient.runtimeIdentity || head.sealed) return;
          const running = runningFollowup.get(recipient.recipientThreadId);
          if (running) settleFollowup.run('uncertain', 'recipient_runtime_retired', running.job_id);

          setRecipientHead.run(recipient.recipientThreadId, head.session_id, head.generation, null, 0);
        });
      },

      sealRecipient({ recipientThreadId, sessionId, generation }) {
        id(recipientThreadId, 'recipient_thread_id');
        id(sessionId, 'session_id');
        if (!Number.isSafeInteger(generation) || generation < 1) refuse('invalid_head_generation');
        return transaction(() => {
          const head = recipientHead.get(recipientThreadId);
          if (head && (head.generation > generation
              || (head.generation === generation && head.session_id !== sessionId))) refuse('stale_recipient');
          const running = runningFollowup.get(recipientThreadId);
          if (running) settleFollowup.run('uncertain', 'recipient_head_sealed', running.job_id);

          setRecipientHead.run(recipientThreadId, sessionId, generation, null, 1);
        });
      },

      acceptPendingResults(recipient) {
        return transaction(() => {
          checkRecipient(recipient);
          return Number(accept.run(recipient.recipientThreadId).changes);
        });
      },

      claimFollowup(recipient) {
        id(recipient.runtimeIdentity, 'runtime_identity');
        return transaction(() => {
          checkRecipient(recipient, recipient.runtimeIdentity);
          if (runningFollowup.get(recipient.recipientThreadId)) return null;
          const row = nextFollowup.get(recipient.recipientThreadId);
          if (!row) return null;
          const grantId = randomUUID();
          startFollowup.run(grantId, recipient.runtimeIdentity, row.job_id);
          return { grantId, job: view(required(row.job_id)) };
        });
      },

      settleFollowup(recipient, { jobId, grantId, reason = null }) {
        id(recipient.runtimeIdentity, 'runtime_identity');
        id(jobId, 'job_id');
        id(grantId, 'grant_id');
        if (reason !== null) id(reason, 'reason');
        return transaction(() => {
          checkRecipient(recipient, recipient.runtimeIdentity);
          const row = required(jobId);
          if (row.recipient_thread_id !== recipient.recipientThreadId) refuse('wrong_recipient');
          const state = reason === null ? 'processed' : 'uncertain';
          if (row.followup_grant_id !== grantId || row.followup_owner !== recipient.runtimeIdentity) {
            refuse('stale_followup');
          }
          if (row.followup_review) refuse('followup_not_running');
          if (row.followup_state === state && row.followup_reason === reason) return view(row);
          if (row.followup_state !== 'running') refuse('followup_not_running');
          settleFollowup.run(state, reason, jobId);
          return view(required(jobId));
        });
      },
      // The runtime explicitly reported that nothing reached the session input.
      // That is positive evidence of non-delivery from the current binding, so
      // the one-shot grant is returned and the job is granted again later. A
      // lost reply or an absent runtime is never that evidence.
      requeueFollowup(recipient, { jobId, grantId }) {
        id(recipient.runtimeIdentity, 'runtime_identity');
        id(jobId, 'job_id');
        id(grantId, 'grant_id');
        return transaction(() => {
          checkRecipient(recipient, recipient.runtimeIdentity);
          const row = required(jobId);
          if (row.recipient_thread_id !== recipient.recipientThreadId) refuse('wrong_recipient');
          if (row.followup_grant_id !== grantId || row.followup_owner !== recipient.runtimeIdentity) refuse('stale_followup');
          if (row.followup_state !== 'running') refuse('followup_not_running');
          requeueFollowupRow.run(jobId);
          return view(required(jobId));
        });
      },
      // Manual settlement does not assert that a model turn completed and
      // does not enqueue another turn. Keep the original reason for audit.
      resolveFollowup({ jobId, operatorId, evidence }) {
        id(jobId, 'job_id');
        id(operatorId, 'operator_id');
        text(evidence, 'evidence');
        return transaction(() => {
          const row = required(jobId);
          if (row.followup_review) {
            const prior = JSON.parse(row.followup_review);
            if (prior.operatorId !== operatorId || prior.evidence !== evidence) refuse('followup_review_conflict');
            return view(row);
          }
          if (row.followup_state !== 'uncertain') refuse('followup_not_uncertain');
          reviewFollowup.run(JSON.stringify({ operatorId, evidence, originalReason: row.followup_reason }), jobId);
          return view(required(jobId));
        });
      },
      activeExecution: (targetThreadId) => view(active.get(id(targetThreadId, 'target_thread_id'))),
      executionDrain(targetThreadId) {
        const row = drain.get(id(targetThreadId, 'target_thread_id'));
        return row ? { runtimeIdentity: row.runtime_identity, executionId: row.execution_id } : null;
      },
      confirmExecutionDrained({ targetThreadId, runtimeIdentity, executionId }) {
        id(targetThreadId, 'target_thread_id');
        id(runtimeIdentity, 'runtime_identity');
        id(executionId, 'execution_id');
        return transaction(() => {
          if (clearDrain.run(targetThreadId, executionId, runtimeIdentity).changes) return true;
          // A graceful close can confirm exit before the host observes loss.
          // Only the current running grant can bank this proof.
          const row = active.get(targetThreadId);
          if (row?.execution_id !== executionId || target.get(targetThreadId)?.runtime_identity !== runtimeIdentity) return false;
          saveExit.run(executionId, targetThreadId, runtimeIdentity);
          return true;
        });
      },
      // Local operator fallback for legacy records or a lost runtime that can
      // no longer report. This attests exit, not the outcome of the work.
      attestExecutionStopped({ jobId, operatorId, evidence }) {
        id(operatorId, 'operator_id');
        text(evidence, 'evidence');
        return transaction(() => {
          const row = required(jobId);
          if (row.uncertainty === null) refuse('execution_not_interrupted');
          const previous = stopAttestation.get(row.execution_id);
          if (previous) {
            if (previous.operator_id !== operatorId || previous.evidence !== evidence) refuse('stop_attestation_conflict');
          } else {
            const pending = drain.get(row.target_thread_id);
            if (pending?.execution_id !== row.execution_id) refuse('execution_not_draining');
            attestExit.run(row.execution_id, operatorId, evidence);
            clearDrain.run(row.target_thread_id, row.execution_id, pending.runtime_identity);
          }
          return { jobId, executionId: row.execution_id, operatorId, evidence };
        });
      },
      hasExecutionExitProof({ targetThreadId, runtimeIdentity, executionId }) {
        return Boolean(exitProof.get(executionId, targetThreadId, runtimeIdentity));
      },
      executionWorkTargets: () => workTargets.all().map(row => row.target_thread_id),
      // Host-only recovery lookup. This observes a grant; it must not be used
      // to start or restart execution. Model/UI queries use activeExecution/get.
      inspectExecution(targetThreadId) {
        const row = inspect.get(id(targetThreadId, 'target_thread_id'));
        if (!row) return null;
        return { runtimeIdentity: row.runtime_identity, job: row.job_id === null ? null : view(row),
          executionId: row.execution_id,
          handoff: row.handoff_id ? handoffView({ ...row, target_thread_id: row.inspected_target_id, job_id: row.handoff_job_id }) : null };
      },
      ownsExecutionTarget(threadId) {
        id(threadId, 'target_thread_id');
        return Boolean(byTargetJob.get(threadId));
      },
      getExecutionHandoff(handoffId) {
        const row = byHandoffId.get(id(handoffId, 'handoff_id'));
        return row ? handoffView(row) : null;
      },

      observeDispatch({ recipientThreadId, targetThreadId, commandId }) {
        id(recipientThreadId, 'recipient_thread_id');
        id(targetThreadId, 'target_thread_id');
        if (commandId !== undefined) id(commandId, 'command_id');
        return transaction(() => {
          const row = commandId === undefined ? lastDispatch.get(recipientThreadId, targetThreadId) : byId.get(commandId);
          if (row?.recipient_thread_id !== recipientThreadId || row.target_thread_id !== targetThreadId) return null;
          // Watching turns the job into one the sender waits for, whether or
          // not its result is already published. The result is owed to the
          // recipient either way; `observed` only decides whether the sender's
          // turn holds for it and whether it shows on the panel.
          if (row.state !== 'uncertain') observeJob.run(row.job_id);
          return view(row);
        });
      },
      lookupSubmission(input) {
        const request = dispatchRequest(input);
        return submittedJob(input, request) ?? submittedSupplement(input, JSON.parse(request).instruction);
      },

      // ADR-0063 2026-12-05 第二批 §1「追加指令」：受理事务内判定去向。命中
      // 返回 `{ appended: { supplementId, jobId, mode } }`；不命中返回 null，
      // 由调用方按新工单受理。最近一张工单是历史上该发起方在此目标上的最后一
      // 张（可能已结束），只有未结束的自有工单才接受追加。
      appendSupplement(input) {
        const { recipientThreadId, requestKey, targetThreadId } = input;
        const request = dispatchRequest(input);
        const instruction = JSON.parse(request).instruction;
        return transaction(() => {
          const duplicate = submittedSupplement(input, instruction);
          if (duplicate) return duplicate;
          if (byKey.get(recipientThreadId, requestKey)) refuse('request_conflict');

          const latest = lastDispatch.get(recipientThreadId, targetThreadId);
          const mode = latest?.state === 'queued' ? 'batch'
            : latest?.state === 'running' && latest.cancellation_reason === null ? 'input' : null;
          if (mode === null) return null;
          const supplementId = randomUUID();
          insertSupplement.run(supplementId, latest.job_id, recipientThreadId, requestKey,
            targetThreadId, instruction, mode);
          return { appended: { supplementId, jobId: latest.job_id, mode, duplicate: false } };
        });
      },

      // 工单尚未开始时随工单一起下发的追加指令，按受理顺序。
      batchedSupplements(jobId) {
        return batchedByJob.all(id(jobId, 'job_id'))
          .map(row => ({ supplementId: row.supplement_id, instruction: row.instruction }));
      },

      submit(input) {
        const { recipientThreadId, requestKey, targetThreadId, priorJobId = null } = input;
        const request = dispatchRequest(input);
        return transaction(() => {
          const existing = submittedJob(input, request);
          if (existing) return existing;
          // 同一个键只能代表一次受理，不分工单与追加指令（§1「追加指令」：
          // 追加指令沿用工单的幂等规则）。派发明细先查追加指令，走到这里说明
          // 内容或原单不同，按冲突拒绝而不是再受理一次。
          if (supplementByKey.get(recipientThreadId, requestKey)) refuse('request_conflict');
          if (priorJobId !== null) {
            const prior = byId.get(priorJobId);
            if (prior?.recipient_thread_id !== recipientThreadId) refuse('coder_job_not_found');
            if (prior.result === null) refuse('coder_prior_job_unsettled');
          }
          const jobId = randomUUID();
          insert.run(jobId, recipientThreadId, requestKey, targetThreadId, request, priorJobId, input.dispatchOnly === true ? 0 : 1);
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

      // Prevent any later grant from this incarnation at the same commit
      // point that revokes an unresolved grant. The host calls this before
      // stopping the session, so a competing claim cannot slip past stop.
      retireExecutionRuntime({ targetThreadId, runtimeIdentity, reason }) {
        id(targetThreadId, 'target_thread_id');
        id(runtimeIdentity, 'runtime_identity');
          const uncertainty = text(reason, 'reason');
        return transaction(() => {
          if (target.get(targetThreadId)?.runtime_identity !== runtimeIdentity || targetFence.get(targetThreadId)) return;
          const row = active.get(targetThreadId);
          const running = row?.state === 'running';
          const fenceId = randomUUID();
          insertHandoff.run(fenceId, targetThreadId, running ? row.job_id : null,
            running ? row.execution_id : null, null, null, runtimeIdentity, `retired:${fenceId}`);
          if (running) setUncertain(uncertainty, row.job_id);
          advanceTarget.run(`retired:${fenceId}`, targetThreadId);
          settleHandoff.run('activated', fenceId);
        });
      },

      // Same committed head, different HostedSession incarnation. Neither an
      // exit notification nor the replacement's readiness proves old work stopped.
      // Keep an unresolved job occupying the slot and never return its grant.
      replaceExecutionRuntime({ targetThreadId, predecessorIdentity, successorIdentity, handoffId }) {
        id(targetThreadId, 'target_thread_id');
        id(predecessorIdentity, 'predecessor_identity');
        id(successorIdentity, 'successor_identity');
        id(handoffId, 'handoff_id');
        return transaction(() => {
          if (target.get(targetThreadId)?.runtime_identity !== predecessorIdentity) refuse('stale_target');
          if (targetFence.get(targetThreadId)) refuse('execution_sealed');
          if (predecessorIdentity === successorIdentity || retiredIdentity.get(targetThreadId, successorIdentity)) {
            refuse('stale_successor');
          }
          if (byHandoffId.get(handoffId)) refuse('handoff_conflict');
          const row = active.get(targetThreadId);
          // Retire the identity in the same transaction as rebind. An uncertain
          // execution has already been revoked; do not reassign its identity.
          const running = row?.state === 'running';
          insertHandoff.run(handoffId, targetThreadId, running ? row.job_id : null,
            running ? row.execution_id : null, null, null, predecessorIdentity, successorIdentity);
          if (running) setUncertain('execution_runtime_replaced', row.job_id);
          advanceTarget.run(successorIdentity, targetThreadId);
          settleHandoff.run('activated', handoffId);
        });
      },

      claimNext({ targetThreadId, runtimeIdentity }) {
        id(targetThreadId, 'target_thread_id');
        id(runtimeIdentity, 'runtime_identity');
        return transaction(() => {
          if (target.get(targetThreadId)?.runtime_identity !== runtimeIdentity) refuse('stale_target');
          if (targetFence.get(targetThreadId) || active.get(targetThreadId) || drain.get(targetThreadId)) return null;
          const candidate = next.get(targetThreadId);
          if (!candidate) return null;
          const executionId = randomUUID();
          grant.run(executionId, candidate.job_id);
          // This is a one-shot grant, not a lookup that reissues execution
          // permission after an ambiguous response.
          return { job: view(required(candidate.job_id)), executionId };
        });
      },

      recordExecutionCheckpoint({ targetThreadId, runtimeIdentity, jobId, executionId, sessionId, generation, checkpoint }) {
        id(checkpoint, 'checkpoint');
        id(sessionId, 'session_id');
        return transaction(() => {
          const row = validateExecution(jobId, executionId);
          assertPublishable(row);
          if (row.target_thread_id !== targetThreadId || target.get(targetThreadId)?.runtime_identity !== runtimeIdentity
              || row.cancellation_reason) refuse('stale_execution');
          insertCheckpoint.run(executionId, sessionId, generation, checkpoint);
        });
      },
      getExecutionCheckpoint(executionId, sessionId, generation) {
        const row = executionId && checkpointByExecution.get(executionId);
        return row?.source_session_id === sessionId && row.source_generation === generation
          ? { executionId, checkpoint: row.checkpoint } : undefined;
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
            setUncertain('handoff_without_verified_checkpoint', jobId);
          }
          return handoffView(byHandoffId.get(handoffId));
        });
      },

      // The host has verified that the original head remains and its
      // WorkThread handoff is no longer pending. Keep the execution revoked.
      abandonExecutionHandoff({ handoffId, originalHead }) {
        id(handoffId, 'handoff_id');
        return transaction(() => {
          const handoff = byHandoffId.get(handoffId) ?? refuse('unknown_handoff');
          const transition = handoff.head_transition && JSON.parse(handoff.head_transition);
          if (!transition || originalHead?.sessionId !== transition.fromSessionId
              || originalHead.generation !== transition.fromGeneration) refuse('handoff_head_mismatch');
          if (handoff.phase !== 'sealed') return;
          if (handoff.checkpoint !== null) {
            const row = required(handoff.job_id);
            if (row.state === 'running' && row.execution_id === handoff.retired_execution_id) {
              setUncertain('checkpoint_handoff_aborted', row.job_id);
            }
          }
          // An uncommitted head never grants an execution. The predecessor's
          // grant (if any) was revoked when the slot was sealed.
          settleHandoff.run('activated', handoffId);
        });
      },

      // Caller must attest the matching identity AFTER the WorkThread commit.
      // Reading a completed handoff is safe; repeating a grant is not.
      activateExecutionHandoff({ handoffId, committedIdentity, committedHead = null, runtimeIdentity = committedIdentity }) {
        id(handoffId, 'handoff_id');
        id(committedIdentity, 'committed_identity');
        id(runtimeIdentity, 'runtime_identity');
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
              if (row.cancellation_reason) {
                // The sealed checkpoint proves the predecessor stopped. A
                // newer cancellation wins without starting the successor.
                publish.run('canceled', JSON.stringify({ outcome: 'canceled', report: row.cancellation_reason }), row.job_id);
              } else {
                const executionId = randomUUID();
                grant.run(executionId, handoff.job_id);
                nextGrant = { job: view(required(handoff.job_id)), executionId };
              }
            } else if (row.result === null) refuse('stale_execution');
            forgetExit.run(handoff.retired_execution_id);
          }
          if (runtimeIdentity !== committedIdentity && (handoff.checkpoint === null
              || retiredIdentity.get(handoff.target_thread_id, runtimeIdentity)
              || runtimeIdentity === handoff.predecessor_identity)) refuse('stale_successor');
          advanceTarget.run(runtimeIdentity, handoff.target_thread_id);
          settleHandoff.run('activated', handoffId);
          return { handoff: handoffView(byHandoffId.get(handoffId)), grant: nextGrant };
        });
      },

      markExecutionUncertain({ jobId, executionId, reason }) {
        id(jobId, 'job_id');
        id(executionId, 'execution_id');
          const uncertainty = text(reason, 'reason');
        return transaction(() => {
          const row = required(jobId);
          if (row.execution_id !== executionId) refuse('stale_execution');
          if (row.state === 'uncertain' && row.uncertainty === JSON.stringify(uncertainty)) return view(row);
          if (row.state !== 'running') refuse('execution_not_running');
          setUncertain(uncertainty, jobId);
          // A job becoming uncertain does not release the thread fence.
          return view(required(jobId));
        });
      },

      registerExecutionReport({ jobId, executionId, targetThreadId, runtimeIdentity, outcome, report }) {
        if (outcome !== 'completed' && outcome !== 'failed') refuse('invalid_outcome');
        const result = JSON.stringify({ outcome, report: text(report, 'report') });
        return transaction(() => {
          const row = validateExecution(jobId, executionId);
          if (row.target_thread_id !== targetThreadId || target.get(targetThreadId)?.runtime_identity !== runtimeIdentity) {
            refuse('stale_target');
          }
          if (row.registered_report === result) return;
          assertPublishable(row);
          if (row.registered_report !== null) refuse('report_conflict');
          insertReport.run(executionId, jobId, result);
        });
      },

      listExecutionReports(jobId) {
        return allReports.all(id(jobId, 'job_id')).map(row => ({
          executionId: row.execution_id, ...JSON.parse(row.payload),
        }));
      },

      confirmCancellation({ jobId, executionId }) {
        return transaction(() => {
          const row = validateExecution(jobId, executionId);
          if (!row.cancellation_reason) refuse('cancellation_not_requested');
          return publishResult(row, JSON.stringify({ outcome: 'canceled', report: row.cancellation_reason }));
        });
      },

      finish({ jobId, executionId, outcome, report }) {
        return transaction(() => {
          const row = validateExecution(jobId, executionId);
          if (row.result === null || row.uncertainty !== null) assertPublishable(row);
          if (row.registered_report === null) refuse('report_not_registered');
          if (outcome !== undefined || report !== undefined) {
            if (row.registered_report !== JSON.stringify({ outcome, report })) refuse('result_conflict');
          }
          return publishResult(row, row.registered_report);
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
          const result = JSON.parse(row.result ?? 'null');
          if (row.uncertainty === null) {
            // Preserve idempotent replay of reviews closed before schema 8.
            if (result?.review && result.outcome === outcome && result.report === payload.report
                && result.review.operatorId === operatorId && result.review.evidence === payload.review.evidence) {
              return { jobId, result };
            }
            refuse(result ? 'result_conflict' : 'execution_not_uncertain');
          }
          payload.review.originalReason = JSON.parse(row.uncertainty);
          const encoded = JSON.stringify(payload);
          if (row.execution_review !== null) {
            if (row.execution_review !== encoded) refuse('result_conflict');
          } else {
            if (row.state !== 'uncertain') refuse('execution_not_uncertain');
            recordExecutionReview.run(encoded, jobId);
          }
          return { jobId, result, executionReview: payload };
        });
      },

      requestCancellation({ jobId, recipientThreadId, reason }) {
        id(jobId, 'job_id');
        id(recipientThreadId, 'recipient_thread_id');
        text(reason, 'reason');
        return transaction(() => {
          const row = required(jobId);
          if (row.recipient_thread_id !== recipientThreadId) refuse('coder_job_not_found');
          if (row.state === 'queued') {
            publish.run('canceled', JSON.stringify({ outcome: 'canceled', report: reason }), jobId);
          } else if (row.state === 'running') {
            if (row.cancellation_reason && row.cancellation_reason !== reason) refuse('cancellation_conflict');
            requestCancellation.run(reason, jobId);
          }
          return view(required(jobId));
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


    });
  } catch (error) {
    db.close();
    throw error;
  }
}
