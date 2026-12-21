/**
 * PH 会话移动（本地）：默认项目 ↔ 项目（同目录内）。
 *
 * 入口：
 *  - 会话条目 ⋯ 菜单「移动到…」（单条，ctx-menu-items.js 分发 move-session）
 *  - 会话列表工具条「多选」→ 勾选 →「移动到…」（批量）
 *
 * 契约（POST /protoclaw/ph_project/sessions_move）：
 *  { agentId:'programming-helper', sessionIds:[...],
 *    target:{type:'project',id:'prj_...'} | {type:'directory',openDirectory:'绝对路径'} }
 *  成功 {ok:true,movedSessionIds,revision,target}；
 *  busy 409 code=ph_sessions_busy（可读提示，不假成功）；其余错误用 payload.error。
 *
 * 语义边界：移动只改变归属（管理层事实，历史不变），不是选择器切换——
 * 浏览目标不动；目标只列同目录（默认 ↔ 项目 ↔ 项目），跨目录不支持。
 * 存活实例不释放：打开中的对话继续可用，新归属的项目配置在下次打开
 * 时生效（延迟生效）。侧栏分组身份每轮 /api/agents 从索引现读，移动后
 * 下一轮轮询即进新分组。
 * 单条入口（ctx 菜单）可能来自侧栏/搜索等其他上下文——归属一律从会话记录
 * 的 owner 字段（projectId / openDirectory）解析，不拿页面焦点当来源。
 * 多选状态绑定 workspace + 浏览目标 + 当前切片：渲染期和解清理不可见 id；
 * 异步移动成功时若工作空间/浏览目标已切换，不重拉、不覆盖当前页面。
 * 只本地 PH：远程会话不进入多选与移动。
 *
 * ESM 化：P2 W2-8（2026-11-17）。原位转换，对话归属解析、竞态守卫与提示文案零变化。
 *
 * 弹窗视觉：对齐「编辑项目」弹窗的配方（feature-detail-window + ph-pj-dirline 目录行 +
 *   ph-ep 行列表 + 右对齐动作组）；列表区内部滚动（同 ph-ep-body 的尺寸夹取），
 *   项目再多也不撑出视口。类名 ph-move-* 与 ph-ep-* 的共用件（ph-pj-dirline /
 *   ph-project-dropdown-avatar / ph-ep-flag / ph-ep-empty）见 components.css。
 *
 * 依赖（ESM）: project-data（浏览目标 / 目录上下文 / 同目录项目 / 目录名）、
 *   ph-project-actions（phLoadProjectSessions）、ph-session-list（phSearchRetry）、
 *   session-ui（getWorkspaceSessions）、render-entry-state（渲染缓存失效）、
 *   agent-snapshot-loader-host（loadAgents，侧栏重投影）、scroll-fade（列表边缘渐隐）、
 *   toast-notify（ClawToast）、i18n-environment-state、markdown-utils、p2-bootstrap-ph-session。
 * 仍 classic（window 晚绑定）: app-main / app-ui（getCurrentAgentRecord /
 *   renderCurrentMainView / renderAgentList）、app-core（isPhStyleWorkspaceAgent）、
 *   thread-store（refreshThreads）。
 *
 * 时序（R1/R2/R4）：首屏同步链零触达（实测探针）；顶层只初始化多选状态与
 * 定义动作入口。
 */

import { escapeHtml } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { ClawToast } from './toast-notify.js';
import { getWorkspaceSessions } from './session-ui.js';
import { setLastRenderedWorkspaceHtml } from './render-entry-state.js';
import { phSessionUi } from './p2-bootstrap-ph-session.js';
import {
  getPathLeaf,
  getPhBrowsingTarget,
  getPhCurrentDirectoryContext,
  getPhProjectsInDirectory,
  phProjectEntities,
} from './project-data.js';
import { phLoadProjectSessions } from './ph-project-actions.js';
import { phSearchRetry } from './ph-session-list.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { attachScrollFade } from './scroll-fade.js';

// 弹窗图标（SVG 线稿，与「新建 / 编辑项目」弹窗同一套 lucide 路径）
const _phMoveSvg = (inner, size, strokeWidth) => '<svg width="' + size + '" height="' + size
  + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (strokeWidth || 1.7)
  + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
const _PH_MOVE_FOLDER_PATH = '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>';
const _PH_MOVE_ICON = {
  close: _phMoveSvg('<path d="m18 6-12 12M6 6l12 12"/>', 16, 2),
  folder: (size) => _phMoveSvg(_PH_MOVE_FOLDER_PATH, size || 14),
  grid: _phMoveSvg('<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>', 16),
};

