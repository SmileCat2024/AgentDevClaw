#!/usr/bin/env node
// scripts/isolated-claw.mjs
//
// 启动 / 预演 / 停止一个隔离的 Claw 服务实例，供测试与诊断使用，不占用正式服务的
// 数据目录、HTTP 端口和 Viewer 管道 / socket。
//
//   node scripts/isolated-claw.mjs plan   [--seed models ...]   只看配置，不落盘
//   node scripts/isolated-claw.mjs start  [--seed models ...]   启动并等到就绪，随实例退出
//   node scripts/isolated-claw.mjs stop   --data-dir <目录>     停止并复核
//
// 输出约定：stdout 上每行一个 JSON 且带 event 字段的是本启动器的结构化输出；实例自身的
// 日志原样透传到同一个流，行首没有 {"event"。任何环境变量的值都不会进入输出。
// 参数与退出码见 --help；适用场景、边界与验证路线见项目技能 claw-test-isolation。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  CliError,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  ISOLATED_ENV_KEYS,
  LAUNCHER_ID,
  NAMED_SEEDS,
  OWNERSHIP_FILE_NAME,
  STRIP_ENV_KEYS,
  STRIP_ENV_PREFIXES,
  defaultRepoPath,
  defaultSeedFrom,
  isInstanceRunning,
  isProcessAlive,
  loadOwnershipRecord,
  parseCli,
  resolvePlan,
  stopOwnedInstance,
  stopUnreadyInstance,
  waitUntilReady,
} from './isolated-claw-core.mjs';

const EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, stopRefused: 3, stopUnverified: 4 });
const HTTP_TIMEOUT_MS = 1_500;
const CHILD_EXIT_WAIT_MS = 5_000;

function usage() {
  return [
    '隔离 Claw 实例启动器：以独立的数据目录、HTTP 端口和 Viewer 管道 / socket 启动一份 Claw 服务，',
    '不占用正式服务的资源。适用于测试与诊断。',
    '',
    '用法',
    '  node scripts/isolated-claw.mjs plan  [选项]               预演：输出将要使用的配置，不创建任何文件',
    '  node scripts/isolated-claw.mjs start [选项]               启动，等到就绪后输出 ready，随实例一起退出',
    '  node scripts/isolated-claw.mjs stop  --data-dir <目录>    停止该目录对应的实例并复核',
    '',
    'start / plan 选项（都有缺省值）',
    '  --data-dir <目录>        数据目录。缺省：系统临时目录下新建 claw-iso-<随机>；不能是正式数据根',
    '  --port <端口>            Claw HTTP 端口。缺省：系统动态分配',
    '  --viewer-port <端口>     Viewer HTTP 端口。缺省：系统动态分配；不能与 --port 相同',
    '  --uds <地址>             Viewer IPC 地址。缺省：自动生成唯一地址',
    '                           Windows 写成 \\\\.\\pipe\\<名称>（经 Git Bash 传参会被改写，此时改用下一项）；',
    '                           Linux / macOS 是 socket 文件路径',
    '  --pipe-name <名称>       仅 Windows：只给管道名，前缀由本脚本补',
    `  --repo <目录>            被启动的 Claw 仓库。缺省：本脚本所在的仓库 ${defaultRepoPath()}`,
    `  --seed <名称>[,<名称>]   带入数据，可选：${[...Object.keys(NAMED_SEEDS), 'agent-config:<agentId>'].join(' | ')}`,
    '                           文件存在才拷；隔离目录里已有同名文件时跳过',
    '  --seed-file <源>=<目标>  带入任意文件或目录。源相对种子源目录，目标是数据目录内的相对路径。可重复',
    `  --seed-from <目录>       种子源。缺省：正式数据根 ${defaultSeedFrom()}`,
    '  --keep-env <名称>[,...]  从被剥离的环境变量里按键放回原值。可重复',
    '  --env KEY=VALUE          追加或覆盖环境变量（不能用于隔离四要素）。可重复',
    `  --ready-timeout <毫秒>   等待就绪的上限。缺省：${DEFAULT_READY_TIMEOUT_MS}`,
    '  --allow-legacy-config    仓库根下有旧位置的配置时仍启动。服务启动时会把它们自动拷进数据目录，',
    '                           其中渠道配置会让隔离实例用正式服务的账号登录，所以默认拒绝并列出',
    '',
    'stop 选项',
    `  --timeout <毫秒>         等待进程退出的上限，超时后强制结束。缺省：${DEFAULT_STOP_TIMEOUT_MS}`,
    '',
    `继承环境的处理：启动前剥离所有以 ${STRIP_ENV_PREFIXES.join(' / ')} 开头的键，以及 ${STRIP_ENV_KEYS.join(', ')}；`,
    `然后只写入隔离四要素 ${ISOLATED_ENV_KEYS.join(' / ')}。其余环境变量（PATH、代理设置等）原样继承。`,
    '被剥离与被放回的键名列在 plan 输出里；任何环境变量的值都不输出。',
    '',
    '网络暴露（如实告知）：隔离实例的网页端口绑定所有网络地址，这是服务端的固有行为，没有对应的',
    '环境变量可以改成只绑本机；实例默认没有密码，防火墙放行时同一局域网内的其他机器可以访问它。',
    '查看器端口默认只绑定本机。带入了真实凭证的实例尤其不要长时间运行，用完即停。',
    '',
    '输出（stdout，每行一个 JSON；实例日志原样透传，行首没有 {"event"）',
    '  plan            将要使用的目录、端口、地址、净化结果、种子、会被自动拷入的旧位置配置',
    '  ready           实例已就绪：pid、url、viewerUrl、uds、dataDir、webPortBind、secretsSeeded、',
    '                  elapsedMs、stopCommand（停止命令，原样执行）',
    '  ready-timeout   超时未就绪，随后输出收掉实例的结果',
    '  exit            实例进程已退出',
    '  interrupted     启动器收到结束信号，已走停止流程：带 stopped / refused / timeout 的结果',
    '  stopped | already-stopped | refused | timeout    stop 的结果；verified 表示已复核进程消失且端口释放',
    '  not-found       --data-dir 里没有可用的启动记录',
    '',
    'secretsSeeded：本启动器把密钥类文件（模型配置、登录令牌）拷入过该数据目录。标记随目录保留，',
    '之后在同一目录上启动、停止时一直为真，直到删除该目录；为真时事件里附一句 hint。',
    '',
    '退出码',
    '  0  成功：实例正常退出、已停止，或本来就没在运行',
    '  1  启动失败、实例异常退出、就绪超时',
    '  2  参数错误，或找不到启动记录',
    '  3  停止被拒绝：端口上的服务身份与启动记录不符，或无法核实',
    '  4  停止后未能确认进程消失或端口释放',
  ].join('\n');
}

