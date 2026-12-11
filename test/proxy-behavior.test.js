import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { proxyToViewer } from '../server/shared/proxy.js';

it('forwards a local message snapshot before Viewer finishes and cancels it when the client leaves', async () => {
  const prefix = '{"messages":[';
  const suffix = '{"role":"assistant","content":"你好"}]}';
  const viewer = express();
  let upstreamResponse;
  let upstreamClosed;
  viewer.get('/api/agents/probe/message-sync', (req, res) => {
    upstreamResponse = res;
    upstreamClosed = once(res, 'close');
    res.set('Cache-Control', 'no-store').type('json').write(prefix);
  });
  const upstream = viewer.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const claw = express();
  claw.get('/api/agents/:agentId/message-sync', (req, res, next) => {
    proxyToViewer(req, res, { viewerOrigin: `http://127.0.0.1:${upstream.address().port}` }).catch(next);
  });
  const downstream = claw.listen(0, '127.0.0.1');
  await once(downstream, 'listening');
  const url = `http://127.0.0.1:${downstream.address().port}/api/agents/probe/message-sync`;
  const deadline = AbortSignal.timeout(1500);
  try {
    const response = await fetch(url, { signal: deadline });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), prefix);
    upstreamResponse.end(suffix);
    let rest = '';
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
    }
    assert.equal(prefix + rest + decoder.decode(), prefix + suffix);

    const controller = new AbortController();
    const partial = await fetch(url, { signal: AbortSignal.any([deadline, controller.signal]) });
    const partialReader = partial.body.getReader();
    assert.equal(new TextDecoder().decode((await partialReader.read()).value), prefix);
    const close = upstreamClosed;
    const completion = once(upstreamResponse, 'close', { signal: deadline });
    controller.abort();
    await completion;
    await close;
    assert.equal(upstreamResponse.writableEnded, false);
  } finally {
    upstream.close();
    downstream.close();
    upstream.closeAllConnections();
    downstream.closeAllConnections();
  }
});

describe('proxyToViewer request headers', () => {
  it('preserves the local Viewer URL, method, and request body after target validation', async () => {
    const originalFetch = globalThis.fetch;
    let request = null;
    globalThis.fetch = async (url, init) => {
      request = { url: String(url), init };
      return new Response('{"ok":true}', { status: 200 });
    };

    const req = {
      originalUrl: '/api/agents/agent%2Fa/input',
      method: 'POST',
      headers: {},
      params: { agentId: 'agent/a' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"text":"hello"}');
      },
    };
    const res = { status() { return this; }, setHeader() {}, end() {} };

    try {
      await proxyToViewer(req, res);
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(request.url, 'http://127.0.0.1:2026/api/agents/agent%2Fa/input');
    assert.equal(request.init.method, 'POST');
    assert.equal(Buffer.from(request.init.body).toString('utf8'), '{"text":"hello"}');
  });

  it('rejects a Viewer proxy request without an explicit agent target', async () => {
    await assert.rejects(
      proxyToViewer({ originalUrl: '/api/agents//input', method: 'GET', headers: {} }, {}),
      (error) => {
        assert.equal(error.code, 'invalid_target');
        assert.equal(error.status, 400);
        return true;
      },
    );
  });

  it('drops hop-by-hop and content-length headers before fetch recalculates them', async () => {
    const originalFetch = globalThis.fetch;
    let forwarded = null;
    globalThis.fetch = async (_url, init) => {
      forwarded = init;
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const req = {
      originalUrl: '/api/agents/example/input',
      method: 'POST',
      headers: {
        host: '127.0.0.1:1420',
        connection: 'keep-alive',
        'content-length': '15',
        'content-type': 'application/json',
        'x-request-id': 'test-request',
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"text":"hello"}');
      },
    };
    const responseHeaders = new Map();
    let statusCode = null;
    let responseBody = null;
    const res = {
      status(value) {
        statusCode = value;
        return this;
      },
      setHeader(key, value) {
        responseHeaders.set(key.toLowerCase(), value);
      },
      end(value) {
        responseBody = value;
      },
    };

    try {
      await proxyToViewer(req, res);
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(forwarded.headers.has('host'), false);
    assert.equal(forwarded.headers.has('connection'), false);
    assert.equal(forwarded.headers.has('content-length'), false);
    assert.equal(forwarded.headers.get('content-type'), 'application/json');
    assert.equal(forwarded.headers.get('x-request-id'), 'test-request');
    assert.equal(Buffer.from(forwarded.body).toString('utf8'), '{"text":"hello"}');
    assert.equal(statusCode, 200);
    assert.equal(responseHeaders.get('content-type'), 'application/json');
    assert.equal(Buffer.from(responseBody).toString('utf8'), '{"ok":true}');
  });
});
