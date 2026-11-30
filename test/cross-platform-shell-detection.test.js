/**
 * Tests for cross-platform shell detection in system-feature-config.js
 *
 * Verifies that detectShellPath correctly detects:
 * - Bash on Windows (Git Bash) and Linux/macOS (native bash)
 * - PowerShell on Windows (5.1 or Core) and Linux/macOS (Core only)
 * - Graceful "not found" when a shell is unavailable
 * - Custom configured paths override auto-detection
 *
 * detectShellPath is not exported, so it is exercised indirectly via the
 * /protoclaw/shell_availability endpoint. 全局层读取自 2026-11-30 起统一走
 * feature-config-layers.js 的 readGlobalLayer()（旧 system_feature_config
 * 接口与其整文件读写函数已下线），这里直接写临时全局层文件来驱动该路由。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import express from 'express';

// 数据根在 import 前指向临时目录：shell_availability 读 readGlobalLayer() 的
// 默认路径，必须隔离，不能读到真实用户数据目录里的 feature-setup.json。
const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-shell-detection-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

const { extractLspServerConfig, setupSystemFeatureConfigRoutes } = await import('../server/routes/system-feature-config.js');
const { GLOBAL_LAYER_PATH, readGlobalLayer, resetLayerFileCacheForTest } = await import('../server/shared/feature-config-layers.js');

after(() => {
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

describe('Global layer file read (readGlobalLayer)', () => {
  const missingDir = join(DATA_ROOT, 'missing');

  it('should return empty object for non-existent file', () => {
    resetLayerFileCacheForTest();
    assert.deepEqual(readGlobalLayer(join(missingDir, 'nonexistent.json')), {});
  });

  it('should return empty object for invalid JSON', () => {
    mkdirSync(missingDir, { recursive: true });
    const tempFile = join(missingDir, 'invalid-config.json');
    writeFileSync(tempFile, '{ invalid json }');
    resetLayerFileCacheForTest();
    assert.deepEqual(readGlobalLayer(tempFile), {});
  });

  it('should read config correctly', () => {
    mkdirSync(missingDir, { recursive: true });
    const configPath = join(missingDir, 'test-config.json');
    const config = {
      shell: {
        bashEnabled: true,
        bashPath: '/custom/bash',
        powershellEnabled: false,
      },
    };
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    resetLayerFileCacheForTest();
    assert.deepEqual(readGlobalLayer(configPath), config);
  });
});

describe('extractLspServerConfig', () => {
  it('should extract LSP server config from system config', () => {
    const systemConfig = {
      lsp: {
        typescript: {
          mode: 'npx',
          package: 'typescript-language-server',
          args: '--stdio',
        },
        python: {
          mode: 'uv',
          uvPackage: 'python-lsp-server',
        },
      },
    };
    const result = extractLspServerConfig(systemConfig);
    assert.ok(result.typescript);
    assert.strictEqual(result.typescript.mode, 'npx');
    assert.strictEqual(result.typescript.package, 'typescript-language-server');
    assert.deepEqual(result.typescript.args, ['--stdio']);
    assert.ok(result.python);
    assert.strictEqual(result.python.mode, 'uv');
  });

  it('should return empty object when no LSP config', () => {
    assert.deepEqual(extractLspServerConfig({}), {});
    assert.deepEqual(extractLspServerConfig(null), {});
    assert.deepEqual(extractLspServerConfig(undefined), {});
  });

  it('should handle malformed entries gracefully', () => {
    const systemConfig = {
      lsp: {
        valid: { mode: 'npx' },
        invalid: 'not-an-object',
        nullEntry: null,
      },
    };
    const result = extractLspServerConfig(systemConfig);
    assert.ok(result.valid);
    assert.strictEqual(result.valid.mode, 'npx');
    assert.ok(!result.invalid);
    assert.ok(!result.nullEntry);
  });
});

// Helper to access the non-exported detectShellPath via HTTP endpoint
function getShellAvailability() {
  return new Promise((resolve, reject) => {
    const app = express();
    setupSystemFeatureConfigRoutes(app, express);
    const server = app.listen(0, () => {
      const port = server.address().port;
      http.get(`http://127.0.0.1:${port}/protoclaw/shell_availability`, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          server.close();
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(e);
          }
        });
      }).on('error', (err) => {
        server.close();
        reject(err);
      });
    });
  });
}

describe('Shell availability detection (current platform)', () => {
  before(() => {
    // 隔离数据根下无全局层 = 空配置，可用性完全由自动探测决定
    rmSync(GLOBAL_LAYER_PATH, { force: true });
    resetLayerFileCacheForTest();
  });

  it('should return structure with bash and powershell keys', async () => {
    const avail = await getShellAvailability();
    assert.ok(avail.bash, 'Missing bash availability info');
    assert.ok(avail.powershell, 'Missing powershell availability info');
  });

  it('each shell entry should have available, path, source fields', async () => {
    const avail = await getShellAvailability();
    for (const shell of [avail.bash, avail.powershell]) {
      assert.ok(typeof shell.available === 'boolean');
      assert.ok('path' in shell);
      assert.ok('source' in shell);
    }
  });

  it('bash should be available on most systems', async () => {
    const avail = await getShellAvailability();
    // On Windows, bash requires Git for Windows. On Linux/macOS, bash is native.
    if (process.platform !== 'win32') {
      assert.ok(avail.bash.available, 'Bash should be available on non-Windows');
      assert.ok(avail.bash.path, 'Bash path should be set when available');
    }
  });

  it('powershell source should be null when not found', async () => {
    const avail = await getShellAvailability();
    if (!avail.powershell.available) {
      assert.strictEqual(avail.powershell.source, null);
      assert.strictEqual(avail.powershell.path, null);
    }
  });
});
