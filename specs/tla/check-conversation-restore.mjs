import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('ConversationRestore', [
  { name: 'restore-before-landing', constants: { Mode: 'reference' },
    checks: ['LandingNeedsNoTarget', 'ForgetOnlyByAuthorityOrUser', 'NoStaleOpen'], property: 'RestoreCompletes' },
  ...[
    ['landing-first', 'LandingNeedsNoTarget'],
    ['unreadable-forgets', 'ForgetOnlyByAuthorityOrUser'],
    ['stale-restore', 'NoStaleOpen'],
  ].map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
  { name: 'restore-never-applies', constants: { Mode: 'restore-never-applies' },
    checks: ['NoStaleOpen'], property: 'RestoreCompletes', temporalFailure: true },
]);
