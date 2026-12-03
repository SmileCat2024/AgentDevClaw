import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { fork } from 'node:child_process';
import { startRuntimeViewer } from './helpers/runtime-viewer.js';
import { waitForChildMessage, stopChild } from './helpers/test-child-process.js';

function waitMessage(child, predicate, label = 'runtime fixture IPC') {
  return waitForChildMessage(child, predicate, label);
}

test('real shared runtime loads two Session-bound assemblies independently and rejects an unknown Agent', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'claw-agent-runtime-'));

  const agentId = 'workspace-agents-fixture';
  const sessions = path.join(root, 'prebuilt-sessions', agentId);
  await mkdir(sessions, { recursive: true });
  await writeFile(path.join(sessions, 'index.json'), JSON.stringify({ sessions: [
    { id: 'first', workspaceAgentId: 'main' }, { id: 'second', workspaceAgentId: 'reviewer' },
    { id: 'bad', workspaceAgentId: 'missing' },
  ] }));
  const acknowledge = identity => runtime.send({ ...identity, type: 'runtime-identity-accepted', stopBinding: {
    scope: `fixture:${identity.sessionId}`, epoch: 1, runtimeInstanceId: identity.runtimeInstanceId,
    sessionId: identity.sessionId, viewerId: identity.viewerAgentId, headGeneration: null,
  } });
  let viewer, runtime;
  let output = '';
  try {
    const fixture = await startRuntimeViewer(root, {
      PROTOCLAW_PREBUILT_AGENT_ID: agentId, PROTOCLAW_PREBUILT_SESSION_ID: 'first',
    });
    viewer = fixture.viewer;
    const { env } = fixture;
    runtime = fork('scripts/run-prebuilt-agent.js', ['test/fixtures/workspace-agents', agentId, 'Fixture', 'first'], { env, silent: true });
    runtime.stdout.on('data', (chunk) => { output += String(chunk); });
    runtime.stderr.on('data', (chunk) => { output += String(chunk); });
    // The fixture emits assembly-probe from its Agent constructor, which runs
    // before the identity publish (viewerAgentId only exists after allocation
    // in the constructor). Register both waits up front so neither message is
    // dropped for arriving before its listener.
    const [first, firstIdentity] = await Promise.all([
      waitMessage(runtime, (msg) => msg.type === 'assembly-probe' && msg.sessionId === 'first', 'first assembly-probe'),
      waitMessage(runtime, (msg) => msg.type === 'runtime-identity', 'first runtime-identity'),
    ]);
    assert.deepEqual([firstIdentity.agentId, firstIdentity.sessionId, firstIdentity.viewerAgentId], [agentId, 'first', firstIdentity.viewerAgentId]);
    assert.match(firstIdentity.viewerAgentId, /^agent-/);
    // The core ordering contract: the child stays blocked on the ack until the
    // server has recorded the identity, so registration with the Viewer (and
    // thus sidebar visibility) cannot overtake identity publication.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(output.includes('已连接到 ViewerWorker'), false, 'child must not reach Viewer registration before the ack');
    acknowledge(firstIdentity);
    assert.deepEqual([first.assembly, first.sessionId, first.name], ['main', 'first', 'Main helper']);
    const assembled = Promise.all([
      waitMessage(runtime, (msg) => msg.type === 'assembly-probe' && msg.sessionId === 'second', 'second assembly-probe'),
      waitMessage(runtime, (msg) => msg.type === 'runtime-identity' && msg.sessionId === 'second', 'second runtime-identity'),
    ]);
    runtime.send({ type: 'add-session', sessionId: 'second' });
    const [second, identity] = await assembled;
    assert.deepEqual([identity.agentId, identity.sessionId], [agentId, 'second']);
    assert.match(identity.viewerAgentId, /^agent-/);
    assert.deepEqual([second.assembly, second.name], ['reviewer', 'Review helper']);
    const secondReady = waitMessage(runtime, (msg) => msg.type === 'session-ready' && msg.sessionId === 'second', 'second session-ready');
    acknowledge(identity);
    await secondReady;
    const bad = waitMessage(runtime, (msg) => msg.type === 'session-error' && msg.sessionId === 'bad');
    runtime.send({ type: 'add-session', sessionId: 'bad' });
    assert.match((await bad).error, /Unknown workspace Agent/);
    assert.equal(runtime.exitCode, null, 'invalid sibling must not stop valid sessions');
  } catch (error) {
    error.message += '\n' + output.slice(-2500);
    throw error;
  } finally {
    try {
      await stopChild(runtime, 'runtime fixture cleanup');
    } finally {
      await viewer?.stop();
    }
    await rm(root, { recursive: true, force: true });
  }
});
