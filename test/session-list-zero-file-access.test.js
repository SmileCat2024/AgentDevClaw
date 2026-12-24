/**
 * ADR-0062 决策 2 / 验收「零文件访问」：升级（一次性回填）之后，任一 agent 的
 * 列表请求（全量 / 分页 / 归档 tab / 精确查询）对会话文件与 handoff 目录的
 * 访问次数为零，且不写索引。
 *
 * 测法：给 `node:fs` 的 promises 面装计数探针，路径落在**该 agent 的会话目录**
 * 或 `context-handoffs/` 之下记为命中。两条存储分区（`workspaces/<id>/sessions`
 * 与 `prebuilt-sessions/<id>`）都由真实路径函数取目录，不靠正则猜——
 * 早期版本用 `[\\/](sessions|context-handoffs)[\\/]` 匹配，普通分区的
 * `prebuilt-sessions/<agent>/<file>.json` 段名是 `prebuilt-sessions`，一条都
 * 匹配不上，于是该分区的「零命中」是空断言（本文件底部有断言钉住这一点）。
 *
 * 三处测量失效都要挡住：
 *   1. 路径不在监视集合内 → 见上；
 *   2. 命名导入（`import { readFile } from 'node:fs/promises'`）在模块链接时
 *      就绑定了函数值，事后 patch 对象属性看不到它——装好探针后必须
 *      `module.syncBuiltinESMExports()` 刷新绑定；
 *   3. 探针本身没截到真实调用（测量空转）——一次性回填阶段必须先有命中作
 *      正向对照，且两个分区都要有。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR 先于任何引用 constants.js 的模块求值）。
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { promises as fs, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-zero-file-access-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const { createSessionHelpers } = await import('../server/routes/session-helpers.js');
const { createSessionReconcile } = await import('../server/routes/session-reconcile.js');
const {
  closeAllSessionDbs, readSessionIndex, getPrebuiltAgentSessionDir, getPrebuiltSessionFilePath,
} = await import('../server/shared/session-access.js');
const { META_VERSION } = await import('../server/routes/session-helpers-pure.js');
const { USER_DATA_ROOT } = await import('../server/shared/constants.js');

// 一个 sessionBundle agent（workspaces/<id>/sessions）+ 一个普通 agent
// （prebuilt-sessions/<id>）：两条存储分区都要覆盖。
const BUNDLED_AGENT = 'programming-helper';
const PLAIN_AGENT = 'qqbot';
const DIR = 'D:/code/zero-io';

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 监视集合：两个 agent 的会话目录 + handoff 根，全部由真实路径函数取。 */
const WATCHED_DIRS = [
  getPrebuiltAgentSessionDir(BUNDLED_AGENT),
  getPrebuiltAgentSessionDir(PLAIN_AGENT),
  join(USER_DATA_ROOT, 'context-handoffs'),
].map(normalizePath);

