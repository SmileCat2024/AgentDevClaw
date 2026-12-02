import { checkProtocolModel } from './protocol-model-runner.mjs';

const variations = [
  ['defer-clear', 'CaptureEmptiesDraft'],
  ['fence-on-head', 'HeadDoesNotCancelSend'],
  ['clear-on-ack', 'ReceiptPreservesDraft'],
  ['overwrite-on-reject', 'RecoveryRequiresEmptyDraft'],
];
checkProtocolModel('ThreadDraftReceipt', [
  { name: 'capture-and-settle', constants: { Mode: 'reference' }, checks: variations.map(([, check]) => check) },
  ...variations.map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
