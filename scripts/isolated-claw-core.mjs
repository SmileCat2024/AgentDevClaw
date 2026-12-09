// scripts/isolated-claw-core.mjs
//
// 隔离 Claw 实例启动器的纯逻辑：参数解析、继承环境净化、资源地址派生、种子规划、
// 身份校验、停止编排。进程与网络操作一律经参数注入，供 scripts/isolated-claw.mjs
// 与 test/isolated-claw.test.js 共用。完整流程与输出见 scripts/isolated-claw.mjs。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LEGACY_CONFIG_FILES } from '../server/app-config-migration.js';

export const LAUNCHER_ID = 'isolated-claw';
export const OWNERSHIP_FILE_NAME = '.claw-isolated-instance.json';
export const DEFAULT_READY_TIMEOUT_MS = 90_000;
export const DEFAULT_STOP_TIMEOUT_MS = 20_000;
/** 强制结束后再至少等这么久确认进程消失：进程退出本身是异步的。 */
const FORCED_EXIT_GRACE_MS = 5_000;
/** Linux/macOS 的 unix domain socket 路径上限是 108 字节（含结尾空字符），留出余量。 */
const MAX_UNIX_SOCKET_PATH = 100;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 隔离四要素。最后写入，优先级高于一切继承值与 --env。 */
export const ISOLATED_ENV_KEYS = Object.freeze(['AGENTDEV_DATA_DIR', 'PORT', 'AGENTDEV_VIEWER_PORT', 'AGENTDEV_UDS_PATH']);

/**
 * 默认从继承环境剥离的键。前缀就是平台的命名空间：宿主 runtime 与正式服务用这些前缀
 * 承载自己的寻址（UDS 地址、Viewer 端口）、会话身份和运行配置，隔离实例一律不继承。
 * REMOTE_CLAW_* 是手机扫码中继（embedded connector）的地址与令牌——该中继虽已从
 * 产品宿主停用，剥离仍保留：它记录的是「本机作为被访问方」的外部端点，与远程连接
 * （本机访问另一台 Claw）不是同一个面，将来复用连接器时也不该被隔离实例继承。
 * 需要其中某一项时用 --keep-env 按键放回（不必知道值），或用 --env 显式给值。
 */
export const STRIP_ENV_PREFIXES = Object.freeze(['AGENTDEV_', 'PROTOCLAW_', 'CLAW_', 'REMOTE_CLAW_']);
export const STRIP_ENV_KEYS = Object.freeze(['PORT']);

/**
 * 命名种子：从种子源目录带进隔离目录的文件，存在才拷。
 * models 让隔离实例里的真实 runtime 有模型可用——其中的模型调用是真实调用，消耗配额。
 * oauth-tokens 单列：令牌被两个实例共用，隔离实例若触发刷新可能影响正式服务
 * （取决于提供商是否轮换刷新令牌，未验证）。
 */
export const NAMED_SEEDS = Object.freeze({
  models: [
    { relative: 'presets.json', secret: true },
    { relative: 'default.json', secret: true },
    { relative: 'model-connections.json', secret: true },
  ],
  'oauth-tokens': [{ relative: 'oauth-tokens', directory: true, secret: true }],
});
const SECRET_PATH_HINT = /token|secret|credential|key/i;

export class CliError extends Error {}

const samePath = (a, b) => (process.platform === 'win32'
  ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  : path.resolve(a) === path.resolve(b));

// ── 参数解析 ───────────────────────────────────────────────────────────────

const OPTION_SPEC = {
  'data-dir': { type: 'string' },
  port: { type: 'string' },
  'viewer-port': { type: 'string' },
  uds: { type: 'string' },
  'pipe-name': { type: 'string' },
  repo: { type: 'string' },
  seed: { type: 'string', multiple: true },
  'seed-from': { type: 'string' },
  'seed-file': { type: 'string', multiple: true },
  'keep-env': { type: 'string', multiple: true },
  env: { type: 'string', multiple: true },
  'ready-timeout': { type: 'string' },
  'allow-legacy-config': { type: 'boolean' },
  timeout: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};
