/**
 * 会话列表从轮询改为推送：会话索引提交 → session-index SSE 帧。
 *
 * 覆盖（工单 w2-5 §6）：
 * 1. 真实 `updateSessionIndex` 提交一次 → live 连接收到一帧 `session-index`，
 *    `agentId` 与 `revision` 正确；
 * 2. 合并窗口内连续提交多次 → 只收一帧，带窗口内最新 revision；
 * 3. 无 SSE 实例时提交是空操作、提交本身正常；监听器抛错不影响提交；
 * 4. hello 帧带 `features: ['session-index']`（前端降频的能力声明）；
 * 5. Last-Event-ID 重连补收 `session-index` 帧（全局帧参与重放）；
 * 6. 失败事务（mutator 抛错）不产生信号。
 *
 * 数据目录隔离：`AGENTDEV_DATA_DIR` 必须在动态 import 前固化——
 * constants.js 在模块求值时解析数据根，静态 import 会被提升到 env 设置之前。
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const DATA_ROOT = mkdtempSync(path.join(os.tmpdir(), 'claw-session-index-sse-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const {
  createSseEventsModule, publishSessionIndexChanged,
} = await import('../server/routes/sse-events.js');
const {
  updateSessionIndex, readSessionIndex, closeAllSessionDbs, onSessionIndexCommitted,
} = await import('../server/shared/session-access.js');

const AGENT = 'w2-5-agent';

// ── SSE harness（照 test/sse-events.test.js / test/thread-sse-events.test.js）──

function makeFakeWorker() {
  let listener = null;
  const worker = {
    onSessionEvent(cb) { listener = cb; return () => { listener = null; }; },
    listAgentStates: () => [],
    getNotificationSnapshot: () => null,
    getOverviewSnapshot: () => null,
    getTodoSnapshot: () => null,
    getInputRequestsSnapshot: () => null,
    getQueuedInputsSnapshot: () => null,
  };
  return { worker, emit: (e) => { if (listener) listener(e); } };
}

function makeSseHarness(t, { coalesceMs = 10 } = {}) {
  const app = express();
  const fake = makeFakeWorker();
  const mod = createSseEventsModule({
    viewerWorker: fake.worker,
    coalesceMs, heartbeatMs: 25, ringSize: 64, maxClients: 16,
  });
  mod.setupRoutes(app);
  const server = http.createServer(app);
  const streams = [];
  const start = () => listenHttp(server);
  const url = (p = '/protoclaw/events') => `http://127.0.0.1:${server.address().port}${p}`;
  const openStream = async (p = '/protoclaw/events', opts = {}) => {
    const s = await openRawStream(url(p), opts);
    streams.push(s);
    return s;
  };
  t.after(() => {
    for (const s of streams) s.abort();
    mod.closeAll();
    server.close();
    server.closeAllConnections?.();
  });
  return { mod, fake, start, url, openStream };
}

async function openRawStream(url, { lastEventId, headers = {} } = {}) {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: {
      ...(lastEventId !== undefined ? { 'last-event-id': String(lastEventId) } : {}),
      ...headers,
    },
    signal: controller.signal,
  });
  const state = { text: '', status: res.status, done: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) state.text += decoder.decode(value, { stream: true });
        if (done) break;
      }
    } catch { /* aborted or server closed */ }
    state.done = true;
  })();
  const readUntil = async (predicate, timeoutMs = 500) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(state.text)) {
      if (state.done || Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 3));
    }
    return true;
  };
  return { state, readUntil, abort: () => controller.abort(), pump };
}

function parseFrames(text) {
  return text.split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const frame = { id: null, event: null, data: null, comment: false };
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) { frame.comment = true; continue; }
        if (line.startsWith('id: ')) frame.id = Number(line.slice(4));
        else if (line.startsWith('event: ')) frame.event = line.slice(7);
        else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
      }
      return frame;
    });
}

const events = (text) => parseFrames(text).filter((f) => !f.comment);
const hasHello = (tx) => tx.includes('event: hello');
const sessionIndexFrames = (text) => events(text).filter((f) => f.event === 'session-index');

