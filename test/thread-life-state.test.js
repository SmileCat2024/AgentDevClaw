/**
 * Tests for thread life-state synthesis + archive (Q4/Q5/Q11/Q14/Q15)
 *
 * Covers:
 * 1. synthesizeThreadLifeState (pure): four-state priority, failed flag,
 *    closed filtering value, lastEventAt merge.
 * 2. ThreadArchiveIndex: persistence, idempotent archive/unarchive.
 * 3. Thread routes: list/get attach lifeState; archived thread rejects
 *    commands + deliver (409 thread_archived); busy thread rejects
 *    archive (409 thread_busy); archive/unarchive happy path.
 *
 * Uses node:test per project convention; mock app pattern per
 * coder-acp-routes.test.js; real temp dirs for store + archive index.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkThreadBoard } from '@agentdevjs/core';
import { synthesizeThreadLifeState } from '../server/thread-control/thread-life-state.js';
import { ThreadArchiveIndex } from '../server/thread-control/thread-archive.js';
import { setupThreadRoutes } from '../server/thread-control/thread-routes.js';

// ── helpers ──────────────────────────────────────────────────────

function makeThreadRecord(overrides = {}) {
  return {
    threadId: 'wt-test',
    agentId: 'programming-helper',
    status: 'open',
    commands: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeBoardState(overrides = {}) {
  return { status: 'idle', updatedAt: 900, ...overrides };
}

function makeMockApp() {
  const routes = {};
  const mockApp = {
    get: (p, ...h) => { routes[`GET ${p}`] = h; },
    post: (p, ...h) => { routes[`POST ${p}`] = h; },
  };
  mockApp._routes = routes;
  return mockApp;
}

function makeMockExpress() {
  return { json: () => (_req, _res, next) => next?.() };
}

function makeMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}

async function makeTempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'claw-life-state-'));
}

// ── 1. pure synthesis ────────────────────────────────────────────

describe('synthesizeThreadLifeState (four-state model)', () => {
  it('idle: open thread, idle board, no pending commands', () => {
    const life = synthesizeThreadLifeState({ thread: makeThreadRecord(), boardState: makeBoardState() });
    assert.deepEqual(life, { lifeState: 'idle', archivedAt: null, failed: false, lastEventAt: 1000 });
  });

  it('executing: board running wins over pending commands', () => {
    const thread = makeThreadRecord({
      commands: [{ status: 'pending' }],
    });
    const life = synthesizeThreadLifeState({ thread, boardState: makeBoardState({ status: 'running' }) });
    assert.equal(life.lifeState, 'executing');
  });

  it('executing: anchor rotating is active work even with idle board', () => {
    const life = synthesizeThreadLifeState({
      thread: makeThreadRecord({ status: 'rotating' }),
      boardState: makeBoardState(),
    });
    assert.equal(life.lifeState, 'executing');
  });

  it('pending-commands: pending commands without running board', () => {
    const life = synthesizeThreadLifeState({
      thread: makeThreadRecord({ commands: [{ status: 'delivered' }, { status: 'pending' }] }),
      boardState: makeBoardState(),
    });
    assert.equal(life.lifeState, 'pending-commands');
  });

  it('archived overrides everything, failed flag suppressed', () => {
    const life = synthesizeThreadLifeState({
      thread: makeThreadRecord(),
      boardState: makeBoardState({ status: 'running' }),
      archiveEntry: { archivedAt: 4242 },
    });
    assert.deepEqual(life, { lifeState: 'archived', archivedAt: 4242, failed: false, lastEventAt: 1000 });
  });

  it('failed is an attention flag, not a life position: board failed still idles', () => {
    const life = synthesizeThreadLifeState({
      thread: makeThreadRecord(),
      boardState: makeBoardState({ status: 'failed' }),
    });
    assert.equal(life.lifeState, 'idle');
    assert.equal(life.failed, true);
  });

  it('rotation_failed anchor also raises the failed flag', () => {
    const life = synthesizeThreadLifeState({
      thread: makeThreadRecord({ status: 'rotation_failed' }),
    });
    assert.equal(life.failed, true);
    assert.equal(life.lifeState, 'idle');
  });

  it('closed threads report closed for caller-side filtering', () => {
    const life = synthesizeThreadLifeState({ thread: makeThreadRecord({ status: 'closed' }) });
    assert.equal(life.lifeState, 'closed');
  });

  it('lastEventAt merges anchor and board timestamps', () => {
    const life = synthesizeThreadLifeState({
      thread: makeThreadRecord({ updatedAt: 500 }),
      boardState: makeBoardState({ updatedAt: 700 }),
    });
    assert.equal(life.lastEventAt, 700);
  });
});

// ── 2. archive index persistence ─────────────────────────────────

describe('ThreadArchiveIndex', () => {
  let root;
  before(async () => { root = await makeTempRoot(); });
  after(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('persists across instances; archive idempotent; unarchive idempotent', async () => {
    const idx1 = new ThreadArchiveIndex({ rootDir: root });
    assert.equal(await idx1.isArchived('wt-a'), false);

    const entry = await idx1.archive('wt-a');
    assert.equal(typeof entry.archivedAt, 'number');

    const again = await idx1.archive('wt-a');
    assert.equal(again.archivedAt, entry.archivedAt, 're-archive keeps original timestamp');

    // 新实例读同一目录（重启不丢）
    const idx2 = new ThreadArchiveIndex({ rootDir: root });
    assert.equal(await idx2.isArchived('wt-a'), true);
    assert.deepEqual(Object.keys(await idx2.list()), ['wt-a']);

    await idx2.unarchive('wt-a');
    await idx2.unarchive('wt-a'); // 幂等
    assert.equal(await idx1.isArchived('wt-a'), false);
    assert.deepEqual(await idx1.list(), {});
  });

  it('coalesces concurrent cold lookups and detects an external same-size, same-mtime replacement', async (t) => {
    const dir = await makeTempRoot();
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const idx = new ThreadArchiveIndex({ rootDir: dir });
    const stamp = new Date('2026-01-01T00:00:00Z');
    const next = `${idx.indexPath}.replacement`;
    const original = JSON.stringify({ threads: { 'wt-aa': { archivedAt: 1 } } });
    const replacement = JSON.stringify({ threads: { 'wt-bb': { archivedAt: 2 } } });
    await fs.writeFile(idx.indexPath, original);
    await fs.utimes(idx.indexPath, stamp, stamp);
    const before = await fs.stat(idx.indexPath);
    let reads = 0;
    const readFile = fs.readFile;
    t.mock.method(fs, 'readFile', (file, ...args) => {
      if (file === idx.indexPath) reads++;
      return readFile(file, ...args);
    });
    assert.deepEqual(await Promise.all([idx.isArchived('wt-aa'), idx.isArchived('wt-bb')]), [true, false]);
    assert.equal(reads, 1, 'concurrent checks share one cold read');

    await fs.writeFile(next, replacement);
    await fs.utimes(next, stamp, stamp);
    await fs.rename(next, idx.indexPath);
    const after = await fs.stat(idx.indexPath);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(await Promise.all([idx.isArchived('wt-aa'), idx.isArchived('wt-bb')]), [false, true]);
    assert.equal(reads, 2, 'the replacement is read once, not mistaken for the old file');

    await fs.unlink(idx.indexPath);
    assert.equal(await idx.isArchived('wt-bb'), false, 'a deleted index is not served from cache');
    await fs.writeFile(idx.indexPath, '{');
    await assert.rejects(idx.isArchived('wt-bb'), SyntaxError, 'an unreadable snapshot is not treated as unarchived');
  });

  it('a read crossing a local archive write cannot restore the old archive decision', async (t) => {
    const dir = await makeTempRoot();
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const idx = new ThreadArchiveIndex({ rootDir: dir });
    await idx.archive('wt-existing');
    const captured = Promise.withResolvers();
    const release = Promise.withResolvers();
    const readFile = fs.readFile;
    let pauseFirst = true;
    t.mock.method(fs, 'readFile', async (file, ...args) => {
      const raw = await readFile(file, ...args);
      if (file === idx.indexPath && pauseFirst) {
        pauseFirst = false;
        captured.resolve();
        await release.promise;
      }
      return raw;
    });
    const old = idx.isArchived('wt-new');
    try {
      await Promise.race([captured.promise, old]);
      await idx.archive('wt-new');
      assert.deepEqual(await idx.resolveCommandRejection('wt-new'), { code: 'thread_archived', status: 409 });
    } finally {
      release.resolve();
      await old;
    }
    assert.deepEqual(await idx.resolveCommandRejection('wt-new'), { code: 'thread_archived', status: 409 });
    await idx.unarchive('wt-new');
    assert.equal(await idx.resolveCommandRejection('wt-new'), null);
  });

  it('resolveCommandRejection is the single archive verdict shared by all command entries', async () => {
    const idx = new ThreadArchiveIndex({ rootDir: root });
    assert.deepEqual(await idx.resolveCommandRejection('wt-verdict'), null, '未归档无拒绝事实');

    await idx.archive('wt-verdict');
    const rejection = await idx.resolveCommandRejection('wt-verdict');
    assert.deepEqual(rejection, { code: 'thread_archived', status: 409 });

    await idx.unarchive('wt-verdict');
    assert.deepEqual(await idx.resolveCommandRejection('wt-verdict'), null, 'unarchive 后恢复放行');
  });
});

// ── 3. routes: attachment + archive guards ───────────────────────

describe('thread routes — lifeState attachment + archive semantics', () => {
  let root;
  let control;
  let app;
  let deliveryCalls;

  async function call(method, routePath, { params = {}, query = {}, body } = {}) {
    const handlers = app._routes[`${method} ${routePath}`];
    const res = makeMockRes();
    await handlers[handlers.length - 1]({ params, query, body }, res);
    return res;
  }

  before(async () => {
    root = await makeTempRoot();
    // 最小 core/board 桩：路由测试只关心路由层逻辑
    const makeThread = (id, overrides) => ({ threadId: id, agentId: 'programming-helper', status: 'open', commands: [], updatedAt: 1, ...overrides });
    const threads = new Map([
      ['wt-idle', makeThread('wt-idle')],
      ['wt-busy', makeThread('wt-busy', { commands: [{ status: 'pending' }] })],
    ]);
    const boardStates = new Map([['wt-busy', { status: 'running', updatedAt: 5 }]]);
    control = {
      core: {
        listThreads: async () => [...threads.values()],
        getThread: async (id) => threads.get(id) || null,
        appendCommand: async () => ({ duplicate: false }),
      },
      board: {
        getState: async (id) => boardStates.get(id) || null,
      },
      archive: new ThreadArchiveIndex({ rootDir: root }),
    };
    // commands 端点的即时投递经 consumer 消费面（tryDeliver），
    // 不再直调 core.deliverPendingCommands——记录调用验证收编。
    deliveryCalls = [];
    app = makeMockApp();
    setupThreadRoutes(app, makeMockExpress(), {
      control,
      tryDeliver: async (threadId) => {
        deliveryCalls.push(threadId);
        return { attempted: 1, delivered: 1, results: [] };
      },
    });
  });
  after(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('GET list attaches synthesized lifeState per thread', async () => {
    const res = await call('GET', '/protoclaw/threads', { query: {} });
    assert.equal(res.statusCode, 200);
    const byId = Object.fromEntries(res.body.threads.map((t) => [t.threadId, t]));
    assert.equal(byId['wt-idle'].lifeState, 'idle');
    assert.equal(byId['wt-busy'].lifeState, 'executing');
    assert.equal(byId['wt-busy'].failed, false);
  });

  it('GET detail attaches lifeState', async () => {
    const res = await call('GET', '/protoclaw/threads/:threadId', { params: { threadId: 'wt-busy' } });
    assert.equal(res.body.thread.lifeState, 'executing');
  });

  it('archive rejects busy thread with 409 thread_busy (先中断再归档)', async () => {
    const res = await call('POST', '/protoclaw/threads/:threadId/archive', { params: { threadId: 'wt-busy' } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'thread_busy');
  });

  it('archive → commands/deliver rejected with 409 thread_archived; unarchive restores', async () => {
    const arch = await call('POST', '/protoclaw/threads/:threadId/archive', { params: { threadId: 'wt-idle' } });
    assert.equal(arch.statusCode, 200);
    assert.equal(arch.body.archivedAt > 0, true);

    const send = await call('POST', '/protoclaw/threads/:threadId/commands', {
      params: { threadId: 'wt-idle' },
      body: { kind: 'user_message', text: 'hello' },
    });
    assert.equal(send.statusCode, 409);
    assert.equal(send.body.code, 'thread_archived');

    const deliver = await call('POST', '/protoclaw/threads/:threadId/deliver', { params: { threadId: 'wt-idle' } });
    assert.equal(deliver.statusCode, 409);
    assert.equal(deliver.body.code, 'thread_archived');

    // 归档后列表呈现 archived 态
    const list = await call('GET', '/protoclaw/threads', { query: {} });
    const archived = list.body.threads.find((t) => t.threadId === 'wt-idle');
    assert.equal(archived.lifeState, 'archived');

    const unarch = await call('POST', '/protoclaw/threads/:threadId/unarchive', { params: { threadId: 'wt-idle' } });
    assert.equal(unarch.statusCode, 200);
    const send2 = await call('POST', '/protoclaw/threads/:threadId/commands', {
      params: { threadId: 'wt-idle' },
      body: { kind: 'user_message', text: 'hello' },
    });
    assert.equal(send2.statusCode, 201);
  });

  it('commands immediate delivery goes through the consumer facade (tryDeliver, not core)', async () => {
    // C3 收编验证：即时投递统一经 delivery-consumer 消费面（退避 / 水位同源）
    const send = await call('POST', '/protoclaw/threads/:threadId/commands', {
      params: { threadId: 'wt-idle' },
      body: { kind: 'user_message', text: 'deliver me' },
    });
    assert.equal(send.statusCode, 201);
    assert.equal(deliveryCalls.at(-1), 'wt-idle', '即时投递调用 tryDeliver');
    assert.deepEqual(send.body.delivery, { attempted: 1, delivered: 1, results: [] });
  });

  it('archive on unknown thread → 404', async () => {
    const res = await call('POST', '/protoclaw/threads/:threadId/archive', { params: { threadId: 'wt-none' } });
    assert.equal(res.statusCode, 404);
  });
});

// ── 4. routes: 列表路径读看板摘要，不加载完整看板状态 ──────────────

// 线程列表合成生命状态只需要看板的 status / updatedAt 两个标量；完整看板
// 状态携带每个线程最近一批运行时事件（含消息与工具输出全文）。这里固定的
// 是列表路径对看板读接口的选择：有摘要接口时只读摘要，不触发完整状态读取。

describe('thread routes — list reads board summaries instead of full board states', () => {
  const boardScalars = new Map([
    ['wt-running', { status: 'running', updatedAt: 50 }],
    ['wt-failed', { status: 'failed', updatedAt: 60 }],
  ]);

  function makeRecordingBoard({ withSummaries }) {
    const calls = { getSummaries: [], getStates: [], getState: [] };
    const readBulk = (name) => async (ids) => {
      calls[name].push(ids);
      return new Map(ids.map((id) => [id, boardScalars.get(id) || null]));
    };
    return {
      calls,
      ...(withSummaries ? { getSummaries: readBulk('getSummaries') } : {}),
      getStates: readBulk('getStates'),
      getState: async (id) => {
        calls.getState.push(id);
        return boardScalars.get(id) || null;
      },
    };
  }

  async function setupList({ withSummaries }) {
    const root = await makeTempRoot();
    const threads = ['wt-running', 'wt-failed', 'wt-idle'].map((id) => ({
      threadId: id, agentId: 'programming-helper', status: 'open', commands: [], updatedAt: 1,
    }));
    const board = makeRecordingBoard({ withSummaries });
    const control = {
      core: {
        listThreads: async () => threads,
        getThread: async (id) => threads.find((thread) => thread.threadId === id) || null,
        appendCommand: async () => ({ duplicate: false }),
      },
      board,
      archive: new ThreadArchiveIndex({ rootDir: root }),
    };
    const app = makeMockApp();
    setupThreadRoutes(app, makeMockExpress(), { control, tryDeliver: async () => ({}) });
    const call = async (method, routePath, { params = {}, query = {} } = {}) => {
      const handlers = app._routes[`${method} ${routePath}`];
      const res = makeMockRes();
      await handlers[handlers.length - 1]({ params, query, body: {} }, res);
      return res;
    };
    return {
      call,
      calls: board.calls,
      cleanup: () => fs.rm(root, { recursive: true, force: true }),
    };
  }

  it('with getSummaries available the list derives life state from summaries and loads no full board state', async () => {
    const { call, calls, cleanup } = await setupList({ withSummaries: true });
    try {
      const res = await call('GET', '/protoclaw/threads');
      assert.equal(res.statusCode, 200);
      const byId = Object.fromEntries(res.body.threads.map((t) => [t.threadId, t]));
      // 看板 running → executing；failed 是注意力信号，生命位置仍是 idle；无看板 → idle
      assert.equal(byId['wt-running'].lifeState, 'executing');
      assert.equal(byId['wt-failed'].lifeState, 'idle');
      assert.equal(byId['wt-failed'].failed, true);
      assert.equal(byId['wt-idle'].lifeState, 'idle');
      // 看板 updatedAt（50）晚于锚点 updatedAt（1）：lastEventAt 取二者较大值
      assert.equal(byId['wt-running'].lastEventAt, 50);
      // 列表只读了一次摘要，覆盖全部线程；没有触发任何完整状态读取
      assert.equal(calls.getSummaries.length, 1);
      assert.deepEqual([...calls.getSummaries[0]].sort(), ['wt-failed', 'wt-idle', 'wt-running']);
      assert.equal(calls.getStates.length, 0);
      assert.equal(calls.getState.length, 0);

      // 观察点自检：单线程详情路径本来就读完整状态，计数器能看见这次调用
      const detail = await call('GET', '/protoclaw/threads/:threadId', { params: { threadId: 'wt-running' } });
      assert.equal(detail.body.thread.lifeState, 'executing');
      assert.deepEqual(calls.getState, ['wt-running']);
    } finally {
      await cleanup();
    }
  });

  it('without getSummaries (older framework) the list falls back to getStates, still without per-thread full reads', async () => {
    const { call, calls, cleanup } = await setupList({ withSummaries: false });
    try {
      const res = await call('GET', '/protoclaw/threads');
      assert.equal(res.statusCode, 200);
      const byId = Object.fromEntries(res.body.threads.map((t) => [t.threadId, t]));
      assert.equal(byId['wt-running'].lifeState, 'executing');
      assert.equal(byId['wt-failed'].failed, true);
      assert.equal(calls.getStates.length, 1);
      assert.equal(calls.getState.length, 0);
    } finally {
      await cleanup();
    }
  });
});

// ── 5. routes: 列表响应不取决于走哪条看板读取路径 ──────────────────────

// 列表端点按框架能力选接口：有 getSummaries 读摘要，没有则批量读完整状态，再没有
// 则逐线程 getState；批量读取抛错时逐线程补读。生命状态只应取决于看板文件里写了
// 什么，不应取决于走的是哪条路径。这里用真实的 WorkThreadBoard 在磁盘上造出各种
// 看板，让每条路径各取一次列表，比较整份响应。

/** 以 `target` 为原型、遮掉 `names` 里列出的方法的对象：其余方法照常可用。 */
function withoutMethods(target, names) {
  const shadow = Object.create(target);
  for (const name of names) Object.defineProperty(shadow, name, { value: undefined });
  return shadow;
}

