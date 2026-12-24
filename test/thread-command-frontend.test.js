import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Renderer } from 'marked';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import {
  prepareThreadClassicSandbox,
  threadCaseOptions,
  withThreadDomainCase,
} from './p2-thread-case.js';
import { consumePendingClassicPrep } from './p2-classic-hosts.js';

/**
 * 线程寻址输入的前端契约（真实 ESM 交互域 + 真实 classic 提交链）：
 * - submitThreadInput 的字段透传：合法 metadata / 激活进入序列化 body，非法形态不产生字段
 * - submitQueuedInput 线程分支失败：已 consume 的会话引用与激活归还（P1 回归锁）
 * - submitQueuedInput 独立 Session 访问（非线程 user-turn 路径）失败：已 consume 的
 *   会话引用 / 主题引用 / 激活归还到**发起对话**的桶，而不是响应返回时恰好打开的
 *   对话（ADR-0064：编辑状态属于对话；归还必须写回发起时捕获的 key）
 *
 * 装载路线（P2 测试迁移）：`submitThreadInput` 已迁 thread-store-domain（ESM 具名
 * 导出），classic 沙箱的源码切片 + 剥 `export ` 前缀不再成立——用例都在
 * **每用例一份 window + 一张真实 ESM 图**的 case 里真实 import 交互域
 * （test/helpers/p2-esm-case.js 的唯一 query 语义）。提交链直接装载
 * 真实 `persistent-input.js`（不再按标记切函数块），`window.submitThreadInput`
 * 是交互域注册的桥键、指向同一 ESM 实现，所以失败/成功两条路径都是生产 seam。
 */

/**
 * 捕获 console warn / error（沙箱里的 console 就是宿主 console 对象）：
 * 用例必须显式断言日志面——断言绿但链路在报错，等于没测。
 * 恢复放在 finally，不把 console 补丁漏给下一个用例。
 */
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

/** 提交链两组用例共用的 document 桩：只提供 submitQueuedInput 会触碰的面。 */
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
    // 活集合计数（chat-viewport 的 getChatViewportMetrics 每帧数行）：与
    // querySelectorAll('.message-row') 同口径，本桩无行元素，同类返回空集合。
    getElementsByClassName() { return []; },
    setAttribute() {},
    removeAttribute() {},
    closest() { return null; },
  });
  return {
    getElementById(id) {
      if (id === 'persistent-action-btn') return null; // 用例不渲染动作按钮
      return elements[id] ?? element();
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement: element,
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
    removeEventListener() {},
    body: element(),
    documentElement: { ...element(), style: { setProperty() {}, removeProperty() {} } },
    activeElement: null,
    hidden: false,
    readyState: 'complete',
  };
}

describe('submitThreadInput field passthrough (real ESM thread domain)', () => {
  it('serializes valid metadata and activations into the input route body', async () => {
    const bodies = [];
    const logs = captureConsoleLogs();
    try {
      await withThreadDomainCase({
        label: 'thread-command:passthrough',
        fetch: async (url, init) => {
          if (String(url).includes('/input')) bodies.push(JSON.parse(init.body));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true, threadId: 'th-1', commandId: 'cmd-1', deliveryAttempt: { delivered: 1 },
            }),
          };
        },
      }, async ({ domain }) => {
        const metadata = { 'session-reference': [{ agentId: 'programming-helper', sessionId: 'session-1' }] };
        const result = await domain.submitThreadInput('th-1', {
          text: '带引用',
          images: [{ path: '/uploads/a.png', mediaType: 'image/png' }],
          source: 'chat-composer',
          capabilityActivations: ['skill.grill-me'],
          metadata,
        });

        assert.deepEqual(result.deliveryAttempt, { delivered: 1 });
        assert.equal(bodies.length, 1);
        assert.equal(bodies[0].text, '带引用');
        assert.deepEqual(bodies[0].images, [{ path: '/uploads/a.png', mediaType: 'image/png' }],
          'images must reach the thread input route (the commands route does not accept them)');
        assert.deepEqual(bodies[0].capabilityActivations, ['skill.grill-me']);
        assert.deepEqual(bodies[0].metadata, metadata);
      });
    } finally {
      logs.restore();
    }
    assert.deepEqual(logs.entries.map((entry) => entry.kind), [], `unexpected console output: ${describeLogs(logs.entries)}`);
  });

  it('omits the metadata field for non-object shapes', async () => {
    const bodies = [];
    const logs = captureConsoleLogs();
    try {
      await withThreadDomainCase({
        label: 'thread-command:metadata-shape',
        fetch: async (url, init) => {
          if (String(url).includes('/input')) bodies.push(JSON.parse(init.body));
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, threadId: 'th-1', commandId: 'cmd-2' }),
          };
        },
      }, async ({ domain }) => {
        await domain.submitThreadInput('th-1', { text: '纯文本', metadata: ['not', 'an', 'object'] });

        assert.equal(bodies.length, 1);
        assert.equal('metadata' in bodies[0], false);
      });
    } finally {
      logs.restore();
    }
    assert.deepEqual(logs.entries.map((entry) => entry.kind), [], `unexpected console output: ${describeLogs(logs.entries)}`);
  });
});

