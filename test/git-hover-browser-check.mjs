// Git 面板提交详情弹窗的鼠标移入行为（真实浏览器：Chromium / Edge）。
// 真实 index.html 骨架 + 真实样式 + 真实模块（清单懒装载 git 插件），只有服务端 git
// 接口是假数据；不启动会话、不触碰用户数据。
// 运行：node test/git-hover-browser-check.mjs
// 浏览器：PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指定已安装的 Chromium / Edge 可执行文件；
// 未指定时用 msedge 通道（PLAYWRIGHT_CHANNEL 可换通道）。
// 背景：沙箱测试（frontend-git-panel.test.js）只模拟单行上的人工事件序列，测不出
// 「指针越进相邻提交行 → 弹窗被立即关闭」这类真实命中与几何问题；此处用真实指针轨迹锁定。
// 同理，点击提交行后的悬停抑制依赖真实命中（重绘后浏览器重新通告指针下的行、文件清单
// 与提交行之间是否连续），也在真实浏览器里锁定。
// 可选：GIT_HOVER_SHOT_DIR 指向一个目录时，额外落弹窗截图（深 / 浅主题 + 长作者）
// 供人工复核版式；不影响断言。
// 版式断言（头行单行、统计行同字体、页脚缩写号紫色、页脚下方无多余留白）依赖真实
// 布局，沙箱测不出，也在本脚本里。
/* global window, document, getComputedStyle, MutationObserver, currentRuntimeAgentId: writable, focusedAgentId: writable, activeFeaturePanel: writable */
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

// 作者与邮箱都很长的一条：头行单行时被截断的必须是作者，不是时间。
const LONG_AUTHOR_INDEX = 11;
const LONG_AUTHOR = {
  author: 'Alexandrina Constantinescu-Szabo',
  authorEmail: 'alexandrina.constantinescu-szabo@very-long-example-domain.com',
};

