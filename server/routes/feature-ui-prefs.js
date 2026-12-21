/**
 * feature-ui-prefs.js — 呈现配置与面板偏好的服务端持久化（ADR-0046 决策 3）
 *
 * 三份数据同一作用域（工作空间 agentId ×，纯空间级、不分层），落同一文件
 * `workspaces/<agentId>/feature-config/ui-prefs.json`：
 *
 *   {
 *     "presentation": { "<panelId>": { "visible": false, "order": 2 } },   // sparse：缺省 = 默认呈现
 *     "panelPrefs":    { "<panelId>": { "<key>": <json> } },                // 面板自管 KV，值不解释
 *     "layout":        { "openPage": { "page": "<页面键>", "panel": "<panelId>" | null } | null,
 *                       "instances": { "<实例键>": { panelId, scope, float? } } },
 *     "desktop":       { "order": ["<widgetId>"], "sizes": { "<widgetId>": "1x1|2x1|2x2|3x2|4x1|4x2" },
 *                       "hidden": ["<widgetId>"], "added": ["<widgetId>"],
 *                       "widgetState": { "<widgetId>": <json> } }
 *   }
 *
 * - 呈现配置：右栏面板显隐与排序，宿主声明方（rail 自定义弹窗），整块覆写。
 * - 面板偏好：每页条数一类的高频轻调整，作者声明方（host.panelPrefs），按
 *   panelId 整块覆写，键值语义宿主不解释。
 * - 布局记录：刷新种子（`openPage` = 本空间最后到达的页面及该页面当时打开的
 *   面板，ADR-0067）+ 保活实例登记（含浮动坐标），编排层（panel-layout-store）
 *   整节覆写。实例键 = panel-instance-identity 的 instanceKeyOf(panelId, scope)，
 *   键与 scope 都不含路径分隔符。旧的 `activePanel` 字段已退役：读写都丢弃
 *   （ADR-0067 不对旧值做折算——读取时先校验，旧字段到不了前端）。
 * - 首页桌面布局（ADR-0043）：home 工作空间桌面上小组件的顺序 / 尺寸档 / 隐藏
 *   清单，以及组件自管的一小块状态（widgetState，如应用入口的图标顺序）。它是
 *   布局数据而非 layout 节的一部分：layout 由 panel-layout-store 整节覆写，混在
 *   一起会被它的写入抹掉。独立一节、独立 PUT，编排层（home-desktop-store）整节
 *   覆写。组件 id 服务端不校验存在性（注册表在前端），只做形态与路径安全校验。
 *   读取时只在文件里确有这一节（且是对象）才返回它：缺席表示「没有自定义过」，
 *   前端据此套用系统默认布局（home-desktop-store 的 defaultDesktopLayout）——
 *   服务端不补空布局，空布局会被前端当成用户存过的一份自定义。
 * - 身份域 = 全部可聚焦工作空间（含无 featureMounts 的 home/memo 等，与
 *   memo-app 等路由同惯例：按需懒建 workspace 目录）；路径安全由
 *   sanitizeSessionFragment 等价校验保证（危险字符 400，不拼进文件路径）。
 */

import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { dirname } from 'path';

import { agentLayerPath } from '../shared/feature-config-layers.js';
import { sanitizeSessionFragment } from '../shared/string-helpers.js';

/** ui-prefs 文件路径：与 agent 层配置同目录（feature-config/），独立文件。 */
export function uiPrefsPath(agentId) {
  return agentLayerPath(agentId).replace(/agent\.json$/, 'ui-prefs.json');
}

/** 读整份 ui-prefs（文件缺失 / 损坏按空处理——偏好数据不阻塞渲染）。 */
export function readUiPrefs(agentId, { root } = {}) {
  const filePath = root ? `${root}/workspaces/${agentId}/feature-config/ui-prefs.json` : uiPrefsPath(agentId);
  const empty = () => ({ presentation: {}, panelPrefs: {}, layout: emptyLayout() });
  if (!existsSync(filePath)) return empty();
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const prefs = {
      presentation: sanitizePresentation(parsed?.presentation),
      panelPrefs: sanitizePanelPrefs(parsed?.panelPrefs),
      layout: sanitizeLayout(parsed?.layout),
    };
    // desktop 节只在确有这一节时返回（不是对象视同没有）；缺席 = 没有自定义过，由前端套系统默认布局
    const desktop = parsed?.desktop;
    if (desktop && typeof desktop === 'object' && !Array.isArray(desktop)) prefs.desktop = sanitizeDesktopLayout(desktop);
    return prefs;
  } catch (error) {
    console.warn(`[feature-ui-prefs] 读取 ${agentId} 的 ui-prefs 失败（按空处理）：${error?.message || error}`);
    return empty();
  }
}

