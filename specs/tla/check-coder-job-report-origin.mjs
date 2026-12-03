import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('CoderJobReportOrigin', [
  { name: 'scoped-replies', constants: { Bug: 'none' }, checks: ['ReportBelongsToJob'], property: 'OwnedWakeCanFinish' },
  { name: 'session-snapshot-is-ownership', constants: { Bug: 'session-snapshot-is-ownership' },
    checks: ['ReportBelongsToJob'], violation: 'ReportBelongsToJob' },
]);
