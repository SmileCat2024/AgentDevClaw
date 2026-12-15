/**
 * Tests for 插件 UI 面资产通道与声明合成（ADR-0045 P1）
 *
 * 覆盖：
 * 1. extractClientAssets — 真实小 tgz 的 client/ 解出、digest 幂等/冲突、
 *    ui 面缺 client/ 拒绝、无 client/ 的普通包跳过
 * 2. resolveClientAsset — 防路径穿越（../、绝对段、.digest、非法版本）、
 *    正常解析
 * 3. streamClientAsset — MIME 白名单与 immutable 缓存头
 * 4. composePanelDeclarations — scope=global/assembly 换算 when、装配过滤、
 *    资产就绪检查、非法声明 warning、面板 id 冲突；按身份的有效装配版本分组
 *    下发（同 panelId 多声明、歧义身份排除、同 id 冲突按身份判定）
 * 5. clientAssetUrlPath — 资产 URL 形态（来源是路径前缀，不是查询串）
 * 6. setupFeatureAssetRoutes — 真实 Express 上验证资产 URL 契约：插件按
 *    Web 标准相对入口模块解析同包子资源，对全局库存包与空间私有包都必须可达；
 *    空间私有资产不跨来源寻址；package / version / 空间段不逃出资产根
 *
 * 全部使用临时目录构造 fixture（真实 tgz 经系统 tar 打包，与导入链路同一
 * 归档形态），不读真实用户数据目录。
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative as pathRelative } from 'path';

const pathJoin = join;
import { Writable } from 'node:stream';
import crypto from 'crypto';

import {
  extractClientAssets,
  resolveClientAsset,
  resolveClientAssetWithHeal,
  ensureFacetExtracted,
  resetAssetHealCachesForTest,
  assetMimeFor,
  streamClientAsset,
  clientAssetUrlPath,
  versionAssetDir,
  versionServerDir,
} from '../server/feature-runtime/feature-assets.js';
import { composePanelDeclarations } from '../server/feature-runtime/plugin-ui.js';
import { setupFeatureAssetRoutes } from '../server/routes/feature-assets.js';
import http from 'node:http';
import express from 'express';

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'feature-assets-test-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// ── fixture：打包真实 tgz（package/ 前缀，npm pack 同构） ──────────

const pluginTgzFixtureCache = new Map();

function makePluginTgz({
  packageName = 'demo-plugin',
  version = '1.0.0',
  manifest = null,
  clientFiles = { 'index.js': 'export default {}' },
  serverFiles = null,
  archiveName = null,
} = {}) {
  const fixture = { packageName, version, manifest, clientFiles, serverFiles: serverFiles || {} };
  const key = JSON.stringify(fixture);
  const keyPart = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  let archiveBytes = pluginTgzFixtureCache.get(key);
  if (!archiveBytes) {
    const src = join(root, `pack-src-${keyPart}`);
    const pkgDir = join(src, 'package');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: packageName, version }));
    if (manifest) {
      writeFileSync(join(pkgDir, 'agentdev-feature.json'), JSON.stringify(manifest, null, 2));
    }
    for (const [name, content] of Object.entries(clientFiles)) {
      const file = join(pkgDir, 'client', name);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, content);
    }
    for (const [name, content] of Object.entries(serverFiles || {})) {
      const file = join(pkgDir, 'server', name);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, content);
    }
    // 相对路径 + cwd 打包：Windows GNU tar 会把 "C:\..." 盘符冒号当远程主机
    // 分隔符（与 catalog.js 同坑），相对路径对 GNU/BSD tar 都安全。
    const packedPath = join(root, `fixture-${keyPart}.tgz`);
    execFileSync('tar', ['-czf', pathRelative(root, packedPath), '-C', pathRelative(root, src), 'package'], { cwd: root });
    archiveBytes = readFileSync(packedPath);
    pluginTgzFixtureCache.set(key, archiveBytes);
  }
  const defaultArchiveName = `${packageName.replace(/[/\\]/g, '!')}-${version}-${keyPart}.tgz`;
  const archivePath = join(root, archiveName || defaultArchiveName);
  writeFileSync(archivePath, archiveBytes);
  const digest = `sha256:${crypto.createHash('sha256').update(archiveBytes).digest('hex')}`;
  return { archivePath, digest };
}

const uiManifest = (panels) => ({
  schemaVersion: 3,
  id: 'demo-plugin',
  entry: 'dist/index.js',
  ui: { panels },
});

// ── extractClientAssets ────────────────────────────────────────────

describe('extractClientAssets', async () => {
  it('extracts package/client to the versioned asset dir and records digest', async () => {
    const { archivePath, digest } = makePluginTgz();
    const assetsRoot = join(root, 'assets');
    const result = await extractClientAssets(
      { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest },
      { expectClient: true, assetsRoot },
    );
    assert.equal(result.extracted, true);
    assert.equal(result.fileCount, 1);
    const dir = versionAssetDir({ packageName: 'demo-plugin', version: '1.0.0' }, assetsRoot);
    assert.equal(readFileSync(join(dir, 'index.js'), 'utf8'), 'export default {}');
    assert.equal(readFileSync(join(dir, '.digest'), 'utf8').trim(), digest);
  });

  it('scopes package names to a single directory segment (@scope/name → @scope!name)', async () => {
    const { archivePath, digest } = makePluginTgz({ packageName: '@adv/demo', version: '0.1.0' });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath, packageName: '@adv/demo', version: '0.1.0', archiveDigest: digest },
      { expectClient: true, assetsRoot },
    );
    assert.ok(existsSync(join(assetsRoot, 'adv!demo', '0.1.0', 'index.js')));
  });

  it('is idempotent when re-importing the same digest', async () => {
    const { archivePath, digest } = makePluginTgz();
    const assetsRoot = join(root, 'assets');
    const args = { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest };
    await extractClientAssets(args, { expectClient: true, assetsRoot });
    const again = await extractClientAssets(args, { expectClient: true, assetsRoot });
    assert.equal(again.extracted, false);
  });

  it('rejects same version with a different digest (同版本不同字节)', async () => {
    const first = makePluginTgz();
    const second = makePluginTgz({ clientFiles: { 'index.js': 'export default { changed: true }' } });
    assert.notEqual(first.archivePath, second.archivePath, 'different fixture bytes use separate archive paths');
    assert.notEqual(readFileSync(first.archivePath).toString('hex'), readFileSync(second.archivePath).toString('hex'));
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: first.archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: first.digest },
      { expectClient: true, assetsRoot },
    );
    await assert.rejects(
      () => extractClientAssets(
        { archivePath: second.archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: second.digest },
        { expectClient: true, assetsRoot },
      ),
      (err) => err.code === 'asset-digest-conflict',
    );
  });

  it('rejects ui-declared package without client/ (包损坏)', async () => {
    const { archivePath, digest } = makePluginTgz({ clientFiles: {} });
    await assert.rejects(
      () => extractClientAssets(
        { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest },
        { expectClient: true, assetsRoot: join(root, 'assets') },
      ),
      (err) => err.code === 'client-assets-missing',
    );
  });

  it('skips extraction for plain packages without client/', async () => {
    const { archivePath, digest } = makePluginTgz({ clientFiles: {} });
    const result = await extractClientAssets(
      { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest },
      { assetsRoot: join(root, 'assets') },
    );
    assert.equal(result.extracted, false);
    assert.equal(result.fileCount, 0);
  });
});

// ── resolveClientAsset / MIME / 流式回包 ───────────────────────────

describe('resolveClientAsset', async () => {
  it('resolves a file inside the version dir', async () => {
    const { archivePath, digest } = makePluginTgz();
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest },
      { expectClient: true, assetsRoot },
    );
    const resolved = resolveClientAsset({ packageName: 'demo-plugin', version: '1.0.0', file: 'index.js' }, assetsRoot);
    assert.equal(resolved, join(versionAssetDir({ packageName: 'demo-plugin', version: '1.0.0' }, assetsRoot), 'index.js'));
  });

  it('rejects traversal, digest file, and malformed versions', async () => {
    const { archivePath, digest } = makePluginTgz();
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest },
      { expectClient: true, assetsRoot },
    );
    const cases = [
      { packageName: 'demo-plugin', version: '1.0.0', file: '../other/index.js' },
      { packageName: 'demo-plugin', version: '1.0.0', file: 'a/../../x.js' },
      { packageName: 'demo-plugin', version: '1.0.0', file: '.digest' },
      { packageName: 'demo-plugin', version: '1.0.0/x', file: 'index.js' },
      { packageName: 'demo-plugin', version: '1.0.0', file: '' },
      { packageName: 'demo-plugin', version: '9.9.9', file: 'index.js' },
      // package / version 两段同样按段白名单校验：`..`、分隔符、非包名形态一律不解析
      { packageName: '..', version: '..', file: 'index.js' },
      { packageName: '../other', version: '1.0.0', file: 'index.js' },
      { packageName: 'demo-plugin', version: '..', file: 'index.js' },
      { packageName: 'demo plugin', version: '1.0.0', file: 'index.js' },
    ];
    for (const item of cases) {
      assert.equal(resolveClientAsset(item, assetsRoot), null, JSON.stringify(item));
    }
  });

  it('maps extensions through the MIME whitelist', async () => {
    assert.match(assetMimeFor('a.js'), /javascript/);
    assert.match(assetMimeFor('b.css'), /css/);
    assert.match(assetMimeFor('c.woff2'), /font/);
    assert.equal(assetMimeFor('d.bin'), 'application/octet-stream');
  });

  it('streams with immutable cache headers', async () => {
    const { archivePath, digest } = makePluginTgz();
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest },
      { expectClient: true, assetsRoot },
    );
    const filePath = resolveClientAsset({ packageName: 'demo-plugin', version: '1.0.0', file: 'index.js' }, assetsRoot);
    const chunks = [];
    // 真 Writable 流承接 pipe（on/once/emit 由流基类提供），headers/set 模拟 Express res
    const res = new Writable({
      write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
    });
    res.headers = {};
    res.set = function set(name, value) { this.headers[name.toLowerCase()] = value; return this; };
    streamClientAsset(res, filePath);
    await new Promise((resolve) => res.on('finish', resolve));
    assert.match(res.headers['content-type'], /javascript/);
    assert.match(res.headers['cache-control'], /immutable/);
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'export default {}');
  });
});

// ── composePanelDeclarations ───────────────────────────────────────

function makeLayerTable(agentLayerConfig, globalLayerConfig) {
  const table = new Map();
  // global 层文件对全部身份共享（与生产 scope 层清单一致：global 是公共首层）
  const globalFile = join(root, 'layer-global.json');
  writeFileSync(globalFile, JSON.stringify(globalLayerConfig || {}, null, 2));
  const writeLayer = (agentId, sparse) => {
    const file = join(root, `layer-${agentId}.json`);
    writeFileSync(file, JSON.stringify(sparse, null, 2));
    return {
      layers: [
        { id: 'global', label: '全局', path: globalFile },
        { id: 'agent', label: 'agent', path: file },
      ],
    };
  };
  table.set('programming-helper', () => writeLayer('programming-helper', agentLayerConfig?.['programming-helper'] || {}));
  table.set('coder', () => writeLayer('coder', agentLayerConfig?.coder || {}));
  return table;
}

describe('composePanelDeclarations', async () => {
  it('可见性由装配层级决定：空间装配 → when 限定装配身份（scope 不参与裁决）', async () => {
    const mounted = makePluginTgz({
      packageName: 'mounted-plugin',
      version: '1.0.0',
      manifest: uiManifest([
        { id: 'mounted-panel', entry: 'index.js', scope: 'assembly' },
        { id: 'global-panel', entry: 'index.js', scope: 'global' },
      ]),
    });
    const assetsRoot = join(root, 'assets');
    for (const pkg of ['mounted-plugin']) {
      await extractClientAssets(
        { archivePath: mounted.archivePath, packageName: pkg, version: '1.0.0', archiveDigest: mounted.digest },
        { expectClient: true, assetsRoot },
      );
    }
    const table = makeLayerTable({
      'programming-helper': { 'mounted-plugin': { $mount: { package: 'mounted-plugin', version: '1.0.0' } } },
    });

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: table,
      assetsRoot,
    });

    assert.deepEqual(warnings, []);
    const mountedPanel = declarations.find((d) => d.panelId === 'mounted-panel');
    const globalPanel = declarations.find((d) => d.panelId === 'global-panel');
    // ADR-0046：scope 降级为装配建议，两个面板都按装配层级（空间级）限可见性
    assert.deepEqual(mountedPanel?.meta.when, { agentIds: ['programming-helper'] });
    assert.deepEqual(globalPanel?.meta.when, { agentIds: ['programming-helper'] });
    assert.equal(mountedPanel.url, '/protoclaw/feature-assets/mounted-plugin/1.0.0/index.js');
    assert.equal(mountedPanel.pluginId, 'mounted-panel');
  });

  it('清单声明的 isolation / react 随面板声明下发，未声明与非法值回落缺省（ADR-0056 §2 §4）', async () => {
    // 外部包把这两个字段写在 manifest ui.panels[]；下发的 meta 是前端唯一能读到的清单内容
    const made = makePluginTgz({
      packageName: 'isolation-plugin',
      version: '1.0.0',
      manifest: uiManifest([
        { id: 'isolated-panel', entry: 'index.js', scope: 'assembly', isolation: 'shadow', react: 'shared' },
        { id: 'plain-panel', entry: 'index.js', scope: 'assembly' },
        { id: 'bogus-panel', entry: 'index.js', scope: 'assembly', isolation: 'weird', react: 'vendor' },
      ]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: made.archivePath, packageName: 'isolation-plugin', version: '1.0.0', archiveDigest: made.digest },
      { expectClient: true, assetsRoot },
    );
    const table = makeLayerTable({
      'programming-helper': { 'isolation-plugin': { $mount: { package: 'isolation-plugin', version: '1.0.0' } } },
    });

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: table,
      assetsRoot,
    });

    assert.deepEqual(warnings, []);
    const meta = new Map(declarations.map((d) => [d.panelId, d.meta]));
    assert.equal(meta.get('isolated-panel').isolation, 'shadow');
    assert.equal(meta.get('isolated-panel').react, 'shared');
    // 两个字段始终下发（含缺省值）：前端按 meta 覆盖已注册的面板，缺字段不会把 shadow 改回 legacy
    assert.equal(meta.get('plain-panel').isolation, 'legacy');
    assert.equal(meta.get('plain-panel').react, 'bundled');
    assert.equal(meta.get('bogus-panel').isolation, 'legacy');
    assert.equal(meta.get('bogus-panel').react, 'bundled');
  });

  it('binding 归属级别随面板声明下发，未声明不下发且其余字段与改前一致（ADR-0059）', async () => {
    const made = makePluginTgz({
      packageName: 'binding-default-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'plain-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: made.archivePath, packageName: 'binding-default-plugin', version: '1.0.0', archiveDigest: made.digest },
      { expectClient: true, assetsRoot },
    );
    const table = makeLayerTable({
      'programming-helper': { 'binding-default-plugin': { $mount: { package: 'binding-default-plugin', version: '1.0.0' } } },
    });

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: table,
      assetsRoot,
    });

    assert.deepEqual(warnings, []);
    assert.equal(declarations.length, 1);
    // meta 整体深对比：不含 binding 键，且其余字段与引入前逐字段一致
    assert.deepEqual(declarations[0].meta, { react: 'bundled', isolation: 'legacy', when: { agentIds: ['programming-helper'] } });
  });

  it('binding 三种合法形状各自归一化下发（ADR-0059）', async () => {
    const made = makePluginTgz({
      packageName: 'binding-plugin',
      version: '1.0.0',
      manifest: uiManifest([
        { id: 'ws-panel', entry: 'index.js', binding: { level: 'workspace' } },
        { id: 'follow-panel', entry: 'index.js', binding: { level: 'conversation' } },
        { id: 'pinned-panel', entry: 'index.js', binding: { level: 'conversation', pin: true } },
      ]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: made.archivePath, packageName: 'binding-plugin', version: '1.0.0', archiveDigest: made.digest },
      { expectClient: true, assetsRoot },
    );
    const table = makeLayerTable({
      'programming-helper': { 'binding-plugin': { $mount: { package: 'binding-plugin', version: '1.0.0' } } },
    });

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: table,
      assetsRoot,
    });

    assert.deepEqual(warnings, []);
    const meta = new Map(declarations.map((d) => [d.panelId, d.meta]));
    // 工作空间级：每个工作空间一个实例，与对话无关；pin 只在对话级有意义，恒归一为 false
    assert.deepEqual(meta.get('ws-panel').binding, { level: 'workspace', pin: false });
    // 对话级、跟随：pin 缺省 false
    assert.deepEqual(meta.get('follow-panel').binding, { level: 'conversation', pin: false });
    // 对话级、可固定：被固定的对话各留一个实例
    assert.deepEqual(meta.get('pinned-panel').binding, { level: 'conversation', pin: true });
  });

  it('binding 非法形状返回 error：面板跳过下发并给出 warning（ADR-0059）', async () => {
    const made = makePluginTgz({
      packageName: 'binding-invalid-plugin',
      version: '1.0.0',
      manifest: uiManifest([
        { id: 'not-object-panel', entry: 'index.js', binding: 'workspace' },
        { id: 'global-panel', entry: 'index.js', binding: { level: 'global' } },
        { id: 'unknown-level-panel', entry: 'index.js', binding: { level: 'galaxy' } },
        { id: 'missing-level-panel', entry: 'index.js', binding: {} },
        { id: 'bad-pin-panel', entry: 'index.js', binding: { level: 'conversation', pin: 'yes' } },
        { id: 'sanity-panel', entry: 'index.js' },
      ]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: made.archivePath, packageName: 'binding-invalid-plugin', version: '1.0.0', archiveDigest: made.digest },
      { expectClient: true, assetsRoot },
    );
    const table = makeLayerTable({
      'programming-helper': { 'binding-invalid-plugin': { $mount: { package: 'binding-invalid-plugin', version: '1.0.0' } } },
    });

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: table,
      assetsRoot,
    });

    // 非法面板整条跳过，合法面板不受影响
    assert.deepEqual(declarations.map((d) => d.panelId), ['sanity-panel']);
    assert.equal(warnings.length, 5);
    assert.match(warnings[0], /面板 not-object-panel binding 非法（须为对象/);
    assert.match(warnings[1], /面板 global-panel binding level 非法（global 暂不开放/);
    assert.match(warnings[2], /面板 unknown-level-panel binding level 非法（galaxy/);
    assert.match(warnings[3], /面板 missing-level-panel binding level 非法（缺 level/);
    assert.match(warnings[4], /面板 bad-pin-panel binding pin 非法（须为布尔值/);
  });

  it('默认装配源（global 层 $mount）→ 面板可见范围 = opt-in 身份集合（ADR-0046 2026-11-19 修订）', async () => {
    const fixture = makePluginTgz({
      packageName: 'global-mounted-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'anywhere-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: fixture.archivePath, packageName: 'global-mounted-plugin', version: '1.0.0', archiveDigest: fixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({}, { 'global-mounted-plugin': { $mount: { package: 'global-mounted-plugin', version: '1.0.0' } } }),
      assetsRoot,
    });
    assert.deepEqual(warnings, []);
    const panel = declarations.find((d) => d.panelId === 'anywhere-panel');
    // 缺省注册身份（main/coder）均声明 defaultMounts → 默认装配源展开为其 agentId 集合
    assert.deepEqual(panel?.meta.when, { agentIds: ['programming-helper', 'coder'] });
  });

  it('默认装配源 opt-out：未声明 defaultMounts 的身份不展开 global 条目', async () => {
    const { registerIdentityScopes, IDENTITY_SCOPES } = await import('../server/feature-runtime/install-service.js');
    const snapshot = Object.entries(IDENTITY_SCOPES).map(([identity, scope]) => ({ identity, ...scope }));
    try {
      registerIdentityScopes([
        { identity: 'main', agentId: 'programming-helper', layerId: 'agent' },
        { identity: 'coder', agentId: 'coder', layerId: 'agent', defaultMounts: true },
      ]);
      const fixture = makePluginTgz({
        packageName: 'optout-plugin',
        version: '1.0.0',
        manifest: uiManifest([{ id: 'optout-panel', entry: 'index.js' }]),
      });
      const assetsRoot = join(root, 'assets');
      await extractClientAssets(
        { archivePath: fixture.archivePath, packageName: 'optout-plugin', version: '1.0.0', archiveDigest: fixture.digest },
        { expectClient: true, assetsRoot },
      );
      const { declarations, warnings } = await composePanelDeclarations({
        catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
        resolvers: makeLayerTable({}, { 'optout-plugin': { $mount: { package: 'optout-plugin', version: '1.0.0' } } }),
        assetsRoot,
      });
      assert.deepEqual(warnings, []);
      const panel = declarations.find((d) => d.panelId === 'optout-panel');
      assert.deepEqual(panel?.meta.when, { agentIds: ['coder'] });
    } finally {
      registerIdentityScopes(snapshot); // 替换式全局注册，恢复缺省不泄漏
    }
  });

  it('混合装配：默认装配源 + 空间身份并存 → 可见范围 = 身份并集', async () => {
    const fixture = makePluginTgz({
      packageName: 'mixed-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'mixed-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: fixture.archivePath, packageName: 'mixed-plugin', version: '1.0.0', archiveDigest: fixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable(
        { coder: { 'mixed-plugin': { $mount: { package: 'mixed-plugin', version: '1.0.0' } } } },
        { 'mixed-plugin': { $mount: { package: 'mixed-plugin', version: '1.0.0' } } },
      ),
      assetsRoot,
    });
    assert.deepEqual(declarations.find((d) => d.panelId === 'mixed-panel')?.meta.when, { agentIds: ['programming-helper', 'coder'] });
  });

  it('禁用装配（enabled:false）→ 面板不下发；启用装配并存时仍下发', async () => {
    const disabled = makePluginTgz({
      packageName: 'disabled-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'disabled-panel', entry: 'index.js' }]),
    });
    const enabledFixture = makePluginTgz({
      packageName: 'enabled-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'enabled-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: disabled.archivePath, packageName: 'disabled-plugin', version: '1.0.0', archiveDigest: disabled.digest },
      { expectClient: true, assetsRoot },
    );
    await extractClientAssets(
      { archivePath: enabledFixture.archivePath, packageName: 'enabled-plugin', version: '1.0.0', archiveDigest: enabledFixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': {
          'disabled-plugin': { $mount: { package: 'disabled-plugin', version: '1.0.0', enabled: false } },
          'enabled-plugin': { $mount: { package: 'enabled-plugin', version: '1.0.0' } },
        },
      }),
      assetsRoot,
    });
    assert.equal(declarations.find((d) => d.panelId === 'disabled-panel'), undefined, '禁用装配的面板不下发');
    assert.deepEqual(warnings, [], '禁用是显式处置，不是告警形态');
    const panel = declarations.find((d) => d.panelId === 'enabled-panel');
    assert.deepEqual(panel?.meta.when, { agentIds: ['programming-helper'] }, '启用装配不受禁用条目影响');
  });

  it('工作空间装配 + chat surfaces → 仅声明到指定身份的聊天面，不含工作空间首页', async () => {
    const fixture = makePluginTgz({
      packageName: 'chat-only-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'chat-only-panel', entry: 'index.js', when: { surfaces: ['chat'] } }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: fixture.archivePath, packageName: 'chat-only-plugin', version: '1.0.0', archiveDigest: fixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { 'chat-only-plugin': { $mount: { package: 'chat-only-plugin', version: '1.0.0' } } },
      }),
      assetsRoot,
    });
    assert.deepEqual(declarations.find((d) => d.panelId === 'chat-only-panel')?.meta.when, {
      agentIds: ['programming-helper'],
      surfaces: ['chat'],
    });
  });

  it('global 层禁用装配 → 全局面板不下发', async () => {
    const fixture = makePluginTgz({
      packageName: 'global-disabled-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'gd-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: fixture.archivePath, packageName: 'global-disabled-plugin', version: '1.0.0', archiveDigest: fixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({}, { 'global-disabled-plugin': { $mount: { package: 'global-disabled-plugin', version: '1.0.0', enabled: false } } }),
      assetsRoot,
    });
    assert.equal(declarations.find((d) => d.panelId === 'gd-panel'), undefined);
  });

  it('未装配不下发：含作者标注 scope=global 的面板（导入 ≠ 可用，ADR-0046）', async () => {
    const fixture = makePluginTgz({
      packageName: 'unmounted-plugin',
      manifest: uiManifest([{ id: 'gone-panel', entry: 'index.js' }, { id: 'gone-global', entry: 'index.js', scope: 'global' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: fixture.archivePath, packageName: 'unmounted-plugin', version: '1.0.0', archiveDigest: fixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({}),
      assetsRoot,
    });
    assert.equal(declarations.find((d) => d.panelId === 'gone-panel'), undefined);
    assert.equal(declarations.find((d) => d.panelId === 'gone-global'), undefined);
  });

  it('版本钉装配：catalog 存在更高版本不跟随，按装配版本下发', async () => {
    const old = makePluginTgz({
      packageName: 'pinned-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'pinned-panel', entry: 'index.js' }]),
    });
    const newer = makePluginTgz({
      packageName: 'pinned-plugin',
      version: '1.1.0',
      manifest: uiManifest([{ id: 'pinned-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: old.archivePath, packageName: 'pinned-plugin', version: '1.0.0', archiveDigest: old.digest },
      { expectClient: true, assetsRoot },
    );
    await extractClientAssets(
      { archivePath: newer.archivePath, packageName: 'pinned-plugin', version: '1.1.0', archiveDigest: newer.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { 'pinned-plugin': { $mount: { package: 'pinned-plugin', version: '1.0.0' } } },
      }),
      assetsRoot,
    });
    const panel = declarations.find((d) => d.panelId === 'pinned-panel');
    assert.equal(panel?.version, '1.0.0');
    assert.ok(panel?.url.includes('/1.0.0/'));
  });

  it('装配版本已不在仓库：跳过下发并出警告', async () => {
    makePluginTgz({
      packageName: 'ghost-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'ghost-panel', entry: 'index.js' }]),
    });
    // 包仍在仓库（1.0.0），装配声明指向不存在的 1.1.0
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { 'ghost-plugin': { $mount: { package: 'ghost-plugin', version: '1.1.0' } } },
      }),
      assetsRoot: join(root, 'assets'),
    });
    assert.equal(declarations.length, 0);
    assert.ok(warnings.some((w) => w.includes('ghost-plugin') && w.includes('不在仓库')));
  });

  it('tgz 手拷未走导入：声明合成的自愈解出后正常下发面板（#9）', async () => {
    makePluginTgz({
      packageName: 'no-asset-plugin',
      manifest: uiManifest([{ id: 'no-asset-panel', entry: 'index.js' }]),
    });
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { 'no-asset-plugin': { $mount: { package: 'no-asset-plugin', version: '1.0.0' } } },
      }),
      assetsRoot: join(root, 'assets'), // 从未解出
    });
    assert.deepEqual(warnings, []);
    assert.equal(declarations.length, 1);
    assert.equal(declarations[0].panelId, 'no-asset-panel');
    // 自愈解出的资产可被 serve 层直接解析（URL 链路闭环）
    const served = await resolveClientAssetWithHeal(
      { packageName: 'no-asset-plugin', version: '1.0.0', file: 'index.js' },
      { catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') }, assetsRoot: join(root, 'assets') },
    );
    assert.ok(served);
    assert.equal(readFileSync(served, 'utf8'), 'export default {}');
  });

  it('client 面解出自愈不可达（tgz 声明了 ui 面但无 client/）：面板跳过下发并警告', async () => {
    // manifest 带 ui 面声明、tgz 内却无 client/ 目录：自愈解出必然无产物
    // （extractClientAssets 无该面返回 extracted:false），面板级检查按缺失跳过。
    makePluginTgz({
      packageName: 'broken-no-client',
      clientFiles: {},
      manifest: uiManifest([{ id: 'p-no-client', entry: 'index.js' }]),
    });
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { 'broken-no-client': { $mount: { package: 'broken-no-client', version: '1.0.0' } } },
      }),
      assetsRoot: join(root, 'assets'),
    });
    assert.equal(declarations.length, 0);
    assert.ok(warnings.some((w) => w.includes('broken-no-client') && w.includes('未解出')));
  });

  it('默认装配源 + 身份层 $mount: null 卸载 → 该身份不在可见范围', async () => {
    const fixture = makePluginTgz({
      packageName: 'unmount-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'unmount-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: fixture.archivePath, packageName: 'unmount-plugin', version: '1.0.0', archiveDigest: fixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      // coder 在身份层 $mount: null 卸载（工具面也不装它），面板可见范围必须同步
      resolvers: makeLayerTable(
        { coder: { 'unmount-plugin': { $mount: null } } },
        { 'unmount-plugin': { $mount: { package: 'unmount-plugin', version: '1.0.0' } } },
      ),
      assetsRoot,
    });
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      declarations.find((d) => d.panelId === 'unmount-panel')?.meta.when,
      { agentIds: ['programming-helper'] },
    );
  });

  it('默认装配源 + 身份层 enabled:false 覆盖 → 该身份不在可见范围', async () => {
    const fixture = makePluginTgz({
      packageName: 'disable-override-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'disable-override-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    await extractClientAssets(
      { archivePath: fixture.archivePath, packageName: 'disable-override-plugin', version: '1.0.0', archiveDigest: fixture.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      // 身份层整体覆盖前层 $mount：coder 的生效装配是禁用态（面板不下发）
      resolvers: makeLayerTable(
        { coder: { 'disable-override-plugin': { $mount: { package: 'disable-override-plugin', version: '1.0.0', enabled: false } } } },
        { 'disable-override-plugin': { $mount: { package: 'disable-override-plugin', version: '1.0.0' } } },
      ),
      assetsRoot,
    });
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      declarations.find((d) => d.panelId === 'disable-override-panel')?.meta.when,
      { agentIds: ['programming-helper'] },
    );
  });

  it('两个身份装配同一包的不同版本 → 各下发一条声明，when.agentIds 不重叠', async () => {
    const oldVersion = makePluginTgz({
      packageName: 'split-version-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'split-panel', entry: 'index.js' }]),
    });
    const newVersion = makePluginTgz({
      packageName: 'split-version-plugin',
      version: '1.1.0',
      manifest: uiManifest([{ id: 'split-panel', entry: 'index.js' }]),
    });
    const assetsRoot = join(root, 'assets');
    for (const [fixture, version] of [[oldVersion, '1.0.0'], [newVersion, '1.1.0']]) {
      await extractClientAssets(
        { archivePath: fixture.archivePath, packageName: 'split-version-plugin', version, archiveDigest: fixture.digest },
        { expectClient: true, assetsRoot },
      );
    }
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      // 每个身份钉自己的版本（工具面各算各的，UI 面必须同口径）
      resolvers: makeLayerTable({
        'programming-helper': { 'split-version-plugin': { $mount: { package: 'split-version-plugin', version: '1.0.0' } } },
        coder: { 'split-version-plugin': { $mount: { package: 'split-version-plugin', version: '1.1.0' } } },
      }),
      assetsRoot,
    });
    assert.deepEqual(warnings, []);
    assert.equal(declarations.length, 2);
    const byAgent = new Map(declarations.map((d) => [d.meta.when.agentIds.join(','), d]));
    const oldPanel = byAgent.get('programming-helper');
    const newPanel = byAgent.get('coder');
    assert.equal(oldPanel?.version, '1.0.0');
    assert.ok(oldPanel.url.includes('/1.0.0/'));
    assert.equal(newPanel?.version, '1.1.0');
    assert.ok(newPanel.url.includes('/1.1.0/'));
  });

  it('同包同版本、一个身份用空间私有包另一个用全局包 → 两条声明，来源 URL 前缀不同', async () => {
    const manifest = uiManifest([{ id: 'split-source-panel', entry: 'index.js' }]);
    const globalTgz = makePluginTgz({
      packageName: 'split-source-plugin', version: '1.0.0', manifest, clientFiles: { 'index.js': 'global' },
    });
    const officialRoot = join(root, 'official-repo');
    mkdirSync(officialRoot, { recursive: true });
    renameSync(globalTgz.archivePath, join(officialRoot, 'split-source-plugin-1.0.0.tgz'));
    // 同名同版本、不同字节的私有包（各自 digest 独立，ADR-0052 §7）
    const privateTgz = makePluginTgz({
      packageName: 'split-source-plugin', version: '1.0.0', manifest, clientFiles: { 'index.js': 'private' },
    });
    const workspaceRoot = join(root, 'ws-repo');
    mkdirSync(workspaceRoot, { recursive: true });
    renameSync(privateTgz.archivePath, join(workspaceRoot, 'split-source-plugin-1.0.0.tgz'));

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: {
        userRoot: join(root, 'user-empty'),
        officialRoot,
        workspaceRoots: { coder: workspaceRoot },
      },
      resolvers: makeLayerTable({
        'programming-helper': { 'split-source-plugin': { $mount: { package: 'split-source-plugin', version: '1.0.0' } } },
        coder: { 'split-source-plugin': { $mount: { package: 'split-source-plugin', version: '1.0.0' } } },
      }),
      assetsRoot: join(root, 'assets'),
    });
    assert.deepEqual(warnings, []);
    assert.equal(declarations.length, 2);
    const byAgent = new Map(declarations.map((d) => [d.meta.when.agentIds.join(','), d]));
    assert.equal(
      byAgent.get('programming-helper')?.url,
      '/protoclaw/feature-assets/split-source-plugin/1.0.0/index.js',
    );
    assert.equal(
      byAgent.get('coder')?.url,
      '/protoclaw/feature-assets/workspaces/coder/split-source-plugin/1.0.0/index.js',
    );
  });

  it('同包挂在两个装配名下且版本不同 → 该身份被排除并告警，其他身份不受影响', async () => {
    for (const version of ['1.0.0', '1.1.0']) {
      makePluginTgz({
        packageName: 'ambiguous-plugin',
        version,
        manifest: uiManifest([{ id: 'ambiguous-panel', entry: 'index.js' }]),
      });
    }
    const assetsRoot = join(root, 'assets');
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        // 同一身份把同包挂两次（装配名不同、版本不同）：实现版本无法确定
        'programming-helper': {
          'ambiguous-alpha': { $mount: { package: 'ambiguous-plugin', version: '1.0.0' } },
          'ambiguous-beta': { $mount: { package: 'ambiguous-plugin', version: '1.1.0' } },
        },
      }),
      assetsRoot,
    });
    assert.equal(declarations.length, 0, '歧义身份不下发面板');
    assert.ok(
      warnings.some((w) => w.includes('ambiguous-plugin') && w.includes('programming-helper') && w.includes('多个生效装配')),
      `应有歧义告警：${JSON.stringify(warnings)}`,
    );
  });

  it('带统一设置的包在一个身份有两条同版本装配时不下发面板，其他身份照常', async () => {
    const packageName = 'shared-settings-panel';
    const mount = { $mount: { package: packageName, version: '1.0.0' } };
    makePluginTgz({
      packageName,
      manifest: {
        ...uiManifest([{ id: 'settings-panel', entry: 'index.js' }]),
        pluginSettings: { fields: { library: { schema: { type: 'string' }, exposeToUi: true } } },
      },
    });
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: root, officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { alpha: mount, beta: mount },
        coder: { alpha: mount },
      }),
      assetsRoot: join(root, 'assets'),
    });
    assert.equal(declarations.length, 1);
    assert.equal(declarations[0].panelId, 'settings-panel');
    assert.ok(declarations[0].meta.pluginSettings, '使用带统一设置的真实清单');
    assert.deepEqual(declarations[0].meta.when.agentIds, ['coder']);
    assert.ok(warnings.some((warning) => warning.includes(packageName) && warning.includes('programming-helper')));
  });

  it('两个包提供同一面板 id：同一身份同时装配时告警且只下发先到者', async () => {
    // 两个包分处官方区与用户区：扫描顺序固定（官方先），"先到先得"因此可断言
    const first = makePluginTgz({
      packageName: 'first-provider',
      manifest: uiManifest([{ id: 'shared-panel', entry: 'index.js' }]),
    });
    const officialRoot = join(root, 'official-repo');
    mkdirSync(officialRoot, { recursive: true });
    renameSync(first.archivePath, join(officialRoot, 'first-provider-1.0.0.tgz'));
    makePluginTgz({
      packageName: 'second-provider',
      manifest: uiManifest([{ id: 'shared-panel', entry: 'index.js' }]),
    });

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot },
      resolvers: makeLayerTable({
        'programming-helper': {
          'first-provider': { $mount: { package: 'first-provider', version: '1.0.0' } },
          'second-provider': { $mount: { package: 'second-provider', version: '1.0.0' } },
        },
      }),
      assetsRoot: join(root, 'assets'),
    });
    assert.equal(declarations.length, 1);
    assert.equal(declarations[0].package, 'first-provider');
    assert.deepEqual(declarations[0].meta.when.agentIds, ['programming-helper']);
    assert.ok(
      warnings.some((w) => w.includes("面板 id 'shared-panel' 冲突") && w.includes('programming-helper')),
      `冲突告警应点名身份：${JSON.stringify(warnings)}`,
    );
  });

  it('两个包提供同一面板 id：分别被不同身份装配时两条都下发', async () => {
    const first = makePluginTgz({
      packageName: 'first-provider',
      manifest: uiManifest([{ id: 'shared-panel', entry: 'index.js' }]),
    });
    const officialRoot = join(root, 'official-repo');
    mkdirSync(officialRoot, { recursive: true });
    renameSync(first.archivePath, join(officialRoot, 'first-provider-1.0.0.tgz'));
    makePluginTgz({
      packageName: 'second-provider',
      manifest: uiManifest([{ id: 'shared-panel', entry: 'index.js' }]),
    });

    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot },
      resolvers: makeLayerTable({
        'programming-helper': { 'first-provider': { $mount: { package: 'first-provider', version: '1.0.0' } } },
        coder: { 'second-provider': { $mount: { package: 'second-provider', version: '1.0.0' } } },
      }),
      assetsRoot: join(root, 'assets'),
    });
    assert.deepEqual(warnings, [], '不同身份各用各的实现，不算冲突');
    assert.deepEqual(
      declarations.map((d) => [d.panelId, d.package, d.meta.when.agentIds.join(',')]),
      [
        ['shared-panel', 'first-provider', 'programming-helper'],
        ['shared-panel', 'second-provider', 'coder'],
      ],
    );
  });

  it('collects warnings for invalid declarations instead of failing the whole catalog', async () => {
    const assetsRoot = join(root, 'assets');
    const broken = makePluginTgz({
      packageName: 'broken-plugin',
      manifest: uiManifest([
        { entry: 'index.js' }, // 缺 id
        { id: 'bad-entry', entry: '../../etc/passwd' }, // entry 穿越
        { id: 'bad-scope', entry: 'index.js', scope: 'everywhere' }, // scope 非法
        { id: 'ok-panel', entry: 'index.js', scope: 'global', order: 5, label: { zh: '正常', en: 'OK' } },
      ]),
    });
    await extractClientAssets(
      { archivePath: broken.archivePath, packageName: 'broken-plugin', version: '1.0.0', archiveDigest: broken.digest },
      { expectClient: true, assetsRoot },
    );
    const { declarations, warnings } = await composePanelDeclarations({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { 'broken-plugin': { $mount: { package: 'broken-plugin', version: '1.0.0' } } },
      }),
      assetsRoot,
    });
    const ids = declarations.map((d) => d.panelId);
    assert.deepEqual(ids, ['ok-panel']);
    assert.equal(warnings.filter((w) => w.includes('broken-plugin')).length, 3);
    assert.equal(declarations[0].meta.order, 5);
    assert.deepEqual(declarations[0].meta.label, { zh: '正常', en: 'OK' });
  });
});

// ── 资产自愈（懒解出）──────────────────────────────────────────────

describe('资产自愈（ensureFacetExtracted / resolveClientAssetWithHeal）', () => {
  beforeEach(() => {
    resetAssetHealCachesForTest();
  });

  /** 把 fixture tgz 挪进"仓库"，返回 catalogRoots（隔离注入）。 */
  function seedRepository(tgzPath, fileName) {
    const repoRoot = join(root, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    renameSync(tgzPath, join(repoRoot, fileName));
    return { userRoot: repoRoot, officialRoot: join(root, 'official-empty') };
  }

  it('client 面：解出目录缺失时从仓库 tgz 现场解出，资产可读（URL 目录段名形态）', async () => {
    const { archivePath } = makePluginTgz({
      packageName: '@adv/demo',
      version: '0.2.0',
      manifest: uiManifest([{ id: 'p1', entry: 'index.js' }]),
    });
    const catalogRoots = seedRepository(archivePath, 'adv!demo-0.2.0.tgz');
    const assetsRoot = join(root, 'assets'); // 从未解出
    const filePath = await resolveClientAssetWithHeal(
      { packageName: 'adv!demo', version: '0.2.0', file: 'index.js' }, // URL 段名形态（@ 不保留）
      { catalogRoots, assetsRoot },
    );
    assert.ok(filePath, '自愈后应解析出资产路径');
    assert.equal(readFileSync(filePath, 'utf8'), 'export default {}');
  });

  it('catalog 查无时降级 404 语义；60s 负缓存内补上 tgz 仍不自愈；TTL 过期后恢复', async (t) => {
    const catalogRoots = { userRoot: join(root, 'repo'), officialRoot: join(root, 'official-empty') };
    mkdirSync(catalogRoots.userRoot, { recursive: true });
    const opts = { catalogRoots, assetsRoot: join(root, 'assets') };
    const params = { packageName: 'ghost-plugin', version: '1.0.0', file: 'index.js' };

    // 仓库为空：自愈不可达，按缺失处理（null，不抛错）
    assert.equal(await resolveClientAssetWithHeal(params, opts), null);

    // 补上 tgz：负缓存仍在有效期，不重扫 catalog，结果不变。
    // 若没有负缓存，这次调用会重扫并自愈成功（返回非 null）——断言因此有区分度。
    const { archivePath } = makePluginTgz({ packageName: 'ghost-plugin', version: '1.0.0' });
    renameSync(archivePath, join(catalogRoots.userRoot, 'ghost-plugin-1.0.0.tgz'));
    assert.equal(await resolveClientAssetWithHeal(params, opts), null);

    // 快进 61s（锚定真实时钟，避免 mock 从 0 起算导致负缓存永不过期）：缓存过期，自愈成功
    t.mock.timers.enable({ time: ['Date'], now: Date.now() });
    t.mock.timers.tick(61_000);
    assert.ok(await resolveClientAssetWithHeal(params, opts));
  });

  it('server 面：ensureFacetExtracted(facet=server) 从仓库 tgz 解出，目录按 versionServerDir 可寻址', async () => {
    const { archivePath } = makePluginTgz({
      packageName: 'srv-heal',
      version: '0.1.0',
      manifest: { schemaVersion: 3, id: 'srv-heal', entry: 'dist/index.js', server: { entry: 'index.js', prefix: 'srv-heal' } },
      clientFiles: {},
      serverFiles: { 'index.js': 'export default { registerRoutes() {} };\n' },
    });
    const catalogRoots = seedRepository(archivePath, 'srv-heal-0.1.0.tgz');
    const serverRoot = join(root, 'srv'); // 从未解出
    const result = await ensureFacetExtracted(
      { packageName: 'srv-heal', version: '0.1.0', facet: 'server' },
      { catalogRoots, serverRoot },
    );
    assert.equal(result.healed, true);
    assert.equal(result.fileCount, 2); // index.js + 自动补写的 package.json ESM 标记
    const entryPath = join(versionServerDir({ packageName: 'srv-heal', version: '0.1.0' }, serverRoot), 'index.js');
    assert.ok(existsSync(entryPath), 'server 入口应已解出到版本目录');
  });

  it('同坐标并发自愈不互踩：两个并发调用都成功且产物完整', async () => {
    const { archivePath } = makePluginTgz({ packageName: 'par-heal', version: '1.0.0', manifest: uiManifest([{ id: 'p1', entry: 'index.js' }]) });
    const catalogRoots = seedRepository(archivePath, 'par-heal-1.0.0.tgz');
    const opts = { catalogRoots, assetsRoot: join(root, 'assets') };
    const args = { packageName: 'par-heal', version: '1.0.0', facet: 'client' };
    const [first, second] = await Promise.all([
      ensureFacetExtracted(args, opts),
      ensureFacetExtracted(args, opts),
    ]);
    // rm+untar 非原子：无 inflight 去重时并发重入会互踩（目录半写/ENOENT）。
    // 此处断言并发正确性（都成功、产物完整可读）；"只解出一次"由 inflight 共享保证。
    assert.equal(first.healed, true);
    assert.equal(second.healed, true);
    const filePath = await resolveClientAsset({ packageName: 'par-heal', version: '1.0.0', file: 'index.js' }, opts.assetsRoot);
    assert.ok(filePath);
    assert.equal(readFileSync(filePath, 'utf8'), 'export default {}');
  });

  it('目录存在但文件缺失（包损坏）不触发自愈，保持 404 如实', async () => {
    const { archivePath } = makePluginTgz({
      packageName: 'damaged-plugin',
      version: '1.0.0',
      manifest: uiManifest([{ id: 'p1', entry: 'index.js' }]),
      clientFiles: { 'index.js': 'export default {}', 'extra.css': 'body{}' },
    });
    const catalogRoots = seedRepository(archivePath, 'damaged-plugin-1.0.0.tgz');
    const assetsRoot = join(root, 'assets');
    // 正常解出后删掉其中一个文件：目录仍在，内容残缺
    await ensureFacetExtracted({ packageName: 'damaged-plugin', version: '1.0.0', facet: 'client' }, { catalogRoots, assetsRoot });
    rmSync(join(versionAssetDir({ packageName: 'damaged-plugin', version: '1.0.0' }, assetsRoot), 'extra.css'));
    // 请求已删除的文件：目录存在 → 不自愈（否则会掩盖包损坏），null 如实
    assert.equal(
      await resolveClientAssetWithHeal({ packageName: 'damaged-plugin', version: '1.0.0', file: 'extra.css' }, { catalogRoots, assetsRoot }),
      null,
    );
  });
});