/** 整文件写（读改写由调用方组装后传入完整 prefs；小文件无并发压力场景）。 */
function writeUiPrefsFile(agentId, prefs) {
  const filePath = uiPrefsPath(agentId);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(prefs, null, 2), 'utf8');
}

/** 呈现配置 sparse 校验：{ panelId: { visible?: boolean, order?: number } }，未知字段剔除。 */
export function sanitizePresentation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [panelId, entry] of Object.entries(raw)) {
    if (typeof panelId !== 'string' || !panelId.trim() || panelId.includes('/')) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = {};
    if (typeof entry.visible === 'boolean') item.visible = entry.visible;
    if (typeof entry.order === 'number' && Number.isFinite(entry.order)) item.order = entry.order;
    if (Object.keys(item).length > 0) clean[panelId] = item;
  }
  return clean;
}

/** 面板偏好校验：{ panelId: { <key>: <json 值> } }，键非空字符串；值原样保留。 */
export function sanitizePanelPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const [panelId, prefs] of Object.entries(raw)) {
    if (typeof panelId !== 'string' || !panelId.trim() || panelId.includes('/')) continue;
    if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) continue;
    const item = {};
    for (const [key, value] of Object.entries(prefs)) {
      if (typeof key !== 'string' || !key.trim() || key.includes('/')) continue;
      item[key] = value;
    }
    if (Object.keys(item).length > 0) clean[panelId] = item;
  }
  return clean;
}

// ── 布局记录（ADR-0060 决策 6）──────────────────────────────────────

// 实例条目数上限：布局是壳层内部状态，正常数量远低于此；超限说明客户端
// 状态异常（或被篡改），丢弃多余条目而不是把无界数据写进用户文件。
const LAYOUT_MAX_INSTANCES = 200;

/** 合法片段：非空字符串且不含路径分隔符（实例键 / panelId / 组件 id 同规则）。 */
function isSafeFragment(value) {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('/');
}

// openPage.page 的键形如 `thread:<agentId>:<threadId>` / `session:...` / `ws:...`，
// 256 是给拼接键留的裕量；不含 `/` 保证不会成为路径片段。
const OPEN_PAGE_MAX_LENGTH = 256;

function emptyLayout() {
  return { openPage: null, instances: {} };
}

/**
 * 布局记录校验，形态对齐 sanitizePresentation / sanitizePanelPrefs：非法
 * 字段剔除、非法条目整条丢弃、损坏按空处理，不抛错。超出条目数上限的整条丢弃。
 */
export function sanitizeLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyLayout();
  const clean = emptyLayout();
  // 刷新种子：`{ page, panel }`。page 是非空、不含 `/`、长度受限的字符串；
  // panel 为 null 或合法片段，形态不对一律置 null。旧字段 activePanel 不认。
  const openPage = raw.openPage;
  if (openPage && typeof openPage === 'object' && !Array.isArray(openPage)
    && typeof openPage.page === 'string'
    && openPage.page.trim()
    && !openPage.page.includes('/')
    && openPage.page.length <= OPEN_PAGE_MAX_LENGTH) {
    clean.openPage = {
      page: openPage.page,
      panel: isSafeFragment(openPage.panel) ? openPage.panel : null,
    };
  }
  const instances = raw.instances;
  if (!instances || typeof instances !== 'object' || Array.isArray(instances)) return clean;
  for (const [instanceKey, entry] of Object.entries(instances)) {
    if (Object.keys(clean.instances).length >= LAYOUT_MAX_INSTANCES) break;
    if (!isSafeFragment(instanceKey)) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (!isSafeFragment(entry.panelId)) continue;
    const scope = entry.scope;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) continue;
    if (scope.level !== 'workspace' && scope.level !== 'conversation') continue;
    if (!isSafeFragment(scope.agentId)) continue;
    const cleanScope = { level: scope.level, agentId: scope.agentId };
    if (typeof scope.threadId === 'string') cleanScope.threadId = scope.threadId;
    if (typeof scope.sessionId === 'string') cleanScope.sessionId = scope.sessionId;
    const item = { panelId: entry.panelId, scope: cleanScope };
    const float = entry.float;
    if (float && typeof float === 'object' && !Array.isArray(float)
      && isSafeFragment(float.component)
      && Number.isFinite(float.left) && Number.isFinite(float.top)) {
      item.float = { component: float.component, left: float.left, top: float.top };
    }
    clean.instances[instanceKey] = item;
  }
  return clean;
}

