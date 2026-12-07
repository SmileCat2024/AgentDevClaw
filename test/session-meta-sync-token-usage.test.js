/**
 * session_meta_sync 写回规则与索引用量格式（工单 usage-green 返修）
 *
 * 用户决定：不做存量迁移。规则只有两条——
 * 1. 对话写回索引时遵循新格式（带真实用量的四键规范形状）；
 * 2. 新对话从创建起就是新格式。
 * 被清零的旧记录不做批量修复，等该对话下次写回自然恢复。
 *
 * 行为契约：
 * - session_meta_sync 的实时上报（sessionStore.save 包装器：step 保存、用户输入
 *   预保存、轮末保存）请求体不带 tokenUsage，路由只合并活动元数据
 *   （messageCount / preview / savedAt），不得触碰索引里已有的用量（与该路由
 *   对 modelName / contextLength / compressRatio 的条件合并同语义）。
 * - 带用量的上报（轮末 callFinished 的 metaPayload）写入前统一规范化成四键
 *   新格式：缺 lastRequestUsage 键补 null，数值保留——凡写回必为新格式。
 * - 读模型与迁移机制保持 HEAD 原样：三键零对象的历史记录就绪判定不变，列表
 *   读取不触发迁移、不降级，数值原样透出（等待下次写回自然恢复）。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR），无真实模型请求、无 runtime 子进程。
 * harness 参照 ph-project-session-lifecycle.test.js。
 */

import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { promises as fs } from 'fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
process.chdir(ROOT);

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-meta-sync-usage-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const AGENT = 'programming-helper';

// 先设 env 再 import：模块链在 import 时解析数据根
const { readWorkspaceState, writeWorkspaceState } = await import('../server/routes/workspace.js');
const { createSessionHelpers } = await import('../server/routes/session-helpers.js');
const { setupSessionRoutes } = await import('../server/routes/session.js');
const { readSessionIndex, updateSessionIndex, closeAllSessionDbs } = await import('../server/shared/session-access.js');

