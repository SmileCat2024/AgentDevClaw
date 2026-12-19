/**
 * 权威事实驱动的对话区退场（thread-store）：
 *
 * 本地点击（归档 / 删除 / 关闭）的退场由操作意图在提交瞬间完成，见
 * frontend-sidebar-close-delete.test.js R5。本文件锁住另一条路径：对话的归档 /
 * 关闭 / 删除是由其他客户端、通知入口或系统事务写下的权威事实时，左栏与首页
 * 列表随事实刷新而收敛，对话区也必须随同一个线程事实刷新点离开——否则主视图
 * 停在旧内容上、输入已发不出去。
 *
 * 装载路线同 frontend-thread-rebind-recovery：withP2EsmCase 每用例一张真实 ESM
 * 图（thread-store 模块级 _seenThreadIds 不跨用例），沙箱只提供最小状态桥。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { IDENTITY_DOMAIN, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

const THREAD_ENGINE = 'public/src/modules/thread-store.js';

const STATE_DOMAINS = {
  allAgents: 'agent-store',
  focusedAgentId: 'agent-store',
  readOnlyMode: 'agent-store',
  currentRuntimeAgentId: 'orchestration',
  _lastRenderedChatSig: 'render-entry',
  lastRenderedWorkspaceHtml: 'render-entry',
};

const PH = 'programming-helper';

const activeThread = (threadId = 'wt-1', agentId = PH) => ({
  threadId, agentId, status: 'open', lifeState: 'idle',
  headSessionId: 'session-1', sessionIds: ['session-1'],
});

const archivedThread = (threadId = 'wt-1', agentId = PH) => ({
  ...activeThread(threadId, agentId), lifeState: 'archived', archivedAt: 1700000000000,
});

/**
 * 一个用例 = 最小经典状态桥 + 真实 ESM 图。`state.threads` 可在用例中途改，
 * 下一次 refreshThreads 拉到的是新权威事实（模拟 SSE 强制刷新 / 20s 轮询）。
 */
