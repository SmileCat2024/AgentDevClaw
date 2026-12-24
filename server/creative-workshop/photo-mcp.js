// Single-flight MCP stdio. A missing reply is never a reason to repeat an edit.
export async function connectPhoto(runs, { file, cwd, sessionId, bridge }) {
  const gate = Promise.withResolvers();
  let pending, closed, sequence = 0;
  const args = bridge ? ['mcp', '--bridge', `127.0.0.1:${bridge.port}`, '--control-token-file', bridge.tokenFile]
    : ['mcp', '--headless', '--automation-read-root', cwd, '--automation-write-root', cwd];
  const task = runs.start({ kind: bridge ? 'photo-bridge' : 'photo-headless', file, cwd, sessionId, args,
    cancellable: false, onReady: gate.resolve,
    onLine(line) {
      const msg = JSON.parse(line);
      if (!pending || msg.id !== pending.id) return;
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
    },
  });
  task.done.then(result => {
    closed = new Error(result.error || 'PhotoCraft disconnected');
    gate.reject(closed);
    pending?.reject(closed);
  });
  async function request(method, params) {
    if (closed) throw closed;
    if (pending) throw new Error('PhotoCraft busy');
    const id = ++sequence;
    pending = { id, ...Promise.withResolvers() };
    const timer = setTimeout(() => pending.reject(new Error('PhotoCraft response missing; inspect before continuing, do not replay')), 60000);
    try {
      task.send({ jsonrpc: '2.0', id, method, params });
      return await pending.promise;
    } finally { clearTimeout(timer); pending = null; }
  }
  async function call(name, args = {}) {
    const result = await request('tools/call', { name, arguments: args });
    const text = result.content.find(c => c.type === 'text')?.text;
    if (result.isError) throw new Error(text || `${name} failed`);
    const image = result.content.find(c => c.type === 'image');
    if (image) return { mime: image.mimeType, data: image.data };
    return text ? JSON.parse(text) : null;
  }
  try {
    await gate.promise;
    const hello = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'creative-workshop', version: '1' } });
    if (hello.serverInfo?.name !== 'photocraft') throw new Error('Unexpected MCP server');
    task.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const status = await call(bridge ? 'session_list' : 'agent_folders');
    return { call, status, version: hello.serverInfo.version, close: () => { task.stop(); return task.done; }, done: task.done };
  } catch (error) { task.stop(); throw error; }
}
