// Run explicitly: node test/runtime-mode-menu-browser-check.mjs
// 编程小助手「新建对话」运行模式右键菜单的手势级回归（真实 Chromium 指针
// 事件）：悬停入口不展开；右键入口立即展开菜单（中文文案，语言来自 i18n
// 状态域——模块经真实 import 取 getCurrentLanguage，值由 classic 相
// KernelState.defineKey 注册的 currentLanguage 真初值提供）；左键点击入口
// 仍是普通创建（不带 runtimeMode）；移出菜单不收起（原生上下文菜单语义）；
// 菜单内右键接管默认菜单且菜单保持；别处右键收起；选中菜单项注入所选
// runtimeMode 后走统一 runWorkspaceAction；Esc 收起；菜单外点击自然收起
// 且不吞事件；Shift+F10 从键盘打开并可用方向键 / 回车选择。样式来自真实
// components.css。模块经真实 <script type="module"> 加载
// （runtime-mode-menu.js 已是 ESM，classic 标签会 SyntaxError）。
import assert from 'node:assert/strict';
import express from 'express';
import path from 'node:path';
import { chromium } from 'playwright';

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
  // 后读同一份状态。escapeHtml 不由夹具伪造——它随 markdown-utils 一并
  // 迁进 ESM，模块自己在末尾 defineKey + claim，夹具再注册会撞
  // 「桥键重复注册」。
  (function () {
    window.KernelState.defineKey('i18n-environment', 'currentLanguage', 'zh');
    function runWorkspaceAction(raw, el) { window.__actions.push({ action: JSON.parse(raw), el }); }
    window.runWorkspaceAction = runWorkspaceAction;
  })();
  window.__actions = [];
  window.__otherClicks = [];
  // 冒泡到 window 时记录 contextmenu 最终是否被接管（document 委托先于此处执行）。
  window.__contextmenuDefaults = [];
  window.addEventListener('contextmenu', (event) => { window.__contextmenuDefaults.push(event.defaultPrevented); });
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
const lastDefaultPrevented = () => page.evaluate(() => window.__contextmenuDefaults.at(-1));
const activeMenuItemMode = () => page.evaluate(() => document.activeElement?.dataset?.runtimeMode ?? null);

