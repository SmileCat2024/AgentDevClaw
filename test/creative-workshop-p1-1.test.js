/**
 * 创意工坊 P1.1：工作空间与默认 Agent 的最小装配。
 *
 * 验收边界：
 * - 可发现：`prebuilt-agents/official/creative-workshop` 被 discoverAgents 扫到，
 *   声明 `kind: "workspace"`、`threadHost`、`sessionBundle`、`titlePolicy: "app"`、
 *   默认 Agent `main`。
 * - 目录（ADR-0070 Q21）：首次由用户选择创作目录，不自动创建目录。未选目录时
 *   建对话直接拒绝，不静默落到仓库根 / 用户数据区 / 桌面；选定后作为工作空间
 *   默认值复用；显式目录优先；恢复 / 接续沿用来源目录。
 * - 真装配：构造函数走 staticFeatureManifest，且用装配出来的真实工具在临时目录
 *   里执行写入、读取与 shell 命令，核验 cwd 与内容（不是「工具名存在」）。
 * - 标题接线：`setTurnEventBus` 把宿主总线转到实际装配的 AutoTitlePolicyFeature。
 * - 多对话：连续建两条会话各自独立。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR），无真实模型请求、不起服务。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-cw-p11-'));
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
const { readSessionIndex } = await import('../server/shared/session-access.js');
const {
  readSessionDirectoryPolicy, resolveDeclaredSessionDirectory,
} = await import('../server/shared/workspace-session-directory.js');
// 宿主脚本（run-prebuilt-agent / mirror-runtime / run-one-shot-agent）共用的
// 运行目录解析实现；mirror-runtime 导出同名函数。
const { resolveWorkspaceCwd: resolveRuntimeCwd } = await import('../scripts/mirror-runtime.js');
const { registerThreadHostAgents, isThreadHostSession } = await import('../server/thread-control/host-agents.js');
const { createTurnEventBus } = await import('../server/shared/turn-event-bus.js');
const { AutoTitlePolicyFeature } = await import('../local-features/dist/auto-title-policy/src/index.js');

const noopLogger = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {}, child() { return this; },
};

function readMetadata() {
  return JSON.parse(readFileSync(new URL(`../prebuilt-agents/official/${AGENT_ID}/metadata.json`, import.meta.url), 'utf8'));
}

let workspace = null;
let helpers = null;

before(async () => {
  const agents = await discoverAgents(AGENTS_ROOT);
  workspace = agents.find((agent) => agent.id === AGENT_ID) || null;
  helpers = createSessionHelpers({
    readWorkspaceState,
    writeWorkspaceState,
    discoverAgents: async () => agents,
    enrichAgent: async (agent) => agent,
    startManagedAgent: async () => ({ ok: true }),
    waitForManagedRuntimeReady: async () => true,
  });
});

/** 模拟用户在目录选择表单里选定创作目录（前端 saveForm 的持久化结果）。 */
async function selectWorkingDirectory(directory) {
  await writeWorkspaceState(AGENT_ID, {
    forms: { 'startup-form': { work_dir: directory } },
    openDirectory: '',
  });
}

async function clearWorkingDirectory() {
  await writeWorkspaceState(AGENT_ID, {
    forms: { 'startup-form': { work_dir: '' } },
    openDirectory: '',
  });
}

// ── 1. 声明与可发现 ──────────────────────────────────────────────────

