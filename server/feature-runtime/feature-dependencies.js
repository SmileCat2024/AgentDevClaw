/**
 * feature-dependencies.js — 插件运行时依赖契约（Feature 运行时环境不调用包管理器）
 *
 * 运行期插件能解析的依赖只有两类：
 * 1. 宿主提供的 @agentdevjs/* 包 —— 环境里以目录链接指向 Claw 自己
 *    node_modules 的那一份，与宿主共享同一模块实例；
 * 2. 插件包自带的依赖（构建期 bundle，或用 bundledDependencies 随 tgz 携带）
 *    —— 文件就在插件包目录内的 node_modules/ 下。
 *
 * 其余声明一律拒绝：环境制备不执行任何安装，声明了也解析不到。与其让它在
 * 运行时以 ERR_MODULE_NOT_FOUND 炸，不如在制备阶段明确报错并给出改法。
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'fs';
import path from 'path';

import { PROJECT_ROOT } from '../shared/constants.js';

export const HOST_PACKAGE_PREFIX = '@agentdevjs/';

/**
 * 解析宿主携带的 @agentdevjs/* 包（name → { dir, realDir, version }）。
 * 宿主安装缺 @agentdevjs 目录或包声明损坏时直接抛错：这是宿主安装损坏，
 * 不属于可以降级处理的场景。
 */
export function resolveHostPackages(projectRoot = PROJECT_ROOT) {
  const scopeDir = path.join(projectRoot, 'node_modules', '@agentdevjs');
  if (!existsSync(scopeDir)) {
    throw new Error(`宿主安装缺少 node_modules/@agentdevjs 目录（${scopeDir}），无法为插件提供 @agentdevjs/* 共享依赖。`);
  }
  const packages = new Map();
  for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const dir = path.join(scopeDir, entry.name);
    const packageJsonPath = path.join(dir, 'package.json');
    if (!existsSync(packageJsonPath)) continue; // 非包目录（杂项文件/残留）不参与
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    } catch (error) {
      throw new Error(`宿主携带的 ${entry.name} package.json 不可解析：${error instanceof Error ? error.message : error}`, { cause: error });
    }
    const name = typeof pkg?.name === 'string' && pkg.name.trim() ? pkg.name.trim() : '';
    if (name !== `${HOST_PACKAGE_PREFIX}${entry.name}`) {
      throw new Error(`宿主携带的 node_modules/@agentdevjs/${entry.name} 包名不符（实为 ${name || '(空)'}），宿主安装可能损坏。`);
    }
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    if (!version) throw new Error(`宿主携带的 ${name} 缺少 version 声明，宿主安装可能损坏。`);
    packages.set(name, { dir, realDir: realpathSync(dir), version });
  }
  if (packages.size === 0) {
    throw new Error(`宿主 node_modules/@agentdevjs 目录为空（${scopeDir}），宿主安装可能损坏。`);
  }
  return packages;
}

// ── semver 版本范围判断（只用于声明校验，不追求 npm 全量语法）──────────
//
// 宿主版本与插件声明的范围匹配与否决定插件能否加载。只支持常见写法：
// 精确版本、^、~、比较符、x 范围、空格 AND、|| OR、连字符范围。无法解析的
// 写法按不满足处理（由调用方报出原始声明，让作者修正），不静默放过。

function parseVersion(raw) {
  const match = /^v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(raw || '').trim());
  if (!match) return null;
  const part = (value) => {
    if (value === undefined || value === 'x' || value === 'X' || value === '*') return undefined;
    return /^\d+$/.test(value) ? Number(value) : null;
  };
  const major = part(match[1]);
  const minor = part(match[2]);
  const patch = part(match[3]);
  if (major === null || minor === null || patch === null) return null;
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split('.') : [],
    partial: minor === undefined || patch === undefined,
  };
}

