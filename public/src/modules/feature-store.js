/**
 * feature-store.js — 插件商店与插件管理器（通用组件，类似系统相册 API）
 *
 * 两个入口（同一数据面 GET /api/feature-store/overview）：
 * - 身份商店 phOpenFeatureStore('main' | 'coder')：按身份装配，面板内不切换身份。
 * - 插件管理器 window.clawOpenPluginManager()：Claw 级插件仓库与默认装配
 *   （设置菜单 → 插件配置）。负责 tgz 导入及默认装配/卸载；
 *   插件参数统一从工作空间插件卡片的「设置」进入，再选择全局默认或本空间覆盖。
 *
 * 数据面：
 *   GET /api/feature-store/overview —— 包列表 + 各装配层清单（含 missing）+
 *   mounts.global（默认装配清单）+ envReady（工作空间级环境就绪）+ installing
 *   （服务端进行中的安装，关弹窗后台继续时的可见性来源）
 * 安装（repository 包）：
 *   POST /api/feature-store/install —— provision + 成功才写声明；同步等待并
 *   即时反馈（按钮三态：添加 → 安装中…Ns → 成功/失败原因）。builtin 扩展
 *   是静态装配开关、无环境概念，走纯声明瞬时写回（PUT layer）。默认装配
 *   （identity 'global'）同样瞬时：仅校验 plan 不 provision，环境由各消费
 *   身份启动链自愈。
 * 移除：纯声明操作，前端直写配置层（PUT layer，无服务端状态变更）。
 * 默认装配源的条目（layerId 'global'）在身份商店只读展示：移除入口在插件
 * 管理器；默认装配仅对声明 defaultMounts 的工作空间生效（ADR-0046
 * 2026-11-19 修订）。
 *
 * 外部依赖：
 *   - escapeHtml（markdown-utils.js 命名导出）
 *   - catalog 快照/分组/装配事实失效（feature-catalog.js 命名导出）
 *   - t（i18n.js 的 classic 顶层函数，经 window 晚绑定）
 *   - currentLanguage（i18n-environment-state.js 命名导出）
 *   - _phRefreshMountsView（ph-settings.js 具名导出，写操作后刷新工作空间插件页）
 *   - window.ClawFW.featureUi.refresh（可选晚绑定；装配写操作后立即刷新右栏面板声明）
 *   - window.ClawFW.phSurfaceDetail（可选钩子；全仓暂无写入方，卡片声明面行恒空）
 *
 * ESM 化（P2 迁移批次 6）：两态判定与即时保存来自 feature-setup-core.js 命名
 * 导出。三个对外入口仍有 classic 消费方（ph-settings.js 的插件商店/移除动作、
 * app-ui.js 设置菜单的插件管理器），保留三个桥键；其余函数与状态收敛为模块
 * 私有（消费面只有本模块模板与动作表）。
 */

import { fsFieldStates, fsControlValue, fsShowReset, fsWithField } from './feature-setup-core.js';
import {
  getFeatureCatalogSnapshot, groupFeaturesByType, loadFeatureCatalog, refreshMountFacts,
} from './feature-catalog.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { escapeHtml } from './markdown-utils.js';
import { uploadTgzChunked } from './tgz-chunked-upload.js';
// 与 ph-settings 的静态环：本模块取它的装配清单刷新入口，ph-settings 取本模块
// 的商店入口；两侧相互引用都只发生在函数体 / 动作回调内（顶层不读对方绑定）。
import { _phRefreshMountsView } from './ph-settings.js';

// 卡片动作图标（settings-icon-btn 内 14×14 线性图标，与模型配置页 preset
// 卡片同款；齿轮 path 与 feature-config-editor 的 _FCE_GEAR_SVG 同形）
export const _FS_GEAR_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
export const _FS_REMOVE_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

// ── 装配身份表（注册表派生）────────────────────────────────────────
// 「哪些工作空间拥有装配身份」的唯一来源是服务端注册表（APP 的 metadata
// 声明 `featureMounts`，ADR-0045），总览接口经 `identities` 下发。前端不再
// 自带身份清单：新增一个声明装配的工作空间，商店与插件管理器无需改代码。
//
// 下面这份按 agentId 的双语表**只用于展示**（查不到回落 agentId），不参与
// 身份合法性判断——身份合法与否只看总览下发的身份表。
const _FS_IDENTITY_LABELS = {
  'programming-helper': { zh: '编程小助手', en: 'Programming Helper' },
  coder: { zh: 'Coder', en: 'Coder' },
};

/** 总览 identities → 内部身份表；总览到达时刷新（模块级缓存）。 */
let _fsIdentityTable = null; // { [identity]: { agentId, layerId, labelZh, labelEn } }

function _fsApplyIdentities(overview) {
  const table = {};
  for (const item of Array.isArray(overview?.identities) ? overview.identities : []) {
    const identity = typeof item?.identity === 'string' ? item.identity.trim() : '';
    const agentId = typeof item?.agentId === 'string' ? item.agentId.trim() : '';
    if (!identity || !agentId) continue;
    const label = _FS_IDENTITY_LABELS[agentId];
    table[identity] = {
      agentId,
      layerId: typeof item?.layerId === 'string' && item.layerId ? item.layerId : 'agent',
      labelZh: label?.zh || agentId,
      labelEn: label?.en || agentId,
    };
  }
  _fsIdentityTable = table;
  return table;
}

function _fsScopes() {
  return _fsIdentityTable || {};
}

/**
 * 身份表懒加载：非商店入口（挂载管理页的移除/feature 级开关）在本模块没有
 * 打开过总览时也会按身份写配置层，此时身份表为空。补拉一次总览落到身份表，
 * 失败保持空表、由调用方按未知身份报错（不静默猜测身份）。
 */
async function _fsEnsureIdentities() {
  if (_fsIdentityTable) return;
  try {
    await _fsLoadOverview();
  } catch { /* 总览不可用：身份表保持空，写操作在下游报未知身份 */ }
}

/**
 * 身份的展示/寻址上下文。未注册或总览未到达时按身份键兜底（只影响文案与
 * 寻址占位，不把未注册身份当成合法身份）。
 */
function _fsScopeOrFallback(identity) {
  const scope = _fsScopes()[identity];
  if (scope) return scope;
  const label = _FS_IDENTITY_LABELS[identity];
  return {
    agentId: identity || '',
    layerId: 'agent',
    labelZh: label?.zh || identity || '',
    labelEn: label?.en || identity || '',
  };
}

/** 第一个注册身份（默认装配层寻址与未指定身份的兜底）。 */
function _fsFirstIdentity() {
  return Object.keys(_fsScopes())[0] || '';
}

/**
 * 打开上下文给的身份落到一个已注册身份：未注册回落历史别名 `main`，
 * 没有 `main` 则取第一个注册身份（都没有时保留 `main`，与旧行为一致）。
 * 只在总览到达后调用——商店本来就是先拉总览再渲染。
 */
function _fsResolveIdentity(requested) {
  const table = _fsScopes();
  if (requested && table[requested]) return requested;
  if (table.main) return 'main';
  return _fsFirstIdentity() || 'main';
}

let _fsState = {
  open: false,
  identity: 'main',
  overview: null,
  error: '',
  busy: false,          // 单飞：安装/卸载进行中禁用其他写操作
  installingPkg: null,  // 本地发起安装中的包（卡片安装中态）
  installingSince: 0,   // 安装开始时间戳（秒计时显示）
  lastFailed: null,     // 最近一次安装失败的包（错误横幅重试入口）
  category: 'all',     // 当前类型分页（类型是上级轴，装配状态是内容区内的上下区段）
  import: null,        // 本空间 tgz 导入待确认（{ uploadId, summary }）
  uploading: null,     // 上传进度（{ name, done, total }）
};

let _fsTickTimer = null;

function _fsT(zh, en) {
  return getCurrentLanguage() === 'zh' ? zh : en;
}

// install/rebuild 错误分类 → 用户文案（服务端 code 见 install-service.js）
function _fsInstallErrorText(err) {
  const code = err && err.code;
  const mapped = {
    network: _fsT('网络不可用：首次安装需要联网拉取依赖', 'Network unavailable: first-time install needs internet to fetch dependencies'),
    package_missing: _fsT('包或版本不在仓库', 'Package or version not found in repository'),
    install_busy: _fsT('另一安装正在进行中，请稍候', 'Another install is in progress, please wait'),
    npm_unavailable: _fsT('npm 不可用：安装环境异常', 'npm unavailable: broken install environment'),
    nothing_to_rebuild: _fsT('没有需要恢复的环境', 'Nothing to rebuild'),
  };
  return mapped[code] || String((err && err.message) || err);
}

/**
 * 删除 tgz 失败的文案（服务端 code 见 feature-repository 的 delete 路由）：
 * package_in_use 携带 blocked.references，提示先移除装配。
 */
function _fsDeleteErrorText(payload, fallback) {
  if (payload && payload.code === 'package_in_use') {
    const refs = (payload.blocked || [])
      .flatMap((item) => item.references || [])
      .map((ref) => `${ref.agentId}（${ref.layerId}）`)
      .join('、');
    return _fsT(
      '插件仍被装配，请先移除装配再删除：' + (refs || '已装配身份'),
      'Plugin is still assembled; remove the assembly first: ' + (refs || 'assembled identity'),
    );
  }
  return payload?.error || fallback;
}

function _fsRuntimeKey(packageName) {
  return packageName.replace(/^@[^/]+\//, '');
}

function _fsHost() {
  let host = document.getElementById('ph-feature-store-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'ph-feature-store-host';
    document.body.appendChild(host);
  }
  return host;
}

async function _fsFetchJson(url, options) {
  const res = await fetch(url, options);
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(payload.error || `${res.status} ${res.statusText}`);
    if (payload.code) error.code = payload.code;
    throw error;
  }
  return payload;
}

