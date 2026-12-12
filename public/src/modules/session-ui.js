/**
 * Session UI 模块
 * 从 app-ui.js 拆出 (workspace session 列表、标题与 token 小工具)
 * ESM 化：P2 W2-6（2026-11-17）
 *
 * 依赖（ESM，装载顺序由 import 图确定）：
 *   - allAgents（agent-store-state.js，live binding 引用）
 *   - 实时语言（i18n-environment-state.js 的 getCurrentLanguage；原 currentLanguage 词法）
 *   - escapeHtml（markdown-utils.js）、ClawToast（toast-notify.js）
 *   - formatWorkspaceDate（time-format-host.js）
 *   - loadAgents（agent-snapshot-loader-host.js）
 *   - applySessionMutationDelta（sidebar-operations.js）
 *   - phSessionUi（p2-bootstrap-ph-session.js 的排序偏好适配面；owner 仍是 app-core）
 *
 * 仍 classic（调用时点显式 window 晚绑定）：getCurrentAgentRecord (app-main.js)、
 * updateChatContextBar (chat-context-bar.js)、runWorkspaceAction (workspace-actions.js)
 *
 * 桥接期兼容面（KernelState defineKey/claim，domain: session-ui）：
 * 会话列表渲染（classic session-list-render.js）、上下文菜单（ctx-menu-items /
 * ctx-menu-handlers）、项目数据（project-data / workspace-actions / ph-session-move）、
 * 装配面板（fw-config-panel / workspace-blocks）与本批之外的 ESM 模块
 * （trim-page / session-dialogs / assembly-actions）仍以裸标识符取用下列键；
 * 逐键消费面与注销条件见文件末尾清单。
 *
 * 跨模块 UI 状态：_phOpenSessionsCache 以 live binding 导出（下一批直接 import
 * 读写同一对象），classic 消费者经兼容桥读同一引用。
 *
 * 控件动作: 模板声明 data-action="sessionUi.*"，处理器在文件尾部集中注册
 * （action-dispatcher.js）；generateSessionTitle / phRestore* / phDismiss*
 * 已收敛为模块级函数
 * 注意: renderWorkspaceSessionList 已迁移到 session-list-render.js
 */

import { allAgents } from './agent-store-state.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { getHostSelectedSessionId } from './identity.js';
import { escapeHtml } from './markdown-utils.js';
import { DEFAULT_COMPRESS_RATIO, DEFAULT_CONTEXT_LENGTH } from './model-defaults.js';
import { ClawToast } from './toast-notify.js';
import { formatWorkspaceDate } from './time-format-host.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { applySessionMutationDelta } from './sidebar-operations.js';
import { phSessionUi } from './p2-bootstrap-ph-session.js';

