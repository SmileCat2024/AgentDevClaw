/**
 * provisioner.js — Feature 运行时环境制备（纯本地文件操作，不调用包管理器）
 *
 * 环境是内容寻址目录：runtime-envs/<agentId>/<hash>/
 *   node_modules/<plugin package>/       插件自身文件（仓库 tgz 解包，strip package/）
 *   node_modules/@agentdevjs/<package>   目录链接 → 宿主 node_modules 里的那一份
 *   package.json                         最小清单（type: module）
 *   runtime-lock.json                    就绪标记 + 特征依赖声明（lock 存在且可复用 = 环境完整）
 *   agent-source/                        standalone agent 源码拷贝
 *
 * 规则（见 feature-dependencies.js）：
 * - 插件运行时依赖只能是宿主提供的 @agentdevjs/* 包，或插件包内自带的依赖；
 *   其余声明在制备阶段直接拒绝——运行期没有任何安装步骤能补上它们。
 * - 宿主 node_modules/@agentdevjs 里已有的包由宿主统一提供：装配计划里同名的
 *   条目解析到宿主那一份（版本必须一致），不从仓库 tgz 解包，避免与宿主形成
 *   两份模块实例。
 * - 宿主包以目录链接暴露，Node 跟随真实路径解析，与宿主加载到同一模块实例；
 *   因此应用升级不需要重建环境，hash 只由插件包坐标与 archiveDigest 决定。
 * - 环境先在临时目录构建，完成后整体重命名落位；并发进程同时构建同一 hash
 *   时以先落位者为准，落败方丢弃临时目录。
 */

import crypto from 'crypto';
import path from 'path';
import process from 'process';
import { existsSync, promises as fs } from 'fs';

import { AGENT_RUNTIME_ENVS_ROOT, PROJECT_ROOT } from '../shared/constants.js';
import { gunzipBufferToBuffer, parseTarBuffer, untarBufferToDir } from '../shared/tgz-archive.js';
import {
  HOST_PACKAGE_PREFIX,
  collectBundledHostPackages,
  collectBundledVersions,
  resolveHostPackages,
  satisfiesSemverRange,
  validateFeatureRuntimeDependencies,
} from './feature-dependencies.js';

/**
 * 环境布局版本：hash 输入与 runtime-lock.json 共用。改变环境内容形态（链接方式、
 * 目录结构、lock 字段语义）时递增，旧环境因 hash 变化自然废弃，不做兼容读取。
 */
const RUNTIME_ENVIRONMENT_FORMAT = 2;

/**
 * 装配计划里的 repository feature 条目（按包名去重、排序）。
 * 多 feature 包（manifest.features[]）在 plan 里占多条，它们共享同一个包与
 * 存档；同包出现不同版本/存档属于计划自相矛盾，直接报错。
 */
function repositoryFeatureEntries(plan) {
  const byPackage = new Map();
  for (const feature of plan.features || []) {
    if (feature.resolvedFrom !== 'repository') continue;
    const packageName = String(feature.package || '').trim();
    if (!packageName) throw new Error('Runtime plan 的 repository feature 缺少 package。');
    const entry = {
      package: packageName,
      version: String(feature.version || '').trim(),
      archivePath: feature.archivePath ? path.resolve(feature.archivePath) : '',
      archiveDigest: String(feature.archiveDigest || '').trim(),
    };
    const existing = byPackage.get(packageName);
    if (existing) {
      if (existing.version !== entry.version || existing.archivePath !== entry.archivePath || existing.archiveDigest !== entry.archiveDigest) {
        throw new Error(`Runtime plan 中 ${packageName} 出现互相冲突的仓库条目；同一环境只能装配一个版本。`);
      }
      continue;
    }
    byPackage.set(packageName, entry);
  }
  return [...byPackage.values()].sort((left, right) => left.package.localeCompare(right.package));
}

