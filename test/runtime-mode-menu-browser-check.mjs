// Run explicitly: node test/runtime-mode-menu-browser-check.mjs
// 编程小助手「新建对话」悬停运行模式菜单的手势级回归（真实 Chromium 指针
// 事件）：悬停约 220ms 展开菜单（中文文案，语言来自 i18n 状态域——模块经
// 真实 import 取 getCurrentLanguage，值由 classic 相 KernelState.defineKey
// 注册的 currentLanguage 真初值提供）；点击入口仍是普通创建（不带
// runtimeMode）；移入菜单选择注入所选 runtimeMode 后走统一
// runWorkspaceAction；离开联合区收起；Esc 收起；菜单外点击自然收起且不吞
// 事件。样式来自真实 components.css。模块经真实 <script type="module"> 加载
// （runtime-mode-menu.js 已是 ESM，classic 标签会 SyntaxError）。
import assert from 'node:assert/strict';
import express from 'express';
import path from 'node:path';
import { chromium } from 'playwright';

const OPEN = 220;   // 与模块 OPEN_DELAY_MS 一致
const CLOSE = 250;  // 与模块 CLOSE_DELAY_MS 一致

const app = express();
app.use(express.static(path.join(process.cwd(), 'public')));
// 与生产 index.html 同一套 vendor 路径：markdown-utils 求值期就要 new marked.Renderer()，
// 缺 marked 会让 runtime-mode-menu 的静态 import 链整条失败（监听器不注册，菜单永不展开）。
app.use('/vendor/marked/lib', express.static('node_modules/marked/lib'));
app.use('/vendor/hljs', express.static('node_modules/@highlightjs/cdn-assets'));
app.use('/vendor/katex/dist', express.static('node_modules/katex/dist'));
app.get('/fixture', (_req, res) => res.type('html').send(`<!doctype html><html><head>
  <meta charset="utf-8">
  <link rel="stylesheet" href="/styles/components.css">
  <style>body{margin:0;font-family:sans-serif;padding:40px;background:#1e1e24}</style>
  </head><body data-theme="dark">
  <button id="entry-a" class="ph-banner-btn" type="button"
    data-runtime-mode-entry
    data-workspace-action='{"type":"ph_new_session","projectId":"p1","openDirectory":"D:/x"}'
    onclick="window.runWorkspaceAction(this.dataset.workspaceAction, this)">新建对话</button>
  <button id="other-btn" type="button" onclick="window.__otherClicks.push(1)">别处</button>
  <div style="height:120vh"></div>
  <div id="outside-blank" style="height:40vh"></div>
  <script src="/vendor/marked/lib/marked.umd.js"></script>
  <script src="/src/modules/kernel-state.js"></script>
  <script src="/src/modules/action-dispatcher.js"></script>
  <script>
  // classic 先行相：语言桥键由 classic 首屏注册真初值（与生产 app-core 的
  // i18n-environment 注册行同形），运行时模式菜单（ESM）经 KernelState claim
  // 后读同一份状态。escapeHtml 不再由夹具伪造——它随 markdown-utils 一并
  // 迁进 ESM（7f4c2e63），模块自己在末尾 defineKey + claim，夹具再注册会撞
  // 「桥键重复注册」。
  (function () {
    window.KernelState.defineKey('i18n-environment', 'currentLanguage', 'zh');
    function runWorkspaceAction(raw, el) { window.__actions.push({ action: JSON.parse(raw), el }); }
    window.runWorkspaceAction = runWorkspaceAction;
  })();
  window.__actions = [];
  window.__otherClicks = [];
  </script>
  <script type="module" src="/src/modules/runtime-mode-menu.js"></script>
  </body></html>`));
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = `http://127.0.0.1:${server.address().port}/fixture`;

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const actions = () => page.evaluate(() => window.__actions);
const menuCount = () => page.locator('.ph-runtime-mode-menu').count();
const hoverEntry = async () => {
  // 先移出再移入：上一轮点击/选择后鼠标可能仍停在按钮上，同坐标移动
  // 不产生 pointerover，菜单不会重新展开。
  await page.mouse.move(20, 20);
  const box = await page.locator('#entry-a').boundingBox();
  await page.mouse.move(box.x + 30, box.y + box.height / 2);
};

