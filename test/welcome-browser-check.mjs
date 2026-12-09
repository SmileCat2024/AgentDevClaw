/* global window, document, getComputedStyle, allAgents: writable, focusedAgentId: writable, currentRuntimeAgentId: writable, currentMessages: writable, applySessionViewPatch, getEmptyStateHtml, _renderLastCallElapsed, resetRuntimeStatusForSwitch, updateFollowLatestButton, updateFollowLatestButtonPosition, applyComposerMode, ensurePersistentComposerCard */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const source = await fs.readFile('public/index.html', 'utf8');
  await page.route('http://claw.test/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith('/src/')) {
      await route.fulfill({ contentType: 'text/javascript', body: await fs.readFile(`public${pathname}`, 'utf8') });
      return;
    }
    await route.fulfill({ contentType: 'text/html', body: source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, '') });
  });
  await page.goto('http://claw.test/');
  for (const name of ['base', 'layout', 'components', 'app-chat-input']) {
    await page.addStyleTag({ content: await fs.readFile(`public/styles/${name}.css`, 'utf8') });
  }
  // Geometry assertions compare settled layout, not an in-flight button transition.
  await page.addStyleTag({ content: '.follow-latest-btn { transition: none; }' });
  await page.addScriptTag({ content: await fs.readFile('node_modules/marked/lib/marked.umd.js', 'utf8') });
  await page.addScriptTag({ content: await fs.readFile('public/src/modules/kernel-state.js', 'utf8') });
  await page.addScriptTag({ content: await fs.readFile('public/src/modules/action-dispatcher.js', 'utf8') });
  // poll-coordinator-host 在求值期调 window.createPollCoordinatorHost()（生产由
  // app-main 提供）。本脚本装载的多个模块经静态 import 边会带出它（session-view-state
  // → … → poll-coordinator-host），本脚本不验证轮询，给一个不排期的宿主面即可。
  // 必须早于第一条 import：ESM 会缓存求值失败，之后再补桩同样的 import 仍抛错。
  await page.evaluate(() => {
    let timer = 0;
    window.createPollCoordinatorHost = () => ({
      run: () => {},
      fastInterval: () => 1000,
      setTimeout: (callback, delay) => { timer += 1; window.setTimeout(callback, delay); return timer; },
      clearTimeout: (id) => window.clearTimeout(id),
    });
    // runtime-switch-host 同理（workspace-agents → identity/agent-loader-host 的
    // import 链带出）。本脚本不验证切换，状态位留空、切换为 no-op。
    window.createRuntimeSwitchHost = () => ({
      state: {}, switchAgent: () => Promise.resolve(), setTimeout: (callback) => window.setTimeout(callback, 0),
    });
  });
  // app-core / session-view-state / markdown-utils 均已迁 ESM（markdown-bootstrap
  // 于 7f4c2e63 并入 markdown-utils 后删除）。按真实模块 URL 走真实 import 图：
  // session-view-state 的 6 个桥键由它自己的 defineKey/claim 提供，夹具不再
  // 以 classic 脚本执行它们的源码（那会 SyntaxError）。
  await page.evaluate(() => Promise.all([
    import('/src/app-core.js'),
    import('/src/modules/session-view-state.js'),
  ]));
  // workspace-agents 已迁 ESM：按真实模块 URL 加载（classic 消费方经
  // window.ClawFW.workspaceAgents 命名空间调用，协议不变）。
  await page.addScriptTag({ type: 'module', url: 'http://claw.test/src/modules/workspace-agents.js' });
  await page.evaluate(() => Promise.all([
    import('/src/modules/markdown-utils.js'),
    import('/src/modules/call-interrupt-host.js'),
  ]));
  await page.evaluate(() => {
    window.setCurrentHookInspector = () => {};
    window.setCurrentOverviewSnapshot = () => {};
    window.setCurrentTodoPlan = () => {};
    allAgents = [{ id: 'fixture', source: 'prebuilt', name: 'Workspace', defaultAgentId: 'main', agents: [
      { id: 'main', displayName: '编程小助手' }, { id: 'reviewer', displayName: { zh: '审查助手', en: 'Reviewer' } },
    ], workspace_sessions: { activeSessionId: 'other', sessions: [{ id: 'selected', workspaceAgentId: 'main' }] } }];
    focusedAgentId = 'fixture'; currentRuntimeAgentId = 'runtime';
    if (!focusedAgentId || !currentRuntimeAgentId) throw new Error('Conversation identity missing');
    applySessionViewPatch({ identity: { agentId: 'fixture', sessionId: 'selected' } });
    document.getElementById('chat-container').innerHTML = getEmptyStateHtml();
    document.getElementById('user-input-container').innerHTML = '<div class="user-input-card persistent-input" style="pointer-events:auto;width:85%;max-width:800px;height:140px"><textarea class="user-input-textarea" aria-label="Message"></textarea></div>';
  });
  await page.evaluate(() => {
    window.t = (key) => key;
    window.isChatSurfaceActive = () => true;
    window.normalizeAgentIdentity = (value) => String(value || '').trim();
    window.setInterval = () => 0;
    // 会话草稿缓存键（生产由 app-main 的桥键提供，本夹具不跑编排域）。
    window._getSessionInputCacheKey = () => 'fixture/selected';
  });
  // persistent-input / input-composer / runtime-status 均已迁 ESM：用真实模块
  // 装载（addScriptTag 把 ESM 源码当 classic 执行会 SyntaxError，且不报错地
  // 让桥键全部缺席——本脚本的 _renderLastCallElapsed 就来自 persistent-input）。
  await page.evaluate(async () => {
    const [composer] = await Promise.all([
      import('/src/modules/input-composer.js'),
      import('/src/modules/persistent-input.js'),
      import('/src/modules/runtime-status.js'),
    ]);
    // 与 chat-viewport 同一条配方：buildComposerCard 已收成模块私有函数，
    // 公开入口是 ensurePersistentComposerCard；把它与 applyComposerMode 挂到
    // window 供本脚本的裸调用形态取用（仅本诊断脚本，不改变装载协议）。
    window.ensurePersistentComposerCard = composer.ensurePersistentComposerCard;
    window.applyComposerMode = composer.applyComposerMode;
    // _lastCallFinishTime 的唯一 owner 是 call-elapsed 状态模块（不上桥）：
    // 本脚本经它的 setter 注入胶囊读数（同一配方，不改变装载协议）。
    const elapsed = await import('/src/modules/p2-w2-3a-call-elapsed-state.js');
    window.__setLastCallFinishTime = elapsed.setLastCallFinishTime;
  });
  // chat-viewport 已迁 ESM（P4 T2）：按真实模块 URL 装载。本脚本的 measure() 仍按
  // 原 classic 顶层函数的裸调用形态取值，故把两个导出挂到 window（仅本诊断脚本，
  // 不改变产品装载协议）。
  await page.evaluate(async () => {
    const mod = await import('/src/modules/chat-viewport.js');
    window.updateFollowLatestButton = mod.updateFollowLatestButton;
    window.updateFollowLatestButtonPosition = mod.updateFollowLatestButtonPosition;
  });
  // Exercise real capsule rendering and button positioning, including a late tick.
  for (const theme of ['dark', 'light']) {
    await page.locator('body').evaluate((body, value) => { body.dataset.theme = value; }, theme);
    for (const [width, height] of [[1920, 1080], [1280, 720], [800, 450], [375, 667]]) {
      await page.setViewportSize({ width, height });
      await page.locator('.empty-welcome').evaluate(async (element) => { await Promise.all(element.getAnimations().map((animation) => animation.finished)); });
      const geometry = await page.evaluate(() => {
        const measure = () => {
          updateFollowLatestButtonPosition();
          return ['.empty-welcome-title', '.user-input-card', '.follow-latest-btn'].map((selector) => {
            const rect = document.querySelector(selector).getBoundingClientRect();
            return { top: rect.top, height: rect.height };
          });
        };
        window.__setLastCallFinishTime(Date.now() - 5000);
        _renderLastCallElapsed();
        const withCapsule = measure();
        window.__setLastCallFinishTime(0);
        _renderLastCallElapsed();
        const withoutCapsule = measure();
        return { withCapsule, withoutCapsule };
      });
      assert.deepEqual(geometry.withCapsule, geometry.withoutCapsule,
        `${theme} ${width}x${height}: timer visibility must not move welcome, composer or follow button`);
    }
  }
  const reset = await page.evaluate(async () => {
    // 胶囊起始时间两键随 P4 输入面迁移收成 persistent-input 的模块私有状态
    // （7c3720e5，注释见 p2-w2-3a-call-elapsed-state.js:18-20），不再上桥；
    // 测试缝是模块导出的 __testInputState。夹具必须经它读写，否则赋值只是往
    // window 上挂一个无人读取的孤儿属性，断言读回的仍是模块里的旧值。
    const { __testInputState } = await import('/src/modules/persistent-input.js');
    return __testInputState;
  }).then(() => page.evaluate(() => {
    window.__setLastCallFinishTime(Date.now() - 5000);
    _renderLastCallElapsed();
  })).then(() => page.evaluate(async () => {
    const { __testInputState: state } = await import('/src/modules/persistent-input.js');
    state.runCapsuleStartAt = Date.now() - 10000;
    state.runCapsuleStartConfirmed = true;
    currentRuntimeAgentId = 'empty-runtime';
    resetRuntimeStatusForSwitch();
    const immediate = { visible: !!document.querySelector('.call-elapsed-capsule'),
      finish: (await import('/src/modules/p2-w2-3a-call-elapsed-state.js')).lastCallFinishTime,
      start: state.runCapsuleStartAt, confirmed: state.runCapsuleStartConfirmed };
    _renderLastCallElapsed();
    return { ...immediate, afterTick: !!document.querySelector('.call-elapsed-capsule') };
  }));
  assert.deepEqual(reset, { visible: false, afterTick: false, finish: 0, start: 0, confirmed: false },
    'switch must synchronously clear timer state and DOM, before any network response or tick');
  await page.evaluate(() => {
    currentMessages = [{ role: 'system', content: 'System prompt only' }];
    updateFollowLatestButton();
  });
  assert.equal(await page.locator('.follow-latest-btn').evaluate((element) => element.classList.contains('hidden')), true,
    'system-only welcome has no history to follow');
  console.log('PASS timer-independent layout, synchronous switch reset and welcome follow visibility');
  for (const theme of ['dark', 'light']) {
    await page.locator('body').evaluate((body, value) => { body.dataset.theme = value; }, theme);
    for (const [width, height] of [[1920, 1080], [1536, 864], [1366, 768], [1280, 720], [1024, 576], [800, 450], [375, 667]]) {
      await page.setViewportSize({ width, height });
      await page.locator('.empty-welcome').evaluate(async (element) => { await Promise.all(element.getAnimations().map((animation) => animation.finished)); });
      const metrics = await page.evaluate(() => {
        const container = document.getElementById('chat-container');
        const welcome = document.querySelector('.empty-welcome');
        const input = document.querySelector('.user-input-card');
        container.scrollTop = 100;
        return { scroll: container.scrollTop, overflow: container.scrollHeight - container.clientHeight,
          fits: welcome.getBoundingClientRect().bottom <= input.getBoundingClientRect().top,
          titleFits: document.querySelector('.empty-welcome-title').getBoundingClientRect().top >= container.getBoundingClientRect().top,
          rootOverflow: document.documentElement.scrollHeight - window.innerHeight,
          outside: Array.from(document.querySelectorAll('body *')).filter((element) => element.getBoundingClientRect().bottom > window.innerHeight).map((element) => [element.className, Math.round(element.getBoundingClientRect().bottom)]),
          width: document.documentElement.scrollWidth - window.innerWidth, bodyHeight: document.body.getBoundingClientRect().height };
      });
      assert.equal(metrics.scroll, 0, `${theme} ${width}x${height} must not scroll`);
      assert.ok(metrics.overflow <= 1, `${theme} ${width}x${height} content overflow: ${JSON.stringify(metrics)}`);
      assert.equal(metrics.fits, true, 'welcome must remain above composer');
      assert.equal(metrics.titleFits, true, 'title must remain visible');
      // The right rail has its own short-window overflow; this check owns the conversation column.
      console.log(`PASS ${theme} ${width}x${height}: welcome fits, no scroll`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.screenshot({ path: '.agentdev/temp/welcome-light.png' });
  await page.locator('body').evaluate((body) => { body.dataset.theme = 'dark'; });
  await page.screenshot({ path: '.agentdev/temp/welcome-dark.png' });
  const choice = page.evaluate(() => window.ClawFW.workspaceAgents.selectForNewSession(allAgents[0], { type: 'create_session' }));
  await page.locator('#workspace-agent-picker-select').selectOption('reviewer');
  await page.locator('.workspace-agent-picker button[type="submit"]').click();
  assert.equal((await choice).workspaceAgentId, 'reviewer');
  await page.evaluate(() => {
    applySessionViewPatch({ sessionMeta: { sessionId: 'selected', workspaceAgentId: 'reviewer' } });
    document.getElementById('chat-container').innerHTML = getEmptyStateHtml();
  });
  assert.match(await page.locator('.empty-welcome-title').textContent(), /审查助手/);
  const cancelled = page.evaluate(() => window.ClawFW.workspaceAgents.selectForNewSession(allAgents[0], { type: 'create_session' }));
  await page.locator('#workspace-agent-picker-select').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await cancelled, null);
  await page.evaluate(() => { document.getElementById('chat-container').innerHTML = '<div style="min-height:2000px">Message history</div>'; });
  assert.equal(await page.locator('#user-input-container').evaluate((element) => getComputedStyle(element).position), 'absolute');
  assert.ok(await page.locator('#chat-container').evaluate((element) => { element.scrollTop = 100; return element.scrollTop > 0; }));
  await page.evaluate(() => {
    const host = document.getElementById('user-input-container');
    host.replaceChildren();
    ensurePersistentComposerCard(host);
    currentMessages = [{ role: 'user', content: 'Message history' }];
    if (!currentMessages.some((message) => message.role === 'user')) throw new Error('Chat history fixture missing');
    updateFollowLatestButton();
  });
  for (const theme of ['dark', 'light']) {
    await page.locator('body').evaluate((body, value) => { body.dataset.theme = value; }, theme);
    for (const [width, height] of [[1920, 1080], [1280, 720], [800, 450], [375, 667]]) {
      await page.setViewportSize({ width, height });
      for (const panelOpen of [false, true]) {
        for (const mode of ['persistent', 'requests']) {
          const metrics = await page.evaluate(async ({ mode, panelOpen }) => {
            // _agentCallActive 的唯一 owner 是 app-core 模块的导出（步骤 2 已撤桥）：
            // 从页面同一 URL 的真实模块取同一 Map 实例，生产侧 callActivity 持有的
            // 就是它，不往 window 重新挂键。
            const { _agentCallActive } = await import('/src/app-core.js');
            document.querySelector('.main-content').classList.toggle('panel-open', panelOpen);
            const host = document.getElementById('user-input-container');
            const card = host.querySelector('.user-input-card');
            applyComposerMode(card, mode, { requestId: 'fixture-lease', actions: [] });
            const measure = () => {
              updateFollowLatestButtonPosition();
              return [host, card, document.querySelector('.follow-latest-btn')].map((element) => {
                const rect = element.getBoundingClientRect();
                return { top: rect.top, height: rect.height };
              });
            };
            _agentCallActive.delete(currentRuntimeAgentId);
            window.__setLastCallFinishTime(0);
            _renderLastCallElapsed();
            const idle = measure();
            const chat = document.getElementById('chat-container');
            const history = chat.innerHTML;
            chat.innerHTML = getEmptyStateHtml();
            const welcome = measure();
            chat.innerHTML = '<div class="empty-state chat-loading">Loading</div>';
            const loading = measure();
            chat.innerHTML = history;
            const process = measure();
            window.__setLastCallFinishTime(Date.now() - 5000);
            _renderLastCallElapsed();
            const finished = measure();
            _agentCallActive.set(currentRuntimeAgentId, true);
            _renderLastCallElapsed();
            const running = measure();
            resetRuntimeStatusForSwitch();
            _agentCallActive.delete(currentRuntimeAgentId);
            return { idle, welcome, loading, process, finished, running, reset: measure() };
          }, { mode, panelOpen });
          for (const state of ['welcome', 'loading', 'process', 'finished', 'running', 'reset']) {
            assert.deepEqual(metrics[state], metrics.idle,
              `${theme} ${width}x${height} ${mode} panel=${panelOpen} ${state}: surface and timer changes must not move input host, card or follow button`);
          }
        }
      }
    }
  }
  assert.deepEqual(errors, []);
  console.log('PASS Agent selection, bound welcome, cancellation and normal message scrolling');
  console.log('PASS real composer persistent/requests: welcome/loading/process and idle/running/finished/reset keep host, card and follow button geometry in both themes and panel states');
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const theme of ['dark', 'light']) {
    await page.locator('body').evaluate((body, value) => { body.dataset.theme = value; }, theme);
    await page.evaluate(() => {
      document.querySelector('.main-content').classList.remove('panel-open');
      window.__setLastCallFinishTime(Date.now() - 5000);
      _renderLastCallElapsed();
      updateFollowLatestButtonPosition();
    });
    await page.screenshot({ path: `.agentdev/temp/timer-layout-${theme}.png` });
  }
} finally {
  await browser.close();
}
