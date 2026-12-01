import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { stopChild, waitForChildExit, waitForChildMessage, waitForChildStdout } from './helpers/test-child-process.js';

function start(t, source) {
  const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
  t.after(() => stopChild(child));
  return child;
}

test('cleanup can join a child that already exited normally', { timeout: 5000 }, async (t) => {
  const child = start(t, 'process.exit(0)');
  await once(child, 'close');
  assert.deepEqual(await waitForChildExit(child), { code: 0, signal: null });
  await stopChild(child);
});

test('cleanup also joins a child already terminated by signal', { timeout: 5000 }, async (t) => {
  const child = start(t, 'setInterval(() => {}, 1000)');
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  const [code, signal] = await closed;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  assert.deepEqual(await stopChild(child), { code, signal });
});

test('a clean exit before startup evidence rejects with the missing phase and exit status', async (t) => {
  const child = start(t, 'process.exit(0)');
  await assert.rejects(waitForChildMessage(child, (msg) => msg.type === 'ready', 'fixture startup'),
    /fixture startup: child exited \(code=0, signal=none\)/);
});

test('an early exit before the stdout marker reports the startup phase and last output', async (t) => {
  const child = start(t, "process.stdout.write('starting'); process.exitCode = 1;");
  await assert.rejects(waitForChildStdout(child, 'READY', 'runtime startup'),
    /runtime startup: child closed \(code=1, signal=none\) before READY\nstarting/);
});

test('a live child missing its reply times out at that phase and can still be cleaned up', async (t) => {
  const child = start(t, "process.send({ type: 'ready' }); process.on('message', () => {});");
  await waitForChildMessage(child, (msg) => msg.type === 'ready', 'fixture startup');
  await assert.rejects(waitForChildMessage(child, (msg) => msg.type === 'reply', 'fixture reply', 25),
    /fixture reply: timed out after 25 ms/);
  assert.equal(child.listenerCount('message'), 0);
  assert.equal(child.exitCode, null);
  await stopChild(child);
});
