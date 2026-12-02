// Start with scripts/isolated-claw.mjs. Takes its isolated data directory, not an arbitrary URL.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { chromium } from 'playwright';

const directory = process.argv[2];
assert.ok(directory, 'usage: node test/message-sync-browser-check.mjs <isolated data directory>');
const instance = JSON.parse(await readFile(join(directory, '.claw-isolated-instance.json'), 'utf8'));
assert.equal(instance.launcher, 'isolated-claw');
assert.equal(instance.secretsSeeded, false);
const origin = `http://127.0.0.1:${instance.appPort}`;
const health = await (await fetch(`${origin}/protoclaw/health`, { signal: AbortSignal.timeout(2000) })).json();
assert.equal(health.pid, instance.serverPid);
const agentId = `agent-9876-${process.pid}`;
const name = `Message sync test ${process.pid}`;
const row = content => ({ role: 'assistant', content });
const url = new URL(`/api/agents/${agentId}/message-sync`, origin);
const matches = r => new URL(r.url()).pathname === url.pathname;
const socket = connect(instance.uds);
let browser;
try {
  await once(socket, 'connect', { signal: AbortSignal.timeout(2000) });
  const push = (...frames) => socket.write(frames.map(x => JSON.stringify({ agentId, ...x })).join('\n') + '\n');
  const initialTime = Date.UTC(2026, 11, 2, 3, 15);
  const correctedTime = initialTime + 3_600_000;
  const prefix = [{ role: 'user', content: 'timestamp probe question' },
    ...Array.from({ length: 59 }, (_, i) => row(`historic ${i} ${'x'.repeat(256)}`))];
  const messages = [...prefix, row('initial transcript')];
  const timestamps = [initialTime, ...Array(messages.length - 1).fill(null)];
  push({ type: 'register-agent', name }, { type: 'push-messages', mode: 'full', generation: 1, messages, timestamps });
  browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? undefined : (process.env.PLAYWRIGHT_CHANNEL || 'msedge'),
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  const page = await browser.newPage({ timezoneId: 'UTC' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.locator(`[data-agent-id="${agentId}"]`).click();
  const chat = page.locator('#chat-container');
  await chat.getByText('initial transcript', { exact: true }).waitFor();
  await page.waitForFunction(() => window.isSseActive());

  const replyPending = page.waitForResponse(matches);
  push(...['intermediate transcript', 'latest transcript'].map(content => ({
    type: 'push-messages', mode: 'tail', generation: 1, baseCount: messages.length, messages: [row(content)],
  })));
  const reply = await replyPending;
  assert.equal(reply.headers()['cache-control'], 'no-store');
  assert.ok(new URL(reply.url()).searchParams.get('from'));
  const payload = await reply.json();
  assert.equal(payload.messageSync.kind, 'patch');
  assert.deepEqual(payload.messages, [row('latest transcript')]);
  await chat.getByText('latest transcript', { exact: true }).waitFor();
  assert.equal(await chat.getByText('intermediate transcript', { exact: true }).count(), 0);

  url.search = new URLSearchParams({ from: payload.messageSync.version });
  const same = await (await fetch(url, { signal: AbortSignal.timeout(2000) })).json();
  assert.deepEqual(same, { messageSync: { kind: 'unchanged', version: payload.messageSync.version } });
  url.search = '';
  const snapshot = await (await fetch(url, { signal: AbortSignal.timeout(2000) })).json();
  assert.deepEqual(snapshot.messages, [...prefix, row('latest transcript')]);
  const retired = await fetch(new URL(`/api/agents/${agentId}/messages?tail=1`, origin), { signal: AbortSignal.timeout(2000) });
  assert.equal(retired.status, 404);

  await page.waitForFunction(() => document.querySelector('#chat-container .time-separator')?.textContent.includes('3:15'));
  push({ type: 'push-messages', mode: 'full', generation: 1, messages: snapshot.messages,
    timestamps: [correctedTime, ...timestamps.slice(1)] });
  await page.waitForFunction(() => document.querySelector('#chat-container .time-separator')?.textContent.includes('4:15'));
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: 'pass', patchBytes: Buffer.byteLength(JSON.stringify(payload)),
    snapshotBytes: Buffer.byteLength(JSON.stringify(snapshot)) }));
} finally {
  socket.destroy();
  await browser?.close();
}