describe('creative-workshop: 工作空间声明与可发现', () => {
  test('metadata 是工作空间形态，并声明线程宿主 / 会话打包 / 应用自持标题', () => {
    const metadata = readMetadata();
    assert.equal(metadata.id, AGENT_ID);
    assert.equal(metadata.kind, 'workspace');
    assert.equal(metadata.threadHost, true);
    assert.equal(metadata.sessionBundle, true);
    assert.equal(metadata.titlePolicy, 'app');
    assert.equal(metadata.enabled, true);
    assert.equal(metadata.defaultAgentId, 'main');
    assert.deepEqual(metadata.agents.map((agent) => agent.id), ['main']);
    // P1.1 不装配任何专业能力 Feature（P2 才接引擎）。
    assert.deepEqual(metadata.features, []);
    // Q21：不声明自动创建目录的默认值。
    assert.equal(metadata.defaultWorkDirectory, undefined);
  });

  test('discoverAgents 能扫到它，且不是隐藏条目', async () => {
    assert.ok(workspace, 'discoverAgents 必须扫到 creative-workshop');
    assert.equal(workspace.kind, 'workspace');
    assert.equal(workspace.threadHost, true);
    assert.equal(workspace.titlePolicy, 'app');
    assert.deepEqual(workspace.agents, [{
      id: 'main',
      displayName: { zh: '创意工坊助手', en: 'Creative Workshop Assistant' },
    }]);
    assert.equal(workspace.defaultAgentId, 'main');
    assert.equal(workspace.relativeDir, `prebuilt-agents/official/${AGENT_ID}`);
  });

  test('threadHost 声明派生线程宿主判定（公共代码不按 APP ID 硬编码）', () => {
    registerThreadHostAgents([workspace.id]);
    assert.equal(isThreadHostSession(AGENT_ID), true);
    assert.equal(isThreadHostSession('memo'), false, '注册是替换式集合，不残留其他 APP');
  });

  test('首页在会话列表与对话之间可切换，工坊列表直接承载新建入口而不展示表单', () => {
    const metadata = readMetadata();
    assert.equal(metadata.ui.entry, 'sessions');
    assert.deepEqual(metadata.ui.tabs.map((tab) => tab.id), ['sessions', 'chat']);
    const blocks = metadata.ui.home.blocks;
    assert.ok(blocks.some((block) => block.type === 'session-list' && block.visibility === 'tab:sessions'));

    assert.deepEqual(blocks.map(b => b.type), ['session-list']);
    assert.equal(blocks[0].sessionList.mode, 'creative-workshop');
    assert.equal(blocks[0].headerAction, undefined);
    // 不再显示表单，但保留原有默认目录的持久化位置。
    assert.deepEqual(metadata.sessionDirectory, {
      formId: 'startup-form',
      field: 'work_dir',
      required: true,
    });
  });

  test('不套用编程小助手的「项目绑定目录」语义', async () => {
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, { returnSummary: false, projectId: 'prj_0123456789ab' }),
      (error) => error.statusCode === 400 && /projectId is only supported for programming-helper/.test(error.message),
    );
  });
});

// ── 2. 目录：用户选择，不自动创建 ─────────────────────────────────────

