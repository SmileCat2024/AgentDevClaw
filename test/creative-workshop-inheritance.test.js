/**
 * 创意工坊 P1.2d：分支与接续两条独立写入路径的归属 / 目录继承（ADR-0070 Q20/Q21）。
 *
 * 验收边界：
 * - 分支路由（POST /protoclaw/sessions/branch）自己组装索引记录、不走
 *   createPrebuiltSession：`workshopProjectId` 与 `openDirectory` 必须从来源索引
 *   记录复制，直属来源不写该键。
 * - 接续（compact / summary / trim 共享的 successor 创建入口）经
 *   createPrebuiltSession 派生：归属与目录同样随来源，不受工作空间当前默认
 *   目录、也不受请求体里的覆盖值影响。
 * - 客户端显式传入与来源不一致的目录时拒绝，不静默换目录、不把新目录记成这
 *   段对话的历史。
 * - 工坊归属不写 PH projectId。
 *
 * 两条路径都写真实索引，断言一律以「关闭索引库后冷重读」为准。全程隔离数据根
 * （AGENTDEV_DATA_DIR），无模型调用、不起完整服务。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-cw-p12d-'));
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

// 先设 env 再 import：数据根在模块求值时解析
const { discoverAgents } = await import('../server/routes/agent-discovery.js');
const { AGENTS_ROOT } = await import('../server/shared/constants.js');
const { createSessionHelpers } = await import('../server/routes/session-helpers.js');
const { setupSessionRoutes } = await import('../server/routes/session.js');
const { readWorkspaceState, writeWorkspaceState } = await import('../server/routes/workspace.js');
const {
  readSessionIndex, closeAllSessionDbs, getPrebuiltSessionFilePath,
} = await import('../server/shared/session-access.js');
const { createCreativeWorkshopProject } = await import('../server/routes/creative-workshop-projects.js');

let helpers = null;
const routes = { branch: null };

before(async () => {
  const agents = await discoverAgents(AGENTS_ROOT);
  helpers = createSessionHelpers({
    readWorkspaceState,
    writeWorkspaceState,
    discoverAgents: async () => agents,
    enrichAgent: async (agent) => agent,
    startManagedAgent: async () => ({ ok: true }),
    waitForManagedRuntimeReady: async () => true,
  });
  setupSessionRoutes(
    {
      get: () => {},
      put: () => {},
      delete: () => {},
      post: (routePath, ...rest) => {
        if (routePath === '/protoclaw/sessions/branch') routes.branch = rest[rest.length - 1];
      },
    },
    { json: () => (_req, _res, next) => next?.() },
    {
      requirePrebuiltAgentForRuntime: async () => ({
        id: AGENT_ID,
        relativeDir: `prebuilt-agents/official/${AGENT_ID}`,
      }),
      startManagedAgent: async () => ({}),
      waitForManagedRuntimeReady: async () => true,
      stopManagedAgent: async () => {},
    },
  );
  if (!routes.branch) throw new Error('branch handler not captured');
});

// ── fixtures ──────────────────────────────────────────────────────────

/** 造一份可分支 / 可裁剪的会话快照（两轮对话，落在磁盘上）。 */
function writeSnapshot(sessionId) {
  const filePath = getPrebuiltSessionFilePath(AGENT_ID, sessionId);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({
    sessionId,
    runtime: {
      initialized: true,
      callIndex: 1,
      callState: 'idle',
      featureStates: [],
      context: {
        messages: [
          { role: 'user', turn: 0, content: '做一张航天主题海报' },
          { role: 'assistant', turn: 0, content: '已按分层结构做出初稿。' },
          { role: 'user', turn: 1, content: '把标题改成蓝色' },
          { role: 'assistant', turn: 1, content: '标题已改成蓝色。' },
        ],
        enrichedMessages: [],
      },
    },
    rollbackHistory: [],
  }), 'utf8');
}

async function createSource({ workshopProjectId, directory } = {}) {
  const session = await helpers.createPrebuiltSession(AGENT_ID, {
    returnSummary: false,
    openDirectory: directory,
    ...(workshopProjectId ? { workshopProjectId } : {}),
  });
  writeSnapshot(session.id);
  return session;
}

/** 用户后来把工作空间默认目录改到别处（不应迁移任何已有对话）。 */
async function setWorkspaceDefaultDirectory(directory) {
  await writeWorkspaceState(AGENT_ID, {
    forms: { 'startup-form': { work_dir: directory } },
    openDirectory: '',
  });
}

