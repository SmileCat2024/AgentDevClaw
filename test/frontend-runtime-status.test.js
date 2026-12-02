/**
 * Tests for public/src/modules/runtime-status.js
 *
 * Covers pure and near-pure functions:
 *   - formatRuntimeDuration / formatRuntimeCompactNumber (number formatting)
 *   - getRuntimeStageClass (stage → CSS class)
 *   - normalizeNotificationRuntimeSnapshot (snapshot normalization)
 *   - resolveNotificationCallingState (call-active derivation)
 *   - getDerivedStageFromState (state-type → stage mapping)
 *   - getNotificationActionSource (event vs state selection)
 *   - shouldStatusUseQueueSync (queue sync predicate)
 *   - summarizeRuntimeToolNames (tool name summary)
 *   - buildSyntheticRuntimeEntry (synthetic runtime construction)
 *   - shouldShowRuntimeStatus / getRuntimeTimerLabel (display predicates)
 *   - getRuntimeStageLabel / getCompactRuntimeLabel / getRuntimeSummary (labels)
 *   - getPendingToolCallsFromMessages (pending tool detection)
 *   - isRuntimeCalling (call-active lookup)
 */

import { describe, it as nodeIt } from 'node:test';
import assert from 'node:assert/strict';
import { deepEqual as deepLoose } from 'node:assert';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { prepareClassicSandbox } from './p2-classic-hosts.js';

const OPS = 'public/src/modules/sidebar-operations.js';
const RUNTIME_STATUS = 'public/src/modules/runtime-status.js';

/**
 * classic 首屏 bootstrap：action-dispatcher / i18n / app-core / sidebar-render 按
 * 真实加载序执行。app-core 注册 kernel 访问器桥（currentLanguage /
 * currentRuntimeAgentId / allAgents …）并交出自己的宿主工厂（重启中 runtime 集合、
 * 调用状态 Map、渲染缓存），sidebar-render 交出渲染去重状态——两者都是本文件
 * 被测链路（侧栏投影 / 渲染去重 / 桥键调用）的真实持有方，不能由测试自造。
 * runtime-status.js 已迁 ESM（P4 T2 收尾批次），由 prepareClassicSandbox 在 classic
 * 链之后按模块相装载；用例经真实模块命名空间调用被测函数（见 loadRuntimeStatus）。
 *
 * The module calls ensureNotificationClockTimer() at load time, which invokes
 * window.setInterval. We stub it to a no-op to avoid leaking real timers.
 */
function bootstrapClassic(sandbox) {
  // 真实先行脚本序（test/p2-classic-hosts.js）：app-core / sidebar-render / app-main /
  // app-ui 的宿主工厂都是生产实现，首屏 boot 与周期排程（含通知时钟）由基座关掉。
  sandbox.setInterval = () => 0;
  prepareClassicSandbox(sandbox);
}


/** 当前用例的沙箱；由下面的 it 包装器建立（每个用例一份 window + 一张 ESM 图）。 */

/**
 * 成功路径的缺键异常守卫：用例期间的 console 交给记录器（直通宿主，不静音），
 * 用例结束（成功路径）时只对 TypeError / ReferenceError / is not a function
 * 断言——装配缺键会以这类错误出现在真实调用链里，不能静默通过。
 */
function createConsoleGuard() {
  const host = globalThis.console; // 词法捕获：用例期间 globalThis.console 已是记录器
  const lines = [];
  const format = (args) => args
    .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg)))
    .join(' ');
  const recorder = {
    ...host,
    error: (...args) => { lines.push(format(args)); host.error(...args); },
    warn: (...args) => { lines.push(format(args)); host.warn(...args); },
  };
  return {
    recorder,
    lines,
    assertClean: () => {
      const offenders = lines.filter((line) => /TypeError|ReferenceError|is not a function/.test(line));
      assert.deepEqual(offenders, [], '成功路径不应出现缺键 / 引用异常');
    },
  };
}
let activeCase = null;

/**
 * 用例包装：真实 import 已 ESM 化的 sidebar-operations（每 case 整图隔离），
 * 用例体保持原样（`loadRuntimeStatus()` 取同一份沙箱）。
 */
function it(name, fn) {
  nodeIt(name, async () => {
    const guard = createConsoleGuard();
    await withP2EsmCase({
      classic: bootstrapClassic,
      globals: { navigator: undefined, console: guard.recorder },
    }, async (c) => {
      const ops = await c.load(OPS);
      // sidebar-operations 已把入口从 KernelState 桥注销（消费方一律具名 import）：
      // classic 侧脚本按**模块命名空间**调用同一批 ESM 导出（不为每个函数恢复顶层名字）。
      c.expose('SidebarOps', ops);
      activeCase = c;
      try {
        const result = await fn();
        guard.assertClean();
        return result;
      } finally {
        activeCase = null;
      }
    });
  });
}

/**
 * 取当前用例的沙箱（runtime-status 已装载）。
 *
 * overrides 按原语义在装载后生效：状态键写经 kernel 访问器桥（与 classic 裸读
 * 同一份值）。`_agentCallActive` 是 app-core 的 `const Map`（词法引用，不可
 * 整体替换），因此按「清空 + 写入给定条目」落到真实 Map 上——被测实现读到的
 * 就是这份 Map，不存在状态副本。
 */