function compareVersions(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    const diff = (left[key] || 0) - (right[key] || 0);
    if (diff !== 0) return diff;
  }
  const leftPre = left.prerelease || [];
  const rightPre = right.prerelease || [];
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;
  for (let index = 0; index < Math.max(leftPre.length, rightPre.length); index += 1) {
    const a = leftPre[index];
    const b = rightPre[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
      if (Number(a) !== Number(b)) return Number(a) - Number(b);
      continue;
    }
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

function concrete(version) {
  return {
    major: version.major || 0,
    minor: version.minor ?? 0,
    patch: version.patch ?? 0,
    prerelease: version.prerelease || [],
  };
}

/** 单个比较单元 → 谓词数组（全部满足才算该单元满足）。无法解析返回 null。 */
function parseComparatorUnit(token) {
  const text = token.trim();
  if (!text || text === '*' || text === 'x' || text === 'X') return [];
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(text);
  if (!match) return null;
  const operator = match[1] || '';
  const version = parseVersion(match[2]);
  if (!version) return null;
  if (!operator && version.partial) {
    // 部分版本号的裸写法（1 / 1.2 / 1.2.x）= x 范围
    const lower = concrete(version);
    if (version.minor === undefined) {
      return [(candidate) => candidate.major === lower.major];
    }
    return [(candidate) => candidate.major === lower.major && candidate.minor === lower.minor];
  }
  const lower = concrete(version);
  if (operator === '^') {
    let upper;
    if (lower.major > 0 || version.minor === undefined) {
      upper = { major: lower.major + 1, minor: 0, patch: 0, prerelease: [] };
    } else if (lower.minor > 0 || version.patch === undefined) {
      upper = { major: 0, minor: lower.minor + 1, patch: 0, prerelease: [] };
    } else {
      upper = { major: 0, minor: 0, patch: lower.patch + 1, prerelease: [] };
    }
    return [(candidate) => compareVersions(candidate, lower) >= 0 && compareVersions(candidate, upper) < 0];
  }
  if (operator === '~') {
    const upper = version.minor === undefined
      ? { major: lower.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: lower.major, minor: lower.minor + 1, patch: 0, prerelease: [] };
    return [(candidate) => compareVersions(candidate, lower) >= 0 && compareVersions(candidate, upper) < 0];
  }
  // 比较符：作用于补齐后的下界版本（>=1.2 视作 >=1.2.0）
  if (operator === '>=') return [(candidate) => compareVersions(candidate, lower) >= 0];
  if (operator === '>') return [(candidate) => compareVersions(candidate, lower) > 0];
  if (operator === '<=') return [(candidate) => compareVersions(candidate, lower) <= 0];
  if (operator === '<') return [(candidate) => compareVersions(candidate, lower) < 0];
  // 精确版本 / '='
  return [(candidate) => compareVersions(candidate, lower) === 0];
}

function parseComparatorSet(text) {
  const normalized = text.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
  const hyphen = /^(.+?)\s+-\s+(.+)$/.exec(normalized);
  if (hyphen) {
    const lower = parseVersion(hyphen[1]);
    const upper = parseVersion(hyphen[2]);
    if (!lower || !upper) return null;
    const lowerBound = concrete(lower);
    const upperBound = concrete(upper);
    return [
      (candidate) => compareVersions(candidate, lowerBound) >= 0,
      (candidate) => compareVersions(candidate, upperBound) <= 0,
    ];
  }
  const predicates = [];
  for (const token of normalized.split(/\s+/).filter(Boolean)) {
    const unit = parseComparatorUnit(token);
    if (unit === null) return null;
    predicates.push(...unit);
  }
  return predicates;
}

/**
 * 判断版本是否满足范围（版本或范围无法解析时返回 false）。
 * @param {string} version 具体版本号（如宿主包版本 0.1.1）
 * @param {string} range 插件声明的范围（如 ^0.1.1）
 */
export function satisfiesSemverRange(version, range) {
  const candidate = parseVersion(version);
  if (!candidate || candidate.partial) return false;
  const rawRange = String(range ?? '').trim();
  if (!rawRange) return false;
  for (const branch of rawRange.split('||')) {
    const predicates = parseComparatorSet(branch);
    if (predicates === null) continue;
    if (predicates.every((predicate) => predicate(candidate))) return true;
  }
  return false;
}

/**
 * 校验插件包的运行时依赖声明。
 *
 * @param {object} pkg 插件包 package.json
 * @param {{ hostPackages: Map<string, { version: string }>, bundledVersions?: Map<string, string> }} context
 *   bundledVersions：插件包内自带的 node_modules 里各依赖的版本（name → version）
 * @returns {string[]} 违规说明；空数组 = 合规
 */
export function validateFeatureRuntimeDependencies(pkg, { hostPackages, bundledVersions = new Map(), bundledHostPackages = [] } = {}) {
  const problems = [];
  // 宿主命名空间的包由宿主统一提供并链接；插件包内自带的 @agentdevjs/* 会因
  // 更近的 node_modules 被 Node 优先解析，绕过共享并形成第二份模块实例。
  const hostBundled = new Set();
  for (const name of [...bundledVersions.keys(), ...bundledHostPackages]) {
    if (String(name).startsWith(HOST_PACKAGE_PREFIX) || hostPackages?.has(name)) hostBundled.add(name);
  }
  for (const name of [...hostBundled].sort()) {
    problems.push(`${name} 被打进插件包：${HOST_PACKAGE_PREFIX}* 由宿主统一提供并以链接共享，不能随插件 tgz 分发（会形成第二份模块实例）`);
  }
  const describe = (field, name, range) => `${field}.${name}${range ? `@${range}` : ''}`;
  const checkField = (field, { allowBundled }) => {
    const declared = pkg?.[field];
    if (!declared || typeof declared !== 'object' || Array.isArray(declared)) return;
    for (const [name, rawRange] of Object.entries(declared)) {
      const range = typeof rawRange === 'string' ? rawRange.trim() : String(rawRange ?? '').trim();
      const host = hostPackages?.get(name);
      if (host) {
        if (!range || !satisfiesSemverRange(host.version, range)) {
          problems.push(`${describe(field, name, range || '(未声明范围)')} 与宿主提供的 ${name}@${host.version} 不兼容`);
        }
        continue;
      }
      if (allowBundled && bundledVersions.has(name)) {
        const bundledVersion = bundledVersions.get(name);
        if (!range || !satisfiesSemverRange(bundledVersion, range)) {
          problems.push(`${describe(field, name, range || '(未声明范围)')} 与插件包内自带的 ${name}@${bundledVersion} 不兼容`);
        }
        continue;
      }
      if (field === 'peerDependencies') {
        problems.push(`${describe(field, name, range)} 无法满足：插件 peer 依赖只能是宿主提供的 @agentdevjs/* 包，当前宿主未提供 ${name}`);
      } else {
        problems.push(
          `${describe(field, name, range)} 无法满足：Feature 运行时环境不执行安装，只解析宿主提供的 @agentdevjs/* 包`
          + `与插件包内自带的依赖；请把 ${name} 打进插件包（构建期 bundle，或用 bundledDependencies 随 tgz 携带）`,
        );
      }
    }
  };
  checkField('dependencies', { allowBundled: true });
  checkField('optionalDependencies', { allowBundled: true });
  checkField('peerDependencies', { allowBundled: false });
  return problems;
}

/**
 * 插件包自带的 node_modules 清单（从 tgz 条目名提取 name → version）。
 * 只认 package/node_modules/<name>/package.json 形态。
 */
/**
 * 扫描 tgz 任意层级的 node_modules/@agentdevjs/<包>/package.json：即使用户把宿主包
 * 嵌在别的自带依赖里，也会被 Node 解析到，必须一并识别并拒绝。
 */
export function collectBundledHostPackages(tarEntries) {
  const names = new Set();
  for (const entry of tarEntries) {
    const match = /(?:^|\/)node_modules\/(@agentdevjs\/[^/]+)\/package\.json$/.exec(entry.name);
    if (match) names.add(match[1]);
  }
  return [...names];
}

export function collectBundledVersions(tarEntries) {
  const versions = new Map();
  for (const entry of tarEntries) {
    const match = /^package\/node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(entry.name);
    if (!match) continue;
    let pkg;
    try {
      pkg = JSON.parse(entry.data.toString('utf8'));
    } catch { continue; }
    const name = typeof pkg?.name === 'string' ? pkg.name.trim() : '';
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    if (name && version) versions.set(name, version);
  }
  return versions;
}
