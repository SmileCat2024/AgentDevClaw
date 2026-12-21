/**
 * chat-renderer.js — 聊天消息渲染（classic → ESM，P4 T2 批次）
 * 从 app-main.js 拆出（Phase D）；拆出日期：2026-07-05
 *
 * 迁移要点（时序审计见批次报告）：
 *   - R1：本文件函数在仍 classic 的文件里没有顶层调用点（app-ui 的
 *     `render(viewState.messages)` / `renderChatEmptyState()`、app-main 的
 *     append / updateLast 都在 boot 之后的事件与轮询期），改经桥键晚绑定后调用时相不变。
 *   - R2：首屏链由 boot.js 在模块相触发（renderCurrentMainView → render / 空态），
 *     本模块由 p4-entry 装载，早于 boot 求值。
 *   - R3：`container` 原为 app-core 顶层 const（全局词法绑定，ESM 取不到）→ 模块
 *     求值期等价重建查询；dom-refs 域落地后改 import。
 *   - R4：顶层语句只有 `window.ClawFW.actions.registerMany(...)`、`ClawFW` 命名空间
 *     赋值与若干纯状态初始化，全部在 DOMContentLoaded 前完成；这些动作的消费入口
 *     （消息行按钮 / 图片缩放）只在首次渲染之后存在，注册时相变化不可达。
 *   - S：原文件无隐式全局赋值 / with / 顶层 this，strict 化无行为变化。
 *
 * 状态读写边界：
 *   - `showChatProcess` / `followLatestEnabled` 与用户折叠偏好三兄弟
 *     （`_userExpandedReasoning` / `_userCollapsedMsgs` / `_userExpandedMsgs`）是
 *     app-core 的顶层 `let`（折叠偏好含 activate 时整体重赋值的语义），经
 *     `chatSurface` 宿主成对转发——owner 不变；app-core 拆解批次迁 owner 后随宿主
 *     一并撤除。
 *   - `currentMessages` / `toolRenderConfigs`（session-view-storage）、`allAgents`
 *     （agent-store-state）、`_lastRenderedChatSig`（render-entry-state）已是 ESM
 *     owner，直接 import（活绑定 + setter）。
 *   - 本模块私有状态：`_lastRenderedChatEmptyHtml`、`_errorGroupUserState`、
 *     `_pendingErrorGroupReveal`、`rewrittenByCallId`、`_optimisticEchoes`。
 *
 * 依赖（import）：markdown-utils（renderMarkdown / escapeHtml / enhance*）、
 *   template-engine（parseToolResult / renderJsonHighlight / applyTemplate /
 *   getToolDisplayName / getToolRenderTemplate / clearTruncatedHighlightData）、
 *   input-actions（canRollbackMessage / updateRollbackActionVisibility）、
 *   chat-process-visibility（applyConversationProcessState）、lazy-tool-content
 *   （clearProcessDistance / runLandingCollapseScan / setProcessWindowingDisabled）、
 *   chat-row-visibility（revealMeasuredChatRow）、message-timeline（时间分隔线族）、
 *   tool-progress、rollback-dialog-runtime（requestRollbackEdit）、toast-notify
 *   （ClawToast）、../i18n.js（t）、i18n-environment-state（getCurrentLanguage）、
 *   orchestration-state（currentRuntimeAgentId）、chat-viewport（视口域 11 个入口）。
 * 依赖（仍 classic，window 晚绑定；定义域见行尾）：
 *   getEmptyStateHtml（app-core）、renderCurrentMainView（app-ui）、
 *   ensureChatRuntimeIndicator（runtime-status）、switchAgent（app-main）、
 *   openSettings（model-settings）、RemoteConnections.getRemoteAssetPrefix 与
 *   `window.__PROTOCLAW_APP_URL__`（远程资源前缀，模块按需探测，缺席即原样返回）。
 *
 * 导出：渲染入口与纯投影函数（见文件末尾 export 块）。
 * 桥键（domain `chat-renderer`，11 个）：render /
 *   appendNewMessages / updateLastMessage / toggleMessage / toggleErrorGroup /
 *   openImageZoom / computeAssistantErrorGroups / syncRowCollapseState /
 *   settleAllRowCollapseStates / syncCollapseStates / getMessageRollbackEditActionHtml
 *   —— 逐键消费证据（含注销条件）见文件末尾注。
 * 分发器动作（data-action 命名空间 chat.*，注册见文件尾部）。
 */
import { renderMarkdown, escapeHtml, enhanceMarkdownTables, enhanceMathInElement } from './markdown-utils.js';
import { fileReferenceIcon, fileReferenceLabel, normalizeFileReference } from './file-reference-format.js';
import { createRichUiFenceRenderer, hasChatRichUi, mountChatRichUi, updateAssistantRichUiBody } from './chat-rich-ui.js';
import { _sessionViewIdentity, _sessionViewGeneration } from './session-view-identity-state.js';
import { readConversationVisit } from './conversation-visit.js';
import { openPanelRequest } from './debug-panel-host.js';
import {
  parseToolResult, renderJsonHighlight, applyTemplate,
  getToolDisplayName, getToolRenderTemplate, clearTruncatedHighlightData,
  getTruncatedHighlightDataEntries, restoreTruncatedHighlightDataEntries, getTemplateEpoch,
} from './template-engine.js';
import { canRollbackMessage, updateRollbackActionVisibility } from './input-actions.js';
import { applyConversationProcessState } from './chat-process-visibility.js';
import {
  clearProcessDistance, runLandingCollapseScan, setProcessWindowingDisabled,
} from './lazy-tool-content.js';
import { revealMeasuredChatRow } from './chat-row-visibility.js';
import { prependTimeSeparatorHtml, formatChatTimestamp, resolveEchoTimeSeparator, renderTimeSeparatorHtml } from './message-timeline.js';
import { resolveToolProgressForCall } from './tool-progress.js';
import { requestRollbackEdit } from './rollback-dialog-runtime.js';
import { collectUserRowChips } from './user-row-chips.js';
import { libraryImageUrl, resolveImageAssetUrl } from './image-asset-url.js';
import { ClawToast } from './toast-notify.js';
import { t } from '../i18n.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { currentRuntimeAgentId } from './orchestration-state.js';
import { currentMessages, toolRenderConfigs } from './session-view-storage.js';
import { allAgents } from './agent-store-state.js';
import { _lastRenderedChatSig, setLastRenderedChatSig } from './render-entry-state.js';
import { chatSurface } from './p2-bootstrap-chat-surface.js';
import { isChatSurfaceActive } from './workspace-surface-mode.js';
import {
  runWithSuppressedChatViewportObservers, notifyChatViewportMutation,
  cancelChatScrollSettlement, updateFollowLatestButton, getToggleButtonLabel,
  consumePendingChatViewportAnchor,
  captureChatViewportAnchor, applyChatViewportAnchor, lockChatViewportToBottomNow,
  getChatScrollContextKey, scheduleFollowLatestSettlePass,
} from './chat-viewport.js';

// 等价重建 app-core 的 DOM 引用（见头注 R3：元素从不替换）。
const container = document.getElementById('chat-container');
let _optimisticEchoContextKey = '';

function renderAssistantMarkdown(content) {
  return renderMarkdown(content, { fileLinks: true, renderFence: createRichUiFenceRenderer() });
}

function mountAssistantRichUi(scope) {
  const visit = readConversationVisit();
  const generation = _sessionViewGeneration;
  const runtimeId = currentRuntimeAgentId;
  const identity = _sessionViewIdentity;
  mountChatRichUi(scope, identity?.sessionId ? [identity.agentId, identity.sessionId] : null, (mount) => {
    if (visit !== readConversationVisit() || generation !== _sessionViewGeneration
      || (!visit && runtimeId !== currentRuntimeAgentId) || !isChatSurfaceActive()) return;
    const shouldFollow = chatSurface.followLatestEnabled;
    const anchor = shouldFollow ? null : captureChatViewportAnchor();
    runWithSuppressedChatViewportObservers(mount);
    if (anchor) applyChatViewportAnchor(anchor);
    notifyChatViewportMutation({ reason: 'rich-ui-ready', shouldFollow, preserveAnchor: anchor });
  });
}

/**
 * Data-driven welcome page decision: when process is hidden and neither user
 * nor assistant messages exist in the transcript (system-only prefix), show
 * the welcome page instead of (potentially all-hidden) message rows.
 *
 * Continuation sessions inject their context (handoff seed / summary /
 * time-awareness reminders) as system messages; with no real user input the
 * transcript is system + assistant only. Assistant replies must render as
 * content, so the welcome gate requires BOTH roles to be absent.
 *
 * This replaces the old DOM-patch overlay mechanism (syncProcessHiddenEmptyState)
 * which was fragile: appendNewMessages deleted the overlay's inner .empty-state
 * but left the outer container, causing a blank shell.
 *
 * 本函数只回答「transcript 里没有对话消息」这一半事实；欢迎页实际要不要出现
 * 还取决于有没有待确认临时行（见 isWelcomeTranscript 与 renderChatEmptyState）。
 */
function shouldShowChatWelcome(messages) {
  return !chatSurface.showChatProcess
    && Array.isArray(messages)
    && messages.length > 0
    && !messages.some(m => m.role === 'user')
    && !messages.some(m => m.role === 'assistant');
}

/**
 * 会话自身是否处于欢迎态（不看临时行）：空 transcript，或隐藏过程下的纯
 * system 前缀。
 *
 * 欢迎页的不变量是两半合起来的一条：**欢迎页显示，当且仅当会话处于欢迎态
 * 且没有可见的待确认临时行**。本函数只回答前半（transcript 事实），后半由
 * hasVisibleOptimisticUserEcho 回答，两条渲染入口各自取用：
 *   - render 的欢迎分支 / appendNewMessages 的欢迎态转发：按本函数决定走欢迎态
 *     分支（不渲染任何消息行）；分支内调用 renderChatEmptyState，由它判断欢迎页
 *     要不要真正上屏；
 *   - app-ui 的空会话分支：裸调 renderChatEmptyState，同一守卫生效。
 * 判定计入临时行是本模块的职责，调用方不需要各自判断。
 *
 * 临时行是「用户已发送、权威 transcript 尚未确认」那条消息的提前呈现，挂载时
 * 会移除容器里的 .empty-state。它可见期间欢迎页必须让位，否则欢迎页会插回
 * 临时行上方并重放入场动画——这正是新对话首次发送后的闪回。
 */
function isWelcomeTranscript(messages) {
  return Array.isArray(messages)
    && (messages.length === 0 || shouldShowChatWelcome(messages));
}

// Cached empty-state render: skip the DOM rebuild when the empty-state HTML
// hasn't changed and the container still shows it. Every innerHTML replacement
// restarts the welcome page CSS animations — switching into an empty session
// triggered this 2-3 times in quick succession (optimistic render, message
// fetch, poll append), making the welcome page visibly flicker.
let _lastRenderedChatEmptyHtml = null;

function renderChatEmptyState() {
  // 不变量（见 isWelcomeTranscript 与 docs/reference/frontend-rendering-patterns §2a）：
  // 欢迎页显示当且仅当会话处于欢迎态且没有可见的待确认临时行。临时行挂载时
  // 已把 .empty-state 从容器里拿走，这里若重建，就会在临时行上方插回欢迎页并
  // 重放入场动画。app-ui 的空会话分支直接裸调本函数，所以守卫必须落在这里。
  if (hasVisibleOptimisticUserEcho()) return;
  const emptyHtml = window.getEmptyStateHtml();
  if (_lastRenderedChatEmptyHtml === emptyHtml && container.querySelector('.empty-state')) {
    return;
  }
  _lastRenderedChatEmptyHtml = emptyHtml;
  cancelChatScrollSettlement();
  runWithSuppressedChatViewportObservers(() => {
    container.innerHTML = emptyHtml;
  }, 180);
}

// ── 消息 meta 行图标操作（复制 / 编辑此轮）────────────────────────
// 图标本体零 DOM 节点：按钮为空元素，图标由 components.css 的
// .message-icon-action::before mask 绘制（is-icon-copy / .message-action
// / .copied 三种形态），节点预算从每按钮 4 节点降到 1 节点。
// 注意：复制按钮只带 .message-icon-action，不带 .message-action——
// syncRollbackActionButtons（input-helpers.js）用 .message-action 定位
// 编辑按钮，复制按钮混入该类会被误改动作指向。
// 同一个按钮本体的两种寻址：正式行带 transcript 下标（data-args），乐观回显的
// 临时行没有权威下标、不带参数——点击时由 chat.copyMessage 按行归属取临时行正文。
function messageCopyActionHtml(argsAttribute) {
  return `<button type="button" class="message-icon-action is-icon-copy" title="复制" data-action="chat.copyMessage"${argsAttribute}></button>`;
}

function getMessageCopyActionHtml(index) {
  return messageCopyActionHtml(` data-args="[${index}]"`);
}

function getMessageRollbackEditActionHtml(index) {
  return `<button type="button" class="message-action message-icon-action" title="编辑此轮" data-action="chat.rollbackEdit" data-args="[${index}]"></button>`;
}

// user / assistant 消息复制原始文本，tool 消息复制原始工具输出 JSON；
// 可回滚消息（仅 user）另给编辑按钮
function getMessageActionButtonsHtml(msg, index) {
  let html = '';
  if (msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool') {
    html += getMessageCopyActionHtml(index);
  }
  if (canRollbackMessage(msg)) {
    html += getMessageRollbackEditActionHtml(index);
  }
  return html;
}

// ── 请求计时（行内摘要：输出 token · 用时；悬停明细含首字 / 生成 / 速度） ──
// 口径与框架 core 的 readRequestTiming 一致（两边必须同步）：
//   首字延迟 = 首个流式片段 − 请求发出；解码时长 = 完成 − 首个片段；
//   速度读数两种来源：
//     - 多段（streamSegments >= 2）：丢弃含歧义的第一段（其 token 的生成时刻不可观测），
//       后续段的 token 按字符占比估算，用时取「第一段结束 → 完成」；
//       首片段为正文时隐藏推理 token 先从分子扣除。
//     - 单段（整段到达）或旧数据无分段信息：整体吞吐下限 outputTokens ÷ 总耗时，
//       展示加 > 前缀。
// 非流式请求没有首片段时刻：只显示总耗时。
function formatTimingDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 10000) return (ms / 1000).toFixed(1) + 's';
  return Math.round(ms / 1000) + 's';
}

function hasMessageTiming(msg) {
  return !!(msg && msg.role === 'assistant' && msg.timing
    && typeof msg.timing.requestStartedAt === 'number'
    && typeof msg.timing.completedAt === 'number'
    && Number.isFinite(msg.timing.requestStartedAt)
    && Number.isFinite(msg.timing.completedAt));
}

