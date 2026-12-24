#!/usr/bin/env node
/**
 * 从 Claw 管理的 agent runtime 内部优雅重启 Claw 服务。
 *
 * 为什么需要单独的辅助进程：编程小助手等 runtime 是 server.js 的子进程，
 * server 有序关闭时会向全部 runtime 子进程发 SIGTERM（其中就包含发起重启的
 * 会话进程本身），因此在 runtime 里直接关服务会连同自己一起杀掉，无法完成
 * "关掉之后重新拉起"。这个脚本由会话内的 shell 通过 `setsid -f` 脱离服务
 * 进程树启动，按以下顺序完成重启：
 *
 *   1. 从当前进程的父进程链自动定位：本会话的 runtime（sessionId / agentId）、
 *      server.js、原 `npm start`（关机前抄下它的环境与日志去向）；
 *   2. 脱离从 bash 工具继承的 stdio（指向 /dev/null；见 detachInheritedStdio），
 *      之后轮询 server 的轮次状态等本轮结束（callActive=false 且无排队输入），
 *      保证最终回复已落盘再关机；探测不可用时退回快照文件；
 *   3. 向 server 发 SIGTERM，走 server 自己的有序关闭（落状态、关 SSE 与监听、
 *      给 runtime 子进程发 SIGTERM、关 ViewerWorker）；supervisor 随之退出；
 *   4. 等旧 server 退出、端口释放，用抄下的原 `npm start` 环境与日志重新拉起；
 *   5. 等端口可连接，写日志 `restart finished {"ready":true}`。
 *
 * 适用范围：仅 Linux 源码部署环境（仓库由 `npm start` / run-supervised 托管）。
 * 脚本依赖 /proc 定位进程链、环境与日志，依赖 POSIX 的 setsid / SIGTERM 语义；
 * Windows 源码部署请在终端停止后重新 `npm start`，桌面安装包（Tauri sidecar）
 * 由桌面壳管理生命周期，两者都不走这条路径。
 *
 * 用法（在 Claw 会话的 shell 里，一条命令）：
 *   cd <Claw仓库> && setsid -f node scripts/restart-claw.mjs --from-pid=$PPID
 *
 * setsid -f 会把辅助进程挂到 init 下（父进程链断开），所以必须用 --from-pid
 * 传 setsid 之前的进程号：shell 的 $PPID 就是本会话的 runtime 进程，从这里
 * 向上沿父链找得到 server.js 与 npm start。命令在 helper 脱离 stdio 后即返回
 * （bash 工具见到管道 EOF），不会挂成后台任务；进度只写日志文件。
 *
 * 常用选项：
 *   --dry-run              只打印自动发现的结果，不执行任何关闭/启动
 *   --from-pid=<pid>       自动发现父进程链的起点（默认当前进程的父进程；
 *                          setsid 启动时父链已断，必须传）
 *   --wait-turn-ms=<ms>    等待本轮结束的最长毫秒数，默认 60000；0 表示不等
 *   --server-pid=<pid>     手动指定要停止的 server.js 进程
 *   --runtime-pid=<pid>    手动指定本会话 runtime 进程
 *   --session=<sessionId>  手动指定会话 ID（快照文件名）
 *   --port=<port>          手动指定探测端口（默认取 server 环境的 PORT）
 *   --log=<path>           进度日志路径（默认仓库 .agentdev/temp/self-restart.log）
 *   --repo=<path>          仓库根目录（默认脚本所在目录的上一级）
 *
 * 重启结果只能事后从日志确认：发起重启的 runtime 会在服务关闭时被终止。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SCRIPT_DIR = import.meta.dirname;
const DEFAULT_REPO = path.resolve(SCRIPT_DIR, '..');

function parseArgs(argv) {
  const out = { dryRun: false };
  for (const arg of argv) {
    if (arg === '--dry-run') { out.dryRun = true; continue; }
    const m = /^--([^=]+)=(.*)$/.exec(arg);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const options = parseArgs(process.argv.slice(2));
const repo = path.resolve(options.repo || DEFAULT_REPO);
const logPath = options.log || path.join(repo, '.agentdev', 'temp', 'self-restart.log');
const waitTurnMs = options['wait-turn-ms'] !== undefined
  ? Number.parseInt(options['wait-turn-ms'], 10)
  : 60_000;

function log(...args) {
  const line = `${new Date().toISOString()} ${args
    .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
    .join(' ')}\n`;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, line);
  } catch { /* diagnostics are best-effort */ }
  try { process.stderr.write(line); } catch { /* detached: stderr may be /dev/null */ }
}