/** 读目标身份配置层 sparse（$mount 与配置值同层）。 */
async function _fsLoadLayerSparse(scope) {
  const data = await _fsFetchJson(`/protoclaw/feature_config/resolved?agentId=${encodeURIComponent(scope.agentId)}`);
  const layer = (data.layers || []).find((entry) => entry.id === scope.layerId);
  return (layer && typeof layer.sparse === 'object' && layer.sparse !== null) ? layer.sparse : {};
}

/** 整层写回（PUT 语义），失败抛错由调用方提示。 */
async function _fsSaveLayer(scope, content) {
  await _fsFetchJson('/protoclaw/feature_config/layer', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: scope.agentId, layerId: scope.layerId, content }),
  });
}

/**
 * 拉总览并刷新身份表（总览是身份清单的唯一来源）。身份表先于状态落位：
 * 后续的身份寻址/展示全部从这里派生。
 */
async function _fsLoadOverview() {
  const overview = await _fsFetchJson('/api/feature-store/overview');
  _fsApplyIdentities(overview);
  return overview;
}

async function _fsReloadOverview() {
  _fsState.error = '';
  try {
    _fsState.overview = await _fsLoadOverview();
  } catch (err) {
    _fsState.overview = null;
    _fsState.error = String(err?.message || err);
  }
}

// ── 动作 ───────────────────────────────────────────────────────

/** 身份层的读改写（sparse 整层写回）；商店与挂载管理页共用。 */
async function _fsMutateLayer(identity, mutator) {
  // 身份表只随总览刷新：非商店入口（挂载管理页）先补齐，否则合法身份被误判未知
  await _fsEnsureIdentities();
  const scope = _fsScopes()[identity];
  if (!scope) throw new Error('unknown identity: ' + identity);
  const sparse = await _fsLoadLayerSparse(scope);
  await mutator(sparse);
  await _fsSaveLayer(scope, sparse);
}

async function _fsAfterChange(identity) {
  await _fsReloadOverview();
  // 当前工作空间设置页若正在展示同一身份的装配清单，同步刷新。
  _phRefreshMountsView(identity);
  // 右侧 Features 面板的来源分类消费同一份装配事实，强制失效缓存重拉
  refreshMountFacts();
  // 装配事实变化立即反映到右栏面板声明（装了立即出现 / 卸了立即退场），
  // 不等 feature-ui-registry 的 30s 轮询；经 window 晚绑定（ESM 装载顺序
  // 不作保证，缺席时静默跳过——轮询仍是兜底）。
  if (typeof window.ClawFW?.featureUi?.refresh === 'function') {
    window.ClawFW.featureUi.refresh();
  }
}

// 安装计时：秒数展示（安装期间每秒重渲染，给"在动"的感知）
function _fsStartTick() {
  _fsStopTick();
  _fsTickTimer = setInterval(() => { if (_fsState.open) _fsRender(); }, 1000);
}

function _fsStopTick() {
  if (_fsTickTimer) { clearInterval(_fsTickTimer); _fsTickTimer = null; }
}

function _fsInstallSeconds() {
  return Math.max(0, Math.floor((Date.now() - _fsState.installingSince) / 1000));
}

/** 服务端进行中的安装（可能是本会话关弹窗前发起的），当前身份匹配才显示 */
function _fsServerInstalling() {
  const info = _fsState.overview?.installing;
  return (info && info.identity === _fsState.identity && info.kind === 'install')
    ? info.packageName
    : null;
}

const _fsInstall = async function(packageName, version) {
  if (_fsState.busy) return;
  _fsState.busy = true;
  _fsState.error = '';
  _fsState.installingPkg = packageName;
  _fsState.installingSince = Date.now();
  _fsStartTick();
  _fsRender();
  try {
    await _fsFetchJson('/api/feature-store/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity: _fsState.identity, packageName, version }),
    });
    await _fsAfterChange(_fsState.identity);
    // 不跳页：类型页不动，新装插件从未装配区段移入已装配区段，浏览上下文保持
  } catch (err) {
    _fsState.error = _fsInstallErrorText(err);
    _fsState.lastFailed = { packageName, version };
  } finally {
    _fsState.busy = false;
    _fsState.installingPkg = null;
    _fsStopTick();
    _fsRender();
  }
};

const _fsInstallBuiltin = async function(runtimeName) {
  if (_fsState.busy) return;
  _fsState.busy = true;
  try {
    await _fsMutateLayer(_fsState.identity, (sparse) => {
      sparse[runtimeName] = {
        ...(sparse[runtimeName] && typeof sparse[runtimeName] === 'object' ? sparse[runtimeName] : {}),
        $mount: { kind: 'builtin' },
      };
    });
    await _fsAfterChange(_fsState.identity);
  } catch (err) {
    _fsState.error = String(err?.message || err);
  } finally {
    _fsState.busy = false;
    _fsRender();
  }
};

/**
 * 多 feature 包的 feature 级启用/禁用（ADR-0052）：改 $mount.disabledFeatures，
 * 包本身仍装配。工具面随下次 runtime 启动生效；面板与数据面按包保留。
 */
export async function _fsSetDisabledFeatures(identity, runtimeName, disabledFeatures) {
  // 与 _fsRemoveFor 同属挂载管理页入口：身份表可能尚未经总览建立，先补齐
  await _fsEnsureIdentities();
  const scope = _fsScopes()[identity];
  if (!scope) throw new Error('unknown identity: ' + identity);
  await _fsMutateLayer(identity, (sparse) => {
    const entry = sparse[runtimeName];
    if (!entry || typeof entry !== 'object' || !entry.$mount || entry.$mount.kind === 'builtin') {
      throw new Error('not a repository mount: ' + runtimeName);
    }
    const mount = entry.$mount;
    const next = { package: mount.package, version: mount.version };
    if (mount.enabled === false) next.enabled = false;
    const clean = [...new Set((disabledFeatures || [])
      .map((name) => String(name || '').trim())
      .filter(Boolean))];
    if (clean.length) next.disabledFeatures = clean;
    entry.$mount = next;
  });
  await _fsAfterChange(identity);
}

/** 挂载管理页的移除按钮：带身份参数，不依赖商店当前的打开状态。 */
export async function _fsRemoveFor(identity, runtimeName) {
  if (_fsState.busy) return;
  _fsState.busy = true;
  try {
    await _fsMutateLayer(identity, (sparse) => { delete sparse[runtimeName]; });
    await _fsAfterChange(identity);
  } catch (err) {
    _fsState.error = String(err?.message || err);
  } finally {
    _fsState.busy = false;
    _fsRender();
  }
}

const _fsSelectVersion = function(packageName, selectEl) {
  const card = selectEl.closest('[data-fs-package]');
  if (card) card.dataset.fsVersion = selectEl.value;
};

// ── 渲染 ───────────────────────────────────────────────────────

function _fsMountedMap() {
  const mounts = _fsState.overview?.mounts?.[_fsState.identity];
  return mounts && typeof mounts === 'object' ? mounts : {};
}

/**
 * catalog 快照（feature-catalog 域与面板/挂载页共用同一份模块级缓存）。
 * 未就绪返回 null（分组落待归类兜底组）；phOpenFeatureStore 打开时预加载。
 */
function _fsCatalog() {
  return getFeatureCatalogSnapshot();
}

/** 商店货架卡片：复用 Features 面板 feature-card 结构；surface 有值时带声明面数量行。 */
function _fsCard(item, control, extraAttr) {
  const surfaceHtml = (window.ClawFW && window.ClawFW.phSurfaceDetail)
    ? window.ClawFW.phSurfaceDetail(item.surface) : '';
  const showId = item.displayName !== item.name;
  return '<div class="feature-card" style="cursor:default;"' + (extraAttr || '') + ' title="' + escapeHtml(item.name) + '">'
    + '<div class="feature-card-top">'
    + '<div class="feature-card-main">'
    + '<span class="feature-card-dot"></span>'
    + '<div style="min-width:0;">'
    + '<div class="feature-card-name">' + escapeHtml(item.displayName)
    + (showId ? ' <span class="feature-detail-id">' + escapeHtml(item.name) + '</span>' : '') + '</div>'
    + (item.description ? '<div class="feature-card-file">' + escapeHtml(item.description) + '</div>' : '')
    + '</div>'
    + '</div>'
    + '<div class="feature-card-badges">' + control + '</div>'
    + '</div>'
    + surfaceHtml
    + '</div>';
}

