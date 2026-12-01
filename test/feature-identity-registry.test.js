/**
 * 装配身份的单一来源（问题 6）：GET /api/feature-store/overview 的身份清单、
 * agent.js 加载与逐身份容错全部从装配身份注册表派生。
 *
 * 覆盖：
 *  1. 默认注册表下 `identities` 为 main → programming-helper、coder → coder；
 *  2. 经 registerIdentityScopes 构造第三个身份后，`identities` / `mounts` /
 *     `envReady` / `base` 都包含它——新增声明 `featureMounts` 的 APP 即刻可解析，
 *     无需在任何消费点登记；
 *  3. 某身份的 agent.js 加载失败时只让该身份的 `base` 与货架可选表缺项，其他身份
 *     不受影响、接口仍 200。
 *
 * 隔离：AGENTDEV_DATA_DIR 先于任何 server 模块加载固化为临时目录（不读真实用户
 * 数据）；agent.js 经测试注入口 `discoverAgentList` 指向临时名册与夹具模块，
 * 不加载真实 prebuilt-agents。注册表在 after() 里恢复默认两条。
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import express from 'express';

// 数据目录必须先固化：feature-config-layers 在模块加载期解析 USER_DATA_ROOT。
const dataRoot = mkdtempSync(join(tmpdir(), 'claw-feature-identity-'));
process.env.AGENTDEV_DATA_DIR = dataRoot;

const { setupFeatureStoreRoutes } = await import('../server/routes/feature-store.js');
const { registerIdentityScopes } = await import('../server/feature-runtime/install-service.js');
const { registerScopeResolver } = await import('../server/routes/feature-config.js');

const DEFAULT_SCOPES = [
  { identity: 'main', agentId: 'programming-helper', layerId: 'agent', defaultMounts: true },
  { identity: 'coder', agentId: 'coder', layerId: 'agent', defaultMounts: true },
];

// ── 夹具：临时上层目录 + 每个 agentId 一个夹具模块 ──────────────────────
// 夹具模块只需导出 overview 消费的两个面：staticFeatureManifest（底座）与
// builtinOptionalFeatures（官方货架）。isolatedDir 用于「模块加载失败」场景。

let fixtureRoot;
let agentIndex;
let fixtureSeq = 0;

/** 每个夹具身份独有的可选表键：各身份键不同，便于断言「某身份加载失败只缺它自己那条」。 */
function builtinKeyFor(agentId) {
  return `demo-${agentId}`;
}

function writeFixtureAgent(agentId, { throws = false } = {}) {
  // 每次写一个全新目录：Node 的 ESM 模块缓存以文件 URL 为键，「同为 coder 但内容
  // 不同」必须落在不同 URL，否则改写的夹具模块不会重新求值。
  const dir = join(fixtureRoot, `${agentId.replace(/[^\w-]/g, '_')}-${fixtureSeq++}`);
  mkdirSync(dir, { recursive: true });
  const agentFile = join(dir, 'agent.js');
  // 可选表给每个身份导出一条独有条目（键 = builtinKeyFor(agentId)），货架断言才有对象可言。
  writeFileSync(agentFile, throws
    ? `throw new Error('fixture ${agentId} agent.js 故意加载失败');\n`
    : `class DemoFeature {
  constructor() { this.name = 'demo'; this.description = 'demo feature'; }
  getTools() { return []; }
}
export const staticFeatureManifest = [{ name: 'demo', create: () => new DemoFeature() }];
export const builtinOptionalFeatures = {
  ${JSON.stringify(builtinKeyFor(agentId))}: { create: () => new DemoFeature() },
};
`);
  agentIndex.set(agentId, { id: agentId, agentPath: dir });
}

/** discoverAgents 的测试替身：只回夹具名册，不触碰真实 prebuilt-agents。 */
async function discoverFixtureAgents() {
  return [...agentIndex.values()];
}

function writeEmptyLayer(filePath) {
  writeFileSync(filePath, '{}');
  return filePath;
}

