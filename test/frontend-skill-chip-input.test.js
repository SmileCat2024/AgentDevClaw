/**
 * 临时行的技能药丸：提交链把 slash prompt 里的 `skill.<名>` 转成技能名传下去。
 *
 * 正式行的技能药丸读框架写入的 `tag.skill`（完整技能名，见
 * frontend-message-reference-chips.test.js）；临时行必须用**同一个名字**，
 * 否则临时行被权威行替换的瞬间药丸文字会变。因此这里锁的是转换规则本身：
 * 只认 `skill.` 前缀、去掉前缀、按首次出现顺序去重、其他命令前缀不产生药丸。
 *
 * 两个调用点都要覆盖：线程寻址分支（`submitThreadInput` 前的即时回显）与
 * 独立 Session 的空闲直投分支（`/user-turn` 回执后回显）。两者共用同一份
 * persistent-input.js 实现，装载路线与 thread-input-staging-toast.test.js
 * 一致——真实 import 整份实现，`pushOptimisticUserEcho` 按签名记录收到的
 * options（本文件断言的就是这份参数，不驱动真实渲染）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

function createDocumentStub(elements) {
  const element = () => ({
    style: {},
    dataset: {},
    children: [],
    className: '',
    innerHTML: '',
    value: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild() {},
    insertBefore() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    setAttribute() {},
    removeAttribute() {},
    closest() { return null; },
  });
  return {
    getElementById(id) {
      if (id === 'persistent-action-btn') return null;
      return elements[id] ?? element();
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement: element,
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
    removeEventListener() {},
    body: element(),
    documentElement: element(),
    activeElement: null,
    hidden: false,
    readyState: 'complete',
  };
}

function captureConsoleLogs() {
  const entries = [];
  const original = { warn: console.warn, error: console.error };
  console.warn = (...args) => entries.push({ kind: 'warn', args });
  console.error = (...args) => entries.push({ kind: 'error', args });
  return {
    entries,
    restore() {
      console.warn = original.warn;
      console.error = original.error;
    },
  };
}

function describeLogs(entries) {
  return entries.map((entry) => `${entry.kind}: ${String(entry.args[0])}`).join(' | ');
}

// slash 命令对象的生产形态：`takePrompts` 返回的是菜单条目，`name` 已是完整
// ref（`skill.<名>`，见 slash-menu.js 的映射）。这里给出同一形态，并额外覆盖
// 「对象上带显式 ref」这一路，两条来源都应得到同一个技能名。
const SKILL_PROMPT = { name: 'skill.grill-me' };
const SKILL_PROMPT_WITH_REF = { name: 'skill.some-other', ref: 'skill.clear-technical-writing' };

/**
 * 一次真实提交：一份 window + 整份 persistent-input.js。
 *
 * @param {{ thread: boolean, prompts: Array<object> }} options
 *   thread = true 走线程分支（submitThreadInput），false 走独立 Session 的
 *   `/user-turn` 直投分支。
 */
