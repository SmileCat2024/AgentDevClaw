/**
 * persistent-input.js — Phase B-4
 * 持久输入框 / 队列系统（classic → ESM，P4 T2 输入面批次）
 *
 * 包含（P2 W2-3a 之后仍在现在这个文件里的部分）：
 * - 常驻输入框渲染与交互（renderPersistentInput, onPersistentBtnClick, handlePersistentInputKey）
 * - 提交路径（submitQueuedInput、发送反馈窗口、动作按钮状态机）
 * - 排队气泡投影的会话重绑（rebindQueueProjectionForRuntime）
 * - 中断操作（interruptAgent）
 * - 图片附件（按会话隔离的待发送桶与转存）
 * - 上次对话结束时间显示（_renderLastCallElapsed + setInterval）
 *
 * 已迁 ESM：队列气泡渲染与后端/SSE 队列快照同步 →
 * p2-w2-3a-queue-projection.js；排队投影与结束时间状态 owner →
 * p2-w2-3a-input-queue-state.js / p2-w2-3a-call-elapsed-state.js
 * （本文件 import 其活绑定与 setter，直读直写，不再经 window 访问器）。
 *
 * 状态归属（P4 本批起）：
 *   - 排队投影五键（域 input-queue）、结束时间一键（域 input-call-elapsed）的
 *     owner 在各自 p2-w2-3a-* 模块，消费方 import 其活绑定与 setter；
 *     window 上不注册这些状态键。
 *   - 跨文件语音状态（域 voice-input）owner 是 p2-w2-3a-voice-state.js，import。
 *   - 其余全部模块私有：发送重入 / 反馈窗口计时、图片桶、胶囊计时、附件预览、
 *     动作按钮状态机、_callFinishTimerInterval。
 *
 * 命名导出：桥键同源函数（见文件末尾注册块）+ `onPersistentBtnClick` /
 * `handlePersistentInputKey` / `handleInputPaste` / `onImageFilesSelected`
 * （唯一生产消费方 input-composer，本批同批转换，直接 import）+
 * `restoreDraftToComposer` / `restoreRollbackDraft` / `imageEntryFromReference`
 * （回退草稿还原，消费方 rollback-dialog-runtime 按需装载）+
 * `__testInputState` 提供图片桶的测试读写缝。
 *
 * 外来键三选一结论（配方步 3）：
 *   - import：状态 owner 与轻量宿主域（orchestration-state / session-view-storage /
 *     composer-state / input-queue-state / call-elapsed-state / voice-state /
 *     call-interrupt-host / session-view-commit-host / p2-bootstrap-call-activity /
 *     i18n-environment-state / input-actions）+ 本批兄弟 input-composer。
 *   - import 的 runtime-status 域状态：lastRenderedNotificationRuntime /
 *     lastNotificationStatusPayload 及其 setter（owner p2-w2-2-runtime-status-owner）。
 *   - `window.` 晚绑定（目标仍是 classic 或仍以桥键服务其他消费方；行尾注释标
 *     定义域与收敛条件）：isRuntimeCalling / updateNotificationStatus（runtime-status）、
 *     renderAgentList（sidebar-render）、normalizeAgentIdentity /
 *     _getSessionInputCacheKey（app-main / app-core）、captureSessionViewToken
 *     （session-view-state）、_markAgentCallStartedForNotify / _requestNotifyPermission
 *     （desktop-notify）、escapeHtml（markdown-utils）、refreshThreads /
 *     getActiveThreadInputTarget / submitThreadInput（thread-store）、
 *     _renderQueueBubbles / updateQueueIndicator / _syncPersistentInputUi
 *     （input-queue 域桥）、notifyInputSurfaceChanged（input-render 桥）、
 *     _clearRecapForNewMessage（recap-hint 桥）、updateInputModelSwitcher /
 *     updateThinkingEffortSwitcher（input-model-switcher 桥）、
 *     beginFollowLatestEntryWindow / requestFollowLatest（chat-viewport 桥）、
 *     stopVoiceRecording（voice-input-api 桥）。
 *     `window.SessionReference` / `ClawSlash` / `ClawToast` / `ClawFW.*` 是既有
 *     公开命名空间协议。
 *   - 无触线项：本文件不引用任何仍 classic 的顶层 let/const/class 词法绑定。
 *
 * 时相审计（R1/R2/R4）：
 *   - classic 相零触达：本文件全部键的读写都在函数体内（首屏链的
 *     readInputSurfaceModeState / rebindQueueProjectionForRuntime 由 boot.js 在
 *     模块相触发，晚于本模块求值）。
 *   - 顶层语句四条，从「classic 加载序」移到「模块求值相」等价：①桥键 / 状态
 *     注册（同上，模块相即可）；②`window.migratePendingInputImages` 由散装赋值
 *     改为 defineKey 桥键（消费方 thread-store 在接续换头时调用，属运行期）；
 *     ③1s 胶囊 tick 的 `setInterval`（首帧渲染本身也由 renderInputRequests 驱动，
 *     tick 起点差在毫秒级）；④`window.ClawFW.actions.registerMany`（分发器是
 *     classic head 脚本，先于一切模块；动作目标元素只由本模块的 composer 渲染
 *     产生，一定晚于注册）。
 *   - sloppy → strict：原文件无 `'use strict'`，逐条核对无隐式全局赋值（跨文件
 *     写点全部是 defineKey 桥键或 import 的 setter）、无 `with`、无顶层 `this`。
 *
 * 与 input-composer.js 的静态循环：两侧只在函数体互相调用（function 声明在模块
 * 实例化阶段即初始化），求值期零解引用；装载顺序不影响语义。
 */

// 渲染常驻输入框（agent 运行期间始终可见）
//
// 排队气泡投影的归属（会话隔离）：_queuedTexts / _pendingQueuedCount /
// _localQueuedInputPending 始终属于一个 runtime，与图片桶、草稿同属输入面
// 会话态家族。会话切换经 rebindQueueProjectionForRuntime（本文件）重绑，写入
// 路径（p2-w2-3a-queue-projection 的 applyQueuedInputsTexts / submitQueuedInput
// 乐观态）一律带归属校验，旧会话的排队气泡不进入新会话的输入面。
//
// 状态 owner 唯一物理持有方是 p2-w2-3a-input-queue-state.js 的模块绑定，本文件
// 与 input-composer / runtime-status 都经 import 活绑定与 setter 读写同一份状态，
// 不再注册 window 访问器。
import { getCurrentLanguage } from './i18n-environment-state.js';
import { currentRuntimeAgentId } from './orchestration-state.js';
import { currentMessages, currentInputRequests } from './session-view-storage.js';
import {
  pendingQueuedCount,
  queuedTexts,
  queuedProjectionRuntimeId,
  setPendingQueuedCount,
  setQueuedTexts,
  setLocalQueuedInputPending,
  setLastQueueBubbleSignature,
  setQueuedProjectionRuntimeId,
} from './p2-w2-3a-input-queue-state.js';
import { lastCallFinishTime, clearLastCallFinishTime } from './p2-w2-3a-call-elapsed-state.js';
import { isChatSurfaceActive } from './workspace-surface-mode.js';
import {
  lastRenderedNotificationRuntime,
  setLastRenderedNotificationRuntime,
  lastNotificationStatusPayload,
} from './p2-w2-2-runtime-status-owner.js';
import {
  voiceRecording,
  voiceStopping,
  voiceTranscribing,
  setVoicePendingSend,
} from './p2-w2-3a-voice-state.js';
import {
  getNotificationCallStartedAt,
  markInterruptPending,
  isInterruptSuppressed,
  clearInterruptSuppression,
} from './call-interrupt-host.js';
import { isSessionViewTokenCurrent } from './session-view-commit-host.js';
import { callActivity } from './p2-bootstrap-call-activity.js';
import { newIdempotencyKey } from './input-actions.js';
import { createManualStopRequest } from './manual-stop.js';
import {
  showPersistentComposerCard,
  applyComposerMode,
  syncPersistentComposerSessionCard,
  _hasSessionInputDraft,
  clearComposerDraft,
  prefillSessionInputDraft,
} from './input-composer.js';
import { readConversationVisit } from './conversation-visit.js';
import { normalizeAgentIdentity } from './identity.js';
import {
  peekTopicReferences,
  consumeTopicReferences,
  restoreTopicReferences,
  topicReferenceChipsHtml,
  TOPIC_REF_METADATA_KEY,
} from './topic-reference-picker.js';
import { peekFileReferences, consumeFileReferences, restoreFileReferences, fileReferenceChipsHtml } from './file-reference-picker.js';
import { FILE_REF_METADATA_KEY } from './file-reference-format.js';
import { libraryImageUrl, resolveImageAssetUrl } from './image-asset-url.js';

