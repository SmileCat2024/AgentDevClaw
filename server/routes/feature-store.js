/**
 * feature-store routes — 插件商店数据面与安装执行面
 *
 * 数据面（GET /api/feature-store/overview）：聚合支撑"给 agent 加插件"面板：
 * - packages：Feature tgz 仓库中可安装的包（仅用户仓库源；官方仓库的包是
 *   官方 agent 静态装配的原料，不进入用户商店货架）
 * - mounts：各商店身份（注册表身份 → 独立 APP 的 agent.js）配置层
 *   并对照 catalog 标记 missing（包或版本已不在仓库）
 * - envReady：身份级装配环境就绪（组合 hash → 环境目录 lock 存在性）
 * - identities：身份清单（identity / agentId / layerId / defaultMounts），前端
 *   据此派生身份表与展示分组，不再各自写死
 * - installing：进行中的安装任务（单飞；关弹窗后台继续的可见性）
 *
 * 身份来源：装配身份注册表（install-service 的 IDENTITY_SCOPES，启动期按
 * metadata `featureMounts` 声明替换式注册，ADR-0045）。本模块全部消费点
 * 现读注册表，不在模块加载期抄常量——那一刻启动汇总还没跑。
 *
 * 执行面（POST install / rebuild）：安装前移——provision 发生在按钮时刻并
 * 即时反馈成败，成功才写 $mount 声明（install-service）。移除/纯声明编辑
 * 仍走 PUT /protoclaw/feature_config/layer（无服务端状态变更，前端直写）。
 */

import { readHookDeclarations } from '@agentdevjs/core';
import { existsSync, readdirSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, join } from 'path';
import {
  catalogRootsWithWorkspaceRepositories,
  isCatalogEntryVisibleTo,
  scanFeatureCatalog,
} from '../feature-runtime/catalog.js';
import { pluginSettingsKey } from '../feature-runtime/plugin-settings.js';
import { buildScopeLayers } from './feature-config.js';
import { discoverAgents } from './agent-discovery.js';
import { AGENTS_ROOT } from '../shared/constants.js';
import { extractFeatureMounts, stripMountDeclarations } from '../shared/feature-mount.js';
import {
  IDENTITY_SCOPES,
  installFeature,
  rebuildEnvironment,
  computeScopeEnvReadiness,
  getInstallState,
  classifyInstallError,
  readGlobalDeclaredMounts,
} from '../feature-runtime/install-service.js';
import { notifyPluginServerDirty } from '../shared/plugin-server-bus.js';
import { createClawLogger } from '../shared/claw-logger.js';

const log = createClawLogger('feature-store');

/**
 * 商店身份清单：现读 install-service 的装配身份注册表（agentId 单一权威），
 * 顺序 = 注册顺序。
 *
 * 不能在模块加载期抄成常量：注册表由宿主启动时按 metadata `featureMounts`
 * 声明替换式重写（ADR-0045），模块加载那一刻启动汇总还没跑，抄到的永远是
 * 默认的两条——第三个 APP 一声明就会漏。
 */
function storeScopes() {
  return Object.entries(IDENTITY_SCOPES).map(([identity, scope]) => ({
    identity,
    agentId: scope.agentId,
  }));
}

// install/rebuild 错误 → HTTP 状态（前端按 body.code 分类呈现）
const INSTALL_ERROR_STATUS = {
  install_busy: 409,
  package_missing: 404,
  npm_unavailable: 503,
  network: 503,
  nothing_to_rebuild: 400,
};

/**
 * agent.js 模块缓存（装配权威的加载入口）。展示元数据不在此重复声明：
 * 工厂实例自身的 name / description 提供（feature 定义即唯一权威）。
 * ADR-0025 后每个商店身份对应独立 APP 的 agent.js；模块路径不写死，由
 * 注册表的 agentId 经名册发现（discoverAgents 的 agentPath）定位——新增
 * 一个声明 `featureMounts` 的 APP 即刻可解析，无需在此登记。
 *
 * 名册覆盖不到的 agentId（无对应 metadata.json）视为身份配置错误，与未注册
 * 身份同口径抛错，由调用方按身份降级。
 *
 * options（测试注入口）：
 *   agentsRoot      名册根目录（缺省 AGENTS_ROOT，与 server.js 同源）
 *   discoverAgentList  名册发现函数替换（缺省 discoverAgents）
 */
