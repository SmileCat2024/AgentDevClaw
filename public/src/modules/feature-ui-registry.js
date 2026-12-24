/**
 * feature-ui-registry.js — 动态插件面板声明装载（ADR-0045 P1）
 *
 * 与 panel-plugins.js（静态清单，随产品分发）互补：从 server 声明 API
 * （/api/feature-ui/declarations）拉取"插件包素材 × 装配事实"合成的
 * 面板声明，转成 ClawHost.panels 的懒 stub。声明不再下发（卸载/禁用）
 * 时按钮占位一并退场；同面板版本变化（url 变）时替换 stub。
 *
 * 服务端按「面板 + 作用范围」分组下发声明（同一个 panelId 可以有多条，
 * 各条 when.agentIds 互不重叠、url 可以不同）。分组边界随装配变化流动：
 * [A,B] 可以拆成 [A] + [B]、[A] + [B] 可以并回 [A,B]、组内成员也会增减。
 * 所以客户端不按「组」做 diff，而是把分组展开成 (面板, 工作空间) 的生效
 * 条目再调和——注册表本来就是按这个粒度存的，分组只是它的投影。按组做
 * diff 会把「某个工作空间的归属变化」误判成整张面板的变化，波及无关的组。
 *
 * 保留判定用模块身份（插件 id + 模块地址）：身份未变的条目原样留着（占位
 * 对象、已装载的真实现都不重建），身份变了的先退场再按新身份声明。
 *
 * server 声明 meta 是纯数据（label: {zh, en} / order / when / icon），
 * 这里补齐宿主消费的 title 函数（对齐 panel-plugins.js 静态声明的形态）。
 *
 * ESM 迁移（P2 批次 2）：模块级状态（lastSnapshot / inflight / pollTimer）
 * 是唯一 owner；window.ClawFW.featureUi 是既有公开命名空间协议（插件页装配
 * 操作后主动刷新与测试清理），与命名导出同源，待外部消费面归零后注销。
 */

import { getCurrentLanguage } from './i18n-environment-state.js';

const DECLARATIONS_API = '/api/feature-ui/declarations';
const POLL_INTERVAL_MS = 30000;

// 上次生效的声明，按 (面板, 工作空间) 展开：key = `${panelId}\u0000${agentId}`
// （裸键的 agentId 为空串）。value 记录该条目的模块身份与元数据快照，用于
// 判定保留 / 换版 / 仅元数据变化。
let lastSnapshot = new Map(); // entryKey → { panelId, agentId, pluginId, url, meta }
let inflight = null;
let pollTimer = null;

/** 声明的作用范围（去重、去空）：空数组表示裸键声明（与工作空间无关）。 */
function scopeOfDecl(decl) {
  const raw = decl && decl.meta && decl.meta.when && decl.meta.when.agentIds;
  const list = raw == null ? [] : (Array.isArray(raw) ? raw : [raw]);
  return [...new Set(list.map((value) => String(value).trim()).filter(Boolean))];
}

function entryKeyOf(panelId, agentId) {
  return `${panelId}\u0000${agentId}`;
}

/**
 * 单个生效条目的元数据：把分组声明的可见范围收窄到这一个工作空间。
 * 裸键条目（agentId 为空）保持「与工作空间无关」的原语义（agentIds 为空数组）。
 */
function entryMetaOf(meta, agentId) {
  const when = (meta && meta.when) || {};
  return { ...meta, when: { ...when, agentIds: agentId ? [agentId] : [] } };
}

/** 单个生效条目的宿主元数据（title 函数在 toHostMeta 里生成）。 */
function entryHostMeta(entry) {
  return toHostMeta({
    ...entry.decl,
    meta: entryMetaOf(entry.decl && entry.decl.meta, entry.agentId),
  });
}

/** 快照：调和下一轮比较用（只留身份与纯数据，不含 title 等生成函数）。 */
function snapshotOf(entry) {
  return {
    panelId: entry.panelId,
    agentId: entry.agentId,
    pluginId: entry.pluginId,
    url: entry.url,
    meta: entry.meta,
  };
}

/**
 * 把分组声明展开成 (面板, 工作空间) 生效条目：Map(entryKey → { panelId,
 * agentId, pluginId, url, meta })。各条声明的 when.agentIds 本应互斥；同一
 * (面板, 工作空间) 被多条覆盖说明服务端下发异常。裁决取「先到者胜」，与
 * 服务端处理注册冲突的口径一致（先声明的占住注册键，后到的不覆盖）；后到
 * 者忽略并告警，不静默丢。
 */
function expandDeclarations(declarations) {
  const entries = new Map();
  for (const decl of declarations) {
    if (!decl || !decl.panelId || !decl.url || !decl.pluginId) continue;
    const panelId = String(decl.panelId);
    const meta = decl.meta || {};
    const scopes = scopeOfDecl(decl);
    for (const agentId of (scopes.length ? scopes : [''])) {
      const entryKey = entryKeyOf(panelId, agentId);
      if (entries.has(entryKey)) {
        console.warn('[feature-ui-registry] 同一面板的工作空间被多条声明覆盖（保留先到者）：', panelId, agentId || '(裸键)');
        continue;
      }
      entries.set(entryKey, {
        panelId,
        agentId,
        pluginId: String(decl.pluginId),
        url: String(decl.url),
        // 元数据快照收窄到这一条（agentIds 恒为它自己）：分组边界流动时
        // 「同一条声明多了/少了个工作空间」不该被当成这条占位的元数据变化。
        meta: JSON.stringify(entryMetaOf(meta, agentId)),
        // 下面调和时需要的原始声明字段（title 函数在 toHostMeta 里生成）
        decl,
      });
    }
  }
  return entries;
}

