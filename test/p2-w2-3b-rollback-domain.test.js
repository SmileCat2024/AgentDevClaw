/**
 * P2 第二波 3b「部分压缩 / 回退对话框域」——状态 owner 与 compact 记账的真实行为。
 *
 * 装载路线：test/helpers/p2-esm-case.js 的 `withP2EsmCase`（整图隔离真实
 * import + 真实 classic 沙箱）。
 *
 * 零桥键：五个状态键与三个函数都只经具名 import 消费（input-render /
 * input-composer / app-main / rollback-dialog-runtime），window 上没有产品访问器。
 * 用例按 owner 的导出与 setter 驱动状态，跑的是生产里同一份活绑定。
 *
 * 钉住三件事：
 *   1. 初值来自 owner 声明，且这些名字不出现在 window 上；
 *   2. compact 记账按真实语义工作：存储键按会话拼装、迟到清理不越权、
 *      归零同时停计时器且只在发起视图上声明输入面变更；
 *   3. 私有键不上桥 / 不导出（getPartialCompactStorageKey /
 *      clearPartialCompactStartedAt）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { hasBridgeAccessor } from './p2-classic-hosts.js';

const DOMAIN = 'public/src/modules/p2-w2-3b-rollback-domain.js';

/** owner 的窗口名（classic 全局名）↔ 导出名。 */
const KEYS = [
  ['_rollbackDialogOpen', 'rollbackDialogOpen', 'setRollbackDialogOpen'],
  ['_partialCompactInFlight', 'partialCompactInFlight', 'setPartialCompactInFlight'],
  ['_partialCompactRuntimeId', 'partialCompactRuntimeId', 'setPartialCompactRuntimeId'],
  ['_partialCompactContextKey', 'partialCompactContextKey', 'setPartialCompactContextKey'],
  ['_compactTimerInterval', 'compactTimerInterval', 'setCompactTimerInterval'],
];

/** 最小会话存储桩（owner 只用 getItem / setItem / removeItem）。 */
function createSessionStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

/**
 * classic 相：本域在生产里唯一的窗口依赖是会话身份与输入面变更声明，
 * 两者都在函数体内晚绑定（app-main / input-render 提供），此处给最小实现。
 */
function rollbackCaseOptions() {
  const sessionStorage = createSessionStorage();
  const options = {
    classic: (sandbox) => {
      sandbox.__cacheKey = 'session-a';
      sandbox.__surfaceNotices = 0;
      sandbox._getSessionInputCacheKey = () => sandbox.__cacheKey;
      sandbox.notifyInputSurfaceChanged = () => { sandbox.__surfaceNotices += 1; };
    },
    globals: { sessionStorage },
  };
  return { sessionStorage, options };
}

test('状态 owner：五个状态键的初值来自模块声明，且不上桥', async () => {
  const { options } = rollbackCaseOptions();
  await withP2EsmCase(options, async (c) => {
    const domain = await c.load(DOMAIN);

    assert.equal(domain.rollbackDialogOpen, false);
    assert.equal(domain.partialCompactInFlight, false);
    assert.equal(domain.partialCompactRuntimeId, null);
    assert.equal(domain.partialCompactContextKey, null);
    assert.equal(domain.compactTimerInterval, null);

    for (const [globalName] of KEYS) {
      assert.equal(hasBridgeAccessor(c.window, globalName), false,
        `${globalName} 不经 defineKey 注册`);
    }

    // setter 与活绑定是同一份状态（input-composer / app-main 的读法）
    domain.setRollbackDialogOpen(true);
    domain.setPartialCompactInFlight(true);
    domain.setPartialCompactRuntimeId('rt-1');
    domain.setCompactTimerInterval(42);
    assert.equal(domain.rollbackDialogOpen, true);
    assert.equal(domain.partialCompactInFlight, true);
    assert.equal(domain.partialCompactRuntimeId, 'rt-1');
    assert.equal(domain.compactTimerInterval, 42);
    // 沙箱上这五个名字由测试基座的状态域通道接成 owner 代理（测试侧产物），
    // 「产品是否仍注册桥」由 hasBridgeAccessor 判定：它们都已被 defineKey 撤除。
    for (const [globalName] of KEYS) {
      assert.equal(hasBridgeAccessor(c.window, globalName), false,
        `${globalName} 没有产品桥访问器`);
    }
  });
});

