// Run explicitly: node --test test/coder-runtime-stop-probe.mjs
// CODER_JOB_PROBE_DURABLE=1 exercises the isolated ledger executor as well.
// CODER_JOB_PROBE_UNFINISHED_REPLY=archive checks archive and restore across a host restart.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { listenHttp } from '../local-features/http-test-listener.mjs';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';

async function until(fn, description, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out: ${description}`);
}

const launcher = 'scripts/isolated-claw.mjs';
const frame = data => `data: ${JSON.stringify(data)}\n\n`;

const ownershipProbe = process.env.CODER_JOB_PROBE_DURABLE === 'shell-ownership';
const dispatchProbe = process.env.CODER_JOB_PROBE_DISPATCH === '1';
const containerProbe = process.env.CODER_JOB_PROBE_DISPATCH === 'container';
const scheduledStopProbe = process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === 'scheduled-stop';
const scheduledRestartProbe = process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === 'scheduled-restart';
const archiveProbe = process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === 'archive';
const upgradeStopProbe = process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === 'upgrade-stop';
const browserStopProbe = process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === 'browser-stop';
const remoteStopProbe = process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === 'remote-stop';
const manualStopProbe = upgradeStopProbe || browserStopProbe || remoteStopProbe || process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === 'manual-stop';
const unfinishedReplyProbe = manualStopProbe || process.env.CODER_JOB_PROBE_UNFINISHED_REPLY === '1';
const backgroundRotation = process.env.CODER_JOB_PROBE_ROTATION === 'background';
const rotationProbe = backgroundRotation || process.env.CODER_JOB_PROBE_ROTATION === '1';
const suspendedInterruptProbe = process.env.CODER_JOB_PROBE_DURABLE === 'interrupt-suspended';
const durable = dispatchProbe || unfinishedReplyProbe || rotationProbe || suspendedInterruptProbe || process.env.CODER_JOB_PROBE_DURABLE === '1';
test(scheduledRestartProbe ? 'dispatch restart cancels expired input and wakes the original standalone session for the remaining input' : archiveProbe ? 'archive cancels queued Coder input; unarchive after restart delivers only fresh input' : scheduledStopProbe ? 'scheduled input before stop is cancelled and later input reaches the model' : ownershipProbe ? 'real Coder publishes the reply from its owned Shell wakeup' : containerProbe ? 'public coder_shell still dispatches and delivers replies for container Coder' : rotationProbe ? 'real context rotation resumes the same Coder job on the committed successor' : unfinishedReplyProbe ? 'an unfinished Coder reply publishes an interruption, not a completion' : dispatchProbe ? 'public coder_shell delivers to the originating PH thread without watch' : suspendedInterruptProbe ? 'manual stop does not target a suspended Coder job without an active turn' : durable ? 'a stopped Coder with live Bash work sends an interruption notice without retrying'
  : 'retiring one real Coder session does not stop its Bash work in a shared runtime', { timeout: 45_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'claw-coder-stop-'));
  const data = join(root, 'claw');
  const cwd = join(root, 'work');
  let isolate, ready, stdout = '', streamCount = 0;
  let ledger, stopped;
  let rotationTriggered = false;
  const resumedJobs = [];
  const dispatchCommands = new Map();
  const toolReplies = [];
  const observedDeliveries = [];
  const upgradeInputs = [];
  const scheduledModelInputs = [];
  const releaseScheduledTurn = Promise.withResolvers();
  const releaseFirstFollowup = Promise.withResolvers();
  const releaseInterruptedFollowup = Promise.withResolvers();
  const replyRequested = Promise.withResolvers();
  const releaseReportTurn = Promise.withResolvers();
  const provider = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      // The provider can coalesce consecutive reminders into one message
      // after an interrupted turn. Observe the last marker in that message.
      const lastMessage = body.messages?.at(-1);
      const lastContent = lastMessage?.content;
      if (scheduledStopProbe || archiveProbe || scheduledRestartProbe) {
        const markers = JSON.stringify(body.messages).match(/(?:schedule-stop|archive-probe|schedule-restart)-(?:hold|cancel|survive)/g) ?? [];
        scheduledModelInputs.push(...markers);
        if (markers.includes('schedule-stop-hold') && !markers.includes('schedule-stop-survive')
           || markers.includes('archive-probe-hold') && !markers.includes('archive-probe-survive')
           || markers.includes('schedule-restart-hold') && !markers.includes('schedule-restart-survive')) {
          await releaseScheduledTurn.promise;
        }
      }
      if ((dispatchProbe || containerProbe) && lastMessage?.role === 'tool' && typeof lastContent === 'string') toolReplies.push(lastContent);
      const deliveredJob = typeof lastContent === 'string'
        ? [...lastContent.matchAll(/\[Coder 监视 [^\]]+\] threadId=\S+ commandId=([\w-]+)/g)].at(-1)?.[1] : undefined;
      if (deliveredJob) {
        observedDeliveries.push(deliveredJob);
        if (observedDeliveries.length === 1) await releaseFirstFollowup.promise;
        if (observedDeliveries.length === 3) await releaseInterruptedFollowup.promise;
      }
      const run = body.messages?.some(m => typeof m.content === 'string' && (m.content.includes('coder-stop-probe-request')
        || (backgroundRotation && m.content.includes('coder-probe-rotate'))));
      const useTool = run && body.tools?.some(x => x.function?.name === 'bash_bg') && streamCount++ === 0;
      const jobInput = body.messages?.findLast(m => m.role === 'user' && typeof m.content === 'string')?.content;
      if (jobInput?.startsWith('legacy-upgrade-')) upgradeInputs.push(jobInput);
      const resuming = rotationProbe && jobInput?.includes('继续此前的任务。')
        && body.tools?.some(tool => tool.function?.name === 'bash_bg');
      const trip = rotationProbe && !rotationTriggered && jobInput?.includes('coder-probe-rotate');
      if (trip) rotationTriggered = true;
      if (resuming) resumedJobs.push(jobInput);
      const shellReport = ownershipProbe && typeof lastContent === 'string' && lastContent.includes('[后台任务')
        && lastContent.includes('退出码: 0') ? 'owned-wakeup-report' : undefined;
      const report = shellReport || (resuming ? 'rotation-report' : jobInput?.match(/coder-probe-report-[12]/)?.[0]);
      if (unfinishedReplyProbe && report) { replyRequested.resolve(); await releaseReportTurn.promise; }
      let delta = { role: 'assistant', content: report || 'probe ready' };
      let toolCall = false;
      const userText = body.messages?.findLast(m => m.role === 'user' && typeof m.content === 'string')?.content;
      const marker = [...dispatchCommands.keys()].find(key => userText?.includes(key));
      const command = dispatchCommands.get(marker);
      if (command && body.tools?.some(x => x.function?.name === 'coder_shell')) {
        dispatchCommands.delete(marker);
        toolCall = true;
        delta = { role: 'assistant', tool_calls: [{ index: 0, id: `call_dispatch_${streamCount++}`, type: 'function',
          function: { name: 'coder_shell', arguments: JSON.stringify({ command }) } }] };
      } else if (useTool) {
        toolCall = true;
        delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_probe', type: 'function',
          function: { name: 'bash_bg', arguments: JSON.stringify({ command: 'node probe.cjs', intervalSec: 600, quietAfterSec: 600 }) },
        }] };
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(frame({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe', choices: [{ index: 0, delta, finish_reason: toolCall ? 'tool_calls' : 'stop' }] })
        + (trip ? frame({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: 'probe', choices: [],
          usage: { prompt_tokens: 500000, completion_tokens: 1, total_tokens: 500001 } }) : '') + 'data: [DONE]\n\n');
    } catch { res.writeHead(500).end(); }
  });
  try {
    await mkdir(cwd);
    await writeFile(join(cwd, 'probe.cjs'), `const fs = require('node:fs');\nconst born = Date.now();\nfs.writeFileSync('probe-started', String(process.pid));\nconst timer = setInterval(() => {\n  if (fs.existsSync('probe-release') || Date.now() - born > 20000) clearInterval(timer);\n  else if (fs.existsSync('probe-after-stop')) fs.appendFileSync('probe-effects', 'x');\n}, 100);\n`);
    await listenHttp(provider, containerProbe ? '0.0.0.0' : '127.0.0.1');
    const containerArgs = [];
    if (containerProbe) {
      const portProbe = http.createServer().listen(0, '0.0.0.0');
      await once(portProbe, 'listening');
      const viewerTcpPort = portProbe.address().port;
      await promisify(portProbe.close.bind(portProbe))();
      const settings = join(root, 'workspace-settings.json');
      await writeFile(settings, JSON.stringify({ resourcePolicy: { coder: { runtimeExecutionMode: 'container' } } }));
      containerArgs.push('--seed-file', `${settings}=workspace-settings.json`, '--env', `AGENTDEV_VIEWER_ADDR=0.0.0.0:${viewerTcpPort}`,
        '--env', 'AGENTDEV_VIEWER_HTTP_BIND=0.0.0.0');
      if (process.env.CODER_JOB_PROBE_CONTAINER_IMAGE) {
        containerArgs.push('--env', `CLAW_RUNTIME_CONTAINER_IMAGE=${process.env.CODER_JOB_PROBE_CONTAINER_IMAGE}`);
      }
    }
    const presets = join(root, 'presets.json');
    const providerFixture = (name, host) => ({ name, apiKey: 'fixture', endpoints: { openai: `http://${host}:${provider.address().port}/v1` } });
    const presetFixture = (name, providerName, model) => ({ name, providerName, protocol: 'openai', model, contextLength: 100000, compressRatio: 80 });
    await writeFile(presets, JSON.stringify({
      providers: [providerFixture('local-probe', '127.0.0.1'),
        ...(containerProbe ? [providerFixture('container-probe', 'host.docker.internal')] : [])],
      presets: [presetFixture('stop-probe', 'local-probe', 'probe'),
        ...(containerProbe ? [presetFixture('container-probe', 'container-probe', 'container-probe')] : [])],
    }));
    const defaults = join(root, 'default.json');
    await writeFile(defaults, JSON.stringify({ defaultModel: { model: 'probe' } }));
    // The real connection registry reserves 22100–22199 for tunnel endpoints.
    const remotePort = remoteStopProbe ? process.env.CLAW_TEST_REMOTE_PORT || '22198' : null;
    async function startIsolate({ admitJobs = true } = {}) {
      ready = undefined;
      isolate = spawn(process.execPath, [launcher, 'start', '--data-dir', data, '--seed-file', `${presets}=presets.json`, '--seed-file', `${defaults}=default.json`, '--ready-timeout', '12000',
        ...containerArgs, ...(remotePort ? ['--port', remotePort] : []),
        ...(!admitJobs ? ['--env', 'CLAW_CODER_JOB_ADMISSION_PAUSED=1'] : []),
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      const lines = createInterface({ input: isolate.stdout });
      lines.on('line', line => {
        stdout += `${line}\n`;
        if (line.startsWith('{"event":"ready"')) ready = JSON.parse(line);
      });
      isolate.stderr.on('data', chunk => { stdout += chunk; });
      await until(() => ready || (isolate.exitCode !== null && Promise.reject(new Error(stdout))), 'isolated host ready', 13000);
    }
    async function stopIsolate() {
      const exit = once(isolate, 'exit');
      const stopper = spawn(process.execPath, [launcher, 'stop', '--data-dir', data, '--timeout', '5000'], { stdio: 'ignore' });
      const [code] = await once(stopper, 'exit');
      assert.equal(code, 0, 'isolated launcher verified service shutdown');
      await exit;
    }
    await startIsolate();
    async function request(path, body) {
      const response = await fetch(ready.url + path, body === undefined ? { signal: AbortSignal.timeout(8000) } : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
      });
      const payload = await response.json();
      assert.ok(response.ok, `${path}: ${JSON.stringify(payload)}`);
      return payload;
    }
    const create = () => request('/protoclaw/acp/coder/sessions', { agentId: 'coder', cwd, model: containerProbe ? 'container-probe' : 'stop-probe', runtimeMode: containerProbe ? 'container' : 'standard' });
    if (scheduledStopProbe || scheduledRestartProbe) {
      const agentId = scheduledRestartProbe ? 'agent-studio' : 'programming-helper';
      const { session } = await request('/protoclaw/prebuilt_sessions', { agentId, openDirectory: cwd });
      await request('/protoclaw/start_agent', { agentId, sessionId: session.id });
      const { agent } = await request(`/protoclaw/runtime_status?agentId=${agentId}&sessionId=${session.id}`);
      const base = `/api/agents/${encodeURIComponent(agent.runtime_session_id)}`;
      const schedule = message => request('/protoclaw/dispatch/schedules', {
        targetAgentId: agentId, targetSessionId: session.id, secondsFromNow: 0.01, message,
      });
      const readSchedule = async id => (await request('/protoclaw/dispatch/schedules')).schedules.find(item => item.id === id);
      if (scheduledRestartProbe) {
        await request(`${base}/user-turn`, { text: 'schedule-restart-hold', sessionId: session.id });
        await until(() => scheduledModelInputs.includes('schedule-restart-hold'), 'hold turn reaches mock model');
        const overdue = await schedule('schedule-restart-cancel');
        const surviving = await schedule('schedule-restart-survive');
        await until(async () => {
          const queued = await request(`${base}/queued-inputs`);
          return ['schedule-restart-cancel', 'schedule-restart-survive'].every(text => queued.some(input => input.text === text));
        }, 'both dispatch messages are durably queued');
        await stopIsolate();
        // Emulate downtime and loss of the post-submit update, without sleeping
        // through the queue deadline or running a second service on this data.
        const path = join(data, 'dispatch-schedules.json');
        const stored = JSON.parse(await readFile(path, 'utf8'));
        const expired = stored.schedules.find(record => record.id === overdue.id);
        expired.awaitingResponseSince = Date.now() - 600_000;
        stored.schedules.find(record => record.id === surviving.id).admissionsComplete = false;
        await writeFile(path, JSON.stringify(stored));
        releaseScheduledTurn.resolve();
        await startIsolate();
        assert.equal((await readSchedule(overdue.id)).status, 'cancelled');
        const done = await until(async () => {
          const state = await readSchedule(surviving.id);
          return !['pending', 'fired'].includes(state.status) && state;
        }, 'original offline session completes surviving dispatch without manual start');
        assert.equal(done.status, 'completed', done.result);
        assert.equal(done.result, 'probe ready');
        assert.equal(scheduledModelInputs.includes('schedule-restart-cancel'), false);
        assert.equal(scheduledModelInputs.filter(text => text === 'schedule-restart-survive').length, 1);
        return;
      }
      await request(`${base}/user-turn`, { text: 'schedule-stop-hold', sessionId: session.id });
      await until(() => scheduledModelInputs.includes('schedule-stop-hold'), 'first turn reaches mock model');
      const target = await until(async () => (await request(`${base}/notification`)).stopTarget, 'first turn has a stop target');
      const before = await schedule('schedule-stop-cancel');
      const queued = await until(async () => (await request(`${base}/queued-inputs`)).find(input => input.text === 'schedule-stop-cancel'), 'scheduler admitted its input before stop');
      const payload = { target, operationId: 'stop-before-schedule' };
      const { receipt } = await request(`${base}/manual-stop`, payload);
      assert.deepEqual(receipt.cancelledInputIds, [queued.id]);
      const after = await schedule('schedule-stop-survive');
      const readBack = (await request(`${base}/manual-stop`, payload)).receipt;
      assert.deepEqual(readBack.cancelledInputIds, [queued.id]);
      const cancelled = await until(async () => {
        const state = await readSchedule(before.id);
        return state.status !== 'fired' && state.status !== 'pending' && state;
      }, 'scheduler reports pre-stop cancellation');
      assert.equal(cancelled.status, 'cancelled');
      releaseScheduledTurn.resolve();
      const completed = await until(async () => {
        const state = await readSchedule(after.id);
        return state.status !== 'fired' && state.status !== 'pending' && state;
      }, 'scheduler reports post-stop execution');
      assert.equal(completed.status, 'completed', completed.result);
      assert.equal(completed.result, 'probe ready');
      assert.ok(scheduledModelInputs.includes('schedule-stop-survive'));
      assert.equal(scheduledModelInputs.includes('schedule-stop-cancel'), false);
      assert.equal((await fetch(`${ready.url}/protoclaw/dispatch/poll?agentId=${agentId}&sessionId=${session.id}`)).status, 410);
      return;
    }
    const worker = await create();
    if (archiveProbe) {
      const threadPath = `/protoclaw/threads/${worker.threadId}`;
      const send = text => request(`${threadPath}/commands`, { text, idempotencyKey: text });
      const findCommand = async text => (await request(threadPath)).thread.commands.find(command => command.text === text);
      await send('archive-probe-hold');
      await until(() => scheduledModelInputs.includes('archive-probe-hold'), 'original turn reaches model');
      await send('archive-probe-cancel');
      await until(async () => (await findCommand('archive-probe-cancel'))?.status === 'delivered', 'second command is offered while model is still busy');
      const archived = await request(`${threadPath}/archive`, {});
      assert.equal(archived.cleanup.status, 'complete');
      assert.equal(archived.cleanup.commandsCancelled, 1);
      assert.equal((await findCommand('archive-probe-cancel')).status, 'cancelled');
      releaseScheduledTurn.resolve();
      await stopIsolate();
      await startIsolate();
      assert.equal((await findCommand('archive-probe-cancel')).status, 'cancelled');
      assert.equal((await request(`${threadPath}/unarchive`, {})).runtimeStarted, false);
      await send('archive-probe-survive');
      await until(() => scheduledModelInputs.includes('archive-probe-survive'), 'new command reaches model after unarchive');
      assert.equal(scheduledModelInputs.includes('archive-probe-cancel'), false, 'cancelled command never reaches the model');
      return;
    }
    if (containerProbe) {
      const parent = await request('/protoclaw/prebuilt_sessions', { agentId: 'programming-helper', openDirectory: cwd });
      await request('/protoclaw/start_agent', { agentId: 'programming-helper', sessionId: parent.session.id });
      dispatchCommands.set('container-dispatch-probe', `send ${worker.threadId} container-key 'coder-probe-report-1'`);
      await request(`/protoclaw/threads/${parent.threadId}/commands`, { text: 'container-dispatch-probe' });
      const command = await until(async () => (await request(`/protoclaw/threads/${worker.threadId}`)).thread.commands
        .find(entry => entry.source === 'coder_shell'), 'container uses the original command inbox');
      await until(() => observedDeliveries.includes(command.commandId), 'container reply reaches the original sender').catch(async error => {
        t.diagnostic(JSON.stringify({ toolReplies, observedDeliveries, delivery: await request(`/protoclaw/threads/${worker.threadId}/deliver`, {}) }));
        throw error;
      });
      releaseFirstFollowup.resolve();
      assert.ok(toolReplies.some(text => text.includes(`sent ${command.commandId} duplicate=false`)));
      dispatchCommands.set('container-result-probe', `result ${worker.threadId}`);
      await request(`/protoclaw/threads/${parent.threadId}/commands`, { text: 'container-result-probe' });
      await until(() => toolReplies.some(text => text.includes(`result threadId=${worker.threadId}`)
        && text.includes('coder-probe-report-1')), 'container reply can be read by thread');
      ledger = openCoderJobLedger(join(data, 'workspaces', 'coder'));
      assert.equal(ledger.ownsExecutionTarget(worker.threadId), false);
      return;
    }
    if (ownershipProbe) {
      const origin = await request('/protoclaw/prebuilt_sessions', { agentId: 'programming-helper', openDirectory: cwd });
      ledger = openCoderJobLedger(join(data, 'workspaces', 'coder'));
      const { jobId } = ledger.submit({ recipientThreadId: origin.threadId, targetThreadId: worker.threadId,
        requestKey: 'shell-ownership', instruction: 'coder-stop-probe-request' });
      await until(() => readFile(join(cwd, 'probe-started'), 'utf8').catch(() => ''), 'owned Bash child started');
      await until(async () => (await request(`/protoclaw/threads/${worker.threadId}/events?after=0`)).events
        .some(event => event.type === 'turn.completed'), 'job reached the background wait');
      assert.equal(ledger.get(jobId).result, null);
      await writeFile(join(cwd, 'probe-release'), 'release');
      const result = await until(() => ledger.get(jobId).result, 'owned Shell wakeup settles the job');
      assert.deepEqual(result, { outcome: 'completed', report: 'owned-wakeup-report' });
      return;
    }
    if (rotationProbe) {
      const origin = await request('/protoclaw/prebuilt_sessions', { agentId: 'programming-helper', openDirectory: cwd });
      ledger = openCoderJobLedger(join(data, 'workspaces', 'coder'));
      const { jobId } = ledger.submit({ recipientThreadId: origin.threadId, targetThreadId: worker.threadId,
        requestKey: 'rotate-running', instruction: 'coder-probe-rotate' });
      if (backgroundRotation) {
        await until(() => readFile(join(cwd, 'probe-started'), 'utf8').catch(() => ''), 'background child started');
        await until(() => stdout.includes('status=completed, segments='), 'original turn suspended normally');
        const running = await request(`/protoclaw/threads/${worker.threadId}`);
        assert.equal(running.thread.headSessionId, worker.clawSessionId);
        assert.equal(ledger.get(jobId).state, 'running');
        await writeFile(join(cwd, 'probe-release'), 'release');
      }
      await until(() => ledger.get(jobId).state === 'completed', 'same job publishes from the successor');
      const { thread } = await request(`/protoclaw/threads/${worker.threadId}`);
      assert.notEqual(thread.headSessionId, worker.clawSessionId);
      assert.equal(resumedJobs.length, 1);
      assert.match(resumedJobs[0], /原指令：coder-probe-rotate/);
      assert.equal(ledger.get(jobId).result.report, 'rotation-report');
      return;
    }
    if (unfinishedReplyProbe) {
      const sibling = await create();
      const workspace = join(data, 'workspaces', 'coder');
      ledger = openCoderJobLedger(workspace);
      const jobId = ledger.submit({ recipientThreadId: sibling.threadId, targetThreadId: worker.threadId,
        requestKey: 'report-before-stop', instruction: 'coder-probe-report-1' }).jobId;
      let requested = false;
      void replyRequested.promise.then(() => { requested = true; });
      await until(() => requested, 'model request is held before returning a final reply');
      const before = ledger.get(jobId);
      assert.equal(before.state, 'running');
      assert.equal(before.result, null);
      if (manualStopProbe) {
        const runtime = await request(`/protoclaw/runtime_status?agentId=coder&sessionId=${worker.clawSessionId}`);
        const base = `/api/agents/${encodeURIComponent(runtime.agent.runtime_session_id)}`;
        const target = await until(async () => (await request(`${base}/notification`)).stopTarget, 'observed stop target');
        const old = await fetch(ready.url + `${base}/interrupt`, { method: 'POST' });
        assert.ok(old.status === 404 || old.status === 410);
        let body = { operationId: 'probe-stop', target };
        let admitted;
        if (browserStopProbe) {
          const { chromium } = await import('playwright');
          const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
          const browser = await chromium.launch({ executablePath });
          try {
            const page = await browser.newPage();
            await page.goto(ready.url, { waitUntil: 'domcontentloaded' });
            await page.locator(`[data-agent-id="${target.viewerId}"]`).click({ timeout: 8000 });
            const stop = page.locator('#persistent-action-btn.is-stop');
            const response = page.waitForResponse(res => res.request().method() === 'POST'
              && new URL(res.url()).pathname === `${base}/manual-stop`, { timeout: 8000 });
            const [receiptResponse] = await Promise.all([response, stop.click({ timeout: 8000 })]);
            body = receiptResponse.request().postDataJSON();
            assert.deepEqual(body.target, target);
            assert.equal(receiptResponse.request().headers()['x-idempotency-key'], body.operationId);
            assert.equal(receiptResponse.ok(), true);
            admitted = (await receiptResponse.json()).receipt;
            await stop.waitFor({ state: 'hidden', timeout: 8000 });
          } finally { await browser.close(); }
        } else if (remoteStopProbe) {
          const peerData = join(root, 'peer');
          const peer = spawn(process.execPath, [launcher, 'start', '--data-dir', peerData], { stdio: ['ignore', 'pipe', 'pipe'] });
          let peerReady;
          let peerOutput = '';
          createInterface({ input: peer.stdout }).on('line', line => {
            peerOutput += `${line}\n`;
            if (line.startsWith('{"event":"ready"')) peerReady = JSON.parse(line);
          });
          peer.stderr.on('data', chunk => { peerOutput += chunk; });
          try {
            await until(() => peerReady || (peer.exitCode !== null && Promise.reject(new Error(peerOutput))), 'remote proxy host ready');
            const setup = await fetch(`${peerReady.url}/protoclaw/remote_connections`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: 'stop-peer', mode: 'manual', enabled: true, localPort: Number(new URL(ready.url).port) }),
            });
            assert.equal(setup.ok, true, await setup.text());
            const remote = `${peerReady.url}/api/agents/${encodeURIComponent(`remote:stop-peer:${target.viewerId}`)}`;
            const observation = await fetch(`${remote}/notification`);
            assert.equal(observation.ok, true);
            assert.deepEqual((await observation.json()).stopTarget, target);
            const headers = { 'content-type': 'application/json', 'x-idempotency-key': body.operationId };
            const legacy = await fetch(`${remote}/interrupt`, { method: 'POST', headers });
            assert.ok([403, 404, 410].includes(legacy.status));
            const submit = async (payload) => {
              const response = await fetch(`${remote}/manual-stop`, { method: 'POST', headers, body: JSON.stringify(payload) });
              const reply = await response.json();
              assert.equal(response.ok, true, JSON.stringify(reply));
              return reply.receipt;
            };
            admitted = await submit(body);
            const remoteOutcome = await until(async () => (await submit({ ...body, query: true })).outcome, 'remote receipt reaches terminal state');
            assert.equal(remoteOutcome.status, 'cancelled');
          } finally {
            const exit = peer.exitCode === null ? once(peer, 'exit') : null;
            const stopper = spawn(process.execPath, [launcher, 'stop', '--data-dir', peerData], { stdio: 'ignore' });
            const [code] = await once(stopper, 'exit');
            assert.equal(code, 0, peerOutput);
            await exit;
          }
        } else {
          admitted = (await request(`${base}/manual-stop`, body)).receipt;
        }
        assert.equal(admitted.admission, 'accepted');
        const settled = await until(async () => {
          const receipt = (await request(`${base}/manual-stop`, { ...body, query: true })).receipt;
          return receipt.outcome && receipt;
        }, 'durable stop outcome');
        assert.equal(settled.handoff, 'accepted');
        assert.equal(settled.outcome.status, 'cancelled');
        assert.deepEqual((await request(`${base}/manual-stop`, body)).receipt, settled);
        releaseReportTurn.resolve();
        if (upgradeStopProbe) {
          await stopIsolate();
          const oldQueue = join(data, 'viewer-queued-inputs', 'queued-inputs');
          await mkdir(oldQueue, { recursive: true });
          const legacy = join(oldQueue, 'agent-before-cutover.json');
          const input = { sessionId: worker.clawSessionId };
          const file = JSON.stringify({ items: [
            { ...input, id: 'unleased', text: 'legacy-upgrade-safe' },
            { ...input, id: 'leased', text: 'legacy-upgrade-uncertain', inputLease: { leaseId: 'old-lease' } },
          ] });
          await writeFile(legacy, file);
          await startIsolate();
          await until(() => upgradeInputs.length > 0, 'startup delivers the migrated input to the model');
          await until(async () => {
            const state = await request(`/protoclaw/threads/${worker.threadId}/events?after=0`);
            return state.events.some(event => event.type === 'turn.completed' && event.source === 'queued-input');
          }, 'migrated input turn completes');
          assert.deepEqual(upgradeInputs, ['legacy-upgrade-safe']);
          assert.deepEqual((await request(`${base}/manual-stop`, { ...body, query: true })).receipt,
            { ...settled, targetRetired: true });
          await stopIsolate();
          await startIsolate();
          await request('/protoclaw/start_agent', { agentId: 'coder', sessionId: worker.clawSessionId });
          const status = await request(`/protoclaw/runtime_status?agentId=coder&sessionId=${worker.clawSessionId}`);
          assert.deepEqual(await request(`/api/agents/${status.agent.runtime_session_id}/queued-inputs`), []);
          assert.deepEqual(upgradeInputs, ['legacy-upgrade-safe']);
          assert.equal(await readFile(legacy, 'utf8'), file);
        }
        return;
      }
      await request('/protoclaw/stop_agent', { agentId: 'coder', sessionId: worker.clawSessionId });
      releaseReportTurn.resolve();
      await stopIsolate();
      ledger.close();
      ledger = openCoderJobLedger(workspace, { migrate: false });
      const after = ledger.get(jobId);
      assert.equal(after.state, 'uncertain');
      assert.equal(after.result.outcome, 'interrupted');
      assert.notEqual(after.delivery, null);
      assert.equal(after.registeredReport, undefined, 'an unfinished reply was never published or registered');
      assert.deepEqual(observedDeliveries, []);
      return;
    }
    if (dispatchProbe) {
      const parent = await request('/protoclaw/prebuilt_sessions', { agentId: 'programming-helper', openDirectory: cwd });
      assert.ok(parent.threadId);
      const peer = await request('/protoclaw/prebuilt_sessions', { agentId: 'programming-helper', openDirectory: cwd });
      const firstRuntime = (await request('/protoclaw/start_agent', { agentId: 'programming-helper', sessionId: parent.session.id })).agent;
      const peerRuntime = (await request('/protoclaw/start_agent', { agentId: 'programming-helper', sessionId: peer.session.id })).agent;
      const firstViewer = firstRuntime?.runtime_session_id;
      const peerViewer = peerRuntime?.runtime_session_id;
      assert.match(firstViewer ?? '', /-\d+$/);
      assert.match(peerViewer ?? '', /-\d+$/);
      assert.notEqual(firstViewer, peerViewer);
      assert.equal(firstViewer.split('-').at(-1), peerViewer.split('-').at(-1), 'PH sessions share one OS process');
      ledger = openCoderJobLedger(join(data, 'workspaces', 'coder'));
      const obsolete = await fetch(`${ready.url}/protoclaw/threads/${worker.threadId}/commands`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'must not execute', source: 'coder_shell' }),
      });
      assert.equal(obsolete.status, 409);
      assert.equal((await obsolete.json()).code, 'coder_legacy_dispatch_disabled');
      dispatchCommands.set('dispatch-probe', `send ${worker.threadId} probe-key 'coder-probe-report-1'`);
      await request(`/protoclaw/threads/${parent.threadId}/commands`, { text: 'dispatch-probe' });
      const job = await until(() => ledger.listForPanel(parent.threadId)[0], 'public dispatch accepted');
      await until(() => observedDeliveries.includes(job.jobId), 'result reaches the PH model without watch');
      // The hand-off is the ledger fact: the provider still holds this turn
      // open, and the job is already recorded as processed.
      await until(() => ledger.get(job.jobId).delivery === 'followup_processed', 'hand-off settled while the follow-up turn is still running');
      assert.deepEqual(observedDeliveries, [job.jobId]);
      assert.ok(toolReplies.some(text => text.includes(`sent ${job.jobId} duplicate=false`)), 'send uses the existing receipt');
      const panel = await request('/protoclaw/feature-comms/request', { agentId: 'programming-helper',
        sessionId: parent.session.id, featureId: 'claw-coder-dispatch', channelId: 'coder-executions', requestType: 'list' });
      const card = panel.result.tasks.find(task => task.commandId === job.jobId);
      assert.equal(card?.status, 'completed');
      assert.equal(Object.hasOwn(card, 'delivery'), false);
      releaseFirstFollowup.resolve();
      await until(() => ledger.get(job.jobId).delivery === 'followup_processed', 'followup persisted');
      assert.equal(ledger.get(job.jobId).result.report, 'coder-probe-report-1');
      dispatchCommands.set('query-probe', `result ${worker.threadId}`);
      await request(`/protoclaw/threads/${parent.threadId}/commands`, { text: 'query-probe' });
      await until(() => toolReplies.some(text => text.includes(`result threadId=${worker.threadId}`)
        && text.includes('coder-probe-report-1')), 'result returns the Coder reply using the existing thread address');
      dispatchCommands.set('retry-probe', `send ${worker.threadId} probe-key 'coder-probe-report-1'`);
      await request(`/protoclaw/threads/${parent.threadId}/commands`, { text: 'retry-probe' });
      await until(() => toolReplies.some(text => text.includes(`sent ${job.jobId} duplicate=true`)),
        'retry returns the original command identity');
      const beforePeerQuery = toolReplies.length;
      dispatchCommands.set('peer-query-probe', `watch ${worker.threadId} --command=${job.jobId}`);
      await request(`/protoclaw/threads/${peer.threadId}/commands`, { text: 'peer-query-probe' });
      await until(() => toolReplies.slice(beforePeerQuery).some(text => text.includes('没有可关联的派发指令')), 'sibling cannot subscribe to another thread’s dispatch');
      assert.doesNotMatch(stdout, /IPC 消息缺少 __targetSessionId[^\n]*coder-job-dispatch-response/);
      assert.deepEqual(ledger.listForPanel(parent.threadId).map(row => row.jobId), [job.jobId]);
      assert.deepEqual(observedDeliveries, [job.jobId]);
      assert.deepEqual((await request(`/protoclaw/threads/${worker.threadId}`)).thread.commands, []);

      const priorPid = ready.pid;
      await stopIsolate();
      // Leave a published but unaccepted result on disk. Nothing can signal
      // the host while it is down; this must be found by startup reconciliation.
      const offline = ledger.submit({ recipientThreadId: parent.threadId, targetThreadId: worker.threadId,
        requestKey: 'offline-fixture', instruction: 'canceled while host is down' }).jobId;
      ledger.cancelQueued({ jobId: offline, recipientThreadId: parent.threadId, report: 'offline cancellation report' });
      assert.equal(ledger.get(offline).delivery, 'pending_acceptance');
      await startIsolate({ admitJobs: false });
      assert.notEqual(ready.pid, priorPid);
      await until(() => ledger.get(offline).delivery === 'pending_followup', 'paused host accepts an existing result while the sender is offline');
      assert.deepEqual(observedDeliveries, [job.jobId]);
      await request('/protoclaw/context_handoffs/compact_and_resume', { agentId: 'programming-helper',
        sessionId: parent.session.id, reason: 'trim', detached: false });
      const successor = await until(async () => {
        const { thread } = await request(`/protoclaw/threads/${parent.threadId}`);
        return thread.headSessionId !== parent.session.id && thread.headSessionId;
      }, 'recipient succession committed');
      assert.ok(successor);
      await until(() => ledger.get(offline).delivery === 'followup_processed', 'the new head of the original thread processes the pending result');
      for (const [marker, command, expected] of [
        ['paused-retry-probe', `send ${worker.threadId} probe-key 'coder-probe-report-1'`, [`sent ${job.jobId}`, 'duplicate=true']],
        ['paused-fresh-probe', `send ${worker.threadId} fresh-key 'must not execute'`, ['已暂停接收新工单']],
        ['paused-result-probe', `watch ${worker.threadId} --command=${offline}`, [`commandId=${offline}`, 'offline cancellation report']],
      ]) {
        const before = toolReplies.length;
        dispatchCommands.set(marker, command);
        await request(`/protoclaw/threads/${parent.threadId}/commands`, { text: marker });
        await until(() => toolReplies.slice(before).some(text => expected.every(part => text.includes(part))), marker);
      }
      const replay = await fetch(`${ready.url}/protoclaw/threads/${worker.threadId}/commands`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'must not execute', source: 'coder_shell' }),
      });
      assert.equal(replay.status, 409);
      assert.equal((await replay.json()).code, 'coder_legacy_dispatch_disabled');
      assert.deepEqual(new Set(ledger.listForPanel(parent.threadId).map(row => row.jobId)), new Set([offline, job.jobId]));
      assert.deepEqual(observedDeliveries, [job.jobId, offline]);
      assert.deepEqual((await request(`/protoclaw/threads/${worker.threadId}`)).thread.commands, []);
      return;
    }
    const sibling = await create();
    // Viewer identities end in the process PID; verify the two sessions really share a process.
    const pid = id => id.match(/-(\d+)$/)?.[1];
    assert.ok(pid(worker.viewerAgentId));
    assert.notEqual(worker.viewerAgentId, sibling.viewerAgentId);
    assert.equal(pid(worker.viewerAgentId), pid(sibling.viewerAgentId));
    let jobId;
    let executingSession = worker.clawSessionId;
    let activeSiblingViewer = sibling.viewerAgentId;
    let boardCursor = 0;
    if (durable) {
      ledger = openCoderJobLedger(join(data, 'workspaces', 'coder'));
      await request('/protoclaw/stop_agent', { agentId: 'coder', sessionId: sibling.clawSessionId });
      const submit = (instruction) => ledger.submit({ recipientThreadId: sibling.threadId,
        targetThreadId: worker.threadId, requestKey: instruction, instruction }).jobId;
      const first = submit('coder-probe-report-1');
      await until(() => ledger.get(first).state === 'completed', 'first explicit report persisted');
      const oldIdentity = ledger.inspectExecution(worker.threadId).runtimeIdentity;
      const restarted = await request('/protoclaw/restart_agent', { agentId: 'coder', sessionId: worker.clawSessionId });
      assert.ok(restarted.agent?.runtime_session_id);
      assert.notEqual(restarted.agent.runtime_session_id, worker.viewerAgentId);
      await until(() => ledger.get(first).delivery === 'pending_followup', 'host accepted report with recipient offline');
      assert.deepEqual(observedDeliveries, [], 'offline acceptance did not start the recipient');
      const priorPid = ready.pid;
      await stopIsolate();
      await startIsolate({ admitJobs: false });
      assert.notEqual(ready.pid, priorPid, 'the host process was replaced with admission paused');
      assert.equal(ledger.get(first).delivery, 'pending_followup');
      assert.deepEqual(observedDeliveries, [], 'host restart did not replay a recipient turn');
      const resumedSibling = await request('/protoclaw/restart_agent', { agentId: 'coder', sessionId: sibling.clawSessionId });
      activeSiblingViewer = resumedSibling.agent?.runtime_session_id;
      assert.ok(activeSiblingViewer);
      await until(() => observedDeliveries.length > 0, 'first report reaches the model');
      assert.deepEqual(observedDeliveries, [first]);
      // The provider holds this follow-up turn open. The hand-off to the
      // session input is the ledger fact, so the job is already processed.
      await until(() => ledger.get(first).delivery === 'followup_processed',
        'hand-off settled while the follow-up turn is still running');
      const second = submit('coder-probe-report-2');
      // A busy recipient does not hold the next notice back: it is handed to
      // the session input at once and read at the running turn's next step
      // boundary.
      await until(() => ledger.get(second).delivery === 'followup_processed',
        'second report handed to the session input during the first follow-up turn');
      assert.equal(ledger.get(second).state, 'completed');
      assert.deepEqual(observedDeliveries, [first], 'a queued notice is not read before the running turn reaches a step boundary');
      assert.notEqual(ledger.inspectExecution(worker.threadId).runtimeIdentity, oldIdentity);
      assert.throws(() => ledger.claimNext({ targetThreadId: worker.threadId, runtimeIdentity: oldIdentity }), { code: 'stale_target' });
      releaseFirstFollowup.resolve();
      await until(() => observedDeliveries.length > 1, 'queued notice is read at the step boundary');
      assert.deepEqual(observedDeliveries, [first, second], 'reports reach the model in order');
      const interrupted = submit('interrupted-receipt');
      // Publish a terminal result without another Coder turn, to isolate the
      // recipient lifecycle. The executing target need not be online for this.
      ledger.cancelQueued({ jobId: interrupted, recipientThreadId: sibling.threadId, report: 'canceled for delivery probe' });
      await until(() => observedDeliveries.includes(interrupted), 'third report reaches the model');
      await until(() => ledger.get(interrupted).delivery === 'followup_processed', 'third hand-off settled');
      await request('/protoclaw/stop_agent', { agentId: 'coder', sessionId: sibling.clawSessionId });
      releaseInterruptedFollowup.resolve();
      // Stopping the session after the hand-off neither reopens the notice
      // nor reopens the grant; whether the model finished reading it is the
      // session's own concern.
      assert.equal(ledger.get(interrupted).delivery, 'followup_processed');
      const resumedAgain = await request('/protoclaw/restart_agent', { agentId: 'coder', sessionId: sibling.clawSessionId });
      activeSiblingViewer = resumedAgain.agent?.runtime_session_id;
      assert.ok(activeSiblingViewer);
      const after = submit('after-interrupted-receipt');
      ledger.cancelQueued({ jobId: after, recipientThreadId: sibling.threadId, report: 'subsequent result' });
      await until(() => ledger.get(after).delivery === 'followup_processed', 'later report processes after recipient restart');
      await until(() => observedDeliveries.includes(after), 'later report reaches the restarted recipient');
      assert.deepEqual(observedDeliveries.slice(0, 3), [first, second, interrupted]);
      assert.equal(ledger.get(interrupted).delivery, 'followup_processed', 'the interrupted hand-off was not granted again');
      t.diagnostic(`deliveries observed by the model: ${observedDeliveries.join(', ')}`);
      await request('/protoclaw/context_handoffs/compact_and_resume', {
        agentId: 'coder', sessionId: worker.clawSessionId, reason: 'trim', detached: false,
      });
      executingSession = await until(async () => {
        const { thread } = await request(`/protoclaw/threads/${worker.threadId}`);
        return thread?.headSessionId !== worker.clawSessionId && thread?.headSessionId;
      }, 'committed WorkThread successor');
      await until(() => !ledger.inspectExecution(worker.threadId).handoff, 'activated execution slot');
      boardCursor = (await request(`/protoclaw/threads/${worker.threadId}/events?after=0`)).cursor;
      jobId = submit('coder-stop-probe-request');
    } else {
      await request(`/protoclaw/threads/${worker.threadId}/commands`, { text: 'coder-stop-probe-request' });
    }
    await until(() => readFile(join(cwd, 'probe-started'), 'utf8').catch(() => null), 'real Bash child start');
    // Wait for the turn's own save, then mark the file so an earlier checkpoint
    // cannot be mistaken for the final save produced by session retirement.
    if (durable) {
      // The recipient's follow-up turns have no fixed count any more, so the
      // tool turn is recognised by its own completion event on the board.
      await until(async () => (await request(`/protoclaw/threads/${worker.threadId}/events?after=${boardCursor}`)).events
        .some(event => event.type === 'turn.completed' && event.sessionId === executingSession), 'background tool turn completed');
    } else {
      await until(() => (stdout.match(/status=completed, segments=/g) ?? []).length > 0, 'background tool turn completed');
    }
    if (suspendedInterruptProbe) {
      const running = await request(`/protoclaw/runtime_status?agentId=coder&sessionId=${executingSession}`);
      const viewerId = running.agent.runtime_session_id;
      assert.ok(viewerId);
      assert.equal(ledger.get(jobId).state, 'running');
      const path = `/api/agents/${encodeURIComponent(viewerId)}`;
      const notification = await request(`${path}/notification`);
      assert.equal(notification.stopTarget, undefined);
      const retired = await fetch(ready.url + `${path}/interrupt`, { method: 'POST' });
      assert.ok(retired.status === 404 || retired.status === 410, `legacy route returned ${retired.status}`);
      assert.equal(ledger.get(jobId).result, null);
      assert.equal(ledger.activeExecution(worker.threadId).jobId, jobId);
      await writeFile(join(cwd, 'probe-release'), 'release');
      return;
    }
    const snapshot = join(data, 'workspaces', 'coder', 'sessions', `${executingSession}.json`);
    const stamp = new Date(0);
    await utimes(snapshot, stamp, stamp);
    const status = await request('/protoclaw/stop_agent', { agentId: 'coder', sessionId: executingSession });
    assert.equal(status.status, 'stopped');
    assert.equal(status.selectedSessionId, executingSession);
    assert.ok((await stat(snapshot)).mtimeMs > stamp.getTime(), 'stop rewrote the session snapshot');
    assert.ok(JSON.parse(await readFile(snapshot, 'utf8')));
    const siblingStatus = await request(`/protoclaw/runtime_status?agentId=coder&sessionId=${sibling.clawSessionId}`);
    assert.equal(siblingStatus.ready, true);
    assert.equal(siblingStatus.agent.runtime_session_id, activeSiblingViewer);
    await writeFile(join(cwd, 'probe-after-stop'), 'stop returned');
    const effects = await until(async () => {
      const content = await readFile(join(cwd, 'probe-effects'), 'utf8').catch(() => '');
      return content.length >= 3 && content.length;
    }, 'new writes after confirmed stop', 2000);
    t.diagnostic(`snapshot confirmed, sibling still ready, ${effects} new writes after stop`);
    if (ledger) {
      await until(() => ledger.get(jobId).state === 'uncertain', 'stopped job marked for review');
      assert.equal(ledger.get(jobId).result.outcome, 'interrupted');
      assert.equal(ledger.activeExecution(worker.threadId).jobId, jobId);

      const probePid = Number(await readFile(join(cwd, 'probe-started'), 'utf8'));
      assert.ok(Number.isSafeInteger(probePid) && probePid > 0);
      const reviewPath = join(root, 'review.json');
      const review = { operatorId: 'probe-operator', outcome: 'failed', report: 'probe stopped after external writes',
        evidence: `Verified probe child ${probePid} exited after releasing it` };
      const operate = (...args) => promisify(execFile)(process.execPath,
        ['scripts/coder-job-review.mjs', data, ...args], { timeout: 4000, windowsHide: true });
      const shown = JSON.parse((await operate('show', jobId)).stdout);
      assert.equal(shown.job.state, 'uncertain');
      assert.equal(shown.slot.job.jobId, jobId);
      await writeFile(reviewPath, JSON.stringify({ ...review, stopped: false }));
      await assert.rejects(operate('resolve', jobId, reviewPath), error => error.code === 1 && error.stderr.includes('停稳'));
      assert.equal(ledger.activeExecution(worker.threadId).jobId, jobId);

      await writeFile(join(cwd, 'probe-release'), 'release');
      await until(() => {
        try { process.kill(probePid, 0); return false; }
        catch (error) { if (error.code === 'ESRCH') return true; throw error; }
      }, 'fixture child has exited', 3000);
      await until(() => observedDeliveries.includes(jobId), 'interruption notification reaches the original recipient');
      assert.equal(ledger.get(jobId).result.outcome, 'interrupted', 'the delivered result remains an interruption');
      assert.equal(ledger.activeExecution(worker.threadId).jobId, jobId, 'the host never retries this execution');
    }
  } catch (error) {
    t.diagnostic(stdout);
    throw error;
  } finally {
    releaseFirstFollowup.resolve();
    releaseInterruptedFollowup.resolve();
    releaseReportTurn.resolve();
    releaseScheduledTurn.resolve();
    await writeFile(join(cwd, 'probe-release'), 'release').catch(() => {});
    if (isolate?.exitCode === null) {
      const child = spawn(process.execPath, [launcher, 'stop', '--data-dir', data, '--timeout', '5000'], { stdio: 'ignore' });
      const [code] = await once(child, 'exit');
      stopped = code === 0;
    } else stopped = !isolate || isolate.exitCode === 0;
    ledger?.close();
    provider.close();
    provider.closeAllConnections();
    if (stopped) await rm(root, { recursive: true, force: true });
    else t.diagnostic(`Isolation cleanup not confirmed; kept ${root}`);
  }
});