/** 已装配区段卡片：徽章与动作沿用旧清单语义（默认装配只读、missing、设置、移除）。 */
function _fsMountedCard(feature, builtinItems, packageNames) {
  const runtimeName = feature._mountRuntimeName;
  const mount = feature._mount;
  // 默认装配源条目（ADR-0046 2026-11-19 修订）：声明在 global 层，本身份层
  // 的移除动作对它无效，移除入口在插件管理器（设置菜单 → 插件管理）
  const isGlobal = mount.layerId === 'global';
  const isWorkspacePackage = packageNames.get(runtimeName)?.scopeAgentId === _fsScopes()[_fsState.identity]?.agentId;
  const globalBadge = (isGlobal
    ? '<span class="feature-prov-badge">' + escapeHtml(_fsT('默认', 'default')) + '</span>'
    : '')
    + (isWorkspacePackage
      ? '<span class="feature-prov-badge" title="' + escapeHtml(_fsT('空间私有插件包', 'Workspace-private package')) + '">'
        + escapeHtml(_fsT('本空间', 'Workspace')) + '</span>'
      : '');
  // builtin 装配无 package/version（不走 tgz 仓库），徽章显示来源而非包坐标
  const status = mount.missing
    ? globalBadge + '<span class="feature-badge status-removed">' + escapeHtml(_fsT('包已不在仓库', 'missing')) + '</span>'
    : globalBadge + (mount.kind === 'builtin'
      ? '<span class="feature-prov-badge">' + escapeHtml(_fsT('扩展', 'extension')) + '</span>'
      : '<span class="feature-prov-badge">' + escapeHtml(`${mount.package}@${mount.version}`) + '</span>');
  const btn = isGlobal
    ? '<button type="button" class="settings-icon-btn danger" disabled style="opacity:0.35;" title="' + escapeHtml(_fsT('来自默认装配，在 设置 → 插件管理 中移除', 'From default assembly; remove via Settings → Plugin Manager')) + '">' + _FS_REMOVE_ICON_SVG + '</button>'
    : '<button type="button" class="settings-icon-btn danger" title="' + escapeHtml(_fsT('移除', 'Remove')) + '" data-action="featureStore.removeMount" data-identity="' + escapeHtml(_fsState.identity) + '" data-name="' + escapeHtml(runtimeName) + '">' + _FS_REMOVE_ICON_SVG + '</button>';
  // 参数入口只跳转到本空间设置页的「参数配置」（工作空间层唯一编辑面），
  // 不在这里另开配置弹窗：同一层不应有两个编辑入口。builtin 的配置家在
  // 同一个「参数配置」列表里，无需区分。
  const settingsBtn = !mount.missing
    ? '<button type="button" class="settings-icon-btn" title="' + escapeHtml(_fsT('在本空间参数配置中编辑', 'Edit in this workspace\'s parameters')) + '" data-action="phSettings.openFeatureConfig" data-identity="' + escapeHtml(_fsState.identity) + '" data-name="' + escapeHtml(runtimeName) + '">' + _FS_GEAR_ICON_SVG + '</button>'
    : '';
  // displayName 与可安装区同源（builtin title / 包 displayName），查不到落回 runtime 名
  const pkg = packageNames.get(runtimeName);
  const displayName = (mount.kind === 'builtin' ? builtinItems.get(runtimeName)?.title : pkg?.displayName) || runtimeName;
  return _fsCard({
    name: runtimeName,
    displayName,
    description: '',
    surface: mount.kind === 'builtin' ? (builtinItems.get(runtimeName)?.surface || null) : null,
  }, settingsBtn + status + btn);
}

/**
 * 商店统一类型分组：已装配与可安装条目一起过 catalog 类型推导（join key =
 * runtimeName，与 Features 面板同源），类型是商店的上级轴。装配状态不参与
 * 分组——每个条目带 `_mount`（已装配）或 `_item`（可安装货架卡）标记，
 * 由渲染层在类型页内分「已装配 / 未装配」上下区段。
 */
function _fsBuildTypeGroups(mountedMap, mountedByPackage) {
  const identity = _fsState.identity;
  const items = [];
  for (const item of (_fsState.overview?.builtin || [])) {
    // 已装配的不上货架（装配状态在内容区「已装配」区段呈现）
    if (mountedMap[item.runtimeName]) continue;
    if (!(item.identities || []).includes(identity)) continue;
    items.push({
      name: item.runtimeName,
      displayName: item.title || item.runtimeName,
      description: item.description || '',
      surface: item.surface || null,
      control: '<button type="button" class="fs-list-add" data-action="featureStore.installBuiltin" data-name="' + escapeHtml(item.runtimeName) + '">' + escapeHtml(_fsT('+ 添加', '+ Add')) + '</button>',
    });
  }
  const scopeAgentId = _fsScopes()[identity]?.agentId || '';
  for (const pkg of (_fsState.overview?.packages || [])) {
    // 空间私有包只对其所属空间可见（ADR-0046 空间级仓库）
    if (pkg.scopeAgentId && pkg.scopeAgentId !== scopeAgentId) continue;
    const runtimeKey = _fsRuntimeKey(pkg.package);
    // 已装配的包不上货架
    if (mountedByPackage.has(pkg.package)) continue;
    const versionOptions = (pkg.versions || []).map((v) =>
      '<option value="' + escapeHtml(v.version) + '">' + escapeHtml(v.version) + '</option>'
    ).join('');
    const latest = pkg.versions?.[0]?.version || '';
    // 安装中卡片（本地发起或服务端后台进行）：按钮进计时态，版本选择禁用
    const busyPkg = _fsState.installingPkg || _fsServerInstalling();
    const isInstalling = busyPkg === pkg.package;
    const addButton = isInstalling
      ? '<button type="button" class="fs-list-add" disabled style="opacity:0.7;">'
        + escapeHtml(_fsT('安装中… ' + _fsInstallSeconds() + 's', 'Installing… ' + _fsInstallSeconds() + 's')) + '</button>'
      : '<button type="button" class="fs-list-add"' + (busyPkg ? ' disabled style="opacity:0.7;"' : '')
        + ' data-action="featureStore.install" data-package="' + escapeHtml(pkg.package) + '" data-version="' + escapeHtml(latest) + '">'
        + escapeHtml(_fsT('+ 添加', '+ Add')) + '</button>';
    const scopeBadge = pkg.scopeAgentId
      ? '<span class="feature-prov-badge" title="' + escapeHtml(_fsT('导入到本空间的私有插件包', 'Private package imported into this workspace')) + '">'
        + escapeHtml(_fsT('本空间', 'Workspace')) + '</span>'
      : '';
    // 私有包可删除（只删本空间仓库；全局库存包的删除入口在插件管理器）
    const deleteButton = pkg.scopeAgentId
      ? '<button type="button" class="settings-icon-btn danger" title="' + escapeHtml(_fsT('从本空间仓库删除该版本', 'Delete this version from the workspace repository')) + '"'
        + ' data-action="featureStore.deletePackage" data-package="' + escapeHtml(pkg.package) + '" data-version="' + escapeHtml(latest) + '">' + _FS_REMOVE_ICON_SVG + '</button>'
      : '';
    const control = scopeBadge + (pkg.versions?.length > 1
      ? '<select class="fs-select"' + (busyPkg ? ' disabled' : '') + ' data-action="featureStore.selectVersion" data-event="change" data-package="' + escapeHtml(pkg.package) + '">' + versionOptions + '</select>'
      : '<span style="font-size:12px;color:var(--text-secondary);">' + escapeHtml(latest) + '</span>')
      + addButton + deleteButton;
    items.push({
      name: runtimeKey,
      displayName: pkg.displayName || runtimeKey,
      description: pkg.description || pkg.package,
      surface: null, // 仓库包装配无声明面计数（与挂载管理页同口径）
      control,
      extraAttr: ' data-fs-package="' + escapeHtml(pkg.package) + '" data-fs-version="' + escapeHtml(pkg.versions?.[0]?.version || '') + '"',
    });
  }

  // 已装配条目（含 missing：声明仍在本层，移除后回到未装配区段）
  const builtinItems = new Map((_fsState.overview?.builtin || []).map((item) => [item.runtimeName, item]));
  const mountedFeatures = Object.entries(mountedMap).map(([runtimeName, mount]) => ({
    name: runtimeName,
    description: '',
    surface: mount.kind === 'builtin' ? (builtinItems.get(runtimeName)?.surface || null) : null,
    _mount: mount,
    _mountRuntimeName: runtimeName,
  }));

  const features = [
    ...mountedFeatures,
    ...items.map((item) => ({ name: item.name, description: item.description, surface: item.surface, _item: item })),
  ];
  if (!features.length) return [];

  const catalog = _fsCatalog();
  // enrich 兼容形状：声明面计数喂给能力推导（商店不提供能力筛选，仅供分组一致性）
  const feed = features.map((feature) => ({
    ...feature,
    tools: [],
    toolCount: feature.surface ? feature.surface.tools : 0,
    hookCount: feature.surface ? feature.surface.hooks : 0,
    skillCount: feature.surface ? feature.surface.skills : undefined,
  }));
  const commandFeatures = new Map(
    features.filter((i) => i.surface && i.surface.commands > 0).map((i) => [i.name, i.surface.commands]),
  );
  return catalog
    ? groupFeaturesByType(feed, catalog, 'all', 'all', { commandFeatures })
    : [{ id: '_unmapped', features: feed }];
}

/**
 * 商店主体：类型是上级轴（分页器，恒显示——即便只有「全部」一档），
 * 装配状态是内容区内的上下区段（已装配在上、未装配在下）。
 * 计数语义 = "点这一档会看到几个"（该类型下已装 + 未装总数）。
 */
