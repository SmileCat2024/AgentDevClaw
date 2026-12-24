import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendSandbox } from './helpers/frontend-vm.js';

/**
 * 事件委托分发器契约（public/src/modules/action-dispatcher.js）：
 * 模板以 data-action 声明行为，处理函数经 window.ClawFW.actions 注册按名分发，
 * 处理器得以收进模块局部作用域（替代内联 onclick 的全局函数依赖）。
 */

function makeSandbox() {
  const boundTypes = [];
  const boundCaptures = [];
  const consoleErrors = [];
  const documentSpy = {
    addEventListener(type, _handler, capture) { boundTypes.push(type); boundCaptures.push(capture); },
    removeEventListener() {},
  };
  const ctx = createFrontendSandbox({
    document: documentSpy,
    console: { ...console, error: (...a) => consoleErrors.push(a) },
  });
  ctx.loadSource('public/src/modules/action-dispatcher.js');
  return { ctx, boundTypes, boundCaptures, consoleErrors };
}

/** 构造伪元素链：attrs → 属性表，parent → 父元素。 */
function makeEl(ctx, name, attrs = {}, parent = null) {
  const el = {
    _attrs: attrs,
    parentNode: parent,
    getAttribute(key) { return key in this._attrs ? this._attrs[key] : null; },
    hasAttribute(key) { return key in this._attrs; },
  };
  ctx[name] = el;
  return el;
}

function makeEvent(ctx, target, name) {
  let prevented = 0;
  const event = {
    target,
    preventDefault() { prevented += 1; },
  };
  ctx[name] = event;
  return { event, wasPrevented: () => prevented };
}

describe('action-dispatcher 加载与默认绑定', () => {
  it('挂载 window.ClawFW.actions 并默认绑定 click/change/input/dblclick/keydown/focusout', () => {
    const { ctx, boundTypes } = makeSandbox();
    assert.ok(ctx.window.ClawFW?.actions?.register);
    // focusout 是失焦提交的委托载体（blur 不冒泡），协议守卫确保只服务
    // 显式声明 data-event 的元素（app-ui 批补绑，修复批 7 的死声明）。
    assert.deepEqual(boundTypes.sort(), ['change', 'click', 'dblclick', 'focusout', 'input', 'keydown']);
  });
});

