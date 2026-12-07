// Opt-in process regression: node test/empty-session-startup-check.mjs
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const repo = path.resolve(import.meta.dirname, '..');
const launcher = path.join(repo, 'scripts/isolated-claw.mjs');
const command = promisify(execFile);
const temp = path.join(repo, '.agentdev', 'temp');
await mkdir(temp, { recursive: true });
const data = await mkdtemp(path.join(temp, 'claw-empty-session-'));
const agentId = 'agent-studio';
const sessionId = 'session-1700000000000-000001';
const sessionsDir = path.join(data, 'workspaces', agentId, 'sessions');
const snapshotPath = path.join(sessionsDir, `${sessionId}.json`);
const snapshot = JSON.stringify({ version: '2.1', sessionId, runtime: { context: { messages: [] } } });
let releaseData = true;

async function bootAndCheck(run) {
  const ready = Promise.withResolvers();
  const args = [launcher, 'start', '--repo', process.argv[2] ?? repo, '--data-dir', data, '--ready-timeout', '10000'];
  const child = spawn(process.execPath, args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  const exit = new Promise(resolve => child.once('close', resolve));
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      logs.push(line);
      if (line.startsWith('{"event":"ready"')) ready.resolve(JSON.parse(line));
    });
  }
  child.once('error', ready.reject);
  child.once('close', code => ready.reject(new Error(`Claw did not become ready (${code})\n${logs.join('\n')}`)));
  const { url } = await ready.promise;
  try {
    await run(url);
  } finally {
    releaseData = false;
    const { stdout } = await command(process.execPath, [launcher, 'stop', '--data-dir', data], { cwd: repo });
    assert.equal(JSON.parse(stdout.trim()).verified, true, stdout);
    assert.equal(await exit, 0, logs.join('\n'));
    releaseData = true;
  }
}

const request = async (url, endpoint, body) => {
  const res = await fetch(`${url}/protoclaw/${endpoint}`, {
    signal: AbortSignal.timeout(3000),
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(body) }),
  });
  const payload = await res.json();
  assert.ok(res.ok, `${endpoint}: ${res.status} ${JSON.stringify(payload)}`);
  return payload;
};
const index = url => request(url, `prebuilt_sessions?agentId=${agentId}`);

try {
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(path.join(sessionsDir, 'index.json'), JSON.stringify({
    revision: 1, activeSessionId: sessionId, sessions: [{ id: sessionId, title: 'New conversation', titleState: 'placeholder', messageCount: 0 }],
  }));
  await writeFile(snapshotPath, snapshot);
  const checkPreserved = async url => {
    assert.equal(await readFile(snapshotPath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }), snapshot, 'startup must preserve the empty conversation snapshot');
    const list = await index(url);
    assert.ok(list.sessions.some(item => item.id === sessionId), 'startup must preserve the conversation index entry');
  };
  await bootAndCheck(checkPreserved);
  await bootAndCheck(async url => {
    await checkPreserved(url);
    await request(url, 'prebuilt_sessions/delete', { agentId, sessionId });
    await assert.rejects(readFile(snapshotPath), { code: 'ENOENT' });
    assert.ok(!(await index(url)).sessions.some(item => item.id === sessionId), 'explicit delete removes the retained conversation');
  });
  console.log('PASS: the empty conversation survives two starts, then explicit deletion removes its snapshot and index entry');
} finally {
  if (releaseData) await rm(data, { recursive: true, force: true });
}
