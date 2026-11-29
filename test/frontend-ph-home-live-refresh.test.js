/**
 * Tests for PH home in-place volatile updates — 工单 002（ph-home-live-update）。
 *
 * 行为规则（裁决点在 app-ui renderCurrentMainView 工作空间分支）：
 *   R1 条挂载即定型（见 frontend-chat-project-bar-pinned.test.js 的 settle 用例）；
 *   R2 仅易变字段变化 → 就地更新对应会话卡，不整页重建，渲染缓存推进为新 HTML；
 *   R3 结构变化（或裁决不成立）→ 回退整页重建。
 *
 * 覆盖验收 4.3 ①②③⑤（工单 002）与 R-C（工单 003）：
 *   ① 结构不变且仅易变字段变化 → 就地更新、不重建、缓存更新为新 HTML；
 *   ② 结构变化 → 裁决拒绝（调用方回退重建），重建采纳后快照如实推进；
 *   ③ 就地更新后再次渲染相同数据 → 投影逐字节相同 + diff 为空（app-ui 去重
 *      分支不进，0 写入）；
 *   ⑤ 所有失效点仍清空会话快照（setLastRenderedWorkspaceHtml 的每个写入）；
 *   ⑥ updatedAt 前移但组与排序不变（工单 003 R-C#1）→ 就地更新；
 *   ⑦ searchSig 变化 + 容器面板一致 → 就地更新；面板不一致 → 拒绝且容器
 *      零触碰、缓存不变（工单 003 R-C#2 容器一致性守卫）；
 *   ⑧ showLoading / selectLoading 写占位后缓存与快照为空（工单 003 R-C#3，
 *      真实 app-main 域）；
 *   ⑨ 数据未变而 searchSig 单独变化 → 零写入采纳，容器不写（工单 003，
 *      搜索态空窗轮询不重建）。
 *
 * 装载路线：withP2EsmCase 真实 import session-list-render 全图（含 app-core
 * classic 相提供的宿主工厂，夹具见 helpers/ph-home-esm-fixtures.js）；DOM 面用
 * 可解析 HTML 的最小节点树（applyPhHomeVolatileUpdates 要 parse 会话卡产物并
 * 在节点树上换易变尾部，纯字符串桩覆盖不了这条路径）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import {
  buildPhHomeCaseOptions,
  makePhAgent,
  PH_HOME_MODULES,
  APP_CORE_DOMAIN,
} from './helpers/ph-home-esm-fixtures.js';

const BLOCK = { description: 'Test workspace', sessionList: {} };

/** 同步渲染一轮 PH 首页投影（真实 session-list-render）。 */
function renderOnce(listMod, agent) {
  return listMod.renderWorkspaceSessionList(agent, BLOCK);
}

function findCardNode(container, sessionId) {
  return container.querySelector(
    '.workspace-history-item[data-prebuilt-session-id="' + sessionId + '"]'
    + '[data-prebuilt-session-agent-id="programming-helper"]');
}