function loadRuntimeStatus(overrides = {}) {
  if (!activeCase) throw new Error('loadRuntimeStatus 必须在用例体内调用');
  const ctx = activeCase.sandbox;
  // 被测导出投影（迁移前它们是 classic 顶层函数，用例按裸名调用）：把**真实模块
  // 的命名导出**放到本用例沙箱上，只服务断言，不建第二份实现、不进生产面。
  Object.assign(ctx, ctx.__esmDomain.runtimeStatus);
  // 窄行为观察面（域装载之后覆盖，语义与迁移前一致）：身份与时间工具保持最小
  // 实现；侧栏列表与主视图渲染的 DOM 落地不在验收面（真实渲染需要整条页面
  // DOM）。模块经 window 取用这些键，因此必须在模块求值后落位。
  // `t` 不覆盖：模块直接 import 生产 `t`，文案断言与字典同源（`ctx.run('t(...)')`）。
  ctx.currentMessages = [];
  ctx.normalizeAgentIdentity = (x) => String(x || '').trim();
  ctx.getPathLeaf = (value) => String(value || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
  ctx.toEpochMs = (value) => Date.parse(value || '') || 0;
  ctx.renderAgentList = () => {};
  ctx.renderCurrentMainView = () => {};
  ctx.ClawSidebarLayout = { load: async () => {}, signature: () => '', isInteracting: () => false, render: () => {} };
  for (const [key, value] of Object.entries(overrides)) {
    if (key === '_agentCallActive') {
      ctx.run('_agentCallActive.clear()');
      for (const [runtimeId, active] of value) {
        ctx.run(`_agentCallActive.set(${JSON.stringify(runtimeId)}, ${JSON.stringify(active)})`);
      }
      continue;
    }
    ctx[key] = value;
  }
  return ctx;
}

describe('runtime-status: coder live session projection', () => {
  it('renders one stable thread entry across head advance, zombie overlap and head-runtime gap, without surfacing idle threads', () => {
    const ctx = loadRuntimeStatus();
    ctx.window.ClawThreads = { threads: [], sessionIndex: {} };
    const entries = ctx.run(`(() => {
      // coder 是独立 APP（ADR-0025）：host 即 coder APP 本体，线程按 agentId 归属。
      const host = {
        id: 'coder', agentId: 'coder', source: 'prebuilt', workspace_sessions: { sessions: [] },
      };
      const child = (sessionId, runtimeId, name) => ({
        id: runtimeId, source: 'child', parent_id: 'coder',
        sidebar_entry_id: 'coder',
        runtime_session_id: runtimeId, active_workspace_session_id: sessionId,
        active_workspace_display_name: name, connected: true,
        created_at: runtimeId === 'old-runtime' ? '2026-10-10T09:00:00.000Z' : '2026-10-10T09:05:00.000Z',
      });
      const activeThread = {
        threadId: 'wt-1', agentId: 'coder',
        headSessionTitle: '工作对话', headSessionId: 'old-head', sessionIds: ['old-head', 'new-head'],
        status: 'rotating', lifeState: 'executing', handoffStartedAt: Date.now(),
      };
      host.sidebar_threads = [activeThread, {
        threadId: 'wt-sleeping', agentId: 'coder',
        title: '休眠的不应展示', headSessionId: 'sleeping-head', sessionIds: ['sleeping-head'],
        status: 'open', lifeState: 'idle',
      }];
      window.ClawThreads.sessionIndex['coder::old-head'] = activeThread;
      window.ClawThreads.sessionIndex['coder::new-head'] = activeThread;
      // 换代前：head 仍是旧会话，旧 runtime 即线程条目。
      const beforeRotation = collectRuntimeEntriesForPrebuilt(host, [
        child('old-head', 'old-runtime', '旧会话标题'),
      ]);
      // head 已推进：旧 runtime 退役滞留（zombie）与 successor runtime 并存，
      // 线程条目只呈现 head——同线程不得出现并列双条目。
      activeThread.headSessionId = 'new-head';
      const zombieOverlap = collectRuntimeEntriesForPrebuilt(host, [
        child('old-head', 'old-runtime', '旧会话标题'),
        child('new-head', 'new-runtime', '新会话标题'),
      ]);
      const afterZombieGone = collectRuntimeEntriesForPrebuilt(host, [
        child('new-head', 'new-runtime', '新会话标题'),
      ]);
      const headRuntimeGap = collectRuntimeEntriesForPrebuilt(host, []);
      return { beforeRotation, zombieOverlap, afterZombieGone, headRuntimeGap };
    })()`);
    assert.equal(entries.beforeRotation.length, 1);
    assert.equal(entries.beforeRotation[0].runtimeId, 'old-runtime');
    assert.equal(entries.beforeRotation[0].threadId, 'wt-1');
    assert.equal(entries.zombieOverlap.length, 1);
    assert.equal(entries.zombieOverlap[0].runtimeId, 'new-runtime');
    assert.equal(entries.zombieOverlap[0].threadId, 'wt-1');
    assert.equal(entries.zombieOverlap[0].name, '工作对话');
    // 稳定身份锚：换头后条目沿用线程首见 runtime 的 createdAt，不换位。
    assert.equal(entries.zombieOverlap[0].createdAt, '2026-10-10T09:00:00.000Z');
    assert.equal(entries.afterZombieGone.length, 1);
    assert.equal(entries.afterZombieGone[0].runtimeId, 'new-runtime');
    assert.equal(entries.headRuntimeGap.length, 1);
    assert.equal(entries.headRuntimeGap[0].status, 'disconnected');
    assert.equal(entries.headRuntimeGap[0].transitionPending, true);
    assert.equal(
      [...entries.beforeRotation, ...entries.zombieOverlap, ...entries.afterZombieGone, ...entries.headRuntimeGap]
        .some((entry) => entry.name === '休眠的不应展示'),
      false,
    );
  });
});

/**
 * 侧栏接续占位状态矩阵（ADR-0024 零感知北极星 / ADR-0025 线程域）。
 *
 * 帧输入 = (threads 快照: headSessionId / handoffStartedAt / headRuntimeRunning,
 * allAgents 快照, 页面缓存 _threadSidebarEntries)。输出 = 该线程的侧栏呈现。
 * 服务端接续时序保证（rotation 链）：
 *   S0 稳态 → S1 挡板立起（旧 runtime 仍在）→ S2 退役窗口（旧死、无 successor）
 *   → S3 successor READY 未 commit（viewer 已绑 to，sessionChain 未含 to）
 *   → S4 advanceHead（挡板清、head=to、successor 进 getConnectedAgents）
 *   → S4' 快照错位（threads 已新、allAgents 尚旧）→ S5 稳态新代。
 * 占位仅由明确的接续挡板或启动操作驱动。线程列表的 headRuntimeRunning /
 * lifeState 是独立快照，不能覆盖运行时列表的缺席事实。提交后的缺席与关闭
 * 无法靠旧线程快照区分，必须等待实际 runtime 投影，不能伪造断连条目。
 */
describe('runtime-status: relay placeholder state matrix (ADR-0024 sidebar continuity)', () => {
  const initThreads = (ctx) => { ctx.window.ClawThreads = { threads: [], sessionIndex: {} }; };
  const HOST = `{ id: 'coder', agentId: 'coder', source: 'prebuilt', workspace_sessions: { sessions: [] } }`;
  const child = (sessionId, runtimeId) => `({
    id: '${runtimeId}', source: 'child', parent_id: 'coder', sidebar_entry_id: 'coder',
    runtime_session_id: '${runtimeId}', active_workspace_session_id: '${sessionId}',
    active_workspace_display_name: '${sessionId}-title', connected: true,
    created_at: '2026-10-10T09:00:00.000Z',
  })`;

  it('keeps one entry during explicit rotation and never invents a missing committed runtime', () => {
    const ctx = loadRuntimeStatus();
    initThreads(ctx);
    const frames = ctx.run(`(() => {
      const host = ${HOST};
      const fresh = Date.now();
      const setThread = (head, barrier, running, sessionIds) => {
        host.sidebar_threads = [{
          threadId: 'wt-1', agentId: 'coder', title: '工作对话',
          headSessionId: head, headSessionTitle: head + '标题', sessionIds,
          status: barrier ? 'rotating' : 'open', lifeState: 'idle',
          handoffStartedAt: barrier, headRuntimeRunning: running,
        }];
      };
      const collect = (agents) => collectRuntimeEntriesForPrebuilt(host, agents)
        .filter((entry) => entry.threadId === 'wt-1');
      const out = {};
      // S0 稳态：from 叶子
      setThread('from', 0, true, ['from']);
      out.S0 = collect([${child('from', 'old-runtime')}]);
      // S1 挡板立起：head 判定不变，仍是 from 叶子
      setThread('from', fresh, true, ['from']);
      out.S1 = collect([${child('from', 'old-runtime')}]);
      // S2 退役窗口：旧 runtime 死、无 successor——缓存条目占位（门1）
      setThread('from', fresh, false, ['from']);
      out.S2 = collect([]);
      // S3 successor READY 未 commit：to runtime 锚定失败归并、非 head 过滤
      // ——同线程不得双条目，占位兜底（门1）
      setThread('from', fresh, false, ['from']);
      out.S3 = collect([${child('to', 'new-runtime')}]);
      // S4 advanceHead 落定：to 进 sessionChain，successor 成为 head 叶子
      setThread('to', 0, true, ['from', 'to']);
      out.S4 = collect([${child('to', 'new-runtime')}]);
      // S4' 快照错位：threads 已新、allAgents 尚旧——不再凭线程旧快照占位
      setThread('to', 0, true, ['from', 'to']);
      out.S4x = collect([]);
      // S5 稳态新代：to 叶子
      setThread('to', 0, true, ['from', 'to']);
      out.S5 = collect([${child('to', 'new-runtime')}]);
      return out;
    })()`);
    for (const key of ['S0', 'S1', 'S2', 'S3', 'S4', 'S5']) {
      assert.equal(frames[key].length, 1, `frame ${key} must present exactly one wt-1 entry`);
      assert.equal(frames[key][0].threadId, 'wt-1');
    }
    assert.equal(frames.S0[0].runtimeId, 'old-runtime');
    assert.equal(frames.S1[0].runtimeId, 'old-runtime');
    assert.equal(frames.S2[0].status, 'disconnected');
    assert.equal(frames.S2[0].transitionPending, true);
    assert.equal(frames.S3[0].status, 'disconnected');
    assert.equal(frames.S4[0].runtimeId, 'new-runtime');
    assert.equal(frames.S4x.length, 0, 'an independent running observation cannot recreate a missing runtime');
    assert.equal(frames.S5[0].runtimeId, 'new-runtime');
  });

  it('synthesizes a relay placeholder from thread wire facts when the page cache is empty (mid-relay refresh)', () => {
    const ctx = loadRuntimeStatus();
    initThreads(ctx);
    const frames = ctx.run(`(() => {
      const host = ${HOST};
      const fresh = Date.now();
      const setThread = (head, barrier, running, sessionIds) => {
        host.sidebar_threads = [{
          threadId: 'wt-1', agentId: 'coder', title: '工作对话',
          headSessionId: head, headSessionTitle: head + '标题', sessionIds,
          status: barrier ? 'rotating' : 'open', lifeState: 'idle',
          handoffStartedAt: barrier, headRuntimeRunning: running,
        }];
      };
      const collect = () => collectRuntimeEntriesForPrebuilt(host, [])
        .filter((entry) => entry.threadId === 'wt-1');
      const out = {};
      // 接续中途刷新：缓存空（无页面记忆），S2 退役窗口仅凭挡板事实合成。
      _threadSidebarEntries.clear();
      setThread('from', fresh, false, ['from']);
      out.refreshedS2 = collect();
      // 缓存空且没有接续挡板：headRunning 不能替代实际运行时投影。
      _threadSidebarEntries.clear();
      setThread('to', 0, true, ['from', 'to']);
      out.refreshedS4x = collect();
      return out;
    })()`);
    assert.equal(frames.refreshedS2.length, 1);
    assert.equal(frames.refreshedS2[0].runtimeId, 'thread:wt-1');
    assert.equal(frames.refreshedS2[0].sessionId, 'from');
    assert.equal(frames.refreshedS2[0].name, 'from标题');
    assert.equal(frames.refreshedS2[0].contextMenuEnabled, false);
    assert.equal(frames.refreshedS4x.length, 0, 'cold caches also require an explicit transition');
  });

  it('retires the entry when the successor dies after commit (no ghost) and stays hidden for idle threads', () => {
    const ctx = loadRuntimeStatus();
    initThreads(ctx);
    const frames = ctx.run(`(() => {
      const host = ${HOST};
      const fresh = Date.now();
      const setThread = (head, barrier, running) => {
        host.sidebar_threads = [{
          threadId: 'wt-1', agentId: 'coder', title: '工作对话',
          headSessionId: head, headSessionTitle: head + '标题', sessionIds: ['from', 'to'],
          status: barrier ? 'rotating' : 'open', lifeState: 'idle',
          handoffStartedAt: barrier, headRuntimeRunning: running,
        }];
      };
      const collect = () => collectRuntimeEntriesForPrebuilt(host, [])
        .filter((entry) => entry.threadId === 'wt-1');
      const out = {};
      // 先经 S2 建立缓存（条目停在 from），再模拟 successor READY 后死亡：
      // 挡板已清、head=to、headRuntimeRunning=false、看板 idle——四门全 false。
      setThread('from', fresh, false);
      collect();
      setThread('to', 0, false);
      out.successorDead = collect();
      // 后续帧持续为空（缓存已回收，无幽灵滞留）。
      out.stillEmpty = collect();
      // 闲置线程（head 未换代、无挡板、runtime 不在）同样不渲染。
      setThread('from', 0, false);
      out.idle = collect();
      return out;
    })()`);
    assert.equal(frames.successorDead.length, 0);
    assert.equal(frames.stillEmpty.length, 0);
    assert.equal(frames.idle.length, 0);
  });

  it('does not invent a runtime from an executing board without an explicit handoff', () => {
    const ctx = loadRuntimeStatus();
    initThreads(ctx);
    const frames = ctx.run(`(() => {
      const host = ${HOST};
      host.sidebar_threads = [{
        threadId: 'wt-1', agentId: 'coder', title: '工作对话',
        headSessionId: 'from', headSessionTitle: 'from标题', sessionIds: ['from'],
        status: 'open', lifeState: 'executing',
        handoffStartedAt: 0, headRuntimeRunning: false,
      }];
      _threadSidebarEntries.clear();
      return collectRuntimeEntriesForPrebuilt(host, []).filter((entry) => entry.threadId === 'wt-1');
    })()`);
    assert.equal(frames.length, 0, 'board execution history does not prove a runtime exists');
  });
});

describe('runtime-status: deleted thread runtime retirement', () => {
  it('does not re-project a stale child as an ungrouped session after thread deletion', () => {
    const ctx = loadRuntimeStatus();
    const entries = ctx.run(`(() => {
      const host = {
        id: 'programming-helper', agentId: 'programming-helper', source: 'prebuilt',
        workspace_sessions: { sessions: [] }, sidebar_threads: [],
      };
      // The thread is already absent from the authoritative snapshot, while the
      // Viewer still briefly reports its retired child runtime.
      SidebarOps.markPendingRuntimeStop('programming-helper', 'deleted-session', 'runtime-deleting');
      const staleChild = {
        id: 'runtime-deleting', source: 'child', parent_id: 'programming-helper',
        sidebar_entry_id: 'programming-helper', runtime_session_id: 'runtime-deleting',
        active_workspace_session_id: 'deleted-session', connected: true,
      };
      const unrelatedChild = {
        ...staleChild, id: 'runtime-sibling', runtime_session_id: 'runtime-sibling',
        active_workspace_session_id: 'sibling-session', active_workspace_session_title: '保留对话',
      };
      return collectRuntimeEntriesForPrebuilt(host, [staleChild, unrelatedChild]);
    })()`);

    assert.equal(entries.length, 1);
    assert.equal(entries[0].runtimeId, 'runtime-sibling');
    assert.equal(entries[0].name, '保留对话');
  });
});

describe('runtime-status: sidebar identity ownership', () => {
  it('routes a coder child runtime to the coder APP row via sidebar_entry_id, not the PH host row', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`(() => {
      const host = {
        id: 'programming-helper', source: 'prebuilt',
        workspace_sessions: { sessions: [] }
      };
      const coderApp = {
        id: 'coder', agentId: 'coder', source: 'prebuilt',
        workspace_sessions: { sessions: [] }
      };
      const child = {
        id: 'coder-runtime', source: 'child', parent_id: 'coder',
        sidebar_entry_id: 'coder',
        runtime_session_id: 'coder-runtime', active_workspace_session_id: 'coder-session',
        connected: true
      };
      return {
        host: collectRuntimeEntriesForPrebuilt(host, [child]),
        coder: collectRuntimeEntriesForPrebuilt(coderApp, [child])
      };
    })()`);
    assert.equal(result.host.length, 0);
    assert.equal(result.coder.length, 1);
    assert.equal(result.coder[0].sidebarEntryId, 'coder');
  });
});

