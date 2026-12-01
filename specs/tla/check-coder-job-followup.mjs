import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = ['AcceptanceKeepsWork', 'CurrentAuthorization', 'NoReplay', 'SettledMeansDelivered'];
checkProtocolModel('CoderJobFollowup', [
  { name: 'notice-channel-handoff', constants: { Bug: 'none' }, checks },
  ...[
    ['receipt-without-work', 'AcceptanceKeepsWork'],
    ['stale-idle', 'CurrentAuthorization'],
    ['stale-receipt', 'CurrentAuthorization'],
    ['replay', 'NoReplay'],
    ['busy-is-loss', 'NoReplay'],
    ['review-requeues', 'NoReplay'],
    ['receipt-without-delivery', 'SettledMeansDelivered'],
  ].map(([bug, violation]) => ({ name: bug, constants: { Bug: bug }, checks: [violation], violation })),
]);