function fail(message) {
  log(`failed: ${message}`);
  process.exit(1);
}

/**
 * 脱离从父进程继承的 stdio，并把进度输出切到只写日志文件。
 *
 * 本脚本通常由会话的 bash 工具经 `setsid -f` 启动：setsid 只切断父链、进程组
 * 与会话，stdin/stdout/stderr 仍是 bash 工具的三根管道。两个后果：
 *   1. 本进程握着管道写端，bash 工具要等它退出才见到 EOF——表现为命令"超时
 *      转后台"，整个等待期间都挂着；
 *   2. server 有序关闭会终止本会话 runtime，管道读端随之消失；之后任何一次写
 *      stderr 都是 EPIPE，而流上的 error 事件是异步 emit 的，log() 里的 try/catch
 *      挡不住，进程以未捕获异常退出——恰好死在"server stopped"之后、拉起新服务
 *      之前（历史事故：两次自重启都停在这一步，服务没有起来）。
 * 所以在发现结果输出完（dry-run 需要终端可见）之后调用：先给流挂 error 监听
 * 兜底，再把 fd 0/1/2 指向 /dev/null——bash 工具立即拿到 EOF，之后写入永远成功。
 */
function detachInheritedStdio() {
  for (const stream of [process.stdout, process.stderr]) {
    stream?.on?.('error', () => { /* 读端已关闭属预期；诊断已落日志文件 */ });
  }
  for (const [fd, flags] of [[0, 'r'], [1, 'w'], [2, 'w']]) {
    try { fs.closeSync(fd); } catch { /* 本就不是有效 fd */ }
    try {
      const got = fs.openSync('/dev/null', flags);
      // POSIX 保证 open 返回最小可用 fd，正常情况下 got === fd。被并发打开的
      // fd 抢位时不再勉强，上面的 error 监听保证后续写入不致命。
      if (got !== fd) fs.closeSync(got);
    } catch { /* /dev/null 不可得：保留现状，error 监听兜底 */ }
  }
}

// 适用范围守卫：以下所有自动发现都读 Linux /proc；且只有 POSIX 上 SIGTERM
// 才会走到 server 的有序关闭（Windows 上 Node 的 process.kill(SIGTERM) 是
// 强制终止，server 的清理钩子不会执行）。
if (process.platform !== 'linux') {
  fail(
    `仅支持 Linux 源码部署环境（当前平台 ${process.platform}）。`
    + ' Windows 源码部署请在终端停止服务后重新 npm start；桌面安装包请通过桌面壳退出并重新打开。',
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- /proc 读取（Linux；本流程面向开发容器 / 服务器上的会话） ----

function readArgv(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch { return null; }
}

function readEnv(pid) {
  try {
    const env = {};
    for (const entry of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
      if (!entry) continue;
      const at = entry.indexOf('=');
      if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
    }
    return env;
  } catch { return null; }
}

function readStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: rest[0], ppid: Number(rest[1]) || 0 };
  } catch { return null; }
}

function isAlive(pid) {
  const stat = readStat(pid);
  return Boolean(stat && stat.state !== 'Z' && stat.state !== 'X');
}

