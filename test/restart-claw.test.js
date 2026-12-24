import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from '../server/shared/process-tree.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESTART_SCRIPT = path.join(__dirname, '..', 'scripts', 'restart-claw.mjs');

// 真实 bash 工具启动前台命令的形态：三根管道 + detached（自己的进程组）。runtime
// 持有三根管道的读端，命令经 `setsid -f` 起的 helper 继承写端。
const FAKE_RUNTIME = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// argv 布局与真实 run-prebuilt-agent.js 一致：[脚本, agentDir, agentId, 显示名, sessionId]，
// helper 的发现逻辑按位置取 agentId / sessionId。
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const t0 = Date.now();
const command = 'cd ' + repo + ' && setsid -f node ' + process.env.RESTART_SCRIPT
  + ' --from-pid=$PPID --repo=' + repo + ' --port=' + process.env.FAKE_PORT
  + ' --snapshot=' + path.join(repo, 'snapshot.json') + ' --log=' + path.join(repo, 'self-restart.log');
const child = spawn('bash', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
let output = '';
child.stdout.on('data', (chunk) => { output += chunk; });
child.stderr.on('data', (chunk) => { output += chunk; });
child.on('close', (code) => {
  fs.writeFileSync(path.join(repo, 'bash-closed.json'), JSON.stringify({ afterMs: Date.now() - t0, code, output }));
});
process.on('SIGTERM', () => process.exit(0));
`;

// 假 server：监听端口，提供 helper 等待用到的三个只读接口；SIGTERM 时像 server.js
// 的有序关闭一样先终止 runtime 再退出。重启后的实例不再拉起 runtime（marker 文件）。
const FAKE_SERVER = `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const port = Number(process.env.FAKE_PORT);
const marker = path.join(repo, 'started.marker');
let callActive = process.env.FAKE_CALL_ACTIVE !== '0';
fs.writeFileSync(path.join(repo, 'server.pid'), String(process.pid));
const json = (res, body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/protoclaw/runtime_status') return json(res, { status: { viewerAgentId: 'fake-viewer' }, lifecycle: 'ready' });
  if (url.pathname === '/api/agents/fake-viewer/notification') return json(res, { callActive });
  if (url.pathname === '/api/agents/fake-viewer/queued-inputs') return json(res, []);
  if (url.pathname === '/__test/call-active') { callActive = url.searchParams.get('v') === '1'; return json(res, { callActive }); }
  res.statusCode = 404;
  res.end('{}');
});
let runtime = null;
server.listen(port, '127.0.0.1', () => {
  if (fs.existsSync(marker)) return;
  fs.writeFileSync(marker, '');
  runtime = spawn(process.execPath, [path.join(repo, 'scripts', 'run-prebuilt-agent.js'), 'agents/x', 'fake-agent', 'fixture', 'session-fixture'], {
    stdio: ['ignore', 'ignore', 'ignore'],
    env: process.env,
  });
  runtime.once('exit', () => {});
});
process.on('SIGTERM', () => {
  const finish = () => server.close(() => process.exit(0));
  if (runtime && runtime.exitCode === null) {
    runtime.once('exit', finish);
    runtime.kill('SIGTERM');
  } else {
    finish();
  }
});
`;

function probePort(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

async function waitFor(probe, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function npmBin() {
  const candidate = path.join(path.dirname(process.execPath), 'npm');
  return fs.existsSync(candidate) ? candidate : 'npm';
}

test('restart-claw helper survives runtime shutdown, waits on live turn state and relaunches the service', {
  skip: process.platform !== 'linux' ? 'restart-claw.mjs only supports Linux (/proc, setsid)' : false,
}, async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-claw-test-'));
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.mkdirSync(path.join(repo, '.agentdev'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    name: 'restart-claw-fixture', private: true, scripts: { start: 'node server.js' },
  }));
  fs.writeFileSync(path.join(repo, 'server.js'), FAKE_SERVER);
  fs.writeFileSync(path.join(repo, 'scripts', 'run-prebuilt-agent.js'), FAKE_RUNTIME);
  fs.writeFileSync(path.join(repo, 'snapshot.json'), JSON.stringify({ savedAt: Date.now(), runtime: { callState: 'running' } }));
  const logPath = path.join(repo, 'self-restart.log');
  const port = 20000 + Math.floor(Math.random() * 20000);

  t.after(() => {
    // 失败路径上 helper 可能仍在等待：它的下一次 log() 会重建本目录，先结束它。
    try {
      const helperPid = /"pid":(\d+)/.exec(fs.readFileSync(logPath, 'utf8'))?.[1];
      if (helperPid) process.kill(Number(helperPid), 'SIGTERM');
    } catch { /* 日志不存在或 helper 已退出 */ }
    try {
      const pid = Number(fs.readFileSync(path.join(repo, 'server.pid'), 'utf8'));
      if (pid) killProcessTree(pid);
    } catch { /* 已退出 */ }
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // 与 Claw 服务隔离：不继承宿主会话的实例变量；token 直接给定，helper 不会去读
  // 真实数据目录的 auth.json。
  const env = { ...process.env, FAKE_PORT: String(port), FAKE_CALL_ACTIVE: '1', RESTART_SCRIPT, PROTOCLAW_INTERNAL_TOKEN: 'fixture-token', PORT: String(port) };
  for (const key of Object.keys(env)) {
    if (/^(AGENTDEV_|CLAW_)/.test(key)) delete env[key];
  }
  const first = spawn(npmBin(), ['start'], { cwd: repo, env, stdio: 'ignore', detached: true });
  t.after(() => { try { killProcessTree(first.pid); } catch { /* 已退出 */ } });

  await waitFor(() => probePort(port), 20000, 'fixture service to listen');
  const firstServerPid = Number(fs.readFileSync(path.join(repo, 'server.pid'), 'utf8'));
  await waitFor(
    () => fs.existsSync(logPath) && /waiting for current turn to settle/.test(fs.readFileSync(logPath, 'utf8')),
    20000,
    'helper to reach the turn wait',
  );

  // 调用方（bash 工具形态的 shell）在 helper 仍处于等待阶段时就被释放：此时轮次
  // 还在进行，helper 不可能已经走到关机；shell 却已经 close。
  await waitFor(() => fs.existsSync(path.join(repo, 'bash-closed.json')), 20000, 'caller shell to be released');
  assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /sending SIGTERM/);

  // 本轮结束：helper 应据此（而不是 60 秒超时）继续关机。
  await fetch(`http://127.0.0.1:${port}/__test/call-active?v=0`);

  await waitFor(
    () => fs.existsSync(logPath) && /restart finished/.test(fs.readFileSync(logPath, 'utf8')),
    60000,
    'restart finished',
  );
  const log = fs.readFileSync(logPath, 'utf8');

  // 等待走的是实时轮次状态，没有退回快照、没有超时。
  assert.match(log, /turn settle wait finished \{"mode":"runtime-status"/);
  assert.doesNotMatch(log, /falling back to snapshot/);
  assert.doesNotMatch(log, /timed out/);
  // runtime 随 server 关闭退出后 helper 仍然活着：server stopped 之后有拉起与就绪。
  assert.match(log, /server stopped \{"gone":true\}/);
  assert.ok(log.indexOf('server stopped') < log.indexOf('relaunched npm start'));
  assert.match(log, /restart finished \{"ready":true/);

  // 调用方拿到的是发现结果，不是脱离之后的进度输出。
  const closed = JSON.parse(fs.readFileSync(path.join(repo, 'bash-closed.json'), 'utf8'));
  assert.match(closed.output, /helper started/);
  assert.doesNotMatch(closed.output, /sending SIGTERM/);

  // 新实例（而非旧进程残留）在原端口上应答。
  const secondServerPid = Number(fs.readFileSync(path.join(repo, 'server.pid'), 'utf8'));
  assert.notEqual(secondServerPid, firstServerPid);
  const status = await (await fetch(`http://127.0.0.1:${port}/protoclaw/runtime_status`)).json();
  assert.equal(status.status.viewerAgentId, 'fake-viewer');
});