// 速度读数（与框架 core readRequestTiming 同一口径）
function resolveTimingSpeed(timing, outputTokens, reasoningTokens) {
  if (typeof timing.firstTokenAt !== 'number' || !Number.isFinite(timing.firstTokenAt)) return null;
  if (!(outputTokens > 0)) return null;
  const streamSegments = (typeof timing.streamSegments === 'number' && Number.isFinite(timing.streamSegments))
    ? timing.streamSegments : null;
  if (
    streamSegments !== null && streamSegments >= 2
    && typeof timing.firstSegmentEndAt === 'number' && Number.isFinite(timing.firstSegmentEndAt)
    && typeof timing.firstSegmentChars === 'number' && Number.isFinite(timing.firstSegmentChars)
    && typeof timing.streamChars === 'number' && Number.isFinite(timing.streamChars) && timing.streamChars > 0
  ) {
    const restChars = timing.streamChars - timing.firstSegmentChars;
    const restMs = Math.max(0, timing.completedAt - timing.firstSegmentEndAt);
    const hiddenReasoning = timing.firstTokenKind === 'thinking' ? 0 : reasoningTokens;
    const visibleTokens = Math.max(0, outputTokens - hiddenReasoning);
    const restTokens = restChars > 0 ? visibleTokens * (restChars / timing.streamChars) : 0;
    if (restMs > 0 && restTokens > 0) {
      return {
        mode: 'segments',
        tokPerSec: restTokens / (restMs / 1000),
        tokens: restTokens,
        ms: restMs,
        segments: streamSegments,
      };
    }
  }
  const requestMs = Math.max(0, timing.completedAt - timing.requestStartedAt);
  if (requestMs <= 0) return null;
  return {
    mode: 'overall',
    tokPerSec: outputTokens / (requestMs / 1000),
    tokens: outputTokens,
    ms: requestMs,
    segments: streamSegments,
  };
}

function formatTimingSpeed(speed) {
  return (speed.mode === 'overall' ? '>' : '') + Math.round(speed.tokPerSec) + ' tok/s';
}

function getMessageTimingMetaHtml(msg) {
  if (!hasMessageTiming(msg)) return '';
  const timing = msg.timing;
  const isZh = getCurrentLanguage() === 'zh';
  const requestMs = Math.max(0, timing.completedAt - timing.requestStartedAt);
  const hasFirst = typeof timing.firstTokenAt === 'number' && Number.isFinite(timing.firstTokenAt);
  const ttftMs = hasFirst ? Math.max(0, timing.firstTokenAt - timing.requestStartedAt) : null;
  const decodeMs = hasFirst ? Math.max(0, timing.completedAt - timing.firstTokenAt) : null;
  const usage = msg.usage || {};
  const outputTokens = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
  const reasoningTokens = typeof usage.reasoningTokens === 'number' ? usage.reasoningTokens : 0;
  const speed = resolveTimingSpeed(timing, outputTokens, reasoningTokens);

  // 行内摘要：输出 token 总数 · 用时（更细的时长拆分与速度仍在悬停明细）
  let summaryParts = [];
  if (outputTokens > 0) summaryParts.push(outputTokens + ' tok');
  summaryParts.push(formatTimingDuration(requestMs));

  // 悬停明细：总耗时 / 首字 / 生成 / 输出 / 重试
  let detailLines = [];
  detailLines.push(t('msg_timing_total') + ' ' + formatTimingDuration(requestMs));
  if (ttftMs !== null) {
    detailLines.push(t('msg_timing_ttft') + ' ' + formatTimingDuration(ttftMs)
      + (timing.firstTokenKind === 'thinking' ? (isZh ? '（思考）' : ' (thinking)') : ''));
    if (speed && speed.mode === 'segments') {
      detailLines.push(t('msg_timing_decode') + ' ' + formatTimingDuration(speed.ms)
        + ' · ' + Math.round(speed.tokPerSec) + ' tok/s'
        + (isZh
          ? '（估算：丢弃首段，取后 ' + (speed.segments - 1) + ' / ' + speed.segments + ' 段）'
          : ' (estimate: first segment dropped, last ' + (speed.segments - 1) + ' of ' + speed.segments + ' segments)'));
    } else if (speed && speed.mode === 'overall') {
      detailLines.push(t('msg_timing_decode') + ' '
        + (isZh ? '整段到达 · 整体吞吐（下限）' : 'single segment · overall (lower bound)')
        + ' ' + formatTimingSpeed(speed));
    } else if (decodeMs !== null) {
      detailLines.push(t('msg_timing_decode') + ' ' + formatTimingDuration(decodeMs));
    }
  }
  if (outputTokens > 0) {
    detailLines.push(t('msg_timing_output') + ' ' + outputTokens + ' tok'
      + (reasoningTokens > 0 ? ' · ' + t('msg_timing_reasoning') + ' ' + reasoningTokens + ' tok' : ''));
  }
  let retryParts = [];
  if (timing.emptyRetries > 0) retryParts.push(t('msg_timing_retry_empty') + ' ×' + timing.emptyRetries);
  if (timing.adapterRetries > 0) retryParts.push(t('msg_timing_retry_adapter') + ' ×' + timing.adapterRetries);
  if (retryParts.length) detailLines.push(t('msg_timing_retries') + ' ' + retryParts.join(' · '));

  return '<span class="message-timing" title="' + escapeHtml(detailLines.join('\n')) + '">'
    + escapeHtml(summaryParts.join(' · ')) + '</span>';
}

// Read results are collapsed to 160px by default. Build only the first eight
// lines until the user expands the message, instead of highlighting/mounting
// every hidden line in every historical read. The original message stays intact.
function renderToolResultBody(toolName, template, data, success, toolArgs, index) {
  const previewRead = success && toolName === 'read'
    && data && typeof data === 'object' && data.type !== 'directory'
    && typeof data.content === 'string' && !chatSurface._userExpandedMsgs.has(index);
  let renderData = data;
  let deferred = false;
  if (previewRead) {
    const lines = data.content.split('\n');
    if (lines.length > 8) {
      renderData = { ...data, content: lines.slice(0, 8).join('\n') };
      deferred = true;
    }
  }
  const html = template.result
    ? applyTemplate(template.result, renderData, success, toolArgs)
    : renderJsonHighlight(renderData);
  return deferred ? '<div class="tool-read-preview">' + html + '</div>' : html;
}

function refreshReadResultForMessage(row, index) {
  const msg = currentMessages[index];
  if (!msg || msg.role !== 'tool') return;
  let call = null;
  for (const message of currentMessages) {
    call = message.toolCalls?.find(item => item.id === msg.toolCallId);
    if (call) break;
  }
  if (call?.name !== 'read') return;
  const body = row.querySelector('.tool-result-body');
  if (!body) return;
  const { success, data } = parseToolResult(msg.content, msg.display);
  runWithSuppressedChatViewportObservers(() => {
    body.innerHTML = renderToolResultBody(call.name, getToolRenderTemplate(call.name),
      data, success, call.arguments || {}, index);
    enhanceMathInElement(body);
    enhanceMarkdownTables(body);
  });
}

// ── 错误终态判定与渲染（单一事实源）────────────────────────────
// 三条渲染路径（render 全量 / renderMessage 增量 append / updateLastMessage
// 尾部 patch）共用同一判定：execution 结构化字段优先；文本前缀匹配仅作为
// 旧会话（框架 24de652 之前落盘、无 execution 字段）的兼容回退。历史上
// render() 全量路径没有错误判定，错误消息刷新页面后降级为普通文本——
// 单入口后三条路径行为一致，重渲染稳定。
function getAssistantErrorMeta(msg) {
  if (!msg || msg.role !== 'assistant') return null;
  if (msg.execution?.status === 'failed') {
    const err = msg.execution.error || {};
    return {
      category: typeof err.category === 'string' ? err.category : 'runtime_error',
      statusCode: typeof err.statusCode === 'number' ? err.statusCode : null,
      retryable: err.retryable === true,
      message: msg.content,
    };
  }
  if (msg.content && (msg.content.startsWith('[Error:') || msg.content.startsWith('[API Error:'))) {
    return { category: null, statusCode: null, retryable: false, message: msg.content };
  }
  return null;
}

// 红框本体：正文 userMessage 原文（文案已自含类别与状态码语义），机器事实
// （category / HTTP 码 / 可重试）收进 hover title 不占画面。auth_required
// 是凭证恢复失败的终态（ADR-0028），内嵌"重新配置凭证"直达设置面板。
function renderAssistantErrorBlock(msg) {
  const meta = getAssistantErrorMeta(msg);
  if (!meta) return `<div class="markdown-body">${renderMarkdown(msg.content, { fileLinks: true })}</div>`;
  const facts = [];
  if (meta.category) facts.push(meta.category);
  if (meta.statusCode) facts.push('HTTP ' + meta.statusCode);
  if (meta.retryable) facts.push(t('error_fact_retryable'));
  const titleAttr = facts.length > 0 ? ` title="${escapeHtml(facts.join(' · '))}"` : '';
  const authAction = meta.category === 'auth_required'
    ? `<span class="tool-error-action" data-action="chat.openSettings">${escapeHtml(t('error_action_reconfigure'))}</span>`
    : '';
  return `<div class="tool-error"${titleAttr}>${escapeHtml(meta.message)}${authAction}</div>`;
}

// ── 连续错误聚合（渲染层投影）────────────────────────────────
// 连续同 category 的失败消息（中间无 user 消息与其他内容）合并为一组，
// 避免 N 个红框堆叠污染画面。数据不动：每条错误消息照常独立存在（导出/
// 接续/trim 不受影响），收敛只发生在渲染投影。前缀回退的旧会话错误（无
// category）不参与聚合，保持单条红框。
function computeAssistantErrorGroups(messages) {
  const plan = new Array(messages.length).fill(null);
  const groups = [];
  let i = 0;
  while (i < messages.length) {
    if (messages[i].role !== 'assistant' || !messages[i].execution
      || messages[i].execution.status !== 'failed') {
      i += 1;
      continue;
    }
    const category = getAssistantErrorMeta(messages[i]).category;
    if (!category) { i += 1; continue; }
    let j = i;
    while (j + 1 < messages.length && messages[j + 1].role === 'assistant'
      && messages[j + 1].execution?.status === 'failed'
      && getAssistantErrorMeta(messages[j + 1]).category === category) {
      j += 1;
    }
    if (j > i) {
      const group = { startIndex: i, endIndex: j, category, count: j - i + 1 };
      groups.push(group);
      for (let k = i; k <= j; k += 1) plan[k] = { group, isFirst: k === i };
    }
    i = j + 1;
  }
  return { groups, plan };
}

// index 处的失败消息是否参与成组（相邻同 category 失败）。append / 尾部
// patch 路径据此升级为全量渲染——组结构无法增量 patch。
function isErrorGroupAffected(messages, index) {
  if (index < 0 || index >= messages.length) return false;
  const msg = messages[index];
  if (msg.role !== 'assistant' || msg.execution?.status !== 'failed') return false;
  const category = getAssistantErrorMeta(msg).category;
  if (!category) return false;
  const prev = index > 0 ? messages[index - 1] : null;
  if (prev && prev.role === 'assistant' && prev.execution?.status === 'failed'
    && getAssistantErrorMeta(prev).category === category) return true;
  const next = index + 1 < messages.length ? messages[index + 1] : null;
  if (next && next.role === 'assistant' && next.execution?.status === 'failed'
    && getAssistantErrorMeta(next).category === category) return true;
  return false;
}

// 类别短名（i18n，7 档）：框架只出 category 机器值，展示语言归前端。
function getErrorCategoryLabel(category) {
  switch (category) {
    case 'rate_limit': return t('error_cat_rate_limit');
    case 'connection_error':
    case 'connection_timeout':
    case 'ssl_cert_error': return t('error_cat_network');
    case 'auth_error':
    case 'invalid_api_key':
    case 'auth_required': return t('error_cat_auth');
    case 'server_overload':
    case 'server_error': return t('error_cat_server');
    case 'prompt_too_long': return t('error_cat_context');
    default: return t('error_cat_request');
  }
}

// 组展开状态：用户手动态持久于内存（跨全量渲染恢复）；新错误并入组时
// 自动展开一次（reveal 消费后不再强制）。
const _errorGroupUserState = new Map();
const _pendingErrorGroupReveal = new Set();

function errorGroupId(firstIndex) {
  return 'eg-' + firstIndex;
}

function renderErrorGroupBlock(messages, group) {
  const items = [];
  for (let k = group.startIndex; k <= group.endIndex; k += 1) {
    const m = messages[k];
    const timeHtml = typeof m._ts === 'number' && formatChatTimestamp
      ? `<span class="error-group-time">${escapeHtml(formatChatTimestamp(m._ts))}</span>`
      : '';
    items.push(`<div class="error-group-item">${timeHtml}<span class="error-group-text">${escapeHtml(m.content || '')}</span></div>`);
  }
  const gid = errorGroupId(group.startIndex);
  const userState = _errorGroupUserState.get(group.startIndex);
  const expanded = _pendingErrorGroupReveal.has(group.startIndex)
    ? true
    : (userState !== undefined ? userState : false);
  const headLabel = escapeHtml(t('error_group_title')) + ' · ' + escapeHtml(getErrorCategoryLabel(group.category))
    + ' · ' + escapeHtml(t('error_group_count').replace('{n}', String(group.count)));
  return `
    <div class="message-content">
      <div class="tool-error error-group-head${expanded ? ' expanded' : ''}" id="${gid}" data-action="chat.toggleErrorGroup">
        <span class="error-group-head-text">${headLabel}</span>
        <span class="error-group-toggle">${escapeHtml(t(expanded ? 'error_group_collapse' : 'error_group_expand'))}</span>
      </div>
      <div class="error-group-body${expanded ? ' expanded' : ''}">
        ${items.join('')}
      </div>
    </div>
  `;
}

