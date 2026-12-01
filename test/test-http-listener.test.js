import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { listenHttp } from '../local-features/http-test-listener.mjs';

test('discards a Fetch-blocked allocation before handing out a live listener', async (t) => {
  const server = createServer((_req, res) => res.end('ok'));
  t.after(() => { server.close(); server.closeAllConnections(); });
  let bindings = 0;
  server.on('listening', () => { bindings++; });
  const address = server.address.bind(server);
  // Simulate the OS assigning 6669 once, without relying on that port being free.
  const fakeFirstAddress = t.mock.method(server, 'address', () => ({ ...address(), port: 6669 }), { times: 1 });
  assert.equal(await listenHttp(server), server);
  assert.equal(fakeFirstAddress.mock.callCount(), 1);
  assert.ok(bindings >= 2, 'the rejected listener must be closed and rebound');
  const response = await fetch(`http://127.0.0.1:${server.address().port}`);
  assert.equal(await response.text(), 'ok');
});
