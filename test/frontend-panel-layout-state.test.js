/**
 * 右栏布局状态（panel-layout-state，ADR-0067）单元测试。
 *
 * 装载路线：真实 ESM import（globalThis.window 预置为普通对象，模块相只读一次
 * localStorage），每个用例用唯一 query 绕开模块缓存；afterEach 恢复全局。
 * 覆盖九组：页面记录、无缝、环境约束不写记录（含窗口级「空间不足」）、
 * 显式动作写记录与摘除清记录、身份粘滞与提升、刷新种子、镜像、宽度、
 * 呈现重入，外加「放得下」的唯一规则 planPanelFit。
 *
 * 页面身份来自 panel-instance-identity 的 window 桥（currentConversationScope
 * 读 getCurrentHostAgentRecord / getCurrentSessionViewIdentity /
 * currentRuntimeAgentId / getThreadForSession），用例用桩布置这些事实。
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const realWindow = globalThis.window;

afterEach(() => {
  globalThis.window = realWindow;
});

let caseSeq = 0;

/**
 * 装载一份独立的状态模块，并返回驱动它的小工具。
 * @param {object} [options]
 * @param {object} [options.widthStore] localStorage 初值（键 agentdev-feature-panel-width）
 * @param {object} [options.panels] 面板注册表（id → truthy 表示存在）
 */
async function loadState({ widthStore = {}, panels = null, noStorage = false } = {}) {
  const kv = new Map(Object.entries(widthStore));
  const storageCalls = { set: [], get: [] };
  const localStorage = noStorage ? undefined : {
    getItem(key) {
      storageCalls.get.push(key);
      return kv.has(key) ? kv.get(key) : null;
    },
    setItem(key, value) {
      storageCalls.set.push({ key, value: String(value) });
      kv.set(key, String(value));
    },
    removeItem(key) { kv.delete(key); },
  };
  const win = {
    KernelState: { claim() {} },
    localStorage,
    // 视图身份默认：编程小助手对话页，无线程（按会话）
    focusedAgentId: 'ph',
    currentRuntimeAgentId: 'runtime-1',
    getCurrentHostAgentRecord: () => ({ id: win.focusedAgentId }),
    getCurrentSessionViewIdentity: () => ({ agentId: win.focusedAgentId, sessionId: win.sessionId }),
    sessionId: 's1',
    getThreadForSession: () => win.thread,
    thread: null,
  };
  if (panels) {
    win.ClawPanels = { get: (id) => (panels[id] ? { id } : null) };
  }
  globalThis.window = win;
  // 投影的真相在 render-entry-state 的模块活绑定里（生产环境经 KernelState 桥
  // 暴露成 window 访问器）。这里装一个同语义的访问器，并把它复位——该模块不带
  // query、在用例间共享实例，不复位会把上一个用例的投影带过来。
  const renderEntry = await import('../public/src/modules/render-entry-state.js');
  renderEntry.setActiveFeaturePanel(null);
  Object.defineProperty(win, 'activeFeaturePanel', {
    get: () => renderEntry.activeFeaturePanel,
    configurable: true,
  });
  const mod = await import(`../public/src/modules/panel-layout-state.js?case=${++caseSeq}`);
  const presentCalls = [];
  mod.setPanelPresenter((args) => presentCalls.push(args));
  const mirror = [];
  mod.setOpenPageSink((page) => mirror.push(page));
  return {
    mod,
    win,
    kv,
    storageCalls,
    presentCalls,
    mirror,
    /** 切到一个对话页面（agentId + sessionId，可选线程）。 */
    enterChat({ agentId = 'ph', sessionId = 's1', thread = null, available = ['files', 'logs', 'git'] } = {}) {
      win.focusedAgentId = agentId;
      win.sessionId = sessionId;
      win.thread = thread;
      return mod.syncPanelToView({
        agentId,
        surface: 'chat',
        availablePanelIds: new Set(available),
      });
    },
    /** 切到一个工作空间页面。 */
    enterWorkspace({ agentId = 'ph', available = ['files', 'logs', 'git'] } = {}) {
      win.focusedAgentId = agentId;
      return mod.syncPanelToView({
        agentId,
        surface: 'workspace',
        availablePanelIds: new Set(available),
      });
    },
  };
}

