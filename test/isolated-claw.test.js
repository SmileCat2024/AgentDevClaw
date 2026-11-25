import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  LAUNCHER_ID,
  OWNERSHIP_FILE_NAME,
  allocateDistinctPorts,
  applySeeds,
  buildIsolatedEnv,
  CliError,
  defaultRepoPath,
  deriveUdsAddress,
  findLegacyConfig,
  isInstanceRunning,
  isProcessAlive,
  loadOwnershipRecord,
  parseCli,
  resolvePlan,
  resolveSeedEntries,
  shouldStripEnvKey,
  stopOwnedInstance,
  stopUnreadyInstance,
  verifyOwnership,
  waitUntilReady,
} from '../scripts/isolated-claw-core.mjs';
import { stripNestedRuntimeEnv } from '../server/shared/nested-runtime-env.js';
import { LEGACY_CONFIG_FILES } from '../server/app-config-migration.js';

const LAUNCHER = fileURLToPath(new URL('../scripts/isolated-claw.mjs', import.meta.url));
const REPO = defaultRepoPath();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claw-iso-test-'));
const tmpSub = (name) => {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const RESOURCES = Object.freeze({
  AGENTDEV_DATA_DIR: '/iso/data',
  PORT: '15000',
  AGENTDEV_VIEWER_PORT: '15001',
  AGENTDEV_UDS_PATH: '/iso/viewer.sock',
});
const parse = (args) => parseCli(args, { repoDefault: REPO });

/** 仓库现有嵌套启动剥离清单的内联副本（server/shared/nested-runtime-env.js）；两侧改动需同步。 */
const REPO_NESTED_RUNTIME_ENV_KEYS = [
  'AGENTDEV_UDS_PATH', 'AGENTDEV_VIEWER_ADDR', 'AGENTDEV_VIEWER_ORIGIN',
  'PROTOCLAW_PREBUILT_AGENT_ID', 'PROTOCLAW_PREBUILT_SESSION_ID', 'PROTOCLAW_SESSION_WORKSPACE_CWD',
  'PROTOCLAW_SESSION_TYPE', 'PROTOCLAW_GC_CHAT_ID', 'PROTOCLAW_MODEL_PRESET_ROLE', 'PROTOCLAW_HANDOFF_PATH',
  'PROTOCLAW_HANDOFF_PAYLOAD', 'PROTOCLAW_ASSEMBLY_RUNTIME', 'PROTOCLAW_ASSEMBLY_WORKSPACE',
];

// ── 继承环境净化 ───────────────────────────────────────────────────────────

describe('buildIsolatedEnv（继承环境净化）', () => {
  it('剥离平台命名空间的键与 PORT，保留系统变量，只放回隔离四要素', () => {
    const source = {
      PATH: '/bin', HOME: '/home/u', HTTPS_PROXY: 'http://proxy:1', ComSpec: 'cmd.exe',
      AGENTDEV_UDS_PATH: 'host-uds', PROTOCLAW_INTERNAL_TOKEN: 'host-token', CLAW_SUPERVISED: '1',
      REMOTE_CLAW_RELAY_URL: 'ws://relay', PORT: '14200',
    };
    const { env, strippedEnvKeys, keptEnvKeys, extraEnvKeys } = buildIsolatedEnv(source, RESOURCES);
    assert.deepEqual(env, { PATH: '/bin', HOME: '/home/u', HTTPS_PROXY: 'http://proxy:1', ComSpec: 'cmd.exe', ...RESOURCES });
    assert.deepEqual(strippedEnvKeys, ['AGENTDEV_UDS_PATH', 'CLAW_SUPERVISED', 'PORT', 'PROTOCLAW_INTERNAL_TOKEN', 'REMOTE_CLAW_RELAY_URL']);
    assert.deepEqual(keptEnvKeys, []);
    assert.deepEqual(extraEnvKeys, []);
  });

  it('不修改入参', () => {
    const source = { PATH: '/bin', AGENTDEV_UDS_PATH: 'host-uds' };
    const snapshot = { ...source };
    buildIsolatedEnv(source, RESOURCES);
    assert.deepEqual(source, snapshot);
  });

  it('仓库现有的嵌套启动剥离清单被完整覆盖，两侧清单保持同步', () => {
    for (const key of REPO_NESTED_RUNTIME_ENV_KEYS) {
      const env = { PATH: '/bin', [key]: 'x', PROTOCLAW_PREBUILT_AGENT_ID: 'programming-helper' };
      assert.equal(key in stripNestedRuntimeEnv(env), false, `${key} 应仍被仓库的嵌套启动逻辑剥离；若已从仓库清单移除，请同步本测试的内联名单`);
      assert.equal(shouldStripEnvKey(key), true, `${key} 应被本启动器剥离`);
    }
  });

  it('键名大小写变体同样剥离', () => {
    assert.equal(shouldStripEnvKey('agentdev_uDs_PATH'), true);
    assert.equal(shouldStripEnvKey('port'), true);
    assert.equal(shouldStripEnvKey('PORTABLE'), false);
    assert.equal(shouldStripEnvKey('MY_CLAW_TOOL'), false);
  });

  it('--keep-env 按键放回原值，--env 追加或覆盖，四要素始终最后写入', () => {
    const source = { PATH: '/bin', CLAW_LOG_LEVEL: 'debug', PORT: '14200', PROTOCLAW_INTERNAL_TOKEN: 'host' };
    const { env, strippedEnvKeys, keptEnvKeys, extraEnvKeys } = buildIsolatedEnv(source, RESOURCES, {
      keepEnv: ['claw_log_level'],
      extraEnv: { NODE_ENV: 'test', PORT: '9999', PROTOCLAW_INTERNAL_TOKEN: 'explicit' },
    });
    assert.equal(env.CLAW_LOG_LEVEL, 'debug', '按键放回原值');
    assert.equal(env.NODE_ENV, 'test');
    assert.equal(env.PORT, '15000', '--env 不能改写隔离四要素');
    assert.equal(env.PROTOCLAW_INTERNAL_TOKEN, 'explicit', '被剥离的键可以经 --env 显式给值');
    // 剥离清单如实记录哪些继承值被丢弃，与之后是否又经 --env 给值无关。
    assert.deepEqual(strippedEnvKeys, ['PORT', 'PROTOCLAW_INTERNAL_TOKEN']);
    assert.deepEqual(keptEnvKeys, ['CLAW_LOG_LEVEL']);
    assert.deepEqual(extraEnvKeys, ['NODE_ENV', 'PORT', 'PROTOCLAW_INTERNAL_TOKEN']);
  });
});

// ── 地址与端口 ─────────────────────────────────────────────────────────────

describe('deriveUdsAddress（Viewer IPC 地址）', () => {
  it('Windows 缺省生成唯一命名管道，也可只给管道名或给完整地址', () => {
    assert.equal(deriveUdsAddress({ platform: 'win32', suffix: 'abc123' }).value, '\\\\.\\pipe\\claw-iso-abc123');
    assert.equal(deriveUdsAddress({ platform: 'win32', pipeName: 'my-isolated', suffix: 'abc123' }).value, '\\\\.\\pipe\\my-isolated');
    const explicit = deriveUdsAddress({ platform: 'win32', explicit: '\\\\.\\pipe\\given', suffix: 'abc123' });
    assert.equal(explicit.value, '\\\\.\\pipe\\given');
    assert.equal(explicit.source, 'explicit');
  });

  it('Windows 显式地址格式不对时报错并指向 --pipe-name', () => {
    assert.throws(() => deriveUdsAddress({ platform: 'win32', explicit: 'C:/tmp/nope.sock' }), (error) => error instanceof CliError && /--pipe-name/.test(error.message));
    assert.throws(() => deriveUdsAddress({ platform: 'win32', pipeName: 'bad\\name' }), CliError);
  });

  it('POSIX 缺省在系统临时目录生成 socket 文件路径，--pipe-name 不适用', () => {
    const auto = deriveUdsAddress({ platform: 'linux', suffix: 'abc123', tmpdir: () => '/tmp' });
    assert.equal(auto.value, path.join('/tmp', 'claw-iso-abc123.sock'));
    assert.throws(() => deriveUdsAddress({ platform: 'linux', pipeName: 'my-isolated' }), CliError);
  });

  it('POSIX 显式路径过长时报错（socket 路径有长度上限）', () => {
    const longPath = path.join('/tmp', 'x'.repeat(120));
    assert.throws(() => deriveUdsAddress({ platform: 'linux', explicit: longPath }), /路径过长/);
  });
});

describe('allocateDistinctPorts（动态端口）', () => {
  it('两次探测拿到同一个端口时重新取，结果互不相同', async () => {
    const sequence = [5000, 5000, 5001];
    const ports = await allocateDistinctPorts(async () => sequence.shift());
    assert.deepEqual(ports, [5000, 5001]);
  });

  it('分配器反复给出重复端口：有限次尝试后报错，不无限等待', async () => {
    let attempts = 0;
    await assert.rejects(
      allocateDistinctPorts(async () => { attempts += 1; return 5000; }),
      (error) => error instanceof CliError && /--port/.test(error.message),
    );
    assert.equal(attempts <= 40, true, `尝试次数应有上限，实际 ${attempts}`);
  });
});

// ── 参数解析 ───────────────────────────────────────────────────────────────

describe('parseCli（参数解析）', () => {
  it('start 的缺省值', () => {
    const options = parse(['start']);
    assert.equal(options.command, 'start');
    assert.equal(options.repo, REPO);
    assert.equal(options.dataDir, undefined);
    assert.equal(options.port, undefined);
    assert.equal(options.viewerPort, undefined);
    assert.equal(options.readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS);
    assert.deepEqual(options.seeds, []);
  });

  it('两个端口相同或不是合法端口时报错', () => {
    assert.throws(() => parse(['plan', '--port', '15100', '--viewer-port', '15100']), /不能是同一个端口/);
    assert.throws(() => parse(['plan', '--port', 'abc']), /--port/);
    assert.throws(() => parse(['plan', '--port', '70000']), /--port/);
  });

  it('子命令与选项的搭配受检，未知命令报错', () => {
    assert.throws(() => parse(['stop', '--data-dir', '/x', '--port', '1']), /"stop" 不接受 --port/);
    assert.throws(() => parse(['start', '--timeout', '1000']), /"start" 不接受 --timeout/);
    assert.throws(() => parse(['restart']), /未知命令/);
    assert.throws(() => parse(['stop']), /--data-dir/);
    assert.throws(() => parse(['plan', '--uds', '/tmp/a.sock', '--pipe-name', 'a']), /只能指定其中一个/);
  });

  it('--env 是 KEY=VALUE，值里的逗号不被拆开，不能用于隔离四要素', () => {
    assert.deepEqual(parse(['plan', '--env', 'A=1', '--env', 'B=x,y']).env, { A: '1', B: 'x,y' });
    assert.throws(() => parse(['plan', '--env', 'PORT=9999']), /隔离四要素/);
    assert.throws(() => parse(['plan', '--env', 'NOVALUE']), /KEY=VALUE/);
  });

  it('--keep-env 接受重复与逗号分隔，不能用于隔离四要素', () => {
    assert.deepEqual(parse(['plan', '--keep-env', 'A,B', '--keep-env', 'C']).keepEnv, ['A', 'B', 'C']);
    assert.throws(() => parse(['plan', '--keep-env', 'AGENTDEV_UDS_PATH']), /隔离四要素/);
  });

  it('--seed 只接受命名种子与 agent-config:<id>，对象继承属性名不算种子', () => {
    assert.deepEqual(parse(['plan', '--seed', 'models,oauth-tokens', '--seed', 'agent-config:coder', '--seed-from', '/seeds']).seeds,
      ['models', 'oauth-tokens', 'agent-config:coder']);
    assert.throws(() => parse(['plan', '--seed', 'constructor', '--seed-from', '/seeds']), /未知种子/);
    assert.throws(() => parse(['plan', '--seed', 'agent-config:../x', '--seed-from', '/seeds']), /未知种子/);
  });

  it('--seed-file 的目标必须是数据目录内的相对路径', () => {
    assert.deepEqual(parse(['plan', '--seed-file', 'a/b.json=auth.json', '--seed-from', '/seeds']).seedFiles,
      [{ srcRaw: 'a/b.json', relative: 'auth.json' }]);
    assert.throws(() => parse(['plan', '--seed-file', 'a=../outside.json', '--seed-from', '/seeds']), /上跳|相对路径/);
    assert.throws(() => parse(['plan', '--seed-file', `a=${path.join(path.parse(tmpRoot).root, 'abs.json')}`, '--seed-from', '/seeds']), /相对路径/);
    assert.throws(() => parse(['plan', '--seed-file', 'novalue', '--seed-from', '/seeds']), /KEY|<源/);
  });

  it('stop 解析目录与等待上限', () => {
    const options = parse(['stop', '--data-dir', tmpRoot, '--timeout', '3000']);
    assert.equal(options.dataDir, path.resolve(tmpRoot));
    assert.equal(options.stopTimeoutMs, 3000);
    assert.equal(parse(['stop', '--data-dir', tmpRoot]).stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS);
  });
});

// ── 种子 ───────────────────────────────────────────────────────────────────

describe('种子（resolveSeedEntries / applySeeds）', () => {
  const seedFrom = tmpSub('seed-source');
  fs.mkdirSync(path.join(seedFrom, 'oauth-tokens'));
  fs.mkdirSync(path.join(seedFrom, 'agent-configs'));
  fs.writeFileSync(path.join(seedFrom, 'presets.json'), '{"preset":1}');
  fs.writeFileSync(path.join(seedFrom, 'model-connections.json'), '{"conn":1}');
  fs.writeFileSync(path.join(seedFrom, 'agent-configs', 'coder.json'), '{}');

  it('命名种子与 agent-config 展开为种子源下的路径，密钥类文件带标记', () => {
    const entries = resolveSeedEntries({ seeds: ['models', 'agent-config:coder'], seedFrom });
    assert.deepEqual(entries.map((entry) => [entry.relative, entry.secret, entry.directory]), [
      ['presets.json', true, false],
      ['default.json', true, false],
      ['model-connections.json', true, false],
      ['agent-configs/coder.json', false, false],
    ]);
    assert.equal(entries[0].src, path.join(seedFrom, 'presets.json'));
  });

  it('--seed-file 相对源按种子源目录解析，目录被识别为目录', () => {
    const [entry] = resolveSeedEntries({ seedFiles: [{ srcRaw: 'oauth-tokens', relative: 'nested/tokens' }], seedFrom });
    assert.equal(entry.directory, true);
    assert.equal(entry.secret, true, '路径含 token 字样按密钥处理');
    assert.equal(entry.src, path.join(seedFrom, 'oauth-tokens'));
  });

  it('拷贝、跳过已存在、源缺失，预演不落盘', () => {
    const dataDir = tmpSub('seed-target');
    const entries = resolveSeedEntries({ seeds: ['models'], seedFrom });
    fs.writeFileSync(path.join(dataDir, 'presets.json'), '{"own":1}');

    const preview = applySeeds({ dataDir, entries, dryRun: true });
    assert.deepEqual(preview.map((item) => [item.relative, item.status]), [
      ['presets.json', 'would-skip-exists'],
      ['default.json', 'missing'],
      ['model-connections.json', 'would-copy'],
    ]);
    assert.equal(fs.existsSync(path.join(dataDir, 'model-connections.json')), false, '预演不创建文件');

    const real = applySeeds({ dataDir, entries });
    assert.deepEqual(real.map((item) => item.status), ['skipped-exists', 'missing', 'copied']);
    assert.equal(fs.readFileSync(path.join(dataDir, 'presets.json'), 'utf8'), '{"own":1}', '实例自己的文件不被覆盖');
    assert.equal(fs.readFileSync(path.join(dataDir, 'model-connections.json'), 'utf8'), '{"conn":1}');
  });

  it('目录种子整体递归拷入', () => {
    const dataDir = tmpSub('seed-target-dir');
    fs.writeFileSync(path.join(seedFrom, 'oauth-tokens', 'codex.json'), '{"t":1}');
    const [result] = applySeeds({ dataDir, entries: resolveSeedEntries({ seeds: ['oauth-tokens'], seedFrom }) });
    assert.equal(result.status, 'copied');
    assert.equal(fs.readFileSync(path.join(dataDir, 'oauth-tokens', 'codex.json'), 'utf8'), '{"t":1}');
  });
});

// ── 启动计划 ───────────────────────────────────────────────────────────────

describe('resolvePlan（启动计划）', () => {
  const prodRoot = path.join(tmpRoot, 'prod-root');
  // 端口分配器逐次给出不同端口，与系统 listen(0) 的真实行为一致。
  const counting = (start) => { let next = start; return async () => { next += 1; return next; }; };

  it('预演不创建任何文件，端口来源与地址来源如实标注', async () => {
    const tmpdir = tmpSub('plan-dry');
    const sequence = [15010, 15011];
    const { plan, env } = await resolvePlan(parse(['plan']), {
      platform: 'linux', sourceEnv: { PATH: '/bin', PORT: '14200' }, tmpdir: () => tmpdir,
      defaultDataRoot: prodRoot, allocatePort: async () => sequence.shift(), suffix: 's1', dryRun: true,
    });
    assert.equal(plan.dryRun, true);
    assert.equal(plan.appPortSource, 'dynamic');
    assert.equal(plan.udsSource, 'auto');
    assert.equal(plan.ownershipFile, null);
    assert.deepEqual(fs.readdirSync(tmpdir), []);
    assert.equal(env.AGENTDEV_DATA_DIR, plan.dataDir);
    assert.equal(env.PORT, '15010');
    assert.equal(env.AGENTDEV_VIEWER_PORT, '15011');
    assert.equal(env.AGENTDEV_UDS_PATH, plan.uds);
    assert.deepEqual(plan.strippedEnvKeys, ['PORT']);
  });

  it('显式指定的端口不再动态分配，并在输出里标注为 explicit', async () => {
    const { plan } = await resolvePlan(parse(['plan', '--port', '15100']), {
      platform: 'win32', sourceEnv: {}, tmpdir: () => tmpRoot, defaultDataRoot: prodRoot,
      allocatePort: async () => 15200, suffix: 's2', dryRun: true,
    });
    assert.equal(plan.appPort, 15100);
    assert.equal(plan.appPortSource, 'explicit');
    assert.equal(plan.viewerPort, 15200);
    assert.equal(plan.viewerPortSource, 'dynamic');
  });

  it('非预演时创建数据目录', async () => {
    const tmpdir = tmpSub('plan-real');
    const { plan } = await resolvePlan(parse(['start']), {
      platform: 'linux', sourceEnv: {}, tmpdir: () => tmpdir, defaultDataRoot: prodRoot,
      allocatePort: counting(15020), suffix: 's3',
    });
    assert.equal(fs.existsSync(plan.dataDir), true);
    assert.equal(path.dirname(plan.dataDir), tmpdir);
  });

  it('数据目录是正式数据根、种子源不存在、被启动仓库没有 server.js 时报错', async () => {
    const base = { platform: 'linux', sourceEnv: {}, tmpdir: () => tmpRoot, defaultDataRoot: prodRoot, allocatePort: counting(15030), suffix: 's4', dryRun: true };
    await assert.rejects(resolvePlan(parse(['plan', '--data-dir', prodRoot]), base), /不能是正式数据根/);
    await assert.rejects(resolvePlan(parse(['plan', '--seed', 'models', '--seed-from', path.join(tmpRoot, 'no-such-source')]), base), /种子源目录不存在/);
    await assert.rejects(resolvePlan(parse(['plan', '--repo', tmpSub('not-a-repo')]), base), /没有 server\.js/);
  });

  it('启动阶段参数错误不留下空的隔离目录', async () => {
    const tmpdir = tmpSub('plan-fail-clean');
    await assert.rejects(resolvePlan(parse(['start', '--seed', 'models', '--seed-from', path.join(tmpRoot, 'no-such-source')]), {
      platform: 'linux', sourceEnv: {}, tmpdir: () => tmpdir, defaultDataRoot: prodRoot, allocatePort: counting(15060), suffix: 's5',
    }), /种子源目录不存在/);
    assert.deepEqual(fs.readdirSync(tmpdir), []);
  });

  it('服务端旧配置清单里的每一项都会被检测到', () => {
    for (const [relative, name] of LEGACY_CONFIG_FILES) {
      const repo = tmpSub(`legacy-probe-${name.replace(/\W+/g, '_')}`);
      const target = path.join(repo, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '{}');
      assert.equal(findLegacyConfig({ repo }).includes(name), true, `${relative} 应被检测到`);
    }
  });

  it('仓库根下有旧位置的配置：预览列出并标注，启动默认拒绝，显式放行后可启动', async () => {
    const repo = tmpSub('legacy-repo');
    fs.writeFileSync(path.join(repo, 'server.js'), '');
    fs.mkdirSync(path.join(repo, '.agentdev', 'agent-configs'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agentdev', 'qqbot.config.json'), '{}');
    fs.writeFileSync(path.join(repo, '.agentdev', 'agent-configs', 'coder.json'), '{}');
    fs.writeFileSync(path.join(repo, '.agentdev', 'agent-configs', 'notes.txt'), '不是配置');
    const tmpdir = tmpSub('legacy-data');
    const base = { platform: 'linux', sourceEnv: {}, tmpdir: () => tmpdir, defaultDataRoot: prodRoot, allocatePort: counting(15080), suffix: 's6' };

    const { plan } = await resolvePlan(parse(['plan', '--repo', repo]), { ...base, dryRun: true });
    assert.deepEqual(plan.legacyConfig, ['qqbot.config.json', 'agent-configs/coder.json']);
    assert.equal(plan.legacyConfigBlocked, true, '预览不拒绝启动，但明确告知 start 会被挡');

    await assert.rejects(resolvePlan(parse(['start', '--repo', repo]), base), /--allow-legacy-config/);
    assert.deepEqual(fs.readdirSync(tmpdir), [], '被拒绝的启动不留下数据目录');

    const allowed = await resolvePlan(parse(['start', '--repo', repo, '--allow-legacy-config']), base);
    assert.equal(fs.existsSync(allowed.plan.dataDir), true);
    assert.equal(allowed.plan.legacyConfigBlocked, false);
  });

  it('隔离目录里已有同名配置时，旧位置的那份不会再被拷入，因此不算带入', () => {
    const repo = tmpSub('legacy-repo-existing');
    fs.writeFileSync(path.join(repo, 'server.js'), '');
    fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'config', 'default.json'), '{}');
    assert.deepEqual(findLegacyConfig({ repo }), ['default.json']);
    const dataDir = tmpSub('legacy-existing-target');
    fs.writeFileSync(path.join(dataDir, 'default.json'), '{"own":1}');
    assert.deepEqual(findLegacyConfig({ repo, dataDir }), []);
  });

  it('密钥类文件被拷入（或将拷入）隔离目录时，secretsSeeded 为真；只在源缺失时不为真', async () => {
    const seedFrom = tmpSub('secret-flag-source');
    fs.writeFileSync(path.join(seedFrom, 'presets.json'), '{"preset":1}');
    const base = { platform: 'linux', sourceEnv: {}, tmpdir: () => tmpSub('secret-flag-data'), defaultDataRoot: prodRoot, allocatePort: counting(15090), suffix: 's7' };

    const preview = await resolvePlan(parse(['plan', '--seed', 'models', '--seed-from', seedFrom]), { ...base, dryRun: true });
    assert.equal(preview.plan.secretsSeeded, true, '预演：presets.json 将被拷入');

    const real = await resolvePlan(parse(['start', '--seed', 'models', '--seed-from', seedFrom]), base);
    // 前置状态：presets.json 是密钥类文件，且这次确实被拷入了。
    assert.equal(real.plan.seeds.find((item) => item.relative === 'presets.json').status, 'copied');
    assert.equal(real.plan.secretsSeeded, true, '真实拷入后同样为真，stop 才会提醒清理');

    const noneCopied = await resolvePlan(parse(['start', '--seed', 'models', '--seed-from', tmpSub('secret-flag-empty')]), {
      ...base, tmpdir: () => tmpSub('secret-flag-data-2'),
    });
    assert.deepEqual(noneCopied.plan.seeds.map((item) => item.status), ['missing', 'missing', 'missing']);
    assert.equal(noneCopied.plan.secretsSeeded, false, '什么都没拷入时不为真');
  });

  it('secretsSeeded 随数据目录保留：此前的启动拷入过密钥类文件时，之后不带种子启动仍为真', async () => {
    const base = { platform: 'linux', sourceEnv: {}, defaultDataRoot: prodRoot, allocatePort: counting(15100), suffix: 's8' };
    const marked = tmpSub('carried-marked');
    fs.writeFileSync(path.join(marked, '.claw-isolated-instance.json'), JSON.stringify({
      launcher: 'isolated-claw', version: 1, launcherPid: 1, serverPid: 2, appPort: 15100, viewerPort: 15101,
      uds: '/tmp/x.sock', startedAt: '2026-11-25T00:00:00.000Z', secretsSeeded: true,
    }));
    const again = await resolvePlan(parse(['start', '--data-dir', marked]), base);
    assert.equal(again.plan.seeds.length, 0, '本次没有带任何种子');
    assert.equal(again.plan.secretsSeeded, true, '目录里的凭证还在，标记不能因为这次没带种子就消失');
    const preview = await resolvePlan(parse(['plan', '--data-dir', marked]), { ...base, dryRun: true });
    assert.equal(preview.plan.secretsSeeded, true, '预演同一个目录时如实告知');
  });

  it('secretsSeeded 不因目标文件已存在而为真，也不因启动记录损坏而报错', async () => {
    const seedFrom = tmpSub('secret-flag-existing-source');
    fs.writeFileSync(path.join(seedFrom, 'default.json'), '{"preset":1}');
    const base = { platform: 'linux', sourceEnv: {}, defaultDataRoot: prodRoot, allocatePort: counting(15110), suffix: 's9' };

    // 服务会从空模板创建 default.json，它属于密钥类文件：目录里已有同名文件不等于带入过凭证。
    const templated = tmpSub('carried-templated');
    fs.writeFileSync(path.join(templated, 'default.json'), '{"defaultModel":{}}');
    const unmarked = await resolvePlan(parse(['start', '--data-dir', templated, '--seed', 'models', '--seed-from', seedFrom]), base);
    assert.equal(unmarked.plan.seeds.find((item) => item.relative === 'default.json').status, 'skipped-exists');
    assert.equal(unmarked.plan.secretsSeeded, false);

    const corrupted = tmpSub('carried-corrupted');
    fs.writeFileSync(path.join(corrupted, '.claw-isolated-instance.json'), '{"launcher":');
    const tolerated = await resolvePlan(parse(['start', '--data-dir', corrupted]), base);
    assert.equal(tolerated.plan.secretsSeeded, false);
  });
});

// ── 身份校验与启动记录 ─────────────────────────────────────────────────────

const RECORD = Object.freeze({ serverPid: 4242, appPort: 15040, viewerPort: 15041 });

describe('verifyOwnership / loadOwnershipRecord（身份校验）', () => {
  it('pid 与两个端口全部一致才算确认', () => {
    assert.deepEqual(verifyOwnership(RECORD, { pid: 4242, appPort: 15040, viewerPort: 15041 }), { ok: true });
    assert.equal(verifyOwnership(RECORD, { pid: 9999, appPort: 15040, viewerPort: 15041 }).reason, 'ownership-mismatch');
    assert.deepEqual(verifyOwnership(RECORD, { pid: 4242, appPort: 15040, viewerPort: 15041 + 1 }).fields, ['viewerPort']);
    assert.equal(verifyOwnership(RECORD, null).reason, 'unreachable');
  });

  it('读取启动记录：缺失、损坏、非本启动器所写都拒绝', () => {
    const dataDir = tmpSub('record');
    const file = path.join(dataDir, OWNERSHIP_FILE_NAME);
    assert.throws(() => loadOwnershipRecord(dataDir), CliError);
    fs.writeFileSync(file, '{not json');
    assert.throws(() => loadOwnershipRecord(dataDir), /不是合法 JSON/);
    fs.writeFileSync(file, JSON.stringify({ launcher: 'someone-else', serverPid: 1, appPort: 2, viewerPort: 3 }));
    assert.throws(() => loadOwnershipRecord(dataDir), /不是本启动器写的/);
    fs.writeFileSync(file, JSON.stringify({ launcher: 'isolated-claw', serverPid: 4242, appPort: 15040, viewerPort: 15041 }));
    const record = loadOwnershipRecord(dataDir);
    assert.equal(record.serverPid, 4242);
    assert.equal(record.ownershipFile, file);
  });
});

describe('isProcessAlive / isInstanceRunning（实例是否还在运行）', () => {
  // 一次起一个立刻退出的子进程，作为"确定已不存在的进程"的样本，下面两个用例共用。
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);

  it('进程存在性探测：本进程为真，已退出的进程为假', () => {
    assert.equal(exited.status, 0);
    assert.equal(isProcessAlive(process.pid), true);
    assert.equal(isProcessAlive(exited.pid), false, '停止后的复核依赖这一点：进程退出后探测必须报告不存在');
  });

  const matching = { health: { pid: process.pid, appPort: RECORD.appPort, viewerPort: RECORD.viewerPort } };

  it('进程存活且端口上的服务自报身份一致，才算还在运行', () => {
    assert.equal(isInstanceRunning({ ...RECORD, serverPid: process.pid }, matching), true);
  });

  it('进程号已不对应任何进程，或端口上是别的服务，都不算在运行', () => {
    assert.equal(isInstanceRunning({ ...RECORD, serverPid: exited.pid }, { ...matching, health: { ...matching.health, pid: exited.pid } }), false);
    assert.equal(isInstanceRunning({ ...RECORD, serverPid: process.pid }, { status: 'unreachable', health: null }), false);
    assert.equal(isInstanceRunning({ ...RECORD, serverPid: process.pid }, { status: 'ready', health: { pid: 1, appPort: 2, viewerPort: 3 } }), false);
    assert.equal(isInstanceRunning({ ...RECORD, serverPid: null }, matching), false, '记录还没写上进程号');
  });
});