function makeRes() {
  return {
    statusCode: 200,
    jsonPayload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.jsonPayload = payload; return this; },
    getHeader() { return 0; },
  };
}

async function postBranch(body) {
  const res = makeRes();
  let nextError = null;
  await routes.branch({ body }, res, (error) => { nextError = error; });
  return { res, nextError };
}

/** 冷重读：关闭索引库连接，确保读到的是落盘记录而不是读缓存。 */
async function indexedSessionCold(sessionId) {
  closeAllSessionDbs();
  const index = await readSessionIndex(AGENT_ID);
  return index.sessions.find((session) => session.id === sessionId) || null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

// ── 1. 分支路由：独立写入点 ────────────────────────────────────────────

describe('分支会话继承来源归属与目录', () => {
  test('归项目来源：分支记录冷重读后仍带 workshopProjectId 与来源目录', async () => {
    const project = await createCreativeWorkshopProject({ name: '分支归属' });
    const dir = makeExternalDir('claw-cw-p12d-branch-owned-');
    const source = await createSource({ workshopProjectId: project.id, directory: dir });

    // 当前默认目录改到别处，并在请求体里塞入冲突的目录与归属：
    // 分支记录只能按来源记录写入，客户端值无效。
    const elsewhere = makeExternalDir('claw-cw-p12d-branch-elsewhere-');
    const otherProject = await createCreativeWorkshopProject({ name: '分支干扰' });
    await setWorkspaceDefaultDirectory(elsewhere);

    const { res, nextError } = await postBranch({
      agentId: AGENT_ID,
      sourceSessionId: source.id,
      cutMsgIndexEnd: 3,
      openDirectory: elsewhere,
      workshopProjectId: otherProject.id,
    });

    assert.equal(nextError, null, '合法分支不得上抛错误');
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonPayload.ok, true);
    const branchId = res.jsonPayload.newSessionId;

    const indexed = await indexedSessionCold(branchId);
    assert.ok(indexed, '分支记录必须写进真实索引');
    assert.equal(indexed.workshopProjectId, project.id, '分支必须继承来源归属，不被请求体 / 默认值改写');
    assert.equal(indexed.openDirectory, dir, '分支必须沿用来源目录');
    assert.equal(indexed.projectId, undefined, '工坊归属不写 PH projectId');
  });

  test('直属来源：分支记录不带 workshopProjectId 键', async () => {
    const dir = makeExternalDir('claw-cw-p12d-branch-direct-');
    const source = await createSource({ directory: dir });

    const { res, nextError } = await postBranch({
      agentId: AGENT_ID,
      sourceSessionId: source.id,
      cutMsgIndexEnd: 3,
    });
    assert.equal(nextError, null);

    const indexed = await indexedSessionCold(res.jsonPayload.newSessionId);
    assert.equal(hasOwn(indexed, 'workshopProjectId'), false, '直属来源的分支不得凭空出现归属键');
    assert.equal(indexed.openDirectory, dir);
  });
});

// ── 2. 接续路径（compact / summary / trim 共享的 successor 创建入口）───

describe('接续会话继承来源归属与目录', () => {
  test('trim 接续后，successor 冷重读保留归属与来源目录', async () => {
    const project = await createCreativeWorkshopProject({ name: '接续归属' });
    const origin = makeExternalDir('claw-cw-p12d-resume-owned-');
    const source = await createSource({ workshopProjectId: project.id, directory: origin });

    // 用户随后把工作空间默认目录改到别处
    const elsewhere = makeExternalDir('claw-cw-p12d-resume-elsewhere-');
    await setWorkspaceDefaultDirectory(elsewhere);

    const result = await helpers.compactAndResumeCurrentSession({
      preferredAgentId: AGENT_ID,
      sessionId: source.id,
      policy: { strategy: 'trim-transcript' },
      startRuntime: false,
    });

    const successorId = result?.session?.id;
    assert.ok(successorId && successorId !== source.id, '接续必须产生新会话');

    const successor = await indexedSessionCold(successorId);
    assert.equal(successor.workshopProjectId, project.id, '接续必须继承来源归属');
    assert.equal(successor.openDirectory, origin, '改默认目录不迁移已有对话');
    assert.equal(successor.projectId, undefined, '工坊归属不写 PH projectId');

    // 来源记录本身不被接续改写
    const sourceAfter = await indexedSessionCold(source.id);
    assert.equal(sourceAfter.workshopProjectId, project.id);
    assert.equal(sourceAfter.openDirectory, origin);
  });

  test('直属来源：接续 successor 不带 workshopProjectId 键', async () => {
    const dir = makeExternalDir('claw-cw-p12d-resume-direct-');
    const source = await createSource({ directory: dir });

    const result = await helpers.compactAndResumeCurrentSession({
      preferredAgentId: AGENT_ID,
      sessionId: source.id,
      policy: { strategy: 'trim-transcript' },
      startRuntime: false,
    });

    const successor = await indexedSessionCold(result.session.id);
    assert.equal(hasOwn(successor, 'workshopProjectId'), false, '直属来源的接续仍是直属');
    assert.equal(successor.openDirectory, dir);
  });
});

