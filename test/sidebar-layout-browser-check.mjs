/* global window, document, MutationObserver, getComputedStyle, CSSTransition, Element, requestAnimationFrame */
// Run explicitly: this exercises real pointer gestures and HTTP persistence in Chromium.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { startSidebarFixture } from './sidebar-layout-browser-fixture.mjs';

const fixture = await startSidebarFixture();
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const app = id => page.locator(`[data-layout-handle="app:${id}"]`);
const folder = id => page.locator(`#${id} > .agent-group-header`);
const waitSaved = () => page.waitForFunction(() => !JSON.parse(window.ClawSidebarLayout.signature()).saving);
async function drag(source, destination, fraction = .5, xInset = 60) {
  const from = await source.boundingBox();
  const to = await destination.boundingBox();
  await page.mouse.move(from.x + 50, from.y + from.height / 2);
  await page.mouse.down();
  await page.waitForFunction(() => document.getElementById('agent-list').classList.contains('layout-arranging'));
  await page.mouse.move(to.x + xInset, to.y + to.height * fraction, { steps: 5 });
  await page.mouse.up();
  await waitSaved();
}
try {
  await page.goto(fixture.url);
  await page.waitForSelector('body[data-ready="true"]');
  const settingsPath = path.join(fixture.dataDir, 'workspace-settings.json');
  await assert.rejects(fs.access(settingsPath), { code: 'ENOENT' });
  assert.deepEqual(await page.evaluate(() => JSON.parse(window.ClawSidebarLayout.signature())), { layout: null, loaded: true, saving: false });
  assert.deepEqual(await page.locator('#prebuilt-agent-list [data-layout-handle]').evaluateAll(els => els.map(el => el.dataset.agentId)), ['qqbot', 'memo']);
  assert.deepEqual(await page.locator('#tool-agent-list [data-layout-handle]').evaluateAll(els => els.map(el => el.dataset.agentId)), ['programming-helper', 'coder']);
  await page.reload();
  await page.waitForSelector('body[data-ready="true"]');
  await assert.rejects(fs.access(settingsPath), { code: 'ENOENT' });
  assert.equal(await page.locator('#sidebar-layout-status').count(), 0);
  console.log('PASS upgrade without settings file renders defaults across reload without writing');
  const legacySettings = { version: 1, workspaceVisibility: { coder: 'always' }, resourcePolicy: { coder: { maxLiveThreads: 3 } } };
  await fs.writeFile(settingsPath, JSON.stringify(legacySettings));
  await page.reload();
  await page.waitForSelector('body[data-ready="true"]');
  assert.equal(await page.evaluate(() => JSON.parse(window.ClawSidebarLayout.signature()).layout), null);
  assert.deepEqual(JSON.parse(await fs.readFile(settingsPath, 'utf8')), legacySettings);
  assert.equal(await folder('prebuilt-group').getAttribute('aria-expanded'), 'true');
  assert.equal(await folder('tool-group').getAttribute('aria-expanded'), 'true');
  console.log('PASS upgrade with existing settings but no layout uses expanded defaults without rewriting settings');
  assert.equal(await page.locator('#work-group-group').count(), 0);
  // Drag feedback must follow stable layout slots, not whichever descendant is hit.
  const start = await app('coder').boundingBox();
  const rootBefore = await page.locator('#agent-list').boundingBox();
  await page.mouse.move(start.x + 60, start.y + start.height / 2);
  await page.mouse.down();
  await page.waitForSelector('.layout-arranging');
  const rootDuring = await page.locator('#agent-list').boundingBox();
  assert.equal(await page.locator('#sidebar-layout-status').count(), 0, 'starting a drag shows no bottom instructions');
  const feedback = () => page.locator('.layout-drop-before, .layout-drop-after, .layout-drop-inside').evaluateAll(els => els.map(el => ({
    id: el.dataset.layoutHandle || el.dataset.layoutId || el.id,
    inside: el.classList.contains('layout-drop-inside'),
  })));
  const memoBox = await app('memo').boundingBox();
  const qqBox = await app('qqbot').boundingBox();
  await page.mouse.move(memoBox.x + 60, memoBox.y - 1);
  const gapFeedback = await feedback();
  await page.mouse.move(memoBox.x + 60, memoBox.y + 1);
  const rowFeedback = await feedback();
  await page.mouse.move(start.x + 60, start.y + start.height / 2);
  const selfFeedback = await feedback();
  const header = await folder('prebuilt-group').boundingBox();
  await page.mouse.move(header.x + 60, header.y + header.height - 1);
  const headerEdgeFeedback = await feedback();
  assert.deepEqual(headerEdgeFeedback, [{ id: 'folder:prebuilt-group', inside: true }], 'folder destination highlights the whole container');
  assert.equal(await folder('prebuilt-group').evaluate(el => el.classList.contains('layout-drop-inside')), false, 'header is not outlined separately');
  const highlightedFolder = await page.locator('#prebuilt-group.layout-drop-inside').boundingBox();
  assert.ok(highlightedFolder.y + highlightedFolder.height >= memoBox.y + memoBox.height, 'folder outline encloses its last application');
  for (let y = header.y + 1; y < header.y + header.height; y++) {
    await page.mouse.move(header.x + 60, y);
    assert.equal((await feedback())[0]?.inside, true, 'entire folder header offers one consistent action');
    assert.equal(await page.locator('#sidebar-layout-status').count(), 0, 'folder destination shows no bottom instructions');
  }
  await page.screenshot({ path: '.tmp/sidebar-drag-folder-dark.png' });
  await page.locator('#theme').dispatchEvent('click');
  await page.screenshot({ path: '.tmp/sidebar-drag-folder-light.png' });
  await page.locator('#theme').dispatchEvent('click');
  assert.ok(qqBox.y + qqBox.height <= memoBox.y, 'fixture apps establish an actual gap to sweep');
  for (let y = qqBox.y + qqBox.height - 2; y <= memoBox.y + 2; y++) {
    await page.mouse.move(qqBox.x + 60, y);
    const marks = await feedback();
    assert.equal(marks.length, 1);
    assert.equal(marks[0].inside, false, 'application gap remains an insertion line');
    assert.equal(marks[0].id, 'app:memo', 'one logical slot keeps one visual anchor');
    assert.equal(await page.locator('#sidebar-layout-status').count(), 0, 'insertion destination shows no bottom instructions');
  }
  await page.screenshot({ path: '.tmp/sidebar-drag-insertion-dark.png' });
  await page.locator('#theme').dispatchEvent('click');
  await page.screenshot({ path: '.tmp/sidebar-drag-insertion-light.png' });
  await page.locator('#theme').dispatchEvent('click');
  await page.mouse.move(qqBox.x + 60, qqBox.y + qqBox.height / 2);
  await page.evaluate(() => {
    window.feedbackMutations = 0;
    window.feedbackObserver = new MutationObserver(records => { window.feedbackMutations += records.length; });
    window.feedbackObserver.observe(document.getElementById('agent-list'), { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await page.mouse.move(qqBox.x + 61, qqBox.y + qqBox.height / 2);
  const sameSlotMutations = await page.evaluate(() => { window.feedbackObserver.disconnect(); return window.feedbackMutations; });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(rootDuring.height, rootBefore.height, 'arranging instructions must not resize the hit-test area');
  assert.deepEqual(gapFeedback, rowFeedback, 'crossing an item gap must not switch insertion line to folder title');
  assert.deepEqual(selfFeedback, [], 'hovering the dragged item must not offer to append it to its own folder');
  assert.equal(headerEdgeFeedback[0]?.inside, true, 'folder header lower edge stays a folder destination, not a line at the whole folder bottom');
  assert.equal(sameSlotMutations, 0, 'remaining in one slot must not remove and re-add feedback classes');
  console.log('PASS stable drag geometry, gaps, source exclusion and unchanged-slot feedback');

  await app('coder').focus();
  await page.keyboard.press('Space');
  for (let index = 0; index < 10 && await page.locator('.layout-drop-inside').count() === 0; index++) {
    await page.keyboard.press('ArrowDown');
  }
  assert.equal(await page.locator('#prebuilt-group.layout-drop-inside').count(), 1, 'keyboard uses the same whole-folder outline');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.layout-drop-inside').count(), 0, 'cancel removes the whole-folder outline');
  console.log('PASS pointer and keyboard folder destinations outline title and content together');

  // Reproduce a destination containing the current session, not just unselected apps.
  await page.evaluate(() => window.fixtureSelectRuntime('session-demo'));
  const selectedSession = page.locator('.agent-runtime-item.active');
  assert.equal(await selectedSession.count(), 1);
  // Read immediately: an in-place selection change must not fade in (same look as a rebuild).
  const selection = await selectedSession.evaluate((el) => {
    const background = getComputedStyle(el).backgroundColor; // flush style so a transition would exist
    return { background, transitions: el.getAnimations().filter(animation => animation instanceof CSSTransition).length };
  });
  assert.equal(selection.transitions, 0, 'selection highlight appears at once, like a rebuild');
  const selectedBackground = selection.background;
  const sourceBox = await app('memo').boundingBox();
  const targetBox = await folder('tool-group').boundingBox();
  await page.mouse.move(sourceBox.x + 60, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.waitForSelector('.layout-arranging');
  await page.mouse.move(targetBox.x + 60, targetBox.y + targetBox.height / 2);
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.body.dataset.theme = value; }, theme);
    const appearance = await page.locator('#tool-group').evaluate(el => {
      const style = getComputedStyle(el);
      const frame = getComputedStyle(el, '::after');
      const selected = el.querySelector('.agent-runtime-item.active');
      return { background: style.backgroundColor, frameContent: frame.content, frameZ: frame.zIndex,
        framePointerEvents: frame.pointerEvents, frameInset: frame.inset,
        selectedBackground: getComputedStyle(selected).backgroundColor };
    });
    assert.equal(appearance.background, 'rgba(0, 0, 0, 0)', 'folder destination must not tint the selected card surroundings');
    assert.equal(appearance.frameContent, '""', 'folder frame is drawn separately above the cards');
    assert.ok(Number(appearance.frameZ) > 0);
    assert.equal(appearance.framePointerEvents, 'none');
    assert.equal(appearance.frameInset, '0px');
    assert.equal(await selectedSession.count(), 1, 'current session identity remains selected');
    assert.notEqual(appearance.selectedBackground, 'rgba(0, 0, 0, 0)', 'current session keeps its own selection background');
    await page.screenshot({ path: `.tmp/sidebar-drag-selected-${theme}.png` });
  }
  await page.evaluate(() => { document.body.dataset.theme = 'dark'; });
  assert.equal(await selectedSession.evaluate(el => getComputedStyle(el).backgroundColor), selectedBackground);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(await selectedSession.count(), 1);
  console.log('PASS whole-folder frame and current-session selection coexist in both themes');

  await app('memo').click();
  assert.equal(await page.locator('#navigation').textContent(), 'memo');
  await folder('prebuilt-group').click();
  await waitSaved();
  const firstSavedSettings = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
  assert.deepEqual(firstSavedSettings.workspaceVisibility, legacySettings.workspaceVisibility);
  assert.deepEqual(firstSavedSettings.resourcePolicy, legacySettings.resourcePolicy);
  const firstSavedLayout = firstSavedSettings.sidebarLayout;
  assert.equal(firstSavedLayout.folders.find(item => item.id === 'prebuilt-group').collapsed, true);
  await page.reload();
  await page.waitForSelector('body[data-ready="true"]');
  assert.equal(await folder('prebuilt-group').getAttribute('aria-expanded'), 'false');
  await folder('prebuilt-group').click();
  await waitSaved();
  console.log('PASS short click/navigation and collapse survives page reload');

  // ── 列表重渲不替换未变化的行（悬停高亮灭掉又亮、首次点击不切换的共同根因）──
  const rowState = () => page.evaluate(() => ({
    navigation: document.getElementById('navigation').textContent,
    memoIsKept: document.querySelector('[data-layout-handle="app:memo"]') === window.__keptRow,
    memoHover: window.__keptRow.matches(':hover'),
    sessionIsKept: document.querySelector('.agent-runtime-item[data-agent-id="session-demo"]') === window.__sessionRow,
    sessionCalling: window.__sessionRow.classList.contains('calling'),
    sessionTitle: window.__sessionRow.querySelector('.agent-name').textContent,
    removedSidebarRows: window.__removedSidebarRows,
  }));
  const watchRows = async (agentId) => {
    const box = await app(agentId).boundingBox();
    await page.mouse.move(box.x + 60, box.y + box.height / 2, { steps: 3 });
    await page.waitForTimeout(300); // let the 0.2s hover transition settle
    await page.evaluate(() => {
      window.__keptRow = document.querySelector('[data-layout-handle="app:memo"]');
      window.__sessionRow = document.querySelector('.agent-runtime-item[data-agent-id="session-demo"]');
      // 首次整表渲染得到的会话行标记，作为"新行内容完整"的对照（忽略指针移动写入的内联 style）。
      window.__normalizeRow = el => {
        const clone = el.cloneNode(true);
        clone.removeAttribute('style');
        clone.querySelectorAll('[style]').forEach(node => node.removeAttribute('style'));
        return clone.outerHTML;
      };
      window.__sessionRowHtml = window.__normalizeRow(window.__sessionRow);
      window.__removedSidebarRows = 0;
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.removedNodes) {
            if (node instanceof Element && (node.matches('.agent-item') || node.querySelector('.agent-item'))) {
              window.__removedSidebarRows += 1;
            }
          }
        }
      }).observe(document.getElementById('agent-list'), { childList: true, subtree: true });
    });
  };
  const sampleMemoBackground = () => page.evaluate(() => {
    window.__backgroundSamples = [];
    const tick = () => {
      window.__backgroundSamples.push(getComputedStyle(window.__keptRow).backgroundColor);
      if (window.__backgroundSamples.length < 12) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const backgroundSamples = () => page.waitForFunction(() => window.__backgroundSamples?.length >= 12, null, { timeout: 5000 })
    .then(() => page.evaluate(() => window.__backgroundSamples));
  const editAgents = (edit) => page.evaluate((value) => window.fixtureEditAgents(value), edit);

  // A list update landing while the button is held is deferred by the press gesture;
  // the release must not rebuild the pressed row before click is dispatched.
  {
    const box = await app('qqbot').boundingBox();
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.down();
    await page.evaluate(() => window.__fixtureSetCalling('session-demo', true));
    await page.mouse.up();
    await page.waitForFunction(() => document.getElementById('navigation').textContent === 'qqbot', null, { timeout: 1500 });
    await page.evaluate(() => window.__fixtureSetCalling('session-demo', false));
    console.log('PASS one click navigates even when a list update lands while the button is held');
  }

  // The mouse rests on a row and another row changes: the hovered row keeps its node
  // and its highlight through the update, and the changed row is updated in place.
  await watchRows('memo');
  const settled = await page.evaluate(() => getComputedStyle(window.__keptRow).backgroundColor);
  await sampleMemoBackground();
  await page.waitForTimeout(60);
  await page.evaluate(() => window.__fixtureSetCalling('session-demo', true));
  const hovered = await backgroundSamples();
  assert.deepEqual([...new Set(hovered)], [settled], 'hover highlight stays steady across a rebuild caused by another row');
  let state = await rowState();
  assert.equal(state.memoIsKept && state.memoHover, true, 'hovered row keeps its node');
  assert.equal(state.sessionIsKept && state.sessionCalling, true, 'changed session row is updated in place');
  assert.equal(state.removedSidebarRows, 0, 'no sidebar row is replaced');
  await editAgents({ renameSession: '改名后的会话' });
  state = await rowState();
  assert.equal(state.sessionIsKept && state.sessionTitle === '改名后的会话', true, 'text change lands on the same node');
  await editAgents({ addSession: 'session-beta' });
  state = await rowState();
  assert.deepEqual(await page.locator('.agent-runtime-item').evaluateAll((els) => els.map((el) => el.dataset.agentId)), ['session-beta', 'session-demo']);
  assert.equal(state.sessionIsKept && state.removedSidebarRows === 0, true, 'a new row is inserted without touching existing rows');
  await editAgents({ removeSessions: ['session-beta', 'session-demo'] });
  assert.equal(await page.locator('.agent-runtime-item').count(), 0, 'a removed session drops its row');
  assert.equal(await page.locator('#prebuilt-agent-list .agent-entry > .agent-runtime-list').count(), 0);
  state = await rowState();
  assert.equal(state.memoIsKept && state.memoHover, true, 'hovered row is untouched by row removal elsewhere');
  // Back to the state of the first render (not calling), then compare the re-added row with it.
  await page.evaluate(() => window.__fixtureSetCalling('session-demo', false));
  await page.evaluate((list) => window.fixtureSetAgents(list), fixture.initialAgents);
  state = await rowState();
  assert.equal(state.sessionIsKept, false, 'a re-added session is a new row');
  assert.equal(state.memoIsKept, true, 'hovered row survives add and remove cycles');
  const readdedRow = await page.locator('.agent-runtime-item[data-agent-id="session-demo"]').evaluate((el) => ({
    html: window.__normalizeRow(el), reference: window.__sessionRowHtml,
  }));
  if (readdedRow.html !== readdedRow.reference) {
    let at = 0;
    while (readdedRow.html[at] === readdedRow.reference[at]) at += 1;
    assert.fail(`a re-added row is identical to its first render; first difference at ${at}\n`
      + `  got      …${readdedRow.html.slice(Math.max(0, at - 60), at + 120)}\n`
      + `  expected …${readdedRow.reference.slice(Math.max(0, at - 60), at + 120)}`);
  }

  // Inline pointer state on a runtime row survives an in-place update of that row.
  const sessionBox = await page.locator('.agent-runtime-item[data-agent-id="session-demo"]').boundingBox();
  await page.mouse.move(sessionBox.x + sessionBox.width - 10, sessionBox.y + sessionBox.height / 2, { steps: 3 });
  await page.evaluate(() => {
    window.__sessionRow = document.querySelector('.agent-runtime-item[data-agent-id="session-demo"]');
  });
  assert.equal(await page.evaluate(() => window.__sessionRow.style.getPropertyValue('--more-vis')), 'visible', 'pointer move over the row leaves inline state');
  await page.evaluate(() => window.__fixtureSetCalling('session-demo', true));
  assert.deepEqual(await page.evaluate(() => [
    document.querySelector('.agent-runtime-item[data-agent-id="session-demo"]') === window.__sessionRow,
    window.__sessionRow.classList.contains('calling'),
    window.__sessionRow.style.getPropertyValue('--more-vis'),
  ]), [true, true, 'visible'], 'in-place update keeps the node and its inline pointer state');
  await page.evaluate(() => window.__fixtureSetCalling('session-demo', false));

  // Arrangement handles are part of the row markup as far as reuse is concerned.
  assert.deepEqual(await app('memo').evaluate((el) => ({
    tabindex: el.getAttribute('tabindex'), role: el.getAttribute('role'), hasTitle: !!el.title,
    parent: el.parentElement.dataset.layoutId, focused: document.activeElement === el,
  })), {
    tabindex: '0', role: 'button', hasTitle: true, parent: 'app:memo', focused: false,
  });
  // A forced re-render of unchanged data replaces nothing.
  await page.evaluate(() => { window.__removedSidebarRows = 0; });
  await page.locator('#refresh').dispatchEvent('click');
  state = await rowState();
  assert.equal(state.removedSidebarRows, 0, 'a forced re-render replaces nothing');
  assert.equal(state.memoIsKept && state.sessionIsKept, true, 'a forced re-render keeps the existing rows');
  console.log('PASS unchanged rows keep their nodes, highlight and handle decoration across updates');

  await drag(app('coder'), folder('prebuilt-group'));
  assert.equal(await page.locator('#prebuilt-agent-list [data-agent-id="coder"]').count(), 1);
  await drag(app('coder'), folder('tool-group'), .5, 8);
  assert.equal(await page.locator('#agent-list > .sidebar-root-app [data-agent-id="coder"]').count(), 1);
  await drag(folder('tool-group'), folder('prebuilt-group'), .05);
  assert.equal(await page.locator('#agent-list > [data-layout-id]').first().getAttribute('id'), 'tool-group');
  await page.reload();
  await page.waitForSelector('body[data-ready="true"]');
  assert.equal(await page.locator('#agent-list > .sidebar-root-app [data-agent-id="coder"]').count(), 1);
  console.log('PASS pointer cross-folder, top-level, folder reorder and reload');

  const valueBefore = await page.evaluate(() => JSON.parse(window.ClawSidebarLayout.signature()).layout);
  const from = await app('memo').boundingBox();
  await page.mouse.move(from.x + 60, from.y + 15);
  await page.mouse.down();
  await page.waitForFunction(() => document.getElementById('agent-list').classList.contains('layout-arranging'));
  await page.locator('#refresh').dispatchEvent('click');
  assert.equal(await page.locator('.layout-picked').count(), 1);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => JSON.parse(window.ClawSidebarLayout.signature()).layout), valueBefore);
  assert.equal(await page.locator('.layout-arranging').count(), 0);
  console.log('PASS background refresh preserves gesture and Escape cancels without saving');

  await page.request.post(fixture.url.replace('/fixture', '/fixture/fail-save/true'));
  await folder('prebuilt-group').click();
  await waitSaved();
  assert.equal(await folder('prebuilt-group').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#sidebar-layout-status').count(), 0);
  await page.request.post(fixture.url.replace('/fixture', '/fixture/fail-save/false'));
  console.log('PASS failed save rolls back without a status bar');

  await app('memo').focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await waitSaved();
  assert.equal(await page.locator('#agent-list > .sidebar-root-app [data-agent-id="memo"]').count(), 1);
  console.log('PASS keyboard arranging');

  const second = await browser.newPage();
  await second.goto(fixture.url);
  await second.waitForSelector('body[data-ready="true"]');
  assert.deepEqual(await second.evaluate(() => JSON.parse(window.ClawSidebarLayout.signature()).layout), await page.evaluate(() => JSON.parse(window.ClawSidebarLayout.signature()).layout));
  await second.close();
  console.log('PASS independent browser page reads shared server layout');

  const touchContext = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
  const touchPage = await touchContext.newPage();
  await touchPage.goto(fixture.url);
  await touchPage.waitForSelector('body[data-ready="true"]');
  const touchSource = await touchPage.locator('[data-layout-handle="app:memo"]').boundingBox();
  const touchTarget = await touchPage.locator('#tool-group > .agent-group-header').boundingBox();
  const cdp = await touchContext.newCDPSession(touchPage);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: touchSource.x + 60, y: touchSource.y + 15 }] });
  await touchPage.waitForFunction(() => document.getElementById('agent-list').classList.contains('layout-arranging'));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: touchTarget.x + 60, y: touchTarget.y + touchTarget.height / 2 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touchPage.waitForFunction(() => !JSON.parse(window.ClawSidebarLayout.signature()).saving);
  assert.equal(await touchPage.locator('#tool-agent-list [data-agent-id="memo"]').count(), 1);
  await touchContext.close();
  console.log('PASS touch long-press cross-folder drag');

  assert.equal(await page.locator('.agent-runtime-item').getAttribute('draggable'), 'true');
  await page.mouse.move(700, 500);
  await page.screenshot({ path: '.tmp/sidebar-layout-dark.png' });
  await page.locator('#theme').click();
  await page.screenshot({ path: '.tmp/sidebar-layout-light.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '.tmp/sidebar-layout-narrow.png' });
  console.log('PASS dark/light/narrow sidebar layout screenshots');

  const old = fixture.initialAgents.find(agent => agent.id === 'session-demo');
  const next = { ...old, id: 'runtime-next', runtime_session_id: 'runtime-next',
    active_workspace_session_id: 'next', source_session_id: 'demo' };
  const thread = { threadId: 'wt-lamp', agentId: 'programming-helper', headSessionId: 'demo',
    headSessionTitle: old.name, sessionIds: ['demo'], status: 'open', handoffStartedAt: 0 };
  const publish = (fact, runtimes) => page.evaluate(list => window.fixtureSetAgents(list), [
    ...fixture.initialAgents.filter(agent => agent !== old).map(agent => agent.id === thread.agentId
      ? { ...agent, sidebar_threads: [fact] } : agent),
    ...runtimes,
  ]);
  const row = page.locator('.agent-runtime-item[data-thread-id="wt-lamp"]');
  const lamp = row.locator('.agent-session-pin-slot > span');
  const lampAppearance = () => lamp.evaluate(el => {
    const { borderRightColor, animationName } = getComputedStyle(el);
    return { color: borderRightColor, animation: animationName };
  });
  await publish(thread, [old]);
  await page.evaluate(() => window.__fixtureSetCalling('session-demo', true));
  const running = await lampAppearance();
  assert.deepEqual(running, { color: 'rgb(25, 135, 84)', animation: 'call-spin' });
  const handoff = { ...thread, status: 'rotating', handoffStartedAt: 1 };
  await publish(handoff, [old]);
  assert.equal(await row.count(), 1);
  assert.equal(await lamp.getAttribute('title'), '上下文接续中');
  for (const [theme, color] of [['dark', 'rgb(255, 163, 71)'], ['light', 'rgb(155, 74, 0)']]) {
    await page.evaluate(value => { document.body.dataset.theme = value; }, theme);
    assert.deepEqual(await lampAppearance(), { color, animation: running.animation });
  }
  await publish(handoff, [next]); // old runtime is gone and the successor is not yet the head
  assert.equal(await page.locator('.agent-runtime-item').count(), 1);
  assert.deepEqual(await lampAppearance(), { color: 'rgb(155, 74, 0)', animation: running.animation });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await lampAppearance(), { color: 'rgb(155, 74, 0)', animation: 'none' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await publish({ ...thread, headSessionId: 'next', sessionIds: ['demo', 'next'] }, [next]);
  await page.evaluate(() => window.__fixtureSetCalling('runtime-next', true));
  assert.equal(await row.count(), 1);
  assert.deepEqual(await lampAppearance(), running);
  assert.deepEqual(errors, []);
  console.log('PASS sidebar handoff lamp supersedes running, survives the runtime gap, and clears at head commit');
} finally {
  await browser.close();
  await fixture.close();
}
