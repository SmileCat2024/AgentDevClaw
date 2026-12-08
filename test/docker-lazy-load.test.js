import assert from 'node:assert/strict';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import test from 'node:test';

test('Docker is loaded only when a container operation needs it', async () => {
  const unavailable = new Error('test Docker load failure');
  let attempts = 0;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'dockerode') {
        attempts++;
        throw unavailable;
      }
      return next(specifier, context);
    },
  });
  try {
    const { resolveRuntimeExecutor, localRuntimeBackend } = await import('../server/runtime-executor/index.js');
    const { setupContainerImagesRoutes } = await import('../server/routes/container-images.js');
    const routes = new Map();
    const app = { get: (path, handler) => routes.set(path, handler), post() {} };
    setupContainerImagesRoutes(app, { json: () => () => {} }, {
      execGit: async () => ({ stdout: '' }),
    });
    assert.equal(resolveRuntimeExecutor({ agentId: 'coder', env: {} }), localRuntimeBackend);
    const backend = resolveRuntimeExecutor({ agentId: 'coder', env: { CLAW_RUNTIME_EXECUTOR: 'container' } });
    assert.equal(attempts, 0);

    const { countPendingSpawnTickets } = await import('../server/shared/runtime-spawn-tickets.js');
    const initialTickets = countPendingSpawnTickets();
    const handle = backend.start({ argv: [], env: { PROTOCLAW_PREBUILT_AGENT_ID: 'coder' } });
    const exited = new Promise(resolve => handle.once('exit', resolve));
    assert.deepEqual(await once(handle, 'error'), [unavailable]);
    assert.equal(await exited, 1);
    assert.equal(countPendingSpawnTickets(), initialTickets);
    assert.equal(attempts, 1);

    let overview;
    await routes.get('/protoclaw/container_images/overview')({}, { json: body => { overview = body; } });
    assert.deepEqual(overview.docker, { reachable: false, error: unavailable.message });
    assert.equal(attempts, 2);
  } finally {
    hook.deregister();
  }
});