const START_OPTIONS = ['data-dir', 'port', 'viewer-port', 'uds', 'pipe-name', 'repo', 'seed', 'seed-from', 'seed-file', 'keep-env', 'env', 'ready-timeout', 'allow-legacy-config'];
const COMMAND_OPTIONS = { start: START_OPTIONS, plan: START_OPTIONS, stop: ['data-dir', 'timeout'] };
/** 列表型选项同时接受重复给出与逗号分隔两种写法。 */
const splitList = (values = []) => values.flatMap((value) => value.split(',').map((item) => item.trim()).filter(Boolean));

function normalizePort(raw, flag) {
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliError(`--${flag} 需要 1~65535 的整数端口，收到 "${raw}"`);
  }
  return port;
}

function normalizeTimeout(raw, flag) {
  if (raw === undefined) return undefined;
  const ms = Number.parseInt(raw, 10);
  if (!Number.isInteger(ms) || ms < 1) throw new CliError(`--${flag} 需要正整数毫秒，收到 "${raw}"`);
  return ms;
}

function isIsolatedEnvKey(key) {
  return ISOLATED_ENV_KEYS.some((name) => name.toUpperCase() === key.toUpperCase());
}

/** 本脚本所在的仓库根，即缺省的被启动仓库。 */
export function defaultRepoPath(metaUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(metaUrl)), '..');
}

/**
 * 服务每次启动都会把仓库根下旧位置的配置拷进数据目录（目标不存在时才拷，源文件保留），
 * 清单以 server/app-config-migration.js 为准。对隔离实例，这等于一条不经过 --seed 的隐性带入：
 * 渠道配置会让它用正式服务的账号登录，模型配置会带入真实凭证。返回将会被拷入的配置名。
 */
export function findLegacyConfig({ repo, dataDir = null }) {
  const wouldCopy = (name) => !dataDir || !fs.existsSync(path.join(dataDir, name));
  const found = LEGACY_CONFIG_FILES
    .filter(([relative, name]) => wouldCopy(name) && fs.existsSync(path.join(repo, relative)))
    .map(([, name]) => name);
  const agentConfigDir = path.join(repo, '.agentdev', 'agent-configs');
  if (fs.existsSync(agentConfigDir) && fs.statSync(agentConfigDir).isDirectory()) {
    for (const entry of fs.readdirSync(agentConfigDir).sort()) {
      const source = path.join(agentConfigDir, entry);
      const name = path.posix.join('agent-configs', entry);
      if (fs.statSync(source).isFile() && path.extname(entry).toLowerCase() === '.json' && wouldCopy(name)) found.push(name);
    }
  }
  return found;
}

/** 种子源缺省是正式数据根（当前进程设了 AGENTDEV_DATA_DIR 时以它为准）。 */
export function defaultSeedFrom(env = process.env) {
  const override = typeof env.AGENTDEV_DATA_DIR === 'string' ? env.AGENTDEV_DATA_DIR.trim() : '';
  return override ? path.resolve(override) : path.join(os.homedir(), '.agentdev', 'AgentDevClaw');
}

