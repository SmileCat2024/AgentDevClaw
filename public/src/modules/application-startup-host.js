import { createApplicationStartup } from './application-startup.js';
import { createViewerReadiness } from './startup-readiness.js';
import { loadFeatureTemplateMap, reloadFeatureTemplateMap } from './agent-loader-host.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { poll } from './poll-coordinator-host.js';
import { createViewerReadinessHost } from './transport.js';
import { reportWorkbenchInteractive } from './startup-report.js';
import { initAppInfo } from './app-info.js';
import { start as startFeatureUiRegistry } from './feature-ui-registry.js';
import { prefetchVoiceCues } from './voice-input.js';

/**
 * 首屏可用之后的非关键工作（彼此独立，任一失败不影响其余）：
 * 品牌信息、动态面板声明、语音提示音预取。它们都不参与首屏渲染，
 * 留在首屏之前发出只会和关键路径抢 HTTP/1.1 连接（每源 6 条）。
 */
function runDeferredStartupWork() {
  initAppInfo().catch(() => {});
  startFeatureUiRegistry();
  prefetchVoiceCues();
}

function scheduleDeferredStartupWork() {
  const run = () => {
    try {
      runDeferredStartupWork();
    } catch (error) {
      console.error('[startup] deferred work failed:', error);
    }
  };
  // idle 调度：首屏已可交互，让浏览器先处理完当前任务再发这批请求。
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(run, { timeout: 2000 });
  } else {
    window.setTimeout(run, 0);
  }
}

const startup = createApplicationStartup({
  ...window.createApplicationStartupHost(),
  waitViewer: createViewerReadiness(createViewerReadinessHost()),
  loadTemplates: loadFeatureTemplateMap,
  reloadTemplates: reloadFeatureTemplateMap,
  loadAgents,
  // 首屏可用上报：只发一次，失败静默（见 startup-report.js 头注）。
  reportInteractive: () => reportWorkbenchInteractive(),
  poll,
  startDeferredWork: scheduleDeferredStartupWork,
});
export const { startApplication } = startup;
window.KernelState.defineKey('application-startup', 'startApplication', startApplication);
window.KernelState.claim('application-startup', {
  get: key => startup[key],
  set: (key, value) => { startup[key] = value; },
});