async function withThreadFactCase({ threads = [], readOnlyTarget = null, hostId = PH } = {}, probe) {
  const state = {
    threads,
    readOnlyTarget,
    exits: [],
    toasts: [],
    onExit: null,
  };
  return withP2EsmCase({
    label: 'conversation-fact-exit',
    classic: (sandbox) => {
      for (const [key, domain] of Object.entries(STATE_DOMAINS)) {
        sandbox.KernelState.defineKey(domain, key, sandbox[key]);
      }
      prepareEsmModules(sandbox, [...IDENTITY_DOMAIN, ...SESSION_VIEW_DOMAIN]);
    },
    globals: {
      currentLanguage: 'zh',
      focusedAgentId: hostId,
      currentRuntimeAgentId: 'runtime-1',
      allAgents: [],
      getCurrentHostAgentRecord: () => ({ id: hostId, active_workspace_session_id: 'session-1' }),
      loadAgents: async () => {},
      loadAgentData: async () => {},
      saveCurrentRuntimeToCache() {},
      _storeVisibleSessionInputDraft() {},
      resetRuntimeStatusForSwitch() {},
      renderAgentList() {},
      renderCurrentMainView() {},
      _lastRenderedChatSig: '',
      readOnlyMode: false,
      updateQueueIndicator() {},
      getReadOnlySessionTarget: () => state.readOnlyTarget,
      selectWorkspaceSurface: (agentId) => {
        state.exits.push(agentId);
        state.onExit?.(agentId);
      },
      ClawToast: { show: (opts) => state.toasts.push(opts), dismiss() {} },
      fetch: async (url) => {
        if (String(url).startsWith('/protoclaw/threads')) {
          return { ok: true, json: async () => ({ ok: true, threads: state.threads }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
  }, async (c) => {
    const engine = await c.load(THREAD_ENGINE);
    const visit = await c.load('public/src/modules/conversation-visit.js');
    const identity = await c.load('public/src/modules/identity.js');
    const sessionView = await c.load('public/src/modules/session-view-state.js');
    return probe({ c, ctx: c.window, engine, visit, identity, sessionView, state });
  });
}

describe('thread-store: authoritative thread facts leave the displayed conversation', () => {
  it('a visit on an archived thread exits to the workspace home at the fact refresh', async () => {
    await withThreadFactCase({ threads: [archivedThread()] }, async ({ ctx, visit, state }) => {
      visit.selectEditableConversation({ agentId: PH, sessionId: 'session-1', threadId: 'wt-1' });
      state.onExit = () => visit.closeConversationVisit();
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, [PH], 'left the archived conversation');
      assert.equal(visit.readConversationVisit(), null, 'the visit is closed by the exit');
      assert.equal(state.toasts.length, 1);
      assert.match(state.toasts[0].title, /已归档/);
    });
  });

  it('an active thread keeps the conversation open', async () => {
    await withThreadFactCase({ threads: [activeThread()] }, async ({ ctx, visit, state }) => {
      visit.selectEditableConversation({ agentId: PH, sessionId: 'session-1', threadId: 'wt-1' });
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, []);
      assert.equal(visit.readConversationVisit()?.threadId, 'wt-1');
    });
  });

  it('a thread that disappears from the authoritative list after being seen is deleted', async () => {
    await withThreadFactCase({ threads: [activeThread()] }, async ({ ctx, visit, state }) => {
      visit.selectEditableConversation({ agentId: PH, sessionId: 'session-1', threadId: 'wt-1' });
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, [], 'seen and active: no exit yet');
      state.threads = [];
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, [PH], 'deleted thread leaves the conversation');
      assert.match(state.toasts.at(-1).title, /已删除/);
    });
  });

  it('a never-seen thread missing from the first snapshot is not mistaken for deletion', async () => {
    await withThreadFactCase({ threads: [] }, async ({ ctx, visit, state }) => {
      visit.selectEditableConversation({ agentId: PH, sessionId: 'session-1', threadId: 'wt-new' });
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, [], 'initial load before the thread appears must not eject the visit');
    });
  });

  it('the legacy thread browse state exits when the viewed thread is closed', async () => {
    const closed = { ...activeThread('wt-1', 'coder'), status: 'closed', lifeState: 'closed' };
    await withThreadFactCase({ threads: [closed], hostId: 'coder' }, async ({ ctx, identity, sessionView, state }) => {
      identity.setViewerSessionBinding('runtime-1', 'session-1');
      sessionView.applySessionViewPatch({ identity: { agentId: 'coder', sessionId: 'session-1' } });
      ctx.ClawThreads.activeConversation = {
        agentId: 'coder', threadId: 'wt-1', sessionId: 'session-1',
        runtimeId: 'runtime-1', wasHead: true,
      };
      state.onExit = () => { ctx.ClawThreads.activeConversation = null; };
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, ['coder']);
      assert.equal(ctx.ClawThreads.activeConversation, null, 'stale browse state cleared');
      assert.match(state.toasts.at(-1).title, /已关闭/);
    });
  });

  it('an archived read-only view stays while the thread is still archived', async () => {
    const readOnlyTarget = { agentId: PH, sessionId: 'session-1', threadId: 'wt-1', archived: true };
    await withThreadFactCase({ threads: [archivedThread()], readOnlyTarget }, async ({ ctx, state }) => {
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, [], 'still archived: the frozen view keeps its premise');
    });
  });

  it('an archived read-only view exits once the thread is unarchived', async () => {
    const readOnlyTarget = { agentId: PH, sessionId: 'session-1', threadId: 'wt-1', archived: true };
    await withThreadFactCase({ threads: [activeThread()], readOnlyTarget }, async ({ ctx, state }) => {
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, [PH], 'unarchived thread invalidates the read-only premise');
      assert.match(state.toasts.at(-1).title, /已取消归档/);
    });
  });

  it('an archived read-only view exits when the thread is deleted', async () => {
    const readOnlyTarget = { agentId: PH, sessionId: 'session-1', threadId: 'wt-1', archived: true };
    await withThreadFactCase({ threads: [archivedThread()], readOnlyTarget }, async ({ ctx, state }) => {
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, []);
      state.threads = [];
      await ctx.refreshThreads(true);
      assert.deepEqual(state.exits, [PH]);
      assert.match(state.toasts.at(-1).title, /已删除/);
    });
  });
});