// 生成单条消息的 HTML
function renderMessage(msg, index) {
  const role = msg.role;
  const msgId = `msg-${index}`;
  let contentHtml = '';
  let metaHtml = `<div class="role-badge">${role}</div>` + getMessageTimingMetaHtml(msg) + getMessageActionButtonsHtml(msg, index);

  if (role === 'user' || role === 'system') {
    let style = '';
    let rowClass = role;
    if (role === 'system') {
       const isLong = msg.content.includes('\n') || msg.content.length > 60;
       if (isLong) {
         style = 'text-align: left !important;';
         rowClass += ' long-content';
       }
       contentHtml = `<div class="message-content markdown-body" id="${msgId}" style="${style}">${renderMarkdown(msg.content, { fileLinks: true })}</div>`;
    } else {
      contentHtml = `<div class="message-content markdown-body" id="${msgId}">${renderMarkdown(msg.content, { fileLinks: true })}</div>`;
    }

    if (role === 'system') {
       return `
        <div class="message-row ${rowClass}">
          <div class="message-meta">
            ${metaHtml}
          </div>
          ${contentHtml}
        </div>
      `;
    }
    // chips 紧贴在图片缩略图之后、与它同一行拼接：没有引用时不引入任何多余
    // 空白或容器，行 HTML 与本改动前逐字节一致。
    return `
      <div class="message-row ${role}">
        <div class="message-meta">
          ${metaHtml}
        </div>
        ${contentHtml}
        ${renderUserImages(msg.images)}${renderUserRowChips(currentMessages, index)}
      </div>
    `;
  } else if (role === 'assistant') {
    let innerContent = '';

    if (msg.reasoning) {
      innerContent += `
        <div class="reasoning-block" id="reasoning-${msgId}">
            <div class="reasoning-header" data-action="chat.toggleReasoning">
            <span>${escapeHtml(t('thinking_process'))}</span>
          </div>
          <div class="reasoning-content markdown-body">
            ${renderMarkdown(msg.reasoning)}
          </div>
        </div>
      `;
    }

    // 检测子代理完成消息，使用 tool-call-container 风格渲染（类似 glob）
    const agentCompletePattern = /^[\s\S]*\[子代理\s+(\S+)\s+执行完成\]:[\s\S]*$/;
    const agentCompleteMatch = msg.content.match(agentCompletePattern);
    if (agentCompleteMatch) {
      const agentName = agentCompleteMatch[1];
      // 查找子代理对应的 agentId（使用前端的 allAgents 数组）
      const subAgent = allAgents.find(a => a.name === agentName);
      const subAgentId = subAgent ? subAgent.id : null;
      const clickAttr = subAgentId ? `data-action="chat.switchAgent" data-agent-id="${escapeHtml(subAgentId)}"` : '';
      const linkHtml = subAgentId
        ? `<div style="font-size:11px; color:var(--text-secondary); margin-left:4px; cursor:pointer;" ${clickAttr}>${escapeHtml(t('subagent_view_messages'))}</div>`
        : '';

      innerContent += `
          <div class="tool-call-container">
            <div class="tool-header">
              <span class="tool-header-name">${escapeHtml(t('subagent_done'))}</span>
            </div>
            <div class="tool-content">
              <div class="bash-command">【${escapeHtml(agentName)}】${escapeHtml(t('subagent_done'))}</div>
              ${linkHtml}
            </div>
          </div>
      `;
    } else if (getAssistantErrorMeta(msg)) {
      innerContent += renderAssistantErrorBlock(msg);
    } else {
      innerContent += `<div class="markdown-body">${renderAssistantMarkdown(msg.content)}</div>`;
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      const toolsHtml = msg.toolCalls.map(renderToolCallCardHtml).join('');
      innerContent += toolsHtml;
    }

    contentHtml = `<div class="message-content" id="${msgId}">${innerContent}</div>`;

  } else if (role === 'tool') {
    const toolCallId = msg.toolCallId;
    let toolName = null;
    let toolArgs = {};

    // 查找对应的工具调用（需要传入完整消息列表）
    return '';  // 这个需要在完整上下文中处理，暂时返回空
  }

  return `
    <div class="message-row ${role}">
      <div class="message-meta">
        ${metaHtml}
      </div>
      ${contentHtml}
      ${renderUserImages(msg.images)}
    </div>
  `;
}

function indexToolCalls(messages) {
  const calls = new Map();
  for (const message of messages) {
    for (const call of message.toolCalls || []) {
      if (!calls.has(call.id)) calls.set(call.id, call);
    }
  }
  return calls;
}

// 工具调用改写标注（ADR-0023）：display.rewrittenCall 携带原始调用快照。
// 改写发生在调用上——徽章挂在 assistant 调用块头部，卡片主体显示生效调用
// （历史即改写后），点击徽章展开原始请求。
function getRewrittenCall(display) {
  if (display && typeof display === 'object' && display.rewrittenCall
      && typeof display.rewrittenCall === 'object'
      && typeof display.rewrittenCall.name === 'string') {
    return display.rewrittenCall;
  }
  return null;
}

// 渲染期改写索引：callId → 原始调用快照。改写元数据随 tool 消息的 display 抵达，
// 而徽章挂在 assistant 调用块上——渲染入口先建索引供调用块反查。
let rewrittenByCallId = new Map();

function refreshRewriteIndex(messages) {
  rewrittenByCallId = new Map();
  for (const m of messages) {
    if (m && m.role === 'tool' && m.toolCallId) {
      const rw = getRewrittenCall(m.display);
      if (rw) rewrittenByCallId.set(m.toolCallId, rw);
    }
  }
}

function rewriteDetailId(callId) {
  return 'rw-call-' + String(callId).replace(/[^a-zA-Z0-9_-]/g, '_');
}

// 工具调用卡（单条 call）的完整 HTML。两处 assistant 行渲染分支共用同一实现，
// 避免卡片结构与改写标注的展开逻辑各写一份而漂移。
function renderToolCallCardHtml(call) {
  const displayName = getToolDisplayName(call.name);
  const template = getToolRenderTemplate(call.name);
  // 工具执行中进度（ticket 025）：callId 配对 + 进度数据经模板第三参传入
  const callIdAttr = call.id ? ` data-tool-call-id="${escapeHtml(String(call.id))}"` : '';
  const progressCtx = resolveToolProgressForCall(call);
  const rewritten = rewrittenByCallId.get(call.id) || null;
  const detailId = rewriteDetailId(call.id);
  const innerHtml = template.call
    ? applyTemplate(template.call, call.arguments, true, progressCtx)
    : renderJsonHighlight(call.arguments);

  return `
    <div class="tool-call-container"${callIdAttr}>
      <div class="tool-header">
        <span class="tool-header-name">${displayName}</span>
        ${renderRewriteBadge(detailId, rewritten)}
      </div>
      ${renderRewriteDetail(detailId, rewritten)}
      <div class="tool-content">${innerHtml}</div>
    </div>
  `;
}

// 结果消息晚于调用块到达（分批投递）时，向已渲染的调用卡补装徽章与明细（幂等）。
function retrofitRewriteBadgeOnCallBlock(toolCallId, rewritten) {
  const block = document.querySelector('.tool-call-container[data-tool-call-id="' + String(toolCallId) + '"]');
  if (!block || block.querySelector('.tool-rewrite-badge')) return;
  const header = block.querySelector('.tool-header');
  if (!header) return;
  const detailId = rewriteDetailId(toolCallId);
  header.insertAdjacentHTML('beforeend', renderRewriteBadge(detailId, rewritten));
  header.insertAdjacentHTML('afterend', renderRewriteDetail(detailId, rewritten));
}

function renderRewriteBadge(detailId, rewritten) {
  if (!rewritten) return '';
  return `<span class="tool-rewrite-badge" data-action="chat.toggleRewriteDetail" data-args='["${detailId}"]' title="${escapeHtml(t('tool_rewrite_original'))}">${escapeHtml(t('tool_rewritten'))}</span>`;
}

function renderRewriteDetail(detailId, rewritten) {
  if (!rewritten) return '';
  return `
    <div class="tool-rewrite-detail" id="${detailId}">
      <div class="tool-rewrite-detail-title">${escapeHtml(t('tool_rewrite_original'))}</div>
      <pre class="tool-rewrite-detail-args">${escapeHtml(rewritten.name)} ${escapeHtml(JSON.stringify(rewritten.arguments ?? {}, null, 2))}</pre>
    </div>`;
}

// 已收敛为模块级（全仓无其他消费面；展开状态切换经 chat.toggleRewriteDetail 动作）
const toggleRewriteDetail = function(id) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle('expanded');
};

// 聚合组展开/收起：head 与 body 同步 class，用户态记录到内存（跨全量渲染恢复）
function toggleErrorGroup(gid) {
  const head = document.getElementById(gid);
  if (!head) return;
  const body = head.parentElement && head.parentElement.querySelector('.error-group-body');
  const expanded = !head.classList.contains('expanded');
  head.classList.toggle('expanded', expanded);
  if (body) body.classList.toggle('expanded', expanded);
  const toggleLabel = head.querySelector('.error-group-toggle');
  if (toggleLabel) toggleLabel.textContent = t(expanded ? 'error_group_collapse' : 'error_group_expand');
  const firstIndex = parseInt(String(gid).replace('eg-', ''), 10);
  if (!isNaN(firstIndex)) _errorGroupUserState.set(firstIndex, expanded);
};

// 追加新消息（保持现有 DOM 状态）
function appendNewMessages(newMessages, startIndex) {
  // If the welcome page should be showing (process hidden + system-only
  // prefix), do a full render instead of appending rows that would all be hidden.
  // 欢迎态转发同样适用不变量：临时行可见时全量渲染的欢迎分支不会重建欢迎页
  // （见 renderChatEmptyState 的守卫），临时行保持在原处。
  if (shouldShowChatWelcome(currentMessages)) {
    render(currentMessages);
    return;
  }
  // 欢迎页边界升级全量：增量追加的前提是容器已呈现 [0, startIndex) 的历史
  // 行。上次渲染是欢迎页/空态（隐藏过程 + user/assistant 均无的系统前缀）
  // 时容器没有任何消息行，首条对话行到达后直接增量追加，[0, startIndex)
  // 的系统前缀永远不物化，且末尾签名被记成"完整已渲染"——之后显示过程切
  // 换（只切类）与同数据的全量 render（去重跳过）都无法恢复，滚到绝对顶
  // 部也看不到系统消息。optimistic echo 覆盖层不算历史行（全量重建重写
  // container 后由 reconcile 的 isConnected 清理兜底）。
  const hasHistoryRows = Array.from(container.querySelectorAll('.message-row'))
    .some(row => !_optimisticEchoRows.has(row));
  if (startIndex > 0 && !hasHistoryRows) {
    render(currentMessages);
    return;
  }
  // 聚合组影响：新增失败消息与相邻失败同 category（成组/入组）时，组结构
  // 无法增量 patch，升级全量渲染（签名去重 + 渲染分级兜底成本），并入组
  // 记 reveal 让该组当次渲染自动展开。
  if (newMessages.some((m, i) => m.role === 'assistant'
    && isErrorGroupAffected(currentMessages, startIndex + i))) {
    const { groups } = computeAssistantErrorGroups(currentMessages);
    for (const g of groups) {
      if (g.endIndex >= startIndex) _pendingErrorGroupReveal.add(g.startIndex);
    }
    render(currentMessages);
    return;
  }
  const shouldFollowAfterMutation = chatSurface.followLatestEnabled && isChatSurfaceActive();
  const chatViewportTopBefore = container.scrollTop;
  // 移除空状态
  const emptyState = container.querySelector('.empty-state');
  runWithSuppressedChatViewportObservers(() => {
    if (emptyState) emptyState.remove();
  });

  // 过程可见性与折叠消费 DOM 行下标；错误聚合后它不等于消息下标。
  const firstAppendedRowIndex = container.querySelectorAll('.message-row').length;
  const toolCallsById = newMessages.some(msg => msg.role === 'tool')
    ? indexToolCalls(currentMessages) : null;
  if (toolCallsById) refreshRewriteIndex(currentMessages);

  newMessages.forEach((msg, i) => {
    const index = startIndex + i;
    const msgId = `msg-${index}`;
    let html = '';

    if (msg.role === 'user' || msg.role === 'system' || msg.role === 'assistant') {
      html = renderMessage(msg, index);
      // 用户消息时间分隔线（message-timeline.js）：绝对索引对齐 currentMessages
      html = prependTimeSeparatorHtml(currentMessages, index, html);
    } else if (msg.role === 'tool') {
      // tool 需要特殊处理，查找对应的 toolCall
      let toolName = null;
      let toolArgs = {};
      const call = toolCallsById.get(msg.toolCallId);
      if (call) {
        toolName = call.name;
        toolArgs = call.arguments;
      }

      const { success, data } = parseToolResult(msg.content, msg.display);
      const displayName = getToolDisplayName(toolName);
      const template = getToolRenderTemplate(toolName);

      const bodyHtml = renderToolResultBody(toolName, template, data, success, toolArgs, index);

      html = `
        <div class="message-row ${msg.role}" data-tool-success="${success ? 'true' : 'false'}">
          <div class="message-meta">
            <div class="role-badge">${msg.role}</div>
            ${getMessageActionButtonsHtml(msg, index)}
          </div>
          <div class="message-content" id="${msgId}">
            <div class="tool-result-header">
              <span class="status-dot ${success ? 'success' : 'error'}"></span>
              <span class="tool-result-name">${displayName}</span>
            </div>
            <div class="tool-result-body">${bodyHtml}</div>
          </div>
          ${renderUserImages(msg.images)}
        </div>
      `;
    }

    // 追加到容器
    runWithSuppressedChatViewportObservers(() => {
      container.insertAdjacentHTML('beforeend', html);
      const appendedRow = container.lastElementChild;
      if (appendedRow) {
        // Pre-hide process elements in the new row before any layout
        var pEls = appendedRow.matches('.message-row.tool, .message-row.system')
          ? [appendedRow]
          : Array.from(appendedRow.querySelectorAll('.reasoning-block, .tool-call-container'));
        for (var pi = 0; pi < pEls.length; pi++) {
          pEls[pi].classList.add('process-hidden');
        }
        // 隐藏过程模式下空 assistant 行直接出生隐藏，不依赖后续尾部扫描
        markAssistantBirthProcessState(appendedRow);
        enhanceMathInElement(appendedRow);
        enhanceMarkdownTables(appendedRow);
        mountAssistantRichUi(appendedRow);
      }
    });
    // 改写快照随 tool 消息抵达：若对应调用块已在早前批次渲染，补装徽章（幂等）
    if (msg.role === 'tool' && msg.toolCallId) {
      const rw = getRewrittenCall(msg.display);
      if (rw) retrofitRewriteBadgeOnCallBlock(msg.toolCallId, rw);
    }
  });

  updateRollbackActionVisibility();
  // 先恢复过程可见性，再对新行做出生折叠：新行此刻仍带着插入时的
  // process-hidden 预隐藏（display:none，scrollHeight=0 不可测量），折叠
  // 扫描必须等 applyConversationProcessState 揭示之后才有效。顺序颠倒时
  // 长工具行/调用卡在全渲染分级（窗口化已禁用、后续扫描全部跳过）下
  // 永不折叠，直到用户切换隐藏/显示过程触发落地 settle。
  // fromIndex 让过程可见性同步走增量路径（只处理尾部新行）。
  applyConversationProcessState(container, firstAppendedRowIndex);
  applyCollapseLogic(container, firstAppendedRowIndex);
  restoreUserCollapseState(container);
  updateFollowLatestButton();
  if (typeof window.ensureChatRuntimeIndicator === 'function') window.ensureChatRuntimeIndicator(); // 桥接期：定义于 runtime-status
  notifyChatViewportMutation({
    reason: 'append',
    shouldFollow: shouldFollowAfterMutation,
    preserveTop: shouldFollowAfterMutation ? null : chatViewportTopBefore,
    allowChase: false,
    preferSmooth: false,
    forceSnap: false,
  });
  // 增量 DOM 变更完成后同步渲染签名：签名必须始终描述容器实际呈现的消息
  // 列表，否则「append 后回退到旧指纹」时 render() 的去重会误判"DOM 已是该
  // 状态"而跳过重建，回退后 UI 停留在幽灵消息（只有硬刷新才恢复）。
  setLastRenderedChatSig(buildChatRenderSignature(currentMessages));
  reconcileOptimisticUserEchoes(currentMessages);
}

