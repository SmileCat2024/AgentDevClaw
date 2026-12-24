import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { closeConversationVisit, findProjectedConversationThread, readConversationVisit,
  selectEditableConversation } from '../public/src/modules/conversation-visit.js';
import { createRuntimeSwitch } from '../public/src/modules/runtime-switch.js';

const agentId = 'programming-helper';
const sessionId = 'working-session';
const runtime = { id: 'working-runtime', parent_id: agentId };
const thread = { agentId, headSessionId: sessionId, sessionIds: [sessionId], threadId: 'working-thread' };
const switches = fc.shuffledSubarray(['board', 'enter'], { minLength: 2, maxLength: 2 });
const scenarios = fc.record({ creation: fc.boolean(), threaded: fc.boolean(), events: switches });
const config = { seed: 6412, numRuns: 64 };

async function assertOwnership({ creation, threaded, events }, legacy = false) {
  const sidebar = [{ id: agentId, sidebar_threads: !creation && threaded ? [thread] : [] }];
  const state = { navigationEpoch: 0, switchEpoch: 0, focusedAgentId: agentId };
  let board;
  const switcher = createRuntimeSwitch({
    state, hasPendingNavigation: () => false, bumpNavigationGuard: () => { state.navigationEpoch++; },
    closeContextMenu() {}, findAgent: () => runtime, isWorkspaceHost: () => false,
    agentRuntimeId: value => value.id, isWorkspaceSurface: () => false, isRemote: () => false,
    commitReadingPosition() {}, closeReadOnlySession() {}, normalize: value => value,
    storeDraft() {}, saveWorkspaceScroll() {}, saveCache() {}, logicalId: () => agentId,
    deriveSession: () => sessionId, bindSession() {}, browseOnly: () => false,
    threadForSession: (owner, session) => legacy ? board : findProjectedConversationThread(sidebar, owner, { sessionId: session }),
    updateThreadIndicators() {}, resetSurface() {}, resetScroll() {}, resetStatus() {},
    contextKey: value => value, activateCollapse() {}, restoreCache: () => true,
    openReadingPosition() {}, render() {}, renderPanel() {}, beginFollowWindows() {}, renderAgents() {},
    fetch: async () => ({ ok: false }), persistFocus() {}, loadData: async () => {}, loadAgents: async () => {},
    error: (_message, error) => { throw error; },
  });
  const expectedKey = threaded ? 'thread:working-thread' : 'host:programming-helper|session:working-session';
  try {
    const opened = creation && selectEditableConversation({ agentId, sessionId, threadId: threaded ? thread.threadId : '' });
    for (const event of events) {
      if (event === 'board') {
        board = threaded ? thread : undefined;
      } else {
        const options = creation && !legacy ? { threadId: threaded ? thread.threadId : '', continueVisit: true } : undefined;
        assert.equal((await switcher.switchAgent(runtime.id, options)).switched, true);
      }
      if (event === 'enter' || opened) {
        assert.equal(readConversationVisit()?.key, expectedKey, 'the editor must stay in the authoritative conversation');
        if (opened) assert.equal(readConversationVisit(), opened, 'runtime readiness must not end an open visit');
      }
    }
  } finally {
    closeConversationVisit();
  }
}

test('entry identity survives every board-arrival order, including independent sessions', async () => {
  const examples = [true, false].flatMap(creation => [true, false].flatMap(threaded =>
    [['enter', 'board'], ['board', 'enter']].map(events => [{ creation, threaded, events }])));
  await fc.assert(fc.asyncProperty(scenarios, scenario => assertOwnership(scenario)), { ...config, examples });
});

test('the same property rejects using an incomplete board as membership authority', async () => {
  const existingThread = switches.map(events => ({ creation: false, threaded: true, events }));
  const run = await fc.check(fc.asyncProperty(existingThread, scenario => assertOwnership(scenario, true)), config);
  assert.equal(run.failed, true);
  assert.match(run.errorInstance?.message || '', /editor must stay in the authoritative conversation/);
});
