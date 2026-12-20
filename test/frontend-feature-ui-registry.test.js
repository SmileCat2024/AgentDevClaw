/**
 * 动态插件面板声明装载（ADR-0045 P1）行为钉子。
 *
 * 钉什么：feature-ui-registry 把 server 声明 API 的下发结果转成
 * ClawHost.panels 懒 stub；声明退场（卸载/禁用后 server 停发）时按钮
 * 占位一并移除；同面板换版（url 变化）替换 stub；API 失败不清空现有
 * 声明；stop() 清理轮询定时器。
 *
 * 观察点：ClawHost.panels 注册表（stub 的存在性、stub.url、title 语言
 * 函数），不经过私有中间对象。
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendSandbox } from './helpers/frontend-vm.js';
import { loadModuleOnce } from './helpers/esm-module-loader.js';

// ESM 迁移（P2 批次 2）：feature-ui-registry.js 走真实 import，宿主注册表
// （claw-host.js）仍是 classic，装入 vm 沙箱后把沙箱 window/document 绑到
// globalThis，模块按调用时读 window 的语义与真实宿主协作。
let restoreGlobals = null;

function bindSandboxGlobals(ctx) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = ctx.window;
  globalThis.document = ctx.document;
  return () => {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
  };
}

async function createRegistrySandbox(respondWith) {
  const ctx = createFrontendSandbox({
    currentLanguage: 'zh',
    fetch: async () => ({
      ok: true,
      json: async () => respondWith(),
    }),
  });
  ctx.loadSource('public/src/modules/claw-host.js');
  restoreGlobals = bindSandboxGlobals(ctx);
  const { module } = await loadModuleOnce('public/src/modules/feature-ui-registry.js', { installGlobals: false });
  ctx.featureUi = module;
  // 语言属已迁移的 i18n-environment 域：经其真实 setter 置初值（模块 import 时已装载）
  const i18n = await import('../public/src/modules/i18n-environment-state.js');
  i18n.setCurrentLanguage('zh');
  return ctx;
}

const decl = (panelId, url, extraMeta = {}) => ({
  panelId,
  pluginId: panelId,
  package: 'demo-plugin',
  version: '1.0.0',
  url,
  meta: {
    label: { zh: '演示', en: 'Demo' },
    order: 50,
    when: {},
    ...extraMeta,
  },
});

describe('feature-ui-registry', () => {
  let ctx;
  let pending;

  beforeEach(async () => {
    pending = [
      { ok: true, declarations: [decl('demo-panel', '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js')] },
    ];
    ctx = await createRegistrySandbox(() => pending[pending.length - 1]);
  });

  afterEach(() => {
    // 停轮询并解除沙箱全局绑定（模块级状态随实例回收，不留定时器）
    ctx.featureUi.stop();
    if (restoreGlobals) { restoreGlobals(); restoreGlobals = null; }
  });

  it('声明首次异步到达后立即同步 rail 按钮与主视图', async () => {
    let syncs = 0;
    let renders = 0;
    pending[0] = { ok: true, declarations: [] };
    await ctx.window.ClawFW.featureUi.refresh();
    ctx.window.syncRailButtons = () => { syncs += 1; };
    ctx.renderCurrentMainView = () => { renders += 1; };
    pending.push({ ok: true, declarations: [decl('demo-panel', '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js')] });
    await ctx.window.ClawFW.featureUi.refresh();
    assert.equal(syncs, 1, '新声明应立即生成对应的右栏按钮');
    assert.equal(renders, 1, '新声明应立即重新计算按钮可见性');
    const panel = ctx.window.ClawHost.panels.get('demo-panel');
    assert.ok(panel, 'stub 应已注册');
    assert.equal(panel.stub.url, '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js');
    assert.equal(panel.title(), '演示');
    assert.equal(panel.order, 50);
  });

  it('声明退场（server 停发）时 stub 一并移除', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    assert.ok(ctx.window.ClawHost.panels.get('demo-panel'));
    pending.push({ ok: true, declarations: [] });
    await ctx.window.ClawFW.featureUi.refresh();
    assert.equal(ctx.window.ClawHost.panels.get('demo-panel'), undefined);
  });

  it('url 未变化的重复声明幂等（不重复 declare 不误退场）', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    pending.push({ ok: true, declarations: [decl('demo-panel', '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js')] });
    await ctx.window.ClawFW.featureUi.refresh();
    const panel = ctx.window.ClawHost.panels.get('demo-panel');
    assert.ok(panel, '同 url 刷新不应退场');
    assert.equal(panel.stub.url, '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js');
  });

  it('同面板换版（url 变化）替换为新 stub', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    pending.push({ ok: true, declarations: [decl('demo-panel', '/protoclaw/feature-assets/demo-plugin/1.1.0/index.js')] });
    await ctx.window.ClawFW.featureUi.refresh();
    const panel = ctx.window.ClawHost.panels.get('demo-panel');
    assert.ok(panel);
    assert.equal(panel.stub.url, '/protoclaw/feature-assets/demo-plugin/1.1.0/index.js');
  });

  it('API 失败不清空已生效的声明', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    pending.push({ ok: false, error: 'boom' });
    await ctx.window.ClawFW.featureUi.refresh();
    assert.ok(ctx.window.ClawHost.panels.get('demo-panel'), '失败刷新应保留现有声明');
  });

  it('声明 meta 的 binding 经真实声明路径到达宿主占位（ADR-0059 链路）', async () => {
    pending[0] = {
      ok: true,
      declarations: [decl('demo-panel', '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js', {
        binding: { level: 'workspace' },
      })],
    };
    await ctx.window.ClawFW.featureUi.refresh();
    const panel = ctx.window.ClawHost.panels.get('demo-panel');
    assert.ok(panel, 'stub 应已注册');
    // binding 由宿主（vm 沙箱 realm）归一化产出，与用例 realm 的对象字面量原型不同；
    // 按值比较，不依赖跨 realm 的原型同一性。
    assert.deepEqual(JSON.parse(JSON.stringify(panel.binding)), { level: 'workspace' },
      'server 下发的 binding 应出现在宿主占位上（实例登记按它分流）');
  });

  it('stop() 清理轮询定时器（无 Timeout 句柄残留）', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    ctx.window.ClawFW.featureUi.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const timers = process.getActiveResourcesInfo().filter((r) => r === 'Timeout');
    assert.equal(timers.length, 0);
  });
});

/**
 * 同一 panelId 的多条声明按「面板 + 作用范围」成组存在（ADR-0052 §10）：
 * 各工作空间可以钉不同版本的插件，diff 以 `${panelId}|${agentIds}` 为键——
 * 一条消失只退它那组工作空间，一条换版只重建它那组。
 */