// 排队投影与通话结束时间的状态 owner 在 p2-w2-3a-* 模块（import 活绑定 + setter
// 消费），window 上不再注册这些状态键。
let _submitInFlight = false;       // 发送重入保护：fetch 期间阻止二次提交/中断

// 待发送的图片附件：按会话隔离存储（与 SessionReference 的会话引用同套路）。
// Map<key, entries[]>，key 复用 window.SessionReference.activeKey()——附件类
// 会话态的"哪个会话"只此一份权威判定（runtimeId::sessionId 组合，挂载/消费/
// 渲染三时刻读同一值）。会话 A 挂的图片不出现在会话 B 的输入框，切回 A 恢复；
// 发送只消费发送时刻捕获的桶，await 期间切换会话不误发新会话的图片。
const _pendingImageBuckets = new Map(); // key → [entry]

function _imageBucketKey() {
  return window.SessionReference?.activeKey?.() || 'default';
}

function _imageBucket() {
  const key = _imageBucketKey();
  let bucket = _pendingImageBuckets.get(key);
  if (!Array.isArray(bucket)) {
    bucket = [];
    _pendingImageBuckets.set(key, bucket);
  }
  return bucket;
}

// 接续会替换 Session 身份，但用户仍在同一条 Thread 对话中。将未发送附件
// 随视图身份迁移到 successor；只由 thread-store 在确认同线程换头时调用。
export function migratePendingInputImages(fromKey, toKey) {
  if (typeof fromKey !== 'string' || !fromKey || typeof toKey !== 'string' || !toKey || fromKey === toKey) return;
  const source = _pendingImageBuckets.get(fromKey);
  if (!Array.isArray(source) || source.length === 0) return;
  const destination = _pendingImageBuckets.get(toKey);
  _pendingImageBuckets.set(toKey, Array.isArray(destination) ? destination.concat(source) : source);
  _pendingImageBuckets.delete(fromKey);
  _renderAttachmentPreview();
}

// ── 上次对话结束时间显示 ──────────────────────────────────────────
// _lastCallFinishTime 的 owner 在 p2-w2-3a-call-elapsed-state.js（import 活绑定
// 与语义 clear）。下面两个起始时间键零跨文件消费面，留在本文件。
let _callFinishTimerInterval = null;
let _runCapsuleStartAt = 0; // 运行期间胶囊使用的本轮 call 起始时间
let _runCapsuleStartConfirmed = false; // 起始时间是否已由运行时快照确认（未确认前允许快照值回拨纠正）

export function resetCallElapsedForSwitch() {
  clearLastCallFinishTime();
  _runCapsuleStartAt = 0;
  _runCapsuleStartConfirmed = false;
  const container = document.getElementById('user-input-container');
  if (!container) return;
  container.querySelector('.call-elapsed-capsule')?.remove();
  _cleanupInputMetaBar(container);
}

const _CAPSULE_CLOCK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>';

function formatCallElapsed(finishTime) {
  const elapsed = Math.max(0, Date.now() - finishTime);
  const totalSeconds = Math.floor(elapsed / 1000);
  const zh = getCurrentLanguage() === 'zh';
  if (totalSeconds < 600) {
    if (totalSeconds < 60) {
      return zh ? totalSeconds + ' 秒前' : totalSeconds + 's ago';
    }
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return zh ? m + ' 分 ' + s + ' 秒前' : m + 'm ' + s + 's ago';
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return zh ? totalMinutes + ' 分钟前' : totalMinutes + 'm ago';
  }
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (m > 0) {
    return zh ? h + ' 小时 ' + m + ' 分前' : h + 'h ' + m + 'm ago';
  }
  return zh ? h + ' 小时前' : h + 'h ago';
}

// 运行期间的整轮用时："已运行 12 秒" / "已运行 1 分 5 秒" / "已运行 1 小时 5 分"
function formatRunningElapsed(startAt) {
  const totalSeconds = Math.floor(Math.max(0, Date.now() - startAt) / 1000);
  const zh = getCurrentLanguage() === 'zh';
  if (totalSeconds < 60) {
    return zh ? '已运行 ' + totalSeconds + ' 秒' : 'Running ' + totalSeconds + 's';
  }
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  if (m < 60) {
    return zh ? '已运行 ' + m + ' 分 ' + s + ' 秒' : 'Running ' + m + 'm ' + s + 's';
  }
  const h = Math.floor(m / 60);
  const restM = m % 60;
  return zh ? '已运行 ' + h + ' 小时 ' + restM + ' 分' : 'Running ' + h + 'h ' + restM + 'm';
}

export function _ensureInputMetaBar(container) {
  let bar = container.querySelector('.input-meta-bar');
  if (bar) return bar;

  bar = document.createElement('div');
  bar.className = 'input-meta-bar';

  // Insert before the input card or queue bubbles
  const refEl = container.querySelector('.user-input-card, .queue-bubbles-stack');
  if (refEl) {
    container.insertBefore(bar, refEl);
  } else {
    container.appendChild(bar);
  }
  return bar;
}

export function _cleanupInputMetaBar(container) {
  const bar = container.querySelector('.input-meta-bar');
  if (bar && bar.children.length === 0) {
    bar.remove();
  }
}

// 交互面（#choice-input-container：Ask User 选择卡 / 回退压缩对话框）是否
// 正在占用输入区。读交互面容器的 DOM 事实（非空即接管），不依赖类标记——
// 历史 choice-input-active 类写在 user-input-container 上，交互面解耦后
// 已无写入方，类协议随之退役。
export function _interactiveSurfaceOccupiesInput() {
  const surface = document.getElementById('choice-input-container');
  return !!surface && surface.children.length > 0;
}

