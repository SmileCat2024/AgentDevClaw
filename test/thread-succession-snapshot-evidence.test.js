/**
 * 接续换头的消费证据：退役会话快照里已落盘的消费事实必须参与判定（ADR-0047 实施修订）。
 *
 * 背景（2026-11-24 / 11-26 两次现场取证，线程 wt-61fcd8cb、wt-fbcebc81）：
 * 忙时追加的用户输入（turn N.5）已经进入退役会话的上下文——快照里它是带
 * inputReceipt 的用户消息，末轮结果 lastCallOutcome 也带着它的 consumedSourceRefs
 * ——但它的消费引用只随「轮次结束事件」进看板，而该事件排在运行时串行上报链
 * 的末尾（先逐条上报本轮的消息）。上下文守卫在轮次结束时直接触发接续，精简档
 * 换头 7~13 秒即提交，先于结束事件落看板：分类只看到 turn.started，忙时输入被
 * 判 no_positive_reference，未结清通知被强制注入新 head 首轮。head 推进后迟到的
 * 结束事件被看板丢弃（no_thread_for_session），误判再无自愈机会。
 *
 * 修复落点：宿主在换头提交前，把退役会话已落盘快照里的消费事实并入证据。
 * 框架 SuccessionEvidence.events 只约定结构兼容的形状；快照由换头前的持久化屏障
 * 保证已落盘，不依赖上报链时序。
 *
 * 观察点统一在换头提交接口（自动接续 beginSessionSuccession → applySessionSuccession，
 * 手动换头端点 POST /threads/:id/head）：本棒已投递指令的分类结果，以及新 head
 * runtime 实际收到的首轮输入（bridge 提交面）。
 * 一并锁定的安全语义：既无看板引用、快照里也没有回执的已投递指令仍转未结清；
 * 看板缺失 / 损坏时仍按 ADR-0047 统一转未结清，不以快照放行；快照读取出了问题
 * 不得让换头失败；经接续材料继承的更早一棒消息不算本棒消费。
 *
 * 数据隔离：AGENTDEV_DATA_DIR 指向临时目录后再动态 import（ESM 静态 import 会
 * 提升）。S7 用生产装配的真实读取器读该目录下真实落盘位置的会话文件，不触碰
 * 用户数据目录。
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'claw-thread-snapshot-evidence-'));
process.env.AGENTDEV_DATA_DIR = DATA_DIR;

const [
  { WorkThreadRuntimeBridge },
  { createThreadControl },
  { createThreadIntegration },
  { setupThreadRoutes },
  { loadSessionSnapshot },
  { getPrebuiltSessionFilePath, closeAllSessionDbs },
] = await Promise.all([
  import('@agentdevjs/core'),
  import('../server/thread-control/thread-controller.js'),
  import('../server/thread-control/thread-integration.js'),
  import('../server/thread-control/thread-routes.js'),
  import('../server/context-continuity/inprocess-summary.js'),
  import('../server/shared/session-access.js'),
]);

const HOST = 'host-app';
const RETIRED = 'snap-s1';
const NEXT = 'snap-s2';

after(() => {
  closeAllSessionDbs(); // Windows 下打开的 db 句柄会让 rmSync 报 EPERM
  rmSync(DATA_DIR, { recursive: true, force: true });
});

let worldCounter = 0;

/** 每个用例独立的线程数据根（线程成员全库唯一，跨用例复用 session id 会被成员守卫拦截）。 */
async function makeWorld({ nextSessionId = NEXT } = {}) {
  const controlRoot = path.join(DATA_DIR, `w-${++worldCounter}`);
  const submitted = []; // 新 head runtime 实际收到的轮次输入
  const control = createThreadControl({
    rootDir: controlRoot,
    bridge: new WorkThreadRuntimeBridge({
      enabled: true,
      submitTurn: async (params) => { submitted.push(params); return { success: true }; },
      resolveRuntimeViewerId: (agentId, sessionId) => (sessionId === nextSessionId ? 'viewer-next' : null),
    }),
  });
  const integration = createThreadIntegration({ control, publishThreadEvent: () => {} });
  return { control, controlRoot, submitted, core: control.core, board: control.board, integration };
}

