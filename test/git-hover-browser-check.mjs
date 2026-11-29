// Git 面板提交详情弹窗的鼠标移入行为（真实浏览器：Chromium / Edge）。
// 真实 index.html 骨架 + 真实样式 + 真实模块（清单懒装载 git 插件），只有服务端 git
// 接口是假数据；不启动会话、不触碰用户数据。
// 运行：node test/git-hover-browser-check.mjs
// 浏览器：PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指定已安装的 Chromium / Edge 可执行文件；
// 未指定时用 msedge 通道（PLAYWRIGHT_CHANNEL 可换通道）。
// 背景：沙箱测试（frontend-git-panel.test.js）只模拟单行上的人工事件序列，测不出
// 「指针越进相邻提交行 → 弹窗被立即关闭」这类真实命中与几何问题；此处用真实指针轨迹锁定。
/* global window, document, MutationObserver, currentRuntimeAgentId: writable, focusedAgentId: writable, activeFeaturePanel: writable */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

const VIEWPORT = { width: 1800, height: 1000 };
const PANEL_WIDTH = 920;   // 行右侧放不下弹窗 → 弹窗落在行的左侧
const ROW_INDEX = 9;
const OPEN_DELAY_MS = 450; // showCommitHover 的延迟打开
const CLOSE_GRACE_MS = 900;
const SETTLE_MS = CLOSE_GRACE_MS + 400;

const SUBJECTS = [
  'docs(adr): ADR-0059 / 0060 记录撸猫改为工作空间级实例寿命',
  'feat(topics): 主题关系图服务端数据面（簇内全部成员与有向引用边）',
  'fix(sidebar): 左栏改为行级复用，修复悬停高亮闪烁与首次点击不切换',
  'feat(topics): 主题详情改为工作空间二级页，看板卡片与对话关系图简表',
  'fix(git): guard delayed commit hover popup',
  'feat(panels): 固定页签写进布局记录并按内容地址恢复（ADR-0060 实施方向）',
  'feat(panels): 布局记录存储与刷新后恢复（ADR-0060 实施方向第 1 项）',
  'fix: track Coder wakeup rounds independently',
  'fix(annotations): 支持插话消息的小数轮次',
  'fix(session): preserve snapshot on restore failure',
  'test(tla): 换棒时已投递指令处置规则的对照模型（拟议规则，未实施）',
  'fix(threads): 换头证据并入退役会话快照，忙时输入不再误判未结清',
  'docs(adr): ADR-0059 / 0060 改为实施中并补实施结果',
  'feat(panels): 界面单元的归属级别、实例登记与工作空间级实例寿命',
  'docs(adr): 界面单元归属、实例生命周期与扩展位置不变量（ADR-0058）',
  'feat(git): enrich git history commit hover',
  'fix(frontend): git 面板插件化后首开卡占位、落定 onOpen 缺失与空卡贴边',
  'feat(layout): 右栏面板统一经注册表声明适用上下文',
  'fix(render): 去重键残留导致的面板不刷新',
  'feat(i18n): 面板标题走语言环境访问器',
  'fix(poll): 轮询周期不形成 loadAll 自激励循环',
  'docs: 更新前端渲染模式文档',
  'chore: bump version',
  'test: 补充侧栏投影往返测试',
];
// 多行正文让弹窗明显高于一行：斜向弹窗角点的轨迹必然越过相邻提交行。
const BODY = [
  '- panel-layout-store.js（新增）：布局记录的内存事实源，读写服务端',
  '  workspaces/<agentId>/feature-config/ui-prefs.json 的 layout 节',
  '  （当前面板 + 保活实例登记 + 浮动坐标）；整节覆写、串行写队列，',
  '  内容未变不重发，过期响应（用户快速换空间）丢弃；远程身份不读写',
  '- 浮动坐标一次性迁移：浏览器 localStorage 的 claw-plugin-floating:v2',
  '',
  '10 个文件变更 +1646 新增 -193 删除',
].join('\n');

