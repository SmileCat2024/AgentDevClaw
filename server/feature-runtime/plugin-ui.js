/**
 * plugin-ui.js — 插件 UI 面声明合成（ADR-0045 P1 / ADR-0046 可见性合成）
 *
 * 权威链（ADR-0046 决策 2，2026-11-19 修订）：装配层级 = 可见性层级，
 * manifest 的 ui.panels scope 只是作者给的装配建议，不参与可见性裁决：
 *   - 面板可见范围 = 装配它的身份集合（when.agentIds）；默认装配源
 *     （global 层 $mount）按 opt-in 展开为声明 defaultMounts 的身份集合。
 *   - 未装配：面板不下发（含作者标注 scope=global 的面板——导入不等于
 *     可用，与 ADR-0045 决策 5 的旧语义相反，经 0046 修订）。
 *
 * 资产就绪检查：版本目录内 .digest 存在才下发（tgz 手工拷入仓库但未走
 * 导入链路解出 client/ 的包不下发，避免面板按钮指向 404 资产）。
 *
 * 版本选择钉装配版本：每个身份按自己的**有效装配**取版本（与工具面同口径，
 * `readEffectiveMounts` 合并 global 层 + 身份层），catalog 中存在更高版本
 * 不跟随——版本策略为精确钉版 + 显式升级（ADR-0046 决策 5）。同一 panelId
 * 因此可以下发多条声明：按「包 + 版本 + 来源」分组，各条的 when.agentIds
 * 互不重叠（前端注册表按 (panelId, 工作空间) 维度登记，ADR-0052 §10 修订）。
 * 一个身份对同一包解析出多个生效装配（同包挂两个装配名且版本不同）时无法
 * 确定实现版本，该身份的面板整体不下发并告警——歧义不猜。
 *
 * 同面板 id 被多个包提供：按身份先到先得 + warning（只有被同一身份同时装配
 * 才算冲突；不同身份各用各的实现）。
 */

import { existsSync } from 'fs';
import path from 'path';

import { catalogRootsWithWorkspaceRepositories, isCatalogEntryVisibleTo, scanFeatureCatalog } from './catalog.js';
import { IDENTITY_SCOPES, readDeclaredMounts, readGlobalDeclaredMounts, readEffectiveMounts } from './install-service.js';
import { versionAssetDir, ensureFacetExtracted, clientAssetUrlPath } from './feature-assets.js';

const SCOPE_VALUES = new Set(['global', 'assembly']);

// 归属级别（ADR-0059）：binding = { level, pin }，回答「实例属于谁」——
// 与 ui.panels[].scope（装配建议，回答「哪里能用」）是两个维度，字段名因此不能沿用 scope。
//   - { level: 'workspace' }                 工作空间级：每个工作空间一个实例，与对话无关
//   - { level: 'conversation' }              对话级、跟随：只留当前对话的实例（pin 缺省 false）
//   - { level: 'conversation', pin: true }   对话级、可固定：被固定的对话各留一个实例
// 不写即未声明，按「对话级、跟随」对待；global 是预留档（ADR-0059 §8），暂不开放声明。
const BINDING_LEVELS = new Set(['workspace', 'conversation']);

/** 归一化面板归属声明：未声明返回 { binding: null }（输出不含 binding 键），非法返回 { error }。 */
function normalizePanelBinding(raw, packageName, version, panelId) {
  if (raw == null) return { binding: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `${packageName}@${version} 面板 ${panelId} binding 非法（须为对象，声明 { level, pin }）` };
  }
  const level = typeof raw.level === 'string' ? raw.level.trim() : '';
  if (level === 'global') {
    return { error: `${packageName}@${version} 面板 ${panelId} binding level 非法（global 暂不开放，允许 workspace/conversation）` };
  }
  if (!BINDING_LEVELS.has(level)) {
    return { error: `${packageName}@${version} 面板 ${panelId} binding level 非法（${level || '缺 level'}，允许 workspace/conversation）` };
  }
  // pin 只在对话级有意义（可固定是对话级的形态）；工作空间级没有固定概念，写了也忽略
  if (raw.pin !== undefined && typeof raw.pin !== 'boolean') {
    return { error: `${packageName}@${version} 面板 ${panelId} binding pin 非法（须为布尔值）` };
  }
  return { binding: { level, pin: level === 'conversation' ? raw.pin === true : false } };
}