// ── 幂等键（ADR-0011）：写类提交统一携带（本地忽略、远程强制）───────────
function newIdempotencyKey() {
  const cryptoObj = (typeof crypto !== 'undefined') ? crypto : null;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// ── Session Helpers ──────────────────────────────────────────────
function getWorkspaceSessions(agent = window.getCurrentAgentRecord()) {
  return Array.isArray(agent?.workspace_sessions?.sessions) ? agent.workspace_sessions.sessions : [];
}

function getWorkspaceSessionById(agent = window.getCurrentAgentRecord(), sessionId = '') {
  return getWorkspaceSessions(agent).find((session) => session.id === String(sessionId || '').trim()) || null;
}

function sortPhSessionsByMode(sessions) {
  let mode = phSessionUi.phSessionSortMode === 'createdAt' ? 'createdAt' : 'updatedAt';
  let sorted = sessions.slice();
  sorted.sort(function (a, b) {
    // TODO sessions always sort above non-TODO sessions
    let aTodo = a?.todo === true ? 1 : 0;
    let bTodo = b?.todo === true ? 1 : 0;
    if (aTodo !== bTodo) return bTodo - aTodo;
    // Within the same TODO group, sort by the selected mode
    let primary = String(a?.[mode] || '');
    let secondaryKey = mode === 'createdAt' ? 'updatedAt' : 'createdAt';
    if (primary !== String(b?.[mode] || '')) {
      return String(b?.[mode] || '').localeCompare(primary);
    }
    let aSec = String(a?.[secondaryKey] || '');
    let bSec = String(b?.[secondaryKey] || '');
    if (aSec !== bSec) return bSec.localeCompare(aSec);
    return String(b?.id || '').localeCompare(String(a?.id || ''));
  });
  return sorted;
}

function isCompactedResumeSession(session) {
  return String(session?.metadata?.resumeMode || '').trim() === 'compacted';
}

function renderSessionResumeBadge(session) {
  return '';
}

function renderSessionArchivedBadge(session) {
  if (!session || session.archived !== true) return '';
  let isZh = getCurrentLanguage() === 'zh';
  return '<span class="workspace-history-archived">' + escapeHtml(isZh ? '已归档' : 'Archived') + '</span>';
}

function renderSessionTodoBadge(session) {
  if (!session || session.todo !== true) return '';
  let isZh = getCurrentLanguage() === 'zh';
  return '<span class="workspace-history-todo">' + escapeHtml(isZh ? '待办' : 'TODO') + '</span>';
}

function renderSessionTitleAiButton(session) {
  let isZh = getCurrentLanguage() === 'zh';
  // onmousedown 保留内联（mousedown 不在 action-dispatcher 默认绑定，bindEventType
  // 新类型属禁区）：按下即置 generating 标志，必须先于 input blur 触发，否则
  // saveTitle 抢先保存替换 DOM、click 落在脱离文档的按钮上。click 走委托。
  return '<button class="session-title-ai-btn session-title-ai-btn-hidden" type="button" title="' + escapeHtml(isZh ? 'AI 生成标题' : 'AI generate title') + '" onmousedown="if(this._setGenerating)this._setGenerating(true);" data-action="sessionUi.titleAiGenerate" data-session-id="' + escapeHtml(session.id) + '" aria-label="' + escapeHtml(isZh ? 'AI 生成标题' : 'AI generate title') + '"><span class="session-title-ai-btn-icon">✦</span><span class="session-title-ai-btn-text">' + escapeHtml(isZh ? 'AI生成' : 'AI Generate') + '</span></button>';
}

// ── Historical session token-bar cache ──────────────────────────────
// 历史会话列表在轻量目录刷新期间保留窗口/阈值；当前对话模型状态只读
// SessionView.overview，切换器和顶栏不使用此缓存。
let _modelInfoCache = {};

function _resolveAgentKey(agent) {
  if (!agent) return null;
  return agent.id || agent.runtime_session_id || agent.runtimeSessionId || null;
}

function getSessionContextLength(session, agent) {
  const cl = session?.contextLength;
  if (Number.isFinite(cl) && cl > 0) {
    _cacheModelInfo(agent, cl, null);
    return cl;
  }
  const fallback = agent?.workspace_sessions?.contextLength;
  if (Number.isFinite(fallback) && fallback > 0) {
    _cacheModelInfo(agent, fallback, null);
    return fallback;
  }
  // Last resort: check the persistent cache before hardcoded default
  let key = _resolveAgentKey(agent);
  if (key && _modelInfoCache[key] && Number.isFinite(_modelInfoCache[key].contextLength) && _modelInfoCache[key].contextLength > 0) {
    return _modelInfoCache[key].contextLength;
  }
  return DEFAULT_CONTEXT_LENGTH;
}

function getSessionCompressRatio(session, agent) {
  const cr = session?.compressRatio;
  if (Number.isFinite(cr) && cr > 0 && cr <= 100) {
    _cacheModelInfo(agent, null, cr);
    return cr;
  }
  const fallback = agent?.workspace_sessions?.compressRatio;
  if (Number.isFinite(fallback) && fallback > 0 && fallback <= 100) {
    _cacheModelInfo(agent, null, fallback);
    return fallback;
  }
  let key = _resolveAgentKey(agent);
  if (key && _modelInfoCache[key] && Number.isFinite(_modelInfoCache[key].compressRatio) && _modelInfoCache[key].compressRatio > 0) {
    return _modelInfoCache[key].compressRatio;
  }
  return DEFAULT_COMPRESS_RATIO;
}

function _cacheModelInfo(agent, contextLength, compressRatio) {
  let key = _resolveAgentKey(agent);
  if (!key) return;
  if (!_modelInfoCache[key]) _modelInfoCache[key] = {};
  if (Number.isFinite(contextLength) && contextLength > 0) {
    _modelInfoCache[key].contextLength = contextLength;
  }
  if (Number.isFinite(compressRatio) && compressRatio > 0 && compressRatio <= 100) {
    _modelInfoCache[key].compressRatio = compressRatio;
  }
}

function renderSessionTokenBar(session, agent) {
  // 优先使用最后一次请求的用量，如果不存在则回退到累积值
  const lastRequest = session?.tokenUsage?.lastRequestUsage;
  const used = (lastRequest?.inputTokens || session?.tokenUsage?.totalTokens || 0);
  if (!used) return '';
  const hasExplicitCL = Number.isFinite(session?.contextLength) && session.contextLength > 0
    || Number.isFinite(agent?.workspace_sessions?.contextLength) && agent.workspace_sessions.contextLength > 0;
  if (!hasExplicitCL && !used) return '';
  const max = getSessionContextLength(session, agent);
  const pct = Math.min(100, Math.round((used / max) * 100));
  const compressRatio = getSessionCompressRatio(session, agent);
  const isCompressed = pct >= compressRatio;
  const tone = isCompressed ? 'compress' : pct < 50 ? 'low' : pct < compressRatio ? 'mid' : 'high';
  const modelLabel = session?.modelName ? ' · ' + session.modelName : '';
  // 如果使用的是累积值（没有lastRequestUsage），添加标注
  const dataSource = lastRequest ? '' : ' (累积)';
  // 刷新按钮已移除：用量信息现在在运行过程中实时更新，不再依赖手动刷新
  return '<span class="session-token-inline tone-' + tone + '">'
    + '<span class="session-token-bar"><span class="session-token-compress-zone" style="left:' + compressRatio + '%"></span><span class="session-token-bar-fill" style="width:' + pct + '%"></span></span>'
    + '<span class="session-token-pct">' + pct + '%' + modelLabel + dataSource + '</span>'
    + '</span>';
}

// ── Session Token / Title Actions ─────────────────────────────────

/**
 * Token bar 输出的易变输入签名（工单 002 会话就地更新）：与
 * renderSessionTokenBar 同源同序读取同样的输入（含 _modelInfoCache 解析
 * 结果），供会话列表投影记录比较「该卡易变字段是否变化」。改动
 * renderSessionTokenBar 的读取面时必须同步这里。
 */
function sessionTokenBarSig(session, agent) {
  const lastRequest = session?.tokenUsage?.lastRequestUsage;
  const used = (lastRequest?.inputTokens || session?.tokenUsage?.totalTokens || 0);
  if (!used) return '0';
  const max = getSessionContextLength(session, agent);
  const pct = Math.min(100, Math.round((used / max) * 100));
  const compressRatio = getSessionCompressRatio(session, agent);
  return [pct, max, compressRatio, session?.modelName || '', lastRequest ? 1 : 0].join('|');
}

async function refreshSessionTokenCount(sessionId, agentId, btnElement) {
  if (!btnElement) return;
  const originalContent = btnElement.innerHTML;
  btnElement.innerHTML = '⟳';
  btnElement.classList.add('loading');
  btnElement.disabled = true;

  try {
    const response = await fetch('/protoclaw/refresh_session_token_count', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, agentId }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(errorText || 'Failed to refresh token count');
    }

    const result = await response.json();

    if (result.success) {
      // 局部更新：只刷新 token 用量显示，不触发全量渲染（避免滚动位置丢失）
      let agent = typeof window.getCurrentAgentRecord === 'function' ? window.getCurrentAgentRecord() : null;
      if (agent) {
        let sessions = agent.workspace_sessions && agent.workspace_sessions.sessions || [];
        let target = sessions.find(function(s) { return s.id === sessionId; });
        if (target) {
          if (!target.tokenUsage) target.tokenUsage = {};
          target.tokenUsage.lastRequestUsage = {
            inputTokens: result.tokenCount,
            totalTokens: result.tokenCount,
          };
        }
      }
      // 更新顶部 context bar
      if (typeof window.updateChatContextBar === 'function') {
        window.updateChatContextBar();
      }
      // 更新 workspace surface 中的 session token bar（局部替换）
      let tokenBarEl = btnElement && btnElement.closest('.session-token-inline');
      if (agent && tokenBarEl) {
        let sessions2 = agent.workspace_sessions && agent.workspace_sessions.sessions || [];
        let activeId = getHostSelectedSessionId(agent);
        let sess = sessionId ? sessions2.find(function(s) { return s.id === sessionId; }) : null;
        if (sess) {
          let newBar = renderSessionTokenBar(sess, agent);
          if (newBar) {
            let temp = document.createElement('span');
            temp.innerHTML = newBar;
            let replacement = temp.firstElementChild;
            if (replacement) tokenBarEl.replaceWith(replacement);
          }
        }
      }
    } else {
      // 显示错误信息
      window.alert(result.error || (getCurrentLanguage() === 'zh' ? '刷新失败' : 'Refresh failed'));
    }
  } catch (error) {
    console.error('Failed to refresh token count:', error);
    window.alert((getCurrentLanguage() === 'zh' ? '刷新 Token 计数失败: ' : 'Failed to refresh token count: ') + error.message);
  } finally {
    // 恢复按钮状态
    btnElement.innerHTML = originalContent;
    btnElement.classList.remove('loading');
    btnElement.disabled = false;
  }
}

