/**
 * GET /protoclaw/threads 快路径等价性测试（node:test）
 *
 * 列表端点的三处提速都是「响应不变，只改计算方式」，所以它们的契约就是
 * 「与逐线程朴素实现逐字节相同」。本文件用真实的框架 control（真 store +
 * 真看板 + 真归档索引）搭同一份状态，让两条路径各跑一次，比较完整响应正文：
 *
 *   - A 运行时注册表：请求级索引 vs 每线程两次全表扫描
 *   - B 看板读态：一次目录列举跳过无看板线程 vs 逐线程 stat
 *   - C 响应正文：一次序列化拼接 vs res.json 再序列化
 *
 * 覆盖的状态：有看板（running / failed）、无看板、损坏的看板文件、归档线程、
 * 以及「建索引之后运行时才退出」。注册表再用随机组合做差分，确认查找语义
 * 与旧逐线程实现一致（含同会话多注册项与 sanitize 后同键的情形）。
 *
 * 等价性验证必须驱动真实路由处理器，而不是复刻一遍逻辑——复刻会漏掉路由
 * 层后加的字段（如 headStopTarget / handoffStartedAt）。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createThreadControl } from '../server/thread-control/thread-controller.js';
import { setupThreadRoutes } from '../server/thread-control/thread-routes.js';
import { ThreadArchiveIndex } from '../server/thread-control/thread-archive.js';
import { managedAgents } from '../server/shared/agent-access.js';

let base = null;
let counter = 0;

/** 最小 mock app：只记录注册的处理器，res 记录最终写出的字符串正文。 */
function makeMockApp() {
  const routes = {};
  const app = {
    get: (p, ...h) => { routes[`GET ${p}`] = h; },
    post: (p, ...h) => { routes[`POST ${p}`] = h; },
  };
  app._routes = routes;
  return app;
}

/**
 * 两条响应写出路径都收敛到 `sent`：
 * - `json`（快路径关闭时走这里）按 JSON.stringify 语义序列化；
 * - `type().send(text)`（快路径）记原文。
 * 这样比较两边时，比的正是「客户端收到的字节」。
 *
 * `res.app` 必须存在且 JSON 设置为默认，否则快路径的前置检查会把它挡回去，
 * 拼接代码根本不会执行——那种情况下「响应相等」证明不了任何事（第一版测试
 * 就在这里空转，故意改坏拼接字符串仍全绿）。`serialized` 记录实际走了哪条路。
 */
function makeMockRes({ expressApp = true } = {}) {
  const res = {
    statusCode: 200,
    sent: null,
    contentType: null,
    serialized: false,
    status(code) { this.statusCode = code; return this; },
    set(k, v) { if (k.toLowerCase() === 'content-type') this.contentType = v; return this; },
    get(k) { return k.toLowerCase() === 'content-type' ? this.contentType : undefined; },
    type(value) { this.contentType = `application/${value}`; return this; },
    json(data) { this.sent = JSON.stringify(data); return this; },
    send(body) { this.serialized = true; this.sent = String(body); return this; },
  };
  // `expressApp` 为 true 时用「全部设置未设」的默认 app 替身；传入对象时直接
  // 当作 app 使用（回退用例借此模拟 json spaces 之类的定制）。
  if (expressApp === true) res.app = { get: () => undefined };
  else if (expressApp) res.app = expressApp;
  return res;
}

function makeControl() {
  const root = path.join(base, `control-${++counter}`);
  return createThreadControl({ rootDir: root });
}

async function callList(app, query = {}, resOptions = {}) {
  const handlers = app._routes['GET /protoclaw/threads'];
  assert.ok(handlers, 'route not registered: GET /protoclaw/threads');
  const res = makeMockRes(resOptions);
  await handlers[handlers.length - 1]({ query }, res);
  return res;
}

/**
 * 搭一份包含各种边界的状态，返回 control 与线程 id。
 * 看板文件由真实 board 写（recordRuntimeEvent），随后手工造一个损坏文件。
 */