// ── 空间私有包资产分区（ADR-0052 §7） ───────────────────────────────

describe('空间私有包资产分区', () => {
  it('带 scopeAgentId 时解出到注入根的 workspaces/<agentId>/feature-assets，全局资产目录不受影响', async () => {
    const { archivePath, digest } = makePluginTgz();
    const assetsRoot = join(root, 'assets-base');
    await extractClientAssets(
      { archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: digest, scopeAgentId: 'programming-helper' },
      { expectClient: true, assetsRoot },
    );

    const scopedDir = versionAssetDir(
      { packageName: 'demo-plugin', version: '1.0.0', scopeAgentId: 'programming-helper' },
      assetsRoot,
    );
    assert.ok(scopedDir.includes(pathJoin('workspaces', 'programming-helper', 'feature-assets')));
    assert.equal(readFileSync(pathJoin(scopedDir, 'index.js'), 'utf8'), 'export default {}');

    // 全局（无 scope）目录未被写入
    const globalDir = versionAssetDir({ packageName: 'demo-plugin', version: '1.0.0' }, assetsRoot);
    assert.equal(existsSync(pathJoin(globalDir, 'index.js')), false);

    // 带 scope 解析命中空间目录；不带 scope 解析不到（未解出全局）
    const scopedHit = resolveClientAsset(
      { packageName: 'demo-plugin', version: '1.0.0', file: 'index.js', scopeAgentId: 'programming-helper' },
      assetsRoot,
    );
    assert.ok(scopedHit);
    assert.equal(resolveClientAsset({ packageName: 'demo-plugin', version: '1.0.0', file: 'index.js' }, assetsRoot), null);
  });

  it('同名同版本不同字节可跨来源并存（空间与全局各自 digest 独立）', async () => {
    const assetsRoot = join(root, 'assets-base');
    const globalPkg = makePluginTgz({ clientFiles: { 'index.js': 'global' } });
    // 同名同版本、不同内容的第二个 tgz（makePluginTgz 输出路径按包名+版本，先搬走）
    const { archivePath: privateTgz, digest: privateDigest } = makePluginTgz({
      clientFiles: { 'index.js': 'private' },
      archiveName: 'private-demo-plugin-1.0.0.tgz',
    });

    await extractClientAssets(
      { archivePath: globalPkg.archivePath, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: globalPkg.digest },
      { assetsRoot },
    );
    await extractClientAssets(
      { archivePath: privateTgz, packageName: 'demo-plugin', version: '1.0.0', archiveDigest: privateDigest, scopeAgentId: 'coder' },
      { expectClient: true, assetsRoot },
    );

    const globalHit = resolveClientAsset({ packageName: 'demo-plugin', version: '1.0.0', file: 'index.js' }, assetsRoot);
    const privateHit = resolveClientAsset(
      { packageName: 'demo-plugin', version: '1.0.0', file: 'index.js', scopeAgentId: 'coder' },
      assetsRoot,
    );
    assert.equal(readFileSync(globalHit, 'utf8'), 'global');
    assert.equal(readFileSync(privateHit, 'utf8'), 'private');
  });
});

