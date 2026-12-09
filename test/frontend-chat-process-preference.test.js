/**
 * 过程显隐偏好按可编辑对话归属（ADR-0064 §2）。
 *
 * 钉住的行为：
 *   1. 新对话默认隐藏过程（保留欢迎态）；
 *   2. 用户的选择只落在自己那个对话上——同线程跨代同一个键（接续换代保留选择），
 *      独立 Session 各自成键、互不影响；
 *   3. 没有可编辑对话的视图（只读浏览、工作空间首页）沿用原单一全局偏好，
 *      既不读也不写任何对话的记录；
 *   4. 记录有界，超界按写入时间淘汰最旧（被淘汰的对话回到默认隐藏）。
 *
 * 读写口就是生产里唯一的那一个：`createP2BootstrapChatSurfaceHost().showChatProcess`
 * （chatSurface 宿主）与 app-core 桥键共用同一投影。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules } from './p2-classic-hosts.js';

const AGENT = 'programming-helper';
const VISIT = 'public/src/modules/conversation-visit.js';
const PREFERENCE = 'public/src/modules/chat-process-preference.js';

async function withPreferenceCase(fn, { storedPreference = null } = {}) {
  return withP2EsmCase({
    classic: (sandbox) => {
      // 全局偏好是页面装载时读入的内存值（app-core 求值期），所以写在 ESM 之前。
      if (storedPreference !== null) {
        sandbox.localStorage.setItem('agentdev-chat-show-process', storedPreference);
      }
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
    },
  }, async (c) => {
    const visit = await c.load(VISIT);
    const preference = await c.load(PREFERENCE);
    const surface = c.window.createP2BootstrapChatSurfaceHost();
    return fn({ c, visit, preference, surface });
  });
}

const openThread = (visit, threadId, sessionId) => visit.selectEditableConversation(
  { agentId: AGENT, threadId, sessionId },
);

test('a new conversation starts hidden and keeps its own choice across visits', async () => withPreferenceCase(async ({ visit, surface, preference }) => {
  openThread(visit, 'wt-a', 's-a1');
  assert.equal(surface.showChatProcess, false, '新对话默认隐藏过程');
  surface.showChatProcess = true;
  assert.equal(preference.activeProcessPreferenceKey(), 'thread:wt-a');
  assert.equal(surface.showChatProcess, true);

  openThread(visit, 'wt-b', 's-b1');
  assert.equal(surface.showChatProcess, false, '另一个对话不受影响');

  openThread(visit, 'wt-a', 's-a1');
  assert.equal(surface.showChatProcess, true, '回到 A 仍是显示过程');
}));

test('thread succession keeps the choice while an independent Session stays isolated', () => withPreferenceCase(async ({ visit, surface }) => {
  openThread(visit, 'wt-a', 's-a1');
  surface.showChatProcess = true;
  // 同一线程换代：线程键不变，选择保留。
  openThread(visit, 'wt-a', 's-a2');
  assert.equal(surface.showChatProcess, true);
  // 独立 Session（无线程）以 Session 身份成键，与前两者互不影响。
  openThread(visit, undefined, 's-solo');
  assert.equal(surface.showChatProcess, false);
  surface.showChatProcess = false;
  openThread(visit, 'wt-a', 's-a2');
  assert.equal(surface.showChatProcess, true);
}));

test('a view without an editable conversation keeps the old global preference', async () => withPreferenceCase(async ({ c, visit, surface }) => {
  visit.closeConversationVisit();
  assert.equal(surface.showChatProcess, true, '只读浏览 / 首页读装载时的全局偏好（localStorage 值为 true）');
  surface.showChatProcess = false;
  assert.equal(surface.showChatProcess, false, '写入就是原全局赋值的语义');
  assert.equal(c.window.localStorage.getItem('agentdev-chat-show-process'), 'true',
    'setter 不带持久化副作用（与迁移前一致），持久化仍由显式切换路径负责');
  // 对话的初始值是该对话的记录（缺席即隐藏），不是这份全局偏好。
  openThread(visit, 'wt-a', 's-a1');
  assert.equal(surface.showChatProcess, false);
}, { storedPreference: 'true' }));

test('the record is bounded and evicts the oldest conversation first', async () => withPreferenceCase(async ({ visit, surface, preference }) => {
  for (let i = 0; i < 9; i += 1) {
    openThread(visit, `wt-${i}`, `s-${i}`);
    surface.showChatProcess = true;
  }
  openThread(visit, 'wt-0', 's-0');
  assert.equal(preference.activeProcessPreferenceKey(), 'thread:wt-0');
  assert.equal(surface.showChatProcess, false, '最早写入的记录被淘汰，回到默认隐藏');
  openThread(visit, 'wt-8', 's-8');
  assert.equal(surface.showChatProcess, true, '最近的记录仍在');
}));
