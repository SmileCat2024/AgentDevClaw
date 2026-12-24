/**
 * 创意工坊 P1.2b：对话归属（ADR-0070 Q20）的服务端创建与持久化。
 *
 * 验收边界：
 * - `createPrebuiltSession` 接收可选 `workshopProjectId`；只允许 creative-workshop
 *   （其他工作空间传入 400），显式归属经 `getCreativeWorkshopProject` 校验。
 * - 未指定即直属：记录不带该字段，不给旧记录补空串。
 * - 归属与目录解耦（Q21）：同一目录可分别属于不同项目或直属；同一项目可在不同
 *   目录工作。`openDirectory` 的解析与 PH 语义不受影响。
 * - 派生会话继承来源归属；显式传入不同归属拒绝。
 * - 归属写进真实索引：关闭索引库后冷重读仍保留。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR），无模型请求、不起服务。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-cw-p12b-'));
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
const { readWorkspaceState, writeWorkspaceState } = await import('../server/routes/workspace.js');
const { readSessionIndex, closeAllSessionDbs } = await import('../server/shared/session-access.js');
const {
  createCreativeWorkshopProject,
  setCreativeWorkshopProjectDirectory,
  getCreativeWorkshopProject,
  getCreativeWorkshopProjectStorePath,
} = await import('../server/routes/creative-workshop-projects.js');

let helpers = null;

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
});

async function createProject(name) {
  return createCreativeWorkshopProject({ name });
}

/** 会话索引记录（创建响应是轻记录，归属以索引为准）。 */
async function readIndexedSession(sessionId) {
  const index = await readSessionIndex(AGENT_ID);
  return index.sessions.find((session) => session.id === sessionId) || null;
}

/** 冷重读：关闭索引库连接后重新读，确保归属来自落盘而非读缓存。 */
async function readIndexedSessionCold(sessionId) {
  closeAllSessionDbs();
  return readIndexedSession(sessionId);
}

// ── 1. 直属与显式归属 ──────────────────────────────────────────────────

describe('creative-workshop: 对话归属创建与持久化', () => {
  test('未指定归属即直属，记录不带 workshopProjectId', async () => {
    const dir = makeExternalDir('claw-cw-p12b-direct-');
    const session = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: dir,
    });

    assert.ok(session?.id, '创建应返回会话');
    const indexed = await readIndexedSession(session.id);
    assert.ok(indexed, '索引里必须有这条会话');
    assert.equal(indexed.workshopProjectId, undefined, '直属对话不落该字段');
    assert.equal(indexed.projectId, undefined, '工坊归属不写 PH projectId');
    assert.equal(indexed.openDirectory, dir);
  });

  test('显式归属写进索引，冷重读仍保留', async () => {
    const project = await createProject('航天海报');
    const dir = makeExternalDir('claw-cw-p12b-owned-');
    const session = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: dir,
      workshopProjectId: project.id,
    });

    const indexed = await readIndexedSession(session.id);
    assert.equal(indexed.workshopProjectId, project.id);
    assert.equal(indexed.openDirectory, dir);

    const cold = await readIndexedSessionCold(session.id);
    assert.ok(cold, '冷重读必须仍能读到该会话');
    assert.equal(cold.workshopProjectId, project.id, '归属必须已落盘');
    assert.equal(cold.openDirectory, dir);
  });

  test('无关索引写入（激活 / 再建会话）不会洗掉已有归属', async () => {
    const project = await createProject('写入往返');
    const dir = makeExternalDir('claw-cw-p12b-roundtrip-');
    const owned = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: dir,
      workshopProjectId: project.id,
    });

    await helpers.activatePrebuiltSession(AGENT_ID, owned.id);
    await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: makeExternalDir('claw-cw-p12b-other-'),
    });

    const cold = await readIndexedSessionCold(owned.id);
    assert.equal(cold.workshopProjectId, project.id, '索引读-改-写必须原样带回归属');
  });

  test('创建响应直接带归属（直属对话不带该 key）', async () => {
    const project = await createProject('响应形状');
    const owned = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: makeExternalDir('claw-cw-p12b-wire-'),
      workshopProjectId: project.id,
    });
    assert.equal(owned.workshopProjectId, project.id);

    const direct = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: makeExternalDir('claw-cw-p12b-wire2-'),
    });
    assert.equal(direct.workshopProjectId, undefined, '直属对话的响应也不带该 key');
  });
});

// ── 2. 归属与目录解耦（Q20 / Q21 的分工）───────────────────────────────

