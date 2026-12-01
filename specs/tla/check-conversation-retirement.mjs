import { checkProtocolModel } from './protocol-model-runner.mjs';

checkProtocolModel('ConversationRetirement', [
  { name: 'runtime-independent-visit', constants: { Mode: 'reference' },
    checks: ['PageMatchesNavigation', 'StableEditorKey', 'OnlyCurrentBindingRetires'] },
  ...[
    ['clear-body', 'PageMatchesNavigation'],
    ['catalog-owns-page', 'PageMatchesNavigation'],
    ['runtime-draft-key', 'StableEditorKey'],
    ['runtime-id-only', 'OnlyCurrentBindingRetires'],
  ].map(([mode, violation]) => ({ name: mode, constants: { Mode: mode }, checks: [violation], violation })),
]);
