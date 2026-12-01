/**
 * Generic Thread CLI black-box tests.
 *
 * The test server only checks the CLI-to-HTTP mapping; Thread semantics are
 * covered by test/thread-control.test.js.
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'claw.mjs');

const servers = [];

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

async function startFakeClawServer() {
  const requests = [];
  const watchState = { showCalls: 0 };
  let status = 200;
  const server = http.createServer(async (req, res) => {
    status = 200;
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });

    let payload = { ok: true };
    if (req.url === '/protoclaw/threads?agentId=coder') {
      // ADR-0041：列表标题来自 head Session 的索引标题（headSessionTitle），
      // 线程记录自身的 title 不再参与展示。
      payload = { ok: true, threads: [{ threadId: 'wt-1', agentId: 'coder', status: 'idle', lifeState: 'executing', headSessionTitle: '工单025', headSessionId: 's-1' }] };
    } else if (req.url === '/protoclaw/threads' && req.method === 'POST') {
      payload = { ok: true, thread: { threadId: 'wt-new', agentId: 'coder', status: 'idle', headSessionId: 's-1' } };
    } else if (req.url === '/protoclaw/prebuilt_sessions' && req.method === 'POST') {
      payload = {
        ok: true,
        session: { id: 'session-new', title: '工单025' },
        threadId: 'wt-new-thread',
        targetSessionId: 'session-new',
      };
    } else if (req.url === '/protoclaw/threads/wt-1' && req.method === 'GET') {
      payload = { ok: true, thread: { threadId: 'wt-1', lifeState: 'executing', failed: false } };
    } else if (req.url === '/protoclaw/threads/wt-idle' && req.method === 'GET') {
      payload = { ok: true, thread: { threadId: 'wt-idle', lifeState: 'idle' } };
    } else if (req.url === '/protoclaw/threads/wt-idle/commands') {
      payload = { ok: true, command: { commandId: 'cmd-idle', status: 'pending' }, duplicate: false };
    } else if (req.url === '/protoclaw/threads/wt-1/events?after=2') {
      payload = { ok: true, events: [{ type: 'turn.completed', turn: 1 }], cursor: 3 };
    } else if (req.url === '/protoclaw/threads/wt-1/commands') {
      payload = { ok: true, command: { commandId: 'cmd-1', status: 'pending', kind: 'user_message' }, duplicate: false, delivery: { delivered: true } };
    } else if (req.url === '/protoclaw/threads/wt-1/head') {
      // ADR-0047 阶段 4：head 推进响应携带 unresolved 清单与投递事实
      payload = {
        ok: true,
        thread: { threadId: 'wt-1', status: 'idle', headSessionId: 's-2' },
        unresolved: [{ unresolvedId: 'ur-1', commandId: 'cmd-1', reason: 'no_positive_reference', fromHeadSessionId: 's-1' }],
        delivery: { attempted: 1, delivered: 0, reason: 'runtime_not_accepting' },
      };
    } else if (req.url === '/protoclaw/threads/wt-2/head') {
      // 干净换头：unresolved 为空数组（text 模式不打印清单，只报投递事实）
      payload = { ok: true, thread: { threadId: 'wt-2', status: 'idle', headSessionId: 's-2' }, unresolved: [], delivery: { attempted: 0, delivered: 0 } };
    } else if (req.url === '/protoclaw/threads/wt-watch' && req.method === 'GET') {
      watchState.showCalls += 1;
      // 首查 executing（在办），之后 idle + 无 pending → 配合事件游标落定
      const executing = watchState.showCalls === 1;
      payload = { ok: true, thread: { threadId: 'wt-watch', status: 'open', lifeState: executing ? 'executing' : 'idle', failed: false, commands: [] } };
    } else if (req.url === '/protoclaw/threads/wt-watch/events') {
      payload = { ok: true, events: [], cursor: 1 };
    } else if (req.url === '/protoclaw/threads/wt-watch/events?after=1') {
      payload = { ok: true, events: [{ type: 'turn.completed', turn: 1 }], cursor: 2 };
    } else if (req.url === '/protoclaw/threads/wt-stuck' && req.method === 'GET') {
      payload = { ok: true, thread: { threadId: 'wt-stuck', status: 'open', lifeState: 'executing', failed: false, commands: [] } };
    } else if (req.url === '/protoclaw/threads/wt-stuck/events') {
      payload = { ok: true, events: [], cursor: 0 };
    } else if (req.url === '/protoclaw/threads/wt-archived' && req.method === 'GET') {
      // 归档快照的真实形态：归档是宿主层标记，record status 仍 open，
      // 合成 lifeState=archived（thread-routes _attachLifeState）
      payload = { ok: true, thread: { threadId: 'wt-archived', status: 'open', lifeState: 'archived', failed: false, commands: [] } };
    } else if (req.url === '/protoclaw/threads/wt-archived/events') {
      payload = { ok: true, events: [], cursor: 0 };
    } else if (req.url === '/protoclaw/threads/wt-deleted' && req.method === 'GET') {
      status = 404;
      payload = { ok: false, code: 'thread_not_found', message: 'Thread not found' };
    } else if (req.url === '/protoclaw/threads/wt-deleted/events') {
      // 删除后 events 端点返回 200 空事件（board 状态缺失 → 空窗口）
      payload = { ok: true, events: [], cursor: 0 };
    } else if (req.url === '/protoclaw/threads/wt-orphan' && req.method === 'GET') {
      // 孤儿执行：runtime 死亡后看板残留 running，事件停滞，进程不在
      payload = { ok: true, thread: { threadId: 'wt-orphan', status: 'open', lifeState: 'executing', failed: false, commands: [], lastEventAt: Date.now() - 10 * 60_000, headRuntimeRunning: false } };
    } else if (req.url === '/protoclaw/threads/wt-orphan/events') {
      payload = { ok: true, events: [], cursor: 0 };
    } else if (req.url === '/protoclaw/threads/wt-long' && req.method === 'GET') {
      // 长工具调用：turn.started 后事件停滞但 head runtime 进程存活——
      // 不报 stalled，watch 挂到工具超时（豁免用例）
      payload = { ok: true, thread: { threadId: 'wt-long', status: 'open', lifeState: 'executing', failed: false, commands: [], lastEventAt: Date.now() - 10 * 60_000, headRuntimeRunning: true } };
    } else if (req.url === '/protoclaw/threads/wt-long/events') {
      payload = { ok: true, events: [], cursor: 0 };
    } else if (req.url === '/protoclaw/threads/wt-1/archive') {
      payload = { ok: true, threadId: 'wt-1', cleanup: { status: 'complete', commandsCancelled: 1, inflightDrain: { count: 0, commandIds: [] }, handoffConverged: false } };
    } else if (req.url === '/protoclaw/threads/wt-1/unarchive') {
      payload = { ok: true, threadId: 'wt-1' };
    } else if (req.url === '/protoclaw/threads/wt-1/resume') {
      payload = { ok: true, board: { status: 'idle' } };
    }

    res.setHeader('Content-Type', 'application/json');
    res.statusCode = status;
    res.end(JSON.stringify(payload));
  });
  await listenHttp(server);
  servers.push(server);
  return { port: server.address().port, requests };
}

function runCli(port, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test('claw threads maps generic commands to Thread HTTP routes', async () => {
  const fake = await startFakeClawServer();

  const listed = await runCli(fake.port, ['threads', 'list', '--agent', 'coder', '--format', 'json']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).threads[0], {
    threadId: 'wt-1', agentId: 'coder', status: 'idle', lifeState: 'executing', headSessionTitle: '工单025', headSessionId: 's-1',
  });

  const created = await runCli(fake.port, [
    'threads', 'create', '--agent', 'coder', '--session', 's-1', '--title', 'demo',
    '--mode', 'autonomous', '--format', 'json',
  ]);
  assert.equal(created.code, 0, created.stderr);
  const createRequest = fake.requests.find((request) => request.method === 'POST' && request.url === '/protoclaw/threads');
  assert.deepEqual(createRequest.body, {
    agentId: 'coder', sessionId: 's-1', title: 'demo', mode: 'autonomous',
  });

  const events = await runCli(fake.port, ['threads', 'events', 'wt-1', '--after', '2', '--format', 'jsonl']);
  assert.equal(events.code, 0, events.stderr);
  assert.deepEqual(JSON.parse(events.stdout.trim()), { type: 'turn.completed', turn: 1 });

  const sent = await runCli(fake.port, [
    'threads', 'send', 'wt-1', '--text', '继续执行', '--kind', 'external',
    '--source', 'cli', '--idempotency-key', 'cli-1', '--format', 'json',
  ]);
  assert.equal(sent.code, 0, sent.stderr);
  const sendRequest = fake.requests.find((request) => request.url === '/protoclaw/threads/wt-1/commands');
  assert.deepEqual(sendRequest.body, {
    text: '继续执行', kind: 'external', source: 'cli', idempotencyKey: 'cli-1',
  });

  const advanced = await runCli(fake.port, [
    'threads', 'advance', 'wt-1', '--to-session', 's-2', '--from-session', 's-1',
    '--expected-revision', '7', '--end-kind', 'context_rotation', '--format', 'json',
  ]);
  assert.equal(advanced.code, 0, advanced.stderr);
  const advanceRequest = fake.requests.find((request) => request.url === '/protoclaw/threads/wt-1/head');
  assert.deepEqual(advanceRequest.body, {
    toSessionId: 's-2', fromSessionId: 's-1', expectedRevision: 7, endKind: 'context_rotation',
  });
  // json 模式：unresolved 清单与投递事实全量透传（ADR-0047 阶段 4 契约）
  const advancedJson = JSON.parse(advanced.stdout);
  assert.equal(advancedJson.unresolved[0].unresolvedId, 'ur-1');
  assert.equal(advancedJson.delivery.delivered, 0);

  // text 模式：unresolved 清单与投递事实必须出现在 stdout，不得被 thread
  // 摘要吞掉——手动换头是免播路径，CLI 是操作者的唯一发现面
  const advancedText = await runCli(fake.port, [
    'threads', 'advance', 'wt-1', '--to-session', 's-2', '--from-session', 's-1',
  ]);
  assert.equal(advancedText.code, 0, advancedText.stderr);
  assert.match(advancedText.stdout, /ur-1/);
  assert.match(advancedText.stdout, /no_positive_reference/);
  assert.match(advancedText.stdout, /cmd-1/);
  assert.match(advancedText.stdout, /Delivery: attempted=1 delivered=0/);

  // 干净换头（unresolved 空）：不打印清单标题，投递事实照报
  const cleanText = await runCli(fake.port, [
    'threads', 'advance', 'wt-2', '--to-session', 's-2', '--from-session', 's-1',
  ]);
  assert.equal(cleanText.code, 0, cleanText.stderr);
  assert.ok(!/Unresolved/.test(cleanText.stdout), '空清单不得打印未决标题');
  assert.match(cleanText.stdout, /Delivery: attempted=0 delivered=0/);
});

test('claw sessions create maps to prebuilt session API and prints thread handle', async () => {
  const fake = await startFakeClawServer();
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'claw-cli-coder-'));
  try {
    const result = await runCli(fake.port, [
      'sessions', 'create', '--agent', 'coder',
      '--title', '工单025', '--dir', workDir, '--runtime-mode', 'standard', '--format', 'json',
    ]);
  assert.equal(result.code, 0, result.stderr);
  const createRequest = fake.requests.find((request) => request.url === '/protoclaw/prebuilt_sessions');
    assert.deepEqual(createRequest.body, {
      agentId: 'coder', title: '工单025', openDirectory: workDir, runtimeMode: 'standard',
    });
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.threadId, 'wt-new-thread');
    assert.equal(parsed.session.id, 'session-new');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('claw sessions create --agent coder 无 --dir → 本地拒绝，不触网（目录必填）', async () => {
  const fake = await startFakeClawServer();

  const rejected = await runCli(fake.port, [
    'sessions', 'create', '--agent', 'coder',
  ]);
  assert.equal(rejected.code, 1, rejected.stdout);
  assert.ok(rejected.stderr.includes('--dir 必填'), rejected.stderr);
  assert.ok(
    !fake.requests.some((request) => request.url === '/protoclaw/prebuilt_sessions'),
    '前置校验失败不得发出创建请求（fail-fast）',
  );

  // 显式 --dir 时正常放行
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'claw-cli-coder-'));
  try {
    const ok = await runCli(fake.port, [
      'sessions', 'create', '--agent', 'coder',
      '--dir', workDir, '--runtime-mode', 'standard', '--format', 'json',
    ]);
    assert.equal(ok.code, 0, ok.stderr);
    const createRequest = fake.requests.find((request) => request.url === '/protoclaw/prebuilt_sessions');
    assert.equal(createRequest.body.openDirectory, workDir);
    assert.equal(createRequest.body.runtimeMode, 'standard');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('threads send --wait-started reports turn start and timeout via lifeState polling', async () => {
  const fake = await startFakeClawServer();

  const started = await runCli(fake.port, [
    'threads', 'send', 'wt-1', '--text', '开工', '--wait-started', '5', '--format', 'json',
  ]);
  assert.equal(started.code, 0, started.stderr);
  const startedPayload = JSON.parse(started.stdout);
  assert.equal(startedPayload.started, true);
  assert.equal(startedPayload.lifeState, 'executing');

  const timedOut = await runCli(fake.port, [
    'threads', 'send', 'wt-idle', '--text', '开工', '--wait-started', '1', '--format', 'json',
  ]);
  assert.equal(timedOut.code, 0, timedOut.stderr);
  const timedOutPayload = JSON.parse(timedOut.stdout);
  assert.equal(timedOutPayload.started, false);
});

test('claw threads maps archive/unarchive/resume to Thread HTTP routes', async () => {
  const fake = await startFakeClawServer();

  const archived = await runCli(fake.port, ['threads', 'archive', 'wt-1', '--format', 'json']);
  assert.equal(archived.code, 0, archived.stderr);
  const archiveRequest = fake.requests.find((r) => r.url === '/protoclaw/threads/wt-1/archive' && r.method === 'POST');
  assert.ok(archiveRequest, 'archive → POST /threads/:id/archive（整 Thread 语义，响应含 cleanup 事实）');
  const archivedPayload = JSON.parse(archived.stdout);
  assert.equal(archivedPayload.cleanup.commandsCancelled, 1, '归档响应以实际 Thread 为主体（取消事实透传）');

  const unarchived = await runCli(fake.port, ['threads', 'unarchive', 'wt-1', '--format', 'json']);
  assert.equal(unarchived.code, 0, unarchived.stderr);
  assert.ok(fake.requests.some((r) => r.url === '/protoclaw/threads/wt-1/unarchive' && r.method === 'POST'));

  const resumed = await runCli(fake.port, ['threads', 'resume', 'wt-1', '--source', 't007', '--format', 'json']);
  assert.equal(resumed.code, 0, resumed.stderr);
  const resumeRequest = fake.requests.find((r) => r.url === '/protoclaw/threads/wt-1/resume');
  assert.deepEqual(resumeRequest.body, { source: 't007' });

  const closed = await runCli(fake.port, ['threads', 'close', 'wt-1', '--reason', 't007', '--format', 'json']);
  assert.notEqual(closed.code, 0, 'closed is not a user-facing lifecycle operation');
  assert.ok(!fake.requests.some((r) => r.url === '/protoclaw/threads/wt-1/close'));
});

test('claw threads validates required options without contacting the server', async () => {
  const result = await runCli('1', ['threads', 'create', '--agent', 'coder']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /缺少 --session 参数/);

  const missingFromSession = await runCli('1', [
    'threads', 'advance', 'wt-1', '--to-session', 's-2',
  ]);
  assert.notEqual(missingFromSession.code, 0);
  assert.match(missingFromSession.stderr, /--from-session 必填/, 'K23：head 推进必须显式携带当前 head');

  const invalidRevision = await runCli('1', [
    'threads', 'advance', 'wt-1', '--to-session', 's-2', '--from-session', 's-1', '--expected-revision', 'not-a-number',
  ]);
  assert.notEqual(invalidRevision.code, 0);
  assert.match(invalidRevision.stderr, /--expected-revision 必须是非负整数/);
});

test('claw threads help is available without a server', async () => {
  const result = await runCli('1', ['threads', 'help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /claw threads list/);
  assert.doesNotMatch(result.stdout, /claw threads close/);
});

test('threads text output is compact and exposes dispatch-critical fields', async () => {
  const fake = await startFakeClawServer();

  const listed = await runCli(fake.port, ['threads', 'list', '--agent', 'coder']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /wt-1\s+\[idle\|executing\]/);
  assert.match(listed.stdout, /"工单025"/);

  const shown = await runCli(fake.port, ['threads', 'show', 'wt-1']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /lifeState: executing/);
  assert.match(shown.stdout, /failed: false/);

  const sent = await runCli(fake.port, ['threads', 'send', 'wt-1', '--text', 'X'.repeat(5000)]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stdout, /sent cmd-1\s+kind=user_message\s+duplicate=false\s+delivered=true/);
  assert.ok(!sent.stdout.includes('X'.repeat(100)), 'text 输出不得回显工单全文');
});

test('threads watch settles on turn.completed and reports timeout via exit code', async () => {
  const fake = await startFakeClawServer();

  const settled = await runCli(fake.port, [
    'threads', 'watch', 'wt-watch', '--interval', '0.3', '--timeout', '5',
  ]);
  assert.equal(settled.code, 0, settled.stderr);
  assert.match(settled.stdout, /event: turn\.completed turn=1/);
  assert.match(settled.stdout, /watch done: turn\.completed \| life=idle failed=false/);

  const timedOut = await runCli(fake.port, [
    'threads', 'watch', 'wt-stuck', '--interval', '0.3', '--timeout', '1',
  ]);
  assert.equal(timedOut.code, 2, timedOut.stderr);
  assert.match(timedOut.stdout, /watch done: timeout \| life=executing failed=false/);
});

test('threads watch 状态矩阵：归档/关闭终态按 lifeState 判定，删除即终态，孤儿执行停滞报 stalled', async () => {
  const fake = await startFakeClawServer();

  // 归档线程：lifeState=archived（record status 仍 open）→ 立即终态，
  // 不再靠 idle-no-pending 兜底退出（那会让调度方把归档误读为空闲落定）
  const archived = await runCli(fake.port, [
    'threads', 'watch', 'wt-archived', '--interval', '0.3', '--timeout', '5',
  ]);
  assert.equal(archived.code, 0, archived.stderr);
  assert.match(archived.stdout, /watch done: thread archived \| life=archived failed=false/);

  // 已删除：404 thread_not_found = 确定终态，立即返回，不与 server 不可达混同
  const deleted = await runCli(fake.port, [
    'threads', 'watch', 'wt-deleted', '--interval', '0.3', '--timeout', '5',
  ]);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /watch done: thread not found \| life=unknown/);
  const threadGets = fake.requests.filter((r) => r.method === 'GET' && r.url === '/protoclaw/threads/wt-deleted');
  assert.equal(threadGets.length, 1, '404 是确定终态，不应累计 3 次重试');

  // 孤儿执行：executing 且事件停滞且进程不在 → stalled（exit 3），不烧满 timeout
  const stalled = await runCli(fake.port, [
    'threads', 'watch', 'wt-orphan', '--interval', '0.3', '--timeout', '5',
  ]);
  assert.equal(stalled.code, 3, stalled.stderr);
  assert.match(stalled.stdout, /watch done: stalled \| life=executing failed=false/);
  assert.match(stalled.stdout, /detail: lifeState=executing 事件停滞/);
  assert.match(stalled.stdout, /head runtime 进程已不在/);

  // 长工具调用豁免：事件停滞但 head runtime 进程存活 → 不报 stalled，
  // watch 挂到工具超时（exit 2，正常续挂信号）
  const longRunning = await runCli(fake.port, [
    'threads', 'watch', 'wt-long', '--interval', '0.3', '--timeout', '1',
  ]);
  assert.equal(longRunning.code, 2, longRunning.stderr);
  assert.match(longRunning.stdout, /watch done: timeout \| life=executing failed=false/);
});
