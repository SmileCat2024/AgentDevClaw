/**
 * 创意工坊 P1.2c：会话创建与列表接口的归属（ADR-0070 Q20）。
 *
 * 验收边界：
 * - “工坊新建对话”的真实 HTTP 请求（POST /protoclaw/prebuilt_sessions）把
 *   `workshopProjectId` 透传到 createPrebuiltSession，创建响应携带归属。
 * - 会话列表（GET /protoclaw/prebuilt_sessions）与真实分页读模型
 *   （querySessionIndexPage 切片 / 精确 sessionId 查询）都保留归属。
 * - 直属对话在响应与列表里都不带该键（缺席即直属）。
 * - 非字符串 ID 不静默降级为直属：400 且不创建会话。
 * - 归属不套用 PH projectId，也不作目录过滤依据：同目录的两项目会话与直属
 *   会话共存于同一目录切片，只靠 workshopProjectId 区分。
 *
 * harness 参照 session-create-runtime-gate.test.js：capture handler 直接调用、
 * ctx 最小替身、runtime 记录走真实 managedAgents 表。全程临时数据根
 * （AGENTDEV_DATA_DIR），不起完整服务、无模型请求。
 */

import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-cw-p12c-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const AGENT_ID = 'creative-workshop';
const EXTERNAL_DIRS = [];

function makeExternalDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  EXTERNAL_DIRS.push(dir);
  return dir;
}

after(async () => {
  const { closeAllSessionDbs } = await import('../server/shared/session-access.js');
  closeAllSessionDbs(); // Windows 下打开的 db 句柄会让 rmSync 报 EBUSY
  rmSync(DATA_ROOT, { recursive: true, force: true });
  for (const dir of EXTERNAL_DIRS) rmSync(dir, { recursive: true, force: true });
});

const { discoverAgents } = await import('../server/routes/agent-discovery.js');
const { AGENTS_ROOT } = await import('../server/shared/constants.js');
const { setupSessionRoutes } = await import('../server/routes/session.js');
const { createSessionHelpers } = await import('../server/routes/session-helpers.js');
const { readWorkspaceState, writeWorkspaceState } = await import('../server/routes/workspace.js');
const { readSessionIndex } = await import('../server/shared/session-access.js');
const { managedAgents, getManagedRuntimeKey } = await import('../server/shared/agent-access.js');
const { createCreativeWorkshopProject } = await import('../server/routes/creative-workshop-projects.js');

let agents = [];
let helpers = null;

function findAgent(agentId) {
  return agents.find((entry) => entry.id === agentId) || null;
}

// 就绪 runtime 替身：创建路由在响应前等待 runtime 落定，这里让它一上来就
// “已加载且存活”，成功路径不必等满窗口。
function registerReadyRuntime(agentId, sessionId) {
  const key = getManagedRuntimeKey(agentId, sessionId);
  managedAgents.set(key, {
    key,
    agentId,
    id: agentId,
    startedAt: new Date().toISOString(),
    exitCode: null,
    signalCode: null,
    stopped: false,
    ready: true,
    viewerAgentId: 'viewer-test',
    selectedSessionId: sessionId,
    process: {
      pid: 42422,
      exitCode: null,
      signalCode: null,
      killed: false,
      once() {},
      on() {},
      removeListener() {},
      getOutputTail: () => '',
    },
    processGroupKey: null,
  });
}

const routes = { create: null, list: null };

function setupRoutes() {
  setupSessionRoutes(
    {
      get: (routePath, ...rest) => {
        if (routePath === '/protoclaw/prebuilt_sessions') routes.list = rest[rest.length - 1];
      },
      put: () => {},
      delete: () => {},
      post: (routePath, ...rest) => {
        if (routePath === '/protoclaw/prebuilt_sessions') routes.create = rest[rest.length - 1];
      },
    },
    { json: () => (_req, _res, next) => next?.() },
    {
      requireAgentLight: async (agentId) => {
        const agent = findAgent(agentId);
        if (!agent) throw Object.assign(new Error(`Unknown agent: ${agentId}`), { statusCode: 404 });
        return agent;
      },
      createPrebuiltSession: (agentId, options) => helpers.createPrebuiltSession(agentId, options),
      listPrebuiltSessions: (agentId, options) => helpers.listPrebuiltSessions(agentId, options),
      deletePrebuiltSession: (agentId, sessionId, options) => helpers.deletePrebuiltSession(agentId, sessionId, options),
      startManagedAgent: async (agent, sessionId) => {
        registerReadyRuntime(agent.id, sessionId);
        return {};
      },
    },
  );
  if (!routes.create) throw new Error('create handler not captured');
  if (!routes.list) throw new Error('list handler not captured');
}