/** 建一条退役棒：texts 逐条入箱并全部标记为已投递（投递时间落在该棒窗口内）。 */
async function seedRetiredBar(world, texts, retired = RETIRED) {
  const thread = await world.core.start({ sessionRef: { agentId: HOST, sessionId: retired } });
  const commandIds = [];
  for (const text of texts) {
    const { command } = await world.core.appendCommand({ threadId: thread.threadId, text });
    commandIds.push(command.commandId);
  }
  await world.core.store.update(thread.threadId, (draft) => {
    for (const command of draft.commands) {
      command.status = 'delivered';
      command.deliveredAt = Date.now();
    }
    return draft;
  });
  return { threadId: thread.threadId, commandIds };
}

/** 看板里的一条「轮次开始」：它自带的指令编号也是正向证据；携带忙时消费引用的轮次结束事件不在看板。 */
function recordTurnStarted(world, turn, sourceRef, sessionId = RETIRED) {
  return world.board.recordRuntimeEvent({
    agentId: HOST, sessionId, runtimeInstanceId: 'ri-1',
    event: { type: 'turn.started', turn, sourceRef },
  });
}

/** 与真实快照同形的输入回执（框架给进入上下文的线程指令盖的身份）。 */
function receipt(commandId, sessionId = RETIRED) {
  return {
    commandId,
    threadId: 'wt-fixture',
    headGeneration: 1,
    leaseId: `lease-${commandId}`,
    sessionId,
    runtimeInstanceId: 'ri-1',
  };
}

/** 与真实快照同形的退役会话快照。 */
function buildSnapshot({ receipts = [], lastCallOutcome = null } = {}) {
  return {
    savedAt: Date.now(),
    runtime: {
      callIndex: 2,
      context: {
        messages: [
          ...receipts.map((inputReceipt) => ({ role: 'user', turn: 1, inputReceipt })),
          { role: 'assistant', turn: 1 },
        ],
      },
      lastCallOutcome,
    },
  };
}

/** 测试用读取器：只在被问到退役会话时给出快照。 */
function useSnapshot(world, snapshot) {
  world.integration.setRetiredSessionSnapshotLoader(async (agentId, sessionId) => (
    agentId === HOST && sessionId === RETIRED ? snapshot : null
  ));
}

/** 自动接续路径：立交接挡板，再把 head 从退役棒推进到下一棒。 */
async function commitSuccession(integration, { reason = 'trim', from = RETIRED, to = NEXT } = {}) {
  const begun = await integration.beginSessionSuccession({
    agentId: HOST, sessionId: from, reason,
  });
  assert.equal(begun.applied, true, '交接挡板必须立起（beginSessionSuccession）');
  return integration.applySessionSuccession({ agentId: HOST, fromSessionId: from, toSessionId: to, reason });
}

function classified(outcome) {
  return (outcome.unresolved || []).map((entry) => [entry.commandId, entry.reason]);
}

/** 新 head 首轮输入里的未结清通知。 */
function noticesSubmitted(world) {
  return world.submitted.filter((params) => String(params?.text || '').includes('仍未结清'));
}

/** 手动换头端点的最小路由壳（与 test/thread-routes-command-fields.test.js 同一写法）。 */
function makeMockApp() {
  const routes = {};
  return {
    routes,
    get: (p, ...h) => { routes[`GET ${p}`] = h; },
    post: (p, ...h) => { routes[`POST ${p}`] = h; },
  };
}

async function callHeadRoute(app, threadId, body) {
  const handlers = app.routes['POST /protoclaw/threads/:threadId/head'];
  assert.ok(handlers, '手动换头端点必须已注册');
  const handler = handlers[handlers.length - 1];
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
  await handler({ params: { threadId }, body, query: {} }, res);
  return res;
}

