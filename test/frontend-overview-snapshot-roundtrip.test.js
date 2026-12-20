/**
 * Round-trip tests for the overview snapshot normalization + context bar
 * model-field pipeline.
 *
 * Locks down the invariant that agent-injected model fields
 * (modelName, presetName, thinkingEffort, contextLength, compressRatio)
 * flow through the entire frontend pipeline without being silently dropped:
 *
 *   Agent.buildOverviewSnapshot()
 *     → API → setCurrentOverviewSnapshot() → normalizeOverviewSnapshot()
 *     → currentOverviewSnapshot
 *     → readCurrentSessionViewState().overview
 *     → updateChatContextBar() reads overview.contextLength / compressRatio
 *
 * Historically contextLength/compressRatio were never emitted by
 * buildOverviewSnapshot(), so the context bar relied on a session-metadata
 * side-channel that doesn't update on model hot-swap. These tests guard the
 * real-time overview path so the two values stay in sync with modelName.
 *
 * 装载路线（P2 测试改造 + P4 L1）：overview-data / chat-context-bar 均已迁 ESM
 * → withP2EsmCase + 真实 import（classic 侧先跑 action-dispatcher / app-core /
 * session-view-state 真实 bootstrap，它们的宿主工厂与
 * normalizeSessionModelState 在装载期被取用）；session-view-state 仍 classic →
 * 照旧 loadSource，overview 经真实 applySessionViewPatch 提交（不再替换
 * readCurrentSessionViewState）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

const OVERVIEW_DATA = 'public/src/modules/overview-data.js';

/** overview-data / session-view-state 的 classic 前置（生产装载顺序）。 */
const CLASSIC_STACK = [
  'public/src/modules/action-dispatcher.js',
  // session-view-state 自 P4 T2 起是 ESM：由 prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN)
  // / prepareClassicSandbox 在模块相装载，classic 链里不再有它。
];

/** vendor 解析器 / 高亮库：markdown-utils 求值期构造 Renderer，渲染期查 hljs。 */
const VENDOR_STUBS = {
  marked: { Renderer: class { constructor() {} }, setOptions() {}, parse: () => '' },
  hljs: { getLanguage: () => null, highlight: () => ({ value: '' }) },
};

function loadOverviewDataCase(probe) {
  return withP2EsmCase({
    classic: (sandbox) => {
      for (const file of CLASSIC_STACK) sandbox.loadSource(file);
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
    },
    globals: VENDOR_STUBS,
  }, async (c) => {
    const mod = await c.load(OVERVIEW_DATA);
    return probe(mod, c);
  });
}

/**
 * 装载真实 chat-context-bar（classic）与它的 overview 来源：overview 经真实
 * applySessionViewPatch 提交进会话视图状态，context bar 从默认参数读出来。
 * 宿主面（视图环境、agent 记录、视口通知）经 window 注入——这些正是
 * chat-context-bar 的 classic 依赖面。
 */
function loadContextBarCase({ overview, agent }, probe) {
  return withP2EsmCase({
    classic: (sandbox) => {
      sandbox.setTimeout = () => 0;   // 抑制 _initCcbPopup / _initTitlePopup 的定时器
      for (const file of CLASSIC_STACK) sandbox.loadSource(file);
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      sandbox.followLatestEnabled = false;
      sandbox.container = { scrollTop: 0 };
      sandbox.getRuntimeAwareAgentRecord = () => agent;
      sandbox.notifyChatViewportMutation = () => {};
      prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
    },
    globals: VENDOR_STUBS,
  }, async (c) => {
    // 视图 patch 走会话视图桥键（模块相才有）：classic 回调里调不到。
    c.sandbox.applySessionViewPatch({ overview });
    // chat-context-bar 已迁 ESM（P4 L1）：模块相装载，classic 侧经桥键调用同名入口。
    const contextBar = await c.load('public/src/modules/chat-context-bar.js');
    return probe(c, contextBar);
  });
}

// ── usageStats 计时（首字 / 速度）透传 + 弹层展示 ──────────