/** 解析命令行。任何输入问题都抛 CliError（消息可直接给用户看）。 */
export function parseCli(argv, { repoDefault = defaultRepoPath() } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTION_SPEC, allowPositionals: true, tokens: true });
  } catch (error) {
    throw new CliError(error.message);
  }
  const { values, positionals, tokens } = parsed;
  if (values.help) return { command: 'help' };

  const command = positionals[0];
  const allowed = COMMAND_OPTIONS[command];
  if (!allowed) throw new CliError(`未知命令 "${command ?? ''}"；可用：start | plan | stop（--help 查看全部选项）`);
  if (positionals.length > 1) throw new CliError(`"${command}" 不接受多余的位置参数：${positionals.slice(1).join(' ')}`);
  for (const token of tokens) {
    if (token.kind === 'option' && !allowed.includes(token.name)) throw new CliError(`"${command}" 不接受 --${token.name}`);
  }

  if (command === 'stop') {
    if (!values['data-dir']) throw new CliError('stop 需要 --data-dir 指向实例的数据目录（启动记录写在里面）');
    return {
      command,
      dataDir: path.resolve(values['data-dir']),
      stopTimeoutMs: normalizeTimeout(values.timeout, 'timeout') ?? DEFAULT_STOP_TIMEOUT_MS,
    };
  }

  const options = {
    command,
    repo: path.resolve(values.repo ?? repoDefault),
    dataDir: values['data-dir'] ? path.resolve(values['data-dir']) : undefined,
    port: values.port === undefined ? undefined : normalizePort(values.port, 'port'),
    viewerPort: values['viewer-port'] === undefined ? undefined : normalizePort(values['viewer-port'], 'viewer-port'),
    uds: values.uds || undefined,
    pipeName: values['pipe-name'] || undefined,
    readyTimeoutMs: normalizeTimeout(values['ready-timeout'], 'ready-timeout') ?? DEFAULT_READY_TIMEOUT_MS,
    allowLegacyConfig: values['allow-legacy-config'] === true,
    keepEnv: splitList(values['keep-env']),
    env: {},
    seeds: splitList(values.seed),
    seedFiles: [],
    seedFrom: values['seed-from'] ? path.resolve(values['seed-from']) : undefined,
  };
  if (options.port !== undefined && options.port === options.viewerPort) {
    throw new CliError(`--port 与 --viewer-port 不能是同一个端口（${options.port}）`);
  }
  if (options.uds && options.pipeName) throw new CliError('--uds 与 --pipe-name 只能指定其中一个');

  for (const raw of values.env ?? []) {
    const separator = raw.indexOf('=');
    const key = separator > 0 ? raw.slice(0, separator) : '';
    if (!ENV_NAME_PATTERN.test(key)) throw new CliError(`--env 需要 KEY=VALUE 形式，收到 "${raw}"`);
    if (isIsolatedEnvKey(key)) {
      throw new CliError(`--env 不能设置隔离四要素之一 ${key}；端口用 --port / --viewer-port，地址用 --uds / --pipe-name，目录用 --data-dir`);
    }
    options.env[key] = raw.slice(separator + 1);
  }
  for (const key of options.keepEnv) {
    if (!ENV_NAME_PATTERN.test(key)) throw new CliError(`--keep-env 需要环境变量名，收到 "${key}"`);
    if (isIsolatedEnvKey(key)) throw new CliError(`--keep-env 不能用于隔离四要素之一 ${key}：它总会被本次启动的值覆盖`);
  }
  for (const raw of values['seed-file'] ?? []) {
    const separator = raw.indexOf('=');
    const srcRaw = separator > 0 ? raw.slice(0, separator) : '';
    const rawRelative = separator > 0 ? raw.slice(separator + 1) : '';
    if (!srcRaw || !rawRelative) throw new CliError(`--seed-file 需要 <源文件或目录>=<数据目录内的相对路径>，收到 "${raw}"`);
    const segments = rawRelative.split(/[\\/]+/).filter(Boolean);
    if (path.isAbsolute(rawRelative) || segments.includes('..') || segments.includes('.')) {
      throw new CliError(`--seed-file 的目标必须是数据目录内的相对路径，不能是绝对路径或上跳，收到 "${rawRelative}"`);
    }
    options.seedFiles.push({ srcRaw, relative: segments.join('/') });
  }
  for (const seed of options.seeds) {
    if (Object.hasOwn(NAMED_SEEDS, seed) || /^agent-config:[A-Za-z0-9_-]+$/.test(seed)) continue;
    throw new CliError(`未知种子 "${seed}"；可用：${[...Object.keys(NAMED_SEEDS), 'agent-config:<工作空间 agentId>'].join(' | ')}`);
  }
  // 用了种子却没指定来源时才取缺省来源，plan 输出里会原样写出这个路径。
  if ((options.seeds.length || options.seedFiles.length) && !options.seedFrom) options.seedFrom = defaultSeedFrom();
  return options;
}

// ── 继承环境净化 ───────────────────────────────────────────────────────────