async function generateSessionTitle(sessionId, btnElement) {
  if (!btnElement) return;

  let isZh = getCurrentLanguage() === 'zh';
  let generated = false;
  let originalContent = btnElement.innerHTML;
  let toastId = 'title-gen-' + sessionId;
  btnElement.innerHTML = '<span class="session-title-ai-btn-icon">✦</span><span class="session-title-ai-btn-text">' + (isZh ? '生成中...' : 'Generating...') + '</span>';
  btnElement.classList.add('loading');
  btnElement.disabled = true;
  ClawToast.show({
    id: toastId,
    title: isZh ? '正在生成标题...' : 'Generating title...',
    status: 'loading',
  });

  // Set generating flag to prevent closing
  if (btnElement._setGenerating) {
    btnElement._setGenerating(true);
  }

  try {
    let sessionItem = btnElement.closest('[data-prebuilt-session-agent-id]');
    let agentId = sessionItem ? sessionItem.dataset.prebuiltSessionAgentId : '';
    if (!agentId) throw new Error('Agent ID not found');

    let response = await fetch('/protoclaw/generate_session_title', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
      body: JSON.stringify({ agentId, sessionId }),
    });

    if (!response.ok) {
      let errorText = await response.text();
      throw new Error(errorText || 'Failed to generate title');
    }

    let result = await response.json();
    applySessionMutationDelta(agentId, result);
    if (result.ok && result.title) {
      let titleRow = btnElement.closest('.workspace-history-title-row');
      if (titleRow) {
        let titleEl = titleRow.querySelector('.workspace-history-title');
        if (titleEl) titleEl.textContent = result.title;
        // Exit edit mode: restore the input to plain text div
        let input = titleRow.querySelector('.session-title-edit-input');
        if (input) {
          let titleDiv = input.closest('.workspace-history-title');
          if (titleDiv) titleDiv.textContent = result.title;
        }
      }
      let agent = typeof window.getCurrentAgentRecord === 'function' ? window.getCurrentAgentRecord() : null;
      if (agent) {
        let sessions = agent.workspace_sessions && agent.workspace_sessions.sessions || [];
        let target = sessions.find(function(s) { return s.id === sessionId; });
        if (target) target.title = result.title;
      }
      generated = true;
      ClawToast.update(toastId, {
        status: 'success',
        title: isZh ? '标题已生成' : 'Title generated',
        description: result.title,
      });
    } else {
      ClawToast.update(toastId, {
        status: 'error',
        title: isZh ? '生成标题失败' : 'Title generation failed',
        description: isZh ? '未返回有效标题' : 'No valid title returned',
      });
    }
  } catch (error) {
    console.error('Failed to generate session title:', error);
    ClawToast.update(toastId, {
      status: 'error',
      title: isZh ? '生成标题失败' : 'Title generation failed',
      description: error.message || String(error),
    });
  } finally {
    btnElement.innerHTML = originalContent;
    btnElement.classList.remove('loading');
    btnElement.disabled = false;
    // Reset generating flag
    if (btnElement._setGenerating) {
      btnElement._setGenerating(false);
    }
    if (generated) {
      btnElement.classList.add('session-title-ai-btn-hidden');
    }
  }
}