function _fsRenderStoreBody(mountedMap, mountedByPackage) {
  const groups = _fsBuildTypeGroups(mountedMap, mountedByPackage);
  const totalCount = groups.reduce((sum, group) => sum + group.features.length, 0);
  const validCategory = groups.some((group) => group.id === _fsState.category);
  if (_fsState.category !== 'all' && !validCategory) _fsState.category = 'all';

  const categoryTabs = [
    { id: 'all', label: _fsT('全部', 'All'), count: totalCount },
    ...groups.map((group) => ({
      id: group.id,
      // 桥接期：t 定义于 i18n.js（classic 顶层函数，i18n 域收敛时移除）
      label: window.t(group.id === '_unmapped' ? 'feature_cat_unmapped' : 'feature_type_' + group.id),
      count: group.features.length,
    })),
  ].map((tab) => '<button type="button" class="fs-category-tab' + (_fsState.category === tab.id ? ' active' : '')
    + '" data-action="featureStore.category" data-category="' + escapeHtml(tab.id) + '">'
    + escapeHtml(tab.label) + '<span class="fs-tab-count">' + tab.count + '</span></button>').join('');

  const selected = _fsState.category === 'all'
    ? groups.flatMap((group) => group.features)
    : (groups.find((group) => group.id === _fsState.category)?.features || []);
  const mountedFeatures = selected.filter((feature) => feature._mount);
  const availableFeatures = selected.filter((feature) => feature._item);

  const builtinItems = new Map((_fsState.overview?.builtin || []).map((item) => [item.runtimeName, item]));
  // 同名包可能同时有全局与私有两条货架项：私有优先（与解析优先级一致）
  const installedScopeAgentId = _fsScopes()[_fsState.identity]?.agentId || '';
  const packageNames = new Map();
  const scoped = (_fsState.overview?.packages || [])
    .filter((pkg) => !pkg.scopeAgentId || pkg.scopeAgentId === installedScopeAgentId);
  for (const pkg of scoped) packageNames.set(_fsRuntimeKey(pkg.package), pkg);

  const mountedHtml = mountedFeatures.length
    ? '<div class="feature-grid ph-mount-grid">'
      + mountedFeatures.map((feature) => _fsMountedCard(feature, builtinItems, packageNames)).join('') + '</div>'
    : '<div class="fs-store-empty fs-store-empty-slim">' + escapeHtml(_fsT(
      '此类型暂无已装配插件。',
      'No installed plugins in this type yet.',
    )) + '</div>';
  const availableHtml = availableFeatures.length
    ? '<div class="feature-grid ph-mount-grid fs-available-grid">'
      + availableFeatures.map((feature) => _fsCard(feature._item, feature._item.control, feature._item.extraAttr)).join('') + '</div>'
    : '<div class="fs-store-empty fs-store-empty-slim">' + escapeHtml(_fsT(
      '没有可安装的插件：仓库暂无新包，或可用的都已装配。',
      'Nothing to install: the repository has no new packages, or everything available is already installed.',
    )) + '</div>';

  const section = (dotClass, label, count, cardsHtml) =>
    '<section class="fs-status-section"><div class="fs-status-section-head">'
    + '<span class="fs-status-dot ' + dotClass + '"></span>'
    + escapeHtml(label) + '<span class="fs-tab-count">' + count + '</span>'
    + '</div>' + cardsHtml + '</section>';

  return '<div class="fs-category-tabs" role="tablist">' + categoryTabs + '</div>'
    + '<div class="fs-store-panel">'
    + section('fs-status-dot-installed', _fsT('已装配', 'Installed'), mountedFeatures.length, mountedHtml)
    + section('fs-status-dot-not-installed', _fsT('未装配', 'Not installed'), availableFeatures.length, availableHtml)
    + '</div>';
}

function _fsRender() {
  const host = _fsHost();
  if (!_fsState.open) { host.innerHTML = ''; return; }
  const scope = _fsScopeOrFallback(_fsState.identity);

  let body;
  if (!_fsState.overview && !_fsState.error) {
    body = '<div class="ph-settings-empty" style="padding:32px 0;">' + escapeHtml(_fsT('加载中...', 'Loading...')) + '</div>';
  } else if (_fsState.error && !_fsState.overview) {
    body = '<div class="ph-settings-empty" style="padding:32px 0;color:var(--danger,#e5484d);">' + escapeHtml(_fsState.error) + '</div>';
  } else {
    const mountedMap = _fsMountedMap();
    const mountedByPackage = new Map(
      Object.entries(mountedMap).map(([runtimeName, mount]) => [mount.package, { runtimeName, mount }])
        // builtin 无 package（不走 tgz 货架）；missing 也算已装配声明（移除后可重装）
        .filter(([, v]) => v.mount.kind !== 'builtin'),
    );
    body = _fsRenderStoreBody(mountedMap, mountedByPackage);
  }

  const errorBanner = (_fsState.error && _fsState.overview)
    ? '<div class="fs-error-banner">' + escapeHtml(_fsState.error)
      + (_fsState.lastFailed
        ? ' <button type="button" class="fs-list-add" style="margin-left:8px;" data-action="featureStore.install"'
          + ' data-package="' + escapeHtml(_fsState.lastFailed.packageName) + '" data-version="' + escapeHtml(_fsState.lastFailed.version) + '">'
          + escapeHtml(_fsT('重试', 'Retry')) + '</button>'
        : '')
      + '</div>'
    : '';

  host.innerHTML = [
    '<div class="feature-detail-overlay">',
    '<div class="feature-detail-window ph-settings-window" style="position:relative;">',
    '<div class="feature-detail-head">',
    '<div style="display:flex;align-items:center;gap:4px;">',
    '<button class="feature-detail-close" type="button" title="' + _fsT('返回', 'Back') + '" data-action="featureStore.close" style="margin-right:8px;font-size:16px;"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"></path><path d="M19 12H5"></path></svg></button>',
    '<div>',
      '<div class="feature-detail-title">' + escapeHtml(_fsT('添加插件', 'Add Plugins')) + '</div>',
      '<div class="feature-detail-subtitle">' + escapeHtml(_fsT(
        '从插件仓库为 ' + _fsT(scope.labelZh, scope.labelEn) + ' 安装（首次需联网），对新会话生效',
        'Install plugins for ' + _fsT(scope.labelZh, scope.labelEn) + ' from the feature repository (first install needs internet); takes effect on new sessions'
      )) + '</div>',
    '</div>',
    '</div>',
    '<div class="feature-detail-head-actions">',
    '<button type="button" class="settings-btn settings-btn-secondary" title="' + escapeHtml(_fsT('从本地 tgz 导入到本空间仓库（只有本空间可见）', 'Import a tgz into this workspace repository (private to this workspace)')) + '" data-action="featureStore.openUpload">' + escapeHtml(_fsT('导入到本空间', 'Import')) + '</button>',
    '<button class="feature-detail-close" type="button" data-action="featureStore.close">&times;</button>',
    '</div>',
    '</div>',
    errorBanner,
    // 复用挂载管理页同款主体容器（24px 左右缘 + flex gap 14px 分组间距）
    '<div class="ph-mounts-body" style="overflow-y:auto;flex:1;">' + body + '</div>',
    '</div>',
    '</div>',
    _fsRenderImportDialog(),
    _fsRenderUploadingDialog(),
  ].join('');
}

// ── 本空间 tgz 导入（ADR-0046 空间级仓库）────────────────────────
// 与插件管理器的全局导入共用服务端链路（parse_upload / confirm_import），
// 区别只在归属：带 agentId 上传 → 落该工作空间私有仓库，其他空间不可见。

function _fsImportAgentId() {
  return _fsScopes()[_fsState.identity]?.agentId || '';
}

function _fsRenderUploadingDialog() {
  const u = _fsState.uploading;
  if (!u) return '';
  return [
    '<div class="feature-detail-overlay">',
    '<div class="feature-detail-window" style="max-width:420px;">',
    '<div class="feature-detail-head"><div>',
    '<div class="feature-detail-title">' + escapeHtml(_fsT('上传插件包', 'Uploading Plugin Package')) + '</div>',
    '<div class="feature-detail-subtitle">' + escapeHtml(_fsT('完成后需确认才导入本空间仓库。', 'You review the package before it is imported into this workspace.')) + '</div>',
    '</div></div>',
    '<div style="padding:18px 22px;font-size:13px;">',
    '<div style="margin-bottom:8px;word-break:break-all;">' + escapeHtml(u.name) + '</div>',
    '<div id="fs-import-upload-progress">' + u.done + ' / ' + u.total + '</div>',
    '</div>',
    '</div>',
    '</div>',
  ].join('');
}

function _fsRenderImportDialog() {
  const pending = _fsState.import;
  if (!pending) return '';
  const summary = pending.summary || {};
  const panels = Array.isArray(summary.ui?.panels) ? summary.ui.panels : [];
  const serverPrefix = typeof summary.server?.prefix === 'string' ? summary.server.prefix : '';
  const featureTypes = Array.isArray(summary.featureTypes) ? summary.featureTypes : [];
  return [
    '<div class="feature-detail-overlay">',
    '<div class="feature-detail-window" style="max-width:460px;">',
    '<div class="feature-detail-head">',
    '<div>',
    '<div class="feature-detail-title">' + escapeHtml(_fsT('导入到本空间仓库', 'Import to Workspace Repository')) + '</div>',
    '<div class="feature-detail-subtitle">' + escapeHtml(_fsT(
      '导入后只有本空间可见、可装配；确认后即入仓库。',
      'After import, only this workspace can see and mount it.',
    )) + '</div>',
    '</div>',
    '<button class="feature-detail-close" type="button" data-action="featureStore.cancelImport">&times;</button>',
    '</div>',
    '<div class="fw-import-result">',
    '<div class="fw-import-card">',
    '<div class="fw-import-title">' + escapeHtml(summary.name || summary.id || summary.fileName || '-') + '</div>',
    '<div class="fw-import-meta">' + escapeHtml([summary.packageName, summary.version, summary.fileName].filter(Boolean).join(' · ')) + '</div>',
    summary.description ? '<div class="fw-import-meta">' + escapeHtml(summary.description) + '</div>' : '',
    '<div class="workspace-tag-list">'
    + featureTypes.map((type) => '<span class="workspace-tag">' + escapeHtml(type) + '</span>').join('')
    + (panels.length ? '<span class="workspace-tag">' + escapeHtml(_fsT('面板 × ' + panels.length, 'UI panels × ' + panels.length)) + '</span>' : '')
    + (serverPrefix ? '<span class="workspace-tag">' + escapeHtml(_fsT('数据服务 /' + serverPrefix, 'data service /' + serverPrefix)) + '</span>' : '')
    + '</div>',
    '</div>',
    '<div class="workspace-actions" style="justify-content:flex-end;">',
    '<button class="workspace-action secondary" type="button" data-action="featureStore.cancelImport">' + escapeHtml(_fsT('取消', 'Cancel')) + '</button>',
    '<button class="workspace-action" type="button" data-action="featureStore.confirmImport">' + escapeHtml(_fsT('导入到本空间', 'Import')) + '</button>',
    '</div>',
    '</div>',
    '</div>',
    '</div>',
  ].join('');
}

