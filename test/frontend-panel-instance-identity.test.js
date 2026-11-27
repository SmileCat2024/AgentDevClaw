/**
 * panel-instance-identity.js（ADR-0059 §4）——壳层的实例身份计算：
 *   - resolveBinding / isBindingDeclared：归属声明的读取与「是否显式声明」判定
 *     （实例登记步靠后者分流新登记表与存量旧路径）
 *   - currentWorkspaceScope / currentConversationScope：当前归属范围（有线程按
 *     线程，无线程退化为按会话；取不到当前对话没有对话级范围）
 *   - scopeKey / instanceKeyOf：实例身份键（三种范围互不冲突、同一范围稳定）
 *
 * 装载路线：真实 ESM import。线程事实经 window.getThreadForSession 桩注入
 * （身份模块对该键做 window 晚绑定——thread-store 的模块相带周期刷新计时器，
 * 静态 import 会把它们带进每条装载链，破坏 debug 域「用例零残留计时器」契约；
 * 生产里该键由 thread-store defineKey 成 window 访问器，指向同一份模块活绑定）。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs } from './helpers/esm-module-loader.js';

describe('panel-instance-identity', () => {
  let identity;
  let cleanupGlobals;
  const threadIndex = new Map(); // `${agentId}::${sessionId}` → threadId

  before(async () => {
    cleanupGlobals = installBrowserStubs({
      window: {
        KernelState: { defineKey() {}, claim() {} },
        getThreadForSession: (agentId, sessionId) => {
          const threadId = threadIndex.get(`${agentId}::${sessionId}`);
          return threadId ? { threadId } : null;
        },
      },
    });
    identity = await import('../public/src/modules/panel-instance-identity.js');
  });

  after(() => {
    cleanupGlobals();
  });

  /** 注入当前视图事实（身份模块只读 window 面）；缺席的字段保持缺席。 */
  function setHostFacts({ record, focused, view, runtimeId } = {}) {
    const win = globalThis.window;
    win.getCurrentHostAgentRecord = record ? () => record : undefined;
    win.focusedAgentId = focused ?? null;
    win.getCurrentSessionViewIdentity = view ? () => view : undefined;
    win.currentRuntimeAgentId = runtimeId ?? null;
  }

  /** 注入线程事实（写入 getThreadForSession 桩背后的索引）。 */
  function setThread(agentId, sessionId, threadId) {
    const key = `${agentId}::${sessionId}`;
    if (threadId) threadIndex.set(key, threadId);
    else threadIndex.delete(key);
  }

  // ── resolveBinding / isBindingDeclared ──────────────────────────

  it('resolveBinding：未声明按「对话级、跟随」返回缺省', () => {
    assert.deepEqual(identity.resolveBinding(undefined), { level: 'conversation', pin: false });
    assert.deepEqual(identity.resolveBinding({}), { level: 'conversation', pin: false });
    assert.deepEqual(identity.resolveBinding({ binding: null }), { level: 'conversation', pin: false });
    assert.deepEqual(identity.resolveBinding({ binding: 'workspace' }), { level: 'conversation', pin: false },
      '非法声明兜底为缺省（注册表入口已拦截，此处再兜一层）');
  });

  it('resolveBinding：三种显式声明各自返回归一化结果', () => {
    assert.deepEqual(identity.resolveBinding({ binding: { level: 'workspace' } }), { level: 'workspace', pin: false });
    assert.deepEqual(identity.resolveBinding({ binding: { level: 'conversation' } }), { level: 'conversation', pin: false });
    assert.deepEqual(identity.resolveBinding({ binding: { level: 'conversation', pin: true } }), { level: 'conversation', pin: true });
    // pin 只在对话级有意义（可固定是对话级的形态）：工作空间级写了也归一为 false
    assert.deepEqual(identity.resolveBinding({ binding: { level: 'workspace', pin: true } }), { level: 'workspace', pin: false });
  });

  it('isBindingDeclared：区分显式声明与未声明（登记步靠它分流）', () => {
    assert.equal(identity.isBindingDeclared(undefined), false);
    assert.equal(identity.isBindingDeclared({}), false);
    assert.equal(identity.isBindingDeclared({ binding: null }), false);
    assert.equal(identity.isBindingDeclared({ binding: { level: 'global' } }), false, 'global 预留档不算声明过');
    assert.equal(identity.isBindingDeclared({ binding: { level: 'conversation', pin: 'yes' } }), false);
    assert.equal(identity.isBindingDeclared({ binding: { level: 'workspace' } }), true);
    assert.equal(identity.isBindingDeclared({ binding: { level: 'conversation' } }), true);
    assert.equal(identity.isBindingDeclared({ binding: { level: 'conversation', pin: true } }), true);
  });

  // ── 当前归属范围 ────────────────────────────────────────────────

  it('currentConversationScope：有线程按线程，接续换代（换会话不换线程）不换范围', () => {
    setHostFacts({ record: { id: 'coder' }, view: { agentId: 'coder', sessionId: 'session-1' }, runtimeId: 'rt-1' });
    setThread('coder', 'session-1', 'wt-1');
    assert.deepEqual(identity.currentConversationScope(), {
      level: 'conversation', agentId: 'coder', threadId: 'wt-1', sessionId: 'session-1',
    });
    // 接续换代：新一代会话接在同一条线程上 → 线程 id 相同，范围身份不变
    setHostFacts({ record: { id: 'coder' }, view: { agentId: 'coder', sessionId: 'session-2' }, runtimeId: 'rt-2' });
    setThread('coder', 'session-2', 'wt-1');
    assert.deepEqual(identity.currentConversationScope(), {
      level: 'conversation', agentId: 'coder', threadId: 'wt-1', sessionId: 'session-2',
    });
  });

  it('currentConversationScope：无线程退化为按会话', () => {
    setHostFacts({ record: { id: 'programming-helper' }, view: { agentId: 'programming-helper', sessionId: 'session-9' }, runtimeId: 'rt-9' });
    assert.deepEqual(identity.currentConversationScope(), {
      level: 'conversation', agentId: 'programming-helper', threadId: '', sessionId: 'session-9',
    });
  });

  it('currentConversationScope：取不到当前工作空间或当前会话返回 null', () => {
    setHostFacts({});
    assert.equal(identity.currentConversationScope(), null, '没有当前对话就没有对话级范围');
    // 视图与宿主不一致（会话切换瞬态）时同样解析不出当前会话
    setHostFacts({ record: { id: 'coder' }, view: { agentId: 'other', sessionId: 'session-1' }, runtimeId: 'rt-1' });
    assert.equal(identity.currentConversationScope(), null);
  });

  it('currentWorkspaceScope：宿主记录优先、聚焦兜底，取不到返回 null', () => {
    setHostFacts({ record: { id: 'coder' } });
    assert.deepEqual(identity.currentWorkspaceScope(), { level: 'workspace', agentId: 'coder' });
    setHostFacts({ focused: 'memo' });
    assert.deepEqual(identity.currentWorkspaceScope(), { level: 'workspace', agentId: 'memo' });
    setHostFacts({});
    assert.equal(identity.currentWorkspaceScope(), null);
  });

  // ── 身份键 ──────────────────────────────────────────────────────

  it('scopeKey：工作空间、按线程、按会话三种范围键互不冲突', () => {
    const ws = identity.scopeKey({ level: 'workspace', agentId: 'coder' });
    const byThread = identity.scopeKey({ level: 'conversation', agentId: 'coder', threadId: 'wt-1', sessionId: 'session-1' });
    const bySession = identity.scopeKey({ level: 'conversation', agentId: 'coder', threadId: '', sessionId: 'session-1' });
    assert.equal(new Set([ws, byThread, bySession]).size, 3, '三种范围键互不相同');
    assert.equal(identity.scopeKey({ level: 'workspace', agentId: 'coder' }), ws, '同一范围重复计算稳定');
  });

  it('scopeKey：范围不完整（缺 agentId 或会话标识）返回 null', () => {
    assert.equal(identity.scopeKey(null), null);
    assert.equal(identity.scopeKey({ level: 'workspace' }), null);
    assert.equal(identity.scopeKey({ level: 'conversation', agentId: 'coder', threadId: '', sessionId: '' }), null);
    assert.equal(identity.scopeKey({ level: 'galaxy', agentId: 'coder' }), null, '未知级别没有键');
  });

  it('instanceKeyOf：同一输入稳定、单元或范围不同则不同，无法成键返回 null', () => {
    const scope = { level: 'conversation', agentId: 'coder', threadId: 'wt-1', sessionId: 'session-1' };
    const key = identity.instanceKeyOf('pet', scope);
    assert.equal(identity.instanceKeyOf('pet', { ...scope }), key, '同一范围重复计算稳定');
    assert.notEqual(identity.instanceKeyOf('files', scope), key, '不同单元不同身份');
    assert.notEqual(identity.instanceKeyOf('pet', { ...scope, threadId: 'wt-2' }), key, '不同范围不同身份');
    assert.equal(identity.instanceKeyOf('', scope), null);
    assert.equal(identity.instanceKeyOf('pet', null), null);
    assert.equal(identity.instanceKeyOf('pet', { level: 'conversation', agentId: 'coder' }), null);
  });
});
