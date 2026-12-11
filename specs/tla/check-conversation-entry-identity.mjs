import { checkProtocolModel } from './protocol-model-runner.mjs';

const scenario = (name, Mode, Entry, Owner, options = {}) => ({
  name, constants: { Mode, Entry, Owner },
  checks: ['CanonicalKey', 'SidebarCoherent', 'DraftReachable', 'ReferenceReachable'],
  property: 'OpensWithoutCatalog', ...options,
});
const broken = (name, mode, entry, violation) => scenario(name, mode, entry, 'thread', {
  checks: [violation], violation, property: undefined,
});

checkProtocolModel('ConversationEntryIdentity', [
  broken('create-runtime-drops-thread', 'legacy', 'create', 'CanonicalKey'),
  broken('existing-runtime-opens-before-index', 'legacy', 'existing', 'CanonicalKey'),
  broken('create-only-still-misses-existing', 'create-only', 'existing', 'CanonicalKey'),
  broken('sidebar-and-composer-disagree', 'legacy', 'existing', 'SidebarCoherent'),
  broken('composer-reference-stranded-on-return', 'legacy', 'existing', 'ReferenceReachable'),
  scenario('wait-for-catalog-stalls', 'wait-for-catalog', 'existing', 'thread', { temporalFailure: true }),
  scenario('create-target', 'identity-with-target', 'create', 'thread'),
  scenario('existing-thread-target', 'identity-with-target', 'existing', 'thread'),
  scenario('independent-session-target', 'identity-with-target', 'existing', 'session'),
]);
