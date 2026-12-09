/**
 * 轮次终态事实发布测试（ADR-0042 决策 4，node:test）
 *
 * 锁定 POST /protoclaw/thread_events 落板后的可观察输出与回执协商：
 * - SSE 事实帧 thread.turn-completed / turn-failed / turn-cancelled：
 *   只对终态事件、只对看板归并成功（applied）的事件发布，帧携带线程
 *   身份与交付文本（resultText）——订阅方（前端线程面板、IM relay）
 *   依赖的形状；
 * - onTurnTerminalFact 订阅钩子：与 SSE 帧同一事实（OS 通知的接入点），
 *   订阅方抛错不得打断上报响应（上报是 runtime 的观测链，不是通知链）；
 * - 回执协商（Prefer: return=minimal）：未协商的调用方继续拿整份看板，
 *   协商的调用方拿到 ok/applied（未应用时带 reason）且不带 state；落板、
 *   事件顺序与游标、异常形态、终态扇出都不因回执裁剪而改变。
 *
 * 真实路径：createThreadControl 真实落盘 + 真实 board.recordRuntimeEvent
 * （含 session→thread 归并与看板状态迁移）；仅注入 SSE 发布器与订阅钩子
 * 作为观察点（两者本就是 setupThreadRoutes 的 DI 缝）。同文件内正例
 * （有线程会话产帧）与负例（无线程会话零帧）对照，证明观察点接通。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkThreadRuntimeBridge } from '@agentdevjs/core';
import { createThreadControl } from '../server/thread-control/thread-controller.js';
import { setupThreadRoutes } from '../server/thread-control/thread-routes.js';

const AGENT = 'coder';

let base = null;
let counter = 0;

function makeControl() {
  return createThreadControl({
    rootDir: path.join(base, `turn-fact-${++counter}`),
    bridge: new WorkThreadRuntimeBridge(),
  });
}

function makeMockApp() {
  const routes = {};
  return {
    routes,
    get: (p, ...h) => { routes[`GET ${p}`] = h; },
    post: (p, ...h) => { routes[`POST ${p}`] = h; },
  };
}

async function callThreadEvents(app, body, { headers = {} } = {}) {
  const handlers = app.routes['POST /protoclaw/thread_events'];
  assert.ok(handlers, 'route not registered: POST /protoclaw/thread_events');
  const handler = handlers[handlers.length - 1];
  const res = {
    statusCode: 200,
    body: null,
    responseHeaders: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.responseHeaders[String(name).toLowerCase()] = value; return this; },
    json(data) { this.body = data; return this; },
  };
  await handler({ params: {}, body, headers }, res);
  return res;
}

/** 响应正文的传输 JSON 字节数（隔离回放口径：序列化后的正文字节，不是耗时）。 */
function responseBytes(res) {
  return Buffer.byteLength(JSON.stringify(res.body));
}

const MINIMAL_RECEIPT_HEADERS = Object.freeze({ prefer: 'return=minimal' });

before(async () => { base = mkdtempSync(path.join(os.tmpdir(), 'claw-turn-fact-')); });
after(async () => { if (base) await fs.rm(base, { recursive: true, force: true }); });