/** 宽容提取 manifest 面板声明；非法项返回 { error }（调用方收集 warning）。 */
function normalizePanelDeclaration(raw, packageName, version) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `${packageName}@${version} ui.panels 项不是对象` };
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const entry = typeof raw.entry === 'string' ? raw.entry.trim() : '';
  if (!id) return { error: `${packageName}@${version} ui.panels 项缺 id` };
  if (!entry || entry.includes('..')) return { error: `${packageName}@${version} 面板 ${id} 缺 entry 或 entry 含非法段` };
  const scope = typeof raw.scope === 'string' && raw.scope.trim() !== '' ? raw.scope.trim() : 'assembly';
  if (!SCOPE_VALUES.has(scope)) {
    return { error: `${packageName}@${version} 面板 ${id} scope 非法（${scope}，允许 global/assembly）` };
  }
  const { binding, error: bindingError } = normalizePanelBinding(raw.binding, packageName, version, id);
  if (bindingError) return { error: bindingError };
  const label = raw.label && typeof raw.label === 'object' && !Array.isArray(raw.label) ? raw.label : null;
  const description = raw.description && typeof raw.description === 'object' && !Array.isArray(raw.description) ? raw.description : null;
  const icon = typeof raw.icon === 'string' ? raw.icon : '';
  const order = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : null;
  const react = raw.react === 'shared' ? 'shared' : 'bundled';
  const isolation = raw.isolation === 'shadow' ? 'shadow' : 'legacy';
  const surfaces = Array.isArray(raw.when?.surfaces)
    ? raw.when.surfaces.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : null;
  return {
    panel: {
      id,
      pluginId: typeof raw.pluginId === 'string' && raw.pluginId.trim() !== '' ? raw.pluginId.trim() : id,
      entry,
      scope,
      ...(label ? { label } : {}),
      ...(description ? { description } : {}),
      ...(icon ? { icon } : {}),
      ...(order !== null ? { order } : {}),
      react,
      isolation,
      // 未声明不产出 binding 键：存量包的解析结果与引入前逐字段一致
      ...(binding ? { binding } : {}),
      ...(surfaces ? { surfaces } : {}),
    },
  };
}

/**
 * 读取全部装配事实（默认装配源展开 + 各身份 agent 层）：Map<packageName,
 * Array<{ identity, agentId, version, layerId }>>。
 *
 * 默认装配源（global 层 $mount，ADR-0046 2026-11-19 修订）按 opt-in 展开：
 * 对每个声明 defaultMounts 的身份各记一条（layerId 'global'），不再产出
 * "处处可见"的无主条目——面板/数据面的生效范围 = 声明 opt-in 的身份集合。
 * builtin 挂载无包坐标，不参与（UI 面只能来自仓库包）。
 * 导出供 plugin-server.js（数据面挂载）复用同一装配事实源；UI 面已改为按
 * 身份取有效装配（collectEffectiveIdentityMounts），本函数只剩数据面消费。
 */
