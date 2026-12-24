import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendSandbox } from './helpers/frontend-vm.js';

/**
 * ClawHost.widgets 契约（首页桌面小组件注册表，ADR-0043）：
 * 系统组件（primitive）与工作空间组件（plugin）两层分表；描述符不合法整组拒绝；
 * 同 id 不得被两个提供方抢占；按提供方摘除时连带摘掉它的组件动作，且不误伤同一
 * owner 经插件路径注册的动作。
 */

function makeCtx() {
  const ctx = createFrontendSandbox();
  ctx.loadSource('public/src/modules/claw-host.js');
  ctx.loadSource('public/src/modules/action-dispatcher.js');
  return ctx;
}

function widget(overrides = {}) {
  return {
    id: 'memo.reminders',
    title: { zh: '提醒', en: 'Reminders' },
    sizes: ['sm', 'md'],
    defaultSize: 'md',
    load: () => [],
    render: () => '<r/>',
    ...overrides,
  };
}

function provider(overrides = {}) {
  return {
    id: 'memo',
    label: { zh: 'Memo', en: 'Memo' },
    widgets: [widget()],
    ...overrides,
  };
}

const systemProvider = () => ({
  id: 'claw',
  label: { zh: 'Claw 系统', en: 'Claw' },
  icon: 'system',
  widgets: [
    widget({ id: 'claw.usage', title: { zh: '用量', en: 'Usage' } }),
    widget({ id: 'claw.apps', title: { zh: '应用', en: 'Apps' }, sizes: ['wide', 'md'], defaultSize: 'wide' }),
  ],
});

/** 带动作元素的最小必备面：分发器读 data-action / data-event / data-args，处理器读 dataset。 */
function actionElement(action, dataset = {}, dataArgs) {
  const attrs = { 'data-action': action };
  if (dataArgs !== undefined) attrs['data-args'] = dataArgs;
  return {
    dataset,
    parentNode: null,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    hasAttribute: (name) => name in attrs,
    setAttribute: (name, value) => { attrs[name] = String(value); },
  };
}

/** 沙箱 realm 的数组与测试 realm 的 Array.prototype 不同，deepStrictEqual 会判不等；先在本 realm 重建。 */
function ids(list) {
  return Array.from(list, (entry) => entry.def.id);
}

function click(ctx, el) {
  return ctx.window.ClawFW.actions.dispatch({ type: 'click', target: el, preventDefault() {} });
}

