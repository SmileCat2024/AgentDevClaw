import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DESKTOP_SIZES,
  SIZE_SPAN,
  cardBox,
  createDesktopLayoutStore,
  defaultDesktopLayout,
  effectiveOrder,
  emptyDesktopLayout,
  isOnDesktop,
  moveItem,
  nextSize,
  normalizeSize,
  resolveDesktopCards,
  sanitizeDesktopLayout,
  sortWidgetEntries,
  toggleHidden,
  toggleWidget,
  withWidgetState,
} from '../public/src/modules/home-desktop-store.js';

/**
 * 首页桌面布局（home-desktop-store）：布局是数据（ADR-0061），桌面壳与服务端
 * 对同一份 JSON 做同口径校验。这里锁定的是布局数据的语义承诺：
 *   - 存档只认形态不认「组件是否存在」：已下线组件的 id 原样保留，渲染时跳过；
 *   - 尺寸词表是列×行（1x1 … 4x2），旧命名档读入换算、写出一律新名；
 *   - required 组件恒在桌面最前；defaultHidden 组件只有进了 added 才显示；
 *   - 渲染顺序 = required → 存档 order → 其余按注册表稳定序（placement:'end' 收尾）；
 *   - 修改只经 apply 一个入口：乐观更新、通知、按序落盘，一次写失败不阻塞后续。
 */

const entry = (id, { sizes = ['1x1', '2x1'], defaultSize = '2x1', providerId = 'p', index = 0, ...def } = {}) => ({
  def: { id, sizes, defaultSize, ...def },
  providerId,
  index,
});

describe('sanitizeDesktopLayout', () => {
  it('非对象按空布局；非法条目剔除、重复去重、未知尺寸丢弃', () => {
    assert.deepEqual(sanitizeDesktopLayout(null), emptyDesktopLayout());
    assert.deepEqual(sanitizeDesktopLayout('x'), emptyDesktopLayout());
    assert.deepEqual(sanitizeDesktopLayout([]), emptyDesktopLayout());
    const clean = sanitizeDesktopLayout({
      order: ['a.x', 'a.x', '', 'b/y', 'a.y', 42],
      sizes: { 'a.x': '2x2', 'a.y': 'xxl', 'b/y': '1x1' },
      hidden: ['a.y', 'a.y'],
      added: ['c.z', 'c.z', ''],
      widgetState: { 'a.x': { order: ['1', '2'] } },
    });
    assert.deepEqual(clean, {
      order: ['a.x', 'a.y'],
      sizes: { 'a.x': '2x2' },
      hidden: ['a.y'],
      added: ['c.z'],
      widgetState: { 'a.x': { order: ['1', '2'] } },
    });
  });

  it('旧命名档读入时换算成列×行（sm→1x1 / md→2x1 / lg→2x2 / wide→4x1），写出一律新名', () => {
    assert.deepEqual(normalizeSize('sm'), '1x1');
    assert.deepEqual(normalizeSize('md'), '2x1');
    assert.deepEqual(normalizeSize('lg'), '2x2');
    assert.deepEqual(normalizeSize('wide'), '4x1');
    assert.deepEqual(normalizeSize('3x2'), '3x2');
    assert.equal(normalizeSize('xxl'), null);
    assert.deepEqual(sanitizeDesktopLayout({ sizes: { a: 'lg', b: 'wide', c: 'md', d: 'sm' } }).sizes,
      { a: '2x2', b: '4x1', c: '2x1', d: '1x1' });
  });

  it('组件自管状态必须是可 JSON 化且不超限的值：函数、循环引用、超限都丢弃', () => {
    const cyclic = {};
    cyclic.self = cyclic;
    const clean = sanitizeDesktopLayout({
      widgetState: {
        'a.fn': undefined,
        'a.fn2:': () => 1,
        'a.cyc': cyclic,
        'a.big': { blob: 'x'.repeat(20 * 1024) },
        'a.ok': { n: 1 },
      },
    });
    assert.deepEqual(clean.widgetState, { 'a.ok': { n: 1 } });
  });

  it('尺寸词表固定为 1x1 / 2x1 / 2x2 / 3x2 / 4x1 / 4x2，每档有列×行跨度', () => {
    assert.deepEqual(DESKTOP_SIZES, ['1x1', '2x1', '2x2', '3x2', '4x1', '4x2']);
    assert.deepEqual(SIZE_SPAN['1x1'], { cols: 1, rows: 1 });
    assert.deepEqual(SIZE_SPAN['3x2'], { cols: 3, rows: 2 });
    assert.deepEqual(SIZE_SPAN['4x2'], { cols: 4, rows: 2 });
  });
});

