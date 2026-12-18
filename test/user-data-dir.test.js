/**
 * Tests for server/shared/constants.js resolveUserDataDir (R1-08)
 *
 * AGENTDEV_DATA_DIR 数据目录覆盖：多实例/测试场景隔离数据根，
 * 未设置时保持 ~/.agentdev/AgentDevClaw 默认布局不变。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import { join, resolve } from 'path';

import {
  APP_CONFIG_ROOT,
  AGENT_CONFIGS_ROOT,
  AGENT_USER_CONFIG_PATH,
  MODEL_CONFIG_PATH,
  MODEL_PRESETS_PATH,
  MCP_GATEWAY_CONFIG_PATH,
  REMOTE_CLAW_CONFIG_PATH,
  APP_QQBOT_CONFIG_PATH,
  resolveUserDataDir,
  resolveInstanceUdsPath,
} from '../server/shared/constants.js';

describe('resolveUserDataDir', () => {
  it('falls back to the legacy home layout when the env var is unset', () => {
    assert.equal(resolveUserDataDir({}), join(os.homedir(), '.agentdev', 'AgentDevClaw'));
  });

  it('ignores non-string values as if unset', () => {
    assert.equal(resolveUserDataDir({ AGENTDEV_DATA_DIR: undefined }), join(os.homedir(), '.agentdev', 'AgentDevClaw'));
    assert.equal(
      resolveUserDataDir({ AGENTDEV_DATA_DIR: /** @type {any} */ (42) }),
      join(os.homedir(), '.agentdev', 'AgentDevClaw'),
      'malformed env values must fall back to the legacy layout',
    );
  });

  it('treats a blank override as unset', () => {
    assert.equal(resolveUserDataDir({ AGENTDEV_DATA_DIR: '' }), join(os.homedir(), '.agentdev', 'AgentDevClaw'));
    assert.equal(
      resolveUserDataDir({ AGENTDEV_DATA_DIR: '   ' }),
      join(os.homedir(), '.agentdev', 'AgentDevClaw'),
      'whitespace-only overrides must not produce a bogus root',
    );
  });

  it('uses the trimmed override verbatim when absolute', () => {
    const override = join(os.tmpdir(), 'claw-lab-data');
    assert.equal(
      resolveUserDataDir({ AGENTDEV_DATA_DIR: `  ${override}  ` }),
      resolve(override),
      'surrounding whitespace must be trimmed before resolving',
    );
  });

  it('resolves relative overrides against the current working directory', () => {
    const relative = 'relative-lab-dir';
    assert.equal(
      resolveUserDataDir({ AGENTDEV_DATA_DIR: relative }),
      resolve(relative),
    );
  });
});

/**
 * resolveInstanceUdsPath（多实例 IPC 隔离，R1-08 后续热修）：
 * 默认管道是全局固定名，两个实例的数据目录被 AGENTDEV_DATA_DIR 隔离后，
 * 运行时若仍连接同一条管道会注册进另一个实例的 ViewerWorker。
 */
describe('application config paths', () => {
  it('stores application-owned settings under the user data root', () => {
    assert.equal(APP_CONFIG_ROOT, resolveUserDataDir());
    assert.equal(AGENT_CONFIGS_ROOT, join(APP_CONFIG_ROOT, 'agent-configs'));
    assert.equal(AGENT_USER_CONFIG_PATH('coder'), join(APP_CONFIG_ROOT, 'agent-configs', 'coder.json'));
    assert.equal(MODEL_CONFIG_PATH, join(APP_CONFIG_ROOT, 'default.json'));
    assert.equal(MODEL_PRESETS_PATH, join(APP_CONFIG_ROOT, 'presets.json'));
    assert.equal(MCP_GATEWAY_CONFIG_PATH, join(APP_CONFIG_ROOT, 'mcp-gateway.json'));
    assert.equal(REMOTE_CLAW_CONFIG_PATH, join(APP_CONFIG_ROOT, 'remote-claw.json'));
    assert.equal(APP_QQBOT_CONFIG_PATH, join(APP_CONFIG_ROOT, 'qqbot.config.json'));
  });
});

describe('AGENTDEV_DATA_DIR 框架数据目录约定', () => {
  it('加载 constants 后进程环境里的 AGENTDEV_DATA_DIR 与 Claw 数据根一致', () => {
    assert.equal(process.env.AGENTDEV_DATA_DIR, resolveUserDataDir());
  });

  it('子进程未设置环境变量时，constants 会把数据根写入环境', async () => {
    const { execFileSync } = await import('node:child_process');
    const constantsUrl = new URL('../server/shared/constants.js', import.meta.url).href;
    const env = { ...process.env };
    delete env.AGENTDEV_DATA_DIR;
    const out = execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `const m = await import(${JSON.stringify(constantsUrl)}); process.stdout.write(process.env.AGENTDEV_DATA_DIR === m.USER_DATA_ROOT ? 'ok' : 'mismatch');`,
    ], { env, encoding: 'utf8' });
    assert.equal(out, 'ok');
  });
});

describe('resolveInstanceUdsPath', () => {
  const legacyPipe = process.platform === 'win32' ? '\\\\.\\pipe\\agentdev-viewer' : '/tmp/agentdev-viewer.sock';

  it('keeps the legacy global pipe when the data dir is the Claw default', () => {
    assert.equal(resolveInstanceUdsPath({}), legacyPipe);
    assert.equal(
      resolveInstanceUdsPath({ AGENTDEV_DATA_DIR: join(os.homedir(), '.agentdev', 'AgentDevClaw') }),
      legacyPipe,
    );
  });

  it('derives a stable, distinct pipe per data dir', () => {
    const a = { AGENTDEV_DATA_DIR: join(os.tmpdir(), 'lab-one') };
    const b = { AGENTDEV_DATA_DIR: join(os.tmpdir(), 'lab-two') };
    for (const env of [a, b]) {
      const p1 = resolveInstanceUdsPath(env);
      const p2 = resolveInstanceUdsPath(env);
      assert.equal(p1, p2, 'same env must yield a deterministic pipe');
      assert.ok(p1.includes('agentdev-viewer-'), `derived pipe must be namespaced: ${p1}`);
      assert.notEqual(p1, legacyPipe);
    }
    assert.notEqual(resolveInstanceUdsPath(a), resolveInstanceUdsPath(b), 'different data dirs must not share a pipe');
  });

  it('gives an explicit AGENTDEV_UDS_PATH override top precedence', () => {
    assert.equal(
      resolveInstanceUdsPath({ AGENTDEV_UDS_PATH: '\\\\.\\pipe\\custom', AGENTDEV_DATA_DIR: join(os.tmpdir(), 'x') }),
      '\\\\.\\pipe\\custom',
    );
  });
});
