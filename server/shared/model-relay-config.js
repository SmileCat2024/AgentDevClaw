import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { APP_CONFIG_ROOT } from './constants.js';

export const REMOTE_MODEL_PROVIDER = 'claw-remote';
export const MODEL_API_PATH = '/model-api/v1';
const configPath = join(APP_CONFIG_ROOT, 'model-relay.json');
export const REMOTE_MODEL_CONNECTION_DIR = 'model-relay-client';
const remotePath = join(APP_CONFIG_ROOT, REMOTE_MODEL_CONNECTION_DIR, 'connection.json');

export function readModelRelayConfig(file = configPath) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

export function readRemoteModelConnection(file = remotePath) {
  return readModelRelayConfig(file);
}

export function saveRemoteModelConnection(connection) {
  return updateModelRelayConfig(() => connection, remotePath);
}

// One owner (Claw HTTP server) writes; runtimes read the latest committed snapshot.
let writes = Promise.resolve();
export function updateModelRelayConfig(update, file = configPath) {
  const result = writes.then(async () => {
    const next = await update(readModelRelayConfig(file));
    const temp = `${file}.${process.pid}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    await rename(temp, file);
    return next;
  });
  writes = result.catch(() => {});
  return result;
}

export function newModelRelayKey() {
  return `claw_${randomBytes(32).toString('hex')}`;
}

export function normalizeRemoteModelOrigin(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) return '';
    return url.origin;
  } catch {
    return '';
  }
}
