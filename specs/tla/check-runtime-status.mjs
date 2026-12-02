import { checkProtocolModel } from './protocol-model-runner.mjs';

const model = process.argv[2];
if (!['execution', 'sync', 'binding', 'stop', 'stop-admission', 'stop-protocol'].includes(model)) {
  throw new Error('Usage: node specs/tla/check-runtime-status.mjs <execution|sync|binding|stop|stop-admission|stop-protocol>');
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
} else if (model === 'stop-protocol') {
  const checks = ['CutAttribution', 'Executable', 'OwnTurn', 'DecisionRecoverable', 'ReminderSurvives', 'TerminalTruth', 'NoOldInjection'];
  const properties = 'Immutable ExactCut GrantFenced SegmentFenced';
  const scenario = (name, extra = {}, StalePolicy = 'no-change', Mode = 'candidate') => ({
    name, constants: { StalePolicy, Mode }, checks,
    timeoutMs: 180_000, javaOptions: ['-Dtlc2.tool.ModelChecker.BAQueue=true'], ...extra,
  });
  checkProtocolModel('StopProtocol', [
    scenario('reject-stale', { property: properties }),
    scenario('queue-only-stale', { property: properties }, 'queue-only'),
    scenario('recovery', { spec: 'FairSpec', property: 'EventuallyReadable EventuallySettled EventuallyOutcome' }),
    scenario('overlap-witness', { checks: ['NoOverlapWitness'], violation: 'NoOverlapWitness' }),
    scenario('old-snapshot-witness', { checks: ['NoOldStagedWitness'], violation: 'NoOldStagedWitness' }),
    ...['no-change', 'queue-only'].map(policy => scenario(`stale-witness-${policy}`, {
      checks: ['NoStalePolicyWitness'], violation: 'NoStalePolicyWitness',
    }, policy)),
    ...Object.entries({ resweep: 'CutAttribution', retarget: 'OwnTurn', 'trust-snapshot': 'Executable',
      'old-turn-injection': 'NoOldInjection', 'cancel-reminder': 'ReminderSurvives', 'ack-is-terminal': 'TerminalTruth',
    }).map(([mode, violation]) => scenario(mode, { checks: [violation], violation }, 'no-change', mode)),
    scenario('volatile-decision', { checks: ['DecisionRecoverable'], violation: 'DecisionRecoverable' }, 'no-change', 'volatile-decision'),
    ...Object.entries({ 'rewrite-key': 'Immutable', 'stale-lease': 'GrantFenced',
      'late-ack': 'GrantFenced', 'viewer-only': 'ExactCut', 'ignore-segment-gate': 'SegmentFenced',
    }).map(([mode, actionViolation]) => scenario(mode, { property: actionViolation, actionViolation }, 'no-change', mode)),
    scenario('lose-outbox', { spec: 'FairSpec', property: 'EventuallyReadable', temporalFailure: true }, 'no-change', 'lose-outbox'),
  ]);
} else if (model === 'stop-admission') {
  const checks = ['TypeOK', 'CutCoverage', 'UseRequiresAck', 'NewInputWaits', 'Scoped', 'ReceiptTruth', 'OutcomeTruth'];
  const scenario = (Mode, extra = {}, InputCase = 'cross-lane') => ({ name: Mode, constants: { Mode, InputCase }, checks, ...extra });
  checkProtocolModel('StopAdmission', [
    scenario('candidate'),
    scenario('candidate', { name: 'candidate-with-reminder' }, 'reminder'),
    scenario('candidate', { name: 'candidate-recovery', property: 'EventuallyReadable EventuallySettles EventuallyOutcome' }, 'receipt'),
    ...Object.entries({
      'viewer-only': 'CutCoverage', 'retry-resweeps': 'CutCoverage', 'late-ack-wins': 'CutCoverage',
      'snapshot-authorizes': 'UseRequiresAck', 'skip-turn-gate': 'NewInputWaits', 'retarget': 'Scoped',
      'unknown-is-ended': 'ReceiptTruth', 'volatile-receipt': 'ReceiptTruth', 'claim-is-cancel': 'OutcomeTruth',
    }).map(([mode, violation]) => scenario(mode, { violation })),
    scenario('forget-pending', { property: 'EventuallyReadable', temporalFailure: true }, 'receipt'),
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