// ── 资产 URL 形态（声明合成与资产路由的共同契约）────────────────────

describe('clientAssetUrlPath', () => {
  it('全局库存包不带来源前缀；空间私有包带 workspaces/<agentId>/ 前缀；npm scope 写成目录段形态 "!"', () => {
    assert.equal(
      clientAssetUrlPath({ packageName: 'demo-plugin', version: '1.0.0', file: 'index.js' }),
      '/protoclaw/feature-assets/demo-plugin/1.0.0/index.js',
    );
    assert.equal(
      clientAssetUrlPath({ packageName: '@adv/demo', version: '0.2.0', file: 'panels/x.js', scopeAgentId: 'programming-helper' }),
      '/protoclaw/feature-assets/workspaces/programming-helper/adv!demo/0.2.0/panels/x.js',
    );
  });
});

// ── 资产路由（真实 Express + 随机端口）─────────────────────────────

/** 真实 Express app + 随机端口，只挂资产路由（隔离注入，不读真实用户目录）。 */
async function startAssetServer(options) {
  const app = express();
  setupFeatureAssetRoutes(app, options);
  const server = http.createServer(app);
  const port = await listenHttp(server).then(() => server.address().port);
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const PLUGIN_WITH_SUB_ASSET = {
  packageName: 'demo-ui',
  clientFiles: { 'index.js': 'export default {}', 'assets/worker.mjs': 'self.onmessage = () => {}' },
};

/** 空间私有 fixture：tgz 放进 programming-helper 的私有仓并装配给该身份，返回路由的隔离注入参数。 */
function makePrivateInstall({ packageName, clientFiles }) {
  const made = makePluginTgz({
    packageName,
    manifest: uiManifest([{ id: `${packageName}-panel`, entry: 'index.js' }]),
    clientFiles,
  });
  const workspaceRoot = join(root, 'ws-repo');
  mkdirSync(workspaceRoot, { recursive: true });
  renameSync(made.archivePath, join(workspaceRoot, `${packageName}-1.0.0.tgz`));
  return {
    catalogRoots: {
      userRoot: join(root, 'user-empty'),
      officialRoot: join(root, 'official-empty'),
      workspaceRoots: { 'programming-helper': workspaceRoot },
    },
    resolvers: makeLayerTable({
      'programming-helper': { [packageName]: { $mount: { package: packageName, version: '1.0.0' } } },
    }),
    assetsRoot: join(root, 'assets'),
  };
}

/** 经声明接口取面板入口 URL（声明合成同时完成 client 面解出）。 */
async function fetchPanelEntryUrl(server, panelId) {
  const body = await (await fetch(`${server.base}/api/feature-ui/declarations`)).json();
  const panel = body.declarations.find((d) => d.panelId === panelId);
  assert.ok(panel, `面板应下发：warnings=${JSON.stringify(body.warnings)}`);
  return panel.url;
}

describe('资产路由：插件相对入口模块引用同包子资源', () => {
  beforeEach(() => {
    resetAssetHealCachesForTest();
  });

  it('空间私有包：入口 URL 经浏览器相对解析得到的子资源 URL 返回 200 且内容正确', async () => {
    // 契约（ADR-0052 §7）：插件只管相对自己的入口模块引用同包文件（Web 标准写法
    // new URL('assets/x', import.meta.url)），不感知、也不该感知包的安装来源。
    // 相对解析会丢弃基址的查询串，来源因此必须留在路径里。
    const server = await startAssetServer(makePrivateInstall(PLUGIN_WITH_SUB_ASSET));
    try {
      const entryUrl = await fetchPanelEntryUrl(server, 'demo-ui-panel');
      assert.equal((await fetch(`${server.base}${entryUrl}`)).status, 200, '面板入口本身应可达');
      const workerUrl = new URL('assets/worker.mjs', `${server.base}${entryUrl}`);
      const res = await fetch(workerUrl);
      assert.equal(res.status, 200, `入口 ${entryUrl} 相对解析出的 ${workerUrl.pathname} 应可达`);
      assert.equal(await res.text(), 'self.onmessage = () => {}');
    } finally {
      await server.close();
    }
  });

  it('全局库存包：同一条规则成立（入口不带来源前缀，子资源相对可达）', async () => {
    makePluginTgz({
      packageName: 'demo-ui',
      manifest: uiManifest([{ id: 'demo-ui-panel', entry: 'index.js' }]),
      clientFiles: PLUGIN_WITH_SUB_ASSET.clientFiles,
    });
    const server = await startAssetServer({
      catalogRoots: { userRoot: join(root), officialRoot: join(root, 'official-empty') },
      resolvers: makeLayerTable({
        'programming-helper': { 'demo-ui': { $mount: { package: 'demo-ui', version: '1.0.0' } } },
      }),
      assetsRoot: join(root, 'assets'),
    });
    try {
      const entryUrl = await fetchPanelEntryUrl(server, 'demo-ui-panel');
      assert.equal(entryUrl, '/protoclaw/feature-assets/demo-ui/1.0.0/index.js');
      const res = await fetch(new URL('assets/worker.mjs', `${server.base}${entryUrl}`));
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'self.onmessage = () => {}');
    } finally {
      await server.close();
    }
  });
});