// ── 1. 页面记录：每个页面一条 ──────────────────────────────────────

test('两个对话各自开各自的面板，来回切换投影正确', async () => {
  const s = await loadState();
  const { mod, win } = s;

  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  assert.equal(win.activeFeaturePanel, 'files');

  s.enterChat({ sessionId: 's2' });
  assert.equal(win.activeFeaturePanel, null, 's2 从未开过面板 → 关闭（不带过去）');
  mod.setPanelForCurrentPage('logs');
  assert.equal(win.activeFeaturePanel, 'logs');

  s.enterChat({ sessionId: 's1' });
  assert.equal(win.activeFeaturePanel, 'files', '回到 s1 恢复它自己的面板');
  s.enterChat({ sessionId: 's2' });
  assert.equal(win.activeFeaturePanel, 'logs', '回到 s2 恢复它自己的面板');
});

test('工作空间首页页面与对话页面互不影响', async () => {
  const s = await loadState();
  const { mod, win } = s;

  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  s.enterWorkspace();
  assert.equal(win.activeFeaturePanel, null, '工作空间页面没有记录 → 关闭');

  mod.setPanelForCurrentPage('git');
  s.enterChat({ sessionId: 's1' });
  assert.equal(win.activeFeaturePanel, 'files', '对话页面记录不受工作空间页面影响');
  s.enterWorkspace();
  assert.equal(win.activeFeaturePanel, 'git', '工作空间页面记录独立保存');
});

test('从未打开过面板的对话默认关闭右栏', async () => {
  const s = await loadState();
  s.enterChat({ sessionId: 'fresh' });
  assert.equal(s.win.activeFeaturePanel, null);
});

// ── 2. 无缝：一次对账完成切换 ──────────────────────────────────────

test('无缝：对账一次调用就从 A 页面的状态到 B 页面的状态，中间不产生空投影', async () => {
  const s = await loadState();
  const { mod, win, presentCalls } = s;

  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  s.enterChat({ sessionId: 's2' });
  mod.setPanelForCurrentPage('logs');
  presentCalls.length = 0;

  // 从 s2（logs）到 s1（files）：单次对账结束就位，没有 null 中间态
  const result = s.enterChat({ sessionId: 's1' });
  assert.equal(result.changed, true);
  assert.equal(win.activeFeaturePanel, 'files');
  assert.equal(presentCalls.length, 1, '呈现只被调一次（无「先关闭再打开」）');
  assert.equal(presentCalls[0].userAction, false, '页面切换不是用户动作');
});

test('两页面打开同一面板时切换只替换内容（投影值不变）', async () => {
  const s = await loadState();
  const { mod, win, presentCalls } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  s.enterChat({ sessionId: 's2' });
  mod.setPanelForCurrentPage('files');
  presentCalls.length = 0;
  const result = s.enterChat({ sessionId: 's1' });
  assert.equal(result.changed, false, '投影仍是 files（容器保持展开，不收起）');
  assert.equal(win.activeFeaturePanel, 'files');
  // 容器不收起、也不重开，只是正文按新页面的实例重算：呈现一次，带到达语义
  assert.equal(presentCalls.length, 1, '到达页面且投影不变时仍呈现一次');
  assert.equal(presentCalls[0].arrived, true, '呈现方据此只换内容，不发 onClose/onOpen');
});

// ── 3. 环境约束只影响投影，不写记录 ────────────────────────────────

