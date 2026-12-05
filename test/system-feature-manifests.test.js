/**
 * 配置面条目来源（`/protoclaw/system_feature_manifests`）。
 *
 * 期望形态：条目取自 feature 自声明的静态 manifest，键名 = feature 运行时名
 * （= AgentFeature.name，配置队列的顶层分桶键，ADR-0040 决策 8）。识别 feature
 * 按实例形态而非类名——`declareContinuity` 包装过的守卫导出类是 ContinuityAware，
 * 按 `/Feature$/` 过滤会漏掉它，历史上因此维护过一份手抄内联清单，键名也随之
 * 与运行时名分叉（`contextGuard` vs `context-guard`）。
 *
 * 防漏护栏：编程小助手静态装配清单里凡是实例声明了配置项的条目，都必须出现在
 * 配置面结果里——配置面漏掉一个 feature，用户就少一个可见的配置入口。
 *
 * 数据根在 import 前经 AGENTDEV_DATA_DIR 指向临时目录，不读真实用户数据。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'http';
import express from 'express';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-system-feature-manifests-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

// 先设 env 再 import：层路径与数据根常量在 import 时解析
const { setupSystemFeatureConfigRoutes, selectFeatureClasses } = await import('../server/routes/system-feature-config.js');
const { ContextGuardFeature } = await import('../local-features/dist/context-guard/src/index.js');
const phAgent = await import('../prebuilt-agents/official/programming-helper/agent.js');

after(() => {
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

/** 起一个只挂系统配置路由的临时 server，取一次配置面条目（不带 agentId）。 */
function getSystemFeatureManifests() {
  return new Promise((resolve, reject) => {
    const app = express();
    setupSystemFeatureConfigRoutes(app, express);
    const server = app.listen(0, () => {
      http.get(`http://127.0.0.1:${server.address().port}/protoclaw/system_feature_manifests`, (res) => {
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

describe('system_feature_manifests：守卫条目取自自声明', () => {
  /** @type {Array<{ featureName: string, manifest: any }>} */
  let features;

  before(async () => {
    const payload = await getSystemFeatureManifests();
    features = payload.features;
  });

  it('键名是运行时名：含 context-guard，不含旧驼峰 contextGuard', () => {
    const names = features.map((item) => item.featureName);
    assert.ok(names.includes('context-guard'), `缺少 context-guard，实际：${names.join(', ')}`);
    assert.equal(names.includes('contextGuard'), false, '内联副本的旧键名不应再出现');
  });

  it('守卫的 manifest 与实例自声明深相等（证明不是手抄副本）', () => {
    const item = features.find((entry) => entry.featureName === 'context-guard');
    assert.ok(item);
    assert.deepEqual(item.manifest, new ContextGuardFeature({}).getFeatureManifest());
  });

  it('守卫声明的属性恰为 mode + strategy + attachSummary，mode 三选', () => {
    const item = features.find((entry) => entry.featureName === 'context-guard');
    assert.deepEqual(
      Object.keys(item.manifest.settings.properties),
      ['mode', 'strategy', 'attachSummary'],
    );
    const mode = item.manifest.settings.properties.mode;
    assert.equal(mode.type, 'select');
    assert.deepEqual(mode.options.map((option) => option.value), ['off', 'interrupt', 'rotate']);

    // 精简优先附带摘要：布尔初值，依赖 strategy=trim 才出现在配置面
    const attachSummary = item.manifest.settings.properties.attachSummary;
    assert.equal(attachSummary.type, 'boolean');
    assert.equal(attachSummary.default, false);
    assert.deepEqual(attachSummary.showWhen, { property: 'strategy', values: ['trim'] });
  });
});

describe('selectFeatureClasses：构造前预筛（只挑声明了自声明的类）', () => {
  it('普通类不被构造、普通函数不被调用、自声明 feature 类被选中', () => {
    const constructed = [];
    const called = [];

    class PlainClass {
      constructor() { constructed.push('PlainClass'); }
    }
    // 自声明写在原型上：框架的形态（AgentDev feature.ts 原型方法）
    class ManifestFeature {
      constructor() { constructed.push('ManifestFeature'); this.name = 'manifest-feature'; }
      getFeatureManifest() { return { settings: { properties: { a: { type: 'string' } } } }; }
    }
    // 自声明写成实例字段：不是原型方法，按规则不应被识别（配置面不为此构造它）
    class InstanceFieldFeature {
      constructor() {
        constructed.push('InstanceFieldFeature');
        this.name = 'instance-field-feature';
        this.getFeatureManifest = () => ({ settings: { properties: { b: { type: 'string' } } } });
      }
    }
    function plainFunction() { called.push('plainFunction'); }
    const arrow = () => { called.push('arrow'); };

    const selected = selectFeatureClasses({
      PlainClass, ManifestFeature, InstanceFieldFeature, plainFunction, arrow, scalar: 1,
    });

    // 预筛是纯函数：挑类的过程本身不构造任何东西、不调用任何函数
    assert.deepEqual(constructed, [], '预筛阶段不应构造任何类');
    assert.deepEqual(called, [], '预筛阶段不应调用任何函数');
    assert.deepEqual(selected, [ManifestFeature], '只有原型上声明了 getFeatureManifest 的类被选中');
  });
});

describe('防漏护栏：编程小助手清单里声明了配置项的 feature 都在配置面里', () => {
  it('清单条目的配置声明不遗漏（中性 ctx 构造，同 feature-store.collectBaseFeatures）', async () => {
    const { features } = await getSystemFeatureManifests();
    const surfaced = new Set(features.map((item) => item.featureName));
    // 中性 ctx 形态与 server/routes/feature-store.js 的 collectBaseFeatures 一致：
    // 空 sessionId、空 merged / config，工厂拿到的只是装配事实的缺省值。
    const neutralCtx = {
      workspaceDir: process.cwd(),
      runtimeIdentity: { agentId: 'programming-helper', sessionId: '', serverOrigin: '' },
      merged: {},
      config: {},
    };
    const missing = [];
    for (const entry of phAgent.staticFeatureManifest) {
      const instance = entry.create(neutralCtx);
      const manifest = typeof instance?.getFeatureManifest === 'function'
        ? instance.getFeatureManifest()
        : null;
      const properties = manifest?.settings?.properties;
      if (!properties || Object.keys(properties).length === 0) continue;
      const name = instance?.name;
      assert.equal(name, entry.name, `清单条目 ${entry.name} 的实例名应与条目键一致`);
      if (!surfaced.has(name)) missing.push(name);
    }
    assert.deepEqual(missing, [], `配置面缺少这些 feature 的自声明：${missing.join(', ')}`);
  });
});