describe('资产路由：空间私有资产不跨来源寻址', () => {
  beforeEach(() => {
    resetAssetHealCachesForTest();
  });

  it('去掉来源前缀、换成别的空间、或改用查询串都拿不到私有包资产，且不留下越界解出物', async () => {
    const options = makePrivateInstall(PLUGIN_WITH_SUB_ASSET);
    const server = await startAssetServer(options);
    try {
      await fetchPanelEntryUrl(server, 'demo-ui-panel'); // 先经声明完成空间目录解出
      const unreached = [
        '/protoclaw/feature-assets/demo-ui/1.0.0/assets/worker.mjs',
        '/protoclaw/feature-assets/demo-ui/1.0.0/assets/worker.mjs?ws=programming-helper',
        '/protoclaw/feature-assets/workspaces/coder/demo-ui/1.0.0/assets/worker.mjs',
      ];
      for (const path of unreached) {
        const res = await fetch(`${server.base}${path}`);
        const body = await res.text();
        assert.equal(res.status, 404, `${path} 不应可达（实际 ${res.status}：${body.slice(0, 80)}）`);
      }
      // 自愈只认同来源归档：请求不存在的全局/别的空间坐标，不得把私有包解到那两个来源目录
      //（否则日后导入同名同版本的全局包会撞 digest 冲突）
      assert.equal(existsSync(join(options.assetsRoot, 'demo-ui')), false, '全局资产目录不应出现空间私有包');
      assert.equal(existsSync(join(options.assetsRoot, 'workspaces', 'coder')), false, '别的空间目录不应被写入');
    } finally {
      await server.close();
    }
  });
});

