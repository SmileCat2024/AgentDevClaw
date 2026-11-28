/**
 * panel-layout-store.js — 布局记录的存储与恢复编排（ADR-0060 决策 4/5/6）
 *
 * 布局记录（右栏当前面板 + 保活实例登记 + 浮动坐标）每个工作空间一份，存
 * 服务端 `workspaces/<agentId>/feature-config/ui-prefs.json` 的 layout 节
 * （与呈现配置同一套基础设施），不再保留浏览器本地副本。数据形状是跨步契约
 * （第五步会往 instances 条目上加 address）：
 *
 *   layout: {
 *     activePanel: <panelId> | null,          // 期望打开的面板
 *     instances: {
 *       [instanceKey]: {                       // 键 = instanceKeyOf(panelId, scope)
 *         panelId, scope: { level, agentId, threadId?, sessionId? },
 *         float?: { component, left, top },    // 仅当实例节点此刻浮在页面上
 *         address?: {...},                     // 内容地址：刷新后实例恢复的输入（决策 5）
 *       },
 *     },
 *   }
 *
 * address 通道：面板域在 mountBody 收到的上下文里调 setAddress(next) 报告
 * 「当前显示的内容是什么」（ADR-0057 请求形状），登记表存进实例条目，对账
 * 时写进布局记录；创建实例时（常规渲染与按记录重建）把记录里的地址经上下文
 * address 字段回传给面板做恢复输入。壳层不解释地址内容——有效性、结构与
 * 恢复语义都是面板域自己的事。
 *
 * 职责分界：
 *   - 本模块持有内存事实源 layoutState 并负责读写服务端；登记表（debug-panel-host
 *     的 panelInstances）与浮层（claw-host 的 floatingInstances）是事实的来源，
 *     经「登记表变化通知 + 重建集合」流进来。恢复流程反向流出：创建实例、调
 *     面板 restore、openFloating 到记录坐标。
 *   - 依赖方向：debug-panel-host 静态 import 本模块（模块相注入 provider 并在
 *     登记/销毁/activePanel 变化时调用同步）；本模块不 import 它——恢复需要的
 *     能力（列实例、按宿主节点找实例、按记录创建实例）由 provider 注入，避免
 *     import 环。claw-host 是 classic 脚本，经 window.ClawHost 晚绑定。
 *
 * 时序审计（顶层语句与 debug-panel-host 同规则，全部发生在 boot 之后）：
 *   - window.ClawHost.setFloatLayoutHook / onPluginLoadSettled 订阅——浮动与
 *     插件装载都发生在 boot 之后，晚于订阅不可能早于模块求值。
 *   - window.ClawFW.panelLayoutRecheck 挂载——消费方是 app-ui（classic，主视图
 *     渲染期调用），首屏渲染晚于本模块求值（kernel-entry import 链）。
 *
 * 边界（ADR-0060 决策 6 / ADR-0045 §5 同源）：远程身份不读不写（与
 * rail-customize 的 currentUiAgentId 同规则，身份取值与呈现配置同源——该模块
 * 是 classic 不可 import，规则在此按同语义独立实现）；多标签页同工作空间按
 * 「后写覆盖」。
 */

import { activeFeaturePanel } from './render-entry-state.js';
import {
  isBindingDeclared,
  resolveBinding,
  currentWorkspaceScope,
  instanceKeyOf,
} from './panel-instance-identity.js';

// ── 身份域（与 rail-customize 的 currentUiAgentId 同规则） ──────────

// 本模块是 ESM，可能被无 window 的宿主（node 测试、清理期后的沙箱）调用期
// 求值；裸 window 在那里是未声明标识符（?. 防不住 ReferenceError）。宿主能
// 力一律经 hostWindow() 取：不存在时按「无事可做」处理。
const hostWindow = () => (typeof window === 'undefined' ? null : window);