before(async () => {
  agents = await discoverAgents(AGENTS_ROOT);
  helpers = createSessionHelpers({
    readWorkspaceState,
    writeWorkspaceState,
    discoverAgents: async () => agents,
    enrichAgent: async (agent) => agent,
    startManagedAgent: async () => ({ ok: true }),
    waitForManagedRuntimeReady: async () => true,
  });
  setupRoutes();
});

function makeRes() {
  return {
    statusCode: 200,
    jsonPayload: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.jsonPayload = payload; return this; },
    getHeader() { return 0; },
  };
}

async function postCreate(body) {
  const res = makeRes();
  let nextError = null;
  await routes.create({ body }, res, (error) => { nextError = error; });
  return { res, nextError };
}

async function getList(query) {
  const res = makeRes();
  let nextError = null;
  await routes.list({ query }, res, (error) => { nextError = error; });
  return { res, nextError };
}

async function indexedSession(sessionId) {
  const index = await readSessionIndex(AGENT_ID);
  return index.sessions.find((session) => session.id === sessionId) || null;
}

async function sessionCount() {
  return (await readSessionIndex(AGENT_ID)).sessions.length;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

async function createProject(name) {
  return createCreativeWorkshopProject({ name });
}

// ── 1. 创建接口透传 ─────────────────────────────────────────────────────

describe('POST /protoclaw/prebuilt_sessions 工坊归属透传', () => {
  test('显式 workshopProjectId 经真实请求贯通到 helper，响应与索引都带归属', async () => {
    const project = await createProject('创建接口归属');
    const dir = makeExternalDir('claw-cw-p12c-create-owned-');

    const { res, nextError } = await postCreate({
      agentId: AGENT_ID,
      openDirectory: dir,
      workshopProjectId: project.id,
    });

    assert.equal(nextError, null, '合法请求不得上抛错误');
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonPayload.session.workshopProjectId, project.id, '创建响应必须携带归属');
    assert.equal(res.jsonPayload.session.openDirectory, dir);

    const indexed = await indexedSession(res.jsonPayload.session.id);
    assert.equal(indexed.workshopProjectId, project.id, '归属必须写进会话索引');
    assert.equal(indexed.projectId, undefined, '工坊归属不写 PH projectId');
  });

  test('未指定归属即直属：响应不带该键', async () => {
    const dir = makeExternalDir('claw-cw-p12c-create-direct-');
    const { res, nextError } = await postCreate({ agentId: AGENT_ID, openDirectory: dir });

    assert.equal(nextError, null);
    assert.equal(hasOwn(res.jsonPayload.session, 'workshopProjectId'), false,
      '直属对话的响应不得出现该键（缺席即直属）');
    const indexed = await indexedSession(res.jsonPayload.session.id);
    assert.equal(indexed.workshopProjectId, undefined);
  });

  test('null 视为未指定（与缺省同义），创建为直属', async () => {
    const dir = makeExternalDir('claw-cw-p12c-create-null-');
    const { res, nextError } = await postCreate({
      agentId: AGENT_ID,
      openDirectory: dir,
      workshopProjectId: null,
    });

    assert.equal(nextError, null);
    assert.equal(hasOwn(res.jsonPayload.session, 'workshopProjectId'), false);
  });
});

// ── 2. 列表接口保留归属 ─────────────────────────────────────────────────