test('面板在当前视图不可用：投影为空但记录仍在，恢复可用后自动打开', async () => {
  const s = await loadState({ panels: { files: true, logs: true } });
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  assert.equal(win.activeFeaturePanel, 'files');

  // 切到仅对话页面板不可用的工作空间页面：该页面没有记录，s1 的记录原样保留
  s.enterWorkspace();
  assert.equal(win.activeFeaturePanel, null);

  // 回到 s1，但面板暂不可用（如插件装载中）
  s.enterChat({ sessionId: 's1', available: ['logs'] });
  assert.equal(win.activeFeaturePanel, null, '不可用的面板不投影');
  // 记录仍在：恢复可用后自动回到打开
  s.enterChat({ sessionId: 's1', available: ['files', 'logs'] });
  assert.equal(win.activeFeaturePanel, 'files');
});

test('呈现配置隐藏了正在显示的面板：投影收起，取消隐藏后回到打开', async () => {
  const s = await loadState({ panels: { files: true } });
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');

  mod.setPresentationHidden(new Set(['files']));
  assert.equal(win.activeFeaturePanel, null, '被呈现配置隐藏 → 收起');
  mod.setPresentationHidden(new Set());
  assert.equal(win.activeFeaturePanel, 'files', '重新显示 → 按页面记录恢复');
});

test('空间不足：任何页面都不投影、记录保留，换页不解除，解除后当前页面恢复', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  s.enterChat({ sessionId: 's2' });
  mod.setPanelForCurrentPage('logs');
  s.enterChat({ sessionId: 's1' });

  const blocked = mod.setSpaceBlocked(true);
  assert.equal(win.activeFeaturePanel, null, '空间不足 → 收起');
  assert.equal(blocked.changed, true, '标记翻转时对账有一次变化');
  assert.equal(mod.setSpaceBlocked(true).changed, false, '值没变 → 不再对账');

  // 换到另一个开着面板的页面：仍不投影（空间不足是窗口级的，不是页面属性）
  s.enterChat({ sessionId: 's2' });
  assert.equal(win.activeFeaturePanel, null, '空间不足期间任何页面都不投影');
  s.enterChat({ sessionId: 's1' });
  assert.equal(win.activeFeaturePanel, null, '到达页面不解除「空间不足」');

  // 解除：当前页面按自己的记录恢复，其他页面的记录也在
  mod.setSpaceBlocked(false);
  assert.equal(win.activeFeaturePanel, 'files', '解除后当前页面按记录恢复');
  s.enterChat({ sessionId: 's2' });
  assert.equal(win.activeFeaturePanel, 'logs', '其他页面的记录未被环境约束改写');
});

test('显式开关先清掉「空间不足」再照常写记录', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  mod.setSpaceBlocked(true);
  assert.equal(win.activeFeaturePanel, null);

  mod.setPanelForCurrentPage('logs');
  assert.equal(win.activeFeaturePanel, 'logs', '用户显式打开 = 按标准级联重新评估');
});

// ── 3b. 「放得下」的唯一规则：planPanelFit（纯计算）──────────────────

const FIT = { centralMinWidth: 480, chromeWidth: 56, panelMinWidth: 400 };

/** 计划的中央区宽度（执行计划后的几何事实）。 */
function centralAfter({ innerWidth, sidebarOccupied = 0 }, plan) {
  const sidebar = plan.collapseSidebar ? 0 : sidebarOccupied;
  return innerWidth - sidebar - plan.panelWidth - FIT.chromeWidth;
}

async function loadFit() {
  const s = await loadState();
  return (input) => s.mod.planPanelFit({ ...FIT, ...input });
}

test('planPanelFit：空间够不动作', async () => {
  const planPanelFit = await loadFit();
  const input = { innerWidth: 1600, sidebarOccupied: 284, sidebarCollapsible: true, panelWidth: 460 };
  assert.deepEqual(planPanelFit(input), { collapseSidebar: false, panelWidth: 460 });
});