after(() => {
  closeAllSessionDbs(); // Windows 下打开的 db 句柄会让 rmSync 报 EBUSY
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

// ── harness（与 test/ph-project-session-lifecycle.test.js 同构）──────────
function makeHelpers() {
  return createSessionHelpers({
    readWorkspaceState,
    writeWorkspaceState,
    discoverAgents: async () => [{ id: AGENT }, { id: 'coder' }],
    enrichAgent: async (agent) => agent,
    startManagedAgent: async () => ({ ok: true }),
    waitForManagedRuntimeReady: async () => true,
  });
}

function captureMetaSyncHandler(helpers) {
  let handler = null;
  const app = {
    get: () => {}, put: () => {}, delete: () => {},
    post: (p, ...rest) => { if (p === '/protoclaw/session_meta_sync') handler = rest[rest.length - 1]; },
  };
  const noop = async () => {};
  setupSessionRoutes(app, { json: () => (_req, _res, next) => next?.() }, {
    ...helpers,
    requireAgentLight: async (agentId) => ({ id: agentId, permissions: undefined }),
    discoverAgents: async () => [{ id: AGENT }, { id: 'coder' }],
    startManagedAgent: async () => ({ ok: true }),
    stopManagedAgent: noop,
    waitForManagedRuntimeReady: async () => true,
    clearUISurfaces: noop,
    threadRotation: {},
    threadLifecycle: { findThreadBySession: async () => null },
    threadSuccession: {},
    threadDelete: {},
  });
  assert.equal(typeof handler, 'function', '未捕获到 session_meta_sync 处理器');
  return handler;
}

async function call(handler, req) {
  const res = {
    statusCode: 200, jsonPayload: null, error: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.jsonPayload = payload; },
  };
  await handler(req, res, (error) => { res.error = error; });
  return res;
}

// 会话快照与真实会话文件同构：runtime.context.messages + runtime.usageStats
function writeSessionSnapshot(sessionId, messageCount, usageStats) {
  const messages = Array.from({ length: messageCount }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}`, turn: Math.floor(i / 2),
  }));
  const filePath = join(DATA_ROOT, 'workspaces', AGENT, 'sessions', `${sessionId}.json`);
  writeFileSync(filePath, JSON.stringify({
    sessionId,
    savedAt: Date.now(),
    runtime: {
      callIndex: Math.max(-1, Math.ceil(messageCount / 2) - 1),
      callState: 'idle',
      context: { messages, enrichedMessages: [] },
      featureStates: [],
      usageStats,
    },
    rollbackHistory: [],
  }), 'utf8');
  return filePath;
}

const FILE_USAGE = {
  totalUsage: { inputTokens: 5000, outputTokens: 500, totalTokens: 5500 },
  calls: [],
  totalRequests: 6,
  totalCacheHitRequests: 0,
  lastRequestUsage: { inputTokens: 4200, outputTokens: 300, totalTokens: 4500 },
};
// 与 extractTokenUsage(parsed) 的输出逐字段一致（四键规范形状）
const EXPECTED_USAGE = {
  inputTokens: 5000, outputTokens: 500, totalTokens: 5500,
  lastRequestUsage: { inputTokens: 4200, outputTokens: 300, totalTokens: 4500 },
};

async function readRecord(sessionId) {
  return (await readSessionIndex(AGENT)).sessions.find((s) => s.id === sessionId);
}

/** 直接构造存量损伤形态（= 真实索引里被 bea9c91e 清零的记录现状） */
async function damageRecordToThreeKeyShape(sessionId, filePath) {
  const stat = statSync(filePath);
  await updateSessionIndex(AGENT, (index) => ({
    ...index,
    sessions: index.sessions.map((s) => (s.id !== sessionId ? s : {
      ...s,
      fileMtimeMs: stat.mtimeMs,
      fileSize: stat.size,
      messageCount: 6,
      preview: '轮末预览',
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      savedAt: Date.now(),
      metaVersion: 2,
      updatedAt: new Date().toISOString(),
    })),
  }));
}

test('实时同步请求体不带用量，索引里已有的非零用量保持不变', async () => {
  const helpers = makeHelpers();
  const metaSync = captureMetaSyncHandler(helpers);
  const session = await helpers.createPrebuiltSession(AGENT, { returnSummary: false, openDirectory: DATA_ROOT });
  writeSessionSnapshot(session.id, 6, FILE_USAGE);

  // ① 轮末全量上报（run-prebuilt-agent.js callFinished 的 metaPayload 形态，带 usage / 模型字段）。
  //    索引里的用量在真实链路上正是由这次上报写入的。
  const full = await call(metaSync, { body: {
    agentId: AGENT, sessionId: session.id, messageCount: 6, preview: '轮末预览',
    tokenUsage: EXPECTED_USAGE, modelName: 'GLM-5.4', contextLength: 1000000, compressRatio: 80,
    savedAt: Date.now(),
  } });
  assert.equal(full.jsonPayload?.ok, true);
  assert.deepEqual((await readRecord(session.id)).tokenUsage, EXPECTED_USAGE, '全量上报后用量在');

  // ② 其后的任意一次快照保存触发的实时同步。请求体与 sessionStore.save 包装器
  //    逐字段一致：只有 agentId / sessionId / messageCount / preview / savedAt。
  //    现实中对应：step 保存、用户输入预保存、feature-comms 去抖保存、
  //    remove() 的收尾保存——都发生在全量上报之后或两次轮末之间。
  writeSessionSnapshot(session.id, 8, { ...FILE_USAGE, totalRequests: 8 });
  const live = await call(metaSync, { body: {
    agentId: AGENT, sessionId: session.id, messageCount: 8, preview: 'next', savedAt: Date.now(),
  } });
  assert.equal(live.jsonPayload?.ok, true);

  const record = await readRecord(session.id);
  assert.equal(record.messageCount, 8, '实时同步更新了消息数');
  assert.equal(record.preview, 'next', '实时同步更新了预览');
  assert.deepEqual(record.tokenUsage, EXPECTED_USAGE, '局部上报不得清空 tokenUsage');
  assert.equal(record.modelName, 'GLM-5.4', '模型字段保持不变（局部上报本就不触碰）');
});

test('轮末上报带规范用量，写入索引', async () => {
  const helpers = makeHelpers();
  const metaSync = captureMetaSyncHandler(helpers);
  const session = await helpers.createPrebuiltSession(AGENT, { returnSummary: false, openDirectory: DATA_ROOT });
  writeSessionSnapshot(session.id, 6, FILE_USAGE);

  const res = await call(metaSync, { body: {
    agentId: AGENT, sessionId: session.id, messageCount: 6, preview: '轮末预览',
    tokenUsage: EXPECTED_USAGE, savedAt: Date.now(),
  } });
  assert.equal(res.jsonPayload?.ok, true);
  assert.deepEqual((await readRecord(session.id)).tokenUsage, EXPECTED_USAGE);
});

test('上报体带三键用量，索引里写成四键（lastRequestUsage: null），数值保留', async () => {
  const helpers = makeHelpers();
  const metaSync = captureMetaSyncHandler(helpers);
  const session = await helpers.createPrebuiltSession(AGENT, { returnSummary: false, openDirectory: DATA_ROOT });
  writeSessionSnapshot(session.id, 6, FILE_USAGE);

  // 历史调用方可能仍上报旧的三键形状：写入前统一规范化，凡写回必为新格式
  const res = await call(metaSync, { body: {
    agentId: AGENT, sessionId: session.id, messageCount: 6, preview: '轮末预览',
    tokenUsage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
    savedAt: Date.now(),
  } });
  assert.equal(res.jsonPayload?.ok, true);
  assert.deepEqual(
    (await readRecord(session.id)).tokenUsage,
    { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, lastRequestUsage: null },
  );
});

test('新建会话的索引记录用量为四键规范形状', async () => {
  const helpers = makeHelpers();
  const session = await helpers.createPrebuiltSession(AGENT, { returnSummary: false, openDirectory: DATA_ROOT });
  const record = await readRecord(session.id);
  assert.deepEqual(
    record.tokenUsage,
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, lastRequestUsage: null },
    '新对话从创建起就是新格式（不再产生三键补零形状）',
  );
});

test('存量三键零用量记录：列表读取不写索引、不降级，数值原样', async () => {
  const helpers = makeHelpers();
  const session = await helpers.createPrebuiltSession(AGENT, { returnSummary: false, openDirectory: DATA_ROOT });
  const filePath = writeSessionSnapshot(session.id, 6, FILE_USAGE);
  await damageRecordToThreeKeyShape(session.id, filePath);

  // 读路径不写索引（ADR-0062 决策 2）：revision 原样
  const revisionBefore = (await readSessionIndex(AGENT)).revision;
  const listed = await helpers.listPrebuiltSessions(AGENT);
  const wire = listed.sessions.find((s) => s.id === session.id);
  assert.ok(wire, '列表应包含该会话');

  assert.equal(listed.revision, revisionBefore, '列表读取不得推进索引 revision（读路径只读）');

  // 纯索引读模型的透传特征：preview / tokenUsage 原样来自索引记录。
  // 若发生富读取降级，preview 会被文件内容（m5）覆盖、tokenUsage 会被
  // extractTokenUsage 重算——两者都保持索引原值 = 没有降级、没有读文件。
  assert.equal(wire.preview, '轮末预览');
  assert.equal(wire.messageCount, 6);
  assert.deepEqual(wire.tokenUsage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });

  // 稳定：第二次读取同样不写索引
  const again = await helpers.listPrebuiltSessions(AGENT);
  assert.equal(again.revision, revisionBefore);
  assert.equal(again.sessions.find((s) => s.id === session.id)?.preview, '轮末预览');
});

test('存量三键记录在文件未变时，列表读取不读会话文件（索引原值透出）', async () => {
  const helpers = makeHelpers();
  const session = await helpers.createPrebuiltSession(AGENT, { returnSummary: false, openDirectory: DATA_ROOT });
  const filePath = writeSessionSnapshot(session.id, 6, FILE_USAGE);
  await damageRecordToThreeKeyShape(session.id, filePath);

  // 列表是纯索引读取（ADR-0062 决策 2）：对列表读取拦截该会话文件的
  // readFile，命中即说明读路径重算了会话文件，测试失败。
  const sessionPathNorm = filePath.replace(/\\/g, '/').toLowerCase();
  const originalReadFile = fs.readFile;
  const interception = mock.method(fs, 'readFile', async function interceptedReadFile(target, ...args) {
    const normalized = String(target).replace(/\\/g, '/').toLowerCase();
    if (normalized === sessionPathNorm) {
      throw new Error(`list read must not touch the session file: ${target}`);
    }
    return originalReadFile.apply(this, args);
  });

  try {
    const listed = await helpers.listPrebuiltSessions(AGENT);
    const wire = listed.sessions.find((s) => s.id === session.id);
    assert.ok(wire, '列表应包含该会话');
    // 索引原值透出（若 readFile 被调用，mock 会抛错）
    assert.equal(wire.exists, true);
    assert.equal(wire.messageCount, 6);
    assert.equal(wire.preview, '轮末预览');
  } finally {
    interception.mock.restore();
  }
});
