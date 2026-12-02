// The lightweight bridge is installed on the panel's own container before the
// lazy React bundle starts loading. Both early context and navigation survive
// until the component subscribes, without reaching any other panel instance.

/** @typedef {{agentId: string, sessionId: string}} Identity */
/**
 * @typedef {object} PanelContext
 * @property {Identity} [identity]
 * @property {string} [instanceKey]
 * @property {boolean} [pinned]
 * @property {unknown} [address] Saved content address restored by the panel (ADR-0060).
 * @property {(next: unknown) => void} [setAddress] Report the current content address to the host.
 */
/** @typedef {{target: {path: string}, params?: {line?: number}}} NavigationRequest */
/**
 * @typedef {object} SceneContextSource
 * @property {(listener: (next: PanelContext) => void) => () => void} subscribe
 * @property {(listener: (request: NavigationRequest) => void) => () => void} subscribeNavigation
 * @property {() => void} dispose
 */

/** @param {EventTarget} host @returns {SceneContextSource} */
export function createSceneContextSource(host) {
  /** @type {PanelContext | null} */
  let latest = null;
  /** @type {((next: PanelContext) => void) | null} */
  let listener = null;
  /** @type {NavigationRequest[]} */
  const pendingNavigations = [];
  /** @type {((request: NavigationRequest) => void) | null} */
  let navigationListener = null;
  /** @param {Event} event */
  const onNavigate = (event) => {
    const request = /** @type {CustomEvent<NavigationRequest>} */ (event).detail;
    if (!request) return;
    if (navigationListener) navigationListener(request);
    else {
      pendingNavigations.push(request);
      if (pendingNavigations.length > 32) pendingNavigations.shift();
    }
  };
  /** @param {Event} event */
  const onSceneContext = (event) => {
    const next = /** @type {CustomEvent<PanelContext>} */ (event).detail;
    if (!next) return;
    latest = next;
    listener?.(next);
  };
  host.addEventListener('claw:files-scene-context', onSceneContext);
  host.addEventListener('claw:files-navigate', onNavigate);
  return {
    subscribe(nextListener) {
      listener = nextListener;
      if (latest) nextListener(latest);
      return () => { listener = null; };
    },
    subscribeNavigation(nextListener) {
      navigationListener = nextListener;
      for (const pending of pendingNavigations.splice(0)) nextListener(pending);
      return () => { navigationListener = null; };
    },
    dispose() {
      latest = null;
      listener = null;
      pendingNavigations.length = 0;
      navigationListener = null;
      host.removeEventListener('claw:files-scene-context', onSceneContext);
      host.removeEventListener('claw:files-navigate', onNavigate);
    },
  };
}