test('planPanelFit：只需收左栏', async () => {
  const planPanelFit = await loadFit();
  const input = { innerWidth: 1000, sidebarOccupied: 284, sidebarCollapsible: true, panelWidth: 460 };
  const plan = planPanelFit(input);
  assert.deepEqual(plan, { collapseSidebar: true, panelWidth: 460 });
  assert.ok(centralAfter(input, plan) >= FIT.centralMinWidth);
});

test('planPanelFit：收左栏 + 收窄右栏', async () => {
  const planPanelFit = await loadFit();
  const input = { innerWidth: 940, sidebarOccupied: 284, sidebarCollapsible: true, panelWidth: 460 };
  const plan = planPanelFit(input);
  assert.deepEqual(plan, { collapseSidebar: true, panelWidth: 404 });
  assert.ok(centralAfter(input, plan) >= FIT.centralMinWidth);
});

test('planPanelFit：左栏已收起时只收窄右栏', async () => {
  const planPanelFit = await loadFit();
  const input = { innerWidth: 950, sidebarOccupied: 0, sidebarCollapsible: true, panelWidth: 460 };
  const plan = planPanelFit(input);
  assert.deepEqual(plan, { collapseSidebar: false, panelWidth: 414 });
  assert.ok(centralAfter(input, plan) >= FIT.centralMinWidth);
});

test('planPanelFit：收到下限正好放下', async () => {
  const planPanelFit = await loadFit();
  const input = { innerWidth: 936, sidebarOccupied: 0, sidebarCollapsible: true, panelWidth: 460 };
  const plan = planPanelFit(input);
  assert.deepEqual(plan, { collapseSidebar: false, panelWidth: 400 }, '收到下限即恰好满足');
  assert.equal(centralAfter(input, plan), FIT.centralMinWidth);
});

test('planPanelFit：左栏不可收且放不下 → null', async () => {
  const planPanelFit = await loadFit();
  assert.equal(planPanelFit({
    innerWidth: 880, sidebarOccupied: 284, sidebarCollapsible: false, panelWidth: 460,
  }), null);
});

test('planPanelFit：收到下限仍放不下 → null', async () => {
  const planPanelFit = await loadFit();
  assert.equal(planPanelFit({
    innerWidth: 900, sidebarOccupied: 0, sidebarCollapsible: true, panelWidth: 460,
  }), null);
});

test('panelMinWidthForWindow：窄窗口下限放宽到 300，其余 400', async () => {
  const s = await loadState();
  assert.equal(s.mod.panelMinWidthForWindow(1100), 300, '边界含 1100');
  assert.equal(s.mod.panelMinWidthForWindow(800), 300);
  assert.equal(s.mod.panelMinWidthForWindow(1101), 400);
  assert.equal(s.mod.panelMinWidthForWindow(1600), 400);
  assert.equal(s.mod.PANEL_WIDTH_MIN, 300);
  assert.equal(s.mod.PANEL_WIDTH_MAX, 750);
});

test('注册表里不存在的面板不投影（声明缺席）', async () => {
  const s = await loadState({ panels: { logs: true } });
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1', available: ['files', 'logs'] });
  mod.setPanelForCurrentPage('files');
  assert.equal(win.activeFeaturePanel, null, '注册表没有该面板 → 不投影');
});

// ── 4. 显式动作写记录、摘除清记录 ──────────────────────────────────

test('点击关闭写记录：回到该页面时保持关闭', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  mod.setPanelForCurrentPage(null); // 点击关闭
  assert.equal(win.activeFeaturePanel, null);
  s.enterChat({ sessionId: 's2' });
  s.enterChat({ sessionId: 's1' });
  assert.equal(win.activeFeaturePanel, null, '关闭是用户的明确决定，记录为空');
});

test('面板摘除清掉指向它的记录（无工作空间参数 → 全部页面）', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  s.enterChat({ sessionId: 's2' });
  mod.setPanelForCurrentPage('files');
  s.enterChat({ sessionId: 's1' });

  mod.clearPanelRecordsOf('files');
  assert.equal(win.activeFeaturePanel, null, '当前页面的记录被清 → 收起');
  s.enterChat({ sessionId: 's2' });
  assert.equal(win.activeFeaturePanel, null, '其他页面的记录也清了');
});

