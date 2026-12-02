import { checkProtocolModel } from './protocol-model-runner.mjs';

const model = process.argv[2];
if (!['execution', 'sync', 'binding', 'stop'].includes(model)) {
  throw new Error('Usage: node specs/tla/check-runtime-status.mjs <execution|sync|binding|stop>');
}

if (model === 'execution') {
  const scenario = (Mode, extra = {}) => ({
    name: Mode, constants: { Mode },
    checks: ['BatchAccounting', 'ToolIdentity', 'NoEarlyTerminal', 'StopsOwnTurn', 'WaitingForRequest'], ...extra,
  });
  checkProtocolModel('RuntimeExecution', [
    scenario('candidate', { property: 'StopEventuallySettles' }),
    scenario('tool-name-is-identity', { violation: 'ToolIdentity' }),
    scenario('transcript-is-execution', { violation: 'ToolIdentity' }),
    scenario('idle-gap-is-model-wait', { violation: 'WaitingForRequest' }),
    scenario('untargeted-stop', { violation: 'StopsOwnTurn' }),
    scenario('stop-ack-is-finish', { violation: 'NoEarlyTerminal' }),
  ]);
} else if (model === 'binding' || model === 'stop') {
  const binding = model === 'binding';
  const checks = binding ? ['Source', 'LinkOrder', 'RevisionOrder']
    : ['Scoped', 'CutStable', 'ReceiptSound', 'BetweenSegmentsStoppable', 'NoEarlyFinish'];
  const defects = binding ? {
    'register-elects-owner': 'Source', 'older-link-rebinds': 'LinkOrder',
    'old-link-publishes': 'Source', 'stale-repair': 'RevisionOrder',
  } : {
    retarget: 'Scoped', 'retry-expands-cut': 'CutStable', 'ack-revives-cancelled': 'CutStable',
    'timeout-is-rejection': 'ReceiptSound', 'segment-is-turn': 'BetweenSegmentsStoppable',
    'segment-end-is-turn-end': 'NoEarlyFinish',
  };
  checkProtocolModel(binding ? 'RuntimeBinding' : 'RuntimeStop', [
    { name: 'candidate', constants: { Mode: 'candidate' }, checks,
      ...(!binding && { property: 'ReceiptsConverge' }) },
    ...Object.entries(defects).map(([Mode, violation]) => ({ name: Mode, constants: { Mode }, checks, violation })),
  ]);
} else {
  const scenario = (Mode, Recovery, extra = {}) => ({
    name: Mode, constants: { Mode, Recovery },
    checks: ['OwnRuntime', 'OwnVisit', 'NoVersionRegression', 'NoOfflineClaim'], ...extra,
  });
  checkProtocolModel('RuntimeStatusSync', [
    scenario('candidate', true, { property: 'Converges StaysCurrent' }),
    scenario('last-arrival-wins', true, { violation: 'NoVersionRegression' }),
    scenario('unfenced-visit', true, { violation: 'OwnVisit' }),
    scenario('unfenced-owner', true, { violation: 'OwnRuntime' }),
    scenario('push-only', false, { property: 'Converges', temporalFailure: true }),
    scenario('browser-only-repair', true, { property: 'Converges', temporalFailure: true }),
  ]);
}
