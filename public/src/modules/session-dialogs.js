/**
 * Session Dialogs 模块 (Branch)
 * 从 app-main.js 拆出 (域 R: trim/branch dialog)
 *
 * Trim 对话框已由统一精简页面（trim-page.js）替代并删除；
 * 本模块只保留分支对话框。
 *
 * ESM 化（P2 W1-4 会话弹窗与精简浏览批次）：语言、转义、toast、状态 owner、
 * 侧栏 operation 与会话变更（sidebar-operations / session-mutation）及已迁宿主
 * 能力（agent-snapshot-loader / runtime-switch / chat-loading）显式 import；
 * 仍为 classic 的渲染与身份查询函数经 window 晚绑定（行内标注定义域）。两个入口函数仍有 classic
 * 消费方（右键菜单 / 会话上下文菜单），经 kernel-state 兼容桥暴露。
 *
 * 依赖全局函数（classic，经 window）:
 *   renderCurrentMainView, fmtPct, renderAgentList,
 *   getCurrentAgentRecord, setPreferredUnitMode, markSessionLoading,
 *   clearSessionLoading, upsertConnectedAgent, getRuntimeId,
 *   isRemoteNamespaceAgentId, bumpNavigationGuard, window.alert,
 *   window.RemoteConnections
 * ESM import（已迁域）: sidebar-operations（operation 生命周期 / 会话 delta /
 *   waitForSidebarTargetRuntime）、session-mutation（归档乐观回滚与源 runtime
 *   回收）、session-ui（getWorkspaceSessionById）、project-data（getPathLeaf）、
 *   context-menu（closeCompactMenu）、toast-notify（ClawToast）
 * 分发器动作 (ClawFW.actions):
 *   sessionDialogs.closeBranch / submitBranch（index.html 分支弹窗按钮）
 *   sessionDialogs.closeRename（重命名对话框取消/关闭）
 */

import { allAgents } from './agent-store-state.js';
import { currentRuntimeAgentId, _navigationGuardEpoch } from './orchestration-state.js';
import { setLastRenderedWorkspaceHtml } from './render-entry-state.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { escapeHtml } from './markdown-utils.js';
import { ClawToast } from './toast-notify.js';
import {
  beginSidebarOperation,
  getSidebarOperation,
  finishSidebarOperation,
  applySessionMutationDelta,
} from './sidebar-operations.js';
import { beginConversationCreation, postBranch } from './conversation-creation.js';
import { markSessionArchivedForMutation, reconcileArchivedSourceRuntime } from './session-mutation.js';
import { getWorkspaceSessionById } from './session-ui.js';
import { getPathLeaf } from './project-data.js';
import { closeCompactMenu } from './context-menu.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { requestSwitch } from './runtime-switch-host.js';
import { beginChatLoadingSession, clearChatLoadingSession } from './chat-loading-host.js';
import { fmtPct } from './format-utils.js';

/* ── Branch dialog state ── */
let branchDialogState = { agentId: '', sessionId: '', rounds: [], preamblePercent: 0, selectedIdx: -1, archiveAfter: false };
const branchDialog = document.getElementById('branch-dialog');
const branchRoundList = document.getElementById('branch-round-list');
const branchFooterInfo = document.getElementById('branch-footer-info');

function renderPreambleItem(preamblePercent) {
  if (preamblePercent <= 0) return '';
  const pct = fmtPct(preamblePercent);
  return `<div class="trim-preamble-item"><span class="trim-preamble-label">系统上下文</span><span class="trim-preamble-pct">${pct}</span></div>`;
}