describe('resolveDesktopCards', () => {
  const entries = [
    entry('claw.hero', { providerId: 'claw', sizes: ['4x1', '4x2'], defaultSize: '4x1', required: true, borderless: true, index: 0 }),
    entry('claw.usage', { providerId: 'claw', index: 1 }),
    entry('claw.apps', { providerId: 'claw', sizes: ['4x1', '2x1'], defaultSize: '4x1', placement: 'end', index: 2 }),
    entry('memo.reminders', { providerId: 'memo', index: 0 }),
    entry('memo.notes', { providerId: 'memo', sizes: ['1x1'], defaultSize: '1x1', index: 1 }),
    entry('qqbot.tiles', { providerId: 'qqbot', sizes: ['2x1'], defaultSize: '2x1', defaultHidden: true, index: 0 }),
  ];

  it('无存档：required 最前，其余按注册表顺序、默认尺寸，placement:end 收尾，defaultHidden 不上桌', () => {
    const cards = resolveDesktopCards(emptyDesktopLayout(), entries);
    assert.deepEqual(cards.map((card) => [card.id, card.size]), [
      ['claw.hero', '4x1'],
      ['claw.usage', '2x1'],
      ['memo.reminders', '2x1'],
      ['memo.notes', '1x1'],
      ['claw.apps', '4x1'],
    ]);
    assert.equal(cards[0].def, entries[0].def, '卡片携带组件描述符本体');
    assert.deepEqual(cards[0].span, { cols: 4, rows: 1 }, '卡片带网格跨度');
  });

  it('存档顺序在前，未排过的组件按注册表序追加在末尾，不打乱用户排好的部分；required 仍在最前', () => {
    const cards = resolveDesktopCards({ order: ['memo.notes', 'claw.usage', 'claw.hero'] }, entries);
    assert.deepEqual(cards.map((card) => card.id), ['claw.hero', 'memo.notes', 'claw.usage', 'memo.reminders', 'claw.apps']);
  });

  it('defaultHidden 组件默认不上桌，进了 added 才显示；required 不能靠 hidden 移除', () => {
    assert.deepEqual(resolveDesktopCards({ hidden: ['claw.hero'] }, entries).map((card) => card.id).includes('claw.hero'), true);
    assert.deepEqual(resolveDesktopCards({ hidden: ['qqbot.tiles'] }, entries).map((card) => card.id).includes('qqbot.tiles'), false);
    const withTiles = resolveDesktopCards({ added: ['qqbot.tiles'] }, entries);
    assert.equal(withTiles.some((card) => card.id === 'qqbot.tiles'), true, '添加后出现在桌面（placement 默认不是 end）');
    assert.equal(withTiles.find((card) => card.id === 'qqbot.tiles').size, '2x1');
  });

  it('已移除的组件不渲染；存档里已下线的组件 id 被跳过但不会让整份布局失效', () => {
    const layout = { order: ['ghost.thing', 'memo.reminders', 'claw.usage'], hidden: ['claw.usage'] };
    const ids = resolveDesktopCards(layout, entries).map((card) => card.id);
    assert.deepEqual(ids, ['claw.hero', 'memo.reminders', 'memo.notes', 'claw.apps']);
    // 原存档未被改写：下线组件的自定义在重装后仍生效
    assert.deepEqual(layout.order, ['ghost.thing', 'memo.reminders', 'claw.usage']);
  });

  it('改过名的组件（replaces）：存档里的旧 id 按新 id 读，位置与尺寸沿用、hidden 里的旧 id 仍生效；存档本身不改写；切换去留落在同一项上', () => {
    const renamed = entry('memo.notes', { providerId: 'memo', sizes: ['1x1', '2x1'], defaultSize: '1x1', replaces: ['memo.older', 'memo.oldest'], index: 1 });
    const list = entries.map((item) => (item.def.id === 'memo.notes' ? renamed : item));
    const layout = { order: ['memo.reminders', 'memo.older', 'claw.usage'], sizes: { 'memo.older': '2x1', 'memo.oldest': '2x1' } };
    assert.deepEqual(resolveDesktopCards(layout, list).map((card) => [card.id, card.size]), [
      ['claw.hero', '4x1'], ['memo.reminders', '2x1'], ['memo.notes', '2x1'], ['claw.usage', '2x1'], ['claw.apps', '4x1'],
    ], '旧 id 在存档里的位置与尺寸就是新组件的');
    assert.deepEqual(layout.order, ['memo.reminders', 'memo.older', 'claw.usage'], '存档本身不改写');
    const hiddenOld = { hidden: ['memo.oldest'] };
    assert.equal(isOnDesktop(hiddenOld, renamed.def), false, '存档里移除的是旧 id，新组件仍不上桌');
    assert.equal(isOnDesktop(toggleWidget(hiddenOld, renamed.def, true), renamed.def), true, '放回桌面时移除的是同一项');
    assert.deepEqual(resolveDesktopCards({ order: ['memo.older', 'memo.notes'] }, list).map((card) => card.id), ['claw.hero', 'memo.notes', 'claw.usage', 'memo.reminders', 'claw.apps'], '新旧 id 同时在存档里只画一张，其余按注册表序追加');
  });

  it('尺寸取存档值；不在组件声明集内时退回默认档', () => {
    const layout = { sizes: { 'claw.usage': '1x1', 'memo.notes': '4x2' } };
    const cards = resolveDesktopCards(layout, entries);
    assert.equal(cards.find((card) => card.id === 'claw.usage').size, '1x1');
    assert.equal(cards.find((card) => card.id === 'memo.notes').size, '1x1', 'memo.notes 只支持 1x1');
  });

  it('isOnDesktop 与合成同口径：required 恒在；defaultHidden 看 added；其余看 hidden', () => {
    const layout = { hidden: ['memo.notes'], added: ['qqbot.tiles'] };
    assert.equal(isOnDesktop(layout, entries[0].def), true);
    assert.equal(isOnDesktop(layout, entries[3].def), true);
    assert.equal(isOnDesktop(layout, entries[4].def), false);
    assert.equal(isOnDesktop(layout, entries[5].def), true);
  });
});