function isWatchedPath(target) {
  const normalized = normalizePath(target);
  if (!normalized) return false;
  return WATCHED_DIRS.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`));
}

/**
 * 落盘一个 agent 的会话：一个存量记录（无 metaVersion，等一次性回填）+ 一个
 * 已满足契约的记录 + 一份 handoff。
 */
function seedAgent(agentId) {
  const sessionsDir = getPrebuiltAgentSessionDir(agentId);
  mkdirSync(sessionsDir, { recursive: true });
  const messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
  for (const id of ['s-legacy', 's-ready']) {
    writeFileSync(join(sessionsDir, `${id}.json`), JSON.stringify({
      runtime: {
        context: { messages },
        usageStats: { totalUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      },
      savedAt: Date.parse('2026-03-01T00:00:00.000Z'),
    }), 'utf8');
  }
  writeFileSync(join(sessionsDir, 'index.json'), JSON.stringify({
    revision: 4,
    activeSessionId: 's-ready',
    sessions: [
      {
        id: 's-legacy', title: 'Legacy', sessionType: 'main', workspaceAgentId: 'main',
        archived: false, todo: false, openDirectory: DIR,
        createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z',
      },
      {
        id: 's-ready', title: 'Ready', sessionType: 'main', workspaceAgentId: 'main',
        archived: false, todo: false, openDirectory: DIR,
        createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z',
        metaVersion: META_VERSION, fileMtimeMs: 1, fileSize: 1, savedAt: null,
        messageCount: 2, preview: 'hello', hasSummary: true,
        tokenUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, lastRequestUsage: null },
        modelName: '', contextLength: null, compressRatio: 80,
      },
    ],
  }), 'utf8');

  const handoffsDir = join(DATA_ROOT, 'context-handoffs', agentId);
  mkdirSync(handoffsDir, { recursive: true });
  writeFileSync(join(handoffsDir, 'handoff-s-ready.json'), JSON.stringify({
    schemaVersion: 2,
    content: { seedMessages: [] },
    states: [],
    identity: { sourceSessionId: 's-ready' },
    bookkeeping: {
      createdAt: '2026-03-01T00:00:00.000Z',
      sessionTitle: '',
      stats: { synthetic: false },
    },
  }), 'utf8');
}

seedAgent(BUNDLED_AGENT);
seedAgent(PLAIN_AGENT);

const helpers = (() => {
  const reconcile = createSessionReconcile({
    readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }),
  });
  return createSessionHelpers({
    readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }),
    writeWorkspaceState: async () => ({}),
    discoverAgents: async () => [{ id: BUNDLED_AGENT }, { id: PLAIN_AGENT }],
    enrichAgent: async (agent) => agent,
    startManagedAgent: async () => null,
    waitForManagedRuntimeReady: async () => null,
    ensureAgentListReady: (agentId) => reconcile.ensureAgentListReady(agentId),
  });
})();

// ── 探针 ────────────────────────────────────────────────────────────
const PROBED_METHODS = ['stat', 'lstat', 'readdir', 'readFile', 'open', 'access'];
const hits = [];
const originals = new Map();
for (const name of PROBED_METHODS) {
  const original = fs[name];
  originals.set(name, original);
  fs[name] = async (...args) => {
    const target = String(args[0] || '');
    if (isWatchedPath(target)) hits.push(`${name}:${target}`);
    return original.apply(fs, args);
  };
}
// 命名导入（session-file-reader 的 `import { readFile } from 'node:fs/promises'`
// 一类）在链接时已绑定旧值：不同步 ESM 导出，这些读取对探针完全不可见。
module.syncBuiltinESMExports();

function restoreProbes() {
  for (const [name, original] of originals) fs[name] = original;
}

after(() => {
  restoreProbes();
  module.syncBuiltinESMExports();
  closeAllSessionDbs();
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

const LIST_FORMS = [
  ['全量', { recordDiagnostics: false }],
  ['分页', { recordDiagnostics: false, wireTrim: true, sessionProjectDir: DIR, sessionOffset: 0, sessionLimit: 5 }],
  ['归档 tab', { recordDiagnostics: false, wireTrim: true, sessionProjectDir: DIR, sessionArchived: 'archived', sessionOffset: 0, sessionLimit: 5 }],
  ['精确查询', { recordDiagnostics: false, wireTrim: true, sessionId: 's-ready' }],
];

describe('ADR-0062 零文件访问：列表读路径只读索引', () => {
  it('监视集合本身覆盖两条存储分区（否则「零命中」是空断言）', () => {
    for (const agentId of [BUNDLED_AGENT, PLAIN_AGENT]) {
      const sessionPath = getPrebuiltSessionFilePath(agentId, 's-legacy');
      assert.equal(
        isWatchedPath(sessionPath), true,
        `${agentId} 的会话文件（${sessionPath}）必须在监视集合内，否则该分区的零命中不构成证据`,
      );
      assert.equal(isWatchedPath(getPrebuiltAgentSessionDir(agentId)), true, `${agentId} 会话目录必须在监视集合内`);
    }
    assert.equal(
      isWatchedPath(join(DATA_ROOT, 'context-handoffs', BUNDLED_AGENT, 'handoff-x.json')), true,
      'handoff 目录必须在监视集合内',
    );
    // 反向对照：探针只认会话存储区，索引库（index.db）不算「会话文件」。
    assert.equal(isWatchedPath(join(getPrebuiltAgentSessionDir(PLAIN_AGENT), 'index.db')), true,
      '索引库与会话文件同目录，命中即可（宁可多报不可漏报）');
    assert.equal(isWatchedPath(join(DATA_ROOT, 'presets.json')), false, '非会话路径不得计入');
  });

  it('探针能截到命名导入形态的读取（syncBuiltinESMExports 生效）', async () => {
    // session-file-reader 用 `import { readFile } from 'node:fs/promises'`：
    // 这条读取路径是该模块读取会话文件的唯一入口，探针必须看得到。
    const { readSessionSnapshotFile } = await import('../server/shared/session-file-reader.js');
    const probeFile = getPrebuiltSessionFilePath(BUNDLED_AGENT, 'probe-visibility');
    hits.length = 0;
    await readSessionSnapshotFile(probeFile).catch(() => null);
    assert.ok(
      hits.some((hit) => hit.startsWith('readFile:') && hit.includes('probe-visibility')),
      `命名导入的 readFile 未被探针截获，本次测量不可信：${JSON.stringify(hits)}`,
    );
    hits.length = 0;
  });

  it('一次性回填阶段探针在两条分区都有命中（正向对照）', async () => {
    for (const agentId of [BUNDLED_AGENT, PLAIN_AGENT]) {
      hits.length = 0;
      await helpers.listPrebuiltSessions(agentId, { recordDiagnostics: false });
      assert.ok(hits.length > 0, `${agentId} 的一次性回填必须读会话文件与 handoff——探针没命中说明测量失效`);
      // 两个分区各自都必须真的读到「会话文件」与「handoff」，不能只有其中一种。
      const sessionDir = normalizePath(getPrebuiltAgentSessionDir(agentId));
      assert.ok(
        hits.some((hit) => normalizePath(hit.slice(hit.indexOf(':') + 1)).startsWith(`${sessionDir}/`)),
        `${agentId} 相邻回填必须读到本 agent 的会话目录：${JSON.stringify(hits)}`,
      );
      const handoffDir = normalizePath(join(DATA_ROOT, 'context-handoffs', agentId));
      assert.ok(
        hits.some((hit) => normalizePath(hit.slice(hit.indexOf(':') + 1)).startsWith(`${handoffDir}/`)),
        `${agentId} 回填必须扫到本 agent 的 handoff 目录：${JSON.stringify(hits)}`,
      );
    }
    hits.length = 0;
  });

  it('回填之后：全量 / 分页 / 归档 / 精确查询对会话文件与 handoff 访问为零（两条分区）', async () => {
    for (const agentId of [BUNDLED_AGENT, PLAIN_AGENT]) {
      for (const [label, options] of LIST_FORMS) {
        hits.length = 0;
        const result = await helpers.listPrebuiltSessions(agentId, options);
        assert.ok(Array.isArray(result.sessions), `${agentId} ${label} 列表应有 sessions`);
        assert.deepEqual(
          hits, [],
          `读路径不得访问会话文件或 handoff（${agentId} / ${label}）：\n${hits.join('\n')}`,
        );
        // 同一轮里的「活探针」旁证：读完列表立刻自己碰一下被监视路径，探针
        // 必须记到。否则上面的「零命中」可能只是探针没装好/已被还原。
        hits.length = 0;
        await fs.stat(getPrebuiltSessionFilePath(agentId, 's-legacy')).catch(() => null);
        assert.equal(hits.length, 1, `${agentId} 探针必须仍然生效（否则零命中不可信）`);
      }
    }
    hits.length = 0;
  });

  it('读路径不写索引：重复读取 revision 不变', async () => {
    const before = {};
    for (const agentId of [BUNDLED_AGENT, PLAIN_AGENT]) {
      before[agentId] = (await readSessionIndex(agentId)).revision;
    }
    for (let round = 0; round < 2; round += 1) {
      for (const agentId of [BUNDLED_AGENT, PLAIN_AGENT]) {
        for (const [, options] of LIST_FORMS) {
          await helpers.listPrebuiltSessions(agentId, options);
        }
      }
    }
    for (const agentId of [BUNDLED_AGENT, PLAIN_AGENT]) {
      assert.equal((await readSessionIndex(agentId)).revision, before[agentId], `${agentId} 读路径不得推进 revision`);
    }
  });

  it('回填结果可读：缺失字段由索引补齐，不只靠占位', async () => {
    for (const agentId of [BUNDLED_AGENT, PLAIN_AGENT]) {
      const result = await helpers.listPrebuiltSessions(agentId, { recordDiagnostics: false });
      const legacy = result.sessions.find((session) => session.id === 's-legacy');
      assert.ok(legacy, `${agentId} 存量记录仍在列表里`);
      assert.equal(legacy.messageCount, 2, `${agentId} 回填把 messageCount 写进索引`);
      assert.equal(legacy.preview, 'hello');
    }
  });
});