// ── Optimistic user echo（仅 DOM 临时投影，不进入权威 transcript）────
// 临时行是它即将被替换成的那条正式 user 行的提前呈现：结构逐项对齐（徽标与
// 复制图标、Markdown 正文、图片缩略图、引用 chips、时间分隔线），不进入
// currentMessages 或消息版本对账。普通直投按正文与附件匹配；线程发送必须等
// commandId 与权威 inputReceipt 对上，防止相同正文的旧消息或其它输入确认这条
// 临时行。全量重建 / 会话切换由 isConnected 清理，失败或暂存由发送方显式取消。
let _optimisticEchoes = []; // { text, images, matchImages, fromIndex, el }
const _optimisticEchoRows = new WeakSet();

// ── 全量渲染 HTML 复用 ──────────────────────────────────────────
// 切换会话整段重建 DOM，同一会话来回切换时消息签名不变，marked /
// highlight.js 的整段构建（744 条实测 0.3~0.6s）没有变化却每次重做。
// 按会话上下文缓存构建结果与截断高亮数据（id 已固化在字符串里），渲染签名
// （含模板代次、工具配置）与渲染环境（语言、子代理列表）任一变即重建；
// 模板后到会改变模板代次 → 签名不同 → 缓存条目天然失效。容量与视图缓存同量级。
const _renderHtmlCache = new Map();
const MAX_CACHED_RENDER_HTML = 4;

function getRenderHtmlCacheKey(contextKey) {
  if (!contextKey) return '';
  const agents = Array.isArray(allAgents)
    ? allAgents.map(agent => `${agent?.id || ''}:${agent?.name || ''}`).join(',')
    : '';
  // 时间分隔线的文案带日期前缀，按「今天」判同天（formatChatTimestamp），跨日即失效。
  const today = new Date();
  const day = `${today.getFullYear()}-${today.getMonth()}-${today.getDate()}`;
  return `${contextKey}\u0001${getCurrentLanguage()}\u0001${hashChatSignaturePart(agents)}\u0001${day}`;
}

/**
 * 容器里此刻是否有可见的待确认临时行。欢迎页判定以它为准（见
 * isWelcomeTranscript / renderChatEmptyState）：临时行可见期间欢迎页必须让位，
 * 最后一条临时行被移除后立即恢复。
 *
 * 只认登记表 + DOM 连接状态，不认 DOM 类名：临时行与正式 user 行的类名完全
 * 相同（message-row user），任何类名约定都无法区分二者。已从容器摘除但尚未
 * 对账清理的残留登记也不算可见行。
 */
function hasVisibleOptimisticUserEcho() {
  return _optimisticEchoes.some(echo => !!echo.el?.isConnected);
}

/**
 * 最后一条临时行移除且会话仍是欢迎态时，把欢迎页放回容器。
 *
 * 临时行挂载时移走了 .empty-state，移除时容器只剩空壳——三条「会话仍为欢迎态」
 * 的渲染入口（render 欢迎分支 / appendNewMessages 欢迎态转发 / app-ui 空会话
 * 分支的裸调）不会为一次「没有消息变化」的移除自动重画。移除是唯一的驱动点：
 * 在移除处判定，保证不变量「欢迎页显示 ⟺ 欢迎态且无可见临时行」双向成立。
 *
 * 只补叫 renderChatEmptyState（内容级去重；容器里已有 .empty-state 时零重建），
 * 不碰消息行、不动签名——容器此刻没有任何历史行，签名本来就是空的。
 */
function restoreWelcomeAfterEchoRemoval(transcript = currentMessages) {
  if (hasVisibleOptimisticUserEcho()) return;
  // 与挂载前提对称：临时行只在聊天表面挂载，移除后的恢复也只在聊天表面进行。
  // 切到工作空间首页时 #chat-container 正承载首页 DOM，此时补画欢迎页会把首页
  // 冲掉；下次回到聊天表面由 renderCurrentMainView 正常决定视图。
  if (!isChatSurfaceActive()) return;
  if (!isWelcomeTranscript(transcript)) return;
  renderChatEmptyState();
}

// 线程临时行的有界生命周期（仅 requireCommandIdentity 的临时行，自命令 ID 绑定起）。
//
// 临时行代表「一条即将成为用户消息的线程命令」。命令是否还能成为消息，以
// Viewer 队列为事实源：
//   - 命令在队列里等待（未被领取）且运行时在执行 → 排在当前轮次之后，由既有
//     排队气泡呈现，临时行让位；
//   - 命令在队列里等待且运行时空闲 → 领取在途（线程命令一律先入 Viewer 队列
//     再被领取），临时行继续代表这条命令，它的排队气泡由队列投影按命令 ID
//     压住（threadEchoRepresentsCommand）。否则领取稍慢时，同一条输入会先成
//     消息行、再变气泡、又变回消息行；
//   - 命令被运行时领取（inputLease）→ 准入进行中，临时行保留；
//   - 命令离开队列 → 已被运行时持久确认，用户消息要等 onAdmitted 上报与
//     CallStart 钩子跑完才推送。这一段里命令「不在队列、不在消息里」是合法的。
// 宽限期过后消息仍未到达，说明这一轮在推送之前就已结束（准入期间停止、钩子
// 抛错、准入被拒），命令不会再成为消息：临时行必须移除，不能冒充已发生的对话。
// 宽限期只覆盖这段不可见窗口（典型 <1s，尾部数秒）；正常路径下消息到达即由
// 对账替换，超时不触发。直投回显沿用引入前的行为，不在此规则内。
const THREAD_ECHO_GRACE_MS = 8000;

function isBoundThreadEcho(echo) {
  return echo.requireCommandIdentity && typeof echo.commandId === 'string' && echo.commandId.length > 0;
}

/**
 * 最近一次队列观察（按运行时）。SSE 事件与 HTTP 轮询两条队列同步路径共同
 * 写入，「命令是否仍被运行时持有」以此为准。不能只读 SSE 事件缓存：事件通道
 * 断开后缓存停在最后一帧，轮询拿到的新快照必须能取代它，否则已作废的命令
 * 会被一帧陈旧的「已领取」永久续期。
 */
const _threadQueueObservations = new Map(); // runtimeId -> items

function threadQueueEntry(echo, items) {
  if (!Array.isArray(items)) return null;
  return items.find(item => item?.commandIdentity?.commandId === echo.commandId) || null;
}

/** 最近一次队列观察是否仍把这条命令记为「已被运行时领取」。 */
function isThreadEchoHeld(echo) {
  return !!threadQueueEntry(echo, _threadQueueObservations.get(echo.runtimeId))?.inputLease;
}

/** 这个元素所属的临时行（正式消息行的元素返回 null）。 */
function findOptimisticEchoForElement(el) {
  const row = el?.closest?.('.message-row');
  if (!row || !_optimisticEchoRows.has(row)) return null;
  return _optimisticEchoes.find(echo => echo.el === row) || null;
}

/** 前端此刻是否认为这个运行时在执行（与发送时判断回显前提同一个来源）。 */
function isRuntimeBelievedCalling(runtimeId) {
  return !!runtimeId && typeof window.isRuntimeCalling === 'function' && !!window.isRuntimeCalling(runtimeId);
}

/** 让输入面的队列投影按最新快照重画（事件通道在线时读缓存，零请求）。 */
function requestQueueProjection(runtimeId) {
  if (typeof window._syncPersistentInputUi !== 'function') return;
  // 既有同步路径自吞瞬时错误；这次重画只是提前，下一轮同步会再推导一遍。
  Promise.resolve(window._syncPersistentInputUi(runtimeId)).catch(() => {});
}

/**
 * 裁决一条已绑定的线程临时行。snapshot 是这条命令所在运行时的一份队列快照：
 *   - 快照里已没有这条命令 → 已被运行时持久确认，等权威消息替换；
 *   - 被运行时领取（inputLease）→ 准入进行中，续期；
 *   - 等待领取且运行时在执行 → 让位给排队气泡；
 *   - 等待领取且运行时空闲 → 领取在途，临时行继续代表这条命令并压住它的气泡。
 * inQueuePass：裁决发生在队列同步过程内，同一轮同步紧接着就会重画气泡，
 * 此时移除临时行不必再触发一次队列投影。
 */
function judgeThreadEcho(echo, snapshot, inQueuePass = false) {
  const entry = threadQueueEntry(echo, snapshot);
  if (!entry) {
    echo.holdsQueueBubble = false;
    return;
  }
  if (entry.inputLease) {
    echo.holdsQueueBubble = false;
    refreshThreadEchoGrace(echo);
    return;
  }
  if (isRuntimeBelievedCalling(echo.runtimeId)) {
    removeOptimisticEcho(echo, { inQueuePass });
    return;
  }
  echo.holdsQueueBubble = true;
}

/** 临时行的唯一移除路径：DOM（含预渲染的分隔线）、登记与宽限计时一并清理。 */
function removeOptimisticEcho(echo, { inQueuePass = false, restoreWelcome = true, transcript = null } = {}) {
  clearTimeout(echo.orphanTimer);
  echo.orphanTimer = null;
  if (echo.sepEl?.isConnected) echo.sepEl.remove();
  echo.sepEl = null;
  if (echo.el?.isConnected) echo.el.remove();
  echo.el = null;
  _optimisticEchoes = _optimisticEchoes.filter(item => item !== echo && item.el);
  if (_optimisticEchoes.length === 0) _optimisticEchoContextKey = '';
  // 这条命令的排队气泡一直被临时行压着：临时行不是在队列同步过程内移除的
  // 时候，让队列投影按最新快照重画——命令若仍在等待，气泡随即回来。
  if (echo.holdsQueueBubble && !inQueuePass) requestQueueProjection(echo.runtimeId);
  // 移除是欢迎页恢复的唯一驱动点（见 restoreWelcomeAfterEchoRemoval）：四条
  // 移除入口（发送失败/被拒、仅暂存、让位排队气泡、宽限期到期）都经过这里，
  // 不必各自补恢复逻辑；非欢迎态会话里这里不做事。
  // 另有三处显式 opt-out（restoreWelcome: false）见各调用点：挂载失败回滚（自己
  // 把摘下的占位插回原位，这里再重建会留下两个 .empty-state）、reconcile 的
  // isConnected 清理与会话切换清理（后面紧接一次决定整个视图的渲染）。
  // transcript：欢迎态按「本次对账实际依据的消息列表」判定，不取全局
  // currentMessages。对账入口是公开契约（含 app-main 桥接的 reconcile(messages)），
  // 调用方传入的列表可以比全局新：首条权威消息撤掉临时行的同一刻，若按仍是
  // 空的 currentMessages 判定，会把欢迎页补画出来。
  if (restoreWelcome) restoreWelcomeAfterEchoRemoval(transcript || currentMessages);
}

function refreshThreadEchoGrace(echo) {
  clearTimeout(echo.orphanTimer);
  echo.orphanTimer = setTimeout(() => expireThreadEcho(echo), THREAD_ECHO_GRACE_MS);
}

function expireThreadEcho(echo) {
  echo.orphanTimer = null;
  if (!_optimisticEchoes.includes(echo)) return;
  reconcileOptimisticUserEchoes(currentMessages);
  if (!_optimisticEchoes.includes(echo)) return;
  // 仍被运行时持有（如准入被拒后延迟、等待用户决定）：这条命令还没终结。
  if (isThreadEchoHeld(echo)) refreshThreadEchoGrace(echo);
  else removeOptimisticEcho(echo);
}

/**
 * 临时行只是提前呈现，呈现失败不得进入调用方的提交链路：线程路径在提交请求
 * 之前调用本函数，异常若向外抛，提交链会把这次发送按「已发出但结果未知」收尾
 * （草稿不还原、引用不归还，而请求并未发出）。失败时清掉半成品、把聊天区恢复
 * 到调用前的样子并记录，返回 null——调用方的行为与回显引入前一致。
 */
function pushOptimisticUserEcho(options) {
  // 半成品登记：挂载过程任何一步抛错时，据此清掉已进 DOM 的节点。
  const pending = {};
  try {
    const echo = mountOptimisticUserEcho(options, pending);
    return echo ? echo.cancel : null;
  } catch (e) {
    // 回滚恢复欢迎页走「把挂载时摘下的占位插回原位」这一条路，不让移除路径
    // 再重建欢迎页（那会在占位插回之后留下第二个 .empty-state）。
    if (pending.echo) removeOptimisticEcho(pending.echo, { restoreWelcome: false });
    // 空会话占位在插入行之前被移除：行没画出来时放回原位。
    if (pending.emptyState && !pending.emptyState.isConnected) {
      pending.emptyParent.insertBefore(pending.emptyState, pending.emptyNextSibling);
    }
    // 占位本来就不存在时（挂载前容器里没有欢迎页）欢迎态下补画一次；占位已
    // 插回时 renderChatEmptyState 的内容级去重直接返回，两类路径都只留一个
    // 欢迎页元素，也不留半成品节点。
    restoreWelcomeAfterEchoRemoval();
    console.error('临时消息行呈现失败，按原有方式继续发送:', e);
    return null;
  }
}