// ── 输出 ───────────────────────────────────────────────────────────────────

/** 写一行 JSON，返回的 Promise 在数据交给流之后兑现——之后的 process.exit 不会截断它。 */
const emit = (payload) => new Promise((resolve) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`, resolve);
});

/** ready / stop 都带 secretsSeeded；为真时附一句说明，免得调用方去猜这个字段的含义。 */
const SECRETS_HINT = '数据目录里留有来自种子源的密钥类文件（模型配置、登录令牌），用完请删除该目录';
const secretsHint = (secretsSeeded) => (secretsSeeded ? { hint: SECRETS_HINT } : {});

/**
 * 给人直接粘贴执行的参数：Windows 路径用正斜杠，Git Bash 才不会把反斜杠当转义符吃掉；
 * 含空白或引号时加双引号。
 */
function shellArg(value) {
  const normalized = process.platform === 'win32' ? value.split(path.sep).join('/') : value;
  return /[\s"]/.test(normalized) ? JSON.stringify(normalized) : normalized;
}

// ── 进程与网络（按平台分支的实际操作） ─────────────────────────────────────

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * 读实例的 /protoclaw/health。返回 status：
 *   ready          服务自报就绪，health 为它自报的身份
 *   not-ready      服务在应答但尚未就绪（或正在关闭），health 尽力带出
 *   auth-required  实例开启了密码登录，匿名读不到
 *   unreachable    端口上没有应答
 */
async function fetchHealth(appPort, token) {
  try {
    const response = await fetch(`http://127.0.0.1:${appPort}/protoclaw/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) return { status: 'auth-required', httpStatus: response.status };
    const health = await response.json().catch(() => null);
    if (!health || typeof health !== 'object') return { status: 'not-ready', httpStatus: response.status, health: null };
    return { status: response.ok && health.state === 'ready' ? 'ready' : 'not-ready', httpStatus: response.status, health };
  } catch {
    return { status: 'unreachable' };
  }
}

/** 实例开启密码登录时，用隔离目录自己的内部令牌读 health（仅用于核对身份，不输出）。 */
function readServiceToken(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    return typeof parsed.serviceToken === 'string' ? parsed.serviceToken : null;
  } catch {
    return null;
  }
}

