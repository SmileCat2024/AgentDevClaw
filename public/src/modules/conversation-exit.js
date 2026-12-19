/**
 * conversation-exit.js — 对话退场时主视图即时离开
 *
 * 归档、删除对话的提交瞬间，左栏与首页列表已经以在途操作隐藏了条目
 * （sidebar-operations.isConversationExitPending），而主视图过去仍等整笔服务端
 * 事务回执（runtime 优雅退役的 session-exited 回执，秒级）才
 * selectWorkspaceSurface，同一操作出现两套时点；关闭 Agent 同样等 stop_agent
 * 回执才退出。本模块把「目标正是当前展示的对话」的判定与退场收敛到一处：
 * 命中即立刻切回工作空间首页，并返回退出时的导航代次，供后续异步导航判断
 * 用户是否仍停在首页（未被其它导航接管）。
 *
 * 语义边界：退场只改变视图落点，不确认归档 / 删除已成功；失败时由操作状态
 * 撤销（左栏与首页行恢复），用户留在工作空间首页，不自动重新打开该对话。
 */
import { readConversationVisit } from './conversation-visit.js';
import { currentRuntimeAgentId, _navigationGuardEpoch } from './orchestration-state.js';
import { normalizeAgentIdentity } from './identity.js';
import { selectWorkspaceSurface } from './workspace-surface-host.js';

/**
 * 当前主视图是否正展示给定对话。三种展示形态：
 *   - 存活 runtime（侧栏 runtime 叶子寻址）；
 *   - 可编辑对话 visit（导航打开的会话 / 线程）；
 *   - 只读冻结视图（归档对话 / 线程历史存档）。
 */
export function isDisplayedConversation(target = {}) {
  const runtimeId = normalizeAgentIdentity(target?.runtimeId);
  if (runtimeId && normalizeAgentIdentity(currentRuntimeAgentId) === runtimeId) return true;
  const visit = readConversationVisit();
  if (visit) {
    if (target?.agentId && visit.agentId !== target.agentId) return false;
    if (visit.kind === 'thread') return Boolean(target?.threadId) && visit.threadId === target.threadId;
    return Boolean(target?.sessionId) && visit.sessionId === target.sessionId;
  }
  const readonlyTarget = typeof window.getReadOnlySessionTarget === 'function'
    ? window.getReadOnlySessionTarget() : null;
  if (readonlyTarget?.agentId && readonlyTarget.sessionId) {
    if (target?.agentId && readonlyTarget.agentId !== target.agentId) return false;
    return Boolean(target?.sessionId) && readonlyTarget.sessionId === target.sessionId;
  }
  return false;
}

/**
 * 目标正是当前展示的对话时立刻切回工作空间首页（surfaceAgentId）。
 * 返回退出时的导航代次；当前未展示目标或没有落点时返回 null。
 */
export function exitDisplayedConversation(target, surfaceAgentId) {
  if (!surfaceAgentId || !isDisplayedConversation(target)) return null;
  selectWorkspaceSurface(surfaceAgentId);
  return _navigationGuardEpoch;
}

function sessionListArchived(session) {
  return session?.archived === true || session?.listBucket === 'archived';
}

/**
 * 权威会话列表落地后的独立会话对账：可编辑 visit 的会话在服务端已归档，或
 * 只读归档视图的来源已取消归档时，与左栏、首页列表同一事实点离开对话回到
 * 工作空间首页。线程成员由线程事实对账（thread-store）负责，本入口只处理
 * 不属于线程的独立会话；会话缺失不当作删除（列表是归属切片，可能只是换了
 * 浏览范围）。
 *
 * 返回退场原因（'archived' / 'unarchived'）；无退场返回 null。
 */
export function reconcileDisplayedSessionFacts(agentId, workspaceSessions) {
  const owner = String(agentId || '').trim();
  if (!owner) return null;
  const sessions = Array.isArray(workspaceSessions?.sessions) ? workspaceSessions.sessions : [];
  const findSession = (sessionId) => sessions.find(
    (session) => String(session?.id || '') === String(sessionId || '')) || null;
  const visit = readConversationVisit();
  if (visit?.kind === 'session' && visit.agentId === owner && visit.sessionId) {
    const session = findSession(visit.sessionId);
    if (!session || !sessionListArchived(session)) return null;
    selectWorkspaceSurface(owner);
    return 'archived';
  }
  const readonlyTarget = typeof window.getReadOnlySessionTarget === 'function'
    ? window.getReadOnlySessionTarget() : null;
  if (readonlyTarget?.archived === true && readonlyTarget.agentId === owner
    && !readonlyTarget.threadId && readonlyTarget.sessionId) {
    const session = findSession(readonlyTarget.sessionId);
    if (!session || sessionListArchived(session)) return null;
    selectWorkspaceSurface(owner);
    return 'unarchived';
  }
  return null;
}