export function _renderLastCallElapsed() {
  const container = document.getElementById('user-input-container');
  if (!container) return;

  let el = container.querySelector('.call-elapsed-capsule');

  // 交互面（选择卡/回退对话框）占用输入面期间不显示运行时长胶囊（否则悬在
  // 交互卡上方）。本函数由每秒 tick 驱动，必须在这里统一拦截，否则胶囊会被
  // 重新插回。不重置 _runCapsuleStartAt：交互卡结束后回到运行态时计时应继续。
  if (_interactiveSurfaceOccupiesInput()) {
    if (el) {
      el.remove();
      _cleanupInputMetaBar(container);
    }
    return;
  }

  // 桥接期：isRuntimeCalling 定义于 runtime-status（运行时状态域收敛时改 import）
  const calling = window.isRuntimeCalling(currentRuntimeAgentId);

  if ((!calling && !lastCallFinishTime) || !isChatSurfaceActive()) {
    if (el) {
      el.remove();
      _cleanupInputMetaBar(container);
    }
    if (!calling) {
      _runCapsuleStartAt = 0;
      _runCapsuleStartConfirmed = false;
    }
    return;
  }

  const bar = _ensureInputMetaBar(container);

  if (!el) {
    el = document.createElement('div');
    el.className = 'call-elapsed-capsule';
    bar.insertBefore(el, bar.firstChild); // always leftmost
  }

  if (calling) {
    // 运行期间：显示整轮运行时长（已运行 X 分 Y 秒）
    // callStartedAt 优先取运行时快照。快照未到达时（如刚刷新页面）用本地时间
    // 兜底，之后的第一个有效快照值即使更早也直接采纳（服务器侧记录了真实
    // 起始时间，刷新后应回拨纠正）；确认过快照后只接受更新的起始时间，
    // 防止上一轮 call 的旧值把时钟拨回去。
    // 运行时快照来源：runtime-status 域 owner 的活绑定（本模块 import 直读）
    const snapshotStart = Number(lastRenderedNotificationRuntime?.callStartedAt) || 0;
    if (snapshotStart > 0) {
      if (!_runCapsuleStartConfirmed || snapshotStart > _runCapsuleStartAt) {
        _runCapsuleStartAt = snapshotStart;
      }
      _runCapsuleStartConfirmed = true;
    } else if (_runCapsuleStartAt <= 0) {
      _runCapsuleStartAt = Date.now();
    }
    el.classList.add('is-running');
    el.innerHTML = `${_CAPSULE_CLOCK_SVG}<span>${formatRunningElapsed(_runCapsuleStartAt)}</span>`;
    return;
  }

  _runCapsuleStartAt = 0;
  _runCapsuleStartConfirmed = false;
  el.classList.remove('is-running');
  el.innerHTML = `${_CAPSULE_CLOCK_SVG}<span>${formatCallElapsed(lastCallFinishTime)}</span>`;
}

// ── Recap (离开摘要) → modules/recap-hint.js (Phase A-7, 2026-07-03) ──

// ── 图片附件管理 ──────────────────────────────────────────────────

// 图片按宿主机落盘寻址（ADR-0006/0011）：消息里的 path 由 agent 所在机器的
// runtime 读取，附件必须落在发送目标同一台主机上。本地会话 'local'，远程
// 会话按连接维度（remote:<connectionId>）——同一连接内的会话切换无需转存。
function _imageHostKey(agentId) {
  const split = (typeof window.RemoteConnections?.splitNamespaceId === 'function')
    ? window.RemoteConnections.splitNamespaceId(agentId)
    : null;
  return split ? `remote:${split.connectionId}` : 'local';
}

/**
 * Read a File, show preview instantly via local data URL, and kick off a
 * silent background upload to get a server-side path on the host the composer
 * is currently addressing. The user never sees any upload state.
 */
function _addImageFile(file) {
  if (!file || !file.type || !file.type.startsWith('image/')) return;
  const runtimeId = currentRuntimeAgentId;
  const entry = { mediaType: file.type, source: file.name || '(pasted image)', path: null };
  // The attachment belongs to this draft immediately, even if Send wins the
  // race with FileReader. Neither the read nor the upload reselects a bucket.
  _imageBucket().push(entry);
  const reader = new FileReader();
  entry._uploadPromise = new Promise((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reader.onabort = () => reject(reader.error || new Error('Image could not be read'));
    reader.readAsDataURL(file);
  }).then(dataUrl => {
    entry._previewUrl = dataUrl;
    entry._base64 = dataUrl.split(',')[1];
    _renderAttachmentPreview();
    return _uploadImageEntryTo(entry, runtimeId);
  });
  entry._uploadPromise.catch(err => console.error('[Image Attach] Background upload failed:', err));
  _renderAttachmentPreview();
}

function _uploadImageEntryTo(entry, targetAgentId) {
  // 发送目标身份随请求携带：服务端据此决定落盘本机还是转发远程同名路由
  // （ADR-0011，远程会话的 path 必须在 agent 所在主机可解析）。
  // agentId 只用于寻址，转发时不进入远程请求体。
  entry._hostKey = _imageHostKey(targetAgentId);
  entry.path = null;
  entry._uploadPromise = fetch('/protoclaw/images/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      base64: entry._base64,
      mediaType: entry.mediaType,
      source: entry.source,
      agentId: targetAgentId || '',
    }),
  }).then(function(res) {
    if (!res.ok) throw new Error('Upload failed: ' + res.status);
    return res.json();
  }).then(function(data) {
    entry.path = data.path;
    entry.mediaType = data.mediaType || entry.mediaType;
    entry._previewUrl = data.url;
    return entry;
  });
  return entry._uploadPromise;
}

/**
 * 按图片库引用构造待发送条目（不经上传）。
 *
 * `path` 是库内路径：内容寻址、库只增不删，同一主机上永久有效，所以已上传到
 * 目标主机的图不需要再持有字节——引用就是附件。主机键按当前发送目标记，预览
 * 地址由库路径拼出（远程前缀 / 部署前缀与聊天缩略图同一份规则）。没有
 * `_base64` / `_uploadPromise`：发送解析器见「有 path 且主机键匹配」原样放行；
 * 跨主机时无法转存（没有字节），调用方须在构造前自行确认文件在当前主机可达
 * （回退路径用预取校验，见 rollback-draft-restore）。
 */
export function imageEntryFromReference(ref, targetAgentId) {
  const path = typeof ref?.path === 'string' ? ref.path : '';
  if (!path) return null;
  return {
    mediaType: ref.mediaType || 'image/png',
    source: ref.source || '(restored image)',
    path,
    _hostKey: _imageHostKey(targetAgentId),
    _previewUrl: resolveImageAssetUrl(libraryImageUrl(path)),
  };
}

function _getAttachmentPreviewTargets() {
  const targets = Array.from(document.querySelectorAll('[data-attachment-preview]'));
  const legacy = document.getElementById('attachment-preview');
  if (legacy && !targets.includes(legacy)) targets.push(legacy);
  return targets;
}

export function _renderAttachmentPreview() {
  const previews = _getAttachmentPreviewTargets();
  if (previews.length === 0) return;
  const cards = Array.from(document.querySelectorAll('.user-input-card'));
  // 引用 pill（session-reference-picker / topic-reference-picker 模块局部状态）
  // 与图片缩略图同区渲染
  const refChipsHtml = ((typeof window.SessionReference?.chipsHtml === 'function')
    ? window.SessionReference.chipsHtml()
    : '') + topicReferenceChipsHtml() + fileReferenceChipsHtml();
  const pendingImages = _imageBucket();
  if (pendingImages.length === 0 && refChipsHtml === '') {
    previews.forEach(function(preview) {
      preview.style.display = 'none';
      preview.innerHTML = '';
    });
    cards.forEach(function(card) { card.classList.remove('has-attachments'); });
    return;
  }
  const html = pendingImages.map(function(img, idx) {
    return '<div class="attachment-thumb">' +
      (img._previewUrl ? '<img src="' + img._previewUrl + '" alt="' + window.escapeHtml(img.source || '') + '">'
        : '<span>' + window.escapeHtml(img.source || '') + '</span>') +
      '<button class="attachment-remove" type="button" data-action="composer.removePendingImage" data-args="[' + idx + ']" title="' +
        (getCurrentLanguage() === 'zh' ? '移除' : 'Remove') + '">×</button>' +
      '</div>';
  }).join('') + refChipsHtml;
  previews.forEach(function(preview) {
    preview.style.display = 'flex';
    preview.innerHTML = html;
  });
  cards.forEach(function(card) { card.classList.add('has-attachments'); });
}