export function collectAssemblyFacts(resolvers) {
  const facts = new Map();
  const record = (packageName, fact) => {
    const list = facts.get(packageName) || [];
    list.push(fact);
    facts.set(packageName, list);
  };

  // 身份源：显式注入 resolvers（测试隔离）时以注入的 agentId 集合为准——
  // 未注入的身份不是本次合成的数据源，遍历它只会撞上"未注册的 scope"告警；
  // 未注入时遍历全部注册身份（生产路径）。
  const identityEntries = resolvers
    ? Object.entries(IDENTITY_SCOPES).filter(([, scope]) => resolvers.has(scope.agentId))
    : Object.entries(IDENTITY_SCOPES);

  // 默认装配源：仅对 opt-in 身份展开（enabled:false = 禁用，装配保留、
  // 面板不下发，与身份层同口径）
  const globalMounts = readGlobalDeclaredMounts(resolvers).mounts;
  for (const [identity, scope] of identityEntries) {
    if (scope.defaultMounts !== true) continue;
    for (const mount of globalMounts.values()) {
      if (mount.kind === 'builtin' || !mount.package) continue;
      record(mount.package, { identity, agentId: scope.agentId, version: mount.version, layerId: 'global', enabled: mount.enabled !== false });
    }
  }

  for (const [identity, scope] of identityEntries) {
    try {
      const { mounts } = readDeclaredMounts(scope, resolvers);
      for (const mount of mounts.values()) {
        if (mount.kind === 'builtin' || !mount.package) continue;
        record(mount.package, { identity, agentId: scope.agentId, version: mount.version, layerId: 'agent', enabled: mount.enabled !== false });
      }
    } catch (err) {
      // 身份层读取失败（层文件损坏等）不阻塞其他身份的声明合成；错误上抛
      // 会连默认装配源面板一起灭掉，降级为跳过该身份。
      console.warn(`[plugin-ui] 读取身份 ${identity} 装配声明失败（跳过）：`, err?.message || err);
    }
  }
  return facts;
}

/**
 * 读取每个身份的有效装配（工具面口径）：经 readEffectiveMounts 合并默认装配源
 * （仅 opt-in 身份）与身份层后，取生效的仓库挂载。
 *
 * 面板实现版本必须等于同身份 agent 实际运行的版本（ADR-0052 §9 不变量 5），
 * 所以这里不另写层序逻辑——合并与卸载语义（后层覆盖、$mount: null 卸载、
 * enabled:false 禁用）全部沿用 extractFeatureMounts 那一条权威链，与启动链、
 * install-service 同口径。
 *
 * @returns {Map<string, Array<{ identity, agentId, versions: string[], mountCount: number }>>}
 *   packageName → 各生效身份；versions 长度 > 1 表示该身份把同包挂在多个
 *   装配名下且版本不同（调用方据此排除该身份——实现版本有歧义）
 */
function collectEffectiveIdentityMounts(resolvers) {
  const byPackage = new Map();

  // 身份源与 collectAssemblyFacts 同规则：注入 resolvers 时只取注入的 agentId
  // 集合（未注入身份不是本次合成的数据源）；未注入时遍历全部注册身份
  const identityEntries = resolvers
    ? Object.entries(IDENTITY_SCOPES).filter(([, scope]) => resolvers.has(scope.agentId))
    : Object.entries(IDENTITY_SCOPES);

  for (const [identity, scope] of identityEntries) {
    let mounts;
    try {
      ({ mounts } = readEffectiveMounts(scope, resolvers));
    } catch (err) {
      // 身份层读取失败（层文件损坏等）不阻塞其他身份；错误上抛会连其他身份的
      // 面板一起灭掉，降级为跳过该身份（与 collectAssemblyFacts 同处置）
      console.warn(`[plugin-ui] 读取身份 ${identity} 的有效装配失败（跳过）：`, err?.message || err);
      continue;
    }
    // 同一身份下按包聚合版本：同包挂在两个装配名上会得到两条版本
    const perPackage = new Map();
    for (const mount of mounts.values()) {
      if (mount.kind === 'builtin' || !mount.package) continue;
      // enable:false = 装配保留、三面整体下线，与未装配同处置（不消费实现）
      if (mount.enabled === false) continue;
      const versions = perPackage.get(mount.package) || [];
      versions.push(mount.version);
      perPackage.set(mount.package, versions);
    }
    for (const [packageName, versions] of perPackage) {
      const facts = byPackage.get(packageName) || [];
      facts.push({ identity, agentId: scope.agentId, versions: [...new Set(versions)], mountCount: versions.length });
      byPackage.set(packageName, facts);
    }
  }
  return byPackage;
}

/**
 * 合成当前应下发的面板声明。
 *
 * 每个身份按自己的有效装配版本下发；同一 panelId 可以出现在多条声明里，
 * 各条的 when.agentIds 互不重叠（前端注册表按 (panelId, 工作空间) 登记）。
 *
 * @param {object} options catalogRoots / resolvers 透传 scanFeatureCatalog
 *   与 install-service 的层读取（测试隔离）；assetsRoot 透传资产就绪检查。
 * @returns {Promise<{declarations: Array<object>, warnings: string[]}>}
 *   declaration：{ panelId, pluginId, package, version, url, meta }
 *   meta 与 ClawHost.panels.declare(id, meta, loader) 的 meta 同构。
 */
