import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = [
  'TypeOK', 'OneJobPerRequest', 'OneActiveOnThread', 'OnlyCurrentExecutor',
  'NoUncertainReplay', 'TerminalIsImmutable', 'OnlyCurrentRecipient',
  'NoLostResult', 'AtMostOneAutomaticFollowup',
];
const baseline = { JobsCount: 1, MaxEpoch: 3, Bug: 'none', FairDelivery: false, FairHandoff: false };
const counterexample = (bug, violation, extra = {}) => ({
  name: bug, constants: { ...baseline, Bug: bug, ...extra }, checks: [violation], violation,
});

checkProtocolModel('CoderJobDelivery', [
  { name: 'safety-two-jobs', constants: { ...baseline, JobsCount: 2, MaxEpoch: 2 }, checks },
  { name: 'safety-repeated-handoff', constants: baseline, checks },
  { name: 'liveness-without-signals', constants: { ...baseline, FairDelivery: true },
    checks, property: 'EventuallyResumes' },
  counterexample('duplicate-job', 'OneJobPerRequest'),
  counterexample('rewrite-request', 'OneJobPerRequest'),
  counterexample('parallel-jobs', 'OneActiveOnThread', { JobsCount: 2 }),
  counterexample('stale-executor', 'OnlyCurrentExecutor'),
  counterexample('replay-after-crash', 'NoUncertainReplay'),
  counterexample('overwrite-result', 'TerminalIsImmutable'),
  counterexample('wrong-recipient', 'OnlyCurrentRecipient'),
  counterexample('stale-receiver', 'OnlyCurrentRecipient'),
  counterexample('split-receipt', 'NoLostResult'),
  counterexample('prune-pending', 'NoLostResult'),
  counterexample('stale-followup', 'OnlyCurrentRecipient'),
  counterexample('replay-followup', 'AtMostOneAutomaticFollowup'),
  { name: 'acceptance-two-jobs', constants: { ...baseline, JobsCount: 2, MaxEpoch: 1, FairDelivery: true },
    checks, property: 'EventuallyAccepts' },
  // A busy recipient no longer holds the notice: both results reach the
  // session input once each hand-off settles.
  { name: 'liveness-two-jobs', constants: { ...baseline, JobsCount: 2, MaxEpoch: 1, FairDelivery: true,
    FairHandoff: true }, checks, property: 'EventuallyResumes' },
  // The recipient holds one grant at a time: a hand-off that never settles
  // would hold it and block the next notice. Delivery is bounded in the
  // implementation, so this only documents the dependency.
  { name: 'unsettled-handoff-blocks-next', constants: { ...baseline, JobsCount: 2, MaxEpoch: 1,
    FairDelivery: true }, checks, property: 'EventuallyResumes', temporalFailure: true },
  { name: 'signal-only-stalls', constants: { ...baseline, Bug: 'signal-only', FairDelivery: true },
    checks, property: 'EventuallyResumes', temporalFailure: true },
  { name: 'no-fair-discovery-stalls', constants: baseline,
    checks, property: 'EventuallyResumes', temporalFailure: true },
]);