describe('creative-workshop: 归属与工作目录解耦', () => {
  test('同一目录可分属不同项目与直属，归属互不覆盖', async () => {
    const sharedDir = makeExternalDir('claw-cw-p12b-shared-');
    const projectA = await createProject('海报系列');
    const projectB = await createProject('片头系列');

    const direct = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: sharedDir,
    });
    const inA = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: sharedDir,
      workshopProjectId: projectA.id,
    });
    const inB = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: sharedDir,
      workshopProjectId: projectB.id,
    });

    assert.equal((await readIndexedSession(direct.id)).workshopProjectId, undefined);
    assert.equal((await readIndexedSession(inA.id)).workshopProjectId, projectA.id);
    assert.equal((await readIndexedSession(inB.id)).workshopProjectId, projectB.id);

    const index = await readSessionIndex(AGENT_ID);
    for (const sessionId of [direct.id, inA.id, inB.id]) {
      assert.equal(index.sessions.find((s) => s.id === sessionId).openDirectory, sharedDir,
        '同一目录共享磁盘位置，不合并归属');
    }
  });

  test('项目默认目录只影响新对话，另选不回写，撤销后恢复工坊默认', async () => {
    const root = makeExternalDir('cw-root-');
    const selected = makeExternalDir('cw-selected-');
    const other = makeExternalDir('cw-other-');
    await writeWorkspaceState(AGENT_ID, { forms: { 'startup-form': { work_dir: root } } });
    const { id } = await createProject('独立目录');
    const sibling = await createProject('沿用工坊');
    const create = (options = {}) => helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false, workshopProjectId: id, ...options,
    });
    await setCreativeWorkshopProjectDirectory(id, selected);
    assert.equal((await create({ openDirectory: other })).openDirectory, other);
    const original = await create();
    assert.equal(original.openDirectory, selected);
    assert.equal((await create({ workshopProjectId: sibling.id })).openDirectory, root);
    await setCreativeWorkshopProjectDirectory(id, null);
    assert.equal((await create()).openDirectory, root);
    assert.equal((await create({ sourceSessionId: original.id })).openDirectory, selected);
    assert.equal((await readIndexedSessionCold(original.id)).openDirectory, selected);
    await setCreativeWorkshopProjectDirectory(id, selected);
    rmSync(selected, { recursive: true });
    await assert.rejects(create(), { statusCode: 400 });
  });

  test('同一项目可在不同目录工作', async () => {
    const project = await createProject('跨目录制作');
    const dirOne = makeExternalDir('claw-cw-p12b-a-');
    const dirTwo = makeExternalDir('claw-cw-p12b-b-');

    const first = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: dirOne,
      workshopProjectId: project.id,
    });
    const second = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: dirTwo,
      workshopProjectId: project.id,
    });

    assert.equal((await readIndexedSession(first.id)).openDirectory, dirOne);
    assert.equal((await readIndexedSession(second.id)).openDirectory, dirTwo);
    assert.equal((await readIndexedSession(first.id)).workshopProjectId, project.id);
    assert.equal((await readIndexedSession(second.id)).workshopProjectId, project.id);
  });

  test('工作空间默认目录与归属同时生效：项目归属不改目录解析', async () => {
    const defaultDir = makeExternalDir('claw-cw-p12b-default-');
    await writeWorkspaceState(AGENT_ID, {
      forms: { 'startup-form': { work_dir: defaultDir } },
      openDirectory: '',
    });
    const project = await createProject('沿用默认目录');

    const session = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      workshopProjectId: project.id,
    });
    const indexed = await readIndexedSession(session.id);
    assert.equal(indexed.openDirectory, defaultDir, '目录仍取工作空间默认值');
    assert.equal(indexed.workshopProjectId, project.id);
  });
});

// ── 3. 拒绝：非法 / 未知 / 跨空间 / 非工坊工作空间 ─────────────────────

