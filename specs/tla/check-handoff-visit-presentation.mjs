import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('HandoffVisitPresentation', [
  { name: 'visit-scoped-presentation', constants: { Mode: 'reference' },
    checks: ['SettledOutcomeBelongsToItsVisit', 'LiveOperationVisible', 'PausedOperationAdopted'] },
  ...[
    ['inherit-settled', 'SettledOutcomeBelongsToItsVisit'],
    ['no-adoption', 'LiveOperationVisible'],
    ['no-paused-adoption', 'PausedOperationAdopted'],
  ].map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
