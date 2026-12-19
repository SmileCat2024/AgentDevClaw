/**
 * ctx-menu-items.js — 右键菜单项构建与分发（从 app-main.js 域 W 提取）
 * 拆出日期：2026-07-04
 *
 * 包含：
 *   - getCtxMenuItems: 菜单项声明表（runtime / session / workspace 角色）
 *   - ctxRestartAgent: 重启 Agent
 *   - ctxStopAgent: 关闭 Agent
 *   - ctxArchiveAndStopRuntime: 归档会话并关闭 runtime
 *   - ctxGenerateTitle: AI 生成标题
 *   - ctxRenameSession: 侧栏 runtime 项内联重命名
 *   - ctxArchiveSession: 归档/取消归档会话
 *   - ctxTodoSession: 设置/取消待办
 *   - dispatchCtxAction: 菜单动作分发器
 *
 * ESM 化：P2 W2-7（2026-11-17）。原位转换，菜单结构与动作语义零变化。
 *
 * 依赖（ESM，装载顺序由 import 图确定）：
 *   agent-store-state（allAgents）/ i18n-environment-state（实时语言）/
 *   orchestration-state（currentRuntimeAgentId、_navigationGuardEpoch）/
 *   render-entry-state（setLastRenderedWorkspaceHtml）/
 *   p2-bootstrap-sidebar（restartingRuntimeIds、suppressSidebarRerender）/
 *   session-ui / workspace-surface-host / runtime-switch-host /
 *   agent-snapshot-loader-host / runtime-view-cache-host /
 *   navigation-core / external-runtime / session-mutation / sidebar-operations /
 *   session-menu-decls / session-list-render / session-dialogs / trim-page /
 *   ph-thread-history / assembly-data / sidebar-pin-color / toast-notify /
 *   markdown-utils / project-data（updateAgentRecord、getPathLeaf）。
 *
 * 仍 classic（调用时点显式 window 晚绑定，各域收敛时改 import）：
 *   - app-core：resolveWorkspaceFallbackAgentId、getRuntimeId、bumpNavigationGuard、
 *     invoke、t（i18n.js）
 *   - app-ui / app-main：renderCurrentMainView、getCurrentAgentRecord
 *   - sidebar-render：renderAgentList；workspace-actions：runWorkspaceAction
 *   - thread-store：getThreadById / getThreadForSession / refreshThreads
 *   - ph-session-move：phOpenSessionMoveDialog
 *   - remote-connections：window.RemoteConnections（远程能力位与 runtime 定位）
 *
 * 桥接期兼容面（KernelState defineKey/claim，domain: ctx-menu-items）：
 *   getCtxMenuItems     ← classic sidebar-render / ph-session-list / ctx-menu-handlers
 *   dispatchCtxAction   ← classic sidebar-render（pin 点击）/ ctx-menu-handlers
 *   ctxArchiveSession 已改 import（workspace-actions），桥已注销；
 *   ctxTodoSession 同（sidebar-pin-color）。
 *   ctxRestartAgent / ctxStopAgent / ctxRenameSession / ctxGenerateTitle /
 *   ctxArchiveAndStopRuntime 迁移后零 production 消费面（仅 dev .mjs 检查脚本
 *   调用，已列入移交清单），只作命名导出，不上桥。
 */

import { allAgents } from './agent-store-state.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { currentRuntimeAgentId, _navigationGuardEpoch } from './orchestration-state.js';
import { setLastRenderedWorkspaceHtml } from './render-entry-state.js';
import { sidebarUi } from './p2-bootstrap-sidebar.js';
import { getWorkspaceSessions, getWorkspaceSessionById } from './session-ui.js';
import { selectWorkspaceSurface } from './workspace-surface-host.js';
import { requestSwitch, switchAgent } from './runtime-switch-host.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { clearAgentRuntimeCache } from './runtime-view-cache-host.js';
import { resolveHostAgentId, extractRuntimeId, resolveStoppedRuntimeFallback } from './navigation-core.js';
import {
  getExternalRuntimeAgent,
  restartSidebarExternalRuntime,
  closeSidebarExternalRuntime,
  refreshSidebarRuntimeAfterMutation,
} from './external-runtime.js';
import { navigateToSessionMutationTarget } from './session-mutation.js';
import { exitDisplayedConversation } from './conversation-exit.js';
import {
  beginSidebarOperation,
  finishSidebarOperation,
  createSidebarOperationId,
  applySessionMutationDelta,
  mergeWorkspaceSessionSnapshots,
  markPendingRuntimeStop,
  releasePendingRuntimeStop,
  invalidateSidebarProjection,
} from './sidebar-operations.js';
import { sessionOpsAllowed, getDeclaredSessionMenuItems } from './session-menu-decls.js';
import { phThreadArchiveCount } from './session-list-render.js';
import { phOpenSessionMoveDialog } from './ph-session-move.js';
import { phOpenSettings } from './ph-project-actions.js';
import { openBranchDialog, phOpenRenameDialog } from './session-dialogs.js';
import { openTrimPage } from './trim-page.js';
import { openThreadHistory } from './ph-thread-history.js';
import { isAssemblySession } from './assembly-data.js';
import { SIDEBAR_TODO_COLORS } from './sidebar-pin-color.js';
import { ClawToast } from './toast-notify.js';
import { escapeHtml } from './markdown-utils.js';
import { stopObservedTurn } from './manual-stop.js';
// project-data 已是 ESM：updateAgentRecord / getPathLeaf 为 export function
// （函数声明，装载即初始化），直调不再经 window 桥晚绑定。
import { updateAgentRecord, getPathLeaf, phFetchSessionsWithOwnership, getPhSessionOwnershipParams } from './project-data.js';
import { getHostSelectedSessionId, getRuntimeBoundSessionId, getRuntimeId, hostSessionSelectionPatch } from './identity.js';
import { invoke } from './transport.js';
import { closeCtxMenu } from './ctx-menu-view.js';

// 桥接期：t 仍定义于 classic public/src/i18n.js（i18n 域收敛时改 import）。
// 经 window 晚绑定，不取加载期快照。
const t = (...args) => window.t(...args);

/* ══════════════════════════════════════
   Generic ctx-menu: declaration table + dispatcher
   ══════════════════════════════════════ */

