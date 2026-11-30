/**
 * 系统级 Feature 配置测试 (v2: exec/runtime 模式)
 *
 * 覆盖：
 * 1. programming-helper 读取 LSP 配置（新格式：mode/runtime/binary）
 * 2. 运行时路径提取
 * 3. shell_availability 经 readGlobalLayer() 读全局层（含旧顶层 runtimes 的迁移）
 *
 * 旧 GET/PUT /protoclaw/system_feature_config 与它的整文件读写函数已于
 * 2026-11-30 下线（写入口只剩 feature_config/layer），相应用例随之删除。
 *
 * 数据根在 import 前经 AGENTDEV_DATA_DIR 指向临时目录：shell_availability
 * 走 readGlobalLayer() 的默认路径，必须隔离，不能读真实用户数据。
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import http from 'http';
import express from 'express';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-system-feature-config-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

// 先设 env 再 import：层路径常量在 import 时解析数据根
const {
  extractLspServerConfig,
  setupSystemFeatureConfigRoutes,
} = await import('../server/routes/system-feature-config.js');
const {
  GLOBAL_LAYER_PATH,
  readGlobalLayer,
  resetLayerFileCacheForTest,
} = await import('../server/shared/feature-config-layers.js');

after(() => {
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

describe('extractLspServerConfig (v2)', () => {
  it('extracts runtime mode config with package and args', () => {
    const systemConfig = {
      lsp: {
        typescript: { mode: 'runtime', runtime: 'nodejs', package: 'typescript-language-server', args: '--stdio' },
        pyright: { mode: 'runtime', runtime: 'uv', package: 'pyright-langserver', uvPackage: 'pyright' },
      },
    };
    const result = extractLspServerConfig(systemConfig);
    assert.deepStrictEqual(result, {
      typescript: { mode: 'runtime', runtime: 'nodejs', package: 'typescript-language-server', args: ['--stdio'] },
      pyright: { mode: 'runtime', runtime: 'uv', package: 'pyright-langserver', uvPackage: 'pyright' },
    });
  });

  it('extracts exec mode config', () => {
    const systemConfig = {
      lsp: {
        gopls: { mode: 'exec', binary: '/usr/local/bin/gopls' },
        clangd: { mode: 'exec', binary: '/usr/bin/clangd' },
      },
    };
    const result = extractLspServerConfig(systemConfig);
    assert.deepStrictEqual(result, {
      gopls: { mode: 'exec', binary: '/usr/local/bin/gopls' },
      clangd: { mode: 'exec', binary: '/usr/bin/clangd' },
    });
  });

  it('returns empty object when no lsp section', () => {
    assert.deepStrictEqual(extractLspServerConfig({}), {});
    assert.deepStrictEqual(extractLspServerConfig(null), {});
    assert.deepStrictEqual(extractLspServerConfig(undefined), {});
  });

  it('ignores non-object entries and empty binaries', () => {
    const systemConfig = {
      lsp: {
        typescript: { mode: 'runtime', runtime: 'nodejs' },
        gopls: 'just a string',          // ignored
        clangd: 123,                      // ignored
        bash: { mode: 'exec', binary: '  ' }, // binary trimmed empty → excluded, mode kept
      },
    };
    const result = extractLspServerConfig(systemConfig);
    assert.deepStrictEqual(result, {
      typescript: { mode: 'runtime', runtime: 'nodejs' },
      bash: { mode: 'exec' },
    });
  });

  it('preserves partial fields', () => {
    const systemConfig = {
      lsp: {
        typescript: { mode: 'exec' },  // no binary
        deno: { binary: '/usr/bin/deno' },  // no mode
      },
    };
    const result = extractLspServerConfig(systemConfig);
    assert.deepStrictEqual(result, {
      typescript: { mode: 'exec' },
      deno: { binary: '/usr/bin/deno' },
    });
  });
});

/** 起一个只挂系统配置路由的临时 server，取一次 shell_availability。 */
function getShellAvailability() {
  return new Promise((resolve, reject) => {
    const app = express();
    setupSystemFeatureConfigRoutes(app, express);
    const server = app.listen(0, () => {
      http.get(`http://127.0.0.1:${server.address().port}/protoclaw/shell_availability`, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          server.close();
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      }).on('error', (error) => {
        server.close();
        reject(error);
      });
    });
  });
}

describe('shell_availability 经 readGlobalLayer 读全局层', () => {
  it('从全局层读出 shell 配置：配置路径存在时按 configured 生效', async () => {
    // 占位可执行文件：detectShellPath 对配置路径只做存在性检查
    const configuredBashPath = join(DATA_ROOT, 'fake-bash');
    writeFileSync(configuredBashPath, '', 'utf8');
    writeFileSync(GLOBAL_LAYER_PATH, JSON.stringify({
      shell: { bashPath: configuredBashPath, bashEnabled: true },
    }), 'utf8');
    resetLayerFileCacheForTest();

    const avail = await getShellAvailability();
    assert.equal(avail.bash.available, true);
    assert.equal(avail.bash.source, 'configured', 'shell_availability 应读到全局层的 shell.bashPath');
    assert.equal(avail.bash.path, configuredBashPath);
  });

  it('含旧顶层 runtimes 的配置按迁移后的 lsp.runtimes 生效', async () => {
    // 旧形态：顶层 runtimes（ticket 02 清洗前的写法）
    writeFileSync(GLOBAL_LAYER_PATH, JSON.stringify({
      runtimes: { nodejs: '/usr/local/bin/node' },
    }), 'utf8');
    resetLayerFileCacheForTest();

    // 与 shell_availability 同一读者（readGlobalLayer）：验证迁移语义
    const layer = readGlobalLayer();
    assert.deepStrictEqual(layer.lsp.runtimes, { nodejs: '/usr/local/bin/node' });
    assert.equal(layer.runtimes, undefined, '旧顶层 runtimes 不应再出现在读取结果里');
  });
});