describe('runtime-status: sidebar operation projection', () => {
  it('uses the operation kind for compact/trim pending text even without archival', () => {
    const ctx = loadRuntimeStatus();
    const name = ctx.run(`(() => {
      const host = { id: 'programming-helper', source: 'prebuilt', workspace_sessions: { sessions: [] } };
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:projection', type: 'create', kind: 'summary', phase: 'generating',
        agentId: host.id, sourceSessionId: 'session-1',
        projectDir: 'D:\\\\code\\\\project-a', projectName: 'project-a'
      });
      return collectRuntimeEntriesForPrebuilt(host, [])[0].name;
    })()`);
    assert.equal(name, '正在生成摘要会话…');
  });

  it('does not render a programming-helper pending item without an explicit project directory', () => {
    const ctx = loadRuntimeStatus();
    const entries = ctx.run(`(() => {
      const host = {
        id: 'programming-helper', source: 'prebuilt',
        workspace_sessions: {
          sessions: [{ id: 'session-1', openDirectory: 'D:\\\\code\\\\project-a' }]
        }
      };
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:missing-directory', type: 'create', kind: 'summary', phase: 'generating',
        agentId: host.id, sourceSessionId: 'session-1'
      });
      return collectRuntimeEntriesForPrebuilt(host, []);
    })()`);
    assert.equal(entries.length, 0);
  });

  it('uses the operation project directory as the sole source for a pending item', () => {
    const ctx = loadRuntimeStatus();
    const entry = ctx.run(`(() => {
      const host = {
        id: 'programming-helper', source: 'prebuilt',
        workspace_sessions: {
          sessions: [{ id: 'session-1', openDirectory: 'D:\\\\code\\\\wrong-project' }]
        }
      };
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:explicit-directory', type: 'create', kind: 'summary', phase: 'generating',
        agentId: host.id, sourceSessionId: 'session-1',
        projectDir: 'D:\\\\code\\\\right-project', projectName: 'right-project'
      });
      return collectRuntimeEntriesForPrebuilt(host, [])[0];
    })()`);
    assert.equal(entry.projectDir, 'D:\\code\\right-project');
    assert.equal(entry.projectName, 'right-project');
  });

  it('does not create a pending runtime item for history-only archive or delete operations', () => {
    const ctx = loadRuntimeStatus();
    const entries = ctx.run(`(() => {
      const host = {
        id: 'programming-helper', source: 'prebuilt',
        workspace_sessions: {
          sessions: [{ id: 'history-1', openDirectory: 'D:\\\\code\\\\project-a' }]
        }
      };
      SidebarOps.beginSidebarOperation({
        operationId: 'archive:history-only', type: 'archive', kind: 'archive', phase: 'committing',
        agentId: host.id, sourceSessionId: 'history-1'
      });
      SidebarOps.beginSidebarOperation({
        operationId: 'delete:history-only', type: 'delete', kind: 'delete', phase: 'committing',
        agentId: host.id, sourceSessionId: 'history-1'
      });
      return collectRuntimeEntriesForPrebuilt(host, []);
    })()`);
    assert.equal(entries.length, 0);
  });

  it('labels a terminal runtime stop as startup failure rather than session-creation failure', () => {
    const ctx = loadRuntimeStatus();
    const entry = ctx.run(`(() => {
      const host = { id: 'programming-helper', source: 'prebuilt', workspace_sessions: { sessions: [] } };
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:degraded', type: 'replacement', kind: 'summary', phase: 'degraded',
        agentId: host.id, sourceSessionId: 'source-1', targetSessionId: 'target-1',
        projectDir: 'D:\\\\\\\\\\\\\\\\code\\\\\\\\\\\\\\\\project-a', projectName: 'project-a',
        errorCode: 'target_runtime_stopped'
      });
      return collectRuntimeEntriesForPrebuilt(host, [])[0];
    })()`);
    assert.equal(entry.source, 'operation-degraded');
    assert.equal(entry.projectName, 'project-a');
    assert.equal(entry.name, '摘要会话启动失败');
    assert.equal(entry.sidebarOperation.errorCode, 'target_runtime_stopped');
  });
});

