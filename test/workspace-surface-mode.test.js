/**
 * workspace-surface-mode：聊天 / 工作空间表面判定与单元模式解析。
 *
 * 这些判定原先住在 app-ui.js，下层模块只能经 window 回取；下沉后它们由
 * workspace-surface-mode 具名导出。本文件跑真实模块图（不盖 window 替身：
 * 状态全部经 owner 模块的 setter 摆成用例要的形状），覆盖四类形状——它们
 * 一旦被「纯化」就会静默变红：
 *
 *   1. tabbed 单元停在 chat、但当前单元没有可进入的会话 → 查询把 tab 校正到
 *      被动态，且该单元不算聊天表面（工作空间滚动的分支不能被当聊天）。
 *   2. 待提交导航（会话已提交、runtime 尚未就绪）→ 允许进入聊天。
 *   3. 已打开的对话占据聊天表面：与 tab、runtime 存活状态无关——runtime 退役
 *      之后它仍然是聊天表面（这正是 runtime-not-found 时保留视图的前提）。
 *   4. 无 tab 的宿主面（`kind: "workspace"` 且非 agent-studio，含编程小助手 /
 *      memo）：活动 runtime 或待提交导航才是聊天，否则停在被动工作空间页。
 *
 * 校正语义（查询写 `currentWorkspaceTab`）是既有时序，本文件直接断言写入结果，
 * 不把查询当纯读来测。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const SURFACE = 'public/src/modules/workspace-surface-mode.js';

/**
 * 装好真实模块图，并按用例摆状态。
 *
 * 装载顺序有意如此：app-core 必须早于本模块（本模块静态 import 它的判定函数），
 * 状态写入一律放在整图装载之后——装载期接入的状态域访问器会按沙箱现值回写
 * owner，早写会被覆盖。
 */
async function withSurfaceShape(
  { agents, focusedId, tab = null, runtimeId = '', visit = null, pending = null },
  fn,
) {
  return withP2EsmCase({ globals: {} }, async (c) => {
    const core = await c.load('public/src/app-core.js');
    const surface = await c.load(SURFACE);
    const store = await c.load('public/src/modules/agent-store-state.js');
    const entry = await c.load('public/src/modules/render-entry-state.js');
    const orchestration = await c.load('public/src/modules/orchestration-state.js');
    const visits = await c.load('public/src/modules/conversation-visit.js');

    store.setAllAgents(agents);
    store.setFocusedAgentId(focusedId ?? '');
    store.setReadOnlyMode(false);
    entry.setCurrentWorkspaceTab(tab);
    entry.setUnitModePreferences({});
    orchestration.setCurrentRuntimeAgentId(runtimeId);
    orchestration.setPendingSessionNavigation(null);
    visits.closeConversationVisit();
    if (visit) visits.selectEditableConversation(visit);
    if (pending) core.beginPendingSessionNavigation(pending.agentId, pending.sessionId);

    return fn({ core, surface, store, entry, orchestration, visits });
  });
}

/**
 * tabbed 单元（走 ensureUnitMode 的 tabbed 分支）：`isTablessHostSurface` 为
 * 「kind=workspace 且非 agent-studio」，因此 tabbed 分支由 agent-studio 与
 * `kind: "agent"` 单元承载，这里取 agent-studio 的形状（入口 home + chat tab）。
 */
const TABBED_AGENT = {
  id: 'agent-studio',
  source: 'prebuilt',
  kind: 'workspace',
  ui: { entry: 'home', tabs: [{ id: 'home' }, { id: 'chat' }] },
  workspace_sessions: { sessions: [] },
};

/** tabless 宿主面：编程小助手的形状（kind=workspace，入口在项目页）。 */
const PH_AGENT = {
  id: 'programming-helper',
  source: 'prebuilt',
  kind: 'workspace',
  ui: { entry: 'sessions', tabs: [{ id: 'sessions' }, { id: 'chat' }] },
  workspace_sessions: { sessions: [] },
};