// ── 首页桌面布局（ADR-0043）────────────────────────────────────────

// 尺寸档词表归桌面壳所有（列×行）；服务端只认这几档，其余一律丢弃（落盘的尺寸
// 若不在组件声明集内，前端 resolveDesktopCards 会退回该组件的默认档）。旧的命名
// 档读入时换算成新名，前端写出的一律是新名。与 public/src/modules/home-desktop-store.js
// 是同一份形态的两处副本，改一侧必须同步另一侧。
const DESKTOP_SIZES = new Set(['1x1', '2x1', '2x2', '3x2', '4x1', '4x2']);
const LEGACY_DESKTOP_SIZES = { sm: '1x1', md: '2x1', lg: '2x2', wide: '4x1' };
const DESKTOP_MAX_ITEMS = 100;
// 单个组件自管状态的序列化上限：它只该放「图标顺序」这类小数据；超限说明客户端
// 异常，整条丢弃而不是把无界数据写进用户文件。
const DESKTOP_WIDGET_STATE_MAX_CHARS = 16 * 1024;

function emptyDesktop() {
  return { order: [], sizes: {}, hidden: [], added: [], widgetState: {} };
}

/**
 * 桌面布局校验，形态对齐 sanitizeLayout：非法字段剔除、非法条目丢弃、损坏按空
 * 处理，不抛错。widgetId 只做路径安全与长度校验——组件是否存在由前端注册表
 * 裁决（服务端不知道前端注册了什么），存档里已下线的组件 id 原样保留，前端
 * 渲染时忽略。
 */
export function sanitizeDesktopLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyDesktop();
  const clean = emptyDesktop();
  if (Array.isArray(raw.order)) {
    const seen = new Set();
    for (const id of raw.order) {
      if (clean.order.length >= DESKTOP_MAX_ITEMS) break;
      if (!isSafeFragment(id) || seen.has(id)) continue;
      seen.add(id);
      clean.order.push(id);
    }
  }
  if (raw.sizes && typeof raw.sizes === 'object' && !Array.isArray(raw.sizes)) {
    for (const [id, value] of Object.entries(raw.sizes)) {
      if (!isSafeFragment(id) || typeof value !== 'string') continue;
      const size = DESKTOP_SIZES.has(value) ? value : LEGACY_DESKTOP_SIZES[value];
      if (size) clean.sizes[id] = size;
    }
  }
  for (const key of ['hidden', 'added']) {
    if (!Array.isArray(raw[key])) continue;
    const seen = new Set();
    for (const id of raw[key]) {
      if (clean[key].length >= DESKTOP_MAX_ITEMS) break;
      if (!isSafeFragment(id) || seen.has(id)) continue;
      seen.add(id);
      clean[key].push(id);
    }
  }
  if (raw.widgetState && typeof raw.widgetState === 'object' && !Array.isArray(raw.widgetState)) {
    for (const [id, value] of Object.entries(raw.widgetState)) {
      if (!isSafeFragment(id) || value === undefined || typeof value === 'function') continue;
      let serialized;
      try {
        serialized = JSON.stringify(value);
      } catch (error) {
        continue;
      }
      if (typeof serialized !== 'string' || serialized.length > DESKTOP_WIDGET_STATE_MAX_CHARS) continue;
      clean.widgetState[id] = JSON.parse(serialized);
    }
  }
  return clean;
}

