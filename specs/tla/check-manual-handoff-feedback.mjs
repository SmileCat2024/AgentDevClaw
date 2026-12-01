import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('ManualHandoffFeedback', [
  { name: 'visit-scoped-feedback', constants: { Mode: 'reference' },
    checks: ['ClickHasFeedback', 'OnlyMatchingAdmission', 'SettledNotAccepted', 'CurrentVisitOnly', 'NoDuplicatePost', 'NoResponseGap'] },
  ...[
    ['silent-click', 'ClickHasFeedback'],
    ['any-admission', 'OnlyMatchingAdmission'],
    ['stale-admission', 'SettledNotAccepted'],
    ['old-response', 'CurrentVisitOnly'],
    ['duplicate-post', 'NoDuplicatePost'],
    ['gap-after-response', 'NoResponseGap'],
  ].map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
