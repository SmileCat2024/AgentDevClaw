import { once } from 'node:events';
import { createServer } from 'node:http';

// https://fetch.spec.whatwg.org/#port-blocking
const blockedPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995,
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isFetchAllowedPort(port) {
  return !blockedPorts.has(port);
}

export function closeListener(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

/** Bind the actual fixture, not a free-port probe that releases it before use. */
export async function listenHttp(serverOrHandler, host = '127.0.0.1') {
  const server = typeof serverOrHandler === 'function' ? createServer(serverOrHandler) : serverOrHandler;
  for (let attempt = 0; attempt < 16; attempt++) {
    server.listen(0, host);
    await once(server, 'listening');
    if (isFetchAllowedPort(server.address().port)) return server;
    await closeListener(server);
  }
  throw new Error('The OS repeatedly assigned a port blocked by Fetch');
}

/** For a different process that must bind itself. The handoff is not atomic. */
export async function allocateHttpPort() {
  const server = await listenHttp(createServer());
  const { port } = server.address();
  await closeListener(server);
  return port;
}
