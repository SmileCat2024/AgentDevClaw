import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('CoderJobThreadDeletion', [
  { name: 'deletion-guard', constants: { Bug: 'none' }, checks: ['DeletedThreadOwesNothing'] },
  ...[
    ['guard-ignores-owed', 'DeletedThreadOwesNothing'],
    ['guard-ignores-future', 'DeletedThreadOwesNothing'],
  ].map(([bug, violation]) => ({ name: bug, constants: { Bug: bug }, checks: [violation], violation })),
]);