export function shouldStripEnvKey(key) {
  const upper = key.toUpperCase();
  return STRIP_ENV_KEYS.some((name) => name === upper) || STRIP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * 从继承环境构造隔离实例的环境：先剥离平台命名空间的键，再叠加 --env，最后写入四要素。
 * 返回的键名清单只有名字——任何环境变量的值都不进入输出（宿主环境里有内部令牌）。
 */
export function buildIsolatedEnv(sourceEnv, resources, { keepEnv = [], extraEnv = {} } = {}) {
  const keep = new Set(keepEnv.map((key) => key.toUpperCase()));
  const env = {};
  const strippedEnvKeys = [];
  const keptEnvKeys = [];
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (!shouldStripEnvKey(key)) {
      env[key] = value;
    } else if (keep.has(key.toUpperCase())) {
      env[key] = value;
      keptEnvKeys.push(key);
    } else {
      strippedEnvKeys.push(key);
    }
  }
  Object.assign(env, extraEnv);
  Object.assign(env, resources);
  return {
    env,
    strippedEnvKeys: strippedEnvKeys.sort(),
    keptEnvKeys: keptEnvKeys.sort(),
    extraEnvKeys: Object.keys(extraEnv).sort(),
  };
}

// ── 启动计划 ───────────────────────────────────────────────────────────────

/** 取互不相同的空闲端口时的最大尝试次数。 */
const MAX_PORT_ATTEMPTS = 40;

/**
 * 动态取指定数量的空闲端口。两次 listen(0) 可能拿到同一个刚释放的端口，所以去重。
 * 分配器可能反复给出重复值（端口范围受限的环境），尝试有上限：超过即报错并建议显式
 * 指定端口，而不是无限等待。
 */
export async function allocateDistinctPorts(allocate, count = 2) {
  const ports = [];
  let attempts = 0;
  while (ports.length < count) {
    if (attempts >= MAX_PORT_ATTEMPTS) {
      throw new CliError(`尝试 ${attempts} 次仍凑不齐 ${count} 个互不相同的空闲端口；请用 --port 与 --viewer-port 显式指定`);
    }
    attempts += 1;
    const port = await allocate();
    if (!ports.includes(port)) ports.push(port);
  }
  return ports;
}

/**
 * Viewer IPC 地址：Windows 是命名管道，POSIX 是 socket 文件。
 *
 * 总是显式给出一个唯一地址，而不是 unset 后交给服务按数据目录派生：那样一旦数据目录
 * 没设成功，服务会落回正式服务的全局管道名。Windows 的管道名经 Git Bash 命令行传参
 * 会被改写，所以另提供只给名称的 --pipe-name。
 */
export function deriveUdsAddress({ platform = process.platform, explicit, pipeName, suffix, tmpdir = os.tmpdir() }) {
  if (explicit) {
    if (platform === 'win32') {
      const name = explicit.startsWith(WINDOWS_PIPE_PREFIX) ? explicit.slice(WINDOWS_PIPE_PREFIX.length) : '';
      if (!name) {
        throw new CliError(`Windows 下 --uds 必须是 \\\\.\\pipe\\<名称> 形式，收到 "${explicit}"；命令行可能改写了反斜杠，建议改用 --pipe-name 只给名称`);
      }
      return { value: WINDOWS_PIPE_PREFIX + name, source: 'explicit' };
    }
    const resolved = path.resolve(explicit);
    if (Buffer.byteLength(resolved) > MAX_UNIX_SOCKET_PATH) {
      throw new CliError(`--uds 路径过长（${Buffer.byteLength(resolved)} 字节，上限 ${MAX_UNIX_SOCKET_PATH}）：${resolved}`);
    }
    return { value: resolved, source: 'explicit' };
  }
  if (pipeName) {
    if (platform !== 'win32') throw new CliError('--pipe-name 只用于 Windows 命名管道；此平台用 --uds 指定 socket 文件路径');
    if (!/^[A-Za-z0-9._-]+$/.test(pipeName)) throw new CliError(`--pipe-name 只能包含字母、数字、点、下划线、连字符，收到 "${pipeName}"`);
    return { value: WINDOWS_PIPE_PREFIX + pipeName, source: 'pipe-name' };
  }
  if (platform === 'win32') return { value: `${WINDOWS_PIPE_PREFIX}claw-iso-${suffix}`, source: 'auto' };
  return { value: path.join(tmpdir(), `claw-iso-${suffix}.sock`), source: 'auto' };
}