// ── 幂等键（ADR-0011）：写类提交统一携带（本地忽略、远程强制）───────────
function newIdempotencyKey() {
  const cryptoObj = (typeof crypto !== 'undefined') ? crypto : null;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// 会话操作菜单的产品面事实（sessionOps）由应用声明驱动（ADR-0049）：
// 本模块与 slash 命令都从 session-menu-decls.js 的 sessionOpsAllowed(ns)
// 读取单一事实源（本地 agent 记录声明 + 远程能力位门控），代码内白名单
// 已退役。

// 侧栏会话区呈现策略（ADR-0050）：生效值 = 投影合流 sidebarSessionsPolicy，
// wire 未合流时回作者默认声明 sidebarSessions；两者都缺 = 未声明能力。
function resolveSidebarSessionsPolicy(ns) {
  const agent = allAgents.find((item) => item.id === ns) || null;
  const fromWire = agent?.sidebarSessionsPolicy;
  if (fromWire === 'visible' || fromWire === 'hidden') return fromWire;
  const declared = agent?.sidebarSessions;
  return declared === 'visible' || declared === 'hidden' ? declared : null;
}

// 工作空间「设置直达」事实族（ADR-0050 宿主操作面的设置入口事实族）：
// 每个 APP 一组设置快捷项（label + 落点），落点两类：
//   - phTab：ph-settings 分类页。模型配置页按 agentId 读写该工作空间自己的
//     模型预设（agent-configs/<id>.json），任何对话型工作空间可用；插件及
//     配置 / Coder设置页只服务编程小助手域（coder 槽位由其代管行承载）；
//   - appSettings：APP 自有设置面板，经 window.ClawFW.appSettingsPanels
//     注册表查表调用（可拔插约束：不按 APP ID 分支）。
// 新 APP 接入时在此登记，族成员多到需要声明化时再收敛成 wire 事实
// （对齐 ADR-0050「待真实需求出现再启动」的后置纪律）。
const WORKSPACE_SETTINGS_SHORTCUTS = {
  'programming-helper': [
    { phTab: 'model', label: { zh: '模型设置', en: 'Model Settings' } },
    { phTab: 'feature', label: { zh: '插件及配置', en: 'Plugins & Config' } },
    { phTab: 'coder', label: { zh: 'Coder设置', en: 'Coder Settings' } },
  ],
  'creative-workshop': [
    { phTab: 'model', label: { zh: '模型设置', en: 'Model Settings' } },
  ],
  'memo': [
    { appSettings: 'memo', label: { zh: '设置', en: 'Settings' } },
  ],
};

function getCtxMenuItems(role, ns, variant, id, sessionId = '', threadId = '') {
  // 工作空间条目宿主操作面（ADR-0050）：事实选族——菜单项由 agent 记录
  // 上的事实派生。两族：设置直达（上表登记即能力）与 sidebarSessions
  // 呈现策略切换。设置组在前、呈现策略在后，中间以分隔符分组。未命中
  // 任何族 → 空菜单；侧栏门控（右键与 ⋯ 按钮同一条件）= 菜单非空。
  if (role === 'workspace') {
    const isZh = getCurrentLanguage() === 'zh';
    const items = [];
    for (const shortcut of (WORKSPACE_SETTINGS_SHORTCUTS[ns] || [])) {
      items.push({
        label: isZh ? shortcut.label.zh : shortcut.label.en,
        action: 'claw:open-settings:' + (shortcut.phTab || ('app:' + shortcut.appSettings)),
      });
    }
    const policy = resolveSidebarSessionsPolicy(ns);
    if (policy) {
      if (items.length > 0) items.push({ type: 'separator' });
      items.push({
        label: policy === 'visible'
          ? (isZh ? '隐藏对话条目' : 'Hide conversations')
          : (isZh ? '显示对话条目' : 'Show conversations'),
        action: 'claw:toggle-sidebar-sessions',
      });
    }
    return items;
  }
  // 线程宿主的侧栏线程叶子：自动接续 APP（coder / memo）走线程语义菜单
  // （与线程视图行动作同源——plugins/coder 前端插件）。中断只在执行/待投递时
  // 有对象；归档任何状态都可用——生产 lifecycle（thread-lifecycle.js）
  // 归档即打断收纳（seal 取消 pending + 收敛接续挡板 + 停全链 runtime），
  // 不做 busy 拒绝（thread_busy 仅 thread-routes.js 测试兜底 lifecycle 的
  // 行为，前端不得据此置灰，否则接续中的线程无法归档）。
  // 手动接续 APP（ADR-0032，编程小助手）：会话操作菜单是既有产品面，
  // 线程化不替换——落到下方 runtime 会话菜单，线程专属项（复制
  // Thread ID / 中断线程 / 归档线程）在其中追加；删除会话在 head 上
  // 即整线程删除（服务端重定向），不另设重复项。
  if (role === 'runtime' && threadId && !sessionOpsAllowed(ns)) {
    const thread = typeof window.getThreadById === 'function' ? window.getThreadById(threadId) : null;
    if (thread) {
      const isZh = getCurrentLanguage() === 'zh';
      const busy = thread.lifeState === 'executing' || thread.lifeState === 'pending-commands';
      return [
        { label: isZh ? '复制 Thread ID' : 'Copy Thread ID', action: 'copy-thread-id' },
        { type: 'separator' },
        { label: isZh ? '中断线程' : 'Interrupt Thread', action: 'thread-interrupt', disabled: !busy },
        { label: isZh ? '归档线程' : 'Archive Thread', action: 'thread-archive' },
        { type: 'separator' },
        { label: isZh ? '删除线程' : 'Delete Thread', action: 'thread-delete', danger: true },
      ];
    }
  }
  if (role === 'runtime' && sessionOpsAllowed(ns)) {
    // 侧栏 runtime 叶子：优先按条目携带的 sessionId 解析目标会话（多个
    // runtime 并存时 activeSessionId 未必指向被右键的会话）。
    //
    // 菜单心智（ADR-0032 后的统一对话菜单）：一行 = 一个对话，不暴露
    // Session / Thread / Runtime 分层。线程专属项不再并列追加，语义合并：
    //   - 归档：有线程走线程归档（归档即整链收纳），无线程走会话归档；
    //   - 停止：线程执行中呈现（= 原中断线程），空闲不出现在菜单；
    //   - 复制 ID：有线程复制 thread id，无线程复制 session id；
    //   - 删除：head 上删除即整链删除（服务端重定向），文案只说「对话」。
    // 变换项（总结/精简/分支）直达执行，不再提供「并归档原会话」子项——
    // 线程化后精简是对话内接续，列表本来只有一行，该选项无对应物。
    const isZh = getCurrentLanguage() === 'zh';
    const agent = allAgents.find((item) => item.id === ns) || null;
    const targetSessionId = String(sessionId || getHostSelectedSessionId(agent) || '').trim();
    const targetSession = targetSessionId ? getWorkspaceSessionById(agent, targetSessionId) : null;
    const isArchived = targetSession?.archived === true;
    const isTodo = targetSession?.todo === true;
    // Assembly sessions (agent-studio) are excluded from summary/trim/branch.
    const isOpsExcluded = isAssemblySession(targetSession);
    // 线程解析：侧栏叶子携带 threadId 时直接取（与 coder 线程菜单同源），
    // 否则按会话归属解析（数据未就绪时 null → 会话语义，不硬造线程项）。
    const thread = (threadId && typeof window.getThreadById === 'function'
      ? window.getThreadById(threadId) : null)
      || (targetSessionId && typeof window.getThreadForSession === 'function'
        ? window.getThreadForSession(ns, targetSessionId) : null);
    const threadBusy = Boolean(thread)
      && (thread.lifeState === 'executing' || thread.lifeState === 'pending-commands');
    const threadArchived = thread?.lifeState === 'archived';
    const historyCount = phThreadArchiveCount(ns, targetSessionId);
    // 归档状态线程优先：有线程的行以线程 lifeState 为准（服务端线程归档
    // 不写 session index 的 archived 位）；无线程会话才读 session 标志。
    const conversationArchived = thread ? threadArchived : isArchived;

    const items = [
      {
        label: isZh ? '重命名' : 'Rename',
        action: 'rename',
        submenu: [{ label: isZh ? 'AI 生成标题' : 'AI Generate Title', action: 'generate-title' }],
      },
    ];
    // TODO toggle — non-archived only（与 session 角色菜单一致）
    if (!conversationArchived) {
      items.push({ label: isTodo ? (isZh ? '取消待办' : 'Remove TODO') : (isZh ? '设为待办' : 'Set as TODO'), action: 'todo-session' });
    }
    items.push({ label: isZh ? '复制 ID' : 'Copy ID', action: 'copy-id' });
    if (!isOpsExcluded) {
      items.push(
        { type: 'separator' },
        {
          label: isZh ? '会话接续' : 'Conversation Continuity',
          submenu: [
            { label: isZh ? '总结历史' : 'Summary', action: 'summary' },
            { label: isZh ? '精简历史' : 'Trim', action: 'trim' },
            { label: isZh ? '创建分支' : 'Branch', action: 'branch' },
          ],
        },
      );
    }
    if (historyCount > 0) {
      items.push(
        { type: 'separator' },
        { label: isZh ? `查看历史 (${historyCount})` : `History (${historyCount})`, action: 'open-history' },
      );
    }
    // restart / stop / archive 对远程叶子同样可用：服务端按
    // ADR-0011 转发远程同名路由（agentId 用宿主命名空间 id）。
    items.push(
      { type: 'separator' },
      thread
        ? {
            label: conversationArchived ? (isZh ? '取消归档' : 'Unarchive') : (isZh ? '归档' : 'Archive'),
            action: conversationArchived ? 'thread-unarchive' : 'thread-archive',
          }
        : {
            label: isArchived ? (isZh ? '取消归档' : 'Unarchive') : (isZh ? '归档' : 'Archive'),
            action: 'archive-and-stop',
          },
      { type: 'separator' },
    );
    if (threadBusy) {
      items.push({ label: isZh ? '停止' : 'Stop', action: 'thread-interrupt' });
    }
    items.push(
      { label: isZh ? '重启 Agent' : 'Restart Agent', action: 'restart' },
      { label: isZh ? '关闭 Agent' : 'Stop Agent', action: 'stop', danger: true },
      { type: 'separator' },
      { label: isZh ? '删除对话' : 'Delete Conversation', action: 'delete-session-runtime', danger: true },
    );
    // APP 声明项（ADR-0049）：内建族之后自成一段，v1 只追加不交错；
    // 谓词由宿主按已求值事实过滤，远程叶子由 getDeclaredSessionMenuItems 隐藏。
    const declaredItems = getDeclaredSessionMenuItems(ns, {
      archived: conversationArchived === true,
      hasThread: Boolean(thread),
      threadBusy,
    });
    if (declaredItems.length > 0) {
      items.push({ type: 'separator' }, ...declaredItems);
    }
    return items;
  }
  if (role === 'session' && sessionOpsAllowed(ns)) {
    const agent = allAgents.find((item) => item.id === ns) || null;
    const session = getWorkspaceSessionById(agent, id);
    const sType = variant || 'main';
    // Assembly sessions (agent-studio test-runtime) are excluded from summary/trim/branch.
    const isOpsExcluded = sType === 'assembly';
    const isZh = getCurrentLanguage() === 'zh';
    // 线程解析与 runtime 角色同源；远程命名空间无本地线程数据，无线程项
    // 自然退化，不伪造。
    const thread = typeof window.getThreadForSession === 'function'
      ? window.getThreadForSession(ns, id) : null;
    const threadArchived = thread?.lifeState === 'archived';
    const historyCount = phThreadArchiveCount(ns, id);
    // 归档状态线程优先（服务端线程归档不写 session index 的 archived 位，
    // 迁移遗留的 head archived=true 也以线程 lifeState 为准）。
    const conversationArchived = session?.listBucket
      ? session.listBucket === 'archived'
      : (thread ? threadArchived : (sType === 'archived' || session?.archived === true));
    const isTodo = session?.todo === true;

    const items = [
      {
        label: isZh ? '重命名' : 'Rename',
        action: 'rename-session',
        submenu: [{ label: isZh ? 'AI 生成标题' : 'AI Generate Title', action: 'generate-title' }],
      },
    ];

    // TODO toggle — non-archived only
    if (!conversationArchived) {
      items.push({ label: isTodo ? (isZh ? '取消待办' : 'Remove TODO') : (isZh ? '设为待办' : 'Set as TODO'), action: 'todo-session' });
    }

    items.push({ label: isZh ? '复制 ID' : 'Copy ID', action: 'copy-id' });

    // Summary / Trim / Branch — direct execution（无归档子项，理由同 runtime 角色）
    if (!isOpsExcluded) {
      items.push(
        { type: 'separator' },
        {
          label: isZh ? '会话接续' : 'Conversation Continuity',
          submenu: [
            { label: isZh ? '总结历史' : 'Summary', action: 'summary' },
            { label: isZh ? '精简历史' : 'Trim', action: 'trim' },
            { label: isZh ? '创建分支' : 'Branch', action: 'branch' },
          ],
        },
      );
    }

    if (historyCount > 0) {
      items.push(
        { type: 'separator' },
        { label: isZh ? `查看历史 (${historyCount})` : `History (${historyCount})`, action: 'open-history' },
      );
    }

    // Archive / Unarchive（线程优先；无线程走会话归档）
    items.push(
      { type: 'separator' },
      thread
        ? {
            label: conversationArchived ? (isZh ? '取消归档' : 'Unarchive') : (isZh ? '归档' : 'Archive'),
            action: conversationArchived ? 'thread-unarchive' : 'thread-archive',
          }
        : {
            label: conversationArchived ? (isZh ? '取消归档' : 'Unarchive') : (isZh ? '归档' : 'Archive'),
            action: 'archive-session',
          },
    );

    // Danger zone
    items.push(
      { type: 'separator' },
      { label: isZh ? '删除对话' : 'Delete Conversation', action: 'delete-session', danger: true },
    );

    // APP 声明项（ADR-0049）：内建族之后自成一段；「移动到…」现为 PH 的
    // 声明项（claw:move-session），远程命名空间不呈现（getDeclaredSessionMenuItems
    // 隐藏，不伪造远程移动）。
    const threadBusy = Boolean(thread)
      && (thread.lifeState === 'executing' || thread.lifeState === 'pending-commands');
    const declaredItems = getDeclaredSessionMenuItems(ns, {
      archived: conversationArchived === true,
      hasThread: Boolean(thread),
      threadBusy,
    });
    if (declaredItems.length > 0) {
      items.push({ type: 'separator' }, ...declaredItems);
    }

    return items;
  }
  return [];
}

async function ctxRestartAgent(target) {
  const { ns, id, sessionId, variant } = target;

  // 桥接期：bumpNavigationGuard 仍定义于 classic app-core（编排域收敛时改 import）
  window.bumpNavigationGuard();
  const _navGuard = _navigationGuardEpoch;

  try {
    // serverAgentId: prebuilt agent ID for invoke('restart_agent')
    // domId: runtime ID matching data-agent-id in sidebar DOM
    const serverAgentId = (variant === 'managed-runtime') ? ns : id;
    const domId = id;
    const agent = getExternalRuntimeAgent(serverAgentId);

    // Clear cached runtime data — restart creates a fresh session
    clearAgentRuntimeCache(domId);

    // Track the restarting state in a Set so that any sidebar re-render
    // (e.g. from switching agents during restart) preserves the yellow dot.
    sidebarUi.restartingRuntimeIds.add(domId);
    sidebarUi.suppressSidebarRerender = true;
    window.renderAgentList();

    let result = null;
    if (variant === 'remote') {
      // 远程运行时：agentId 用宿主命名空间 id，服务端按 ADR-0011 转发到远程
      // 同名路由。重启保留会话、更换 runtime，刷新 catalog 后按会话定位新
      // runtime 再切换。
      sidebarUi.restartingRuntimeIds.add(domId);
      sidebarUi.suppressSidebarRerender = true;
      window.renderAgentList();
      try {
        await invoke('restart_agent', { agentId: ns, sessionId: sessionId || null });
        await window.RemoteConnections?.refresh?.();
      } finally {
        sidebarUi.restartingRuntimeIds.delete(domId);
        sidebarUi.suppressSidebarRerender = false;
      }
      await loadAgents();
      const nextRuntimeRef = window.RemoteConnections?.waitForRuntimeForSession && sessionId
        ? await window.RemoteConnections.waitForRuntimeForSession(sessionId)
        : null;
      if (nextRuntimeRef && _navGuard === _navigationGuardEpoch) {
        await requestSwitch(nextRuntimeRef, 'ctx-restart');
      }
      return;
    }
    if (variant === 'external') {
      result = await restartSidebarExternalRuntime(agent);
    } else if (variant === 'child') {
      const hostId = resolveHostAgentId(agent, serverAgentId);
      const sId = sessionId || getRuntimeBoundSessionId(agent);
      result = await invoke('restart_agent', { agentId: hostId, sessionId: sId });
    } else {
      // managed-runtime / prebuilt
      const sId = sessionId || getHostSelectedSessionId(agent);
      result = await invoke('restart_agent', { agentId: serverAgentId, sessionId: sId });
    }

    // Server already waits for runtime readiness (up to 10s), so the
    // returned result contains the connected agent. No extra polling needed.
    const nextRuntimeId = extractRuntimeId(result) || null;

    sidebarUi.restartingRuntimeIds.delete(domId);
    sidebarUi.suppressSidebarRerender = false;
    await loadAgents();
    if (nextRuntimeId && _navGuard === _navigationGuardEpoch) {
      await requestSwitch(nextRuntimeId, 'ctx-restart');
    }
  } catch (e) {
    sidebarUi.restartingRuntimeIds.delete(id);
    sidebarUi.suppressSidebarRerender = false;
    window.renderAgentList();
    window.alert(t('restart_failed') + (e && e.message ? e.message : e));
  }
}

async function ctxStopAgent(target) {
  const { ns, id, sessionId, variant } = target;

  // 与归档源清理（reconcileArchivedSourceRuntime）共用乐观退场：提交即
  // 注册隐藏，条目不等轮询快照摘除（快照一轮 ~3s，期间条目原样挂着，表现为
  // 「点关闭后卡在那儿」）。远程条目不经本地投影过滤（isRuntimeStopPending
  // 只覆盖本地投影），不注册。
  let stopRegistry = null;
  let stopConfirmed = false;
  try {
    const serverAgentId = (variant === 'managed-runtime') ? ns : id;
    const agent = getExternalRuntimeAgent(serverAgentId);
    const affectedRuntimeId = id || getRuntimeId(agent) || null;
    const resolveStopSurface = () => (variant === 'remote'
      ? (window.RemoteConnections?.getEntryHostAgentId?.(id) || null)
      : ((variant === 'external' || variant === 'child')
        ? resolveStoppedRuntimeFallback(agent, window.resolveWorkspaceFallbackAgentId)
        : window.resolveWorkspaceFallbackAgentId(agent)));
    // Clear cached data — runtime is being stopped
    if (affectedRuntimeId) clearAgentRuntimeCache(affectedRuntimeId);
    if (variant !== 'remote') {
      if (variant === 'child') {
        const hostId = resolveHostAgentId(agent, serverAgentId);
        const sId = sessionId || getRuntimeBoundSessionId(agent);
        if (hostId && sId) stopRegistry = { agentId: hostId, sessionId: sId };
      } else if (variant === 'external') {
        if (affectedRuntimeId) stopRegistry = { agentId: '', sessionId: '', runtimeId: affectedRuntimeId };
      } else {
        stopRegistry = {
          agentId: serverAgentId,
          sessionId: sessionId || getRuntimeBoundSessionId(agent),
          runtimeId: affectedRuntimeId || '',
        };
      }
      if (stopRegistry && (stopRegistry.agentId || stopRegistry.runtimeId)) {
        if (!stopRegistry.runtimeId) stopRegistry.runtimeId = affectedRuntimeId || '';
        // 注册/释放共用同一三元组（pendingRuntimeStopKey 按 runtimeId 优先），
        // 任一侧自行拼 key 都可能与另一侧不对称，导致失败后无法释放。
        markPendingRuntimeStop(
          stopRegistry.agentId || '',
          stopRegistry.sessionId || '',
          stopRegistry.runtimeId,
        );
        invalidateSidebarProjection();
      } else {
        stopRegistry = null;
      }
    }
    // 正在观看该 runtime 时与左栏隐藏同一时点退回工作空间首页：stop_agent
    // 要等 runtime 优雅退役回执（秒级），主视图不必陪等。失败时留在首页，
    // 条目由 releasePendingRuntimeStop 恢复可见。
    const exitEpoch = (affectedRuntimeId && currentRuntimeAgentId === affectedRuntimeId)
      ? exitDisplayedConversation({ runtimeId: affectedRuntimeId }, resolveStopSurface() || '')
      : null;
    const exitedOnClick = exitEpoch !== null;
    if (variant === 'external') {
      await closeSidebarExternalRuntime(agent);
    } else if (variant === 'remote') {
      // 远程运行时：agentId 用宿主命名空间 id，服务端按 ADR-0011 转发。
      await invoke('stop_agent', { agentId: ns, sessionId: sessionId || null });
    } else if (variant === 'child') {
      // 侧栏统一投影的 child 叶子：id 是 runtime id，服务端 stop_agent 按
      // (宿主 agentId, sessionId) 寻址——必须经 resolveHostAgentId 解析宿主，
      // 直接用 runtime id 会被服务端静默 no-op（找不到 runtime 也不报错）。
      const hostId = resolveHostAgentId(agent, serverAgentId);
      const sId = sessionId || getRuntimeBoundSessionId(agent);
      await invoke('stop_agent', { agentId: hostId, sessionId: sId });
    } else {
      // managed-runtime / prebuilt: pass sessionId to stop only the targeted runtime
      const sId = sessionId || getRuntimeBoundSessionId(agent);
      await invoke('stop_agent', { agentId: serverAgentId, sessionId: sId });
    }
    stopConfirmed = true;
    await refreshSidebarRuntimeAfterMutation();
    // 点击时已退场则不再重复切换；未退场（例如停在别的对话，或请求期间
    // 用户才切进来）时收口到原行为的回执后回退。
    if (!exitedOnClick && affectedRuntimeId && currentRuntimeAgentId === affectedRuntimeId) {
      const fallbackTarget = resolveStopSurface();
      if (fallbackTarget) {
        selectWorkspaceSurface(fallbackTarget);
      }
    }
  } catch (e) {
    if (stopConfirmed) {
      console.warn('Runtime closed, but sidebar refresh failed:', e);
      window.alert(t('对话已关闭，但列表刷新失败，请刷新页面。', 'Conversation closed, but the list failed to refresh. Please refresh the page.'));
      return;
    }
    // stop 未被接受：解除乐观隐藏让条目回到可见，由轮询快照恢复呈现
    // （与归档清理链路同款回滚）。
    if (stopRegistry && typeof releasePendingRuntimeStop === 'function') {
      releasePendingRuntimeStop(
        stopRegistry.runtimeId || '',
        stopRegistry.agentId || '',
        stopRegistry.sessionId || '',
      );
      invalidateSidebarProjection();
    }
    window.alert(t('close_failed') + (e && e.message ? e.message : e));
  }
}

async function ctxArchiveAndStopRuntime(target) {
  const { ns: agentId, id: runtimeId, sessionId, variant } = target;
  if (!agentId || !sessionId) return;

  // Check if session is already archived → toggle to unarchive (no stop)
  const agent = allAgents.find((item) => item.id === agentId) || null;
  const currentSession = getWorkspaceSessionById(agent, sessionId);
  const alreadyArchived = currentSession?.archived === true;

  if (alreadyArchived) {
    // Unarchive only
    if (agent) {
      const currentSessions = getWorkspaceSessions(agent);
      const updatedSessions = currentSessions.map((s) =>
        s.id === sessionId ? { ...s, archived: false } : s,
      );
      updateAgentRecord(agentId, {
        workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: updatedSessions },
      });
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
    }
    try {
      const response = await fetch('/protoclaw/prebuilt_sessions/archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId,
          sessionId,
          archived: false,
          responseMode: 'delta',
          operationId: createSidebarOperationId('unarchive'),
        }),
      });
      if (!response.ok) {
        throw new Error(await response.text().catch(() => 'unarchive session failed'));
      }
      const result = await response.json();
      applySessionMutationDelta(agentId, result);
      if (result?.sessions) {
        updateAgentRecord(agentId, {
          ...hostSessionSelectionPatch(result.sessions, result.activeSessionId),
        });
        setLastRenderedWorkspaceHtml('');
        window.renderCurrentMainView();
      }
    } catch (e) {
      // Revert optimistic unarchive on failure
      if (agent) {
        const currentSessions = getWorkspaceSessions(agent);
        const revertedSessions = currentSessions.map((s) =>
          s.id === sessionId ? { ...s, archived: true } : s,
        );
        updateAgentRecord(agentId, {
          workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: revertedSessions },
        });
        setLastRenderedWorkspaceHtml('');
        window.renderCurrentMainView();
      }
      window.alert((getCurrentLanguage() === 'zh' ? '取消归档失败：' : 'Failed to unarchive session: ') + (e?.message || e));
    }
    return;
  }

  const projectDir = String(currentSession?.openDirectory || '').trim();
  const archiveThreadId = (typeof window.getThreadForSession === 'function'
    ? window.getThreadForSession(agentId, sessionId)?.threadId : '') || '';
  const archiveOperation = beginSidebarOperation({
    type: 'archive-close',
    kind: 'archive',
    phase: 'committing',
    agentId,
    sourceSessionId: sessionId,
    sourceRuntimeId: runtimeId || '',
    threadId: archiveThreadId,
    projectDir,
    projectName: projectDir ? getPathLeaf(projectDir) : '',
    title: currentSession?.title || sessionId,
  });

  // 1. Archive the session first (optimistic + API)
  if (agent) {
    const currentSessions = getWorkspaceSessions(agent);
    const updatedSessions = currentSessions.map((s) =>
      s.id === sessionId ? { ...s, archived: true } : s,
    );
    updateAgentRecord(agentId, {
      workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: updatedSessions },
    });
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
  }
  // 与左栏摘除条目同一时点：正在查看该对话时立刻退回工作空间首页，不等
  // 归档事务（含 runtime 优雅退役）回执；回执后若有接续目标再由导航接管。
  const exitEpoch = exitDisplayedConversation({
    agentId,
    sessionId,
    threadId: archiveThreadId,
    runtimeId: runtimeId || '',
  }, agentId);

  let result = null;
  try {
    const response = await fetch('/protoclaw/prebuilt_sessions/archive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
      body: JSON.stringify({
        agentId,
        sessionId,
        archived: true,
        responseMode: 'delta',
        operationId: archiveOperation.operationId,
      }),
    });
    if (!response.ok) {
      throw new Error(await response.text().catch(() => 'archive session failed'));
    }
    result = await response.json();
    applySessionMutationDelta(agentId, result);
    if (result?.sessions) {
      updateAgentRecord(agentId, {
        ...hostSessionSelectionPatch(result.sessions, result.activeSessionId),
      });
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
    }
    // 归档请求期间由 operation 隐藏；归档回执后由待关停状态接手。
    // 先登记再结束 operation，避免旧 runtime 在两次渲染之间闪回。
    if (variant !== 'remote') markPendingRuntimeStop(agentId, sessionId, runtimeId);
    finishSidebarOperation(archiveOperation.operationId, 'settled', {
      serverRevision: result?.revision ?? null,
    });
    const targetSessionId = String(result?.targetSessionId || '').trim();
    if (targetSessionId) {
      await navigateToSessionMutationTarget(agentId, result, runtimeId,
        exitEpoch !== null ? { exitedAtEpoch: exitEpoch } : undefined);
    }
  } catch (e) {
    // Revert optimistic archive on failure, then alert
    if (agent) {
      const currentSessions = getWorkspaceSessions(agent);
      const revertedSessions = currentSessions.map((s) =>
        s.id === sessionId ? { ...s, archived: false } : s,
      );
      updateAgentRecord(agentId, {
      workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: revertedSessions },
      });
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
    }
    finishSidebarOperation(archiveOperation.operationId, 'failed', { errorCode: 'archive_failed' });
    window.alert((getCurrentLanguage() === 'zh' ? '归档会话失败：' : 'Failed to archive session: ') + (e?.message || e));
    return;
  }

  // 2. Stop the agent runtime (same logic as ctxStopAgent)
  const serverAgentId = (variant === 'managed-runtime') ? agentId : runtimeId;
  const externalAgent = getExternalRuntimeAgent(serverAgentId);
  const affectedRuntimeId = runtimeId || getRuntimeId(externalAgent) || null;
  try {
    if (affectedRuntimeId) clearAgentRuntimeCache(affectedRuntimeId);
    if (variant === 'external') {
      await closeSidebarExternalRuntime(externalAgent);
    } else if (variant === 'remote') {
      // 远程运行时：关停经宿主命名空间 id 转发（与归档转发同套路）。
      await invoke('stop_agent', { agentId, sessionId: sessionId || null });
    } else if (variant === 'child') {
      const hostId = resolveHostAgentId(externalAgent, serverAgentId);
      const sId = sessionId || getRuntimeBoundSessionId(externalAgent);
      await invoke('stop_agent', { agentId: hostId, sessionId: sId });
    } else {
      const sId = sessionId || getRuntimeBoundSessionId(externalAgent);
      await invoke('stop_agent', { agentId: serverAgentId, sessionId: sId });
    }
    // The archive response has already switched to the replacement session when
    // available; the click-time exit already left the conversation otherwise.
    // Only fall back to the workspace surface when neither happened (no
    // replacement and the user was not viewing the source at click time).
    if (exitEpoch === null && !result?.targetSessionId
      && affectedRuntimeId && currentRuntimeAgentId === affectedRuntimeId) {
      selectWorkspaceSurface(agentId);
    }
    await refreshSidebarRuntimeAfterMutation().catch(e => console.warn(e));
  } catch (e) {
    // The archive itself is already committed. Runtime cleanup is independent
    // and must not retroactively mark that session mutation as failed.
    if (variant !== 'remote' && typeof releasePendingRuntimeStop === 'function') {
      releasePendingRuntimeStop(runtimeId, agentId, sessionId);
      invalidateSidebarProjection();
    }
    refreshSidebarRuntimeAfterMutation().catch(e => console.warn(e));
    window.alert(t('close_failed') + (e && e.message ? e.message : e));
  }
}