describe('feature-ui-registry 按工作空间分组', () => {
  let ctx;
  let pending;

  const scopedDecl = (panelId, url, agentIds) => ({
    panelId,
    pluginId: panelId,
    package: 'demo-plugin',
    version: '1.0.0',
    url,
    meta: { label: { zh: '演示', en: 'Demo' }, order: 50, when: { agentIds } },
  });

  const URL_A = '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js';
  const URL_B = '/protoclaw/feature-assets/demo-plugin/1.1.0/index.js';

  beforeEach(async () => {
    pending = [{
      ok: true,
      declarations: [
        scopedDecl('demo-panel', URL_A, ['agent-a']),
        scopedDecl('demo-panel', URL_B, ['agent-b']),
      ],
    }];
    ctx = await createRegistrySandbox(() => pending[pending.length - 1]);
  });

  afterEach(() => {
    ctx.featureUi.stop();
    if (restoreGlobals) { restoreGlobals(); restoreGlobals = null; }
  });

  const stubUrlOf = (agentId) => ctx.window.ClawHost.panels
    .getAvailable({ agentId })[0].stub.url;

  it('同一 panelId 两条声明都登记，各工作空间取到自己的版本', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    assert.equal(stubUrlOf('agent-a'), URL_A);
    assert.equal(stubUrlOf('agent-b'), URL_B);
  });

  it('其中一条消失只退场它的工作空间', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    pending.push({ ok: true, declarations: [scopedDecl('demo-panel', URL_B, ['agent-b'])] });
    await ctx.window.ClawFW.featureUi.refresh();
    assert.equal(ctx.window.ClawHost.panels.getAvailable({ agentId: 'agent-a' }).length, 0,
      'A 那组已退场');
    assert.equal(stubUrlOf('agent-b'), URL_B, 'B 那组原样保留');
  });

  it('同一版本、工作空间集合缩小（[A,B] → [B]）走整体更新，不整体退场', async () => {
    // 两边装配同一版本是默认装配下的常态：server 按身份并集下发一条声明。
    // 卸载 A 后并集变成 [B]、url 不变——这是「同一条声明的范围缩小」，不是
    // 「旧声明退场 + 新声明出现」。按后者处理会 undeclare([A, B]) 摘掉两个占位，
    // 进而卸载模块、连带关掉 B 里打开着的面板（B 正是当前工作空间）。
    pending[0] = { ok: true, declarations: [scopedDecl('demo-panel', URL_A, ['agent-a', 'agent-b'])] };
    await ctx.window.ClawFW.featureUi.refresh();
    const panels = ctx.window.ClawHost.panels;
    const calls = [];
    const origUndeclare = panels.undeclare;
    panels.undeclare = (id, agentIds) => {
      calls.push(agentIds == null ? null : [...agentIds]);
      return origUndeclare(id, agentIds);
    };
    try {
      const stubBefore = panels.getAvailable({ agentId: 'agent-b' })
        .find((panel) => panel.id === 'demo-panel');
      assert.ok(stubBefore, 'B 的占位先存在');
      pending.push({ ok: true, declarations: [scopedDecl('demo-panel', URL_A, ['agent-b'])] });
      await ctx.window.ClawFW.featureUi.refresh();
      assert.equal(calls.some((ids) => ids && ids.includes('agent-a') && ids.includes('agent-b')), false,
        '不应以并集 [A, B] 整体退场');
      assert.equal(panels.getAvailable({ agentId: 'agent-a' }).length, 0, 'A 那组已退场');
      const stubAfter = panels.getAvailable({ agentId: 'agent-b' })
        .find((panel) => panel.id === 'demo-panel');
      assert.equal(stubAfter, stubBefore, 'B 的占位还是同一个对象（未被摘掉重建）');
      assert.equal(stubAfter.stub.url, URL_A, 'B 的版本不变');
    } finally {
      panels.undeclare = origUndeclare;
    }
  });

  it('工作空间集合扩大（[A] 甲 + [B] 乙 → [A,B] 甲）只把 B 换到甲', async () => {
    pending[0] = {
      ok: true,
      declarations: [
        scopedDecl('demo-panel', URL_A, ['agent-a']),
        scopedDecl('demo-panel', URL_B, ['agent-b']),
      ],
    };
    await ctx.window.ClawFW.featureUi.refresh();
    const panels = ctx.window.ClawHost.panels;
    const stubABefore = panels.getAvailable({ agentId: 'agent-a' })
      .find((panel) => panel.id === 'demo-panel');
    pending.push({ ok: true, declarations: [scopedDecl('demo-panel', URL_A, ['agent-a', 'agent-b'])] });
    await ctx.window.ClawFW.featureUi.refresh();
    const stubAAfter = panels.getAvailable({ agentId: 'agent-a' })
      .find((panel) => panel.id === 'demo-panel');
    assert.equal(stubAAfter, stubABefore, 'A 的占位不动');
    assert.equal(stubAAfter.stub.url, URL_A, 'A 仍是甲版本');
    assert.equal(stubUrlOf('agent-b'), URL_A, 'B 换到甲版本');
  });

  it('其中一条 url 变化只重建它的工作空间', async () => {
    await ctx.window.ClawFW.featureUi.refresh();
    pending.push({
      ok: true,
      declarations: [
        scopedDecl('demo-panel', '/protoclaw/feature-assets/demo-plugin/2.0.0/index.js', ['agent-a']),
        scopedDecl('demo-panel', URL_B, ['agent-b']),
      ],
    });
    await ctx.window.ClawFW.featureUi.refresh();
    assert.equal(stubUrlOf('agent-a'), '/protoclaw/feature-assets/demo-plugin/2.0.0/index.js');
    assert.equal(stubUrlOf('agent-b'), URL_B, '另一组不因这次换版退场');
  });
});