// ── 幂等键（ADR-0011）：写类提交统一携带（本地忽略、远程强制）───────────
function newIdempotencyKey() {
  const cryptoObj = (typeof crypto !== 'undefined') ? crypto : null;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function openBranchDialog(agentId, sessionId, archiveAfter = false) {
  // 线程宿主（ADR-0032）：分支即新线程，源会话留在原线程链内——「归档原
  // 会话」只对链中旧快照打不可见标志，与用户「归档这条对话」的预期错位，
  // 钳制关闭。远程会话不在本地线程索引（保守 false），归档透传契约不变。
  if (archiveAfter && typeof window.isThreadHostAgentId === 'function'
    && window.isThreadHostAgentId(agentId, sessionId)) {
    archiveAfter = false;
  }
  branchDialogState = { agentId, sessionId, rounds: [], preamblePercent: 0, selectedIdx: -1, archiveAfter };
  closeCompactMenu();
  // Update title and submit button to reflect archive behavior
  const branchTitleEl = branchDialog.querySelector('.trim-title');
  const branchSubmitEl = document.getElementById('branch-submit');
  if (archiveAfter) {
    if (branchTitleEl) branchTitleEl.textContent = getCurrentLanguage() === 'zh' ? '创建分支并归档原会话' : 'Branch & Archive Original';
    if (branchSubmitEl) branchSubmitEl.textContent = getCurrentLanguage() === 'zh' ? '分支并归档' : 'Branch & Archive';
  } else {
    if (branchTitleEl) branchTitleEl.textContent = getCurrentLanguage() === 'zh' ? '分支' : 'Branch';
    if (branchSubmitEl) branchSubmitEl.textContent = getCurrentLanguage() === 'zh' ? '创建分支' : 'Create Branch';
  }
  branchDialog.style.display = '';
  document.getElementById('branch-submit').disabled = true;
  branchRoundList.innerHTML = '<div class="trim-loading">加载中...</div>';
  branchFooterInfo.textContent = '';

  try {
    const res = await fetch('/protoclaw/session_trim_preview?agentId=' + encodeURIComponent(agentId) + '&sessionId=' + encodeURIComponent(sessionId));
    if (!res.ok) throw new Error(await res.text().catch(() => 'failed'));
    const data = await res.json();
    if (branchDialogState.agentId !== agentId || branchDialogState.sessionId !== sessionId) return;
    if (data.openDirectory || data.projectId) branchDialogState.owner = { openDirectory: data.openDirectory, projectId: data.projectId };
    branchDialogState.snapshotRevision = data.snapshotRevision;
    branchDialogState.rounds = data.rounds || [];
    branchDialogState.preamblePercent = typeof data.preamblePercent === 'number' ? data.preamblePercent : 0;
    if (branchDialogState.rounds.length === 0) {
      branchRoundList.innerHTML = '<div class="trim-loading">无可用轮次</div>';
      branchFooterInfo.textContent = '';
      return;
    }
    renderBranchRoundList();
  } catch (err) {
    branchRoundList.innerHTML = '<div class="trim-loading">加载失败：' + escapeHtml(err.message || err) + '</div>';
    branchFooterInfo.textContent = '';
  }
}

function closeBranchDialog() {
  branchDialog.style.display = 'none';
  branchDialogState = { agentId: '', sessionId: '', rounds: [], preamblePercent: 0, selectedIdx: -1, archiveAfter: false };
}

function renderBranchRoundList() {
  const rounds = branchDialogState.rounds;
  if (!rounds.length) {
    branchRoundList.innerHTML = '<div class="trim-loading">无可用轮次</div>';
    return;
  }

  const preambleHtml = renderPreambleItem(branchDialogState.preamblePercent);

  const roundsHtml = rounds.map((r, idx) => {
    const pctText = fmtPct(r.charPercent || 0);
    const cumText = fmtPct(r.cumulativePercent || 0);

    return [
      `<div class="trim-round-item branch-selectable" data-branch-index="${idx}">`,
      `<div class="trim-round-content">`,
      `<div class="trim-round-meta">`,
      `<span class="trim-round-index">第 ${idx + 1} 轮${r.messageCount ? ' · ' + r.messageCount + ' 条消息' : ''}${r.toolCalls && r.toolCalls.length ? ' · ' + r.toolCalls.length + ' 次调用' : ''}</span>`,
      `<span class="trim-round-ctx">${pctText}<span class="trim-round-ctx-cum"> · 累计 ${cumText}</span></span>`,
      `</div>`,
      r.userPreview ? `<div class="trim-round-preview">${escapeHtml(r.userPreview)}</div>` : '',
      r.assistantPreview ? `<div class="trim-round-preview-sub">${escapeHtml(r.assistantPreview)}</div>` : '',
      `</div>`,
      `</div>`,
    ].join('');
  }).join('');

  branchRoundList.innerHTML = preambleHtml + roundsHtml;

  updateBranchFooterInfo();
}

function handleBranchRoundClick(event) {
  const item = event.target.closest('.trim-round-item[data-branch-index]');
  if (!item) return;
  const idx = parseInt(item.dataset.branchIndex, 10);
  if (isNaN(idx)) return;
  branchDialogState.selectedIdx = idx;
  document.getElementById('branch-submit').disabled = false;

  const items = branchRoundList.querySelectorAll('.trim-round-item[data-branch-index]');
  items.forEach((el, i) => {
    el.classList.remove('branch-kept', 'branch-cut', 'branch-dimmed');
    if (i <= idx) {
      el.classList.add('branch-kept');
    } else {
      el.classList.add('branch-dimmed');
    }
    if (i === idx) {
      el.classList.add('branch-cut');
    }
  });
  updateBranchFooterInfo();
}

function updateBranchFooterInfo() {
  const rounds = branchDialogState.rounds;
  const idx = branchDialogState.selectedIdx;
  if (idx < 0 || !rounds.length) {
    branchFooterInfo.textContent = getCurrentLanguage() === 'zh'
      ? `共 ${rounds.length} 轮，点击选择分支点`
      : `${rounds.length} rounds, click to select branch point`;
    return;
  }
  const kept = idx + 1;
  const cut = rounds.length - kept;
  const cumPct = fmtPct(rounds[idx].cumulativePercent || 0);
  branchFooterInfo.innerHTML = getCurrentLanguage() === 'zh'
    ? `保留 ${kept} 轮 · 截断 ${cut} 轮 · 占用约 <span class="trim-footer-pct">${cumPct}</span> 上下文`
    : `Keep ${kept} · cut ${cut} · ~<span class="trim-footer-pct">${cumPct}</span> context`;
}

branchRoundList.addEventListener('click', handleBranchRoundClick);

async function submitBranch() {
  const { agentId, sessionId, rounds, selectedIdx, archiveAfter, snapshotRevision, owner } = branchDialogState;
  if (!agentId || !sessionId || selectedIdx < 0 || !rounds.length) return;
  window.bumpNavigationGuard();
  const _navGuard = _navigationGuardEpoch;

  const cutMsgIndexEnd = rounds[selectedIdx].msgIndexEnd;

  closeBranchDialog();
  window.markSessionLoading(agentId, sessionId);
  try {
    await createBranch({ agentId, sessionId, cutMsgIndexEnd, snapshotRevision, archiveAfter, epoch: _navGuard, owner });
  } catch (error) {
    window.alert((getCurrentLanguage() === 'zh' ? '分支失败：' : 'Branch failed: ') + (error?.message || error));
    if (_navGuard === _navigationGuardEpoch) {
      window.clearSessionLoading(agentId);
      clearChatLoadingSession();
    }
  }
}

async function createBranch({ agentId, sessionId, cutMsgIndexEnd, snapshotRevision, archiveAfter = false, epoch, owner }) {
  const oldRuntimeId = currentRuntimeAgentId;
  const remote = window.isRemoteNamespaceAgentId?.(sessionId);
  const source = owner || getWorkspaceSessionById(allAgents.find(item => item.id === agentId), sessionId);
  const rollback = archiveAfter ? markSessionArchivedForMutation(agentId, sessionId, 'branch') : null;
  const operation = rollback?.operationId ? getSidebarOperation(rollback.operationId) : null;
  const options = { kind: 'branch', agentId, sourceSessionId: sessionId, projectId: source?.projectId || '',
    workshopProjectId: source?.workshopProjectId || '', openDirectory: source?.openDirectory || '',
    title: source?.title || '', operation, epoch };
  const creation = remote ? null : beginConversationCreation(options);
  const { operationId } = creation || operation || beginSidebarOperation({ ...options, type: 'create', phase: 'generating',
    sourceRuntimeId: oldRuntimeId, projectDir: options.openDirectory, projectName: getPathLeaf(options.openDirectory) });
  let result;
  try {
    result = await postBranch({ agentId: remote ? window.RemoteConnections?.getHostNamespaceIdForSession?.(sessionId, agentId) || agentId : agentId,
      sourceSessionId: sessionId, cutMsgIndexEnd, snapshotRevision, archiveOriginal: archiveAfter, operationId });
    if (!result?.newSessionId) throw new Error('Missing branch session id');
  } catch (error) {
    if (rollback) rollback();
    else finishSidebarOperation(operationId, 'failed', { errorCode: 'branch_failed' });
    throw error;
  }
  if (archiveAfter && result.archive?.succeeded !== true) {
    rollback?.({ keepTarget: !remote });
    window.alert((getCurrentLanguage() === 'zh' ? '新分支已创建，但原会话归档失败：' : 'The branch was created, but the original could not be archived: ') + (result.archive?.error || 'unknown error'));
  } else if (archiveAfter && !remote) {
    reconcileArchivedSourceRuntime(agentId, sessionId, oldRuntimeId);
  }
  if (creation) {
    void creation.commit(result);
    return result;
  }
  // Remote targets are catalog references; never upsert a bare remote id.
  try {
    result = window.RemoteConnections?.namespaceMutationResult?.(sessionId, result) || result;
    applySessionMutationDelta(agentId, result);
    if (epoch !== _navigationGuardEpoch) return;
    const ref = await window.RemoteConnections?.waitForRuntimeForSession?.(result.newSessionId, 50);
    if (epoch !== _navigationGuardEpoch) return;
    if (ref) {
      window.setPreferredUnitMode('chat', allAgents.find(agent => agent.id === agentId) || window.getCurrentAgentRecord());
      beginChatLoadingSession();
      await requestSwitch(ref, 'branch');
    } else {
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
    }
  } finally {
    finishSidebarOperation(operationId, 'settled');
    void loadAgents().catch(error => console.warn(error));
  }
}

/* ════════════════════════════════════════════════════════════
   Rename dialog（统一对话菜单的主列表「重命名」入口）
   动态 overlay 配方复用 feature-detail-overlay/window（ph-thread-history
   同款），不自造同类控件。保存链路与侧栏内联重命名（ctxRenameSession）
   同一端点与刷新路径。
   ════════════════════════════════════════════════════════════ */
let _renameOverlay = null;

function _closeRenameDialog() {
  if (_renameOverlay && _renameOverlay.parentNode) {
    _renameOverlay.parentNode.removeChild(_renameOverlay);
  }
  _renameOverlay = null;
}

export async function phOpenRenameDialog(agentId, sessionId) {
  _closeRenameDialog();
  if (!agentId || !sessionId) return;
  const isZh = getCurrentLanguage() === 'zh';
  // 当前标题：本地缓存优先，取不到时由列表行数据兜底
  const agent = allAgents.find((item) => item.id === agentId) || null;
  const session = (agent?.workspace_sessions?.sessions || []).find((s) => s.id === sessionId) || null;
  const currentTitle = session?.title || sessionId;

  const overlay = document.createElement('div');
  overlay.className = 'feature-detail-overlay';
  overlay.innerHTML = [
    '<form class="feature-detail-window" role="dialog" aria-modal="true" style="max-width:420px">',
    '<div class="feature-detail-header">',
    '<div class="feature-detail-title">' + (isZh ? '重命名对话' : 'Rename Conversation') + '</div>',
    '<button type="button" class="feature-detail-close" data-action="sessionDialogs.closeRename" aria-label="' + (isZh ? '关闭' : 'Close') + '">&times;</button>',
    '</div>',
    '<div style="display:flex;flex-direction:column;gap:12px;padding:16px">',
    '<input type="text" class="agent-name-edit-input" data-rename-input value="' + escapeHtml(currentTitle) + '"',
    ' maxlength="120" placeholder="' + (isZh ? '输入标题' : 'Enter title') + '"',
    ' style="width:100%;box-sizing:border-box;padding:8px 10px"> ',
    '<div style="display:flex;justify-content:flex-end;gap:8px">',
    '<button type="button" class="workspace-action secondary" data-action="sessionDialogs.closeRename">' + (isZh ? '取消' : 'Cancel') + '</button>',
    '<button type="button" class="workspace-action" data-rename-save>' + (isZh ? '保存' : 'Save') + '</button>',
    '</div>',
    '</div>',
    '</form>',
  ].join('');
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) _closeRenameDialog();
  });
  // Enter 触发隐式提交时只阻止默认行为（原表单 onsubmit 阻断的局部等价）。
  overlay.addEventListener('submit', (event) => event.preventDefault());

  const input = overlay.querySelector('[data-rename-input]');
  const saveBtn = overlay.querySelector('[data-rename-save]');
  let saved = false;

  const save = async () => {
    if (saved) return;
    const newTitle = String(input.value || '').trim();
    if (!newTitle || newTitle === currentTitle) {
      _closeRenameDialog();
      return;
    }
    saved = true;
    saveBtn.disabled = true;
    try {
      const resp = await fetch('/protoclaw/prebuilt_sessions/' + encodeURIComponent(sessionId) + '/title', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
        body: JSON.stringify({ agentId, title: newTitle }),
      });
      const result = await resp.json();
      if (resp.ok && result.ok) {
        _closeRenameDialog();
        applySessionMutationDelta(agentId, result);
        setLastRenderedWorkspaceHtml('');
        window.renderCurrentMainView();
        window.renderAgentList();
      } else {
        saved = false;
        saveBtn.disabled = false;
        ClawToast.show({ title: (isZh ? '重命名失败：' : 'Rename failed: ') + (result?.error || 'unknown'), status: 'error' });
      }
    } catch (error) {
      saved = false;
      saveBtn.disabled = false;
      ClawToast.show({ title: (isZh ? '重命名失败：' : 'Rename failed: ') + (error?.message || error), status: 'error' });
    }
  };

  saveBtn.addEventListener('click', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    else if (e.key === 'Escape') { e.preventDefault(); _closeRenameDialog(); }
  });

  document.body.appendChild(overlay);
  _renameOverlay = overlay;
  input.focus();
  input.select();
}

window.ClawFW.actions.registerMany({
  'sessionDialogs.closeBranch': () => closeBranchDialog(),
  'sessionDialogs.submitBranch': () => submitBranch(),
  'sessionDialogs.branchFromArchive': options => createBranch(options),
  'sessionDialogs.closeRename': () => _closeRenameDialog(),
});

// 桥已注销：会话上下文菜单的两处入口（ctx-menu-handlers / ctx-menu-items）
// 已直接 import openBranchDialog / phOpenRenameDialog。

// ── End Session Dialogs ────────────────────────────────────────────