/**
 * 发送前的附件就绪解析：等待后台上传收尾，并把宿主与发送目标不一致（或
 * 上传尚未成功）的附件转存到目标主机（同一连接内会话切换零成本复用）。
 * 返回可直接随消息发送的 images；failedCount > 0 时调用方必须显式中止——
 * 附件绝不静默丢弃。
 */
async function _resolvePendingImagesForTarget(targetAgentId, entries) {
  let failedCount = 0;
  const images = [];
  const targetHostKey = _imageHostKey(targetAgentId);
  for (const entry of entries) {
    try {
      if (!entry.path && entry._uploadPromise) {
        await entry._uploadPromise.catch(() => {});
      }
      if (!entry.path || entry._hostKey !== targetHostKey) {
        if (!entry._base64) throw new Error('Image data unavailable');
        await _uploadImageEntryTo(entry, targetAgentId);
      }
      const { path, mediaType, source } = entry;
      images.push({ path, mediaType, source });
    } catch (err) {
      console.error('[Image Attach] upload for target failed:', err);
      failedCount += 1;
    }
  }
  return { images, failedCount };
}

// ── 粘贴 / 文件选择入口（原 window 导出；唯一生产消费方 input-composer 改 import）──

export function handleInputPaste(event) {
  const items = event.clipboardData?.items;
  if (!items) return;
  let hasImage = false;
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      hasImage = true;
      const file = item.getAsFile();
      if (file) _addImageFile(file);
    }
  }
  if (hasImage) {
    event.preventDefault();
  }
}

export function onImageFilesSelected(input) {
  if (!input.files) return;
  for (const file of input.files) {
    _addImageFile(file);
  }
  input.value = ''; // reset so same file can be re-selected
}

// 已收敛为模块级（全仓无其他消费面；移除动作经 composer.removePendingImage 触发）
const removePendingImage = function(idx) {
  _imageBucket().splice(idx, 1);
  _renderAttachmentPreview();
};

// ── 渲染常驻输入框 ────────────────────────────────────────────────

// Composer 卡常驻 DOM（input-composer.js）：persistent 端点只是模式属性，
// 这里做幂等的"确保挂载 + 属性级更新 + 会话重绑"，不再每次新建元素。
export function renderPersistentInput(container) {
  // 先渲染队列气泡（桥接期：定义于 p2-w2-3a-queue-projection，队列投影域收敛时改 import）
  window._renderQueueBubbles(container);

  const card = showPersistentComposerCard(container);
  applyComposerMode(card);
  syncPersistentComposerSessionCard(container);
  // 桥接期：定义于 p2-w2-3a-queue-projection（队列投影域收敛时改 import）
  window._syncPersistentInputUi();
  // Restore attachment preview if there are pending images (e.g. after re-render)
  _renderAttachmentPreview();
  // Update model switcher button with current preset name
  // 桥接期：定义于 input-model-switcher（模型切换域收敛时改 import）
  window.updateInputModelSwitcher();
  // Update thinking effort switcher button
  window.updateThinkingEffortSwitcher();
}

export function onPersistentBtnClick(event) {
  const btn = document.getElementById('persistent-action-btn');
  if (!btn || _submitInFlight) return;
  const textarea = document.getElementById('input-persistent');
  if (btn.classList.contains('is-stop') && !hasSendableDraft(textarea)) {
    // A fast response can turn Send into Stop between clicks of a double-click.
    if (event?.detail > 1 || btn.classList.contains('is-interrupting')) return;
    return interruptAgent();
  }
  return submitQueuedInput();
}

function _setActionBtnStop() {
  if (_submitInFlight) return; // 提交在途时，轮询不得覆盖发送状态
  const btn = document.getElementById('persistent-action-btn');
  if (!btn) return;
  btn.classList.remove('is-interrupting', 'is-sending');
  btn.classList.add('is-stop');
  btn.removeAttribute('aria-busy');
  btn.title = getCurrentLanguage() === 'zh' ? '停止当前任务' : 'Stop current task';
  const iconSend = btn.querySelector('.icon-send');
  const iconStop = btn.querySelector('.icon-stop');
  if (iconSend) iconSend.style.display = 'none';
  if (iconStop) iconStop.style.display = '';
}

function _setActionBtnInterrupting() {
  if (_submitInFlight) return;
  const btn = document.getElementById('persistent-action-btn');
  if (!btn) return;
  btn.classList.remove('is-sending');
  btn.classList.add('is-stop', 'is-interrupting');
  btn.setAttribute('aria-busy', 'true');
  btn.title = getCurrentLanguage() === 'zh' ? '正在停止当前任务…' : 'Stopping current task…';
  const iconSend = btn.querySelector('.icon-send');
  const iconStop = btn.querySelector('.icon-stop');
  if (iconSend) iconSend.style.display = 'none';
  if (iconStop) iconStop.style.display = '';
}

function _setActionBtnSend() {
  if (_submitInFlight) return;
  const btn = document.getElementById('persistent-action-btn');
  if (!btn) return;
  btn.classList.remove('is-stop', 'is-interrupting', 'is-sending');
  btn.removeAttribute('aria-busy');
  btn.title = getCurrentLanguage() === 'zh' ? '发送' : 'Send';
  const iconSend = btn.querySelector('.icon-send');
  const iconStop = btn.querySelector('.icon-stop');
  if (iconSend) iconSend.style.display = '';
  if (iconStop) iconStop.style.display = 'none';
}

// 发送进行中（点击/Enter → 投递落定）：两种 composer 端点共用 spinner，
// 覆盖图片转存 + fetch 的整个提交窗口；恢复后重新读取运行态。
function _setActionBtnSending() {
  const btn = document.getElementById('persistent-action-btn');
  if (!btn) return;
  btn.classList.remove('is-stop', 'is-interrupting');
  btn.classList.add('is-sending');
  btn.setAttribute('aria-busy', 'true');
  btn.title = getCurrentLanguage() === 'zh' ? '发送中…' : 'Sending…';
  const iconSend = btn.querySelector('.icon-send');
  const iconStop = btn.querySelector('.icon-stop');
  if (iconSend) iconSend.style.display = 'none';
  if (iconStop) iconStop.style.display = 'none';
}

export function _syncPersistentActionButton() {
  if (_submitInFlight) {
    _setActionBtnSending();
  } else if (currentRuntimeAgentId && isInterruptSuppressed(currentRuntimeAgentId)) {
    _setActionBtnInterrupting();
  } else if (currentRuntimeAgentId
    && window.isRuntimeCalling(currentRuntimeAgentId)) { // 桥接期：定义于 runtime-status
    _setActionBtnStop();
  } else {
    _setActionBtnSend();
  }
}

// ── 排队气泡渲染 / 后端队列同步 / SSE 快照消费 →
//     p2-w2-3a-queue-projection.js（P2 W2-3a，esm）────────────────────
// 该域五个入口仍以 input-queue 域的 behavior 桥键服务其他消费方

/**
 * 排队气泡投影的会话重绑（幂等）：runtime 变化时旧投影立即失效。新会话
 * 的队列优先从 SSE 快照缓存恢复（_lastQueuedSnapshots 本就按 runtime
 * 缓存非焦点期间的队列变化）；缓存缺席时置空，由轮询 / SSE 事件在下个
 * 周期补齐。
 *
 * 读写的是 input-queue 域 owner（import 的活绑定 + setter）。消费方
 * input-render（首屏渲染链与每次输入面渲染）与 queue-projection 经桥键调用。
 */