function createProber(appPort, serviceToken) {
  return async () => {
    const anonymous = await fetchHealth(appPort);
    if (anonymous.status !== 'auth-required') return anonymous;
    const token = serviceToken();
    return token ? fetchHealth(appPort, token) : anonymous;
  };
}

/** 与 npm start 的宿主（scripts/run-supervised.js）同一种关闭请求：本机、同源、不带内部令牌。 */
async function requestShutdown(appPort) {
  try {
    const response = await fetch(`http://127.0.0.1:${appPort}/protoclaw/shutdown`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${appPort}` },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    return { ok: response.ok, httpStatus: response.status };
  } catch {
    return { ok: false, httpStatus: null };
  }
}

/** 结束整棵进程树。Windows 没有进程组信号，用 taskkill /T。 */
function killProcessTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* 组已不存在 */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* 进程已退出 */ }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stopDeps(probe) {
  return {
    probe,
    alive: isProcessAlive,
    requestShutdown,
    sendSignal: (pid, signal) => process.kill(pid, signal),
    sendGroupSignal: (pgid, signal) => process.kill(-pgid, signal),
    killTree: killProcessTree,
    sleep,
    now: Date.now,
  };
}

// 停止结果一律带事件名（即 outcome），与 plan / ready / exit 同一约定：调用方按「带 event 的行」
// 筛选启动器输出时，不会漏掉最需要看的那一行。
const stopResultEvent = (result, extra) => ({ event: result.outcome, ...result, ...extra });

const stopExitCode = (result) => {
  if (result.outcome === 'refused') return EXIT.stopRefused;
  if (result.outcome === 'timeout' || result.verified !== true) return EXIT.stopUnverified;
  return EXIT.ok;
};

// ── start / plan ───────────────────────────────────────────────────────────

/** 同一数据目录上已有一个在运行的实例时拒绝再次启动：覆盖启动记录会让旧实例无人认领。 */
async function refuseIfAlreadyRunning(dataDir) {
  let previous;
  try {
    previous = loadOwnershipRecord(dataDir);
  } catch {
    return; // 没有记录或记录已损坏：照常启动并覆盖。
  }
  if (isInstanceRunning(previous, await createProber(previous.appPort, () => readServiceToken(dataDir))())) {
    throw new CliError(`数据目录已有一个在运行的实例（pid ${previous.serverPid}，端口 ${previous.appPort}）；先停止它，或换一个 --data-dir`);
  }
}

function writeRecord(record) {
  fs.writeFileSync(path.join(record.dataDir, OWNERSHIP_FILE_NAME), `${JSON.stringify(record, null, 2)}\n`);
}

async function runStart(options) {
  const { plan, env } = await resolvePlan(options, {
    allocatePort,
    suffix: randomBytes(6).toString('hex'),
    defaultDataRoot: defaultSeedFrom(),
    dryRun: options.command === 'plan',
  });
  if (options.command === 'plan') {
    await emit(plan);
    return EXIT.ok;
  }

  const probe = createProber(plan.appPort, () => readServiceToken(plan.dataDir));
  await refuseIfAlreadyRunning(plan.dataDir);
  await emit(plan);

  // 先落启动记录再启动：没有记录的实例在 stop 时无人认领。写不进来就不启动。
  const record = {
    launcher: LAUNCHER_ID,
    version: 1,
    launcherPid: process.pid,
    serverPid: null,
    repo: plan.repo,
    dataDir: plan.dataDir,
    appPort: plan.appPort,
    viewerPort: plan.viewerPort,
    uds: plan.uds,
    startedAt: new Date().toISOString(),
    secretsSeeded: plan.secretsSeeded,
  };
  writeRecord(record);

  // POSIX 下让实例自成进程组：启动器被结束时实例不陪葬，stop 也能按组收掉它的子进程。
  const child = spawn(process.execPath, [plan.serverEntry], {
    cwd: plan.repo,
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: process.platform !== 'win32',
  });
  let spawnError = null;
  child.on('error', (error) => { spawnError = error; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const hasExited = () => spawnError !== null || child.exitCode !== null || child.signalCode !== null;
  const terminateChild = async () => {
    if (!hasExited()) killProcessTree(child.pid);
    await Promise.race([exited, sleep(CHILD_EXIT_WAIT_MS)]);
    return spawnError !== null || hasExited();
  };

  record.serverPid = child.pid ?? null;
  writeRecord(record);

  // 启动器收到结束信号时，让实例走同样的停止流程（温和、强制、复核），而不是留下孤儿。
  // 停止结果始终输出：调用方（通常是终止了本任务的工具）要靠它知道实例是否确实被收掉。
  // 返回退出码；实例在信号到达前已自行退出时返回 null（无需停止）。
  let signalStop = null;
  const stopAfterSignal = async (signal) => {
    if (hasExited()) return null;
    const result = await stopOwnedInstance({ record, platform: process.platform, stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps: stopDeps(probe) });
    await emit({ event: 'interrupted', signal, ...result, pid: record.serverPid, appPort: record.appPort });
    return stopExitCode(result);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { if (!signalStop) signalStop = stopAfterSignal(signal); });
  }

  const outcome = await waitUntilReady({ probe, record, hasExited, timeoutMs: options.readyTimeoutMs, sleep });
  if (outcome.kind === 'exited') {
    const result = spawnError ? { code: null, signal: null } : await exited;
    await emit({ event: 'exit', ready: false, pid: record.serverPid, code: result.code, signal: result.signal, error: spawnError?.message ?? null });
    return EXIT.failed;
  }
  if (outcome.kind === 'timeout') {
    await emit({ event: 'ready-timeout', pid: record.serverPid, elapsedMs: outcome.elapsedMs, hint: '实例在上限内未就绪，正在收掉；上方透传的实例日志是原因所在' });
    const result = await stopUnreadyInstance({
      record,
      platform: process.platform,
      stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS,
      deps: stopDeps(probe),
      probe,
      terminateChild,
    });
    await emit(stopResultEvent(result, { pid: record.serverPid, appPort: record.appPort }));
    return EXIT.failed;
  }

  await emit({
    event: 'ready',
    pid: record.serverPid,
    url: `http://127.0.0.1:${plan.appPort}`,
    viewerUrl: `http://127.0.0.1:${plan.viewerPort}`,
    uds: plan.uds,
    dataDir: plan.dataDir,
    elapsedMs: outcome.elapsedMs,
    webPortBind: plan.webPortBind,
    secretsSeeded: plan.secretsSeeded,
    ...secretsHint(plan.secretsSeeded),
    stopCommand: `node scripts/isolated-claw.mjs stop --data-dir ${shellArg(plan.dataDir)}`,
  });

  // 信号停止流程已复核失败时不在这里干等实例退出：如实返回非零退出码并把结果留在输出里，
  // 实例仍可经 `stop --data-dir` 处理（启动记录在数据目录里）。
  if (signalStop) {
    const signalExit = await signalStop;
    if (signalExit !== null && signalExit !== EXIT.ok) return signalExit;
  }
  const result = await exited;
  await emit({ event: 'exit', pid: record.serverPid, code: result.code, signal: result.signal });
  if (signalStop) return (await signalStop) ?? EXIT.ok;
  return result.code ?? EXIT.failed;
}

