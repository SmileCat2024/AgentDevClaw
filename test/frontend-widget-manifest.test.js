import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFrontendSandbox } from './helpers/frontend-vm.js';
import { transformEsmPluginSource } from './helpers/load-esm-plugin.js';

/**
 * 小组件清单的生产图：plugin-manifest.js 的 ClawWidgetManifest 是「哪个提供方在
 * 哪个模块」的唯一登记处。这条用例从生产入口求值整图——清单 → 真实 import 每个
 * 提供方模块 → 经真实注册表（claw-host.js）的契约校验装进桌面。漏登记、模块
 * 路径写错、描述符不合规、两个提供方抢同一组件 id，都会在这里暴露，而不是等到
 * 用户打开首页才发现卡片不见了。
 */

const ROOT = path.resolve(import.meta.dirname, '..');

function loadEsm(ctx, relativePath) {
  const source = readFileSync(path.join(ROOT, relativePath), 'utf8');
  const out = transformEsmPluginSource(source).replace('{ __pluginDefault, ', '{ ');
  ctx.run('(function () {\n' + out + '\n})();');
  return ctx.run('window.__pluginModule');
}

describe('小组件清单 · 生产图', () => {
  it('清单里每个提供方都能真实装载并经注册表校验装进桌面：组件 id 唯一，工作空间组件按提供方成组摘除', async () => {
    const ctx = createFrontendSandbox({});
    ctx.loadSource('public/src/modules/claw-host.js');
    ctx.loadSource('public/src/modules/action-dispatcher.js');
    const providers = loadEsm(ctx, 'public/src/modules/plugin-manifest.js').resolveWidgetProviders();
    assert.deepEqual(providers.map((provider) => provider.id),
      ['programming-helper', 'coder', 'memo', 'qqbot', 'agent-studio', 'creative-workshop', 'claw'],
      '清单顺序 = 默认桌面顺序：工作空间在前，Claw 系统组件收尾');

    const registry = ctx.window.ClawHost.widgets;
    let registered = 0;
    for (const provider of providers) {
      const mod = await import(pathToFileURL(path.join(ROOT, 'public', provider.url)).href);
      registered += provider.id === 'claw'
        ? registry.registerPrimitive(mod.default)
        : registry.register(mod.default, provider.id);
    }
    const entries = registry.list();
    assert.equal(registered, entries.length, '每个描述符都装进了注册表');
    assert.equal(new Set(entries.map((entry) => entry.def.id)).size, entries.length, '组件 id 不重复');
    // 沙箱 realm 的数组与断言 realm 的 Array.prototype 不同，deepStrictEqual 会判不等：比字符串
    assert.equal(entries.filter((entry) => entry.primitive).map((entry) => entry.def.id).join(','),
      'claw.hero,claw.clock,claw.usage,claw.usage-trend,claw.system,claw.runtimes,claw.apps');
    for (const entry of entries.filter((item) => !item.primitive)) {
      assert.equal(entry.providerId, entry.def.id.split('.')[0]);
      assert.equal(entry.owner, entry.providerId, '工作空间组件的 owner 是提供方 id（按它成组摘除）');
    }
    const removed = registry.unregisterOwner('memo');
    assert.equal(removed, 1);
    assert.equal(registry.get('memo.reminders'), null);
    assert.ok(registry.get('coder.threads'), '摘一个提供方不影响别的');
  });

  it('系统默认布局引用的组件 id 必须都在注册表里（组件改名 / 下线时默认布局不会指向空卡片）', async () => {
    const ctx = createFrontendSandbox({});
    ctx.loadSource('public/src/modules/claw-host.js');
    ctx.loadSource('public/src/modules/action-dispatcher.js');
    const providers = loadEsm(ctx, 'public/src/modules/plugin-manifest.js').resolveWidgetProviders();
    const registry = ctx.window.ClawHost.widgets;
    for (const provider of providers) {
      const mod = await import(pathToFileURL(path.join(ROOT, 'public', provider.url)).href);
      if (provider.id === 'claw') registry.registerPrimitive(mod.default);
      else registry.register(mod.default, provider.id);
    }
    const registeredIds = new Set(registry.list().map((entry) => entry.def.id));
    const { defaultDesktopLayout } = await import(pathToFileURL(path.join(ROOT, 'public/src/modules/home-desktop-default-layout.js')).href);
    const layout = defaultDesktopLayout();
    for (const id of [...layout.order, ...Object.keys(layout.sizes), ...layout.hidden, ...layout.added]) {
      assert.equal(registeredIds.has(id), true, `默认布局引用的 ${id} 必须是已注册组件`);
    }
    for (const [id, size] of Object.entries(layout.sizes)) {
      assert.ok(registry.get(id).def.sizes.includes(size), `默认布局给 ${id} 选的 ${size} 必须在它的声明集内`);
    }
  });

  it('桌面壳与布局存储是通用机制，不认识任何具体工作空间：工作空间 id 只允许出现在清单与默认布局数据里', () => {
    const shellFiles = ['public/src/modules/home-desktop.js', 'public/src/modules/home-desktop-store.js'];
    const ids = ['programming-helper', 'coder', 'qqbot', 'agent-studio', 'creative-workshop', "'memo'"];
    for (const file of shellFiles) {
      // 只看代码：注释里举例提到某个工作空间不算硬编码
      const code = readFileSync(path.join(ROOT, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      for (const id of ids) assert.equal(code.includes(id), false, `${file} 不应出现 ${id}`);
    }
  });
});
