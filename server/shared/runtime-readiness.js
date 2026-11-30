import { setTimeout as delay } from 'node:timers/promises';
import { isChildProcessRunning, isManagedRuntimeRunning } from './agent-access.js';

// An initialized session need not have a live Viewer connection. Local control
// and session creation must not acquire a new Viewer dependency.
export function isRuntimeSessionLoaded(runtime) {
  return runtime?.ready === true && isManagedRuntimeRunning(runtime);
}

function viewerIdOf(runtime) {
  return String(runtime?.viewerAgentId || '').trim();
}

export function describeRuntimeReadiness(runtime, viewerAgent = null) {
  const viewerId = viewerIdOf(runtime);
  const matchedAgent = viewerId && viewerAgent?.id === viewerId ? viewerAgent : null;
  const viewerConnected = matchedAgent?.connected === true;
  const ready = isRuntimeSessionLoaded(runtime) && viewerConnected;
  const processRunning = isChildProcessRunning(runtime?.process);
  const lifecycle = !runtime ? 'missing'
    : !processRunning ? 'stopped'
    : runtime.stopping || (runtime.stopped && !runtime.processGroupKey) ? 'stopping'
    : runtime.stopped ? 'stopped'
    : ready ? 'ready' : 'starting';
  return { runtime, viewerAgent: matchedAgent, viewerConnected, ready, lifecycle };
}

export async function readRuntimeReadiness(getRuntime, readViewerJson, signal) {
  const runtime = getRuntime();
  const viewerId = viewerIdOf(runtime);
  if (!viewerId) return describeRuntimeReadiness(runtime);

  // The Viewer list includes disconnected rows. Match the exact registered id,
  // and discard the observation if the host replaced or rebound the instance
  // while the request was in flight.
  const data = await readViewerJson('/api/agents', { signal }).catch(() => null);
  const current = getRuntime();
  if (current !== runtime || viewerIdOf(current) !== viewerId) {
    return describeRuntimeReadiness(current);
  }
  const viewerAgent = Array.isArray(data?.agents)
    ? data.agents.find((agent) => agent?.id === viewerId)
    : null;
  return describeRuntimeReadiness(current, viewerAgent);
}

export async function waitForViewerRuntimeReady(getRuntime, readViewerJson, timeoutMs) {
  if (timeoutMs <= 0) return null;
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(Math.min(2 ** 31 - 1, Math.ceil(timeoutMs)));
  while (Date.now() < deadline) {
    const runtime = getRuntime();
    const state = isRuntimeSessionLoaded(runtime)
      ? await readRuntimeReadiness(getRuntime, readViewerJson, signal)
      : describeRuntimeReadiness(runtime);
    const current = getRuntime();
    if (current === state.runtime) {
      const latest = describeRuntimeReadiness(current, state.viewerAgent);
      if (latest.ready && !signal.aborted && Date.now() < deadline) return latest.viewerAgent;
      if (latest.lifecycle === 'stopped') return null;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(200, remaining));
  }
  return null;
}