// ── 接线：真实提交通知 → 模块级发布入口（生产由 server.js 装配）──

let publishUnsubscribe = null;

function wirePublish() {
  publishUnsubscribe = onSessionIndexCommitted(publishSessionIndexChanged);
}

before(() => { wirePublish(); });
after(async () => {
  if (publishUnsubscribe) publishUnsubscribe();
  closeAllSessionDbs();
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

let agentSeq = 0;
function freshAgent() { return `${AGENT}-${++agentSeq}`; }

function upsertOne(agentId, sessionId, title = 'T') {
  return updateSessionIndex(agentId, (index) => ({
    ...index,
    activeSessionId: sessionId,
    sessions: [{ id: sessionId, title }, ...index.sessions.filter((s) => s?.id !== sessionId)],
  }));
}

// ── 1. 提交 → 帧 ───────────────────────────────────────────────────

describe('session-index SSE: commit signal', () => {
  it('delivers one session-index frame with the committed agentId and revision', async (t) => {
    const h = makeSseHarness(t);
    await h.start();
    const s = await h.openStream();
    assert.ok(await s.readUntil(hasHello));

    const agentId = freshAgent();
    const committed = await upsertOne(agentId, 's1', '第一');
    assert.equal(committed.revision, 1);

    assert.ok(await s.readUntil((tx) => sessionIndexFrames(tx).length === 1),
      `session-index frame not delivered:\n${s.state.text}`);
    const frame = sessionIndexFrames(s.state.text)[0];
    assert.equal(frame.data.kind, 'session-index');
    assert.equal(frame.data.agentId, agentId);
    assert.equal(frame.data.revision, 1);
  });

  it('coalesces commits inside the window into one frame carrying the latest revision', async (t) => {
    const h = makeSseHarness(t, { coalesceMs: 60 });
    await h.start();
    const s = await h.openStream();
    assert.ok(await s.readUntil(hasHello));

    const agentId = freshAgent();
    await upsertOne(agentId, 's1');
    await upsertOne(agentId, 's2');
    const last = await upsertOne(agentId, 's3');
    assert.equal(last.revision, 3);

    assert.ok(await s.readUntil((tx) => sessionIndexFrames(tx).length === 1, 1000),
      `expected exactly one coalesced frame:\n${s.state.text}`);
    // 再等一个窗口，确认没有第二帧（unless a new commit arrives, none should）
    await new Promise((r) => setTimeout(r, 120));
    const frames = sessionIndexFrames(s.state.text);
    assert.equal(frames.length, 1, `coalescing leaked extra frames: ${JSON.stringify(frames)}`);
    assert.equal(frames[0].data.agentId, agentId);
    assert.equal(frames[0].data.revision, 3);
  });

  it('separate agents get separate frames (coalescing key includes agentId)', async (t) => {
    const h = makeSseHarness(t, { coalesceMs: 10 });
    await h.start();
    const s = await h.openStream();
    assert.ok(await s.readUntil(hasHello));

    const a = freshAgent();
    const b = freshAgent();
    await upsertOne(a, 's1');
    await upsertOne(b, 's1');

    assert.ok(await s.readUntil((tx) => sessionIndexFrames(tx).length === 2));
    const byAgent = new Map(sessionIndexFrames(s.state.text).map((f) => [f.data.agentId, f.data.revision]));
    assert.equal(byAgent.get(a), 1);
    assert.equal(byAgent.get(b), 1);
  });
});

// ── 2. 空操作与错误隔离 ────────────────────────────────────────────

describe('session-index SSE: no-op and error isolation', () => {
  it('publishing with no module instance is a safe no-op and commits still work', async () => {
    // 用一个独立的 agent 确认：没有实例时提交不报错、索引确实落盘
    const agentId = freshAgent();
    assert.doesNotThrow(() => publishSessionIndexChanged({ agentId, revision: 1 }));
    const committed = await upsertOne(agentId, 's1');
    assert.equal(committed.revision, 1);
    const read = await readSessionIndex(agentId);
    assert.equal(read.revision, 1);
    assert.equal(read.sessions.length, 1);
  });

  it('a throwing commit listener neither breaks the commit nor blocks other listeners', async () => {
    const seen = [];
    const unsubscribeBad = onSessionIndexCommitted(() => { throw new Error('listener boom'); });
    const unsubscribeGood = onSessionIndexCommitted((commit) => { seen.push(commit); });
    const warn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    try {
      const agentId = freshAgent();
      const committed = await upsertOne(agentId, 's1');
      assert.equal(committed.revision, 1);
      const read = await readSessionIndex(agentId);
      assert.equal(read.revision, 1, '提交照常落盘');
      assert.equal(read.sessions.length, 1);
      assert.deepEqual(seen.at(-1), { agentId, revision: 1 }, '后续监听器仍被调用');
      assert.ok(warnings.some((line) => line.includes('commit listener failed')),
        `应记录监听器失败：${warnings.join(' | ')}`);
    } finally {
      console.warn = warn;
      unsubscribeBad();
      unsubscribeGood();
    }
  });

  it('a rolled-back transaction emits no signal', async () => {
    const agentId = freshAgent();
    await upsertOne(agentId, 's1'); // 建立基线 revision 1
    const seen = [];
    const unsubscribe = onSessionIndexCommitted((commit) => { seen.push(commit); });
    try {
      await assert.rejects(updateSessionIndex(agentId, (index) => {
        // 先产出会改变内容的索引，再抛错：事务不发生、信号也不该发出
        void index;
        throw new Error('mutator failed');
      }), /mutator failed/);
      assert.deepEqual(seen, [], 'mutator 抛错不应产生提交信号');
      const read = await readSessionIndex(agentId);
      assert.equal(read.revision, 1, 'revision 不变');
    } finally {
      unsubscribe();
    }
  });
});

// ── 3. 能力声明与重放 ─────────────────────────────────────────────

describe('session-index SSE: hello capability and replay', () => {
  it('hello declares features: [session-index]', async (t) => {
    const h = makeSseHarness(t);
    await h.start();
    const s = await h.openStream();
    assert.ok(await s.readUntil(hasHello));
    const hello = events(s.state.text).find((f) => f.event === 'hello');
    assert.deepEqual(hello.data.features, ['session-index']);
  });

  it('Last-Event-ID replay re-delivers a session-index frame to the reconnecting client', async (t) => {
    const h = makeSseHarness(t, { coalesceMs: 10 });
    await h.start();

    const first = await h.openStream();
    assert.ok(await first.readUntil(hasHello)); // hello id = 0
    const agentId = freshAgent();
    await upsertOne(agentId, 's1'); // eid 1
    assert.ok(await first.readUntil((tx) => sessionIndexFrames(tx).length === 1));

    const back = await h.openStream('/protoclaw/events', { lastEventId: 0 });
    assert.ok(await back.readUntil((tx) => sessionIndexFrames(tx).length === 1),
      `replay missing session-index frame:\n${back.state.text}`);
    const replayed = sessionIndexFrames(back.state.text)[0];
    assert.equal(replayed.id, 1);
    assert.equal(replayed.data.agentId, agentId);
    assert.equal(replayed.data.revision, 1);
    const hello = events(back.state.text).find((f) => f.event === 'hello');
    assert.equal(hello.data.resumed, true);
  });
});

// ── 4. 收口：窗口内未 flush 的信号随 closeAll 清理 ─────────────────

describe('session-index SSE: closeAll', () => {
  it('closeAll clears pending coalescing timers instead of firing them later', async (t) => {
    const h = makeSseHarness(t, { coalesceMs: 200 });
    await h.start();
    const s = await h.openStream();
    assert.ok(await s.readUntil(hasHello));

    await upsertOne(freshAgent(), 's1');
    assert.equal(h.mod.stats().pendingSessionIndex, 1, '窗口内应有挂起条目');
    h.mod.closeAll();
    assert.equal(h.mod.stats().pendingSessionIndex, 0, 'closeAll 清掉挂起条目');
    // 窗口过去后不应再有新帧（连接已收口，buffer 也不再增长）
    const eidAfterClose = h.mod.stats().eidSeq;
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(h.mod.stats().eidSeq, eidAfterClose, '收口后定时器不得再发帧');
  });
});
