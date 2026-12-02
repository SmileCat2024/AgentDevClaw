import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';

// Candidate protocol experiment. This is not the production Viewer endpoint.
// A store keeps the latest rows and bounded change metadata, not old bodies.
const wire = value => JSON.parse(JSON.stringify(value));
const key = value => JSON.stringify(value);
const row = fc.record({ body: fc.string({ maxLength: 8 }), reasoning: fc.option(fc.string({ maxLength: 8 })),
  timestamp: fc.option(fc.nat(10_000)) });
const op = (kind, fields = {}) => fc.record({ kind: fc.constant(kind), ...fields });
const operations = fc.array(fc.oneof(
  op('append', { row }), op('tail', { row }), op('rewrite', { at: fc.nat(12), row }),
  op('stamp', { at: fc.nat(12), timestamp: fc.nat(10_000) }), op('rollback', { keep: fc.nat(12) }),
  op('trim', { drop: fc.nat(12) }), op('restart', { rows: fc.array(row, { maxLength: 6 }) }),
), { maxLength: 45 });

function evolve(rows, edit) {
  switch (edit.kind) {
    case 'append': return [...rows, edit.row];
    case 'tail': return rows.length ? [...rows.slice(0, -1), edit.row] : rows;
    case 'rewrite': return rows.map((x, i) => i === edit.at % rows.length ? edit.row : x);
    case 'stamp': return rows.map((x, i) => i === edit.at % rows.length ? { ...x, timestamp: edit.timestamp } : x);
    case 'rollback': return rows.slice(0, edit.keep);
    case 'trim': return rows.slice(edit.drop);
    case 'restart': return edit.rows;
    default: throw new Error(`unexpected edit ${edit.kind}`);
  }
}

function makeStore(initial, limit, variant) {
  let rows = initial, epoch = 0, seq = 0, log = [];
  return {
    advance(next, restart) {
      if (restart) { epoch++; seq = 0; log = []; rows = next; return; }
      let start = 0;
      while (start < Math.min(rows.length, next.length) && key(rows[start]) === key(next[start])) start++;
      if (start === rows.length && start === next.length) return;
      log = [...log, { seq: ++seq, start }].slice(-limit);
      rows = next;
    },
    get version() { return { epoch, seq }; },
    reply(base) {
      const version = { epoch, seq };
      if (variant === 'seq-only' && base.seq === seq) return { kind: 'unchanged', version };
      if (base.epoch !== epoch || base.seq > seq || base.seq < seq - log.length) return { kind: 'snapshot', version, rows };
      if (base.seq === seq) return { kind: 'unchanged', version };
      const changes = log.filter(x => x.seq > base.seq);
      const from = variant === 'latest-only' ? changes.at(-1).start : Math.min(...changes.map(x => x.start));
      return { kind: 'patch', base, version, from, rows: rows.slice(from) };
    },
  };
}
const apply = (old, reply) => {
  if (reply.kind === 'snapshot') return reply.rows;
  if (reply.kind === 'unchanged') return old;
  return [...old.slice(0, reply.from), ...reply.rows];
};

function historyProperty(variant) {
  return fc.property(fc.array(row, { maxLength: 8 }), operations, fc.integer({ min: 1, max: 12 }), (initial, edits, limit) => {
    const store = makeStore(initial, limit, variant);
    let rows = initial;
    let version = { epoch: 0, seq: 0 };
    const oracle = [{ rows, version }];
    for (const edit of edits) {
      const next = evolve(rows, edit);
      if (edit.kind === 'restart') version = { epoch: version.epoch + 1, seq: 0 };
      else if (key(rows) !== key(next)) version = { ...version, seq: version.seq + 1 };
      rows = next;
      store.advance(rows, edit.kind === 'restart');
      assert.deepEqual(store.version, version);
      // Compare with full replay, independent of the retained log and indices.
      for (const old of oracle) {
        const reply = wire(store.reply(old.version));
        assert.deepEqual(reply.version, version);
        assert.deepEqual(wire(apply(old.rows, reply)), wire(rows));
        // Broken controls must fail on wrong content, not merely on an
        // envelope kind that produces the same visible body.
        if (variant !== 'candidate') continue;
        if (old.version.epoch !== version.epoch || version.seq - old.version.seq > limit) {
          assert.equal(reply.kind, 'snapshot');
        } else if (version.seq === old.version.seq) {
          assert.equal(reply.kind, 'unchanged');
        } else {
          assert.equal(reply.kind, 'patch');
          assert.deepEqual(reply.base, old.version);
        }
      }
      oracle.push({ rows, version });
    }
  });
}

const options = { seed: 20261202, numRuns: 3000 };
test('versioned suffix patch reconstructs the current view from every past base', () => {
  fc.assert(historyProperty('candidate'), options);
});
for (const variant of ['latest-only', 'seq-only']) {
  test(`the property detects ${variant} as an incorrect protocol`, t => {
    const result = fc.check(historyProperty(variant), options);
    assert.equal(result.failed, true);
    assert.equal(result.errorInstance?.code, 'ERR_ASSERTION', result.error);
    t.diagnostic(JSON.stringify({ seed: result.seed, path: result.counterexamplePath, counterexample: result.counterexample }));
  });
}
