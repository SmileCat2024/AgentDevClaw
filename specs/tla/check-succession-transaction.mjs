import { checkProtocolModel } from './protocol-model-runner.mjs';

// Transactional succession: freeze the old runtime instead of closing it,
// revoke its execution right inside the commit, close only after success.
const tx = { FenceBeforeCommit: true, FreezeWaitsForLease: true, AbortMode: 'atomic', StopFails: false,
  FreezeSurvivesCrash: false, RecoverUnfreezes: true, RecoverDiscards: true, RetryPolicy: 'human',
  FailBudget: 0, Fairness: true, AssumeLeaseSettles: true, AssumeHostWakesHead: true };
const safety = ['TypeOK', 'CommittedHeadStable', 'NoConsumeAfterCommit', 'NoConsumeAfterSave',
  'NoSuccessorWithoutCommit', 'NoStuckFreeze', 'CloseSignalConsistent', 'RetryHumanThrottled'];
const liveness = 'EventuallyDelivered FreezeReleased';

checkProtocolModel('SuccessionTransaction', [
  // The proposed flow: complete exploration, including liveness under bounded faults.
  { name: 'tx-happy', constants: tx, checks: safety },
  { name: 'tx-bounded-faults', constants: { ...tx, FailBudget: 1, FreezeSurvivesCrash: true }, checks: safety, property: liveness },
  { name: 'tx-stop-fails', constants: { ...tx, FailBudget: 1, StopFails: true }, checks: safety, property: liveness },
  { name: 'tx-abort-ordered', constants: { ...tx, AbortMode: 'ordered', FailBudget: 1, FreezeSurvivesCrash: true }, checks: safety, property: liveness },
  // Each contrast drops one ordering rule and must hit the invariant that rule protects.
  { name: 'no-fence-commit-then-close', constants: { ...tx, FenceBeforeCommit: false, Fairness: false }, checks: safety, violation: 'NoConsumeAfterCommit' },
  { name: 'abort-barrier-first', constants: { ...tx, AbortMode: 'barrier-first', FailBudget: 1, Fairness: false }, checks: safety, violation: 'NoSuccessorWithoutCommit' },
  { name: 'retry-auto', constants: { ...tx, RetryPolicy: 'auto', FailBudget: 1, Fairness: false }, checks: safety, violation: 'RetryHumanThrottled' },
  { name: 'remote-freeze-crash-no-unfreeze', constants: { ...tx, FreezeSurvivesCrash: true, RecoverUnfreezes: false, Fairness: false }, checks: safety, violation: 'NoStuckFreeze' },
  { name: 'freeze-without-drain', constants: { ...tx, FreezeWaitsForLease: false, Fairness: false }, checks: safety, violation: 'NoConsumeAfterSave' },
  { name: 'recover-keeps-successor', constants: { ...tx, RecoverDiscards: false, Fairness: false }, checks: safety, violation: 'NoSuccessorWithoutCommit' },
  // Each contrast drops one environment assumption; liveness must fail, which shows the two
  // liveness properties are not vacuous.
  { name: 'lease-never-settles', constants: { ...tx, AssumeLeaseSettles: false }, checks: safety, property: liveness, temporalFailure: true },
  { name: 'host-never-wakes-head', constants: { ...tx, AssumeHostWakesHead: false }, checks: safety, property: liveness, temporalFailure: true },
]);