async function ctxGenerateTitle(target) {
  const { ns, sessionId } = target;
  const isZh = getCurrentLanguage() === 'zh';
  const toastId = 'title-gen-' + sessionId;
  ClawToast.show({
    id: toastId,
    title: isZh ? '正在生成标题...' : 'Generating title...',
    status: 'loading',
  });
  try {
    const response = await fetch('/protoclaw/generate_session_title', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
      body: JSON.stringify({ agentId: ns, sessionId }),
    });
    if (!response.ok) {
      throw new Error(await response.text().catch(() => 'Failed to generate title'));
    }
    const result = await response.json();
    applySessionMutationDelta(ns, result);
    if (result.ok && result.title) {
      const agent = allAgents.find((item) => item.id === ns);
      if (agent) {
        const sessions = agent.workspace_sessions?.sessions || [];
        const targetSession = sessions.find((s) => s.id === sessionId);
        if (targetSession) targetSession.title = result.title;
        if (agent.active_workspace_session_id === sessionId) {
          updateAgentRecord(ns, { active_workspace_session_title: result.title });
        }
      }
      window.renderAgentList();
      ClawToast.update(toastId, {
        status: 'success',
        title: isZh ? '标题已生成' : 'Title generated',
        description: result.title,
      });
    } else {
      ClawToast.update(toastId, {
        status: 'error',
        title: isZh ? '生成标题失败' : 'Title generation failed',
        description: isZh ? '服务器未返回有效标题' : 'Server returned no valid title',
      });
    }
  } catch (error) {
    console.error('Failed to generate session title:', error);
    ClawToast.update(toastId, {
      status: 'error',
      title: isZh ? '生成标题失败' : 'Title generation failed',
      description: error.message || String(error),
    });
  }
}

