// Native browser ESM/classic integration; static fixture, no Claw or user data.
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright';
const app = express();
app.use(express.static('public'));
app.use('/vendor/marked/lib', express.static('node_modules/marked/lib'));
app.use('/vendor/hljs', express.static('node_modules/@highlightjs/cdn-assets'));
app.use('/vendor/katex/dist', express.static('node_modules/katex/dist'));
app.use('/vendor/github-markdown-css', express.static('node_modules/github-markdown-css'));
app.get('/fixture', (_req, res) => res.type('html').send(`<!doctype html><html><head>
<link id="markdown-theme" rel="stylesheet" href="/vendor/github-markdown-css/github-markdown-dark.css">
<link rel="stylesheet" href="/styles/base.css">
<link rel="stylesheet" href="/styles/layout.css">
<link rel="stylesheet" href="/styles/components.css">
</head><body>
<div id="chat-container"><div class="message-row assistant"><div class="message-content"><div class="markdown-body" id="link-result"></div></div></div></div>
<div class="markdown-body" id="result"></div>
<script src="/vendor/marked/lib/marked.umd.js"></script>
<script src="/vendor/hljs/highlight.min.js"></script>
<script defer src="/vendor/katex/dist/katex.min.js"></script>
<script defer src="/vendor/katex/dist/contrib/auto-render.min.js"></script>
<script src="/src/modules/kernel-state.js"></script>
<script src="/src/modules/action-dispatcher.js"></script>
<script>KernelState.defineKey('i18n-environment', 'currentLanguage', 'zh');</script>
<script type="module" src="/src/modules/markdown-utils.js"></script>
<script>document.querySelector('#result').textContent = 'classic first paint'; window.firstPaint = true;</script>
</body></html>`));
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
let browser;
let release;
const gate = new Promise((resolve) => { release = resolve; });
try {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? undefined : 'msedge', executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/src/modules/markdown-utils.js', async (route) => { await gate; await route.continue(); });
  await page.goto(`http://127.0.0.1:${server.address().port}/fixture`, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.firstPaint === true);
  assert.equal(await page.locator('#result').textContent(), 'classic first paint');
  assert.equal(await page.evaluate(() => typeof window.renderMarkdown), 'undefined');
  release();
  await page.waitForLoadState('load');
  await page.evaluate(async () => {
    const { enhanceMarkdownTables } = await import('/src/modules/markdown-utils.js');
    const source = '---\nname: demo\n---\n\n```js\nconst x = "<";\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n$$x^2$$\n\n<script>bad</script>';
    document.querySelector('#result').innerHTML = renderMarkdown(source);
    enhanceMarkdownTables(document.querySelector('#result'));
    window.copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => window.copied.push(text) } });
  });
  assert.equal(await page.locator('#result .md-frontmatter-row').count(), 1);
  assert.equal(await page.locator('#result .katex').count(), 1);
  assert.equal(await page.locator('#result script').count(), 0);
  await page.locator('[data-action="markdown.copyCode"]').click();
  await page.waitForFunction(() => window.copied.length === 1);
  assert.equal(await page.evaluate(() => window.copied[0]), 'const x = "<";');
  await page.locator('[data-action="markdown.copyTable"]').click();
  await page.waitForFunction(() => window.copied.length === 2);
  assert.equal(await page.evaluate(() => window.copied[1]), '| A | B |\n| --- | --- |\n| 1 | 2 |');
  const edited = await page.evaluate(() => {
    const source = '# Title\n\nOriginal\n';
    return replaceMarkdownBlock(source, 2, 'Changed');
  });
  assert.equal(edited, '# Title\n\nChanged');

  // 行内公式走真实 KaTeX：摘出在 marked 之前，LaTeX 里的 * 与 _ 不得被当 Markdown；
  // 货币符号经 renderMarkdown 与 enhanceMathInElement 两步后仍是普通文本。
  const mathProbe = await page.evaluate(async () => {
    const { renderMarkdown, enhanceMathInElement } = await import('/src/modules/markdown-utils.js');
    const host = document.createElement('div');
    host.className = 'markdown-body';
    document.body.appendChild(host);
    host.innerHTML = renderMarkdown('a $x*y*z$ b \\(c_1\\) c \\[d^2\\] cost $5 and $10 `<em>`');
    const before = host.querySelectorAll('.katex').length;
    enhanceMathInElement(host);
    const tex = Array.from(host.querySelectorAll('.katex annotation')).map((el) => el.textContent);
    return { before, after: host.querySelectorAll('.katex').length, tex, em: host.querySelectorAll('em').length,
      fallback: host.querySelectorAll('.math-render-fallback').length, katexError: host.querySelectorAll('.katex-error').length,
      currency: host.textContent.includes('$5 and $10') };
  });
  assert.deepEqual(mathProbe, { before: 3, after: 3, tex: ['x*y*z', 'c_1', 'd^2'], em: 0, fallback: 0, katexError: 0, currency: true });

  const label = 'CrewAI / LangChain 内存持续增长问题讨论';
  await page.evaluate((label) => {
    const markdown = `[${label}](https://example.com) [\`src/main.js\`](./src/main.js:12)`;
    document.querySelector('#link-result').innerHTML = renderMarkdown(markdown, { fileLinks: true });
    document.querySelector('#result').innerHTML = renderMarkdown(markdown);
  }, label);
  const link = page.getByRole('link', { name: label, exact: true }).and(page.locator('#link-result a'));
  const file = page.locator('#link-result [data-file-link]');
  const outside = page.locator('#result a').first();
  assert.equal(await link.textContent(), label);
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.equal(await file.getAttribute('data-file-line'), '12');
  for (const [theme, normal, blue] of [
    ['dark', 'rgb(237, 237, 237)', 'rgb(88, 166, 255)'],
    ['light', 'rgb(18, 18, 18)', 'rgb(9, 105, 218)'],
  ]) {
    if (theme === 'light') await page.evaluate(async () => {
      document.body.dataset.theme = 'light';
      const css = document.querySelector('#markdown-theme');
      await new Promise((resolve, reject) => {
        css.onload = resolve;
        css.onerror = reject;
        css.href = '/vendor/github-markdown-css/github-markdown-light.css';
      });
    });
    await page.mouse.move(0, 0);
    assert.equal(await outside.evaluate((el) => getComputedStyle(el, '::after').content), 'none');
    assert.equal(await outside.evaluate((el) => getComputedStyle(el).textDecorationLine), 'none');
    assert.deepEqual(await link.evaluate((el) => {
      const text = getComputedStyle(el);
      const arrow = getComputedStyle(el, '::after');
      return [text.color, text.textDecorationLine, text.textDecorationStyle, arrow.backgroundColor, arrow.maskImage.includes('data:image/svg+xml')];
    }), [normal, 'underline', 'dotted', normal, true]);
    await link.hover();
    assert.deepEqual(await link.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el, '::after').backgroundColor]), [blue, blue]);
    await page.mouse.move(0, 0);
    await page.keyboard.press('Tab');
    await link.focus();
    assert.equal(await link.evaluate((el) => el.matches(':focus-visible') && getComputedStyle(el).color), blue);
    await page.keyboard.press('Tab');
    assert.equal(await file.locator('code').evaluate((el) => getComputedStyle(el).color), blue);
    await file.blur();
  }
  await page.setViewportSize({ width: 320, height: 700 });
  assert.ok(await link.evaluate((el) => el.getClientRects().length > 1));
  assert.deepEqual(errors, []);
  console.log('PASS: delayed Markdown first paint, real KaTeX/highlight rendering (display and inline math), safe HTML, clipboard actions, block editing and chat links');
} finally {
  release();
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