describe('overview 用量计时透传与上下文条弹层', () => {
  const TIMING = {
    requests: 2,
    requestMs: 5000,
    ttftMs: 1300,
    ttftRequests: 2,
    outputTokens: 250,
  };
  const LAST_TIMING = {
    requestStartedAt: 10000,
    firstTokenAt: 10800,
    firstTokenKind: 'thinking',
    firstSegmentEndAt: 11000,
    firstSegmentChars: 200,
    streamChars: 400,
    streamSegments: 2,
    completedAt: 12300,
  };

  it('normalizeOverviewSnapshot 保留合法计时，非法值归零 / null', async () => {
    await loadOverviewDataCase((overview) => {
      const out = overview.normalizeOverviewSnapshot({
        usageStats: {
          totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          calls: [],
          totalRequests: 2,
          totalCacheHitRequests: 0,
          lastRequestUsage: { inputTokens: 10, outputTokens: 100, reasoningTokens: 40 },
          timing: TIMING,
          lastRequestTiming: LAST_TIMING,
        },
      });
      assert.deepEqual(out.usageStats.timing, TIMING);
      assert.equal(out.usageStats.lastRequestTiming.firstTokenKind, 'thinking');
      assert.equal(out.usageStats.lastRequestTiming.completedAt, 12300);
      // 分段字段随白名单透传（速度估算依赖它们）
      assert.deepEqual(
        {
          streamSegments: out.usageStats.lastRequestTiming.streamSegments,
          firstSegmentEndAt: out.usageStats.lastRequestTiming.firstSegmentEndAt,
          firstSegmentChars: out.usageStats.lastRequestTiming.firstSegmentChars,
          streamChars: out.usageStats.lastRequestTiming.streamChars,
        },
        { streamSegments: 2, firstSegmentEndAt: 11000, firstSegmentChars: 200, streamChars: 400 },
      );

      const invalid = overview.normalizeOverviewSnapshot({ usageStats: { timing: { requests: 'x' }, lastRequestTiming: { requestStartedAt: 'x' } } });
      assert.equal(invalid.usageStats.timing.requests, 0);
      assert.equal(invalid.usageStats.lastRequestTiming, null);

      const empty = overview.getEmptyOverviewSnapshot();
      assert.equal(empty.usageStats.timing, null);
      assert.equal(empty.usageStats.lastRequestTiming, null);
    });
  });

  it('上下文条弹层分为上下文 / 最近请求 / 会话累计三组，计时归入最近请求', async () => {
    const agent = { id: 'ph', workspace_sessions: { sessions: [], activeSessionId: 's1' } };
    await loadContextBarCase({
      agent,
      overview: {
        contextLength: 100000,
        usageStats: {
          totalUsage: { inputTokens: 60, outputTokens: 200, totalTokens: 260, cacheReadTokens: 30, reasoningTokens: 20 },
          calls: [],
          totalRequests: 2,
          totalCacheHitRequests: 0,
          lastRequestUsage: { inputTokens: 10, outputTokens: 100, reasoningTokens: 40 },
          timing: TIMING,
          lastRequestTiming: LAST_TIMING,
        },
      },
    }, (c, contextBar) => {
      c.read('updateChatContextBar()');
      const detail = contextBar._ccbDetailData;
      assert.deepEqual(detail.timing, TIMING);
      assert.equal(detail.lastRequestTiming.firstTokenKind, 'thinking');

      const html = contextBar._buildCcbPopupHtml(detail);
      // 三个分组标题按层级顺序出现
      const ctxIdx = html.indexOf('ccb-popup-group-title">上下文<');
      const lastIdx = html.indexOf('ccb-popup-group-title">最近请求<');
      const sessionIdx = html.indexOf('ccb-popup-group-title">会话累计<');
      assert.ok(ctxIdx >= 0 && lastIdx > ctxIdx && sessionIdx > lastIdx,
        `expected group order 上下文 → 最近请求 → 会话累计: ${html}`);

      // 最近请求组：token 行与计时行在同一组（多段：首字 800ms；100tok × 200/400 = 50 tok / 1.3s ≈ 38 tok/s）
      assert.ok(html.includes('入 10 · 出 100 · 推理 40'), `popup missing last-request tokens: ${html}`);
      assert.ok(html.includes('首字 / 速度') && html.includes('800ms · 38 tok/s'), `popup missing last-request timing: ${html}`);
      assert.ok(html.includes('用时') && html.includes('>2.3s<'), `popup missing last-request duration: ${html}`);

      // 会话累计组：合并的 token 行 + 平均首字 / 会话速度 / LLM 用时各自独立成行
      assert.ok(html.includes('入 60 · 出 200 · 缓存读 30 · 推理 20'), `popup missing session tokens: ${html}`);
      assert.ok(html.includes('>平均首字<') && html.includes('>650ms<'), `popup missing avg TTFT: ${html}`);
      assert.ok(html.includes('>会话速度<') && html.includes('&gt;50 tok/s'), `popup missing session speed: ${html}`);
      assert.ok(html.includes('LLM 用时</span>') && html.includes('>5.0s<'), `popup missing LLM time: ${html}`);
    });
  });

  it('弹层越出视口右缘时按实际尺寸夹回视口内', async () => {
    const agent = { id: 'ph', workspace_sessions: { sessions: [], activeSessionId: 's1' } };
    await loadContextBarCase({ agent, overview: {} }, (c, contextBar) => {
      c.window.innerWidth = 1000;
      c.window.innerHeight = 800;
      assert.equal(typeof contextBar._positionPopupWithinViewport, 'function');
      const makePopup = () => ({
        style: {},
        getBoundingClientRect() {
          const left = parseFloat(this.style.left) || 0;
          const top = parseFloat(this.style.top) || 0;
          return { left, top, right: left + 300, bottom: top + 120, width: 300, height: 120 };
        },
      });
      // 触发区在 header 右侧：原始 left 使弹层右缘 1250 > 1000-8 → 夹到 692
      const clamped = makePopup();
      contextBar._positionPopupWithinViewport(clamped, 950, 20);
      assert.equal(clamped.style.left, '692px');
      assert.equal(clamped.style.top, '20px');
      // 未越界时保持原位置
      const inView = makePopup();
      contextBar._positionPopupWithinViewport(inView, 100, 20);
      assert.equal(inView.style.left, '100px');
      // 下缘越界同样夹回
      const low = makePopup();
      contextBar._positionPopupWithinViewport(low, 100, 750);
      assert.equal(low.style.top, '672px');
    });
  });

  it('无计时数据时不产出计时行', async () => {
    const agent = { id: 'ph', workspace_sessions: { sessions: [], activeSessionId: 's1' } };
    await loadContextBarCase({
      agent,
      overview: { usageStats: { totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, calls: [], totalRequests: 1, totalCacheHitRequests: 0 } },
    }, (c, contextBar) => {
      c.read('updateChatContextBar()');
      const detail = contextBar._ccbDetailData;
      assert.equal(detail.timing, null);
      assert.equal(detail.lastRequestTiming, null);
      const html = contextBar._buildCcbPopupHtml(detail);
      assert.ok(!html.includes('tok/s'));
      assert.ok(!html.includes('LLM 用时'));
      assert.ok(!html.includes('最近请求'));
    });
  });
});

