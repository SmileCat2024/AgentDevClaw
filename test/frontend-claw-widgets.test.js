import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import claw, { __clawWidgets } from '../public/src/widgets/claw.js';

/**
 * Claw 系统小组件（public/src/widgets/claw.js）：只表达 Claw 自己的资源——
 * 页头、走时、跨工作空间的模型用量与趋势、服务运行状态、在线运行时、已安装
 * 工作空间的应用入口。预期依据：各组件的契约（端点、尺寸档、动作）与桌面规则
 * （required / borderless 恒在最前、placement:end 收尾、按列×行尺寸分档与分页）。
 *
 * 真实 ESM import（模块只依赖纯函数 widget-ui）；组件 load 用的 fetch 在 globalThis 上替换。
 */

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

function mockFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const route = routes.find(([prefix]) => String(url).startsWith(prefix));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    const { status = 200, body = {}, raw = null } = route[1];
    return { ok: status >= 200 && status < 300, status, json: async () => { if (raw) throw new Error('not json'); return body; } };
  };
  return calls;
}

const SPAN = { '1x1': { cols: 1, rows: 1 }, '2x1': { cols: 2, rows: 1 }, '2x2': { cols: 2, rows: 2 }, '3x2': { cols: 3, rows: 2 }, '4x1': { cols: 4, rows: 1 }, '4x2': { cols: 4, rows: 2 } };