// ── sidebar operation identity routing（operation 按 APP agentId 归属） ────

describe('runtime-status: sidebar operation identity routing', () => {
  const PH_HOST = `
    const host = {
      id: 'programming-helper', source: 'prebuilt',
      workspace_sessions: { sessions: [] }
    };
    const coderApp = {
      id: 'coder', agentId: 'coder', source: 'prebuilt',
      workspace_sessions: { sessions: [] }
    };
  `;

  it('renders a main-session pending placeholder on the PH row only, never on the coder APP row', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`(() => {
      ${PH_HOST}
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:main-1', type: 'create', kind: 'summary', phase: 'generating',
        agentId: 'programming-helper', sourceSessionId: 'main-session-1',
        projectDir: 'D:\\\\code\\\\project-a', projectName: 'project-a'
      });
      return {
        host: collectRuntimeEntriesForPrebuilt(host, []),
        coder: collectRuntimeEntriesForPrebuilt(coderApp, [])
      };
    })()`);
    assert.equal(result.host.length, 1);
    assert.equal(result.host[0].source, 'operation-pending');
    assert.equal(result.coder.length, 0);
  });

  it('routes a coder-session operation placeholder to the coder APP row only', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`(() => {
      ${PH_HOST}
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:coder-1', type: 'create', kind: 'summary', phase: 'generating',
        agentId: 'coder', sourceSessionId: 'coder-session-1',
        projectDir: 'D:\\\\code\\\\project-a', projectName: 'project-a'
      });
      return {
        host: collectRuntimeEntriesForPrebuilt(host, []),
        coder: collectRuntimeEntriesForPrebuilt(coderApp, [])
      };
    })()`);
    assert.equal(result.host.length, 0);
    assert.equal(result.coder.length, 1);
    assert.equal(result.coder[0].source, 'operation-pending');
  });

  it('retires a coder child entry while its delete operation is in flight (no ghost re-projection)', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`(() => {
      ${PH_HOST}
      const child = {
        id: 'coder-runtime', source: 'child', parent_id: 'coder',
        sidebar_entry_id: 'coder',
        runtime_session_id: 'coder-runtime', active_workspace_session_id: 'coder-session-1',
        connected: true
      };
      SidebarOps.beginSidebarOperation({
        operationId: 'delete:coder-1', type: 'delete', kind: 'delete', phase: 'committing',
        agentId: 'coder', sourceSessionId: 'coder-session-1',
        sourceRuntimeId: 'coder-runtime'
      });
      return {
        host: collectRuntimeEntriesForPrebuilt(host, [child]),
        coder: collectRuntimeEntriesForPrebuilt(coderApp, [child])
      };
    })()`);
    // PH 行：child 归属 coder APP，operation 也按 agentId 路由到 coder → 无镜像
    assert.equal(result.host.length, 0);
    // coder APP 行：删除进行中的源条目不再投影（乐观移除已表达退场，
    // 重投会以「正在删除」形态幽灵重现）
    assert.equal(result.coder.length, 0);
  });

  it('does not synthesize an operation-tombstone for an in-flight delete without a live source entry', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`(() => {
      ${PH_HOST}
      // 乐观移除后源条目已不在（无 runtime、无列表条目），删除仍在进行。
      SidebarOps.beginSidebarOperation({
        operationId: 'delete:ph-1', type: 'delete', kind: 'delete', phase: 'committing',
        agentId: 'programming-helper', sourceSessionId: 'session-1',
        sourceRuntimeId: 'runtime-1'
      });
      return collectRuntimeEntriesForPrebuilt(host, []);
    })()`);
    assert.equal(result.length, 0);
  });

  it('re-projects the source entry after a delete operation failed (failure recovery)', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`(() => {
      ${PH_HOST}
      // 删除失败：operation 已 failed，轮询回填的会话条目必须正常显示，
      // 否则用户丢失会话入口且无恢复路径。
      SidebarOps.beginSidebarOperation({
        operationId: 'delete:ph-fail', type: 'delete', kind: 'delete', phase: 'failed',
        agentId: 'programming-helper', sourceSessionId: 'session-1',
        sourceRuntimeId: 'runtime-1'
      });
      const child = {
        id: 'runtime-1', source: 'child', parent_id: 'programming-helper',
        sidebar_entry_id: 'programming-helper',
        runtime_session_id: 'runtime-1', active_workspace_session_id: 'session-1',
        active_workspace_session_title: '删除失败的会话', connected: true
      };
      return collectRuntimeEntriesForPrebuilt(host, [child]);
    })()`);
    assert.equal(result.length, 1);
    assert.equal(result[0].name, '删除失败的会话');
  });

  it('keeps the PH projectDir guard PH-specific: coder APP renders dir-less placeholders', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`(() => {
      ${PH_HOST}
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:coder-no-dir', type: 'create', kind: 'summary', phase: 'generating',
        agentId: 'coder', sourceSessionId: 'coder-session-1'
      });
      SidebarOps.beginSidebarOperation({
        operationId: 'summary:ph-no-dir', type: 'create', kind: 'summary', phase: 'generating',
        agentId: 'programming-helper', sourceSessionId: 'main-session-1'
      });
      return {
        host: collectRuntimeEntriesForPrebuilt(host, []),
        coder: collectRuntimeEntriesForPrebuilt(coderApp, [])
      };
    })()`);
    // PH 的项目分组要求显式目录；coder APP 条目归属由线程/会话锚定，不设此 gate。
    assert.equal(result.host.length, 0);
    assert.equal(result.coder.length, 1);
  });

  it('keeps the placeholder while no live child runtime presents the target session', () => {
    const ctx = loadRuntimeStatus();
    const entries = ctx.run(`(() => {
      ${PH_HOST}
      SidebarOps.beginSidebarOperation({
        operationId: 'create:handover-none', type: 'create', kind: 'create', phase: 'target-starting',
        agentId: 'programming-helper', targetSessionId: 'session-new',
        projectDir: 'D:\\\\\\\\code\\\\\\\\project-a', projectName: 'project-a'
      });
      return collectRuntimeEntriesForPrebuilt(host, []);
    })()`);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].source, 'operation-pending');
    assert.equal(entries[0].sessionId, 'session-new');
  });

  it('hands the placeholder over in place once a child runtime echoes the target session', () => {
    const ctx = loadRuntimeStatus();
    const entries = ctx.run(`(() => {
      ${PH_HOST}
      const child = {
        id: 'agent-new', source: 'child', parent_id: 'programming-helper',
        sessionType: 'main', sidebar_entry_id: 'programming-helper',
        runtime_session_id: 'agent-new', active_workspace_session_id: 'session-new',
        active_workspace_display_name: '新对话', connected: true
      };
      SidebarOps.beginSidebarOperation({
        operationId: 'create:handover-cover', type: 'create', kind: 'create', phase: 'target-starting',
        agentId: 'programming-helper', targetSessionId: 'session-new',
        projectDir: 'D:\\\\\\\\code\\\\\\\\project-a', projectName: 'project-a'
      });
      return collectRuntimeEntriesForPrebuilt(host, [child]);
    })()`);
    // 原位交接：child 条目接管展示，占位不再重复渲染
    assert.equal(entries.length, 1);
    assert.equal(entries[0].source, 'child');
    assert.equal(entries[0].runtimeId, 'agent-new');
  });

  it('does not hand over to a sibling runtime bound to a different session', () => {
    const ctx = loadRuntimeStatus();
    const entries = ctx.run(`(() => {
      ${PH_HOST}
      const sibling = {
        id: 'agent-sibling', source: 'child', parent_id: 'programming-helper',
        sessionType: 'main', sidebar_entry_id: 'programming-helper',
        runtime_session_id: 'agent-sibling', active_workspace_session_id: 'session-old',
        active_workspace_display_name: '旧会话', connected: true
      };
      SidebarOps.beginSidebarOperation({
        operationId: 'create:handover-sibling', type: 'create', kind: 'create', phase: 'target-starting',
        agentId: 'programming-helper', targetSessionId: 'session-new',
        projectDir: 'D:\\\\\\\\code\\\\\\\\project-a', projectName: 'project-a'
      });
      return collectRuntimeEntriesForPrebuilt(host, [sibling]);
    })()`);
    // sibling runtime 绑定的是别的会话：它自身照常渲染，占位也不受影响
    assert.equal(entries.length, 2);
    assert.ok(entries.some((entry) => entry.source === 'child'));
    assert.ok(entries.some((entry) => entry.source === 'operation-pending'));
  });
});