/** 读某个进程的 stdout 指向（用于复用原 npm start 的日志文件），不可得时返回 null。 */
function readStdoutPath(pid) {
  try {
    const target = fs.readlinkSync(`/proc/${pid}/fd/1`);
    return path.isAbsolute(target) ? target : null;
  } catch { return null; }
}

// ---- 进程链自动发现 ----

function buildParentChain(startPid) {
  const chain = [];
  let cursor = startPid;
  for (let i = 0; i < 16 && cursor > 1; i += 1) {
    const argv = readArgv(cursor);
    if (!argv) break;
    chain.push({ pid: cursor, argv });
    const ppid = readStat(cursor)?.ppid || 0;
    if (!ppid || ppid === cursor) break;
    cursor = ppid;
  }
  return chain;
}

function discover(startPid) {
  const chain = buildParentChain(startPid);

  let runtime = null;
  let serverPid = 0;
  let npmStartPid = 0;

  for (const entry of chain) {
    if (!runtime) {
      const idx = entry.argv.findIndex((a) => a.endsWith('run-prebuilt-agent.js') || a.endsWith('run-studio-runtime.js'));
      if (idx >= 0) {
        runtime = {
          pid: entry.pid,
          agentDir: entry.argv[idx + 1] || '',
          agentId: entry.argv[idx + 2] || '',
          sessionId: entry.argv[idx + 4] || '',
        };
      }
    }
    if (!serverPid) {
      const cand = entry.argv.find((a) => path.basename(a) === 'server.js');
      if (cand) serverPid = entry.pid;
    }
    if (!npmStartPid) {
      // `npm start` 进程的 argv 形态不固定：可能是 ['npm', 'start']，
      // 也可能被 set process.title 成单个 'npm start'，两处都认。
      const first = entry.argv[0] || '';
      if (/^npm(\.cmd)?\b/.test(path.basename(first)) && /\bstart\b/.test(entry.argv.join(' '))) {
        npmStartPid = entry.pid;
      }
    }
  }

  return { runtime, serverPid, npmStartPid };
}

async function resolveSnapshotPath(agentId, sessionId) {
  const url = pathToFileURL(path.join(repo, 'server', 'shared', 'session-storage.js')).href;
  const storage = await import(url);
  // 与 server 启动时一致：按 metadata 的 sessionBundle 声明派生会话目录归属
  try { storage.registerSessionBundleAgentsFromScan(path.join(repo, 'prebuilt-agents')); } catch { /* 兜底集合兜底 */ }
  const dir = storage.resolveSessionStoreDir(agentId);
  return path.join(dir, `${sessionId}.json`);
}

function readSnapshot(snapshotPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    return { savedAt: parsed?.savedAt ?? 0, callState: parsed?.runtime?.callState };
  } catch { return null; }
}

// ---- 轮次状态探测（经 server HTTP；token 与 runtime 调 server 用的是同一把） ----

/**
 * server 的 internal bearer token：runtime 是 server 的子进程，env 里带着
 * PROTOCLAW_INTERNAL_TOKEN，本进程再从 bash 工具继承；拿不到时退到数据目录
 * 的 auth.json（server 无条件落盘，ADR-0037）。
 */
function readServiceToken(serverEnv) {
  const fromEnv = (process.env.PROTOCLAW_INTERNAL_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const dataDir = (serverEnv.AGENTDEV_DATA_DIR || '').trim()
      || path.join(os.homedir(), '.agentdev', 'AgentDevClaw');
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    return typeof parsed?.serviceToken === 'string' ? parsed.serviceToken.trim() : '';
  } catch { return ''; }
}