describe('thread routes — the list response is the same whichever board read path serves it', () => {
  // [threadId, lifeState, failed]：期望值取自 thread-life-state.js 文档里的四态模型
  // （archived > executing > pending-commands > idle；failed 是注意力信号，不是生命位置）
  const cases = [
    ['wt-no-board', 'idle', false],
    ['wt-idle', 'idle', false],
    ['wt-running', 'executing', false],
    ['wt-waiting-input', 'idle', false],
    ['wt-failed', 'idle', true],
    ['wt-pending-command', 'pending-commands', false],
    ['wt-rotating', 'executing', false],
    ['wt-archived', 'archived', false],
    ['wt-corrupt', 'idle', false],
  ];

  async function setupWorld() {
    const root = await makeTempRoot();
    const board = new WorkThreadBoard({ core: {}, rootDir: path.join(root, 'boards') });
    const archive = new ThreadArchiveIndex({ rootDir: path.join(root, 'archive') });
    for (const [threadId, status] of [['wt-idle', 'idle'], ['wt-running', 'running'], ['wt-waiting-input', 'waiting_input'], ['wt-failed', 'failed']]) {
      await board.setStatus(threadId, status);
    }
    await board.setStatus('wt-corrupt', 'idle');
    const corruptFile = (await fs.readdir(board.boardsDir)).find((name) => name.startsWith('wt-corrupt'));
    await fs.writeFile(path.join(board.boardsDir, corruptFile), '{"workThreadId": "wt-corrupt", "status":');
    await archive.archive('wt-archived');

    const record = (threadId, overrides = {}) => ({
      threadId, agentId: 'programming-helper', status: 'open', commands: [], updatedAt: 10, ...overrides,
    });
    const threads = [
      record('wt-no-board'),
      record('wt-idle'),
      record('wt-running', { commands: [{ commandId: 'c1', status: 'delivered' }] }),
      record('wt-waiting-input'),
      record('wt-failed'),
      record('wt-pending-command', { commands: [{ commandId: 'c2', status: 'pending' }] }),
      record('wt-rotating', { status: 'rotating', pendingSuccession: { startedAt: 77 } }),
      record('wt-archived'),
      record('wt-corrupt'),
    ];
    const core = {
      listThreads: async () => threads,
      getThread: async (id) => threads.find((thread) => thread.threadId === id) || null,
      appendCommand: async () => ({ duplicate: false }),
    };
    const listVia = async (pathBoard) => {
      const app = makeMockApp();
      setupThreadRoutes(app, makeMockExpress(), { control: { core, board: pathBoard, archive }, tryDeliver: async () => ({}) });
      const handlers = app._routes['GET /protoclaw/threads'];
      const res = makeMockRes();
      await handlers[handlers.length - 1]({ params: {}, query: {}, body: {} }, res);
      return res;
    };
    const boardFileOf = async (threadId) => {
      const name = (await fs.readdir(board.boardsDir)).find((entry) => entry.startsWith(threadId));
      return JSON.parse(await fs.readFile(path.join(board.boardsDir, name), 'utf8'));
    };
    return { board, listVia, boardFileOf, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
  }

  it('life state is byte-for-byte the same whether it comes from board summaries, bulk full states or per-thread reads', async () => {
    const world = await setupWorld();
    try {
      const paths = [
        ['summaries', world.board],
        ['bulk full states (framework without getSummaries)', withoutMethods(world.board, ['getSummaries'])],
        ['per-thread reads (framework without batch reads)', withoutMethods(world.board, ['getSummaries', 'getStates'])],
      ];
      const bodies = new Map();
      for (const [name, pathBoard] of paths) {
        const res = await world.listVia(pathBoard);
        assert.equal(res.statusCode, 200, `${name}: status code`);
        bodies.set(name, JSON.stringify(res.body));
      }

      // 观察点自检：这份夹具确实造出了各不相同的生命状态，三条路径的相等比较才有内容
      const { ok, threads, contentHash } = JSON.parse(bodies.get('summaries'));
      assert.equal(ok, true);
      for (const [threadId, lifeState, failed] of cases) {
        const thread = threads.find((t) => t.threadId === threadId);
        assert.deepEqual({ lifeState: thread.lifeState, failed: thread.failed }, { lifeState, failed }, threadId);
      }
      // lastEventAt 取线程记录的 updatedAt 与看板 updatedAt 中较晚者：看板值是独立读盘取得的
      assert.equal(threads.find((t) => t.threadId === 'wt-running').lastEventAt, (await world.boardFileOf('wt-running')).updatedAt);
      assert.equal(threads.find((t) => t.threadId === 'wt-no-board').lastEventAt, 10);
      assert.equal(threads.find((t) => t.threadId === 'wt-rotating').handoffStartedAt, 77);

      for (const [name, body] of bodies) {
        assert.equal(body, bodies.get('summaries'), `${name}: list body differs from the summary path`);
      }
      assert.equal(contentHash.length, 40);
    } finally {
      await world.cleanup();
    }
  });

  it('is unchanged when the bulk board read fails', async () => {
    const world = await setupWorld();
    const failingBulk = (target, name) => {
      const shadow = Object.create(target);
      Object.defineProperty(shadow, name, {
        value: async () => { throw new Error('board directory unreadable'); },
      });
      return shadow;
    };
    try {
      const normal = JSON.stringify((await world.listVia(world.board)).body);
      const paths = [
        ['summary read fails', failingBulk(world.board, 'getSummaries')],
        ['bulk full-state read fails (framework without getSummaries)',
          withoutMethods(failingBulk(world.board, 'getStates'), ['getSummaries'])],
      ];
      for (const [name, pathBoard] of paths) {
        const res = await world.listVia(pathBoard);
        assert.equal(res.statusCode, 200, `${name}: status code`);
        assert.equal(JSON.stringify(res.body), normal, `${name}: list body differs from the normal path`);
      }
    } finally {
      await world.cleanup();
    }
  });
});