describe('action-dispatcher 分发协议', () => {
  it('命中 data-action：handler 收到 (el, event, ...data-args)', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__captured = null;
      window.ClawFW.actions.register('wg.send', (el, ev, a, b) => {
        globalThis.__captured = { elName: el._attrs.name, sum: a + b, isEvent: !!ev.preventDefault };
      });
    `);
    const el = makeEl(ctx, '__el', { 'data-action': 'wg.send', 'data-args': '[2, 3]', name: 'btn' });
    makeEvent(ctx, el,'__ev');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__ev)'), true);
    // 沙箱 realm 的对象与主 realm 字面量不做 deepEqual（原型不同），逐字段断言
    assert.equal(ctx.__captured.elName, 'btn');
    assert.equal(ctx.__captured.sum, 5);
    assert.equal(ctx.__captured.isEvent, true);
  });

  it('无 data-args 时 handler 无尾参（空数组展开）', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__args = 'not-called';
      window.ClawFW.actions.register('plain.tick', (el, ev, ...rest) => { globalThis.__args = rest; });
    `);
    const el = makeEl(ctx, '__el', { 'data-action': 'plain.tick' });
    makeEvent(ctx, el,'__ev');
    ctx.run('window.ClawFW.actions.dispatch(__ev)');
    assert.ok(Array.isArray(ctx.__args));
    assert.equal(ctx.__args.length, 0);
  });

  it('target 自身无声明时沿 parentNode 冒泡至祖先的 data-action', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hit = null;
      window.ClawFW.actions.register('row.open', (el) => { globalThis.__hit = el._attrs.name; });
    `);
    const row = makeEl(ctx, '__row', { 'data-action': 'row.open', name: 'row' });
    const inner = makeEl(ctx, '__inner', { name: 'inner' }, row);
    makeEvent(ctx, inner, '__ev');
    ctx.run('window.ClawFW.actions.dispatch(__ev)');
    assert.equal(ctx.__hit, 'row');
  });

  it('handler 返回 false 时 preventDefault 被调用；正常返回不调用（观察点对照）', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      window.ClawFW.actions.register('a.no', () => false);
      window.ClawFW.actions.register('a.ok', () => {});
    `);
    const noEl = makeEl(ctx, '__no', { 'data-action': 'a.no' });
    const okEl = makeEl(ctx, '__ok', { 'data-action': 'a.ok' });
    const no = makeEvent(ctx, noEl, '__evNo');
    const ok = makeEvent(ctx, okEl, '__evOk');
    ctx.run('window.ClawFW.actions.dispatch(__evNo)');
    ctx.run('window.ClawFW.actions.dispatch(__evOk)');
    assert.equal(no.wasPrevented(), 1, 'return false 必须 preventDefault');
    assert.equal(ok.wasPrevented(), 0, '正常返回不得 preventDefault');
  });

  it('data-args 坏 JSON：放弃分发，不误传参', () => {
    const { ctx, consoleErrors } = makeSandbox();
    ctx.run(`
      globalThis.__called = false;
      window.ClawFW.actions.register('bad.args', () => { globalThis.__called = true; });
    `);
    const el = makeEl(ctx, '__el', { 'data-action': 'bad.args', 'data-args': '[1, ' });
    makeEvent(ctx, el,'__ev');
    assert.doesNotThrow(() => ctx.run('window.ClawFW.actions.dispatch(__ev)'));
    assert.equal(ctx.__called, false);
    assert.ok(consoleErrors.length > 0, '坏参数应有可诊断的错误日志');
  });

  it('未注册的 action 名：不抛异常、不调用任何 handler', () => {
    const { ctx, consoleErrors } = makeSandbox();
    ctx.run(`
      globalThis.__called = false;
      window.ClawFW.actions.register('real.one', () => { globalThis.__called = true; });
    `);
    const el = makeEl(ctx, '__el', { 'data-action': 'ghost.none' });
    makeEvent(ctx, el,'__ev');
    assert.doesNotThrow(() => ctx.run('window.ClawFW.actions.dispatch(__ev)'));
    assert.equal(ctx.__called, false);
    assert.ok(consoleErrors.length > 0, '未注册名应有错误日志提示');
  });

  it('同名重复注册被拒绝：首次注册的 handler 仍生效', () => {
    const { ctx, consoleErrors } = makeSandbox();
    ctx.run(`
      globalThis.__who = null;
      window.ClawFW.actions.register('dup.key', () => { globalThis.__who = 'first'; });
      window.ClawFW.actions.register('dup.key', () => { globalThis.__who = 'second'; });
    `);
    const el = makeEl(ctx, '__el', { 'data-action': 'dup.key' });
    makeEvent(ctx, el,'__ev');
    ctx.run('window.ClawFW.actions.dispatch(__ev)');
    assert.equal(ctx.__who, 'first');
    assert.ok(consoleErrors.length > 0, '重复注册应有错误日志提示');
  });
});

