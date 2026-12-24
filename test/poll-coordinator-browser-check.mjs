// Static browser fixture: real classic adapter, ESM bridge and auth ordering.
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright';

// 真实模块入口，不再从 app-main 源码切片：
// 原先的切片锚点 `// Message sequence baselines` 已随 poll-maintenance.js 抽出而
// 消失，indexOf 返回 -1 让切片段一直吃到文件尾（含 export 与整段编排域代码），
// 注入 classic <script> 后必然 SyntaxError。
// 现在的装载面照生产：classic kernel-state → module auth-client（认证闸
// __clawAuthReady 的桥键 owner）→ module poll-coordinator-host（在求值期
// 调 window.createPollCoordinatorHost()）。该 host 的 owner 是 app-main:818，
// 本夹具不装载整个编排域，只按真实接口面（run / fastInterval / setTimeout /
// clearTimeout，见 app-main:818-826）补最小替身，run 指向夹具自己的
// runPollCycle（生产里是 window.runPollCycle）。
const app = express();
app.use(express.static('public'));
app.get('/fixture', (_req, res) => res.type('html').send(`<!doctype html><html><body>
<script src="/src/modules/kernel-state.js"></script>
<!-- action-dispatcher 仍是 classic（ClawFW.actions 的 owner）：auth-client 在
     求值尾段 registerMany 到 window.ClawFW.actions，缺了它 auth-client 整段
     求值中断，__clawAuthReady 永不发布。 -->
<script src="/src/modules/action-dispatcher.js"></script>
<script>
 const POLL_FAST_INTERVAL_MS = 1000;
 window.calls = 0; window.started = false;
 window.barrier = new Promise(resolve => { window.releaseCycle = resolve; });
 async function runPollCycle() { window.calls++; if (window.calls === 1) await window.barrier; }
 // app-main:818 createPollCoordinatorHost 的最小替身（接口面逐个对齐）。
 window.createPollCoordinatorHost = () => ({
   run: () => window.runPollCycle(),
   fastInterval: () => POLL_FAST_INTERVAL_MS,
   setTimeout: (callback, delay) => setTimeout(callback, delay),
   clearTimeout: (id) => clearTimeout(id),
 });
 window.runPollCycle = runPollCycle;
 // classic 相已执行完（同步标记，替代 readyState 判据；见下方等待逻辑）。
 window.classicPhaseReached = true;
</script>
<script type="module" src="/src/modules/auth-client.js"></script>
<script type="module" src="/src/modules/poll-coordinator-host.js"></script>
<!-- 启动段也必须是 module：auth-client 迁 ESM 后，classic 内联脚本执行时
     window.__clawAuthReady 还是 undefined，await undefined 立刻放行，认证闸
     形同不存在（生产里编排域 app-main 与 auth-client 同为 module，由文档顺序
     保证 auth-client 先求值）。module 脚本按文档顺序执行，且被门控的
     poll-coordinator-host 会阻塞后续 module——正是本用例要验证的相序。 -->
<script type="module">(async () => { await window.__clawAuthReady; window.started = true; await poll(); window.finished = true; })();</script>
</body></html>`));
app.get('/protoclaw/auth/status', (_req, res) => res.json({ enabled: false, authenticated: true }));
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
let browser;
let release;
const gate = new Promise(resolve => { release = resolve; });
try {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? undefined : 'msedge',
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/src/modules/poll-coordinator-host.js', async route => { await gate; await route.continue(); });
  await page.goto(`http://127.0.0.1:${server.address().port}/fixture`, { waitUntil: 'commit' });
  // 判据同 time-format：不能再用 document.readyState 表达「classic 相已过、模块相
  // 尚未放行」——auth-client 与 poll-coordinator-host 都是 module，被路由门控时整张
  // 模块图不求值，readyState 会一直停在 'loading'（生产里同形相序由 SDEF/DOM 顺序
  // 保证）。改用夹具自设的同步标记：classic 相内联脚本已执行完（标记置位）且认证闸
  // 尚未放行（started 仍为 false）。
  await page.waitForFunction(() => window.classicPhaseReached === true && window.started === false);
  assert.equal(await page.evaluate(() => window.calls), 0, 'auth boot must not run before ESM scheduling is ready');
  release();
  await page.waitForFunction(() => window.started && window.calls === 1);
  await page.evaluate(() => {
    window.pending = Promise.all([poll(), poll(), poll()]);
    schedulePoll(60000);
  });
  assert.equal(await page.evaluate(() => window.calls), 1, 'refresh requests cannot overlap the active cycle');
  await page.evaluate(async () => { window.releaseCycle(); await window.pending; });
  await page.waitForFunction(() => window.calls === 2 && window.finished);
  assert.equal(await page.evaluate(() => window.calls), 2, 'coalesced requests produce one immediate follow-up');
  assert.deepEqual(errors, []);
  console.log('PASS: auth waits for delayed coordinator; repeated refreshes coalesce and replace the pending timer');
} finally {
  release();
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