function _fsOpenUpload() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.tgz';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    _fsState.uploading = { name: file.name, done: 0, total: Math.max(1, Math.ceil(file.size / (512 * 1024))) };
    _fsRender();
    try {
      _fsState.import = await uploadTgzChunked(file, {
        agentId: _fsImportAgentId(),
        onProgress: (fraction) => {
          if (!_fsState.uploading) return;
          _fsState.uploading.done = Math.round(fraction * _fsState.uploading.total);
          const el = document.getElementById('fs-import-upload-progress');
          if (el) el.textContent = _fsState.uploading.done + ' / ' + _fsState.uploading.total;
        },
      });
    } catch (error) {
      window.alert((getCurrentLanguage() === 'zh' ? '上传 tgz 失败：' : 'Failed to upload tgz: ') + (error?.message || error));
    } finally {
      _fsState.uploading = null;
      _fsRender();
    }
  };
  input.click();
}

async function _fsCancelImport() {
  const uploadId = _fsState.import?.uploadId;
  _fsState.import = null;
  _fsRender();
  if (uploadId) {
    await fetch('/protoclaw/feature_repository/cancel_import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId }),
    }).catch((e) => console.warn(e));
  }
}

async function _fsConfirmImport() {
  const pending = _fsState.import;
  if (!pending?.uploadId) return;
  try {
    const resp = await fetch('/protoclaw/feature_repository/confirm_import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: pending.uploadId }),
    });
    if (!resp.ok) throw new Error(await resp.text().catch(() => 'import failed'));
    _fsState.import = null;
    await _fsAfterChange(_fsState.identity);
    await _fsReloadOverview();
  } catch (error) {
    window.alert((getCurrentLanguage() === 'zh' ? '导入失败：' : 'Import failed: ') + (error?.message || error));
  } finally {
    _fsRender();
  }
}

/** 从本空间私有仓库删除某版本 tgz（装配中的包会被服务端 409 拒绝）。 */
async function _fsDeletePackage(packageName, version) {
  if (_fsState.busy) return;
  const label = packageName + (version ? '@' + version : '');
  const confirmed = window.confirm(_fsT(
    '从本空间仓库删除 ' + label + '？删除后需重新导入才能装配。',
    'Delete ' + label + ' from the workspace repository? Re-import is required to assemble it again.',
  ));
  if (!confirmed) return;
  _fsState.busy = true;
  _fsState.error = '';
  try {
    const resp = await fetch('/protoclaw/feature_repository/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageName, version, agentId: _fsImportAgentId() }),
    });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(_fsDeleteErrorText(payload, resp.statusText));
    await _fsAfterChange(_fsState.identity);
    await _fsReloadOverview();
  } catch (error) {
    window.alert(_fsT('删除失败：' + (error?.message || error), 'Delete failed: ' + (error?.message || error)));
  } finally {
    _fsState.busy = false;
    _fsRender();
  }
}

// ── 面板开关（ph-settings 的入口卡片调用）────────────────

export async function phOpenFeatureStore(identity) {
  _fsState.open = true;
  // 身份由打开上下文决定（配置编辑器/挂载管理页传入）。
  _fsState.identity = identity || 'main';
  _fsState.overview = null;
  _fsState.error = '';
  _fsState.busy = false;
  _fsState.installingPkg = null;
  _fsState.lastFailed = null;
  _fsState.category = 'all';
  _fsState.import = null;
  _fsState.uploading = null;
  _fsStopTick();
  _fsRender();
  // catalog 与 overview 并行预载；catalog 失败不阻断（分组落待归类兜底组）
  await Promise.all([
    _fsReloadOverview(),
    loadFeatureCatalog().catch(() => {}),
  ]);
  // 身份合法性在总览到达后才能判断：打开上下文给的身份不在注册表时回落
  // `main`，没有则取第一个注册身份（见 _fsResolveIdentity）。
  _fsState.identity = _fsResolveIdentity(_fsState.identity);
  _fsRender();
}

export function phCloseFeatureStore() {
  _fsState.open = false;
  _fsState.busy = false;
  _fsState.installingPkg = null;
  // 上传中的 tgz 不强制中断（服务端待确认态 10 分钟过期）；重开面板时可继续
  _fsState.uploading = null;
  _fsStopTick();
  // 本地发起的安装不中断：服务端单飞队列继续跑完，重开面板时经
  // overview.installing 显示进行中状态，完成结果由 overview 自然呈现
  _fsRender();
}

// ── 事件接线（data-action="featureStore.*"）───────────────────────
// phOpenFeatureStore / _fsRemoveFor 另被 ph-settings.js 与配置编辑器的
// 注册块经 window 转调，保留导出；其余动作的消费面仅本模块模板。

window.ClawFW.actions.registerMany({
  // 版本取卡片上的当前选择（版本下拉改动落 data-fs-version），重试按钮不在
  // 卡片内，回落到按钮自身携带的版本
  'featureStore.install': (el) => _fsInstall(
    el.dataset.package,
    el.closest('[data-fs-package]')?.dataset.fsVersion || el.dataset.version,
  ),
  'featureStore.installBuiltin': (el) => _fsInstallBuiltin(el.dataset.name),
  'featureStore.removeMount': (el) => _fsRemoveFor(el.dataset.identity, el.dataset.name),
  'featureStore.selectVersion': (el) => _fsSelectVersion(el.dataset.package, el),
  'featureStore.category': (el) => {
    _fsState.category = el.dataset.category || 'all';
    _fsRender();
  },
  'featureStore.close': () => phCloseFeatureStore(),
  'featureStore.openUpload': () => _fsOpenUpload(),
  'featureStore.confirmImport': () => _fsConfirmImport(),
  'featureStore.cancelImport': () => _fsCancelImport(),
  'featureStore.deletePackage': (el) => _fsDeletePackage(
    el.dataset.package,
    el.closest('[data-fs-package]')?.dataset.fsVersion || el.dataset.version,
  ),
});

// ══ 插件管理器（全局级治理入口，ADR-0046）══════════════════════
// 与身份商店共用数据面与辅助函数（_fsT/_fsFetchJson/_fsCard/层读写）；
// 状态独立（两个弹窗可先后打开，互不抢占渲染宿主）。

// global 层写回锚点：agentId 仅用于层清单解析（global 层路径对所有身份一致，
// 见 server 侧 resolveWriteTarget 的 global 回落），因此取总览 identities 的
// 第一个注册身份即可，不写死某个 APP；总览尚未到达时保留原固定值兜底。
function _pmGlobalScope() {
  const first = _fsScopes()[_fsFirstIdentity()];
  return { agentId: first?.agentId || 'programming-helper', layerId: 'global' };
}

let _pmState = {
  open: false,
  overview: null,
  error: '',
  busy: false,          // 单飞：装配/卸载进行中禁用其他写操作（默认装配瞬时，无计时器）
  lastFailed: null,     // 最近一次装配失败的包（错误横幅重试入口）
  // tgz 上传导入的待确认状态（parse_upload / 分片上传的 { uploadId, summary }）。
  // 导入只入仓库，装配仍走货架卡片——与 ADR-0045「导入与装配分离」一致
  import: null,
  // 上传进行中状态（{ name, done, total }）：大包走分片上传期间显示进度
  uploading: null,
};

// ── 插件设置弹窗（ADR-0046 落地第 1 步：配置入口从 Feature 配置编辑器归位）──
//
// 服务对象是 tgz 仓库包装配项（如 agentero 的 vaultPath）：配置参数在插件
// 卡片就地打开，层 tab 提供「全局默认 | 本空间」两级编辑（数据面全复用
// resolved API + PUT layer，两态语义复用 feature-setup-core 的跟随/接管
// 模型，与 Feature 配置编辑器同源）。builtin（官方可选插件）的配置面板
// 本就是 Feature 配置编辑器的官方清单，语义无错位，不在此重复提供入口。
let _fsSettings = {
  open: false,
  busy: false,
  runtimeName: '',
  displayName: '',
  manifest: null,   // { settings: { properties } } | null（无配置参数）
  resolved: null,   // resolved API 缓存（layers + merged）
  scopeId: 'global', // 该弹窗只编辑全局默认层
  agentId: '',       // 包的 settings 声明按哪个身份的装配事实取（resolved/PUT 寻址）
  error: '',
};

/**
 * 设置弹窗的字段行视图数据（纯函数，测试锚点）。
 * manifestEntry 形如 system_feature_manifests 的 { featureName, manifest }；
 * resolved 为 resolved API 响应；scopeId 为当前编辑层。返回行数组：
 * { key, prop, state, controlValue, showReset, upstreamLabel, groupLabel }。
 */
export function _fsSettingsRows(manifestEntry, resolved, scopeId) {
  const properties = manifestEntry?.manifest?.settings?.properties;
  if (!properties || typeof properties !== 'object') return null;
  const sections = [{ featureName: manifestEntry.featureName, props: properties, propKeys: Object.keys(properties) }];
  const layers = Array.isArray(resolved?.layers) ? resolved.layers : [];
  const states = fsFieldStates(sections, layers, scopeId);
  const rows = [];
  for (const [key, prop] of Object.entries(properties)) {
    if (prop?.type === 'group') {
      for (const [subKey, subProp] of Object.entries(prop.properties || {})) {
        const fullKey = `${manifestEntry.featureName}.${key}.${subKey}`;
        rows.push(_fsSettingsRow(fullKey, subProp, states.get(fullKey), scopeId, key));
      }
      continue;
    }
    const fullKey = `${manifestEntry.featureName}.${key}`;
    rows.push(_fsSettingsRow(fullKey, prop, states.get(fullKey), scopeId, null));
  }
  return rows;
}

/** 单行组装：控件值（接管→本层；跟随→上游最近层值，无则 manifest 默认）。 */
function _fsSettingsRow(fullKey, prop, state, scopeId, groupLabel) {
  return {
    key: fullKey,
    prop,
    state: state || { status: 'follow', upstream: { kind: 'default' } },
    controlValue: fsControlValue(state, prop),
    showReset: fsShowReset(scopeId, state, prop),
    upstreamLabel: state?.upstream?.kind === 'layer'
      ? (state.upstream.label || '') + (state.status === 'takeover' ? '' : '')
      : '',
    groupLabel: groupLabel || null,
  };
}