function currentLayoutAgentId() {
  // 聚焦工作空间：优先裸标识符（classic 顶层 let 可被模块解析到；try 包裹加
  // 载顺序异常的兜底），退而读 window 桥（测试注入用，浏览器里与裸标识符同值）
  // ——与 rail-customize 实现同形。
  const win = hostWindow();
  let focused = null;
  try {
    if (typeof focusedAgentId === 'string' && focusedAgentId) focused = focusedAgentId;
  } catch (e) { /* 未声明（加载顺序异常）时走 window 桥 */ }
  if (!focused && win && typeof win.focusedAgentId === 'string' && win.focusedAgentId) {
    focused = win.focusedAgentId;
  }
  if (!focused) return 'home';
  // 远程空间：布局属于远端服务，本地不读不写
  if (win && typeof win.isRemoteNamespaceAgentId === 'function' && win.isRemoteNamespaceAgentId(focused)) {
    return null;
  }
  return focused;
}

// ── 内存事实源与持久化 ────────────────────────────────────────────

let layoutState = null; // { activePanel, instances }；仅 loadedAgentId 有效期内可信
let loadedAgentId = null;
const persistQueueByAgent = Object.create(null); // agentId -> 尾部写 Promise（串行写队列）
const lastPersistedBodyByAgent = Object.create(null); // agentId -> 上一次成功发送的请求体

/**
 * PUT 响应回读：服务端按 32768 字符上限丢弃超限 address 并回写保存结果，
 * 这里发现保存结果里少了地址就告警（只提示不重试——内容超限是面板域的
 * 地址设计问题，重发只会循环触发）。
 */
function warnDroppedAddresses(snapshot, saved) {
  const savedInstances = saved?.layout?.instances;
  if (!savedInstances) return;
  for (const [instanceKey, entry] of Object.entries(snapshot.instances)) {
    if (entry.address === undefined) continue;
    // 响应里的地址是 JSON 往返副本，按串比较（对象比较恒不等会误报）
    if (JSON.stringify(savedInstances[instanceKey]?.address ?? null) !== JSON.stringify(entry.address)) {
      console.warn(`[panel-layout] 内容地址被服务端丢弃（超 32768 字符上限）：${instanceKey}`);
    }
  }
}

/** 登记表能力注入（debug-panel-host 模块相调用；见文件头依赖方向说明）。 */
let provider = null;
export function setRegistryProvider(injected) {
  provider = injected;
}

function hasLayout() {
  return layoutState !== null;
}

function ensureState() {
  if (!layoutState) layoutState = { activePanel: null, instances: {} };
  return layoutState;
}

/** 布局加载（GET ui-prefs 一次取回三节，本模块只消费 layout）。 */
function fetchLayout(agentId) {
  return fetch('/api/feature-ui/ui-prefs?agentId=' + encodeURIComponent(agentId))
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error('HTTP ' + res.status))))
    .then((body) => (body && body.prefs && body.prefs.layout) || null);
}

/** 串行写（整节覆写；照 rail-customize 的 persistPresentation：首写立即发，后续链式，失败只告警）。 */
function persistLayout(agentId) {
  if (!layoutState) return Promise.resolve();
  // 快照后置：序列化当前事实源，链上后续变化不影响已在途的请求体。
  const snapshot = JSON.parse(JSON.stringify({ activePanel: layoutState.activePanel, instances: layoutState.instances }));
  const body = JSON.stringify({ agentId, layout: snapshot });
  // 内容未变不写：连续多次 notify（如 setAddress 逐键报告）落到的最终快照与
  // 上一次成功发送相同，就不再发请求（服务端超限丢弃地址造成的重发风暴防线）。
  if (lastPersistedBodyByAgent[agentId] === body) return Promise.resolve();
  const send = () => fetch('/api/feature-ui/layout', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body,
  }).then(async (res) => {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    lastPersistedBodyByAgent[agentId] = body;
    let saved;
    try { saved = await res.json(); } catch { saved = null; } // 响应体不可读不影响写成功的判定
    warnDroppedAddresses(snapshot, saved);
  });
  const previous = persistQueueByAgent[agentId];
  const write = (previous ? previous.catch(() => {}).then(send) : send()).catch((err) => {
    // 落盘失败不回滚界面；下一次变化重试完整快照（整节覆写自愈）。
    console.warn('[panel-layout] 布局落盘失败（下次变化重试）：', err);
  });
  persistQueueByAgent[agentId] = write;
  return write;
}

