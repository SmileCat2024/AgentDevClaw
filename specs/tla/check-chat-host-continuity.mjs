import { checkProtocolModel } from './protocol-model-runner.mjs';

const invariants = [
  'TypeOK', 'SurfaceMatchesRoute', 'EditorMatchesVisit', 'CoherentBaseline',
  'PresentationNotAhead', 'PinnedHistory', 'ApplyIsVisitScoped', 'NoRegression',
  'ManualFeedback', 'NoFalseAcceptance', 'ApplyMatchesKnownHead',
];

const scenario = (name, options = {}) => ({
  name,
  constants: { Mode: options.mode ?? 'reference', MaxAttempts: options.attempts ?? 2, MaxVisit: options.visits ?? 3 },
  checks: options.violation ? ['TypeOK', options.violation] : invariants,
  ...options,
});

checkProtocolModel('ChatHostContinuity', [
  scenario('reference-safety'),
  scenario('reference-progress', { property: 'Converges' }),
  scenario('runtime-404-is-navigation', { mode: 'runtime-navigation', violation: 'SurfaceMatchesRoute' }),
  scenario('editor-remount-on-head', { mode: 'editor-rebind', violation: 'EditorMatchesVisit' }),
  scenario('identity-before-content', { mode: 'publish-identity-first', violation: 'CoherentBaseline' }),
  scenario('late-result-after-return-to-same-thread', { mode: 'unfenced-visit', violation: 'ApplyIsVisitScoped' }),
  scenario('late-thread-fact-overwrites-newer-observation', { mode: 'unfenced-facts', violation: 'NoRegression' }),
  scenario('in-flight-baseline-overtaken-by-next-head', { mode: 'unfenced-head', violation: 'ApplyMatchesKnownHead' }),
  scenario('manual-feedback-waits-for-network', { mode: 'no-local-feedback', violation: 'ManualFeedback' }),
  scenario('admission-hides-feedback-before-client-confirmation', { mode: 'drop-before-confirmation', violation: 'ManualFeedback' }),
  scenario('optimistic-feedback-claims-acceptance', { mode: 'optimistic-accepted', violation: 'NoFalseAcceptance' }),
  scenario('watch-only-without-authoritative-read', { mode: 'no-reconcile', property: 'Converges', temporalFailure: true }),
  scenario('baseline-blocked-on-runtime-directory', { mode: 'runtime-directory-gate', property: 'Converges', temporalFailure: true }),
]);
