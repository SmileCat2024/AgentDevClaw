/**
 * BoardReadCache.tla 的实现回放：在真实的 WorkThreadBoard 上重演读写交错。
 *
 * 模型把一次文件调用拆成两步：系统调用在线程池里完成，JS 续体再回到主线程，两步之间
 * 别的操作可以插进来。这里用同样的拆法——看板类的文件调用照常执行，续体扣住，按给定
 * 顺序逐个放行——让每条调度确定地发生，不靠时序碰运气。
 *
 * 重演的四个窗口（都是「读方与一次看板写入交错」）：
 *   1. 读方读完写入前的内容，续体排在写方收尾之后。模型的反例 baseline-stale、
 *      restat-only-stale、inflight-flag-stale 在真实代码上都是这个形态；修复前
 *      读方会把写入前的内容放回缓存，条目一直留着。
 *   2. 读方查过写入前的文件戳，读文件时写入已经完成，续体排在写方收尾之后。
 *   3. 改名已物理完成、写方续体还没执行（模型 generation-label-probe 探针对应的
 *      那一步）：这期间读到的仍是磁盘当前内容，写方收尾之后不留条目。
 *   4. 读方在写方写完临时文件之后、改名落地之前读完（模型不覆盖这个窗口：模型里
 *      读方与写方同时起步）。
 *
 * 判定基准是磁盘上的看板文件。「收尾之后不留失效条目」从公开返回值上观察不到，
 * 所以直接看缓存里的条目与文件是否一致。
 *
 * 运行（Claw 根目录）：node --test specs/tla/board-read-cache-replay.test.mjs
 * 默认断言修复后的行为。怎样确认它能认出修复前的行为，见 README.md「看板读缓存」。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp, { mkdtemp, readdir, rm } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkThreadBoard } from '@agentdevjs/core';

// 看板类读改看板文件用到的全部文件调用
const GATED_CALLS = ['stat', 'readdir', 'readFile', 'writeFile', 'rename'];
const TIMEOUT = 20_000; // 调度写错时会表现为某个续体一直被扣着，按超时失败而不是挂住

/** 看板状态里的标量字段，即摘要读取接口返回的内容。 */
const scalarsOf = (state) => {
  const { workThreadId, mode, status, revision, createdAt, updatedAt } = state;
  return { workThreadId, mode, status, revision, createdAt, updatedAt };
};

const summaryVia = (summaries) => summaries.get('wt-a');

async function makeWorld(t) {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'claw-board-cache-replay-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const board = new WorkThreadBoard({ core: {}, rootDir });
  await board.setStatus('wt-a', 'idle');
  const file = path.join(board.boardsDir, (await readdir(board.boardsDir)).find((name) => name.startsWith('wt-a')));
  return {
    board,
    rootDir,
    file,
    name: path.basename(file), // 看板文件名；临时文件是它加 .tmp
    disk: () => JSON.parse(readFileSync(file, 'utf8')), // 同步读不受下面的调度影响
  };
}

/**
 * 受控调度：看板类在 `rootDir` 下的文件调用照常执行，执行完后把续体扣住，由用例逐个
 * 放行；`holdNext` 可以让下一次调用在执行之前就被扣住。其它路径的调用原样放行。
 * 调度改写了进程全局的 fs.promises，同一文件里的用例必须串行（node:test 的默认行为）。
 */
async function withScheduler(rootDir, run) {
  const real = Object.fromEntries(GATED_CALLS.map((name) => [name, fsp[name]]));
  const executed = []; // 受控调用的执行顺序
  const parked = []; // 已执行、停在续体前的调用
  const held = new Map(); // 还没执行就被扣住的调用，键是调用名
  const holdNext = new Set();
  let active = true;
  let running = 0; // 正在线程池里执行、还没停下的受控调用

  for (const name of GATED_CALLS) {
    fsp[name] = async (...args) => {
      const file = args.slice(0, 2).map(String).find((candidate) => candidate.startsWith(rootDir));
      if (!active || file === undefined) return real[name](...args);
      if (holdNext.has(name)) {
        holdNext.delete(name);
        await new Promise((resolve) => held.set(name, resolve));
        held.delete(name);
      }
      running += 1;
      let result;
      try {
        result = await real[name](...args);
      } finally {
        running -= 1;
      }
      if (!active) return result;
      executed.push(`${name} ${path.basename(file)}`);
      await new Promise((resolve) => parked.push({ name, open: resolve })); // 续体扣在这里，放行后才交还结果
      return result;
    };
  }
  syncBuiltinESMExports(); // 看板类按具名导入使用这些函数，让它们指到上面的包装

  const releaseAll = () => {
    parked.splice(0).forEach((ticket) => ticket.open());
    for (const [name, open] of [...held]) {
      held.delete(name);
      open();
    }
  };
  try {
    return await run({
      executed,
      /** 等所有已开始的受控调用在线程池里跑完、停到续体之前。 */
      settled: async () => {
        do {
          await new Promise((resolve) => setImmediate(resolve));
        } while (running > 0);
      },
      /** 放行第 `index` 个被扣住的续体；`name` 是对它的预期，对不上说明调度走岔了。 */
      releaseAt: (index, name) => {
        const ticket = parked[index];
        assert.ok(ticket, `no parked call at position ${index}; expected ${name}`);
        assert.equal(ticket.name, name, `parked call at position ${index}`);
        parked.splice(index, 1)[0].open();
      },
      expectParked: (...names) => assert.deepEqual(parked.map((ticket) => ticket.name), names, 'parked calls'),
      parkedNames: () => parked.map((ticket) => ticket.name),
      holdNext: (name) => holdNext.add(name),
      isHeld: (name) => held.has(name),
      resume: (name) => {
        assert.ok(held.has(name), `no held ${name} call`);
        held.get(name)();
      },
    });
  } finally {
    active = false;
    releaseAll();
    Object.assign(fsp, real);
    syncBuiltinESMExports();
  }
}

