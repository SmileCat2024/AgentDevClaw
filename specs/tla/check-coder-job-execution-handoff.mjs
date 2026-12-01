import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = ['HeadRequiresSeal', 'NewGrantRequiresHead', 'NewGrantRequiresCheckpoint', 'AtMostOneNewGrant',
  'RetiredCannotPublish', 'FailedHeadChangeNeverGrants'];
checkProtocolModel('CoderJobExecutionHandoff', [
  { name: 'recoverable-handoff', constants: { Bug: 'none' }, checks },
  ...[
    ['unsealed-head', 'HeadRequiresSeal'],
    ['early-grant', 'NewGrantRequiresHead'],
    ['wrong-head', 'NewGrantRequiresHead'],
    ['grant-without-checkpoint', 'NewGrantRequiresCheckpoint'],
    ['repeat-grant', 'AtMostOneNewGrant'],
    ['submit-through-seal', 'RetiredCannotPublish'],
    ['stale-fence', 'FailedHeadChangeNeverGrants'],
    ['abandon-revives-grant', 'RetiredCannotPublish'],
  ].map(([bug, violation]) => ({ name: bug, constants: { Bug: bug }, checks: [violation], violation })),
]);