function requireRegisteredAgentId(agentId) {
  // 路径安全校验（sanitize 等价）：非空且消毒后原样保留，才允许拼进文件路径
  if (typeof agentId !== 'string' || !agentId || sanitizeSessionFragment(agentId) !== agentId) {
    const error = new Error(`非法的工作空间身份：${agentId}`);
    error.statusCode = 400;
    throw error;
  }
  return agentId;
}

export function setupFeatureUiPrefsRoutes(app, express, { readFile, writeFile } = {}) {
  // IO 注入面（测试隔离）；缺省生产实现。readFile(agentId) → prefs 对象，
  // writeFile(agentId, prefs) 持久化。
  const load = readFile || ((agentId) => readUiPrefs(agentId));
  const save = writeFile || ((agentId, prefs) => writeUiPrefsFile(agentId, prefs));

  // 读：GET ?agentId=（呈现配置 + 面板偏好一次取回；渲染初始化单请求）
  app.get('/api/feature-ui/ui-prefs', (req, res, next) => {
    try {
      const agentId = requireRegisteredAgentId(String(req.query.agentId || ''));
      res.json({ ok: true, prefs: load(agentId) });
    } catch (error) {
      next(error);
    }
  });

  // 呈现配置整块覆写（rail 自定义弹窗提交；sparse 形态，未含 panelId = 回默认）
  app.put('/api/feature-ui/ui-prefs', express.json(), (req, res, next) => {
    try {
      const agentId = requireRegisteredAgentId(req.body?.agentId);
      const presentation = sanitizePresentation(req.body?.presentation);
      const prefs = load(agentId);
      prefs.presentation = presentation;
      save(agentId, prefs);
      res.json({ ok: true, presentation });
    } catch (error) {
      next(error);
    }
  });

  // 面板偏好按 panelId 整块覆写（host.panelPrefs.set 的落点；高频小写）
  app.put('/api/feature-ui/panel-prefs', express.json(), (req, res, next) => {
    try {
      const agentId = requireRegisteredAgentId(req.body?.agentId);
      const panelId = typeof req.body?.panelId === 'string' ? req.body.panelId.trim() : '';
      if (!panelId || panelId.includes('/')) {
        const error = new Error('panelId 必须是非空且不含路径分隔符的字符串');
        error.statusCode = 400;
        throw error;
      }
      const panelPrefs = sanitizePanelPrefs({ [panelId]: req.body?.prefs })[panelId] || {};
      const prefs = load(agentId);
      if (Object.keys(panelPrefs).length === 0) delete prefs.panelPrefs[panelId];
      else prefs.panelPrefs[panelId] = panelPrefs;
      save(agentId, prefs);
      res.json({ ok: true, panelId, prefs: panelPrefs });
    } catch (error) {
      next(error);
    }
  });

  // 布局记录整节覆写（ADR-0060 决策 6；panel-layout-store 的串行写队列落点）。
  // 与上面两个 PUT 同为同步读改写：读与写之间没有 await，不丢相邻节的并发写。
  app.put('/api/feature-ui/layout', express.json(), (req, res, next) => {
    try {
      const agentId = requireRegisteredAgentId(req.body?.agentId);
      const layout = sanitizeLayout(req.body?.layout);
      const prefs = load(agentId);
      prefs.layout = layout;
      save(agentId, prefs);
      res.json({ ok: true, layout });
    } catch (error) {
      next(error);
    }
  });

  // 首页桌面布局整节覆写（ADR-0043；home-desktop-store 的串行写队列落点）。
  // 独立于 layout 节：两节各有自己的编排层整节覆写，互不抹掉对方。
  app.put('/api/feature-ui/desktop-layout', express.json(), (req, res, next) => {
    try {
      const agentId = requireRegisteredAgentId(req.body?.agentId);
      const desktop = sanitizeDesktopLayout(req.body?.desktop);
      const prefs = load(agentId);
      prefs.desktop = desktop;
      save(agentId, prefs);
      res.json({ ok: true, desktop });
    } catch (error) {
      next(error);
    }
  });
}