/** 剪贴板写入 + 结果 toast（secure clipboard 优先，非安全上下文降级 execCommand） */
async function _copyTextWithToast(text, { okTitle, failTitle }) {
  const isZh = getCurrentLanguage() === 'zh';
  let ok = false;
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
  }
  if (!ok) {
    // Fallback for non-secure contexts (e.g. accessing the UI via a LAN IP)
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch { ok = false; }
  }
  ClawToast.show({
    id: 'ctx-copy-id',
    status: ok ? 'success' : 'error',
    title: ok ? okTitle : failTitle,
    description: ok ? text : undefined,
  });
}

/** 线程生命周期动作（侧栏右键 → 与 coder 前端插件行动作同一组端点） */
async function ctxThreadRequest(threadId, path) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.message || payload.error || `Request failed (${response.status})`);
  }
  return payload;
}

async function refreshConversationPage(agentId) {
  const agent = allAgents.find((item) => item.id === agentId);
  if (!agent?.workspace_sessions || !Object.hasOwn(agent.workspace_sessions, 'threadListVersion')) return;
  const ownership = JSON.stringify(getPhSessionOwnershipParams(agent));
  const limit = Math.max(60, getWorkspaceSessions(agent).length);
  try {
    const fresh = await phFetchSessionsWithOwnership(agent, { limit });
    const current = allAgents.find((item) => item.id === agentId);
    if (!fresh || !current || JSON.stringify(getPhSessionOwnershipParams(current)) !== ownership) return;
    updateAgentRecord(agentId, {
      workspace_sessions: mergeWorkspaceSessionSnapshots(current.workspace_sessions, fresh, agentId),
    });
    window.renderCurrentMainView();
  } catch { /* 已提交的变更仍由下一次列表轮询对账。 */ }
}

