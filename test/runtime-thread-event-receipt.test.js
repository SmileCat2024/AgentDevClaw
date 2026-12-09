/**
 * 真实 runtime 的线程事件上报接入轻量回执（POST /protoclaw/thread_events）。
 *
 * 夹具 test/fixtures/thread-event-probe —— 哑装配 BasicAgent + 脚本化模型，
 * 让真实 run-prebuilt-agent.js 走完一轮完整 call：callStarted 上报
 * turn.started，callFinished 上报 item.completed（agent_message）与
 * turn.completed。上报逻辑全在宿主脚本里，夹具不复制任何一行。
 *
 * 证明链：一台充当平台面的本地捕获服务器（PROTOCLAW_SERVER_ORIGIN）记录
 * 每个 thread_events 请求的请求头与请求体，并按"是否要求轻量回执"返回
 * 对应正文。断言三件事：
 *  - 真实 runtime 的每一次上报都显式请求轻量回执（不是测试替身模拟）；
 *  - 事件 payload 与上报顺序保持原契约（读捕获到的请求体即可）；
 *  - 回执裁剪不影响 runtime 继续工作（一轮 call 正常收尾）。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR 先于 import 设置）；Viewer 走随机
 * 端口 + 随机 UDS，不碰正式服务与真实用户数据。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import express from 'express';

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { startRuntimeViewer } from './helpers/runtime-viewer.js';
import { stopChild, waitForChildStdout } from './helpers/test-child-process.js';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-thread-receipt-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const { writeSessionIndex, closeAllSessionDbs } = await import('../server/shared/session-access.js');

const AGENT_ID = 'thread-event-probe-fixture';
const SESSION_ID = 'receipt-session';

/** 平台面替身：只记录并回执，不落看板（看板由真实路由测试覆盖）。 */
async function startPlatformCapture() {
  const requests = [];
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.post('/protoclaw/thread_events', (req, res) => {
    const prefer = String(req.headers.prefer || '');
    // 与服务端判定同口径：整头裸偏好才裁剪，测试替身不得比服务端宽松
    const minimal = prefer.trim().toLowerCase() === 'return=minimal';
    requests.push({ headers: { ...req.headers }, body: req.body, minimal });
    if (minimal) {
      res.set('Preference-Applied', 'return=minimal');
      res.json({ ok: true, applied: true });
      return;
    }
    res.json({ ok: true, applied: true, state: { workThreadId: 'wt-captured', executionEvents: [] } });
  });
  // 其余平台面调用（会话元数据回写 / 用量事件 / 运行期登记）一律成功回执。
  app.post(/.*/, (_req, res) => { res.json({ ok: true }); });
  app.get(/.*/, (_req, res) => { res.json({ ok: true }); });
  const server = await listenHttp(app);
  return { server, requests, origin: `http://127.0.0.1:${server.address().port}` };
}

test('real runtime asks for a minimal thread-event receipt and keeps the event contract', { timeout: 30000 }, async () => {
  let viewer;
  let runtime;
  let capture;
  let output = '';
  try {
    await writeSessionIndex(AGENT_ID, {
      activeSessionId: SESSION_ID,
      sessions: [{ id: SESSION_ID, title: 'receipt' }],
    });

    capture = await startPlatformCapture();
    const fixture = await startRuntimeViewer(DATA_ROOT, {
      PROTOCLAW_SERVER_ORIGIN: capture.origin,
    });
    viewer = fixture.viewer;

    runtime = fork('scripts/run-prebuilt-agent.js', ['test/fixtures/thread-event-probe', AGENT_ID, 'Probe', SESSION_ID], {
      env: fixture.env, silent: true,
    });
    runtime.stdout.on('data', (chunk) => { output += String(chunk); });
    runtime.stderr.on('data', (chunk) => { output += String(chunk); });

    await waitForChildStdout(runtime, `READY session=${SESSION_ID}`, 'runtime ready', 20000);
    const viewerOrigin = `http://127.0.0.1:${fixture.env.AGENTDEV_VIEWER_PORT}`;
    const agents = await (await fetch(`${viewerOrigin}/api/agents`)).json();
    const registered = (Array.isArray(agents) ? agents : agents?.agents ?? [])
      .find((entry) => entry?.connected === true);
    const viewerAgentId = registered?.id || registered?.agent_id;
    assert.ok(viewerAgentId, `child runtime must register with the Viewer: ${JSON.stringify(agents)}`);

    const turnResponse = await fetch(`${viewerOrigin}/api/agents/${encodeURIComponent(viewerAgentId)}/user-turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ping', source: 'test', sourceRef: 'ref-1', sessionId: SESSION_ID }),
    });
    assert.equal(turnResponse.status, 200, await turnResponse.text());

    const events = () => capture.requests.map((entry) => entry.body?.event || {});
    const types = () => events().map((event) => event.type);
    const deadline = Date.now() + 20000;
    while (!types().includes('turn.completed') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.ok(types().includes('turn.started'), `turn.started must be reported: ${types().join(',')}`);
    assert.ok(types().includes('item.completed'), `item.completed must be reported: ${types().join(',')}`);
    assert.equal(types().at(-1), 'turn.completed', `turn.completed closes the report sequence: ${types().join(',')}`);

    // 轻量回执是 runtime 显式协商的结果，不是服务端猜测
    for (const entry of capture.requests) {
      assert.equal(String(entry.headers.prefer || '').trim().toLowerCase(), 'return=minimal',
        `every report must send the bare whole-header preference: ${JSON.stringify(entry.body?.event?.type)}`);
      assert.equal(entry.minimal, true);
    }
    // 事件 payload 契约不变
    for (const entry of capture.requests) {
      assert.equal(entry.body.agentId, AGENT_ID);
      assert.equal(entry.body.sessionId, SESSION_ID);
      assert.equal(typeof entry.body.runtimeInstanceId, 'string');
      assert.equal(typeof entry.body.event?.type, 'string');
    }
    const messageItem = events()
      .filter((event) => event.type === 'item.completed' && event.item?.type === 'agent_message')
      .at(0);
    assert.equal(messageItem?.item?.text, 'thread event probe reply');
    assert.equal(events().at(-1)?.turnId !== undefined, true, 'terminal report keeps its turnId');

    // 裁剪回执不影响 runtime：进程仍存活，未因回包形态报错
    assert.equal(runtime.exitCode, null);
    assert.doesNotMatch(output, /post-call projection sync failed/);
  } catch (error) {
    error.message += `\n--- runtime output ---\n${output.slice(-3000)}`;
    throw error;
  } finally {
    await stopChild(runtime, 'thread event receipt runtime');
    await viewer?.stop();
    if (capture) await new Promise((resolve) => capture.server.close(resolve));
    closeAllSessionDbs();
    rmSync(DATA_ROOT, { recursive: true, force: true });
  }
});