describe('资产路由：路径穿越防护覆盖 package / version / 空间段', () => {
  beforeEach(() => {
    resetAssetHealCachesForTest();
  });

  it('任一路径段带编码 .. 都读不到资产根之外的文件', async () => {
    // 资产根 = <root>/assets；在资产根之外放一个可读文件作靶子
    mkdirSync(join(root, 'outside', 'inner'), { recursive: true });
    writeFileSync(join(root, 'outside', 'inner', 'secret.txt'), 'outside-the-assets-root');
    const server = await startAssetServer({
      catalogRoots: { userRoot: join(root, 'user-empty'), officialRoot: join(root, 'official-empty') },
      assetsRoot: join(root, 'assets'),
    });
    try {
      const attempts = [
        '/protoclaw/feature-assets/%2E%2E/outside/inner/secret.txt', // package = ..
        '/protoclaw/feature-assets/..%2Foutside/inner/secret.txt', // package = ../outside
        '/protoclaw/feature-assets/demo-ui/%2E%2E/outside/inner/secret.txt', // version = ..
        '/protoclaw/feature-assets/workspaces/%2E%2E/demo-ui/1.0.0/secret.txt', // 空间段 = ..
      ];
      for (const path of attempts) {
        const res = await fetch(`${server.base}${path}`);
        const body = await res.text();
        assert.equal(res.status, 404, `${path} 不应读到资产根之外的文件（实际 ${res.status}：${body.slice(0, 80)}）`);
      }
    } finally {
      await server.close();
    }
  });
});