describe('creative-workshop: 归属校验的拒绝面', () => {
  test('非 creative-workshop 工作空间传 workshopProjectId 直接 400', async () => {
    await assert.rejects(
      helpers.createPrebuiltSession('programming-helper', {
        returnSummary: false,
        openDirectory: makeExternalDir('claw-cw-p12b-ph-'),
        workshopProjectId: 'cwp_0123456789ab',
      }),
      (error) => error.statusCode === 400
        && /workshopProjectId is only supported for creative-workshop/.test(error.message),
    );
  });

  test('非法 ID 格式 400', async () => {
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        openDirectory: makeExternalDir('claw-cw-p12b-bad-'),
        workshopProjectId: 'not-a-project-id',
      }),
      (error) => error.statusCode === 400 && /Invalid projectId/.test(error.message),
    );
  });

  test('未知 ID 404', async () => {
    await createProject('占位项目');
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        openDirectory: makeExternalDir('claw-cw-p12b-unknown-'),
        workshopProjectId: 'cwp_ffffffffffff',
      }),
      (error) => error.statusCode === 404 && /Unknown creative workshop project/.test(error.message),
    );
  });

  test('跨空间：PH 项目 ID 不能当工坊归属（也不认成 PH 项目）', async () => {
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        openDirectory: makeExternalDir('claw-cw-p12b-cross-'),
        workshopProjectId: 'prj_0123456789ab',
      }),
      (error) => error.statusCode === 400,
    );
    // 反向：工坊项目 ID 也不能走 PH projectId 通道。
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        openDirectory: makeExternalDir('claw-cw-p12b-cross2-'),
        projectId: 'cwp_0123456789ab',
      }),
      (error) => error.statusCode === 400
        && /projectId is only supported for programming-helper/.test(error.message),
    );
  });

  test('被拒绝时不留下会话记录', async () => {
    closeAllSessionDbs();
    const before = (await readSessionIndex(AGENT_ID)).sessions.length;
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        openDirectory: makeExternalDir('claw-cw-p12b-nores-'),
        workshopProjectId: 'cwp_aaaaaaaaaaaa',
      }),
      (error) => error.statusCode === 404,
    );
    closeAllSessionDbs();
    const after = await readSessionIndex(AGENT_ID);
    assert.equal(after.sessions.length, before, '拒绝路径不得写索引');
  });
});

// ── 4. 派生继承 ────────────────────────────────────────────────────────

describe('creative-workshop: 派生会话继承来源归属', () => {
  test('派生不带参数时继承来源项目归属与目录', async () => {
    const project = await createProject('派生来源');
    const dir = makeExternalDir('claw-cw-p12b-derive-');
    const source = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: dir,
      workshopProjectId: project.id,
    });

    const derived = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      sourceSessionId: source.id,
    });
    const indexed = await readIndexedSession(derived.id);
    assert.equal(indexed.workshopProjectId, project.id, '派生会话必须保留来源归属');
    assert.equal(indexed.openDirectory, dir, '派生会话必须保留来源目录');
  });

  test('派生显式传入与来源一致的归属被接受', async () => {
    const project = await createProject('显式一致');
    const source = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: makeExternalDir('claw-cw-p12b-same-'),
      workshopProjectId: project.id,
    });
    const other = await createProject('另一个项目');

    const derived = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      sourceSessionId: source.id,
      workshopProjectId: project.id,
    });
    assert.equal((await readIndexedSession(derived.id)).workshopProjectId, project.id);

    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        sourceSessionId: source.id,
        workshopProjectId: other.id,
      }),
      (error) => error.statusCode === 400
        && /A derived session must retain its source workshop project/.test(error.message),
    );
  });

  test('来源直属时，派生不能凭参数改成归项目', async () => {
    const direct = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: makeExternalDir('claw-cw-p12b-directsrc-'),
    });
    const project = await createProject('不能改归属');

    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, {
        returnSummary: false,
        sourceSessionId: direct.id,
        workshopProjectId: project.id,
      }),
      (error) => error.statusCode === 400
        && /A derived session must retain its source workshop project/.test(error.message),
    );

    const derived = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      sourceSessionId: direct.id,
    });
    const indexed = await readIndexedSession(derived.id);
    assert.equal(indexed.workshopProjectId, undefined, '直属来源的派生仍是直属');
  });
});

// ── 5. 归属表隔离 ──────────────────────────────────────────────────────

describe('creative-workshop: 归属数据与 PH 项目表分轨', () => {
  test('会话归属只存在工坊项目表，PH 项目表不出现工坊记录', async () => {
    const project = await createProject('分轨检查');
    const session = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: makeExternalDir('claw-cw-p12b-track-'),
      workshopProjectId: project.id,
    });

    const storePath = getCreativeWorkshopProjectStorePath();
    assert.ok(storePath.startsWith(DATA_ROOT), `工坊项目表必须落在隔离数据根内：${storePath}`);
    // 归属解析仍走工坊自己的记录，不依赖 PH 项目表。
    assert.equal((await getCreativeWorkshopProject(project.id)).id, project.id);

    // 建会话时没有碰 PH 项目表（整轮都没建过 PH 项目，表文件不应出现）。
    const phStorePath = join(DATA_ROOT, 'workspaces', 'programming-helper', 'projects.json');
    assert.equal(existsSync(phStorePath), false, '工坊归属不得写进 PH 项目表');
    // 工坊项目 ID 也不得漏进 PH 语义的 projectId。
    assert.equal((await readIndexedSessionCold(session.id)).projectId, undefined);
  });
});