/** 等受控调用跑完，再放行停在位置 `at` 的那个续体。 */
async function step(s, name, at = 0) {
  await s.settled();
  s.releaseAt(at, name);
}

/** 一次看板写入（setStatus → mutate）依次发出的文件调用。 */
const WRITE_CALLS = ['stat', 'readFile', 'writeFile', 'rename'];

/** 两份读缓存里的条目。字段对不上时明确报错，不悄悄返回空。 */
function cachedEntries(board) {
  const caches = { state: board._stateCache, summary: board._summaryCache };
  for (const [name, cache] of Object.entries(caches)) {
    if (!(cache instanceof Map)) throw new Error(`WorkThreadBoard 的读缓存字段变了（${name}），回放需要同步更新`);
  }
  return Object.entries(caches).flatMap(([name, cache]) => [...cache].map(([file, entry]) => ({ name, file, entry })));
}

/** 每条缓存条目都必须与磁盘上的看板文件一致：文件戳相同，内容相同。 */
function assertCacheAgreesWithDisk(world, context) {
  const stamps = statSync(world.file);
  for (const { name, file, entry } of cachedEntries(world.board)) {
    assert.equal(file, world.file, `${context}: ${name} 缓存里有别的看板文件的条目`);
    assert.deepEqual({ mtimeMs: entry.mtimeMs, size: entry.size }, { mtimeMs: stamps.mtimeMs, size: stamps.size },
      `${context}: ${name} 缓存里留着一条与磁盘不一致的条目`);
    assert.deepEqual(entry.value, name === 'summary' ? scalarsOf(world.disk()) : world.disk(),
      `${context}: ${name} 缓存条目的内容与磁盘不一致`);
  }
}

test('observation point: one summary read leaves a cache entry that agrees with the file', { timeout: TIMEOUT }, async (t) => {
  const world = await makeWorld(t);
  assert.deepEqual(cachedEntries(world.board), []); // 还没读过：没有条目
  await world.board.getSummaries(['wt-a']);
  const entries = cachedEntries(world.board);
  assert.deepEqual(entries.map((entry) => entry.name), ['summary']); // 观察点确实看得见条目
  assertCacheAgreesWithDisk(world, 'after one summary read');
});

test('window 1: a reader that loaded the pre-write content and resumes after the write settles leaves no stale entry',
  { timeout: TIMEOUT }, async (t) => {
    const world = await makeWorld(t);
    const before = scalarsOf(world.disk());
    await withScheduler(world.rootDir, async (s) => {
      const reading = world.board.getSummaries(['wt-a']);
      await step(s, 'readdir');
      await step(s, 'stat');
      await s.settled();
      s.expectParked('readFile'); // 读方已读出写入前的内容，停在续体之前

      const writing = world.board.setStatus('wt-a', 'running');
      for (const call of WRITE_CALLS) await step(s, call, 1); // 位置 0 始终是读方那个被扣住的读文件
      await writing; // 写方写完并收尾

      await step(s, 'readFile'); // 读方的续体这才执行
      assert.deepEqual(summaryVia(await reading), before); // 返回的是它读到的内容

      // 调度自检：读方的读文件确实发生在写方的改名之前
      const loaded = s.executed.indexOf(`readFile ${world.name}`);
      const renamed = s.executed.indexOf(`rename ${world.name}.tmp`);
      assert.ok(loaded !== -1 && renamed !== -1 && loaded < renamed, `execution order: ${s.executed.join(' -> ')}`);
    });
    assert.equal(world.disk().status, 'running');
    assertCacheAgreesWithDisk(world, 'a reader that resumed after the write settled');
  });

