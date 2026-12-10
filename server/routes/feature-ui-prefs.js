/**
 * feature-ui-prefs.js — 呈现配置与面板偏好的服务端持久化（ADR-0046 决策 3）
 *
 * 三份数据同一作用域（工作空间 agentId ×，纯空间级、不分层），落同一文件
 * `workspaces/<agentId>/feature-config/ui-prefs.json`：
 *
 *   {
 *     "presentation": { "<panelId>": { "visible": false, "order": 2 } },   // sparse：缺省 = 默认呈现
 *     "panelPrefs":    { "<panelId>": { "<key>": <json> } }                 // 面板自管 KV，值不解释
 *     "layout":        { "openPage": { "page": "<页面键>", "panel": "<panelId>" | null } | null,
 *                       "instances": { "<实例键>": { panelId, scope, float?, address? } } }
 *   }
 *
 * - 呈现配置：右栏面板显隐与排序，宿主声明方（rail 自定义弹窗），整块覆写。
 * - 面板偏好：每页条数一类的高频轻调整，作者声明方（host.panelPrefs），按
 *   panelId 整块覆写，键值语义宿主不解释。
 * - 布局记录：刷新种子（`openPage` = 本空间最后到达的页面及该页面当时打开的
 *   面板，ADR-0067）+ 保活实例登记（含浮动坐标与内容地址），编排层
 *   （panel-layout-store）整节覆写；address 形状壳层不解释（面板域以
 *   setAddress 报告、按记录地址恢复），这里只做体积与条目数上限。实例键 =
 *   panel-instance-identity 的 instanceKeyOf(panelId, scope)，键与 scope 都
 *   不含路径分隔符。旧的 `activePanel` 字段已退役：读写都丢弃（ADR-0067 不对
 *   旧值做折算——读取时先校验，旧字段到不了前端）。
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
  if (!existsSync(filePath)) return { presentation: {}, panelPrefs: {}, layout: emptyLayout() };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return {
      presentation: sanitizePresentation(parsed?.presentation),
      panelPrefs: sanitizePanelPrefs(parsed?.panelPrefs),
      layout: sanitizeLayout(parsed?.layout),
    };
  } catch (error) {
    console.warn(`[feature-ui-prefs] 读取 ${agentId} 的 ui-prefs 失败（按空处理）：${error?.message || error}`);
    return { presentation: {}, panelPrefs: {}, layout: emptyLayout() };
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
// 单个 address（内容地址，形状壳层不解释）的 JSON 体积上限。文件面板的
// 地址按整份页签结构计（几十个页签的现场），32768 字符给出充分裕量；超限
// 条目的 address 静默丢弃并随 PUT 响应回写，前端据此告警。
const LAYOUT_MAX_ADDRESS_JSON = 32768;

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
 * 字段剔除、非法条目整条丢弃、损坏按空处理，不抛错。address 原样保留
 * （壳层不解释）但限制体积；超出条目数上限的整条丢弃。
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
    if (entry.address !== undefined) {
      let addressJson;
      try { addressJson = JSON.stringify(entry.address); } catch { addressJson = undefined; }
      if (addressJson !== undefined && addressJson.length <= LAYOUT_MAX_ADDRESS_JSON) {
        item.address = entry.address;
      }
    }
    clean.instances[instanceKey] = item;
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
}