try {
  await page.goto(url);
  await page.waitForSelector('#entry-a');

  // 1. 悬停展开：中文文案（裸 currentLanguage 共享，非 window）、真实 CSS 尺寸
  await hoverEntry();
  assert.equal(await menuCount(), 0, 'no menu before hover delay elapses');
  await page.waitForTimeout(OPEN - 60);
  await page.mouse.move(20, 20);
  await page.waitForTimeout(80);
  assert.equal(await menuCount(), 0, 'brief hover must not flash the menu after leaving');
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  assert.equal(await menuCount(), 1, 'hover opens the menu after the enter delay');
  const menu = page.locator('.ph-runtime-mode-menu');
  assert.equal(await menu.getAttribute('role'), 'menu');
  const items = menu.locator('.ph-runtime-mode-item');
  assert.equal(await items.count(), 2);
  assert.deepEqual(await items.evaluateAll(els => els.map(el => el.dataset.runtimeMode)), ['standard', 'container']);
  assert.equal(await items.nth(0).textContent(), '普通模式直接在当前主机运行');
  assert.equal(await items.nth(1).textContent(), '容器模式（Beta）在隔离容器中运行');
  const menuBox = await menu.boundingBox();
  assert.ok(menuBox && menuBox.width > 100 && menuBox.height > 30, 'menu must render with real CSS size');

  // 1a. 页面滚动后菜单仍贴着入口，而不是停留在首次打开的视口坐标。
  const beforeScrollButton = await page.locator('#entry-a').boundingBox();
  await page.evaluate(() => window.scrollBy(0, 40));
  await page.waitForTimeout(30);
  const afterScrollButton = await page.locator('#entry-a').boundingBox();
  const afterScrollMenu = await menu.boundingBox();
  assert.ok(beforeScrollButton && afterScrollButton && afterScrollMenu, 'button and menu remain measurable after scroll');
  // boundingBox 是视口坐标 {x, y, width, height}：菜单顶边必须仍贴在入口底边 + 6。
  assert.ok(Math.abs(afterScrollMenu.y - (afterScrollButton.y + afterScrollButton.height + 6)) < 2, 'menu follows the anchor after page scroll');
  console.log('PASS menu follows the anchor while scrolling');

  // 2. 悬停后点击入口本身：普通创建（无 runtimeMode），菜单收起
  await page.mouse.move(afterScrollButton.x + 30, afterScrollButton.y + afterScrollButton.height / 2);
  await page.mouse.down(); await page.mouse.up();

  await page.waitForTimeout(60);
  let acts = await actions();
  assert.equal(acts.length, 1, 'clicking the entry creates via the normal path');
  assert.equal('runtimeMode' in acts[0].action, false, 'entry click carries no runtimeMode');
  assert.equal(acts[0].action.projectId, 'p1', 'original action fields preserved');
  assert.equal(await menuCount(), 0, 'menu closed after entry click');
  console.log('PASS entry click keeps the default path without runtimeMode');

  // 3. 悬停 → 移入菜单 → 选容器：注入 runtimeMode=container，字段保留
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  await page.locator('.ph-runtime-mode-item[data-runtime-mode="container"]').click();
  assert.equal(await menuCount(), 0, 'choosing closes the menu');
  acts = await actions();
  assert.equal(acts.length, 2);
  assert.equal(acts[1].action.runtimeMode, 'container');
  assert.equal(acts[1].action.type, 'ph_new_session');
  assert.equal(acts[1].action.projectId, 'p1');
  console.log('PASS container choice injects runtimeMode=container with fields intact');

  // 4. 普通模式选项同样透传 standard
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  await page.locator('.ph-runtime-mode-item[data-runtime-mode="standard"]').click();
  acts = await actions();
  assert.equal(acts.length, 3);
  assert.equal(acts[2].action.runtimeMode, 'standard');
  console.log('PASS standard choice injects runtimeMode=standard');

  // 5. 离开联合区（入口与菜单之外）超过容忍窗口：收起
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  await page.mouse.move(20, 400, { steps: 8 }); // 移出按钮与菜单的联合区域
  await page.waitForTimeout(CLOSE + 120);
  assert.equal(await menuCount(), 0, 'leaving the union area closes the menu');
  acts = await actions();
  assert.equal(acts.length, 3, 'closing must not create anything');
  console.log('PASS leaving the union area closes without creating');

  // 6. Esc 关闭
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  await page.keyboard.press('Escape');
  assert.equal(await menuCount(), 0, 'Escape closes the menu');
  console.log('PASS Escape closes the menu');

  // 7. 菜单展开时点击页面其他控件：菜单收起且不吞事件
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  await page.locator('#other-btn').click();
  assert.equal(await menuCount(), 0, 'outside click closes the menu');
  assert.equal(await page.evaluate(() => window.__otherClicks.length), 1, 'outside click must not be swallowed');
  console.log('PASS outside click closes without swallowing the event');

  // 8. 键盘可达性：菜单项 Enter 触发选择
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  await page.locator('.ph-runtime-mode-item[data-runtime-mode="container"]').focus();
  await page.keyboard.press('Enter');
  acts = await actions();
  assert.equal(acts.length, 4);
  assert.equal(acts[3].action.runtimeMode, 'container');
  console.log('PASS keyboard Enter on a menu item chooses the mode');

  // 9. 语言桥实证：中文断言无法区分「桥确实是 zh」与「桥未初始化、isZh 把
  //    undefined 兜底成中文」。先经真实 i18n owner 断言当前语言是 classic 相
  //    播种的 zh，再切到 en 断言英文菜单文案——桥若断裂，英文断言必失败。
  const readLanguage = () => page.evaluate(async () => (
    await import('/src/modules/i18n-environment-state.js')
  ).getCurrentLanguage());
  assert.equal(await readLanguage(), 'zh', 'currentLanguage 真初值已由 i18n owner 认领');
  await page.evaluate(async () => {
    const i18n = await import('/src/modules/i18n-environment-state.js');
    i18n.setCurrentLanguage('en');
  });
  await hoverEntry();
  await page.waitForTimeout(OPEN + 80);
  assert.equal(await menuCount(), 1, 'menu opens after the language switch');
  assert.equal(await items.nth(0).textContent(), 'StandardRun directly on this host');
  assert.equal(await items.nth(1).textContent(), 'Container (Beta)Run in an isolated container');
  assert.equal(await menu.getAttribute('aria-label'), 'Choose runtime mode');
  await page.keyboard.press('Escape');
  console.log('PASS language bridge drives the menu copy (zh → en)');

  assert.deepEqual(errors, [], 'no page errors expected');
  console.log('ALL PASS');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