test('面板摘除带工作空间：只清该工作空间的记录', async () => {
  const s = await loadState();
  const { mod, win } = s;
  // 编程小助手的 s1 打开 files
  s.enterChat({ agentId: 'ph', sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  // coder 的对话也打开同名面板
  s.enterChat({ agentId: 'coder', sessionId: 'c1' });
  mod.setPanelForCurrentPage('files');
  assert.equal(win.activeFeaturePanel, 'files');

  mod.clearPanelRecordsOf('files', 'coder');
  assert.equal(win.activeFeaturePanel, null, 'coder 的记录被清 → 收起');
  s.enterChat({ agentId: 'ph', sessionId: 's1' });
  assert.equal(win.activeFeaturePanel, 'files', 'ph 的记录不受影响');
});

// ── 5. 身份粘滞与提升 ─────────────────────────────────────────────

test('身份粘滞：线程索引迟到后页面键迁到线程键，同一条记录不丢', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1', thread: null });
  mod.setPanelForCurrentPage('files');
  assert.equal(win.activeFeaturePanel, 'files');

  // 线程索引到达（同一会话，现在有线程号）：页面对象原地升级，记录迁到线程键
  s.enterChat({ sessionId: 's1', thread: { threadId: 't1' } });
  assert.equal(win.activeFeaturePanel, 'files', '升级后仍按同一条记录打开');

  // 离开再按线程键回来仍命中
  s.enterChat({ sessionId: 's9' });
  s.enterChat({ sessionId: 's1', thread: { threadId: 't1' } });
  assert.equal(win.activeFeaturePanel, 'files');
});

test('提升时目标线程键已有记录：保留目标记录', async () => {
  const s = await loadState();
  const { mod, win } = s;
  // 先按线程键建立一个页面（模拟另一代同线程的会话）
  s.enterChat({ sessionId: 's-thread', thread: { threadId: 't1' } });
  mod.setPanelForCurrentPage('logs');
  // 再按会话键进入同一线程（线程索引迟到）：记录迁到线程键，目标已有记录 → 保留目标
  s.enterChat({ sessionId: 's-early', thread: null });
  mod.setPanelForCurrentPage('files');
  s.enterChat({ sessionId: 's-early', thread: { threadId: 't1' } });
  assert.equal(win.activeFeaturePanel, 'logs', '线程键上已有记录，按它打开');
});

// ── 6. 刷新种子 ───────────────────────────────────────────────────

test('种子：启动落点应用一次，之后离开作废', async () => {
  const s = await loadState();
  const { mod, win } = s;
  // 启动落点：s1
  s.enterChat({ sessionId: 's1' });
  // 布局记录取回：本空间最后到达的页面正是 s1，当时打开 files
  mod.onLayoutLoaded({ page: 'session:ph:s1', panel: 'files' }, 'ph');
  assert.equal(win.activeFeaturePanel, 'files', '启动落点应用种子');

  // 再次加载同一记录：已应用过，不重复写
  s.enterChat({ sessionId: 's2' });
  mod.onLayoutLoaded({ page: 'session:ph:s1', panel: 'files' }, 'ph');
  assert.equal(win.activeFeaturePanel, null, '种子已用于启动落点，其他页面只读内存记录');
});

test('种子：page 与当前页面不匹配时不应用', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.onLayoutLoaded({ page: 'session:ph:other', panel: 'files' }, 'ph');
  assert.equal(win.activeFeaturePanel, null, 'page 不匹配 → 保持关闭');
});

test('种子：内存已有该页面的记录时不覆盖', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('logs');
  mod.onLayoutLoaded({ page: 'session:ph:s1', panel: 'files' }, 'ph');
  assert.equal(win.activeFeaturePanel, 'logs', '内存记录优先于种子');
});

