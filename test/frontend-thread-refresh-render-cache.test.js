/**
 * thread-store 线程事实刷新 × 工作空间渲染缓存。
 *
 * 历史缺陷：refreshThreads 在线程清单内容变化（sig 变化）时先清空
 * lastRenderedWorkspaceHtml（连带清掉 PH 首页会话快照），再触发
 * renderCurrentMainView。首页投影一字未变也因缓存为空 + 快照缺失而判成
 * 「结构变化」——整页 innerHTML 重建，销毁正打开的目录 / 项目下拉与悬停
 * 子菜单。隔离实例 + Chromium 复现（.tmp/repro-ph-refresh.mjs 场景 B）：
 * 一次线程看板状态变化就让 .ph-dir-selector 的节点被换掉、open 态丢失。
 *
 * 修复后：线程事实变化照常触发侧栏与主视图重渲，由 renderCurrentMainView
 * 自己按现算 HTML 与缓存的比对决定「0 写入 / 就地更新 / 列表区局部刷新 /
 * 整页重建」——缓存与会话快照不被线程刷新提前作废。
 *
 * 装载路线：withThreadEngineCase（最小 classic 夹具 + 真实 ESM 引擎）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withThreadEngineCase } from './helpers/thread-engine.js';

describe('thread-store: thread fact refresh keeps the workspace render cache', () => {
  it('changed thread facts re-render main view + sidebar without clearing cache / snapshot', async () => {
    let threadsFetchCount = 0;
    let renderMainCalls = 0;
    let renderSidebarCalls = 0;
    await withThreadEngineCase({
      fixtures: {
        currentLanguage: 'zh',
        focusedAgentId: 'programming-helper',
        currentRuntimeAgentId: '',
        allAgents: [],
        getCurrentHostAgentRecord: () => null,
        renderAgentList() { renderSidebarCalls += 1; },
        renderCurrentMainView() { renderMainCalls += 1; },
        _lastRenderedChatSig: '',
        readOnlyMode: false,
      },
      fetch: async (url) => {
        if (!String(url).startsWith('/protoclaw/threads')) return { ok: false, status: 0, json: async () => ({}) };
        threadsFetchCount += 1;
        // 线程看板 idle → executing：清单内容（contentHash 对应的 payload）变化。
        return {
          ok: true,
          json: async () => ({
            threads: [{
              threadId: 'wt-1', agentId: 'programming-helper',
              headSessionId: 'session-1', sessionIds: ['session-1'],
              status: 'open', lifeState: threadsFetchCount > 1 ? 'executing' : 'idle',
            }],
          }),
        };
      },
    }, async ({ c, ctx }) => {
      const entryState = await c.load('public/src/modules/render-entry-state.js');
      await ctx.window.refreshThreads(true);
      assert.equal(threadsFetchCount, 1);
      assert.equal(renderMainCalls, 1, '首次线程事实落地触发一次重渲');

      // 停在 PH 首页的稳态：渲染缓存与首页会话快照已就位（就地更新裁决的输入）。
      const cachedHtml = '<div class="workspace-surface" data-probe="ph-home"></div>';
      const snapshot = { kind: 'ph-home', items: [{ id: 's-1', volatileSig: '[]' }] };
      entryState.setLastRenderedWorkspaceHtml(cachedHtml);
      entryState.setLastWorkspaceSessionSnapshot(snapshot);

      await ctx.window.refreshThreads(true);
      assert.equal(threadsFetchCount, 2);
      assert.equal(renderMainCalls, 2, '线程事实变化照常触发重渲');
      assert.equal(renderSidebarCalls, 2, '侧栏同频重渲');
      assert.equal(entryState.lastRenderedWorkspaceHtml, cachedHtml,
        '渲染缓存不被线程刷新清空（首页一字未变时由内容比对拦截整页重建）');
      assert.equal(entryState.lastWorkspaceSessionSnapshot, snapshot,
        '首页会话快照保留：就地更新 / 列表区局部刷新裁决仍可用');
    });
  });

  it('unchanged thread content short-circuits without rendering', async () => {
    let renderMainCalls = 0;
    let renderSidebarCalls = 0;
    await withThreadEngineCase({
      fixtures: {
        currentLanguage: 'zh',
        focusedAgentId: 'programming-helper',
        currentRuntimeAgentId: '',
        allAgents: [],
        getCurrentHostAgentRecord: () => null,
        renderAgentList() { renderSidebarCalls += 1; },
        renderCurrentMainView() { renderMainCalls += 1; },
        _lastRenderedChatSig: '',
        readOnlyMode: false,
      },
      fetch: async (url) => {
        if (!String(url).startsWith('/protoclaw/threads')) return { ok: false, status: 0, json: async () => ({}) };
        return {
          ok: true,
          json: async () => ({
            threads: [{
              threadId: 'wt-1', agentId: 'programming-helper',
              headSessionId: 'session-1', sessionIds: ['session-1'],
              status: 'open', lifeState: 'idle',
            }],
          }),
        };
      },
    }, async ({ c, ctx }) => {
      const entryState = await c.load('public/src/modules/render-entry-state.js');
      await ctx.window.refreshThreads(true);
      assert.equal(renderMainCalls, 1);

      const cachedHtml = '<div class="workspace-surface"></div>';
      entryState.setLastRenderedWorkspaceHtml(cachedHtml);
      entryState.setLastWorkspaceSessionSnapshot({ kind: 'ph-home', items: [] });

      await ctx.window.refreshThreads(true);
      assert.equal(renderMainCalls, 1, '相同线程事实不重渲');
      assert.equal(renderSidebarCalls, 1, '侧栏也不重渲');
      assert.equal(entryState.lastRenderedWorkspaceHtml, cachedHtml);
      assert.ok(entryState.lastWorkspaceSessionSnapshot);
    });
  });
});