describe('thread turn fact publish (POST /protoclaw/thread_events)', () => {
  it('completed turn on a thread session publishes frame and fact with resultText', async () => {
    const control = makeControl();
    const thread = await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-s1' } });

    const frames = [];
    const facts = [];
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), {
      control,
      publishThreadEvent: (threadId, payload) => { frames.push({ threadId, payload }); },
      onTurnTerminalFact: (fact) => { facts.push(fact); },
    });

    const res = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'tf-s1',
      runtimeInstanceId: 'rt-1',
      event: { type: 'turn.completed', turn: 3, turnId: 'env-turn-3', source: 'qq', sourceRef: 'msg-42', resultText: '修复完成' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.applied, true);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].threadId, thread.threadId);
    assert.equal(frames[0].payload.kind, 'thread.turn-completed');
    assert.equal(frames[0].payload.resultText, '修复完成');
    assert.equal(frames[0].payload.agentId, AGENT);
    assert.equal(frames[0].payload.turn, 3);
    assert.equal(frames[0].payload.source, 'qq');
    assert.equal(frames[0].payload.sourceRef, 'msg-42');

    // 订阅钩子与 SSE 帧是同一事实（OS 通知 / IM relay 的接入点）
    assert.equal(facts.length, 1);
    assert.equal(facts[0].threadId, thread.threadId);
    assert.equal(facts[0].status, 'completed');
    assert.equal(facts[0].resultText, '修复完成');
    assert.equal(facts[0].sessionId, 'tf-s1');
    assert.equal(facts[0].runtimeInstanceId, 'rt-1');
    assert.equal(facts[0].turnId, 'env-turn-3');
  });

  it('failed turn publishes turn-failed frame with structured error', async () => {
    const control = makeControl();
    await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-f1' } });

    const frames = [];
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), {
      control,
      publishThreadEvent: (threadId, payload) => { frames.push({ threadId, payload }); },
    });

    const res = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'tf-f1',
      event: { type: 'turn.failed', turn: 1, error: { message: 'provider down', reason: 'network', category: 'runtime', retryable: true } },
    });
    assert.equal(res.body.applied, true);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].payload.kind, 'thread.turn-failed');
    assert.deepEqual(frames[0].payload.error, {
      message: 'provider down', reason: 'network', category: 'runtime', retryable: true,
    });
  });

  it('terminal-only surface: turn.started and item events publish nothing', async () => {
    const control = makeControl();
    await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-t1' } });

    const frames = [];
    const facts = [];
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), {
      control,
      publishThreadEvent: (threadId, payload) => { frames.push({ threadId, payload }); },
      onTurnTerminalFact: (fact) => { facts.push(fact); },
    });

    for (const event of [
      { type: 'turn.started', turn: 0 },
      { type: 'item.started', turn: 0, item: { id: 'i1', type: 'tool_call' } },
      { type: 'item.completed', turn: 0, item: { id: 'i1', type: 'tool_call', status: 'completed' } },
    ]) {
      const res = await callThreadEvents(app, { agentId: AGENT, sessionId: 'tf-t1', event });
      assert.equal(res.body.applied, true, `${event.type} should still land on the board`);
    }
    assert.equal(frames.length, 0);
    assert.equal(facts.length, 0);
  });

  it('session without thread (applied:false) publishes nothing', async () => {
    const control = makeControl();
    const frames = [];
    const facts = [];
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), {
      control,
      publishThreadEvent: (threadId, payload) => { frames.push({ threadId, payload }); },
      onTurnTerminalFact: (fact) => { facts.push(fact); },
    });

    const res = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'no-thread-session',
      event: { type: 'turn.completed', turn: 0, resultText: 'x' },
    });
    assert.equal(res.body.applied, false);
    assert.equal(frames.length, 0);
    assert.equal(facts.length, 0);
  });

  it('legacy request (no Prefer) keeps the full board state in the response', async () => {
    const control = makeControl();
    const thread = await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-l1' } });

    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), { control });

    const res = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'tf-l1',
      runtimeInstanceId: 'rt-legacy',
      event: { type: 'item.completed', turn: 0, eventId: 'legacy-1', item: { id: 'i1', type: 'agent_message', text: 'hi' } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.applied, true);
    // 旧调用方（ACP / CLI / 混合版本 runtime）继续拿到整份看板
    assert.ok(res.body.state, 'legacy response must keep board state');
    assert.equal(res.body.state.workThreadId, thread.threadId);
    assert.equal(res.body.state.executionEvents.length, 1);
    assert.equal(res.responseHeaders['preference-applied'], undefined);
  });

  it('Prefer: return=minimal answers with a receipt and never transports the board', async () => {
    const control = makeControl();
    const thread = await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-m1' } });
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), { control });

    // 先让真实看板装下一批事件正文，回放「已有大看板」的传输规模差异。
    const bulkyText = 'x'.repeat(120_000);
    const legacy = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'tf-m1',
      runtimeInstanceId: 'rt-minimal',
      event: { type: 'item.completed', turn: 0, eventId: 'bulk-1', item: { id: 'b1', type: 'tool_call', result: bulkyText } },
    });
    assert.equal(legacy.body.applied, true);
    assert.ok(responseBytes(legacy) > 100_000, 'full-board response carries the accumulated events');

    const minimal = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'tf-m1',
      runtimeInstanceId: 'rt-minimal',
      event: { type: 'item.completed', turn: 0, eventId: 'bulk-2', item: { id: 'b2', type: 'tool_call', status: 'completed' } },
    }, { headers: MINIMAL_RECEIPT_HEADERS });

    assert.equal(minimal.statusCode, 200);
    assert.deepEqual(minimal.body, { ok: true, applied: true });
    assert.equal(minimal.responseHeaders['preference-applied'], 'return=minimal');
    // 同一份看板下，轻量回执与完整回执相差三个数量级以上
    assert.ok(responseBytes(minimal) * 100 < responseBytes(legacy),
      `minimal=${responseBytes(minimal)}B legacy=${responseBytes(legacy)}B`);

    // 落板与读写不变：轻量请求同样写进了真实看板
    const state = await control.board.getState(thread.threadId);
    assert.deepEqual(state.executionEvents.map((entry) => entry.eventId), ['bulk-1', 'bulk-2']);
    assert.deepEqual(state.executionEvents[1].event.item, { id: 'b2', type: 'tool_call', status: 'completed' });
  });

  it('replay at the observed board scale: identical persisted events and cursor, response bytes drop by orders of magnitude', async () => {
    // 隔离回放真实现场规模：既有看板约 594 KiB（调查会话实测值），一轮 11 次
    // 上报。只断言传输 JSON 的字节数与落板结果；本条不测量磁盘 I/O 或耗时。
    const SEED_BYTES = 594 * 1024;
    const SEED_EVENT_TEXT = 'r'.repeat(60_000);

    // 播种只走公开面（真实路由 + 真实落板）：先经 route 灌进足够大的既有事件，
    // 让看板达到现场规模，再统计被测那一轮的响应字节。两条腿各自独立播种同样
    // 内容，比较的只是回执正文，不依赖看板的任何私有方法。
    async function seededBoard(sessionId) {
      const control = makeControl();
      const thread = await control.core.start({ sessionRef: { agentId: AGENT, sessionId } });
      const app = makeMockApp();
      setupThreadRoutes(app, expressStub(), { control });
      let seedCount = 0;
      for (let index = 0; index < 11; index++) {
        const res = await callThreadEvents(app, {
          agentId: AGENT,
          sessionId,
          runtimeInstanceId: 'rt-seed',
          event: {
            type: 'item.completed', turn: 0, eventId: `${sessionId}-seed-${index}`,
            item: { id: `tool-${index}`, turn: 0, type: 'tool_call', tool: 'bash', status: 'completed', result: SEED_EVENT_TEXT },
          },
        });
        assert.equal(res.body.applied, true);
        seedCount += 1;
      }
      const state = await control.board.getState(thread.threadId);
      const seededBytes = Buffer.byteLength(JSON.stringify(state));
      assert.ok(seededBytes > SEED_BYTES, `seeded board must reach the observed scale (${seededBytes}B)`);
      assert.equal(state.executionEvents.length, seedCount);
      return { control, thread, app, seedCount };
    }

    // 一轮普通对话的上报序列：turn.started → 4×(item.started+item.completed) →
    // agent_message → turn.completed。
    const turnEvents = [
      { type: 'turn.started', turn: 1, eventId: 'r-1', source: 'chat-composer' },
      { type: 'item.started', turn: 1, eventId: 'r-2', item: { id: 't1', turn: 1, type: 'tool_call', tool: 'bash', arguments: { command: 'ls' }, status: 'in_progress' } },
      { type: 'item.completed', turn: 1, eventId: 'r-3', item: { id: 't1', turn: 1, type: 'tool_call', tool: 'bash', status: 'completed', result: 'file.txt' } },
      { type: 'item.started', turn: 1, eventId: 'r-4', item: { id: 't2', turn: 1, type: 'tool_call', tool: 'read', arguments: { path: 'file.txt' }, status: 'in_progress' } },
      { type: 'item.completed', turn: 1, eventId: 'r-5', item: { id: 't2', turn: 1, type: 'tool_call', tool: 'read', status: 'completed', result: 'hello' } },
      { type: 'item.started', turn: 1, eventId: 'r-6', item: { id: 't3', turn: 1, type: 'tool_call', tool: 'bash', arguments: { command: 'pwd' }, status: 'in_progress' } },
      { type: 'item.completed', turn: 1, eventId: 'r-7', item: { id: 't3', turn: 1, type: 'tool_call', tool: 'bash', status: 'completed', result: '/tmp' } },
      { type: 'item.started', turn: 1, eventId: 'r-8', item: { id: 't4', turn: 1, type: 'tool_call', tool: 'bash', arguments: { command: 'true' }, status: 'in_progress' } },
      { type: 'item.completed', turn: 1, eventId: 'r-9', item: { id: 't4', turn: 1, type: 'tool_call', tool: 'bash', status: 'completed', result: '' } },
      { type: 'item.completed', turn: 1, eventId: 'r-10', item: { id: 'msg-1', turn: 1, type: 'agent_message', text: '完成' } },
      { type: 'turn.completed', turn: 1, eventId: 'r-11', turnId: 'env-1', source: 'chat-composer', resultText: '完成' },
    ];

    async function replay(sessionId, headers) {
      const { control, thread, app, seedCount } = await seededBoard(sessionId);
      let bytes = 0;
      for (const event of turnEvents) {
        const reported = { ...event, eventId: `${sessionId}-${event.eventId}` };
        const res = await callThreadEvents(app, {
          agentId: AGENT, sessionId, runtimeInstanceId: 'rt-replay', event: reported,
        }, { headers });
        assert.equal(res.body.applied, true, `${event.type} must land on ${sessionId}`);
        bytes += responseBytes(res);
      }
      const state = await control.board.getState(thread.threadId);
      return {
        bytes,
        eventIds: state.executionEvents.slice(seedCount).map((entry) => entry.eventId),
        baseOffset: state.executionEventBaseOffset,
      };
    }

    const legacy = await replay('tf-replay-legacy', {});
    const minimal = await replay('tf-replay-minimal', MINIMAL_RECEIPT_HEADERS);

    // 落板结果完全一致：同一批事件、同一顺序、同一游标基准——两条腿都从
    // 594 KiB 量级的既有看板出发。
    const expectedIds = turnEvents.map((event) => event.eventId);
    assert.deepEqual(legacy.eventIds, expectedIds.map((id) => `tf-replay-legacy-${id}`));
    assert.deepEqual(minimal.eventIds, expectedIds.map((id) => `tf-replay-minimal-${id}`));
    assert.equal(minimal.baseOffset, legacy.baseOffset);
    // 传输规模：完整回执一轮 ≈ 11 × 看板体积；轻量回执每条约 27 字节
    assert.ok(minimal.bytes < 1024, `minimal replay should stay under 1 KiB, got ${minimal.bytes}B`);
    assert.ok(legacy.bytes > minimal.bytes * 1000,
      `legacy=${legacy.bytes}B minimal=${minimal.bytes}B`);
  });

  it('minimal receipt keeps the not-applied reason and still withholds state', async () => {
    const control = makeControl();
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), { control });

    const res = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'no-thread-session',
      event: { type: 'turn.completed', turn: 0, resultText: 'x' },
    }, { headers: MINIMAL_RECEIPT_HEADERS });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, applied: false, reason: 'no_thread_for_session' });
    assert.equal(res.responseHeaders['preference-applied'], 'return=minimal');
  });

  it('minimal request persists events in order and keeps the cursor contract', async () => {
    const control = makeControl();
    const thread = await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-o1' } });
    const facts = [];
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), {
      control,
      onTurnTerminalFact: (fact) => { facts.push(fact); },
    });

    const events = [
      { type: 'turn.started', turn: 1, eventId: 'o-1' },
      { type: 'item.started', turn: 1, eventId: 'o-2', item: { id: 'tool-1', type: 'tool_call', status: 'in_progress' } },
      { type: 'item.completed', turn: 1, eventId: 'o-3', item: { id: 'tool-1', type: 'tool_call', status: 'completed' } },
      { type: 'turn.completed', turn: 1, eventId: 'o-4', resultText: 'done' },
    ];
    for (const event of events) {
      const res = await callThreadEvents(app, {
        agentId: AGENT, sessionId: 'tf-o1', runtimeInstanceId: 'rt-order', event,
      }, { headers: MINIMAL_RECEIPT_HEADERS });
      assert.equal(res.body.applied, true, `${event.type} should land through the minimal path`);
    }

    const readHandlers = app.routes['GET /protoclaw/threads/:threadId/events'];
    const readRes = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(data) { this.body = data; return this; },
    };
    await readHandlers[readHandlers.length - 1]({ params: { threadId: thread.threadId }, query: {} }, readRes);

    assert.equal(readRes.body.ok, true);
    assert.deepEqual(readRes.body.events.map((entry) => entry.eventId), ['o-1', 'o-2', 'o-3', 'o-4']);
    assert.equal(readRes.body.baseOffset, 0);
    assert.equal(readRes.body.cursor, 4);
    // 终态扇出仍按原契约发一次（轻量回执只裁剪响应正文，不改发布事实）
    assert.equal(facts.length, 1);
    assert.equal(facts[0].threadId, thread.threadId);
    assert.equal(facts[0].status, 'completed');
    assert.equal(facts[0].resultText, 'done');
  });

  it('only a whole-header bare return=minimal narrows the response', async () => {
    const control = makeControl();
    await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-p1' } });
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), { control });

    const cases = [
      // 唯一接受的形式：整头单一裸偏好，大小写不敏感，允许边缘空白
      { prefer: 'return=minimal', minimal: true },
      { prefer: '  Return=Minimal\t', minimal: true },
      // 多偏好 / 带参数 / 引号 / 等号两侧空白：都能被别的令牌藏进同一头，
      // 一律不裁剪，调用方拿到完整旧响应
      { prefer: 'respond-async', minimal: false },
      { prefer: 'return=minimal, respond-async', minimal: false },
      { prefer: 'return=minimal; foo=bar', minimal: false },
      { prefer: 'foo="return=minimal"', minimal: false },
      { prefer: 'foo="x, return=minimal"', minimal: false },
      { prefer: '"return=minimal"', minimal: false },
      // 不成对引号：既不裁剪，也不当成两个偏好
      { prefer: 'foo="return=minimal', minimal: false },
      { prefer: 'return=minimal"', minimal: false },
      { prefer: 'return="minimal', minimal: false },
      { prefer: 'return = minimal', minimal: false },
      { prefer: 'return=minimal=1', minimal: false },
      { prefer: '', minimal: false },
    ];

    for (const [index, { prefer, minimal }] of cases.entries()) {
      const res = await callThreadEvents(app, {
        agentId: AGENT,
        sessionId: 'tf-p1',
        runtimeInstanceId: 'rt-prefer',
        event: { type: 'turn.started', turn: index + 1, eventId: `prefer-${index}` },
      }, { headers: { prefer } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.applied, true, `event must land for prefer=${JSON.stringify(prefer)}`);
      const applied = res.responseHeaders['preference-applied'];
      if (minimal) {
        assert.deepEqual(res.body, { ok: true, applied: true }, `prefer=${JSON.stringify(prefer)}`);
        assert.equal(applied, 'return=minimal');
      } else {
        assert.ok(res.body.state, `prefer=${JSON.stringify(prefer)} must keep the legacy full response`);
        assert.equal(applied, undefined, `prefer=${JSON.stringify(prefer)} must not claim the preference`);
      }
    }
  });

  it('handler failure keeps its error shape for both request kinds', async () => {
    const control = makeControl();
    const boomBoard = Object.create(control.board);
    boomBoard.recordRuntimeEvent = async () => { throw new Error('board exploded'); };
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), { control: { ...control, board: boomBoard } });

    for (const headers of [{}, MINIMAL_RECEIPT_HEADERS]) {
      const res = await callThreadEvents(app, {
        agentId: AGENT, sessionId: 'tf-x1', event: { type: 'turn.started', turn: 1 },
      }, { headers });
      assert.equal(res.statusCode, 500);
      assert.deepEqual(res.body, {
        ok: false, code: 'internal_error', message: 'board exploded',
      });
      assert.equal(res.responseHeaders['preference-applied'], undefined);
    }
  });

  it('subscriber hook throwing must not break the report response or the SSE frame', async () => {
    const control = makeControl();
    await control.core.start({ sessionRef: { agentId: AGENT, sessionId: 'tf-e1' } });

    const frames = [];
    const app = makeMockApp();
    setupThreadRoutes(app, expressStub(), {
      control,
      publishThreadEvent: (threadId, payload) => { frames.push({ threadId, payload }); },
      onTurnTerminalFact: () => { throw new Error('subscriber exploded'); },
    });

    const res = await callThreadEvents(app, {
      agentId: AGENT,
      sessionId: 'tf-e1',
      event: { type: 'turn.completed', turn: 2, resultText: 'ok' },
    });
    // 上报语义不被订阅方故障改变：响应 ok，帧照发
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].payload.kind, 'thread.turn-completed');
  });
});

/** mock app 模式不需要真实 express.json（body 直传），只需占位中间件签名。 */
function expressStub() {
  return { json: () => (req, res, next) => next() };
}
