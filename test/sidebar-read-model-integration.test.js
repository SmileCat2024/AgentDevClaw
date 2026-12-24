/**
 * 一次性回填与索引读模型的集成验证（ADR-0062 决策 2 / 3 / 4）。
 *
 * 场景：存量索引记录不满足记录契约（无 metaVersion、缺派生字段），会话文件与
 * handoff 目录都在。
 *
 * 契约：
 * - 升级后**首次**列表等待该 agent 的一次性回填完成，返回完整结果；
 * - 回填把派生字段写进索引（含唯一版本号 META_VERSION），revision 推进；
 * - **第二次**列表读索引即可——此时把会话文件与 handoff 删掉，结果不变，
 *   证明读路径对会话文件与 handoff 目录的访问为零；
 * - 不完整记录不被隐藏、不被删除（决策 2：占位返回，修复留给对账）。
 *
 * 跑在独立子进程里：数据根经 HOME/USERPROFILE 隔离，不与本进程的其他用例
 * 共享 SQLite 连接与模块缓存。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import { spawn } from 'child_process';

function runIsolatedReadModelSmoke(homeDir) {
  const script = `
    import path from 'path';
    import { promises as fs } from 'fs';
    import { pathToFileURL } from 'url';

    const helpersUrl = pathToFileURL(path.join(process.cwd(), 'server', 'routes', 'session-helpers.js')).href;
    const reconcileUrl = pathToFileURL(path.join(process.cwd(), 'server', 'routes', 'session-reconcile.js')).href;
    const pureUrl = pathToFileURL(path.join(process.cwd(), 'server', 'routes', 'session-helpers-pure.js')).href;
    const { createSessionHelpers } = await import(helpersUrl);
    const { createSessionReconcile } = await import(reconcileUrl);
    const { META_VERSION, isIndexRecordComplete } = await import(pureUrl);

    // 生产装配形状（server.js）：对账模块提供一次性回填，读路径 await 它。
    const reconcile = createSessionReconcile({ readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }) });
    const helpers = createSessionHelpers({
      readWorkspaceState: async () => ({ forms: {}, openDirectory: '' }),
      writeWorkspaceState: async () => ({}),
      discoverAgents: async () => [],
      enrichAgent: async (value) => value,
      startManagedAgent: async () => null,
      waitForManagedRuntimeReady: async () => null,
      ensureAgentListReady: (agentId) => reconcile.ensureAgentListReady(agentId),
    });

    const root = path.join(process.env.USERPROFILE, '.agentdev', 'AgentDevClaw');
    const sessionsDir = path.join(root, 'workspaces', 'programming-helper', 'sessions');
    const handoffsDir = path.join(root, 'context-handoffs', 'programming-helper');
    const sessionPath = path.join(sessionsDir, 'legacy-session.json');
    const handoffPath = path.join(handoffsDir, 'handoff-old.json');

    const first = await helpers.listPrebuiltSessions('programming-helper');

    // 回填已把派生字段写进索引：读存储层确认（与消费方同一读路径）。
    const accessUrl = pathToFileURL(path.join(process.cwd(), 'server', 'shared', 'session-access.js')).href;
    const { readSessionIndex } = await import(accessUrl);
    const persistedBefore = await readSessionIndex('programming-helper');

    // 读路径不能触碰会话文件与 handoff：删掉它们，第二次列表必须逐字不变。
    await fs.unlink(sessionPath);
    await fs.unlink(handoffPath);
    const second = await helpers.listPrebuiltSessions('programming-helper');
    const persistedAfter = await readSessionIndex('programming-helper');

    process.stdout.write(JSON.stringify({
      first: first.sessions[0],
      second: second.sessions[0],
      firstRevision: first.revision,
      secondRevision: second.revision,
      persistedBefore: persistedBefore.sessions[0],
      persistedAfter: persistedAfter.sessions[0],
      contractComplete: isIndexRecordComplete(persistedBefore.sessions[0]),
      expectedVersion: META_VERSION,
      firstCount: first.sessions.length,
      secondCount: second.sessions.length,
      indexPath: path.join(sessionsDir, 'index.db'),
    }));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        AGENTDEV_DATA_DIR: path.join(homeDir, '.agentdev', 'AgentDevClaw'),
        NODE_TEST_CONTEXT: 'sidebar-read-model-smoke',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr || stdout || `isolated smoke exited with ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`invalid isolated smoke output: ${stdout}\n${stderr}\n${error.message}`));
      }
    });
  });
}

describe('会话列表：一次性回填 + 索引读模型', () => {
  it('首次列表等待回填并返回完整结果；之后读索引、零文件访问', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-sidebar-read-model-'));
    try {
      const root = path.join(homeDir, '.agentdev', 'AgentDevClaw');
      const sessionsDir = path.join(root, 'workspaces', 'programming-helper', 'sessions');
      const handoffsDir = path.join(root, 'context-handoffs', 'programming-helper');
      await fs.mkdir(sessionsDir, { recursive: true });
      await fs.mkdir(handoffsDir, { recursive: true });
      const savedAt = Date.parse('2026-01-02T00:00:00.000Z');
      await fs.writeFile(path.join(sessionsDir, 'legacy-session.json'), JSON.stringify({
        savedAt,
        runtime: {
          context: {
            messages: [
              { role: 'user', content: 'legacy question' },
              { role: 'assistant', content: 'legacy answer' },
            ],
          },
          usageStats: {
            totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        },
      }), 'utf8');
      // 存量记录：无 metaVersion、无派生字段（不满足记录契约）。
      await fs.writeFile(path.join(sessionsDir, 'index.json'), JSON.stringify({
        revision: 1,
        activeSessionId: 'legacy-session',
        sessions: [{
          id: 'legacy-session',
          title: 'Legacy session',
          sessionType: 'main',
          archived: true,
          todo: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }],
      }), 'utf8');
      await fs.writeFile(path.join(handoffsDir, 'handoff-old.json'), JSON.stringify({
        schemaVersion: 2,
        content: { seedMessages: [], sourceSummary: 'summary' },
        states: [],
        identity: { sourceSessionId: 'legacy-session' },
        bookkeeping: {
          createdAt: '2026-01-03T00:00:00.000Z',
          sessionTitle: 'Legacy summary',
          stats: { synthetic: false },
        },
      }), 'utf8');

      const result = await runIsolatedReadModelSmoke(homeDir);
      assert.equal(result.firstCount, 1, `unexpected isolated index at ${result.indexPath}`);
      // 首次列表等到回填完成：派生字段来自会话文件与 handoff。
      assert.equal(result.first.archived, true);
      assert.equal(result.first.todo, false);
      assert.equal(result.first.hasSummary, true);
      assert.equal(result.first.messageCount, 2);
      assert.equal(result.first.preview, 'legacy answer');
      // 回填写进索引：唯一版本号 + 契约完整，且推进 revision。
      assert.equal(result.persistedBefore.metaVersion, result.expectedVersion);
      assert.equal(result.contractComplete, true);
      assert.ok(result.firstRevision > 1, `backfill must bump revision, got ${result.firstRevision}`);
      // 第二次列表零文件访问（文件与 handoff 已删除，结果不变）。
      assert.equal(result.secondCount, 1);
      assert.equal(result.second.hasSummary, true, 'second list must read the index, not handoff files');
      assert.equal(result.second.messageCount, 2, 'second list must read the index, not the session file');
      assert.equal(result.second.preview, 'legacy answer');
      assert.equal(result.secondRevision, result.firstRevision, 'no further writes on the read path');
      assert.equal(result.persistedAfter.messageCount, 2);
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });
});
