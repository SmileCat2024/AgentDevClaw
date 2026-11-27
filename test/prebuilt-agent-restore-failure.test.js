/**
 * 预制 Agent 快照恢复失败不得覆盖原快照（ADR-0034 决策 5 回归）
 *
 * 背景（受控实验确认的事故链）：存量快照 loadSession 失败（非 ENOENT）时，
 * runtime 只标记"恢复失败"，流程继续走到 READY 门禁抛错；抛错后的收尾
 * （add-session 的 remove / main catch 的 disposeAllSessions）经
 * removeInternal 的无条件 saveSession 把残缺的恢复现场写回原文件——
 * 错误文案宣称"原快照未改动"，原快照却已被覆盖。
 *
 * 修复形态：SessionLifecycle.restoreFailed 生命周期终态统一拦截一切写盘
 * 出口（continuity 导入的显式保存 / step 自动保存 / comms 去抖保存 /
 * remove 与 main catch 的最终保存），并拒绝 READY。
 *
 * 两层证据：
 * 1. vm 抽取真实 SessionLifecycle 类，直驱 removeInternal /
 *    scheduleCommsSave 的闸门行为（restoreFailed 时零写盘调用）。
 * 2. fork 真实 run-prebuilt-agent.js + 真实 ViewerWorker + 夹具 agent
 *    （restoreState 投毒 / continuity 自声明），对快照文件做逐字节断言：
 *    恢复前失败与部分恢复失败都原样保留；失败子会话在共享进程中被移除
 *    且不影响兄弟会话；成功恢复与 ENOENT 新会话仍正常保存。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR 先于 fork 设置）；PROTOCLAW_SERVER_ORIGIN
 * 指向关闭端口，夹具流量不落任何真实 server。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { PROBE_FEATURE_NAME, PROBE_PROTOCOL } from './fixtures/restore-failure-probe/agent.js';

// ── vm 层：真实 SessionLifecycle 的写盘闸门 ──────────────────────

function loadSessionLifecycleClass() {
  const source = fs.readFileSync(new URL('../scripts/run-prebuilt-agent.js', import.meta.url), 'utf8');
  const start = source.indexOf('class SessionLifecycle');
  const end = source.indexOf('// 会话关闭单飞', start);
  const Host = vm.runInNewContext(`${source.slice(start, end)}; SessionLifecycle`, {
    console: { error() {}, warn() {}, log() {} },
    clearTimeout,
    setTimeout,
    sessionStore: {},
  });
  return { Host, source };
}

function makeLifecycleStub({ Host, restoreFailed = null } = {}) {
  const session = Object.create(Host.prototype);
  const agent = {
    saveCalls: 0,
    async quiesce() {},
    async saveSession() { agent.saveCalls += 1; },
    async dispose() {},
  };
  Object.assign(session, {
    sessionId: 'corrupt-session',
    restoreFailed,
    disposed: false,
    inputLoopRunning: false,
    _commsSaveTimer: null,
    _commsSaveChain: Promise.resolve(),
    _hostRequests: new Set(),
    callArbiter: null,
    agent,
  });
  return { session, agent };
}

describe('SessionLifecycle restoreFailed 写盘闸门（vm 直驱真实类）', () => {
  const { Host, source } = loadSessionLifecycleClass();

  it('removeInternal 在 restoreFailed 时跳过最终保存并照常释放资源', async () => {
    const { session, agent } = makeLifecycleStub({ Host, restoreFailed: new Error('poisoned snapshot') });
    const persisted = await session.remove();
    assert.equal(persisted, true, '跳过保存不是保存失败：原快照完好，persisted 保持 true');
    assert.equal(agent.saveCalls, 0, 'restoreFailed 不得执行最终保存（事故链的覆盖点）');
    assert.equal(session.disposed, true, '资源释放照常进行');
  });

  it('removeInternal 在正常会话仍执行最终保存（对照）', async () => {
    const { session, agent } = makeLifecycleStub({ Host });
    const persisted = await session.remove();
    assert.equal(persisted, true);
    assert.equal(agent.saveCalls, 1, '正常会话的收尾保存不受闸门影响');
  });

  it('scheduleCommsSave 在 restoreFailed 时不调度去抖保存', () => {
    const { session } = makeLifecycleStub({ Host, restoreFailed: new Error('poisoned snapshot') });
    session.scheduleCommsSave();
    assert.equal(session._commsSaveTimer, null, 'restoreFailed 会话不得调度任何写盘定时器');
  });

  it('scheduleCommsSave 在正常会话仍调度（对照）', () => {
    const { session } = makeLifecycleStub({ Host });
    session.agent = { async saveSession() {} };
    session.scheduleCommsSave();
    assert.notEqual(session._commsSaveTimer, null);
    clearTimeout(session._commsSaveTimer);
    session._commsSaveTimer = null;
  });

  it('start 恢复块的两处写盘出口都有 restoreFailed 闸门（源码结构锁定）', () => {
    // enableStepAutoSave 无法在 vm 里直驱（start 依赖完整宿主环境），
    // 按仓库既有源码级断言手法锁定闸门存在。
    const autoSavePos = source.indexOf('this.agent.enableStepAutoSave(this.sessionId, sessionStore)');
    assert.notEqual(autoSavePos, -1, 'step 自动保存调用点应存在');
    const condStart = source.lastIndexOf('if (', autoSavePos);
    const condText = source.slice(condStart, autoSavePos);
    assert.ok(condText.includes('!this.restoreFailed'), 'enableStepAutoSave 必须被 restoreFailed 闸门拦截');

    const gatePos = source.indexOf('const shouldImportContinuity');
    const gateEnd = source.indexOf('if (shouldImportContinuity)', gatePos);
    const gateText = source.slice(gatePos, gateEnd);
    assert.ok(gateText.includes('!this.restoreFailed'), 'continuity 导入（及其显式保存）必须被 restoreFailed 闸门拦截');
  });
});

// ── e2e 层：真实 runtime 进程 + 逐字节文件断言 ────────────────────

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-restore-failure-'));
const AGENT_ID = 'restore-failure-probe-fixture';
const SESSIONS_DIR = join(DATA_ROOT, 'prebuilt-sessions', AGENT_ID);
const FIXTURE_DIR = 'test/fixtures/restore-failure-probe';
const LEGACY_USER_TEXT = '历史消息原文-restore-failure-regression';
const LEGACY_ASSISTANT_TEXT = '历史回复原文-restore-failure-regression';

// 快照恢复顺序里 featureStates 在 context 之后（部分恢复失败 = context 已
// 恢复、probe feature restoreState 投毒抛错）。
function buildSnapshotJson(sessionId, probeSnapshot) {
  return JSON.stringify({
    version: 2.1,
    sessionId,
    savedAt: 1700000000000,
    agentType: 'RestoreFailureProbeAgent',
    runtime: {
      initialized: true,
      callIndex: 0,
      callState: 'idle',
      context: {
        version: 2,
        messages: [
          { role: 'user', content: LEGACY_USER_TEXT, turn: 0 },
          { role: 'assistant', content: LEGACY_ASSISTANT_TEXT, turn: 0 },
        ],
        sequence: 2,
      },
      featureStates: [{ featureName: PROBE_FEATURE_NAME, snapshot: probeSnapshot }],
      usageStats: null,
    },
    rollbackHistory: [],
  });
}

const PROBE_DESCRIPTOR = { __agentdev_continuity__: { protocol: PROBE_PROTOCOL, importMode: 'replace' } };

function snapshotPath(sessionId) {
  return join(SESSIONS_DIR, `${sessionId}.json`);
}

function handoffPathFor(name) {
  return join(DATA_ROOT, `${name}.handoff.json`);
}

function writeContinuityHandoff(name, marker) {
  const path = handoffPathFor(name);
  writeFileSync(path, JSON.stringify({
    sourceSessionId: 'shared-good',
    featureContinuity: {
      states: [{ featureName: PROBE_FEATURE_NAME, protocol: PROBE_PROTOCOL, state: { marker } }],
    },
  }), 'utf8');
  return path;
}

function waitMessage(child, predicate, label = 'runtime message') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clean();
      reject(new Error(`${label} evidence missing`));
    }, 20000);
    const message = (value) => { if (predicate(value)) { clean(); resolve(value); } };
    const exit = (code) => { clean(); reject(new Error(`Runtime exited: ${code}`)); };
    const clean = () => { clearTimeout(timer); child.off('message', message); child.off('exit', exit); };
    child.on('message', message);
    child.on('exit', exit);
  });
}

async function waitRuntimeExit(child, label = 'runtime') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clean();
      reject(new Error(`${label} exit evidence missing`));
    }, 20000);
    const clean = () => clearTimeout(timer);
    once(child, 'exit').then(([code]) => { clean(); resolve(code); }, reject);
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

describe('预制 Agent 快照恢复失败不覆盖原快照（真实 runtime）', () => {
  let viewer = null;
  let viewerPort = null;
  let sharedPipeName = null;

  function runtimeEnv() {
    return {
      ...process.env,
      AGENTDEV_DATA_DIR: DATA_ROOT,
      AGENTDEV_PORT: String(viewerPort),
      AGENTDEV_VIEWER_PORT: String(viewerPort),
      AGENTDEV_OPEN_BROWSER: 'false',
      AGENTDEV_UDS_PATH: sharedPipeName,
      // 夹具元数据同步流量指向关闭端口：只走 warn 兜底，不落任何真实 server。
      PROTOCLAW_SERVER_ORIGIN: 'http://127.0.0.1:1',
    };
  }

  before(async () => {
    mkdirSync(SESSIONS_DIR, { recursive: true });
    // 会话索引：全部测试会话一次性登记（首个 runtime 访问时迁移为 index.db）。
    // 快照文件按用例各自落盘；不存在即 ENOENT 新会话路径。
    writeFileSync(join(SESSIONS_DIR, 'index.json'), JSON.stringify({ sessions: [
      { id: 'corrupt-empty', workspaceAgentId: 'main' },
      { id: 'poison-partial', workspaceAgentId: 'main' },
      { id: 'restore-success', workspaceAgentId: 'main' },
      { id: 'shared-good', workspaceAgentId: 'main' },
      { id: 'shared-corrupt', workspaceAgentId: 'main' },
      { id: 'shared-good2', workspaceAgentId: 'main' },
      { id: 'shared-continuity', workspaceAgentId: 'main' },
    ] }), 'utf8');

    const reserve = net.createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    viewerPort = reserve.address().port;
    await new Promise((resolvePort) => reserve.close(resolvePort));
    sharedPipeName = process.platform === 'win32'
      ? `\\\\.\\pipe\\claw-restore-failure-${Date.now()}`
      : join(DATA_ROOT, 'viewer.sock');

    viewer = spawn(process.execPath, ['node_modules/@agentdevjs/viewer/dist/cli/viewer.js'], {
      env: runtimeEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let output = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { clean(); reject(new Error(`Viewer did not start: ${output}`)); }, 10000);
      const data = (chunk) => {
        output += String(chunk);
        if (/listening|running|启动|started/i.test(output)) { clean(); resolve(); }
      };
      const clean = () => { clearTimeout(timer); viewer.stdout.off('data', data); viewer.stderr.off('data', data); };
      viewer.stdout.on('data', data);
      viewer.stderr.on('data', data);
    });
  });

  after(async () => {
    await stop(viewer);
    rmSync(DATA_ROOT, { recursive: true, force: true });
  });

  function forkRuntime(sessionId) {
    return fork('scripts/run-prebuilt-agent.js', [FIXTURE_DIR, AGENT_ID, 'Probe', sessionId], {
      env: runtimeEnv(),
      silent: true,
    });
  }

  function captureRuntimeOutput(child) {
    let output = '';
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    child.stderr.on('data', (chunk) => { output += String(chunk); });
    return () => output;
  }

  async function waitForOutput(getOutput, needle, label) {
    for (let i = 0; i < 400 && !getOutput().includes(needle); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(getOutput().includes(needle), `${label}: ${getOutput().slice(-2000)}`);
  }

  it('恢复前失败（快照损坏 JSON）：拒绝启动、进程非零退出、原文件字节不变', async () => {
    const original = Buffer.from('{"version": 2.1, "sessionId": "corrupt-empty", BROKEN-JSON-MARKER', 'utf8');
    writeFileSync(snapshotPath('corrupt-empty'), original);

    const child = forkRuntime('corrupt-empty');
    const getOutput = captureRuntimeOutput(child);
    const code = await waitRuntimeExit(child, 'corrupt-empty runtime');

    assert.equal(code, 1, 'READY 被拒绝：main catch 以非零码退出');
    assert.ok(getOutput().includes('拒绝启动'), `错误文案应宣称拒绝启动: ${getOutput()}`);
    assert.ok(fs.existsSync(snapshotPath('corrupt-empty')), '原快照文件必须仍在磁盘上');
    assert.deepEqual(readFileSync(snapshotPath('corrupt-empty')), original, '原快照必须逐字节不变');
  });

  it('部分恢复失败（feature restoreState 投毒）：拒绝启动、原文件字节不变', async () => {
    const original = Buffer.from(buildSnapshotJson('poison-partial', { poison: true, ...PROBE_DESCRIPTOR }), 'utf8');
    writeFileSync(snapshotPath('poison-partial'), original);

    const child = forkRuntime('poison-partial');
    const getOutput = captureRuntimeOutput(child);
    const code = await waitRuntimeExit(child, 'poison-partial runtime');

    assert.equal(code, 1);
    assert.ok(getOutput().includes('probe-continuity restoreState poisoned'),
      `失败原因应透传到日志: ${getOutput()}`);
    assert.deepEqual(readFileSync(snapshotPath('poison-partial')), original,
      '部分恢复现场（消息已进内存）不得写回覆盖原快照');
  });

  it('成功恢复仍正常保存：READY 后收尾保存落盘且恢复内容保留', async () => {
    const original = Buffer.from(buildSnapshotJson('restore-success', { ...PROBE_DESCRIPTOR }), 'utf8');
    writeFileSync(snapshotPath('restore-success'), original);

    const child = forkRuntime('restore-success');
    const getOutput = captureRuntimeOutput(child);
    // 初始会话不走 add-session（无 session-ready IPC）；以 stdout READY 行
    // （announceOnStdout）为就绪锚，避免与 start() 竞态。
    await waitForOutput(getOutput, 'READY session=restore-success', '应进入 READY');

    const exited = waitMessage(child, (msg) => msg.type === 'session-exited' && msg.sessionId === 'restore-success',
      'restore-success session-exited');
    child.send({ type: 'remove-session', sessionId: 'restore-success' });
    const exitedMsg = await exited;
    assert.equal(exitedMsg.persisted, true, '正常会话收尾保存必须成功（ADR-0026 保存屏障语义不变）');

    const code = await waitRuntimeExit(child, 'restore-success runtime');
    assert.equal(code, 0, '最后一个会话退出后进程正常关闭');

    const after = JSON.parse(readFileSync(snapshotPath('restore-success'), 'utf8'));
    assert.notEqual(after.savedAt, 1700000000000, '收尾保存应更新快照（原字节被合法新快照替换）');
    assert.equal(after.runtime?.context?.messages?.[0]?.content, LEGACY_USER_TEXT,
      '落盘的是恢复后的完整现场，不是空新会话');
  });

  it('共享进程：失败子会话被移除且不影响兄弟会话；continuity 导入被闸门拦截', async () => {
    const child = forkRuntime('shared-good');
    const getOutput = captureRuntimeOutput(child);

    // 1) 初始会话 ENOENT → 新会话路径 → preInjectCallStart + saveSession 落盘。
    //    初始会话无 session-ready IPC，以 stdout READY 行为就绪锚。
    await waitForOutput(getOutput, 'READY session=shared-good', 'shared-good 应进入 READY');
    assert.ok(fs.existsSync(snapshotPath('shared-good')), 'ENOENT 新会话仍正常保存');

    // 2) 同进程加入损坏快照 + continuity handoff：恢复失败 → session-error，
    //    continuity 显式保存与最终保存都被闸门拦截，原文件字节不变。
    const corrupted = Buffer.from(buildSnapshotJson('shared-corrupt', { poison: true, ...PROBE_DESCRIPTOR }), 'utf8');
    writeFileSync(snapshotPath('shared-corrupt'), corrupted);
    const corruptHandoff = writeContinuityHandoff('shared-corrupt', 'must-not-import');
    child.send({ type: 'add-session', sessionId: 'shared-corrupt', handoffPath: corruptHandoff });
    const error = await waitMessage(child,
      (msg) => msg.type === 'session-error' && msg.sessionId === 'shared-corrupt',
      'shared-corrupt session-error');
    assert.match(error.error, /恢复失败/);
    assert.match(error.error, /probe-continuity restoreState poisoned/);
    assert.deepEqual(readFileSync(snapshotPath('shared-corrupt')), corrupted,
      '失败子会话的 continuity 显式保存与收尾保存都不得覆盖原快照');
    assert.equal(child.exitCode, null, '共享进程不得因单个子会话失败退出');

    // 3) 失败子会话已被移除：重试同名 add-session 走再次启动失败，而不是
    //    "session already exists"。
    child.send({ type: 'add-session', sessionId: 'shared-corrupt' });
    const retry = await waitMessage(child,
      (msg) => msg.type === 'session-error' && msg.sessionId === 'shared-corrupt',
      'shared-corrupt retry');
    assert.doesNotMatch(retry.error, /already exists/, '失败子会话必须已从进程移除');
    assert.deepEqual(readFileSync(snapshotPath('shared-corrupt')), corrupted);

    // 4) 兄弟会话不受影响：继续 add-session 成功。
    child.send({ type: 'add-session', sessionId: 'shared-good2' });
    await waitMessage(child, (msg) => msg.type === 'session-ready' && msg.sessionId === 'shared-good2',
      'shared-good2 session-ready');

    // 5) 对照组：同样的 handoff + ENOENT 新会话，continuity 导入 + 显式保存
    //    正常工作——证明第 2 步的"字节不变"是闸门拦截，不是夹具失效。
    const continuityHandoff = writeContinuityHandoff('shared-continuity', 'from-source');
    child.send({ type: 'add-session', sessionId: 'shared-continuity', handoffPath: continuityHandoff });
    await waitMessage(child, (msg) => msg.type === 'session-ready' && msg.sessionId === 'shared-continuity',
      'shared-continuity session-ready');
    const continuitySnapshot = JSON.parse(readFileSync(snapshotPath('shared-continuity'), 'utf8'));
    const probeState = continuitySnapshot.runtime?.featureStates
      ?.find((entry) => entry.featureName === PROBE_FEATURE_NAME)?.snapshot;
    assert.equal(probeState?.restored?.marker, 'from-source',
      'continuity 导入 + 显式保存链路在非失败路径正常（对照）');

    // 6) 收尾：兄弟会话逐个移除，最后一个退出后进程正常关闭。
    const exited = waitMessage(child, (msg) => msg.type === 'session-exited' && msg.sessionId === 'shared-continuity',
      'shared-continuity session-exited');
    child.send({ type: 'remove-session', sessionId: 'shared-continuity' });
    const exitedMsg = await exited;
    assert.equal(exitedMsg.persisted, true);
    for (const id of ['shared-good2', 'shared-good']) {
      child.send({ type: 'remove-session', sessionId: id });
    }
    const code = await waitRuntimeExit(child, 'shared process');
    assert.equal(code, 0);
  });
});