function _pmHost() {
  let host = document.getElementById('claw-plugin-manager-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'claw-plugin-manager-host';
    document.body.appendChild(host);
  }
  return host;
}

async function _pmReloadOverview() {
  _pmState.error = '';
  try {
    _pmState.overview = await _fsLoadOverview();
  } catch (err) {
    _pmState.overview = null;
    _pmState.error = String(err?.message || err);
  }
}

/** 全局卸载：global 层 sparse 读改写（删除 $mount 声明键） */
const _pmRemoveGlobal = async function(runtimeName) {
  if (_pmState.busy) return;
  _pmState.busy = true;
  try {
    const globalScope = _pmGlobalScope();
    const sparse = await _fsLoadLayerSparse(globalScope);
    delete sparse[runtimeName];
    await _fsSaveLayer(globalScope, sparse);
    await _fsAfterChange();
    await _pmReloadOverview();
  } catch (err) {
    _pmState.error = String(err?.message || err);
  } finally {
    _pmState.busy = false;
    _pmRender();
  }
};

/** 默认装配：identity='global' 瞬时（仅校验 plan），无计时态 */
const _pmInstallGlobal = async function(packageName, version) {
  if (_pmState.busy) return;
  _pmState.busy = true;
  _pmState.error = '';
  _pmRender();
  try {
    await _fsFetchJson('/api/feature-store/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity: 'global', packageName, version }),
    });
    await _fsAfterChange();
    await _pmReloadOverview();
  } catch (err) {
    _pmState.error = _fsInstallErrorText(err);
    _pmState.lastFailed = { packageName, version };
  } finally {
    _pmState.busy = false;
    _pmRender();
  }
};

const _pmSelectVersion = function(packageName, selectEl) {
  const card = selectEl.closest('[data-pm-package]');
  if (card) card.dataset.pmVersion = selectEl.value;
};

// ── tgz 上传导入（parse → 确认 → 入仓库；装配走货架卡片）────────────

function _pmOpenUpload() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.tgz';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    // 大包自动分片（公网网关对单请求体积有限制，直传会被 413 拒绝）
    _pmState.uploading = { name: file.name, done: 0, total: Math.max(1, Math.ceil(file.size / (512 * 1024))) };
    _pmRender();
    try {
      _pmState.import = await uploadTgzChunked(file, { onProgress: (fraction) => _pmUpdateUploadProgress(fraction) });
    } catch (error) {
      window.alert((getCurrentLanguage() === 'zh' ? '上传 tgz 失败：' : 'Failed to upload tgz: ') + (error?.message || error));
    } finally {
      _pmState.uploading = null;
      _pmRender();
    }
  };
  input.click();
}

/** 分片进度直写 DOM（几百片时不整体重渲染弹窗） */
function _pmUpdateUploadProgress(fraction) {
  if (!_pmState.uploading) return;
  _pmState.uploading.done = Math.round(fraction * _pmState.uploading.total);
  const el = document.getElementById('claw-pm-upload-progress');
  if (el) el.textContent = _pmState.uploading.done + ' / ' + _pmState.uploading.total;
}

/** 上传进行中遮罩（无操作入口：失败自动中止，成功进入导入确认对话框） */
function _pmRenderUploadingDialog() {
  const u = _pmState.uploading;
  if (!u) return '';
  return [
    '<div class="feature-detail-overlay">',
    '<div class="feature-detail-window" style="max-width:420px;">',
    '<div class="feature-detail-head"><div>',
    '<div class="feature-detail-title">' + escapeHtml(_fsT('上传插件包', 'Uploading Plugin Package')) + '</div>',
    '<div class="feature-detail-subtitle">' + escapeHtml(_fsT('大包自动分片传输，请勿关闭弹窗。', 'Large packages are transferred in chunks; keep this dialog open.')) + '</div>',
    '</div></div>',
    '<div style="padding:18px 22px;font-size:13px;">',
    '<div style="margin-bottom:8px;word-break:break-all;">' + escapeHtml(u.name) + '</div>',
    '<div id="claw-pm-upload-progress">' + u.done + ' / ' + u.total + '</div>',
    '</div>',
    '</div>',
    '</div>',
  ].join('');
}

async function _pmCancelImport() {
  const uploadId = _pmState.import?.uploadId;
  _pmState.import = null;
  _pmRender();
  if (uploadId) {
    await fetch('/protoclaw/feature_repository/cancel_import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId }),
    }).catch(e => console.warn(e));
  }
}

async function _pmConfirmImport() {
  const pending = _pmState.import;
  if (!pending?.uploadId) return;
  try {
    const resp = await fetch('/protoclaw/feature_repository/confirm_import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: pending.uploadId }),
    });
    if (!resp.ok) throw new Error(await resp.text().catch(() => 'import failed'));
    _pmState.import = null;
    await _fsAfterChange();
    await _pmReloadOverview();
  } catch (error) {
    window.alert((getCurrentLanguage() === 'zh' ? '导入失败：' : 'Import failed: ') + (error?.message || error));
  } finally {
    _pmRender();
  }
}

/** 导入确认对话框：三面摘要（工具类型 / 面板 / 数据服务）如实展示 */
function _pmRenderImportDialog() {
  const pending = _pmState.import;
  if (!pending) return '';
  const s = pending.summary || {};
  const warnings = Array.isArray(s.warnings) ? s.warnings : [];
  const featureTypes = Array.isArray(s.featureTypes) ? s.featureTypes : [];
  const panels = Array.isArray(s.ui?.panels) ? s.ui.panels : [];
  const serverPrefix = typeof s.server?.prefix === 'string' ? s.server.prefix : '';
  const sizeText = typeof s.size === 'number' ? (s.size > 1048576 ? (s.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(s.size / 1024)) + ' KB') : '';
  return [
    '<div class="feature-detail-overlay">',
    '<div class="feature-detail-window">',
    '<div class="feature-detail-head">',
    '<div>',
    '<div class="feature-detail-title">' + escapeHtml(_fsT('解析插件包', 'Parsed Plugin Package')) + '</div>',
    '<div class="feature-detail-subtitle">' + escapeHtml(_fsT('确认解析结果后导入到仓库；导入后可在下方货架安装。', 'Review the parsed metadata, then import to the repository; install from the shelf below.')) + '</div>',
    '</div>',
    '<button class="feature-detail-close" type="button" data-action="pluginManager.cancelImport">&times;</button>',
    '</div>',
    '<div class="fw-import-result">',
    '<div class="fw-import-card">',
    '<div class="fw-import-title">' + escapeHtml(s.name || s.id || s.fileName || '-') + '</div>',
    '<div class="fw-import-meta">' + escapeHtml([s.packageName, s.version, s.fileName, sizeText].filter(Boolean).join(' · ')) + '</div>',
    s.description ? '<div class="fw-import-meta">' + escapeHtml(s.description) + '</div>' : '',
    '<div class="workspace-tag-list">'
    + featureTypes.map((type) => '<span class="workspace-tag">' + escapeHtml(type) + '</span>').join('')
    + (panels.length ? '<span class="workspace-tag">' + escapeHtml(_fsT('面板 × ' + panels.length, 'UI panels × ' + panels.length)) + '</span>' : '')
    + (serverPrefix ? '<span class="workspace-tag">' + escapeHtml(_fsT('数据服务 /' + serverPrefix, 'data service /' + serverPrefix)) + '</span>' : '')
    + '</div>',
    '</div>',
    warnings.length ? '<div class="fw-import-warning">' + warnings.map((item) => escapeHtml(item)).join('<br>') + '</div>' : '',
    '<div class="workspace-actions" style="justify-content:flex-end;">',
    '<button class="workspace-action secondary" type="button" data-action="pluginManager.cancelImport">' + escapeHtml(_fsT('取消', 'Cancel')) + '</button>',
    '<button class="workspace-action" type="button" data-action="pluginManager.confirmImport">' + escapeHtml(_fsT('导入到仓库', 'Import to Repository')) + '</button>',
    '</div>',
    '</div>',
    '</div>',
    '</div>',
  ].join('');
}

// ── 插件管理器渲染 ─────────────────────────────────────────────

function _pmGlobalMountedMap() {
  const mounts = _pmState.overview?.mounts?.global;
  return mounts && typeof mounts === 'object' ? mounts : {};
}

/** 默认装配区：mounts.global 卡片（生效范围 = 声明 defaultMounts 的工作空间） */
function _pmRenderGlobalSection(mountedMap) {
  const entries = Object.entries(mountedMap);
  if (!entries.length) {
    return '<div class="fs-section-title">' + escapeHtml(_fsT('默认装配', 'Default Assembly')) + '</div>'
      + '<div class="ph-settings-empty" style="padding:16px 0;">' + escapeHtml(_fsT(
        '暂无默认装配的插件。默认装配对声明接受默认装配的工作空间生效。',
        'No default plugins yet. Default assembly applies to workspaces that opted in (defaultMounts).'
      )) + '</div>';
  }
  const packageNames = new Map(
    (_pmState.overview?.packages || []).map((pkg) => [_fsRuntimeKey(pkg.package), pkg]),
  );
  const items = entries.map(([runtimeName, mount]) => {
    const status = mount.missing
      ? '<span class="feature-badge status-removed">' + escapeHtml(_fsT('包已不在仓库', 'missing')) + '</span>'
      : '<span class="feature-prov-badge">' + escapeHtml(`${mount.package}@${mount.version}`) + '</span>';
    const btn = '<button type="button" class="settings-icon-btn danger" title="' + escapeHtml(_fsT('移除默认装配', 'Remove default assembly')) + '" data-action="pluginManager.removeGlobal" data-name="' + escapeHtml(runtimeName) + '">' + _FS_REMOVE_ICON_SVG + '</button>';
    // 全局默认参数入口：与这条默认装配声明同层（global 层）；空间层覆盖在各
    // 工作空间设置 → 参数配置里编辑，管理器不提供第二处空间编辑入口。
    const identityKey = Object.keys(_pmState.overview?.mounts || {})
      .find((key) => _pmState.overview.mounts[key]?.[runtimeName]) || 'main';
    const settingsBtn = mount.missing
      ? ''
      : '<button type="button" class="settings-icon-btn" title="' + escapeHtml(_fsT('编辑全局默认参数', 'Edit global default parameters')) + '" data-action="featureStore.openSettings" data-identity="' + escapeHtml(identityKey) + '" data-name="' + escapeHtml(runtimeName) + '">' + _FS_GEAR_ICON_SVG + '</button>';
    const pkg = packageNames.get(runtimeName);
    return _fsCard({
      name: runtimeName,
      displayName: pkg?.displayName || runtimeName,
      description: pkg?.description || '',
    }, settingsBtn + status + btn);
  }).join('');
  return '<div class="fs-mounted-section"><div class="fs-section-title">' + escapeHtml(_fsT('默认装配', 'Default Assembly')) + '</div>'
    + '<div class="feature-grid ph-mount-grid">' + items + '</div></div>';
}