function toHostMeta(decl) {
  const meta = (decl && decl.meta) || {};
  const out = Object.assign({}, meta);
  const label = meta.label || {};
  // server 只发纯数据；title 函数在宿主侧生成（语言属已迁移的 i18n-environment
  // 域，直接 import 读实时绑定）
  if (typeof meta.title !== 'function' && (label.zh || label.en)) {
    out.title = () => (getCurrentLanguage() === 'zh' ? (label.zh || label.en) : (label.en || label.zh));
  }
  return out;
}

function applyDeclarations(declarations) {
  const next = expandDeclarations(declarations);
  let changed = false;

  // 身份是否相同：插件 id 与模块地址都没变才算「同一个实现」。元数据变化不算换身份。
  const sameIdentity = (a, b) => a.pluginId === b.pluginId && a.url === b.url;

  // ① 先退场：这次不再下发的条目，以及身份变了的条目。身份变化必须先退再声明，
  //    否则新声明会撞上同一注册键上的旧占位。退场按单个工作空间定位——同一面板
  //    别的组的占位、以及仍被别的组引用的模块实例都不受影响。
  //
  //    退场抛错时不能当它发生过：旧声明可能还在注册表里。保留上一轮快照（下次
  //    轮询重试退场），并记下这个键——本轮不得为它声明替代实现，否则新旧两份会
  //    在同一注册键上相撞。
  const applied = new Map();
  const failedRetire = new Set();
  for (const [entryKey, prev] of lastSnapshot) {
    const entry = next.get(entryKey);
    if (entry && sameIdentity(prev, entry)) continue;
    try {
      changed = window.ClawHost.panels.undeclare(prev.panelId, [prev.agentId]) || changed;
    } catch (err) {
      console.error('[feature-ui-registry] 面板声明退场失败（下次重试）：', entryKey, err);
      failedRetire.add(entryKey);
      applied.set(entryKey, prev);
    }
  }

  // ② 再加回：新条目按它的模块身份声明。身份未变的条目一律原样保留——占位
  //    对象、已装载的真实现都不重建；只有元数据不同才就地更新这一条。
  for (const [entryKey, entry] of next) {
    // 退场没完成的键：替代实现留到下次轮询（旧占位还占着键）。
    if (failedRetire.has(entryKey)) continue;
    const prev = lastSnapshot.get(entryKey);
    const sameAsPrev = Boolean(prev) && sameIdentity(prev, entry);
    if (sameAsPrev && prev.meta === entry.meta) {
      applied.set(entryKey, prev); // 未变：沿用同一份快照，不动注册表
      continue;
    }
    if (sameAsPrev) {
      let updated = false;
      try {
        // 只有返回 true 才算落到在册声明上。返回 false 表示这个键上没有活的
        // 声明被改到（例如上一轮声明没落地），按「未生效」处理，走下面的声明补齐。
        updated = window.ClawHost.panels.updateDeclaration(
          entry.panelId, entryHostMeta(entry), [entry.agentId],
        ) === true;
      } catch (err) {
        // 抛错时真实状态未知，不冒然声明（可能撞上现有键）：保留上一轮快照，
        // 下次轮询重试更新。
        console.error('[feature-ui-registry] 面板声明元数据更新失败（下次重试）：', entryKey, err);
        applied.set(entryKey, prev);
        continue;
      }
      if (updated) {
        changed = true;
        applied.set(entryKey, snapshotOf(entry));
        continue;
      }
    }
    try {
      // 声明范围收窄到这一个工作空间：分组只是服务端的下发形态，注册表按
      // (面板, 工作空间) 存，一条声明摊到多个键会让可见范围互相污染。
      window.ClawHost.panels.declare(entry.panelId, entryHostMeta(entry), {
        pluginId: entry.pluginId,
        url: entry.url,
      });
      changed = true;
      applied.set(entryKey, snapshotOf(entry));
    } catch (err) {
      console.error('[feature-ui-registry] 面板声明失败（下次重试）：', entryKey, err);
      // 失败不记为已生效：有上一轮快照就保留它，下次轮询重试。
      if (prev) applied.set(entryKey, prev);
    }
  }

  lastSnapshot = applied;
  if (changed) {
    // 桥接期：syncRailButtons / renderCurrentMainView 定义于 classic
    // debug-panel-host / app-ui（渲染入口域收敛时改 import）
    if (typeof window.syncRailButtons === 'function') window.syncRailButtons();
    if (typeof window.renderCurrentMainView === 'function') window.renderCurrentMainView();
  }
}

export async function refresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await window.fetch(DECLARATIONS_API);
      const payload = await res.json();
      if (!payload.ok) throw new Error(payload.error || 'declarations api returned not ok');
      applyDeclarations(payload.declarations || []);
    } catch (err) {
      console.error('[feature-ui-registry] 拉取面板声明失败：', err);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * 启动声明拉取与轮询（首屏可用之后由启动链调用；幂等）。
 * 声明只影响动态插件面板的右栏占位，不参与首屏渲染，不在模块求值期发请求。
 */
export function start() {
  if (pollTimer) return;
  refresh();
  pollTimer = window.setInterval(refresh, POLL_INTERVAL_MS);
}

export function stop() {
  if (pollTimer) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

// 既有公开命名空间协议：与命名导出同一批函数引用
window.ClawFW = window.ClawFW || {};
window.ClawFW.featureUi = { refresh, stop, start };

// 装载只声明协议，不发请求：拉取与轮询由启动链在首屏可用后经 start() 启动。