describe('cardBox · 卡片正文可用尺寸', () => {
  it('1136 宽桌面：4 列 266px，4×1 正文 1102×142，3×2 正文 812×366', () => {
    assert.deepEqual(cardBox(SIZE_SPAN['4x1'], 1136), { width: 1102, height: 142 });
    assert.deepEqual(cardBox(SIZE_SPAN['2x1'], 1136), { width: 522, height: 142 });
    assert.deepEqual(cardBox(SIZE_SPAN['2x2'], 1136), { width: 522, height: 366 });
    assert.deepEqual(cardBox(SIZE_SPAN['3x2'], 1136), { width: 812, height: 366 });
  });

  it('折列断点按桌面容器宽度：≤700 两列、≤480 一列；跨度不超过网格列数；无测量值按基准宽', () => {
    // 四列：(835 - 3×24) / 4 = 190.75 一列，4 列卡占满整行，减边线 2 与左右内边距 32
    assert.deepEqual(cardBox(SIZE_SPAN['4x1'], 835), { width: 801, height: 142 });
    // 701 仍是四列：一列卡 = (701 - 72) / 4 = 157.25，减 34 后取整
    assert.deepEqual(cardBox(SIZE_SPAN['1x1'], 701), { width: 123, height: 142 });
    // 700 折两列：一列卡 = (700 - 24) / 2 = 338；两列卡占满整行
    assert.deepEqual(cardBox(SIZE_SPAN['1x1'], 700), { width: 304, height: 142 });
    assert.deepEqual(cardBox(SIZE_SPAN['2x1'], 650), { width: 616, height: 142 });
    // 480 折一列：两列卡被钳到一列，宽 = 容器宽 - 34；两行高 = 2×200 + 24 - 58
    assert.deepEqual(cardBox(SIZE_SPAN['2x2'], 450), { width: 416, height: 366 });
    assert.deepEqual(cardBox(SIZE_SPAN['4x1'], 0), { width: 1102, height: 142 }, '无测量值退回 1136 基准');
  });
});