describe('waitUntilReady（就绪判定）', () => {
  const clock = () => {
    let time = 0;
    return { now: () => { time += 100; return time; }, sleep: async () => {} };
  };
  const mine = { status: 'ready', health: { pid: RECORD.serverPid, appPort: RECORD.appPort, viewerPort: RECORD.viewerPort } };

  it('服务自报就绪且身份一致才算就绪；之前的未就绪应答继续等', async () => {
    const answers = [{ status: 'unreachable', health: null }, { status: 'not-ready', health: { ...mine.health, state: 'starting' } }, mine];
    const { now, sleep } = clock();
    const outcome = await waitUntilReady({ probe: async () => answers.shift(), record: RECORD, hasExited: () => false, timeoutMs: 60000, sleep, now });
    assert.equal(outcome.kind, 'ready');
  });

  it('端口上是别的实例在应答：不算就绪，等到超时', async () => {
    const { now, sleep } = clock();
    let probes = 0;
    const outcome = await waitUntilReady({
      probe: async () => { probes += 1; return { status: 'ready', health: { pid: 9999, appPort: RECORD.appPort, viewerPort: RECORD.viewerPort } }; },
      record: RECORD, hasExited: () => false, timeoutMs: 5000, sleep, now,
    });
    assert.equal(outcome.kind, 'timeout');
    assert.equal(probes > 1, true, '确认探测确实发生过，而不是没等就超时');
  });

  it('等待期间进程退出：报告退出而不是就绪', async () => {
    const { now, sleep } = clock();
    const outcome = await waitUntilReady({ probe: async () => mine, record: RECORD, hasExited: () => true, timeoutMs: 60000, sleep, now });
    assert.equal(outcome.kind, 'exited');
  });
});