try {
  await page.goto(url);
  await page.waitForSelector('#entry-a');
  const entry = page.locator('#entry-a');
  const menu = page.locator('.ph-runtime-mode-menu');
  const items = menu.locator('.ph-runtime-mode-item');

  // 1. 悬停不再展开（触发方式是右键）
  const entryBox = await entry.boundingBox();
  await page.mouse.move(20, 20);
  await page.mouse.move(entryBox.x + 30, entryBox.y + entryBox.height / 2);
  await page.waitForTimeout(320);
  assert.equal(await menuCount(), 0, 'hover must not open the runtime mode menu');

  // 2. 右键入口立即展开：中文文案、真实 CSS 尺寸、焦点落在第一项、默认菜单被接管
  await page.mouse.move(20, 20);
  await entry.click({ button: 'right' });
  assert.equal(await menuCount(), 1, 'right-click opens the menu immediately');
  assert.equal(await lastDefaultPrevented(), true, 'entry right-click suppresses the browser context menu');
  assert.equal(await menu.getAttribute('role'), 'menu');
  assert.equal(await items.count(), 2);
  assert.deepEqual(await items.evaluateAll(els => els.map(el => el.dataset.runtimeMode)), ['standard', 'container']);
  assert.equal(await items.nth(0).textContent(), '普通模式直接在当前主机运行');
  assert.equal(await items.nth(1).textContent(), '容器模式（Beta）在隔离容器中运行');
  assert.equal(await activeMenuItemMode(), 'standard', 'focus lands on the first menu item');
  const menuBox = await menu.boundingBox();
  assert.ok(menuBox && menuBox.width > 100 && menuBox.height > 30, 'menu must render with real CSS size');

  // 2a. 页面滚动后菜单仍贴着入口，而不是停留在首次打开的视口坐标。
  const beforeScrollButton = await entry.boundingBox();
  await page.evaluate(() => window.scrollBy(0, 40));
  await page.waitForTimeout(30);
  const afterScrollButton = await entry.boundingBox();
  const afterScrollMenu = await menu.boundingBox();
  assert.ok(beforeScrollButton && afterScrollButton && afterScrollMenu, 'button and menu remain measurable after scroll');
  // boundingBox 是视口坐标 {x, y, width, height}：菜单顶边必须仍贴在入口底边 + 6。
  assert.ok(Math.abs(afterScrollMenu.y - (afterScrollButton.y + afterScrollButton.height + 6)) < 2, 'menu follows the anchor after page scroll');
  console.log('PASS menu follows the anchor while scrolling');

  // 2b. 鼠标离开菜单区域：右键菜单不因移出而收起
  await page.mouse.move(20, 420, { steps: 6 });
  await page.waitForTimeout(260);
  assert.equal(await menuCount(), 1, 'moving the pointer away must not close a context menu');
  console.log('PASS moving the pointer away keeps the context menu open');

  // 3. 菜单展开时点击页面其他控件：菜单收起且不吞事件
  await page.locator('#other-btn').click();
  assert.equal(await menuCount(), 0, 'outside click closes the menu');
  assert.equal(await page.evaluate(() => window.__otherClicks.length), 1, 'outside click must not be swallowed');
  console.log('PASS outside click closes without swallowing the event');

  // 4. 左键点击入口本身：普通创建（无 runtimeMode），不弹菜单
  await entry.click();
  await page.waitForTimeout(60);
  let acts = await actions();
  assert.equal(acts.length, 1, 'clicking the entry creates via the normal path');
  assert.equal('runtimeMode' in acts[0].action, false, 'entry click carries no runtimeMode');
  assert.equal(acts[0].action.projectId, 'p1', 'original action fields preserved');
  assert.equal(await menuCount(), 0, 'left click opens no menu');
  console.log('PASS entry click keeps the default path without runtimeMode');

  // 5. 右键 → 选容器：注入 runtimeMode=container，字段保留
  await entry.click({ button: 'right' });
  await menu.locator('.ph-runtime-mode-item[data-runtime-mode="container"]').click();
  assert.equal(await menuCount(), 0, 'choosing closes the menu');
  acts = await actions();
  assert.equal(acts.length, 2);
  assert.equal(acts[1].action.runtimeMode, 'container');
  assert.equal(acts[1].action.type, 'ph_new_session');
  assert.equal(acts[1].action.projectId, 'p1');
  console.log('PASS container choice injects runtimeMode=container with fields intact');

  // 6. 普通模式选项同样透传 standard
  await entry.click({ button: 'right' });
  await menu.locator('.ph-runtime-mode-item[data-runtime-mode="standard"]').click();
  acts = await actions();
  assert.equal(acts.length, 3);
  assert.equal(acts[2].action.runtimeMode, 'standard');
  console.log('PASS standard choice injects runtimeMode=standard');

  // 7. Esc 关闭，不产生动作
  await entry.click({ button: 'right' });
  assert.equal(await menuCount(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await menuCount(), 0, 'Escape closes the menu');
  acts = await actions();
  assert.equal(acts.length, 3, 'closing must not create anything');
  console.log('PASS Escape closes the menu');

  // 8. 菜单内部右键：接管默认菜单，菜单保持
  await entry.click({ button: 'right' });
  await menu.locator('.ph-runtime-mode-item[data-runtime-mode="container"]').click({ button: 'right' });
  assert.equal(await menuCount(), 1, 'right-click inside the menu keeps it open');
  assert.equal(await lastDefaultPrevented(), true, 'right-click inside the menu suppresses the browser context menu');
  await page.keyboard.press('Escape');

  // 9. 别处右键：收起菜单，该处默认菜单不被拦截
  await entry.click({ button: 'right' });
  await page.locator('#other-btn').click({ button: 'right' });
  assert.equal(await menuCount(), 0, 'right-click elsewhere closes the menu');
  assert.equal(await lastDefaultPrevented(), false, 'right-click elsewhere leaves the browser context menu alone');
  console.log('PASS elsewhere right-click closes without suppressing its default menu');

  // 10. 键盘可达性：Shift+F10 在入口上打开，方向键移项，回车选择
  await entry.focus();
  await page.keyboard.press('Shift+F10');
  assert.equal(await menuCount(), 1, 'Shift+F10 opens the menu from the keyboard');
  assert.equal(await activeMenuItemMode(), 'standard');
  await page.keyboard.press('ArrowDown');
  assert.equal(await activeMenuItemMode(), 'container');
  await page.keyboard.press('Enter');
  acts = await actions();
  assert.equal(acts.length, 4);
  assert.equal(acts[3].action.runtimeMode, 'container');
  assert.equal(await menuCount(), 0, 'keyboard choice closes the menu');
  console.log('PASS keyboard Shift+F10 + ArrowDown + Enter chooses the mode');

  // 11. 语言桥实证：中文断言无法区分「桥确实是 zh」与「桥未初始化、isZh 把
  //     undefined 兜底成中文」。先经真实 i18n owner 断言当前语言是 classic 相
  //     播种的 zh，再切到 en 断言英文菜单文案——桥若断裂，英文断言必失败。
  const readLanguage = () => page.evaluate(async () => (
    await import('/src/modules/i18n-environment-state.js')
  ).getCurrentLanguage());
  assert.equal(await readLanguage(), 'zh', 'currentLanguage 真初值已由 i18n owner 认领');
  await page.evaluate(async () => {
    const i18n = await import('/src/modules/i18n-environment-state.js');
    i18n.setCurrentLanguage('en');
  });
  await entry.click({ button: 'right' });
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