function mountOptimisticUserEcho({ text, images, matchImages = images, skillActivations, sessionReferences, topicReferences, fileReferences, fromIndex = currentMessages.length, requireCommandIdentity = false, runtimeId } = {}, pending) {
  if (!isChatSurfaceActive() || !container) return null;
  const echoText = (typeof text === 'string' && text.length > 0) ? text : ' ';
  const safeImages = Array.isArray(images) ? images : [];
  const safeMatchImages = Array.isArray(matchImages) ? matchImages : safeImages;
  const row = document.createElement('div');
  row.className = 'message-row user';
  _optimisticEchoRows.add(row);
  // meta 行与正式 user 行同一形态：徽标 + 默认可见的复制图标。「编辑此轮」不画：
  // 它按 transcript 下标回退，临时行没有权威下标（运行时执行中的正式行也没有）。
  row.innerHTML =
    '<div class="message-meta"><div class="role-badge">user</div>' + messageCopyActionHtml('') + '</div>'
    + '<div class="message-content markdown-body">' + renderMarkdown(echoText, { fileLinks: true }) + '</div>'
    + renderUserImages(safeImages)
    // 顺序与正式行一致：技能 → 会话引用 → 主题引用 → 文件引用。
    + renderSkillChips(skillActivations)
    + renderSessionReferenceChips(sessionReferences)
    + renderTopicReferenceChips(topicReferences)
    + renderFileReferenceChips(fileReferences);
  // 时间分隔线预渲染（message-timeline.js）：回显气泡上屏的同时出线，消除
  // "消息先出现、分隔线随真实消息回流才插入把内容往下搓一下"的滞后跳动。
  // 本地时钟近似 + 保守余量（resolveEchoTimeSeparator）；真实行的分隔线落地后，
  // 预渲染元素随回显气泡一并移除。
  let separatorEl = null;
  const echoTs = resolveEchoTimeSeparator(currentMessages, Date.now());
  if (echoTs !== null) {
    const holder = document.createElement('div');
    holder.innerHTML = renderTimeSeparatorHtml(echoTs, 'time-separator--echo');
    separatorEl = holder.firstElementChild;
  }
  const echo = { text: echoText, images: safeImages, matchImages: safeMatchImages, fromIndex, el: row, sepEl: separatorEl,
    requireCommandIdentity, commandId: null, runtimeId: typeof runtimeId === 'string' ? runtimeId : '',
    holdsQueueBubble: false, cancel: null };
  // 先登记后插入：插入之后的任何一步抛错，pushOptimisticUserEcho 都能据此清掉半成品。
  pending.echo = echo;
  runWithSuppressedChatViewportObservers(() => {
    const emptyState = container.querySelector('.empty-state');
    if (emptyState) {
      pending.emptyState = emptyState;
      pending.emptyParent = emptyState.parentNode;
      pending.emptyNextSibling = emptyState.nextSibling;
      emptyState.remove();
    }
    if (separatorEl) container.appendChild(separatorEl);
    container.appendChild(row);
    enhanceMathInElement(row);
    enhanceMarkdownTables(row);
  });
  _optimisticEchoes.push(echo);
  _optimisticEchoContextKey = getChatScrollContextKey() || '';
  const cancel = () => removeOptimisticEcho(echo);
  cancel.bindCommandId = commandId => {
    echo.commandId = typeof commandId === 'string' && commandId ? commandId : null;
    if (!echo.commandId) {
      cancel();
      return;
    }
    // 自此处起临时行进入有界生命周期；回执返回前已到达的队列观察按同一规则裁决。
    refreshThreadEchoGrace(echo);
    judgeThreadEcho(echo, _threadQueueObservations.get(echo.runtimeId));
    // 回执返回前到达的队列帧还不知道这条命令归谁，可能已经把它画成气泡。
    if (_optimisticEchoes.includes(echo) && echo.holdsQueueBubble) requestQueueProjection(echo.runtimeId);
    reconcileOptimisticUserEchoes(currentMessages);
  };
  cancel.markQueued = () => removeOptimisticEcho(echo);
  echo.cancel = cancel;
  if (!requireCommandIdentity || echo.commandId) reconcileOptimisticUserEchoes(currentMessages);
  updateFollowLatestButton();
  notifyChatViewportMutation({
    reason: 'append',
    shouldFollow: chatSurface.followLatestEnabled && isChatSurfaceActive(),
    preserveTop: null,
    allowChase: false,
    preferSmooth: false,
    forceSnap: false,
  });
  return echo;
}

/**
 * 队列快照对线程临时行的裁决（SSE 事件与 HTTP 轮询两条队列同步路径共用）：先把
 * 这份快照记为该运行时最近一次的队列观察，再逐条裁决已绑定的临时行（规则见
 * judgeThreadEcho）。调用方都在裁决之后才推导排队气泡，所以让位与压住在同一轮
 * 同步里就位。未绑定命令 ID 的临时行由发送方管理，不在此裁决。
 */
function reconcileOptimisticThreadQueue(items, runtimeId) {
  const incoming = Array.isArray(items) ? items : null;
  if (!incoming) return;
  if (typeof runtimeId === 'string' && runtimeId) {
    _threadQueueObservations.set(runtimeId, incoming);
  }
  for (const echo of [..._optimisticEchoes]) {
    if (!isBoundThreadEcho(echo)) continue;
    // 线程 head 在点击与投递之间推进时，命令可能落在另一个运行时的队列里：
    // 临时行跟随持有这条命令的运行时，之后按它最近一次的观察判断是否仍被持有。
    if (runtimeId && echo.runtimeId !== runtimeId && threadQueueEntry(echo, incoming)) {
      echo.runtimeId = runtimeId;
    }
    // 只用这条命令所在运行时的快照裁决；没有运行时 ID 时只认快照里找得到的命令。
    const ownSnapshot = runtimeId ? echo.runtimeId === runtimeId : !!threadQueueEntry(echo, incoming);
    if (ownSnapshot) judgeThreadEcho(echo, incoming, true);
  }
}

/**
 * 这条线程命令此刻是否由临时消息行呈现（按命令 ID 精确匹配）。队列投影据此
 * 不把同一条命令再画成排队气泡；直投回显不绑定命令 ID，不在此列。
 */
function threadEchoRepresentsCommand(commandId) {
  if (typeof commandId !== 'string' || !commandId) return false;
  return _optimisticEchoes.some(echo => isBoundThreadEcho(echo) && echo.commandId === commandId);
}

function reconcileOptimisticUserEchoes(messages) {
  if (_optimisticEchoes.length === 0) return;
  // 全量重建后会话 DOM 已被重写，失效记录随 isConnected 清理。这条路径不补画
  // 欢迎页：容器刚被重建，视图由调用方的渲染决定（且有历史行时补画会盖掉正文）。
  for (const echo of [..._optimisticEchoes]) {
    if (!echo.el || !echo.el.isConnected) removeOptimisticEcho(echo, { restoreWelcome: false });
  }
  if (_optimisticEchoes.length === 0) return;
  const transcript = Array.isArray(messages) ? messages : [];
  const consumed = new Set();
  for (const echo of [..._optimisticEchoes]) {
    for (let i = echo.fromIndex; i < transcript.length; i++) {
      if (consumed.has(i)) continue;
      const message = transcript[i];
      const matches = echo.requireCommandIdentity
        ? !!echo.commandId && message?.role === 'user'
          && (message.inputReceipt?.commandId === echo.commandId || message.source === 'thread' && message.sourceRef === echo.commandId)
        : (() => {
            const imagePaths = images => (images || []).map(image => image.path || image.url || '');
            return message?.role === 'user' && message.content === echo.text
              && JSON.stringify(imagePaths(message.images)) === JSON.stringify(imagePaths(echo.matchImages));
          })();
      if (matches) {
        consumed.add(i);
        removeOptimisticEcho(echo, { transcript });
        break;
      }
    }
  }
  // 会话标注：增量追加后重放高亮（无标注时零成本；rAF 去抖）
  if (window.ClawAnnotations) window.ClawAnnotations.scheduleReplay();
}

// 更新最后一条消息
function syncMessageImages(row, images) {
  const hasImages = Array.isArray(images) && images.length > 0;
  const existingImages = row.querySelector('.message-images');
  if (!hasImages) {
    existingImages?.remove();
    return;
  }
  const imagesHtml = renderUserImages(images);
  if (existingImages) {
    existingImages.outerHTML = imagesHtml;
    return;
  }
  row.querySelector('.message-content')?.insertAdjacentHTML('afterend', imagesHtml);
}

function updateLastMessage(msg) {
  // If the welcome page should be showing, do a full render instead of
  // patching a DOM row that doesn't exist.
  if (shouldShowChatWelcome(currentMessages)) {
    render(currentMessages);
    return;
  }
  const shouldFollowAfterMutation = chatSurface.followLatestEnabled && isChatSurfaceActive();
  const chatViewportTopBefore = container.scrollTop;
  const lastIndex = currentMessages.length - 1;

  // 失败终态落入聚合组时，单行 patch 会破坏组视图，升级全量渲染
  if (msg.role === 'assistant' && getAssistantErrorMeta(msg)
    && isErrorGroupAffected(currentMessages, lastIndex)) {
    const { groups } = computeAssistantErrorGroups(currentMessages);
    for (const g of groups) {
      if (lastIndex >= g.startIndex && lastIndex <= g.endIndex) {
        _pendingErrorGroupReveal.add(g.startIndex);
      }
    }
    render(currentMessages);
    return;
  }

  const msgId = `msg-${lastIndex}`;
  let lastRow = container.querySelector('#' + msgId)?.closest('.message-row');
  if (!lastRow) {
    window.renderCurrentMainView();
    return;
  }
  const lastRowIndex = Array.from(container.querySelectorAll('.message-row')).indexOf(lastRow);

  if (msg.role === 'tool') {
    // tool 消息更新：重建 tool-result-body
    const toolCallId = msg.toolCallId;
    let toolName = null;
    let toolArgs = {};

    for (const m of currentMessages) {
      if (m.toolCalls) {
        const found = m.toolCalls.find(c => c.id === toolCallId);
        if (found) {
          toolName = found.name;
          toolArgs = found.arguments;
          break;
        }
      }
    }

    const { success, data } = parseToolResult(msg.content, msg.display);
    const displayName = getToolDisplayName(toolName);
    const template = getToolRenderTemplate(toolName);

    const bodyHtml = renderToolResultBody(toolName, template, data, success, toolArgs, lastIndex);

    const toolResultBody = lastRow.querySelector('.tool-result-body');
    if (toolResultBody) {
      runWithSuppressedChatViewportObservers(() => {
        toolResultBody.innerHTML = bodyHtml;
      });
    }
    lastRow.dataset.toolSuccess = success ? 'true' : 'false';
    enhanceMathInElement(lastRow);
    // 结果在位更新时同样确保调用块徽章已装（幂等）
    if (msg.toolCallId) {
      const rw = getRewrittenCall(msg.display);
      if (rw) retrofitRewriteBadgeOnCallBlock(msg.toolCallId, rw);
    }
  } else if (msg.role === 'assistant') {
    // 流式更新：默认只重建正文 markdown；消息在行出生后才长出的结构
    // （toolCalls / reasoning）需要整行重建，否则调用卡与思考块永远
    // 不进 DOM —— 显示过程模式下丢过程内容，隐藏过程模式下空行状态
    // 与消息实态脱节。
    const callCountInRow = lastRow.querySelectorAll('.tool-call-container').length;
    // 错误终态变化（流式正文 → execution 盖戳抵达）也走整行重建：重建经
    // renderMessage 单入口，红框判定不会因 patch 路径绕过。
    const errorStateMismatch = !!lastRow.querySelector('.tool-error') !== !!getAssistantErrorMeta(msg);
    // 计时元信息在请求完成后才随消息抵达：末行 patch 路径只重建正文，需升级整行重建
    const timingMetaMismatch = hasMessageTiming(msg) !== !!lastRow.querySelector('.message-timing');
    const needsStructuralRebuild =
      (Array.isArray(msg.toolCalls) ? msg.toolCalls.length : 0) !== callCountInRow
      || (!!msg.reasoning && !lastRow.querySelector('.reasoning-block'))
      || errorStateMismatch
      || timingMetaMismatch;
    if (needsStructuralRebuild) {
      runWithSuppressedChatViewportObservers(() => {
        lastRow.insertAdjacentHTML('beforebegin', renderMessage(msg, lastIndex));
        lastRow.remove();
      });
      lastRow = container.querySelector('#' + msgId).closest('.message-row');
      const pEls = lastRow.querySelectorAll('.reasoning-block, .tool-call-container');
      for (let pi = 0; pi < pEls.length; pi++) pEls[pi].classList.add('process-hidden');
      markAssistantBirthProcessState(lastRow);
      enhanceMathInElement(lastRow);
      enhanceMarkdownTables(lastRow);
    } else {
      const contentEl = lastRow.querySelector('.markdown-body:not(.reasoning-content)');
      if (contentEl) {
        runWithSuppressedChatViewportObservers(() => {
          updateAssistantRichUiBody(contentEl, renderAssistantMarkdown(msg.content || ''));
        });
      }
      enhanceMathInElement(lastRow);
      enhanceMarkdownTables(lastRow);
    }
    runWithSuppressedChatViewportObservers(() => mountAssistantRichUi(lastRow));
  } else {
    enhanceMathInElement(lastRow);
  }

  syncMessageImages(lastRow, msg.images);
  updateRollbackActionVisibility();
  // 末行内容被整体替换（innerHTML 级 patch），rowCache 中该行的 els
  // 引用已过期；按实际 DOM 行下标让增量路径重建末行缓存。
  applyConversationProcessState(container, lastRowIndex);
  // 工具结果体重建后高度可能首次越过折叠阈值，重测末行折叠态（全渲染
  // 分级下没有后续扫描兜底）；cv-hidden / 隐藏态行由 computeRowCollapsePlan
  // 早退守卫，不会强制布局。
  if (msg.role === 'tool') syncRowCollapseState(lastRow);
  restoreUserCollapseState(container);
  updateFollowLatestButton();
  if (typeof window.ensureChatRuntimeIndicator === 'function') window.ensureChatRuntimeIndicator(); // 桥接期：定义于 runtime-status
  notifyChatViewportMutation({
    reason: 'patch-last',
    shouldFollow: shouldFollowAfterMutation,
    preserveTop: shouldFollowAfterMutation ? null : chatViewportTopBefore,
    allowChase: false,
    preferSmooth: false,
    forceSnap: false,
  });
  // 同 appendNewMessages：末行在位 patch 后同步渲染签名，保持签名与 DOM
  // 实态一致（防回退指纹碰撞导致 render() 去重误跳过重建）。
  setLastRenderedChatSig(buildChatRenderSignature(currentMessages));
  // 会话标注：末行 patch 后重放高亮（流式更新高频，rAF 去抖 + 空列表早退）
  if (window.ClawAnnotations) window.ClawAnnotations.scheduleReplay();
}

function getCollapseThresholdForRow(row) {
  if (row.classList.contains('assistant')) {
    const callCardCount = row.querySelectorAll('.tool-call-container').length;
    if (callCardCount > 0) {
      // 与工具结果的 160px 内容基准对齐，并补偿每张调用卡自身约 68px
      // 的 header、padding、margin 与边框，避免卡片外壳挤占可见内容额度。
      return 160 + callCardCount * 68;
    }
    // 纯文本 assistant 行只用此阈值决定手动折叠按钮，不自动折叠。
    return 220;
  }
  return 160;
}