let persistScheduled = false;
function schedulePersist() {
  if (!hasLayout() || loadedAgentId === null || persistScheduled) return;
  persistScheduled = true;
  queueMicrotask(() => {
    persistScheduled = false;
    const agentId = loadedAgentId;
    if (agentId !== null && hasLayout()) persistLayout(agentId);
  });
}

/**
 * 加载工作空间的布局；响应回来时身份已切换（用户快速换空间）则丢弃（过期
 * 响应保护——旧空间的布局不得落到新空间的内存态上）。同一空间幂等。
 */
function ensureLayoutLoaded(agentId) {
  if (loadedAgentId === agentId && hasLayout()) return Promise.resolve();
  return fetchLayout(agentId).then((layout) => {
    if (currentLayoutAgentId() !== agentId) return; // 过期响应：丢弃
    loadedAgentId = agentId;
    layoutState = {
      activePanel: layout?.activePanel ?? null,
      instances: layout?.instances ?? {},
    };
    migrateLegacyFloats();
    // 记录监听器（files-scenes 的固定页签恢复）：布局每加载一次通知一次，
    // 附带空间身份（恢复的成功记账按空间区分——首页门户的空布局不得替真实
    // 工作空间「预支」恢复成功）；由消费方自己做幂等；抛错不阻塞布局恢复链。
    if (recordsLoadedListener) {
      try { recordsLoadedListener(layoutState.instances, agentId); } catch (err) {
        console.warn('[panel-layout] 布局记录监听器失败：', err);
      }
    }
    scheduleRecheck();
  }).catch((err) => {
    console.warn('[panel-layout] 布局加载失败（保留空布局，下次 recheck 重试）：', err);
  });
}

// ── 记录同步（登记表 + 浮层 → layoutState.instances） ─────────────

/**
 * 恢复流程在途的实例键：这些条目在服务端记录里、但登记表还没有对应实例
 * （面板声明未到 / 插件装载中 / restore 异步未落定）。重建集合时必须保留，
 * 否则任何一次登记表变化都会把还没恢复完的条目整条冲掉。
 */
const pendingRestore = new Set();
/** 恢复发起去重：recheck 可能高频触发（主视图渲染、插件落定），同一实例不并发发起。 */
const restoreInFlight = new Set();

/** 布局加载完成后的记录监听器（files-scenes 注册，见 ensureLayoutLoaded）。 */
let recordsLoadedListener = null;
export function setLayoutRecordsListener(injected) {
  recordsLoadedListener = typeof injected === 'function' ? injected : null;
}

/**
 * 惰性恢复条目的键提供方（files-scenes 注册）：这些条目没有活实例（固定页签
 * 还没被首次显示），但对账必须保留记录，否则任何一次登记表变化都会把还没
 * 显示过的固定页签记录整条冲掉。保护随页签关闭消失。
 */
let lazyRecordKeysProvider = null;
export function setLazyRecordKeys(injected) {
  lazyRecordKeysProvider = typeof injected === 'function' ? injected : null;
}

function lazyRecordKeys() {
  const keys = lazyRecordKeysProvider?.() || [];
  return keys.filter((k) => typeof k === 'string' && k);
}

/**
 * 布局记录里某实例键的内容地址（实例创建时经上下文 address 下发为恢复输入；
 * ADR-0060 决策 5）。没有记录或该条目无地址时为 null。
 */
export function getRecordedAddress(instanceKey) {
  return layoutState?.instances?.[instanceKey]?.address ?? null;
}

/** 当前布局记录的浅快照（files-scenes 的记录恢复读数）；未加载时为 null。 */
export function getLayoutInstancesSnapshot() {
  return layoutState ? { ...layoutState.instances } : null;
}