test('window 2: a reader that noted the pre-write stamp but loaded the post-write content returns what is on disk and leaves no stale entry',
  { timeout: TIMEOUT }, async (t) => {
    const world = await makeWorld(t);
    await withScheduler(world.rootDir, async (s) => {
      s.holdNext('readFile'); // 读方的读文件在执行之前就被扣住
      const reading = world.board.getSummaries(['wt-a']);
      await step(s, 'readdir');
      await step(s, 'stat');
      await s.settled();
      assert.ok(s.isHeld('readFile'), 'the reader must be held before it reads'); // 读方查的是写入前的文件戳

      const writing = world.board.setStatus('wt-a', 'running');
      for (const call of WRITE_CALLS) await step(s, call);
      await writing; // 写方写完并收尾

      s.resume('readFile'); // 读方这才读文件：读到的是写入后的内容
      await step(s, 'readFile'); // 放行读方的续体
      assert.deepEqual(summaryVia(await reading), scalarsOf(world.disk()));
    });
    assertCacheAgreesWithDisk(world, 'a reader that loaded the post-write content after the write settled');
  });

test('window 3: reads between the rename landing and the write wrapping up return what is on disk, and the wrap-up leaves no entry',
  { timeout: TIMEOUT }, async (t) => {
    const world = await makeWorld(t);
    await withScheduler(world.rootDir, async (s) => {
      s.holdNext('readFile');
      const reading = world.board.getSummaries(['wt-a']);
      await step(s, 'readdir');
      await step(s, 'stat');

      const writing = world.board.setStatus('wt-a', 'running');
      for (const call of ['stat', 'readFile', 'writeFile']) await step(s, call);
      await s.settled();
      s.expectParked('rename'); // 改名已执行（文件已是写入后的内容），写方停在收尾之前

      // 读方查的是写入前的文件戳，读到的却是写入后的内容
      s.resume('readFile');
      await step(s, 'readFile', 1); // 位置 0 是写方那个停在续体前的改名
      assert.deepEqual(summaryVia(await reading), scalarsOf(world.disk()));

      // 写方收尾之前再读一次：缓存里的条目标的是写入前的文件戳，对不上，重新读文件
      const reread = world.board.getSummaries(['wt-a']);
      for (const call of ['readdir', 'stat', 'readFile']) await step(s, call, 1);
      assert.deepEqual(summaryVia(await reread), scalarsOf(world.disk()));

      // 第三次读命中上一次读放进来的摘要条目：不读文件，读到的仍是磁盘当前内容
      const hit = world.board.getSummaries(['wt-a']);
      for (const call of ['readdir', 'stat']) await step(s, call, 1);
      await s.settled();
      s.expectParked('rename'); // 除写方的改名外没有被扣住的调用：这次读取没有读文件
      assert.deepEqual(summaryVia(await hit), scalarsOf(world.disk()));

      await step(s, 'rename'); // 写方收尾
      await writing;
    });
    assertCacheAgreesWithDisk(world, 'reads between the rename landing and the write wrapping up');
  });

test('window 4: a reader that finishes between the temporary file being written and the rename landing leaves no stale entry',
  { timeout: TIMEOUT }, async (t) => {
    const world = await makeWorld(t);
    const before = scalarsOf(world.disk());
    await withScheduler(world.rootDir, async (s) => {
      s.holdNext('rename'); // 写方的改名在执行之前就被扣住
      const writing = world.board.setStatus('wt-a', 'running');
      for (const call of ['stat', 'readFile', 'writeFile']) await step(s, call);
      await s.settled();
      assert.ok(s.isHeld('rename'), 'the write must be held before its rename'); // 写方停在改名之前

      const reading = world.board.getSummaries(['wt-a']); // 读方在这时起步
      await step(s, 'readdir');
      await step(s, 'stat');
      await s.settled();
      // 文件戳对得上写方自己读进完整状态缓存的那份写入前内容时，读方由它取标量，不读文件
      if (s.parkedNames().includes('readFile')) await step(s, 'readFile');
      s.expectParked(); // 读方已经读完，改名还没落地
      assert.deepEqual(summaryVia(await reading), before); // 读到的是写入前的内容

      s.resume('rename');
      await step(s, 'rename'); // 改名已执行，放行写方的收尾
      await writing;
    });
    assert.equal(world.disk().status, 'running');
    assertCacheAgreesWithDisk(world, 'a reader that finished before the rename landing');
  });