describe('排序与修改的纯函数', () => {
  it('sortWidgetEntries：提供方按清单名次，未登记的提供方排最后，提供方内按声明序', () => {
    const sorted = sortWidgetEntries(
      [entry('b.2', { providerId: 'b', index: 1 }), entry('a.1', { providerId: 'a', index: 1 }), entry('z.1', { providerId: 'z' }), entry('b.1', { providerId: 'b', index: 0 }), entry('a.0', { providerId: 'a', index: 0 })],
      new Map([['b', 0], ['a', 1]]),
    );
    assert.deepEqual(sorted.map((e) => e.def.id), ['b.1', 'b.2', 'a.0', 'a.1', 'z.1']);
  });

  it('moveItem 把 from 移到 to 的位置；任一不在列表或相同则原样返回副本', () => {
    assert.deepEqual(moveItem(['a', 'b', 'c', 'd'], 'a', 'c'), ['b', 'c', 'a', 'd']);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);
    assert.deepEqual(moveItem(['a', 'b'], 'x', 'a'), ['a', 'b']);
    assert.deepEqual(moveItem(['a', 'b'], 'a', 'a'), ['a', 'b']);
  });

  it('nextSize 在声明集内循环；只有一档时不变', () => {
    assert.equal(nextSize({ sizes: ['1x1', '2x1', '3x2'] }, '3x2'), '1x1');
    assert.equal(nextSize({ sizes: ['1x1'] }, '1x1'), '1x1');
    assert.equal(nextSize({}, '1x1'), '1x1');
  });

  it('toggleHidden 切换移除状态，force 时按其值设置且幂等', () => {
    const base = { hidden: ['a'] };
    assert.deepEqual(toggleHidden(base, 'a').hidden, []);
    assert.deepEqual(toggleHidden(base, 'b').hidden, ['a', 'b']);
    assert.deepEqual(toggleHidden(base, 'a', true).hidden, ['a']);
    assert.deepEqual(toggleHidden(base, 'b', true).hidden, ['a', 'b']);
    assert.deepEqual(toggleHidden(base, 'a', false).hidden, []);
    assert.deepEqual(base.hidden, ['a'], '不改写入参');
  });

  it('toggleWidget：required 不动；defaultHidden 切 added；普通组件切 hidden；force 是「要在桌面上」', () => {
    const required = entry('claw.hero', { required: true });
    const tiles = entry('qqbot.tiles', { defaultHidden: true, sizes: ['2x1'], defaultSize: '2x1' });
    const normal = entry('memo.reminders');
    const base = emptyDesktopLayout();
    assert.deepEqual(toggleWidget(base, required.def), base);
    assert.deepEqual(toggleWidget(base, tiles.def).added, ['qqbot.tiles']);
    assert.deepEqual(toggleWidget({ ...base, added: ['qqbot.tiles'] }, tiles.def).added, []);
    assert.deepEqual(toggleWidget(base, tiles.def, true).added, ['qqbot.tiles'], 'force=true 放上桌面');
    assert.deepEqual(toggleWidget(base, tiles.def, false).added, [], 'force=false 不会加进去');
    assert.deepEqual(toggleWidget(base, normal.def).hidden, ['memo.reminders']);
    assert.deepEqual(toggleWidget({ ...base, hidden: ['memo.reminders'] }, normal.def).hidden, []);
    assert.deepEqual(toggleWidget(base, normal.def, false).hidden, ['memo.reminders'], 'force=false 对普通组件记进 hidden');
    assert.deepEqual(toggleWidget({ ...base, hidden: ['memo.reminders'] }, normal.def, true).hidden, [], 'force=true 移出 hidden');
  });

  it('withWidgetState 整块替换该组件的状态，不影响其他组件', () => {
    const next = withWidgetState({ widgetState: { 'a.x': { v: 1 }, 'b.y': { keep: true } } }, 'a.x', { v: 2 });
    assert.deepEqual(next.widgetState, { 'a.x': { v: 2 }, 'b.y': { keep: true } });
  });

  it('effectiveOrder 给出当前可见卡片的 id 序（含按默认序追加的组件）', () => {
    const entries = [entry('a.1', { providerId: 'a', index: 0 }), entry('b.1', { providerId: 'b', index: 0 }), entry('c.1', { providerId: 'c', index: 0 })];
    assert.deepEqual(effectiveOrder({ order: ['c.1'], hidden: ['a.1'] }, entries), ['c.1', 'b.1']);
  });
});

