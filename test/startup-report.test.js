/**
 * 首屏可用上报端点（POST /protoclaw/startup-report）语义：
 *   - 每个服务进程只记录第一次本机（回环）上报；
 *   - 重复上报与非回环来源不产生记录；
 *   - 响应 204，请求体被忽略。
 *
 * 端点只做纯观测（一行 console.log），不需要数据目录或鉴权装配：这里用真实
 * express + 真实 HTTP 请求验证线上的 TCP 对端判定，并用注入的 emit 收集日志。
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import http from 'http';
import express from 'express';

import { setupStartupReportRoutes, isLoopbackAddress } from '../server/routes/startup-report.js';

const servers = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

/** 起一个装配了上报端点的测试服务，返回端口与收集到的日志行。 */
async function startReportServer() {
  const lines = [];
  const app = express();
  setupStartupReportRoutes(app, express, { emit: (line) => lines.push(line) });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return { port: server.address().port, lines };
}

/** 发一次 POST；请求体可选，用来证明请求体被忽略。 */
function postReport(port, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/protoclaw/startup-report', method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('startup-report endpoint', () => {
  it('records the first loopback report once with the workbench-interactive phase', async () => {
    const { port, lines } = await startReportServer();
    const first = await postReport(port, JSON.stringify({ ignored: 'body' }));
    assert.equal(first.status, 204);
    assert.equal(first.body, '');
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith('[startup-phase] '));
    const payload = JSON.parse(lines[0].slice('[startup-phase] '.length));
    assert.equal(payload.name, 'workbench-interactive');
    assert.equal(payload.pid, process.pid);
    assert.equal(typeof payload.atUnixMs, 'number');
    // 只写阶段名、pid 与时间：不含 URL / 凭证 / 请求内容。
    assert.deepEqual(Object.keys(payload).sort(), ['atUnixMs', 'name', 'pid']);
  });

  it('ignores later reports from the same process', async () => {
    const { port, lines } = await startReportServer();
    assert.equal((await postReport(port)).status, 204);
    assert.equal((await postReport(port)).status, 204);
    assert.equal((await postReport(port, '{"x":1}')).status, 204);
    assert.equal(lines.length, 1);
  });

  it('classifies loopback peers only', () => {
    assert.equal(isLoopbackAddress('127.0.0.1'), true);
    assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackAddress('::1'), false);
    assert.equal(isLoopbackAddress('192.168.1.10'), false);
    assert.equal(isLoopbackAddress(undefined), false);
  });

  it('does not record a non-loopback peer', () => {
    // 用桩请求直接验证来源判定（真实非回环连接受测试机网络配置影响）。
    const handlers = {};
    const app = { post: (path, handler) => { handlers[path] = handler; } };
    const lines = [];
    setupStartupReportRoutes(app, express, { emit: (line) => lines.push(line) });
    let status = null;
    const res = { status(code) { status = code; return { end() {} }; } };
    handlers['/protoclaw/startup-report']({ socket: { remoteAddress: '10.0.0.5' }, resume() {} }, res);
    assert.equal(status, 204);
    assert.deepEqual(lines, []);
  });
});