async function afterThreadMutation(agentId) {
  await Promise.all([
    window.refreshThreads?.(true)?.catch(() => {}),
    refreshConversationPage(agentId),
  ]);
  if (typeof window.renderAgentList === 'function') window.renderAgentList();
}

function ctxRenameSession(target) {
  const { ns: agentId, id: runtimeId, sessionId } = target;
  if (!agentId || !sessionId) return;

  const itemEl = document.querySelector(
    `[data-ctx-id="${CSS.escape(runtimeId)}"][data-ctx-role="runtime"]`,
  );
  if (!itemEl) return;

  const nameEl = itemEl.querySelector('.agent-name');
  if (!nameEl) return;

  const agent = allAgents.find((item) => item.id === agentId);
  const session = agent ? getWorkspaceSessionById(agent, sessionId) : null;
  const currentTitle = session?.title || nameEl.textContent.trim();
  const isZh = getCurrentLanguage() === 'zh';

  // Mark item as editing so click/contextmenu handlers skip it
  itemEl.classList.add('editing');

  nameEl.innerHTML = '<input type="text" class="agent-name-edit-input" value="'
    + escapeHtml(currentTitle) + '" placeholder="'
    + escapeHtml(isZh ? '输入标题' : 'Enter title') + '">';

  const input = nameEl.querySelector('input');
  input.focus();
  input.select();

  // Prevent click/mousedown from bubbling to the agent-item click handler
  ['click', 'mousedown', 'dblclick'].forEach((evt) => {
    input.addEventListener(evt, (e) => e.stopPropagation());
  });

  let saved = false;

  const finishEditing = () => {
    itemEl.classList.remove('editing');
  };

  const restore = () => {
    nameEl.textContent = currentTitle;
    finishEditing();
    window.renderAgentList();
  };

  const saveTitle = async () => {
    if (saved) return;
    saved = true;
    const newTitle = input.value.trim();
    if (!newTitle || newTitle === currentTitle) {
      restore();
      return;
    }
    try {
      const resp = await fetch('/protoclaw/prebuilt_sessions/' + encodeURIComponent(sessionId) + '/title', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
        body: JSON.stringify({ agentId, title: newTitle }),
      });
      const result = await resp.json();
      if (resp.ok && result.ok) {
        nameEl.textContent = result.title || newTitle;
        finishEditing();
        applySessionMutationDelta(agentId, result);
        window.renderAgentList();
      } else {
        restore();
        console.error('Failed to update session title:', result.error);
      }
    } catch (error) {
      restore();
      console.error('Failed to update session title:', error);
    }
  };

  input.addEventListener('blur', saveTitle);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveTitle();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      saved = true;
      restore();
    }
  });
}