// ── coder APP project directory fallback ────────────────────────

describe('runtime-status: coder projection project directory fallback', () => {
  const CODER_APP = `
    const coderApp = {
      id: 'coder', agentId: 'coder', source: 'prebuilt',
      workspace_sessions: { sessions: [] }
    };
    const child = {
      id: 'coder-runtime', source: 'child', parent_id: 'coder',
      sidebar_entry_id: 'coder',
      runtime_session_id: 'coder-runtime', active_workspace_session_id: 'coder-session-1',
      connected: true
    };
  `;

  it('does not read the PH host session map (PH-specific grouping) — no directory when open_directory is missing', () => {
    const ctx = loadRuntimeStatus();
    const entry = ctx.run(`(() => {
      allAgents = [{
        id: 'programming-helper', source: 'prebuilt',
        workspace_state: { phProjects: [] },
        workspace_sessions: { sessions: [{ id: 'coder-session-1', openDirectory: 'D:\\code\\project-a' }] }
      }];
      ${CODER_APP}
      return collectRuntimeEntriesForPrebuilt(coderApp, [child])[0];
    })()`);
    // sessionDirMap / phProjects 大小写校正都是 PH 宿主专属；coder APP 的
    // 目录来源只有 server 附带的 open_directory（或线程缓存）。
    assert.equal(entry.projectDir, undefined);
    assert.equal(entry.projectName, undefined);
  });

  it('falls back to the runtime open_directory when the server attaches it', () => {
    const ctx = loadRuntimeStatus();
    const entry = ctx.run(`(() => {
      ${CODER_APP}
      child.open_directory = 'D:\\\\code\\\\project-b';
      return collectRuntimeEntriesForPrebuilt(coderApp, [child])[0];
    })()`);
    assert.equal(entry.projectDir, 'D:\\code\\project-b');
    assert.equal(entry.projectName, 'project-b');
  });
});

// ── formatRuntimeDuration ───────────────────────────────────

describe('runtime-status: formatRuntimeDuration', () => {
  it('0 ms → "0s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(0)'), '0s');
  });

  it('1 second → "1s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(1000)'), '1s');
  });

  it('45 seconds → "45s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(45000)'), '45s');
  });

  it('59 seconds → "59s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(59000)'), '59s');
  });

  it('60 seconds → "1m 0s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(60000)'), '1m 0s');
  });

  it('65 seconds → "1m 5s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(65000)'), '1m 5s');
  });

  it('1 hour 1 minute → "1h 1m"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(3660000)'), '1h 1m');
  });

  it('NaN → "0s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(NaN)'), '0s');
  });

  it('negative → "0s" (clamped)', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeDuration(-5000)'), '0s');
  });
});

// ── formatRuntimeCompactNumber ──────────────────────────────

describe('runtime-status: formatRuntimeCompactNumber', () => {
  it('0 → "0"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeCompactNumber(0)'), '0');
  });

  it('42 → "42"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeCompactNumber(42)'), '42');
  });

  it('NaN → "0"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeCompactNumber(NaN)'), '0');
  });

  it('Infinity → "0"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeCompactNumber(Infinity)'), '0');
  });

  it('-5 → "-5"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('formatRuntimeCompactNumber(-5)'), '-5');
  });
});

// ── getRuntimeStageClass ────────────────────────────────────

describe('runtime-status: getRuntimeStageClass', () => {
  it('idle → "stage-idle"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageClass({ stage: "idle" })'), 'stage-idle');
  });

  it('thinking → "stage-thinking"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageClass({ stage: "thinking" })'), 'stage-thinking');
  });

  it('llm_content → "stage-llm_content" (underscore preserved)', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageClass({ stage: "llm_content" })'), 'stage-llm_content');
  });

  it('failed → "stage-failed"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageClass({ stage: "failed" })'), 'stage-failed');
  });

  it('null → "stage-idle" (default)', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageClass(null)'), 'stage-idle');
  });

  it('empty object → "stage-idle"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageClass({})'), 'stage-idle');
  });
});

// ── normalizeNotificationRuntimeSnapshot ────────────────────

describe('runtime-status: normalizeNotificationRuntimeSnapshot', () => {
  it('null → all defaults', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('normalizeNotificationRuntimeSnapshot(null)');
    deepLoose(result, {
      stage: 'idle',
      callActive: false,
      charCount: 0,
      thinkingChars: 0,
      contentChars: 0,
      toolCallCount: 0,
      activeToolNames: [],
      activeToolCount: 0,
      activeToolCallIds: [],
      stateRevision: 0,
      streamToolNames: [],
      callStartedAt: 0,
      stageStartedAt: 0,
      retryAttempt: undefined,
      maxRetries: undefined,
      nextRetryDelayMs: undefined,
      updatedAt: 0,
      lastErrorType: null,
      lastErrorMessage: null,
      lastOutcome: null,
    });
  });

  it('preserves provided fields', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`normalizeNotificationRuntimeSnapshot({
      stage: 'llm_thinking', callActive: true, charCount: 500,
      thinkingChars: 200, toolCallCount: 3, updatedAt: 12345,
      lastErrorType: 'rate_limit', lastErrorMessage: 'Too many requests',
    })`);
    assert.equal(result.stage, 'llm_thinking');
    assert.equal(result.callActive, true);
    assert.equal(result.charCount, 500);
    assert.equal(result.toolCallCount, 3);
    assert.equal(result.updatedAt, 12345);
    assert.equal(result.lastErrorType, 'rate_limit');
    assert.equal(result.lastErrorMessage, 'Too many requests');
  });

  it('keeps the call-instance ids and the state revision', () => {
    const ctx = loadRuntimeStatus();
    // Dropping these two in the projection is silent: the page would fall back
    // to name-based counting and every late copy would look acceptable again.
    const result = ctx.run(`normalizeNotificationRuntimeSnapshot({
      activeToolNames: ['read', 'read'], activeToolCount: 2,
      activeToolCallIds: ['call-a', 'call-b'], stateRevision: 7,
    })`);
    assert.deepEqual([...result.activeToolCallIds], ['call-a', 'call-b']);
    assert.equal(result.stateRevision, 7);
    assert.equal(result.activeToolCount, 2);
    assert.equal(ctx.run(`normalizeNotificationRuntimeSnapshot({ activeToolCallIds: ['call-a', null, ''] }).activeToolCallIds.length`), 1);
  });

  it('filters falsy tool names', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run(`normalizeNotificationRuntimeSnapshot({
      activeToolNames: ['read', null, '', 'write', undefined],
    })`);
    deepLoose(result.activeToolNames, ['read', 'write']);
  });

  it('non-array activeToolNames → []', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('normalizeNotificationRuntimeSnapshot({ activeToolNames: "not-array" })');
    deepLoose(result.activeToolNames, []);
  });

  it('preserves streamToolNames array', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('normalizeNotificationRuntimeSnapshot({ streamToolNames: ["read", "edit"] })');
    deepLoose(result.streamToolNames, ['read', 'edit']);
  });

  it('filters falsy entries in streamToolNames', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('normalizeNotificationRuntimeSnapshot({ streamToolNames: [null, "", "read", undefined, "grep"] })');
    deepLoose(result.streamToolNames, ['read', 'grep']);
  });

  it('non-array streamToolNames → []', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('normalizeNotificationRuntimeSnapshot({ streamToolNames: "not-array" })');
    deepLoose(result.streamToolNames, []);
  });
});

