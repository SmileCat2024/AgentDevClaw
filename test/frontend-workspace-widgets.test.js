import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, icon } from '../public/src/modules/widget-ui.js';
import ph, { __programmingHelperWidgets as phInternals } from '../public/src/widgets/programming-helper.js';
import coder, { __coderWidgets as coderInternals } from '../public/src/widgets/coder.js';
import memo, { __memoWidgets as memoInternals } from '../public/src/widgets/memo.js';
import qqbot, { __qqbotWidgets as qqbotInternals } from '../public/src/widgets/qqbot.js';
import studio, { __agentStudioWidgets as studioInternals } from '../public/src/widgets/agent-studio.js';
import workshop, { __creativeWorkshopWidgets as workshopInternals } from '../public/src/widgets/creative-workshop.js';

/**
 * 六个工作空间提供方（public/src/widgets/<agentId>.js）的契约与行为。模块是真实
 * ESM import（只依赖纯函数 widget-ui，不碰 window）：被测的是生产代码，fetch 与
 * 宿主能力用注入替代。每条用例对应一项承诺：
 *   取数   打哪个端点、带什么参数、丢掉什么坏数据；
 *   渲染   每档尺寸（列×行）画什么、内容转义、状态点 / 徽标按数据取；
 *   交互   动作把什么交给宿主（ctx.openSession / openThread / navigate）。
 * 尺寸档是用户的钦点范围：多一档少一档都会改测试。
 */

function stubFetch(responses) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const hit = responses.find(([prefix]) => String(url).startsWith(prefix));
    if (!hit) throw new Error(`unexpected fetch ${url}`);
    const [, status, body] = hit;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const SPAN = { '1x1': { cols: 1, rows: 1 }, '2x1': { cols: 2, rows: 1 }, '2x2': { cols: 2, rows: 2 }, '3x2': { cols: 3, rows: 2 }, '4x1': { cols: 4, rows: 1 }, '4x2': { cols: 4, rows: 2 } };

/** 假 ctx：与桌面注入面同形；时间格式化换成确定性的桩，断言不依赖当前时钟。 */
function makeCtx(widget, overrides = {}) {
  const calls = { openSession: [], openThread: [], navigate: [], threads: [] };
  const { size = '2x1', ...rest } = overrides;
  return {
    calls,
    size, lang: 'zh', isZh: true, editing: false,
    span: SPAN[size] || SPAN['2x1'],
    box: { width: 528, height: 142 },
    escapeHtml, icon,
    timeAgo: (value) => `t:${value}`,
    action: (name) => `${widget.id}.${name}`,
    widgetState: null,
    workspaces: () => [{ id: 'memo', name: 'Memo 智能备忘录' }, { id: 'coder', name: 'Coder' }],
    thread: (threadId) => { calls.threads.push(threadId); return null; },
    isAgentConnected: () => false,
    openSession: (agentId, sessionId) => { calls.openSession.push([agentId, sessionId]); },
    openThread: (agentId, threadId) => { calls.openThread.push([agentId, threadId]); return Promise.resolve({ ok: true }); },
    navigate: (agentId) => { calls.navigate.push(agentId); return Promise.resolve(true); },
    ...rest,
  };
}

const rows = (html) => html.match(/<((?:button|div)) class="hd-row"[^>]*>[\s\S]*?<\/\1>/g) || [];