/** 把 --seed 与 --seed-file 归一成拷贝清单；相对路径的源按种子源目录解析。 */
export function resolveSeedEntries({ seeds = [], seedFiles = [], seedFrom }) {
  const entries = [];
  for (const seed of seeds) {
    if (Object.hasOwn(NAMED_SEEDS, seed)) {
      for (const item of NAMED_SEEDS[seed]) {
        entries.push({ name: seed, src: path.join(seedFrom, item.relative), relative: item.relative, directory: Boolean(item.directory), secret: item.secret });
      }
      continue;
    }
    const relative = path.join('agent-configs', `${seed.slice('agent-config:'.length)}.json`);
    entries.push({ name: seed, src: path.join(seedFrom, relative), relative, directory: false, secret: false });
  }
  for (const file of seedFiles) {
    const src = path.isAbsolute(file.srcRaw) ? file.srcRaw : path.resolve(seedFrom, file.srcRaw);
    entries.push({ name: `seed-file:${file.srcRaw}`, src, relative: file.relative, directory: fs.existsSync(src) && fs.statSync(src).isDirectory(), secret: SECRET_PATH_HINT.test(file.relative) });
  }
  return entries.map((entry) => ({ ...entry, relative: entry.relative.split(path.sep).join('/') }));
}

/**
 * 执行或预演种子拷贝。目标已存在时跳过，不覆盖实例自己的状态。
 * dryRun 只做存在性判断，不创建任何文件。
 */