/**
 * 删掉一条记录条目（files-scenes 的页签关闭与线程清理入口）：条目与在途
 * 恢复保护一并移除并触发落盘。返回是否真的删了（幂等调用安全）。
 */
export function deleteRecordEntry(instanceKey) {
  if (!hasLayout() || !layoutState.instances[instanceKey]) return false;
  delete layoutState.instances[instanceKey];
  pendingRestore.delete(instanceKey);
  schedulePersist();
  return true;
}

function floatStateOfHost() {
  return hostWindow()?.ClawHost?.getFloatLayoutState?.() || [];
}

/**
 * 重建 instances 集合：以登记表的保活实例为准；浮动状态按「浮出节点的宿主
 * 属于哪个实例」挂到对应条目（一个实例至多记一个浮动位置——多组件浮动本步
 * 不恢复，取第一个匹配）。登记表之外的既有条目：在途恢复的保留，其余删除
 * （销毁入口已经先删过一次，这里兜底对账）。
 */
function rebuildInstances() {
  if (!hasLayout() || !provider) return;
  const state = ensureState();
  const floats = floatStateOfHost();
  const alive = provider.listAliveInstances();
  const next = {};
  for (const inst of alive) {
    // 工作空间切换不销毁实例（ADR-0060 决策 2：换工作空间只是离开视野），
    // 但记录按空间隔离（决策 6）：别的空间的实例不写进当前空间的记录。
    if (loadedAgentId !== null && inst.scope.agentId !== loadedAgentId) continue;
    // 归属比对按 instanceKey（实例身份）：listAliveInstances 返回的是摘录对象、
    // findEntryByHostNode 返回的是登记表原始条目，不能直接做对象同一性比较。
    let floatRecord = floats.find((f) => provider.findEntryByHostNode(f.home)?.instanceKey === inst.instanceKey);
    if (!floatRecord) {
      // 恢复浮出的节点没有原位宿主（restore 造出的节点 home 为 null）：
      // 按记录里同组件、且浮层里 home 为空的条目对回（坐标以浮层当前值为准）。
      const record = state.instances[inst.instanceKey];
      if (record?.float) {
        const floated = floats.find((f) => f.home === null && f.component === record.float.component);
        if (floated) floatRecord = floated;
      }
      // 恢复在途（实例已建、浮出未落定）：浮层里还没有可对账的条目，保留
      // 记录里的 float 原样，等 restore 完成后的对账把它换成浮层当前值。
      if (!floatRecord && pendingRestore.has(inst.instanceKey) && record?.float) {
        floatRecord = { ...record.float, left: record.float.left, top: record.float.top };
      }
    }
    next[inst.instanceKey] = {
      panelId: inst.panelId,
      scope: { ...inst.scope },
      ...(inst.address ? { address: inst.address } : {}),
      ...(floatRecord ? { float: { component: floatRecord.component, left: floatRecord.left, top: floatRecord.top } } : {}),
    };
  }
  const lazyKeys = lazyRecordKeys();
  for (const [key, record] of Object.entries(state.instances)) {
    if (next[key]) continue;
    if (pendingRestore.has(key)) next[key] = record;
    // 惰性恢复的固定页签（files-scenes）：实例还没被首次显示，条目保留等恢复；
    // 保护随页签关闭解除（closePinnedScene → deleteRecordEntry）。
    else if (lazyKeys.includes(key)) next[key] = record;
  }
  state.instances = next;
  schedulePersist();
}

/** 登记表变化入口（debug-panel-host 在实例创建/固定/销毁/activePanel 写后调用）。 */
export function notifyRegistryChanged() {
  rebuildInstances();
}

/** 浮层变化入口（claw-host：openFloating / settle / 拖动结束 → 钩子）。 */
function notifyFloatsChanged() {
  rebuildInstances();
}