// ── 停止编排 ───────────────────────────────────────────────────────────────

/** 用假 IO 搭一个可编排的实例：谁发了什么动作、进程何时消失都由用例决定。 */
function stoppedWorld({ health = { pid: RECORD.serverPid, appPort: RECORD.appPort, viewerPort: RECORD.viewerPort }, gracefulWorks = true } = {}) {
  const world = { alive: true, calls: [], clock: 0 };
  const deps = {
    probe: async () => (world.alive ? { status: 'ready', health } : { status: 'unreachable', health: null }),
    alive: () => world.alive,
    requestShutdown: async () => {
      world.calls.push('shutdown');
      if (gracefulWorks) world.alive = false;
      return { ok: gracefulWorks, httpStatus: gracefulWorks ? 200 : 403 };
    },
    sendSignal: (_pid, signal) => {
      world.calls.push(signal);
      if (signal === 'SIGTERM' && gracefulWorks) world.alive = false;
    },
    sendGroupSignal: (_pgid, signal) => { world.calls.push(`group:${signal}`); world.alive = false; },
    killTree: () => { world.calls.push('killTree'); world.alive = false; },
    sleep: async () => {},
    now: () => { world.clock += 100; return world.clock; },
  };
  return { world, deps };
}

describe('stopOwnedInstance（停止与复核）', () => {
  it('Windows：关闭请求生效后复核，温和停止，不动用强制手段', async () => {
    const { world, deps } = stoppedWorld();
    const result = await stopOwnedInstance({ record: RECORD, platform: 'win32', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps });
    assert.equal(result.outcome, 'stopped');
    assert.equal(result.method, 'graceful');
    assert.equal(result.verified, true);
    assert.deepEqual(world.calls, ['shutdown']);
  });

  it('Windows：关闭请求被拒时改为强制结束，同样复核', async () => {
    const { world, deps } = stoppedWorld({ gracefulWorks: false });
    const result = await stopOwnedInstance({ record: RECORD, platform: 'win32', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps });
    assert.equal(result.outcome, 'stopped');
    assert.equal(result.method, 'forced');
    assert.equal(result.graceful.httpStatus, 403);
    assert.deepEqual(world.calls, ['shutdown', 'killTree']);
  });

  it('POSIX：先发 SIGTERM，实例自行退出', async () => {
    const { world, deps } = stoppedWorld();
    const result = await stopOwnedInstance({ record: RECORD, platform: 'linux', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps });
    assert.equal(result.method, 'graceful');
    assert.equal(result.outcome, 'stopped');
    assert.deepEqual(world.calls, ['SIGTERM']);
  });

  it('POSIX：温和停止超时后强制结束整个进程组', async () => {
    const { world, deps } = stoppedWorld({ gracefulWorks: false });
    const result = await stopOwnedInstance({ record: RECORD, platform: 'linux', stopTimeoutMs: 1000, deps });
    assert.equal(result.outcome, 'stopped');
    assert.equal(result.method, 'forced');
    assert.equal(world.calls[0], 'SIGTERM', '先温和');
    assert.equal(world.calls.includes('group:SIGKILL'), true, '温和无效后连进程组一起结束');
    assert.equal(world.calls.indexOf('group:SIGKILL') > 0, true);
  });

  it('强制结束之后进程仍在：报告 timeout，不谎报已停止', async () => {
    const { world, deps } = stoppedWorld({ gracefulWorks: false });
    deps.killTree = () => { world.calls.push('killTree'); };
    const result = await stopOwnedInstance({ record: RECORD, platform: 'win32', stopTimeoutMs: 1000, deps });
    assert.equal(result.outcome, 'timeout');
    assert.equal(result.verified, false);
  });

  it('端口上是别的服务：拒绝处理，不发出任何结束动作', async () => {
    const { world, deps } = stoppedWorld({ health: { pid: 9999, appPort: RECORD.appPort, viewerPort: RECORD.viewerPort } });
    const result = await stopOwnedInstance({ record: RECORD, platform: 'win32', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps });
    assert.equal(result.outcome, 'refused');
    assert.equal(result.reason, 'ownership-mismatch');
    assert.deepEqual(world.calls, []);
    assert.deepEqual(result.detail.fields, ['pid']);
  });

  it('端口无应答：进程已不在则本来就已停止，进程仍在则无法核实', async () => {
    const gone = stoppedWorld({ health: null });
    gone.world.alive = false;
    const already = await stopOwnedInstance({ record: RECORD, platform: 'win32', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps: gone.deps });
    assert.equal(already.outcome, 'already-stopped');

    const present = stoppedWorld({ health: null });
    const refused = await stopOwnedInstance({ record: RECORD, platform: 'win32', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps: present.deps });
    assert.equal(refused.outcome, 'refused');
    assert.equal(refused.reason, 'unverifiable');
    assert.deepEqual(present.world.calls, []);
  });
});