describe('编程小助手 · 最近对话', () => {
  const widget = phInternals.recentWidget;

  it('取数：跨全部目录与项目的最近 8 条对话（ownership=all），从带游标的信封里取列表，丢掉没有 id 的坏记录', async () => {
    const fetch = stubFetch([['/protoclaw/prebuilt_sessions', 200, { revision: 7, sessions: [{ id: 's1', title: 'A' }, { title: 'no id' }, null] }]]);
    try {
      const data = await widget.load();
      const url = new URL(fetch.calls[0], 'http://x');
      assert.deepEqual([url.pathname, url.searchParams.get('agentId'), url.searchParams.get('ownership'), url.searchParams.get('limit')],
        ['/protoclaw/prebuilt_sessions', 'programming-helper', 'all', '8']);
      assert.deepEqual(data.sessions.map((s) => s.id), ['s1'], '坏记录不进数据');
    } finally { fetch.restore(); }
  });

  it('渲染：1×1 带标题画至多 2 行，2×1 画至多 4 行；标题转义、无标题给「未命名会话」、更新时间在右侧', () => {
    const sessions = Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, title: i === 0 ? '<b>注入</b>' : (i === 1 ? '' : `对话 ${i}`), updatedAt: 1000 + i }));
    const wide = widget.render({ sessions }, makeCtx(widget));
    assert.equal(rows(wide).length, 4);
    assert.match(wide, /data-action="programming-helper\.recent\.open" data-session="s0"/);
    assert.match(wide, /&lt;b&gt;注入&lt;\/b&gt;/, '标题转义');
    assert.doesNotMatch(wide, /<b>注入/, '不出现未转义的标题');
    assert.match(wide, /未命名会话/);
    assert.match(wide, /hd-meta">t:1000/, '更新时间经注入的 timeAgo');
    assert.doesNotMatch(wide, /<h3 class="hd-title">/, '2×1 不重复画卡片标题');
    const small = widget.render({ sessions }, makeCtx(widget, { size: '1x1' }));
    assert.equal(rows(small).length, 2);
    assert.match(small, /<h3 class="hd-title">最近对话<\/h3>/);
    const empty = widget.render({ sessions: [] }, makeCtx(widget));
    assert.match(empty, /还没有对话/);
    assert.equal(rows(empty).length, 0, '空数据不画行');
  });

  it('交互：点一行把会话交给宿主打开（固定编程小助手）；没有会话 id 什么都不做', async () => {
    const ctx = makeCtx(widget);
    await widget.actions.open({ dataset: { session: 's7' } }, null, ctx);
    await widget.actions.open({ dataset: {} }, null, ctx);
    assert.deepEqual(ctx.calls.openSession, [['programming-helper', 's7']]);
  });
});

