import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { listenHttp } from '../local-features/http-test-listener.mjs';
import { startRuntimeViewer } from './helpers/runtime-viewer.js';
import { stopChild, waitForChildMessage, waitForChildStdout } from './helpers/test-child-process.js';

async function startProxy(reply, cleanup) {
  const server = createServer();
  const sockets = new Set();
  let finishResponse;
  server.on('connect', (_req, socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', data => {
      socket.write(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${reply.length}\r\n\r\n`);
      if (String(data).startsWith('GET /hold ')) finishResponse = () => socket.end(reply);
      else socket.end(reply);
    });
  });
  await listenHttp(server);
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, finish: () => finishResponse?.() };
}

test('saving the proxy changes live Agent requests without restarting or breaking an active response', async () => {
  const root = await mkdtemp(join(tmpdir(), 'claw-rt-proxy-'));
  process.env.AGENTDEV_DATA_DIR = root;
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[key];
  const { setupProxyConfigRoutes } = await import('../server/routes/proxy-config.js');
  const { managedAgents } = await import('../server/shared/agent-access.js');
  const cleanup = [];
  let viewer, runtime;
  let output = '';
  let id = 0;
  try {
    const a = await startProxy('proxy-a', cleanup);
    const b = await startProxy('proxy-b', cleanup);
    const app = express();
    setupProxyConfigRoutes(app, express);
    app.get('/loopback', (_req, res) => res.send('direct'));
    const server = createServer(app);
    await listenHttp(server);
    cleanup.push(() => new Promise(resolve => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    async function putProxy(url) {
      return fetch(`${origin}/protoclaw/proxy_config`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !!url, url }),
      });
    }
    async function save(url = '') {
      const response = await putProxy(url);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).active.url, url || null);
    }

    const indexDir = join(root, 'prebuilt-sessions', 'workspace-agents-fixture');
    await mkdir(indexDir, { recursive: true });
    await writeFile(join(indexDir, 'index.json'), JSON.stringify({ sessions: [
      { id: 'first', workspaceAgentId: 'main' }, { id: 'sibling', workspaceAgentId: 'reviewer' },
    ] }));
    const fixture = await startRuntimeViewer(root);
    viewer = fixture.viewer;
    runtime = fork('scripts/run-prebuilt-agent.js', ['test/fixtures/workspace-agents', 'workspace-agents-fixture', 'Fixture', 'first'], {
      env: fixture.env, silent: true, execArgv: ['--import', './test/fixtures/runtime-proxy-probe.mjs'],
    });
    runtime.stdout.on('data', chunk => { output += String(chunk); });
    runtime.stderr.on('data', chunk => { output += String(chunk); });
    await waitForChildStdout(runtime, 'READY session=first', 'initial Agent runtime', 3000);
    const siblingReady = waitForChildMessage(runtime, msg => msg.type === 'session-ready' && msg.sessionId === 'sibling', 'shared session', 3000);
    runtime.send({ type: 'add-session', sessionId: 'sibling' });
    await siblingReady;
    managedAgents.set('first', { process: runtime, selectedSessionId: 'first' });
    managedAgents.set('sibling', { process: runtime, selectedSessionId: 'sibling' });

    function probe(path, destination = 'http://example.invalid') {
      const probeId = ++id;
      const result = waitForChildMessage(runtime, msg => msg.type === 'probe-result' && msg.id === probeId, path, 3000);
      runtime.send({ type: 'probe-http', url: `${destination}/${path}`, id: probeId });
      return result;
    }
    assert.equal((await probe('before')).error, 'ENOTFOUND');
    await save(a.url);
    const enabled = await probe('enabled');
    assert.equal(enabled.body, 'proxy-a', JSON.stringify(enabled));
    assert.equal((await probe('loopback', origin)).body, 'direct');

    const rejected = await putProxy('not-a-url');
    assert.equal(rejected.status, 400);
    await rejected.json();
    const stored = JSON.parse(await readFile(join(root, 'proxy-config.json'), 'utf8'));
    assert.deepEqual(stored.proxy, { enabled: true, url: a.url });
    assert.equal((await probe('after-invalid')).body, 'proxy-a');

    const holdId = id + 1;
    const headers = waitForChildMessage(runtime, msg => msg.type === 'probe-headers' && msg.id === holdId, 'active response headers', 3000);
    const heldResponse = probe('hold');
    try {
      await headers;
      await save(b.url);
      assert.equal((await probe('switched')).body, 'proxy-b');
    } finally {
      a.finish();
    }
    assert.equal((await heldResponse).body, 'proxy-a');
    await save();
    assert.equal((await probe('disabled')).error, 'ENOTFOUND');
    assert.equal(runtime.exitCode, null);
  } catch (error) {
    error.message += '\n' + output.slice(-2500);
    throw error;
  } finally {
    managedAgents.clear();
    await stopChild(runtime);
    await viewer?.stop();
    for (const stop of cleanup.reverse()) await stop();
    await rm(root, { recursive: true, force: true });
  }
});