// 多选状态容器（session-list-render 的渲染期和解 import 同一对象读取；
// 只变异现有字段、从不整体重赋值，故命名导出的对象身份恒定）
export const phSessionMove = {
  selectMode: false,
  selected: new Set(),
  scopeKey: '',
};

function _phMoveState() {
  return phSessionMove;
}

function _phMoveScopeKey(agent, target) {
  // viewId 规范与 getProgrammingHelperProjects 的桶 id 一致（目录桶 = dir:<小写路径>），
  // 否则渲染期 sync 会把 toggle 时记录的 scope 误判为漂移、整体作废多选。
  const viewId = (target?.type === 'project') ? String(target.id || '')
    : 'dir:' + String(target?.openDirectory || '').replace(/\\/g, '/').toLowerCase();
  return String(agent?.id || '') + '||' + viewId;
}

/** 多选状态整体作废（目录/归属切换、移动完成、退出多选时调用）。 */
export const phSessionMoveReset = () => {
  const state = _phMoveState();
  state.selectMode = false;
  state.selected.clear();
  state.scopeKey = '';
};

/**
 * 渲染期和解：多选状态绑定 workspace + 浏览目标 + 当前切片。切换目录/归属、
 * 轮询或切片更换后，不可见 id 在此清理——光靠切换回调 reset 不够。
 */
export const phSessionMoveSyncScope = (agentId, viewId, visibleIds) => {
  const state = _phMoveState();
  if (!state.selectMode) return;
  const key = String(agentId || '') + '||' + String(viewId || '');
  if (state.scopeKey !== key) {
    phSessionMoveReset();
    return;
  }
  const visible = new Set(visibleIds || []);
  for (const id of [...state.selected]) {
    if (!visible.has(id)) state.selected.delete(id);
  }
};

export const phToggleSessionSelectMode = () => {
  const state = _phMoveState();
  if (!state.selectMode) {
    const agent = window.getCurrentAgentRecord();
    const target = getPhBrowsingTarget(agent);
    state.scopeKey = _phMoveScopeKey(agent, target);
    state.selectMode = true;
  } else {
    phSessionMoveReset();
  }
  setLastRenderedWorkspaceHtml('');
  window.renderCurrentMainView();
};

export const phToggleSessionSelection = (sessionId, checked) => {
  const state = _phMoveState();
  const id = String(sessionId || '').trim();
  if (!id) return;
  if (checked) state.selected.add(id);
  else state.selected.delete(id);
  // 就地更新计数徽标（避免全量重渲染打断勾选交互）
  const count = state.selected.size;
  document.querySelectorAll('.ph-select-count').forEach((el) => {
    el.textContent = count + ' ' + (getCurrentLanguage() === 'zh' ? '已选' : 'selected');
  });
};

/**
 * 会话归属解析（冻结来源）：读会话记录自身的 owner 字段——projectId 优先
 * （按项目实体解析绑定目录），否则 openDirectory。记录不可见或归属不可解析
 * 返回 null，调用方显式失败，不猜测页面焦点。
 */
function _phResolveSessionOwnership(sessionId) {
  const agent = window.getCurrentAgentRecord();
  // 内联等价查找（getWorkspaceSessions 语义）：避免依赖 session-ui.js 的
  // 加载顺序（本模块在任何只装部分模块的宿主里也应可用）。
  const sessions = getWorkspaceSessions(agent);
  const session = sessions.find((item) => item?.id === String(sessionId || '').trim()) || null;
  if (!session) return null;
  const projectId = String(session.projectId || '').trim();
  if (projectId) {
    const entity = (phProjectEntities.projects || [])
      .find((p) => p.id === projectId && !p.archived);
    if (entity?.openDirectory) {
      return { directory: entity.openDirectory, ownerKey: 'project:' + entity.id };
    }
    return null;
  }
  const directory = String(session.openDirectory || '').trim();
  if (directory) {
    return {
      directory,
      ownerKey: 'directory:' + directory.replace(/\\/g, '/').toLowerCase(),
    };
  }
  return null;
}

/**
 * 归属解析的权威兜底：切片缓存（当前浏览目标分页 60 条）与项目实体缓存
 * 都不是归属事实源——单条 ctx 入口可从侧栏/搜索发起，会话不在当前切片、
 * 或 projectId 有值但实体缓存未加载时，本地解析返回 null，不等于归属
 * 不可解析。这里走既有列表接口的 sessionId 精确过滤（索引读模型），返回
 * 记录与切片同一条 wire 投影管线产出，字段名（projectId / openDirectory）
 * 与 workspace_sessions.sessions 一致。失败才返回 null（调用方显式报错，
 * 不猜测页面焦点）。
 */