function makeCommits() {
  const commits = [];
  let prev = null;
  SUBJECTS.forEach((subject, index) => {
    const fullHash = (index.toString(16).padStart(4, '0') + 'abcdef0123456789abcdef0123456789abcdef').slice(0, 40);
    commits.push({
      hash: fullHash.slice(0, 12), fullHash,
      parents: prev ? [prev] : [],
      author: 'dev', authorEmail: 'dev@example.com',
      authorDate: '2026-11-28T13:05:21+08:00', relTime: '20 hours ago',
      subject, body: BODY,
      refs: index === 0 ? [{ type: 'head', name: 'main' }] : [],
    });
    prev = fullHash;
  });
  return commits;
}
const GIT_STUBS = {
  status: { ok: true, isRepo: true, root: '/repo', status: { current: 'main', files: [], ahead: 0, behind: 0, tracking: 'origin/main' } },
  graph: { ok: true, commits: makeCommits(), aheadHashes: [] },
  branches: { ok: true, locals: [], remotes: [], current: 'main' },
  commit_files: { ok: true, files: [{ path: 'public/src/panel-plugins/git.js', added: 1646, removed: 193 }] },
};

const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? undefined : (process.env.PLAYWRIGHT_CHANNEL || 'msedge'),
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
const errors = [];
try {
  const page = await browser.newPage({ viewport: VIEWPORT });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push('console: ' + message.text()); });
  const source = await fs.readFile('public/index.html', 'utf8');
  await page.route('http://claw.test/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/protoclaw/git/')) {
      return route.fulfill({ json: GIT_STUBS[pathname.slice('/protoclaw/git/'.length)] || { ok: true } });
    }
    if (request.method() === 'POST') return route.fulfill({ json: { ok: true } });
    // 迁出后的 ESM 模块按真实模块 URL 从 public/ 取源，走真实 import 图。
    if (pathname.startsWith('/src/')) {
      return route.fulfill({ contentType: 'text/javascript', body: await fs.readFile(`public${pathname}`, 'utf8') });
    }
    return route.fulfill({
      contentType: 'text/html',
      body: source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, ''),
    });
  });
  await page.goto('http://claw.test/');
  for (const name of ['base', 'layout', 'components', 'sidebar-layout']) {
    await page.addStyleTag({ content: await fs.readFile(`public/styles/${name}.css`, 'utf8') });
  }
  await page.addStyleTag({ content: '.feature-panel-body { transition: none; }' });
  await page.addScriptTag({ content: await fs.readFile('node_modules/marked/lib/marked.umd.js', 'utf8') });
  await page.addScriptTag({ content: await fs.readFile('public/src/modules/kernel-state.js', 'utf8') });
  await page.addScriptTag({ content: await fs.readFile('public/src/modules/claw-host.js', 'utf8') });
  await page.addScriptTag({ content: await fs.readFile('public/src/modules/right-panel-registry.js', 'utf8') });
  await page.addScriptTag({ content: await fs.readFile('public/src/modules/action-dispatcher.js', 'utf8') });
  // 生产装载路径与顺序（index.html）：auth-client → app-core（桥键注册方）→
  // 宿主面板模块 + 清单声明懒面板；渲染时宿主 ensurePlugin 拉取 git 实现模块并 mount。
  await page.addScriptTag({
    type: 'module',
    content: [
      "import '/src/modules/auth-client.js';",
      "import '/src/app-core.js';",
      "import { renderFeaturePanel } from '/src/modules/debug-panel-host.js';",
      "import '/src/modules/panel-plugins.js';",
      "import '/src/modules/git-graph.js';",
      'window.renderFeaturePanel = renderFeaturePanel;',
      'window.__fixtureReady = true;',
    ].join('\n'),
  });
  await page.waitForFunction(() => window.__fixtureReady === true, null, { timeout: 15000 });
  await page.evaluate((panelWidth) => {
    window.getRuntimeWorkspaceSessionId = () => 'sess-1';
    window.getActiveWorkspaceSessionId = () => 'sess-1';
    window.getCurrentAgentRecord = () => ({ workspace_sessions: { sessions: [{ id: 'sess-1', openDirectory: '/repo' }] } });
    window.getCurrentRuntimeRecord = () => null;
    currentRuntimeAgentId = 'fixture-runtime';
    focusedAgentId = 'programming-helper';
    activeFeaturePanel = 'git';
    document.body.style.setProperty('--feature-panel-width', panelWidth + 'px');
    document.getElementById('feature-panel').classList.add('open', 'body-ready');
    window.renderFeaturePanel();
  }, PANEL_WIDTH);
  await page.waitForSelector('[data-gp-commit]', { timeout: 10000 });

  // 弹窗身份：每次创建打递增标记，用来断言「保持的是同一个弹窗」而非关掉后重开。
  await page.evaluate(() => {
    let seq = 0;
    const stamp = () => {
      const popup = document.getElementById('git-commit-hover');
      if (popup && !popup.__tag) popup.__tag = ++seq;
    };
    new MutationObserver(stamp).observe(document.body, { childList: true });
    stamp();
  });
  const popupState = () => page.evaluate(() => {
    const popup = document.getElementById('git-commit-hover');
    if (!popup) return null;
    const rect = popup.getBoundingClientRect();
    const row = document.querySelector('[aria-describedby="git-commit-hover"]');
    return { tag: popup.__tag, row: (row?.dataset.gpCommit || '').slice(0, 4), rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } };
  });
  const waitPopupGone = async (timeout) => {
    const start = Date.now();
    while (await popupState()) {
      if (Date.now() - start > timeout) return -1;
      await page.waitForTimeout(20);
    }
    return Date.now() - start;
  };

  async function openPopupOnRow(index) {
    await page.mouse.move(4, 4);
    await page.waitForTimeout(SETTLE_MS);
    const rows = page.locator('[data-gp-commit]');
    const box = await rows.nth(index).boundingBox();
    const start = { x: box.x + box.width * 0.75, y: box.y + box.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.waitForTimeout(OPEN_DELAY_MS + 350);
    const state = await popupState();
    assert.ok(state, `row#${index} 悬停后弹窗未出现`);
    const hash = await rows.nth(index).getAttribute('data-gp-commit');
    assert.equal(state.row, hash.slice(0, 4), '弹窗属于悬停的提交行');
    assert.ok(state.rect.right < box.x, '夹具前提：弹窗落在提交行左侧');
    const below = await rows.nth(index + 1).boundingBox();
    assert.ok(state.rect.bottom > below.y + below.height, '夹具前提：弹窗底边低于下一行，斜向右下角的轨迹会越过相邻行');
    return { start, row: box, popup: state, hash };
  }

  // 沿直线逐点移动指针；每一步弹窗都必须是同一个（tag 相同），否则返回关闭位置。
  async function glide(start, end, tag, { steps = 70, stepMs = 15 } = {}) {
    const startedAt = Date.now();
    for (let step = 0; step <= steps; step++) {
      const x = start.x + (end.x - start.x) * step / steps;
      const y = start.y + (end.y - start.y) * step / steps;
      await page.mouse.move(x, y);
      const state = await popupState();
      if (!state || state.tag !== tag) return { closedAt: { step, x: Math.round(x), y: Math.round(y) }, state };
      await page.waitForTimeout(stepMs);
    }
    return { elapsed: Date.now() - startedAt };
  }
  // 屏幕上某一点压在什么上面（夹具前提用，不依赖事件序列）。
  const pointHit = (point, hash) => page.evaluate(({ x, y, hash }) => {
    const element = document.elementFromPoint(x, y);
    const row = element?.closest?.('[data-gp-commit]');
    return {
      insidePopup: !!element?.closest?.('#git-commit-hover'),
      overRow: !!row,
      overOtherRow: !!row && row.dataset.gpCommit !== hash,
    };
  }, { ...point, hash });
  const closedAtText = (result) => `step ${result.closedAt?.step} (${result.closedAt?.x},${result.closedAt?.y})`;

  // 1) 移入走廊（回归）：从提交行斜向弹窗右下角会越过下方的相邻提交行。靠下的行
  //    （弹窗被视口底部顶起、顶边高于行）斜向右上角才会越过上方的相邻行——弹窗
  //    顶边与行顶边齐平时，指向右上角的路径按几何不会穿过上方的行。两种路径全程
  //    保持同一个弹窗，并且在走廊内（已在相邻行上）静止超过关闭宽限仍保持。
  //    弹窗右缘紧贴行左缘，水平移入不经过走廊，不在本场景内。
  const LOWER_ROW_INDEX = 20;
  for (const [name, index, pick] of [
    ['斜向右下角', ROW_INDEX, (_start, rect) => ({ x: rect.right - 30, y: rect.bottom - 30 })],
    ['斜向右上角', LOWER_ROW_INDEX, (_start, rect) => ({ x: rect.right - 30, y: rect.top + 30 })],
  ]) {
    const { start, popup, hash } = await openPopupOnRow(index);
    if (index === LOWER_ROW_INDEX) {
      const above = await page.locator('[data-gp-commit]').nth(index - 1).boundingBox();
      assert.ok(popup.rect.top < above.y, '夹具前提：弹窗顶边高于上一行，斜向右上角的轨迹会越过上方相邻行');
    }
    const target = pick(start, popup.rect);
    const waypoint = { x: start.x + (target.x - start.x) * 0.25, y: start.y + (target.y - start.y) * 0.25 };
    let result = await glide(start, waypoint, popup.tag);
    assert.ok(!result.closedAt, `${name}：进入走廊途中弹窗被关闭于 ${closedAtText(result)}`);
    const hit = await pointHit(waypoint, hash);
    assert.equal(hit.insidePopup, false, '夹具前提：走廊内的停驻点尚未进入弹窗');
    assert.equal(hit.overOtherRow, true, '夹具前提：走廊内的停驻点落在相邻提交行上');
    await page.waitForTimeout(CLOSE_GRACE_MS + 400);
    assert.equal((await popupState())?.tag, popup.tag, `${name}：在走廊内静止超过关闭宽限后弹窗仍保持`);
    result = await glide(waypoint, target, popup.tag);
    assert.ok(!result.closedAt, `${name}：继续移向弹窗途中弹窗被关闭于 ${closedAtText(result)}`);
    await page.waitForTimeout(CLOSE_GRACE_MS + 200);
    assert.equal((await popupState())?.tag, popup.tag, `${name}：停在弹窗内时保持打开`);
  }

  // 2) 走廊内途经相邻行后回到原行：同一个弹窗保持，不闪烁重开。
  {
    const { start, popup, hash } = await openPopupOnRow(ROW_INDEX);
    // 朝弹窗右边缘中段（两个角点之间）走一段：按定义在区域内，且已越过相邻行。
    const aim = { x: popup.rect.right - 40, y: start.y + 80 };
    assert.ok(popup.rect.top + 20 < aim.y && aim.y < popup.rect.bottom - 20, '夹具前提：目标点落在弹窗右边缘的两个角点之间');
    const intoCorridor = {
      x: start.x + (aim.x - start.x) * 0.375,
      y: start.y + (aim.y - start.y) * 0.375,
    };
    let result = await glide(start, intoCorridor, popup.tag, { steps: 20 });
    assert.ok(!result.closedAt, `进入走廊越过相邻行时弹窗被关闭于 ${closedAtText(result)}`);
    assert.equal((await pointHit(intoCorridor, hash)).overOtherRow, true, '夹具前提：走廊内的该点落在相邻提交行上');
    result = await glide(intoCorridor, start, popup.tag, { steps: 20 });
    assert.ok(!result.closedAt, `从走廊回到原行时弹窗被关闭于 ${closedAtText(result)}`);
    await page.waitForTimeout(CLOSE_GRACE_MS + 200);
    assert.equal((await popupState())?.tag, popup.tag, '回到原行后弹窗保持');
  }

  // 3) 纵向浏览列表不被走廊拖慢：移到下一行并停住 → 当前行弹窗立即让位，
  //    下一行弹窗按原有延迟出现。
  {
    const { start, popup } = await openPopupOnRow(ROW_INDEX);
    const next = await page.locator('[data-gp-commit]').nth(ROW_INDEX + 1).boundingBox();
    const result = await glide(start, { x: start.x, y: next.y + next.height / 2 }, popup.tag, { steps: 8, stepMs: 10 });
    assert.ok(result.closedAt, '移到下一行时当前行弹窗应让位');
    const closedAfter = await waitPopupGone(OPEN_DELAY_MS);
    assert.ok(closedAfter >= 0, '移到下一行后当前行弹窗未关闭');
    const deadline = Date.now() + OPEN_DELAY_MS + 1000;
    let state = null;
    while (Date.now() < deadline) {
      state = await popupState();
      if (state?.row === (await page.locator('[data-gp-commit]').nth(ROW_INDEX + 1).getAttribute('data-gp-commit')).slice(0, 4)) break;
      await page.waitForTimeout(30);
    }
    assert.equal(state?.row, (await page.locator('[data-gp-commit]').nth(ROW_INDEX + 1).getAttribute('data-gp-commit')).slice(0, 4), '下一行的弹窗按原有延迟出现');
  }

  // 4) 指针移到「提交行列表块 + 弹窗」之外：立即关闭，不等宽限。落在两者之间的缝里
  //    不算离开——弹窗右缘与行左缘只隔 2px，行还带 4px 负外边距，指针采样会落在缝里。
  const IMMEDIATE_MS = 400; // 远小于关闭宽限，用来区分「立即」与「按宽限」
  const assertClosedSoon = async (what, closedAfter) => {
    assert.ok(closedAfter >= 0, `${what}：弹窗未关闭`);
    assert.ok(closedAfter < IMMEDIATE_MS, `${what}：应在关闭宽限前立即关闭，实际 ${closedAfter}ms`);
  };
  {
    // 4a) 从提交行向右移出面板。
    const { start } = await openPopupOnRow(ROW_INDEX);
    await page.mouse.move(VIEWPORT.width - 2, start.y);
    await assertClosedSoon('从提交行移出面板', await waitPopupGone(CLOSE_GRACE_MS + 800));
  }
  {
    // 4b) 从弹窗向左移出到弹窗外侧。
    const { start, popup } = await openPopupOnRow(ROW_INDEX);
    const inside = { x: popup.rect.left + 30, y: start.y };
    await glide(start, inside, popup.tag);
    await page.waitForTimeout(CLOSE_GRACE_MS + 200);
    assert.equal((await popupState())?.tag, popup.tag, '停在弹窗内时保持打开');
    await page.mouse.move(popup.rect.left - 80, start.y);
    await assertClosedSoon('从弹窗移出到外部', await waitPopupGone(CLOSE_GRACE_MS + 800));
  }
  {
    // 4c) 从弹窗移到弹窗与列表块之间的缝里：不算离开；回到提交行保持同一个弹窗。
    const { start, popup, hash } = await openPopupOnRow(ROW_INDEX);
    const inside = { x: popup.rect.left + 30, y: start.y };
    await glide(start, inside, popup.tag);
    await page.waitForTimeout(CLOSE_GRACE_MS + 200);
    assert.equal((await popupState())?.tag, popup.tag, '停在弹窗内时保持打开');
    const seam = { x: popup.rect.right + 1, y: start.y };
    const hit = await pointHit(seam, hash);
    assert.equal(hit.insidePopup, false, '夹具前提：缝里的点不在弹窗内');
    assert.equal(hit.overRow, false, '夹具前提：缝里的点不在任何提交行上');
    await page.mouse.move(seam.x, seam.y);
    await page.waitForTimeout(IMMEDIATE_MS);
    assert.equal((await popupState())?.tag, popup.tag, '指针落在列表块与弹窗之间的缝里：弹窗保持');
    await page.mouse.move(start.x, start.y);
    await page.waitForTimeout(CLOSE_GRACE_MS + 200);
    assert.equal((await popupState())?.tag, popup.tag, '从缝回到提交行：同一个弹窗保持');
  }

  // 5) 快速扫过多行后移出列表：延迟打开前指针已不在行上，不在旧位置弹窗。
  {
    await page.mouse.move(4, 4);
    await page.waitForTimeout(SETTLE_MS);
    const rows = page.locator('[data-gp-commit]');
    const first = await rows.nth(12).boundingBox();
    const last = await rows.nth(17).boundingBox();
    await page.mouse.move(first.x + first.width * 0.75, first.y + first.height / 2);
    await glide(
      { x: first.x + first.width * 0.75, y: first.y + first.height / 2 },
      { x: last.x + last.width * 0.75, y: last.y + last.height / 2 },
      -1, { steps: 10, stepMs: 5 },
    );
    await page.mouse.move(last.x + last.width * 0.75, last.y + last.height + 200);
    await page.waitForTimeout(OPEN_DELAY_MS + 300);
    assert.equal(await popupState(), null, '快速扫过并移出后不应弹出');
  }

  assert.deepEqual(errors, []);
  console.log('PASS: 斜向弹窗两个角点越过上下相邻行时保持同一弹窗且区域内不计时、回到原行不闪烁、纵向浏览立即让位、移出列表块或弹窗立即关闭、缝里不关闭、快速扫过不误弹。');
} finally {
  await browser.close();
}