export function computeRuntimeDependencyHash(plan) {
  const payload = {
    format: RUNTIME_ENVIRONMENT_FORMAT,
    dependencies: repositoryFeatureEntries(plan).map((entry) => ({
      package: entry.package,
      version: entry.version,
      archiveDigest: entry.archiveDigest,
    })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

export function getRuntimeEnvironmentRoot(agentId, dependencyHash, root = AGENT_RUNTIME_ENVS_ROOT) {
  const safeId = String(agentId || 'agent').trim().replace(/[^a-zA-Z0-9_-]+/g, '-') || 'agent';
  return path.join(root, safeId, dependencyHash);
}

/**
 * 拷贝 standalone Agent 源码（source override Feature 不走环境，直接从源码
 * 工程加载以保留 Studio 重载语义）。返回相对 environmentDir 的入口路径；
 * 追加挂载场景 plan.agent.entry 缺失时返回 null。
 */
async function provisionAgentSource(plan, environmentDir) {
  if (!plan.agent.entry) return { relativeEntry: null, copied: false };
  const agentRoot = path.resolve(plan.agent.root || path.dirname(plan.agent.entry));
  const relativeEntry = path.relative(agentRoot, plan.agent.entry);
  if (relativeEntry.startsWith('..') || path.isAbsolute(relativeEntry)) {
    throw new Error(`Agent entry 必须位于 Agent 项目目录内：${plan.agent.entry}`);
  }
  const targetRoot = path.join(environmentDir, 'agent-source');
  await fs.rm(targetRoot, { recursive: true, force: true });
  await fs.cp(agentRoot, targetRoot, {
    recursive: true,
    filter: (source) => {
      const name = path.basename(source);
      return name !== 'node_modules' && name !== '.agent-studio' && name !== '.git';
    },
  });
  return { relativeEntry: relativeEntry.split(path.sep).join('/'), copied: true };
}

async function readLock(environmentDir) {
  return fs.readFile(path.join(environmentDir, 'runtime-lock.json'), 'utf8')
    .then((text) => JSON.parse(text))
    .catch(() => null);
}

/**
 * 锁定环境声明过、由宿主满足的运行时依赖（name → range）逐个对照当前宿主
 * 版本。应用升级后宿主版本变化，不兼容在此明确报错——不再靠环境重建兜底，
 * 因为链接指向的就是宿主当前那一份。
 */
function assertLockedRuntimeDependencies(lock, hostPackages) {
  for (const feature of lock?.features || []) {
    for (const [name, range] of Object.entries(feature?.hostDependencies || {})) {
      const host = hostPackages.get(name);
      if (!host) {
        throw new Error(`插件包 ${feature.package}@${feature.version} 依赖 ${name}${range ? `@${range}` : ''}，但当前宿主不提供该包。`);
      }
      if (!range || !satisfiesSemverRange(host.version, range)) {
        throw new Error(
          `插件包 ${feature.package}@${feature.version} 声明 ${name}@${range || '(未声明范围)'}，`
          + `与当前宿主提供的 ${name}@${host.version} 不兼容。`,
        );
      }
    }
  }
}

/** 环境结构是否完整可用：lock 匹配、插件文件在位、宿主链接指向当前宿主包。 */
async function environmentReusable(environmentDir, lock, dependencyHash, hostPackages) {
  if (!lock || lock.schemaVersion !== RUNTIME_ENVIRONMENT_FORMAT || lock.dependencyHash !== dependencyHash) return false;
  const nodeModulesDir = path.join(environmentDir, 'node_modules');
  if (!existsSync(nodeModulesDir)) return false;
  for (const feature of lock.features || []) {
    const packageJsonPath = path.join(nodeModulesDir, ...String(feature.package || '').split('/'), 'package.json');
    if (!existsSync(packageJsonPath)) return false;
  }
  const hostScopeDir = path.join(nodeModulesDir, '@agentdevjs');
  const linkedNames = await fs.readdir(hostScopeDir).catch(() => null);
  if (!linkedNames) return false;
  const expectedNames = [...hostPackages.keys()].map((name) => name.slice(HOST_PACKAGE_PREFIX.length)).sort();
  if (JSON.stringify([...linkedNames].sort()) !== JSON.stringify(expectedNames)) return false;
  for (const [name, host] of hostPackages) {
    const linkPath = path.join(hostScopeDir, name.slice(HOST_PACKAGE_PREFIX.length));
    const resolved = await fs.realpath(linkPath).catch(() => null);
    if (!resolved || resolved !== host.realDir) return false;
  }
  return true;
}

/** 解包一个插件包到 staging 的 node_modules，校验包身份与运行时依赖。 */
async function unpackRepositoryFeature(entry, stagingDir, hostPackages) {
  const label = `${entry.package}@${entry.version}`;
  if (!entry.archiveDigest) throw new Error(`仓库 Feature ${label} 缺少 archiveDigest，无法校验存档完整性。`);
  if (!entry.archivePath || !existsSync(entry.archivePath)) {
    throw new Error(`仓库 Feature ${label} 的存档不存在：${entry.archivePath || '(未声明路径)'}`);
  }
  const raw = await fs.readFile(entry.archivePath);
  const digest = `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
  if (digest !== entry.archiveDigest) {
    throw new Error(`仓库 Feature ${label} 的存档内容与摘要不一致（期望 ${entry.archiveDigest}，实际 ${digest}）：${entry.archivePath}`);
  }
  let tarBuffer;
  try {
    tarBuffer = await gunzipBufferToBuffer(raw);
  } catch (error) {
    throw new Error(`仓库 Feature ${label} 不是有效的 gzip 存档：${error instanceof Error ? error.message : error}`, { cause: error });
  }
  const tarEntries = parseTarBuffer(tarBuffer);
  const packageJsonEntry = tarEntries.find((item) => item.name === 'package/package.json');
  if (!packageJsonEntry) throw new Error(`仓库 Feature ${label} 缺少 package/package.json。`);
  let pkg;
  try {
    pkg = JSON.parse(packageJsonEntry.data.toString('utf8'));
  } catch (error) {
    throw new Error(`仓库 Feature ${label} 的 package/package.json 不可解析：${error instanceof Error ? error.message : error}`, { cause: error });
  }
  if (pkg?.name !== entry.package || pkg?.version !== entry.version) {
    throw new Error(`仓库 Feature 存档的 package.json（${pkg?.name}@${pkg?.version}）与装配声明（${label}）不一致。`);
  }
  const bundledVersions = collectBundledVersions(tarEntries);
  const problems = validateFeatureRuntimeDependencies(pkg, {
    hostPackages,
    bundledVersions,
    bundledHostPackages: collectBundledHostPackages(tarEntries),
  });
  if (problems.length > 0) {
    throw new Error(`插件包 ${label} 的运行时依赖不合规：\n- ${problems.join('\n- ')}`);
  }
  const targetDir = path.join(stagingDir, 'node_modules', ...entry.package.split('/'));
  await fs.mkdir(path.dirname(targetDir), { recursive: true });
  await untarBufferToDir(tarBuffer, targetDir, { prefix: 'package/', strip: 1 });
  const hostDependencies = {};
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, range] of Object.entries(pkg?.[field] || {})) {
      if (hostPackages.has(name)) hostDependencies[name] = String(range ?? '').trim();
    }
  }
  return { package: entry.package, version: entry.version, archiveDigest: entry.archiveDigest, hostOwned: false, hostDependencies };
}

/**
 * 把 staging 目录整体重命名到内容寻址位置。目标已存在时：可复用（并发进程先
 * 落位成功）则以对方为准并丢弃 staging；不可复用（旧的不完整残留）则清掉重试。
 */
async function promoteStagingDir(stagingDir, environmentDir, dependencyHash, hostPackages) {
  await fs.mkdir(path.dirname(environmentDir), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.rename(stagingDir, environmentDir);
      return true;
    } catch (error) {
      const existingLock = await readLock(environmentDir);
      if (await environmentReusable(environmentDir, existingLock, dependencyHash, hostPackages)) {
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        return false;
      }
      if (attempt === 0) {
        await fs.rm(environmentDir, { recursive: true, force: true });
        continue;
      }
      throw error;
    }
  }
  return false;
}

/**
 * Prepare a content-addressed node_modules environment for repository Features.
 * Development source overrides are deliberately not copied or installed: they are
 * loaded from their source project so Studio retains reload semantics.
 */
export async function provisionRuntimeEnvironment({ plan, root, projectRoot = PROJECT_ROOT } = {}) {
  if (!plan?.agent?.id) throw new Error('Runtime plan 缺少 agent.id。');
  const dependencyHash = computeRuntimeDependencyHash(plan);
  const environmentDir = getRuntimeEnvironmentRoot(plan.agent.id, dependencyHash, root);
  const hostPackages = resolveHostPackages(projectRoot);
  const entries = repositoryFeatureEntries(plan);
  const dependencyNames = entries.map((entry) => entry.package);

  const existingLock = await readLock(environmentDir);
  if (await environmentReusable(environmentDir, existingLock, dependencyHash, hostPackages)) {
    assertLockedRuntimeDependencies(existingLock, hostPackages);
    const agentSource = await provisionAgentSource(plan, environmentDir);
    return {
      environmentDir,
      dependencyHash,
      installed: false,
      dependencies: dependencyNames,
      agentEntry: agentSource.relativeEntry ? path.join(environmentDir, 'agent-source', agentSource.relativeEntry) : null,
      agentCopied: agentSource.copied,
    };
  }

  const stagingDir = `${environmentDir}.staging-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fs.rm(stagingDir, { recursive: true, force: true });
  await fs.mkdir(path.join(stagingDir, 'node_modules'), { recursive: true });
  try {
    for (const [name, host] of hostPackages) {
      const linkPath = path.join(stagingDir, 'node_modules', ...name.split('/'));
      await fs.mkdir(path.dirname(linkPath), { recursive: true });
      await fs.symlink(host.dir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    }

    const lockFeatures = [];
    for (const entry of entries) {
      const host = hostPackages.get(entry.package);
      if (host) {
        // 宿主已携带同名 @agentdevjs/* 包：由宿主统一提供，不另解包一份副本
        // （副本会与其第三方依赖、与宿主模块实例形成两份）。
        if (entry.version && host.version !== entry.version) {
          throw new Error(
            `装配要求 ${entry.package}@${entry.version}，但宿主提供的是 ${entry.package}@${host.version}；`
            + '宿主已携带的 @agentdevjs/* 包由宿主统一提供，不支持并行装配其他版本。',
          );
        }
        lockFeatures.push({
          package: entry.package,
          version: host.version,
          archiveDigest: entry.archiveDigest,
          hostOwned: true,
          hostDependencies: {},
        });
        continue;
      }
      lockFeatures.push(await unpackRepositoryFeature(entry, stagingDir, hostPackages));
    }

    await fs.writeFile(path.join(stagingDir, 'package.json'), `${JSON.stringify({
      name: `agentdev-runtime-${plan.agent.id}`.replace(/[^a-zA-Z0-9-]/g, '-'),
      private: true,
      type: 'module',
      version: '0.0.0',
    }, null, 2)}\n`, 'utf8');
    const agentSource = await provisionAgentSource(plan, stagingDir);
    const lock = {
      schemaVersion: RUNTIME_ENVIRONMENT_FORMAT,
      dependencyHash,
      agentId: plan.agent.id,
      features: lockFeatures,
      hostPackages: Object.fromEntries([...hostPackages].map(([name, host]) => [name, host.version])),
    };
    await fs.writeFile(path.join(stagingDir, 'runtime-lock.json'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');

    const promoted = await promoteStagingDir(stagingDir, environmentDir, dependencyHash, hostPackages);
    if (!promoted) {
      const winnerLock = await readLock(environmentDir);
      if (!winnerLock) throw new Error(`环境目录并发落位后缺少 runtime-lock.json：${environmentDir}`);
      assertLockedRuntimeDependencies(winnerLock, hostPackages);
    }
    return {
      environmentDir,
      dependencyHash,
      // 并发落位时落败方复用胜出方建好的环境，不算本次新建
      installed: promoted,
      dependencies: dependencyNames,
      agentEntry: agentSource.relativeEntry ? path.join(environmentDir, 'agent-source', agentSource.relativeEntry) : null,
      agentCopied: agentSource.copied,
    };
  } catch (error) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