// 新插入 / 重建的 assistant 行在隐藏过程模式下的出生态：过程子元素已由
// 调用方预隐藏（process-hidden），正文为空时行直接出生隐藏（process-
// hidden-empty）。空行隐藏此前只依赖 syncAssistantProcessOnlyRows 的尾部
// 扫描补判，任何一次行索引错位都会让空行以「只剩 assistant 徽标」的形态
// 泄漏到界面上；出生态直接定死，尾部扫描只负责流式补文后的反向揭示。
// 判定口径与 syncAssistantProcessOnlyRows 一致：markdown 正文有字才算
// 可见，reasoning / 调用卡是过程元素不算，其余子元素（如 .tool-error）
// 按可见处理。
function markAssistantBirthProcessState(row) {
  if (!row || !row.classList.contains('assistant') || chatSurface.showChatProcess) return;
  const content = row.querySelector('.message-content');
  if (!content) return;
  const hasVisibleChild = Array.from(content.children).some((child) => {
    if (child.classList.contains('markdown-body')) {
      return String(child.textContent || '').trim().length > 0;
    }
    if (child.classList.contains('reasoning-block')
      || child.classList.contains('tool-call-container')) {
      return false;
    }
    return true;
  });
  row.classList.toggle('process-hidden-empty', !hasVisibleChild);
}

// Phase 1 of the collapse sync: all READS (geometry + state) needed to know
// what a row's collapse state should be. Returns null when the row must be
// left alone (windowing far rows), or a plan for applyRowCollapsePlan.
// Splitting reads from writes lets settleAllRowCollapseStates batch a whole
// session (read pass then write pass): under the full-render tier any
// read-write interleaving on a 50K-node laid-out tree forces a 100ms+
// synchronous reflow per write.
function computeRowCollapsePlan(row) {
  const el = row.querySelector('.message-content');
  if (!el) return null;

  if (row.classList.contains('process-hidden') || row.classList.contains('process-hidden-empty')) {
    return { kind: 'reveal' };
  }

  // Skip rows with process-hidden children (far from viewport in windowing mode)
  // scrollHeight is unreliable for these rows
  if (row.querySelector('.process-hidden') &&
      (row.classList.contains('tool') || row.classList.contains('system'))) return null;

  // Skip cv-hidden rows — reading scrollHeight forces layout of the
  // content-visibility:hidden subtree, triggering Chromium perf warnings
  if (row.classList.contains('process-cv-hidden')) return null;
  if (row.querySelector('.process-cv-hidden')) return null;

  const collapseThreshold = getCollapseThresholdForRow(row);
  const isCollapsible = el.scrollHeight > collapseThreshold;
  const isSystem = row.classList.contains('system');
  // 长工具结果与含调用卡的 assistant 行一律默认折叠（用户可展开并记忆
  // 偏好）；纯文本 assistant 行保持仅提供手动折叠按钮、不自动折叠的既有
  // 行为。调用卡不单独折叠——折叠控件只在行级（块外），与工具结果一致。
  const isToolRow = row.classList.contains('tool');
  const hasCallCards = !isToolRow && !!row.querySelector('.tool-call-container');
  const shouldCollapse = isCollapsible && (isSystem || isToolRow || hasCallCards);

  // Check if user has manually toggled this row — respect their choice
  var msgId = el.id || '';
  var msgIndex = parseInt(msgId.replace('msg-', ''), 10);
  var userExpanded = !isNaN(msgIndex) && chatSurface._userExpandedMsgs.has(msgIndex);
  var userCollapsed = !isNaN(msgIndex) && chatSurface._userCollapsedMsgs.has(msgIndex);

  return { kind: 'apply', isCollapsible, userExpanded, userCollapsed, shouldCollapse };
}

// Phase 2 of the collapse sync: all WRITES. Every write is diff-guarded —
// re-syncing an already-settled row performs zero mutations, so scanning it
// again during scrolling cannot dirty the layout tree.
function applyRowCollapsePlan(row, plan) {
  const el = row.querySelector('.message-content');
  if (!el) return;

  if (plan.kind === 'reveal') {
    el.classList.remove('collapsed');
    const bar = row.querySelector('.expand-toggle-bar');
    if (bar) bar.remove();
    return;
  }

  if (!plan.isCollapsible) {
    el.classList.remove('collapsed');
    const bar = row.querySelector('.expand-toggle-bar');
    if (bar) bar.remove();
    return;
  }

  // Apply collapse state: user preference takes priority over auto-collapse.
  // All four branches fall through to the button creation code below — the
  // toggle button must persist for any collapsible message so the user can
  // reverse their choice. Previously the userExpanded/userCollapsed branches
  // removed the button and returned early, causing the button to vanish on
  // the next poll cycle.
  if (plan.userExpanded) {
    el.classList.remove('collapsed');
  } else if (plan.userCollapsed) {
    el.classList.add('collapsed');
  } else if (plan.shouldCollapse) {
    el.classList.add('collapsed');
  } else {
    el.classList.remove('collapsed');
  }

  let nextBtnBar = row.querySelector('.expand-toggle-bar');
  if (!nextBtnBar) {
    nextBtnBar = document.createElement('div');
    nextBtnBar.className = 'expand-toggle-bar';
    row.appendChild(nextBtnBar);
  }

  // innerHTML is the one write that always reparses even when identical —
  // guard it by comparing the rendered label and state class, or every settle
  // scan re-dirties the layout tree for every collapsible row it touches.
  const isCollapsed = el.classList.contains('collapsed');
  const desiredLabel = getToggleButtonLabel(isCollapsed);
  const desiredCls = isCollapsed ? 'is-collapsed' : 'is-expanded';
  const btn = nextBtnBar.querySelector('.expand-toggle-btn');
  if (!btn || btn.textContent !== desiredLabel || !btn.classList.contains(desiredCls)) {
    nextBtnBar.innerHTML = '<button class="expand-toggle-btn ' + desiredCls + '" data-action="chat.toggleMessage">' + desiredLabel + '</button>';
  }
}

function syncRowCollapseState(row) {
  const plan = computeRowCollapsePlan(row);
  if (plan) applyRowCollapsePlan(row, plan);
}

// Whole-session landing settle for the full-render tier: compute every row's
// plan first (reads only, one layout flush total), then apply all writes in
// one batch. After this, scrolling never finds unsettled rows, so the
// scroll-time settle scans are pure reads on a clean layout tree.
function settleAllRowCollapseStates(root) {
  const rows = root.querySelectorAll('.message-row');
  const pending = [];
  rows.forEach(function (row) {
    const plan = computeRowCollapsePlan(row);
    if (plan) pending.push([row, plan]);
  });
  pending.forEach(function (entry) {
    applyRowCollapsePlan(entry[0], entry[1]);
  });
}

function syncCollapseStates(containerElement, startIndex = 0) {
  const rows = containerElement.querySelectorAll('.message-row');
  rows.forEach((row, idx) => {
    if (idx < startIndex) return;
    syncRowCollapseState(row);
  });
}

// 应用折叠逻辑（只处理指定索引后的消息）
function applyCollapseLogic(containerElement, startIndex = 0) {
  syncCollapseStates(containerElement, startIndex);
}

// Re-apply user's explicit expand/collapse choices after a full re-render.
// Runs AFTER syncCollapseStates + applyConversationProcessState so user
// preferences take final precedence over auto-collapse rules.
function restoreUserCollapseState(root) {
  // Reasoning blocks: restore expanded state
  chatSurface._userExpandedReasoning.forEach(function (index) {
    let el = document.getElementById('reasoning-msg-' + index);
    if (el) el.classList.add('expanded');
  });

  // Messages the user explicitly expanded (override auto-collapse)
  chatSurface._userExpandedMsgs.forEach(function (index) {
    let el = document.getElementById('msg-' + index);
    if (!el) return;
    let row = el.closest('.message-row');
    if (row && (row.classList.contains('process-hidden') || row.classList.contains('process-hidden-empty'))) return;
    el.classList.remove('collapsed');
    let btn = row && row.querySelector('.expand-toggle-btn');
    if (btn) {
      btn.innerHTML = getToggleButtonLabel(false);
      btn.className = 'expand-toggle-btn is-expanded';
    }
  });

  // Messages the user explicitly collapsed
  chatSurface._userCollapsedMsgs.forEach(function (index) {
    let el = document.getElementById('msg-' + index);
    if (!el) return;
    let row = el.closest('.message-row');
    if (row && (row.classList.contains('process-hidden') || row.classList.contains('process-hidden-empty'))) return;
    el.classList.add('collapsed');
    let btn = row && row.querySelector('.expand-toggle-btn');
    if (btn) {
      btn.innerHTML = getToggleButtonLabel(true);
      btn.className = 'expand-toggle-btn is-collapsed';
    }
  });
}