test('种子：别的空间的种子不应用', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ agentId: 'ph', sessionId: 's1' });
  mod.onLayoutLoaded({ page: 'session:coder:c1', panel: 'files' }, 'coder');
  assert.equal(win.activeFeaturePanel, null, '种子的工作空间与当前页面不同 → 不应用');
});

test('种子：panel 为空只标记已应用，不打开面板', async () => {
  const s = await loadState();
  const { mod, win } = s;
  s.enterChat({ sessionId: 's1' });
  mod.onLayoutLoaded({ page: 'session:ph:s1', panel: null }, 'ph');
  assert.equal(win.activeFeaturePanel, null);
});

test('种子：先按工作空间、后细化到对话仍算同一启动落点', async () => {
  const s = await loadState();
  const { mod, win } = s;
  // 首屏先落在工作空间页面（没有会话身份）
  s.enterWorkspace({ agentId: 'ph' });
  // 布局记录随后到达，种子指向对话页面（页面键不同，但同一工作空间）
  mod.onLayoutLoaded({ page: 'session:ph:s1', panel: 'files' }, 'ph');
  assert.equal(win.activeFeaturePanel, null, 'page 与工作空间页面键不匹配 → 不应用');
  // 进入对话页面：仍算启动落点（工作空间相同），种子此时匹配
  s.enterChat({ sessionId: 's1' });
  assert.equal(win.activeFeaturePanel, 'files', '细化到对话后种子仍可应用一次');
});
test('种子：启动落点是工作空间页面时，跨工作空间到达对话不算细化（种子作废）', async () => {
  const s = await loadState();
  const { mod, win } = s;
  // 启动落点：工作空间 ph 的页面
  s.enterWorkspace({ agentId: 'ph' });
  // 启动落点自己的布局取回，镜像是空的：没有可应用的种子，名额未被消耗
  mod.onLayoutLoaded(null, 'ph');
  assert.equal(win.activeFeaturePanel, null, '启动落点本来就没有打开的面板');

  // 用户从首页主动点开另一个工作空间（coder）的对话：该空间布局随后取回，
  // 镜子里正是这次到达的对话加面板
  s.enterChat({ agentId: 'coder', sessionId: 'c1' });
  mod.onLayoutLoaded({ page: 'session:coder:c1', panel: 'files' }, 'coder');
  assert.equal(win.activeFeaturePanel, null,
    '跨工作空间到达不是细化——启动落点已离开，种子作废，不得迟到展开');
});

// ── 7. 镜像 ───────────────────────────────────────────────────────

test('镜像：到达页面与开关时经 sink 收到 { page, panel }，同值不重复', async () => {
  const s = await loadState();
  const { mod, mirror } = s;
  s.enterChat({ sessionId: 's1' });
  assert.deepEqual(mirror.at(-1), { page: 'session:ph:s1', panel: null }, '到达页面即镜像');

  mod.setPanelForCurrentPage('files');
  assert.deepEqual(mirror.at(-1), { page: 'session:ph:s1', panel: 'files' });
  const count = mirror.length;
  mod.syncPanelToView();
  assert.equal(mirror.length, count, '同值不重复写镜像');

  s.enterChat({ sessionId: 's2' });
  assert.deepEqual(mirror.at(-1), { page: 'session:ph:s2', panel: null }, '换页立即镜像新页面');
});

test('镜像：布局加载后重申一次（即使值未变）', async () => {
  const s = await loadState();
  const { mod, mirror } = s;
  s.enterChat({ sessionId: 's1' });
  mod.setPanelForCurrentPage('files');
  const count = mirror.length;
  mod.onLayoutLoaded({ page: 'session:ph:s1', panel: 'files' }, 'ph');
  assert.equal(mirror.length, count + 1, '加载完成后强制重申当前页面的镜像');
  assert.deepEqual(mirror.at(-1), { page: 'session:ph:s1', panel: 'files' });
});