function makeCommits() {
  const commits = [];
  let prev = null;
  SUBJECTS.forEach((subject, index) => {
    const fullHash = (index.toString(16).padStart(4, '0') + 'abcdef0123456789abcdef0123456789abcdef').slice(0, 40);
    const longAuthor = index === LONG_AUTHOR_INDEX;
    commits.push({
      hash: fullHash.slice(0, 12), fullHash,
      parents: prev ? [prev] : [],
      author: longAuthor ? LONG_AUTHOR.author : 'dev', authorEmail: longAuthor ? LONG_AUTHOR.authorEmail : 'dev@example.com',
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

  // 弹窗身份：每次创建打递增标记，用来断言「保持的是同一个弹窗」而非关掉后重开，
  // 以及「某个操作期间没有新建过弹窗」（即便开了又关、轮询没赶上）。
  await page.evaluate(() => {
    let seq = 0;
    const stamp = () => {
      const popup = document.getElementById('git-commit-hover');
      if (popup && !popup.__tag) popup.__tag = ++seq;
    };
    new MutationObserver(stamp).observe(document.body, { childList: true });
    stamp();
    window.__popupSeq = () => seq;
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

  // 0) 版式（真实布局，沙箱测不出）。一次量完再逐条报问题，一轮就能看清全部偏差。
  const measureLayout = () => page.evaluate(() => {
    const popup = document.getElementById('git-commit-hover');
    const el = (selector) => popup.querySelector(selector);
    const rect = (selector) => el(selector).getBoundingClientRect();
    const style = (selector) => getComputedStyle(el(selector));
    const probe = document.createElement('span'); // 把 --accent-text 解析成实际颜色
    probe.style.color = 'var(--accent-text)';
    popup.appendChild(probe);
    const accentColor = getComputedStyle(probe).color;
    probe.remove();
    const box = popup.getBoundingClientRect();
    const frame = getComputedStyle(popup);
    const author = el('.git-commit-hover-author');
    const time = el('.git-commit-hover-time');
    const stats = ['.git-commit-hover-file-count', '.git-num.is-add', '.git-num.is-del'];
    // 页脚下方留白：从页脚里最后一个有内容的元素的下缘量到卡片底边。不能量最后一个
    // 子元素——复制状态区为空时它就是最后一个子元素，自身的占位高度量不到。
    const lastContent = [...el('.git-commit-hover-foot').children].filter((node) => node.textContent.trim()).pop();
    return {
      authorHeight: author.offsetHeight,
      authorCenterY: rect('.git-commit-hover-author').top + author.offsetHeight / 2,
      timeCenterY: rect('.git-commit-hover-time').top + time.offsetHeight / 2,
      authorRight: rect('.git-commit-hover-author').right,
      timeLeft: rect('.git-commit-hover-time').left,
      timeRightGap: box.right - parseFloat(frame.borderRightWidth) - parseFloat(frame.paddingRight) - rect('.git-commit-hover-time').right,
      timeClipped: time.scrollWidth > time.clientWidth + 1,
      authorTruncated: author.scrollWidth > author.clientWidth + 1,
      authorBox: `「${author.textContent}」scrollWidth=${author.scrollWidth} clientWidth=${author.clientWidth} height=${author.offsetHeight}`,
      timeText: time.textContent,
      authorTitle: author.getAttribute('title') || '',
      statsTops: stats.map((selector) => rect(selector).top),
      statsFamilies: stats.map((selector) => style(selector).fontFamily),
      hashText: el('.git-commit-hover-hash').textContent,
      hashColor: style('.git-commit-hover-hash').color,
      accentColor,
      belowFooter: box.bottom - lastContent.getBoundingClientRect().bottom,
      bottomFrame: parseFloat(frame.borderBottomWidth) + parseFloat(frame.paddingBottom),
      width: box.width,
    };
  });
  // 头行单行的承诺：作者与邮箱只占一行（过长则省略号截断），时间在同一行、靠右、不截断。
  // 不能只比中心点：作者折成多行时，头行的垂直居中会让两者的中心点仍然重合，所以另查作者高度。
  const headRowProblems = (m, { truncated }) => {
    const problems = [];
    if (m.authorHeight > 24) problems.push(`作者与邮箱折成了多行（${m.authorBox}）`);
    if (Math.abs(m.authorCenterY - m.timeCenterY) > 2) problems.push(`时间不在作者那一行（作者中心 y=${m.authorCenterY.toFixed(1)}，时间中心 y=${m.timeCenterY.toFixed(1)}）`);
    if (m.timeLeft < m.authorRight) problems.push(`时间与作者重叠（作者右缘 ${m.authorRight.toFixed(1)}，时间左缘 ${m.timeLeft.toFixed(1)}）`);
    if (Math.abs(m.timeRightGap) > 1) problems.push(`时间没有靠卡片右缘（差 ${m.timeRightGap.toFixed(1)}px）`);
    if (m.timeClipped) problems.push(`时间被截断（「${m.timeText}」）`);
    if (m.authorTruncated !== truncated) problems.push(`${truncated ? '作者与邮箱很长却没有省略号截断' : '作者与邮箱不长却被截断'}（${m.authorBox}）`);
    return problems;
  };
  const layoutProblems = []; // 两个场景的问题合并后一次断言：一轮就能看到全部偏差
  {
    await openPopupOnRow(ROW_INDEX);
    await page.waitForSelector('#git-commit-hover .git-num.is-add');
    const m = await measureLayout();
    layoutProblems.push(...headRowProblems(m, { truncated: false }));
    if (new Set(m.statsFamilies).size !== 1) layoutProblems.push('统计行「N 个文件变更 / 新增 / 删除」字体不一致：' + m.statsFamilies.join(' | '));
    if (!m.statsTops.every((top) => Math.abs(top - m.statsTops[0]) <= 1)) layoutProblems.push('统计行三项顶边不对齐：' + m.statsTops.map((top) => top.toFixed(1)).join(', '));
    if (!/^[0-9a-f]{12}$/.test(m.hashText)) layoutProblems.push(`页脚应显示 12 位缩写提交号，实际「${m.hashText}」`);
    if (m.hashColor !== m.accentColor) layoutProblems.push(`页脚提交号应为紫色强调色 --accent-text（${m.accentColor}），实际 ${m.hashColor}`);
    if (m.belowFooter > m.bottomFrame + 1) layoutProblems.push(`页脚下方留白过多：页脚最后一个有内容的元素到卡片底边 ${m.belowFooter.toFixed(1)}px，卡片内边距加边框只有 ${m.bottomFrame}px`);
    console.log(`layout: card width ${m.width}px, time "${m.timeText}", hash ${m.hashText} ${m.hashColor}`);
  }
  {
    await openPopupOnRow(LONG_AUTHOR_INDEX);
    const m = await measureLayout();
    layoutProblems.push(...headRowProblems(m, { truncated: true }));
    const expectedTitle = `${LONG_AUTHOR.author} <${LONG_AUTHOR.authorEmail}>`;
    if (m.authorTitle !== expectedTitle) layoutProblems.push(`作者与邮箱被截断时提示里应有完整内容：期望「${expectedTitle}」，实际「${m.authorTitle}」`);
  }
  assert.deepEqual(layoutProblems, [], '弹窗版式');

  // 0b) 可选截图（人工复核版式用，不断言外观）：弹窗连同四周 16px。
  if (process.env.GIT_HOVER_SHOT_DIR) {
    await fs.mkdir(process.env.GIT_HOVER_SHOT_DIR, { recursive: true });
    const shotClip = (rect) => ({
      x: Math.max(0, rect.left - 16), y: Math.max(0, rect.top - 16),
      width: rect.right - rect.left + 32, height: rect.bottom - rect.top + 32,
    });
    const { popup } = await openPopupOnRow(ROW_INDEX);
    const clip = shotClip(popup.rect);
    await page.screenshot({ path: `${process.env.GIT_HOVER_SHOT_DIR}/git-hover-dark.png`, clip });
    const theme = await page.evaluate(() => document.body.dataset.theme);
    await page.evaluate(() => { document.body.dataset.theme = 'light'; });
    await page.screenshot({ path: `${process.env.GIT_HOVER_SHOT_DIR}/git-hover-light.png`, clip });
    await page.evaluate((value) => { document.body.dataset.theme = value; }, theme);
    const long = await openPopupOnRow(LONG_AUTHOR_INDEX);
    await page.screenshot({ path: `${process.env.GIT_HOVER_SHOT_DIR}/git-hover-dark-long-author.png`, clip: shotClip(long.popup.rect) });
    await page.mouse.move(4, 4);
    await page.waitForTimeout(SETTLE_MS);
  }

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
    // 停驻点 = 连线上相邻行的行中心：已离开当前行、落在相邻行上，且尚未到达弹窗。
    // 不用固定比例：卡片高度变化会改变角点位置，固定比例可能还没走出当前行。
    const direction = Math.sign(target.y - start.y);
    const neighbor = await page.locator('[data-gp-commit]').nth(index + direction).boundingBox();
    const waypointY = neighbor.y + neighbor.height / 2;
    const reach = (waypointY - start.y) / (target.y - start.y);
    assert.ok(reach > 0 && reach < 1, `夹具前提：相邻行的行中心落在起点到弹窗角点的连线上（比例 ${reach.toFixed(2)}）`);
    const waypoint = { x: start.x + (target.x - start.x) * reach, y: waypointY };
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

  // 6) 点击提交行后的悬停抑制：点击提交行展开 → 弹窗立即关闭，按下到松开之间也不新开
  //    一张；指针留在条目区域（提交行 + 其下展开的文件清单）内移动、重绘后浏览器重新
  //    通告指针下的行，都不重新计时。抑制只作用于被点击的那一条：移到别的行照常打开；
  //    移出条目区域再回到该行，才按延迟重新打开。折叠那次点击同样如此：已打开的弹窗
  //    立即关闭，光标移出该行再进入才重新打开。
  {
    const { start } = await openPopupOnRow(ROW_INDEX);
    const seqBefore = await page.evaluate(() => window.__popupSeq());
    await page.mouse.click(start.x, start.y);
    await assertClosedSoon('展开条目', await waitPopupGone(CLOSE_GRACE_MS + 800));
    assert.equal(await page.evaluate(() => window.__popupSeq()), seqBefore, '展开点击的按下与松开之间不新开弹窗（不闪烁）');
    const row = page.locator('[data-gp-commit]').nth(ROW_INDEX);
    const expandedHash = (await row.getAttribute('data-gp-commit')).slice(0, 4);
    assert.ok((await row.getAttribute('class')).includes('is-expanded'), '夹具前提：该条目已展开');
    const files = await row.locator('xpath=following-sibling::*[1]').boundingBox();
    const rowBox = await row.boundingBox();
    assert.ok(files && files.y < rowBox.y + rowBox.height + 2, '夹具前提：展开的文件清单紧随提交行之下');

    let at = start;
    const drift = async (to, steps = 10) => { // 只移动指针，不看弹窗
      for (let step = 1; step <= steps; step++) {
        await page.mouse.move(at.x + (to.x - at.x) * step / steps, at.y + (to.y - at.y) * step / steps);
        await page.waitForTimeout(15);
      }
      at = to;
    };
    const assertStaysClosed = async (what) => {
      await page.waitForTimeout(OPEN_DELAY_MS + 400); // 超过打开延迟仍未出现 = 没有在计时
      assert.equal(await popupState(), null, what);
    };
    await assertStaysClosed('展开后指针留在提交行上：弹窗保持关闭');
    const inFileList = { x: start.x, y: files.y + Math.min(files.height / 2, 30) };
    await drift(inFileList);
    assert.equal((await pointHit(inFileList, expandedHash)).overRow, false, '夹具前提：指针已在文件清单上');
    await assertStaysClosed('在展开的文件清单内停留：弹窗保持关闭');
    await drift(start);
    await assertStaysClosed('从文件清单回到提交行（未离开条目区域）：弹窗保持关闭');

    const next = page.locator('[data-gp-commit]').nth(ROW_INDEX + 1);
    const nextHash = (await next.getAttribute('data-gp-commit')).slice(0, 4);
    const nextBox = await next.boundingBox();
    await drift({ x: nextBox.x + nextBox.width * 0.75, y: nextBox.y + nextBox.height / 2 });
    let state = null;
    for (const deadline = Date.now() + OPEN_DELAY_MS + 1000; Date.now() < deadline;) {
      state = await popupState();
      if (state?.row === nextHash) break;
      await page.waitForTimeout(30);
    }
    assert.equal(state?.row, nextHash, '抑制只作用于被展开的条目：相邻行照常按延迟打开');
    await drift(start);
    for (const deadline = Date.now() + OPEN_DELAY_MS + 1000; Date.now() < deadline;) {
      state = await popupState();
      if (state?.row === expandedHash) break;
      await page.waitForTimeout(30);
    }
    assert.equal(state?.row, expandedHash, '移出条目区域后重新进入：按延迟重新打开');

    // 折叠那次点击同样不再弹出：已打开的弹窗立即关闭，按下到松开之间不新开一张；
    // 光标留在行上不再出现，移出该行再进入才按延迟重新打开。
    const seqOpen = await page.evaluate(() => window.__popupSeq());
    await page.mouse.click(start.x, start.y);
    await assertClosedSoon('折叠条目', await waitPopupGone(CLOSE_GRACE_MS + 800));
    assert.equal(await page.evaluate(() => window.__popupSeq()), seqOpen, '折叠点击的按下与松开之间不新开弹窗（不闪烁）');
    assert.ok(!(await row.getAttribute('class')).includes('is-expanded'), '夹具前提：该条目已折叠');
    await assertStaysClosed('折叠后光标留在提交行上：弹窗保持关闭');
    await drift({ x: VIEWPORT.width - 2, y: start.y }, 6); // 移出面板
    await drift(start, 6);
    for (const deadline = Date.now() + OPEN_DELAY_MS + 1000; Date.now() < deadline;) {
      state = await popupState();
      if (state?.row === expandedHash) break;
      await page.waitForTimeout(30);
    }
    assert.equal(state?.row, expandedHash, '折叠后光标移出再进入：按延迟重新打开');
  }

  assert.deepEqual(errors, []);
  console.log('PASS: 头行单行（时间不截断、作者与邮箱较长时省略号截断）、统计行同字体、页脚缩写提交号为紫色且下方无多余留白；斜向弹窗两个角点越过上下相邻行时保持同一弹窗且区域内不计时、回到原行不闪烁、纵向浏览立即让位、移出列表块或弹窗立即关闭、缝里不关闭、快速扫过不误弹、点击提交行（展开或折叠）后弹窗立即关闭且光标移出条目区域前不再悬停打开。');
} finally {
  await browser.close();
}