const agentModulePromises = new Map();

/** 加载器注入存在时禁用进程级缓存（注入随用例变化，缓存键只有身份）。 */
function hasLoaderInjection(loaderOptions) {
  return Boolean(loaderOptions?.agentsRoot || loaderOptions?.discoverAgentList);
}

async function loadAgentModule(identity, loaderOptions = {}) {
  const { agentsRoot, discoverAgentList = discoverAgents } = loaderOptions;
  const scope = IDENTITY_SCOPES[identity];
  if (!scope) throw new Error(`未知商店身份：${identity}`);
  const load = async () => {
    const agents = await discoverAgentList(agentsRoot || AGENTS_ROOT);
    const entry = (agents || []).find((agent) => agent?.id === scope.agentId);
    if (!entry?.agentPath) {
      throw new Error(`名册中找不到身份 ${identity} 对应的 agent：${scope.agentId}`);
    }
    // Windows 下动态 import 绝对路径必须是 file URL
    return import(pathToFileURL(join(entry.agentPath, 'agent.js')).href);
  };
  // 注入加载器：直接执行，不进也读进程缓存（注入按用例变化）
  if (hasLoaderInjection(loaderOptions)) return load();
  if (!agentModulePromises.has(identity)) {
    agentModulePromises.set(identity, load().catch((error) => {
      agentModulePromises.delete(identity); // 允许下次重试（agent.js 构建损坏时货架置空而非永久卡死）
      throw error;
    }));
  }
  return agentModulePromises.get(identity);
}

/**
 * 官方可选插件表（$mount kind:'builtin' 的装配权威）：各注册身份的 agent.js
 * 的 builtinOptionalFeatures 平表导出，键 = identity，顺序 = 注册顺序。
 *
 * 逐身份容错：某身份 agent.js 不可用或未导出可选表时该身份缺席（其可选表按
 * 空处理），其他身份照常——单点损坏不得让整张官方货架消失。
 * @returns {{ tables: object, failures: string[] }} failures = 加载失败的身份键
 */
async function loadBuiltinTables(options) {
  const tables = {};
  const failures = [];
  for (const { identity } of storeScopes()) {
    try {
      const mod = await loadAgentModule(identity, options);
      tables[identity] = mod.builtinOptionalFeatures || {};
    } catch (error) {
      failures.push(identity);
      log.error('builtin: agent 模块加载失败，该身份可选表按空处理', {
        identity,
        message: error?.message,
      });
    }
  }
  return { tables, failures };
}

/**
 * skill 目录计数：与框架 collectFeatureSkills 同一发现口径（feature 源码
 * 同级 skills/ 下每个含 SKILL.md 的子目录一个 skill）。discover 未从包入口
 * 导出，此处用轻量目录扫描等价计数（仅 frontmatter 非法的极端情况会偏差）。
 */
function countFeatureSkills(instance) {
  const source = typeof instance?.source === 'string' ? instance.source : '';
  if (!source) return 0;
  const filePath = source.startsWith('file://') ? fileURLToPath(source) : source;
  const skillsDir = join(dirname(filePath), 'skills');
  try {
    if (!existsSync(skillsDir)) return 0;
    return readdirSync(skillsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && existsSync(join(skillsDir, entry.name, 'SKILL.md')))
      .length;
  } catch {
    return 0;
  }
}

