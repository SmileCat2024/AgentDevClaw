import { checkProtocolModel } from './protocol-model-runner.mjs';

const variations = [
  ['lose-key', 'OneAdmissionPerKey'],
  ['gate-first', 'ReceiptBeforeNewInputGate'],
  ['overwrite', 'DifferentBodyDoesNotOverwrite'],
];
checkProtocolModel('SessionInputReplay', [
  { name: 'reference', constants: { Mode: 'reference' }, checks: ['StopCutDoesNotRevive', ...variations.map(([, invariant]) => invariant)] },
  ...variations.map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
