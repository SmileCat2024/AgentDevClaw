import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('CoderJobOutcomeDelivery', [
  { name: 'durable-notice', constants: { Bug: 'none' }, checks: ['NoDuplicate', 'StopKeepsQueued', 'ProcessedHasEvidence'] },
  { name: 'stop-drops', constants: { Bug: 'stop-drops' }, checks: ['StopKeepsQueued'], violation: 'StopKeepsQueued' },
  { name: 'unstable-id', constants: { Bug: 'unstable-id' }, checks: ['NoDuplicate'], violation: 'NoDuplicate' },
]);