/** tabless 宿主面：memo 的形状（入口 home，没有 chat tab）。 */
const MEMO_AGENT = {
  id: 'memo',
  source: 'prebuilt',
  kind: 'workspace',
  ui: { entry: 'home', tabs: [{ id: 'home' }, { id: 'notes' }] },
};

describe('workspace-surface-mode: tabbed 单元的校正与判定', () => {
  it('corrects an enterable-impossible chat tab to the passive tab and stays off the chat surface', async () => {
    // 前置：tab 停在 chat，但该单元没有任何会话、也没有待提交导航。
    await withSurfaceShape({ agents: [TABBED_AGENT], focusedId: TABBED_AGENT.id, tab: 'chat' },
      ({ surface, entry }) => {
        assert.equal(surface.canEnterWorkspaceChat(TABBED_AGENT), false, '前置：chat 不可进入');

        assert.equal(surface.isChatSurfaceActive(TABBED_AGENT), false, '没有可进入的会话就不是聊天表面');
        assert.equal(entry.currentWorkspaceTab, 'home', '查询把不可进入的 chat 同步校正到被动态');

        // 工作空间滚动 / 阅读位置分支的前提是 shouldRenderWorkspaceSurface；它不能
        // 与聊天表面同时为真——否则滚动会被当成聊天阅读位置记录。
        assert.equal(surface.shouldRenderWorkspaceSurface(TABBED_AGENT), true);
      });
  });

  it('opens the chat surface when a session navigation is pending', async () => {
    await withSurfaceShape({
      agents: [TABBED_AGENT],
      focusedId: TABBED_AGENT.id,
      tab: 'chat',
      pending: { agentId: TABBED_AGENT.id, sessionId: 'session-a' },
    }, ({ surface, entry }) => {
      assert.equal(surface.canEnterWorkspaceChat(TABBED_AGENT), true, '待提交导航就是合法聊天目标');
      assert.equal(surface.isChatSurfaceActive(TABBED_AGENT), true, '待提交导航允许进入聊天');
      assert.equal(entry.currentWorkspaceTab, 'chat', '已选的 chat 不会被校正走');
      assert.equal(surface.shouldRenderWorkspaceSurface(TABBED_AGENT), false);
    });
  });

  it('respects an explicit passive tab while a navigation is pending', async () => {
    // 待提交导航只让 chat 变成可进入，不把用户从首页拽走。
    await withSurfaceShape({
      agents: [TABBED_AGENT],
      focusedId: TABBED_AGENT.id,
      tab: 'home',
      pending: { agentId: TABBED_AGENT.id, sessionId: 'session-a' },
    }, ({ surface, entry }) => {
      assert.equal(surface.isChatSurfaceActive(TABBED_AGENT), false);
      assert.equal(surface.shouldRenderWorkspaceSurface(TABBED_AGENT), true);
      assert.equal(entry.currentWorkspaceTab, 'home');
    });
  });

  it('a pending navigation for another unit does not open this unit\'s chat', async () => {
    await withSurfaceShape({
      agents: [TABBED_AGENT, MEMO_AGENT],
      focusedId: TABBED_AGENT.id,
      tab: 'home',
      pending: { agentId: MEMO_AGENT.id, sessionId: 'memo-s1' },
    }, ({ surface }) => {
      assert.equal(surface.canEnterWorkspaceChat(TABBED_AGENT), false);
      assert.equal(surface.isChatSurfaceActive(TABBED_AGENT), false);
    });
  });
});