function render(messages, { followNewBaseline = false } = {}) {
  const contentRoot = document.getElementById('chat-container');
  const contextKey = getChatScrollContextKey() || '';
  if (_optimisticEchoes.length && contextKey !== _optimisticEchoContextKey) {
    // 会话切换清理：这里不做欢迎页恢复——紧随其后的渲染会决定整个视图，
    // 中途补画旧会话的欢迎页只是白写一次 innerHTML。
    for (const echo of [..._optimisticEchoes]) removeOptimisticEcho(echo, { restoreWelcome: false });
    _optimisticEchoContextKey = contextKey;
  }
  // A full render can arrive through message-sync or polling without using the
  // incremental append path. Reconcile against the authoritative transcript
  // before its render-signature fast path so the temporary row cannot linger.
  reconcileOptimisticUserEchoes(messages);
  if (contentRoot && contentRoot.dataset.fileLinksBound !== 'true') {
    contentRoot.dataset.fileLinksBound = 'true';
    contentRoot.addEventListener('click', (event) => {
      const link = event.target?.closest?.('a[data-file-link="true"]');
      if (link) {
        event.preventDefault();
        const view = window.getCurrentSessionViewIdentity?.();
        if (!view?.agentId || !view?.sessionId) return;
        const line = Number(link.dataset.fileLine);
        void openPanelRequest({
          type: 'file',
          identity: { agentId: view.agentId, sessionId: view.sessionId },
          target: { path: link.dataset.filePath || '' },
          params: Number.isInteger(line) && line > 0 ? { line } : undefined,
        });
      }
      // 外链已由 renderMarkdown 标记为安全的新窗口链接，保留浏览器默认导航。
      // 不要 preventDefault：那会让 target=_blank 的链接点击完全无效。
    });
  }
  if (isWelcomeTranscript(messages)) {
    // 欢迎态分支不渲染任何消息行（隐藏过程下的 system 行本就不该出现）。
    // 欢迎页本身只在没有可见临时行时上屏（不变量见 renderChatEmptyState）；
    // 临时行可见时容器里就是临时行，既不重建欢迎页，也无需把它接回——它一直
    // 连着。已断开连接的残留登记由上面的 reconcile 按 isConnected 清掉。
    setLastRenderedChatSig('');
    renderChatEmptyState();
    reconcileOptimisticUserEchoes(messages);
    updateFollowLatestButton();
    return;
  }

  // Dedup: skip the expensive full HTML generation + DOM rebuild when the
  // message list and tool count haven't changed since the last render.
  // This avoids a redundant container.innerHTML replacement after
  // optimistic cache render → loadAgentData render with identical data.
  const _sig = buildChatRenderSignature(messages);
  if (_sig === _lastRenderedChatSig && container.querySelector('.message-row')) {
    // Stateful islands cannot carry their controls across a Session baseline,
    // even when the two transcripts have identical source.
    if (!followNewBaseline || !hasChatRichUi(container)) {
      if (followNewBaseline) scheduleFollowLatestSettlePass();
      return;
    }
  }
  setLastRenderedChatSig(_sig);
  const pendingEchoNodes = _optimisticEchoes.filter(echo => echo.el?.isConnected)
    .flatMap(echo => [echo.sepEl, echo.el].filter(Boolean));

  // 连续错误聚合投影（渲染层）：组内非首消息由组首行统一渲染。
  const errorGroupPlan = computeAssistantErrorGroups(messages).plan;

  const shouldFollowAfterMutation = chatSurface.followLatestEnabled && isChatSurfaceActive();
  const toolCallsById = messages.some(msg => msg.role === 'tool')
    ? indexToolCalls(messages) : null;
  refreshRewriteIndex(messages);
  const htmlCacheKey = getRenderHtmlCacheKey(contextKey);
  const cachedHtmlEntry = htmlCacheKey ? _renderHtmlCache.get(htmlCacheKey) : null;
  const htmlCacheHit = !!(cachedHtmlEntry && cachedHtmlEntry.sig === _sig);
  let html;
  if (htmlCacheHit) {
    restoreTruncatedHighlightDataEntries(cachedHtmlEntry.truncated);
    html = cachedHtmlEntry.html;
  } else {
  // 截断高亮表只在新构建时重置：放在 render 入口会让签名去重的早退把
  // 缓存恢复的条目清掉，截断展开随之失效（缓存复用实测）。
  clearTruncatedHighlightData();
  html = messages.map((msg, index) => {
    const role = msg.role;
    const msgId = `msg-${index}`;
    let contentHtml = '';
    let rowAttrs = '';
    let metaHtml = `<div class="role-badge">${role}</div>` + getMessageTimingMetaHtml(msg) + getMessageActionButtonsHtml(msg, index);

    if (role === 'user' || role === 'system') {
      let style = '';
      let rowClass = role;
      if (role === 'system') {
         const isLong = msg.content.includes('\n') || msg.content.length > 60;
         if (isLong) {
           style = 'text-align: left !important;';
           rowClass += ' long-content';
         }
         contentHtml = `<div class="message-content markdown-body" id="${msgId}" style="${style}">${renderMarkdown(msg.content, { fileLinks: true })}</div>`;
      } else {
        contentHtml = `<div class="message-content markdown-body" id="${msgId}">${renderMarkdown(msg.content, { fileLinks: true })}</div>`;
      }
      
      if (role === 'system') {
         return `
          <div class="message-row ${rowClass}">
            <div class="message-meta">
              ${metaHtml}
            </div>
            ${contentHtml}
          </div>
        `;
      }
    } else if (role === 'assistant') {
      // 聚合组：组内非首消息由组首行统一渲染，直接跳过
      const groupEntry = errorGroupPlan[index];
      if (groupEntry) {
        if (!groupEntry.isFirst) {
          return '';
        }
        return `
          <div class="message-row ${role} error-group-row">
            <div class="message-meta">
              ${metaHtml}
            </div>
            ${renderErrorGroupBlock(messages, groupEntry.group)}
          </div>
        `;
      }
      let innerContent = '';

      if (msg.reasoning) {
        innerContent += `
          <div class="reasoning-block" id="reasoning-${msgId}">
            <div class="reasoning-header" data-action="chat.toggleReasoning">
              <span>${escapeHtml(t('thinking_process'))}</span>
            </div>
            <div class="reasoning-content markdown-body">
              ${renderMarkdown(msg.reasoning)}
            </div>
          </div>
        `;
      }

      // 检测子代理完成消息，使用 tool-call-container 风格渲染（类似 glob）
      const agentCompletePattern = /^[\s\S]*\[子代理\s+(\S+)\s+执行完成\]:[\s\S]*$/;
      const agentCompleteMatch = msg.content.match(agentCompletePattern);
      if (agentCompleteMatch) {
        const agentName = agentCompleteMatch[1];
        // 查找子代理对应的 agentId（使用前端的 allAgents 数组）
        const subAgent = allAgents.find(a => a.name === agentName);
        const subAgentId = subAgent ? subAgent.id : null;
        const clickAttr = subAgentId ? `data-action="chat.switchAgent" data-agent-id="${escapeHtml(subAgentId)}"` : '';
        const linkHtml = subAgentId
          ? `<div style="font-size:11px; color:var(--text-secondary); margin-left:4px; cursor:pointer;" ${clickAttr}>${escapeHtml(t('subagent_view_messages'))}</div>`
          : '';

        innerContent += `
          <div class="tool-call-container">
            <div class="tool-header">
              <span class="tool-header-name">${escapeHtml(t('subagent'))}</span>
            </div>
            <div class="tool-content">
              <div class="bash-command">${escapeHtml(agentName)} ${escapeHtml(t('subagent_done'))}</div>
              ${linkHtml}
            </div>
          </div>
        `;
      } else if (getAssistantErrorMeta(msg)) {
        innerContent += renderAssistantErrorBlock(msg);
      } else {
        innerContent += `<div class="markdown-body">${renderAssistantMarkdown(msg.content)}</div>`;
      }

      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const toolsHtml = msg.toolCalls.map(renderToolCallCardHtml).join('');
        innerContent += toolsHtml;
      }

      contentHtml = `<div class="message-content" id="${msgId}">${innerContent}</div>`;

    } else if (role === 'tool') {
      const toolCallId = msg.toolCallId;
      let toolName = null;
      let toolArgs = {};
      
      const call = toolCallsById.get(toolCallId);
      if (call) {
        toolName = call.name;
        toolArgs = call.arguments;
      }

      const { success, data } = parseToolResult(msg.content, msg.display);
      rowAttrs = ` data-tool-success="${success ? 'true' : 'false'}"`;
      const displayName = getToolDisplayName(toolName);
      const template = getToolRenderTemplate(toolName);
      
      const bodyHtml = renderToolResultBody(toolName, template, data, success, toolArgs, index);

      rowAttrs = ` data-tool-success="${success ? 'true' : 'false'}"`;
      contentHtml = `
          <div class="message-content" id="${msgId}">
            <div class="tool-result-header">
              <span class="status-dot ${success ? 'success' : 'error'}"></span>
              <span class="tool-result-name">${displayName}</span>
            </div>
            <div class="tool-result-body">${bodyHtml}</div>
          </div>`;
    }

    return `
      <div class="message-row ${role}"${rowAttrs}>
        <div class="message-meta">
          ${metaHtml}
        </div>
        ${contentHtml}
        ${renderUserImages(msg.images)}${role === 'user' ? renderUserRowChips(messages, index) : ''}
      </div>
    `;
  }).map(function (rowHtml, index) {
    // 用户消息时间分隔线（message-timeline.js）：无时间锚时透传原行
    return prependTimeSeparatorHtml(messages, index, rowHtml);
  }).join('');
  if (htmlCacheKey) {
    _renderHtmlCache.delete(htmlCacheKey);
    _renderHtmlCache.set(htmlCacheKey, {
      sig: _sig,
      html,
      truncated: getTruncatedHighlightDataEntries(),
    });
    while (_renderHtmlCache.size > MAX_CACHED_RENDER_HTML) {
      _renderHtmlCache.delete(_renderHtmlCache.keys().next().value);
    }
  }
  }

  const chatContextKey = getChatScrollContextKey();
  const savedScrollAnchor = consumePendingChatViewportAnchor();
  const outgoingDomIsSameContext = !!chatContextKey
    && container.dataset
    && container.dataset.chatRenderContext === chatContextKey
    && !!container.querySelector('.message-row');
  const rebuildAnchor = !shouldFollowAfterMutation && !savedScrollAnchor
    && outgoingDomIsSameContext
    ? captureChatViewportAnchor()
    : null;
  const renderAnchor = savedScrollAnchor || rebuildAnchor;
  runWithSuppressedChatViewportObservers(() => {
    container.innerHTML = html;
    for (const node of pendingEchoNodes) {
      if (node.isConnected) continue;
      container.appendChild(node);
    }
    if (container.dataset && chatContextKey) {
      container.dataset.chatRenderContext = chatContextKey;
    }
    // Within budget, disable the estimated process window and first lay out
    // real rows. chat-row-visibility.js then limits browser work to nearby
    // rows while preserving those measured heights, without scroll folding.
    // Above budget keep pre-hide + windowing: the 134K-node-class sessions
    // that motivated virtualization (historical full-layout freeze) stay
    // protected. Full-render cost at 50K nodes (measured): +122~131MB
    // renderer RSS, one-time ~800ms landing layout. Re-evaluated on every
    // full render; streaming appends keep the current mode until then.
    setProcessWindowingDisabled(
      container.getElementsByTagName('*').length <= 70000);
    // Pre-hide ALL process elements before any layout read (full-render
    // tiering above makes clearProcessDistance itself skip the pre-hide).
    // Without this, the browser sees 134K visible nodes and freezes on layout.
    // applyProcessDistance (called next) will reveal ~70 near-viewport rows.
    clearProcessDistance(container);
    enhanceMathInElement(container);
    enhanceMarkdownTables(container);
    mountAssistantRichUi(container);
  }, 220);

  // 全量渲染落地后消费 reveal 标记：自动展开只在新错误并入组的当次渲染生效
  _pendingErrorGroupReveal.clear();

  updateRollbackActionVisibility();
  applyConversationProcessState(container);
  // Show-process mode + follow: the landing collapse scan inside
  // applyProcessDistance runs against the pre-lock scrollTop, so it scans a
  // stale position (rows that are still cv-hidden there) instead of the
  // viewport the user is about to see. Locking to the bottom here — before
  // the first paint — puts the viewport at its final position and lets the
  // landing scan fold the visible rows in the same task. Without this, the
  // first frame paints expanded tool blocks and they fold only after the
  // scroll-stop settle (~150ms later): the flash-then-collapse seen when a
  // session renders. The viewport settlement below re-locks idempotently.
  if (shouldFollowAfterMutation && chatSurface.showChatProcess) {
    lockChatViewportToBottomNow();
    runLandingCollapseScan();
  }
  restoreUserCollapseState(container);
  if (!shouldFollowAfterMutation && rebuildAnchor) {
    applyChatViewportAnchor(rebuildAnchor);
  } else if (!shouldFollowAfterMutation && savedScrollAnchor) {
    applyChatViewportAnchor(savedScrollAnchor);
  }
  updateFollowLatestButton();
  if (typeof window.ensureChatRuntimeIndicator === 'function') window.ensureChatRuntimeIndicator(); // 桥接期：定义于 runtime-status
  notifyChatViewportMutation({
    reason: 'render-full',
    shouldFollow: shouldFollowAfterMutation,
    preserveAnchor: renderAnchor,
    // An anchored rebuild re-asserts the row position applied above; without
    // an anchor the placement this render must keep is already on screen, so
    // no value is registered (there is no second pixel channel).
    preserveTop: shouldFollowAfterMutation || !renderAnchor ? null : container.scrollTop,
    forceSnap: shouldFollowAfterMutation,
    allowChase: false,
  });
  // 会话标注：全量重建后重放高亮（容器 innerHTML 已重写，旧 mark 全部消失）
  if (window.ClawAnnotations) window.ClawAnnotations.scheduleReplay();
}

function stableSerializeForChatSignature(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableSerializeForChatSignature).join(',') + ']';
  }
  return '{' + Object.keys(value).sort().map(function(key) {
    return JSON.stringify(key) + ':' + stableSerializeForChatSignature(value[key]);
  }).join(',') + '}';
}

