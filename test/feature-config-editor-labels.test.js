/**
 * 参数配置页的字段文案契约
 *
 * manifest 里字段的人读文案有两种既有写法：字符串，或 { zh, en } 双语对象
 * （agentero 这类早期包用 label/description 双语）。编辑器的渲染必须把两种写法
 * 都解析成当前语言的文本；把对象直接拼进模板会渲染成 "[object Object]"。
 *
 * 装载路线：真实 ESM（feature-config-editor → feature-setup-core / i18n /
 * claw-select），fetch 由用例提供，断言落在编辑器真实写出的 HTML 上。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const BILINGUAL_MANIFEST = {
  features: [{
    featureName: 'agentero',
    manifest: {
      name: 'Agentero',
      settings: {
        properties: {
          vaultPath: {
            type: 'string',
            label: { zh: 'Vault 路径', en: 'Vault path' },
            description: { zh: '文献库根目录', en: 'Vault root directory' },
          },
        },
        sections: [{ id: 'main', title: { zh: '文献库', en: 'Library' }, properties: ['vaultPath'] }],
      },
    },
  }],
  mountedExtras: ['agentero'],
};

function makeFetch() {
  return async (url) => {
    const target = String(url);
    if (target.startsWith('/protoclaw/system_feature_manifests')) {
      return { ok: true, status: 200, json: async () => BILINGUAL_MANIFEST };
    }
    if (target.startsWith('/protoclaw/feature_config/resolved')) {
      return { ok: true, status: 200, json: async () => ({ layers: [{ id: 'agent', label: '编程小助手', sparse: {} }], accumulatedFields: [] }) };
    }
    if (target === '/protoclaw/shell_availability') return { ok: false, status: 0, json: async () => ({}) };
    if (target === '/protoclaw/model_config') return { ok: true, status: 200, json: async () => ({ presets: [] }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

function createHost() {
  const pane = () => ({ innerHTML: '', scrollTop: 0, querySelector: () => null, querySelectorAll: () => [] });
  const main = pane();
  const nav = pane();
  return {
    main,
    nav,
    host: {
      innerHTML: '',
      querySelector: (selector) => {
        const text = String(selector);
        if (text.includes('data-fce-main')) return main;
        if (text.includes('data-fce-nav')) return nav;
        return null;
      },
      querySelectorAll: () => [],
      appendChild() {},
      addEventListener() {},
    },
  };
}

/**
 * 配置编辑器的 showWhen 传递求值（mode → strategy → attachSummary 两段依赖）。
 *
 * 这里只测同模块导出的纯函数 `resolveShowWhenVisibility`：编辑器的宿主由调用方
 * 传进，现有夹具是一个没有 DOM 树、也解析不了 HTML 的假 host，驱动不了
 * change 事件；项目也没有 HTML 解析依赖（不引入 jsdom 一类新依赖）。可见性
 * 判定被抽成纯函数后，四条场景的语义在无 DOM 下可完整覆盖；DOM 层只负责读控件
 * 值与写 display，与此处的求值结果一一对应。
 */
const GUARD_SHOW_WHEN_ROWS = [
  { key: 'strategy', dependsOn: 'mode', values: ['rotate'] },
  { key: 'attachSummary', dependsOn: 'strategy', values: ['trim'] },
];

test('showWhen 传递求值：依赖行隐藏时，依赖它的字段一并隐藏', async () => {
  await withP2EsmCase({
    globals: { document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }, fetch: makeFetch() },
    classic: (sandbox) => {
      sandbox.run('requestAnimationFrame = (callback) => { callback(); return 0; };'
        + 'applyTheme = () => {}; applyLanguage = () => {};');
      sandbox.ClawFW = { actions: { registerMany() {}, bindEventType() {}, invoke() {} } };
    },
  }, async (c) => {
    const { resolveShowWhenVisibility } = await c.load('public/src/modules/feature-config-editor.js');
    // attachSummary 的开关值不参与它自己的显隐判定（只看 strategy），固定传 false
    const visible = (mode, strategy) => Object.fromEntries(resolveShowWhenVisibility({
      rows: GUARD_SHOW_WHEN_ROWS,
      values: { mode, strategy, attachSummary: 'false' },
    }));

    // 1. mode=rotate、strategy=trim：两行都显示
    assert.deepEqual(visible('rotate', 'trim'), {
      strategy: true, attachSummary: true,
    });

    // 2. mode 改为 interrupt：strategy 行连同依赖它的 attachSummary 行都隐藏
    assert.deepEqual(visible('interrupt', 'trim'), {
      strategy: false, attachSummary: false,
    });

    // 3. 改回 rotate：strategy 行重现，attachSummary 按 strategy 的值决定
    assert.deepEqual(visible('rotate', 'trim'), {
      strategy: true, attachSummary: true,
    });
    assert.deepEqual(visible('rotate', 'summary'), {
      strategy: true, attachSummary: false,
    });

    // 4. 初次渲染 mode=interrupt、strategy=trim：两行都隐藏
    const initial = visible('interrupt', 'trim');
    assert.equal(initial.strategy, false);
    assert.equal(initial.attachSummary, false);
  });
});

test('双语 label/description 渲染为当前语言文本，不出现 [object Object]', async () => {
  const { host, main, nav } = createHost();
  await withP2EsmCase({
    globals: { document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }, fetch: makeFetch() },
    classic: (sandbox) => {
      // 编辑器只依赖 rAF（渲染尾部增强）与少量平台全局，不需要整条 classic 链
      sandbox.run('requestAnimationFrame = (callback) => { callback(); return 0; };'
        + 'applyTheme = () => {}; applyLanguage = () => {};');
      sandbox.ClawFW = { actions: { registerMany() {}, bindEventType() {}, invoke() {} } };
    },
  }, async (c) => {
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    i18n.setCurrentLanguage('zh');
    const { createFeatureConfigEditor } = await c.load('public/src/modules/feature-config-editor.js');
    const editor = createFeatureConfigEditor({ host, scopeId: 'agent' });
    await editor.open();
    const html = String(main.innerHTML);

    assert.doesNotMatch(html, /\[object Object\]/, '双语对象不得被直接字符串化');
    assert.match(html, /Vault 路径/, '名称取 label.zh');
    assert.match(html, /文献库根目录/, '说明取 description.zh');
    // 分区标题同样解析（否则左栏导航显示对象）
    assert.match(String(nav.innerHTML), /文献库/);
  });
});