// ── 3. 客户端覆盖不能改写来源目录 ──────────────────────────────────────

describe('派生创建拒绝与来源不一致的目录', () => {
  test('显式传入别的目录直接 400，不落记录', async () => {
    const origin = makeExternalDir('claw-cw-p12d-guard-origin-');
    const elsewhere = makeExternalDir('claw-cw-p12d-guard-elsewhere-');
    const source = await createSource({ directory: origin });

    const before = (await readSessionIndex(AGENT_ID)).sessions.length;
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        sourceSessionId: source.id,
        openDirectory: elsewhere,
      }),
      (error) => error.statusCode === 400
        && /A derived session must retain its source directory/.test(error.message),
    );
    closeAllSessionDbs();
    const after = await readSessionIndex(AGENT_ID);
    assert.equal(after.sessions.length, before, '被拒绝的派生不得留下记录');
    assert.equal(after.sessions.find((session) => session.id === source.id).openDirectory, origin);
  });

  test('显式传入与来源相同的目录照常派生', async () => {
    const origin = makeExternalDir('claw-cw-p12d-guard-same-');
    const source = await createSource({ directory: origin });

    const derived = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      sourceSessionId: source.id,
      openDirectory: origin,
    });
    const indexed = await indexedSessionCold(derived.id);
    assert.equal(indexed.openDirectory, origin);
  });

  // assembly-form 分支按装配环境取目录，不带 openDirectory 也能拿到值；它必须
  // 对声明 sessionDirectory 的工作空间失效，否则「目录随来源」会被表单 id 绕过。
  test('formId:assembly-form 派生不得改取 workspace 的装配环境目录', async () => {
    const origin = makeExternalDir('claw-cw-p12d-assembly-origin-');
    const assemblyDir = makeExternalDir('claw-cw-p12d-assembly-env-');
    const source = await createSource({ directory: origin });

    // workspace state 里放一份装配环境目录 B（工坊不声明装配表单，这纯粹是
    // 绕过尝试：请求只带 formId，不带 openDirectory）。
    await writeWorkspaceState(AGENT_ID, {
      forms: {
        'startup-form': { work_dir: origin },
        'assembly-form': { env_dir: assemblyDir },
      },
      openDirectory: '',
    });

    const before = (await readSessionIndex(AGENT_ID)).sessions.length;
    let derivedId = null;
    try {
      const derived = await helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        sourceSessionId: source.id,
        formId: 'assembly-form',
      });
      derivedId = derived.id;
    } catch (error) {
      // 拒绝也是合法结果：只要不把 B 写进去。
      assert.equal(error.statusCode, 400, `拒绝必须是 400，实际：${error.message}`);
    }

    closeAllSessionDbs();
    const index = await readSessionIndex(AGENT_ID);
    if (derivedId) {
      const derived = index.sessions.find((session) => session.id === derivedId);
      assert.ok(derived, '派生成功时必须落盘');
      assert.equal(derived.openDirectory, origin, '派生目录必须来自来源记录，不是装配环境目录');
      assert.equal(derived.openDirectory !== assemblyDir, true);
    } else {
      assert.equal(index.sessions.length, before, '被拒绝的派生不得留下记录');
    }
    // 任何情况下都不允许装配环境目录成为这段对话的目录。
    assert.equal(
      index.sessions.some((session) => session.openDirectory === assemblyDir),
      false,
      'workspace 的 assembly-form.env_dir 不得被写成工坊对话目录',
    );
  });
});
