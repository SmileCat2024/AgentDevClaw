import path from 'path';
import os from 'os';
import { existsSync, readdirSync } from 'fs';
import { execSync } from 'child_process';

// 全局层读取统一走 feature-config-layers.js 的 readGlobalLayer()：
// 本文件不再自带一份 feature-setup.json 读取实现，也不再有整文件覆写的写入口
// （写入口只有 feature-config.js 的 PUT /protoclaw/feature_config/layer，写前校验、
// 写后通知插件数据面）。旧 GET/PUT /protoclaw/system_feature_config 已于
// 2026-11-30 下线，它绕开了 layer 写校验与通知。
import { readGlobalLayer } from '../shared/feature-config-layers.js';

/**
 * 导出是否是类。配置面按**实例形态**识别 feature（ADR-0040 决策 8 / ADR-0054
 * 修订），不按类名——包装类（如 declareContinuity 产出的 ContinuityAware）
 * 类名不以 Feature 结尾，按名过滤会把它们的自声明漏掉。
 *
 * 只认类语法或 `prototype` 自有属性不可写的构造函数；普通函数导出
 * （createLogger / loadConfig / scanFilesAndSkills 等）一律不调用——带 new
 * 调用即执行其函数体（2026-12-04 实测八个来源里有 160 个普通函数导出）。
 */
function isClassExport(value) {
  if (typeof value !== 'function') return false;
  if (String(value).trimStart().startsWith('class')) return true;
  const descriptor = Object.getOwnPropertyDescriptor(value, 'prototype');
  return descriptor ? descriptor.writable === false : false;
}

/**
 * 从模块导出里挑出可构造的 feature 类（纯函数，无副作用）。
 *
 * 两道前置过滤，都是为了不构造无关的类：
 * 1. 必须是类（`isClassExport`）——普通函数导出直接调用 `new` 会执行其函数体。
 * 2. 自声明必须是**原型方法**：`typeof value.prototype?.getFeatureManifest === 'function'`。
 *    框架把 `getFeatureManifest` 声明在原型上（`AgentDev/packages/core/src/core/feature.ts`），
 *    `declareContinuity` 产出的包装类经原型继承同样满足。写成构造函数里的实例字段
 *    （`this.getFeatureManifest = ...`）的类不会被识别——配置面按原型声明识别，
 *    这是既定的形态约束，不为此放宽去构造每一个类。
 *
 * 依据（2026-12-04 实测）：八个来源合计 72 个类导出，加这道预筛后只构造 11 个
 * feature 类、0 抛错，配置面条目不变；预筛前会构造 57 个类，其中 46 个与配置
 * 无关（AgentPool、CapabilityRegistry、MCPClient 等）、15 个构造抛错。
 */
export function selectFeatureClasses(mod) {
  const classes = [];
  for (const value of Object.values(mod)) {
    if (!isClassExport(value)) continue;
    if (typeof value.prototype?.getFeatureManifest !== 'function') continue;
    classes.push(value);
  }
  return classes;
}

/**
 * 从一个模块的导出里收集 feature 自声明的配置 manifest（三类来源共用）。
 *
 * 规则：挑出可构造的 feature 类（见 `selectFeatureClasses`）→ 无参构造（抛错则
 * 跳过）→ 实例 name 是非空字符串、`getFeatureManifest` 调用结果（抛错则跳过）
 * 声明了至少一项配置。满足才纳入，键名用实例的运行名（= AgentFeature.name，
 * 配置队列的顶层分桶键）。去重先到先得。
 */
function collectModuleFeatureManifests(mod, seen, features) {
  for (const FeatureClass of selectFeatureClasses(mod)) {
    try {
      const instance = new FeatureClass();
      const fname = typeof instance?.name === 'string' ? instance.name : '';
      if (!fname || seen.has(fname)) continue;
      const manifest = instance.getFeatureManifest();
      const properties = manifest?.settings?.properties;
      if (!properties || typeof properties !== 'object' || Array.isArray(properties)) continue;
      if (Object.keys(properties).length === 0) continue;
      seen.add(fname);
      features.push({ featureName: fname, manifest });
    } catch { /* 构造或声明失败：不构成配置面条目 */ }
  }
}

/**
 * Detect whether a shell executable is available on this system.
 * Mirrors the logic in ShellFeature's findGitBashPath / findPowerShellPath.
 */