// ── Session Title Double-Click Edit ──────────────────────────────────────────

function handleSessionTitleDoubleClick(titleDiv, event) {
  // 事件委托的 currentTarget 是 document；在编辑框内双击应保持原生选词。
  if (event.target.closest('input')) return;
  event.preventDefault();
  event.stopPropagation();

  const sessionItem = titleDiv.closest('[data-prebuilt-session-id]');
  if (!sessionItem) return;

  const sessionId = sessionItem.dataset.prebuiltSessionId;
  const agentId = sessionItem.dataset.prebuiltSessionAgentId;
  if (!sessionId || !agentId) return;

  const currentTitle = titleDiv.textContent.trim();
  // 搜索标题包含命中高亮；取消或保存失败时原样放回。
  const originalNodes = [...titleDiv.childNodes];
  const restoreTitle = () => titleDiv.replaceChildren(...originalNodes);
  const isSessionId = currentTitle.startsWith('session-');

  // Show AI generate button when entering edit mode
  const titleRow = titleDiv.closest('.workspace-history-title-row');
  const aiButton = titleRow ? titleRow.querySelector('.session-title-ai-btn') : null;
  if (aiButton) {
    aiButton.classList.remove('session-title-ai-btn-hidden');
  }

  titleDiv.innerHTML = '<input type="text" class="session-title-edit-input" value="' + escapeHtml(isSessionId ? '' : currentTitle) + '" placeholder="' + escapeHtml(getCurrentLanguage() === 'zh' ? '输入对话标题' : 'Enter session title') + '">';

  const input = titleDiv.querySelector('input');
  input.focus();
  input.select();

  let saved = false;
  let isGeneratingTitle = false;

  const saveTitle = async () => {
    if (saved || isGeneratingTitle) return;
    saved = true;
    const newTitle = input.value.trim();
    if (!newTitle || newTitle === currentTitle) {
      restoreTitle();
      // Hide AI button when exiting edit mode
      if (aiButton) {
        aiButton.classList.add('session-title-ai-btn-hidden');
      }
      return;
    }
    try {
      const resp = await fetch('/protoclaw/prebuilt_sessions/' + encodeURIComponent(sessionId) + '/title', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
        body: JSON.stringify({ agentId, title: newTitle }),
      });
      const result = await resp.json();
      applySessionMutationDelta(agentId, result);
      if (result.ok) {
        titleDiv.textContent = newTitle;
        const agent = allAgents.find(a => a.id === agentId);
        if (agent?.workspace_sessions?.sessions) {
          const session = agent.workspace_sessions.sessions.find(s => s.id === sessionId);
          if (session) session.title = newTitle;
        }
      } else {
        restoreTitle();
        console.error('Failed to update session title:', result.error);
      }
      // Hide AI button when exiting edit mode
      if (aiButton) {
        aiButton.classList.add('session-title-ai-btn-hidden');
      }
    } catch (error) {
      restoreTitle();
      console.error('Failed to update session title:', error);
      // Hide AI button when exiting edit mode
      if (aiButton) {
        aiButton.classList.add('session-title-ai-btn-hidden');
      }
    }
  };

  // Store the generating flag on the button for access from generateSessionTitle
  if (aiButton) {
    aiButton._isGeneratingTitle = false;
    aiButton._setGenerating = function(generating) {
      isGeneratingTitle = generating;
      aiButton._isGeneratingTitle = generating;
    };
  }

  input.addEventListener('blur', saveTitle);
  input.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveTitle();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (isGeneratingTitle) return; // Don't close while generating
      saved = true;
      restoreTitle();
      // Hide AI button when exiting edit mode
      if (aiButton) {
        aiButton.classList.add('session-title-ai-btn-hidden');
      }
    }
  });
}

