/* global window, document, currentRuntimeAgentId: writable, focusedAgentId: writable, allAgents: writable,
  applySessionViewPatch, updateNotificationStatus, resolveInputSurfaceMode, readInputSurfaceModeState,
  readCurrentSessionViewState, isChatSurfaceActive */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

// Isolated UI integration: real composer, notifications, submission and interrupt
// modules; controlled transport only. Never connects to an existing Claw instance.
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? undefined : 'msedge',
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(1500);
  const errors = [];
  const writes = [];
  let rejectInput = false;
  page.on('pageerror', (error) => errors.push(error.message));
  const html = (await fs.readFile('public/index.html', 'utf8'))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, '');
  await page.route('http://claw.test/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      writes.push({ path, body });
      // 停止走 /manual-stop（ADR-0065 / 786f14d1）：回执必须回真相匹配的
      // operationId + target.epoch/turnId，且带 cancelledInputIds，否则
      // manual-stop.js 会判为「结果未确认」。
      if (path.endsWith('/manual-stop')) {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
          ok: true,
          receipt: {
            operationId: body.operationId,
            target: { epoch: body.target.epoch, turnId: body.target.turnId },
            cancelledInputIds: [],
            admission: 'accepted',
          },
        }) });
      }
      // /user-turn 成功回执必须同时带 HTTP 成功、success: true 和已知的 delivery
      // （input-area-behavioral-contract.md §1/§5，b9d3fe51 起 send 侧校验）；
      // 只回 { success: true } 会被判为「未收到有效的发送回执」。
      const isUserTurn = path.endsWith('/user-turn');
      return route.fulfill({ contentType: 'application/json',
        status: isUserTurn && rejectInput ? 404 : 200,
        body: JSON.stringify(isUserTurn && rejectInput
          ? { error: 'Request not found or expired' }
          : { success: true, delivery: 'input' }) });
    }
    if (path.startsWith('/src/')) return route.fulfill({ contentType: 'text/javascript',
      body: await fs.readFile(`public${path}`, 'utf8') });
    if (path.startsWith('/api/')) return route.fulfill({ contentType: 'application/json', body: '[]' });
    return route.fulfill({ contentType: 'text/html', body: html });
  });
  async function mount() {
    for (const name of ['base', 'layout', 'components', 'app-chat-input']) {
      await page.addStyleTag({ content: await fs.readFile(`public/styles/${name}.css`, 'utf8') });
    }
    await page.addScriptTag({ content: await fs.readFile('node_modules/marked/lib/marked.umd.js', 'utf8') });
    await page.addScriptTag({ content: await fs.readFile('public/src/modules/kernel-state.js', 'utf8') });
    await page.addScriptTag({ content: await fs.readFile('public/src/modules/action-dispatcher.js', 'utf8') });
    // 输入面的 ESM 静态 import 图（经 sse-client / thread-store-domain 两个扇出点）
    // 会带出整条应用 bootstrap，求值期要取 16 个宿主工厂（app-main 与 kernel-entry
    // 段提供）。逐个人工造替身既脆又偏离生产，直接装载真实的 app-main —— 工厂全
    // 是真的。只补两件 app-main 之外的：startApplication（kernel-entry 的
    // application-startup-host 提供，本脚本不启动应用）与 thread-store（P2 段的
    // 线程引擎，createThreadStoreHost 的 owner）。
    // 顺序照生产：app-core 的 46 条跨域 defineKey 最先，其余域随后 claim。
    // app-main 必须晚于 app-core（它的宿主工厂要读 app-core 的 p2-bootstrap 工厂）。
    await page.evaluate(async () => {
      window.startApplication = () => Promise.resolve();
      await import('/src/app-core.js');
      await import('/src/modules/session-view-state.js');
      await import('/src/modules/markdown-utils.js');
      await import('/src/modules/call-interrupt-host.js');
      await import('/src/modules/session-view-commit-host.js');
      await import('/src/modules/thread-store.js');
      await import('/src/app-main.js');
      // 轮询周期入口（poll-cycle 桥键 owner）。app-main 的协调器 host 在 run()
      // 里调 window.runPollCycle()，请求立即轮询的路径会触达它。
      await import('/src/modules/poll-cycle-host.js');
    });
    await page.evaluate(() => {
      currentRuntimeAgentId = 'wakeup-runtime'; focusedAgentId = 'fixture';
      allAgents = [{ id: 'fixture', source: 'prebuilt', runtime_session_id: 'wakeup-runtime',
        active_workspace_session_id: 'session-1' }];
      window.t = (key) => key;
      window.isChatSurfaceActive = () => true;
      window.normalizeAgentIdentity = (id) => String(id || '').trim();
      window._getSessionInputCacheKey = () => 'fixture/session-1';
      window.setInterval = () => 0;
      for (const name of ['setCurrentHookInspector', 'setCurrentOverviewSnapshot', 'setCurrentTodoPlan',
        'renderAgentList', '_markAgentCallStartedForNotify', '_clearRecapForNewMessage',
        '_requestNotifyPermission', 'updateInputModelSwitcher', 'updateThinkingEffortSwitcher',
        'notifyChatViewportMutation', 'beginFollowLatestEntryWindow', 'requestFollowLatest',
        '_injectPendingVoiceResult', '_renderRecapHint', 'poll']) window[name] = () => {};
      window.runWithSuppressedChatViewportObservers = (fn) => fn();
      window._shouldPreserveVoiceInputForRender = () => false;
      window.isChoiceInputRequest = () => false;
      window.isChoiceInputConsumed = () => false;
      window.isChoiceInputRejected = () => false;
      // 只有仍上桥的语音状态键在这里预置初值；_voiceTranscribing / _recapPendingTrigger
      // 已是模块内部状态（不进 window），预置窗口属性不会到达 owner。
      window._voiceRecording = false; window._voiceStopping = false;
      window._voicePendingSend = false; window._rollbackDialogOpen = false;
      window._partialCompactInFlight = false; window._partialCompactRuntimeId = null;
      window._partialCompactContextKey = null; window._compactTimerInterval = null;
      window.ClawToast = { show: (toast) => { window.lastToast = toast; } };
      window.ClawFW.pushOptimisticUserEcho = (echo) => { window.lastEcho = echo; };
    });
    // 输入面全部已迁 ESM（P4 T2/L3）：用真实模块装载。updateNotificationStatus
    // 来自 runtime-status 的 runtime-status-api 桥键，模块自己的 defineKey/claim
    // 会把它放上 window；以 classic 执行源码只会 SyntaxError。
    await page.evaluate(async () => {
      // 输入队列投影：_renderQueueBubbles（input-queue 桥键）的 owner，
      // persistent-input 的 renderPersistentInput 会调它。
      await import('/src/modules/p2-w2-3a-queue-projection.js');
      await import('/src/modules/persistent-input.js');
      await import('/src/modules/input-helpers.js');
      await import('/src/modules/input-composer.js');
      await import('/src/modules/input-render.js');
      await import('/src/modules/runtime-status.js');
    });
    await page.evaluate(() => {
      window.ensureChatRuntimeIndicator = () => {};
      window.getInputSurfaceMode = (requests = readCurrentSessionViewState().inputRequests) =>
        resolveInputSurfaceMode(readInputSurfaceModeState(requests, isChatSurfaceActive()));
      // Identity changes intentionally clear old session data; hydrate the lease
      // only after establishing the selected session, as the real loader does.
      applySessionViewPatch({ identity: { agentId: 'fixture', sessionId: 'session-1' } });
      applySessionViewPatch({ connected: true, inputRequests: [{ requestId: 'waiting-lease' }] });
    });
  }
  // stopTarget 是服务端 notification 快照的一部分（viewer-worker.ts:2315/2327）：
  // ADR-0065 第 3 条要求停止请求固定「发起时所见的执行实例与整轮 ID」。
  const stopTarget = { viewerId: 'wakeup-runtime', sessionId: 'session-1', epoch: 3, turnId: 'turn-1' };
  const running = { callActive: true, runtime: { callActive: true, callStartedAt: 100 }, stopTarget };
  const waiting = { callActive: false, runtime: { callActive: false,
    lastOutcome: { status: 'continued', reason: 'suspended' } } };
  const notify = (payload) => page.evaluate((value) => updateNotificationStatus(value), payload);
  const button = page.locator('.persistent-action-btn');
  const stopVisible = () => button.locator('.icon-stop').isVisible();

  await page.goto('http://claw.test/');
  await mount();
  await notify(waiting);
  assert.equal(await stopVisible(), false, 'waiting keeps send');
  await notify(running);
  assert.equal(await stopVisible(), true, 'background wakeup displays interrupt');
  await button.click();
  // 行为对比：迁移前停止打 POST /api/agents/<id>/interrupt，不带载荷语义；
  // 786f14d1 起改走 /manual-stop，并携带发起时观察到的 target（ADR-0065 §3
  // 「目标固定」）。断言随之收紧：端点、target 三元组与幂等键都必须出现。
  assert.equal(writes.at(-1).path, '/api/agents/wakeup-runtime/manual-stop');
  assert.deepEqual(writes.at(-1).body.target, stopTarget);
  assert.ok(writes.at(-1).body.operationId, 'stop must carry a stable operation id');
  assert.equal(await button.getAttribute('aria-busy'), 'true');
  await notify(running);
  assert.equal(await button.evaluate((el) => el.classList.contains('is-interrupting')), true);
  await notify({ callActive: false, state: { type: 'call.finish', timestamp: 200,
    data: { status: 'cancelled', reason: 'interrupted' } }, runtime: { callActive: false } });
  assert.equal(await stopVisible(), false);

  // Reload from a fresh DOM while the backend is already running, with a lease
  // snapshot arriving independently of notification state.
  await page.reload();
  await mount();
  await notify(running);
  assert.equal(await stopVisible(), true, 'reload restores running control with a text lease');
  rejectInput = true;
  await page.locator('.user-input-textarea').fill('follow-up while running');
  await button.click();
  try {
    await page.waitForFunction(() => window.lastToast?.status === 'error', null, { timeout: 1500 });
  } catch (error) {
    throw new Error(JSON.stringify({ writes, errors, state: await page.evaluate(() => ({
      toast: window.lastToast, value: document.querySelector('.user-input-textarea').value,
      button: document.getElementById('persistent-action-btn').outerHTML,
    })) }), { cause: error });
  }
  assert.equal(writes.at(-1).path, '/api/agents/wakeup-runtime/user-turn');
  assert.equal(writes.at(-1).body.text, 'follow-up while running');
  assert.equal(await page.locator('.user-input-textarea').inputValue(), 'follow-up while running');
  assert.equal(await page.evaluate(() => window.lastEcho ?? null), null);
  await page.waitForFunction(() => !document.getElementById('persistent-action-btn').classList.contains('is-sending'));
  assert.equal(await stopVisible(), true, 'failed submission restores running control');

  rejectInput = false;
  await button.click();
  // 输入框在第一个 await 之前就被清空（persistent-input.js:778 clearComposerDraft），
  // 乐观回显要等 /user-turn 回执（:953 pushOptimisticUserEcho）。两者不同步，
  // 「输入框一空就断言回显」必然读到 null——分别等各自完成，断言强度不变。
  await page.waitForFunction(() => document.querySelector('.user-input-textarea').value === '');
  await page.waitForFunction(() => window.lastEcho?.text === 'follow-up while running');
  assert.equal(await page.evaluate(() => window.lastEcho.text), 'follow-up while running');
  assert.equal(writes.filter((write) => write.path.endsWith('/user-turn')).length, 2, 'one rejected attempt and one retry');
  assert.deepEqual(errors, []);
  console.log('PASS waiting → background wakeup → interrupt; reload during call; rejected input preserved with error; successful retry');
} finally {
  await browser.close();
}
