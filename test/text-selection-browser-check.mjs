/* global window, document, getComputedStyle */
// node test/text-selection-browser-check.mjs — Chromium 真实鼠标拖选，不启动 Claw。
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startPhProjectFixture } from './ph-project-browser-fixture.mjs';

// Range 只用于获取文字坐标；程序直接设置选区会绕开 user-select 与原生拖动。
async function dragText(page, selector) {
  const target = page.locator(selector).first();
  await target.scrollIntoViewIfNeeded();
  const { x, y, end } = await target.evaluate(el => {
    window.getSelection().removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(el);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + 1, y: rect.top + rect.height / 2, end: rect.right - 1 };
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(end, y, { steps: 5 });
  await page.mouse.up();
  return page.evaluate(() => window.getSelection().toString().trim());
}

const fixture = await startPhProjectFixture();
let browser;
try {
  browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(fixture.url);
  await page.locator('body[data-ready="true"]').waitFor();
  const row = page.locator('.workspace-history-item').first();
  assert.equal(await row.getAttribute('draggable'), 'true');
  await row.locator('.workspace-history-title').dblclick();
  const input = row.locator('.session-title-edit-input');
  await input.fill('First title words');
  await input.press('End');
  const rect = await input.boundingBox();
  await page.mouse.move(rect.x + 9, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + 65, rect.y + rect.height / 2, { steps: 5 });
  await page.mouse.up();
  assert.ok(await input.evaluate(el => el.selectionEnd > el.selectionStart));
  await input.press('Escape');
  assert.equal(await row.evaluate(el => getComputedStyle(el).webkitUserDrag), 'element');
  await page.locator('.ph-search-input').fill('needle');
  await page.locator('.ph-search-match-text').waitFor();

  for (const theme of ['dark', 'light']) {
    await page.locator('body').evaluate((body, name) => { body.dataset.theme = name; }, theme);
    for (const selector of ['.ph-banner-title', '.ph-search-status', '.ph-search-match-role']) {
      assert.equal(await dragText(page, selector), '', `${theme} ${selector}`);
    }
    assert.equal(await dragText(page, '.ph-search-result-item .workspace-history-title'), 'A1 needle hit');
    assert.equal(await dragText(page, '.ph-search-match-text'), 'needle question');
  }

  // 拖动元信息仍然产生完整的会话引用，而非文字或空载荷。
  await page.evaluate(() => {
    document.addEventListener('dragstart', e => {
      document.body.dataset.payload = e.dataTransfer.getData('application/x-claw-session-ref');
    }, { once: true });
  });
  await dragText(page, '.ph-search-result-item .workspace-history-meta');
  assert.deepEqual(JSON.parse(await page.locator('body').getAttribute('data-payload')), {
    agentId: 'programming-helper', sessionId: 'sess_a_1', sessionType: 'main', title: 'A1 needle hit',
  });

  // 双击命中高亮也应编辑完整标题，编辑框内再次双击不能重建输入框。
  const title = page.locator('.ph-search-result-item .workspace-history-title');
  assert.equal(await title.locator('input').count(), 0);
  await title.locator('mark').dblclick();
  const editor = title.locator('input');
  assert.equal(await editor.inputValue(), 'A1 needle hit');
  await editor.fill('Edited title');
  await editor.dblclick();
  assert.equal(await editor.inputValue(), 'Edited title');
  await editor.press('Escape');
  assert.equal(await title.innerText(), 'A1 needle hit');
  assert.equal(await title.locator('mark').innerText(), 'needle');

  // 在同一套真实样式下补测混合容器，避免规则误伤嵌套输入和可复制的值。
  await page.locator('.main-content').evaluate(main => {
    main.innerHTML = `<div style="padding: 20px">
      <div role="toolbar"><span>Operation</span><button>Confirm</button><code>npm test</code></div>
      <label><span>Field label</span><input value="sample input"><textarea>sample textarea</textarea></label>
      <div class="ui-text"><span class="selectable-text">Copy this</span><div contenteditable="true">Edit this</div></div>
      <div class="message-content markdown-body"><p>Message text</p><button>Copy message</button></div>
      <article data-action="open"><p>Article text</p></article>
      <div class="tool-content"><pre>Tool output</pre></div>
    </div>`;
  });
  for (const selector of ['[role="toolbar"] span', 'label span', '.markdown-body button']) {
    assert.equal(await dragText(page, selector), '', selector);
  }
  for (const selector of ['code', '.selectable-text', '[contenteditable]', '.markdown-body p', 'article p', 'pre']) {
    assert.equal(await dragText(page, selector), await page.locator(selector).innerText(), selector);
  }
  for (const selector of ['.main-content label input', '.main-content label textarea']) {
    const box = await page.locator(selector).boundingBox();
    await page.mouse.move(box.x + 3, box.y + 9);
    await page.mouse.down();
    await page.mouse.move(box.x + 70, box.y + 9, { steps: 5 });
    await page.mouse.up();
    assert.ok(await page.locator(selector).evaluate(el => el.selectionEnd > el.selectionStart), selector);
  }
  assert.deepEqual(errors, []);
  console.log('PASS: UI labels, content, editors, search highlights and session reference drag');
} finally {
  await browser?.close();
  await fixture.close();
}
