// template-engine.js
// Phase 2d-2: 模板引擎 / 工具渲染（Domain O-b）
// 从 app-ui.js 提取的模板加载、解析与渲染函数
//
// ESM（P2 迁移）：跨文件依赖全部显式——已迁模块直接 import（markdown-utils 的
// escapeHtml、agent-loader 的模板映射与重载入口、会话/渲染状态、会话切换引导
// 标志）；仍 classic 的 window 可达函数（renderCurrentMainView /
// isWorkspaceSurfaceUnit）晚绑定调用，行内注明归属。仍有 classic 消费方的入口经
// KernelState 桥键（template-engine 域）提供，文件尾部统一注册。

import { escapeHtml } from './markdown-utils.js';
import { FEATURE_TEMPLATE_MAP, loadFeatureTemplateMap } from './agent-loader-host.js';
import { currentRuntimeAgentId } from './orchestration-state.js';
import { currentMessages, toolRenderConfigs, TOOL_NAMES } from './session-view-storage.js';
import { setLastRenderedChatSig } from './render-entry-state.js';
import { sessionSwitch } from './p2-bootstrap-session-switch.js';
import { getAgentRuntimeId } from './identity.js';

// 内置模板：恒可用、不进缓存，也不推进模板代次。工具配置显式引用这些名称时
// 直接渲染；真实模板尚未装载时由 resolveTemplateFn 回落内置 json（首屏降级态，
// 模板装载成功后模板代次变化驱动重建为真实模板）。
const RENDER_TEMPLATES = {
  'math': {
    call: (args) => {
      const expression = args?.expression ?? args?.input ?? JSON.stringify(args ?? {});
      return `<div class="bash-command">${escapeHtml(String(expression))}</div>`;
    },
    result: (data, success) => {
      if (!success) return formatError(data);
      const value = typeof data === 'object' && data !== null && 'result' in data ? data.result : data;
      if (typeof value === 'string') return `<pre class="bash-output">${escapeHtml(value)}</pre>`;
      return renderJsonHighlight(value);
    }
  },
  'user-input': {
    call: (args) => renderJsonHighlight(args),
    result: (data, success) => {
      if (!success) return formatError(data);
      if (typeof data === 'string') return `<pre class="bash-output">${escapeHtml(data)}</pre>`;
      return renderJsonHighlight(data);
    }
  },
  'json': {
    call: (args) => renderJsonHighlight(args),
    result: (data, success) => {
      if (!success) return formatError(data);
      return renderJsonHighlight(data);
    }
  }
};

// 模板缓存（只存 Feature 模块导出的真实模板；内置模板 RENDER_TEMPLATES 恒可用，不入缓存）
const templateCache = new Map();

// 模板代次：真实模板可用性每变化一次（装载成功 / 清空）递增。渲染签名
// （chat-renderer buildChatRenderSignature）包含它：首屏在模板到达前回退
// JSON 的渲染去重签名与 HTML 缓存条目因此同时失效，预热完成后必然重建，
// 不会停留在 JSON 回退。
let templateEpoch = 0;

// 缓存代：清空（切换 runtime）递增。清空前在飞的模板 import 完成后不得写入
// 新缓存——不同 runtime 的 /res/ URL 不同（ADR-0038），写入即跨会话污染。
let templateCacheGeneration = 0;

// 同名模板单飞装载表：并发预热共用同一次 import。
const templateLoads = new Map();

// 同代内每个模板问题只告警一次，轮询重试不重复刷日志。
const warnedTemplateIssues = new Set();

export function getTemplateEpoch() {
  return templateEpoch;
}

// 焦点 runtime 切换时清空模板缓存（agent-data-loader.js 调用）：
// FEATURE_TEMPLATE_MAP 按焦点 agent 重新拉取，/res/ URL 按 agentId 寻址
// （ADR-0038，同名模板在不同 runtime 指向不同 URL），切换即整体失效。
// 内置模板（RENDER_TEMPLATES）恒可用，无需重建。
export function clearFeatureTemplateCache() {
  templateCache.clear();
  templateLoads.clear();
  warnedTemplateIssues.clear();
  templateCacheGeneration += 1;
  templateEpoch += 1;
}

