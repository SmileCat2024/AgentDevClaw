// Real classic/ESM ordering and session-row consumer; no service or user data.
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

const app = express();
app.use(express.static('public'));
app.get('/marked-fixture.js', (_req, res) => res.sendFile('node_modules/marked/lib/marked.umd.js', { root: process.cwd() }));
const index = await fs.readFile('public/index.html', 'utf8');
const body = index.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, '');
app.get('/fixture', (_req, res) => res.type('html').send(body.replace('</body>', `
<script src="/src/modules/kernel-state.js"></script>
<script src="/src/modules/action-dispatcher.js"></script>
<script src="/marked-fixture.js"></script>
<script type="module" src="/src/app-core.js"></script>
<!-- 宿主工厂（createPollCoordinatorHost / createRuntimeSwitchHost / p2-bootstrap-*）
     由 app-main 与 kernel-entry 段提供。session-list-render 的 import 图会带出它们，
     漏了就整条图求值失败。startApplication 来自 kernel-entry，本夹具不启动应用。 -->
<script>window.startApplication = () => Promise.resolve();</script>
<script type="module" src="/src/modules/thread-store.js"></script>
<script type="module" src="/src/app-main.js"></script>
<script type="module" src="/src/modules/session-list-render.js"></script>
<script type="module" src="/src/modules/auth-client.js"></script>
<script type="module" src="/src/modules/time-format-host.js"></script>
<script>
  // 与生产同形：classic 解析相在模块就位前就已执行（这里用同步标记表达）。
  // 不能再用 document.readyState === 'interactive' 作为「classic 相已就绪」的判据：
  // time-format-host 现在是 session-list-render 的静态 import 边（7f4c2e63 之后
  // 由 session-list-render 经真实 import 图装载），被门控时整张 module 图都不
  // 求值，readyState 会一直停在 'loading'。
  window.classicPhaseReached = true;
  window.started = false;
  window.t = (key) => key;
  window.renderSessionResumeBadge = window.renderSessionTodoBadge =
    window.renderSessionTitleAiButton = window.renderSessionTokenBar = () => '';
  // renderPhSessionItemHtml 是 session-list-render 的纯命名导出（不上桥，
  // 见该模块尾注「零 classic 消费面、只作命名导出」）。模块装载后把它挂到
  // window 供本脚本的裸调用形态取用（仅本诊断脚本）。
  window.drawRow = () => {
    document.getElementById('chat-container').innerHTML = renderPhSessionItemHtml(
      { id: 'host' }, { id: 'session', title: '<unsafe>', updatedAt: new Date().toISOString(), messageCount: 2 });
  };
  // 真实顺序：认证闸放行 → 时间模块就位 → 才渲染第一行。夹具里
  // renderPhSessionItemHtml（session-list-render 的纯命名导出）要等模块装载后
  // 才挂上 window，所以这里只把「就绪」交给外部触发，不在脚本内自跑。
  window.startDraw = async () => {
    await window.__clawAuthReady;
    if (typeof window.renderPhSessionItemHtml !== 'function') {
      throw new Error('renderPhSessionItemHtml must be installed before the first row');
    }
    window.started = true;
    drawRow();
  };
</script></body>`)));
app.get('/protoclaw/auth/status', (_req, res) => res.json({ enabled: false, authenticated: true }));
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
let browser;
let release;
const gate = new Promise((resolve) => { release = resolve; });
try {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? undefined : 'msedge',
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/src/modules/time-format-host.js', async (route) => { await gate; await route.continue(); });
  await page.goto(`http://127.0.0.1:${server.address().port}/fixture`, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.classicPhaseReached === true && window.started === false);
  await page.evaluate(() => { currentLanguage = 'zh'; });
  release();
  await page.evaluate(async () => {
    const mod = await import('/src/modules/session-list-render.js');
    window.renderPhSessionItemHtml = mod.renderPhSessionItemHtml;
    await window.startDraw();
  });
  await page.waitForFunction(() => window.started === true);
  assert.equal(await page.locator('.session-time-label').textContent(), '刚刚');
  assert.equal(await page.locator('.workspace-history-title').textContent(), '<unsafe>');
  assert.equal(await page.locator('unsafe').count(), 0);
  await page.evaluate(() => { currentLanguage = 'en'; drawRow(); });
  assert.equal(await page.locator('.session-time-label').textContent(), 'now');
  assert.match(await page.locator('.workspace-history-meta').textContent(), /2 messages/);
  assert.deepEqual(errors, []);
  console.log('PASS: delayed time module preserves auth ordering, live language and escaped session rows');
} finally {
  release();
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