describe('createDesktopLayoutStore', () => {
  function harness({ prefs, saveFails = 0 } = {}) {
    const saves = [];
    let failures = saveFails;
    const changes = [];
    const store = createDesktopLayoutStore({
      agentId: 'home',
      fetchPrefs: async (agentId) => { assert.equal(agentId, 'home'); return prefs; },
      saveDesktop: async (agentId, desktop) => {
        saves.push(desktop);
        if (failures > 0) { failures -= 1; throw new Error('HTTP 500'); }
        return desktop;
      },
      onChange: (layout) => changes.push(layout),
    });
    return { store, saves, changes };
  }

  it('load 归一化服务端的 desktop 节；缺节按系统默认布局；加载后同步命中且只取一次', async () => {
    const { store } = harness({ prefs: { desktop: { order: ['a.x', 'a.x'], sizes: { 'a.x': '2x2' } }, layout: {} } });
    const first = store.load();
    assert.equal(store.isLoaded(), false, '在飞期间不算已加载');
    assert.equal(store.load(), first, '在飞请求复用');
    assert.deepEqual(await first, { order: ['a.x'], sizes: { 'a.x': '2x2' }, hidden: [], added: [], widgetState: {} });
    assert.equal(store.isLoaded(), true);
    assert.equal(await store.load(), await first, '已加载后同步命中同一份');
    const bare = harness({ prefs: {} }).store;
    assert.deepEqual(await bare.load(), defaultDesktopLayout());
    // 已存档的空布局是用户的（旧版「恢复默认」写下的），不当成「没有存档」
    const savedEmpty = harness({ prefs: { desktop: { order: [], sizes: {}, hidden: [], added: [], widgetState: {} } } }).store;
    assert.deepEqual(await savedEmpty.load(), emptyDesktopLayout());
  });

  it('读取失败按系统默认布局处理且不阻塞渲染（偏好数据不是关键路径）', async () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      const store = createDesktopLayoutStore({ fetchPrefs: async () => { throw new Error('HTTP 500'); }, saveDesktop: async () => {} });
      assert.deepEqual(await store.load(), defaultDesktopLayout());
      assert.equal(store.isLoaded(), true);
    } finally {
      console.warn = original;
    }
    assert.equal(warnings.length, 1, '失败要留一条告警');
  });

  it('apply：乐观更新、通知归一化后的值、串行落盘且每次发送当时的最新整节', async () => {
    const { store, saves, changes } = harness();
    await store.load();
    const p1 = store.apply((layout) => ({ ...layout, order: ['a'] }));
    const p2 = store.apply((layout) => ({ ...layout, order: [...layout.order, 'b'], hidden: ['c', 'c'] }));
    // 乐观：两次 apply 返回前本地已是最终值
    assert.deepEqual(store.get().order, ['a', 'b']);
    await Promise.all([p1, p2]);
    assert.deepEqual(changes.map((layout) => layout.order), [['a'], ['a', 'b']], '每次 apply 通知一次');
    assert.equal(saves.length, 2);
    // 串行写：第一次写发生时第二次 apply 已落本地，所以两次发送的都是最新整节（整节覆写幂等）
    assert.deepEqual(saves.map((desktop) => desktop.order), [['a', 'b'], ['a', 'b']]);
    assert.deepEqual(saves[1].hidden, ['c'], '写入前已归一化');
    assert.deepEqual(store.get().hidden, ['c']);
  });

  it('一次落盘失败不阻塞后续修改，也不把失败写成成功；下次写入自愈', async () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      const { store, saves } = harness({ saveFails: 1 });
      await store.load();
      await store.apply((layout) => ({ ...layout, order: ['a'] }));
      assert.equal(saves.length, 1, '第一次写已发出（服务端拒绝）');
      assert.deepEqual(store.get().order, ['a'], '本地仍是新值');
      await store.apply((layout) => ({ ...layout, order: ['a', 'b'] }));
      assert.equal(saves.length, 2);
      assert.deepEqual(saves[1].order, ['a', 'b']);
    } finally {
      console.warn = original;
    }
    assert.equal(warnings.length, 1);
  });

  it('apply 要求修改函数；reset 整份换成系统默认布局并落盘', async () => {
    const { store, saves } = harness({ prefs: { desktop: { order: ['a'], sizes: { a: '2x2' }, hidden: ['b'], added: ['c'], widgetState: { a: { x: 1 } } } } });
    await store.load();
    assert.throws(() => store.apply(null), /修改函数/);
    await store.reset();
    assert.deepEqual(store.get(), defaultDesktopLayout());
    assert.deepEqual(saves, [defaultDesktopLayout()]);
  });
});

