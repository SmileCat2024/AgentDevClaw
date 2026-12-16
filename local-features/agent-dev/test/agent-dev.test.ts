/**
 * AgentDevFeature base-phase migration test (ADR-0074).
 *
 * Workspace brief belongs to ContextConstruct (once per context); the per-turn
 * mode prompt stays in CallStart.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CoreLifecycle } from '@agentdevjs/core';
import { AgentDevFeature } from '../src/index.js';

function makeContext() {
  const added: Array<{ role: string; content: string }> = [];
  return {
    added,
    context: { add: (entry: { role: string; content: string }) => { added.push(entry); } },
  };
}

describe('AgentDevFeature lifecycle hooks', () => {
  it('declares workspace brief on ContextConstruct and mode prompt on CallStart', () => {
    assert.equal(
      (AgentDevFeature as unknown as { hooks: Record<string, { lifecycle: string }> }).hooks.injectWorkspaceState.lifecycle,
      CoreLifecycle.CallStart,
    );
    assert.equal(
      (AgentDevFeature as unknown as { hooks: Record<string, { lifecycle: string }> }).hooks.contributeWorkspaceBase.lifecycle,
      CoreLifecycle.ContextConstruct,
    );
  });

  it('injects workspace brief in the base phase and mode prompt on CallStart only', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'agent-dev-feature-test-'));
    try {
      const statePath = join(root, 'state.json');
      await fs.writeFile(statePath, JSON.stringify({ forms: {} }), 'utf8');
      const feature = new AgentDevFeature({
        statePath,
        workspaceDir: root,
      });

      const base = makeContext();
      await feature.contributeWorkspaceBase({ context: base.context } as never);
      assert.equal(base.added.length, 1);
      assert.ok(base.added[0].content.includes('## Agent Creator 工作空间'));

      const call = makeContext();
      await feature.injectWorkspaceState({ context: call.context } as never);
      assert.equal(call.added.length, 1);
      assert.ok(call.added[0].content.includes('## 当前工作模式'));
      assert.ok(!call.added[0].content.includes('## Agent Creator 工作空间'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