// ── normalizeOverviewSnapshot: field passthrough ──────────

describe('normalizeOverviewSnapshot: agent-injected model fields', () => {
  it('preserves contextLength and compressRatio when valid', async () => {
    await loadOverviewDataCase((overview) => {
      const raw = {
        modelName: 'gpt-4-test',
        presetName: 'big-ctx',
        thinkingEffort: 'high',
        contextLength: 200000,
        compressRatio: 70,
      };
      const out = overview.normalizeOverviewSnapshot(raw);
      assert.equal(out.contextLength, 200000);
      assert.equal(out.compressRatio, 70);
      // sibling fields still present
      assert.equal(out.modelName, 'gpt-4-test');
      assert.equal(out.presetName, 'big-ctx');
      assert.equal(out.thinkingEffort, 'high');
    });
  });

  it('preserves contextLength/compressRatio alongside full usageStats', async () => {
    // Ensure adding these fields doesn't interfere with the heavy nested
    // structures (the original standaloneTools-style regression fear).
    await loadOverviewDataCase((overview) => {
      const raw = {
        contextLength: 128000,
        compressRatio: 75,
        usageStats: {
          totalUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          calls: [],
          totalRequests: 1,
          totalCacheHitRequests: 0,
        },
      };
      const out = overview.normalizeOverviewSnapshot(raw);
      assert.equal(out.contextLength, 128000);
      assert.equal(out.compressRatio, 75);
      assert.equal(out.usageStats.totalUsage.inputTokens, 100);
    });
  });

  it('normalizes invalid contextLength/compressRatio to null', async () => {
    await loadOverviewDataCase((overview) => {
      const cases = [
        { contextLength: -1, compressRatio: 0 },
        { contextLength: 0, compressRatio: -5 },
        { contextLength: '128000', compressRatio: '75' },
        { contextLength: null, compressRatio: null },
        { contextLength: undefined, compressRatio: undefined },
      ];
      for (const c of cases) {
        const out = overview.normalizeOverviewSnapshot(c);
        assert.equal(out.contextLength, null, `contextLength ${JSON.stringify(c.contextLength)} → null`);
        assert.equal(out.compressRatio, null, `compressRatio ${JSON.stringify(c.compressRatio)} → null`);
      }
    });
  });

  it('getEmptyOverviewSnapshot defaults contextLength/compressRatio to null', async () => {
    await loadOverviewDataCase((overview) => {
      const out = overview.getEmptyOverviewSnapshot();
      assert.equal(out.contextLength, null);
      assert.equal(out.compressRatio, null);
      // existing defaults unaffected
      assert.equal(out.modelName, '');
      assert.equal(out.presetName, '');
      assert.equal(out.thinkingEffort, null);
    });
  });

  it('null/non-object snapshot returns empty with null fields', async () => {
    await loadOverviewDataCase((overview) => {
      assert.equal(overview.normalizeOverviewSnapshot(null).contextLength, null);
      assert.equal(overview.normalizeOverviewSnapshot(null).compressRatio, null);
      assert.equal(overview.normalizeOverviewSnapshot(undefined).contextLength, null);
    });
  });
});