export function rebindQueueProjectionForRuntime(runtimeId) {
  const next = String(runtimeId || '').trim();
  if (String(queuedProjectionRuntimeId || '').trim() === next) return;
  setQueuedProjectionRuntimeId(next || null);
  setQueuedTexts([]);
  setPendingQueuedCount(0);
  setLocalQueuedInputPending(false);
  if (queuedProjectionRuntimeId) {
    // 既有公开命名空间协议（sse-client 的排队快照缓存对外面）
    const cached = window.ClawFW?.SseClient?.getLastQueuedSnapshot?.(queuedProjectionRuntimeId);
    if (cached && Array.isArray(cached.items)) {
      const texts = window.ClawFW?.SseClient?.reconcileQueuedTexts?.(
        cached.items, Date.now(), queuedProjectionRuntimeId) || [];
      setQueuedTexts(texts.slice());
      // 待发送计数只认未被领取的用户输入：已 claim（inputLease）的项正在
      // 执行，不是排队（与 reconcileQueuedTexts 的展示过滤同一语义）
      setPendingQueuedCount(cached.items.filter((item) => item?.kind !== 'reminder' && !item?.inputLease).length);
    }
  }
  setLastQueueBubbleSignature('');
}

export function handlePersistentInputKey(event) {
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229
    || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  if (!event.repeat) return submitQueuedInput();
}

function hasAttachments(key) {
  return !!(_pendingImageBuckets.get(key)?.length || window.SessionReference?.peek?.(key)?.length
    || peekTopicReferences(key).length || peekFileReferences(key).length || window.ClawSlash?.hasPendingPrompts?.(key));
}

function hasSendableDraft(textarea) {
  return !!(textarea && (textarea.value.trim() || hasAttachments(_imageBucketKey())));
}

/**
 * 本次发送会激活的技能名（临时行技能药丸的数据来源）。
 *
 * 技能类 prompt 命令的 ref 形如 `skill.<技能名>`（capability 注册时按
 * `skill.` 前缀声明，见框架 skill feature 的 getCapabilities）。这里取的是
 * ref 去掉前缀后的**完整技能名**，不是输入框 pill 上的 /短名：正式行药丸读
 * 的是框架写入的 `tag.skill`（同样是完整技能名），两边用同一个名字才能保证
 * 临时行被权威行替换时文字不变。
 *
 * 去重并按首次出现顺序保留，与框架侧按 Set 逐条注入、每条一个系统行的顺序
 * 一致。其他前缀（feature 的 invoke/prompt 命令）不产生技能药丸。
 */
