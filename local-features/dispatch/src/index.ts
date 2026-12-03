

import type { AgentFeature } from '@agentdevjs/core';
import { CoreLifecycle } from '@agentdevjs/core';
import type { HookDeclarations } from '@agentdevjs/core';
import { internalAuthHeaders } from '../../shared/src/internal-auth.js';


export interface ClawRuntimeIdentity {
  agentId?: string;
  sessionId?: string | null;
  serverOrigin?: string;
}

const CALL_FINISH_SIDE_EFFECT_BUDGET_MS = 250;

async function waitForCallFinishSideEffects(task: Promise<void>, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guarded = task.catch((error) => {
    console.error(`[ClawDispatch] ${label} failed:`, error);
  });
  await Promise.race([
    guarded,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CALL_FINISH_SIDE_EFFECT_BUDGET_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

export class ClawDispatchFeature implements AgentFeature {

  static hooks: HookDeclarations = {
    onCallStartHook: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' as const },
    onCallFinishHook: { lifecycle: CoreLifecycle.CallFinish, kind: 'observe' as const },
  };
  readonly name = 'claw-dispatch';

  constructor(private readonly runtime: ClawRuntimeIdentity = {}) {}

  private getServerOrigin(): string {
    return this.runtime.serverOrigin || process.env.PROTOCLAW_SERVER_ORIGIN || 'http://127.0.0.1:14200';
  }

  private getAgentId(): string {
    return this.runtime.agentId || process.env.PROTOCLAW_PREBUILT_AGENT_ID || 'unknown';
  }

  private getSessionId(): string {
    return this.runtime.sessionId || process.env.PROTOCLAW_PREBUILT_SESSION_ID || '';
  }

  startDispatchStatus(): Promise<void> { return this.reportStatus(this.getServerOrigin(), 'idle'); }
  onCallStartHook(): Promise<void> { return this.reportStatus(this.getServerOrigin(), 'active'); }
  onCallFinishHook(): Promise<void> {
    return waitForCallFinishSideEffects(this.reportStatus(this.getServerOrigin(), 'idle'), 'status report');
  }

  private async reportStatus(
    serverOrigin: string,
    status: string,
  ): Promise<void> {
    const agentId = this.getAgentId();
    const sessionId = this.getSessionId();
    if (!agentId) return;
    await fetch(`${serverOrigin}/protoclaw/dispatch/agent_status`, {
      method: 'POST',
      headers: internalAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ agentId, sessionId: sessionId || null, status }),
    }).catch(e => console.warn(e));
  }

}
