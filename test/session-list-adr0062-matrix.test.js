/**
 * ADR-0062「验收（测试矩阵）」中其余门禁未覆盖的项，单独成文件：
 *
 *   - 占位行为里的「其余记录完整」与「wire 字段集不变」；
 *   - 一次性回填的**有界**语义（超时按占位返回、任务转后台）——门禁原先只断言
 *     常量范围，没验证等待真的会在上限处结束；这里用可控的 setTimeout 桩直接
 *     观察定时器参数、unref 与等待结束时长；
 *   - 回填任务抛错 / 读路径注入回填抛错时的降级行为（决策 2：不完整记录照常
 *     返回，整份列表不进入错误态）；
 *   - 触发时机：runtime 结束（正常 0 / 异常非 0）都经同一权威面驱动；
 *     启动后首次读取**不等待**后台对账；
 *   - 线程口径（ADR-0032）：SQL 分页切片与计数按 head 口径；并锁定无分页的
 *     全量分支返回全部索引记录（不做 head 过滤）的现状——全量消费方是否该
 *     按 head 过滤属 ADR-0062 遗留项，待与 workspace_sessions 消费方口径一并
 *     决定，本文件只固化现状。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR 先于任何引用 constants.js 的模块求值）。
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-adr0062-matrix-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const { createSessionHelpers } = await import('../server/routes/session-helpers.js');
const { createSessionReconcile, INITIAL_BACKFILL_TIMEOUT_MS } = await import('../server/routes/session-reconcile.js');
const {
  writeSessionIndex, readSessionIndex, closeAllSessionDbs, getPrebuiltSessionFilePath,
} = await import('../server/shared/session-access.js');
const { META_VERSION, isIndexRecordComplete } = await import('../server/routes/session-helpers-pure.js');

const AGENT = 'matrix-agent';
const FRESH_STATE = { forms: {}, openDirectory: '' };

function makeHelpers(overrides = {}) {
  return createSessionHelpers({
    readWorkspaceState: async () => FRESH_STATE,
    writeWorkspaceState: async () => ({}),
    discoverAgents: async () => [{ id: AGENT }],
    enrichAgent: async (agent) => agent,
    startManagedAgent: async () => null,
    waitForManagedRuntimeReady: async () => null,
    ...overrides,
  });
}

function transcript(agentId, sessionId, { messages = [], savedAt } = {}) {
  const filePath = getPrebuiltSessionFilePath(agentId, sessionId);
  mkdirSync(join(filePath, '..'), { recursive: true });
  const payload = { runtime: { context: { messages } } };
  if (savedAt) payload.savedAt = savedAt;
  writeFileSync(filePath, JSON.stringify(payload), 'utf8');
  return filePath;
}

function legacyRecord(id, extra = {}) {
  return {
    id,
    title: `Legacy ${id}`,
    sessionType: 'main',
    workspaceAgentId: 'main',
    archived: false,
    todo: false,
    openDirectory: 'D:/code/matrix',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

function completeRecord(id, extra = {}) {
  return {
    id,
    title: `Session ${id}`,
    sessionType: 'main',
    workspaceAgentId: 'main',
    archived: false,
    todo: false,
    openDirectory: 'D:/code/matrix',
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
    metaVersion: META_VERSION,
    fileMtimeMs: 1,
    fileSize: 1,
    savedAt: null,
    messageCount: 2,
    preview: 'complete preview',
    hasSummary: false,
    tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, lastRequestUsage: null },
    modelName: 'm',
    contextLength: 1000,
    compressRatio: 80,
    ...extra,
  };
}

after(() => {
  closeAllSessionDbs();
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

describe('ADR-0062 占位行为：不完整记录与完整记录并存', () => {
  it('不完整记录占位、其余记录完整、响应非错误、索引未被写', async () => {
    const agent = 'placeholder-matrix-agent';
    await writeSessionIndex(agent, {
      revision: 5,
      activeSessionId: 'broken',
      sessions: [legacyRecord('broken'), completeRecord('healthy')],
    });
    const helpers = makeHelpers();
    const result = await helpers.listPrebuiltSessions(agent, { recordDiagnostics: false });

    assert.equal(result.sessions.length, 2, '两条记录都在列表里（不隐藏不完整记录）');
    const broken = result.sessions.find((session) => session.id === 'broken');
    const healthy = result.sessions.find((session) => session.id === 'healthy');
    assert.ok(broken && healthy, '两条记录都可见');

    // 缺失字段以空值占位（决策 2）
    assert.equal(broken.messageCount, 0);
    assert.equal(broken.preview, '');
    assert.deepEqual(broken.tokenUsage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    assert.equal(broken.title, 'Legacy broken', '记录自带的字段照常返回');

    // 其余记录完整不受影响
    assert.equal(healthy.messageCount, 2);
    assert.equal(healthy.preview, 'complete preview');
    assert.deepEqual(healthy.tokenUsage, { inputTokens: 1, outputTokens: 1, totalTokens: 2, lastRequestUsage: null });

    // 响应不是错误态、索引没被写
    assert.ok(Array.isArray(result.sessions), '响应是正常列表');
    assert.equal(typeof result.revision, 'number');
    assert.equal((await readSessionIndex(agent)).revision, 5, '读路径不写索引');
  });

  it('wire 字段集与切换前一致（trimSessionRecordForWire 只裁 path / metadata）', async () => {
    const agent = 'wire-shape-agent';
    await writeSessionIndex(agent, {
      revision: 2,
      activeSessionId: 's1',
      sessions: [completeRecord('s1', { projectId: 'prj_aaaaaaaaaaaa' })],
    });
    const helpers = makeHelpers();
    // 项目会话按 projectId 归属（目录集合按 ticket 044 契约排除项目会话）。
    const result = await helpers.listPrebuiltSessions(agent, {
      recordDiagnostics: false,
      wireTrim: true,
      sessionProjectId: 'prj_aaaaaaaaaaaa',
      sessionOffset: 0,
      sessionLimit: 10,
    });
    const session = result.sessions[0];
    // 切换前 wire 条目的字段集（对照 HEAD 的 trimSessionRecordForWire + buildLight 组装）
    for (const key of [
      'id', 'title', 'titleState', 'featureName', 'agentName', 'taskTitle', 'taskType',
      'goal', 'constraints', 'expectedOutput', 'targetFiles', 'referenceMaterials',
      'sessionType', 'workspaceAgentId', 'projectId', 'status', 'archived', 'todo',
      'metadata', 'formId', 'openDirectory', 'createdAt', 'updatedAt', 'exists',
      'bytes', 'messageCount', 'preview', 'hasSummary', 'tokenUsage', 'contextLength',
      'compressRatio', 'modelName',
    ]) {
      assert.ok(key in session, `wire 条目必须保留字段 ${key}`);
    }
    assert.equal('path' in session, false, 'path（服务端绝对路径）不出现在 wire 上');
    assert.deepEqual(session.metadata, {}, 'metadata 只保留 resumeMode / studioFeatureIds');
  });
});

describe('ADR-0062 一次性回填：有界等待', () => {
  it('等待在上限处结束（定时器参数与 unref），任务继续在后台', async () => {
    // 用 workspace 型 agent：`readWorkspaceState` 会被对账的派生阶段调用，因而
    // 可以用一个永不 resolve 的 gate 把回填**稳定卡住**，让「上限到期」成为
    // 唯一能结束等待的原因（非 workspace agent 不读 workspace state，对账会
    // 直接跑完，race 由任务胜出，测不到有界语义）。
    const agent = 'programming-helper';
    const sessionId = 'bounded-session';
    transcript(agent, sessionId, { messages: [{ role: 'user', content: 'hi' }] });
    await writeSessionIndex(agent, {
      revision: 1, activeSessionId: sessionId, sessions: [legacyRecord(sessionId)],
    });

    const reconcile = createSessionReconcile({
      readWorkspaceState: () => new Promise(() => {}),
    });

    const realSetTimeout = globalThis.setTimeout;
    let observed = null;
    globalThis.setTimeout = (fn, ms, ...rest) => {
      observed = { ms, unrefCalled: false, fired: false };
      // 真实 10ms 触发：等价于「10s 上限到期」，让本用例在毫秒级跑完
      const timer = realSetTimeout(() => { observed.fired = true; fn(); }, 10, ...rest);
      const originalUnref = timer.unref.bind(timer);
      timer.unref = () => { observed.unrefCalled = true; return originalUnref(); };
      return timer;
    };
    const startedAt = Date.now();
    try {
      await reconcile.ensureAgentListReady(agent);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    const elapsed = Date.now() - startedAt;

    assert.ok(observed, '必须建立有界等待定时器');
    assert.equal(observed.ms, INITIAL_BACKFILL_TIMEOUT_MS, '定时器延时必须等于声明的上限');
    assert.equal(observed.unrefCalled, true, '等待定时器不得阻塞进程退出');
    assert.equal(observed.fired, true, '等待必须真的到期结束（而不是靠任务自己完成）');
    assert.ok(elapsed < INITIAL_BACKFILL_TIMEOUT_MS, `等待不应超过上限（实测 ${elapsed}ms）`);
    // 索引没被写：超时返回占位，修复留在后台
    assert.equal((await readSessionIndex(agent)).revision, 1);
  });

  it('回填任务失败不外溢：读路径照常返回，索引不被写（单条坏文件不拖垮整体）', async () => {
    const agent = 'programming-helper';
    const brokenId = 'backfill-corrupt';
    const healthyId = 'backfill-healthy';
    // 一条会话文件损坏（JSON 解析失败）+ 一条正常：回填按记录尽力而为
    const brokenPath = getPrebuiltSessionFilePath(agent, brokenId);
    mkdirSync(join(brokenPath, '..'), { recursive: true });
    writeFileSync(brokenPath, '{ this is not json', 'utf8');
    transcript(agent, healthyId, { messages: [{ role: 'user', content: 'ok' }] });
    await writeSessionIndex(agent, {
      revision: 7,
      activeSessionId: healthyId,
      sessions: [legacyRecord(brokenId), legacyRecord(healthyId)],
    });

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => FRESH_STATE });
    const helpers = makeHelpers({ ensureAgentListReady: (id) => reconcile.ensureAgentListReady(id) });
    const result = await helpers.listPrebuiltSessions(agent, { recordDiagnostics: false });

    assert.equal(result.sessions.length, 2, '回填失败不得让列表变成错误态或丢记录');
    const broken = result.sessions.find((session) => session.id === brokenId);
    const healthy = result.sessions.find((session) => session.id === healthyId);
    assert.equal(broken.messageCount, 0, '读不出内容的记录保持占位（不猜值）');
    assert.equal(healthy.messageCount, 1, '其余记录照常完成回填');
    const index = await readSessionIndex(agent);
    assert.equal(isIndexRecordComplete(index.sessions.find((r) => r.id === healthyId)), true);
    assert.equal(isIndexRecordComplete(index.sessions.find((r) => r.id === brokenId)), false);
    assert.ok(index.revision > 7, '有记录修复时 revision 推进');
  });

  it('reconcileAgentOnce 把任务失败收敛成 { failed: true }，不向调用方抛错', async () => {
    // 用「index.db 是目录」制造存储故障：打开索引库必然失败。
    const agent = 'reconcile-failure-agent';
    const storeDir = join(DATA_ROOT, 'prebuilt-sessions', agent);
    mkdirSync(join(storeDir, 'index.db'), { recursive: true });
    writeFileSync(getPrebuiltSessionFilePath(agent, 'x'), JSON.stringify({ runtime: { context: { messages: [] } } }), 'utf8');

    const reconcile = createSessionReconcile({ readWorkspaceState: async () => FRESH_STATE });
    const outcome = await reconcile.reconcileAgentOnce(agent);
    assert.equal(outcome.failed, true, '任务体失败以 { failed: true } 收敛，不向调用方抛错');
    assert.equal(outcome.repaired, 0);
    closeAllSessionDbs();
    rmSync(join(storeDir, 'index.db'), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
});

describe('ADR-0062 触发时机', () => {
  it('启动后首次读取记录已完整：后台对账，读不等待', async () => {
    const agent = 'background-agent';
    const sessionId = 'bg-1';
    const filePath = transcript(agent, sessionId, {
      messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'fresh' }],
    });
    const { statSync } = await import('node:fs');
    const stat = statSync(filePath);
    // 记录满足契约，但文件指纹过期（保存后通知丢失）→ 只需纠偏
    await writeSessionIndex(agent, {
      revision: 40,
      activeSessionId: sessionId,
      sessions: [completeRecord(sessionId, {
        fileMtimeMs: 1, fileSize: 1, messageCount: 1, preview: 'stale',
      })],
    });

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const reconcile = createSessionReconcile({
      readWorkspaceState: async () => { await gate; return FRESH_STATE; },
    });

    const startedAt = Date.now();
    await reconcile.ensureAgentListReady(agent);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1000, `首次读取不得等待后台对账（实测 ${elapsed}ms）`);
    const early = await readSessionIndex(agent);
    assert.equal(early.revision, 40, '后台对账未完成时读到的是旧值（决策 4 允许的滞后）');
    assert.equal(early.sessions[0].preview, 'stale');

    release();
    await reconcile.reconcileAgentOnce(agent);
    const settled = await readSessionIndex(agent);
    assert.equal(settled.sessions[0].preview, 'fresh', '后台对账提交后索引跟上');
    assert.ok(settled.revision > 40, '修复使 revision +1（前端经 sinceRevision 刷新）');
    void stat;
  });

  it('runtime 结束：正常退出与异常退出走同一个权威回调面', () => {
    const source = readFileSync(new URL('../server/routes/agent-startup.js', import.meta.url), 'utf8');
    // 权威面：child.on('exit') 内对每个共享 runtime 逐个回调。
    assert.match(source, /child\.on\('exit'/, 'runtime 退出处理点必须是 child exit');
    assert.match(source, /for \(const cb of exitCallbacks\)/, '退出回调必须逐个触发');
    // 正常与异常都走同一处：exit 回调不看 code 就通知（异常仅额外落诊断）
    const exitBlock = source.slice(source.indexOf("child.on('exit'"));
    const notifyAt = exitBlock.indexOf('for (const cb of exitCallbacks)');
    assert.ok(notifyAt > 0, '通知位置必须在 exit 处理器内');
    assert.ok(
      exitBlock.lastIndexOf("if (code !== 0 || signal", notifyAt) > 0
        || exitBlock.indexOf("if (code !== 0 || signal") < notifyAt,
      '异常诊断分支不得包住回调通知（否则异常退出会漏掉对账）',
    );

    // 装配点：server.js 把权威面接到对账模块
    const serverSource = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    assert.match(serverSource, /agentLifecycle\.onAgentExit\(/, 'server 必须挂 onAgentExit');
    assert.match(serverSource, /sessionReconcile\.onRuntimeExit\(/, 'onAgentExit 必须接到 onRuntimeExit');
  });

  it('runtime 结束时按 runtime 名下会话核对，不波及同 agent 的其他会话', async () => {
    const agent = 'exit-scope-agent';
    const exitedId = 'exit-1';
    const otherId = 'exit-2';
    transcript(agent, exitedId, { messages: [{ role: 'user', content: 'x' }] });
    transcript(agent, otherId, { messages: [{ role: 'user', content: 'y' }] });
    await writeSessionIndex(agent, {
      revision: 50,
      activeSessionId: exitedId,
      sessions: [legacyRecord(exitedId), legacyRecord(otherId)],
    });
    const reconcile = createSessionReconcile({ readWorkspaceState: async () => FRESH_STATE });
    reconcile.onRuntimeExit(agent, exitedId);
    await reconcile.reconcileAgentOnce(agent);
    const index = await readSessionIndex(agent);
    assert.equal(isIndexRecordComplete(index.sessions.find((r) => r.id === exitedId)), true);
    assert.equal(isIndexRecordComplete(index.sessions.find((r) => r.id === otherId)), false);
  });

  it('无新增常驻定时器：对账模块只有一处 setTimeout（有界等待）且无 setInterval', () => {
    const source = readFileSync(new URL('../server/routes/session-reconcile.js', import.meta.url), 'utf8');
    assert.equal(/setInterval\s*\(/.test(source), false, '不得引入常驻巡检');
    assert.equal((source.match(/setTimeout\s*\(/g) || []).length, 1, 'setTimeout 仅供有界等待');
    assert.match(source, /timer\.unref\?\.\(\)/, '等待定时器不得阻塞进程退出');
  });
});

describe('ADR-0032 线程口径：分页与计数同口径', () => {
  it('SQL 分页切片与计数都按 head 口径（历史代成员不进切片、不进计数）', async () => {
    const agent = 'thread-scope-agent';
    const record = (id, updatedAt) => ({
      id, title: id, sessionType: 'main', workspaceAgentId: 'main', openDirectory: 'D:/code/matrix',
      createdAt: updatedAt, updatedAt, archived: false, todo: false,
      metaVersion: META_VERSION, fileMtimeMs: 1, fileSize: 1, savedAt: null,
      messageCount: 1, preview: 'p', hasSummary: false,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      modelName: '', contextLength: null, compressRatio: 80,
    });
    await writeSessionIndex(agent, {
      revision: 3,
      activeSessionId: 'head',
      sessions: [
        record('head', '2026-01-02T00:00:00.000Z'),
        record('old-gen', '2026-01-03T00:00:00.000Z'),
        record('plain', '2026-01-01T00:00:00.000Z'),
      ],
    });
    // 线程成员事实：old-gen 是该线程的历史代（非 head），head 是 head
    const threadsDir = join(DATA_ROOT, 'threads');
    await fsp.mkdir(threadsDir, { recursive: true });
    await fsp.writeFile(join(threadsDir, 'index.json'), JSON.stringify({
      revision: 1,
      threads: [{
        threadId: 't1', agentId: agent, title: 'T',
        sessionIds: ['head', 'old-gen'], headSessionId: 'head', status: 'open',
      }],
    }), 'utf8');

    const helpers = makeHelpers({ discoverAgents: async () => [{ id: agent }] });
    const paged = await helpers.listPrebuiltSessions(agent, {
      recordDiagnostics: false, wireTrim: true, sessionOffset: 0, sessionLimit: 50,
    });
    const archivedTab = await helpers.listPrebuiltSessions(agent, {
      recordDiagnostics: false, wireTrim: true, sessionArchived: 'archived', sessionOffset: 0, sessionLimit: 50,
    });

    assert.deepEqual(paged.sessions.map((s) => s.id), ['head', 'plain'], '分页切片不得混入历史代成员');
    assert.equal(paged.sessionTotal, 2, '计数同口径：head + 无线程会话');
    assert.equal(paged.mainTotal, 2, '徽标计数不得计入历史代成员');
    assert.equal(paged.archivedTotal, 0);
    assert.deepEqual(archivedTab.sessions, [], '归档 tab 同样按 head 口径过滤');
  });

  it('现状：无分页参数的全量路径返回全部索引记录（不做 head 过滤）', async () => {
    // 锁定当前行为：全量分支（listPrebuiltSessionsFromIndex 的 !pageActive 路径）
    // 直接 buildLight(index.sessions)，不经 SQL 的 head 谓词；该返回值经
    // agent-discovery.enrichAgent → workspace_sessions 上到 /api/agents，
    // 非 PH 分支的 buildWireSessionsSnapshot 只做字段裁剪、不重切片。
    //
    // 分页路径按 ADR-0032 过滤 head，全量路径不过滤——与切换前的富读取全量
    // 分支一致。全量路径的消费方（调度、远程连接、变更接口回带列表、
    // workspace_sessions）是否需要 head 口径，属 ADR-0062 遗留项，待与这些
    // 消费方的口径一并决定；本用例只固化现状，不代表目标行为。
    const agent = 'thread-scope-unpaged';
    const record = (id, updatedAt) => ({
      id, title: id, sessionType: 'main', workspaceAgentId: 'main', openDirectory: 'D:/code/matrix',
      createdAt: updatedAt, updatedAt, archived: false, todo: false,
      metaVersion: META_VERSION, fileMtimeMs: 1, fileSize: 1, savedAt: null,
      messageCount: 1, preview: 'p', hasSummary: false,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      modelName: '', contextLength: null, compressRatio: 80,
    });
    await writeSessionIndex(agent, {
      revision: 3,
      activeSessionId: 'head',
      sessions: [
        record('head', '2026-01-02T00:00:00.000Z'),
        record('old-gen', '2026-01-03T00:00:00.000Z'),
      ],
    });
    const threadsDir = join(DATA_ROOT, 'threads');
    await fsp.mkdir(threadsDir, { recursive: true });
    await fsp.writeFile(join(threadsDir, 'index.json'), JSON.stringify({
      revision: 2,
      threads: [{
        threadId: 't2', agentId: agent, title: 'T2',
        sessionIds: ['head', 'old-gen'], headSessionId: 'head', status: 'open',
      }],
    }), 'utf8');

    const helpers = makeHelpers({ discoverAgents: async () => [{ id: agent }] });
    const unpaged = await helpers.listPrebuiltSessions(agent, { recordDiagnostics: false });
    assert.deepEqual(
      unpaged.sessions.map((s) => s.id).sort(), ['head', 'old-gen'],
      '现状：无分页参数时全量分支返回全部索引记录（含历史代成员）',
    );
  });
});