describe('workspace-surface-mode: 已打开的对话占据聊天表面', () => {
  it('keeps the chat surface for the open conversation after its runtime retired', async () => {
    // runtime 退役（没有活动 runtime、单元也没有存活会话）之后，已打开的对话仍是
    // 聊天表面：runtime-not-found 时保留视图依赖这条判定。对话归属先于 tab /
    // runtime 判定，所以它同时覆盖 tabbed 与 tabless 两种宿主形状。
    await withSurfaceShape({
      agents: [PH_AGENT],
      focusedId: PH_AGENT.id,
      tab: 'chat',
      runtimeId: '',
      visit: { agentId: PH_AGENT.id, sessionId: 'session-a' },
    }, ({ surface, entry }) => {
      assert.equal(surface.canEnterWorkspaceChat(PH_AGENT), false, '前置：没有存活会话、也没有待提交导航');
      assert.equal(surface.isChatSurfaceActive(PH_AGENT), true);
      assert.equal(surface.shouldRenderWorkspaceSurface(PH_AGENT), false);
      assert.equal(entry.currentWorkspaceTab, 'chat', '对话占据表面时不因查询改写用户选的 tab');
    });
  });

  it('does not let one unit\'s open conversation claim another unit\'s surface', async () => {
    await withSurfaceShape({
      agents: [MEMO_AGENT, PH_AGENT],
      focusedId: MEMO_AGENT.id,
      visit: { agentId: PH_AGENT.id, sessionId: 'session-a' },
    }, ({ surface }) => {
      assert.equal(surface.isChatSurfaceActive(MEMO_AGENT), false);
      assert.equal(surface.shouldRenderWorkspaceSurface(MEMO_AGENT), true);
    });
  });
});

describe('workspace-surface-mode: tabless 宿主面', () => {
  it('stays on the passive workspace page without a runtime', async () => {
    // 无 tab 的宿主面没有「聊天 tab」可选：只有活动 runtime / 待提交导航才算聊天。
    await withSurfaceShape({ agents: [MEMO_AGENT], focusedId: MEMO_AGENT.id }, ({ surface, entry }) => {
      assert.equal(surface.isChatSurfaceActive(MEMO_AGENT), false);
      assert.equal(surface.shouldRenderWorkspaceSurface(MEMO_AGENT), true);
      // tab 由 ensureUnitMode 归位到被动态（入口页），不是由表面查询顺手写。
      assert.equal(surface.ensureUnitMode(MEMO_AGENT), 'home');
      assert.equal(entry.currentWorkspaceTab, 'home', 'tabless 宿主按被动态重置 tab');
    });
  });

  it('shows the chat surface while its runtime is alive', async () => {
    await withSurfaceShape({ agents: [MEMO_AGENT], focusedId: MEMO_AGENT.id, runtimeId: 'memo-runtime-1' },
      ({ surface, entry }) => {
        assert.equal(surface.isChatSurfaceActive(MEMO_AGENT), true);
        assert.equal(surface.shouldRenderWorkspaceSurface(MEMO_AGENT), false);
        // tab 归位发生在 ensureUnitMode（渲染入口每帧调用），表面查询本身只读。
        assert.equal(surface.ensureUnitMode(MEMO_AGENT), 'chat');
        assert.equal(entry.currentWorkspaceTab, 'chat', 'tabless 宿主在聊天态把 tab 记为 chat');
      });
  });

  it('treats a pending navigation as the chat surface before the runtime exists', async () => {
    await withSurfaceShape({
      agents: [PH_AGENT],
      focusedId: PH_AGENT.id,
      pending: { agentId: PH_AGENT.id, sessionId: 'session-a' },
    }, ({ surface }) => {
      assert.equal(surface.isChatSurfaceActive(PH_AGENT), true);
      assert.equal(surface.shouldRenderWorkspaceSurface(PH_AGENT), false);
    });
  });
});

describe('workspace-surface-mode: 单元缺席', () => {
  it('renders neither surface for a unit without ui metadata', async () => {
    const bare = { id: 'bare-host', source: 'child' };
    await withSurfaceShape({ agents: [bare], focusedId: bare.id }, ({ surface, entry }) => {
      assert.equal(surface.shouldRenderWorkspaceSurface(bare), false);
      assert.equal(surface.isChatSurfaceActive(bare), true);
      assert.equal(entry.currentWorkspaceTab, null, 'ui 缺席时查询把 tab 置空');
    });
  });
});
