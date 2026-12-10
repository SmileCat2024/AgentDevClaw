import { createApplicationStartup } from './application-startup.js';
import { createViewerReadiness } from './startup-readiness.js';
import { loadFeatureTemplateMap, reloadFeatureTemplateMap } from './agent-loader-host.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { poll } from './poll-coordinator-host.js';
import { createViewerReadinessHost } from './transport.js';
import { reportWorkbenchInteractive } from './startup-report.js';

const startup = createApplicationStartup({
  ...window.createApplicationStartupHost(),
  waitViewer: createViewerReadiness(createViewerReadinessHost()),
  loadTemplates: loadFeatureTemplateMap,
  reloadTemplates: reloadFeatureTemplateMap,
  loadAgents,
  // 首屏可用上报：只发一次，失败静默（见 startup-report.js 头注）。
  reportInteractive: () => reportWorkbenchInteractive(),
  poll,
});
export const { startApplication } = startup;
window.KernelState.defineKey('application-startup', 'startApplication', startApplication);
window.KernelState.claim('application-startup', {
  get: key => startup[key],
  set: (key, value) => { startup[key] = value; },
});