async function ctxArchiveSession(target) {
  const { ns: agentId, id: sessionId } = target;
  if (!agentId || !sessionId) return;

  const agent = allAgents.find((item) => item.id === agentId) || null;
  const session = getWorkspaceSessionById(agent, sessionId);
  const sourceRuntimeId = currentRuntimeAgentId;
  const nextArchived = session?.listBucket ? session.listBucket !== 'archived' : session?.archived !== true;
  const archiveThreadId = (typeof window.getThreadForSession === 'function'
    ? window.getThreadForSession(agentId, sessionId)?.threadId : '') || '';
  // 会话自己的 runtime（用于退场判定）：不能拿 currentRuntimeAgentId 当
  // 「正在观看这个会话」的凭据——它可能是另一个对话的 runtime。
  const sessionRuntime = allAgents.find((item) => (
    item?.source !== 'prebuilt'
    && String(item?.parent_id || '') === String(agentId)
    && getRuntimeBoundSessionId(item) === String(sessionId)
  )) || null;
  const sessionRuntimeId = getRuntimeId(sessionRuntime) || '';
  const archiveOperation = beginSidebarOperation({
    type: nextArchived ? 'archive' : 'unarchive',
    kind: nextArchived ? 'archive' : 'unarchive',
    phase: 'committing',
    agentId,
    sourceSessionId: sessionId,
    sourceRuntimeId: sessionRuntimeId,
    threadId: archiveThreadId,
    projectDir: session?.openDirectory || '',
    projectName: session?.openDirectory ? getPathLeaf(session.openDirectory) : '',
    title: session?.title || sessionId,
  });

  // Optimistic update
  if (agent) {
    const currentSessions = getWorkspaceSessions(agent);
    const updatedSessions = currentSessions.map((s) =>
      s.id === sessionId ? { ...s, archived: nextArchived } : s,
    );
    updateAgentRecord(agentId, {
      workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: updatedSessions },
    });
    window.renderCurrentMainView();
  }
  // 归档（非取消归档）时与左栏摘除条目同一时点退场：正在查看该对话就立刻
  // 退回工作空间首页，不等归档事务回执。
  const exitEpoch = nextArchived
    ? exitDisplayedConversation({
      agentId,
      sessionId,
      threadId: archiveThreadId,
      runtimeId: sessionRuntimeId,
    }, agentId)
    : null;

  try {
    const response = await fetch('/protoclaw/prebuilt_sessions/archive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
      body: JSON.stringify({
        agentId,
        sessionId,
        archived: nextArchived,
        responseMode: 'delta',
        operationId: archiveOperation.operationId,
      }),
    });
    if (!response.ok) {
      throw new Error(await response.text().catch(() => 'archive session failed'));
    }
    const result = await response.json();
    applySessionMutationDelta(agentId, result);
    if (result?.target?.actual?.type === 'thread') {
      await afterThreadMutation(agentId);
    } else if (result?.sessions) {
      updateAgentRecord(agentId, hostSessionSelectionPatch(result.sessions, result.activeSessionId));
    }
    const targetSessionId = String(result?.targetSessionId || '').trim();
    if (targetSessionId) {
      await navigateToSessionMutationTarget(agentId, result, sourceRuntimeId,
        exitEpoch !== null ? { exitedAtEpoch: exitEpoch } : undefined);
    }
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
    finishSidebarOperation(archiveOperation.operationId, 'settled');
  } catch (e) {
    // Revert on failure
    if (agent) {
      const currentSessions = getWorkspaceSessions(agent);
      const revertedSessions = currentSessions.map((s) =>
        s.id === sessionId ? { ...s, archived: !nextArchived } : s,
      );
      updateAgentRecord(agentId, {
      workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: revertedSessions },
      });
    }
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
    finishSidebarOperation(archiveOperation.operationId, 'failed', { errorCode: nextArchived ? 'archive_failed' : 'unarchive_failed' });
    window.alert((getCurrentLanguage() === 'zh' ? '归档会话失败：' : 'Failed to archive session: ') + (e?.message || e));
  }
}

async function ctxTodoSession(target, explicit = {}) {
  const { ns: agentId, id: sessionId } = target;
  if (!agentId || !sessionId) return;

  const agent = allAgents.find((item) => item.id === agentId) || null;
  const session = getWorkspaceSessionById(agent, sessionId);
  const nextTodo = typeof explicit.todo === 'boolean' ? explicit.todo : !(session?.todo === true);
  const nextColor = typeof explicit.color === 'string' && SIDEBAR_TODO_COLORS.has(explicit.color)
    ? explicit.color : 'white';

  // Optimistic update
  if (agent) {
    const currentSessions = getWorkspaceSessions(agent);
    const updatedSessions = currentSessions.map((s) =>
      s.id === sessionId ? { ...s, todo: nextTodo, todoColor: nextTodo ? nextColor : null } : s,
    );
    updateAgentRecord(agentId, {
      workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: updatedSessions },
    });
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
  }

  try {
    const response = await fetch('/protoclaw/prebuilt_sessions/todo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
      body: JSON.stringify({ agentId, sessionId, todo: nextTodo, color: nextColor, responseMode: 'delta' }),
    });
    if (!response.ok) {
      throw new Error(await response.text().catch(() => 'todo session failed'));
    }
    const result = await response.json();
    applySessionMutationDelta(agentId, result);
    if (result?.sessions) {
      updateAgentRecord(agentId, {
        ...hostSessionSelectionPatch(result.sessions, result.activeSessionId),
      });
    }
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
  } catch (e) {
    // Revert on failure（恢复请求前的真实状态，而非简单取反——颜色要一并还原）
    if (agent) {
      const previousTodo = session?.todo === true;
      const previousColor = previousTodo
        ? (SIDEBAR_TODO_COLORS.has(session?.todoColor) ? session.todoColor : 'white')
        : null;
      const currentSessions = getWorkspaceSessions(agent);
      const revertedSessions = currentSessions.map((s) =>
        s.id === sessionId ? { ...s, todo: previousTodo, todoColor: previousColor } : s,
      );
      updateAgentRecord(agentId, {
        workspace_sessions: { ...(agent?.workspace_sessions || {}), sessions: revertedSessions },
      });
    }
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
    window.alert((getCurrentLanguage() === 'zh' ? '设置待办失败：' : 'Failed to set todo: ') + (e?.message || e));
  }
}