/** activePanel 写入口（debug-panel-host：明确打开/切换/关闭；被清空不调用）。 */
export function setActivePanel(panelId) {
  if (currentLayoutAgentId() === null) return; // 远程身份不读不写（ADR-0060 决策 6）
  const state = ensureState();
  const next = panelId && typeof panelId === 'string' ? panelId : null;
  if (state.activePanel === next) return;
  state.activePanel = next;
  schedulePersist();
}

/** 清掉某实例的 float 记录（restore 给不出节点 / 组件已不登记），不重试。 */
function clearInstanceFloat(instanceKey, reason) {
  const record = layoutState?.instances[instanceKey];
  if (!record?.float) return;
  console.info(`[panel-layout] 清除浮动记录 ${instanceKey}（${reason}），不重试`);
  delete record.float;
  // 条目只为本步的浮动存在（address 是第五步的）且实例不在登记表时，整条删。
  const alive = provider?.listAliveInstances?.() || [];
  if (!alive.some((inst) => inst.instanceKey === instanceKey)) {
    delete layoutState.instances[instanceKey];
    pendingRestore.delete(instanceKey);
  }
  schedulePersist();
}

/**
 * 插件成功激活后清掉它名下已不再登记的浮动组件对应的 float 记录（对齐原
 * pruneRememberedFloats 的规则）。激活失败（loadState 非 loaded）时不清理，
 * 记录保留，下次加载照常重试。
 */
function pruneFloatsForPlugin(pluginId) {
  if (!hasLayout()) return;
  if (hostWindow()?.ClawHost?.getPluginLoadState?.(pluginId) !== 'loaded') return;
  const owners = hostWindow()?.ClawHost?.getFloatOwners?.() || [];
  const registeredIds = new Set(owners.filter((o) => o.owner === pluginId).map((o) => o.id));
  let changed = false;
  for (const [key, record] of Object.entries(ensureState().instances)) {
    if (!record.float) continue;
    const panel = hostWindow()?.ClawPanels?.get(record.panelId);
    if (!panel || (panel.owner !== pluginId && panel.stub?.pluginId !== pluginId)) continue;
    if (!registeredIds.has(record.float.component)) {
      delete record.float;
      changed = true;
    }
  }
  if (changed) schedulePersist();
}

// ── 恢复编排 ──────────────────────────────────────────────────────

let recheckQueued = false;
/** 主视图最近一次传入的恢复上下文（{agentId, availablePanelIds:Set}）：runRecheck
 * 复用它恢复当前面板；聚焦空间变化时视为无上下文（agentId 不一致），等下次渲染。 */
let lastViewContext = null;
/**
 * 恢复尝试入口。触发点：布局加载完成、主视图渲染（面板可用性重算）、插件
 * 装载落定。幂等：已恢复的跳过、在途的不重发、面板不可用保留记录等待。
 */
function scheduleRecheck() {
  if (recheckQueued) return;
  recheckQueued = true;
  queueMicrotask(() => {
    recheckQueued = false;
    runRecheck();
  });
}

function runRecheck() {
  const agentId = currentLayoutAgentId();
  if (agentId === null) return; // 远程身份不读不写
  ensureLayoutLoaded(agentId).then(() => {
    if (loadedAgentId !== agentId || !hasLayout()) return;
    // 恢复当前面板只依据主视图最近一次传入的可用面板集合（surface 判定是主
    // 视图的职责，store 不自算——写死 surface 会把仅对话页面板在别的页面上
    // 错误打开）。没有可用的主视图上下文（尚未渲染过主视图，或聚焦空间已变）
    // 就不发起恢复，等下一次主视图渲染（一定会来）。浮动恢复不依赖可用性
    // 集合（隐藏形态创建、不抢右栏），照常执行。
    if (lastViewContext && lastViewContext.agentId === agentId) {
      restoreActivePanelChecked(agentId, lastViewContext.availablePanelIds);
    }
    restoreFloatInstances();
  });
}

/**
 * 恢复浮动实例：对每个带 float 的条目——按记录 scope 创建实例（activePanel
 * 是它则在位，否则隐藏形态），调浮动组件 restore(bodyEl, context) 取节点，
 * openFloating 到记录坐标（越界由 clampFloatPosition 钳制）。
 */