// ── stop ───────────────────────────────────────────────────────────────────

async function runStop(options) {
  let record;
  try {
    record = loadOwnershipRecord(options.dataDir);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    await emit({ event: 'not-found', dataDir: options.dataDir, reason: error.message });
    return EXIT.usage;
  }
  const probe = createProber(record.appPort, () => readServiceToken(options.dataDir));
  const result = await stopOwnedInstance({
    record,
    platform: process.platform,
    stopTimeoutMs: options.stopTimeoutMs,
    deps: stopDeps(probe),
  });
  await emit(stopResultEvent(result, {
    pid: record.serverPid,
    appPort: record.appPort,
    viewerPort: record.viewerPort,
    dataDir: options.dataDir,
    dataDirKept: true,
    secretsSeeded: record.secretsSeeded === true,
    ...secretsHint(record.secretsSeeded === true),
  }));
  return stopExitCode(result);
}

// ── 入口 ───────────────────────────────────────────────────────────────────

async function main(argv) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${usage()}\n`);
    return EXIT.usage;
  }
  if (options.command === 'help') {
    process.stdout.write(`${usage()}\n`);
    return EXIT.ok;
  }
  if (options.command === 'stop') return runStop(options);
  return runStart(options);
}

main(process.argv.slice(2)).then(
  // 只设置退出码，让进程自然退出：Windows 上在输出句柄尚未关闭完时调用 process.exit()
  // 会触发 libuv 断言崩溃（实测退出码变成 127）。
  (code) => { process.exitCode = code; },
  async (error) => {
    const message = error instanceof CliError ? `${error.message}\n` : `${error?.stack ?? String(error)}\n`;
    await new Promise((resolve) => process.stderr.write(message, resolve));
    process.exitCode = error instanceof CliError ? EXIT.usage : EXIT.failed;
  },
);