describe('PH home in-place volatile updates (工单 002)', () => {
  it('① volatile-only change: in-place card swap, no rebuild, cache advanced to new HTML', async () => {
    const agent = makePhAgent();
    const { options } = buildPhHomeCaseOptions({ agent });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);
      const liveMod = await c.load(PH_HOME_MODULES.live);
      const { parseFragment } = await import('./helpers/ph-home-esm-fixtures.js');

      // 第一轮投影：真实 HTML + 缓存写入 + 快照采纳（整页重建路径的簿记顺序）。
      const html1 = renderOnce(listMod, agent);
      stateMod.setLastRenderedWorkspaceHtml(html1);
      recordMod.adoptPhHomeRenderRecord();
      const snapshot1 = stateMod.lastWorkspaceSessionSnapshot;
      assert.equal(snapshot1.kind, 'ph-home');
      assert.equal(snapshot1.items.length, 2);

      // 当前 DOM = 第一轮投影的解析树；记录卡节点身份（重建会换新节点）。
      const container = parseFragment(html1);
      const cardBefore = findCardNode(container, 's-prj-1');
      assert.ok(cardBefore, 'card exists in the parsed surface');

      // 后台对话落盘：仅改一条会话的预览（易变字段）。
      const session = agent.workspace_sessions.sessions.find((s) => s.id === 's-prj-1');
      session.preview = '后台落盘的新预览文本';

      const html2 = renderOnce(listMod, agent);
      assert.notEqual(html2, html1, 'projection reflects the new preview');
      assert.equal(
        liveMod.tryPhHomeVolatileUpdate(agent, html2, container), true,
        'volatile-only change must be applied in place');

      // 缓存推进为新 HTML（app-ui 去重从此拦截相同内容）。
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html2);
      // 卡节点身份不变（就地换尾部，不是整页重建）。
      const cardAfter = findCardNode(container, 's-prj-1');
      assert.equal(cardAfter, cardBefore, 'card node identity must survive an in-place update');
      assert.ok(cardAfter.textContent.includes('后台落盘的新预览文本'), 'fresh preview rendered');
      assert.ok(!cardAfter.textContent.includes('preview-two'), 'stale preview replaced');
      // 快照推进：结构签名不变、该条易变签名已更新（快照即本轮新记录）。
      const snapshot2 = stateMod.lastWorkspaceSessionSnapshot;
      assert.equal(snapshot2.structureSig, snapshot1.structureSig, 'structure unchanged');
      assert.notEqual(snapshot2.items[1].volatileSig, snapshot1.items[1].volatileSig,
        'volatile signature of the changed session advanced');
      assert.equal(snapshot2.items[0].volatileSig, snapshot1.items[0].volatileSig,
        'untouched session keeps its signature');
    });
  });

  it('③ re-render with identical data: byte-identical projection, empty diff, zero writes', async () => {
    const agent = makePhAgent();
    const { options } = buildPhHomeCaseOptions({ agent });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);
      const liveMod = await c.load(PH_HOME_MODULES.live);
      const { parseFragment } = await import('./helpers/ph-home-esm-fixtures.js');

      const html1 = renderOnce(listMod, agent);
      stateMod.setLastRenderedWorkspaceHtml(html1);
      recordMod.adoptPhHomeRenderRecord();
      const container = parseFragment(html1);

      // 数据未变再投影：HTML 逐字节相同（投影确定性），app-ui 去重分支不进入。
      const html2 = renderOnce(listMod, agent);
      assert.equal(html2, html1, 'unchanged data renders byte-identical HTML (dedupe hits)');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html2, 'cache already matches: zero writes');

      // 即便绕过去重强行裁决：diff 为空 → 拒绝就地更新、容器零触碰。
      assert.equal(liveMod.tryPhHomeVolatileUpdate(agent, html2, container), false,
        'empty diff must refuse the in-place update');
      assert.ok(container.querySelector('[data-prebuilt-session-id="s-prj-1"]'),
        'container untouched');

      // diff 纯函数的负例矩阵。
      const prev = stateMod.lastWorkspaceSessionSnapshot;
      const fresh = { ...prev, structureSig: prev.structureSig + 'x' };
      assert.equal(liveMod.diffPhHomeItems(prev, fresh), null, 'structure change → null');
      assert.equal(liveMod.diffPhHomeItems(prev, { ...fresh, structureSig: prev.structureSig, items: prev.items.slice(0, 1) }), null,
        'item count change → null');
      assert.equal(liveMod.diffPhHomeItems(null, prev), null, 'missing previous record → null');
      assert.equal(liveMod.diffPhHomeItems({ ...prev, kind: 'other' }, prev), null, 'non-ph-home record → null');
    });
  });

  it('② structure change: ruling refuses, fallback rebuild adopts the fresh snapshot', async () => {
    const agent = makePhAgent();
    const { options } = buildPhHomeCaseOptions({ agent });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);
      const liveMod = await c.load(PH_HOME_MODULES.live);
      const { parseFragment } = await import('./helpers/ph-home-esm-fixtures.js');

      const html1 = renderOnce(listMod, agent);
      stateMod.setLastRenderedWorkspaceHtml(html1);
      recordMod.adoptPhHomeRenderRecord();
      const snapshot1 = stateMod.lastWorkspaceSessionSnapshot;
      const container = parseFragment(html1);
      let rebuildWrites = 0;

      // 结构变化：updatedAt 换位 → 列表顺序变化（分区/排序属结构面）。
      const sessions = agent.workspace_sessions.sessions;
      sessions[1].updatedAt = '2026-11-18T00:00:00Z';
      const html2 = renderOnce(listMod, agent);
      assert.equal(liveMod.tryPhHomeVolatileUpdate(agent, html2, container), false,
        'structure change must refuse the in-place update');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html1, 'ruling leaves the cache untouched');

      // R3 回退：整页重建（app-ui 语义）→ 写容器 + 缓存推进 + 快照采纳。
      rebuildWrites += 1;
      stateMod.setLastRenderedWorkspaceHtml(html2);
      recordMod.adoptPhHomeRenderRecord();
      const snapshot2 = stateMod.lastWorkspaceSessionSnapshot;
      assert.equal(snapshot2.kind, 'ph-home');
      assert.notEqual(snapshot2.structureSig, snapshot1.structureSig, 'structure signature advanced');
      assert.equal(snapshot2.items.length, 2);

      // 结构变化的另一形态：会话消失（列表少一条）。
      sessions.splice(1, 1);
      const html3 = renderOnce(listMod, agent);
      assert.equal(liveMod.tryPhHomeVolatileUpdate(agent, html3, parseFragment(html2)), false,
        'session removal is a structure change');
      rebuildWrites += 1;
      stateMod.setLastRenderedWorkspaceHtml(html3);
      recordMod.adoptPhHomeRenderRecord();
      assert.equal(stateMod.lastWorkspaceSessionSnapshot.items.length, 1);
      assert.equal(rebuildWrites, 2, 'each structural change took exactly one full rebuild');
    });
  });

  it('⑤ every cache invalidation clears the session snapshot', async () => {
    const agent = makePhAgent();
    const { options } = buildPhHomeCaseOptions({ agent });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);

      const html1 = renderOnce(listMod, agent);
      stateMod.setLastRenderedWorkspaceHtml(html1);
      recordMod.adoptPhHomeRenderRecord();
      assert.ok(stateMod.lastWorkspaceSessionSnapshot, 'snapshot adopted after a PH render');

      // 失效点 1：显式清空（切空间 / 表面重置语义）。
      stateMod.setLastRenderedWorkspaceHtml('');
      assert.equal(stateMod.lastWorkspaceSessionSnapshot, null, 'clear → snapshot invalidated');

      // 失效点 2：写入新值（整页重建 / 就地更新推进语义）。
      recordMod.adoptPhHomeRenderRecord(); // 记录槽为空 → 采纳 null（保守清快照）
      assert.equal(stateMod.lastWorkspaceSessionSnapshot, null, 'adopting a non-PH render clears the snapshot');
      stateMod.setLastRenderedWorkspaceHtml(html1);
      const live = stateMod.lastWorkspaceSessionSnapshot;
      assert.equal(live, null, 'cache write alone must not resurrect a snapshot');

      // 失效点 3：重渲染 + 采纳后再次清空（幂等）。
      renderOnce(listMod, agent);
      recordMod.adoptPhHomeRenderRecord();
      assert.ok(stateMod.lastWorkspaceSessionSnapshot, 'snapshot adopted again');
      stateMod.setLastRenderedWorkspaceHtml(html1);
      assert.equal(stateMod.lastWorkspaceSessionSnapshot, null, 'invalidation is idempotent');
    });
  });

  it('⑥ updatedAt advances within the same group and order: in-place update (工单 003 R-C#1)', async () => {
    const agent = makePhAgent();
    const { options } = buildPhHomeCaseOptions({ agent });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);
      const liveMod = await c.load(PH_HOME_MODULES.live);
      const { parseFragment } = await import('./helpers/ph-home-esm-fixtures.js');

      const html1 = renderOnce(listMod, agent);
      stateMod.setLastRenderedWorkspaceHtml(html1);
      recordMod.adoptPhHomeRenderRecord();
      const snapshot1 = stateMod.lastWorkspaceSessionSnapshot;
      const container = parseFragment(html1);
      const cardBefore = findCardNode(container, 's-dir-1');

      // 目标已在列表首位：updatedAt 前移一天（仍是「更早」组、仍排第一），
      // 排序面不变化 —— 这正是「后台对话刚落盘」的数据形态。
      const session = agent.workspace_sessions.sessions.find((s) => s.id === 's-dir-1');
      session.updatedAt = '2026-11-18T00:00:00Z';

      const html2 = renderOnce(listMod, agent);
      assert.notEqual(html2, html1, 'displayed date reflects the new updatedAt');
      assert.equal(
        liveMod.tryPhHomeVolatileUpdate(agent, html2, container), true,
        'in-group updatedAt bump must stay in-place');
      assert.equal(stateMod.lastWorkspaceSessionSnapshot.structureSig, snapshot1.structureSig,
        'group/order unchanged: structure signature identical');
      assert.equal(findCardNode(container, 's-dir-1'), cardBefore, 'card node identity preserved');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html2, 'cache advanced to new HTML');
    });
  });

  it('⑦ searchSig difference with a consistent panel stays in place; a diverged panel refuses (工单 003 R-C#2)', async () => {
    const agent = makePhAgent();
    const { options, document } = buildPhHomeCaseOptions({ agent });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);
      const liveMod = await c.load(PH_HOME_MODULES.live);
      const sessionUiMod = await c.load(PH_HOME_MODULES.phSessionUi);
      const { parseFragment } = await import('./helpers/ph-home-esm-fixtures.js');

      const html1 = renderOnce(listMod, agent);
      stateMod.setLastRenderedWorkspaceHtml(html1);
      recordMod.adoptPhHomeRenderRecord();
      const container = parseFragment(html1);
      const cardBefore = findCardNode(container, 's-dir-1');

      // 搜索面板内容不随查询词变化（结果/状态来自 _phSearch），稳态下
      // DOM 局部更新链与整页投影用同一构造函数 → 面板逐字节一致。
      const syncSearchPanel = (html) => {
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        const freshPanel = tpl.content.querySelector('.ph-search-panel');
        container.querySelector('.ph-search-panel').innerHTML = freshPanel.innerHTML;
      };

      // 阶段 A：输入搜索词（DOM 局部更新链已重写容器面板）+ 一份数据更新
      // → searchSig 变了，但守卫通过 → 就地更新，焦点所在的输入框不被重建。
      sessionUiMod.phSessionUi.phSearchQuery = 'perf';
      const session = agent.workspace_sessions.sessions.find((s) => s.id === 's-dir-1');
      session.preview = '搜索期间落盘的预览';
      const html2 = renderOnce(listMod, agent);
      assert.notEqual(html2, html1);
      syncSearchPanel(html2);
      assert.equal(
        liveMod.tryPhHomeVolatileUpdate(agent, html2, container), true,
        'searchSig change alone must not force a rebuild');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html2, 'cache advanced only with a consistent panel');
      assert.equal(findCardNode(container, 's-dir-1'), cardBefore, 'input keeps focus: card nodes survive');

      // 阶段 B：容器面板被改写到与投影不一致（模拟竞态/漂移）→ 守卫拒绝，
      // 容器零触碰、缓存不变，记录留在槽内供回退重建采纳。
      container.querySelector('.ph-search-panel').innerHTML = '<div class="ph-search-status">stale panel</div>';
      sessionUiMod.phSessionUi.phSearchQuery = 'perf two';
      session.preview = '又一份落盘预览';
      const html3 = renderOnce(listMod, agent);
      assert.equal(
        liveMod.tryPhHomeVolatileUpdate(agent, html3, container), false,
        'diverged panel must refuse the in-place update');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html2, 'cache untouched on refusal');
      assert.equal(container.querySelector('.ph-search-panel').innerHTML,
        '<div class="ph-search-status">stale panel</div>', 'container untouched');
      assert.equal(findCardNode(container, 's-dir-1'), cardBefore, 'no card swap happened');
      assert.ok(recordMod.peekPhHomeProjectionRecord(), 'record stays for the fallback rebuild to adopt');
      // 回退重建（app-ui 语义）：写容器 + 缓存推进 + 快照采纳，自愈到一致。
      stateMod.setLastRenderedWorkspaceHtml(html3);
      recordMod.adoptPhHomeRenderRecord();
      assert.equal(stateMod.lastWorkspaceSessionSnapshot.searchSig,
        JSON.stringify('perf two'), 'adopted snapshot carries the fresh searchSig');
    });
  });

  it('⑨ search-only change with unchanged data: zero-write adoption, container untouched (工单 003)', async () => {
    const agent = makePhAgent();
    const { options, document } = buildPhHomeCaseOptions({ agent });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);
      const liveMod = await c.load(PH_HOME_MODULES.live);
      const sessionUiMod = await c.load(PH_HOME_MODULES.phSessionUi);
      const { parseFragment } = await import('./helpers/ph-home-esm-fixtures.js');

      const html1 = renderOnce(listMod, agent);
      stateMod.setLastRenderedWorkspaceHtml(html1);
      recordMod.adoptPhHomeRenderRecord();
      const container = parseFragment(html1);
      const cardBefore = findCardNode(container, 's-dir-1');

      // 输入搜索词（DOM 局部更新链同步容器面板）后的空窗轮询：数据未变，
      // 只有 searchSig 变化 → 零写入采纳，不整页重建（否则抢走搜索框焦点）。
      sessionUiMod.phSessionUi.phSearchQuery = 'perf';
      const html2 = renderOnce(listMod, agent);
      assert.notEqual(html2, html1, 'projection reflects the query');
      const tpl = document.createElement('template');
      tpl.innerHTML = html2;
      container.querySelector('.ph-search-panel').innerHTML = tpl.content.querySelector('.ph-search-panel').innerHTML;

      assert.equal(
        liveMod.tryPhHomeVolatileUpdate(agent, html2, container), true,
        'search-only change must be adopted without a rebuild');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html2, 'cache advanced with zero container writes');
      assert.equal(stateMod.lastWorkspaceSessionSnapshot.searchSig, JSON.stringify('perf'),
        'snapshot adopted with the fresh searchSig');
      assert.equal(findCardNode(container, 's-dir-1'), cardBefore, 'container untouched: focus survives');
      assert.equal(recordMod.peekPhHomeProjectionRecord(), null, 'record consumed by the adoption');

      // 面板不一致时零写入采纳也拒绝（链没同步的异常时序 → 回退重建自愈）。
      sessionUiMod.phSessionUi.phSearchQuery = 'perf two';
      const html3 = renderOnce(listMod, agent);
      container.querySelector('.ph-search-panel').innerHTML = '<div class="ph-search-status">stale</div>';
      assert.equal(
        liveMod.tryPhHomeVolatileUpdate(agent, html3, container), false,
        'diverged panel refuses even the zero-write adoption');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, html2, 'cache untouched');

      // sortMode 留在结构面（工单 003 修正）：排序切换两次 = 两次诚实重建
      // （验收 O5=2；排序按钮标签只由整页投影渲染，零写入采纳会让它卡死）。
      stateMod.setLastRenderedWorkspaceHtml(html3);
      recordMod.adoptPhHomeRenderRecord();
      const toggleContainer = parseFragment(html3);
      sessionUiMod.phSessionUi.phSessionSortMode = 'createdAt';
      const html4 = renderOnce(listMod, agent);
      assert.equal(
        liveMod.tryPhHomeVolatileUpdate(agent, html4, toggleContainer), false,
        'sort-mode change is a structure change: no zero-write adoption');
      stateMod.setLastRenderedWorkspaceHtml(html4);
      recordMod.adoptPhHomeRenderRecord();
      sessionUiMod.phSessionUi.phSessionSortMode = 'updatedAt';
      renderOnce(listMod, agent);
      assert.notEqual(recordMod.peekPhHomeProjectionRecord().structureSig,
        stateMod.lastWorkspaceSessionSnapshot.structureSig,
        'second toggle changes the structure signature again (O5 = 2 rebuilds)');
    });
  });

  it('⑧ showLoading / selectLoading invalidate the render cache and snapshot (工单 003 R-C#3)', async () => {
    const agent = makePhAgent();
    const { options, document } = buildPhHomeCaseOptions({
      agent,
      esmModules: [...APP_CORE_DOMAIN, PH_HOME_MODULES.main],
    });
    await withP2EsmCase(options, async (c) => {
      const listMod = await c.load(PH_HOME_MODULES.list);
      const recordMod = await c.load(PH_HOME_MODULES.record);
      const stateMod = await c.load(PH_HOME_MODULES.renderState);
      const mainMod = await c.load(PH_HOME_MODULES.main);

      const seed = () => {
        const html1 = renderOnce(listMod, agent);
        stateMod.setLastRenderedWorkspaceHtml(html1);
        recordMod.adoptPhHomeRenderRecord();
        assert.ok(stateMod.lastWorkspaceSessionSnapshot, 'precondition: cache and snapshot populated');
      };

      // 入口工厂的加载占位（工单 003 R-B 第一处）。工厂经 bridgeApi 暴露
      // （window.createWorkspaceEntryHost 的模块侧真身）。
      seed();
      mainMod.bridgeApi.createWorkspaceEntryHost().showLoading();
      assert.equal(stateMod.lastRenderedWorkspaceHtml, '', 'showLoading clears the render cache');
      assert.equal(stateMod.lastWorkspaceSessionSnapshot, null, 'showLoading clears the session snapshot');
      assert.ok(document.root.innerHTML.includes('加载中'), 'placeholder written to the container');

      // 会话导航工厂的加载占位（排查新发现的第二处，同一类绕过）。
      seed();
      mainMod.bridgeApi.createWorkspaceSessionNavigationHost().selectLoading('programming-helper');
      assert.equal(stateMod.lastRenderedWorkspaceHtml, '', 'selectLoading clears the render cache');
      assert.equal(stateMod.lastWorkspaceSessionSnapshot, null, 'selectLoading clears the session snapshot');
    });
  });
});
