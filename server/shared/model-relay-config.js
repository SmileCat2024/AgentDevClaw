import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { APP_CONFIG_ROOT } from './constants.js';

export const REMOTE_MODEL_PROVIDER = 'claw-remote';
export const MODEL_API_PATH = '/model-api/v1';
const configPath = join(APP_CONFIG_ROOT, 'model-relay.json');
export const REMOTE_MODEL_CONNECTION_DIR = 'model-relay-client';
const remotePath = join(APP_CONFIG_ROOT, REMOTE_MODEL_CONNECTION_DIR, 'connection.json');

const KEY_PATTERN = /^claw_[a-f0-9]{64}$/;

export function isValidModelRelayKey(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

export function readModelRelayConfig(file = configPath) {
  try {
    const config = JSON.parse(readFileSync(file, 'utf8'));
    return config?.sharing ? { ...config, sharing: normalizeSharing(config.sharing) } : config;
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

// 共享 Key 列表：每项 { id, name, key }。id 由 Key 推导（稳定且唯一），因此旧版的
// 单 Key（sharing.apiKey）在读取时就能换算成确定的一行，不依赖先写回；下一次写入落成新形态。
// mediaHosting 是共享端显式允许媒体托管的开关（默认关闭，ADR-0076）；它只影响
// 媒体接口与引用还原，不改变模型目录和调用的既有行为。
export function normalizeSharing(sharing) {
  if (!sharing || typeof sharing !== 'object') return { enabled: false, keys: [], mediaHosting: false };
  const keys = [];
  const add = (entry) => {
    if (!isValidModelRelayKey(entry?.key) || keys.some(({ key }) => key === entry.key)) return;
    keys.push({ id: modelRelayKeyId(entry.key),
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `Key ${keys.length + 1}`,
      key: entry.key });
  };
  for (const entry of Array.isArray(sharing.keys) ? sharing.keys : []) add(entry);
  add({ key: sharing.apiKey });
  return { enabled: sharing.enabled === true, keys, mediaHosting: sharing.mediaHosting === true };
}

function modelRelayKeyId(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function newModelRelayKey() {
  return `claw_${randomBytes(32).toString('hex')}`;
}

// 默认显示名取最小的未占用序号（Key 1、Key 2…）；改名或删除后空出的序号可以复用。
export function createModelRelayKey(existing = []) {
  const key = newModelRelayKey();
  const taken = new Set(existing.map(({ name }) => name));
  let n = 1;
  while (taken.has(`Key ${n}`)) n += 1;
  return { id: modelRelayKeyId(key), name: `Key ${n}`, key };
}

// 工作台可以部署在反向代理的子路径下（如 http://host/advclaw/）：模型 API 拼在这个
// 前缀之后，地址因此保留路径前缀，只把结尾斜杠收掉，避免拼出 //model-api/v1。
// 已含模型 API 路径的地址拒绝，防止把接口地址整个粘进来后重复拼接。
export function normalizeRemoteModelOrigin(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.search || url.hash) return '';
    const path = url.pathname.replace(/\/+$/, '');
    if (path.toLowerCase().includes(MODEL_API_PATH)) return '';
    return url.origin + path;
  } catch {
    return '';
  }
}
