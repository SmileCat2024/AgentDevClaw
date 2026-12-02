// One reader for the current live visit. Notification payloads are wakeups,
// never instructions for how to splice a body fetched at a later time.
export function createMessageSync(host) {
  // A version describes this exact array, even when navigation caches it. Other
  // message writers replace the array and therefore cannot inherit its version.
  const versions = new WeakMap();
  const timeoutMs = host.timeoutMs ?? 15_000;
  let active;
  let lastAttempt;
  let unsupported;

  function request(token, { wake = true, minInterval = 0, render, onNotFound } = {}) {
    if (!host.isCurrent(token)) return Promise.resolve('stale');
    if (unsupported && host.isCurrent(unsupported)) return Promise.resolve('unsupported');
    if (active && host.isCurrent(active.token)) {
      if (wake) active.pending = true;
      if (render) active.render = render;
      if (onNotFound) active.onNotFound ??= onNotFound;
      return active.result;
    }
    if (minInterval && lastAttempt && host.isCurrent(lastAttempt.token)
      && Date.now() - lastAttempt.at < minInterval) return Promise.resolve('skipped');
    active?.controller?.abort();
    const visit = { token, pending: true, controller: null, result: null, render, onNotFound };
    active = visit;
    visit.result = Promise.resolve().then(async () => {
      try {
        let outcome;
        do {
          visit.pending = false;
          outcome = await read(visit);
        } while (visit.pending && active === visit && host.isCurrent(token)
          && outcome !== 'handled404' && outcome !== 'unsupported');
        if (outcome === 'handled404' && visit.onNotFound && host.isCurrent(token)) {
          // Recovery can navigate and start a new request; it must not join this read.
          if (active === visit) active = null;
          await visit.onNotFound(token);
        }
        return outcome;
      } finally {
        if (active === visit) active = null;
      }
    });
    return visit.result;
  }

  function isLive(visit, controller) {
    return active === visit && !controller.signal.aborted && host.isCurrent(visit.token);
  }

  async function read(visit) {
    const { token } = visit;
    if (active !== visit || !host.isCurrent(token)) return 'stale';
    lastAttempt = { token, at: Date.now() };
    const previous = host.messages();
    const baseline = versions.get(previous);
    const from = baseline?.runtimeId === token.runtimeId ? baseline.version : null;
    const path = `/api/agents/${encodeURIComponent(token.runtimeId)}/message-sync`;
    const url = from ? `${path}?${new URLSearchParams({ from })}` : path;
    const controller = new AbortController();
    visit.controller = controller;
    let timer;
    try {
      // Include body decode in the bound. The race also releases the slot if an
      // adapter fails to honor AbortSignal; the fetch branch cannot commit.
      const response = await new Promise((resolve, reject) => {
        const cancel = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => controller.abort(new Error('Message sync timed out')), timeoutMs);
        Promise.resolve().then(async () => {
          const result = await host.fetch(url, { cache: 'no-store', signal: controller.signal });
          return { status: result.status, data: result.ok ? await result.json() : null };
        }).then(resolve, reject);
      });
      if (!isLive(visit, controller)) return 'stale';
      if (response.status === 410) return 'handled404';
      if (response.status === 404) {
        unsupported = token;
        host.warn(new Error('Message sync is unavailable on this server; update it and reopen the conversation'));
        return 'unsupported';
      }
      if (response.status === 503) return 'unavailable';
      if (response.data === null) throw new Error(`Message sync returned HTTP ${response.status}`);
      if (host.messages() !== previous) {
        return 'stale';
      }
      const { version, messages, keep } = decode(response.data, from, previous);
      if (messages === previous) return 'committed';
      if (version) versions.set(messages, { runtimeId: token.runtimeId, version });
      const paint = visit.render ?? (state => host.render(state, keep));
      visit.render = undefined;
      return host.commit(token, { messages }, paint) ? 'committed' : 'stale';
    } catch (error) {
      if (active !== visit || !host.isCurrent(token)) return 'stale';
      host.warn(error);
      return 'unavailable';
    } finally {
      clearTimeout(timer);
      visit.controller = null;
    }
  }

  function decode(data, from, previous) {
    const sync = data?.messageSync;
    if (!validVersion(sync?.version)) throw new Error('Viewer did not return a versioned message response');
    if (from && sameEpoch(from, sync.version) && revision(sync.version) < revision(from)) {
      throw new Error('Message sync version moved backwards');
    }
    if (sync.kind === 'unchanged' && from && sync.version === from) return { version: from, messages: previous };
    if (!Array.isArray(data.messages) || !data.messages.every(validMessage)
      || !Array.isArray(data.timestamps) || data.timestamps.length !== data.messages.length
      || !data.timestamps.every(value => value === null || Number.isFinite(value))) {
      throw new Error('Invalid message sync body');
    }
    const tail = host.attachTimestamps(data.messages, data.timestamps);
    if (sync.kind === 'snapshot') return { version: sync.version, messages: tail };
    if (sync.kind === 'patch' && from && sync.base === from && sameEpoch(from, sync.version)
      && revision(sync.version) > revision(from) && Number.isSafeInteger(sync.keep) && sync.keep > 0 && sync.keep <= previous.length) {
      return { version: sync.version, messages: [...previous.slice(0, sync.keep), ...tail], keep: sync.keep };
    }
    throw new Error('Message sync did not match the applied baseline');
  }

  // An accepted empty snapshot is a body; a navigation placeholder is not.
  return { request, hasBaseline: messages => versions.has(messages) };
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validMessage(row) {
  return isRecord(row) && typeof row.role === 'string' && row.role.length > 0
    && typeof row.content === 'string'
    && (row.reasoning === undefined || typeof row.reasoning === 'string')
    && (row.toolCallId === undefined || typeof row.toolCallId === 'string')
    && (row.toolCalls === undefined || (Array.isArray(row.toolCalls) && row.toolCalls.every(call =>
      isRecord(call) && typeof call.id === 'string' && typeof call.name === 'string' && isRecord(call.arguments))))
    && (row.images === undefined || (Array.isArray(row.images) && row.images.every(isRecord)));
}

const revision = version => Number(version.slice(version.lastIndexOf('.') + 1));
const sameEpoch = (a, b) => a.slice(0, a.lastIndexOf('.')) === b.slice(0, b.lastIndexOf('.'));
const validVersion = version => typeof version === 'string' && /^[a-zA-Z0-9_-]{1,96}\.(0|[1-9]\d{0,15})$/.test(version)
  && Number.isSafeInteger(revision(version));