/** 仓库货架：用户仓库包（已默认装配的不重复列出），版本选择 + 设为默认装配按钮 */
function _pmRenderPackageSections(mountedMap) {
  const mountedByPackage = new Set(
    Object.values(mountedMap).map((mount) => mount.package).filter(Boolean),
  );
  const items = [];
  for (const pkg of (_pmState.overview?.packages || [])) {
    if (mountedByPackage.has(pkg.package)) continue;
    const runtimeKey = _fsRuntimeKey(pkg.package);
    const versionOptions = (pkg.versions || []).map((v) =>
      '<option value="' + escapeHtml(v.version) + '">' + escapeHtml(v.version) + '</option>'
    ).join('');
    const latest = pkg.versions?.[0]?.version || '';
    const addButton = _pmState.busy
      ? '<button type="button" class="fs-list-add" disabled style="opacity:0.7;">' + escapeHtml(_fsT('装配中…', 'Installing…')) + '</button>'
      : '<button type="button" class="fs-list-add" data-action="pluginManager.installGlobal" data-package="' + escapeHtml(pkg.package) + '" data-version="' + escapeHtml(latest) + '">'
        + escapeHtml(_fsT('+ 设为默认', '+ Set as Default')) + '</button>';
    const deleteButton = '<button type="button" class="settings-icon-btn danger" title="' + escapeHtml(_fsT('从仓库删除该版本（装配中的包需先移除装配）', 'Delete this version from the repository (remove assembly first)')) + '"'
      + ' data-action="pluginManager.deletePackage" data-package="' + escapeHtml(pkg.package) + '" data-version="' + escapeHtml(latest) + '">' + _FS_REMOVE_ICON_SVG + '</button>';
    const control = (pkg.versions?.length > 1
      ? '<select class="fs-select"' + (_pmState.busy ? ' disabled' : '') + ' data-action="pluginManager.selectVersion" data-event="change" data-package="' + escapeHtml(pkg.package) + '">' + versionOptions + '</select>'
      : '<span style="font-size:12px;color:var(--text-secondary);">' + escapeHtml(latest) + '</span>')
      + addButton + deleteButton;
    items.push({
      name: runtimeKey,
      displayName: pkg.displayName || runtimeKey,
      description: pkg.description || pkg.package,
      control,
      extraAttr: ' data-pm-package="' + escapeHtml(pkg.package) + '" data-pm-version="' + escapeHtml(latest) + '"',
    });
  }
  if (!items.length) {
    return '<div class="fs-section-title">' + escapeHtml(_fsT('仓库插件', 'Repository Plugins')) + '</div>'
      + '<div class="ph-settings-empty" style="padding:16px 0;">' + escapeHtml(_fsT(
        '仓库暂无可设为默认装配的插件，可上传 tgz 导入。',
        'No plugins available as defaults; upload a tgz to import one.'
      )) + '</div>';
  }
  return '<div class="fs-section-title">' + escapeHtml(_fsT('仓库插件', 'Repository Plugins')) + '</div>'
    + '<div class="feature-grid ph-mount-grid">'
    + items.map((item) => _fsCard(item, item.control, item.extraAttr)).join('')
    + '</div>';
}

function _pmRender() {
  const host = _pmHost();
  if (!_pmState.open) { host.innerHTML = ''; return; }

  let body;
  if (!_pmState.overview && !_pmState.error) {
    body = '<div class="ph-settings-empty" style="padding:32px 0;">' + escapeHtml(_fsT('加载中...', 'Loading...')) + '</div>';
  } else if (_pmState.error && !_pmState.overview) {
    body = '<div class="ph-settings-empty" style="padding:32px 0;color:var(--danger,#e5484d);">' + escapeHtml(_pmState.error) + '</div>';
  } else {
    const mountedMap = _pmGlobalMountedMap();
    body = _pmRenderGlobalSection(mountedMap) + _pmRenderPackageSections(mountedMap);
  }

  const errorBanner = (_pmState.error && _pmState.overview)
    ? '<div class="fs-error-banner">' + escapeHtml(_pmState.error)
      + (_pmState.lastFailed
        ? ' <button type="button" class="fs-list-add" style="margin-left:8px;" data-action="pluginManager.installGlobal"'
          + ' data-package="' + escapeHtml(_pmState.lastFailed.packageName) + '" data-version="' + escapeHtml(_pmState.lastFailed.version) + '">'
          + escapeHtml(_fsT('重试', 'Retry')) + '</button>'
        : '')
      + '</div>'
    : '';

  host.innerHTML = [
    '<div class="feature-detail-overlay">',
    '<div class="feature-detail-window ph-settings-window" style="position:relative;">',
    '<div class="feature-detail-head">',
    '<div>',
    '<div class="feature-detail-title">' + escapeHtml(_fsT('插件管理', 'Plugin Manager')) + '</div>',
    '<div class="feature-detail-subtitle">' + escapeHtml(_fsT(
      '管理插件仓库与默认装配：默认装配对声明接受默认装配的工作空间生效；工作空间级装配在各工作空间的设置内操作。',
      'Manage the plugin repository and default assembly: default assembly applies to workspaces that opted in (defaultMounts); per-workspace assembly lives in each workspace\'s settings.'
    )) + '</div>',
    '</div>',
    '<div class="feature-detail-head-actions">',
    '<button class="settings-btn settings-btn-secondary" type="button" title="' + _fsT('从本地 tgz 文件导入插件包到仓库', 'Import a plugin package (.tgz) from local file into the repository') + '" data-action="pluginManager.openUpload">' + _fsT('上传 tgz', 'Upload tgz') + '</button>',
    '<button class="feature-detail-close" type="button" data-action="pluginManager.close">&times;</button>',
    '</div>',
    '</div>',
    errorBanner,
    // 复用挂载管理页同款主体容器
    '<div class="ph-mounts-body" style="overflow-y:auto;flex:1;">' + body + '</div>',
    '</div>',
    '</div>',
    _pmRenderImportDialog(),
    _pmRenderUploadingDialog(),
  ].join('');
}

export async function clawOpenPluginManager() {
  _pmState.open = true;
  _pmState.overview = null;
  _pmState.error = '';
  _pmState.busy = false;
  _pmState.lastFailed = null;
  _pmState.import = null;
  _pmRender();
  await _pmReloadOverview();
  _pmRender();
}

function _pmClosePluginManager() {
  _pmState.open = false;
  _pmState.busy = false;
  // 待确认导入留在 pending（服务端 10 分钟过期）；关面板不取消，重新打开可继续确认
  _pmRender();
}

window.ClawFW.actions.registerMany({
  // 版本取卡片上的当前选择（版本下拉改动落 data-pm-version），重试按钮不在
  // 卡片内，回落到按钮自身携带的版本
  'pluginManager.installGlobal': (el) => _pmInstallGlobal(
    el.dataset.package,
    el.closest('[data-pm-package]')?.dataset.pmVersion || el.dataset.version,
  ),
  'pluginManager.removeGlobal': (el) => _pmRemoveGlobal(el.dataset.name),
  'pluginManager.selectVersion': (el) => _pmSelectVersion(el.dataset.package, el),
  'pluginManager.openUpload': () => _pmOpenUpload(),
  'pluginManager.cancelImport': () => _pmCancelImport(),
  'pluginManager.confirmImport': () => _pmConfirmImport(),
  'pluginManager.deletePackage': (el) => _pmDeletePackage(
    el.dataset.package,
    el.closest('[data-pm-package]')?.dataset.pmVersion || el.dataset.version,
  ),
  'pluginManager.close': () => _pmClosePluginManager(),
});

/** 从全局仓库删除某版本 tgz（被任一装配身份引用时服务端 409 拒绝）。 */
const _pmDeletePackage = async function(packageName, version) {
  if (_pmState.busy) return;
  const label = packageName + (version ? '@' + version : '');
  const confirmed = window.confirm(_fsT(
    '从插件仓库删除 ' + label + '？装配中的包需先移除装配。',
    'Delete ' + label + ' from the plugin repository? Assembled packages must be unassembled first.',
  ));
  if (!confirmed) return;
  _pmState.busy = true;
  _pmState.error = '';
  _pmRender();
  try {
    const resp = await fetch('/protoclaw/feature_repository/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageName, version }),
    });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(_fsDeleteErrorText(payload, resp.statusText));
    await _fsAfterChange();
    await _pmReloadOverview();
  } catch (error) {
    window.alert(_fsT('删除失败：' + (error?.message || error), 'Delete failed: ' + (error?.message || error)));
  } finally {
    _pmState.busy = false;
    _pmRender();
  }
};

// ── 插件设置弹窗：打开 / 渲染 / 写入 ──────────────────────────────