/**
 * feature 实例的声明面计数（配置视图用，非运行时快照）：
 * - hooks：readHookDeclarations 声明的钩子方法数
 * - tools：同步面 getTools 声明数。异步工具（运行时连接的外部服务器，
 *   如 mcp / websearch）不属于声明面，静态读数为 0 就客观显示 0
 * - skills：源码旁 skills/ 目录计数
 * - commands：getCapabilities 中以 slash 为入口的命令数（与 /protoclaw/commands
 *   的过滤口径一致；skills 也经此注册为 skill.<name> 命令）
 * 单项读取失败按 0/缺省处理，不阻断清单。
 */
export function summarizeInstanceSurface(instance) {
  if (!instance) return null;
  let hooks = 0;
  try {
    hooks = Object.keys(readHookDeclarations(instance)).length;
  } catch { /* 声明读取失败按 0 */ }
  let commands = 0;
  try {
    const caps = instance.getCapabilities?.() || [];
    commands = caps.filter((cap) => {
      const entryPoints = Array.isArray(cap?.entryPoints) && cap.entryPoints.length > 0
        ? cap.entryPoints
        : ['feature'];
      return entryPoints.includes('slash');
    }).length;
  } catch { /* 同上 */ }
  let tools = 0;
  try {
    tools = (instance.getTools?.() || []).length;
  } catch { /* 同上 */ }
  return { hooks, tools, skills: countFeatureSkills(instance), commands };
}

/**
 * 某身份官方底座清单：读 agent.js 的 staticFeatureManifest 导出（ADR-0054），
 * 零 Agent 构造。清单是进程内常量；description / surface 声明面计数经中性
 * ctx 一次性实例化各条目工厂提取并按进程缓存（"feature 定义即唯一权威"保持
 * ——展示元数据来自实例自声明；中性 ctx 使展示面成为静态声明面，不随用户
 * 配置层漂移）。单条提取失败降级为空描述/缺计数，不阻断清单。
 *
 * 加载失败不写缓存（身份名单/构建修复后下次请求自然重试）。注入加载器时
 * 完全不写缓存：注入按用例变化，缓存键只有身份，会把上一用例的夹具带过来。
 */
const baseManifestCache = new Map();

export async function collectBaseFeatures(identity, loaderOptions) {
  const cacheable = !hasLoaderInjection(loaderOptions);
  if (cacheable && baseManifestCache.has(identity)) return baseManifestCache.get(identity);
  const mod = await loadAgentModule(identity, loaderOptions);
  const manifest = mod.staticFeatureManifest;
  if (!Array.isArray(manifest)) {
    throw new Error(`agent 模块未导出 staticFeatureManifest：${identity}`);
  }
  const agentId = IDENTITY_SCOPES[identity]?.agentId || identity;
  const displayCtx = {
    workspaceDir: process.cwd(),
    runtimeIdentity: { agentId, sessionId: '', serverOrigin: '' },
    merged: {},
    config: {},
  };
  const list = manifest.map((entry) => {
    let description = '';
    let surface = null;
    try {
      const instance = entry.create(displayCtx);
      description = typeof instance?.description === 'string' ? instance.description : '';
      surface = summarizeInstanceSurface(instance);
    } catch (error) {
      log.warn('overview: base 条目展示元数据提取失败', {
        identity,
        name: entry?.name,
        message: error?.message,
      });
    }
    return { name: entry?.name, description, surface };
  });
  if (cacheable) baseManifestCache.set(identity, list);
  return list;
}

/**
 * builtin 货架（含声明面计数）：builtinOptionalFeatures 工厂表是进程内
 * 常量，整段合成 + surface 提取按进程缓存一次（原实现每请求对每个工厂
 * 实例化两次）。buildBuiltinShowcase 返回形状被测试锁定，surface 在此层
 * 附加。
 *
 * 缓存只存全量成功的合成结果：任一身份加载失败时本次结果照常返回（货架
 * 不含该身份的可选表），但不落缓存——身份修复后下次请求自然补齐。
 */
let builtinShowcaseCache = null;