test('镜像：播种出来的记录同样写出镜像', async () => {
  const s = await loadState();
  const { mod, mirror } = s;
  s.enterChat({ sessionId: 's1' });
  mod.onLayoutLoaded({ page: 'session:ph:s1', panel: 'files' }, 'ph');
  assert.deepEqual(mirror.at(-1), { page: 'session:ph:s1', panel: 'files' });
});

// ── 8. 宽度 ───────────────────────────────────────────────────────

test('宽度：默认 460；set 只改内存，persist 才落盘', async () => {
  const s = await loadState();
  const { mod, storageCalls } = s;
  assert.equal(mod.getFeaturePanelWidth(), 460);
  mod.setFeaturePanelWidth(560);
  assert.equal(mod.getFeaturePanelWidth(), 560);
  assert.equal(storageCalls.set.length, 0, 'set 不落盘');
  mod.persistFeaturePanelWidth();
  assert.deepEqual(storageCalls.set, [{ key: 'agentdev-feature-panel-width', value: '560' }]);
});

test('宽度：从浏览器本地读回并采用', async () => {
  const s = await loadState({ widthStore: { 'agentdev-feature-panel-width': '620' } });
  assert.equal(s.mod.getFeaturePanelWidth(), 620);
});

test('宽度：越界与非法值回 460', async () => {
  for (const raw of ['200', '1000', 'abc', '', 'NaN', '-5']) {
    const s = await loadState({ widthStore: { 'agentdev-feature-panel-width': raw } });
    assert.equal(s.mod.getFeaturePanelWidth(), 460, `${JSON.stringify(raw)} 不是 300–750 的有限数`);
  }
  const boundary = await loadState({ widthStore: { 'agentdev-feature-panel-width': '300' } });
  assert.equal(boundary.mod.getFeaturePanelWidth(), 300, '下界含');
});

test('宽度：没有 localStorage 时不抛错，落盘静默跳过', async () => {
  const s = await loadState({ noStorage: true });
  assert.equal(s.mod.getFeaturePanelWidth(), 460);
  assert.doesNotThrow(() => {
    s.mod.setFeaturePanelWidth(500);
    s.mod.persistFeaturePanelWidth();
  });
  assert.equal(s.mod.getFeaturePanelWidth(), 500);
});

// ── 9. 呈现重入 ───────────────────────────────────────────────────

test('呈现重入：presenter 内再次对账不重入，退出后补调一次且以最终投影为准', async () => {
  const s = await loadState();
  const { mod, win, presentCalls } = s;
  s.enterChat({ sessionId: 's1' });

  // presenter 第一次被调用时改记录并再次触发对账（模拟呈现期间的环境变化）
  let reentered = false;
  mod.setPanelPresenter((args) => {
    presentCalls.push({ ...args, active: win.activeFeaturePanel });
    if (!reentered) {
      reentered = true;
      mod.setPanelForCurrentPage('logs');
    }
  });

  mod.setPanelForCurrentPage('files');
  assert.equal(win.activeFeaturePanel, 'logs', '最终投影是呈现期间写入的记录');
  assert.equal(presentCalls.length, 2, '重入被折叠成一次补调');
  assert.equal(presentCalls[0].active, 'files', '首次呈现看到 files');
  assert.equal(presentCalls[1].active, 'logs', '补调以最终投影为准');
  assert.equal(presentCalls[1].userAction, false, '补调不重复用户动作的锚定');
});

// ── 边界：没有当前页面 ─────────────────────────────────────────────

test('没有聚焦工作空间时投影为空，显式开关是 no-op', async () => {
  const s = await loadState();
  const { mod, win } = s;
  const result = mod.syncPanelToView({ agentId: null, surface: 'workspace', availablePanelIds: new Set() });
  assert.equal(result.active, null);
  assert.equal(mod.setPanelForCurrentPage('files'), null, '没有当前页面 → 不做任何事');
  assert.equal(win.activeFeaturePanel, null);
});