function warnTemplateIssueOnce(issueKey, ...args) {
  if (warnedTemplateIssues.has(issueKey)) return;
  warnedTemplateIssues.add(issueKey);
  console.warn(...args);
}

function isBuiltinTemplate(templateName) {
  return Object.prototype.hasOwnProperty.call(RENDER_TEMPLATES, templateName);
}

/** 模板名当前是否可直接渲染：已缓存的真实模板或内置模板。 */
export function isTemplateAvailable(templateName) {
  return templateCache.has(templateName) || isBuiltinTemplate(templateName);
}

// DOM node budget: each line is ONE node — the line number is drawn by a CSS
// fixed data-line pseudo-element (components.css), and JSON punctuation spans are
// stripped below because github-dark leaves them the base color (invisible
// weight). For 500-line tool results that's 500 nodes, most invisible
// (collapsed to 160px). Cap at 200 lines and offer "click to expand" to keep
// the DOM lean while preserving data access.
const MAX_HIGHLIGHT_LINES = 200;
const _fullHighlightData = new Map();
let _highlightIdCounter = 0;

export function clearTruncatedHighlightData() {
  _fullHighlightData.clear();
}

// 全量渲染 HTML 复用时，渲染层缓存的是上一次构建的字符串；截断数据的 id
// 已固化在字符串里，展开动作只能查回这份表，所以随 HTML 一起存取的接口。
export function getTruncatedHighlightDataEntries() {
  return Array.from(_fullHighlightData.entries());
}

export function restoreTruncatedHighlightDataEntries(entries) {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (Array.isArray(entry) && entry.length === 2) _fullHighlightData.set(entry[0], entry[1]);
  }
}

// github-dark defines no color for .hljs-punctuation: it inherits the base
// text color, so these spans render identically to bare text while being the
// single largest node class in tool rows. Unwrap them (keep the inner text).
function stripHljsPunctuationSpans(html) {
  return html.replace(/<span class="hljs-punctuation">([^<]*)<\/span>/g, '$1');
}

// Feature Read templates still emit their own line-number/content spans.
// Normalize at the template boundary too, preserving explicit source offsets.
// Fixed line numbers avoid CSS counters traversing hidden historical content.
function compactCodeReadMarkup(html) {
  if (typeof html !== 'string' || !html.includes('code-read-line')) return html;
  return stripHljsPunctuationSpans(html).replace(
    /<div class="code-read-line"><span class="code-read-line-num">(\d+|\s*)<\/span><span class="code-read-content">([\s\S]*?)<\/span><\/div>/g,
    (_, line, content) => '<div class="code-read-line" data-line="' + line.trim() + '">' + content + '</div>',
  );
}

export function renderJsonHighlight(data) {
  const displayData = typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data);
  const lines = displayData.split('\n');
  const isTruncated = lines.length > MAX_HIGHLIGHT_LINES;
  const effectiveLines = isTruncated ? lines.slice(0, MAX_HIGHLIGHT_LINES) : lines;

  let html = '<div class="code-read-container">' + effectiveLines.map((line, index) => {
    let highlighted;
    try { highlighted = stripHljsPunctuationSpans(hljs.highlight(line, { language: 'json' }).value); }
    catch (e) { highlighted = escapeHtml(line); }
    return '<div class="code-read-line" data-line="' + (index + 1) + '">' + highlighted + '</div>';
  }).join('');

  if (isTruncated) {
    const id = 'trunc-' + (++_highlightIdCounter);
    _fullHighlightData.set(id, data);
    const remaining = lines.length - MAX_HIGHLIGHT_LINES;
    html += '<div class="code-read-truncated" data-expand-id="' + id + '" data-action="templates.expandTruncated">'
      + '&hellip; ' + remaining + ' more lines (click to expand)</div>';
  }

  html += '</div>';
  return html;
}

function expandTruncatedResult(el) {
  const id = el.getAttribute('data-expand-id');
  const data = _fullHighlightData.get(id);
  if (!data) return;

  const container = el.closest('.code-read-container');
  if (!container) return;

  const displayData = typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data);
  const lines = displayData.split('\n');
  container.innerHTML = lines.map((line, index) => {
    let highlighted;
    try { highlighted = stripHljsPunctuationSpans(hljs.highlight(line, { language: 'json' }).value); }
    catch (e) { highlighted = escapeHtml(line); }
    return '<div class="code-read-line" data-line="' + (index + 1) + '">' + highlighted + '</div>';
  }).join('');

  _fullHighlightData.delete(id);
}