async function loadBuiltinShowcase(options) {
  const cacheable = !hasLoaderInjection(options);
  if (cacheable && builtinShowcaseCache) return builtinShowcaseCache;
  const { tables, failures } = await loadBuiltinTables(options);
  const showcase = buildBuiltinShowcase(tables);
  for (const entry of showcase) {
    // 条目的同名声明的首个可用身份决定展示元数据（失败身份不在 tables 内）
    const owner = entry.identities.find((identity) => tables[identity]?.[entry.runtimeName]?.create);
    const spec = owner ? tables[owner][entry.runtimeName] : null;
    if (spec?.create) {
      try {
        entry.surface = summarizeInstanceSurface(spec.create());
      } catch { /* 展示兜底：计数不可用时省略数量行 */ }
    }
  }
  if (cacheable && failures.length === 0) builtinShowcaseCache = showcase;
  return showcase;
}

/**
 * builtinOptionalFeatures → 商店货架（纯函数）。
 * 标题/描述自加载自工厂实例；实例化失败仅列名，不阻断货架。
 */
export function buildBuiltinShowcase(tables) {
  const byName = new Map();
  for (const [identity, table] of Object.entries(tables || {})) {
    for (const [runtimeName, spec] of Object.entries(table || {})) {
      let entry = byName.get(runtimeName);
      if (!entry) {
        let title = runtimeName;
        let description = '';
        try {
          const instance = spec?.create?.();
          title = instance?.name || runtimeName;
          description = instance?.description || '';
        } catch { /* 展示兜底：工厂不可实例化时仅列名 */ }
        entry = { runtimeName, title, description, identities: [] };
        byName.set(runtimeName, entry);
      }
      entry.identities.push(identity);
    }
  }
  return [...byName.values()];
}

/**
 * catalog → 商店包列表（纯函数）：只列用户仓库源；官方仓库的包是官方
 * agent 静态装配的原料，不进入用户商店货架。
 */