async function seedScenario(control) {
  const { core, board, archive } = control;
  const started = [];
  const add = async (sessionId, eventType) => {
    const thread = await core.start({ sessionRef: { agentId: 'programming-helper', sessionId } });
    if (eventType) {
      await board.recordRuntimeEvent({
        agentId: 'programming-helper', sessionId, runtimeInstanceId: 'rt-1',
        event: { type: eventType, turn: 1 },
      });
    }
    started.push(thread);
    return thread;
  };

  const running = await add('s-running', 'turn.started');
  const failed = await add('s-failed', 'turn.failed');
  const idleBoard = await add('s-idle-board', 'item.completed');
  const noBoard = await add('s-no-board');
  const corruptBoard = await add('s-corrupt');
  const archived = await add('s-archived');

  // 损坏看板：文件存在但 JSON 解析失败（真实读法是「按无看板处理」）
  writeFileSync(
    path.join(board.boardsDir, `${corruptBoard.threadId}.board.json`),
    '{ "status": "running", truncated',
    'utf8',
  );
  await archive.archive(archived.threadId);

  return { running, failed, idleBoard, noBoard, corruptBoard, archived };
}

/** 给注册表塞运行时：两个真实 head 有运行中进程，另有已退出项与同会话重复项。 */
function seedRegistry(threads) {
  managedAgents.clear();
  const live = () => ({ process: { exitCode: null, signalCode: null } });
  const dead = () => ({ process: { exitCode: 1, signalCode: null } });
  managedAgents.set('programming-helper::live-running', {
    agentId: 'programming-helper', id: 'rt-live', viewerAgentId: 'viewer-live',
    selectedSessionId: threads.running.headSessionId, ...live(),
  });
  managedAgents.set('programming-helper::live-failed', {
    agentId: 'programming-helper', id: 'rt-live-2', viewerAgentId: 'viewer-live-2',
    selectedSessionId: threads.failed.headSessionId, ...live(),
  });
  managedAgents.set('programming-helper::exited', {
    agentId: 'programming-helper', id: 'rt-exited', viewerAgentId: 'viewer-exited',
    selectedSessionId: threads.idleBoard.headSessionId, ...dead(),
  });
  // 同一会话两项：前一项已退出、后一项运行中，旧实现按插入序取第一个运行中的
  managedAgents.set('programming-helper::dup-a', {
    agentId: 'programming-helper', id: 'rt-dup-a', viewerAgentId: 'viewer-dup-a',
    selectedSessionId: threads.noBoard.headSessionId, ...dead(),
  });
  managedAgents.set('programming-helper::dup-b', {
    agentId: 'programming-helper', id: 'rt-dup-b', viewerAgentId: 'viewer-dup-b',
    selectedSessionId: threads.noBoard.headSessionId, ...live(),
  });
  // 同一会话两项都在运行：选中哪一个由注册表插入顺序决定（旧实现取第一个
  // 运行中的）。缺这一组时，「取第一个 / 取最后一个」的实现错误无法被固定
  // 场景发现，只有随机注册表才偶然撞上。
  managedAgents.set('programming-helper::dup-running-1', {
    agentId: 'programming-helper', id: 'rt-dup-run-1', viewerAgentId: 'viewer-first-running',
    selectedSessionId: threads.archived.headSessionId, ...live(),
  });
  managedAgents.set('programming-helper::dup-running-2', {
    agentId: 'programming-helper', id: 'rt-dup-run-2', viewerAgentId: 'viewer-second-running',
    selectedSessionId: threads.archived.headSessionId, ...live(),
  });
}

after(() => { managedAgents.clear(); });

/**
 * 朴素路径：与改动前的实现同形——逐线程 getState、逐线程 resolveSessionViewerId、
 * res.json 一次。它定义「等价」的基准，因此刻意不复用新加的批量接口。
 */