function detectShellPath(type, configuredPath) {
  // 0. User-configured path
  if (configuredPath && configuredPath.trim()) {
    const p = configuredPath.trim();
    if (existsSync(p)) return { available: true, path: p, source: 'configured' };
  }

  const isWin = process.platform === 'win32';

  if (type === 'bash') {
    // 1. Env var
    if (process.env.AGENTDEV_GIT_BASH_PATH && existsSync(process.env.AGENTDEV_GIT_BASH_PATH)) {
      return { available: true, path: process.env.AGENTDEV_GIT_BASH_PATH, source: 'env' };
    }
    if (!isWin) {
      const shellPath = process.env.SHELL || '/bin/bash';
      return { available: true, path: shellPath, source: 'env' };
    }
    // 2. Common Windows locations
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ];
    // 3. `where bash`
    try {
      const result = execSync('where bash', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of result.split('\n').map(l => l.trim()).filter(Boolean)) {
        if (line.toLowerCase().includes('git')) candidates.push(line);
      }
    } catch { /* where not available or bash not found */ }
    // 4. Derive from git path
    try {
      const gitPath = execSync('where git', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0]?.trim();
      if (gitPath) candidates.push(path.join(path.dirname(path.dirname(gitPath)), 'bin', 'bash.exe'));
    } catch { /* git not in PATH */ }

    for (const c of candidates) {
      if (c && existsSync(c)) return { available: true, path: c, source: 'auto-detected' };
    }
    return { available: false, path: null, source: null };
  }

  if (type === 'powershell') {
    // 1. Env var
    if (process.env.AGENTDEV_POWERSHELL_PATH && existsSync(process.env.AGENTDEV_POWERSHELL_PATH)) {
      return { available: true, path: process.env.AGENTDEV_POWERSHELL_PATH, source: 'env' };
    }
    const whereCmd = isWin ? 'where' : 'which';
    // 2. pwsh (PS 7+)
    try {
      const result = execSync(`${whereCmd} pwsh`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const p = result.split('\n').map(l => l.trim()).filter(Boolean)[0];
      if (p && existsSync(p)) return { available: true, path: p, source: 'auto-detected' };
    } catch { /* pwsh not installed */ }
    // 3. powershell (5.1, Windows only)
    if (isWin) {
      try {
        const result = execSync(`${whereCmd} powershell`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const p = result.split('\n').map(l => l.trim()).filter(Boolean)[0];
        if (p && existsSync(p)) return { available: true, path: p, source: 'auto-detected' };
      } catch { /* not in PATH */ }
      // 4. System default path
      const sysPath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      if (existsSync(sysPath)) return { available: true, path: sysPath, source: 'auto-detected' };
    }
    return { available: false, path: null, source: null };
  }

  return { available: false, path: null, source: null };
}

/**
 * Extract LSP server config from system feature config.
 * Input:  { lsp: { typescript: { mode, runtime, binary, package, uvPackage, args } } }
 * Output: { typescript: { mode, runtime, binary, package, uvPackage, args } }
 */
export function extractLspServerConfig(systemConfig) {
  const lspSection = systemConfig?.lsp;
  if (!lspSection || typeof lspSection !== 'object') return {};
  const result = {};
  for (const [serverId, entry] of Object.entries(lspSection)) {
    if (entry && typeof entry === 'object') {
      const serverConfig = {};
      if (typeof entry.mode === 'string') serverConfig.mode = entry.mode;
      if (typeof entry.runtime === 'string') serverConfig.runtime = entry.runtime;
      if (typeof entry.binary === 'string' && entry.binary.trim()) serverConfig.binary = entry.binary.trim();
      if (typeof entry.package === 'string' && entry.package.trim()) serverConfig.package = entry.package.trim();
      if (typeof entry.uvPackage === 'string' && entry.uvPackage.trim()) serverConfig.uvPackage = entry.uvPackage.trim();
      if (typeof entry.args === 'string' && entry.args.trim()) serverConfig.args = entry.args.trim().split(/\s+/);
      if (Object.keys(serverConfig).length) result[serverId] = serverConfig;
    }
  }
  return result;
}

// Global host-scoped routes: these files and capability probes belong to the
// current Claw process/user installation. They deliberately ignore page focus.
// 旧通道下线后本组路由全是 GET，不再需要 express.json() 之类的中间件工厂；
// 签名保留一个 app 参数，调用方多传 express 不影响。
export function setupSystemFeatureConfigRoutes(app) {
  app.get('/protoclaw/shell_availability', (req, res) => {
    const config = readGlobalLayer();
    const shellConfig = config.shell || {};
    res.json({
      bash: detectShellPath('bash', shellConfig.bashPath),
      powershell: detectShellPath('powershell', shellConfig.powershellPath),
    });
  });

  // ── Directory browser for feature-setup UI ──────────────────
  app.get('/protoclaw/browse_dirs', (req, res) => {
    try {
      const targetPath = req.query.path || os.homedir();
      const includeFiles = req.query.includeFiles === 'true';
      const resolved = path.resolve(targetPath);

      const rawEntries = readdirSync(resolved, { withFileTypes: true });

      const dirs = rawEntries
        .filter(e => e.isDirectory())
        .map(e => ({ name: e.name, path: path.join(resolved, e.name), isDirectory: true }));

      const files = includeFiles
        ? rawEntries
            .filter(e => e.isFile())
            .map(e => ({ name: e.name, path: path.join(resolved, e.name), isDirectory: false }))
        : [];

      const entries = [...dirs, ...files].sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      // Detect available drive letters on Windows
      let drives = [];
      if (process.platform === 'win32') {
        for (let i = 65; i <= 90; i++) {
          const letter = String.fromCharCode(i);
          const drivePath = `${letter}:\\`;
          if (existsSync(drivePath)) {
            drives.push({ label: `${letter}:`, path: drivePath });
          }
        }
      }

      const parent = path.dirname(resolved);
      const hasParent = parent !== resolved && parent.length > 0;

      res.json({
        currentPath: resolved,
        parent: hasParent ? parent : null,
        entries,
        drives,
        platform: process.platform,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/protoclaw/system_feature_manifests', async (req, res) => {
    try {
      const seen = new Set();
      const features = [];

      const importPaths = [
        // 四包拆分后 `agentdev` 单包已退役：按权威来源分别导入框架 core 与各生态包，
        // 否则 features 的配置 manifest（shell/lsp/audio/memory/mcp/skill 等）会从配置面板消失。
        '@agentdevjs/core',
        '@agentdevjs/shell-feature',
        '@agentdevjs/audio-feedback-feature',
        '@agentdevjs/memory-feature',
        '@agentdevjs/mcp',
        '../../local-features/dist/index.js',
      ];
      for (const importPath of importPaths) {
        try {
          collectModuleFeatureManifests(await import(importPath), seen, features);
        } catch {}
      }

      // Claw 仓库 features/ 包（prebuilt agent 静态装配，不在上面的固定
      // importPaths 与 $mount 链路内）：显式加载取其 manifest 单一权威，
      // 配置界面才能看到它们的配置项。dist 缺失（未构建）时静默跳过。
      for (const manifestImport of [
        '../../features/stylized-output/dist/index.js',
        '../../features/force-continuation/dist/index.js',
      ]) {
        try {
          collectModuleFeatureManifests(await import(manifestImport), seen, features);
        } catch {}
      }

      // 已装配项合并（$mount 装配的 feature，配置面与官方清单同一视图）：
      // 带 agentId 时合并该身份已装配 feature 的 settings manifest，并返回
      // extras 全集供前端放行白名单过滤（装了它 = 可配它）。
      // 官方可选插件（builtinOptionalFeatures）在该身份未装配时从配置面
      // 隐藏——官方清单扫描（框架导出面）不知道装配事实，按身份过滤。
      let mountedExtras = [];
      const agentIdParam = typeof req.query.agentId === 'string' ? req.query.agentId.trim() : '';
      if (agentIdParam) {
        try {
          const { collectScopeMountManifests, collectUnmountedOptionalNames } = await import('./feature-store.js');
          const result = await collectScopeMountManifests(agentIdParam);
          mountedExtras = result.extras;
          for (const item of result.manifests) {
            if (!seen.has(item.featureName)) {
              seen.add(item.featureName);
              features.push(item);
            }
          }
          const hidden = new Set(await collectUnmountedOptionalNames(agentIdParam));
          for (let i = features.length - 1; i >= 0; i--) {
            if (hidden.has(features[i].featureName)) features.splice(i, 1);
          }
        } catch {}
      }

      res.json({ features, mountedExtras });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}