export function buildStorePackages(catalog) {
  const packages = [];
  for (const [packageName, versions] of catalog.packages) {
    // 货架来源 = 用户区 + 空间私有区；官方仓库的包是官方 agent 静态装配的原料
    const storeVersions = versions.filter((entry) => entry.source === 'custom' || entry.source === 'workspace');
    if (!storeVersions.length) continue;
    // 按可见范围分组：同包可能既有全局版本、又有某空间私有版本，各成一条
    // 货架项（scopeAgentId = null 表示全局可见，否则只对该空间可见）
    const byScope = new Map();
    for (const entry of storeVersions) {
      const key = entry.scopeAgentId || '';
      const list = byScope.get(key) || [];
      list.push(entry);
      byScope.set(key, list);
    }
    for (const [scopeAgentId, list] of byScope) {
      const head = list[0];
      packages.push({
        package: packageName,
        scopeAgentId: scopeAgentId || null,
        source: list.some((entry) => entry.source === 'workspace') ? 'workspace' : 'custom',
        displayName: head.manifestName || packageName.replace(/^@[^/]+\//, ''),
        description: head.manifestDescription || '',
        versions: list.map((entry) => ({
          version: entry.version,
          digest: entry.archiveDigest,
        })),
      });
    }
  }
  return packages;
}

/**
 * 单身份的 $mount 提取（层文件 → mounts Map），装配清单与可选插件过滤共用。
 * 默认装配源 opt-in 门（ADR-0046 2026-11-19 修订）：未声明 defaultMounts 的
 * 身份视 global 层为纯配置层（$mount 剥离，不再并入该身份的装配清单）。
 * 身份属性实时读注册表（registerIdentityScopes 替换式注册，启动期会刷新）。
 * resolvers 为层清单测试隔离注入口（与 buildScopeLayers 同义）。
 */
async function extractScopeMounts(agentId, resolvers) {
  const acceptDefaults = Object.values(IDENTITY_SCOPES).some(
    (scope) => scope.agentId === agentId && scope.defaultMounts === true,
  );
  const { layers } = buildScopeLayers({ agentId }, resolvers);
  return extractFeatureMounts(
    layers.map(({ id, sparse }) => ({
      id,
      config: id === 'global' && !acceptDefaults ? stripMountDeclarations(sparse) : sparse,
    })),
  );
}

/**
 * 单身份的 $mount 清单：{ [runtimeName]: { package, version, layerId, missing } }
 * options.resolvers（可选）为层清单测试隔离注入口。
 */
export async function collectScopeMounts(agentId, catalog, { resolvers } = {}) {
  const { mounts } = await extractScopeMounts(agentId, resolvers);
  const result = {};
  for (const [runtimeName, mount] of mounts) {
    // builtin（官方可选插件）不走 tgz 仓库，无 missing 概念
    if (mount.kind === 'builtin') {
      result[runtimeName] = { ...mount, missing: false };
      continue;
    }
    const versions = (catalog.packages.get(mount.package) || [])
      .filter((entry) => isCatalogEntryVisibleTo(entry, agentId));
    const matched = versions.find((entry) => entry.version === mount.version);
    const declaredFeatures = Array.isArray(matched?.manifestFeatures) ? matched.manifestFeatures : null;
    const disabled = new Set(mount.disabledFeatures || []);
    result[runtimeName] = {
      ...mount,
      missing: !matched,
      // 多 feature 包（ADR-0052）：界面据此标注「含 N 个 feature」并渲染 feature 级开关
      featureCount: declaredFeatures?.length || 1,
      features: declaredFeatures
        ? declaredFeatures.map((declared) => ({ name: declared.name, disabled: disabled.has(declared.name) }))
        : null,
    };
  }
  return result;
}

/**
 * 默认装配源清单（ADR-0046 2026-11-19 修订）：global 层 $mount，形状与
 * collectScopeMounts 同构（layerId 恒为 'global'）。默认装配无环境概念
 * （provision 延迟到消费身份），不参与 envReady；生效范围 = 声明
 * defaultMounts 的身份集合。
 */
export async function collectGlobalMounts(catalog, resolvers) {
  const { mounts } = readGlobalDeclaredMounts(resolvers);
  const result = {};
  for (const [runtimeName, mount] of mounts) {
    if (mount.kind === 'builtin') {
      result[runtimeName] = { ...mount, missing: false };
      continue;
    }
    // 默认装配源是全局层声明：空间私有包不参与（私有包只能由该空间自己装配）
    const versions = (catalog.packages.get(mount.package) || [])
      .filter((entry) => entry.source !== 'workspace');
    result[runtimeName] = {
      ...mount,
      missing: !versions.some((entry) => entry.version === mount.version),
    };
  }
  return result;
}

/**
 * 某身份未装配的官方可选插件名清单（身份配置页过滤官方 manifest 清单用）。
 * 可选面由 agent.js 的 builtinOptionalFeatures 声明；装配事实在配置层
 * $mount。未注册的身份（不在注册表里的 agentId）返回空——不过滤。
 */
export async function collectUnmountedOptionalNames(agentId, { resolvers } = {}) {
  const scope = storeScopes().find((s) => s.agentId === agentId);
  if (!scope) return [];
  const { tables } = await loadBuiltinTables();
  const builtinNames = Object.keys(tables?.[scope.identity] || {});
  if (!builtinNames.length) return [];
  const { mounts } = await extractScopeMounts(agentId, resolvers);
  return builtinNames.filter((name) => !mounts.has(name));
}

/**
 * 某 agentId 已装配项的配置 manifest 聚合（供 system_feature_manifests 合并）：
 * - extras：已装配 runtimeName 全集（无论有无 settings，前端据此放行白名单过滤）
 * - manifests：有 settings.properties 的项（builtin → 工厂实例 getFeatureManifest；
 *   repository → tgz manifest 的 settings 字段）
 * options（测试注入口）：catalogRoots → scanFeatureCatalog；scopeIdentity →
 * builtin 工厂表的身份键（缺省按注册表现读反查）。
 */
export async function collectScopeMountManifests(agentId, { catalogRoots, scopeIdentity } = {}) {
  const scope = storeScopes().find((s) => s.agentId === agentId);
  const identity = scopeIdentity ?? scope?.identity ?? null;
  const catalog = await scanFeatureCatalog(catalogRootsWithWorkspaceRepositories(catalogRoots, [agentId]));
  const mounts = await collectScopeMounts(agentId, catalog);
  const builtinExtras = Object.keys(mounts);
  // 多 feature 包的配置键是各 feature 名，白名单 extras 需同步展开；先收集再合并，
  // 避免遍历过程中改动 extras（新增项不是 mounts 的键，会取到 undefined 挂载）
  const expandedFeatureNames = [];
  const manifests = [];
  for (const runtimeName of builtinExtras) {
    const mount = mounts[runtimeName];
    try {
      if (mount.kind === 'builtin') {
        if (!identity) continue;
        const spec = (await loadBuiltinTables()).tables?.[identity]?.[runtimeName];
        const instance = spec?.create?.();
        const manifest = typeof instance?.getFeatureManifest === 'function'
          ? instance.getFeatureManifest()
          : null;
        if (manifest?.settings?.properties) {
          manifests.push({ featureName: runtimeName, manifest });
        }
      } else {
        const entry = (catalog.packages.get(mount.package) || [])
          .find((e) => e.version === mount.version && isCatalogEntryVisibleTo(e, agentId));
        if (entry?.pluginSettings) {
          const configKey = pluginSettingsKey(mount.package);
          expandedFeatureNames.push(configKey);
          manifests.push({ featureName: configKey, mountName: runtimeName,
            manifest: { name: entry.manifestName || mount.package, settings: { properties: entry.pluginSettings.properties } } });
          continue;
        }
        // 多 feature 包：每个 feature 的 settings 单独成节，配置键 = feature 名；
        // extras 同步展开，前端白名单按 feature 名放行（装了包 = 可配它的各 feature）
        if (Array.isArray(entry?.manifestFeatures) && entry.manifestFeatures.length > 0) {
          for (const declared of entry.manifestFeatures) {
            if (!expandedFeatureNames.includes(declared.name)) expandedFeatureNames.push(declared.name);
            const settings = entry.manifestFeatureSettings?.[declared.name];
            if (settings && typeof settings === 'object' && settings.properties) {
              manifests.push({ featureName: declared.name, mountName: runtimeName, manifest: { settings } });
            }
          }
          // 包级通用 settings（顶层 properties）在多 feature 包内不单独成节：
          // 每个 feature 的配置由 settings.features[name] 定义，避免一个键对应多个实例
          continue;
        }
        if (entry?.manifestSettings?.properties) {
          manifests.push({ featureName: runtimeName, manifest: { settings: entry.manifestSettings } });
        }
      }
    } catch { /* 单项读取失败不阻断清单 */ }
  }
  return { extras: [...builtinExtras, ...expandedFeatureNames], manifests };
}

/**
 * @param {object} [options] 测试隔离注入口（生产不传）：原样转发给插件设置读取
 *   （resolvers / catalogRoots / findSession），并作为 overview 数据面的注入源：
 *   - catalogRoots      Feature 仓库根（缺省生产两仓 + 各空间私有仓）
 *   - resolvers         配置层清单解析表（缺省生产 scope 注册表）
 *   - environmentRoot   运行时环境根（缺省生产 runtime-envs）
 *   - agentsRoot        预制 agent 名册根（缺省 AGENTS_ROOT）
 *   - discoverAgentList 名册发现函数替换（缺省 discoverAgents）
 */
export function setupFeatureStoreRoutes(app, express, options = {}) {
  const loaderOptions = {
    agentsRoot: options.agentsRoot,
    discoverAgentList: options.discoverAgentList,
  };
  app.get('/protoclaw/plugin_settings', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { readRequestPluginSettings } = await import('../feature-runtime/plugin-settings-context.js');
      const { browser } = await readRequestPluginSettings(req.query.packageName, req.query, options);
      res.json({ settings: browser });
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  });
  app.get('/api/feature-store/overview', async (_req, res) => {
    try {
      const scopes = storeScopes();
      const catalog = await scanFeatureCatalog(catalogRootsWithWorkspaceRepositories(
        options.catalogRoots || null,
        scopes.map((scope) => scope.agentId),
      ));
      // 底座逐身份容错：某身份的 agent.js 加载失败或未导出 staticFeatureManifest
      // 时只让该身份的 base 缺项，其他身份照常、接口仍 200。记录错误：
      // 静默缺项会让前端的身份清单与装配分组无声残缺，无从排查。
      const base = {};
      for (const scope of scopes) {
        try {
          base[scope.identity] = await collectBaseFeatures(scope.identity, loaderOptions);
        } catch (error) {
          log.error('overview: 身份底座收集失败', {
            identity: scope.identity,
            message: error?.message,
            stack: error?.stack,
          });
        }
      }
      // 官方货架自身逐身份容错（见 loadBuiltinShowcase）：单身份损坏时货架
      // 不含它的可选表，其余照常。
      const builtin = await loadBuiltinShowcase(loaderOptions);
      const mounts = {};
      const envReady = {};
      for (const scope of scopes) {
        mounts[scope.identity] = await collectScopeMounts(scope.agentId, catalog, {
          resolvers: options.resolvers,
        });
        envReady[scope.identity] = await computeScopeEnvReadiness(scope.identity, {
          catalogRoots: options.catalogRoots,
          resolvers: options.resolvers,
          environmentRoot: options.environmentRoot,
        });
      }
      // 全局级装配清单（ADR-0046）：插件管理器消费；无 envReady（环境随消费身份）
      mounts.global = await collectGlobalMounts(catalog, options.resolvers);
      // 身份清单（注册表现读）：前端据此派生身份表与展示分组，不再各自写死。
      // layerId 一并下发（注册表条目自带）：前端按它定位该身份的配置层，
      // 缺省时前端只能退化为 'agent'，与注册表声明的层不一致。
      const identities = scopes.map((scope) => {
        const entry = IDENTITY_SCOPES[scope.identity];
        return {
          identity: scope.identity,
          agentId: scope.agentId,
          layerId: entry?.layerId || 'agent',
          defaultMounts: entry?.defaultMounts === true,
        };
      });
      res.json({
        builtin, base, packages: buildStorePackages(catalog), mounts, envReady, identities,
        installing: getInstallState(),
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // 安装（provision + 成功才写声明）。同步等待：provision 首次可能数十秒
  // （联网拉传递依赖），桌面本地服务长连接可靠；进度流留待使用反馈再评估。
  // enabled:false = 禁用装配（只写声明不 provision；三态处置 API 面，暂无 UI）。
  app.post('/api/feature-store/install', express.json(), async (req, res) => {
    const { identity, packageName, version, enabled } = req.body || {};
    try {
      const result = await installFeature({ identity, packageName, version, enabled });
      // 装配变化改变数据面挂载集合（global/身份装配、版本升级），成功后自动重建
      notifyPluginServerDirty(`安装 ${packageName}@${version} → ${identity}`);
      res.json({ ok: true, ...result });
    } catch (error) {
      const { code, message } = classifyInstallError(error);
      res.status(INSTALL_ERROR_STATUS[code] || 500).json({ error: message, code });
    }
  });

  // 重建身份现有声明组合的环境（环境缺失/损坏的显式修复入口）
  app.post('/api/feature-store/rebuild', express.json(), async (req, res) => {
    const { identity } = req.body || {};
    try {
      const result = await rebuildEnvironment({ identity });
      res.json({ ok: true, ...result });
    } catch (error) {
      const { code, message } = classifyInstallError(error);
      res.status(INSTALL_ERROR_STATUS[code] || 500).json({ error: message, code });
    }
  });
}