function _skillActivationsFromPrompts(prompts) {
  const names = [];
  for (const cmd of Array.isArray(prompts) ? prompts : []) {
    const ref = typeof cmd?.ref === 'string' && cmd.ref ? cmd.ref : cmd?.name;
    if (typeof ref !== 'string' || !ref.startsWith('skill.')) continue;
    const name = ref.slice('skill.'.length);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * 把一份完整草稿放回 composer，仅当该会话当前没有草稿。
 *
 * 「已有草稿」= 附件键下挂了任何附件、草稿缓存槽位非空、或输入框正绑定该会话
 * 且有现值；三者任一成立即整体跳过，不做部分合并——用户正在输入的内容不被
 * 回来的草稿打断或混入。两个调用方：发送失败的 recoverSubmission（草稿来自
 * 提交前捕获的 draft）与回退预填（草稿来自被回退消息的记录，见
 * rollback-draft-restore）。附件各走各域的 restore，键都是附件键：图片进桶、
 * 三类引用进各自选择器、药丸进 slash 暂存桶。
 *
 * 返回是否写入。
 */
export function restoreDraftToComposer(draft, cacheKey, attachmentKey) {
  if (hasAttachments(attachmentKey) || _hasSessionInputDraft(cacheKey)) return false;
  const live = document.getElementById('input-persistent');
  const boundKey = live ? (live.dataset?.sessionKey || window._getSessionInputCacheKey()) : null;
  if (boundKey === cacheKey && live.value) return false;
  if (draft.value && !prefillSessionInputDraft(draft.value, cacheKey)) return false;
  if (draft.images.length) _pendingImageBuckets.set(attachmentKey, draft.images);
  window.SessionReference?.restore?.(draft.sessionRefs, attachmentKey);
  restoreTopicReferences(draft.topicRefs, attachmentKey);
  restoreFileReferences(draft.fileRefs, attachmentKey);
  window.ClawSlash?.restorePrompts?.(draft.prompts, attachmentKey);
  if (_imageBucketKey() === attachmentKey) _renderAttachmentPreview();
  return true;
}

/**
 * 回退草稿写回：draft.images 是图片库引用（rollback-draft-restore 已判定在
 * 当前主机可达），这里转成桶条目后交给 restoreDraftToComposer。主机键按发起
 * 回退时绑定的 runtime 记，与发送解析器的目标判定同源。
 */
export function restoreRollbackDraft(draft, cacheKey, attachmentKey, runtimeId) {
  const images = (Array.isArray(draft?.images) ? draft.images : [])
    .map(ref => imageEntryFromReference(ref, runtimeId))
    .filter(Boolean);
  return restoreDraftToComposer({ ...draft, images }, cacheKey, attachmentKey);
}

function recoverSubmission(draft, cacheKey, attachmentKey, sendId, error, outcomeUnknown) {
  let restoredOnce = false;
  const restoreIfEmpty = () => {
    if (restoredOnce) return false;
    if (!restoreDraftToComposer(draft, cacheKey, attachmentKey)) return false;
    restoredOnce = true;
    return true;
  };
  const restored = !outcomeUnknown && restoreIfEmpty();
  const choice = error?.legacyCode === 'input_mode_conflict' || error?.code === 'input_mode_conflict';
  const cancelled = error?.legacyCode === 'command_cancelled' || error?.code === 'command_cancelled';
  const zh = getCurrentLanguage() === 'zh';
  const id = `composer-unsent-${sendId}`;
  window.ClawToast?.show?.({
    id,
    status: !error || choice || cancelled ? 'info' : 'error',
    title: outcomeUnknown ? (zh ? '未确认消息是否送达' : 'Message delivery not confirmed')
      : !error ? (zh ? '会话已切换，消息尚未发送' : 'Conversation changed; message not sent')
      : cancelled ? (zh ? '消息已被停止操作取消' : 'Message was cancelled by a stop')
      : choice ? (zh ? '请先完成选择' : 'Please complete the pending choice first')
        : (zh ? '消息发送失败' : 'Failed to send message'),
    description: [error?.message, restored
      ? (zh ? '输入内容已保留，可在原对话重试。' : 'Your draft is preserved in the original conversation.')
      : (zh ? '原对话的输入框空闲后，可以取回这条草稿。'
        : 'Recover this draft once the original composer is empty.'),
    outcomeUnknown && (zh ? '请先检查聊天记录和队列，避免重复发送。'
      : 'Check the conversation and its queue before resending.')].filter(Boolean).join('\n'),
    ...(restored ? { autoDismiss: 6000 } : {
      autoDismiss: 0,
      closable: outcomeUnknown,
      action: {
        label: zh ? '取回草稿' : 'Recover draft',
        onClick: () => {
          if (!_submitInFlight && restoreIfEmpty()) window.ClawToast?.dismiss?.(id);
        },
      },
    }),
  });
}

export async function submitQueuedInput() {
  if (_submitInFlight) return;
  if (voiceRecording || voiceStopping || voiceTranscribing) {
    setVoicePendingSend(true);
    if (voiceRecording) window.stopVoiceRecording();
    return;
  }
  const textarea = document.getElementById('input-persistent');
  if (!hasSendableDraft(textarea)) return;
  const targetRuntimeId = currentRuntimeAgentId;
  // 桥接期：定义于 session-view-state（会话视图状态域收敛时改 import）
  const viewToken = window.captureSessionViewToken(targetRuntimeId);
  const echoFromIndex = currentMessages.length;
  // 一致性校验后的线程输入目标（getActiveThreadInputTarget）：全局指向与
  // 当前视图不符（用户已切走、残留未清）时为 null——消息走当前视图常规
  // 路径，绝不串到别的线程（会话绝对隔离）。
  const activeConversation = window.getActiveThreadInputTarget?.();
  const visit = readConversationVisit();
  const threadVisit = visit?.kind === 'thread' ? visit : null;
  if (threadVisit && (threadVisit.threadId !== activeConversation?.threadId
      || typeof window.submitThreadInput !== 'function')) return;
  if (!targetRuntimeId && !activeConversation?.threadId) return;
  const targetCacheKey = textarea.dataset.sessionKey || window._getSessionInputCacheKey();
  // 图片桶 key 同步捕获（与 targetCacheKey 同款防漂移语义）：await 期间切换
  // 会话后，resolve / 成功清空只作用于发起会话的桶。
  const targetImageKey = _imageBucketKey();
  const stillCurrent = () => readConversationVisit() === visit
    && (!!threadVisit || isSessionViewTokenCurrent(viewToken));
  const slash = window.ClawSlash;
  const draft = { value: textarea.value, images: _pendingImageBuckets.get(targetImageKey) || [],
    sessionRefs: [], topicRefs: [], fileRefs: [], prompts: [] };
  let accepted = false;
  let posted = false;
  let rejection;
  let cancelOptimisticEcho = null;
  const sendId = newIdempotencyKey();
  _submitInFlight = true;
  try {
    _setActionBtnSending();
    // Capture the entire draft before the first await. From here on the editor
    // is for the next message; neither preparation nor success writes to it.
    clearComposerDraft(textarea, targetCacheKey);
    _pendingImageBuckets.delete(targetImageKey);
    draft.sessionRefs = window.SessionReference?.consume?.() || [];
    draft.topicRefs = consumeTopicReferences();
    draft.fileRefs = consumeFileReferences(targetImageKey);
    draft.prompts = slash?.takePrompts?.(targetImageKey) || [];
    _renderAttachmentPreview();
    textarea.focus?.();
    window._requestNotifyPermission();

    const { images, failedCount } = await _resolvePendingImagesForTarget(targetRuntimeId, draft.images);
    if (!stillCurrent()) return;
    if (failedCount) throw new Error(getCurrentLanguage() === 'zh'
      ? '部分图片上传失败：请重试或移除失败的附件'
      : 'Some image uploads failed: retry or remove the failed attachments');
    const { text, capabilityActivations } = draft.prompts.length
      ? slash.preparePrompts(draft.prompts, draft.value.trim())
      : { text: draft.value.trim(), capabilityActivations: [] };
    // 临时行技能药丸与激活字段同一来源（draft.prompts 在首个 await 前已捕获）
    const skillActivations = _skillActivationsFromPrompts(draft.prompts);
    const metadata = {
      ...(draft.sessionRefs.length ? { 'session-reference': draft.sessionRefs } : {}),
      ...(draft.topicRefs.length ? { [TOPIC_REF_METADATA_KEY]: draft.topicRefs } : {}),
      ...(draft.fileRefs.length ? { [FILE_REF_METADATA_KEY]: draft.fileRefs } : {}),
    };
    const payload = {
      text: text || ' ',
      source: 'chat-composer',
      ...(capabilityActivations.length ? { capabilityActivations } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {}),
    };

    posted = true;
    if (activeConversation?.threadId && typeof window.submitThreadInput === 'function') {
      // 临时回显的前提是「输入会被运行时立即消费」：存在可接收的运行时，且它当前
      // 没有在执行。执行中发送的输入排在当前轮次之后，由既有排队气泡呈现；线程
      // 等待表面（尚无运行时）发送的输入进入线程收件箱暂存。这两种情形不走回显，
      // 呈现与回显引入前完全一致。回显只提前呈现，不改变任何输入的去向。
      const consumedImmediately = !!targetRuntimeId && !window.isRuntimeCalling(targetRuntimeId);
      if (consumedImmediately) {
        cancelOptimisticEcho = window.ClawFW?.pushOptimisticUserEcho?.({ text, images, matchImages: images,
          skillActivations, sessionReferences: draft.sessionRefs, topicReferences: draft.topicRefs, fileReferences: draft.fileRefs,
          fromIndex: echoFromIndex, requireCommandIdentity: true, runtimeId: targetRuntimeId }) || null;
      }
      const result = await window.submitThreadInput(activeConversation.threadId, { ...payload, images });
      accepted = true;
      if (!stillCurrent()) {
        cancelOptimisticEcho?.();
        cancelOptimisticEcho = null;
        return;
      }
      cancelOptimisticEcho?.bindCommandId?.(result?.commandId);
      if (result?.commandId && cancelOptimisticEcho && !cancelOptimisticEcho.bindCommandId) {
        // A partially installed UI host must not leave an untracked temporary row.
        cancelOptimisticEcho();
        cancelOptimisticEcho = null;
      }
      // 桥接期：定义于 recap-hint（recap-hint 域桥键，离开摘要域收敛时改 import）
      window._clearRecapForNewMessage();
      window.refreshThreads?.(true);
      // 桥接期：定义于 p2-w2-3a-queue-projection（队列投影域收敛时改 import）
      window.updateQueueIndicator();
      // 线程寻址端点只回答两件事：输入是否被接住（HTTP 成功 = 是），以及
      // 本次投递尝试是否当场送达（deliveryAttempt.delivered）。交接挡板 /
      // head runtime 未就绪时 delivered=0 是正常状态——指令已在 Thread Inbox，
      // 由 runtime-ready / head 推进触发点补投。
      //
      // 因此：送达 = 安静成功（不弹常驻提示）；未送达 = 提示「已暂存」。
      // 正常对话的成功发送不弹 toast。
      const delivered = Number(result?.deliveryAttempt?.delivered) > 0;
      if (!delivered || typeof result?.commandId !== 'string' || !result.commandId) {
        cancelOptimisticEcho?.();
        cancelOptimisticEcho = null;
      }
      if (delivered) {
        // 已送达的线程命令保留 DOM 临时回显，等权威 transcript 按 commandId 收敛；
        // 仍在 Inbox / Viewer 队列中的命令由既有队列投影接管。以下运行状态与
        // 跟随逻辑沿用既有线程发送行为。
        // Thread delivery may have used a different head than the one at
        // click time. Only the legacy path infers a Runtime from the request.
        if (!threadVisit && targetRuntimeId) {
          clearInterruptSuppression(targetRuntimeId);
          window._markAgentCallStartedForNotify(targetRuntimeId); // 桥接期：desktop-notify（classic）
          callActivity._agentCallActive.set(targetRuntimeId, true);
          _syncPersistentActionButton();
          window.renderAgentList(); // 桥接期：sidebar-render（classic）
        }
        if (isSessionViewTokenCurrent(viewToken)) {
          if (typeof window.beginFollowLatestEntryWindow === 'function') window.beginFollowLatestEntryWindow();
          if (typeof window.requestFollowLatest === 'function') {
            window.requestFollowLatest({ forceEnable: true, behavior: 'auto' });
          }
          window.ClawFW?.requestImmediatePoll?.();
        }
      } else {
        window.ClawToast?.show?.({
          id: `thread-staged-input-${activeConversation.threadId}`,
          status: 'info',
          title: getCurrentLanguage() === 'zh'
            ? '已暂存 · 新会话就绪后自动继续'
            : 'Staged · will continue in the successor session',
          autoDismiss: 5000,
        });
      }
      return;
    }

    const sessionId = visit?.kind === 'session' ? visit.sessionId : viewToken?.identity?.sessionId;
    const res = await fetch(`/api/agents/${targetRuntimeId}/user-turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': sendId },
      body: JSON.stringify({ ...payload, ...(images.length ? { images } : {}), ...(sessionId ? { sessionId } : {}),
        operationId: `user-turn:${Date.now()}` }),
    });
    if (res.ok) {
      const delivery = await res.json().catch(() => null);
      if (delivery?.success !== true || delivery.ok === false
        || !['input', 'queued', 'thread_queued', 'consumed', 'direct', 'delivered'].includes(delivery.delivery)) {
        // The request may already have taken effect; keep it recoverable without resending.
        const zh = getCurrentLanguage() === 'zh';
        throw new Error(zh ? '未收到有效的发送回执。' : 'No valid delivery receipt was received.');
      }
      accepted = true;
      const stillOwnsView = !!stillCurrent();
      if (stillOwnsView) {
        window._clearRecapForNewMessage(); // 桥接期：定义于 recap-hint
        // 桥接期：定义于 chat-viewport（聊天视口域收敛时改 import）
        window.beginFollowLatestEntryWindow();
        window.requestFollowLatest({ forceEnable: true, behavior: 'auto' });
      }
      // 只有当 agent 正在 calling 时才显示排队气泡。
      // agent 空闲时后端会立即消费输入，不需要排队指示。
      if (delivery.delivery === 'thread_queued') {
        // 网关域判定（R6）：线程 head 的输入一律先入 Thread Inbox 再做
        // 即时投递尝试。deliveryAttempt.delivered > 0 表示已当场送达
        // 运行中的 head 会话，反馈对齐直投成功路径；仅真滞留（交接挡板
        // / hold / runtime 未就绪）才提示已暂存。刷新线程数据以同步
        // pendingTexts（真滞留时渲染暂存气泡）。
        window.refreshThreads?.(true);
        window.updateQueueIndicator(); // 桥接期：定义于 p2-w2-3a-queue-projection
        if (Number(delivery.deliveryAttempt?.delivered) > 0) {
          if (targetRuntimeId) {
            clearInterruptSuppression(targetRuntimeId);
            window._markAgentCallStartedForNotify(targetRuntimeId); // 桥接期：desktop-notify
            callActivity._agentCallActive.set(targetRuntimeId, true);
            _syncPersistentActionButton();
            window.renderAgentList(); // 桥接期：sidebar-render
          }
        } else {
          window.ClawToast?.show?.({
            id: `thread-staged-gw-${targetRuntimeId}`,
            status: 'info',
            title: getCurrentLanguage() === 'zh' ? '已暂存 · 新会话就绪后自动继续' : 'Staged · will continue in the successor session',
            autoDismiss: 5000,
          });
        }
      } else if (delivery.delivery === 'queued') {
        // SSE 乱序防护（F5）：事件帧先到时快照已含该排队项，POST 响应后到
        // 不再乐观 push，避免气泡瞬时重复（约 1s 才能对账消除）
        const queueClient = window.ClawFW?.SseClient;
        const queueText = text || (images.length ? '🖼' : '') || ' ';
        const shouldProject = !delivery.id || !queueClient?.noteQueuedOptimistic
          || queueClient.noteQueuedOptimistic(delivery.id, queueText, targetRuntimeId);
        if (shouldProject && stillOwnsView) {
          // 乐观气泡只写入提交目标的投影：await 期间用户可能已切走，新会话
          // 的输入面不冒出本会话的排队文本（服务端队列与 SSE 乐观锚点仍
          // 完整记录，切回时经快照恢复）。
          setLocalQueuedInputPending(true);
          setPendingQueuedCount(pendingQueuedCount + 1);
          queuedTexts.push(text || (images && images.length ? '🖼' : '') || ' ');
        }
        window.updateQueueIndicator(); // 桥接期：定义于 p2-w2-3a-queue-projection
      } else if (targetRuntimeId && delivery.delivery !== 'consumed') {
        // 空闲直投（lease / 即时消费）：乐观回显先上屏，真实消息经
        // poll 回流后由对账无缝替换；排队路径走上方气泡，不回显。
        // 技能与引用 chips 随乐观气泡呈现，与正式行同一批渲染
        // 函数、同一顺序；正式行的数据来源是随后写入的提醒系统消息 tag。
        if (stillOwnsView) {
          window.ClawFW?.pushOptimisticUserEcho?.({ text, images, skillActivations,
            sessionReferences: draft.sessionRefs, topicReferences: draft.topicRefs, fileReferences: draft.fileRefs,
            fromIndex: echoFromIndex });
        }
        clearInterruptSuppression(targetRuntimeId);
        window._markAgentCallStartedForNotify(targetRuntimeId); // 桥接期：desktop-notify
        callActivity._agentCallActive.set(targetRuntimeId, true);
        _syncPersistentActionButton();
        window.renderAgentList(); // 桥接期：sidebar-render
      }
      // 排队乐观态/提交完成后的状态变化（工单 037）：声明变更即可，
      // 渲染器按签名差异决定是否重建。
      window.notifyInputSurfaceChanged(currentInputRequests || []); // 桥接期：定义于 input-render
      // 削掉 0–300ms 轮询相位：立即取一轮状态/消息（in-flight 自守卫）
      window.ClawFW?.requestImmediatePoll?.();
    } else {
      const error = await res.json().catch(() => ({}));
      const submissionError = new Error(error.error || error.message || `HTTP ${res.status}`);
      // 服务端 operation-contract 把 viewer 的具体拒因归一成稳定码
      // （input_mode_conflict → code=operation_rejected），原码进 legacyCode；
      // 判定必须同时看两处，否则 choice 竞态窗口的 409 退化成通用失败提示。
      submissionError.status = res.status;
      submissionError.code = error.code || '';
      submissionError.legacyCode = error.legacyCode || '';
      throw submissionError;
    }
  } catch (e) {
    console.error(accepted ? '消息已发送，界面更新失败:' : '排队输入提交失败:', e);
    rejection = e;
  } finally {
    try {
      if (!accepted) {
        cancelOptimisticEcho?.();
        recoverSubmission(draft, targetCacheKey, targetImageKey, sendId, rejection,
          posted && (!Number.isInteger(rejection?.status) || rejection.status >= 500
            || (rejection.status >= 200 && rejection.status < 300)));
      }
    } finally {
      _submitInFlight = false;
      _syncPersistentActionButton();
    }
  }
}

// { ok: true, receipt } 表示收到宿主判定，不代表原轮已停止。
// 未确认时保留原操作并提供查询入口，不从运行状态反推回执。
export async function interruptAgent() {
  if (!currentRuntimeAgentId) return { ok: false, reason: 'no-runtime' };
  const targetRuntimeId = currentRuntimeAgentId;
  if (isInterruptSuppressed(targetRuntimeId)) return { ok: false, reason: 'suppressed' };
  // 桥接期：定义于 runtime-status（运行时状态域收敛时改 import）
  const observed = lastNotificationStatusPayload;
  const stop = createManualStopRequest(targetRuntimeId, observed?.stopTarget);
  if (!stop) {
    window.ClawFW?.requestImmediatePoll?.();
    window.ClawToast?.error?.(getCurrentLanguage() === 'zh' ? '当前轮次尚未确认，请刷新状态后再停止' : 'The current turn is not confirmed yet');
    return { ok: false, reason: 'no-stop-target' };
  }
  markInterruptPending(targetRuntimeId, getNotificationCallStartedAt(observed));
  _setActionBtnInterrupting();
  // 明确展示过渡态，直到同一 call 的终态到达。
  const statusEl = document.getElementById('notification-status');
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.className = 'notification-status active is-interrupting';
    const phaseEl = document.getElementById('notification-phase');
    const summaryEl = document.getElementById('notification-summary');
    const metricsEl = document.getElementById('notification-metrics');
    if (phaseEl) phaseEl.textContent = getCurrentLanguage() === 'zh' ? '正在停止…' : 'Stopping…';
    if (summaryEl) summaryEl.textContent = getCurrentLanguage() === 'zh'
      ? '等待当前步骤安全退出'
      : 'Waiting for the current step to exit safely';
    if (metricsEl) metricsEl.innerHTML = '';
  }
  setLastRenderedNotificationRuntime(null);
  window.renderAgentList(); // 桥接期：sidebar-render（classic）

  try {
    const receipt = await stop();
    window.ClawFW?.requestImmediatePoll?.();
    if (receipt.admission !== 'accepted' || receipt.outcome || receipt.targetRetired) {
      clearInterruptSuppression(targetRuntimeId);
      if (normalizeAgentIdentity(currentRuntimeAgentId) === normalizeAgentIdentity(targetRuntimeId)) _syncPersistentActionButton();
    }
    return { ok: true, receipt };
  } catch (e) {
    if (!e.unconfirmed) console.error('[Manual stop] request rejected:', e);
    clearInterruptSuppression(targetRuntimeId);
    if (normalizeAgentIdentity(currentRuntimeAgentId) === normalizeAgentIdentity(targetRuntimeId)) {
      _syncPersistentActionButton();
      // 桥接期：updateNotificationStatus 定义于 runtime-status（classic）
      window.updateNotificationStatus(lastNotificationStatusPayload || null);
    }
    window.renderAgentList(); // 桥接期：sidebar-render（classic）
    if (!e.unconfirmed) {
      window.ClawToast?.show?.({
        id: `interrupt-failed-${targetRuntimeId}`,
        status: 'error',
        title: getCurrentLanguage() === 'zh' ? '停止请求未受理' : 'Stop request not accepted',
        description: e instanceof Error ? e.message : String(e),
      });
    }
    return { ok: false, reason: e.unconfirmed ? 'unconfirmed' : 'request-failed', error: e };
  }
}

// ── 启动上次对话结束时间计时器 ───

_callFinishTimerInterval = setInterval(_renderLastCallElapsed, 1000);

// ── 分发器动作（原模板内联事件收编，命名空间 composer.*）──────────
window.ClawFW.actions.registerMany({
  'composer.removePendingImage': (el, event, idx) => removePendingImage(idx),
});

// ── 兼容桥（未迁移消费方收敛后注销）────────────────────────────────────────
// 函数键落 `persistent-input-api` 域：状态键的域（input-queue / input-call-elapsed）
// 已由 p2-w2-3a-* owner claim，且与本文件函数无归属关系；函数键独立成域，
// 便于逐键按消费面归零注销。
const BRIDGE_FUNCTIONS = {
  renderPersistentInput,
  rebindQueueProjectionForRuntime,
  _renderLastCallElapsed,
  resetCallElapsedForSwitch,
  _ensureInputMetaBar,
  _cleanupInputMetaBar,
  _interactiveSurfaceOccupiesInput,
  _renderAttachmentPreview,
  migratePendingInputImages,
  _syncPersistentActionButton,
  submitQueuedInput,
};

// 逐键消费方（grep public/，排除定义方）与注销条件：
//   renderPersistentInput            ← input-render（window.）
//   rebindQueueProjectionForRuntime  ← input-render / p2-w2-3a-queue-projection（window.）
//   _renderLastCallElapsed           ← input-render（window.）/ runtime-status（裸调用）
//   resetCallElapsedForSwitch        ← runtime-status（typeof 裸守卫）
//   _ensureInputMetaBar              ← recap-hint（window.）
//   _cleanupInputMetaBar             ← recap-hint（window.）
//   _interactiveSurfaceOccupiesInput ← p2-w2-3a-queue-projection（window.）
//   _renderAttachmentPreview         ← session-reference-picker（window.，typeof 守卫）
//   migratePendingInputImages        ← thread-store（window.，可选链；原为散装 window 赋值）
//   _syncPersistentActionButton      ← app-main / sidebar-render（闭包内裸调用）/
//                                      input-actions / generative-ui-panel（window.）
//   submitQueuedInput                ← voice-input（window.）
// 注销条件：以上消费方迁 ESM 并改为 import 之后。
window.KernelState.defineKey('persistent-input-api', 'renderPersistentInput', renderPersistentInput);
window.KernelState.defineKey('persistent-input-api', 'rebindQueueProjectionForRuntime', rebindQueueProjectionForRuntime);
window.KernelState.defineKey('persistent-input-api', '_renderLastCallElapsed', _renderLastCallElapsed);
window.KernelState.defineKey('persistent-input-api', 'resetCallElapsedForSwitch', resetCallElapsedForSwitch);
window.KernelState.defineKey('persistent-input-api', '_ensureInputMetaBar', _ensureInputMetaBar);
window.KernelState.defineKey('persistent-input-api', '_cleanupInputMetaBar', _cleanupInputMetaBar);
window.KernelState.defineKey('persistent-input-api', '_interactiveSurfaceOccupiesInput', _interactiveSurfaceOccupiesInput);
window.KernelState.defineKey('persistent-input-api', '_renderAttachmentPreview', _renderAttachmentPreview);
window.KernelState.defineKey('persistent-input-api', 'migratePendingInputImages', migratePendingInputImages);
window.KernelState.defineKey('persistent-input-api', '_syncPersistentActionButton', _syncPersistentActionButton);
window.KernelState.defineKey('persistent-input-api', 'submitQueuedInput', submitQueuedInput);

window.KernelState.claim('persistent-input-api', {
  get(key) {
    return BRIDGE_FUNCTIONS[key];
  },
  set(key, value) {
    BRIDGE_FUNCTIONS[key] = value;
  },
});

// 测试缝（P4 迁移）：发送窗口计时 / 胶囊起始确认 / 图片桶是模块私有状态
// （零生产跨文件消费方，不上桥）。迁移前的用例经全局词法作用域直接读写它们；
// ESM 后词法绑定对外不可写，这里给出显式读写入口，不参与生产逻辑。
export const __testInputState = {
  get submitInFlight() { return _submitInFlight; },
  set submitInFlight(value) { _submitInFlight = value; },
  get runCapsuleStartAt() { return _runCapsuleStartAt; },
  set runCapsuleStartAt(value) { _runCapsuleStartAt = value; },
  get runCapsuleStartConfirmed() { return _runCapsuleStartConfirmed; },
  set runCapsuleStartConfirmed(value) { _runCapsuleStartConfirmed = value; },
  get pendingImageBuckets() { return _pendingImageBuckets; },
  /** 当前会话的待发送桶（同一引用，测试用它播种/观察附件）。 */
  get imageBucket() { return _imageBucket(); },
};
