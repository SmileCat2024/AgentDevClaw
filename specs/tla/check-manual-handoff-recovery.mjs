import { checkProtocolModel } from './protocol-model-runner.mjs';

const mutations = [
  ['replay-runs-again', 'AtMostOneExecution'],
  ['any-head-proves-commit', 'SuccessHasExactEdge'],
  ['ignore-ready', 'HeadRequiresReady'],
  ['reservation-confirms', 'AcceptanceHasBarrier'],
  ['leak-admission-barrier', 'FailureReleasesBarrier'],
  ['leak-invalid-result-barrier', 'FailureReleasesBarrier'],
  ['repost-after-admission', 'NoRepeatPostAfterAcceptance'],
];
checkProtocolModel('ManualHandoffRecovery', [
  { name: 'operation-recovery', constants: { Mode: 'reference' }, checks: mutations.map(([, check]) => check) },
  ...mutations.map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
