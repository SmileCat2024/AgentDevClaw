import { checkProtocolModel } from './protocol-model-runner.mjs';

const variations = [
  ['head-fences-send', 'HeadDoesNotCancelSend'],
  ['same-key-only', 'OnlyCurrentVisitClears'],
  ['ignore-edit', 'OnlyCapturedEditClears'],
  ['clear-image-bucket', 'NewAttachmentsRemain'],
];
checkProtocolModel('ThreadDraftReceipt', [
  { name: 'capture-and-settle', constants: { Mode: 'reference' }, checks: variations.map(([, check]) => check) },
  ...variations.map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