describe('GET /protoclaw/prebuilt_sessions 归属保留', () => {
  test('创建后重列：归属随列表返回，直属仍然缺席', async () => {
    const project = await createProject('列表重列');
    const dir = makeExternalDir('claw-cw-p12c-list-');

    const owned = await postCreate({ agentId: AGENT_ID, openDirectory: dir, workshopProjectId: project.id });
    const direct = await postCreate({ agentId: AGENT_ID, openDirectory: dir });
    assert.equal(owned.nextError, null);
    assert.equal(direct.nextError, null);

    const { res, nextError } = await getList({ agentId: AGENT_ID });
    assert.equal(nextError, null);
    assert.ok(Array.isArray(res.jsonPayload.sessions));

    const ownedRow = res.jsonPayload.sessions.find((row) => row.id === owned.res.jsonPayload.session.id);
    const directRow = res.jsonPayload.sessions.find((row) => row.id === direct.res.jsonPayload.session.id);
    assert.ok(ownedRow, '归属会话必须出现在列表里');
    assert.ok(directRow, '直属会话必须出现在列表里');
    assert.equal(ownedRow.workshopProjectId, project.id);
    assert.equal(hasOwn(directRow, 'workshopProjectId'), false, '直属行不得出现该键');
  });

  test('同目录的两个项目会话与直属会话共存，归属互不覆盖', async () => {
    const sharedDir = makeExternalDir('claw-cw-p12c-shared-');
    const projectA = await createProject('同目录甲');
    const projectB = await createProject('同目录乙');

    const inA = await postCreate({ agentId: AGENT_ID, openDirectory: sharedDir, workshopProjectId: projectA.id });
    const inB = await postCreate({ agentId: AGENT_ID, openDirectory: sharedDir, workshopProjectId: projectB.id });
    const direct = await postCreate({ agentId: AGENT_ID, openDirectory: sharedDir });
    for (const outcome of [inA, inB, direct]) assert.equal(outcome.nextError, null);

    const { res } = await getList({ agentId: AGENT_ID });
    const rows = res.jsonPayload.sessions.filter((row) => row.openDirectory === sharedDir);
    assert.equal(rows.length, 3, '同一目录的三条对话都必须在列表里（归属不作目录过滤）');

    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.equal(byId.get(inA.res.jsonPayload.session.id).workshopProjectId, projectA.id);
    assert.equal(byId.get(inB.res.jsonPayload.session.id).workshopProjectId, projectB.id);
    assert.equal(hasOwn(byId.get(direct.res.jsonPayload.session.id), 'workshopProjectId'), false);
    for (const row of rows) assert.equal(row.projectId, undefined, '工坊归属不占用 PH projectId');
  });
});

// ── 3. 真实分页 / 精确查询读模型 ───────────────────────────────────────

describe('分页与精确查询读模型保留归属', () => {
  test('目录切片分页：总数、逐页切片与归属一致', async () => {
    const pagedDir = makeExternalDir('claw-cw-p12c-page-');
    const projectA = await createProject('分页甲');
    const projectB = await createProject('分页乙');

    const created = [
      await postCreate({ agentId: AGENT_ID, openDirectory: pagedDir, workshopProjectId: projectA.id }),
      await postCreate({ agentId: AGENT_ID, openDirectory: pagedDir, workshopProjectId: projectB.id }),
      await postCreate({ agentId: AGENT_ID, openDirectory: pagedDir }),
    ];
    const createdIds = created.map((outcome) => outcome.res.jsonPayload.session.id);
    const expectedOwnership = new Map([
      [createdIds[0], projectA.id],
      [createdIds[1], projectB.id],
      [createdIds[2], undefined],
    ]);

    // 目录切片 + 分页激活 + wire 裁剪：走 querySessionIndexPage 的真实 SQL 路径
    const firstPage = await helpers.listPrebuiltSessions(AGENT_ID, {
      sessionProjectDir: pagedDir,
      sessionOffset: 0,
      sessionLimit: 2,
      wireTrim: true,
    });
    assert.equal(firstPage.sessionTotal, 3, '目录切片的计数必须是同目录全部会话');
    assert.equal(firstPage.sessions.length, 2);
    assert.equal(firstPage.sessionHasMore, true);

    const secondPage = await helpers.listPrebuiltSessions(AGENT_ID, {
      sessionProjectDir: pagedDir,
      sessionOffset: 2,
      sessionLimit: 2,
      wireTrim: true,
    });
    assert.equal(secondPage.sessions.length, 1);
    assert.equal(secondPage.sessionHasMore, false);

    const sliced = [...firstPage.sessions, ...secondPage.sessions];
    assert.deepEqual(sliced.map((row) => row.id).sort(), [...createdIds].sort(),
      '两页合起来正好是同目录的三条对话');

    for (const row of sliced) {
      const expected = expectedOwnership.get(row.id);
      if (expected === undefined) {
        assert.equal(hasOwn(row, 'workshopProjectId'), false, `直属行 ${row.id} 不得出现该键`);
      } else {
        assert.equal(row.workshopProjectId, expected, `切片行 ${row.id} 的归属必须保留`);
      }
    }
  });

  test('精确 sessionId 查询也带归属', async () => {
    const project = await createProject('精确查询');
    const dir = makeExternalDir('claw-cw-p12c-exact-');
    const owned = await postCreate({ agentId: AGENT_ID, openDirectory: dir, workshopProjectId: project.id });
    const direct = await postCreate({ agentId: AGENT_ID, openDirectory: dir });

    const ownedQuery = await helpers.listPrebuiltSessions(AGENT_ID, {
      sessionId: owned.res.jsonPayload.session.id,
      wireTrim: true,
    });
    assert.equal(ownedQuery.sessions.length, 1);
    assert.equal(ownedQuery.sessions[0].workshopProjectId, project.id);

    const directQuery = await helpers.listPrebuiltSessions(AGENT_ID, {
      sessionId: direct.res.jsonPayload.session.id,
      wireTrim: true,
    });
    assert.equal(directQuery.sessions.length, 1);
    assert.equal(hasOwn(directQuery.sessions[0], 'workshopProjectId'), false);
  });
});

