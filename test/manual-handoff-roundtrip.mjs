/* global document, requestAnimationFrame, window */
// Opt-in: real Claw, runtime, Viewer, storage and restart. Only the model is a
// local fixture; neither credentials nor state from the formal instance are used.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const repo = path.resolve(import.meta.dirname, '..');
const launcher = path.join(repo, 'scripts/isolated-claw.mjs');
const agentId = 'programming-helper';
const root = await mkdtemp(path.join(os.tmpdir(), 'claw-manual-roundtrip-'));
const data = path.join(root, 'data');
const work = path.join(root, 'work');
const answer = 'ADR-0064 fixture reply';
let requests = 0;
const model = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  for await (const _chunk of req) { /* drain request */ }
  requests++;
  const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
});
let instance;
let browser;
async function start() {
  const child = spawn(process.execPath, [launcher, 'start', '--data-dir', data], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  child.stderr.on('data', chunk => logs.push(String(chunk)));
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  const ready = Promise.withResolvers();
  const reader = createInterface({ input: child.stdout });
  reader.on('line', line => {
    logs.push(line);
    if (!line.startsWith('{"event":"ready"')) return;
    try { ready.resolve(JSON.parse(line)); } catch (error) { ready.reject(error); }
  });
  child.once('error', ready.reject);
  child.once('exit', code => ready.reject(new Error(`launcher exited ${code}\n${logs.slice(-30).join('\n')}`)));
  instance = { child, logs };
  const event = await ready.promise;
  console.log(`Isolated Claw ready pid=${event.pid}`);
  return event.url;
}
async function stop() {
  if (!instance) return;
  const { child } = instance;
  const exit = child.exitCode === null ? once(child, 'exit') : Promise.resolve();
  const { stdout } = await promisify(execFile)(process.execPath, [launcher, 'stop', '--data-dir', data], { cwd: repo });
  const events = stdout.trim().split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.ok(events.some(event => event.verified === true && ['stopped', 'already-stopped'].includes(event.event)), stdout);
  await exit;
  instance = null;
}
async function request(base, route, body) {
  const response = await fetch(`${base}/protoclaw/${route}`, { signal: AbortSignal.timeout(30_000),
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const payload = await response.json();
  assert.ok(response.ok, `${route}: HTTP ${response.status} ${JSON.stringify(payload)}`);
  return { status: response.status, payload };
}
async function until(label, read) {
  let last;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    last = await read();
    if (last.done) return last.value;
    await delay(150);
  }
  throw new Error(`${label} did not settle: ${JSON.stringify(last?.value)}`);
}
try {
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  await mkdir(data);
  await mkdir(work);
  await writeFile(path.join(data, 'default.json'), JSON.stringify({
    defaultModel: { provider: 'openai', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'local-fixture', model: 'fixture' },
    agent: { temperature: 0, maxTurns: 2 },
  }));
  let url = await start();
  const { payload: created } = await request(url, 'prebuilt_sessions', { agentId, openDirectory: work, title: 'ADR-0064 roundtrip' });
  const sessionId = created.session?.id;
  assert.ok(sessionId);
  const { payload: { threads } } = await request(url, `threads?agentId=${agentId}`);
  const thread = threads.find(item => item.headSessionId === sessionId);
  assert.ok(thread, 'creating a PH conversation must anchor a thread');
  const threadRoute = `threads/${thread.threadId}`;
  const messagesRoute = id => `prebuilt_sessions/session_messages?agentId=${agentId}&sessionId=${id}`;
  await request(url, `${threadRoute}/input`, { text: 'Reply using the local fixture', source: 'chat-composer' });
  await until('source reply persisted', async () => {
    const { payload } = await request(url, messagesRoute(sessionId));
    return { done: payload.snapshotAvailable && payload.messages.some(m => m.content === answer), value: payload };
  });
  assert.ok(requests > 0);
  console.log('Source turn ran in the real runtime and its reply persisted');
  const opRoute = `${threadRoute}/manual_handoffs/roundtrip-trim`;
  const body = { agentId, sessionId, reason: 'trim', policy: { strategy: 'trim-transcript' } };
  const accepted = await request(url, opRoute, body);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.payload.operation.state, 'accepted');
  const terminal = await until('manual operation committed', async () => {
    const { payload: { operation } } = await request(url, opRoute);
    return { done: operation.state !== 'accepted', value: operation };
  });
  assert.equal(terminal.state, 'committed', JSON.stringify(terminal.error));
  const successor = terminal.successorSessionId;
  assert.ok(successor);
  assert.notEqual(successor, sessionId);
  const { payload: presentation } = await request(url, `${threadRoute}/presentation`);
  assert.equal(presentation.thread.headSessionId, successor);
  const { payload: baseline } = await request(url, messagesRoute(successor));
  assert.equal(baseline.snapshotAvailable, true, 'committed successor must have a readable baseline');
  assert.ok(baseline.messages.some(m => m.content === answer), 'trim must preserve the source reply');
  console.log('Manual admission returned before commit; successor head and persisted body agree');
  await stop();
  url = await start();
  for (const options of [undefined, body]) {
    const { payload: { operation } } = await request(url, opRoute, options);
    assert.equal(operation.state, 'committed');
    assert.equal(operation.successorSessionId, successor);
  }
  const { payload: after } = await request(url, `${threadRoute}/presentation`);
  assert.equal(after.thread.headSessionId, successor, 'replay does not create another successor');
  assert.equal((await request(url, messagesRoute(successor))).payload.snapshotAvailable, true);
  console.log('Restart + same-operation replay: PASS');

  if (process.argv.includes('--browser')) {
    await request(url, 'prebuilt_sessions/activate', { agentId, sessionId: successor });
    // Activate commits the Session before Viewer registration. Wait for the
    // real published binding rather than assuming the activate reply has it.
    const runtimeId = await until('successor runtime visible', async () => {
      const { payload } = await request(url, `${threadRoute}/presentation`);
      const id = payload.thread?.headViewerAgentId;
      return { done: Boolean(id), value: id };
    });
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(({ agentId, successor, threadId }) =>
      window.getThreadForSession?.(agentId, successor)?.threadId === threadId, { agentId, successor, threadId: thread.threadId });
    await page.locator(`[data-agent-id="${runtimeId}"]`).click();
    await page.locator('#chat-container').getByText(answer, { exact: true }).waitFor();
    const editor = page.locator('#input-persistent');
    await editor.fill('Keep editing through the real handoff');
    await editor.evaluate(el => {
      el.setSelectionRange(5, 12);
      window.__handoffEditor = { el, interrupted: false };
      el.addEventListener('blur', () => { window.__handoffEditor.interrupted = true; });
    });
    const post = page.waitForResponse(response => response.request().method() === 'POST'
      && response.url().includes(`${threadRoute}/manual_handoffs/`));
    // Call the same confirmed action as /trim, without inserting a native
    // confirmation dialog into the editor-focus observation window.
    await page.evaluate(({ agentId, successor }) => {
      void window.runWorkspaceAction(JSON.stringify({ type: 'compact_session_menu', compactType: 'trim_all', agentId, sessionId: successor }));
    }, { agentId, successor });
    const submitted = await post;
    assert.equal(submitted.status(), 202);
    const { operation: submittedOp } = await submitted.json();
    assert.equal(submittedOp.expectedHead, successor);
    const operationRoute = new URL(submitted.url()).pathname.slice('/protoclaw/'.length);
    const committed = await until('browser handoff committed', async () => {
      const { payload: { operation } } = await request(url, operationRoute);
      return { done: !['reserved', 'accepted'].includes(operation.state), value: operation };
    });
    assert.equal(committed.state, 'committed', JSON.stringify(committed.error));
    assert.notEqual(committed.successorSessionId, successor);
    await page.waitForFunction(expected =>
      window.readCurrentSessionViewState?.().identity?.sessionId === expected,
    committed.successorSessionId);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await editor.evaluate(el => ({
      same: el === window.__handoffEditor.el, interrupted: window.__handoffEditor.interrupted,
      focused: document.activeElement === el, visible: el.checkVisibility(),
      value: el.value, start: el.selectionStart, end: el.selectionEnd,
    })), { same: true, interrupted: false, focused: true, visible: true,
      value: 'Keep editing through the real handoff', start: 5, end: 12 });
    assert.deepEqual(pageErrors, []);
    console.log('Browser + real Claw: manual trim committed without interrupting the editor');
  }
} catch (error) {
  console.error(instance?.logs.slice(-30).join('\n') || '');
  throw error;
} finally {
  try { await browser?.close(); }
  finally {
    try { await stop(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      if (!instance) await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