function formatError(data) {
   const text = typeof data === 'object' ? JSON.stringify(data, null, 2) : String(data);
   return `<div class="tool-error">
     <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>
     <span>${escapeHtml(text)}</span>
   </div>`;
}

function interpolateTemplate(template, data) {
  return template.replace(/{{(\w+)}}/g, (_, key) => {
    const value = data[key];
    return value !== undefined ? String(value) : `{{${key}}}`;
  });
}

export function applyTemplate(template, data, success = true, args = {}) {
  if (typeof template === 'function') {
    return compactCodeReadMarkup(template(data, success, args));
  }
  // 处理内联模板对象 { call: ..., result: ... }
  if (typeof template === 'object' && template !== null) {
    const fn = template.result || template.call;
    if (typeof fn === 'function') {
      return compactCodeReadMarkup(fn(data, success, args));
    }
    if (typeof fn === 'string') {
      return compactCodeReadMarkup(interpolateTemplate(fn, data));
    }
  }
  return compactCodeReadMarkup(interpolateTemplate(template, data));
}

export function parseToolResult(content, display) {
  let result;
  try {
    const json = JSON.parse(content);
    if (json && typeof json === 'object' && 'success' in json && 'result' in json) {
      let data = json.result;
      // Try to unwrap double-encoded JSON strings
      if (typeof data === 'string') {
         try {
            if (data.trim().startsWith('"') || data.trim().startsWith('{') || data.trim().startsWith('[')) {
                const parsed = JSON.parse(data);
                data = parsed;
            }
         } catch (e) {
            // Not a JSON string, keep as is
         }
      }
      result = { success: json.success, data: data };
    } else {
      result = { success: true, data: content };
    }
  } catch (e) {
    result = { success: true, data: content };
  }
  // Merge display-only data (e.g. write tool's diff) that bypassed LLM injection.
  // rewrittenCall 是改写标注元数据（ADR-0023），单独走工具卡片头部渲染，不并入结果数据
  if (display && typeof display === 'object') {
    const displayData = { ...display };
    delete displayData.rewrittenCall;
    if (Object.keys(displayData).length > 0) {
      result.data = typeof result.data === 'object' && result.data !== null
        ? { ...result.data, ...displayData }
        : displayData;
    }
  }
  return result;
}

/**
 * 根据模板名解析文件路径
 * 模板 URL 由 ViewerWorker 从注册事实生成（/res/{agentId}/{rootId}/{rel}，ADR-0038），不透明、不含布局知识。
 * 未注册的模板名一律返回 null，不做任何本地路径推断；映射就绪由预热链路统一保证。
 */
function resolveTemplatePath(templateName) {
  const map = FEATURE_TEMPLATE_MAP || {};
  if (!Object.prototype.hasOwnProperty.call(map, templateName)) return null;
  return map[templateName] || null;
}

/**
 * 装载一个真实模板进缓存。返回 Promise<boolean>：true 表示当前可用（已缓存或内置）。
 *
 * 映射缺失、模块缺导出、import 失败都返回 false 且不写缓存——失败不是终态，
 * 由预热/轮询重试；调用方据返回值与模板代次决定是否重渲。本函数不重拉映射
 * （映射就绪是预热链路的职责，见 warmTemplatesInBackground）。
 */