async function fetchJson(port, pathname, token) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${pathname}`);
  return response.json();
}

/**
 * 与 server/routes/ph-projects.js 的 _probeRuntimeBusy 同源：先定位本会话 runtime
 * 的 viewer agent id，再读 viewer notification 的 callActive（整轮在位，含工具
 * 执行阶段）与 queued-inputs。任何一步读不到都按 busy 处理并带出原因（fail-closed）。
 * 快照文件的 savedAt / callState 不能当这个信号：它只在 runtime 关闭等时机落盘，
 * 轮次正常结束并不刷新（实测两次自重启都等满 60 秒超时后才关机）。
 */
async function probeTurnState(port, token, agentId, sessionId) {
  const status = await fetchJson(
    port,
    `/protoclaw/runtime_status?agentId=${encodeURIComponent(agentId)}&sessionId=${encodeURIComponent(sessionId)}`,
    token,
  );
  const viewerAgentId = status?.status?.viewerAgentId || '';
  if (!viewerAgentId) return { busy: true, reason: status?.lifecycle || 'runtime_not_ready' };
  const notif = await fetchJson(port, `/api/agents/${encodeURIComponent(viewerAgentId)}/notification`, token);
  if (notif?.callActive === true) return { busy: true, reason: 'call_active' };
  const queued = await fetchJson(port, `/api/agents/${encodeURIComponent(viewerAgentId)}/queued-inputs`, token);
  if (Array.isArray(queued) && queued.length > 0) return { busy: true, reason: 'queued_inputs' };
  return { busy: false };
}

function probePort(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(200);
  }
  return !isAlive(pid);
}

// ---- 主流程 ----

try {
  const fromPid = Number.parseInt(options['from-pid'] || '', 10) || process.ppid;
  const found = discover(fromPid);
  const runtimePid = Number.parseInt(options['runtime-pid'] || '', 10) || found.runtime?.pid || 0;
  const serverPid = Number.parseInt(options['server-pid'] || '', 10) || found.serverPid;
  const npmStartPid = found.npmStartPid;
  const agentId = found.runtime?.agentId || '';
  const sessionId = options.session || found.runtime?.sessionId || '';

  if (!serverPid) {
    fail('未在父进程链中找到 server.js。setsid 启动后父链会断开：请带上 --from-pid=$PPID（setsid 前的 shell），或用 --server-pid 指定');
  }
  if (!sessionId) fail('未找到当前会话 ID（需从 run-prebuilt-agent 进程或 --session 指定）');

  const serverEnv = readEnv(serverPid) || {};
  // 必须在这里（关机之前）抄下环境：旧 npm start 会随 server 一起退出，
  // 之后 /proc/<pid>/environ 就没了，读出来是空，重启会丢 PORT/开关等配置。
  const npmStartEnv = npmStartPid ? readEnv(npmStartPid) : null;
  const port = Number.parseInt(options.port || serverEnv.PORT || '14200', 10);
  const snapshotPath = options.snapshot || await resolveSnapshotPath(agentId, sessionId);
  const appLogPath = readStdoutPath(npmStartPid) || path.join(repo, '.agentdev', 'app.log');

  const plan = {
    serverPid, runtimePid, npmStartPid, port, agentId, sessionId,
    snapshotPath, appLogPath, logPath, waitTurnMs,
    envSource: npmStartEnv ? 'npm-start' : (Object.keys(serverEnv).length ? 'server' : 'process'),
  };
  log('helper started', { ...plan, pid: process.pid });

  if (!fs.existsSync(snapshotPath)) log('snapshot file not found', snapshotPath);
  if (options.dryRun) {
    log('dry-run: discovery only, nothing was stopped or started', plan);
    process.exit(0);
  }

  log('detaching inherited stdio; progress continues in log file', { logPath });
  detachInheritedStdio();

  // 1) 等本轮结束：最终回复已落盘、没有在途调用才关机，避免丢掉本轮的保存。
  if (waitTurnMs > 0) {
    const deadline = Date.now() + waitTurnMs;
    const token = readServiceToken(serverEnv);
    const initial = readSnapshot(snapshotPath);
    let mode = 'runtime-status';
    let idleStreak = 0;
    let settled = null;
    log('waiting for current turn to settle', { mode, waitTurnMs });
    while (Date.now() < deadline) {
      if (mode === 'runtime-status') {
        try {
          const state = await probeTurnState(port, token, agentId, sessionId);
          // 连续两次 idle 才算落定：避免恰好落在两次调用的空隙里。
          idleStreak = state.busy ? 0 : idleStreak + 1;
          if (idleStreak >= 2) { settled = { mode, waitedMs: waitTurnMs - (deadline - Date.now()) }; break; }
        } catch (error) {
          mode = 'snapshot';
          log('turn probe unavailable; falling back to snapshot (it only refreshes on runtime close, expect the full wait)', String(error?.message || error));
        }
      } else if (initial) {
        const snap = readSnapshot(snapshotPath);
        if (snap && snap.savedAt > initial.savedAt && snap.callState === 'idle') { settled = { mode, ...snap }; break; }
      }
      await sleep(300);
    }
    if (settled) log('turn settle wait finished', settled);
    else log('turn settle wait timed out; shutting down anyway, the current turn may be interrupted', { mode, waitTurnMs });
  }

  // 2) 有序关闭旧服务；shutdown 会 kill 本会话 runtime，detached helper 自身存活。
  log('sending SIGTERM to server', serverPid);
  try { process.kill(serverPid, 'SIGTERM'); } catch (error) { log('SIGTERM send failed', String(error?.message || error)); }
  let gone = await waitPidGone(serverPid, 30_000);
  if (!gone) {
    log('server did not exit after graceful window; sending SIGKILL');
    try { process.kill(serverPid, 'SIGKILL'); } catch { /* 已退出 */ }
    gone = await waitPidGone(serverPid, 5_000);
  }
  log('server stopped', { gone });

  // 3) 等旧监听彻底释放。
  const portDeadline = Date.now() + 10_000;
  while (Date.now() < portDeadline) {
    if (!(await probePort(port))) break;
    await sleep(200);
  }
  await sleep(500);

  // 4) 用关机前抄下的原 npm start 环境（PORT / CLAW_HTTPS_ENABLED 等）与日志
  // 重新拉起；旧进程已退出读不到时退到 server 的环境，最后才是当前进程。
  let relaunchEnv = npmStartEnv;
  if (!relaunchEnv && Object.keys(serverEnv).length) {
    relaunchEnv = serverEnv;
    log('npm start env unavailable; using captured server env');
  }
  if (!relaunchEnv) {
    relaunchEnv = { ...process.env };
    for (const key of Object.keys(relaunchEnv)) {
      if (/^(PROTOCLAW_|AGENTDEV_|CLAW_)/.test(key) || key === 'PORT') delete relaunchEnv[key];
    }
    log('npm env not found; using sanitized fallback env');
  }
  const npmBinCandidate = path.join(path.dirname(process.execPath), 'npm');
  const npmBin = fs.existsSync(npmBinCandidate) ? npmBinCandidate : 'npm';
  try { fs.mkdirSync(path.dirname(appLogPath), { recursive: true }); } catch { /* 已存在或不可建，open 时报错 */ }
  const outFd = fs.openSync(appLogPath, 'a');
  const relaunched = spawn(npmBin, ['start'], {
    cwd: repo,
    env: relaunchEnv,
    detached: true,
    stdio: ['ignore', outFd, outFd],
  });
  relaunched.unref();
  log('relaunched npm start', { pid: relaunched.pid, npmBin, port, appLogPath });

  // 5) 等端口可连接。
  let ready = false;
  const readyDeadline = Date.now() + 60_000;
  while (Date.now() < readyDeadline) {
    if (await probePort(port)) { ready = true; break; }
    await sleep(300);
  }
  log('restart finished', { ready, port });
} catch (error) {
  log('helper failed', String(error?.stack || error));
  process.exit(1);
}
