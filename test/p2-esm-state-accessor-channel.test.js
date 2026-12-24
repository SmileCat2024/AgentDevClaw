/**
 * 沙箱状态访问器通道的永久测试。
 *
 * 背景：classic 风格的用例把生产代码切片后当普通脚本跑，切片里按裸名读写状态键
 * （`currentMessages = …`）。这些键离开桥以后，裸写在沙箱上只是一个普通属性，不
 * 会进入 owner 模块，也不报错。`p2-esm-case` 因此在状态域 owner 进图后给沙箱装
 * 访问器（读写都转发模块），`test/p2-classic-hosts.js` 的 `applyStateDomainAccessors`
 * 是它的实现。
 *
 * 这里钉住三件事：
 *   1. 沙箱里裸写一个键 → owner 模块的可变绑定跟着变；
 *   2. 反过来，模块侧写入后裸读得到同一个值；
 *   3. 模块装载前写到沙箱上的值，装载后能从模块读到（早写被吸收）。
 *
 * 通道是测试侧产物：产品不再注册这些窗口访问器。所以第 1 条的断言对象是模块导出，
 * 不是「窗口上有没有值」。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { hasBridgeAccessor, isStateAccessorBound } from './p2-classic-hosts.js';

const OWNER = 'public/src/modules/session-view-storage.js';

test('沙箱裸写与裸读经由访问器落在 owner 模块的真实状态上', async () => {
  await withP2EsmCase({}, async (c) => {
    const owner = await c.load(OWNER);
    const messages = [{ role: 'user', content: 'written from the sandbox' }];

    // 裸写：沙箱脚本里的普通赋值语句。脚本里的数组字面量属于沙箱 realm，
    // 跨 realm 的 deepEqual 会因原型不同而失败，所以比较 JSON 形状。
    c.read(`currentMessages = ${JSON.stringify(messages)}`);
    assert.equal(JSON.stringify(owner.currentMessages), JSON.stringify(messages),
      '裸写进入模块可变绑定');

    // 裸读：沙箱脚本里读同一个名字。
    const readBack = c.read('JSON.stringify(currentMessages)');
    assert.equal(readBack, JSON.stringify(messages), '裸读取的是模块当前值');

    // 模块侧换掉状态后，裸读要跟着变（不是读一份快照）。
    const replaced = [{ role: 'assistant', content: 'written from the module' }];
    owner.setCurrentMessages(replaced);
    assert.equal(c.read('JSON.stringify(currentMessages)'), JSON.stringify(replaced),
      '裸读跟随模块的当前值');

    // 通道装的确实是访问器，且不是产品桥（KernelState 注册面）。
    assert.equal(isStateAccessorBound(c.window, 'currentMessages'), true);
  });
});

test('接入通道不会掩盖产品桥访问器：接入前已注册的键仍判为有桥', async () => {
  // 「窗口上没有产品桥访问器」这类断言必须能看见**通道覆盖之前**的事实。若有人把该键
  // 的 defineKey 注册加回去，通道一覆盖描述符，只看当前描述符就永远判不出产品桥。
  await withP2EsmCase({
    classic: (sandbox) => {
      sandbox.KernelState.defineKey('session-view-storage', 'currentMessages', []);
    },
  }, async (c) => {
    assert.equal(hasBridgeAccessor(c.window, 'currentMessages'), true, '注册面就在窗口上');
    // 装载 owner 的同时通道接管同名属性（覆盖掉产品访问器）。
    await c.load(OWNER);
    assert.equal(isStateAccessorBound(c.window, 'currentMessages'), true, '通道已接管');
    assert.equal(hasBridgeAccessor(c.window, 'currentMessages'), true,
      '接入前是产品访问器，接入后仍判为有桥');
  });
});

test('通道接管的普通数据属性不算产品桥', async () => {
  // 反向钉住：接入前只是普通数据属性（例如夹具写入或沙箱预置值）时，接入后仍判为没有桥。
  await withP2EsmCase({}, async (c) => {
    c.window.currentInputRequests = [];
    await c.load(OWNER);
    assert.equal(isStateAccessorBound(c.window, 'currentInputRequests'), true, '通道已接管');
    assert.equal(hasBridgeAccessor(c.window, 'currentInputRequests'), false,
      '接入前是数据属性，不是产品桥');
  });
});

test('模块装载前写到沙箱上的裸值，装载后能从模块读到', async () => {
  const early = [{ role: 'user', content: 'written before the module loaded' }];
  let sandboxBefore = null;
  await withP2EsmCase({
    classic: (sandbox) => {
      // classic 相：owner 尚未进图，这里写的是沙箱普通属性。
      sandbox.currentMessages = early;
      sandboxBefore = sandbox;
    },
  }, async (c) => {
    // 装载那一刻通道把早写吸收进模块。
    const owner = await c.load(OWNER);
    assert.deepEqual(owner.currentMessages, early, '装载前的裸写被吸收进模块');
    assert.strictEqual(owner.currentMessages, c.window.currentMessages,
      '沙箱面与模块是同一份状态');

    // 沙箱面此时已是访问器：裸读与裸写都指向模块。
    const descriptor = Object.getOwnPropertyDescriptor(c.window, 'currentMessages');
    assert.equal(typeof descriptor.get, 'function');
    assert.equal(typeof descriptor.set, 'function');

    const later = [{ role: 'assistant', content: 'written after the module loaded' }];
    c.window.currentMessages = later;
    assert.strictEqual(owner.currentMessages, later, '装载后的裸写继续进模块');
  });
  assert.ok(sandboxBefore, 'classic 相确实执行过');
});

test('沙箱自带默认值不算夹具写入：模块初值来自 owner 声明', async () => {
  // createFrontendSandbox 给 classic 切片预置了 currentMessages: []，与 owner 声明
  // 的初值同为空数组。装载时若把它当「夹具写入」吸收，模块拿到的是沙箱那个数组
  // 引用而不是自己的初值——两者空的时候看不出差别，所以这条用恒等判定。
  await withP2EsmCase({}, async (c) => {
    const preexisting = c.window.currentMessages;
    assert.deepEqual(preexisting, [], '沙箱预置的空列表');
    const owner = await c.load(OWNER);
    assert.notStrictEqual(owner.currentMessages, preexisting,
      '模块保留自己的初值，不接管沙箱预置的数组');
    assert.deepEqual(owner.currentMessages, []);
  });
});