describe('thread direct delivery restores consumed pills on failure (classic submit chain)', () => {
  /**
   * 一个用例 = 真实 classic 先行脚本序 + 真实 persistent-input.js + 真实 ESM 交互域。
   *
   * 夹具语义（与 p2-thread-case 的分工一致）：
   * - 宿主能力桩（`updateQueueIndicator` / `_clearRecapForNewMessage` / 跟随与
   *   `renderAgentList` 等）生产由首屏后段 classic 与已迁 ESM 桥提供，本用例不测
   *   渲染副作用，按签名供桩；
   * - 观测面（toast / 会话引用 / slash 激活）在整图装载后经 `expose` 接管：
   *   交互域的静态依赖会把这些 window 协作面换成生产模块，夹具必须最后落位，
   *   否则断言看到的是别的实现的副作用。
   */
  async function submitQueuedInputInRealCase({ submitRejects }) {
    const restoredRefs = [];
    const restoredActivations = [];
    const toasts = [];
    const textarea = {
      value: '继续', dataset: { sessionKey: 'sk-1' }, isConnected: true, style: {}, scrollHeight: 40,
    };
    const logs = captureConsoleLogs();
    try {
      await withP2EsmCase(threadCaseOptions({
        label: submitRejects ? 'thread-command:fail' : 'thread-command:success',
        globals: {
          document: createDocumentStub({ 'input-persistent': textarea }),
          // 线程提交在发送请求之前渲染临时消息行，走与正式用户消息同一套
          // Markdown 渲染（真实 chat-renderer）：vendor 面替身与加载真实渲染器
          // 的用例同一形态，正文原样返回。
          marked: {
            Renderer,
            Parser: class { parse(tokens) { return tokens.map((token) => token.raw || '').join(''); } },
            lexer: (markdown) => [{ raw: String(markdown ?? '') }],
            parse: (markdown) => String(markdown ?? ''),
            setOptions() {},
          },
          ClawFW: { requestImmediatePoll() {} },
          _requestNotifyPermission() {},
          _sessionInputCache: {},
          _clearRecapForNewMessage() {},
          updateQueueIndicator() {},
          clearInterruptSuppression() {},
          _markAgentCallStartedForNotify() {},
          _agentCallActive: new Map(),
          beginFollowLatestEntryWindow() {},
          requestFollowLatest() {},
        },
        fetch: async (url) => {
          if (String(url).includes('/input') && submitRejects) {
            return { ok: false, status: 409, json: async () => ({ message: 'thread input unavailable' }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, deliveryAttempt: { delivered: 1 } }),
          };
        },
      }), async (c) => {
        prepareThreadClassicSandbox(c.sandbox, {
          getActiveThreadInputTarget: () => ({ threadId: 'wt-9' }),
          renderAgentList: () => {},
        });
        // 本用例在 async 体里装配 classic 相（不是 classic 回调），pending prep 不会
        // 被 withP2EsmCase 自动消费：这里显式消费一次——编排域（app-main）必须最先
        // 求值，否则后续 import 的宿主模块在求值期取不到 createXHost 工厂。
        await consumePendingClassicPrep();
        // 真实提交链：与生产同一份 persistent-input.js（P4 输入面批次起是 ESM）。
        const persistent = await c.load('public/src/modules/persistent-input.js');
        // 刷新引擎（P4 T3 起是 ESM）：交互域在**装载期**取它的窄宿主
        // createThreadStoreHost，必须先于 thread-store-domain 进入同一张图。
        await c.load('public/src/modules/thread-store.js');
        // 线程寻址目标与侧栏绘制是本用例的夹具面：引擎桥键在模块相注册，故覆盖
        // 放在引擎装载之后（classic 相的夹具会被同一访问器替换）。
        c.window.getActiveThreadInputTarget = () => ({ threadId: 'wt-9' });
        c.window.renderAgentList = () => {};
        const domain = await c.load('public/src/modules/thread-store-domain.js');
        assert.equal(typeof domain.submitThreadInput, 'function');
        assert.equal(c.read('typeof window.submitThreadInput'), 'function',
          '提交链经交互域桥键可解析到同一 ESM 实现');

        c.expose('ClawToast', { show: (value) => toasts.push(value) });
        c.expose('SessionReference', {
          peek: () => [],
          consume: () => [{ agentId: 'programming-helper', sessionId: 'session-7', title: '引用' }],
          restore: (refs) => restoredRefs.push(refs),
        });
        c.expose('ClawSlash', {
          takePrompts: () => ['skill.grill-me'],
          preparePrompts: (prompts, text) => ({ text, capabilityActivations: prompts }),
          restorePrompts: (refs) => restoredActivations.push(refs),
        });
        // 编排 owner：焦点 runtime 与切换代次（token 判定的两个输入）
        const orchestration = await c.load('public/src/modules/orchestration-state.js');
        orchestration.setCurrentRuntimeAgentId('rt-1');
        orchestration.setSwitchEpoch(0);
        // 会话视图 token 与判定都是真实实现（classic captureSessionViewToken +
        // ESM session-view-commit 策略）：焦点 runtime 已在上一段写入 owner，
        // 捕获到的是「视图仍归本会话」的真实 token，无需注入同形替身。
        // 立即轮询与线程刷新都是 fire-and-forget 副作用（轮询域 / 引擎异步链会活过
        // 本 case）：按「已受理」的空实现拦截，避免用例结束后的续体落到已拆掉的
        // 沙箱全局上。提交链本身（端点、载荷、引用归还）保持真实。
        c.window.ClawFW.requestImmediatePoll = () => {};
        c.window.refreshThreads = () => Promise.resolve();

        await persistent.submitQueuedInput();
      });
    } finally {
      logs.restore();
    }
    return { restoredRefs, restoredActivations, toasts, textarea, logs: logs.entries };
  }

  it('restores session references and activations when the thread delivery fails', async () => {
    const env = await submitQueuedInputInRealCase({ submitRejects: true });

    // 失败路径：引用与激活归还（P1 回归锁），输入保留
    assert.equal(env.restoredRefs.length, 1);
    assert.equal(env.restoredRefs[0].length, 1);
    assert.equal(env.restoredActivations.length, 1);
    assert.equal(env.textarea.value, '继续');
    assert.ok(env.toasts.some((t) => t.status === 'error'));

    // 失败来自真实 ESM submitThreadInput（不是注入的同形桩）：日志面必须正好一条。
    assert.equal(env.logs.length, 1, `unexpected console output: ${describeLogs(env.logs)}`);
    const [entry] = env.logs;
    assert.equal(entry.kind, 'error');
    assert.equal(String(entry.args[0]), '排队输入提交失败:');
    assert.equal(entry.args[1] instanceof Error, true);
    assert.equal(entry.args[1].message, 'thread input unavailable');
  });

  it('keeps references consumed (no restore) when the thread delivery succeeds', async () => {
    const env = await submitQueuedInputInRealCase({ submitRejects: false });

    assert.equal(env.restoredRefs.length, 0);
    assert.equal(env.restoredActivations.length, 0);
    assert.equal(env.textarea.value, '');
    assert.deepEqual(env.logs, [], `unexpected console output: ${describeLogs(env.logs)}`);
  });
});