export async function composePanelDeclarations({ catalogRoots, resolvers, assetsRoot } = {}) {
  // 装配身份可见 = 全局两仓 + 各空间私有仓（空间私有包只对所属身份可见）
  const catalog = await scanFeatureCatalog(catalogRootsWithWorkspaceRepositories(
    catalogRoots,
    Object.values(IDENTITY_SCOPES).map((scope) => scope.agentId),
  ));
  const identityMounts = collectEffectiveIdentityMounts(resolvers);

  const warnings = [];
  const declarations = [];
  // panelId → Map<agentId, packageName>：冲突只在"被同一身份同时装配"时成立，
  // 因此按身份记录占用者，而不是一个全局包名（不同身份各用各的实现）
  const claimedPanelIds = new Map();

  for (const [packageName, versions] of catalog.packages) {
    const archivesWithUi = versions.filter((entry) => entry.manifestUi && Array.isArray(entry.manifestUi.panels));
    if (archivesWithUi.length === 0) continue;

    // 可见性 = 装配事实（ADR-0046 决策 2，2026-11-19 修订）：未装配不下发
    // ——含作者标注 scope=global 的面板（scope 是装配建议，不参与可见性裁决）；
    // 这里的事实是"该身份的有效装配"，默认装配源 opt-in 与身份层覆盖/卸载
    // 都已在 readEffectiveMounts 里结算，无 opt-in 消费者时等同未装配。
    // 空间私有包（scopeAgentId）只解析到所属身份的条目——其他身份即使声明了
    // 同名包，也按不可见丢弃（私有包不跨空间）。
    const groups = new Map(); // catalog 条目 → 该实现版本的可见身份集合
    const ghostVersions = new Set();
    for (const fact of identityMounts.get(packageName) || []) {
      // 同一身份把同包挂在多个装配名下且版本不同：没有任何一方更"有效"，
      // 面板实现版本无法确定 → 该身份整体排除（歧义不猜，也不退回取最高版本）
      if (fact.versions.length > 1) {
        // 点名身份键与工作空间 agentId：前者是层文件的寻址键，后者是面板可见范围的键
        warnings.push(`插件 ${packageName} 在身份 ${fact.identity}（${fact.agentId}）上解析出多个生效装配（${fact.versions.join(', ')}），面板实现版本有歧义，该身份不下发其面板`);
        continue;
      }
      const version = fact.versions[0];
      const sameVersion = versions.filter((entry) => entry.version === version);
      if (sameVersion.length === 0) {
        // 仓库中根本没有该版本（ghost 装配）：装配声明在、实现不在，跳过并告警
        if (!ghostVersions.has(version)) {
          ghostVersions.add(version);
          warnings.push(`插件 ${packageName} 装配版本 ${version} 已不在仓库（面板跳过下发；重装该版本或调整装配声明）`);
        }
        continue;
      }
      const entry = sameVersion.find((item) => isCatalogEntryVisibleTo(item, fact.agentId));
      if (!entry) continue; // 私有包对其他身份不可见：静默丢弃（非告警形态）
      // 统一设置读取要求恰好一条生效装配（readRequestPluginSettings）。
      // 即便版本相同，也不能给该身份下发一个设置请求必定失败的面板。
      if (entry.pluginSettings && fact.mountCount !== 1) {
        warnings.push(`插件 ${packageName} 在身份 ${fact.identity}（${fact.agentId}）上有多条生效装配，无法绑定统一设置，该身份不下发其面板`);
        continue;
      }
      const agentIds = groups.get(entry) || new Set();
      agentIds.add(fact.agentId);
      groups.set(entry, agentIds);
    }
    if (groups.size === 0) continue;

    for (const [versionChoice, groupAgentIds] of groups) {
      // 装配到该版本，但这个版本没有 UI 面 → 无面板可下发（与无 UI 面的包同处置）
      if (!archivesWithUi.includes(versionChoice)) continue;

      // 资产就绪自愈（#9）：client 面解出物缺失（tgz 手拷入库 / 解出目录丢失）
      // 时从仓库 tgz 现场解出（幂等）。自愈不可达（catalog 查无 / digest 冲突）
      // 不在此报警——面板级 .digest 检查按缺失跳过并给既有 warning。
      // 资产按包来源定位目录：空间私有包解出到所属空间（ADR-0052 §7）
      const assetScope = versionChoice.scopeAgentId || '';
      await ensureFacetExtracted(
        { packageName, version: versionChoice.version, facet: 'client', scopeAgentId: assetScope },
        { catalog, catalogRoots, assetsRoot },
      ).catch(() => {});

      for (const raw of versionChoice.manifestUi.panels) {
        const { panel, error } = normalizePanelDeclaration(raw, packageName, versionChoice.version);
        if (error) {
          warnings.push(error);
          continue;
        }

        // 资产就绪检查（.digest 由导入链路写入）。先于 id 占用做：资产未解出的
        // 面板不下发，也不该占住 panelId 把后面能正常下发的提供者挡掉
        const assetDir = versionAssetDir({ packageName, version: versionChoice.version, scopeAgentId: assetScope }, assetsRoot);
        if (!existsSync(path.join(assetDir, '.digest'))) {
          warnings.push(`插件 ${packageName}@${versionChoice.version} 面板 ${panel.id} 的 client 资产未解出（跳过下发；重新导入该 tgz 可解出）`);
          continue;
        }

        // 面板 id 冲突按身份判定：两个包提供同一 id 时，只有被同一身份同时装配
        // 才算冲突（先到先得）；该身份之外的使用者仍拿到自己装配的那份实现
        const claims = claimedPanelIds.get(panel.id) || new Map();
        claimedPanelIds.set(panel.id, claims);
        const visibleAgentIds = [];
        const clashingOwners = new Map(); // 先注册者包名 → 冲突身份列表
        for (const agentId of groupAgentIds) {
          const owner = claims.get(agentId);
          if (owner) {
            if (owner !== packageName) {
              const list = clashingOwners.get(owner) || [];
              list.push(agentId);
              clashingOwners.set(owner, list);
            }
            continue;
          }
          claims.set(agentId, packageName);
          visibleAgentIds.push(agentId);
        }
        for (const [owner, agentIds] of clashingOwners) {
          warnings.push(`面板 id '${panel.id}' 冲突：${owner} 与 ${packageName} 都被身份 ${agentIds.join(', ')} 装配，保留先注册者 ${owner} 的实现`);
        }
        if (!visibleAgentIds.length) continue;

        const when = { agentIds: visibleAgentIds };
        if (panel.surfaces) when.surfaces = panel.surfaces;

        declarations.push({
          panelId: panel.id,
          pluginId: panel.pluginId,
          package: packageName,
          version: versionChoice.version,
          // 资产按包来源定位目录与 URL 前缀：空间私有包走 workspaces/<agentId>/ 形态（ADR-0052 §7）
          url: clientAssetUrlPath({
            packageName,
            version: versionChoice.version,
            file: panel.entry,
            scopeAgentId: assetScope,
          }),
          meta: {
            ...(versionChoice.pluginSettings ? { pluginSettings: { packageName, digest: versionChoice.archiveDigest } } : {}),
            ...(panel.label ? { label: panel.label } : {}),
            ...(panel.description ? { description: panel.description } : {}),
            ...(panel.icon ? { icon: panel.icon } : {}),
            ...(panel.order !== null && panel.order !== undefined ? { order: panel.order } : {}),
            // 始终下发（含缺省值）：前端按 meta 覆盖已注册面板，缺字段不会把 shadow 改回 legacy
            react: panel.react,
            isolation: panel.isolation,
            // 归属级别（ADR-0059）随声明下发；未声明不下发——「不写」本身就是
            // 信号，前端按「对话级、跟随」兜底，存量包的下发结果保持不变
            ...(panel.binding ? { binding: panel.binding } : {}),
            when,
          },
        });
      }
    }
  }

  return { declarations, warnings };
}
