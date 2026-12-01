import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = ['AtomicCommit', 'NoGrantReplay', 'RegistrationSurvives', 'PublicationNeedsReport', 'SettledIsFinal'];
checkProtocolModel('CoderJobLedgerTxn', [
  { name: 'serialized-transactions', constants: { Bug: 'none' }, checks },
  ...[
    ['dirty-durable', 'AtomicCommit'],
    ['commit-lost', 'AtomicCommit'],
    ['split-acceptance', 'AtomicCommit'],
    ['stale-read', 'NoGrantReplay'],
    ['volatile-report', 'RegistrationSurvives'],
    ['retire-erases-report', 'RegistrationSurvives'],
    ['publish-unregistered', 'PublicationNeedsReport'],
    ['followup-unchecked', 'SettledIsFinal'],
  ].map(([bug, violation]) => ({ name: bug, constants: { Bug: bug }, checks: [violation], violation })),
]);