// ── Workspace Session List ───────────────────────────────────────
// renderWorkspaceSessionList 已迁移到 session-list-render.js

// ── Open Sessions Recovery Card ──────────────────────────────────

/**
 * Module-level cache for the open-sessions card.
 *
 * The workspace surface HTML is rebuilt on every poll when any session data
 * changes (token usage, relative timestamps, etc.).  Because the
 * #ph-open-sessions-container div lives inside that HTML string, it is
 * destroyed and recreated empty on every rebuild.  Previously the dedup
 * signature was stored on the DOM element, so it was lost on every rebuild
 * — the card vanished then reappeared after fetch, causing visible flicker.
 *
 * By keeping both the signature and the rendered HTML here (module scope),
 * we survive DOM rebuilds: the cached HTML is baked directly into the
 * workspace string so the card is present immediately after rebuild, and
 * the async fetch only fires when data actually changes.
 */
let _phOpenSessionsCache = { sig: null, html: '' };

// 面向 ESM 导入方的整值写入口（live binding 对导入方只读；classic 写方走
// kernel-state 访问器，两条路径都落到同一绑定）。模块内只做字段 mutate 时不需要它。
const setPhOpenSessionsCache = (value) => { _phOpenSessionsCache = value; };

// 屏蔽"上次未关闭的会话"恢复卡片：置为 true 后入口函数直接返回，卡片不再渲染；
// 代码全部保留，恢复显示时改回 false 即可。
const PH_OPEN_SESSIONS_CARD_DISABLED = true;