describe('stopUnreadyInstance（启动超时后的收尾）', () => {
  it('端口上已是本实例：走正常停止流程', async () => {
    const { world, deps } = stoppedWorld();
    const probe = deps.probe;
    const result = await stopUnreadyInstance({ record: RECORD, platform: 'win32', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps, probe, terminateChild: async () => true });
    assert.equal(result.outcome, 'stopped');
    assert.equal(result.method, 'graceful');
    assert.deepEqual(world.calls, ['shutdown']);
  });

  it('实例还没开始服务：按句柄直接结束并确认端口无应答', async () => {
    const { world, deps } = stoppedWorld({ health: null });
    const result = await stopUnreadyInstance({
      record: RECORD, platform: 'win32', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps,
      probe: async () => ({ status: 'unreachable', health: null }),
      terminateChild: async () => { world.alive = false; return true; },
    });
    assert.equal(result.outcome, 'stopped');
    assert.equal(result.method, 'direct');
    assert.equal(result.verified, true);
    assert.deepEqual(world.calls, []);
  });

  it('直接结束没成功：报告 timeout', async () => {
    const { world, deps } = stoppedWorld({ health: null });
    const result = await stopUnreadyInstance({
      record: RECORD, platform: 'linux', stopTimeoutMs: DEFAULT_STOP_TIMEOUT_MS, deps,
      probe: async () => ({ status: 'unreachable', health: null }),
      terminateChild: async () => false,
    });
    assert.equal(result.outcome, 'timeout');
    assert.equal(world.alive, true);
  });
});