test('compact 记账：按会话拼装存储键并读写开始时间', async () => {
  const { options, sessionStorage } = rollbackCaseOptions();
  await withP2EsmCase(options, async (c) => {
    const domain = await c.load(DOMAIN);

    assert.equal(domain.getPartialCompactStorageKey, undefined, '存储键拼装是模块私有，不导出不上桥');
    assert.equal(c.read('typeof window.getPartialCompactStorageKey'), 'undefined');

    domain.writePartialCompactStartedAt(1111, 'session-a');
    assert.equal(sessionStorage.map.get('agentdev-partial-compact-start:session-a'), '1111');
    assert.equal(domain.readPartialCompactStartedAt('session-a'), 1111);

    // 默认上下文键来自会话身份（app-main 的 _getSessionInputCacheKey）
    c.read('__cacheKey = "session-default"');
    domain.writePartialCompactStartedAt(2222);
    assert.equal(domain.readPartialCompactStartedAt(), 2222);
    assert.equal(domain.readPartialCompactStartedAt('session-a'), 1111, '默认键只写自己的会话');

    // 非数字 / 空键：不写入、读回 null（原实现的输入校验语义）
    domain.writePartialCompactStartedAt('nope', 'session-a');
    assert.equal(domain.readPartialCompactStartedAt('session-a'), 1111, '非法开始时间不覆盖既有值');
    domain.writePartialCompactStartedAt(3333, '');
    assert.equal(sessionStorage.map.size, 2, '空上下文键不写存储');
    assert.equal(domain.readPartialCompactStartedAt(''), null);

    // 存储内容被外部改坏时读回 null（渲染路径按当前时刻补齐）
    sessionStorage.map.set('agentdev-partial-compact-start:session-broken', 'not-a-number');
    assert.equal(domain.readPartialCompactStartedAt('session-broken'), null);
  });
});

test('clearPartialCompactState：清状态、停计时器、抹自己的开始时间、只声明一次输入面', async () => {
  const { options, sessionStorage } = rollbackCaseOptions();
  await withP2EsmCase(options, async (c) => {
    const domain = await c.load(DOMAIN);

    // app-main 的调用形态是同一导出的无参调用；默认上下文键 = 当前会话身份。
    domain.setPartialCompactInFlight(true);
    domain.setPartialCompactRuntimeId('rt-7');
    domain.setCompactTimerInterval(c.window.setInterval(() => {}, 60));
    domain.writePartialCompactStartedAt(7000, 'session-a');
    domain.setPartialCompactContextKey('session-a');
    assert.equal(c.timerCount(), 1);

    domain.clearPartialCompactState();

    assert.equal(domain.partialCompactInFlight, false, '状态归零');
    assert.equal(domain.partialCompactRuntimeId, null);
    assert.equal(domain.partialCompactContextKey, null);
    assert.equal(domain.compactTimerInterval, null);
    assert.equal(c.timerCount(), 0, '计时器随之停止');
    assert.equal(sessionStorage.map.has('agentdev-partial-compact-start:session-a'), false);
    assert.equal(c.read('__surfaceNotices'), 1, '发起视图上声明一次输入面变更');

    // 不越权清理别的会话的开始时间
    domain.writePartialCompactStartedAt(5555, 'session-other');
    domain.setPartialCompactInFlight(true);
    domain.setPartialCompactRuntimeId('rt-1');
    domain.setCompactTimerInterval(c.window.setInterval(() => {}, 60));
    domain.writePartialCompactStartedAt(4444, 'session-a');
    domain.setPartialCompactContextKey('session-a');
    domain.clearPartialCompactState();
    assert.equal(sessionStorage.map.has('agentdev-partial-compact-start:session-a'), false);
    assert.equal(sessionStorage.map.has('agentdev-partial-compact-start:session-other'), true,
      '不越权清理别的会话的开始时间');

    // 迟到清理（旧会话的压缩结束，当前视图已切到 session-a）：整体不动作
    domain.setPartialCompactInFlight(true);
    domain.setPartialCompactRuntimeId('rt-2');
    domain.setPartialCompactContextKey('session-old');
    domain.clearPartialCompactState('session-new');
    assert.equal(domain.partialCompactInFlight, true, '跨上下文键的迟到清理被拒绝');
    assert.equal(domain.partialCompactContextKey, 'session-old');

    // 自己的那份清理照常执行，但“当前视图”已不是发起视图 → 不再声明输入面变更
    const noticesBefore = c.read('__surfaceNotices');
    domain.clearPartialCompactState('session-old');
    assert.equal(domain.partialCompactInFlight, false);
    assert.equal(c.read('__surfaceNotices'), noticesBefore, '旧 lease 的结束不重渲染新会话输入面');
  });
});