async function callListBaseline(control, query = {}) {
  const { core, board, archive } = control;
  const app = makeMockApp();
  setupThreadRoutes(app, { json: () => (_req, _res, next) => next?.() }, {
    control: {
      core,
      archive,
      // 只暴露逐线程接口（getState、resolveSessionViewerId）：批量接口
      // （getStates / createRuntimeLookup）缺席时路由必须回退到这条路径，
      // 这就是改动前的实现形态。
      board: { getState: (id) => board.getState(id) },
      resolveSessionViewerId: control.resolveSessionViewerId,
    },
    resolveStopTarget: () => null,
  });
  // 不带 res.app：_canSendSerializedJson 因此判定不可用，写出一律走 res.json，
  // 与改动前的实现同形（C 只存在于优化路径上）。
  return callList(app, query, { expressApp: false });
}

async function callListOptimized(control, query = {}) {
  const app = makeMockApp();
  setupThreadRoutes(app, { json: () => (_req, _res, next) => next?.() }, {
    control,
    resolveStopTarget: () => null,
  });
  return callList(app, query);
}

before(() => { base = mkdtempSync(path.join(os.tmpdir(), 'claw-thread-list-eq-')); });
after(async () => { if (base) await fs.rm(base, { recursive: true, force: true }); });

describe('GET /protoclaw/threads — optimized path is byte-identical to the per-thread path', () => {
  it('matches on a mixed scenario (running / failed / idle / no board / corrupt board / archived)', async () => {
    const control = makeControl();
    const threads = await seedScenario(control);
    seedRegistry(threads);

    const baseline = await callListBaseline(control);
    const optimized = await callListOptimized(control);

    assert.equal(baseline.statusCode, 200);
    assert.equal(optimized.statusCode, 200);
    // 观察点有效性：优化路径必须真的走了「一次序列化」那条写出方式，
    // 否则下面的相等只证明了两边都走 res.json，覆盖不到 C。
    assert.equal(optimized.serialized, true, 'optimized path must use the single-serialization write');
    assert.equal(baseline.serialized, false, 'baseline writes through res.json');
    assert.equal(optimized.sent, baseline.sent);

    // 场景本身要有效：每个边界都被覆盖到，否则上面的相等没有意义
    const body = JSON.parse(optimized.sent);
    const byId = Object.fromEntries(body.threads.map((t) => [t.threadId, t]));
    assert.equal(byId[threads.running.threadId].lifeState, 'executing');
    assert.equal(byId[threads.failed.threadId].failed, true);
    assert.equal(byId[threads.noBoard.threadId].lifeState, 'idle');
    assert.equal(byId[threads.corruptBoard.threadId].lifeState, 'idle');
    assert.equal(byId[threads.archived.threadId].lifeState, 'archived');
    // 运行中与「同会话重复项里取运行中的那一项」都要解析出 viewer id
    assert.equal(byId[threads.running.threadId].headViewerAgentId, 'viewer-live');
    assert.equal(byId[threads.noBoard.threadId].headViewerAgentId, 'viewer-dup-b');
    // 同会话两个都在运行时取插入序第一个
    assert.equal(byId[threads.archived.threadId].headViewerAgentId, 'viewer-first-running');
    // 已退出运行时不算存活
    assert.equal(byId[threads.idleBoard.threadId].headRuntimeRunning, false);
    assert.ok(body.contentHash, 'response carries the content hash used for conditional refresh');
  });

  it('agrees with the per-thread path across randomized registries', async () => {
    const control = makeControl();
    const threads = await seedScenario(control);
    const heads = Object.values(threads).map((t) => t.headSessionId);

    let seed = 20261204;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

    for (let round = 0; round < 40; round++) {
      managedAgents.clear();
      const n = 1 + Math.floor(rnd() * 8);
      for (let i = 0; i < n; i++) {
        const running = rnd() < 0.5;
        managedAgents.set(`rt-key-${round}-${i}`, {
          agentId: ['programming-helper', 'coder'][Math.floor(rnd() * 2)],
          id: `rt-${i}`,
          viewerAgentId: `viewer-${round}-${i}`,
          // 含大小写变体：sanitize 之后与某个 head 同键
          selectedSessionId: [heads[0], heads[1], heads[2], heads[0].toUpperCase()][Math.floor(rnd() * 4)],
          process: running ? { exitCode: null, signalCode: null } : { exitCode: 0, signalCode: null },
          stopped: rnd() < 0.1,
          stopping: rnd() < 0.1,
        });
      }

      const baseline = await callListBaseline(control);
      const optimized = await callListOptimized(control);
      assert.equal(optimized.sent, baseline.sent, `round ${round}: response diverged`);
    }
  });

  it('sees a runtime that exits after the request index was built', async () => {
    const control = makeControl();
    const threads = await seedScenario(control);
    seedRegistry(threads);

    // 取一份请求期的查找函数，再让运行时退出：验证「是否运行中」仍在查询
    // 时刻判定，而不是被索引快照固化。
    const lookup = control.createRuntimeLookup();
    assert.equal(lookup(threads.running.agentId, threads.running.headSessionId), 'viewer-live');
    managedAgents.get('programming-helper::live-running').process.exitCode = 0;
    assert.equal(lookup(threads.running.agentId, threads.running.headSessionId), null);
  });

  it('keeps the content-hash short circuit working on the serialized body', async () => {
    const control = makeControl();
    const threads = await seedScenario(control);
    seedRegistry(threads);

    const first = await callListOptimized(control);
    const hash = JSON.parse(first.sent).contentHash;
    const second = await callListOptimized(control, { sinceContentHash: hash });
    const payload = JSON.parse(second.sent);
    assert.equal(payload.unchanged, true);
    assert.equal(payload.contentHash, hash);
    assert.equal(payload.threads, undefined, 'unchanged response omits the thread list');
  });

  it('scopes to one agent when agentId is given', async () => {
    const control = makeControl();
    const threads = await seedScenario(control);
    seedRegistry(threads);
    // 另一个 agent 的线程不应出现在过滤后的列表里
    await control.core.start({ sessionRef: { agentId: 'coder', sessionId: 's-coder' } });

    const baseline = await callListBaseline(control, { agentId: 'programming-helper' });
    const optimized = await callListOptimized(control, { agentId: 'programming-helper' });
    assert.equal(optimized.sent, baseline.sent);
    const body = JSON.parse(optimized.sent);
    assert.ok(body.threads.length > 0);
    assert.equal(body.threads.every((t) => t.agentId === 'programming-helper'), true);
  });
});

describe('GET /protoclaw/threads — falls back to res.json when serialization is customized', () => {
  it('uses res.json when the express app sets json spaces', async () => {
    const control = makeControl();
    const threads = await seedScenario(control);
    seedRegistry(threads);

    const app = makeMockApp();
    setupThreadRoutes(app, { json: () => (_req, _res, next) => next?.() }, { control, resolveStopTarget: () => null });
    // 自定义了 JSON 序列化：拼好的正文会与 res.json 输出不同，必须回退
    const res = await callList(app, {}, {
      expressApp: { get: (key) => (key === 'json spaces' ? 2 : undefined) },
    });
    assert.equal(res.serialized, false, 'customized JSON settings must bypass the pre-serialized body');
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(JSON.parse(res.sent).threads));
  });
});

describe('archive index is shared with the archive endpoint (sanity)', () => {
  it('uses the same ThreadArchiveIndex root as the control', async () => {
    const control = makeControl();
    const thread = await control.core.start({ sessionRef: { agentId: 'programming-helper', sessionId: 's-sanity' } });
    const idx = new ThreadArchiveIndex({ rootDir: control.archive.rootDir });
    await idx.archive(thread.threadId);
    assert.equal(await control.archive.isArchived(thread.threadId), true);
  });
});