// ── updateChatContextBar: overview-only (no session fallback) ──

describe('updateChatContextBar: contextLength/compressRatio overview-only', () => {
  // The context bar must read contextLength/compressRatio exclusively from
  // the overview realtime snapshot. Session metadata is a stale side-channel
  // (written at session creation, never updated on model hot-swap) and must
  // NOT be consulted — even when present with plausible values.
  function makeAgent(sessionCl, sessionCr) {
    return {
      id: 'ph',
      workspace_sessions: {
        sessions: [{ id: 's1', contextLength: sessionCl, compressRatio: sessionCr }],
        activeSessionId: 's1',
      },
    };
  }

  it('uses overview values directly, ignoring stale session metadata', async () => {
    // Session says 128000/80 (old model), overview says 200000/70 (new model).
    const agent = makeAgent(128000, 80);
    await loadContextBarCase({
      agent,
      overview: { contextLength: 200000, compressRatio: 70 },
    }, (c, contextBar) => {
      c.read('updateChatContextBar()');
      const detail = contextBar._ccbDetailData;

      assert.equal(detail.contextLength, 200000, 'should use overview value, not session 128000');
      assert.equal(detail.compressRatio, 70, 'should use overview value, not session 80');
    });
  });

  it('overview without contextLength → progress bar not rendered (no session fallback)', async () => {
    // Overview has no contextLength. Session has 128000 — but that value is
    // stale (pre-hot-swap) and must NOT be used. contextLength resolves to 0,
    // so the bar is simply not shown.
    const agent = makeAgent(128000, 80);
    await loadContextBarCase({ agent, overview: {} }, (c, contextBar) => {
      c.read('updateChatContextBar()');
      const detail = contextBar._ccbDetailData;

      assert.equal(detail.contextLength, 0, 'must not fall back to session 128000');
    });
  });

  it('null overview contextLength → 0, not session value', async () => {
    // normalizeOverviewSnapshot converts missing/invalid → null.
    // null must resolve to 0 (no bar), never to session metadata.
    const agent = makeAgent(128000, 80);
    await loadContextBarCase({
      agent,
      overview: { contextLength: null, compressRatio: null },
    }, (c, contextBar) => {
      c.read('updateChatContextBar()');
      const detail = contextBar._ccbDetailData;

      assert.equal(detail.contextLength, 0, 'null overview → 0, not session fallback');
    });
  });

  it('partial overview: contextLength present, compressRatio absent → default 80', async () => {
    // compressRatio is a percentage config with a constant default of 80
    // (same default used when creating a preset). This is a semantic default,
    // not a stale-data fallback. contextLength comes from overview.
    const agent = makeAgent(128000, 80);
    await loadContextBarCase({ agent, overview: { contextLength: 200000 } }, (c, contextBar) => {
      c.read('updateChatContextBar()');
      const detail = contextBar._ccbDetailData;

      assert.equal(detail.contextLength, 200000, 'overview contextLength used');
      assert.equal(detail.compressRatio, 80, 'compressRatio default 80, not session value');
    });
  });

  it('session contextLength/compressRatio are never read even when overview is empty', async () => {
    // Decoy: session carries explicit values. They must be completely ignored.
    const agent = makeAgent(999000, 99);
    await loadContextBarCase({ agent, overview: {} }, (c, contextBar) => {
      c.read('updateChatContextBar()');
      const detail = contextBar._ccbDetailData;

      assert.equal(detail.contextLength, 0, 'session 999000 must not leak in');
      assert.equal(detail.compressRatio, 80, 'session 99 must not leak in; default 80 used');
    });
  });
});
