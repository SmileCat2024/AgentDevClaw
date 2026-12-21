/**
 * Feature 运行时环境（feature-runtime-env）测试
 *
 * 覆盖运行时环境的收紧契约：
 * - 插件运行时依赖只允许宿主提供的 @agentdevjs/* 包或插件包内自带的依赖，
 *   其余声明在制备阶段拒绝（不执行任何安装）
 * - 环境制备是纯本地解包：插件 tgz 解包进 node_modules/，宿主包以目录链接
 *   共享宿主那一份，与宿主加载到同一模块实例
 * - hash 只由插件包坐标与 archiveDigest 决定：宿主版本兼容升级不重建环境；
 *   宿主不兼容升级明确报错
 * - 并发制备同一 hash 只有一个落位成功，另一个复用结果
 * - 环境缺失/损坏时重建
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, realpath, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import { createHash } from 'crypto';
import { gzipSync } from 'zlib';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

import {
  satisfiesSemverRange,
  validateFeatureRuntimeDependencies,
} from '../server/feature-runtime/feature-dependencies.js';
import {
  computeRuntimeDependencyHash,
  getRuntimeEnvironmentRoot,
  provisionRuntimeEnvironment,
} from '../server/feature-runtime/provisioner.js';
import { mountResolvedFeatures } from '../server/feature-runtime/loader.js';

/** 最小 ustar 归档（只含普通文件），与 server/shared/tgz-archive.js 的解析面一致。 */
function buildTgz(entries) {
  const chunks = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
    header.write('00000000000\0', 148, 'ascii');
    header.write('0', 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    chunks.push(header, data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

async function writeArchive(dir, filename, entries) {
  const archivePath = path.join(dir, filename);
  const raw = buildTgz(entries);
  await writeFile(archivePath, raw);
  return { archivePath, archiveDigest: `sha256:${createHash('sha256').update(raw).digest('hex')}` };
}

/** 最小宿主安装：node_modules/@agentdevjs/<pkg>（带可导入的 index.js）。 */
async function makeHost(endpoint) {
  const hostRoot = path.join(endpoint, 'host');
  const coreDir = path.join(hostRoot, 'node_modules', '@agentdevjs', 'core');
  const llmDir = path.join(hostRoot, 'node_modules', '@agentdevjs', 'llm');
  await mkdir(coreDir, { recursive: true });
  await mkdir(llmDir, { recursive: true });
  await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({
    name: '@agentdevjs/core', version: '0.1.1', type: 'module', main: 'index.js',
  }));
  await writeFile(path.join(coreDir, 'index.js'), [
    'export const HOST_STATE = { count: 0 };',
    'export function hostMarker() { return "host-core"; }',
  ].join('\n'));
  await writeFile(path.join(llmDir, 'package.json'), JSON.stringify({
    name: '@agentdevjs/llm', version: '0.1.1', type: 'module', main: 'index.js',
  }));
  await writeFile(path.join(llmDir, 'index.js'), 'export const llmMarker = "host-llm";\n');
  return {
    hostRoot,
    coreDir,
    async setCoreVersion(version) {
      await writeFile(path.join(coreDir, 'package.json'), JSON.stringify({
        name: '@agentdevjs/core', version, type: 'module', main: 'index.js',
      }));
    },
  };
}

function featureEntries({ name, version, dependencies = {}, peerDependencies, bundled = {}, indexJs }) {
  const pkg = { name, version, type: 'module', main: 'dist/index.js' };
  if (Object.keys(dependencies).length) pkg.dependencies = dependencies;
  if (peerDependencies) pkg.peerDependencies = peerDependencies;
  const entries = {
    'package/package.json': JSON.stringify(pkg),
    'package/dist/index.js': indexJs || (
      'import { HOST_STATE } from "@agentdevjs/core";\n'
      + `export class SampleFeature { constructor() { this.name = ${JSON.stringify(name.split('/').pop())}; this.state = HOST_STATE; } }\n`
    ),
  };
  for (const [depName, dep] of Object.entries(bundled)) {
    entries[`package/node_modules/${depName}/package.json`] = JSON.stringify({
      name: depName, version: dep.version, type: 'module', main: 'index.js',
    });
    entries[`package/node_modules/${depName}/index.js`] = dep.indexJs || 'export const bundled = true;\n';
  }
  return entries;
}

function planFor(features, agentId = 'test-agent:user-mounts') {
  return {
    schemaVersion: 1,
    mode: 'release',
    agent: { id: agentId },
    features: features.map((feature) => ({ resolvedFrom: 'repository', ...feature })),
  };
}

describe('Feature 运行时依赖契约', () => {
  it('semver 范围判断覆盖常见写法，无法解析的写法按不满足处理', () => {
    const cases = [
      ['0.1.1', '^0.1.1', true],
      ['0.1.9', '^0.1.1', true],
      ['0.2.0', '^0.1.1', false],
      ['0.1.5', '^0.1', true],
      ['0.2.0', '^0.1', false],
      ['1.2.3', '^1.2', true],
      ['2.0.0', '^1.2', false],
      ['1.2.9', '~1.2.3', true],
      ['1.3.0', '~1.2.3', false],
      ['1.2.0', '>=0.1.0', true],
      ['0.0.9', '>=0.1.0', false],
      ['1.5.0', '^0.1.0 || ^1.0.0', true],
      ['1.2.3', '1.2.x', true],
      ['1.3.0', '1.2.x', false],
      ['1.9.9', '1', true],
      ['2.0.0', '1', false],
      ['1.2.3', '=1.2.3', true],
      ['1.2.4', '1.2.3', false],
      ['1.2.3', '>=1.0.0 <2.0.0', true],
      ['2.0.0', '>=1.0.0 <2.0.0', false],
      ['2.0.0-rc.2', '>=2.0.0-rc.1', true],
      ['0.2.0-rc.1', '^0.2.0', false],
      ['1.2.3', 'garbage', false],
      ['1.2.3', '', false],
    ];
    for (const [version, range, expected] of cases) {
      assert.equal(satisfiesSemverRange(version, range), expected, `${version} vs ${range}`);
    }
  });

  it('依赖声明：宿主包按版本范围匹配，第三方依赖必须自带，peer 只能是宿主包', () => {
    const hostPackages = new Map([
      ['@agentdevjs/core', { version: '0.1.1' }],
      ['@agentdevjs/mcp', { version: '0.1.1' }],
    ]);
    const bundledVersions = new Map([['helper-lib', '1.4.0']]);

    assert.deepEqual(validateFeatureRuntimeDependencies({
      dependencies: { '@agentdevjs/core': '^0.1.0' },
      peerDependencies: { '@agentdevjs/mcp': '^0.1.0' },
    }, { hostPackages, bundledVersions }), []);

    assert.deepEqual(validateFeatureRuntimeDependencies({
      dependencies: { 'helper-lib': '^1.0.0' },
    }, { hostPackages, bundledVersions }), [], '插件包内自带的依赖放行');

    const thirdParty = validateFeatureRuntimeDependencies({
      dependencies: { lodash: '^4.17.0' },
    }, { hostPackages, bundledVersions });
    assert.equal(thirdParty.length, 1);
    assert.match(thirdParty[0], /lodash/);
    assert.match(thirdParty[0], /bundledDependencies|打进插件包/);

    const incompatibleHost = validateFeatureRuntimeDependencies({
      dependencies: { '@agentdevjs/core': '^9.0.0' },
    }, { hostPackages, bundledVersions });
    assert.equal(incompatibleHost.length, 1);
    assert.match(incompatibleHost[0], /@agentdevjs\/core@\^9\.0\.0.*0\.1\.1/);

    const bundledIncompatible = validateFeatureRuntimeDependencies({
      dependencies: { 'helper-lib': '^2.0.0' },
    }, { hostPackages, bundledVersions });
    assert.equal(bundledIncompatible.length, 1);
    assert.match(bundledIncompatible[0], /helper-lib.*1\.4\.0/);

    const peerThirdParty = validateFeatureRuntimeDependencies({
      peerDependencies: { react: '^18.0.0' },
    }, { hostPackages, bundledVersions });
    assert.equal(peerThirdParty.length, 1);
    assert.match(peerThirdParty[0], /peerDependencies\.react/);

    const optionalThirdParty = validateFeatureRuntimeDependencies({
      optionalDependencies: { sharp: '^0.35.0' },
    }, { hostPackages, bundledVersions });
    assert.equal(optionalThirdParty.length, 1);
    assert.match(optionalThirdParty[0], /optionalDependencies\.sharp/);
  });
});

describe('Feature 运行时环境制备', () => {
  it('纯本地解包 + 宿主包链接：导入插件得到与宿主同一模块实例', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-basic-'));
    try {
      const host = await makeHost(base);
      const archive = await writeArchive(base, 'sample-1.0.0.tgz', featureEntries({
        name: '@user/sample', version: '1.0.0', dependencies: { '@agentdevjs/core': '^0.1.0' },
      }));
      const envRoot = path.join(base, 'runtime-envs');
      const plan = planFor([{
        package: '@user/sample', version: '1.0.0',
        archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
      }]);

      const first = await provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot });
      assert.equal(first.installed, true);
      assert.deepEqual(first.dependencies, ['@user/sample']);
      assert.equal(first.agentEntry, null);

      // 插件文件已解包（strip package/）
      const unpacked = path.join(first.environmentDir, 'node_modules', '@user', 'sample', 'dist', 'index.js');
      assert.match(await readFile(unpacked, 'utf8'), /SampleFeature/);

      // 宿主包是指向宿主 node_modules 的目录链接，不是拷贝
      const coreLink = path.join(first.environmentDir, 'node_modules', '@agentdevjs', 'core');
      const linkStat = await lstat(coreLink);
      assert.equal(linkStat.isSymbolicLink(), true, '宿主包必须是链接');
      assert.equal(await realpath(coreLink), await realpath(host.coreDir));
      // 链接指向宿主在 node_modules 里的路径（宿主重装后仍跟随）
      assert.equal(await realpath(path.join(first.environmentDir, 'node_modules', '@agentdevjs', 'llm')),
        await realpath(path.join(host.hostRoot, 'node_modules', '@agentdevjs', 'llm')));

      // 真实导入：插件里 import 的 @agentdevjs/core 就是宿主加载的那一份
      const hostCore = await import(pathToFileURL(path.join(host.coreDir, 'index.js')).href);
      hostCore.HOST_STATE.count = 7;
      const agent = {
        features: new Map(),
        config: { features: {} },
        async mountFeature(feature) { this.features.set(feature.name, feature); },
      };
      await mountResolvedFeatures(agent, plan, { environmentDir: first.environmentDir });
      const instance = agent.features.get('sample');
      assert.ok(instance, '插件 Feature 挂载成功');
      assert.equal(instance.state, hostCore.HOST_STATE, '与宿主共享同一模块实例（状态对象相同）');
      assert.equal(instance.state.count, 7);

      // 环境完整时复用，不重复解包
      const second = await provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot });
      assert.equal(second.installed, false);
      assert.equal(second.environmentDir, first.environmentDir);
      assert.equal(second.dependencyHash, first.dependencyHash);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('插件声明第三方运行时依赖 → 制备阶段拒绝，不落环境目录', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-reject-'));
    try {
      const host = await makeHost(base);
      const archive = await writeArchive(base, 'bad-1.0.0.tgz', featureEntries({
        name: '@user/bad', version: '1.0.0', dependencies: { lodash: '^4.17.0' },
      }));
      const envRoot = path.join(base, 'runtime-envs');
      const plan = planFor([{
        package: '@user/bad', version: '1.0.0',
        archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
      }]);
      await assert.rejects(
        () => provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot }),
        /运行时依赖不合规[\s\S]*lodash/,
      );
      const envDir = getRuntimeEnvironmentRoot(plan.agent.id, computeRuntimeDependencyHash(plan), envRoot);
      assert.equal(existsSync(envDir), false, '被拒绝的插件不得留下环境目录');
      // 临时构建目录也要清理干净
      const parent = path.dirname(envDir);
      const leftovers = await readdirOrEmpty(parent);
      assert.deepEqual(leftovers.filter((name) => name.includes('.staging-')), []);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('插件包内自带宿主 @agentdevjs/* 包（顶层或嵌套）→ 拒绝，不静默绕过共享', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-bundled-host-'));
    try {
      const host = await makeHost(base);
      const envRoot = path.join(base, 'runtime-envs');
      const topLevel = await writeArchive(base, 'bundled-host-1.0.0.tgz', featureEntries({
        name: '@user/bundled-host', version: '1.0.0',
        dependencies: { '@agentdevjs/core': '^0.1.1' },
        bundled: { '@agentdevjs/core': { version: '0.1.1', indexJs: 'export const MARK = "BUNDLED";\n' } },
      }));
      const nested = await writeArchive(base, 'nested-host-1.0.0.tgz', {
        'package/package.json': JSON.stringify({ name: '@user/nested-host', version: '1.0.0', type: 'module', main: 'dist/index.js' }),
        'package/dist/index.js': 'export class SampleFeature {}\n',
        'package/node_modules/helper-lib/package.json': JSON.stringify({ name: 'helper-lib', version: '1.0.0', type: 'module', main: 'index.js' }),
        'package/node_modules/helper-lib/index.js': 'export const x = 1;\n',
        'package/node_modules/helper-lib/node_modules/@agentdevjs/core/package.json': JSON.stringify({ name: '@agentdevjs/core', version: '0.1.1' }),
      });
      for (const [pkgName, archive] of [['@user/bundled-host', topLevel], ['@user/nested-host', nested]]) {
        const plan = planFor([{
          package: pkgName, version: '1.0.0',
          archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
        }]);
        await assert.rejects(
          () => provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot }),
          /运行时依赖不合规[\s\S]*@agentdevjs\/core/,
        );
        const envDir = getRuntimeEnvironmentRoot(plan.agent.id, computeRuntimeDependencyHash(plan), envRoot);
        assert.equal(existsSync(envDir), false, `${pkgName} 被拒绝后不得留下环境目录`);
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('插件包内自带的依赖放行并随包解出；包内版本与声明不符时拒绝', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-bundled-'));
    try {
      const host = await makeHost(base);
      const envRoot = path.join(base, 'runtime-envs');
      const okArchive = await writeArchive(base, 'bundled-1.0.0.tgz', featureEntries({
        name: '@user/bundled', version: '1.0.0',
        dependencies: { 'helper-lib': '^1.0.0', '@agentdevjs/core': '^0.1.0' },
        bundled: { 'helper-lib': { version: '1.4.0' } },
      }));
      const okPlan = planFor([{
        package: '@user/bundled', version: '1.0.0',
        archivePath: okArchive.archivePath, archiveDigest: okArchive.archiveDigest,
      }]);
      const result = await provisionRuntimeEnvironment({ plan: okPlan, root: envRoot, projectRoot: host.hostRoot });
      const bundledPkg = path.join(result.environmentDir, 'node_modules', '@user', 'bundled', 'node_modules', 'helper-lib', 'package.json');
      assert.equal(JSON.parse(await readFile(bundledPkg, 'utf8')).version, '1.4.0');

      const mismatchArchive = await writeArchive(base, 'bundled-2.0.0.tgz', featureEntries({
        name: '@user/bundled-bad', version: '1.0.0',
        dependencies: { 'helper-lib': '^2.0.0' },
        bundled: { 'helper-lib': { version: '1.4.0' } },
      }));
      const mismatchPlan = planFor([{
        package: '@user/bundled-bad', version: '1.0.0',
        archivePath: mismatchArchive.archivePath, archiveDigest: mismatchArchive.archiveDigest,
      }]);
      await assert.rejects(
        () => provisionRuntimeEnvironment({ plan: mismatchPlan, root: envRoot, projectRoot: host.hostRoot }),
        /helper-lib.*1\.4\.0.*不兼容/,
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('宿主携带的同名 @agentdevjs/* 包：链接宿主那一份，版本不符拒绝', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-host-owned-'));
    try {
      const host = await makeHost(base);
      const envRoot = path.join(base, 'runtime-envs');
      const archive = await writeArchive(base, 'placeholder.tgz', featureEntries({
        name: '@agentdevjs/core', version: '0.1.1',
      }));
      const okPlan = planFor([{
        package: '@agentdevjs/core', version: '0.1.1',
        archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
      }]);
      const result = await provisionRuntimeEnvironment({ plan: okPlan, root: envRoot, projectRoot: host.hostRoot });
      const lock = JSON.parse(await readFile(path.join(result.environmentDir, 'runtime-lock.json'), 'utf8'));
      assert.equal(lock.features[0].hostOwned, true);
      assert.equal(await realpath(path.join(result.environmentDir, 'node_modules', '@agentdevjs', 'core')),
        await realpath(host.coreDir));

      const badPlan = planFor([{
        package: '@agentdevjs/core', version: '9.9.9',
        archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
      }]);
      await assert.rejects(
        () => provisionRuntimeEnvironment({ plan: badPlan, root: envRoot, projectRoot: host.hostRoot }),
        /宿主提供的是 @agentdevjs\/core@0\.1\.1.*不支持并行装配其他版本/,
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('宿主升级：兼容范围内复用环境不重建，不兼容范围明确报错', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-upgrade-'));
    try {
      const host = await makeHost(base);
      const archive = await writeArchive(base, 'sample-1.0.0.tgz', featureEntries({
        name: '@user/sample', version: '1.0.0', dependencies: { '@agentdevjs/core': '^0.1.1' },
      }));
      const envRoot = path.join(base, 'runtime-envs');
      const plan = planFor([{
        package: '@user/sample', version: '1.0.0',
        archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
      }]);
      const first = await provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot });
      assert.equal(first.installed, true);

      // 宿主小版本升级仍在 ^0.1.1 范围内：复用旧环境（不重建、不重解包）
      await host.setCoreVersion('0.1.2');
      const second = await provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot });
      assert.equal(second.installed, false);
      assert.equal(second.environmentDir, first.environmentDir);
      assert.equal(second.dependencyHash, first.dependencyHash);
      const lockAfter = JSON.parse(await readFile(path.join(first.environmentDir, 'runtime-lock.json'), 'utf8'));
      assert.equal(lockAfter.hostPackages['@agentdevjs/core'], '0.1.1', '复用不回写 lock');

      // 宿主破坏性升级：链接指向的新宿主版本不再满足插件声明 → 明确报错
      await host.setCoreVersion('0.2.0');
      await assert.rejects(
        () => provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot }),
        /@user\/sample@1\.0\.0.*@agentdevjs\/core@\^0\.1\.1.*0\.2\.0.*不兼容/,
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('环境被删/缺文件时重建', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-rebuild-'));
    try {
      const host = await makeHost(base);
      const archive = await writeArchive(base, 'sample-1.0.0.tgz', featureEntries({
        name: '@user/sample', version: '1.0.0', dependencies: { '@agentdevjs/core': '^0.1.0' },
      }));
      const envRoot = path.join(base, 'runtime-envs');
      const plan = planFor([{
        package: '@user/sample', version: '1.0.0',
        archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
      }]);
      const first = await provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot });
      const unpacked = path.join(first.environmentDir, 'node_modules', '@user', 'sample', 'package.json');
      await rm(unpacked, { force: true });
      const rebuilt = await provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot });
      assert.equal(rebuilt.installed, true);
      assert.match(await readFile(unpacked, 'utf8'), /@user\/sample/);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('存档内容与 archiveDigest 不一致 → 拒绝', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-digest-'));
    try {
      const host = await makeHost(base);
      const archive = await writeArchive(base, 'sample-1.0.0.tgz', featureEntries({
        name: '@user/sample', version: '1.0.0', dependencies: {},
        indexJs: 'export class SampleFeature { constructor() { this.name = "sample"; } }\n',
      }));
      const envRoot = path.join(base, 'runtime-envs');
      const plan = planFor([{
        package: '@user/sample', version: '1.0.0',
        archivePath: archive.archivePath, archiveDigest: 'sha256:0000',
      }]);
      await assert.rejects(
        () => provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot }),
        /摘要不一致/,
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('并发制备同一 hash：两次调用都成功，只有一个报告新建', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'feature-env-race-'));
    try {
      const host = await makeHost(base);
      const archive = await writeArchive(base, 'sample-1.0.0.tgz', featureEntries({
        name: '@user/sample', version: '1.0.0', dependencies: { '@agentdevjs/core': '^0.1.0' },
      }));
      const envRoot = path.join(base, 'runtime-envs');
      const plan = planFor([{
        package: '@user/sample', version: '1.0.0',
        archivePath: archive.archivePath, archiveDigest: archive.archiveDigest,
      }]);
      const results = await Promise.all([
        provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot }),
        provisionRuntimeEnvironment({ plan, root: envRoot, projectRoot: host.hostRoot }),
      ]);
      assert.equal(results[0].environmentDir, results[1].environmentDir);
      assert.equal(results.filter((item) => item.installed).length, 1);
      const envDir = results[0].environmentDir;
      assert.match(await readFile(path.join(envDir, 'node_modules', '@user', 'sample', 'package.json'), 'utf8'), /@user\/sample/);
      const leftovers = (await readdirOrEmpty(path.dirname(envDir))).filter((name) => name.includes('.staging-'));
      assert.deepEqual(leftovers, [], '落位失败方的临时目录必须清理');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

async function readdirOrEmpty(dir) {
  return readdir(dir).catch(() => []);
}
