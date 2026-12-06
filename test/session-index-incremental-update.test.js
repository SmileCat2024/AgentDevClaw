/**
 * updateSessionIndex 增量提交（阶段 2，会话索引去整份处理）
 *
 * 锁定的行为契约：
 * - 只改 activeSessionId 时不写任何行（只写 meta），revision 加一；
 * - `.map()` 改一行只更新那一行；
 * - 原地 unshift / splice / filter 重排：落盘顺序正确；
 * - 内容相同的新建行对象判为无变化，revision 不加一；
 * - mutator 抛错不提交；原地给行字段赋值抛 TypeError 且不提交；
 * - skipContentComparison 语义不变（总是提交）；
 * - 提交后读缓存立即反映新 revision / 内容，未变行保持同一对象身份，
 *   与重新装载后的内容一致。
 *
 * 直接查 db 判断"实际写了哪几行"：用 session_contains 之外的手段——
 * 写前把每行 record 换成一个哨兵是不现实的，因此改用外部只读连接读取
 * record 列，与写入前记录的值逐行比较。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-index-incremental-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const {
  getPrebuiltSessionIndexPath,
  readSessionIndex,
  readSessionIndexShared,
  writeSessionIndex,
  updateSessionIndex,
  closeAllSessionDbs,
} = await import('../server/shared/session-access.js');

const AGENT_ID = 'incremental-update-agent';

function rowsById() {
  const dbPath = getPrebuiltSessionIndexPath(AGENT_ID).replace(/index\.json$/, 'index.db');
  const db = new DatabaseSync(dbPath);
  try {
    const rows = new Map();
    for (const row of db.prepare('SELECT id, record FROM sessions ORDER BY position').all()) {
      rows.set(row.id, row.record);
    }
    return rows;
  } finally {
    db.close();
  }
}

async function seed(sessions, { revision = 1, activeSessionId = null } = {}) {
  closeAllSessionDbs();
  await writeSessionIndex(AGENT_ID, { revision, activeSessionId, sessions });
  closeAllSessionDbs();
}

const THREE = [
  { id: 'a', title: 'A', sessionType: 'main' },
  { id: 'b', title: 'B', sessionType: 'main' },
  { id: 'c', title: 'C', sessionType: 'main' },
];

before(() => {
  process.env.AGENTDEV_DATA_DIR = DATA_ROOT;
});

after(() => {
  closeAllSessionDbs();
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

describe('updateSessionIndex 增量提交', () => {
  test('只改 activeSessionId：不写任何行，revision 加一', async () => {
    await seed(THREE);
    const before = rowsById();

    const result = await updateSessionIndex(AGENT_ID, (index) => ({
      ...index,
      activeSessionId: 'b',
    }));

    assert.equal(result.revision, 2, 'revision 加一');
    assert.equal(result.activeSessionId, 'b');
    const afterRows = rowsById();
    for (const [id, record] of before) {
      assert.equal(afterRows.get(id), record, `行 ${id} 未被改写`);
    }
    const reread = await readSessionIndex(AGENT_ID);
    assert.equal(reread.activeSessionId, 'b');
    assert.deepEqual(reread.sessions.map((s) => s.id), ['a', 'b', 'c']);
  });

  test('.map() 改一行：只更新那一行', async () => {
    await seed(THREE);
    const before = rowsById();

    await updateSessionIndex(AGENT_ID, (index) => ({
      ...index,
      sessions: index.sessions.map((s) => (s.id === 'b' ? { ...s, title: 'B2' } : s)),
    }));

    const afterRows = rowsById();
    assert.equal(afterRows.get('a'), before.get('a'), '未变行 a 未被改写');
    assert.equal(afterRows.get('c'), before.get('c'), '未变行 c 未被改写');
    assert.notEqual(afterRows.get('b'), before.get('b'), '变更行 b 已改写');
    assert.equal(JSON.parse(afterRows.get('b')).title, 'B2');
  });

  test('原地 unshift 新会话：落盘顺序与内容正确', async () => {
    await seed(THREE);
    await updateSessionIndex(AGENT_ID, (index) => {
      index.sessions.unshift({ id: 'head', title: 'HEAD', sessionType: 'main' });
      return index;
    });
    const reread = await readSessionIndex(AGENT_ID);
    assert.deepEqual(reread.sessions.map((s) => s.id), ['head', 'a', 'b', 'c']);
    assert.equal(reread.sessions[0].title, 'HEAD');
  });

  test('原地 splice 删除：落盘顺序与内容正确', async () => {
    await seed(THREE);
    await updateSessionIndex(AGENT_ID, (index) => {
      index.sessions.splice(index.sessions.findIndex((s) => s.id === 'b'), 1);
      return index;
    });
    const reread = await readSessionIndex(AGENT_ID);
    assert.deepEqual(reread.sessions.map((s) => s.id), ['a', 'c']);
  });

  test('filter 后重排：落盘顺序正确', async () => {
    await seed(THREE);
    await updateSessionIndex(AGENT_ID, (index) => ({
      ...index,
      sessions: index.sessions.filter((s) => s.id !== 'a').reverse(),
    }));
    const reread = await readSessionIndex(AGENT_ID);
    assert.deepEqual(reread.sessions.map((s) => s.id), ['c', 'b']);
  });

  test('内容相同的新建行对象：判为无变化，revision 不加一', async () => {
    await seed(THREE);
    const result = await updateSessionIndex(AGENT_ID, (index) => ({
      ...index,
      sessions: index.sessions.map((s) => ({ ...s })),
    }));
    assert.equal(result.revision, 1, '整份重建但内容相同 → 不推进 revision');
    const reread = await readSessionIndex(AGENT_ID);
    assert.equal(reread.revision, 1);
  });

  test('mutator 抛错：不提交，revision 与缓存内容不变', async () => {
    await seed(THREE);
    const cachedBefore = await readSessionIndexShared(AGENT_ID);

    await assert.rejects(
      updateSessionIndex(AGENT_ID, (index) => {
        index.sessions = [{ id: 'x', title: 'X', sessionType: 'main' }];
        throw new Error('boom');
      }),
      /boom/,
    );

    const cachedAfter = await readSessionIndexShared(AGENT_ID);
    assert.equal(cachedAfter, cachedBefore, '缓存对象未被替换（身份不变）');
    assert.equal(cachedAfter.revision, 1);
    assert.deepEqual(cachedAfter.sessions.map((s) => s.id), ['a', 'b', 'c']);
  });

  test('原地给行字段赋值：抛 TypeError，不提交', async () => {
    await seed(THREE);
    await assert.rejects(
      updateSessionIndex(AGENT_ID, (index) => {
        index.sessions[0].title = '原地改';
        return index;
      }),
      TypeError,
    );
    const reread = await readSessionIndex(AGENT_ID);
    assert.equal(reread.revision, 1);
    assert.equal(reread.sessions[0].title, 'A');
  });

  test('原地改行的嵌套对象：不落盘、不推进 revision（契约禁止，行为如实锁定）', async () => {
    await seed([{ id: 'm', title: 'M', sessionType: 'main', tokenUsage: { totalTokens: 1 } }]);
    const result = await updateSessionIndex(AGENT_ID, (index) => {
      // 顶层字段冻结，嵌套对象与读缓存共享。契约要求调用方不得这样做；
      // 真发生了也不会被持久化（只是污染本进程缓存）。
      index.sessions[0].tokenUsage.totalTokens = 999;
      return index;
    });
    assert.equal(result.revision, 1, '行身份未变 → 不推进 revision');
    // 落盘形态未被改写：重新装载是 'old'。这条断言正是审计的意义——
    // 任何调用点这么写都会静默丢改动。
    closeAllSessionDbs();
    const reloaded = await readSessionIndex(AGENT_ID);
    assert.equal(reloaded.sessions[0].tokenUsage.totalTokens, 1);
  });

  test('skipContentComparison: 内容未变也提交，revision 加一', async () => {
    await seed(THREE);
    const result = await updateSessionIndex(AGENT_ID, (index) => ({
      ...index,
      sessions: index.sessions.map((s) => ({ ...s })),
    }), { skipContentComparison: true });
    assert.equal(result.revision, 2, '总是提交');
    const reread = await readSessionIndex(AGENT_ID);
    assert.equal(reread.revision, 2);
  });

  test('提交后读缓存：新 revision / 新内容可见，未变行保持同一对象身份', async () => {
    await seed(THREE);
    const before = await readSessionIndexShared(AGENT_ID);
    const unchangedRow = before.sessions.find((s) => s.id === 'a');

    await updateSessionIndex(AGENT_ID, (index) => ({
      ...index,
      sessions: index.sessions.map((s) => (s.id === 'b' ? { ...s, title: 'B2' } : s)),
    }));

    const cached = await readSessionIndexShared(AGENT_ID);
    assert.equal(cached.revision, 2, '读缓存立即反映新 revision');
    assert.equal(cached.sessions.find((s) => s.id === 'b').title, 'B2');
    assert.equal(cached.sessions.find((s) => s.id === 'a'), unchangedRow, '未变行沿用同一对象');
    assert.notEqual(cached.sessions.find((s) => s.id === 'b'), before.sessions.find((s) => s.id === 'b'), '变更行是新对象');

    // 与重新装载结果内容相同。
    const reloaded = await readSessionIndex(AGENT_ID);
    assert.deepEqual(
      { revision: reloaded.revision, activeSessionId: reloaded.activeSessionId, sessions: reloaded.sessions },
      { revision: cached.revision, activeSessionId: cached.activeSessionId, sessions: cached.sessions },
    );
  });

  test('版本号未变时缓存命中返回同一对象（readSessionIndexShared 契约）', async () => {
    await seed(THREE);
    const first = await readSessionIndexShared(AGENT_ID);
    const second = await readSessionIndexShared(AGENT_ID);
    assert.equal(first, second);
  });

  test('id 序列变化后缓存失效并重新装载（顺序正确）', async () => {
    await seed(THREE);
    await readSessionIndexShared(AGENT_ID); // 建立缓存
    await updateSessionIndex(AGENT_ID, (index) => ({
      ...index,
      sessions: [{ id: 'z', title: 'Z', sessionType: 'main' }, ...index.sessions],
    }));
    const cached = await readSessionIndexShared(AGENT_ID);
    assert.deepEqual(cached.sessions.map((s) => s.id), ['z', 'a', 'b', 'c']);
    const reloaded = await readSessionIndex(AGENT_ID);
    assert.deepEqual(reloaded.sessions.map((s) => s.id), ['z', 'a', 'b', 'c']);
  });
});

describe('条件刷新（会话列表接口）', () => {
  /**
   * 条件刷新的服务端行为由 session.js 路由承担，本文件只锁定其依赖的存储层
   * 语义：同样的 revision 下，readSessionIndexShared 的 revision 与改动前
   * readSessionIndex 一致（改为共享只读变体不改变版本号判定）。
   */
  test('readSessionIndex 与 readSessionIndexShared 的 revision 一致', async () => {
    await seed(THREE, { revision: 7, activeSessionId: 'b' });
    const full = await readSessionIndex(AGENT_ID);
    const shared = await readSessionIndexShared(AGENT_ID);
    assert.equal(shared.revision, full.revision);
    assert.equal(shared.activeSessionId, full.activeSessionId);
    assert.equal(shared.revision, 7);
  });

  test('无更新时连续两次共享读返回相同 revision', async () => {
    await seed(THREE, { revision: 3 });
    const a = await readSessionIndexShared(AGENT_ID);
    const b = await readSessionIndexShared(AGENT_ID);
    assert.equal(a.revision, b.revision);
  });
});