async function submitWith(options) {
  const textarea = { value: '继续', dataset: { sessionKey: 'key-1' }, style: {}, scrollHeight: 40 };
  const echoes = [];
  const submitCalls = [];
  const logs = captureConsoleLogs();
  try {
    await withP2EsmCase({
      label: `skill-chip-input:${options.thread ? 'thread' : 'session'}`,
      globals: {
        document: createDocumentStub({ 'input-persistent': textarea }),
        currentRuntimeAgentId: 'runtime-1',
        currentMessages: [],
        currentInputRequests: [],
        // null = 不是线程寻址（独立 Session 访问），提交链走 user-turn 路径。
        getActiveThreadInputTarget: () => (options.thread ? { threadId: 'th-1' } : null),
        submitThreadInput: async (threadId, payload) => {
          submitCalls.push({ threadId, payload });
          return { ok: true, deliveryAttempt: { delivered: 1 }, commandId: 'cmd-1' };
        },
        SessionReference: {
          activeKey: () => 'key-1',
          peek: () => [],
          consume: () => [],
        },
        ClawSlash: {
          takePrompts: () => options.prompts.slice(),
          // 生产实现把正文拼成 /短名、激活 refs 走 capabilityActivations；
          // 本文件只关心技能药丸的数据来源，形态按契约给桩。
          preparePrompts: (prompts, text) => ({
            text,
            capabilityActivations: prompts.map((cmd) => cmd.ref || cmd.name),
          }),
        },
        ClawToast: { show() {}, update() {} },
        ClawFW: {
          actions: { registerMany() {} },
          requestImmediatePoll() {},
          pushOptimisticUserEcho: (value) => {
            echoes.push(value);
            const cancel = () => {};
            cancel.bindCommandId = () => {};
            return cancel;
          },
        },
        _requestNotifyPermission() {},
        // 会话视图 token：空身份 token 以 runtimeId 为准，与当前 runtime 一致即
        // 「视图仍归本会话」（真实判定实现读取这两个字段）。
        captureSessionViewToken: () => ({ runtimeId: 'runtime-1', identity: null, switchEpoch: 0, generation: undefined }),
        _getSessionInputCacheKey: () => 'key-1',
        _sessionInputCache: {},
        autoResize() {},
        updateQueueIndicator() {},
        clearInterruptSuppression() {},
        _markAgentCallStartedForNotify() {},
        _agentCallActive: new Map(),
        createSessionViewCommitHost: () => ({
          identity: () => null,
          read: () => ({}),
          apply: () => {},
          normalizeModel: () => ({}),
        }),
        createP2BootstrapCallActivityHost: () => ({ _agentCallActive: new Map() }),
        createP2BootstrapDomHost: () => ({}),
        createPollCoordinatorHost: () => ({}),
        _clearRecapForNewMessage() {},
        isRuntimeCalling: () => false,
        isInterruptSuppressed: () => false,
        renderAgentList() {},
        beginFollowLatestEntryWindow() {},
        requestFollowLatest() {},
        refreshThreads: () => Promise.resolve(),
        notifyInputSurfaceChanged() {},
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true, delivery: 'input' }) }),
      },
      classic: (sandbox) => {
        // 内核桥基础设施必须最先就位；桥键本身由 app-core 在自己求值时注册
        // （桥键唯一注册制）——本用例的输入面链静态依赖 app-core，故不再手工
        // defineKey，初值改由用例体经 owner setter 写入。
        sandbox.loadSource('public/src/modules/kernel-state.js');
      },
    }, async (c) => {
      // 先装完整图再播种状态：输入面链静态依赖 app-core，app-core 求值时的
      // defineKey 会对已认领域写入注册初值（null）——提前播种会被这一步覆盖。
      // 生产时序也是「注册 → 认领 → 运行期写值」。
      const orchestration = await c.load('public/src/modules/orchestration-state.js');
      const storage = await c.load('public/src/modules/session-view-storage.js');
      const persistent = await c.load('public/src/modules/persistent-input.js');
      orchestration.setCurrentRuntimeAgentId('runtime-1');
      orchestration.setSwitchEpoch(0);
      storage.setCurrentMessages([]);
      storage.setCurrentInputRequests([]);
      c.window.ClawToast = { show() {}, update() {} };
      await persistent.submitQueuedInput();
    });
  } finally {
    logs.restore();
  }
  return { echoes, submitCalls, logs: logs.entries };
}

test('the thread echo receives skill names extracted from skill.<name> refs', async () => {
  const { echoes, submitCalls, logs } = await submitWith({
    thread: true,
    prompts: [SKILL_PROMPT, SKILL_PROMPT_WITH_REF],
  });

  assert.equal(submitCalls.length, 1, 'premise: the thread branch submitted once');
  assert.equal(echoes.length, 1, 'premise: the temporary row was requested');
  assert.deepEqual(echoes[0].skillActivations, ['grill-me', 'clear-technical-writing'],
    'the temporary row must carry the bare skill names (prefix stripped, ref preferred over name)');
  assert.deepEqual(logs, [], `unexpected console output: ${describeLogs(logs)}`);
});

test('the direct user-turn echo receives the same skill names', async () => {
  const { echoes, submitCalls, logs } = await submitWith({
    thread: false,
    prompts: [SKILL_PROMPT],
  });

  assert.equal(submitCalls.length, 0, 'premise: the direct branch does not use the thread endpoint');
  assert.equal(echoes.length, 1, 'premise: the temporary row was requested after the receipt');
  assert.deepEqual(echoes[0].skillActivations, ['grill-me'],
    'both call sites must convert the ref the same way');
  assert.deepEqual(logs, [], `unexpected console output: ${describeLogs(logs)}`);
});

test('non-skill prompts contribute no skill chip, and repeats collapse', async () => {
  const { echoes, logs } = await submitWith({
    thread: true,
    prompts: [
      { name: 'todo.toggle' },
      SKILL_PROMPT,
      { name: 'force-continuation.continue' },
      SKILL_PROMPT,
    ],
  });

  assert.equal(echoes.length, 1);
  assert.deepEqual(echoes[0].skillActivations, ['grill-me'],
    'only skill. prompts produce a chip, and the same skill is listed once');
  assert.deepEqual(logs, [], `unexpected console output: ${describeLogs(logs)}`);
});

test('a send with no prompts passes an empty skill list', async () => {
  const { echoes, logs } = await submitWith({ thread: true, prompts: [] });

  assert.equal(echoes.length, 1);
  assert.deepEqual(echoes[0].skillActivations, [],
    'no prompts means no skill chips; the renderer treats an empty list as "draw nothing"');
  assert.deepEqual(logs, [], `unexpected console output: ${describeLogs(logs)}`);
});
