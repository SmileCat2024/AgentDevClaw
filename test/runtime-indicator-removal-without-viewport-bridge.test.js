/**
 * 回归：runtime-status 的 200ms 时钟在模块相即启动，每次 tick 调 ensureChatRuntimeIndicator。
 * 指示块从「显示」转为「隐藏」时要移除 DOM 节点；移除动作原先无条件经
 * window.runWithSuppressedChatViewportObservers（chat-viewport 桥），而同一回调里另外两个
 * 桥函数都有存在性守卫。装载面不含 chat-viewport 时（只装本模块的测试夹具、裁剪过的
 * 页面）该路径抛 TypeError，且只在指示器经历了「显示→隐藏」后才触发——全量并发下
 * frontend-ph-topic-detail 曾因此偶发失败。
 *
 * 契约：桥函数缺席时，指示块仍必须被移除，且不抛错。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { prepareClassicSandbox } from './p2-classic-hosts.js';

const RUNTIME_STATUS = 'public/src/modules/runtime-status.js';

test('指示块隐藏时，chat-viewport 桥缺席也不抛错且节点被移除', async () => {
  await withP2EsmCase({
    classic: (sandbox) => {
      // 关掉周期时钟：本用例直接驱动被测函数，不让 200ms tick 参与。
      sandbox.setInterval = () => 0;
      prepareClassicSandbox(sandbox);
    },
    globals: { console },
  }, async (c) => {
    await c.load(RUNTIME_STATUS);
    // 先行脚本序不含 chat-viewport：桥函数缺席，正是缺陷触发条件。
    assert.equal(c.read("typeof window.runWithSuppressedChatViewportObservers"), 'undefined',
      '前置：本用例的装载面确实不含 chat-viewport 桥');
    assert.equal(c.read("typeof window.ensureChatRuntimeIndicator"), 'function',
      '前置：被测函数经 runtime-status-api 桥键可达');
    // 沙箱的 getElementById 每次返回新对象，被测函数会自己再取一次 chat-container；
    // 这里把该 id 固定到同一个对象，并把「已存在的指示块」摆进去。
    // 缺省状态 currentRuntimeConnected=true、lastRenderedNotificationRuntime=null
    // → shouldShow=false → 走移除分支。
    c.read(`
      window.__removed = 0;
      window.__existingIndicator = { remove() { window.__removed += 1; } };
      const chat = { querySelector: (sel) => (sel === '#runtime-indicator-row' ? window.__existingIndicator : null) };
      const originalGetById = document.getElementById.bind(document);
      document.getElementById = (id) => (id === 'chat-container' ? chat : originalGetById(id));
    `);
    // 旧代码在此抛 TypeError: window.runWithSuppressedChatViewportObservers is not a function
    c.read('window.ensureChatRuntimeIndicator()');
    assert.equal(c.read('window.__removed'), 1, '桥函数缺席时节点仍被移除');
  });
});
