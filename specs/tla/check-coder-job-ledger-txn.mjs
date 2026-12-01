import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = ['AtomicCommit', 'NoGrantReplay'];
checkProtocolModel('CoderJobLedgerTxn', [
  { name: 'serialized-transactions', constants: { Bug: 'none' }, checks },
  ...[
    ['dirty-durable', 'AtomicCommit'],
    ['commit-lost', 'AtomicCommit'],
    ['split-acceptance', 'AtomicCommit'],
    ['stale-read', 'NoGrantReplay'],
  ].map(([bug, violation]) => ({ name: bug, constants: { Bug: bug }, checks: [violation], violation })),
]);
