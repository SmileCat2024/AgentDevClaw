import { checkProtocolModel } from './protocol-model-runner.mjs';
const checks = ['NoStaleFact', 'NoStaleVisit', 'NoObsoleteBody', 'MissingDoesNotPublish', 'LiveFailureKeepsBaseline', 'PublicationEnabled'];
checkProtocolModel('ThreadHeadPresentation', [
  { name: 'independent-publication', constants: { Mode: 'reference' }, checks },
  ...[
    ['accept-old-fact', 'NoStaleFact'],
    ['accept-old-visit', 'NoStaleVisit'],
    ['accept-obsolete-body', 'NoObsoleteBody'],
    ['missing-is-empty', 'MissingDoesNotPublish'],
    ['wait-for-catalog', 'PublicationEnabled'],
    ['live-error-clears', 'LiveFailureKeepsBaseline'],
  ].map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