// ── resolveNotificationCallingState ─────────────────────────

describe('runtime-status: resolveNotificationCallingState', () => {
  it('runtime.callActive true → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState({ runtime: { callActive: true } })'), true);
  });

  it('runtime.callActive false → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState({ runtime: { callActive: false } })'), false);
  });

  it('state.type call.start → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState({ state: { type: "call.start" } })'), true);
  });

  it('state.type call.finish → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState({ state: { type: "call.finish" } })'), false);
  });

  it('top-level callActive true → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState({ callActive: true })'), true);
  });

  it('state.type llm.complete → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState({ state: { type: "llm.complete" } })'), false);
  });

  it('null → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState(null)'), false);
  });

  it('empty object → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('resolveNotificationCallingState({})'), false);
  });
});

// ── getDerivedStageFromState ────────────────────────────────

describe('runtime-status: getDerivedStageFromState', () => {
  it('call.start → awaiting_runtime', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("call.start", null, "idle")'), 'awaiting_runtime');
  });

  it('call.finish → completed', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("call.finish", null, "idle")'), 'completed');
  });

  it('call.finish outcome failed → failed', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("call.finish", { status: "failed", reason: "error" }, "idle")'), 'failed');
  });

  it('call.finish outcome cancelled → cancelled', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("call.finish", { status: "cancelled", reason: "cancelled" }, "idle")'), 'cancelled');
  });

  it('tool.start → tool_executing', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("tool.start", null, "idle")'), 'tool_executing');
  });

  it('tool.complete from tool_executing → awaiting_runtime', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("tool.complete", null, "tool_executing")'), 'awaiting_runtime');
  });

  it('tool.complete from idle → idle (unchanged)', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("tool.complete", null, "idle")'), 'idle');
  });

  it('llm.char_count phase thinking → llm_thinking', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("llm.char_count", { phase: "thinking" }, "idle")'), 'llm_thinking');
  });

  it('llm.char_count phase content → llm_content', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("llm.char_count", { phase: "content" }, "idle")'), 'llm_content');
  });

  it('llm.char_count phase tool_calling → llm_tool_call_building', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("llm.char_count", { phase: "tool_calling" }, "idle")'), 'llm_tool_call_building');
  });

  it('llm.complete from tool_executing → tool_executing', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("llm.complete", null, "tool_executing")'), 'tool_executing');
  });

  it('llm.complete from idle → awaiting_runtime', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("llm.complete", null, "idle")'), 'awaiting_runtime');
  });

  it('unknown type → currentStage', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getDerivedStageFromState("unknown", null, "thinking")'), 'thinking');
  });
});

// ── getNotificationActionSource ─────────────────────────────

describe('runtime-status: getNotificationActionSource', () => {
  it('state only → state', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getNotificationActionSource({ state: { type: "a", timestamp: 100 } })');
    assert.equal(result.type, 'a');
  });

  it('event only → event', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getNotificationActionSource({ event: { type: "b", timestamp: 200 } })');
    assert.equal(result.type, 'b');
  });

  it('both, event newer → event', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getNotificationActionSource({ state: { type: "a", timestamp: 100 }, event: { type: "b", timestamp: 200 } })');
    assert.equal(result.type, 'b');
  });

  it('both, state newer → state', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getNotificationActionSource({ state: { type: "a", timestamp: 200 }, event: { type: "b", timestamp: 100 } })');
    assert.equal(result.type, 'a');
  });

  it('null → null', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getNotificationActionSource(null)'), null);
  });
});

// ── shouldStatusUseQueueSync ────────────────────────────────

describe('runtime-status: shouldStatusUseQueueSync', () => {
  it('llm_thinking → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldStatusUseQueueSync({ stage: "llm_thinking" })'), true);
  });

  it('llm_content → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldStatusUseQueueSync({ stage: "llm_content" })'), true);
  });

  it('llm_tool_call_building → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldStatusUseQueueSync({ stage: "llm_tool_call_building" })'), true);
  });

  it('tool_executing → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldStatusUseQueueSync({ stage: "tool_executing" })'), false);
  });

  it('idle → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldStatusUseQueueSync({ stage: "idle" })'), false);
  });

  it('empty object → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldStatusUseQueueSync({})'), false);
  });
});

// ── summarizeRuntimeToolNames ───────────────────────────────

describe('runtime-status: summarizeRuntimeToolNames', () => {
  it('empty array → ""', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('summarizeRuntimeToolNames([])'), '');
  });

  it('single tool → tool name', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('summarizeRuntimeToolNames(["read"])'), 'read');
  });

  it('two tools → comma-separated', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('summarizeRuntimeToolNames(["read", "write"])'), 'read, write');
  });

  it('three tools (zh) → first two + count', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('summarizeRuntimeToolNames(["read", "write", "grep"])'), 'read, write +1个');
  });

  it('four tools (zh) → first two + count', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('summarizeRuntimeToolNames(["read", "write", "grep", "ls"])'), 'read, write +2个');
  });

  it('three tools (en) → first two + count', () => {
    const ctx = loadRuntimeStatus({ currentLanguage: 'en' });
    assert.equal(ctx.run('summarizeRuntimeToolNames(["read", "write", "grep"])'), 'read, write +1');
  });

  it('not array → ""', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('summarizeRuntimeToolNames(null)'), '');
  });

  it('filters falsy entries', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('summarizeRuntimeToolNames([null, "", "read", undefined])'), 'read');
  });
});

// ── buildSyntheticRuntimeEntry ──────────────────────────────

describe('runtime-status: buildSyntheticRuntimeEntry', () => {
  it('valid agent → entry with correct fields', () => {
    const ctx = loadRuntimeStatus();
    const entry = ctx.run(`buildSyntheticRuntimeEntry({
      runtime_session_id: 'rt-1', id: 'ph', name: 'Programming Helper',
      active_workspace_display_name: 'My Session',
      active_workspace_session_id: 'sess-1', connected: true,
    })`);
    assert.equal(entry.id, 'rt-1');
    assert.equal(entry.runtimeId, 'rt-1');
    assert.equal(entry.ownerId, 'ph');
    assert.equal(entry.sessionId, 'sess-1');
    assert.equal(entry.name, 'My Session');
    assert.equal(entry.status, 'connected');
    assert.equal(entry.source, 'managed-runtime');
  });

  it('no runtime_session_id → null', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('buildSyntheticRuntimeEntry({ id: "ph" })'), null);
  });

  it('connected false → null', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('buildSyntheticRuntimeEntry({ runtime_session_id: "rt-1", connected: false })'), null);
  });

  it('fallback name from agent name', () => {
    const ctx = loadRuntimeStatus();
    const entry = ctx.run(`buildSyntheticRuntimeEntry({
      runtime_session_id: 'rt-1', id: 'ph', name: 'MyAgent',
    })`);
    assert.equal(entry.name, 'MyAgent Runtime');
  });
});

// ── shouldShowRuntimeStatus ─────────────────────────────────

describe('runtime-status: shouldShowRuntimeStatus', () => {
  it('callActive with expressive stage → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldShowRuntimeStatus({ callActive: true, stage: "llm_thinking" })'), true);
  });

  it('completed, recently updated → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldShowRuntimeStatus({ callActive: false, stage: "completed", updatedAt: Date.now() })'), true);
  });

  it('callActive false, idle → false', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldShowRuntimeStatus({ callActive: false, stage: "idle" })'), false);
  });

  it('failed, recently → true', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldShowRuntimeStatus({ callActive: false, stage: "failed", updatedAt: Date.now() })'), true);
  });

  it('stateType llm.char_count → true regardless', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('shouldShowRuntimeStatus({ callActive: false, stage: "idle" }, "llm.char_count")'), true);
  });
});

// ── getRuntimeTimerLabel ────────────────────────────────────