async function phLoadOpenSessionsCard(agentId, openDirectory, targetProjectId) {
  if (PH_OPEN_SESSIONS_CARD_DISABLED) return;
  const container = document.getElementById('ph-open-sessions-container');
  if (!container) return;

  try {
    const resp = await fetch('/protoclaw/open_sessions?agentId=' + encodeURIComponent(agentId));
    if (!resp.ok) return;
    const data = await resp.json();
    const allOpen = Array.isArray(data.sessions) ? data.sessions : [];

    // Filter by full ownership (ticket 045): project target matches the stable
    // projectId; directory target keeps the directory match and excludes
    // project sessions (a project session shares the same workDirectory).
    const normDir = String(openDirectory || '').replace(/\\/g, '/').toLowerCase();
    const projectId = String(targetProjectId || '');
    const projectSessions = projectId.startsWith('prj_')
      ? allOpen.filter((s) => String(s.projectId || '') === projectId)
      : allOpen.filter((s) => {
        if (String(s.projectId || '').startsWith('prj_')) return false;
        const sDir = String(s.openDirectory || '').replace(/\\/g, '/').toLowerCase();
        return sDir === normDir;
      });

    // Exclude sessions that already have a running runtime
    const runningSessionIds = new Set(
      (allAgents || [])
        .filter((a) => a.runtime_session_id && a.connected)
        .map((a) => String(a.runtime_session_id))
    );
    const toRestore = projectSessions.filter((s) => !runningSessionIds.has(String(s.sessionId)));

    // Dedup via module-level signature (survives DOM rebuilds)
    const isZh = getCurrentLanguage() === 'zh';
    const sig = isZh + '|' + toRestore.map((s) => s.sessionId + ':' + (s.title || '') + ':' + (s.updatedAt || '')).sort().join(',');
    if (_phOpenSessionsCache.sig === sig) return; // data unchanged
    _phOpenSessionsCache.sig = sig;

    if (toRestore.length === 0) {
      _phOpenSessionsCache.html = '';
      if (container.innerHTML) container.innerHTML = '';
      return;
    }

    _phOpenSessionsCache.html = _buildPhOpenSessionsCardHtml(toRestore, isZh, agentId);
    container.innerHTML = _phOpenSessionsCache.html;
  } catch {
    _phOpenSessionsCache.sig = null;
    _phOpenSessionsCache.html = '';
    if (container.innerHTML) container.innerHTML = '';
  }
}