describe('action-dispatcher 不冒泡事件（error）的派发守卫', () => {
  function errorEvent(ctx, target, name) {
    ctx[name] = { type: 'error', target, preventDefault() {} };
  }

  it('未声明 error 的元素：资源加载失败不触发祖先链上的任何动作', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hits = [];
      window.ClawFW.actions.register('chat.openImageZoom', () => { globalThis.__hits.push('zoom'); });
    `);
    // 缩略图外层是放大动作，内部图片没有声明 error（其他模板 / 外链图片的形态）
    const thumb = makeEl(ctx, '__thumb', { 'data-action': 'chat.openImageZoom' });
    const plainImg = makeEl(ctx, '__img', { src: 'x.png' }, thumb);
    errorEvent(ctx, plainImg, '__ev');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__ev)'), false);
    // 沙箱 realm 的数组与主 realm 字面量不做 deepEqual（原型不同），逐项断言
    assert.equal(ctx.__hits.length, 0, '加载失败不得被当成点击派给外层动作');
  });

  it('声明了 error 的元素：只派发给它自己的动作，到此终止', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hits = [];
      window.ClawFW.actions.register('chat.openImageZoom', () => { globalThis.__hits.push('zoom'); });
      window.ClawFW.actions.register('chat.imageFailed', (el) => { globalThis.__hits.push(el._attrs.name); });
    `);
    const thumb = makeEl(ctx, '__thumb', { 'data-action': 'chat.openImageZoom' });
    const img = makeEl(ctx, '__img', { 'data-action': 'chat.imageFailed', 'data-event': 'error', name: 'img' }, thumb);
    errorEvent(ctx, img, '__ev');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__ev)'), true);
    assert.equal(ctx.__hits.join(','), 'img', '只派发给 img 自己的动作，外层的放大动作不被触发');
  });

  it('声明了其他事件类型的元素：不响应 error', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hits = [];
      window.ClawFW.actions.register('wg.send', () => { globalThis.__hits.push('send'); });
    `);
    const el = makeEl(ctx, '__el', { 'data-action': 'wg.send', 'data-event': 'click keydown' });
    errorEvent(ctx, el, '__ev');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__ev)'), false);
    assert.equal(ctx.__hits.length, 0);
  });

  it('bindEventType 以 capture 绑定 error，重复绑定只挂一个监听', () => {
    const { ctx, boundTypes, boundCaptures } = makeSandbox();
    ctx.run(`
      window.ClawFW.actions.bindEventType('error', { capture: true });
      window.ClawFW.actions.bindEventType('error', { capture: true });
    `);
    assert.equal(boundTypes.filter((type) => type === 'error').length, 1);
    assert.equal(boundCaptures.at(-1), true, 'error 不冒泡，冒泡阶段的监听收不到它');
  });
});

describe('dblclick / keydown 只派发给 data-event 声明的元素', () => {
  function typedEvent(ctx, target, name, type, key) {
    let prevented = 0;
    const event = { target, type, key, preventDefault() { prevented += 1; } };
    ctx[name] = event;
    return { event, wasPrevented: () => prevented };
  }

  it('未声明 data-event 的 data-action 元素不响应 dblclick（双击 toggle 不多触发第三次）', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hits = 0;
      window.ClawFW.actions.register('sessions.toggleProjectDropdown', () => { globalThis.__hits += 1; });
    `);
    const el = makeEl(ctx, '__trigger', { 'data-action': 'sessions.toggleProjectDropdown' });
    typedEvent(ctx, el, '__ev', 'dblclick');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__ev)'), false);
    assert.equal(ctx.__hits, 0, '未声明 data-event 的元素只代表 click 语义');
  });

  it('未声明 data-event 的 data-action 元素不响应 keydown（聚焦按钮按 Tab 不误触发）', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hits = 0;
      window.ClawFW.actions.register('sessions.toggleProjectDropdown', () => { globalThis.__hits += 1; });
    `);
    const el = makeEl(ctx, '__trigger', { 'data-action': 'sessions.toggleProjectDropdown' });
    typedEvent(ctx, el, '__ev', 'keydown', 'Tab');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__ev)'), false);
    assert.equal(ctx.__hits, 0);
  });

  it('声明 data-event="dblclick" 的元素照常收到 dblclick，且不受 click 派发', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hits = [];
      window.ClawFW.actions.register('sessions.titleDblClick', () => { globalThis.__hits.push('dblclick'); });
    `);
    const el = makeEl(ctx, '__title', { 'data-action': 'sessions.titleDblClick', 'data-event': 'dblclick' });
    typedEvent(ctx, el, '__evDbl', 'dblclick');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__evDbl)'), true);
    typedEvent(ctx, el, '__evClick', 'click');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__evClick)'), false);
    assert.equal(ctx.__hits.join(','), 'dblclick');
  });

  it('声明 data-event 含 keydown 的元素照旧响应 keydown，data-key-activate 的 Enter 仍阻止默认', () => {
    const { ctx } = makeSandbox();
    ctx.run(`
      globalThis.__hits = [];
      window.ClawFW.actions.register('phSessions.openTopic', () => { globalThis.__hits.push('key'); });
    `);
    const el = makeEl(ctx, '__item', { 'data-action': 'phSessions.openTopic', 'data-event': 'click keydown', 'data-key-activate': '' });
    const { wasPrevented } = typedEvent(ctx, el, '__ev', 'keydown', 'Enter');
    assert.equal(ctx.run('window.ClawFW.actions.dispatch(__ev)'), true);
    assert.equal(ctx.__hits.length, 1);
    assert.equal(wasPrevented(), 1, '激活键分发时 preventDefault（与原生 button 一致）');
  });
});