function restoreFloatInstances() {
  if (!hasLayout() || !provider) return;
  for (const [instanceKey, record] of Object.entries(layoutState.instances)) {
    if (!record.float) continue;
    restoreFloatInstance(instanceKey, record);
  }
}

function restoreFloatInstance(instanceKey, record) {
  if (restoreInFlight.has(instanceKey)) return;
  // 已浮出（恢复完成，或用户此后手动重新浮出）不重复发起；浮层被收起时
  // dismiss 钩子已清掉 float 记录，不会走到这里。
  if ((hostWindow()?.ClawHost?.getFloatLayoutState?.() || []).some((f) => f.component === record.float.component)) return;
  restoreInFlight.add(instanceKey);
  pendingRestore.add(instanceKey);
  Promise.resolve().then(async () => {
    const panel = hostWindow()?.ClawPanels?.get(record.panelId);
    if (!panel) return; // 声明未到：保留记录，等下次 recheck（主视图渲染/插件落定）
    if (panel.stub) {
      const info = hostWindow()?.ClawHost?.getPanelStubInfo?.(record.panelId);
      if (info) hostWindow()?.ClawHost?.ensurePlugin(info.pluginId, info.url);
      return; // 装载落定后 onPluginLoadSettled 再触发 recheck
    }
    if (!isBindingDeclared(panel)) return; // 未声明面板的浮动不恢复（页内行为保持现状）
    // 组件是否已登记查「登记表」（getFloatOwners），不是浮出中的实例表——
    // 恢复时刻该组件还没有任何浮出实例，查后者永远匹配不上。
    const componentId = record.float.component;
    const registered = (hostWindow()?.ClawHost?.getFloatOwners?.() || []).some((owner) => owner.id === componentId);
    if (!registered) {
      // 组件尚未登记：面板已真实注册，但插件可能在 mount 内经过 await 之后才
      // 登记浮动组件——保留记录等下一次 recheck（插件落定/主视图渲染），不在
      // 恢复路径上清记录。清理只留 pruneFloatsForPlugin（装载落定后的对账）。
      // 内建（非插件）面板的组件若始终不登记，记录滞留但不会再触发任何装载，
      // 属无害的惰性记录。
      return;
    }
    const existing = provider.findEntryByInstanceKey?.(instanceKey);
    let bodyEl = existing?.bodyEl || null;
    let context = existing?.lastContext || null;
    if (!bodyEl) {
      const created = provider.createInstanceFromRecord(record.panelId, record.scope, {
        visible: activeFeaturePanel === record.panelId,
        address: record.address ?? null, // 决策 5：记录地址经上下文回传为恢复输入
      });
      if (!created) return; // 创建失败：保留记录等下次
      bodyEl = created.bodyEl;
      context = created.context;
    }
    {
      // restore 契约：实例已创建后调用；返回节点或解析为节点的 Promise；
      // null/undefined（含 reject）= 该单元给不出节点，清记录不重试。
      let node = null;
      try {
        node = await hostWindow()?.ClawHost?.restoreFloatComponent(componentId, bodyEl, context);
      } catch (err) {
        console.warn('[panel-layout] restore 抛错（按给不出节点处理）：', instanceKey, err);
      }
      if (!node) {
        clearInstanceFloat(instanceKey, 'restore 未给出节点');
        return;
      }
      const host = hostWindow();
      if (!host?.ClawHost) return; // 宿主已不在（测试清理期）：恢复链就此终止
      host.ClawHost.floats.open(componentId, node, { left: record.float.left, top: record.float.top });
    }
    // 先对账再解除保护：此刻浮出可能刚发生（外壳坐标已定），rebuild 仍需
    // pendingRestore 保护条目（含 float）不被「登记表外兜底删除」清掉——
    // 否则创建实例时的那次 rebuild（浮出尚未发生）会把 float 从事实源抹掉，
    // 之后的对账无从匹配。
    rebuildInstances();
    pendingRestore.delete(instanceKey);
  }).finally(() => {
    restoreInFlight.delete(instanceKey);
  });
}