describe('换头提交：退役会话快照里的消费事实参与判定', () => {
  test('S0 只靠看板证据（未装配快照读取器）：忙时输入被判未结清，通知带原文进入新 head 首轮', async () => {
    const world = await makeWorld();
    const { threadId, commandIds: [starter, busy] } = await seedRetiredBar(world, ['本轮起始指令', '忙时追加的指令']);
    await recordTurnStarted(world, 1, starter);

    const outcome = await commitSuccession(world.integration);
    assert.equal(outcome.applied, true);
    assert.deepEqual(classified(outcome), [[busy, 'no_positive_reference']]);
    assert.deepEqual(
      (await world.core.listUnresolved(threadId)).map((entry) => entry.commandId),
      [busy],
    );
    const notices = noticesSubmitted(world);
    assert.equal(notices.length, 1, '未结清通知随换头进入新 head 首轮');
    assert.ok(String(notices[0].text).includes('忙时追加的指令'), '通知带出旧指令原文');
  });

  test('S1 忙时输入已进上下文、轮次结束事件未进看板：不建未结清，新 head 首轮没有通知', async () => {
    const world = await makeWorld();
    const { threadId, commandIds: [starter, busy] } = await seedRetiredBar(world, ['本轮起始指令', '忙时追加的指令']);
    await recordTurnStarted(world, 1, starter);
    // 退役会话已落盘的快照：忙时输入是带回执的用户消息，末轮结果也带它的引用
    useSnapshot(world, buildSnapshot({
      receipts: [receipt(starter), receipt(busy)],
      lastCallOutcome: {
        status: 'cancelled', sourceRef: starter, consumedSourceRefs: [busy], interruptedBy: 'context_rotation',
      },
    }));

    const outcome = await commitSuccession(world.integration);
    assert.equal(outcome.applied, true, '换头照常提交');
    assert.deepEqual(classified(outcome), [], '已进入上下文的输入不得判未结清');
    assert.deepEqual(await world.core.listUnresolved(threadId), []);
    assert.equal(noticesSubmitted(world).length, 0, '新 head 首轮不得收到未结清通知');
    assert.equal((await world.core.getThread(threadId)).headSessionId, NEXT);
  });

  test('S2 更早一轮的轮次事件整段不在看板、末轮结果也不覆盖它：按消息回执判定', async () => {
    const world = await makeWorld();
    const { threadId, commandIds: [first, second, busy] } = await seedRetiredBar(
      world, ['第一轮的指令', '第二轮的指令', '第二轮忙时追加'],
    );
    // 看板里只剩第二轮的「轮次开始」。第一轮的轮次事件整段缺失（上报失败，或被
    // 看板窗口裁掉）——「轮次开始」自带的指令编号也是正向证据，所以要让消息回执
    // 成为唯一证据，第一轮在看板里必须一条事件都没有。
    await recordTurnStarted(world, 2, second);
    // 末轮结果只覆盖最后一轮；第一轮指令进入过上下文只能由它的消息回执证明
    useSnapshot(world, buildSnapshot({
      receipts: [receipt(first), receipt(second), receipt(busy)],
      lastCallOutcome: { status: 'cancelled', sourceRef: second, consumedSourceRefs: [busy] },
    }));

    const outcome = await commitSuccession(world.integration);
    assert.equal(outcome.applied, true);
    assert.deepEqual(classified(outcome), [], '三轮已投递指令都已进入上下文');
    assert.equal(noticesSubmitted(world).length, 0);
    assert.equal((await world.core.getThread(threadId)).headSessionId, NEXT);
  });

  test('S3 既无看板引用、快照里也没有回执的已投递指令：仍转未结清并强制进入新 head 首轮', async () => {
    const world = await makeWorld();
    const { threadId, commandIds: [starter, busy, noEvidence] } = await seedRetiredBar(
      world, ['本轮起始指令', '忙时追加的指令', '没有任何消费痕迹的指令'],
    );
    await recordTurnStarted(world, 1, starter);
    useSnapshot(world, buildSnapshot({
      receipts: [receipt(starter), receipt(busy)],
      lastCallOutcome: { status: 'cancelled', sourceRef: starter, consumedSourceRefs: [busy] },
    }));

    const outcome = await commitSuccession(world.integration);
    assert.equal(outcome.applied, true);
    assert.deepEqual(classified(outcome), [[noEvidence, 'no_positive_reference']], '只缺证据的那一条转未结清');
    const notices = noticesSubmitted(world);
    assert.equal(notices.length, 1);
    assert.ok(String(notices[0].text).includes(outcome.unresolved[0].unresolvedId), '通知携带 unresolvedId');
    assert.ok(String(notices[0].text).includes('没有任何消费痕迹的指令'));
    assert.equal((await world.core.listUnresolved(threadId)).length, 1);
  });

  test('S4 看板缺失或损坏时不以快照放行：统一转未结清（evidence_missing / evidence_corrupt）', async () => {
    const cases = [
      ['看板文件不存在', 'evidence_missing'],
      ['看板文件损坏', 'evidence_corrupt'],
    ];
    for (const [label, expectedReason] of cases) {
      const world = await makeWorld();
      const { threadId, commandIds: [only] } = await seedRetiredBar(world, ['已进上下文']);
      if (expectedReason === 'evidence_corrupt') {
        await recordTurnStarted(world, 1, only);
        const boardFile = path.join(world.controlRoot, 'boards', `${threadId}.board.json`);
        assert.ok((await fs.stat(boardFile)).isFile(), `看板文件应已创建：${boardFile}`);
        await fs.writeFile(boardFile, '{ not valid json');
      }
      useSnapshot(world, buildSnapshot({
        receipts: [receipt(only)],
        lastCallOutcome: { status: 'cancelled', sourceRef: only, consumedSourceRefs: [] },
      }));

      const outcome = await commitSuccession(world.integration);
      assert.equal(outcome.applied, true, `${label}：换头照常提交`);
      assert.deepEqual(classified(outcome), [[only, expectedReason]], label);
      assert.equal((await world.core.getThread(threadId)).headSessionId, NEXT, label);
    }
  });

  test('S5 快照读取抛错或快照不存在：换头照常提交，结果与只有看板证据时一致', async () => {
    const cases = [
      ['读取抛错', async () => { throw new Error('session store unavailable'); }],
      ['快照不存在', async () => null],
    ];
    for (const [label, loader] of cases) {
      const world = await makeWorld();
      const { threadId, commandIds: [starter, busy] } = await seedRetiredBar(world, ['本轮起始指令', '忙时追加的指令']);
      await recordTurnStarted(world, 1, starter);
      world.integration.setRetiredSessionSnapshotLoader(loader);

      const outcome = await commitSuccession(world.integration);
      assert.equal(outcome.applied, true, `${label}：换头不得因快照问题失败`);
      assert.deepEqual(classified(outcome), [[busy, 'no_positive_reference']], `${label}：沿用只有看板证据的结果`);
      const record = await world.core.getThread(threadId);
      assert.equal(record.headSessionId, NEXT, `${label}：head 已推进`);
      assert.equal(record.status, 'open', `${label}：线程状态正常`);
    }
  });

  test('S6 经接续材料继承的更早一棒消息不证明本棒消费：迟到投递窗口的既有语义不变', async () => {
    // 场景同 thread-succession-timing 的 G2：一条指令被上一棒的 runtime 收进上下文，
    // 但投递终态落在换头之后，于是它归属当前棒窗口。它的消息经 seed 继承进当前棒快照，
    // 回执记的是上一棒的会话——当前棒没有处理过它，不得据此当作已消费。
    const world = await makeWorld();
    const { core, board, integration } = world;
    const first = await core.start({ sessionRef: { agentId: HOST, sessionId: 'snap-s0' } });
    const threadId = first.threadId;
    // 上一棒 → 退役棒（当时没有待判定的指令）
    assert.equal((await integration.beginSessionSuccession({ agentId: HOST, sessionId: 'snap-s0', reason: 'trim' })).applied, true);
    assert.equal((await integration.applySessionSuccession({
      agentId: HOST, fromSessionId: 'snap-s0', toSessionId: RETIRED, reason: 'trim',
    })).applied, true);
    // 投递终态迟到的指令：投递时间落在退役棒窗口内
    const { command } = await core.appendCommand({ threadId, text: '被上一棒收下、投递终态迟到的指令' });
    await core.store.update(threadId, (draft) => {
      for (const item of draft.commands) {
        if (item.commandId !== command.commandId) continue;
        item.status = 'delivered';
        item.deliveredAt = Date.now();
      }
      return draft;
    });
    await board.recordRuntimeEvent({
      agentId: HOST, sessionId: RETIRED, runtimeInstanceId: 'ri-2',
      event: { type: 'turn.started', turn: 1, sourceRef: 'unrelated-command' },
    });
    // 退役棒快照：上一棒处理该指令的消息被继承进来（回执属于上一棒），本棒没碰过它
    integration.setRetiredSessionSnapshotLoader(async (agentId, sessionId) => (
      agentId === HOST && sessionId === RETIRED
        ? buildSnapshot({
          receipts: [{ ...receipt(command.commandId), sessionId: 'snap-s0' }],
          lastCallOutcome: { status: 'cancelled', sourceRef: 'unrelated-command', consumedSourceRefs: [] },
        })
        : null
    ));

    const outcome = await commitSuccession(integration);
    assert.equal(outcome.applied, true);
    assert.deepEqual(classified(outcome), [[command.commandId, 'no_positive_reference']], '继承消息的回执不算本棒消费');
  });

  test('S7 生产装配的真实读取器：快照落在会话存储位置时，自动接续与手动换头端点都不再把已进上下文的忙时输入判未结清', async () => {
    // server.js 把 loadSessionSnapshot 交给自动接续（setRetiredSessionSnapshotLoader），
    // 手动换头端点在 setupThreadRoutes 收到同名读取器。两个入口都经它读真实落盘位置。
    const entries = [
      ['auto', '自动接续 applySessionSuccession', 'real-s1', 'real-s2'],
      ['manual', '手动换头端点 POST /threads/:id/head', 'manual-s1', 'manual-s2'],
    ];
    for (const [kind, label, retired, next] of entries) {
      const world = await makeWorld({ nextSessionId: next });
      const { threadId, commandIds: [starter, busy] } = await seedRetiredBar(
        world, ['本轮起始指令', '忙时追加的指令'], retired,
      );
      await world.board.recordRuntimeEvent({
        agentId: HOST, sessionId: retired, runtimeInstanceId: 'ri-1',
        event: { type: 'turn.started', turn: 1, sourceRef: starter },
      });
      // 退役会话的快照写在运行时落盘后会所在的位置
      const sessionFile = getPrebuiltSessionFilePath(HOST, retired);
      await fs.mkdir(path.dirname(sessionFile), { recursive: true });
      await fs.writeFile(sessionFile, JSON.stringify(buildSnapshot({
        receipts: [receipt(starter, retired), receipt(busy, retired)],
        lastCallOutcome: { status: 'cancelled', sourceRef: starter, consumedSourceRefs: [busy], interruptedBy: 'context_rotation' },
      })));

      if (kind === 'auto') {
        world.integration.setRetiredSessionSnapshotLoader(loadSessionSnapshot);
        const outcome = await commitSuccession(world.integration, { from: retired, to: next });
        assert.equal(outcome.applied, true, label);
        assert.deepEqual(classified(outcome), [], `${label}：已进入上下文的输入不得判未结清`);
        assert.equal(noticesSubmitted(world).length, 0, `${label}：新 head 首轮不得收到未结清通知`);
      } else {
        const app = makeMockApp();
        setupThreadRoutes(app, { json: () => () => {} }, {
          control: world.control,
          ensureHeadRuntime: async () => ({ ok: true }),
          retiredSessionSnapshotLoader: loadSessionSnapshot,
        });
        const res = await callHeadRoute(app, threadId, { fromSessionId: retired, toSessionId: next });
        assert.equal(res.statusCode, 200, label);
        assert.equal(res.body.ok, true, label);
        assert.deepEqual(res.body.unresolved, [], `${label}：已进入上下文的输入不得出现在未结清清单`);
      }
      assert.deepEqual(await world.core.listUnresolved(threadId), [], `${label}：线程里没有未结清记录`);
      assert.equal((await world.core.getThread(threadId)).headSessionId, next, `${label}：head 已推进`);
    }
  });
});
