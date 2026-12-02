import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = ['ReviewHasResult', 'ImmutableResult', 'NoSlotReuse', 'Revoked', 'SafeContinuation', 'DeliveryUsesResult'];
checkProtocolModel('CoderJobOutcome', [
  { name: 'unified-results', constants: { Bug: 'none' }, checks,
    property: 'ReviewKeepsDelivery PublishedSettles ArchiveSettles' },
  ...[
    ['split-stop', 'ReviewHasResult'],
    ['late-overwrite', 'ImmutableResult'],
    ['review-overwrites', 'ImmutableResult'],
    ['released-slot', 'NoSlotReuse'],
  ].map(([bug, violation]) => ({ name: bug, constants: { Bug: bug }, checks: [violation], violation })),
  { name: 'review-replays', constants: { Bug: 'review-replays' }, checks,
    property: 'ReviewKeepsDelivery', actionViolation: 'ReviewKeepsDelivery' },
  { name: 'skip-archived-reconcile', constants: { Bug: 'skip-archived-reconcile' }, checks,
    property: 'ArchiveSettles', temporalFailure: true },
]);