describe('creative-workshop: 创作目录由用户选择', () => {
  test('目录声明读取纯函数：未声明 / 未选择 / 已选择', () => {
    assert.equal(readSessionDirectoryPolicy(null), null);
    assert.equal(readSessionDirectoryPolicy({ id: 'x' }), null);
    assert.equal(readSessionDirectoryPolicy({ sessionDirectory: {} }), null, '缺字段按未声明处理');
    assert.deepEqual(
      readSessionDirectoryPolicy({ sessionDirectory: { formId: 'f', field: 'd' } }),
      { formId: 'f', field: 'd', required: false },
    );
    assert.equal(resolveDeclaredSessionDirectory({}, null), '');
    assert.equal(resolveDeclaredSessionDirectory({ forms: { f: { d: '  ' } } }, { formId: 'f', field: 'd' }), '');
    assert.equal(
      resolveDeclaredSessionDirectory({ forms: { f: { d: ' C:/work ' } } }, { formId: 'f', field: 'd' }),
      'C:/work',
    );
  });

  test('未选目录时拒绝对话创建，不静默落到仓库 / 用户数据区 / 桌面', async () => {
    await clearWorkingDirectory();
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, { returnSummary: false }),
      (error) => {
        assert.equal(error.statusCode, 400);
        assert.match(error.message, /需要先选择工作目录/);
        return true;
      },
    );
    const index = await readSessionIndex(AGENT_ID);
    assert.equal(index.sessions.length, 0, '被拒绝时不得留下会话记录');
  });

  test('选定目录后建对话落在该目录，且不产生 projectId', async () => {
    const dir = makeExternalDir('claw-cw-work-');
    await selectWorkingDirectory(dir);

    const first = await helpers.createPrebuiltSession(AGENT_ID, { returnSummary: false });
    assert.equal(first.openDirectory, dir);
    assert.equal(first.workspaceAgentId, 'main');
    assert.equal(first.sessionType, 'main');
    assert.equal(first.projectId, undefined, '目录会话语义，不带 PH 项目归属');

    const second = await helpers.createPrebuiltSession(AGENT_ID, { returnSummary: false });
    assert.notEqual(second.id, first.id, '多对话：每次创建都是独立会话');
    assert.equal(second.openDirectory, dir, '工作空间默认目录对后续新对话持续有效');

    const index = await readSessionIndex(AGENT_ID);
    const ids = index.sessions.map((session) => session.id);
    assert.ok(ids.includes(first.id) && ids.includes(second.id));
    assert.equal(index.activeSessionId, second.id);
  });

  test('显式目录优先于工作空间选定的目录', async () => {
    const selected = makeExternalDir('claw-cw-default-');
    const explicit = makeExternalDir('claw-cw-explicit-');
    await selectWorkingDirectory(selected);
    const session = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      openDirectory: explicit,
    });
    assert.equal(session.openDirectory, explicit);
  });

  test('恢复 / 接续沿用来源会话目录，改默认值不迁移旧对话', async () => {
    const origin = makeExternalDir('claw-cw-origin-');
    await selectWorkingDirectory(origin);
    const source = await helpers.createPrebuiltSession(AGENT_ID, { returnSummary: false });

    // 用户后来把默认目录改到别处
    const elsewhere = makeExternalDir('claw-cw-elsewhere-');
    await selectWorkingDirectory(elsewhere);

    const derived = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      sourceSessionId: source.id,
    });
    assert.equal(derived.openDirectory, origin, '派生会话必须保留来源目录');
    assert.equal(derived.title, source.title, '派生会话继承来源标题');

    const activated = await helpers.activatePrebuiltSession(AGENT_ID, source.id);
    assert.equal(activated?.id, source.id);
    const index = await readSessionIndex(AGENT_ID);
    assert.equal(index.sessions.find((s) => s.id === source.id)?.openDirectory, origin);
  });

  test('目录失效显式失败，不静默换到别处', async () => {
    const gone = join(makeExternalDir('claw-cw-gone-'), 'removed-subdir');
    await selectWorkingDirectory(gone);
    await assert.rejects(
      helpers.createPrebuiltSession(AGENT_ID, { returnSummary: false }),
      (error) => error.statusCode === 400 && /工作目录不存在或不是文件夹/.test(error.message),
    );
  });

  test('宿主运行目录解析与创建结果同源（新对话 / 恢复 / 派生）', async () => {
    const dir = makeExternalDir('claw-cw-runtime-');
    await selectWorkingDirectory(dir);

    const fresh = await helpers.createPrebuiltSession(AGENT_ID, { returnSummary: false });
    assert.equal(resolveRuntimeCwd(AGENT_ID, process.cwd(), fresh.id), dir);

    const derived = await helpers.createPrebuiltSession(AGENT_ID, {
      returnSummary: false,
      sourceSessionId: fresh.id,
    });
    assert.equal(resolveRuntimeCwd(AGENT_ID, process.cwd(), derived.id), dir);
  });
});

// ── 3. 真装配 + 真实执行 ─────────────────────────────────────────────

