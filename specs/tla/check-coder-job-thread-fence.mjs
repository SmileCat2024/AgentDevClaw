import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('CoderJobThreadFence', [
  { name: 'thread-slot-fenced', constants: { Bug: 'none' },
    checks: ['NoClaimDuringFence', 'NoOldGrantAcrossCommit', 'CommitUsesAuthorizedRevision'] },
  { name: 'skip-revision-cas', constants: { Bug: 'skip-revision-cas' },
    checks: ['CommitUsesAuthorizedRevision'], violation: 'CommitUsesAuthorizedRevision' },
  { name: 'seal-only-job', constants: { Bug: 'seal-only-job' },
    checks: ['NoOldGrantAcrossCommit'], violation: 'NoOldGrantAcrossCommit' },
]);