function makeHttpApp() {
  const app = express();
  const server = http.createServer(app);
  return {
    app,
    listen: () => listenHttp(server).then(() => server.address().port),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 起一个只装 feature-store 路由的 http app，返回 { port, close }。 */
async function startOverviewApp() {
  const httpApp = makeHttpApp();
  const layerPath = writeEmptyLayer(join(dataRoot, `layer-${Math.random().toString(16).slice(2)}.json`));
  // 层清单注入：所有身份共用一份空 agent 层，不读真实用户配置
  const resolvers = new Map();
  for (const { agentId } of DEFAULT_SCOPES) {
    resolvers.set(agentId, () => ({ layers: [{ id: 'agent', label: agentId, path: layerPath }] }));
  }
  resolvers.set('agent-studio', () => ({ layers: [{ id: 'agent', label: 'studio', path: layerPath }] }));
  setupFeatureStoreRoutes(httpApp.app, express, {
    discoverAgentList: discoverFixtureAgents,
    // 空目录 = 无用户/官方仓库包，货架为静态声明面（不跑 npm、不读真实仓库）
    catalogRoots: { officialRoot: join(fixtureRoot, 'no-official'), userRoot: join(fixtureRoot, 'no-user') },
    resolvers,
    environmentRoot: join(fixtureRoot, 'runtime-envs'),
  });
  const port = await httpApp.listen();
  return { port, close: () => httpApp.close() };
}

async function fetchOverview(port) {
  const response = await fetch(`http://127.0.0.1:${port}/api/feature-store/overview`);
  const body = await response.json();
  return { status: response.status, body };
}

before(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'claw-feature-identity-agents-'));
  agentIndex = new Map();
  writeFixtureAgent('programming-helper');
  writeFixtureAgent('coder');
  writeFixtureAgent('agent-studio');
  // 让「第三个身份」的配置层可解析（真实环境里由该 APP 注册自己的 scope）
  registerScopeResolver('agent-studio', () => ({
    layers: [{ id: 'agent', label: 'studio', path: writeEmptyLayer(join(fixtureRoot, 'studio-layer.json')) }],
  }));
});

after(() => {
  // 恢复默认注册表（本用例构造的第三身份不得泄漏给其他测试文件）
  registerIdentityScopes(DEFAULT_SCOPES);
  rmSync(dataRoot, { recursive: true, force: true });
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('feature-store overview 身份清单（注册表单一来源）', () => {
  it('默认注册表下 identities 为 main → programming-helper、coder → coder', async () => {
    registerIdentityScopes(DEFAULT_SCOPES);
    const { port, close } = await startOverviewApp();
    try {
      const { status, body } = await fetchOverview(port);
      assert.equal(status, 200);
      assert.deepEqual(body.identities, [
        { identity: 'main', agentId: 'programming-helper', layerId: 'agent', defaultMounts: true },
        { identity: 'coder', agentId: 'coder', layerId: 'agent', defaultMounts: true },
      ]);
    } finally {
      await close();
    }
  });

  it('registerIdentityScopes 构造的第三身份出现在 identities / mounts / envReady / base', async () => {
    registerIdentityScopes([
      ...DEFAULT_SCOPES,
      { identity: 'studio', agentId: 'agent-studio', layerId: 'agent', defaultMounts: false },
    ]);
    const { port, close } = await startOverviewApp();
    try {
      const { status, body } = await fetchOverview(port);
      assert.equal(status, 200);
      const studio = body.identities.find((item) => item.identity === 'studio');
      assert.deepEqual(studio, { identity: 'studio', agentId: 'agent-studio', layerId: 'agent', defaultMounts: false });
      assert.ok(body.mounts.studio, 'mounts 应含第三身份键');
      assert.ok(body.envReady.studio, 'envReady 应含第三身份键');
      assert.ok(Array.isArray(body.base.studio), 'base 应含第三身份的底座清单');
      assert.equal(body.base.studio[0]?.name, 'demo');
      // 既有身份不受影响
      assert.deepEqual(body.base.main?.map((f) => f.name), ['demo']);
    } finally {
      await close();
    }
  });

  it('单身份 agent.js 加载失败只让它的 base 缺项，其他身份照常、接口 200', async () => {
    // 让 coder 的夹具模块加载即抛错
    writeFixtureAgent('coder', { throws: true });
    registerIdentityScopes([
      ...DEFAULT_SCOPES,
      { identity: 'studio', agentId: 'agent-studio', layerId: 'agent', defaultMounts: false },
    ]);
    const { port, close } = await startOverviewApp();
    try {
      const { status, body } = await fetchOverview(port);
      assert.equal(status, 200, '单身份加载失败不得让接口 500');
      // 失败身份缺席 base
      assert.equal(body.base.coder, undefined);
      // 其他身份完整
      assert.deepEqual(body.base.main?.map((f) => f.name), ['demo']);
      assert.deepEqual(body.base.studio?.map((f) => f.name), ['demo']);
      // 货架逐身份容错：失败身份的独有条目缺席，其余身份的可选表条目仍在。
      // buildBuiltinShowcase 条目形状 { runtimeName, title, description, identities:[…] }。
      const shelfNames = (body.builtin || []).map((entry) => entry.runtimeName).sort();
      assert.deepEqual(shelfNames, [builtinKeyFor('agent-studio'), builtinKeyFor('programming-helper')]);
      assert.ok(!shelfNames.includes(builtinKeyFor('coder')), '加载失败身份的货架条目应缺席');
      for (const entry of body.builtin || []) {
        assert.ok(!entry.identities.includes('coder'), `货架条目 ${entry.runtimeName} 不应把失败身份列为自己`);
      }
      // 身份清单仍完整下发（前端身份表不因单个 agent.js 损坏而残缺）
      assert.deepEqual(body.identities.map((item) => item.identity), ['main', 'coder', 'studio']);
    } finally {
      await close();
      writeFixtureAgent('coder'); // 复原夹具，避免后续用例间串扰
    }
  });
});
