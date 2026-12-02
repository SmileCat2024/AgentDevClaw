import { createMessageSync } from './message-sync.js';
import { attachMessagesTimestamps } from './message-timestamps.js';
import { createCommittedViewRenderer } from './committed-view-renderer.js';
import { currentMessages } from './session-view-storage.js';
import { isSessionViewTokenCurrent, commitSessionViewPatch } from './session-view-commit-host.js';

let renderer;
const sync = createMessageSync({
  attachTimestamps: attachMessagesTimestamps,
  render: (...args) => (renderer ??= createCommittedViewRenderer(window.createCommittedViewRendererHost())).renderMessages(...args),
  fetch: (...args) => window.fetch(...args),
  messages: () => currentMessages,
  isCurrent: isSessionViewTokenCurrent,
  commit: commitSessionViewPatch,
  warn: (error) => console.warn('[messages] Sync interrupted:', error),
});
export const synchronizeRuntimeMessages = sync.request;
export const hasRuntimeMessageBaseline = sync.hasBaseline;