// ── 一次性迁移（ADR-0060 决策 6：浏览器存储 → 服务端） ────────────

const LEGACY_FLOAT_KEY = 'claw-plugin-floating:v2';

/**
 * 首个本地工作空间加载布局时：读出旧键后立即删除；能对应到「已声明且为
 * 工作空间级」面板的条目，在该工作空间服务端没有同实例记录时并入 layout；
 * 其余丢弃。线上没有工作空间级面板，预期实际不迁移任何条目——因此不做
 * 延迟解析：面板此刻不在注册表就丢弃。键删除即「只迁移一次」。
 */
function migrateLegacyFloats() {
  let raw;
  try { raw = hostWindow()?.localStorage?.getItem(LEGACY_FLOAT_KEY) || null; } catch { return; }
  if (!raw) return;
  try { hostWindow()?.localStorage?.removeItem(LEGACY_FLOAT_KEY); } catch { /* 删不掉也不阻塞 */ }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  let migrated = 0;
  let dropped = 0;
  const state = ensureState();
  for (const [componentId, item] of Object.entries(parsed)) {
    const owner = item && typeof item === 'object' ? item.owner : null;
    const panel = Array.from(hostWindow()?.ClawPanels?.getAll?.() || []).find((candidate) =>
      (candidate.owner === owner || candidate.stub?.pluginId === owner)
      && isBindingDeclared(candidate)
      && resolveBinding(candidate).level === 'workspace');
    const scope = panel ? currentWorkspaceScope() : null;
    const key = panel && scope ? instanceKeyOf(panel.id, scope) : null;
    if (panel && scope && key && !state.instances[key]
      && Number.isFinite(item?.left) && Number.isFinite(item?.top)) {
      state.instances[key] = {
        panelId: panel.id,
        scope,
        float: { component: componentId, left: item.left, top: item.top },
      };
      migrated++;
    } else {
      dropped++;
    }
  }
  console.info(`[panel-layout] 旧浮动坐标迁移（${LEGACY_FLOAT_KEY}）：并入 ${migrated} 条，丢弃 ${dropped} 条`);
  if (migrated > 0) schedulePersist();
}

// ── 模块相接线（时序见文件头审计） ────────────────────────────────

window.ClawFW = window.ClawFW || {};
// 主视图渲染后的恢复尝试（app-ui classic 消费方；可用性集合由调用方算好传入）。
window.ClawFW.panelLayoutRecheck = (context) => {
  const agentId = context && typeof context.agentId === 'string' ? context.agentId : currentLayoutAgentId();
  if (agentId === null) return; // 远程身份不读不写
  ensureLayoutLoaded(agentId).then(() => {
    if (loadedAgentId !== agentId || !hasLayout()) return;
    const ids = context?.availablePanelIds;
    if (ids) {
      // 记下主视图最近一次的可用集合：布局加载完成/插件落定的 recheck 复用它
      // 恢复当前面板（见 runRecheck）。
      lastViewContext = { agentId, availablePanelIds: ids };
      restoreActivePanelChecked(agentId, ids);
      restoreFloatInstances();
    } else {
      runRecheck();
    }
  });
};

function restoreActivePanelChecked(agentId, availablePanelIds) {
  const target = layoutState?.activePanel;
  if (!target || activeFeaturePanel) return;
  if (!hostWindow()?.ClawPanels?.get(target)) {
    setActivePanel(null);
    return;
  }
  if (!availablePanelIds.has(target)) return;
  provider?.togglePanel?.(target);
}

// 浮层变化 → 记录同步（classic 宿主持有钩子，本模块注册）
window.ClawHost?.setFloatLayoutHook?.(notifyFloatsChanged);
// 插件装载落定 → prune 失登记的浮动记录 + 重试恢复（stub 变 real 的时刻）
window.ClawHost?.onPluginLoadSettled?.((pluginId) => {
  pruneFloatsForPlugin(pluginId);
  scheduleRecheck();
});