/**
 * 全局默认参数弹窗（只服务插件管理器的默认装配卡片）。
 *
 * 只编辑 global 层：工作空间层的参数在「工作空间设置 → 参数配置」里改，
 * 那里是同一个工作空间的唯一编辑面。identityContext 仅用于取该包的 settings
 * 声明（装配事实按身份聚合），不参与写入层的选择。
 */
async function _fsOpenSettings(runtimeName, identityContext) {
  const scope = identityContext ? _fsScopes()[identityContext] : null;
  _fsSettings = {
    open: true,
    busy: true,
    runtimeName: String(runtimeName || ''),
    displayName: String(runtimeName || ''),
    manifest: null,
    resolved: null,
    scopeId: 'global',
    agentId: scope ? scope.agentId : _pmGlobalScope().agentId,
    error: '',
  };
  _fsSettingsRender();
  try {
    const agentId = encodeURIComponent(_fsSettings.agentId);
    const [manifestsRes, resolvedRes] = await Promise.all([
      _fsFetchJson(`/protoclaw/system_feature_manifests?agentId=${agentId}`),
      _fsFetchJson(`/protoclaw/feature_config/resolved?agentId=${agentId}`),
    ]);
    const entry = (manifestsRes.features || []).find((f) => f.featureName === runtimeName || f.mountName === runtimeName) || null;
    // resolved 无 layers 视为加载失败（两态判定依赖层队列）
    if (!Array.isArray(resolvedRes?.layers)) throw new Error(_fsT('配置层读取失败', 'failed to load config layers'));
    _fsSettings.manifest = entry;
    _fsSettings.resolved = resolvedRes;
    _fsSettings.displayName = entry?.manifest?.name || runtimeName;
  } catch (err) {
    _fsSettings.error = String(err?.message || err);
  } finally {
    _fsSettings.busy = false;
    _fsSettingsRender();
  }
};

/** 弹窗宿主：挂在 body 下的独立 overlay（叠加在商店/插件管理器弹窗之上）。 */
function _fsSettingsHost() {
  let host = document.getElementById('ph-plugin-settings-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'ph-plugin-settings-host';
    document.body.appendChild(host);
  }
  return host;
}

/** 当前编辑层的 sparse（resolved 缓存中取，PUT 整层写回的基底）。 */
function _fsSettingsTargetSparse() {
  const layer = (_fsSettings.resolved?.layers || []).find((l) => l.id === _fsSettings.scopeId);
  return layer?.sparse && typeof layer.sparse === 'object' ? layer.sparse : {};
}

/** 字段行 HTML：label/description 双语取 manifest 声明，控件按 type 分发。 */
function _fsSettingsRowHtml(row) {
  const prop = row.prop || {};
  const isZh = getCurrentLanguage() === 'zh';
  const label = (prop.label && (isZh ? prop.label.zh : prop.label.en)) || prop.title || row.key.split('.').pop();
  const desc = typeof prop.description === 'string' ? prop.description : (isZh ? prop.description?.zh : prop.description?.en);
  const takeover = row.state?.status === 'takeover';
  const controlValue = row.controlValue == null ? '' : String(row.controlValue);
  let control = '';
  if (prop.type === 'boolean') {
    control = '<input type="checkbox" data-action="featureStore.settingsField" data-event="change" data-key="'
      + escapeHtml(row.key) + '"' + (row.controlValue ? ' checked' : '') + '>';
  } else if (prop.type === 'number' || prop.type === 'integer') {
    control = '<input type="number" class="fs-settings-input" data-action="featureStore.settingsField" data-event="change" data-key="'
      + escapeHtml(row.key) + '" value="' + escapeHtml(controlValue) + '">';
  } else {
    control = '<input type="text" class="fs-settings-input" data-action="featureStore.settingsField" data-event="change" data-key="'
      + escapeHtml(row.key) + '" value="' + escapeHtml(controlValue) + '">';
  }
  const followHint = takeover
    ? '<span class="fs-settings-state">' + escapeHtml(_fsT('本层已接管', 'overridden here')) + '</span>'
    : (row.upstreamLabel
      ? '<span class="fs-settings-state fs-settings-follow">' + escapeHtml(_fsT('跟随 ', 'follows ') + row.upstreamLabel) + '</span>'
      : '<span class="fs-settings-state fs-settings-follow">' + escapeHtml(_fsT('默认值', 'default')) + '</span>');
  const resetBtn = row.showReset
    ? '<button type="button" class="fs-settings-reset" data-action="featureStore.settingsReset" data-key="'
      + escapeHtml(row.key) + '" title="' + escapeHtml(_fsT('恢复为上级配置', 'Reset to upstream value')) + '">'
      + escapeHtml(_fsT('重置', 'Reset')) + '</button>'
    : '';
  return '<div class="fs-settings-row' + (takeover ? ' fs-settings-row-takeover' : '') + '">'
    + '<div class="fs-settings-row-label">'
    + '<div class="fs-settings-name">' + escapeHtml(label) + '</div>'
    + (desc ? '<div class="fs-settings-desc">' + escapeHtml(desc) + '</div>' : '')
    + '</div>'
    + '<div class="fs-settings-row-control">' + control + followHint + resetBtn + '</div>'
    + '</div>';
}

function _fsSettingsRender() {
  const host = _fsSettingsHost();
  if (!_fsSettings.open) { host.innerHTML = ''; return; }
  const rows = _fsSettings.manifest ? _fsSettingsRows(_fsSettings.manifest, _fsSettings.resolved, _fsSettings.scopeId) : null;
  // 只有一层：global。工作空间层的覆盖在工作空间设置 → 参数配置里编辑。
  const tabs = '<div class="fs-settings-hint">' + escapeHtml(_fsT(
    '全局默认值：接受默认装配的工作空间共用。单个工作空间的覆盖在工作空间设置 → 参数配置中编辑。',
    'Global defaults shared by workspaces that opted in. Per-workspace overrides are edited in that workspace\'s settings → Parameters.'
  )) + '</div>';
  let bodyHtml = '';
  if (_fsSettings.busy) {
    bodyHtml = '<div class="fs-spinner-wrap"><div class="fs-spinner"></div></div>';
  } else if (_fsSettings.error) {
    bodyHtml = '<div class="fs-error-banner">' + escapeHtml(_fsSettings.error) + '</div>';
  } else if (_fsSettings.manifest == null) {
    bodyHtml = '<div class="fs-settings-empty">' + escapeHtml(_fsT('该插件没有声明可配置参数', 'This plugin declares no configurable settings')) + '</div>';
  } else if (!rows || !rows.length) {
    bodyHtml = '<div class="fs-settings-empty">' + escapeHtml(_fsT('该插件没有声明可配置参数', 'This plugin declares no configurable settings')) + '</div>';
  } else {
    bodyHtml = rows.map(_fsSettingsRowHtml).join('');
  }
  host.innerHTML = '<div class="feature-detail-overlay" data-fs-settings-overlay>'
    + '<div class="feature-detail-window ph-settings-window" style="position:relative;max-width:560px;">'
    + '<div class="ph-settings-header">'
    + '<div class="ph-settings-title">' + escapeHtml(_fsSettings.displayName)
    + ' <span class="feature-detail-id">' + escapeHtml(_fsSettings.runtimeName) + '</span></div>'
    + '<button type="button" class="ph-settings-close" data-action="featureStore.closeSettings" title="' + escapeHtml(_fsT('关闭', 'Close')) + '">&#215;</button>'
    + '</div>'
    + tabs
    + '<div class="fs-settings-body">' + bodyHtml + '</div>'
    + '</div>'
    + '</div>';
}

/**
 * 即时保存（与 Feature 配置编辑器同模型）：单字段写入 → 以当前层 sparse
 * 为底构造整层内容 → PUT layer → 重拉 resolved（上游状态变化会联动其他行）。
 * value === null 为重置（删除本层字段，恢复跟随）。
 */
const _fsSettingsSave = async function(fullKey, value) {
  const content = fsWithField(_fsSettingsTargetSparse(), fullKey, value);
  try {
    const res = await fetch('/protoclaw/feature_config/layer', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: _fsSettings.agentId, layerId: _fsSettings.scopeId, content }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `${res.status} ${res.statusText}`);
    const agentId = encodeURIComponent(_fsSettings.agentId);
    _fsSettings.resolved = await _fsFetchJson(`/protoclaw/feature_config/resolved?agentId=${agentId}`);
  } catch (err) {
    _fsSettings.error = String(err?.message || err);
  }
  _fsSettingsRender();
};

function _fsCloseSettings() {
  _fsSettings.open = false;
  _fsSettingsRender();
}

window.ClawFW.actions.registerMany({
  'featureStore.openSettings': (el) => _fsOpenSettings(el.dataset.name, el.dataset.identity || null),
  'featureStore.closeSettings': () => _fsCloseSettings(),
  'featureStore.settingsReset': (el) => _fsSettingsSave(el.dataset.key, null),
  'featureStore.settingsField': (el) => {
    let value;
    if (el.type === 'checkbox') value = !!el.checked;
    else if (el.type === 'number') value = el.value === '' ? null : Number(el.value);
    else value = el.value;
    if (value === null) { el.classList.add('fs-input-error'); return; }
    _fsSettingsSave(el.dataset.key, value);
  },
});

// ── 兼容桥（classic 消费方收敛后注销）────────────────────────────
// - clawOpenPluginManager：app-ui.js 设置菜单的插件管理器入口。
// phOpenFeatureStore / _fsRemoveFor 已改由 ph-settings.js 直接 import，桥已注销。
const bridgeState = { clawOpenPluginManager };
window.KernelState.defineKey('feature-store', 'clawOpenPluginManager', bridgeState.clawOpenPluginManager);
window.KernelState.claim('feature-store', {
  get: (key) => bridgeState[key],
  set: (key, value) => { bridgeState[key] = value; },
});
