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

const CONTEXT_GUARD_MANIFEST = {
  settings: {
    sections: [{
      id: 'context-guard',
      title: '上下文接续',
      properties: ['mode', 'strategy'],
    }],
    properties: {
      mode: {
        type: 'select',
        default: 'rotate',
        title: '接近上限时',
        options: [
          { label: '关闭', value: 'off' },
          { label: '自动打断', value: 'interrupt' },
          { label: '自动接续', value: 'rotate' },
        ],
        description: '关闭：不监控也不打断；自动打断：接近上限时打断当前轮，等你输入后继续；自动接续：自动整理当前会话并延续到新会话，无需确认。默认为自动接续；装配未开放接续能力时按自动打断处理。',
      },
      strategy: {
        type: 'select',
        default: 'adaptive',
        title: '接续策略',
        options: [
          { label: '自适应', value: 'adaptive' },
          { label: '精简优先', value: 'trim' },
          { label: '摘要优先', value: 'summary' },
        ],
        showWhen: { property: 'mode', values: ['rotate'] },
        description: '自动接续时如何整理上下文：自适应按需在精简与摘要之间选择；精简优先只裁剪旧内容，不额外调用模型；摘要优先压成一份摘要。可在会话内切换，下一次接续生效。',
      },
    },
  },
};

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
          const mod = await import(importPath);
          const featureClasses = Object.entries(mod).filter(
            ([, val]) => typeof val === 'function' && /Feature$/.test(val.name || '')
          );
          for (const [, FeatureClass] of featureClasses) {
            try {
              const instance = new FeatureClass();
              const fname = instance.name || FeatureClass.name;
              if (seen.has(fname)) continue;
              if (typeof instance.getFeatureManifest === 'function') {
                const manifest = instance.getFeatureManifest();
                if (manifest?.settings?.properties) {
                  seen.add(fname);
                  features.push({ featureName: fname, manifest });
                }
              }
            } catch {}
          }
        } catch {}
      }

      if (!seen.has('contextGuard')) {
        features.push({ featureName: 'contextGuard', manifest: CONTEXT_GUARD_MANIFEST });
      }

      // Claw 仓库 features/ 包（prebuilt agent 静态装配，不在上面的固定
      // importPaths 与 $mount 链路内）：显式加载取其 manifest 单一权威，
      // 配置界面才能看到它们的配置项。dist 缺失（未构建）时静默跳过。
      for (const manifestImport of [
        '../../features/stylized-output/dist/index.js',
        '../../features/force-continuation/dist/index.js',
      ]) {
        try {
          const mod = await import(manifestImport);
          for (const FeatureClass of Object.values(mod)) {
            if (typeof FeatureClass !== 'function') continue;
            try {
              const instance = new FeatureClass();
              const fname = instance.name || FeatureClass.name;
              if (seen.has(fname)) continue;
              if (typeof instance.getFeatureManifest === 'function') {
                const manifest = instance.getFeatureManifest();
                if (manifest?.settings?.properties) {
                  seen.add(fname);
                  features.push({ featureName: fname, manifest });
                }
              }
            } catch {}
          }
        } catch {}
      }

      // StepRotatingModel：类名不满足上面的 /Feature$/ 过滤，且属于 Claw 本地
      // features/ 包（不在固定 importPaths 内），显式加载取其 manifest 单一权威。
      // 已从编程小助手卸载（装配注释保留在 prebuilt-agents/official/
      // programming-helper/agent.js），配置面同步屏蔽，代码保留待恢复。
      // if (!seen.has('step-rotating-model')) {
      //   try {
      //     const mod = await import('../../features/step-rotating-model/dist/index.js');
      //     const instance = new mod.StepRotatingModel();
      //     const manifest = typeof instance.getFeatureManifest === 'function'
      //       ? instance.getFeatureManifest()
      //       : null;
      //     if (manifest?.settings?.properties) {
      //       features.push({ featureName: instance.name, manifest });
      //     }
      //   } catch {}
      // }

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
