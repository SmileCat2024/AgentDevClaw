import { checkProtocolModel } from './protocol-model-runner.mjs';

const checks = [
  'ObserverSeesCommittedGeneration',
  'ProvidedBaselineSurvives',
  'ObserverSeesOnlyIncomingLease',
  'ReturnedVisitCannotApply',
];

checkProtocolModel('SessionViewPublication', [
  { name: 'atomic-publication', constants: { Mode: 'reference' }, checks },
  ...[
    ['notify-early', 'ObserverSeesCommittedGeneration'],
    ['wipe-provided-body', 'ProvidedBaselineSurvives'],
    ['carry-old-lease', 'ObserverSeesOnlyIncomingLease'],
    ['identity-only', 'ReturnedVisitCannotApply'],
  ].map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