function dispatchCtxAction(action, target) {
  if (!action || !target) return;
  const { ns, id, sessionId, variant, threadId } = target;
  // For session role, sessionId may not be set — fall back to id
  const sid = sessionId || id;
  // ADR-0049 声明项的动作绑定：claw:<name> 剥前缀后走既有内建 switch；
  // 引用不存在的名字落到 default 告警（边界校验在服务端扫描，此处兜底不吞）。
  if (typeof action === 'string' && action.startsWith('claw:')) {
    action = action.slice('claw:'.length);
  }
  // 工作空间「设置直达」（参数化动作，见 WORKSPACE_SETTINGS_SHORTCUTS）：
  // open-settings:<phTab> 落 ph-settings 分类页；open-settings:app:<key>
  // 经通用 open_app_settings 入口查 appSettingsPanels 注册表（可拔插，
  // 不按 APP ID 分支）。纯动作语义：先切到被右键的工作空间再打开——
  // 设置界面是工作空间内嵌页面，面板内切页 / 保存 / 刷新的数据路径都取
  // 当前激活 agent（getCurrentAgentRecord），焦点不在时面板缺工作空间
  // 上下文（tab 切换无响应、深层字段缺失、保存回写断链）。APP 插件装载
  // 是渲染路径的异步幂等操作，open_app_settings 侧对注册表未就绪做就绪
  // 等待（workspace-actions），此处只负责切换焦点与调用。
  if (typeof action === 'string' && action.startsWith('open-settings:')) {
    closeCtxMenu();
    const dest = action.slice('open-settings:'.length);
    if (ns && allAgents.some((item) => item.id === ns)) {
      (async () => {
        await switchAgent(ns);
        if (dest.startsWith('app:')) {
          window.runWorkspaceAction(JSON.stringify({ type: 'open_app_settings', settings: dest.slice('app:'.length) }));
        } else {
          phOpenSettings({ initialTab: dest });
        }
      })();
    }
    return;
  }
  const resolveCtxThread = () => {
    if (threadId && typeof window.getThreadById === 'function') {
      const byId = window.getThreadById(threadId);
      if (byId) return byId;
    }
    return (sid && typeof window.getThreadForSession === 'function')
      ? window.getThreadForSession(ns, sid) : null;
  };

  switch (action) {
    case 'activate':
      switchAgent(id);
      break;

    case 'rename':
      closeCtxMenu();
      if (ns && sessionId) {
        ctxRenameSession(target);
      }
      break;

    case 'generate-title':
      closeCtxMenu();
      if (ns && sid) {
        ctxGenerateTitle({ ...target, sessionId: sid });
      }
      break;

    case 'summary':
      if (ns && sid) {
        window.runWorkspaceAction(JSON.stringify({ type: 'compact_session_menu', agentId: ns, sessionId: sid, compactType: 'summary' }));
      }
      break;

    case 'trim':
      if (ns && sid) {
        openTrimPage(ns, sid);
      }
      break;

    case 'branch':
      if (ns && sid) {
        openBranchDialog(ns, sid);
      }
      break;

    case 'restart':
      closeCtxMenu();
      return ctxRestartAgent(target);

    case 'stop':
      closeCtxMenu();
      return ctxStopAgent(target);

    case 'delete-session':
      closeCtxMenu();
      window.runWorkspaceAction(JSON.stringify({ type: 'delete_session', sessionId: id }));
      break;

    case 'delete-session-runtime':
      closeCtxMenu();
      window.runWorkspaceAction(JSON.stringify({ type: 'delete_session', sessionId: sid }));
      break;

    case 'archive-session':
      closeCtxMenu();
      ctxArchiveSession(target);
      break;

    case 'archive-and-stop':
      closeCtxMenu();
      ctxArchiveAndStopRuntime(target);
      break;

    case 'move-session': {
      closeCtxMenu();
      // 本地单条移动入口（批量入口在会话列表工具条多选）。动作经 ADR-0049
      // 声明绑定（claw:move-session）触达，处理器能力存在性仍在此校验。
      if (sid) phOpenSessionMoveDialog([sid]);
      break;
    }

    // 工作空间条目「隐藏/显示对话条目」（ADR-0050）：目标值 = 当前生效值
    // 取反；服务端按作者默认判定删/写覆盖条目，回包后刷新 wire（渲染签名
    // 含 sidebarSessionsPolicy，侧栏重渲即见会话区显隐）。v1 不做乐观更新。
    case 'toggle-sidebar-sessions': {
      closeCtxMenu();
      const currentPolicy = resolveSidebarSessionsPolicy(ns);
      if (!currentPolicy) break;
      const nextPolicy = currentPolicy === 'visible' ? 'hidden' : 'visible';
      (async () => {
        try {
          const res = await fetch('/protoclaw/workspace_settings/sidebar_sessions', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ agentId: ns, policy: nextPolicy }),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data?.error || ('HTTP ' + res.status));
          }
          await loadAgents();
          window.renderAgentList();
        } catch (e) {
          ClawToast.show({
            id: 'ctx-sidebar-sessions-' + ns,
            status: 'error',
            title: getCurrentLanguage() === 'zh' ? '切换失败' : 'Toggle failed',
            description: e?.message || String(e),
          });
        }
      })();
      break;
    }

    case 'todo-session':
      closeCtxMenu();
      // ctxTodoSession 以 id 取 sessionId；runtime 角色的 id 是 runtimeId，
      // 必须回填真实 sessionId（本地条目 id 即 runtimeId 的场景）。
      if (ns && sid) {
        ctxTodoSession({ ...target, id: sid });
      }
      break;

    // 统一「复制 ID」：有线程复制 thread id（定位整条对话），否则 session id
    case 'copy-id': {
      closeCtxMenu();
      const threadForId = (sid && typeof window.getThreadForSession === 'function')
        ? window.getThreadForSession(ns, sid) : null;
      const valueToCopy = String(threadForId?.threadId || sid || id || '').trim();
      if (!valueToCopy) break;
      const isZh = getCurrentLanguage() === 'zh';
      _copyTextWithToast(valueToCopy, {
        okTitle: isZh ? 'ID 已复制' : 'ID copied',
        failTitle: isZh ? '复制 ID 失败' : 'Failed to copy ID',
      });
      break;
    }

    // 「查看历史 (N)」：与行内徽标同一入口（050 历史存档面板）
    case 'open-history': {
      closeCtxMenu();
      const threadForHistory = (sid && typeof window.getThreadForSession === 'function')
        ? window.getThreadForSession(ns, sid) : null;
      if (threadForHistory?.threadId) {
        openThreadHistory(ns, threadForHistory.threadId);
      }
      break;
    }

    // 主列表行「重命名」对话框（侧栏叶子保持内联编辑 'rename'）
    case 'rename-session':
      closeCtxMenu();
      if (ns && sid) {
        phOpenRenameDialog(ns, sid);
      }
      break;

    // ── 线程宿主叶子（coder 等）：线程语义动作 ──
    // PH 统一菜单的归档/停止/取消归档同样落到这组端点；threadId 优先取
    // target 携带值（coder 线程叶子），缺省经会话归属解析（PH 会话叶子/
    // 主列表行——target 不带 threadId）。
    case 'copy-thread-id': {
      closeCtxMenu();
      const tid = String(threadId || '').trim();
      if (!tid) break;
      const isZh = getCurrentLanguage() === 'zh';
      _copyTextWithToast(tid, {
        okTitle: isZh ? 'Thread ID 已复制' : 'Thread ID copied',
        failTitle: isZh ? '复制 Thread ID 失败' : 'Failed to copy Thread ID',
      });
      break;
    }

    // 「停止」（PH 统一菜单）/「中断线程」（coder 线程菜单）同一端点
    case 'thread-interrupt': {
      closeCtxMenu();
      const isZh = getCurrentLanguage() === 'zh';
      const threadToInterrupt = resolveCtxThread();
      (async () => {
        try {
          if (!threadToInterrupt?.headViewerAgentId) {
            throw new Error(isZh ? 'head 会话 runtime 未运行' : 'head runtime is not running');
          }
          await stopObservedTurn(threadToInterrupt.headViewerAgentId, threadToInterrupt.headStopTarget);
          await afterThreadMutation(ns);
        } catch (error) {
          ClawToast.error(error?.message || 'Thread interrupt failed');
        }
      })();
      break;
    }

    case 'thread-archive': {
      closeCtxMenu();
      const isZh = getCurrentLanguage() === 'zh';
      const threadToArchive = resolveCtxThread();
      if (!threadToArchive?.threadId) break;
      const archiveThreadId = threadToArchive.threadId;
      const agentId = threadToArchive.agentId || ns;
      const toastId = 'ctx-thread-archive-' + archiveThreadId;
      const operation = beginSidebarOperation({ type: 'thread-archive', kind: 'archive',
        phase: 'committing', agentId, threadId: archiveThreadId,
        sourceRuntimeId: target.role === 'runtime' ? id : '', sourceSessionId: sid });
      // 退场与左栏摘除同一点：正在查看该线程就立刻回工作空间首页，不等
      // 归档事务（含 runtime 优雅退役）回执；首页列表同样按在途操作隐藏行。
      const exitEpoch = exitDisplayedConversation({
        agentId,
        sessionId: sid,
        threadId: archiveThreadId,
        runtimeId: target.role === 'runtime' ? id : '',
      }, ns);
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
      return (async () => {
        let payload;
        try {
          payload = await ctxThreadRequest(archiveThreadId, '/protoclaw/threads/' + encodeURIComponent(archiveThreadId) + '/archive');
        } catch (error) {
          finishSidebarOperation(operation.operationId, 'failed', { errorCode: 'archive_failed' });
          setLastRenderedWorkspaceHtml('');
          window.renderCurrentMainView();
          ClawToast.show({ id: toastId, status: 'error', title: isZh ? '归档失败' : 'Archive failed', description: error?.message });
          return;
        }

        // Let the receipt take over before dropping the pending operation. A
        // connected snapshot started before the receipt must not undo this fact.
        const host = allAgents.find((agent) => agent.id === agentId);
        if (payload?.archivedAt && host?.sidebar_threads?.some((thread) => thread.threadId === archiveThreadId)) {
          updateAgentRecord(agentId, { sidebar_threads: host.sidebar_threads.map((thread) => (
            thread.threadId === archiveThreadId ? { ...thread, archivedAt: payload.archivedAt } : thread
          )) });
        }

        // 文案只报告服务端确认的收尾结果，不把摘除左栏条目当成归档成功。
        const cleanup = payload?.cleanup;
        const cancelled = Number(cleanup?.commandsCancelled) || 0;
        const partial = cleanup?.status === 'partial';
        ClawToast.show({
          id: toastId,
          status: partial ? 'warning' : 'success',
          title: isZh
            ? (partial ? '已归档（部分收尾未确认）' : '已归档')
            : (partial ? 'Archived (partial cleanup unconfirmed)' : 'Archived'),
          description: cancelled > 0
            ? (isZh
              ? `${cancelled} 条排队中的消息已取消，取消归档后不会自动重新发送。`
              : `${cancelled} queued message(s) cancelled; unarchiving won't resend them.`)
            : undefined,
        });
        if (exitEpoch === null && id && currentRuntimeAgentId === id) selectWorkspaceSurface(ns);
        await Promise.all([
          refreshSidebarRuntimeAfterMutation().catch(error => console.warn('Archived thread sidebar refresh failed:', error)),
          afterThreadMutation(ns).catch(error => console.warn('Archived thread list refresh failed:', error)),
        ]);
        // 线程事实刷新落定后再结束操作：否则「操作已结束、线程事实未刷新」
        // 的一帧里首页列表会把已归档的行放回「我的对话」。
        finishSidebarOperation(operation.operationId);
      })();
    }

    case 'thread-unarchive': {
      closeCtxMenu();
      const isZh = getCurrentLanguage() === 'zh';
      const threadToRestore = resolveCtxThread();
      if (!threadToRestore?.threadId) break;
      (async () => {
        try {
          await ctxThreadRequest(threadToRestore.threadId, '/protoclaw/threads/' + encodeURIComponent(threadToRestore.threadId) + '/unarchive');
          ClawToast.show({
            id: 'ctx-thread-unarchive-' + threadToRestore.threadId,
            status: 'success',
            title: isZh ? '已取消归档' : 'Unarchived',
          });
          await afterThreadMutation(ns);
        } catch (error) {
          ClawToast.error(error?.message || 'Thread unarchive failed');
        }
      })();
      break;
    }

    case 'thread-delete': {
      closeCtxMenu();
      const isZh = getCurrentLanguage() === 'zh';
      const confirmed = window.confirm(isZh
        ? '确定要删除该线程吗？其全部成员会话、交接记录与执行记录将一并删除，不可撤销。'
        : 'Delete this thread? All member sessions, handoff and execution records will be removed. This cannot be undone.');
      if (!confirmed) break;
      const threadToDelete = resolveCtxThread();
      const deleteAgentId = threadToDelete?.agentId || ns;
      const operation = beginSidebarOperation({ type: 'thread-delete', kind: 'delete',
        phase: 'committing', agentId: deleteAgentId, threadId,
        sourceRuntimeId: target.role === 'runtime' ? id : '', sourceSessionId: sid });
      // 删除与左栏摘除同一时点退场：正在查看该线程就立刻回工作空间首页，
      // 不等删除事务（停整链 runtime）回执。
      const exitEpoch = exitDisplayedConversation({
        agentId: deleteAgentId,
        sessionId: sid,
        threadId,
        runtimeId: target.role === 'runtime' ? id : '',
      }, ns);
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
      (async () => {
        try {
          await ctxThreadRequest(threadId, '/protoclaw/threads/' + encodeURIComponent(threadId) + '/delete');
          await afterThreadMutation(ns);
          // 与 thread-archive 同口径：删除事务停掉整链 runtime，若被删会话
          // 正停靠在前台，切回工作台面，避免停留在一个已无 runtime 的对话上。
          if (exitEpoch === null && id && currentRuntimeAgentId === id) {
            selectWorkspaceSurface(ns);
          }
          finishSidebarOperation(operation.operationId);
        } catch (error) {
          finishSidebarOperation(operation.operationId, 'failed', { errorCode: 'delete_failed' });
          setLastRenderedWorkspaceHtml('');
          window.renderCurrentMainView();
          ClawToast.error(error?.message || 'Thread delete failed');
        }
      })();
      break;
    }

    default:
      console.warn('Unknown ctx-menu action:', action, target);
  }
}