describe('ClawHost widgets 注册表', () => {
  it('系统组件落 primitive 层、工作空间组件落 plugin 层；list 先系统后工作空间', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    host.widgets.registerPrimitive(systemProvider());
    host.widgets.register(provider(), 'memo');

    assert.equal(host.widgets.isPrimitive('claw.usage'), true);
    assert.equal(host.widgets.isPrimitive('memo.reminders'), false);
    const entry = host.widgets.get('memo.reminders');
    assert.equal(entry.providerId, 'memo');
    assert.equal(entry.providerLabel.zh, 'Memo');
    assert.equal(entry.providerIcon, 'system', '提供方未声明图标时回落 system');
    assert.equal(host.widgets.get('claw.apps').providerIcon, 'system');
    assert.deepEqual(ids(host.widgets.list()), ['claw.usage', 'claw.apps', 'memo.reminders']);
    assert.equal(host.widgets.get('ghost'), null);
  });

  it('描述符不合法整组拒绝：一个坏描述符让整组一个都不登记', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    const bad = provider({ widgets: [widget({ id: 'memo.ok' }), widget({ id: 'memo.bad', defaultSize: 'lg' })] });
    assert.throws(() => host.widgets.register(bad, 'memo'), /defaultSize 必须在 sizes 之内/);
    assert.equal(host.widgets.get('memo.ok'), null, '同组的合法描述符也不得单独落下');
    assert.equal(ctx.window.ClawFW.actions.has('memo.ok.toggle'), false, '动作也不得残留');
  });

  it('id 必须是 <provider>.<name> 且前缀是提供方 id', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    assert.throws(() => host.widgets.register(provider({ widgets: [widget({ id: 'reminders' })] }), 'memo'), /形如 <provider>\.<name>/);
    assert.throws(() => host.widgets.register(provider({ widgets: [widget({ id: 'Memo.Reminders' })] }), 'memo'), /形如 <provider>\.<name>/);
    assert.throws(() => host.widgets.register(provider({ widgets: [widget({ id: 'other.thing' })] }), 'memo'), /前缀必须是提供方 "memo"/);
  });

  it('缺 title / load / render、空 sizes、非法 refreshMs、非法 actions 都是 TypeError', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    const cases = [
      [widget({ title: '提醒' }), /需要 title/],
      [widget({ description: 'x' }), /description 必须是/],
      [widget({ load: undefined }), /需要 load/],
      [widget({ render: null }), /需要 render/],
      [widget({ sizes: [] }), /至少声明一档尺寸/],
      [widget({ refreshMs: -1 }), /refreshMs 必须是非负有限数/],
      [widget({ refreshMs: 'x' }), /refreshMs 必须是非负有限数/],
      [widget({ open: 'x' }), /open 必须是函数/],
      [widget({ actions: { open: 'nope' } }), /动作 "open"/],
      [widget({ actions: [] }), /actions 必须是/],
      [widget({ onReorder: true }), /onReorder 必须是函数/],
    ];
    for (const [bad, pattern] of cases) {
      assert.throws(() => host.widgets.register(provider({ widgets: [bad] }), 'memo'), pattern);
    }
    assert.throws(() => host.widgets.register({ id: 'memo', widgets: [widget()] }, 'memo'), /需要 label/);
    assert.throws(() => host.widgets.register(provider({ widgets: [] }), 'memo'), /非空数组/);
    assert.throws(() => host.widgets.register(provider({ id: 'Bad Id' }), 'Bad Id'), /提供方 id 不合法/);
    assert.throws(() => host.widgets.registerPrimitive(null), /必须导出/);
    assert.equal(host.widgets.list().length, 0, '全部拒绝后注册表为空');
  });

  it('同 id 不得被另一提供方抢占；plugin 与 primitive 互不占用对方的 id', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    host.widgets.registerPrimitive(systemProvider());
    // 前缀校验的对象是提供方模块的 id，与注册时登记的 owner 无关：memo 模块不能冒用 claw 前缀
    assert.throws(
      () => host.widgets.register(provider({ widgets: [widget({ id: 'claw.usage' })] }), 'rogue'),
      /前缀必须是提供方 "memo"/,
    );
    host.widgets.register(provider(), 'memo');
    // 前缀合法但撞已注册 id：另一 owner 不得抢占
    assert.throws(
      () => host.widgets.register(provider({ label: { zh: '冒名', en: 'x' } }), 'other-owner'),
      /已被提供方 "memo" 注册/,
    );
    assert.equal(host.widgets.get('memo.reminders').def.title.zh, '提醒', '原实现保留');
    // 系统组件层想占用 plugin 已有 id 同样拒绝（前缀先拦；这里验证前缀放行后的撞 id 路径）
    assert.throws(() => host.widgets.registerPrimitive({ id: 'claw', label: { zh: 'x', en: 'x' }, widgets: [widget({ id: 'memo.reminders' })] }), /前缀/);
    assert.throws(
      () => host.widgets.register({ id: 'memo', label: { zh: 'x', en: 'x' }, widgets: [widget()] }, 'other-owner-2'),
      /已被提供方 "memo" 注册/,
    );
    // plugin 想占用 primitive 层的 id：provider id 恰为 claw 时前缀放行，靠层校验拦截
    assert.throws(
      () => host.widgets.register({ id: 'claw', label: { zh: 'x', en: 'x' }, widgets: [widget({ id: 'claw.usage' })] }, 'claw'),
      /已被提供方 "claw" 注册/,
    );
  });

  it('同一提供方重注册是幂等替换：多组件提供方重注册后每个组件的动作都仍在，且不重复登记', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    const calls = [];
    const twoActions = (tag) => ({
      id: 'memo',
      label: { zh: 'Memo', en: 'Memo' },
      widgets: [
        widget({ id: 'memo.a', title: { zh: `A${tag}`, en: `A${tag}` }, actions: { go: () => { calls.push(`a${tag}`); } } }),
        widget({ id: 'memo.b', title: { zh: `B${tag}`, en: `B${tag}` }, actions: { go: () => { calls.push(`b${tag}`); } } }),
      ],
    });
    host.widgets.register(twoActions(1), 'memo');
    host.widgets.register(twoActions(2), 'memo');
    assert.equal(host.widgets.list().length, 2, '不重复登记条目');
    assert.equal(host.widgets.get('memo.a').def.title.zh, 'A2');
    ctx.window.ClawFW.actions.invoke('memo.a.go', null, null);
    ctx.window.ClawFW.actions.invoke('memo.b.go', null, null);
    assert.deepEqual(calls, ['a2', 'b2'], '两个组件的动作都是新实现且各触发一次（历史缺陷：第一个组件的新动作被第二个组件的摘旧误摘）');
  });

  it('按提供方摘除：只摘该提供方的组件与组件动作，系统组件与同 owner 的插件动作保留', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    host.widgets.registerPrimitive(systemProvider());
    host.widgets.register(provider({ widgets: [widget({ actions: { toggle: () => {} } })] }), 'memo');
    // 同一 owner 的界面插件动作（走插件路径，owner 是裸 'memo'）
    ctx.window.ClawFW.actions.register('memo.open', () => {}, 'memo');

    assert.equal(host.widgets.unregisterOwner('memo'), 1);
    assert.equal(host.widgets.get('memo.reminders'), null);
    assert.deepEqual(ids(host.widgets.list()), ['claw.usage', 'claw.apps']);
    assert.equal(ctx.window.ClawFW.actions.has('memo.open'), true, '插件动作不受组件摘除影响');
    assert.equal(ctx.window.ClawFW.actions.has('memo.reminders.toggle'), false, '组件动作随之摘除');
    assert.equal(host.widgets.unregisterOwner('memo'), 0, '重复摘除幂等');
    // 系统组件不可按 owner 卸载
    assert.equal(host.widgets.unregisterOwner('claw'), 0);
    assert.equal(host.widgets.get('claw.usage') !== null, true);
    assert.equal(ctx.window.ClawFW.actions.has('claw.usage.open'), false);
  });

  it('组件动作：处理器第三参是桌面登记的 ctx 解析器按 widget id 给出的能力，data-args 跟在其后', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    const seen = [];
    host.widgets.register(provider({
      widgets: [widget({
        actions: {
          open: (el, event, c, ...args) => seen.push({ el, c, args, dataset: el?.dataset }),
        },
      })],
    }), 'memo');
    host.widgets.setActionContextResolver((widgetId) => ({ widgetId, navigate: () => {} }));
    const el = actionElement('memo.reminders.open', { agent: 'coder' }, '["x",1]');
    assert.equal(click(ctx, el), true, '已分发');
    assert.deepEqual(seen, [{
      el,
      c: { widgetId: 'memo.reminders', navigate: seen[0].c.navigate },
      args: ['x', 1],
      dataset: { agent: 'coder' },
    }]);
    // 未登记解析器时 ctx 为 null，处理器自己判空
    host.widgets.setActionContextResolver(null);
    click(ctx, actionElement('memo.reminders.open'));
    assert.equal(seen[1].c, null);
    // 未注册动作：分发器报错但不抛
    assert.equal(click(ctx, actionElement('memo.ghost.open')), true);
    assert.equal(seen.length, 2);
  });

  it('预载器：登记后 preload 转发返回值；预载失败只记录不抛；非函数拒绝', () => {
    const ctx = makeCtx();
    const host = ctx.window.ClawHost;
    assert.equal(host.widgets.preload(), undefined, '未登记时是空操作');
    assert.throws(() => host.widgets.setPreloader('x'), /函数或 null/);
    const order = [];
    host.widgets.setPreloader(() => { order.push('run'); return Promise.resolve('done'); });
    return host.widgets.preload().then((value) => {
      assert.deepEqual(order, ['run']);
      assert.equal(value, 'done');
      host.widgets.setPreloader(() => Promise.reject(new Error('boom')));
      return host.widgets.preload();
    }).then((value) => {
      assert.equal(value, undefined, '拒绝被吞掉，调用方无需兜底');
      host.widgets.setPreloader(() => { throw new Error('sync boom'); });
      assert.equal(host.widgets.preload(), undefined, '同步抛错同样吞掉');
    });
  });
});