function loadTemplate(templateName) {
  if (isTemplateAvailable(templateName)) return Promise.resolve(true);
  const pending = templateLoads.get(templateName);
  if (pending) return pending.promise;

  const path = resolveTemplatePath(templateName);
  if (!path) {
    warnTemplateIssueOnce(`missing-map:${templateName}`,
      '[Viewer] Template "' + templateName + '" not found in FEATURE_TEMPLATE_MAP');
    return Promise.resolve(false);
  }

  const generation = templateCacheGeneration;
  const entry = { promise: null };
  entry.promise = (async () => {
    try {
      const module = await import(window.__PROTOCLAW_APP_URL__?.(path) || path);

      // 1. 优先使用 default export（Feature 模板）
      let template = module.default;
      if (!template && module.TEMPLATES && module.TEMPLATES[templateName]) {
        // 2. 兼容 TEMPLATES 对象（系统模板）
        template = module.TEMPLATES[templateName];
      }
      if (!template) {
        warnTemplateIssueOnce(`no-export:${templateName}`,
          '[Viewer Worker] 模板 "' + templateName + '" 在文件中未找到');
        return false;
      }
      // 清空发生在 import 在飞期间：这是上一代 runtime 的模块，不得写进新缓存。
      if (generation !== templateCacheGeneration) return false;
      templateCache.set(templateName, template);
      templateEpoch += 1;
      return true;
    } catch (e) {
      if (generation === templateCacheGeneration) {
        warnTemplateIssueOnce(`import-failed:${templateName}`,
          '[Viewer Worker] 加载模板失败: ' + templateName, e);
      }
      return false;
    } finally {
      if (templateLoads.get(templateName) === entry) templateLoads.delete(templateName);
    }
  })();
  templateLoads.set(templateName, entry);
  return entry.promise;
}

export function collectTemplateNames(tools) {
  const templatesToLoad = new Set();

  for (const tool of tools) {
    const renderConfig = tool.render;
    if (!renderConfig) continue;

    if (typeof renderConfig === 'string') {
      templatesToLoad.add(renderConfig);
      continue;
    }

    if (typeof renderConfig === 'object') {
      if (renderConfig.call && renderConfig.call !== '__inline__') {
        templatesToLoad.add(renderConfig.call);
      }
      if (renderConfig.result && renderConfig.result !== '__inline__') {
        templatesToLoad.add(renderConfig.result);
      }
    }
  }

  return Array.from(templatesToLoad);
}

function hasToolContent(messages) {
  return Array.isArray(messages)
    && messages.some((msg) => msg.role === 'tool' || msg.toolCalls?.length > 0);
}

/**
 * 预热当前 runtime 需要的 Feature 模板，并在真实模板可用后触发一次主视图修复渲染。
 *
 * 链路：缺模板 → 映射未就绪时先拉一次映射（agent-loader 单飞去重）→ 单飞装每个
 * 缺失模板 → 若期间有真实模板进缓存（模板代次变化）且当前有工具内容，清渲染去重
 * 签名并重渲主视图。模板代次同时进入渲染签名，即使这次触发被跳过或 runtime 已切换，
 * 后续任何一次全量渲染也会因签名变化重建，不会停留在 JSON 回退。
 */
export function warmTemplatesInBackground(templateNames, agentId) {
  if (!Array.isArray(templateNames) || templateNames.length === 0) return;
  if (!agentId || currentRuntimeAgentId !== agentId) return;
  const missing = templateNames.filter((name) => !isTemplateAvailable(name));
  if (missing.length === 0) return;

  const warmupToken = ++sessionSwitch.templateWarmupToken;
  const epochBefore = templateEpoch;
  void (async () => {
    if (Object.keys(FEATURE_TEMPLATE_MAP || {}).length === 0) {
      await loadFeatureTemplateMap();
      if (warmupToken !== sessionSwitch.templateWarmupToken || currentRuntimeAgentId !== agentId) return;
    }
    await Promise.all(missing.map((name) => loadTemplate(name)));
    if (warmupToken !== sessionSwitch.templateWarmupToken || currentRuntimeAgentId !== agentId) return;
    if (templateEpoch === epochBefore) return;
    if (!hasToolContent(currentMessages)) return;
    // 渲染去重签名 owner 已迁 ESM（render-entry-state）。
    // 桥接期：renderCurrentMainView 定义于 app-ui（渲染入口域收敛时移除）。
    setLastRenderedChatSig('');
    window.renderCurrentMainView();
  })().catch((error) => {
    console.warn('[Viewer] Background template warmup failed:', error);
  });
}

/**
 * 当前 runtime 的模板链路是否仍有可重试的未就绪项：工具渲染配置引用的模板
 * 尚不可用，且映射未就绪或映射已给出 URL 但模块装载失败。映射已就绪却没有该
 * 条目属于装配缺陷（重拉映射不会改变），只告警一次、不进入轮询重试。
 * poll-cycle 据此重试 reloadFeatureTemplateMap。
 */