describe('submitQueuedInput restores consumed attachments to the originating conversation when an independent Session send fails after navigation (classic submit chain)', () => {
  /**
   * 一个用例 = 真实 classic 先行脚本序 + 真实 persistent-input.js + 真实 ESM 交互域
   * + 真实 conversation-visit / 两个引用 picker。
   *
   * 场景：编程小助手对话 A 以独立 Session 形态打开（kind: 'session'，没有线程
   * 目标，发送走 user-turn 路径），输入框挂着一条会话引用、一条主题引用和一个
   * 技能激活。请求已发出（三类附件已被 consume）、响应未回时，用户导航到对话 B；
   * 随后服务端返回失败。
   *
   * 承诺（ADR-0064 决策 2：编辑状态属于对话）：归还写回**发起对话** A——此刻打开
   * 的 B 一个附件都不出现；切回 A 后三类附件都在；输入文本保留。只看「调用了
   * restore」不够：两个 picker 的 restore(refs, key) 在 key 缺省时落到此刻的
   * 当前会话，所以断言的是 picker 公开 peek 接口回读出来的桶内容。
   *
   * 夹具分工与上一组一致：document / toast / 线程刷新按签名供桩；slash 激活的
   * 观测面 ClawSlash 沿用桩，但记录收到的 key（它就是归还目标）；提交链、访问
   * 状态、两个 picker、activeReferenceKey 全部真实。
   */
  async function submitQueuedInputInSessionVisitCase() {
    const restoredActivations = [];
    const toasts = [];
    const userTurnCalls = [];
    const textarea = {
      value: '继续', dataset: { sessionKey: 'sk-1' }, isConnected: true, style: {}, scrollHeight: 40,
    };
    // fetch 桩在提交时才被调用，届时 async 体已把 conversation-visit 模块放进闭包。
    let visit = null;
    const logs = captureConsoleLogs();
    let opened = null;
    try {
      await withP2EsmCase(threadCaseOptions({
        label: 'thread-command:session-visit-fail',
        globals: {
          document: createDocumentStub({ 'input-persistent': textarea }),
          ClawFW: { requestImmediatePoll() {} },
          _requestNotifyPermission() {},
          _sessionInputCache: {},
          _clearRecapForNewMessage() {},
          updateQueueIndicator() {},
          clearInterruptSuppression() {},
          _markAgentCallStartedForNotify() {},
          _agentCallActive: new Map(),
          beginFollowLatestEntryWindow() {},
          requestFollowLatest() {},
        },
        fetch: async (url) => {
          if (!String(url).includes('/user-turn')) {
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
          }
          userTurnCalls.push(String(url));
          // 请求已带三类附件发出、响应未回：此刻用户导航到另一个对话。
          visit.selectEditableConversation({ agentId: 'programming-helper', sessionId: 'session-B' });
          return { ok: false, status: 409, json: async () => ({ error: 'user-turn unavailable' }) };
        },
      }), async (c) => {
        prepareThreadClassicSandbox(c.sandbox, { renderAgentList: () => {} });
        await consumePendingClassicPrep();
        c.sandbox.run('requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);');
        const persistent = await c.load('public/src/modules/persistent-input.js');
        await c.load('public/src/modules/thread-store.js');
        c.window.renderAgentList = () => {};
        // 引擎装载后不再覆盖 getActiveThreadInputTarget：用真实实现——独立 Session
        // 访问下它返回 null，提交链因此走 user-turn 路径而不是线程投递。
        visit = await c.load('public/src/modules/conversation-visit.js');
        const sessionPicker = await c.load('public/src/modules/session-reference-picker.js');
        const topicPicker = await c.load('public/src/modules/topic-reference-picker.js');
        const filePicker = await c.load('public/src/modules/file-reference-picker.js');
        c.expose('ClawToast', { show: (value) => toasts.push(value) });
        c.expose('ClawSlash', {
          takePrompts: () => ['skill.grill-me'],
          preparePrompts: (prompts, text) => ({ text, capabilityActivations: prompts }),
          restorePrompts: (refs, key) => restoredActivations.push({ refs, key }),
        });
        const orchestration = await c.load('public/src/modules/orchestration-state.js');
        orchestration.setCurrentRuntimeAgentId('rt-1');
        orchestration.setSwitchEpoch(0);
        c.window.ClawFW.requestImmediatePoll = () => {};
        c.window.refreshThreads = () => Promise.resolve();

        const visitA = visit.selectEditableConversation({ agentId: 'programming-helper', sessionId: 'session-A' });
        assert.equal(visitA.kind, 'session');
        assert.equal(sessionPicker.addSessionReference({ agentId: 'programming-helper', sessionId: 'session-X', title: '被引用的会话' }), true);
        assert.equal(topicPicker.addTopicReference({ topicId: 'topic-1', title: '被引用的主题' }), true);

        filePicker.restoreFileReferences([{ path: 'D:/fixture/src/main.js' }]);
        await persistent.submitQueuedInput();
        opened = { visit, sessionPicker, topicPicker, filePicker, visitA };
      });
    } finally {
      logs.restore();
    }
    return { restoredActivations, toasts, textarea, logs: logs.entries, userTurnCalls, ...opened };
  }

  it('returns references and activations to conversation A, not to the newly opened B', async () => {
    const env = await submitQueuedInputInSessionVisitCase();
    const { visit, sessionPicker, topicPicker, filePicker, visitA } = env;
    assert.deepEqual(filePicker.peekFileReferences(), []);

    // 前置：确实走了非线程 user-turn 路径，且响应前已导航到 B。
    assert.equal(env.userTurnCalls.length, 1, 'the send must take the user-turn route');
    assert.notEqual(visit.readConversationVisit()?.key, visitA.key, 'navigation to B must have happened before the failure');

    // 此刻打开的是 B：A 的附件一个都不能出现在这里。
    assert.deepEqual(topicPicker.peekTopicReferences(), [],
      'topic reference consumed in A must not be restored into the conversation open at failure time');
    assert.deepEqual(sessionPicker.peekSessionReferences(), [],
      'session reference consumed in A must not be restored into the conversation open at failure time');
    assert.equal(env.restoredActivations.length, 1);
    assert.equal(env.restoredActivations[0].key, visitA.key,
      'activation restore must be addressed to the originating conversation key');

    // 切回 A：三类附件都在原处，输入文本保留。
    visit.selectEditableConversation({ agentId: 'programming-helper', sessionId: 'session-A' });
    assert.deepEqual(topicPicker.peekTopicReferences().map((r) => r.topicId), ['topic-1']);
    assert.deepEqual(sessionPicker.peekSessionReferences().map((r) => r.sessionId), ['session-X']);
    assert.deepEqual(filePicker.peekFileReferences(), [{ path: 'D:/fixture/src/main.js' }]);
    assert.equal(env.textarea.value, '继续');
    assert.ok(env.toasts.some((t) => t.status === 'error'));

    // 失败来自注入的服务端错误：日志面必须正好一条。
    assert.equal(env.logs.length, 1, `unexpected console output: ${describeLogs(env.logs)}`);
    const [entry] = env.logs;
    assert.equal(entry.kind, 'error');
    assert.equal(String(entry.args[0]), '排队输入提交失败:');
    assert.equal(entry.args[1] instanceof Error, true);
    assert.equal(entry.args[1].message, 'user-turn unavailable');
  });
});