/**
 * 声明按「面板 + 作用范围」分组下发，作用范围可以在分组之间流动（[A,B] 拆成
 * [A] + [B]、[A] + [B] 合并成 [A,B]、组内成员增减、组与组部分重叠）。既然
 * 分组边界会变，客户端就不能按「组」做 diff：必须按 (面板, 工作空间) 展开成
 * 生效条目再调和——否则一个组的变化会被当成整张面板的变化，波及别的组。
 */
describe('feature-ui-registry 按 (面板, 工作空间) 调和', () => {
  let ctx;
  let pending;

  const scopedDecl = (panelId, url, agentIds) => ({
    panelId,
    pluginId: panelId,
    package: 'demo-plugin',
    version: '1.0.0',
    url,
    meta: { label: { zh: '演示', en: 'Demo' }, order: 50, when: { agentIds } },
  });

  const URL_X = '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js';
  const URL_Y = '/protoclaw/feature-assets/demo-plugin/1.1.0/index.js';
  const PANEL = 'demo-panel';

  beforeEach(async () => {
    pending = [{ ok: true, declarations: [scopedDecl(PANEL, URL_X, ['agent-a'])] }];
    ctx = await createRegistrySandbox(() => pending[pending.length - 1]);
  });

  afterEach(() => {
    ctx.featureUi.stop();
    if (restoreGlobals) { restoreGlobals(); restoreGlobals = null; }
  });

  const refresh = () => ctx.window.ClawFW.featureUi.refresh();
  const available = (agentId) => ctx.window.ClawHost.panels
    .getAvailable({ agentId }).find((panel) => panel.id === PANEL);

  it('多分组部分重叠：[A,B] X + [C] Y → [A] X + [C] Y，第三个工作空间不被丢掉', async () => {
    pending[0] = {
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a', 'agent-b']),
        scopedDecl(PANEL, URL_Y, ['agent-c']),
      ],
    };
    await refresh();
    const cBefore = available('agent-c');
    assert.ok(cBefore, '[C] Y 已登记');
    assert.equal(cBefore.stub.url, URL_Y);

    // [A,B] 缩成 [A]：[C] Y 这一组与本次变化无关，必须原样保留。
    pending.push({
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a']),
        scopedDecl(PANEL, URL_Y, ['agent-c']),
      ],
    });
    await refresh();

    assert.equal(available('agent-a').stub.url, URL_X, 'A 保留 X');
    assert.equal(available('agent-b'), undefined, 'B 已退场');
    const cAfter = available('agent-c');
    assert.ok(cAfter, 'C 不能被丢掉');
    assert.equal(cAfter, cBefore, 'C 的占位仍是同一对象（没有被整体更新摘掉重建）');
    assert.equal(cAfter.stub.url, URL_Y, 'C 仍是 Y');
  });

  it('双身份拆分：[A,B] X → [A] X + [B] Y，A 的实现未变就不被拆掉', async () => {
    pending[0] = { ok: true, declarations: [scopedDecl(PANEL, URL_X, ['agent-a', 'agent-b'])] };
    await refresh();
    const aBefore = available('agent-a');
    assert.equal(aBefore.stub.url, URL_X);

    pending.push({
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a']),
        scopedDecl(PANEL, URL_Y, ['agent-b']),
      ],
    });
    await refresh();

    assert.equal(available('agent-a'), aBefore, 'A 的占位没有被退场重建（实现未变）');
    assert.equal(available('agent-a').stub.url, URL_X);
    assert.equal(available('agent-b').stub.url, URL_Y, 'B 换到 Y');
  });

  it('已装载实现在调和后保留：模块仍被引用就不卸载、真实现对象不重建', async () => {
    pending[0] = { ok: true, declarations: [scopedDecl(PANEL, URL_X, ['agent-a', 'agent-b'])] };
    await refresh();
    // 模拟模块已装载：X 的真实现接管了 A、B 两个占位
    await ctx.window.ClawHost.activatePlugin(PANEL, {
      id: PANEL, mount() {}, unmount() {}, panels: { [PANEL]: { mountBody() {} } },
    }, URL_X);
    const aReal = available('agent-a');
    const bReal = available('agent-b');
    assert.equal(aReal.stub, undefined, 'A 已是真实现');
    assert.equal(bReal.stub, undefined, 'B 已是真实现');

    // 拆成 [A] X + [B] Y：X 仍被 A 引用
    pending.push({
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a']),
        scopedDecl(PANEL, URL_Y, ['agent-b']),
      ],
    });
    await refresh();

    assert.equal(available('agent-a'), aReal, 'A 的真实现仍是同一对象（没被退场重建）');
    assert.equal(ctx.window.ClawHost.isPluginLoaded(PANEL, URL_X), true,
      'X 模块仍被 A 的占位引用，装载态保留');
    assert.equal(available('agent-b').stub.url, URL_Y, 'B 换成 Y 的占位');
  });

  it('多分组交叉流动：[A,B] X + [C] Y → [A] X + [B,C] Y，两组都只动各自换组的那部分', async () => {
    pending[0] = {
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a', 'agent-b']),
        scopedDecl(PANEL, URL_Y, ['agent-c']),
      ],
    };
    await refresh();
    const aBefore = available('agent-a');
    const cBefore = available('agent-c');
    assert.equal(aBefore.stub.url, URL_X);
    assert.equal(cBefore.stub.url, URL_Y);

    // A 留在 X、C 留在 Y；B 从 X 组挪到 Y 组
    pending.push({
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a']),
        scopedDecl(PANEL, URL_Y, ['agent-b', 'agent-c']),
      ],
    });
    await refresh();

    assert.equal(available('agent-a'), aBefore, 'A 未变，占位不重建');
    assert.equal(available('agent-c'), cBefore, 'C 未变，占位不重建');
    assert.equal(available('agent-b').stub.url, URL_Y, 'B 换到 Y');
  });

  it('三工作空间合并：[A] X + [B] Y + [C] X → [A,C] X + [B] Y，只并组不动实现', async () => {
    pending[0] = {
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a']),
        scopedDecl(PANEL, URL_Y, ['agent-b']),
        scopedDecl(PANEL, URL_X, ['agent-c']),
      ],
    };
    await refresh();
    const aBefore = available('agent-a');
    const bBefore = available('agent-b');
    const cBefore = available('agent-c');

    pending.push({
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a', 'agent-c']),
        scopedDecl(PANEL, URL_Y, ['agent-b']),
      ],
    });
    await refresh();

    assert.equal(available('agent-a'), aBefore, 'A 未变');
    assert.equal(available('agent-c'), cBefore, 'C 未变（并组不重建）');
    assert.equal(available('agent-b'), bBefore, 'B 未变');
    assert.equal(new Set(['agent-a', 'agent-b', 'agent-c'].map((id) => available(id).stub.url)).size, 2,
      '三个工作空间都还在，且各自版本正确');
  });

  it('换身份先退场再加回：同一注册键上的旧占位不会与新声明相撞', async () => {
    pending[0] = { ok: true, declarations: [scopedDecl(PANEL, URL_X, ['agent-a'])] };
    await refresh();
    const panels = ctx.window.ClawHost.panels;
    const order = [];
    const origUndeclare = panels.undeclare;
    const origDeclare = panels.declare;
    panels.undeclare = (id, agentIds) => { order.push('undeclare'); return origUndeclare(id, agentIds); };
    panels.declare = (id, meta, loader) => { order.push('declare'); return origDeclare(id, meta, loader); };
    const errors = [];
    const origError = console.error;
    console.error = (...args) => { errors.push(args.join(' ')); };
    try {
      pending.push({ ok: true, declarations: [scopedDecl(PANEL, URL_Y, ['agent-a'])] });
      await refresh();
    } finally {
      panels.undeclare = origUndeclare;
      panels.declare = origDeclare;
      console.error = origError;
    }
    assert.deepEqual(order, ['undeclare', 'declare'], '先退场再加回');
    assert.deepEqual(errors, [], '不应出现「声明重复」一类冲突告警');
    assert.equal(available('agent-a').stub.url, URL_Y, '换到新版本');
  });

  it('仅元数据变化：只更新该工作空间的占位，其他工作空间的内容与对象都不动', async () => {
    pending[0] = {
      ok: true,
      declarations: [scopedDecl(PANEL, URL_X, ['agent-a']), scopedDecl(PANEL, URL_Y, ['agent-b'])],
    };
    await refresh();
    const bBefore = available('agent-b');

    const renamedA = scopedDecl(PANEL, URL_X, ['agent-a']);
    renamedA.meta.label = { zh: '新名', en: 'New' };
    pending.push({ ok: true, declarations: [renamedA, scopedDecl(PANEL, URL_Y, ['agent-b'])] });
    await refresh();

    assert.equal(available('agent-a').title(), '新名', 'A 的元数据已更新');
    assert.equal(available('agent-b'), bBefore, 'B 的占位对象不变');
    assert.equal(available('agent-b').title(), '演示', 'B 的元数据没被 A 的更新波及');
  });

  it('声明未变时调和是 no-op：占位对象不变，也不调用宿主的声明操作', async () => {
    pending[0] = {
      ok: true,
      declarations: [scopedDecl(PANEL, URL_X, ['agent-a']), scopedDecl(PANEL, URL_Y, ['agent-b'])],
    };
    await refresh();
    const before = { a: available('agent-a'), b: available('agent-b') };

    const panels = ctx.window.ClawHost.panels;
    const calls = [];
    const spy = (name) => {
      const original = panels[name];
      panels[name] = (...args) => { calls.push([name, ...args.slice(0, 2)]); return original(...args); };
      return () => { panels[name] = original; };
    };
    const restores = ['declare', 'undeclare', 'updateDeclaration'].map(spy);
    try {
      pending.push({
        ok: true,
        declarations: [scopedDecl(PANEL, URL_X, ['agent-a']), scopedDecl(PANEL, URL_Y, ['agent-b'])],
      });
      await refresh();
      assert.deepEqual(calls, [], '同一声明重复下发不应触发任何声明操作');
      assert.equal(available('agent-a'), before.a, 'A 的占位对象不变');
      assert.equal(available('agent-b'), before.b, 'B 的占位对象不变');
    } finally {
      restores.forEach((restore) => restore());
    }
  });

  it('裸键声明保留旧语义：无 when.agentIds 时登记裸键，换版走先退再声明', async () => {
    const naked = (url) => ({
      panelId: PANEL,
      pluginId: PANEL,
      version: '1.0.0',
      url,
      meta: { label: { zh: '演示', en: 'Demo' }, when: {} },
    });
    pending[0] = { ok: true, declarations: [naked(URL_X)] };
    await refresh();
    assert.equal(ctx.window.ClawHost.panels.get(PANEL).stub.url, URL_X, '裸键登记');
    assert.equal(ctx.window.ClawHost.panels.getAvailable({ agentId: 'agent-a' })
      .filter((panel) => panel.id === PANEL).length, 1, '裸键对任意工作空间可见');

    pending.push({ ok: true, declarations: [naked(URL_Y)] });
    await refresh();
    assert.equal(ctx.window.ClawHost.panels.get(PANEL).stub.url, URL_Y, '裸键换版');
  });

  it('同一 (面板, 工作空间) 被两条声明覆盖时保留先到者，并告警', async () => {
    // 服务端各条 when.agentIds 本应互斥；覆盖是下发异常。裁决与服务端注册冲突
    // 口径一致：先声明的占住这个键，后到的不覆盖（忽略 + 告警）。
    pending[0] = {
      ok: true,
      declarations: [
        scopedDecl(PANEL, URL_X, ['agent-a']),
        scopedDecl(PANEL, URL_Y, ['agent-a']),
      ],
    };
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => { warns.push(args.join(' ')); };
    try {
      await refresh();
    } finally {
      console.warn = origWarn;
    }
    assert.equal(available('agent-a').stub.url, URL_X, '先到者（X）胜出，后到者不覆盖');
    assert.equal(warns.filter((line) => line.includes('保留先到者')).length, 1, '覆盖时应告警');
  });

  it('元数据更新抛错时保留上一轮快照：下次轮询重试更新，而不是重新声明', async () => {
    pending[0] = { ok: true, declarations: [scopedDecl(PANEL, URL_X, ['agent-a'])] };
    await refresh();
    const panels = ctx.window.ClawHost.panels;
    const stubBefore = available('agent-a');
    const calls = [];
    const origUpdate = panels.updateDeclaration;
    const origDeclare = panels.declare;
    const origError = console.error;
    let throwOnce = true;
    panels.updateDeclaration = (...args) => {
      calls.push('update');
      if (throwOnce) { throwOnce = false; throw new Error('boom'); }
      return origUpdate(...args);
    };
    panels.declare = (...args) => { calls.push('declare'); return origDeclare(...args); };
    console.error = () => {};
    const renamed = scopedDecl(PANEL, URL_X, ['agent-a']);
    renamed.meta.label = { zh: '新名', en: 'New' };
    try {
      pending.push({ ok: true, declarations: [renamed] });
      await refresh(); // 第一次更新抛错
      assert.deepEqual(calls, ['update'], '抛错后本轮不重新声明（可能撞上现有键）');
      assert.equal(available('agent-a'), stubBefore, '注册表条目原样保留');

      calls.length = 0;
      await refresh(); // 下一轮重试
      assert.deepEqual(calls, ['update'], '下一轮仍走更新（快照没丢，不当成新条目）');
      assert.equal(available('agent-a').title(), '新名', '重试成功，元数据已更新');
    } finally {
      panels.updateDeclaration = origUpdate;
      panels.declare = origDeclare;
      console.error = origError;
    }
  });

  it('updateDeclaration 返回 false 视为未生效：保留上一轮快照并按声明补齐', async () => {
    pending[0] = { ok: true, declarations: [scopedDecl(PANEL, URL_X, ['agent-a'])] };
    await refresh();
    const panels = ctx.window.ClawHost.panels;
    // 真实宿主在「该键上没有活的声明被改到」时返回 false。这里模拟上一轮声明
    // 没落地：注册表里这条键确实不在，于是 updateDeclaration 命中不到任何占位。
    panels.undeclare(PANEL, ['agent-a']); // 让键真的不存在
    assert.equal(panels.getAvailable({ agentId: 'agent-a' }).length, 0, '前置：该键上无声明');

    const renamed = scopedDecl(PANEL, URL_X, ['agent-a']);
    renamed.meta.label = { zh: '新名', en: 'New' };
    pending.push({ ok: true, declarations: [renamed] });
    await refresh();
    // 真实宿主返回 false → 判为未生效 → 按声明补齐：键被 declare 回来
    assert.equal(available('agent-a')?.stub?.url, URL_X, '返回 false 后按声明补齐了这条占位');
    // 快照已前进到新元数据：再次轮询是 no-op，不会反复声明
    const calls = [];
    const origDeclare = panels.declare;
    panels.declare = (...args) => { calls.push('declare'); return origDeclare(...args); };
    try {
      await refresh();
    } finally {
      panels.declare = origDeclare;
    }
    assert.deepEqual(calls, [], '补齐后快照已前进，重复轮询不再声明');
    assert.equal(available('agent-a').title(), '新名', '补齐时用的是新元数据');
  });

  it('退场抛错时不当作已退场：保留旧快照，且本轮不为该键声明替代实现', async () => {
    // 身份变化（X → Y）要求先退后声明。退场抛错时旧声明可能仍在注册表里，
    // 若本轮继续为新身份 declare，会在同一注册键上与旧占位相撞。
    pending[0] = { ok: true, declarations: [scopedDecl(PANEL, URL_X, ['agent-a'])] };
    await refresh();
    const panels = ctx.window.ClawHost.panels;
    const calls = [];
    const origUndeclare = panels.undeclare;
    const origDeclare = panels.declare;
    const origError = console.error;
    let throwOnce = true;
    panels.undeclare = (...args) => {
      calls.push('undeclare');
      if (throwOnce) { throwOnce = false; throw new Error('boom'); }
      return origUndeclare(...args);
    };
    panels.declare = (...args) => { calls.push('declare'); return origDeclare(...args); };
    console.error = () => {};
    try {
      pending.push({ ok: true, declarations: [scopedDecl(PANEL, URL_Y, ['agent-a'])] });
      await refresh(); // 退场抛错
      assert.deepEqual(calls, ['undeclare'], '本轮不声明替代实现（旧占位还占着键）');
      assert.equal(available('agent-a').stub.url, URL_X, '旧声明原样保留');

      calls.length = 0;
      await refresh(); // 下一轮重试退场，成功后再声明新身份
      assert.deepEqual(calls, ['undeclare', 'declare'], '下一轮重试退场并补上新身份');
      assert.equal(available('agent-a').stub.url, URL_Y, '换到新版本');
    } finally {
      panels.undeclare = origUndeclare;
      panels.declare = origDeclare;
      console.error = origError;
    }
  });
});

describe('ClawHost.panels.undeclare（声明退场入口）', () => {
  it('移除懒声明的 stub 与注册项，不再被 restore 复活', () => {
    const ctx = createFrontendSandbox({});
    ctx.loadSource('public/src/modules/claw-host.js');
    const host = ctx.window.ClawHost;
    host.panels.declare('p1', { label: { zh: '一', en: 'One' } }, { pluginId: 'p1', url: '/x.js' });
    assert.ok(host.panels.get('p1'));
    assert.equal(host.panels.undeclare('p1'), true);
    assert.equal(host.panels.get('p1'), undefined);
    // real 注册后再 undeclare，同样整体退场（不恢复 stub）
    host.panels.declare('p2', { label: { zh: '二', en: 'Two' } }, { pluginId: 'p2', url: '/y.js' });
    host.panels.register('p2', { render() { return ''; } }, 'p2');
    host.panels.undeclare('p2');
    assert.equal(host.panels.get('p2'), undefined);
    // 未声明的 id 是无害 no-op
    assert.equal(host.panels.undeclare('ghost'), false);
  });
});