export function applySeeds({ dataDir, entries, dryRun = false }) {
  return entries.map((entry) => {
    const destination = path.join(dataDir, ...entry.relative.split('/'));
    const status = !fs.existsSync(entry.src) ? 'missing'
      : fs.existsSync(destination) ? (dryRun ? 'would-skip-exists' : 'skipped-exists')
        : (dryRun ? 'would-copy' : 'copied');
    if (status === 'copied') {
      if (entry.directory) {
        fs.cpSync(entry.src, destination, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(entry.src, destination);
      }
    }
    return { name: entry.name, relative: entry.relative, secret: entry.secret, status };
  });
}

/**
 * 组装一次启动的全部决定：数据目录、两个端口、IPC 地址、净化后的环境、种子。
 *
 * dryRun（plan 子命令）不落盘：不创建数据目录，端口照常探测后释放。动态端口每次调用
 * 都会重新分配，所以 plan 显示的端口不等于之后 start 拿到的端口；要端口确定就用 --port。
 */
export async function resolvePlan(options, {
  platform = process.platform,
  sourceEnv = process.env,
  tmpdir = os.tmpdir,
  defaultDataRoot = defaultSeedFrom(),
  allocatePort,
  suffix,
  dryRun = false,
}) {
  if (options.dataDir && samePath(options.dataDir, defaultDataRoot)) {
    throw new CliError(`--data-dir 不能是正式数据根 ${defaultDataRoot}：那等于没有隔离`);
  }
  const serverEntry = path.join(options.repo, 'server.js');
  if (!fs.existsSync(serverEntry)) throw new CliError(`--repo 下没有 server.js，不是 Claw 仓库：${options.repo}`);
  // 旧位置配置的带入必须由调用方知情放行：预览只列出，启动默认拒绝。
  const legacyConfig = findLegacyConfig({ repo: options.repo, dataDir: options.dataDir ?? null });
  if (legacyConfig.length && !dryRun && !options.allowLegacyConfig) {
    throw new CliError(`仓库根目录下有旧位置的配置，服务启动时会自动把它们拷进隔离数据目录：${legacyConfig.join(', ')}。渠道配置会让隔离实例用正式服务的账号登录，模型配置会带入真实凭证。确认需要时加 --allow-legacy-config`);
  }
  const ports = { app: options.port, viewer: options.viewerPort };
  const openSlots = ['app', 'viewer'].filter((slot) => ports[slot] === undefined);
  // 按分配顺序填入：先分配到的端口给 Claw 端口，与 plan 输出的顺序一致。
  const allocated = await allocateDistinctPorts(allocatePort, openSlots.length);
  openSlots.forEach((slot, index) => { ports[slot] = allocated[index]; });
  const uds = deriveUdsAddress({ platform, explicit: options.uds, pipeName: options.pipeName, suffix, tmpdir });
  // 会失败的校验全部放在创建目录之前：参数写错不该留下一个空的隔离目录。
  const seedEntries = resolveSeedEntries({ seeds: options.seeds, seedFiles: options.seedFiles, seedFrom: options.seedFrom });
  if (seedEntries.length && !fs.existsSync(options.seedFrom)) {
    throw new CliError(`种子源目录不存在：${options.seedFrom}`);
  }
  let dataDir = options.dataDir;
  if (!dataDir) {
    // plan 模式下目录尚不存在，用一个不可能与真实目录混淆的占位说明它在启动时才生成。
    dataDir = dryRun ? path.join(tmpdir(), 'claw-iso-<启动时生成>') : fs.mkdtempSync(path.join(tmpdir(), 'claw-iso-'));
  } else if (!dryRun) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const resources = {
    AGENTDEV_DATA_DIR: dataDir,
    PORT: String(ports.app),
    AGENTDEV_VIEWER_PORT: String(ports.viewer),
    AGENTDEV_UDS_PATH: uds.value,
  };
  const isolated = buildIsolatedEnv(sourceEnv, resources, { keepEnv: options.keepEnv, extraEnv: options.env });
  const seedResults = seedEntries.length ? applySeeds({ dataDir, entries: seedEntries, dryRun }) : [];
  const plan = {
    event: 'plan',
    dryRun,
    launcher: LAUNCHER_ID,
    platform,
    repo: options.repo,
    serverEntry,
    dataDir,
    // 仓库根下会被服务自动拷入的旧位置配置；legacyConfigBlocked 表示 start 会因此拒绝启动。
    legacyConfig,
    legacyConfigBlocked: legacyConfig.length > 0 && !options.allowLegacyConfig,
    appPort: ports.app,
    appPortSource: options.port === undefined ? 'dynamic' : 'explicit',
    viewerPort: ports.viewer,
    viewerPortSource: options.viewerPort === undefined ? 'dynamic' : 'explicit',
    // 服务端监听网页端口时不带绑定地址，也没有对应的环境变量：隔离实例的网页端口因此对
    // 所有网络地址开放，且默认没有密码。这是服务端的固有行为，如实标注，调用方自行权衡。
    webPortBind: 'all-interfaces',
    uds: uds.value,
    udsSource: uds.source,
    strippedEnvKeys: isolated.strippedEnvKeys,
    keptEnvKeys: isolated.keptEnvKeys,
    extraEnvKeys: isolated.extraEnvKeys,
    seedFrom: options.seedFrom ?? null,
    seeds: seedResults,
    // 本启动器把密钥类文件拷入了（或预演时将会拷入）该目录，或此前的启动曾这样做过。
    // 标记随数据目录保留：之后在同一目录上不带种子启动，目录里的凭证并不会消失。
    // 「目标已存在而跳过」不计入：服务会从空模板创建 default.json，而它属于密钥类文件。
    secretsSeeded: seedResults.some((item) => item.secret && (item.status === 'copied' || item.status === 'would-copy'))
      || hasCarriedSecrets(dataDir),
    readyTimeoutMs: options.readyTimeoutMs,
    ownershipFile: dryRun ? null : path.join(dataDir, OWNERSHIP_FILE_NAME),
  };
  return { plan, env: isolated.env };
}

/** 读取启动器写下的启动记录。文件缺失或不是本启动器写的都抛 CliError。 */
export function loadOwnershipRecord(dataDir) {
  const ownershipFile = path.join(dataDir, OWNERSHIP_FILE_NAME);
  if (!fs.existsSync(ownershipFile)) throw new CliError(`数据目录里没有启动记录 ${ownershipFile}：它不是本启动器启动的实例，或目录路径不对`);
  let record;
  try {
    record = JSON.parse(fs.readFileSync(ownershipFile, 'utf8'));
  } catch {
    throw new CliError(`启动记录不是合法 JSON：${ownershipFile}`);
  }
  const invalid = !record || record.launcher !== LAUNCHER_ID
    || !Number.isInteger(record.serverPid) || !Number.isInteger(record.appPort) || !Number.isInteger(record.viewerPort);
  if (invalid) throw new CliError(`启动记录不完整或不是本启动器写的，拒绝处理：${ownershipFile}`);
  return { ...record, dataDir, ownershipFile };
}

/**
 * 该数据目录是否已被此前的启动标记为「拷入过密钥类文件」。只是提示信息，不承担安全判断：
 * 没有可用的启动记录（首次启动、记录损坏）按未标记处理，其它意外错误照常抛出。
 */
export function hasCarriedSecrets(dataDir) {
  try {
    return loadOwnershipRecord(dataDir).secretsSeeded === true;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return false;
  }
}

// ── 身份校验 ───────────────────────────────────────────────────────────────

/**
 * 端口上的服务是否就是启动记录里的那个实例。依据是 /protoclaw/health 自报的 pid 与两个
 * 端口，三者全部一致才算确认。pid 不一致通常意味着实例已退出、端口被别的进程复用。
 */
export function verifyOwnership(record, health) {
  if (!health || typeof health !== 'object') return { ok: false, reason: 'unreachable' };
  const expected = { pid: record.serverPid, appPort: record.appPort, viewerPort: record.viewerPort };
  const actual = { pid: health.pid, appPort: health.appPort, viewerPort: health.viewerPort };
  const mismatched = Object.keys(expected).filter((field) => actual[field] !== expected[field]);
  return mismatched.length === 0
    ? { ok: true }
    : { ok: false, reason: 'ownership-mismatch', fields: mismatched, expected, actual };
}

/** 进程是否还在。signal 0 只做存在性探测，不发送任何信号。 */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * 某份启动记录对应的实例是否还在运行：进程存活，且它记录的端口上自报身份的服务正是它。
 * 进程号可能已被别的进程复用，所以两者缺一不可。
 */
export function isInstanceRunning(record, probeResult) {
  return Number.isInteger(record.serverPid) && isProcessAlive(record.serverPid)
    && Boolean(probeResult?.health) && verifyOwnership(record, probeResult.health).ok;
}

/**
 * 等实例就绪。判据是端口上的服务自报 ready，且身份与本实例一致：端口上若已是别的实例
 * 在应答，不算就绪。返回 ready | exited | timeout。
 */
export async function waitUntilReady({ probe, record, hasExited, timeoutMs, sleep, now = Date.now, pollMs = 300 }) {
  const startedAt = now();
  const elapsed = () => now() - startedAt;
  while (elapsed() < timeoutMs) {
    if (hasExited()) return { kind: 'exited' };
    const result = await probe();
    if (result.status === 'ready' && verifyOwnership(record, result.health).ok) {
      return { kind: 'ready', elapsedMs: elapsed() };
    }
    await sleep(Math.min(pollMs, Math.max(0, timeoutMs - elapsed())));
  }
  return hasExited() ? { kind: 'exited' } : { kind: 'timeout', elapsedMs: elapsed() };
}

/**
 * 停止一个由本启动器记录在案的实例，返回前复核它确实消失。
 *
 * 决策与 IO 分离：探测、发信号、结束进程树、等待全部经 deps 注入，便于单测覆盖各分支。
 * 顺序是先温和后强制。温和路径让服务自己收掉 runtime 子进程并释放端口：
 *   POSIX    发 SIGTERM，服务进入自身的 shutdown 流程。
 *   Windows  没有可投递的 SIGTERM，请求实例自己的 /protoclaw/shutdown（同源请求）。
 * 温和路径不可用或超时后强制结束进程树，再复核进程与端口。
 *
 * 返回 outcome：stopped | already-stopped | refused | timeout。
 */
export async function stopOwnedInstance({ record, platform, stopTimeoutMs, deps }) {
  const { probe, alive, requestShutdown, sendSignal, sendGroupSignal, killTree, sleep, now } = deps;
  const startedAt = now();
  const elapsed = () => now() - startedAt;
  const waitUntilGone = async (budgetMs) => {
    let waitMs = budgetMs;
    while (waitMs > 0 && alive(record.serverPid)) {
      const step = Math.min(200, waitMs);
      await sleep(step);
      waitMs -= step;
    }
    return !alive(record.serverPid);
  };

  const first = await probe();
  if (!first.health) {
    // 端口上读不到服务身份：要么实例已经停了，要么 PID 已被别的进程复用——后者不能动。
    if (!alive(record.serverPid)) return { outcome: 'already-stopped', method: null, verified: true, elapsedMs: elapsed() };
    return { outcome: 'refused', reason: 'unverifiable', detail: '端口上读不到服务身份，但记录的进程仍在，无法确认归属', elapsedMs: elapsed() };
  }
  const ownership = verifyOwnership(record, first.health);
  if (!ownership.ok) return { outcome: 'refused', reason: ownership.reason, detail: ownership, elapsedMs: elapsed() };

  let method = 'graceful';
  let graceful;
  if (platform === 'win32') {
    const response = await requestShutdown(record.appPort);
    graceful = { via: 'http-shutdown', httpStatus: response.httpStatus };
    if (!response.ok) method = 'forced';
  } else {
    graceful = { via: 'SIGTERM' };
    try {
      sendSignal(record.serverPid, 'SIGTERM');
    } catch {
      method = 'forced'; // 进程恰好在探测与发信号之间退出：直接进入复核。
    }
  }
  let gone = false;
  if (method === 'graceful') gone = await waitUntilGone(stopTimeoutMs - elapsed());
  if (!gone) {
    method = 'forced';
    if (platform === 'win32') {
      killTree(record.serverPid);
    } else {
      // 实例启动时是进程组长（detached），连组一起结束，兜住服务没来得及收掉的子进程。
      try { sendGroupSignal(record.serverPid, 'SIGKILL'); } catch { /* 组已不存在 */ }
      try { sendSignal(record.serverPid, 'SIGKILL'); } catch { /* 进程已退出 */ }
    }
    gone = await waitUntilGone(Math.max(FORCED_EXIT_GRACE_MS, stopTimeoutMs - elapsed()));
  }
  if (!gone) return { outcome: 'timeout', method, graceful, verified: false, elapsedMs: elapsed() };
  const portReleased = (await probe()).status === 'unreachable';
  return { outcome: 'stopped', method, graceful, verified: portReleased, portReleased, elapsedMs: elapsed() };
}

/**
 * 启动超时后的收尾。端口上若已是本实例（身份匹配），走正常停止流程；否则实例还没开始
 * 服务，身份无法经 health 确认，正常停止会拒绝处理——但它是启动器直接启动的子进程，
 * 归属是确定的，按句柄直接结束。不收掉就会留下一个无人认领的实例。
 */
export async function stopUnreadyInstance({ record, platform, stopTimeoutMs, deps, probe, terminateChild }) {
  const startedAt = deps.now();
  const result = await probe();
  if (result.health && verifyOwnership(record, result.health).ok) {
    return { phase: 'after-ready-timeout', ...(await stopOwnedInstance({ record, platform, stopTimeoutMs, deps })) };
  }
  const exited = await terminateChild();
  const after = await probe();
  const released = after.status === 'unreachable';
  return {
    phase: 'after-ready-timeout',
    outcome: exited && released ? 'stopped' : 'timeout',
    method: 'direct',
    graceful: null,
    verified: released,
    portReleased: released,
    elapsedMs: deps.now() - startedAt,
  };
}