export {
  getCtxMenuItems,
  ctxRestartAgent,
  ctxStopAgent,
  ctxArchiveAndStopRuntime,
  ctxGenerateTitle,
  ctxRenameSession,
  ctxArchiveSession,
  ctxTodoSession,
  dispatchCtxAction,
};

// —— 桥接期兼容面（kernel-state 访问器桥）——
// 保留原因：classic 消费方在调用时点以裸标识符 / window.* 取用；逐键证据
// （相邻 ESM 消费方都已改直接 import，不再是保桥依据）：
//   getCtxMenuItems    ← classic sidebar-render.js:96/361/844（会话行卡片、
//     工作空间菜单、侧栏预构建条目）。ESM 侧的 ph-session-list.js:32 与
//     ctx-menu-handlers.js:58 都直接 import 本模块。
//   dispatchCtxAction  ← classic sidebar-render.js:137（pin 点击 todo 切换）。
//     ESM 侧的 ctx-menu-handlers.js:58 直接 import。
// 已注销（消费方改直引即触发，只保留命名导出）：
//   ctxTodoSession   ← sidebar-pin-color 直接 import（两侧互为静态依赖，顶层不读
//     对方绑定：本模块只在函数体内读它的色板 let）；
//   ctxArchiveSession ← workspace-actions.js:148 具名 import（工作空间管理菜单
//     归档），全树无 window 消费者。
// 零 production 消费面、只作命名导出（不上桥）：ctxRestartAgent / ctxStopAgent /
//   ctxRenameSession / ctxGenerateTitle / ctxArchiveAndStopRuntime（仅 dev .mjs
//   检查脚本与 test 助手引用，已列入本批移交清单）。
// 注销条件：上列消费方迁移后改 import，删除对应 defineKey 并下调桥债基线。
const bridgeApi = {
  getCtxMenuItems,
  dispatchCtxAction,
};
window.KernelState.defineKey('ctx-menu-items', 'getCtxMenuItems', getCtxMenuItems);
window.KernelState.defineKey('ctx-menu-items', 'dispatchCtxAction', dispatchCtxAction);
window.KernelState.claim('ctx-menu-items', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
