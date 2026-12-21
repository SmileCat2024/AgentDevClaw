import { createPollCycle } from './poll-cycle.js';
import { currentRuntimeAgentId } from './orchestration-state.js';
import { reloadFeatureTemplateMap } from './agent-loader-host.js';
import { hasPendingTemplateLoads } from './template-engine.js';
import { runRuntimePoll } from './runtime-poll-host.js';
import { schedulePoll } from './poll-coordinator-host.js';
import { refreshUnfocusedPoll } from './poll-maintenance-host.js';

const cycle = createPollCycle({
  ...window.createPollCycleHost(),
  runtimeId: () => currentRuntimeAgentId,
  templatesPending: hasPendingTemplateLoads,
  reloadTemplates: reloadFeatureTemplateMap,
  runtime: runRuntimePoll,
  schedule: schedulePoll,
  noFocus: refreshUnfocusedPoll,
});
export const { runPollCycle } = cycle;
window.KernelState.defineKey('poll-cycle', 'runPollCycle', runPollCycle);
window.KernelState.claim('poll-cycle', {
  get: (key) => cycle[key],
  set: (key, value) => { cycle[key] = value; },
});
