import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const validId = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,160}$/.test(value);
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

// This journal does not own the head. A prepared successor is written before
// the head transaction; the exact persisted edge is positive commit evidence
// even if the process dies before recording its response.
export function createManualHandoffOperations({ directory, readThread, admit, release, execute, onError = console.error }) {
  const active = new Map();
  function dbCall(fn) {
    mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(path.join(directory, 'manual-handoffs.sqlite'));
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS manual_handoffs (
        thread TEXT NOT NULL, operation TEXT NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY (thread, operation)
      )`);
      return fn(db);
    } finally { db.close(); }
  }
  const key = (thread, operation) => `${thread}/${operation}`;
  const get = (thread, operation) => dbCall(db => {
    const row = db.prepare('SELECT record FROM manual_handoffs WHERE thread = ? AND operation = ?').get(thread, operation);
    return row && JSON.parse(row.record);
  });
  function store(record, insert = false) {
    dbCall(db => db.prepare(insert
      ? 'INSERT INTO manual_handoffs (record, thread, operation) VALUES (?, ?, ?)'
      : 'UPDATE manual_handoffs SET record = ? WHERE thread = ? AND operation = ?')
      .run(JSON.stringify(record), record.threadId, record.operationId));
  }
  const present = ({ spec: _spec, ...record }) => record;
  const failure = error => ({ code: error?.code || 'handoff_failed', message: error?.message || String(error), status: error?.status || 500 });

  async function read(threadId, operationId) {
    if (!validId(threadId) || !validId(operationId)) throw fail(400, 'invalid_handoff_identity', 'Invalid handoff identity');
    const record = get(threadId, operationId);
    if (!record) throw fail(404, 'handoff_not_found', 'No such handoff operation');
    if (!['reserved', 'accepted'].includes(record.state) || active.has(key(threadId, operationId))) return present(record);
    const thread = await readThread(threadId);
    const edge = thread?.sessionChain?.find(entry => entry.sessionId === record.expectedHead);
    const committed = Boolean(record.successorSessionId && edge?.successorSessionId === record.successorSessionId);
    const resolved = committed ? { ...record, state: 'committed', revision: thread.revision }
      : { ...record, state: 'interrupted', error: { code: 'handoff_interrupted', message: 'The service stopped before this handoff committed' } };
    // Another read may have settled the same record while the thread read was
    // in flight. Never overwrite the first terminal fact with a stale read.
    const current = get(threadId, operationId);
    if (!['reserved', 'accepted'].includes(current.state)) return present(current);
    store(resolved);
    return present(resolved);
  }

  async function submit(threadId, operationId, body) {
    const { agentId, sessionId: expectedHead, policy = {} } = body || {};
    if (!validId(threadId) || !validId(operationId) || agentId !== 'programming-helper' || !validId(expectedHead)
        || !policy || typeof policy !== 'object' || Array.isArray(policy)) {
      throw fail(400, 'invalid_handoff_request', 'Expected a local thread, operation identity, head and policy');
    }
    const spec = canonical({ agentId, expectedHead, policy, reason: body.reason === 'trim' ? 'trim' : 'summary',
      appendSummary: body.appendSummary === true, archiveOriginal: body.archiveOriginal === true });
    const existing = get(threadId, operationId);
    if (existing) {
      if (JSON.stringify(existing.spec) !== JSON.stringify(spec)) throw fail(409, 'handoff_operation_conflict', 'Operation already has different parameters');
      await active.get(key(threadId, operationId))?.admitted;
      return read(threadId, operationId);
    }
    // Reserve before any side effect. An interrupted reservation is terminal;
    // replaying it cannot stop a Runtime or generate a second successor.
    const record = { threadId, operationId, agentId, expectedHead, state: 'reserved', spec };
    store(record, true);
    const admission = Promise.withResolvers();
    const id = key(threadId, operationId);
    active.set(id, { admitted: admission.promise });
    void (async () => {
      try {
        await admit(record);
        try {
          store({ ...record, state: 'accepted' });
          record.state = 'accepted';
        } catch (error) {
          await release(record, error);
          throw error;
        }
        admission.resolve();
        const result = await execute(record, successorSessionId => {
          if (!validId(successorSessionId)) throw fail(500, 'invalid_handoff_successor', 'No valid successor was generated');
          record.successorSessionId = successorSessionId;
          store(record);
        });
        store({ ...record, state: 'committed', revision: result.threadSuccession.thread.revision, result });
      } catch (error) {
        // A commit can succeed while subsequent IO fails. Never publish a
        // failure over an exact committed edge; leave the journal recoverable
        // if the authoritative read or the journal write itself fails.
        try {
          const thread = record.successorSessionId ? await readThread(threadId) : null;
          const committed = thread?.sessionChain?.some(entry => entry.sessionId === record.expectedHead
            && entry.successorSessionId === record.successorSessionId);
          store(committed ? { ...record, state: 'committed', revision: thread.revision }
            : { ...record, state: 'failed', error: failure(error) });
        } catch (persistError) { onError('[manual-handoff] could not settle operation:', persistError); }
      } finally {
        active.delete(id);
        admission.resolve();
      }
    })();
    await admission.promise;
    return read(threadId, operationId);
  }
  return { submit, read };
}