async function _phResolveSessionOwnershipFromServer(sessionId) {
  try {
    const agent = window.getCurrentAgentRecord();
    const params = new URLSearchParams({
      agentId: String(agent?.id || ''),
      sessionId: String(sessionId || ''),
    });
    const response = await fetch('/protoclaw/prebuilt_sessions?' + params.toString());
    if (!response.ok) return null;
    const payload = await response.json().catch(() => null);
    const record = Array.isArray(payload?.sessions) && payload.sessions.length > 0
      ? payload.sessions[0] : null;
    if (!record) return null;
    const projectId = String(record.projectId || '').trim();
    if (projectId) {
      const projectDirectory = String(record.openDirectory || '').trim();
      if (!projectDirectory) return null;
      return { directory: projectDirectory, ownerKey: 'project:' + projectId };
    }
    const directory = String(record.openDirectory || '').trim();
    if (!directory) return null;
    return { directory, ownerKey: 'directory:' + directory.replace(/\\/g, '/').toLowerCase() };
  } catch {
    return null;
  }
}

export const phOpenSessionMoveDialog = async (sessionIds) => {
  const agent = window.getCurrentAgentRecord();
  if (!agent || typeof window.isPhStyleWorkspaceAgent !== 'function' || !window.isPhStyleWorkspaceAgent(agent)) return;
  const isZh = getCurrentLanguage() === 'zh';
  // 无参调用 = 工具条批量入口：勾选状态在渲染后才变化（就地更新计数，
  // 不重渲染），渲染期冻结的 id 列表会过期——这里读实时选中集合。
  const source = (sessionIds === undefined || sessionIds === null)
    ? [..._phMoveState().selected]
    : (Array.isArray(sessionIds) ? sessionIds : [sessionIds]);
  const ids = source.map((id) => String(id || '').trim()).filter(Boolean);
  if (ids.length === 0) {
    window.alert(isZh ? '请先选择要移动的对话' : 'Select conversations to move first');
    return;
  }
  // 归属来源：单条（ctx 菜单）从会话记录冻结 owner 解析——可能来自侧栏/搜索
  // 等其他上下文，不拿页面焦点当来源；本地切片/实体缓存解析不到时按服务端
  // 索引权威兜底。批量全部来自当前视图，用当前目录。
  let sourceDirectory = '';
  const ownerKeys = [];
  if (ids.length === 1) {
    let ownership = _phResolveSessionOwnership(ids[0]);
    if (!ownership) {
      ownership = await _phResolveSessionOwnershipFromServer(ids[0]);
      // 服务端解析是异步的：期间工作空间可能被切换，旧 agent 上下文不再
      // 适合作弹窗宿主，静默放弃（不弹窗不报错，切换后的链路自洽）。
      const agentNow = window.getCurrentAgentRecord();
      if (!agentNow || agentNow.id !== agent.id) return;
    }
    if (!ownership) {
      window.alert(isZh ? '无法确定该会话的归属目录，不能移动' : 'Cannot resolve the owning directory of this conversation to move');
      return;
    }
    sourceDirectory = ownership.directory;
    ownerKeys.push(ownership.ownerKey);
  } else {
    const dirContext = getPhCurrentDirectoryContext(agent);
    if (!dirContext || !dirContext.openDirectory) {
      window.alert(isZh ? '当前视图无目录上下文，无法移动' : 'No directory context to move within');
      return;
    }
    sourceDirectory = dirContext.openDirectory;
    for (const id of ids) {
      const ownership = _phResolveSessionOwnership(id);
      if (ownership) ownerKeys.push(ownership.ownerKey);
    }
  }
  const allSameOwner = (ownerKey) => ownerKeys.length > 0 && ownerKeys.every((k) => k === ownerKey);

  const directoryOwnerKey = 'directory:' + sourceDirectory.replace(/\\/g, '/').toLowerCase();
  const projects = getPhProjectsInDirectory(sourceDirectory);
  const projectMark = (name) => escapeHtml((String(name || '').trim()[0] || '?').toUpperCase());
  const moveTargets = {
    items: [
      {
        target: { type: 'directory', openDirectory: sourceDirectory },
        key: 'directory',
        name: isZh ? '默认项目' : 'Default Project',
        mark: _PH_MOVE_ICON.grid,
        disabled: allSameOwner(directoryOwnerKey),
      },
      ...projects.map((entity) => ({
        target: { type: 'project', id: entity.id },
        key: entity.id,
        name: entity.name,
        mark: projectMark(entity.name),
        disabled: allSameOwner('project:' + entity.id),
      })),
    ],
  };

  let host = document.getElementById('ph-move-dialog-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'ph-move-dialog-host';
    document.body.appendChild(host);
  }
  host.innerHTML = '';

  const overlay = document.createElement('div');
  overlay.className = 'feature-detail-overlay';
  const firstEnabled = moveTargets.items.findIndex((item) => !item.disabled);
  const hasTarget = firstEnabled !== -1;
  const targetRows = moveTargets.items.map((item, index) => [
    '<label class="ph-move-target-item' + (item.disabled ? ' disabled' : '') + (index === firstEnabled ? ' selected' : '') + '">',
    '<input type="radio" name="ph-move-target" value="' + index + '"' + (item.disabled ? ' disabled' : '') + (index === firstEnabled ? ' checked' : '') + '>',
    '<span class="ph-project-dropdown-avatar">' + item.mark + '</span>',
    '<span class="ph-move-target-info">',
    '<span class="ph-move-target-name" title="' + escapeHtml(item.name) + '">' + escapeHtml(item.name) + '</span>',
    item.disabled ? '<span class="ph-ep-flag">' + (isZh ? '当前' : 'Current') + '</span>' : '',
    '</span>',
    '</label>',
  ].join(''));
  // 列表区只在「有可移动目标」时渲染；目标全部是当前归属时给空态，不给可提交的「移动」按钮。
  const bodyHtml = hasTarget
    ? '<div class="ph-move-target-list" data-scroll-fade>' + targetRows.join('') + '</div>'
    : '<div class="ph-move-target-list is-empty"><div class="ph-ep-empty">'
      + '<div class="ph-ep-empty-icon">' + _PH_MOVE_ICON.folder(28) + '</div>'
      + '<div class="ph-ep-empty-title">' + (isZh ? '这个目录下没有其他可移入的项目' : 'No other project to move into in this directory') + '</div>'
      + '</div></div>';
  const countFlag = '<span class="ph-ep-flag">'
    + (isZh ? '已选 ' + ids.length + ' 个对话' : ids.length + ' selected') + '</span>';
  const dirLine = '<div class="feature-detail-subtitle ph-pj-dirline">' + _PH_MOVE_ICON.folder(14)
    + '<span class="ph-pj-dir-name">' + escapeHtml(getPathLeaf(sourceDirectory) || sourceDirectory) + '</span>'
    + '<span class="ph-pj-dir-path" title="' + escapeHtml(sourceDirectory) + '">' + escapeHtml(sourceDirectory) + '</span></div>';
  const actionsHtml = hasTarget
    ? '<button type="button" class="settings-btn settings-btn-secondary ph-move-cancel">' + (isZh ? '取消' : 'Cancel') + '</button>'
      + '<button type="submit" class="settings-btn settings-btn-primary">' + (isZh ? '移动' : 'Move') + '</button>'
    : '<button type="button" class="settings-btn settings-btn-secondary ph-move-cancel">' + (isZh ? '关闭' : 'Close') + '</button>';
  overlay.innerHTML = [
    '<form class="feature-detail-window ph-move-window" role="dialog" aria-modal="true" aria-labelledby="ph-move-title" novalidate>',
    '<div class="feature-detail-head">',
    '<div class="feature-detail-head-left"><div>',
    '<div class="feature-detail-title" id="ph-move-title">' + (isZh ? '移动对话' : 'Move Conversations') + countFlag + '</div>',
    dirLine,
    '</div></div>',
    '<button type="button" class="feature-detail-close ph-move-cancel" aria-label="' + (isZh ? '关闭' : 'Close') + '">' + _PH_MOVE_ICON.close + '</button>',
    '</div>',
    bodyHtml,
    '<div class="ph-move-error" hidden></div>',
    '<div class="settings-actions ph-move-actions">' + actionsHtml + '</div>',
    '</form>',
  ].join('');
  host.appendChild(overlay);

  const errorEl = overlay.querySelector('.ph-move-error');
  const submitBtn = overlay.querySelector('button[type="submit"]');
  const detachFade = attachScrollFade(overlay.querySelector('.ph-move-target-list'));
  const previousFocus = document.activeElement;

  const close = () => {
    detachFade();
    overlay.remove();
    document.removeEventListener('keydown', onKeydown);
    if (previousFocus && previousFocus.isConnected) previousFocus.focus();
  };
  const onKeydown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  };
  document.addEventListener('keydown', onKeydown);
  overlay.querySelectorAll('.ph-move-cancel').forEach((btn) => btn.addEventListener('click', close));
  overlay.querySelectorAll('.ph-move-target-item input[type="radio"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      overlay.querySelectorAll('.ph-move-target-item').forEach((row) => row.classList.remove('selected'));
      const row = radio.closest('.ph-move-target-item');
      if (row) row.classList.add('selected');
    });
  });

  // 提交前冻结上下文：异步竞态守卫的比对基准
  const submitAgentId = agent.id;
  const targetAtOpen = getPhBrowsingTarget(agent);
  const submitTargetKey = _phMoveScopeKey(agent, targetAtOpen);

  overlay.querySelector('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const checked = overlay.querySelector('input[name="ph-move-target"]:checked');
    if (!checked) {
      errorEl.textContent = isZh ? '请选择移动目标' : 'Pick a move target';
      errorEl.hidden = false;
      return;
    }
    const item = moveTargets.items[Number(checked.value)];
    if (!item || item.disabled) {
      errorEl.textContent = isZh ? '目标不可用' : 'Target unavailable';
      errorEl.hidden = false;
      return;
    }
    submitBtn.disabled = true;
    errorEl.hidden = true;
    try {
      const response = await fetch('/protoclaw/ph_project/sessions_move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: 'programming-helper',
          sessionIds: ids,
          target: item.target,
        }),
      });
      const payload = await response.json().catch(() => null);
      if (response.status === 409 && (payload?.legacyCode === 'ph_sessions_busy' || payload?.code === 'ph_sessions_busy')) {
        // busy 是显式拒绝：服务端未做任何改动，不假成功
        throw new Error(isZh
          ? '有对话正在执行（未做任何改动）。请等该轮结束后重试。'
          : 'Some conversations are busy (nothing changed). Retry after the current turn finishes.');
      }
      if (!response.ok || !payload?.ok) {
        throw new Error(payload?.error || ('HTTP ' + response.status));
      }
      close();
      phSessionMoveReset();
      // 停靠在被移动对话上时无需离开：实例不被释放，视图继续可用（新归属
      // 配置下次打开时生效）。
      // 线程视图缓存随移动事实刷新（对齐 delete 链路）：移动的会话可能属
      // 线程（整链移动），历史时间锚 / 归档呈现依赖的线程数据重拉。
      if (Array.isArray(payload?.movedSessionIds) && payload.movedSessionIds.length > 0
          && typeof window.refreshThreads === 'function') {
        window.refreshThreads(true).catch(() => {});
      }
      // 异步竞态守卫：移动期间工作空间或浏览目标被切换，不再重拉/覆盖当前
      // 页面——侧栏与切片由切换后的正常链路负责。
      const agentNow = window.getCurrentAgentRecord();
      const targetNow = agentNow ? getPhBrowsingTarget(agentNow) : null;
      if (!agentNow || agentNow.id !== submitAgentId
        || _phMoveScopeKey(agentNow, targetNow) !== submitTargetKey) {
        return;
      }
      // 成功后刷新：切片重拉 + 搜索重拉 + 恢复卡片（随渲染调度）+ 侧栏运行态
      // （loadAgents 重投影，活实例分组身份随索引现读进新分组）。
      const ownership = targetNow?.type === 'project'
        ? { projectId: targetNow.id }
        : { projectDir: targetNow?.openDirectory || '' };
      await phLoadProjectSessions(ownership);
      if (String(phSessionUi.phSearchQuery || '').trim()) {
        phSearchRetry();
      }
      try {
        await loadAgents();
        if (typeof window.renderAgentList === 'function') window.renderAgentList();
      } catch { /* 侧栏刷新失败不阻断移动结果呈现 */ }
      if (ClawToast?.show) {
        ClawToast.show({
          id: 'ph-session-move',
          title: isZh ? '已移动 ' + (payload.movedSessionIds?.length ?? ids.length) + ' 个对话' : ('Moved ' + (payload.movedSessionIds?.length ?? ids.length) + ' conversation(s)'),
          status: 'success',
        });
      }
    } catch (error) {
      submitBtn.disabled = false;
      errorEl.textContent = (isZh ? '移动失败：' : 'Move failed: ') + (error?.message || error);
      errorEl.hidden = false;
    }
  });
};

// 桥已注销（本域零 window 消费方）：ph-project-actions 直接 import
// phSessionMoveReset，session-list-render / ctx-menu-items 直接 import 其余入口。
// ph-session-move ⇄ ph-project-actions 的静态环两侧只在函数体内引用对方。