function _buildPhOpenSessionsCardHtml(sessions, isZh, agentId) {
  const itemsHtml = sessions.map((s) => {
    const timeStr = s.updatedAt ? formatWorkspaceDate(s.updatedAt) : '';
    const title = s.title || s.sessionId;
    return [
      '<div class="ph-open-session-item" data-session-id="' + escapeHtml(s.sessionId) + '">',
      '<div class="ph-open-session-dot"></div>',
      '<div class="ph-open-session-info">',
      '<div class="ph-open-session-title">' + escapeHtml(title) + '</div>',
      (timeStr ? '<div class="ph-open-session-meta">' + escapeHtml(timeStr) + '</div>' : ''),
      '</div>',
      '<button class="ph-open-session-enter" type="button" data-action="sessionUi.openSessionRestore" data-agent-id="' + escapeHtml(agentId) + '" data-session-id="' + escapeHtml(s.sessionId) + '">' + escapeHtml(isZh ? '进入对话' : 'Open') + '</button>',
      '</div>',
    ].join('');
  }).join('');

  const count = sessions.length;
  const allIds = sessions.map((s) => s.sessionId);
  return [
    '<div class="ph-open-sessions-card">',
    '<div class="ph-open-sessions-header">',
    '<div class="ph-open-sessions-title">',
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM8 4v4l2.5 2.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    '<span>' + escapeHtml(isZh ? '上次未关闭的会话 (' + count + ')' : 'Unclosed sessions (' + count + ')') + '</span>',
    '</div>',
    '<div class="ph-open-sessions-actions">',
    (count > 1 ? '<button class="ph-open-sessions-restore-all" type="button" data-action="sessionUi.openSessionRestoreAll" data-agent-id="' + escapeHtml(agentId) + '" data-session-ids="' + escapeHtml(JSON.stringify(allIds)) + '">' + escapeHtml(isZh ? '全部恢复' : 'Restore All') + '</button>' : ''),
    '<button class="ph-open-sessions-dismiss" type="button" title="' + escapeHtml(isZh ? '关闭' : 'Dismiss') + '" data-action="sessionUi.openSessionDismiss" data-agent-id="' + escapeHtml(agentId) + '"><svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button>',
    '</div>',
    '</div>',
    '<div class="ph-open-sessions-body">',
    itemsHtml,
    '</div>',
    '</div>',
  ].join('');
}

async function phRestoreOneOpenSession(agentId, sessionId, btnEl) {
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = '...';
  }
  try {
    // Use existing open_session action to activate + start runtime
    window.runWorkspaceAction(JSON.stringify({ type: 'open_session', sessionId }), btnEl);
    // Remove the item from the card
    const item = btnEl?.closest('.ph-open-session-item');
    if (item) item.remove();
    // If no more items, hide the card
    const card = document.querySelector('.ph-open-sessions-card');
    if (card && !card.querySelector('.ph-open-session-item')) {
      card.style.display = 'none';
    }
    // Sync cache: capture remaining DOM state, force next fetch to verify
    let container = document.getElementById('ph-open-sessions-container');
    _phOpenSessionsCache.html = (container && container.querySelector('.ph-open-session-item')) ? container.innerHTML : '';
    _phOpenSessionsCache.sig = null;
  } catch (err) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = getCurrentLanguage() === 'zh' ? '进入对话' : 'Open';
    }
  }
}

async function phRestoreAllOpenSessions(agentId, sessionIds, btnEl) {
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = getCurrentLanguage() === 'zh' ? '恢复中...' : 'Restoring...';
  }
  try {
    const resp = await fetch('/protoclaw/open_sessions/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, sessionIds }),
    });
    const data = await resp.json();
    // Reload agent data to reflect newly started runtimes
    await loadAgents();
    // Hide the card
    const card = document.querySelector('.ph-open-sessions-card');
    if (card) card.style.display = 'none';
    // Clear cache so workspace rebuilds don't bring the card back
    _phOpenSessionsCache.html = '';
    _phOpenSessionsCache.sig = null;
  } catch (err) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = getCurrentLanguage() === 'zh' ? '全部恢复' : 'Restore All';
    }
  }
}