describe('系统默认布局（defaultDesktopLayout）', () => {
  const def = defaultDesktopLayout();

  it('形态合法：id 唯一且带提供方前缀、尺寸都在词表内、通过归一化不变', () => {
    const ids = [...def.order, ...def.hidden, ...def.added, ...Object.keys(def.sizes)];
    assert.equal(new Set(def.order).size, def.order.length, '顺序里没有重复');
    for (const id of ids) assert.match(id, /^[a-z0-9-]+\.[a-z0-9-]+$/);
    for (const size of Object.values(def.sizes)) assert.ok(DESKTOP_SIZES.includes(size), size);
    assert.deepEqual(sanitizeDesktopLayout(def), def);
  });

  it('注册表齐全时合成顺序就是默认顺序（应用入口在中间，不按 placement 收尾）', () => {
    const entries = def.order.map((id, index) => {
      const [providerId, name] = id.split('.');
      const size = def.sizes[id] || '1x1';
      return {
        providerId,
        index,
        def: {
          id,
          title: { zh: id, en: id },
          sizes: [...new Set([size, '1x1'])],
          defaultSize: '1x1',
          required: id === 'claw.hero',
          placement: id === 'claw.apps' ? 'end' : undefined,
        },
      };
    });
    assert.deepEqual(effectiveOrder(def, entries), def.order);
    // 默认布局里没写的组件（之后新增的）按声明序追加在最后
    const extra = { providerId: 'new', index: 0, def: { id: 'new.thing', title: { zh: 'x', en: 'x' }, sizes: ['1x1'], defaultSize: '1x1' } };
    assert.equal(effectiveOrder(def, [...entries, extra]).at(-1), 'new.thing');
  });
});