describe('creative-workshop: 默认 Agent 装配与真实执行', () => {
  async function newAgent(sessionId) {
    const module = await import('../prebuilt-agents/official/creative-workshop/agent.js');
    const workspaceDir = makeExternalDir('claw-cw-agent-');
    const agent = new module.default({
      workspaceDir,
      llm: { modelName: 'cw-assembly-test' },
      runtime: { agentId: AGENT_ID, sessionId },
    });
    return { module, agent, workspaceDir };
  }

  test('构造走 staticFeatureManifest，清单即装配事实', async () => {
    const { module, agent } = await newAgent('s-cw-assembly');
    assert.deepEqual(
      [...agent.features.keys()],
      module.staticFeatureManifest.map((entry) => entry.name),
    );
  });

  test('空创作目录也能发现图片、视频技能和抽帧读图工具', async () => {
    const { agent } = await newAgent('s-cw-skills');
    const names = (await agent.collectFeatureSkills()).map(s => s.name);
    for (const name of ['workshop-photo', 'workshop-video']) assert.ok(names.includes(name), name);
    assert.ok(agent.getFeature('image-reader').getTools().some(tool => tool.name === 'read_image'));
  });

  test('顶栏三态与会话控制共用交互守卫，策略随会话恢复', async () => {
    const { agent } = await newAgent('s-cw-guard');
    const guard = agent.getFeature('context-guard');
    assert.ok(guard);
    assert.ok(!agent.getFeature('context-rotation-trigger'));
    assert.equal(guard.getStatus().allowRotation, true);
    assert.equal(guard.getStatus().mode, 'rotate');
    for (const mode of ['off', 'interrupt', 'rotate']) {
      const result = await guard.onHostRequest('set', { mode, strategy: 'trim', attachSummary: true });
      assert.equal(result.ok, true);
      assert.equal(result.status.mode, mode);
    }
    const { agent: restored } = await newAgent('s-cw-guard');
    const next = restored.getFeature('context-guard');
    await next.restoreState(guard.captureState());
    assert.equal(next.getStatus().strategy, 'trim');
    assert.equal(next.getStatus().attachSummary, true);
  });

  test('真实工具在临时目录里完成写入 → 读取 → shell 执行', async () => {
    const { agent, workspaceDir } = await newAgent('s-cw-smoke');
    const fileFeature = agent.features.get('opencode-basic');
    assert.ok(fileFeature, '必须装配 opencode-basic');
    const tools = new Map(fileFeature.getTools().map((tool) => [tool.name, tool]));
    const marker = `creative-workshop-smoke-${process.pid}`;
    const filePath = join(workspaceDir, 'probe.txt');

    // 1) 写：用装配出来的 write 工具真的落盘
    await tools.get('write').execute({ filePath, content: marker });

    // 2) 读：用装配出来的 read 工具读回同一份内容
    const readResult = await tools.get('read').execute({ filePath });
    const readText = typeof readResult === 'string' ? readResult : JSON.stringify(readResult);
    assert.ok(readText.includes(marker), `read 工具必须读回写入内容，实际：${readText.slice(0, 200)}`);

    // 3) shell：用装配出来的 bash 工具执行命令，核验 cwd 与文件内容
    const shell = agent.features.get('shell');
    assert.ok(shell, '必须装配 shell');
    try {
      // 不指定 bashPath：让 Shell 按宿主同一套探测（AGENTDEV_GIT_BASH_PATH /
      // 标准安装位置 / where bash）找真实 shell，测试不注入伪 shell。
      const shellTools = await shell.getAsyncTools({
        agentId: AGENT_ID,
        featureConfig: { powershellEnabled: false },
      });
      const bash = shellTools.find((tool) => tool.name === 'bash');
      assert.ok(bash, 'Shell 必须提供 bash 工具');
      const output = String(await bash.execute({ command: 'pwd && cat probe.txt' }));
      // git bash 的 pwd 是本机绝对路径的 POSIX 形态，目录名足够判定 cwd。
      assert.ok(output.includes(basename(workspaceDir)), `bash 必须在装配目录执行，实际输出：${output.slice(0, 400)}`);
      assert.ok(output.includes(marker), `bash 必须看到写入的文件，实际输出：${output.slice(0, 400)}`);
    } finally {
      shell.getBgRegistry()?.dispose();
      await shell.onDestroy();
    }

    // 文件真的在磁盘上，且内容一致
    assert.equal(readFileSync(realpathSync(filePath), 'utf8'), marker);
  });

  test('标题策略：总线转到实际装配的 Feature，且轮次事实能触发生成请求', async () => {
    const module = await import('../prebuilt-agents/official/creative-workshop/agent.js');
    const requests = [];
    const feature = new AutoTitlePolicyFeature({
      agentId: AGENT_ID,
      serverOrigin: 'http://127.0.0.1:1',
      fetchImpl: async (url, options) => {
        requests.push({ url, body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({ ok: true, title: 't' }) };
      },
    });
    await feature.onInitiate({ logger: noopLogger });

    const bus = createTurnEventBus();
    module.default.prototype.setTurnEventBus.call({ features: new Map([[feature.name, feature]]) }, bus);
    bus.emit({ type: 'turn.completed', sessionId: 's-cw-title', agentId: AGENT_ID });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(requests.length, 1, '轮次事实必须到达标题生成');
    assert.equal(requests[0].body.agentId, AGENT_ID);
    assert.equal(requests[0].body.sessionId, 's-cw-title');
    assert.ok(String(requests[0].body.params.instructions || '').trim().length > 0);
  });
});