// ── 4. 侧栏投影（非 PH 工作空间的真实列表出口）───────────────────────────

describe('侧栏会话投影保留归属', () => {
  test('buildWireSessionsSnapshot 裁剪后仍带归属，直属缺席', async () => {
    const project = await createProject('侧栏投影');
    const dir = makeExternalDir('claw-cw-p12c-sidebar-');
    const owned = await postCreate({ agentId: AGENT_ID, openDirectory: dir, workshopProjectId: project.id });
    const direct = await postCreate({ agentId: AGENT_ID, openDirectory: dir });

    const { buildWireSessionsSnapshot } = await import('../server/routes/agent-connected.js');
    const snapshot = await buildWireSessionsSnapshot(
      AGENT_ID,
      await helpers.listPrebuiltSessions(AGENT_ID, { recordDiagnostics: false, includeModelDefaults: false }),
    );

    const ownedRow = snapshot.sessions.find((row) => row.id === owned.res.jsonPayload.session.id);
    const directRow = snapshot.sessions.find((row) => row.id === direct.res.jsonPayload.session.id);
    assert.equal(ownedRow?.workshopProjectId, project.id);
    assert.equal(hasOwn(directRow, 'workshopProjectId'), false);
  });
});

// ── 5. 非法请求不静默降级 ───────────────────────────────────────────────

describe('非法归属请求被拒绝且不落库', () => {
  test('非字符串 ID（数字 / 布尔 / 数组 / 对象）一律 400，不创建会话', async () => {
    const dir = makeExternalDir('claw-cw-p12c-invalid-type-');
    const before = await sessionCount();

    for (const value of [123, true, ['cwp_0123456789ab'], { id: 'cwp_0123456789ab' }]) {
      const { res, nextError } = await postCreate({
        agentId: AGENT_ID,
        openDirectory: dir,
        workshopProjectId: value,
      });
      assert.ok(nextError, `非字符串归属必须失败，收到 ${JSON.stringify(value)}`);
      assert.equal(nextError.statusCode, 400);
      assert.match(nextError.message, /workshopProjectId must be a string/);
      assert.equal(res.jsonPayload, null, '拒绝不得写出成功响应');
    }

    assert.equal(await sessionCount(), before, '被拒绝的请求不得留下会话记录');
  });

  test('非法 ID 格式 400，未知 ID 404，都不落库', async () => {
    const dir = makeExternalDir('claw-cw-p12c-invalid-id-');
    const before = await sessionCount();

    const malformed = await postCreate({
      agentId: AGENT_ID,
      openDirectory: dir,
      workshopProjectId: 'not-a-project-id',
    });
    assert.equal(malformed.nextError?.statusCode, 400);
    assert.match(malformed.nextError.message, /Invalid projectId/);

    const unknown = await postCreate({
      agentId: AGENT_ID,
      openDirectory: dir,
      workshopProjectId: 'cwp_0123456789ab',
    });
    assert.equal(unknown.nextError?.statusCode, 404);
    assert.match(unknown.nextError.message, /Unknown creative workshop project/);

    assert.equal(await sessionCount(), before);
  });

  test('其他工作空间传入归属 400（不套用 PH projectId 语义）', async () => {
    const dir = makeExternalDir('claw-cw-p12c-ph-');
    const project = await createProject('跨空间');
    const before = await sessionCount();

    const { res, nextError } = await postCreate({
      agentId: 'programming-helper',
      openDirectory: dir,
      workshopProjectId: project.id,
    });

    assert.ok(nextError);
    assert.equal(nextError.statusCode, 400);
    assert.match(nextError.message, /workshopProjectId is only supported for creative-workshop/);
    assert.equal(res.jsonPayload, null);
    assert.equal(await sessionCount(), before, 'PH 侧不得因工坊归属留下会话');
  });
});
