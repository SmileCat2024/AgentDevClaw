// Opt-in process regression: node test/remote-claw-retired-isolation-check.mjs
//
// 「手机扫码连接本机 Claw」的旧中继 connector 停用后，必须真的唤不醒。默认
// test:core 里做不到这条证据——它需要真起一份服务、真挂一个假中继，并观察若干个
// 同步周期。所以与 test/empty-session-startup-check.mjs 同规格：显式运行。
//
// 覆盖四件事，任何一条回退都会让「5 秒一轮全量枚举、内容不变也照跑」重新出现：
// 1. 历史 remote-claw.json 写着 enabled:true、指向本地假中继 —— 服务启动并运行
//    多个快照周期后，假中继一次都没有被访问，日志里也没有连接器启动痕迹；
// 2. 环境变量（REMOTE_CLAW_RELAY_URL / _CONNECTOR_TOKEN）同样唤不醒连接器；
// 3. 六个历史控制面端点都只回停用答复，且调用它们不产生任何出站；
// 4. 用户既有 remote-claw.json 字节不变 —— 不迁移、不删除、不改写。
//
// 只用官方隔离启动器（独立数据目录 / 端口 / 管道），不碰正式服务与正式配置。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const launcher = path.join(repo, 'scripts', 'isolated-claw.mjs');
/** 快照周期是 5 秒：至少等过两个完整周期，才能说「没有周期扫描」。 */
const SNAPSHOT_WINDOW_MS = 12_000;
const temp = path.join(repo, '.agentdev', 'temp');
const agentId = 'programming-helper';
const sessionId = 'session-1796000000000-retired';
const LEGACY_CONFIG = {
  enabled: true,
  relayUrl: '', // 起服务后按假中继端口回填
  connectorToken: 'legacy-connector-token',
  installationId: 'claw_legacy_installation',
  workspaceName: 'Legacy Phone Relay',
  heartbeatMs: 15_000,
  snapshotMs: 5_000,
  commandMs: 2_000,
};

await mkdir(temp, { recursive: true });
const data = await mkdtemp(path.join(temp, 'claw-remote-claw-retired-'));
let releaseData = true;
let relay;
let relayHits = 0;

function startFakeRelay() {
  const server = http.createServer((req, res) => {
    relayHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { workspaceId: 'fake-workspace', sessions: [], commands: [] } }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function bootAndCheck(run) {
  const ready = Promise.withResolvers();
  const args = [launcher, 'start', '--repo', repo, '--data-dir', data, '--ready-timeout', '30000',
    // 环境激活面：这两项正常情况下会被启动器剥离，这里显式给值——它们若能启动
    // 连接器，就说明停用只挡住了配置文件、没挡住环境变量。
    '--env', `REMOTE_CLAW_RELAY_URL=http://127.0.0.1:${relay.address().port}`,
    '--env', 'REMOTE_CLAW_CONNECTOR_TOKEN=env-connector-token',
    '--env', 'REMOTE_CLAW_WORKSPACE_NAME=Env Phone Relay'];
  const child = spawn(process.execPath, args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  const exit = new Promise((resolve) => child.once('close', resolve));
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      logs.push(line);
      if (line.startsWith('{"event":"ready"')) ready.resolve(JSON.parse(line));
    });
  }
  child.once('error', ready.reject);
  child.once('close', (code) => ready.reject(new Error(`Claw did not become ready (${code})\n${logs.join('\n')}`)));
  const { url } = await ready.promise;
  try {
    await run(url, logs);
  } finally {
    releaseData = false;
    const stop = spawn(process.execPath, [launcher, 'stop', '--data-dir', data], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    let stopOutput = '';
    stop.stdout.on('data', (chunk) => { stopOutput += chunk; });
    assert.equal(await exit, 0, logs.join('\n'));
    await new Promise((resolve) => stop.once('close', resolve));
    assert.equal(JSON.parse(stopOutput.trim().split('\n').pop()).verified, true, stopOutput);
    releaseData = true;
  }
}

const callRoute = async (url, method, endpoint) => {
  const res = await fetch(`${url}/protoclaw/${endpoint}`, {
    method,
    signal: AbortSignal.timeout(5000),
    ...(method === 'POST' && { headers: { 'Content-Type': 'application/json', Origin: url }, body: '{}' }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

try {
  relay = await startFakeRelay();
  LEGACY_CONFIG.relayUrl = `http://127.0.0.1:${relay.address().port}`;

  // 历史配置：enabled:true + 指向假中继的地址与令牌。
  await writeFile(path.join(data, 'remote-claw.json'), `${JSON.stringify(LEGACY_CONFIG, null, 2)}\n`);
  const configBefore = await readFile(path.join(data, 'remote-claw.json'), 'utf8');

  // 会话语料：连接器若真在跑，这个索引就是它每轮要枚举的对象。
  const sessionsDir = path.join(data, 'workspaces', agentId, 'sessions');
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(path.join(sessionsDir, 'index.json'), JSON.stringify({
    revision: 1,
    activeSessionId: sessionId,
    sessions: [{ id: sessionId, title: 'Legacy relay workload', titleState: 'placeholder', messageCount: 3 }],
  }));

  await bootAndCheck(async (url, logs) => {
    // ── 1+2. 配置与环境都唤不醒连接器 ──────────────────────────────────
    await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_WINDOW_MS));
    assert.equal(relayHits, 0, '历史 enabled 配置或 REMOTE_CLAW_* 环境变量把连接器唤醒了：假中继收到了访问');
    const relayLogs = logs.filter((line) => line.includes('[remote-claw]'));
    assert.deepEqual(relayLogs, [], `日志里出现连接器启动痕迹：\n${relayLogs.join('\n')}`);

    // ── 3. 历史控制面只回停用答复，且不出站 ──────────────────────────
    const historical = [
      ['GET', 'remote_claw/config'],
      ['GET', 'remote_claw/devices'],
      ['POST', 'remote_claw/connect'],
      ['POST', 'remote_claw/pairing'],
      ['POST', 'remote_claw/disconnect'],
      ['DELETE', 'remote_claw/registration'],
    ];
    for (const [method, endpoint] of historical) {
      const { status, body } = await callRoute(url, method, endpoint);
      assert.equal(status, 410, `${method} ${endpoint} 应回 410，实际 ${status}`);
      assert.equal(body.code, 'remote_claw_retired', `${method} ${endpoint} 的稳定 code 变了`);
      assert.equal(body.ok, false);
    }
    assert.equal(relayHits, 0, '历史控制面端点仍在向中继出站');

    // ── 4. 用户既有配置原样保留 ─────────────────────────────────────
    assert.equal(await readFile(path.join(data, 'remote-claw.json'), 'utf8'), configBefore,
      '停用不得读写或改写用户既有的 remote-claw.json');
  });

  console.log('PASS: legacy enabled config and REMOTE_CLAW_* env start no connector, all retired routes answer 410 without outbound, config untouched');
} finally {
  if (releaseData) await rm(data, { recursive: true, force: true });
  relay?.close();
}