async function phDismissOpenSessions(agentId, btnEl) {
  try {
    await fetch('/protoclaw/open_sessions/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId }),
    });
  } catch { /* non-critical */ }
  const card = btnEl?.closest('.ph-open-sessions-card');
  if (card) card.remove();
  // Clear cache so workspace rebuilds don't bring the card back
  _phOpenSessionsCache.html = '';
  _phOpenSessionsCache.sig = null;
}

// ── 动作注册（data-action="sessionUi.*"）────────────────────
// 模板内联事件收编：处理器集中在此经 action-dispatcher 委托分发。
// 原 window 导出（generateSessionTitle / phRestore* / phDismiss*）全仓
// 消费面为零，已收敛为模块级函数。
window.ClawFW.actions.registerMany({
  // AI 标题按钮的 onmousedown 保留内联（见 renderSessionTitleAiButton 注释），
  // click 生成动作走此委托。
  'sessionUi.titleAiGenerate': (el) => generateSessionTitle(el.dataset.sessionId, el),
  'sessionUi.openSessionRestore': (el) => phRestoreOneOpenSession(el.dataset.agentId, el.dataset.sessionId, el),
  'sessionUi.openSessionRestoreAll': (el) => phRestoreAllOpenSessions(el.dataset.agentId, JSON.parse(el.dataset.sessionIds), el),
  'sessionUi.openSessionDismiss': (el) => phDismissOpenSessions(el.dataset.agentId, el),
});

export {
  getWorkspaceSessions,
  getWorkspaceSessionById,
  sortPhSessionsByMode,
  isCompactedResumeSession,
  renderSessionResumeBadge,
  renderSessionArchivedBadge,
  renderSessionTodoBadge,
  renderSessionTitleAiButton,
  getSessionContextLength,
  getSessionCompressRatio,
  renderSessionTokenBar,
  sessionTokenBarSig,
  refreshSessionTokenCount,
  generateSessionTitle,
  handleSessionTitleDoubleClick,
  phLoadOpenSessionsCard,
  // 跨模块 UI 状态（live binding + 整值写入口）：下一批直接 import 读写同一对象
  _phOpenSessionsCache,
  setPhOpenSessionsCache,
};

// —— 桥接期兼容面（kernel-state 访问器桥）——
// 保留原因：会话列表渲染与上下文菜单等 classic 消费方在调用时点以裸标识符 /
// window.* 取用。逐键消费面与注销条件：
//   getWorkspaceSessions        ← classic session-list-render / ctx-menu-items / ctx-menu-handlers / project-data / workspace-actions / workspace-blocks / app-ui / ph-session-move (+ ESM assembly-actions / agent-studio 插件)
// 注销条件：上列消费方全部改 import 后删除对应 defineKey 并下调桥债基线。
// 已注销（消费方改直引即触发）：getWorkspaceSessionById（全部消费方 assembly-actions /
// ctx-menu-items / fw-config-panel / session-dialogs / trim-page / workspace-actions 均
// 已具名 import，classic 侧零消费面）、sortPhSessionsByMode / renderSessionResumeBadge /
// renderSessionArchivedBadge / renderSessionTodoBadge / renderSessionTitleAiButton /
// renderSessionTokenBar / phLoadOpenSessionsCard / handleSessionTitleDoubleClick /
// _phOpenSessionsCache —— 全部消费方（ESM session-list-render）已 import；这些键只保留
// 命名导出（_phOpenSessionsCache 另有 live binding 与 setPhOpenSessionsCache 写入口）。
const bridgeApi = {
  getWorkspaceSessions,
};
window.KernelState.defineKey('session-ui', 'getWorkspaceSessions', getWorkspaceSessions);
window.KernelState.claim('session-ui', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