export function hasPendingTemplateLoads() {
  if (!currentRuntimeAgentId) return false;
  const map = FEATURE_TEMPLATE_MAP || {};
  if (Object.keys(map).length === 0) return true;
  const names = collectTemplateNames(Object.values(toolRenderConfigs || {}));
  return names.some((name) => !isTemplateAvailable(name)
    && Object.prototype.hasOwnProperty.call(map, name));
}

/** 模板名 → 渲染函数：已缓存真实模板优先，其次内置模板，缺省回落内置 JSON。 */
function resolveTemplateFn(templateName, kind) {
  const cached = templateCache.get(templateName);
  if (cached && typeof cached[kind] === 'function') return cached[kind];
  const builtin = RENDER_TEMPLATES[templateName];
  if (builtin && typeof builtin[kind] === 'function') return builtin[kind];
  return RENDER_TEMPLATES.json[kind];
}

export function getToolRenderTemplate(toolName) {
  const config = toolRenderConfigs[toolName];
  const callTemplateName = (config?.render?.call) || 'json';
  const resultTemplateName = (config?.render?.result) || 'json';

  const callIsInline = callTemplateName === '__inline__';
  const resultIsInline = resultTemplateName === '__inline__';

  const callTemplate = callIsInline
    ? config?.render?.inlineCall
    : resolveTemplateFn(callTemplateName, 'call');
  const resultTemplate = resultIsInline
    ? config?.render?.inlineResult
    : resolveTemplateFn(resultTemplateName, 'result');

  return {
    call: callTemplate,
    result: resultTemplate,
    isInlineCall: callIsInline,
    isInlineResult: resultIsInline,
  };
}

export function getToolDisplayName(toolName) {
  if (!toolName) return 'Tool';
  return TOOL_NAMES[toolName] || toolName;
}

function getAgentDisplayId(agent) {
  // 桥接期：isWorkspaceSurfaceUnit 定义于 app-core（工作空间单元域收敛时移除）
  if (window.isWorkspaceSurfaceUnit(agent)) {
    return '工作空间';
  }
  if (agent.source === 'prebuilt') {
    return agent.runtime_session_id ? '已启动' : '未启动';
  }
  return getAgentRuntimeId(agent);
}

// ── 分发器动作（原模板内联事件收编，命名空间 templates.*）─────────
window.ClawFW.actions.registerMany({
  // 截断 JSON 结果展开：按钮自带 data-expand-id，处理器复用同名函数
  'templates.expandTruncated': (el) => expandTruncatedResult(el),
});

// ── 兼容桥（KernelState，template-engine 域）─────────────────────────────────
// 仍经 window 取用的入口逐键上桥；读写经访问器双向转发：
//   getToolDisplayName          ← runtime-status.js（工具名展示）
//   hasPendingTemplateLoads     ← app-main 的 createPollCycleHost（轮询重试判据）
// clearTruncatedHighlightData / renderJsonHighlight / applyTemplate /
// parseToolResult / getToolRenderTemplate / getTemplateEpoch /
// clearFeatureTemplateCache / collectTemplateNames / warmTemplatesInBackground
// 都由具名 import 消费，不经桥。
// 与 agent-loader-host 互为静态依赖，但环内两侧顶层都不解引用对端绑定——本模块
// 只在函数体内读 FEATURE_TEMPLATE_MAP 与 loadFeatureTemplateMap（预热缺映射时
// 拉一次），对端以惰性包装（箭头）转发模板引擎函数，安全性不依赖函数声明提升。
// 真实整图由 frontend-agent-loader-host / p2-esm-graph-isolation 用例执行。
// getAgentRuntimeId 原为本文件与 app-core 的双定义（classic 装载序里本文件的
// 声明是赢家）。P4 T1 后唯一实现在 identity.js：本文件按需具名 import，classic
// 消费方读 identity 域桥键。
const compatibility = {
  getToolDisplayName,
  hasPendingTemplateLoads,
};
window.KernelState.defineKey('template-engine', 'getToolDisplayName', getToolDisplayName);
window.KernelState.defineKey('template-engine', 'hasPendingTemplateLoads', hasPendingTemplateLoads);
window.KernelState.claim('template-engine', {
  get: (key) => compatibility[key],
  set: (key, value) => { compatibility[key] = value; },
});