function hashChatSignaturePart(value) {
  const text = String(value == null ? '' : value);
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function buildChatRenderSignature(messages) {
  const configKeys = Object.keys(toolRenderConfigs || {}).sort();
  const parts = [
    'messages=' + messages.length,
    // 模板代次进入签名：真实模板晚于首屏到达时旧渲染（JSON 回退）的签名与
    // 全量 HTML 缓存条目同时失效，重建由数据驱动而非依赖预热回调手动清签名。
    'templates=' + getTemplateEpoch(),
    'toolConfigs=' + hashChatSignaturePart(configKeys.map(function(key) {
      return key + ':' + stableSerializeForChatSignature(toolRenderConfigs[key]);
    }).join('|')),
  ];

  messages.forEach(function(msg, index) {
    const renderState = {
      index,
      role: msg.role || '',
      timestamp: msg._ts ?? null,
      content: msg.content || '',
      reasoning: msg.reasoning || '',
      toolCallId: msg.toolCallId || '',
      toolCalls: msg.toolCalls || null,
      images: msg.images || null,
      timing: msg.timing || null,
    };
    const serialized = stableSerializeForChatSignature(renderState);
    parts.push(serialized.length + ':' + hashChatSignaturePart(serialized));
  });

  return parts.join('|');
}

function toggleMessage(id) {
  const el = document.getElementById(id);
  if (el) {
    revealMeasuredChatRow(el.closest('.message-row'));
    const chatViewportTopBefore = container.scrollTop;
    el.classList.toggle('collapsed');
    const row = el.closest('.message-row');
    const isCollapsed = el.classList.contains('collapsed');

    // Record user's explicit choice so it survives full re-render
    const msgIndex = parseInt((id || '').replace('msg-', ''), 10);
    if (!isNaN(msgIndex)) {
      if (isCollapsed) {
        chatSurface._userCollapsedMsgs.add(msgIndex);
        chatSurface._userExpandedMsgs.delete(msgIndex);
      } else {
        chatSurface._userExpandedMsgs.add(msgIndex);
        chatSurface._userCollapsedMsgs.delete(msgIndex);
      }
      refreshReadResultForMessage(row, msgIndex);
    }

    // Update bottom button
    const btn = row.querySelector('.expand-toggle-btn');
    if (btn) {
      btn.innerHTML = getToggleButtonLabel(isCollapsed);
      btn.className = 'expand-toggle-btn ' + (isCollapsed ? 'is-collapsed' : 'is-expanded');
    }

    notifyChatViewportMutation({
      reason: 'message-toggle',
      shouldFollow: chatSurface.followLatestEnabled && isChatSurfaceActive(),
      preserveTop: chatSurface.followLatestEnabled ? null : chatViewportTopBefore,
      forceSnap: false,
      allowChase: false,
      preferSmooth: false,
    });
  }
};

// 已收敛为模块级（全仓无其他消费面；展开状态切换经 chat.toggleReasoning 动作）
const toggleReasoning = function(id) {
  const el = document.getElementById(id);
  if (el) {
    const chatViewportTopBefore = container.scrollTop;
    el.classList.toggle('expanded');

    // Record user's explicit choice so it survives full re-render
    const msgIndex = parseInt((id || '').replace('reasoning-msg-', ''), 10);
    if (!isNaN(msgIndex)) {
      if (el.classList.contains('expanded')) {
        chatSurface._userExpandedReasoning.add(msgIndex);
      } else {
        chatSurface._userExpandedReasoning.delete(msgIndex);
      }
    }

    notifyChatViewportMutation({
      reason: 'reasoning-toggle',
      shouldFollow: chatSurface.followLatestEnabled && isChatSurfaceActive(),
      preserveTop: chatSurface.followLatestEnabled ? null : chatViewportTopBefore,
      forceSnap: false,
      allowChase: false,
      preferSmooth: false,
    });
  }
};

// 复制一条消息的原始文本（复制模式对齐 chat-context-bar.js 的会话 ID 复制）
// 已收敛为模块级（全仓无其他消费面；复制动作经 chat.copyMessage 触发）
const copyMessageContent = async function(index, btn, pendingText = '') {
  const msg = currentMessages[index];
  // 临时行没有 transcript 下标：复制它自己呈现的正文
  let text = msg ? String(msg.content || '') : pendingText;
  if (!text) return;
  if (msg && msg.role === 'tool') {
    // 工具原始输出通常是单行 JSON 信封，解析成功则美化缩进后复制，失败保持原文
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch (e) { /* 非 JSON 文本，保持原文 */ }
  }
  if (!await copyChatText(text, btn)) {
    const isZh = getCurrentLanguage() === 'zh';
    ClawToast.show({ id: 'chat-copy-msg', status: 'error', title: isZh ? '复制失败' : 'Failed to copy message' });
  }
};

async function copyChatText(text, btn) {
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) {
    // Fallback for non-secure contexts (e.g. accessing the UI via a LAN IP)
    try {
      let ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
  }
  if (!ok) return false;
  if (btn) {
    btn.classList.add('copied');
    if (btn._copyResetTimer) clearTimeout(btn._copyResetTimer);
    btn._copyResetTimer = setTimeout(function() {
      btn.classList.remove('copied');
    }, 1200);
  }
  return true;
}

// ── Image rendering ──────────────────────────────────────────────

// 图片库路径 → 浏览器地址的规则（宿主机落盘寻址、远程资产前缀、部署前缀）
// 在 image-asset-url.js，与回退草稿的图片预取共用同一份实现。
function imageUrlFromImage(img) {
  if (img.url || img.path) {
    return resolveImageAssetUrl(img.url || libraryImageUrl(img.path));
  }
  if (img.base64) {
    return 'data:' + (img.mediaType || 'image/png') + ';base64,' + img.base64;
  }
  return null;
}

function renderUserImages(images) {
  if (!images || images.length === 0) return '';
  let thumbs = images.map(function(img) {
    let url = imageUrlFromImage(img);
    if (!url) return '';
    // 图片自身处理 click / error：点击直接打开原图，加载失败时替换为不可点击占位。
    // 外层缩略图仍响应边框上的点击；事件委托在 target 的声明动作上终止，避免双开。
    return '<div class="message-img-thumb" data-action="chat.openImageZoom" data-zoom-src="' + escapeHtml(url) + '">' +
      '<img src="' + url + '" alt="' + escapeHtml(img.source || '') + '" data-action="chat.imageInteraction" data-event="click error" data-zoom-src="' + escapeHtml(url) + '" loading="lazy" decoding="async">' +
      '</div>';
  }).join('');
  return '<div class="message-images">' + thumbs + '</div>';
}

/**
 * 缩略图加载失败 → 显式占位。破图图标只是浏览器默认表现，用户分不清是地址
 * 错了还是仍在加载；放大预览对一个取不回的地址也没有意义，所以整块缩略图
 * （含外层的放大动作）一起换成不可点开的占位。
 */
function replaceUnavailableImage(img) {
  const thumb = img.closest?.('.message-img-thumb');
  if (!thumb) return;
  const zh = getCurrentLanguage() === 'zh';
  const placeholder = document.createElement('div');
  placeholder.className = 'message-img-unavailable';
  placeholder.textContent = zh ? '图片不可用' : 'Image unavailable';
  // 悬停可见的排查线索：附件来源与请求地址
  placeholder.title = (zh ? '图片未能加载' : 'The image failed to load')
    + '\n' + (img.getAttribute('alt') || '') + '\n' + (img.getAttribute('src') || '');
  thumb.replaceWith(placeholder);
}

// collectUserRowChips（user 行 chips 的结构化读取）已迁至 user-row-chips.js：
// 回退草稿捕获与聊天渲染共用同一份读取，且 chat-renderer 已 import
// rollback-dialog-runtime，回退路径若经本文件取 chips 会成值级环。

/**
 * 正式 user 行的 chips（与临时行共用同一批渲染函数与同一顺序：技能 → 会话 →
 * 主题，位置都在图片缩略图之后），保证临时行被权威行替换时观感不跳变。
 */
function renderUserRowChips(messages, index) {
  const { skillActivations, sessionReferences, topicReferences, fileReferences } = collectUserRowChips(messages, index);
  return renderSkillChips(skillActivations)
    + renderSessionReferenceChips(sessionReferences)
    + renderTopicReferenceChips(topicReferences)
    + renderFileReferenceChips(fileReferences);
}

/**
 * 技能激活 chips（与引用 chips 并列，排在它们之前），临时行与正式 user 行共用。
 * 标签写成 /技能名，与输入框上方技能 pill（.slash-prompt-pill）的写法一致；
 * 配色走 .skill-ref-chip 变体（accent 淡紫，与会话引用的蓝、主题引用的青绿
 * 区分）。正式行的名字来自框架写入的 tag.skill，临时行来自 slash prompt 的
 * ref（`skill.<名>` 去掉前缀）——两边都是完整技能名，不是 pill 上的 /短名，
 * 所以替换瞬间文字不变。数据来源见 collectUserRowChips。
 */
function renderSkillChips(skills) {
  if (!Array.isArray(skills) || skills.length === 0) return '';
  const chips = skills.map(function(name) {
    return '<div class="session-ref-chip skill-ref-chip is-echo" title="' + escapeHtml('skill · ' + name) + '">'
      + '<span class="session-ref-chip-label">' + escapeHtml('/' + name) + '</span>'
      + '</div>';
  }).join('');
  return '<div class="message-session-refs">' + chips + '</div>';
}

/**
 * 引用 chips（与图片缩略图并列），临时行与正式 user 行共用。会话 / 主题两组
 * 数据来源见 collectUserRowChips：正式行读紧邻其前的提醒行 tag，临时行读发送
 * 瞬间随 user-turn metadata 流动的引用列表。
 */
function renderSessionReferenceChips(references) {
  if (!Array.isArray(references) || references.length === 0) return '';
  const chips = references.map(function(ref) {
    const label = ref.title || ref.sessionId || '';
    const meta = (ref.agentId || '') + '/' + (ref.sessionType || 'main');
    return '<div class="session-ref-chip is-echo" title="' + escapeHtml(meta + ' · ' + (ref.sessionId || '')) + '">'
      + '<span class="session-ref-chip-label">' + escapeHtml(label) + '</span>'
      + '</div>';
  }).join('');
  return '<div class="message-session-refs">' + chips + '</div>';
}

/**
 * 主题引用 chips（与会话引用 chips 并列），临时行与正式 user 行共用；数据
 * 来源同 renderSessionReferenceChips。
 */
function renderTopicReferenceChips(references) {
  if (!Array.isArray(references) || references.length === 0) return '';
  const chips = references.map(function(ref) {
    const label = ref.title || ref.topicId || '';
    const meta = 'topic · ' + (ref.agentId || '');
    return '<div class="session-ref-chip is-echo topic-ref-chip" title="' + escapeHtml(meta + ' · ' + (ref.topicId || '')) + '">'
      + '<span class="session-ref-chip-label">' + escapeHtml(label) + '</span>'
      + '</div>';
  }).join('');
  return chips ? '<div class="message-session-refs">' + chips + '</div>' : '';
}

function renderFileReferenceChips(references) {
  if (!Array.isArray(references)) return '';
  const chips = references.map(normalizeFileReference).filter(Boolean).map(({ path, kind }) => {
    const escapedPath = escapeHtml(path);
    const css = 'session-ref-chip file-ref-chip is-echo';
    const label = fileReferenceIcon(kind) + '<span class="session-ref-chip-label">'
      + escapeHtml(fileReferenceLabel(path)) + '</span>';
    if (kind === 'directory') {
      const copy = getCurrentLanguage() === 'zh' ? '复制文件夹路径' : 'Copy folder path';
      return `<button type="button" class="${css}" data-action="chat.copyFolderPath" data-folder-path="${escapedPath}" title="${copy}：${escapedPath}">${label}</button>`;
    }
    return `<a class="${css}" href="#" data-file-link="true" data-file-path="${escapedPath}" title="${escapedPath}">${label}</a>`;
  }).join('');
  return chips ? '<div class="message-session-refs">' + chips + '</div>' : '';
}

function openImageZoom(src) {
  let existing = document.getElementById('image-zoom-overlay');
  if (existing) existing.remove();

  let overlay = document.createElement('div');
  overlay.id = 'image-zoom-overlay';
  overlay.className = 'image-zoom-overlay';

  let img = document.createElement('img');
  img.src = src;
  img.onclick = function(e) { e.stopPropagation(); };
  overlay.appendChild(img);

  // 滚轮缩放：1x 即适配尺寸，向上放大、向下缩小，下限 0.2x 上限 8x
  let scale = 1;
  overlay.addEventListener('wheel', function(e) {
    e.preventDefault();
    scale = Math.min(8, Math.max(0.2, scale * (e.deltaY < 0 ? 1.1 : 0.9)));
    img.style.transform = 'scale(' + scale + ')';
  }, { passive: false });

  let onKey = function(e) {
    if (e.key === 'Escape') close();
  };
  let close = function() {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  overlay.onclick = close;
  document.addEventListener('keydown', onKey);

  document.body.appendChild(overlay);
};

// ── 分发器动作（原模板内联事件收编，命名空间 chat.*）──────────────
window.ClawFW.actions.registerMany({
  'chat.copyFolderPath': async (el) => {
    const path = el.dataset.folderPath;
    if (!path) return;
    const ok = await copyChatText(path);
    const zh = getCurrentLanguage() === 'zh';
    ClawToast.show({ id: 'chat-copy-folder-path', status: ok ? 'success' : 'error', autoDismiss: 3000,
      title: ok ? (zh ? '已复制文件夹路径' : 'Folder path copied') : (zh ? '无法复制文件夹路径' : 'Could not copy folder path'),
    });
  },
  // 复制消息原文（copyMessageContent 已收敛为模块级）
  'chat.copyMessage': (el, event, index) => {
    const echo = findOptimisticEchoForElement(el);
    return copyMessageContent(echo ? -1 : index, el, echo ? echo.text : '');
  },
  // 编辑此轮（requestRollbackEdit 由 rollback-dialog-runtime 命名导入）
  'chat.rollbackEdit': (el, event, index) => requestRollbackEdit(index),
  // 红框「重新配置凭证」直达设置（openSettings 定义域：model-settings.js）
  'chat.openSettings': () => window.openSettings(),
  // 错误聚合组展开/收起：head 元素自身 id 即组 id
  'chat.toggleErrorGroup': (el) => toggleErrorGroup(el.id),
  // 思考块展开/收起：header 所在 reasoning-block 的 id 即目标 id
  'chat.toggleReasoning': (el) => toggleReasoning(el.closest('.reasoning-block')?.id),
  // 子代理消息跳转（switchAgent 定义域：app-main.js）
  'chat.switchAgent': (el) => window.switchAgent(el.dataset.agentId),
  // 改写徽章展开/收起（toggleRewriteDetail 已收敛为模块级）
  'chat.toggleRewriteDetail': (el, event, detailId) => toggleRewriteDetail(detailId),
  // 行折叠切换：按钮所在行的 message-content id 即目标 id
  'chat.toggleMessage': (el) => {
    const content = el.closest('.message-row')?.querySelector('.message-content');
    if (content) toggleMessage(content.id);
  },
  // 图片缩放（openImageZoom 经桥键服务 claw-host 的 env 转调与各插件面板）
  'chat.openImageZoom': (el) => openImageZoom(el.dataset.zoomSrc),
  // 图片自身接收点击与加载失败：error 不冒泡，须经 capture 委托；点击用 img 上
  // 的地址开大图，失败则原位替换为占位，均在此处理而不落到外层动作。
  'chat.imageInteraction': (el, event) => {
    if (event.type === 'error') replaceUnavailableImage(el);
    else if (event.type === 'click') openImageZoom(el.dataset.zoomSrc);
  },
});
window.ClawFW.actions.bindEventType('error', { capture: true });

// 跨模块 API 走 window.ClawFW 命名空间（app-core 全局状态纪律；persistent-input 的
// 直投回显与 app-main 的对账都经此命名空间取用，属既有协议，不是桥键）。
window.ClawFW = window.ClawFW || {};
Object.assign(window.ClawFW, {
  pushOptimisticUserEcho,
  reconcileOptimisticUserEchoes,
  reconcileOptimisticThreadQueue,
  threadEchoRepresentsCommand,
});

export {
  shouldShowChatWelcome,
  renderChatEmptyState,
  getMessageActionButtonsHtml,
  getMessageTimingMetaHtml,
  formatTimingDuration,
  hasMessageTiming,
  getMessageRollbackEditActionHtml,
  renderToolResultBody,
  refreshReadResultForMessage,
  getAssistantErrorMeta,
  renderAssistantErrorBlock,
  computeAssistantErrorGroups,
  isErrorGroupAffected,
  getErrorCategoryLabel,
  renderErrorGroupBlock,
  renderMessage,
  indexToolCalls,
  getRewrittenCall,
  refreshRewriteIndex,
  rewriteDetailId,
  renderToolCallCardHtml,
  renderRewriteBadge,
  renderRewriteDetail,
  appendNewMessages,
  pushOptimisticUserEcho,
  reconcileOptimisticUserEchoes,
  THREAD_ECHO_GRACE_MS,
  reconcileOptimisticThreadQueue,
  syncMessageImages,
  updateLastMessage,
  getCollapseThresholdForRow,
  markAssistantBirthProcessState,
  computeRowCollapsePlan,
  applyRowCollapsePlan,
  syncRowCollapseState,
  settleAllRowCollapseStates,
  syncCollapseStates,
  applyCollapseLogic,
  restoreUserCollapseState,
  render,
  stableSerializeForChatSignature,
  buildChatRenderSignature,
  toggleMessage,
  toggleErrorGroup,
  openImageZoom,
  renderUserImages,
  renderSessionReferenceChips,
  toggleRewriteDetail,
};

/* ── 桥键（domain `chat-renderer`）────────────────────────────────────
   逐键消费面证据（仍未迁移的 classic 消费方 / 本批清单外的已迁 ESM 晚绑定取用）：
   - render                ← app-ui.js（renderCurrentMainView 的聊天分支裸调）
   - appendNewMessages     ← app-main.js（轮询 append 裸调）
   - updateLastMessage     ← app-main.js（流式末行 patch 裸调）
   - toggleMessage         ← ph-search-locate.js（window）
   - toggleErrorGroup      ← ph-search-locate.js（window）
   - openImageZoom         ← claw-host.js（env.openImageZoom 裸调）与各插件面板
   - getMessageRollbackEditActionHtml ← input-actions.js（window，回退按钮 HTML）
   - computeAssistantErrorGroups ← ph-search-locate.js（window，组内消息定位）
   - syncRowCollapseState  ← lazy-tool-content.js（window，多处行折叠同步）
   - settleAllRowCollapseStates ← lazy-tool-content.js（window，全量落位结算）
   - syncCollapseStates    ← chat-process-visibility.js（window，过程显隐后折叠同步）
   注销条件：app-ui / app-main / claw-host 迁移并改 import；ph-search-locate 可直接
   改 import。lazy-tool-content / chat-process-visibility / input-actions 三个消费方
   不能反向 import 本模块（本模块静态 import 它们，反向即成环），注销时须把共享面
   下沉到无环的投影模块或由本模块改 import 它们的纯函数。
   未上桥的导出（渲染投影与纯函数）生产代码零 window 消费面，只服务测试与内联调用。 */
const bridged = {
  render,
  appendNewMessages,
  updateLastMessage,
  toggleMessage,
  toggleErrorGroup,
  openImageZoom,
  computeAssistantErrorGroups,
  syncRowCollapseState,
  settleAllRowCollapseStates,
  syncCollapseStates,
  getMessageRollbackEditActionHtml,
};
// 逐键显式注册（不用循环）：桥债口径按 defineKey 调用点数计量。
window.KernelState.defineKey('chat-renderer', 'render', bridged.render);
window.KernelState.defineKey('chat-renderer', 'appendNewMessages', bridged.appendNewMessages);
window.KernelState.defineKey('chat-renderer', 'updateLastMessage', bridged.updateLastMessage);
window.KernelState.defineKey('chat-renderer', 'toggleMessage', bridged.toggleMessage);
window.KernelState.defineKey('chat-renderer', 'toggleErrorGroup', bridged.toggleErrorGroup);
window.KernelState.defineKey('chat-renderer', 'openImageZoom', bridged.openImageZoom);
window.KernelState.defineKey('chat-renderer', 'computeAssistantErrorGroups', bridged.computeAssistantErrorGroups);
window.KernelState.defineKey('chat-renderer', 'syncRowCollapseState', bridged.syncRowCollapseState);
window.KernelState.defineKey('chat-renderer', 'settleAllRowCollapseStates', bridged.settleAllRowCollapseStates);
window.KernelState.defineKey('chat-renderer', 'syncCollapseStates', bridged.syncCollapseStates);
window.KernelState.defineKey('chat-renderer', 'getMessageRollbackEditActionHtml', bridged.getMessageRollbackEditActionHtml);
window.KernelState.claim('chat-renderer', {
  get: (key) => bridged[key],
  set: (key, value) => { bridged[key] = value; },
});
