import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCapabilityShellPipeline } from '../src/tool-factory.js';
import { parseBashProgram } from '../src/bash-program.js';
import { createCoderShellPolicy } from '../src/coder-policy.js';
import type { CoderJobClient } from '../src/coder-job-shell.js';
import { createThreadsAdapters } from '../src/coder-shell.js';
import type { CapabilityShellPolicy } from '../src/types.js';
import type { AdapterMap } from '../src/dispatch.js';

const policy: CapabilityShellPolicy = { name: 'test_shell', description: 'test', verbs: Object.fromEntries(
  ['send', 'fail', 'copy', 'watch', 'abort'].map((verb) => [verb, {
    description: verb, params: [{ name: 'text', kind: 'literal', required: false }], adapter: { key: verb },
  }]),
) };
function run(command: string, adapters: AdapterMap, extra: any = {}) {
  return runCapabilityShellPipeline(policy, command, { adapters, ...extra });
}

it('sequences execute all commands and retain every receipt; && skips failure until next sequence', async () => {
  const calls: string[] = [];
  const adapters: AdapterMap = {
    send: async (args) => { calls.push(args[0]); return `receipt ${args[0]}`; },
    fail: async () => ({ ok: false, output: 'explicit domain failure' }),
  };
  const result = await run('send A; fail && send B && send C\nsend D', adapters);
  assert.equal(result.ok, true); // Bash returns the final command's status; earlier failures stay in receipts.
  assert.deepEqual(calls, ['A', 'D']);
  assert.match(result.output, /receipt A/);
  assert.match(result.output, /receipt D/);
  assert.match(result.output, /skipped/);
});

it('two real coder submissions keep both receipts without waiting for either execution', async () => {
  const submissions: string[] = [];
  const jobs = (async (op: string, input: { requestKey: string }) => {
    assert.equal(op, 'submit');
    submissions.push(input.requestKey);
    return { jobId: `job-${submissions.length}`, duplicate: false };
  }) as CoderJobClient;
  const adapters = createThreadsAdapters({ serverOrigin: 'http://test', jobs,
    fetchImpl: async () => assert.fail('accepted dispatch must not be sent again over HTTP') });
  const result = await runCapabilityShellPipeline(createCoderShellPolicy(),
    "send wt1 k1 'A' && send wt2 k2 'B'", { adapters });
  assert.equal(result.ok, true);
  assert.deepEqual(submissions, ['k1', 'k2']);
  assert.match(result.output, /sent job-1 duplicate=false/);
  assert.match(result.output, /sent job-2 duplicate=false/);
});

it('conditional success follows result contract, not words in text', async () => {
  let count = 0;
  const result = await run('send && send', { send: async () => { count++; return 'failed timeout are literal words'; } });
  assert.equal(result.ok, true);
  assert.equal(count, 2);
});

it('all syntax/verb/argument checks occur before any side effect', async () => {
  let calls = 0;
  for (const command of ['send A; unknown', 'send A; send B C', 'send A; copy > ../escape']) {
    assert.equal((await run(command, { send: async () => { calls++; return 'receipt'; } })).ok, false);
  }
  assert.equal(calls, 0);
});

it('standby does not interrupt remaining commands; abort preserves receipts and marks remaining actions', async () => {
  const calls: string[] = [];
  const ac = new AbortController();
  const result = await run('send A; watch; send B; abort; send C', {
    send: async (args) => { calls.push(args[0]); return `receipt ${args[0]}`; },
    watch: async () => 'standby requested',
    abort: async () => { ac.abort(); return 'operation already applied'; },
  }, { signal: ac.signal });
  assert.deepEqual(calls, ['A', 'B']);
  assert.match(result.output, /receipt A/);
  assert.match(result.output, /operation already applied/);
  assert.match(result.output, /not-executed/);
});

it('redirects implement write/append/read and do not leak filenames into argv', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'domain-shell-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapters: AdapterMap = { send: async (args) => args[0], copy: async (_args, ctx) => ctx.stdin };
  const result = await run('send A > out.txt; send B >> out.txt; copy < out.txt', adapters, { workdir: root });
  assert.equal(result.ok, true, result.output);
  assert.equal(await readFile(join(root, 'out.txt'), 'utf8'), 'AB');
  assert.match(result.output, /AB/);
  assert.equal((await run('send >', adapters, { workdir: root })).ok, false);
});

it('redirect paths escaping the workspace are rejected before adapter execution', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'domain-shell-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let called = false;
  for (const target of ['../outside.txt', '/etc/outside.txt']) {
    const result = await run(`send > '${target}'`, { send: async () => { called = true; return 'data'; } }, { workdir: root });
    assert.equal(result.ok, false, target);
  }
  assert.equal(called, false);
});

it('quoted newlines/operators stay literal; malformed scripts are rejected by the shared parser', () => {
  const parsed = parseBashProgram("send 'A\nB; C && D';\ncopy", policy);
  assert.ok(!('code' in parsed));
  if ('code' in parsed) return;
  assert.equal(parsed.commands[0].args[0], 'A\nB; C && D');
  assert.equal(parsed.commands[1].verb, 'copy');
  for (const command of ['send &&', 'send |', 'send && ; copy', "send 'unterminated", 'send > > out']) {
    assert.ok('code' in parseBashProgram(command, policy), command);
  }
});
