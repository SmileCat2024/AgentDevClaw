import { basename, join } from 'node:path';
import { ViewerWorker } from '@agentdevjs/viewer';
import { isFetchAllowedPort } from '../../local-features/http-test-listener.mjs';
import { buildIsolatedEnv, deriveUdsAddress } from '../../scripts/isolated-claw-core.mjs';

/** Real Viewer, bound before an isolated runtime child starts. */
export async function startRuntimeViewer(dataDir, extraEnv = {}, viewerOptions = {}) {
  const uds = deriveUdsAddress({ suffix: basename(dataDir) }).value;
  for (let attempt = 0; attempt < 16; attempt++) {
    let viewer;
    const keys = ['AGENTDEV_VIEWER_ADDR', 'AGENTDEV_VIEWER_HTTP_BIND'];
    const previous = keys.map((key) => process.env[key]);
    // Viewer reads its bind configuration synchronously in the constructor.
    for (const key of keys) delete process.env[key];
    try {
      viewer = new ViewerWorker(0, false, uds, { queuedInputStoreDir: join(dataDir, 'queue'), ...viewerOptions });
    } finally {
      for (const [i, key] of keys.entries()) {
        if (previous[i] !== undefined) process.env[key] = previous[i];
      }
    }
    await viewer.start();
    const { port } = viewer.server.address();
    if (isFetchAllowedPort(port)) {
      const { env } = buildIsolatedEnv(process.env, {
        AGENTDEV_DATA_DIR: dataDir,
        AGENTDEV_VIEWER_PORT: String(port),
        AGENTDEV_UDS_PATH: uds,
      }, { extraEnv: {
        PROTOCLAW_SESSION_WORKSPACE_CWD: dataDir,
        PROTOCLAW_SERVER_ORIGIN: 'http://127.0.0.1:1',
        ...extraEnv,
      } });
      return { viewer, env };
    }
    await viewer.stop();
  }
  throw new Error('The OS repeatedly assigned a Viewer port blocked by Fetch');
}
