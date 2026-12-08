import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Load Docker on first use, without adding an async gap before container startup. */
export function createDockerClient() {
  const Docker = require('dockerode');
  const socketPath = process.env.CLAW_DOCKER_SOCKET;
  return new Docker(socketPath ? { socketPath } : undefined);
}