/** 与桌面壳 makeCtx 同形的最小注入面（尺寸跨度、卡片正文尺寸 / 语言 / 整理态 / 动作全名 / 自管状态 / 宿主能力）。 */
function ctx({ widgetId = 'claw.apps', list = [], size = '2x1', span = null, box = null, ...overrides } = {}) {
  const resolvedSpan = span || SPAN[size] || SPAN['2x1'];
  const out = {
    size, lang: 'zh', isZh: true, editing: false,
    span: resolvedSpan,
    box: box || { width: 528, height: 142 },
    escapeHtml: (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    icon: (name) => `<svg data-icon="${name}"></svg>`,
    timeAgo: () => '',
    formatTokens: (n) => String(n),
    action: (name) => `${widgetId}.${name}`,
    draggable: (itemId) => `draggable="true" data-hd-drag="${widgetId}" data-hd-drag-id="${itemId}"`,
    widgetState: null,
    setWidgetState: (value) => { out.written = value; },
    refresh: () => { out.refreshed = (out.refreshed || 0) + 1; },
    navigate: (id) => { out.navigated = id; },
    openSettings: () => { out.settingsOpened = true; },
    openUsageInfo: () => { out.usageOpened = true; },
    openPicker: () => { out.pickerOpened = true; },
    toggleEdit: () => { out.editToggled = true; },
    workspaces: () => list,
    connectedRuntimeCount: () => 2,
    runtimes: () => [],
    ...overrides,
  };
  return out;
}

const workspaces = [
  { id: 'memo', name: 'Memo', iconHtml: '<img src="memo.svg">' },
  { id: 'studio', name: 'Agent <Studio>', iconHtml: '' },
  { id: 'coder', name: 'Coder', iconHtml: '<img src="ph.svg">' },
  { id: 'ph', name: '智能编码空间', iconHtml: '<img src="ph.svg">' },
  { id: 'qqbot', name: 'IM 渠道', iconHtml: '' },
  { id: 'workshop', name: '创意工坊', iconHtml: '' },
  { id: 'guide', name: 'AgentDevClaw 指南', iconHtml: '' },
];

describe('提供方声明', () => {
  it('id 为 claw，组件按桌面顺序声明：页头、时钟、用量、趋势、系统、运行时、应用', () => {
    assert.equal(claw.id, 'claw');
    assert.deepEqual(claw.widgets.map((widget) => widget.id), [
      'claw.hero', 'claw.clock', 'claw.usage', 'claw.usage-trend', 'claw.system', 'claw.runtimes', 'claw.apps',
    ]);
    assert.equal(claw.widgets.filter((widget) => widget.required).length, 1, '只有页头是 required');
  });

  it('每张卡的尺寸档都是列×行词表内的值，defaultSize 在声明集内，且各档互不相同', () => {
    const expected = {
      'claw.hero': ['4x1', '4x2'],
      'claw.clock': ['1x1', '2x1'],
      'claw.usage': ['1x1', '2x1', '2x2'],
      'claw.usage-trend': ['2x1', '2x2'],
      'claw.system': ['1x1'],
      'claw.runtimes': ['1x1'],
      'claw.apps': ['4x1', '2x1', '2x2', '3x2'],
    };
    for (const widget of claw.widgets) {
      assert.deepEqual(widget.sizes, expected[widget.id], widget.id);
      assert.ok(widget.sizes.includes(widget.defaultSize), `${widget.id} 的 defaultSize 在 sizes 内`);
    }
  });
});

describe('claw.hero · 页头（无边界、不可删除）', () => {
  const { heroWidget } = __clawWidgets;

  it('声明：required + borderless，4×1 / 4×2，refreshMs: 0 同步只取本地时间（给 4×2 问候用）', () => {
    assert.equal(heroWidget.required, true);
    assert.equal(heroWidget.borderless, true);
    assert.equal(heroWidget.defaultSize, '4x1');
    assert.equal(heroWidget.refreshMs, 0);
    assert.equal(Number.isFinite(heroWidget.load()), true);
  });

  it('4×1：标题、slogan、「添加组件」「整理桌面」两个按钮是组件内部组成', () => {
    const html = heroWidget.render(null, ctx({ widgetId: 'claw.hero', size: '4x1', box: { width: 1102, height: 142 } }));
    assert.match(html, /<h1 class="hd-hero-title">AgentDevClaw<\/h1>/);
    assert.match(html, /以 Agent 为中心的可扩展工作台/);
    assert.match(html, /data-action="claw.hero\.openPicker"[^>]*>.*添加组件/);
    assert.match(html, /data-action="claw.hero\.toggleEdit"[^>]*>.*整理桌面/);
    assert.doesNotMatch(html, /is-tall/);
  });

  it('4×2 用大号标题（is-tall）并按数据时间戳的时段问候；英文界面换成英文 slogan 与按钮', () => {
    const evening = new Date(2026, 11, 21, 20, 5).getTime();
    const tall = heroWidget.render(evening, ctx({ widgetId: 'claw.hero', size: '4x2', box: { width: 1102, height: 354 } }));
    assert.match(tall, /class="hd-hero is-tall"/);
    assert.match(tall, /<p class="hd-hero-greet">晚上好<\/p>/);
    const morningEn = heroWidget.render(new Date(2026, 11, 21, 9, 5).getTime(), ctx({ widgetId: 'claw.hero', size: '4x2', isZh: false, lang: 'en' }));
    assert.match(morningEn, /<p class="hd-hero-greet">Good morning<\/p>/);
    const en = heroWidget.render(null, ctx({ widgetId: 'claw.hero', size: '4x1', isZh: false, lang: 'en' }));
    assert.match(en, /An extensible workbench built around agents/);
    assert.match(en, /Add widgets/);
    assert.match(en, /Arrange/);
  });

  it('整理态：按钮变成「完成整理」且带 is-on；两个动作交给桌面注入的宿主能力', () => {
    const editing = heroWidget.render(null, ctx({ widgetId: 'claw.hero', size: '4x1', editing: true }));
    assert.match(editing, /hd-btn is-on" type="button" data-action="claw.hero\.toggleEdit"[^>]*>.*完成整理/);
    const c = ctx({ widgetId: 'claw.hero' });
    heroWidget.actions.openPicker(null, null, c);
    heroWidget.actions.toggleEdit(null, null, c);
    assert.equal(c.pickerOpened, true);
    assert.equal(c.editToggled, true);
  });
});

describe('claw.clock · 时钟', () => {
  const { clockWidget, renderClock } = __clawWidgets;
  const when = new Date(2026, 11, 21, 14, 5, 30).getTime();

  it('声明：1×1 / 2×1，refreshMs: 0；load 同步返回时间戳（本地走时无网络请求）', () => {
    assert.deepEqual(clockWidget.sizes, ['1x1', '2x1']);
    assert.equal(clockWidget.refreshMs, 0);
    assert.equal(typeof clockWidget.load(), 'number');
  });

  it('1×1 是大日期块：日月在上、星期与时间在下；没有表盘', () => {
    const html = renderClock(when, ctx({ widgetId: 'claw.clock', size: '1x1', box: { width: 241, height: 142 } }));
    assert.match(html, /class="hd-clock is-square"/);
    assert.match(html, /<b class="hd-clock-big">12\/21<\/b>/);
    assert.match(html, /周一 · 14:05/);
    assert.doesNotMatch(html, /<svg/);
  });

  it('2×1 是大时间 + 日期行 + 表盘；英文界面换星期与日期格式', () => {
    const html = renderClock(when, ctx({ widgetId: 'claw.clock', size: '2x1' }));
    assert.match(html, /class="hd-clock is-wide"/);
    assert.match(html, /<b class="hd-clock-time">14:05<\/b>/);
    assert.match(html, /2026 年 12 月 21 日 · 周一/);
    assert.match(html, /class="hd-clock-face"><svg viewBox="0 0 100 100"/);
    const en = renderClock(when, ctx({ widgetId: 'claw.clock', size: '2x1', isZh: false, lang: 'en' }));
    assert.match(en, /Mon, Dec 21, 2026/);
  });
});

describe('claw.usage · 今日模型用量', () => {
  const { usageWidget, hourlyBuckets } = __clawWidgets;
  const nowHour = new Date().getHours();
  const twoHoursAgo = new Date(); twoHoursAgo.setHours(nowHour - 2, 5, 0, 0);
  const body = {
    totals: { totalTokens: 1200000, cacheReadTokens: 600000, requests: 9 },
    groups: [{ label: 'gpt', totals: { totalTokens: 300000 } }, { label: 'glm-5', totals: { totalTokens: 900000 } }, { label: 'tiny', totals: { totalTokens: 18000 } }, { label: 'fourth', totals: { totalTokens: 1000 } }, { label: 'fifth', totals: { totalTokens: 900 } }, { label: 'sixth', totals: { totalTokens: 800 } }, { label: 'seventh', totals: { totalTokens: 700 } }],
    events: [{ timestamp: twoHoursAgo.getTime(), usage: { totalTokens: 400000 } }, { timestamp: Date.now(), usage: { totalTokens: 100000 } }],
  };

  it('取数：今日范围、按模型分组；非 2xx 抛错（卡片画失败态）', async () => {
    const calls = mockFetch([['/protoclaw/usage/summary', { body }]]);
    const data = await usageWidget.load(ctx({ widgetId: 'claw.usage' }));
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    assert.deepEqual(calls, [`/protoclaw/usage/summary?from=${day}&to=${day}&groupBy=model`]);
    assert.equal(data, body);
    mockFetch([['/protoclaw/usage/summary', { status: 500 }]]);
    await assert.rejects(usageWidget.load(ctx({ widgetId: 'claw.usage' })), /HTTP 500/);
  });

  it('1×1：总量、请求数与缓存命中率，不画模型条', () => {
    const html = usageWidget.render(body, ctx({ widgetId: 'claw.usage', size: '1x1', box: { width: 241, height: 142 } }));
    assert.match(html, /<strong>1\.20M<\/strong><small>tokens<\/small>/);
    assert.match(html, /9 请求 · 缓存命中 50%/);
    assert.doesNotMatch(html, /hd-bar-row/);
  });

  it('2×1：按用量降序取前三，条宽相对最大值、最小 4%；卡身不放详情链接（打开走卡头悬停按钮）', () => {
    const html = usageWidget.render(body, ctx({ widgetId: 'claw.usage', size: '2x1' }));
    const rows = [...html.matchAll(/hd-bar-label">([^<]+)<\/span><span class="hd-bar-track"><i style="width:(\d+)%"/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(rows, [['glm-5', '100'], ['gpt', '33'], ['tiny', '4']]);
    assert.match(html, /tokens · 9 请求 · 缓存 50%/);
    assert.doesNotMatch(html, /hd-foot|用量详情/, '详情入口不在卡身重复');
    assert.match(usageWidget.render(body, ctx({ widgetId: 'claw.usage', size: '2x1', isZh: false, lang: 'en' })), /Model usage today/);
  });

  it('2×2：上各模型用量（行数按卡片可用高度取整，放不下的合并成「另 N 个模型」）、下今日 24 小时折线（按正文像素 1:1 出图、填满剩余高度）；当前小时高亮', () => {
    // 正文 460×354 的纵向预算：标题 14×1.4 + 间距 8 + 大数字 28×1.1 + 间距 8 = 66.4；
    // 分栏上边距 2 + 间距 12 + 图表小标题 18 + 6 = 38；图表下限 96；余 354 − 66.4 − 38 − 96 − 2 = 151.6，
    // 按行 16 + 距 6 取整得 7 行，封顶 6 → 五个模型 + 一个合并行（列表 6×22 − 6 = 126）；
    // 图表拿剩余：354 − 66.4 − 38 − 126 − 2 = 121.6 → 122
    const html = usageWidget.render(body, ctx({ widgetId: 'claw.usage', size: '2x2', box: { width: 460, height: 354 } }));
    assert.match(html, /class="hd-usage-split"/);
    assert.ok(html.indexOf('hd-usage-models') < html.indexOf('hd-usage-hours'), '模型条在上、分时在下');
    assert.equal((html.match(/hd-bar-row/g) || []).length, 6, '模型条行数 = 可用高度放得下的整行数（封顶 6）');
    assert.match(html, /hd-bar-label">另 2 个模型<\/span><span class="hd-bar-track"><i style="width:\d+%"><\/i><\/span><span class="hd-bar-val">1\.5K<\/span>/, '放不下的两个模型合并成末行（合计 800 + 700）');
    assert.match(html, /今日分时（24 小时）/);
    assert.match(html, /<svg class="hd-line" style="aspect-ratio: auto; height: 122px" viewBox="0 0 460 122"/, '按正文像素 1:1 出图，高度填满列表与卡底之间');
    // 桌面拉满（正文 522×366）行数相同，图表拿到 366 − 66.4 − 38 − 126 − 2 = 133.6 → 134
    assert.match(usageWidget.render(body, ctx({ widgetId: 'claw.usage', size: '2x2', box: { width: 522, height: 366 } })), /height: 134px" viewBox="0 0 522 134"/);
    // 只有五个模型时全画、不合并，省下的一行给图表：366 − 66.4 − 38 − (5×22 − 6) − 2 = 155.6 → 156
    const allFit = usageWidget.render({ ...body, groups: body.groups.slice(0, 5) }, ctx({ widgetId: 'claw.usage', size: '2x2', box: { width: 454, height: 366 } }));
    assert.equal((allFit.match(/hd-bar-row/g) || []).length, 5, '五个模型都放得下时全画');
    assert.doesNotMatch(allFit, /另 \d+ 个模型/);
    assert.match(allFit, /height: 156px" viewBox="0 0 454 156"/);
    // 没有正文尺寸（兜底路径，ctx() 会把 null 换成默认尺寸，所以在外层覆盖）：五条、400×112 按宽等比的图
    const noBox = usageWidget.render(body, { ...ctx({ widgetId: 'claw.usage', size: '2x2' }), box: null });
    assert.equal((noBox.match(/hd-bar-row/g) || []).length, 5);
    assert.match(noBox, /<svg class="hd-line" viewBox="0 0 400 112"/);
    const cols = [...html.matchAll(/<g class="hd-line-col( is-now)?"[^>]*><rect class="hd-line-hit"[^>]*><title>(\d\d):00 · ([^<]+)<\/title>/g)];
    assert.equal(cols.length, 24, '24 个小时各一条命中区（悬停提示按小时）');
    assert.equal(cols.filter((m) => m[1]).length, 1, '只有当前小时高亮');
    assert.equal(cols[nowHour][1], ' is-now', '当前小时的命中区是 is-now');
    assert.equal(cols[nowHour][3], '100.0K', 'tooltip 带该小时 tokens（缩写）');
    assert.match(html, /<path class="hd-line-path" d="M [\d.]+ [\d.]+( C [\d.]+ [\d.]+ [\d.]+ [\d.]+ [\d.]+ [\d.]+)+">/, '平滑折线路径（三次贝塞尔）');
    const dots = [...html.matchAll(/<circle class="hd-line-point( is-now)?" cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)];
    assert.equal(dots.length, 2, '只有有用量的小时画数据点（夹具两条事件）');
    assert.equal(dots.filter((m) => m[1]).length, 1, '当前小时的数据点高亮');
    // 几何（viewBox 460×122）：绘图区 top=10、高 122 − 10 − 18 = 94；最大值小时贴顶，
    // 当前小时是最大值的 1/4 → y = 10 + 0.75 × 94 = 80.5
    assert.ok(dots.some((m) => m[3] === '10.00'), '最大值小时的数据点贴绘图区顶部');
    assert.equal(dots.find((m) => m[1])[3], '80.50', '当前小时数据点高度按比例落位');
    assert.match(html, /<text class="hd-line-axis" x="30" y="13\.00">400\.0K<\/text>/, 'Y 轴顶刻度为最大值（缩写）');
    assert.match(html, /<text class="hd-line-axis" x="30" y="107\.00">0<\/text>/, 'Y 轴底刻度为 0（绘图区底 104 + 3）');
    assert.match(html, /<text class="hd-line-label" x="36\.00" y="118" text-anchor="start">00<\/text>/);
    assert.match(html, /<text class="hd-line-label" x="[\d.]+" y="118" text-anchor="middle">06<\/text>/);
    assert.match(html, /<text class="hd-line-label" x="452\.00" y="118" text-anchor="end">23<\/text>/, 'X 轴末刻度贴绘图区右缘 460 − 8');
  });

  it('分时桶：事件按时间戳落到小时格，合计 tokens；不可解析的事件忽略', () => {
    const buckets = hourlyBuckets([{ timestamp: twoHoursAgo.getTime(), usage: { totalTokens: 5 } }, { timestamp: 'x', usage: { totalTokens: 9 } }, null]);
    assert.equal(buckets.length, 24);
    assert.equal(buckets[(nowHour + 22) % 24], 5);
    assert.equal(buckets.reduce((a, b) => a + b, 0), 5);
  });

  it('空数据与「打开」动作（卡头悬停按钮：open 打开用量信息页，openLabel 给按钮提示语）', () => {
    const html = usageWidget.render({ totals: {}, groups: [] }, ctx({ widgetId: 'claw.usage', size: '2x1' }));
    assert.match(html, /<strong>0<\/strong>/);
    assert.match(html, /缓存 —/);
    assert.match(html, /暂无今日用量/);
    const c = ctx({ widgetId: 'claw.usage' });
    usageWidget.open(c);
    assert.equal(c.usageOpened, true);
    assert.equal(usageWidget.openLabel.zh, '用量详情');
    assert.equal(__clawWidgets.usageTrendWidget.openLabel.en, 'Usage details');
    assert.equal(__clawWidgets.usageTrendWidget.open(c), undefined, '趋势卡的 open 同样打开用量信息页');
    assert.equal(c.usageOpened, true);
  });
});

describe('claw.usage-trend · 用量趋势', () => {
  const { usageTrendWidget } = __clawWidgets;

  it('取数：近 14 日按日期分组，缺失日期补 0，柱列连续', async () => {
    const now = new Date();
    const day = (offset) => {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const calls = mockFetch([['/protoclaw/usage/summary', { body: { daily: [{ date: day(0), totals: { totalTokens: 500 } }, { date: day(13), totals: { totalTokens: 100 } }] } }]]);
    const data = await usageTrendWidget.load(ctx({ widgetId: 'claw.usage-trend' }));
    assert.deepEqual(calls, [`/protoclaw/usage/summary?from=${day(13)}&to=${day(0)}&groupBy=date`]);
    assert.equal(data.days.length, 14);
    assert.equal(data.days[13].tokens, 500, '最后一天是今天');
    assert.equal(data.days[0].tokens, 100);
    assert.equal(data.days[5].tokens, 0, '缺失日期补 0');
    mockFetch([['/protoclaw/usage/summary', { status: 502 }]]);
    await assert.rejects(usageTrendWidget.load(ctx({ widgetId: 'claw.usage-trend' })), /HTTP 502/);
  });

  it('2×1：只画近 7 日，今日高亮并在柱顶带数值；脚注不再重复今日值', () => {
    const days = Array.from({ length: 14 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, month: 12, day: i + 1, tokens: i === 13 ? 500 : i + 1 }));
    const html = usageTrendWidget.render({ days }, ctx({ widgetId: 'claw.usage-trend', size: '2x1' }));
    assert.match(html, /近 7 日/);
    const cols = [...html.matchAll(/class="hd-trend-col( is-today)?"/g)];
    assert.equal(cols.length, 7, '2×1 只画 7 根柱');
    assert.equal(cols.filter((m) => m[1]).length, 1);
    assert.match(html, /<b>500<\/b>/);
    assert.doesNotMatch(html, /hd-foot/, '没有详情链接与重复的今日值');
  });

  it('2×2：画 14 日，加合计 / 今日 / 峰值日三段', () => {
    const days = Array.from({ length: 14 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, month: 12, day: i + 1, tokens: i === 3 ? 900 : 10 }));
    const html = usageTrendWidget.render({ days }, ctx({ widgetId: 'claw.usage-trend', size: '2x2', box: { width: 528, height: 354 } }));
    assert.match(html, /近 14 日 tokens/);
    assert.equal((html.match(/hd-trend-col/g) || []).length, 14);
    assert.match(html, /class="hd-seg"/);
    assert.match(html, /14 日合计/);
    assert.match(html, /12\/4<\/strong><span>峰值日/);
  });
});

describe('claw.system · 系统状态', () => {
  const { systemWidget } = __clawWidgets;
  const health = { ok: true, state: 'ready', appPort: 14200, uptimeSeconds: 3720, memoryMb: { rss: 412.4 } };
  const appInfo = { version: '1.2.3', framework: { version: '0.9.0' } };

  it('只支持 1×1', () => {
    assert.deepEqual(systemWidget.sizes, ['1x1']);
  });

  it('取数：健康检查与应用信息并行；应用信息缺失可容忍，健康检查失败则抛错；运行时数来自宿主', async () => {
    mockFetch([['/protoclaw/health', { body: health }], ['/protoclaw/app_info', { body: appInfo }]]);
    assert.deepEqual(await systemWidget.load(ctx({ widgetId: 'claw.system' })), {
      ok: true, state: 'ready', appPort: 14200, uptimeSeconds: 3720, memoryMb: { rss: 412.4 },
      version: '1.2.3', frameworkVersion: '0.9.0', runtimes: 2,
    });
    mockFetch([['/protoclaw/health', { body: health }], ['/protoclaw/app_info', { status: 404 }]]);
    const degraded = await systemWidget.load(ctx({ widgetId: 'claw.system' }));
    assert.equal(degraded.version, '');
    assert.equal(degraded.ok, true, '应用信息缺失不影响健康结论');
    // 非 ready 时健康检查回 503 但仍是 JSON：照常取数，由 ok 字段表达状态
    mockFetch([['/protoclaw/health', { status: 503, body: { ok: false, state: 'starting' } }], ['/protoclaw/app_info', { raw: true }]]);
    const starting = await systemWidget.load(ctx({ widgetId: 'claw.system' }));
    assert.equal(starting.ok, false);
    assert.equal(starting.state, 'starting');
    mockFetch([['/protoclaw/health', { raw: true }], ['/protoclaw/app_info', { body: appInfo }]]);
    await assert.rejects(systemWidget.load(ctx({ widgetId: 'claw.system' })), /HTTP 200/);
  });

  it('1×1：状态、已运行时长、内存（运行时数由「运行时」卡表达，这里不重复）；卡身不放设置链接', () => {
    const data = { ok: true, state: 'ready', appPort: 14200, uptimeSeconds: 3720, memoryMb: { rss: 412.4 }, version: '1.2.3', frameworkVersion: '0.9.0', runtimes: 2 };
    const html = systemWidget.render(data, ctx({ widgetId: 'claw.system', size: '1x1', box: { width: 241, height: 142 } }));
    assert.match(html, /运行正常/);
    assert.match(html, /已运行 1h 02m<br>内存 412 MB/);
    assert.doesNotMatch(html, /个运行时/, '运行时数量不在系统状态卡里重复');
    assert.doesNotMatch(html, /hd-foot|打开设置/, '打开设置是卡头悬停按钮，不在卡身重复');
    const notReady = systemWidget.render({ ...data, ok: false, state: 'degraded', uptimeSeconds: 0, memoryMb: null }, ctx({ widgetId: 'claw.system', size: '1x1' }));
    assert.match(notReady, /状态：degraded/);
    assert.match(notReady, /刚刚启动/);
    assert.match(notReady, /内存 —/);
    assert.match(systemWidget.render(data, ctx({ widgetId: 'claw.system', size: '1x1', isZh: false, lang: 'en' })), /All systems normal/);
  });

  it('卡头悬停按钮：open 经注入的宿主能力打开设置，openLabel 给按钮提示语', () => {
    const c = ctx({ widgetId: 'claw.system' });
    systemWidget.open(c);
    assert.equal(c.settingsOpened, true);
    assert.equal(systemWidget.openLabel.zh, '打开设置');
    const r = ctx({ widgetId: 'claw.runtimes' });
    __clawWidgets.runtimesWidget.open(r);
    assert.equal(r.settingsOpened, true, '运行时卡的按钮同样打开设置');
  });
});

describe('claw.runtimes · 运行时', () => {
  const { runtimesWidget } = __clawWidgets;

  it('只支持 1×1；load 同步取宿主内存投影（refreshMs: 0）', () => {
    assert.deepEqual(runtimesWidget.sizes, ['1x1']);
    assert.equal(runtimesWidget.refreshMs, 0);
    const list = [{ id: 'r1', workspaceId: 'ph' }];
    assert.deepEqual(runtimesWidget.load(ctx({ widgetId: 'claw.runtimes', runtimes: () => list })), list);
  });

  it('渲染：在线计数与覆盖的工作空间数；没有运行时说清楚', () => {
    const html = runtimesWidget.render([{ id: 'r1', workspaceId: 'ph' }, { id: 'r2', workspaceId: 'ph' }, { id: 'r3', workspaceId: 'coder' }], ctx({ widgetId: 'claw.runtimes', size: '1x1' }));
    assert.match(html, /<strong>3<\/strong><small>个运行时在线<\/small>/);
    assert.match(html, /覆盖 2 个工作空间/);
    assert.doesNotMatch(html, /hd-foot|打开设置/, '打开设置是卡头悬停按钮，不在卡身重复');
    assert.match(runtimesWidget.render([], ctx({ widgetId: 'claw.runtimes', size: '1x1' })), /当前没有运行中的 runtime/);
  });
});

describe('claw.apps · 应用入口', () => {
  const { appsWidget, appsOrder, appsPageLayout, resetAppsPage } = __clawWidgets;

  it('声明：4×1 / 2×1 / 2×2 / 3×2，默认 4×1；placement:end 收尾；每次渲染重新取宿主投影', () => {
    assert.deepEqual(appsWidget.sizes, ['4x1', '2x1', '2x2', '3x2']);
    assert.equal(appsWidget.defaultSize, '4x1');
    assert.equal(appsWidget.placement, 'end');
    assert.equal(appsWidget.refreshMs, 0);
    assert.equal(appsWidget.load({ workspaces: () => workspaces }), workspaces, 'load 是同步投影');
  });

  it('图标顺序：无自定义按默认序；自定义序在前、清单里没有的 id 丢弃、其余按默认序追加', () => {
    assert.deepEqual(appsOrder(null, workspaces), ['memo', 'studio', 'coder', 'ph', 'qqbot', 'workshop', 'guide']);
    const sample = workspaces.slice(0, 3);
    assert.deepEqual(appsOrder({ order: ['coder', 'ghost', 'memo'] }, sample), ['coder', 'memo', 'studio']);
  });

  it('单行档（4×1 / 2×1）：固定格宽从左往右排，每页容量按容器宽算出，再多一格就放不下', () => {
    const wide = appsPageLayout(SPAN['4x1'], { width: 1102, height: 142 }, 7);
    assert.equal(wide.mode, 'row');
    assert.equal(wide.perPage, 10, '(1102 + 8) / (100 + 8) = 10');
    assert.equal(wide.cols, 10, '列数就是容量：7 个应用靠左排 7 格，余下留空，不拉伸铺满');
    assert.equal(wide.tileWidth, 100, '格宽固定，不随应用数或容器宽变化');
    assert.ok(wide.perPage * wide.tileWidth + (wide.perPage - 1) * 8 <= 1102, '一页装得下');
    assert.ok((wide.perPage + 1) * wide.tileWidth + (wide.perPage + 1) * 8 > 1102, '再多一格就放不下');

    const many = appsPageLayout(SPAN['4x1'], { width: 1102, height: 142 }, 14);
    assert.equal(many.cols, 10, '应用多于容量：按容量 10 列');
    assert.equal(many.tileWidth, 100, '末页不足时保持同宽靠左');

    const half = appsPageLayout(SPAN['2x1'], { width: 528, height: 142 }, 7);
    assert.equal(half.mode, 'row');
    assert.equal(half.perPage, 4, '(528 + 8) / 108 = 4');
    assert.equal(half.cols, 4);
    assert.equal(half.tileWidth, 100);
    assert.ok(half.perPage * half.tileWidth + (half.perPage - 1) * 8 <= 528);
    assert.ok((half.perPage + 1) * half.tileWidth + half.perPage * 8 > 528);
  });

  it('双行档（2×2 / 3×2）：密排芯片网格；最小格宽保证完整名称；装得下就不分页，装不下让出一行给分页条', () => {
    // 3×2：815px 宽放 4 列（(815+6)/178 = 4.6），7 个应用按 4 列排；6 行 × 4 列装得下
    const fit = appsPageLayout(SPAN['3x2'], { width: 815, height: 354 }, 7);
    assert.deepEqual(fit, { mode: 'grid', perPage: 24, cols: 4, tileWidth: 0 });
    // 2×2（四列桌面 1102px 时两列卡正文 511px）：2 列 × 6 行 = 12 装得下
    const full = appsPageLayout(SPAN['2x2'], { width: 511, height: 354 }, 12);
    assert.equal(full.mode, 'grid');
    assert.equal(full.cols, 2);
    assert.equal(full.perPage, 12, '6 行 × 2 列，正好装下不分页');
    const paged = appsPageLayout(SPAN['2x2'], { width: 511, height: 354 }, 30);
    assert.equal(paged.perPage, 10, '分页时让出一行给分页条（5 行 × 2 列）');
    // 应用少于容量：按应用数分列铺满
    assert.equal(appsPageLayout(SPAN['3x2'], { width: 815, height: 354 }, 3).cols, 3);
  });

  it('渲染：4×1 一页放下 7 个工作空间，名称一个都不省略', () => {
    resetAppsPage();
    const html = appsWidget.render(workspaces, ctx({ size: '4x1', box: { width: 1102, height: 142 }, list: workspaces }));
    assert.match(html, /class="hd-apps is-row"/);
    assert.match(html, /data-pages="1"/);
    assert.doesNotMatch(html, /hd-apps-pager/, '一页装完不分页');
    for (const name of ['Memo', 'Agent &lt;Studio&gt;', 'Coder', '智能编码空间', 'IM 渠道', '创意工坊', 'AgentDevClaw 指南']) {
      assert.match(html, new RegExp(`class="hd-app-name">${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<`), `名称 ${name} 不省略`);
    }
    assert.match(html, /style="--hd-apps-cols:10;--hd-apps-tile:100px"/, '容量 10 列、固定格宽 100px 经变量下发给样式');
    const order = [...html.matchAll(/data-agent="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(order, ['memo', 'studio', 'coder', 'ph', 'qqbot', 'workshop', 'guide']);
    assert.match(html, /<img src="memo\.svg">/);
    assert.match(html, /<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"\/>/, '未登记图标的工作空间回落系统图标');
    assert.doesNotMatch(html, /data-hd-drag|hd-app-grip/);
  });

  it('分页：装不下的进第二页；翻页是纯浏览态（调 ctx.refresh），最后一页的页码被钳住', () => {
    resetAppsPage();
    const box = { width: 528, height: 142 };
    const first = appsWidget.render(workspaces, ctx({ size: '2x1', box, list: workspaces }));
    assert.match(first, /data-page="0" data-pages="2"/);
    assert.equal((first.match(/class="hd-app /g) || []).length, 4, '第一页 4 个');
    assert.match(first, /hd-apps-pager/);
    assert.match(first, /class="hd-apps-dot is-on"[^>]*data-page="0"/);
    const c = ctx({ size: '2x1', box, list: workspaces });
    appsWidget.actions.nextPage({ dataset: { pages: '2' } }, null, c);
    assert.equal(c.refreshed, 1, '下一页调 ctx.refresh（不落盘）');
    const second = appsWidget.render(workspaces, ctx({ size: '2x1', box, list: workspaces }));
    assert.match(second, /data-page="1" data-pages="2"/);
    assert.equal((second.match(/class="hd-app /g) || []).length, 3, '第二页剩 3 个');
    const order = [...second.matchAll(/data-agent="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(order, ['qqbot', 'workshop', 'guide']);
    assert.match(second, /data-action="claw\.apps\.nextPage"[^>]*data-pages="2" disabled/);
    const c2 = ctx({ size: '2x1', box, list: workspaces });
    appsWidget.actions.prevPage({ dataset: {} }, null, c2);
    assert.equal(c2.refreshed, 1, '上一页也调 ctx.refresh');
    const back = appsWidget.render(workspaces, ctx({ size: '2x1', box, list: workspaces }));
    assert.match(back, /data-page="0" data-pages="2"/);
    appsWidget.actions.goPage({ dataset: { page: '1' } }, null, c2);
    const jumped = appsWidget.render(workspaces, ctx({ size: '2x1', box, list: workspaces }));
    assert.match(jumped, /data-page="1" data-pages="2"/);
    resetAppsPage();
  });

  it('渲染按有效序画：自定义序在前', () => {
    resetAppsPage();
    const html = appsWidget.render(workspaces, ctx({ size: '4x1', box: { width: 1102, height: 142 }, list: workspaces, widgetState: { order: ['coder'] } }));
    const order = [...html.matchAll(/data-agent="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(order, ['coder', 'memo', 'studio', 'ph', 'qqbot', 'workshop', 'guide']);
  });

  it('整理态：图标带拖动属性（桌面据此识别并调 onReorder）；有自定义序时露「恢复默认顺序」', () => {
    resetAppsPage();
    const box = { width: 1102, height: 142 };
    const html = appsWidget.render(workspaces.slice(0, 3), ctx({ size: '4x1', box, list: workspaces.slice(0, 3), editing: true, widgetState: { order: ['coder', 'memo', 'studio'] } }));
    assert.match(html, /class="hd-app hd-app-row is-editing" type="button" data-action="claw\.apps\.open" data-agent="coder" draggable="true" data-hd-drag="claw\.apps" data-hd-drag-id="coder"/);
    assert.match(html, /data-action="claw\.apps\.resetOrder"[^>]*>恢复默认顺序/);
    const fresh = appsWidget.render(workspaces.slice(0, 3), ctx({ size: '4x1', box, list: workspaces.slice(0, 3), editing: true }));
    assert.doesNotMatch(fresh, /恢复默认顺序/, '没有自定义序时不需要恢复');
  });

  it('动作：非整理态点图标导航到该工作空间，整理态点击不导航；恢复顺序清空自管状态；拖动把新顺序写回', () => {
    const three = workspaces.slice(0, 3);
    const c = ctx({ list: three, widgetState: { order: ['coder', 'memo', 'studio'] } });
    appsWidget.actions.open({ dataset: { agent: 'studio' } }, null, c);
    assert.equal(c.navigated, 'studio');
    const editing = ctx({ list: three, editing: true });
    appsWidget.actions.open({ dataset: { agent: 'studio' } }, null, editing);
    assert.equal(editing.navigated, undefined, '整理态点击不导航');
    appsWidget.actions.resetOrder(null, null, c);
    assert.equal(c.written, null);
    appsWidget.onReorder('memo', 'coder', c);
    assert.deepEqual(c.written, { order: ['memo', 'coder', 'studio'] }, 'memo 拖到 coder 的位置');
    const before = c.written;
    appsWidget.onReorder('coder', 'coder', c);
    assert.equal(c.written, before, '原地拖动不写');
  });
});