describe('runtime-status: getRuntimeTimerLabel', () => {
  it('with stageStartedAt 5s ago → "5s"', () => {
    const ctx = loadRuntimeStatus();
    ctx.run('var rt = { stageStartedAt: Date.now() - 5000 }');
    assert.equal(ctx.run('getRuntimeTimerLabel(rt)'), '5s');
  });

  it('stageStartedAt 0 → "0s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeTimerLabel({ stageStartedAt: 0 })'), '0s');
  });

  it('empty object → "0s"', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeTimerLabel({})'), '0s');
  });
});

// ── getRuntimeStageLabel ────────────────────────────────────

describe('runtime-status: getRuntimeStageLabel', () => {
  it('llm_thinking → phase_thinking', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "llm_thinking" })'), ctx.run('t("phase_thinking")'));
  });

  it('llm_content → phase_content', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "llm_content" })'), ctx.run('t("phase_content")'));
  });

  it('llm_tool_call_building → phase_tool_calling', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "llm_tool_call_building" })'), ctx.run('t("phase_tool_calling")'));
  });

  it('tool_executing → phase_tool_executing', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "tool_executing" })'), ctx.run('t("phase_tool_executing")'));
  });

  it('completed → phase_completed', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "completed" })'), ctx.run('t("phase_completed")'));
  });

  it('failed → phase_failed', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "failed" })'), ctx.run('t("phase_failed")'));
  });

  it('idle, not callActive → ""', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "idle" })'), '');
  });

  it('idle, callActive → phase_processing', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeStageLabel({ stage: "idle", callActive: true })'), ctx.run('t("phase_processing")'));
  });
});

// ── getCompactRuntimeLabel ──────────────────────────────────

describe('runtime-status: getCompactRuntimeLabel', () => {
  it('disconnected → runtime_status_disconnected', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_thinking" }, false)'), ctx.run('t("runtime_status_disconnected")'));
  });

  it('llm_thinking no chars (zh) → 思考中', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_thinking" }, true)'), '思考中');
  });

  it('llm_thinking with chars (zh) → 思考 N chars', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getCompactRuntimeLabel({ stage: "llm_thinking", thinkingChars: 42 }, true)');
    assert.ok(result.includes('思考'));
    assert.ok(result.includes('42'));
    assert.ok(result.includes(ctx.run('t("runtime_unit_chars")')));
  });

  it('llm_content no chars (zh) → 生成中', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_content" }, true)'), '生成中');
  });

  it('llm_tool_call_building (no streamToolNames) → 准备工具', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_tool_call_building" }, true)'), '准备工具');
  });

  it('llm_tool_call_building with streamToolNames → 准备工具 · names', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_tool_call_building", streamToolNames: ["read", "edit"] }, true)'), '准备工具 · read, edit');
  });

  it('llm_tool_call_building with single streamToolNames → 准备工具 · name', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_tool_call_building", streamToolNames: ["bash"] }, true)'), '准备工具 · bash');
  });

  it('llm_tool_call_building with 3+ streamToolNames (zh) → 准备工具 · first two + count', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_tool_call_building", streamToolNames: ["read", "write", "grep"] }, true)'), '准备工具 · read, write +1个');
  });

  it('llm_tool_call_building with streamToolNames (en) → Preparing Tools · names', () => {
    const ctx = loadRuntimeStatus({ currentLanguage: 'en' });
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "llm_tool_call_building", streamToolNames: ["read", "edit"] }, true)'), 'Preparing Tools · read, edit');
  });

  it('tool_executing with tools → 执行工具 · name', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "tool_executing", activeToolNames: ["read"] }, true)'), '执行工具 · read');
  });

  it('failed → 请求失败', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "failed" }, true)'), '请求失败');
  });

  it('completed → 已完成', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "completed" }, true)'), '已完成');
  });

  it('callActive, no active tool instances → 等待响应, even when an unpaired call sits in the transcript', () => {
    const ctx = loadRuntimeStatus();
    // The transcript has a toolCall with no result row yet. That is a rendering
    // gap, not an execution fact: the execution side reports zero live calls,
    // so the label falls through to the plain waiting text (ADR-0065), the same
    // as when the transcript is empty.
    ctx.run(`currentMessages = [{ role: "assistant", toolCalls: [{ id: "t1", name: "read" }] }]`);
    const withStaleRow = ctx.run('getCompactRuntimeLabel({ stage: "awaiting_runtime", callActive: true, toolCallCount: 1, activeToolCount: 0 }, true)');
    ctx.run(`currentMessages = []`);
    const withEmptyTranscript = ctx.run('getCompactRuntimeLabel({ stage: "awaiting_runtime", callActive: true, toolCallCount: 1, activeToolCount: 0 }, true)');
    assert.equal(withStaleRow, ctx.run('t("runtime_status_waiting_model")'));
    assert.equal(withStaleRow, withEmptyTranscript);
  });

  it('callActive with a live tool instance → 执行工具, regardless of the transcript', () => {
    const ctx = loadRuntimeStatus();
    ctx.run(`currentMessages = []`);
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "tool_executing", callActive: true, activeToolNames: ["read"], activeToolCount: 1 }, true)'), '执行工具 · read');
  });

  it('callActive, toolCallCount>0 but all tool calls completed → runtime_status_waiting_model', () => {
    const ctx = loadRuntimeStatus();
    ctx.run(`currentMessages = [
      { role: "assistant", toolCalls: [{ id: "t1", name: "read" }] },
      { role: "tool", toolCallId: "t1" }
    ]`);
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "awaiting_runtime", callActive: true, toolCallCount: 1, activeToolCount: 0 }, true)'), ctx.run('t("runtime_status_waiting_model")'));
  });

  it('callActive, no tools → runtime_status_waiting_model', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getCompactRuntimeLabel({ stage: "idle", callActive: true }, true)'), ctx.run('t("runtime_status_waiting_model")'));
  });
});

// ── getRuntimeSummary ───────────────────────────────────────

describe('runtime-status: getRuntimeSummary', () => {
  it('disconnected → runtime_status_disconnected', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeSummary({ stage: "llm_thinking" }, false)'), ctx.run('t("runtime_status_disconnected")'));
  });

  it('llm_thinking → runtime_status_thinking_active', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeSummary({ stage: "llm_thinking" }, true)'), ctx.run('t("runtime_status_thinking_active")'));
  });

  it('llm_content → runtime_status_streaming_active', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeSummary({ stage: "llm_content" }, true)'), ctx.run('t("runtime_status_streaming_active")'));
  });

  it('tool_executing with tools → includes tool name', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getRuntimeSummary({ stage: "tool_executing", activeToolNames: ["read"] }, true)');
    assert.ok(result.includes(ctx.run('t("runtime_status_executing_tools")')));
    assert.ok(result.includes('read'));
  });

  it('failed with lastErrorMessage → error message', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeSummary({ stage: "failed", lastErrorMessage: "oops" }, true)'), 'oops');
  });

  it('failed without message → runtime_status_failed', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeSummary({ stage: "failed" }, true)'), ctx.run('t("runtime_status_failed")'));
  });

  it('completed → runtime_status_completed', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeSummary({ stage: "completed" }, true)'), ctx.run('t("runtime_status_completed")'));
  });

  it('callActive, no chars → runtime_status_waiting_model', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run('getRuntimeSummary({ stage: "idle", callActive: true, charCount: 0, contentChars: 0, thinkingChars: 0 }, true)'), ctx.run('t("runtime_status_waiting_model")'));
  });

  it('callActive with no live tool instances → runtime_status_processing, whatever the transcript shows', () => {
    const ctx = loadRuntimeStatus();
    ctx.run(`currentMessages = [{ role: "assistant", toolCalls: [{ id: "t1", name: "read" }] }]`);
    // Same contract as the compact label: only the execution side decides
    // whether tools are running; an unpaired call row does not.
    assert.equal(ctx.run('getRuntimeSummary({ stage: "awaiting_runtime", callActive: true, toolCallCount: 1, activeToolCount: 0, charCount: 10, updatedAt: Date.now() }, true)'), ctx.run('t("runtime_status_processing")'));
  });

  it('callActive, stale data → runtime_status_stale', () => {
    const ctx = loadRuntimeStatus();
    ctx.run('var rt = { stage: "idle", callActive: true, charCount: 100, updatedAt: Date.now() - 10000 }');
    assert.equal(ctx.run('getRuntimeSummary(rt, true)'), ctx.run('t("runtime_status_stale")'));
  });

  it('llm_tool_call_building with streamToolNames → includes tool names', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getRuntimeSummary({ stage: "llm_tool_call_building", streamToolNames: ["read", "edit"] }, true)');
    assert.ok(result.includes(ctx.run('t("runtime_status_building_tools")')));
    assert.ok(result.includes('read'));
    assert.ok(result.includes('edit'));
  });

  it('llm_tool_call_building without streamToolNames → just label', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getRuntimeSummary({ stage: "llm_tool_call_building" }, true)');
    assert.equal(result, ctx.run('t("runtime_status_building_tools")'));
  });
});