// ── 命令行黑盒 ─────────────────────────────────────────────────────────────

function runCli(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [LAUNCHER, ...args], { encoding: 'utf8', env: { ...process.env, ...extraEnv }, timeout: 15000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('命令行', () => {
  it('plan 输出单行 JSON：宿主变量的值不出现，键名列在净化清单里', () => {
    const secret = 'host-token-value-must-not-print';
    const uds = 'host-uds-value-must-not-print';
    const { code, stdout } = runCli(['plan', '--port', '15111'], {
      PROTOCLAW_INTERNAL_TOKEN: secret, AGENTDEV_UDS_PATH: uds, PORT: '14200',
    });
    assert.equal(code, 0);
    assert.equal(stdout.includes(secret), false, '环境变量的值不得进入输出');
    assert.equal(stdout.includes(uds), false, '环境变量的值不得进入输出');
    const plan = JSON.parse(stdout.trim());
    assert.equal(plan.event, 'plan');
    assert.equal(plan.dryRun, true);
    assert.equal(plan.appPort, 15111);
    assert.equal(plan.appPortSource, 'explicit');
    assert.equal(plan.viewerPortSource, 'dynamic');
    assert.equal(plan.viewerPort !== plan.appPort, true, '动态分配的端口不与指定端口相同');
    assert.equal(plan.serverEntry, path.join(REPO, 'server.js'));
    for (const key of ['PROTOCLAW_INTERNAL_TOKEN', 'AGENTDEV_UDS_PATH', 'PORT']) {
      assert.equal(plan.strippedEnvKeys.includes(key), true, `${key} 应在净化清单里`);
    }
    assert.deepEqual([...plan.strippedEnvKeys].sort(), plan.strippedEnvKeys, '清单应已排序，便于阅读与比对');
  });

  it('--help 退出 0 并列出三个子命令', () => {
    const { code, stdout } = runCli(['--help']);
    assert.equal(code, 0);
    for (const fragment of ['isolated-claw.mjs plan', 'isolated-claw.mjs start', 'isolated-claw.mjs stop', '--seed', '--keep-env', '退出码']) {
      assert.equal(stdout.includes(fragment), true, `帮助应包含 ${fragment}`);
    }
  });

  it('参数错误退出 2，提示写在标准错误', () => {
    const { code, stdout, stderr } = runCli(['plan', '--port', 'abc']);
    assert.equal(code, 2);
    assert.equal(stdout, '');
    assert.equal(stderr.includes('--port'), true);
  });

  it('stop 找不到启动记录时退出 2 并输出 not-found', () => {
    const { code, stdout } = runCli(['stop', '--data-dir', tmpSub('no-record')]);
    assert.equal(code, 2);
    assert.equal(JSON.parse(stdout.trim()).event, 'not-found');
  });

  it('stop 的结果行带事件名：实例已不在运行时为 already-stopped', async () => {
    // 取两个此刻没有服务监听的端口：监听 0 让系统分配，随即关闭。
    const freePorts = (count) => new Promise((resolve, reject) => {
      const ports = [];
      const take = () => {
        if (ports.length === count) return resolve(ports);
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address();
          server.close(() => { ports.push(port); take(); });
        });
      };
      take();
    });
    const [appPort, viewerPort] = await freePorts(2);
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.equal(exited.status, 0);
    const dataDir = tmpSub('stopped-record');
    fs.writeFileSync(path.join(dataDir, OWNERSHIP_FILE_NAME), JSON.stringify({
      launcher: LAUNCHER_ID, version: 1, serverPid: exited.pid, appPort, viewerPort,
    }));
    const { code, stdout } = runCli(['stop', '--data-dir', dataDir]);
    assert.equal(code, 0);
    const line = JSON.parse(stdout.trim());
    assert.equal(line.event, 'already-stopped', '停止结果行必须带事件名，否则按 event 筛选输出时会漏掉它');
    assert.equal(line.outcome, 'already-stopped');
    assert.equal(line.verified, true);
  });
});
