import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('RuntimeSwitchVisit', [
  { name: 'visit-scoped-switch', constants: { Mode: 'reference' }, checks: ['NoVisitLeak'] },
  ...[
    ['runtime-only', 'NoABA'],
    ['switch-epoch-only', 'NoStaleFinalization'],
    ['alert-on-stale', 'NoStaleAlert'],
    ['resolved-means-success', 'NoFalseReceipt'],
    ['unfenced-activation', 'NoStaleActivation'],
    ['unfenced-refresh', 'NoStaleHandoff'],
  ].map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