// ── getPendingToolCallsFromMessages ─────────────────────────

describe('runtime-status: accepted state revision', () => {
  // 推送与查询读同一份副本，可能重复或乱序到达。页面按副本自带的单调版本
  // 接纳（ADR-0065）：不高于已接纳值的帧不写入，重复与迟到都不回退。
  function accept(ctx, revision, extra = '') {
    ctx.run(`currentRuntimeAgentId = 'rt-rev'; window.getCurrentSessionViewIdentity = () => ({ agentId: 'visitor', sessionId: 'visit-1' });`);
    return ctx.run(`acceptRuntimeStateRevision({ runtime: { stateRevision: ${revision} }${extra} }, 'rt-rev')`);
  }

  it('accepts a newer revision and refuses repeats, older frames and a stale query result', () => {
    const ctx = loadRuntimeStatus();
    accept(ctx, 1);
    assert.equal(accept(ctx, 3), true, 'a newer copy is accepted');
    assert.equal(accept(ctx, 3), false, 'a duplicate does not re-commit');
    assert.equal(accept(ctx, 2), false, 'an older copy cannot roll the view back');

    // This is the baseline defect: a query that read "running" before the
    // terminal push resolved afterwards; its older revision must be dropped.
    assert.equal(accept(ctx, 4), true);
    assert.equal(accept(ctx, 3, ', state: { type: "llm.char_count" }'), false);
  });

  it('leaves copies without a revision unrestricted so an older execution side still works', () => {
    const ctx = loadRuntimeStatus();
    ctx.run(`currentRuntimeAgentId = 'rt-rev'; window.getCurrentSessionViewIdentity = () => ({ agentId: 'visitor', sessionId: 'visit-1' });`);
    assert.equal(ctx.run(`acceptRuntimeStateRevision({ runtime: { stage: 'idle' } }, 'rt-rev')`), true);
    assert.equal(ctx.run(`acceptRuntimeStateRevision({}, 'rt-rev')`), true);
  });

  it('separates visits: a new session view is not blocked by the previous visit’s revision', () => {
    const ctx = loadRuntimeStatus();
    accept(ctx, 9);
    ctx.run(`window.getCurrentSessionViewIdentity = () => ({ agentId: 'visitor', sessionId: 'visit-2' })`);
    assert.equal(ctx.run(`acceptRuntimeStateRevision({ runtime: { stateRevision: 1 } }, 'rt-rev')`), true);
  });

  it('drops the accepted revision on a reset, so the same visit can start over', () => {
    const ctx = loadRuntimeStatus();
    accept(ctx, 5);
    assert.equal(accept(ctx, 2), false);
    ctx.run('resetAcceptedRuntimeStateRevision()');
    assert.equal(accept(ctx, 1), true);
  });
});

describe('runtime-status: getPendingToolCallsFromMessages', () => {
  it('empty array → []', () => {
    const ctx = loadRuntimeStatus();
    deepLoose(ctx.run('getPendingToolCallsFromMessages([])'), []);
  });

  it('no toolCalls → []', () => {
    const ctx = loadRuntimeStatus();
    deepLoose(ctx.run('getPendingToolCallsFromMessages([{ role: "user", content: "hi" }])'), []);
  });

  it('pending tool call (no completion) → returned', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getPendingToolCallsFromMessages([{ role: "assistant", toolCalls: [{ id: "t1", name: "read" }] }])');
    assert.equal(result.length, 1);
    assert.equal(result[0].id, 't1');
  });

  it('completed tool call → filtered out', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getPendingToolCallsFromMessages([{ role: "assistant", toolCalls: [{ id: "t1" }] }, { role: "tool", toolCallId: "t1" }])');
    assert.equal(result.length, 0);
  });

  it('partial completion → only pending returned', () => {
    const ctx = loadRuntimeStatus();
    const result = ctx.run('getPendingToolCallsFromMessages([{ role: "assistant", toolCalls: [{ id: "t1" }, { id: "t2" }] }, { role: "tool", toolCallId: "t1" }])');
    assert.equal(result.length, 1);
    assert.equal(result[0].id, 't2');
  });
});

// ── isRuntimeCalling ────────────────────────────────────────

describe('runtime-status: isRuntimeCalling', () => {
  it('active runtime → true', () => {
    const ctx = loadRuntimeStatus({ _agentCallActive: new Map([['rt-1', true]]) });
    assert.equal(ctx.run('isRuntimeCalling("rt-1")'), true);
  });

  it('inactive runtime → false', () => {
    const ctx = loadRuntimeStatus({ _agentCallActive: new Map() });
    assert.equal(ctx.run('isRuntimeCalling("rt-2")'), false);
  });

  it('empty string → false (normalized to empty)', () => {
    const ctx = loadRuntimeStatus({ _agentCallActive: new Map([['', true]]) });
    assert.equal(ctx.run('isRuntimeCalling("")'), false);
  });

  it('null → false', () => {
    const ctx = loadRuntimeStatus({ _agentCallActive: new Map() });
    assert.equal(ctx.run('isRuntimeCalling(null)'), false);
  });
});

describe('runtime-status: sidebar disconnect semantics', () => {
  it('keeps an actually disconnected entry disconnected', () => {
    const ctx = loadRuntimeStatus();
    assert.equal(ctx.run(`isSidebarRuntimeDisconnected({
      status: 'disconnected',
      sidebarOperation: { phase: 'degraded' }
    })`), true);
  });
});

describe('runtime-status: context guard trip toast', () => {
  function loadWithToastSpy() {
    const ctx = loadRuntimeStatus({ currentRuntimeAgentId: 'rt-1' });
    ctx.run(`window.ClawToast = { shown: [], show(o) { this.shown.push(o); } }`);
    return ctx;
  }

  it('toasts once for a fresh interrupt trip and stays silent for repeats', () => {
    const ctx = loadWithToastSpy();
    const trip = { at: Date.now() + 5000, thresholdTokens: 800, inputTokens: 820, reason: 'x', mode: 'interrupt' };
    ctx.run(`applyContextGuardStatus({ status: { armed: false, trip: ${JSON.stringify(trip)} } }, 'rt-1')`);
    ctx.run(`applyContextGuardStatus({ status: { armed: false, trip: ${JSON.stringify(trip)} } }, 'rt-1')`);
    const shown = ctx.run('window.ClawToast.shown');
    assert.equal(shown.length, 1);
    assert.equal(shown[0].status, 'warning');
    assert.match(shown[0].description, /820/);
  });

  it('stays silent for rotate trips: the thread relay indicator carries the process', () => {
    const ctx = loadWithToastSpy();
    const trip = { at: Date.now() + 5000, thresholdTokens: 800, inputTokens: 820, reason: 'x', mode: 'rotate' };
    ctx.run(`applyContextGuardStatus({ status: { mode: 'rotate', trip: ${JSON.stringify(trip)} } }, 'rt-1')`);
    assert.equal(ctx.run('window.ClawToast.shown.length'), 0);
  });

  it('ignores trips from before the page loaded (reload / session switch back)', () => {
    const ctx = loadWithToastSpy();
    ctx.run(`applyContextGuardStatus({ status: { armed: false, trip: {
      at: 123, thresholdTokens: 800, inputTokens: 820, reason: 'x',
    } } }, 'rt-1')`);
    assert.equal(ctx.run('window.ClawToast.shown.length'), 0);
  });

  it('ignores payloads without a trip and foreign runtimes', () => {
    const ctx = loadWithToastSpy();
    ctx.run(`applyContextGuardStatus({ status: { armed: true, trip: null } }, 'rt-1')`);
    ctx.run(`applyContextGuardStatus({ status: { trip: { at: Date.now() + 5000 } } }, 'rt-other')`);
    assert.equal(ctx.run('window.ClawToast.shown.length'), 0);
  });
});