describe('Coder · 线程', () => {
  const widget = coderInternals.threadsWidget;
  const thread = (lifeState, extra = {}) => ({ threadId: `t-${lifeState}`, lifeState, headSessionTitle: `${lifeState} 线程`, lastEventAt: 100, ...extra });

  it('只列活着的线程：执行中 → 待投递 → 空闲，同状态内最近有事件的在前；已归档 / 已关闭 / 未知状态不列', async () => {
    const fetch = stubFetch([['/protoclaw/threads', 200, { threads: [
      thread('idle', { threadId: 'idle-old', lastEventAt: 1 }),
      thread('archived'), thread('closed'), thread('weird'),
      thread('executing', { threadId: 'exec-new', lastEventAt: 9 }),
      thread('executing', { threadId: 'exec-old', lastEventAt: 3 }),
      thread('pending-commands'),
      thread('idle', { threadId: 'idle-new', lastEventAt: 50 }),
    ] }]]);
    try {
      const data = await widget.load();
      assert.equal(fetch.calls[0], '/protoclaw/threads?agentId=coder');
      assert.deepEqual(data.threads.map((t) => t.threadId), ['exec-new', 'exec-old', 't-pending-commands', 'idle-new', 'idle-old']);
    } finally { fetch.restore(); }
  });

  it('渲染：2×1 每行状态点与状态文案随 lifeState，标题取 headSessionTitle；1×1 是执行 / 待投递 / 空闲的计数', async () => {
    const data = await (async () => {
      const fetch = stubFetch([['/protoclaw/threads', 200, { threads: [thread('executing'), thread('idle', { headSessionTitle: '' }), thread('pending-commands'), thread('archived')] }]]);
      try { return await widget.load(); } finally { fetch.restore(); }
    })();
    const wide = widget.render(data, makeCtx(widget));
    const [exec, pending, idle] = rows(wide);
    assert.equal(rows(wide).length, 3);
    assert.match(exec, /hd-dot is-on"[\s\S]*?executing 线程[\s\S]*?执行中 · t:100/);
    assert.match(pending, /hd-dot is-todo"[\s\S]*?待投递/);
    assert.match(idle, /hd-dot is-idle"[\s\S]*?未命名线程[\s\S]*?空闲/, '无标题的线程给「未命名线程」');
    const small = widget.render(data, makeCtx(widget, { size: '1x1' }));
    assert.match(small, /1 个线程执行中/);
    assert.match(small, /1 个待投递 · 1 个空闲/);
    const none = widget.render({ threads: [] }, makeCtx(widget, { size: '1x1' }));
    assert.match(none, /hd-dot is-idle"[\s\S]*?没有线程在执行/);
    assert.match(widget.render({ threads: [] }, makeCtx(widget)), /还没有线程/);
  });

  it('交互：点一行按线程打开（Coder 的会话以线程寻址）', async () => {
    const ctx = makeCtx(widget);
    await widget.actions.open({ dataset: { thread: 't-1' } }, null, ctx);
    assert.deepEqual(ctx.calls.openThread, [['coder', 't-1']]);
  });
});

describe('Memo · 提醒', () => {
  const widget = memoInternals.remindersWidget;
  const NOW = new Date(2026, 11, 21, 10, 0, 0).getTime();
  const at = (offsetMs) => new Date(NOW + offsetMs).toISOString();

  it('到期表述：过期 / 今天 / 明天 / 本周 / 更晚，中英各一句；不可解析的 fire_at 给空串', () => {
    const badge = (fireAt, zh = true) => memoInternals.dueBadge({ fire_at: fireAt }, NOW, zh);
    assert.deepEqual([badge(at(-2 * 3600000)), badge(at(-3 * 86400000)), badge(at(40 * 60000)), badge(at(-25 * 60000)), badge(at(5 * 60000))],
      [{ text: '已过期 2 小时', overdue: true }, { text: '已过期 3 天', overdue: true }, { text: '40 分钟后', overdue: false }, { text: '已过期 25 分钟', overdue: true }, { text: '5 分钟后', overdue: false }]);
    assert.equal(badge(at(-2 * 3600000), false).text, '2h overdue');
    assert.equal(badge(at(40 * 60000), false).text, 'in 40m');
    assert.match(badge(new Date(2026, 11, 22, 9, 30).toISOString()).text, /^明天 09:30$/);
    assert.match(badge(new Date(2026, 11, 24, 9, 30).toISOString()).text, /^周四 09:30$/);
    assert.match(badge(new Date(2027, 0, 15, 9, 30).toISOString()).text, /2027/);
    assert.deepEqual(badge('not a date'), { text: '', overdue: false });
  });

  it('取数：未完成的提醒按到期时间升序，已完成的和空内容不列，不可解析的排最后', async () => {
    const fetch = stubFetch([['/protoclaw/memo-app/reminders', 200, { reminders: [
      { id: 'late', status: 'pending', fire_at: at(3600000), content: '晚的' },
      { id: 'done', status: 'fired', fire_at: at(1000), content: '已完成' },
      { id: 'soon', status: 'pending', fire_at: at(60000), content: '早的' },
      { id: 'blank', status: 'pending', fire_at: at(2000), content: '  ' },
      { id: 'nodate', status: 'pending', fire_at: '', content: '没写时间' },
    ] }]]);
    try {
      const data = await widget.load();
      assert.equal(fetch.calls[0], '/protoclaw/memo-app/reminders');
      assert.deepEqual(data.reminders.map((r) => r.id), ['soon', 'late', 'nodate']);
    } finally { fetch.restore(); }
  });

  it('渲染：2×1 画至多 4 行，过期的提醒红点红字、未到期的空心点；1×1 是计数加最早的一条', () => {
    // 渲染按真实时钟算到期：夹具用相对当下的时间，断言只锁定与钟点无关的部分
    const reminders = [
      { content: '过期的事', fire_at: new Date(Date.now() - 2 * 3600000).toISOString() },
      { content: '快到的事 <i>', fire_at: new Date(Date.now() + 40 * 60000).toISOString() },
      { content: '第四件', fire_at: new Date(Date.now() + 3 * 86400000).toISOString() },
      { content: '第五件', fire_at: new Date(Date.now() + 4 * 86400000).toISOString() },
      { content: '第六件', fire_at: new Date(Date.now() + 5 * 86400000).toISOString() },
    ];
    const ctx = makeCtx(widget);
    const wide = widget.render({ reminders }, ctx);
    const [overdue, soon] = rows(wide);
    assert.equal(rows(wide).length, 4);
    assert.match(overdue, /hd-dot is-bad"[\s\S]*?过期的事[\s\S]*?hd-meta is-bad">已过期 2 小时/);
    assert.match(soon, /hd-dot is-todo"[\s\S]*?快到的事 &lt;i&gt;/, '未到期的提醒是空心点，内容转义');
    const small = widget.render({ reminders }, makeCtx(widget, { size: '1x1' }));
    assert.match(small, /<strong>5<\/strong>/);
    assert.match(small, /过期的事/);
    assert.match(widget.render({ reminders: [] }, makeCtx(widget)), /没有待办的提醒/);
  });
});

describe('IM 渠道 · 线路', () => {
  const widget = qqbotInternals.linesWidget;
  const bundle = (workspaceConfig = {}, extra = {}) => ({ workspaceConfig, qqConfig: { appId: 'a', clientSecret: 's' }, ...extra });

  it('门户渠道取接线员线路的 carrier；接线员线路不存在或没 carrier 即未接渠道', () => {
    const lines = [{ carrier: '', boundTarget: { threadId: 'op' } }, { carrier: 'qq', boundTarget: { threadId: 'op' } }];
    assert.equal(qqbotInternals.portalCarrier({ operatorThreadId: 'op', lines }), 'qq');
    assert.equal(qqbotInternals.portalCarrier({ operatorThreadId: 'other', lines }), '');
    assert.equal(qqbotInternals.portalCarrier({ lines }), '');
  });

  it('渠道标签只列在用的：门户代理的渠道在前，其后按线路顺序取各线路配置的渠道；去重、没配置渠道的线路不列，配置里其它已填凭证的渠道不列', () => {
    const lines = [{ carrier: 'weixin' }, { carrier: '' }, { carrier: 'qq' }, { carrier: 'weixin' }];
    assert.deepEqual(qqbotInternals.inUseChannels('qq', lines), ['qq', 'weixin'], '门户 qq 在前；线路的微信、qq 去重；空渠道的线路不列');
    assert.deepEqual(qqbotInternals.inUseChannels('', [{ carrier: 'feishu' }]), ['feishu'], '门户没接渠道时只有线路的');
    assert.deepEqual(qqbotInternals.inUseChannels('', []), []);
  });

  it('取数：只留有 id 或 label 的线路，绑定只在 agentId 与 threadId 都有时成立；门户状态取宿主的在线投影；渠道标签按门户与线路的 carrier 算，不看配置里的凭证', async () => {
    const fetch = stubFetch([['/protoclaw/im_workspace_bundle', 200, bundle({
      operatorThreadId: 'th1',
      lines: [
        { id: 'l1', label: '一线', carrier: 'qq', boundTarget: { agentId: 'memo', threadId: 'th1' } },
        { id: 'l2', label: '二线', boundTarget: { agentId: 'memo' } },
        { boundTarget: null },
      ],
    }, { qqConfig: { appId: 'a', clientSecret: 's' }, weixinConfig: { configured: true } })]]);
    try {
      const data = await widget.load(makeCtx(widget, { isAgentConnected: (id) => id === 'qqbot' }));
      assert.equal(fetch.calls[0], '/protoclaw/im_workspace_bundle');
      assert.deepEqual([data.connected, data.carrier, data.channels, data.lines.map((l) => [l.id, l.bound])],
        [true, 'qq', ['qq'], [['l1', { agentId: 'memo', threadId: 'th1' }], ['l2', null]]]);
    } finally { fetch.restore(); }
  });

  const linesData = {
    connected: true, carrier: 'qq', channels: ['qq', 'weixin'],
    lines: [
      { id: 'l1', label: '一线', carrier: 'qq', bound: { agentId: 'memo', threadId: 'th1' } },
      { id: 'l2', label: '二线', carrier: '', bound: null },
      { id: 'l3', label: '三线', carrier: 'qq', bound: { agentId: 'ghost', threadId: 'th9' } },
      { id: 'l4', label: '四线', carrier: 'feishu', bound: null },
    ],
  };

  it('渲染：2×1 空闲线路不可点、已绑定的显示「工作空间 › 线程」并可点开线程，状态行与渠道徽标随数据；1×1 是门户状态加计数', () => {
    const ctx = makeCtx(widget, { thread: (id) => (id === 'th1' ? { title: '备忘线程' } : null) });
    const wide = widget.render(linesData, ctx);
    const [bound, idle, unknown] = rows(wide);
    assert.equal(rows(wide).length, 3, '2×1 列至多 3 条线路');
    assert.match(bound, /<button class="hd-row" type="button" data-action="qqbot\.lines\.openLine" data-thread="th1" data-agent="memo"[\s\S]*?一线[\s\S]*?Memo 智能备忘录 › 备忘线程/);
    assert.match(idle, /^<div class="hd-row">[\s\S]*?二线[\s\S]*?空闲/, '空闲线路不是按钮');
    assert.match(unknown, /data-agent="ghost"[\s\S]*?ghost › th9/, '工作空间名与线程标题都取不到时退回 id');
    assert.match(wide, /QQ 门户运行中/);
    assert.equal((wide.match(/class="hd-chip"/g) || []).length, 2, '在用渠道各一枚徽标');
    const small = widget.render(linesData, makeCtx(widget, { size: '1x1' }));
    assert.match(small, /hd-dot is-on"[\s\S]*?QQ 门户运行中[\s\S]*?4 条线路 · 2 条已接线/, '1×1：门户状态 + 线路计数（部分接线）');
    const idleOnly = widget.render({ ...linesData, lines: linesData.lines.map((line) => ({ ...line, bound: null })) }, makeCtx(widget, { size: '1x1' }));
    assert.match(idleOnly, /4 条线路，均空闲/, '1×1：全部空闲时不写「0 条」');
    const stopped = widget.render({ ...linesData, connected: false, carrier: '' }, makeCtx(widget, { size: '1x1' }));
    assert.match(stopped, /hd-dot is-bad"[\s\S]*?门户未启动/);
  });

  it('色块（qqbot.line-tiles，默认不上桌）：2×1 至多四块，渠道在上、线路名与目标在下；空闲块不可点', () => {
    const tiles = qqbotInternals.lineTilesWidget;
    assert.deepEqual(tiles.sizes, ['2x1']);
    assert.equal(tiles.defaultHidden, true);
    const ctx = makeCtx(tiles, { thread: (id) => (id === 'th1' ? { title: '备忘线程' } : null) });
    const html = tiles.render(linesData, ctx);
    assert.equal((html.match(/class="hd-tile[ "]/g) || []).length, 4);
    assert.match(html, /<button class="hd-tile" type="button" data-action="qqbot\.line-tiles\.openLine" data-thread="th1" data-agent="memo"[\s\S]*?hd-tile-ch">QQ[\s\S]*?hd-dot is-on[\s\S]*?<b class="hd-tile-name">一线<\/b>[\s\S]*?Memo 智能备忘录 › 备忘线程/);
    assert.match(html, /<div class="hd-tile is-idle">[\s\S]*?<b class="hd-tile-name">二线<\/b>[\s\S]*?idle/, '空闲线路是不可点的块');
    assert.doesNotMatch(html, /进入 IM 渠道|条已绑定/, '打开 IM 渠道走卡头悬停按钮，卡身不放入口链接与线路计数');
    assert.equal(tiles.actions.open, undefined, '打开提供方由桌面壳缺省处理，组件不自带 open');
  });

  it('交互：点已绑定的线路按线程打开，agentId 与 threadId 都交给宿主', async () => {
    const ctx = makeCtx(widget);
    await widget.actions.openLine({ dataset: { thread: 'th1', agent: 'memo' } }, null, ctx);
    await widget.actions.openLine({ dataset: { thread: 'th1' } }, null, ctx);
    assert.deepEqual(ctx.calls.openThread, [['memo', 'th1']], '缺 agentId 不打开');
  });
});

describe('Agent Studio · Feature', () => {
  const widget = studioInternals.featuresWidget;

  it('取数：读 agent-studio 工作空间状态里的 feature 投影，按最近更新倒序，没有 id 的不列', async () => {
    const fetch = stubFetch([['/protoclaw/workspace_state', 200, { studioFeatures: [
      { id: 'b', name: '旧', status: 'verified', updatedAt: '2026-12-01T00:00:00.000Z', directoryExists: true },
      { name: '没有 id' },
      { id: 'a', name: '新', status: 'implemented', updatedAt: '2026-12-20T00:00:00.000Z', directoryExists: true },
    ] }]]);
    try {
      const data = await widget.load();
      assert.equal(fetch.calls[0], '/protoclaw/workspace_state?agentId=agent-studio');
      assert.deepEqual(data.features.map((f) => f.id), ['a', 'b']);
    } finally { fetch.restore(); }
  });

  it('1×1（只声明这一档）：目录还在的 feature 计数 + 已验证数量（已验证与已快照都算）；打开 Studio 由卡头悬停按钮缺省导航，卡身不放链接', () => {
    const features = [
      { id: 'a', name: '新 <f>', status: 'verified', directoryExists: true },
      { id: 'b', name: '删了', status: 'implemented', directoryExists: false },
      { id: 'c', name: '快照', status: 'snapshotted', directoryExists: true },
      { id: 'd', name: '未知状态', status: 'weird', directoryExists: true },
      { id: 'e', name: '第五', status: 'mounted', directoryExists: true },
    ];
    const html = widget.render({ features }, makeCtx(widget, { size: '1x1' }));
    assert.match(html, /<strong>4<\/strong><small>个 feature<\/small>/);
    assert.match(html, /2 个已验证/);
    assert.doesNotMatch(html, /hd-foot|打开 Agent Studio/, '打开入口不在卡身重复');
    assert.equal(rows(html).length, 0, '1×1 不画行');
    assert.equal(widget.actions, undefined, '组件不自带 open：桌面壳按提供方缺省导航到 agent-studio');
  });
});

describe('创意工坊 · 最近的项目与作品封面墙', () => {
  const widget = workshopInternals.projectsWidget;
  const covers = workshopInternals.coversWidget;
  // 服务端 recent_projects 的形状：按最近活动排好、带封面来源；「默认」卡片 id 与 name 都为空
  const projects = [
    { id: '', name: '', at: 1703000000000, cover: 'auto' },
    { id: 'cwp_abc', name: '片头 <b>', at: 1702000000000, cover: 'pinned' },
    { id: 'cwp_def', name: '纪录片', at: 1701000000000, cover: 'none' },
    { id: 'cwp_ghi', name: '海报', at: 1700000000000, cover: 'auto' },
    ...Array.from({ length: 4 }, (_, i) => ({ id: `cwp_${i}`, name: `项目 ${i}`, at: 1600000000000 + i, cover: 'none' })),
  ];
  const works = Array.from({ length: 9 }, (_, i) => ({
    id: `w${i}`,
    name: i === 0 ? '片头 <b>' : `作品 ${i}`,
    tool: i % 2 ? 'remotion' : 'photo',
    at: 1000 + i,
    project: i === 1 ? 'cwp_abc' : '',
    projectName: i === 1 ? '纪录片' : '',
  }));

  it('取数：跨项目最近 8 个项目（服务端已按最近活动排好），丢掉没有 id 的坏记录', async () => {
    const fetch = stubFetch([['/protoclaw/creative_workshop/recent_projects', 200, { projects: [{ id: 'cwp_a', name: 'A' }, { name: 'no id' }, null] }]]);
    try {
      const data = await widget.load();
      assert.equal(fetch.calls[0], '/protoclaw/creative_workshop/recent_projects?limit=8');
      assert.deepEqual(data.projects.map((p) => p.id), ['cwp_a']);
    } finally { fetch.restore(); }
  });

  it('最近的项目 2×1：标题 + 两格；封面铺满格子（图按项目取）、名称转义、「默认」由界面命名、时间走 timeAgo；没有封面的格子用色阶且不请求图', () => {
    const ctx = makeCtx(widget);
    const html = widget.render({ projects }, ctx);
    assert.match(html, /<h3 class="hd-title">最近的项目<\/h3>/);
    const tiles = html.match(/<button class="hd-project[^"]*" type="button" data-action="creative-workshop\.projects\.open" title="[^"]*">[\s\S]*?<\/button>/g) || [];
    assert.equal(tiles.length, 2, '2×1 画两格');
    assert.match(tiles[0], /^<button class="hd-project is-cover" type="button" data-action="creative-workshop\.projects\.open" title="默认">/, '有封面的格子标 is-cover，提示文字是名字');
    assert.match(tiles[0], /<img class="hd-project-cover" src="\/protoclaw\/creative_workshop\/cover_file\?project=" alt="" loading="lazy">/, '「默认」的封面按空 id 取');
    assert.match(tiles[0], /<b>默认<\/b><small>t:1703000000000<\/small>/, '「默认」由界面命名；最近活动时间走 timeAgo');
    assert.match(tiles[1], /title="片头 &lt;b&gt;"[\s\S]*cover_file\?project=cwp_abc[\s\S]*<b>片头 &lt;b&gt;<\/b>/, '名称转义，图按项目 id 取');
    const blank = widget.render({ projects: projects.slice(2, 3) }, ctx);
    assert.match(blank, /^<h3 class="hd-title">最近的项目<\/h3><div class="hd-projects is-c2"><button class="hd-project tone-1" type="button"/, '没有封面的格子用桌面色阶、不带 is-cover');
    assert.doesNotMatch(blank, /<img/, '没有封面不请求图');
    assert.match(blank, /<b>纪录片<\/b><small>t:1701000000000<\/small>/);
    assert.doesNotMatch(html, /hd-foot|进入创意工坊/, '打开工坊走卡头悬停按钮');
  });

  it('封面的 <img src> 经 ctx.assetUrl 过部署前缀（子路径部署下不落到站点根）', () => {
    const ctx = makeCtx(widget, { assetUrl: (path) => `/advclaw${path}` });
    const html = widget.render({ projects }, ctx);
    assert.match(html, /<img class="hd-project-cover" src="\/advclaw\/protoclaw\/creative_workshop\/cover_file\?project=cwp_abc"/);
  });

  it('尺寸档：2×1 两格一行；2×2 四格两行；4×2 八格四列；由「最近作品」改名而来，空态有说明', () => {
    assert.deepEqual([widget.sizes, widget.defaultSize, widget.replaces], [['2x1', '2x2', '4x2'], '2x1', ['creative-workshop.works']]);
    const count = (size) => (widget.render({ projects }, makeCtx(widget, { size })).match(/<button class="hd-project/g) || []).length;
    assert.deepEqual([count('2x1'), count('2x2'), count('4x2')], [2, 4, 8]);
    assert.match(widget.render({ projects }, makeCtx(widget, { size: '2x2' })), /class="hd-projects is-c2"/);
    assert.match(widget.render({ projects }, makeCtx(widget, { size: '4x2' })), /class="hd-projects is-c4"/);
    assert.match(widget.render({ projects: [] }, makeCtx(widget)), /还没有项目/);
  });

  it('作品封面墙取数：跨项目最近 8 件成品，没有名字的不列', async () => {
    const fetch = stubFetch([['/protoclaw/creative_workshop/recent_works', 200, { works: [{ id: 'w1', name: '海报' }, { id: 'w0' }] }]]);
    try {
      const data = await covers.load();
      assert.equal(fetch.calls[0], '/protoclaw/creative_workshop/recent_works?limit=8');
      assert.deepEqual(data.works.map((w) => w.id), ['w1']);
    } finally { fetch.restore(); }
  });

  it('封面墙（默认不上桌）声明：2×1 / 2×2（默认）/ 4×2，格数随尺寸 2 / 4 / 8', () => {
    assert.equal(covers.defaultHidden, true);
    assert.deepEqual(covers.sizes, ['2x1', '2x2', '4x2']);
    assert.equal(covers.defaultSize, '2x2');
    const two = covers.render({ works }, makeCtx(covers, { size: '2x1' }));
    assert.equal((two.match(/class="hd-cover-tile tone-/g) || []).length, 2);
    assert.match(two, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\);grid-template-rows:repeat\(1,minmax\(0,1fr\)\)/);
    const four = covers.render({ works }, makeCtx(covers, { size: '2x2' }));
    assert.equal((four.match(/class="hd-cover-tile tone-/g) || []).length, 4);
    assert.match(four, /grid-template-rows:repeat\(2,minmax\(0,1fr\)\)/);
    const eight = covers.render({ works }, makeCtx(covers, { size: '4x2' }));
    assert.equal((eight.match(/class="hd-cover-tile tone-/g) || []).length, 8);
    assert.match(eight, /grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
    assert.match(eight, /hd-cover-name">片头 &lt;b&gt;<\/span>/, '封面墙上名称压在图上且转义');
  });

  it('交互：点项目格或封面进创意工坊工作空间', async () => {
    const ctx = makeCtx(widget);
    await widget.actions.open({}, null, ctx);
    await covers.actions.open({}, null, ctx);
    assert.deepEqual(ctx.calls.navigate, ['creative-workshop', 'creative-workshop']);
  });
});

describe('提供方模块契约', () => {
  const providers = [['programming-helper', ph], ['coder', coder], ['memo', memo], ['qqbot', qqbot], ['agent-studio', studio], ['creative-workshop', workshop]];
  const expected = {
    'programming-helper.recent': ['1x1', '2x1'],
    'coder.threads': ['1x1', '2x1'],
    'memo.reminders': ['1x1', '2x1'],
    'qqbot.lines': ['1x1', '2x1'],
    'qqbot.line-tiles': ['2x1'],
    'agent-studio.features': ['1x1'],
    'creative-workshop.projects': ['2x1', '2x2', '4x2'],
    'creative-workshop.covers': ['2x1', '2x2', '4x2'],
  };

  it('模块 id 与工作空间 agentId 一致，label 双语，每个组件 id 以提供方 id 为前缀、至少一档尺寸、有 load 与 render', () => {
    for (const [agentId, mod] of providers) {
      assert.equal(mod.id, agentId);
      assert.equal(typeof mod.label.zh, 'string');
      assert.equal(typeof mod.label.en, 'string');
      assert.ok(mod.widgets.length >= 1);
      for (const w of mod.widgets) {
        assert.ok(w.id.startsWith(`${agentId}.`), `${w.id} 前缀`);
        assert.ok(Array.isArray(w.sizes) && w.sizes.includes(w.defaultSize), `${w.id} 尺寸`);
        assert.equal(typeof w.load, 'function');
        assert.equal(typeof w.render, 'function');
      }
    }
  });

  it('尺寸范围就是钦点的那几档；同一内容的多形态组件默认不上桌', () => {
    const all = providers.flatMap(([, mod]) => mod.widgets);
    for (const w of all) assert.deepEqual(w.sizes, expected[w.id], w.id);
    assert.deepEqual(all.filter((w) => w.defaultHidden).map((w) => w.id), ['qqbot.line-tiles', 'creative-workshop.covers']);
  });

  it('六个提供方的组件 id 互不重复', () => {
    const ids = providers.flatMap(([, mod]) => mod.widgets.map((w) => w.id));
    assert.equal(new Set(ids).size, ids.length);
  });
});
