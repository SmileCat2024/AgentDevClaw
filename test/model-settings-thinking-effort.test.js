import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { prepareClassicSandbox } from './p2-classic-hosts.js';

/**
 * 模型设置编辑表单「思考强度」下拉与协议下拉的回归测试。
 *
 * 历史事故（d9783e39）：populateThinkingEffortOptions 从 window 导出收敛为
 * 模块级 const，但渲染尾部的两处调用点仍写 window.populateThinkingEffortOptions，
 * `typeof === 'function'` 守卫静默失败——下拉渲染成空壳（无任何选项），且保存时
 * select.value 恒为空、fallback 也找不到 option，thinkingEffort 被写回 null，
 * 表现为「思考强度加载不出来 + 自动保存成不开启思考」。
 *
 * 本测试走真实用户路径（data-action="modelSettings.editPreset" → 分发器 →
 * editSettingsPreset → renderSettingsOverlay）锁定：
 *   - 思考强度下拉按协议填充选项，且当前值处于选中态；
 *   - 自定义模型的协议下拉只提供 OpenAI / Anthropic 两族协议（OpenCode 与
 *     OpenAI Auth 有专门配置页，不再出现在自定义表单）。
 *
 * 装载路线（ESM 迁移配方第三节）：真实 import + 最小 window/document 桩。
 * 语音配置缓存、OAuth 流程、分发器都装载真实现——旧沙箱里靠注入
 * getClawSpeechModelConfig / refreshOAuthStatus 桩维持的路径已不再需要。
 */

/** 按 id 持久化的追踪型 DOM stub：记录 innerHTML 写入，可断言渲染产物 */
function createTrackingDocument() {
  const elements = new Map();
  const makeElement = (id) => ({
    id,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild() {}, removeChild() {}, insertAdjacentHTML() {},
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, removeAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    type: 'text',
  });
  const trackingDocument = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      const element = elements.get(id);
      // 浏览器行为：innerHTML 赋值后，按 id 取到的元素带 HTML 源里声明的
      // data-* 属性（如思考强度下拉的 data-current / data-provider）。
      // stub 没有解析器，这里对已记录的 innerHTML 做属性级提取来模拟。
      if (!element._datasetHydrated) {
        for (const [, host] of elements) {
          const tagMatch = host.innerHTML.match(new RegExp('<[a-z]+\\b[^>]*\\bid="' + id + '"[^>]*>', 'i'));
          if (tagMatch) {
            for (const attr of tagMatch[0].matchAll(/data-([a-z-]+)="([^"]*)"/gi)) {
              const key = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
              if (!(key in element.dataset)) element.dataset[key] = attr[2];
            }
            break;
          }
        }
        element._datasetHydrated = true;
      }
      return element;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => makeElement(''),
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
    body: makeElement('body'),
    head: makeElement('head'),
    documentElement: makeElement('html'),
    activeElement: null,
    readyState: 'complete',
  };
  trackingDocument.elements = elements;
  return trackingDocument;
}

async function withSettingsHarness(fn) {
  const trackingDocument = createTrackingDocument();
  // 服务端载荷：seedCustomPreset 只换「服务端给什么」，设置面板经 openSettings
  // 的真实读取链（GET /protoclaw/model_config）取得设置数据（不再借宿 window.ClawFW）。
  const server = { config: { defaultModel: {}, agent: {} }, presets: [], relay: null, calls: [] };
  // 浏览器对话框桩：默认「取消」（prompt → null、confirm → false），用例按需改写
  const dialogs = { prompt: () => null, confirm: () => false };
  return withP2EsmCase({
    globals: {
      document: trackingDocument,
      prompt: (...args) => dialogs.prompt(...args),
      confirm: (...args) => dialogs.confirm(...args),
      fetch: async (url, init = {}) => {
        const target = String(url);
        server.calls.push({ url: target, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
        if (target === '/protoclaw/model_config') {
          return { ok: true, json: async () => ({ config: server.config, presets: server.presets }) };
        }
        if (target === '/protoclaw/model_relay' || target.startsWith('/protoclaw/model_relay/keys') || target === '/protoclaw/model_relay/sharing') {
          return { ok: true, json: async () => server.relay || { remote: {}, sharing: { enabled: false, keys: [] }, authEnabled: true } };
        }
        if (target === '/protoclaw/model_relay/remote') {
          return { ok: true, json: async () => ({ remote: { origin: 'https://claw.example.com', hasApiKey: true }, models: [] }) };
        }
        if (target === '/protoclaw/model_relay/catalog') {
          return { ok: true, json: async () => ({ models: [] }) };
        }
        return { ok: true, json: async () => ({}) };
      },
    },
    classic: (sandbox) => {
      sandbox.run('window.__clawAuthReady = new Promise(() => {}); applyTheme = () => {}; applyLanguage = () => {};'
        + 'ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };');
      prepareClassicSandbox(sandbox);
    },
  }, async (c) => {
    const module = await c.load('public/src/modules/model-settings.js');
    return fn({
      trackingDocument,
      module,
      server,
      dialogs,
      settle: () => new Promise((resolve) => { setImmediate(resolve); }),
    });
  });
}

/** 真实用户路径打开设置面板：服务端载荷 → openSettings → 渲染（设置态归模块私有） */
async function seedCustomPreset(h, overrides = {}) {
  h.server.config = { defaultModel: {}, agent: {} };
  h.server.presets = [{
    name: '回归用模型',
    provider: 'anthropic',
    apiSurface: 'chat',
    model: 'claude-test',
    thinkingEffort: 'high',
    ...overrides,
  }];
  window.ClawFW.settingsTab = 'custom';
  await h.module.openSettings();
}

/** 打开「远程Claw」页并进入模型共享子页（已登录、已开启共享、有两把 Key 的场景） */
async function openSharingPage(h) {
  h.server.relay = {
    remote: { origin: 'https://claw.example.com', apiKey: 'claw_remote', hasApiKey: true },
    sharing: { enabled: true, keys: [
      { id: 'k1', name: 'Key 1', key: 'claw_first' },
      { id: 'k2', name: 'Key 2', key: 'claw_second' },
    ] },
    authEnabled: true,
  };
  window.ClawFW.settingsTab = 'claw-remote';
  await h.module.openSettings();
  await h.settle();
  window.ClawFW.actions.invoke('modelSettings.openRelaySharing', {}, { type: 'click' });
  await h.settle();
  return h.trackingDocument.elements.get('settings-overlay-host');
}

/** 真实用户路径：点击预设卡片的「编辑」→ editSettingsPreset → renderSettingsOverlay */
async function openEditForm(h) {
  const { invoke } = window.ClawFW.actions;
  const result = invoke('modelSettings.editPreset', { dataset: {} }, { type: 'click' }, 0);
  await h.settle();
  return result;
}

describe('模型设置编辑表单渲染', () => {
  it('编辑预设时思考强度下拉被填充选项且当前值选中（d9783e39 回归）', async () => {
    await withSettingsHarness(async (h) => {
      await seedCustomPreset(h);
      await openEditForm(h);

      // 编辑态已建立（设置态归模块私有，按渲染产物断言：编辑索引 0 的保存按钮）
      const overlayHtml = h.trackingDocument.elements.get('settings-overlay-host').innerHTML;
      assert.ok(overlayHtml.includes('data-args="[0]"'), '编辑态已建立（编辑索引 0）');
      const select = h.trackingDocument.elements.get('settings-preset-thinking-effort');
      assert.ok(select, '思考强度下拉已渲染');
      // 修复前：populate 调用走 window.* 守卫静默失败，innerHTML 恒为空串
      assert.ok(select.innerHTML.length > 0, '思考强度下拉选项已填充（不能是空壳）');
      assert.ok(select.innerHTML.includes('<option value="high" selected'), '当前值 high 处于选中态');
      // anthropic 协议专属档位，证明按协议分档生效
      assert.ok(select.innerHTML.includes('<option value="max"'), 'anthropic 档位集合含 max');
    });
  });

  it('openai 协议预设使用 openai 档位集合', async () => {
    await withSettingsHarness(async (h) => {
      await seedCustomPreset(h, { provider: 'openai', thinkingEffort: 'medium' });
      await openEditForm(h);

      const select = h.trackingDocument.elements.get('settings-preset-thinking-effort');
      assert.ok(select.innerHTML.includes('<option value="medium" selected'), '当前值 medium 选中');
      assert.ok(select.innerHTML.includes('<option value="minimal"'), 'openai 档位集合含 minimal');
      assert.ok(!select.innerHTML.includes('<option value="max"'), 'openai 档位不含 anthropic 的 max');
    });
  });

  it('远程Claw 主页面只保留自动连接卡，共享配置收进子页', async () => {
    await withSettingsHarness(async (h) => {
      h.server.relay = {
        remote: { origin: 'https://claw.example.com', apiKey: 'claw_fixture', hasApiKey: true },
        sharing: { enabled: true, keys: [{ id: 'k1', name: '默认', key: 'claw_local_secret' }] },
        authEnabled: true,
      };
      window.ClawFW.settingsTab = 'claw-remote';
      await h.module.openSettings();
      await h.settle();

      const host = h.trackingDocument.elements.get('settings-overlay-host');
      const main = host.innerHTML;
      assert.ok(main.includes('远程Claw模型'), '卡片标题改为远程Claw模型');
      assert.ok(main.includes('data-action="modelSettings.openRelaySharing"'), '主页面有模型共享入口');
      assert.ok(main.includes('id="claw-relay-origin"') && main.includes('id="claw-relay-remote-key"'), '地址与 API Key 输入都在');
      assert.ok(main.includes('value="claw_fixture"'), '已保存的 API Key 回填进输入框');
      assert.ok(!main.includes('data-action="modelSettings.connectRelay"'), '不再有显式加载按钮');
      assert.ok(!main.includes('data-action="modelSettings.toggleRelaySharing"'), '共享操作不铺在主页面');

      window.ClawFW.actions.invoke('modelSettings.openRelaySharing', {}, { type: 'click' });
      await h.settle();
      const sharingPage = host.innerHTML;
      assert.ok(sharingPage.includes('设置 · 模型共享'), '进入模型共享子页');
      assert.ok(sharingPage.includes('data-action="modelSettings.closeRelaySharing"'), '子页有返回按钮');
      assert.ok(sharingPage.includes('data-action="modelSettings.toggleRelaySharing"'), '子页有共享开关');
      assert.ok(sharingPage.includes('id="settings-relay-media-hosting"'), '子页有图片托管开关');
      assert.ok(sharingPage.includes('data-action="modelSettings.toggleRelayMediaHosting"'), '图片托管走开关动作');
      assert.ok(sharingPage.includes('class="proxy-switch"'), '图片托管复用设置页开关配方');
      assert.ok(!sharingPage.includes('关闭图片托管') && !sharingPage.includes('开启图片托管'), '图片托管不再用文字动作按钮');
      assert.ok(sharingPage.includes('data-action="modelSettings.addSharingKey"'), '子页可添加 Key');
      assert.ok(sharingPage.includes('默认'), 'Key 按显示名列出');
      assert.ok(!sharingPage.includes('claw_local_secret'), 'Key 默认掩码，不回显明文');
      assert.ok(!sharingPage.includes('modelSettings.resetRelayKey'), '不再有「重置 Key」');
      assert.ok(!sharingPage.includes('id="claw-relay-origin"'), '子页不铺远端连接表单');

      window.ClawFW.actions.invoke('modelSettings.closeRelaySharing', {}, { type: 'click' });
      await h.settle();
      assert.ok(host.innerHTML.includes('远程Claw模型'), '返回远程连接主页面');
    });
  });

  it('共享 Key 逐把管理：添加、显示／隐藏、改名、删除各走对应接口', async () => {
    await withSettingsHarness(async (h) => {
      const host = await openSharingPage(h);
      const { invoke } = window.ClawFW.actions;
      const row = (id) => ({ dataset: { keyId: id, name: id === 'k1' ? 'Key 1' : 'Key 2' }, textContent: '' });
      const callsAfter = (count) => h.server.calls.slice(count);

      // 显示／隐藏只改该行的 Key 文本与按钮文案，不发请求
      const shown = row('k2');
      const before = h.server.calls.length;
      invoke('modelSettings.toggleSharingKeyVisibility', shown, { type: 'click' });
      assert.equal(h.trackingDocument.getElementById('sharing-key-value-k2').textContent, 'claw_second');
      assert.equal(shown.textContent, '隐藏');
      assert.equal(h.server.calls.length, before, '显示 Key 不发请求');
      // 明文状态跨重渲染保持，且只作用于被切换的那一行
      h.module.renderSettingsOverlay();
      assert.ok(host.innerHTML.includes('claw_second'), '已显示的 Key 重渲染后仍是明文');
      assert.ok(!host.innerHTML.includes('claw_first'), '未切换的 Key 仍是掩码');
      const hidden = row('k2');
      invoke('modelSettings.toggleSharingKeyVisibility', hidden, { type: 'click' });
      assert.notEqual(h.trackingDocument.getElementById('sharing-key-value-k2').textContent, 'claw_second');
      assert.equal(hidden.textContent, '显示');

      // 添加：POST /keys
      invoke('modelSettings.addSharingKey', {}, { type: 'click' });
      await h.settle();
      assert.deepEqual(callsAfter(before), [{ url: '/protoclaw/model_relay/keys', method: 'POST', body: undefined }]);

      // 改名：去掉首尾空白后提交；对话框里取消或留空都不提交
      let count = h.server.calls.length;
      h.dialogs.prompt = () => '  笔记本  ';
      invoke('modelSettings.renameSharingKey', row('k2'), { type: 'click' });
      await h.settle();
      assert.deepEqual(callsAfter(count), [{ url: '/protoclaw/model_relay/keys/k2', method: 'PUT', body: { name: '笔记本' } }]);
      for (const answer of [null, '   ']) {
        count = h.server.calls.length;
        h.dialogs.prompt = () => answer;
        invoke('modelSettings.renameSharingKey', row('k2'), { type: 'click' });
        await h.settle();
        assert.equal(h.server.calls.length, count, '改名对话框取消或留空时不发请求');
      }

      // 删除需要确认：取消不发请求，确认才 DELETE /keys/:id
      count = h.server.calls.length;
      invoke('modelSettings.deleteSharingKey', row('k2'), { type: 'click' });
      await h.settle();
      assert.equal(h.server.calls.length, count, '删除确认框取消时不发请求');
      h.dialogs.confirm = () => true;
      invoke('modelSettings.deleteSharingKey', row('k2'), { type: 'click' });
      await h.settle();
      assert.deepEqual(callsAfter(count), [{ url: '/protoclaw/model_relay/keys/k2', method: 'DELETE', body: undefined }]);
    });
  });

  it('远端地址与 Key 输入完成后自动提交连接，无需按钮', async (t) => {
    await withSettingsHarness(async (h) => {
      h.server.relay = { remote: { origin: 'https://claw.example.com', hasApiKey: true },
        sharing: {}, authEnabled: true, models: [] };
      window.ClawFW.settingsTab = 'claw-remote';
      await h.module.openSettings();
      await h.settle();
      const origin = h.trackingDocument.getElementById('claw-relay-origin');
      const key = h.trackingDocument.getElementById('claw-relay-remote-key');
      origin.value = 'https://claw.example.com';
      key.value = 'claw_fixture';

      t.mock.timers.enable({ apis: ['setTimeout'] });
      window.ClawFW.actions.invoke('modelSettings.relayFieldChanged', origin, { type: 'input' });
      window.ClawFW.actions.invoke('modelSettings.relayFieldChanged', key, { type: 'input' });
      t.mock.timers.tick(1500);
      await h.settle();

      const call = h.server.calls.find((entry) => entry.url === '/protoclaw/model_relay/remote');
      assert.ok(call, '停止输入后自动提交远端连接');
      assert.equal(call.method, 'PUT');
    });
  });

  it('子路径部署按同一主机处理，复制的工作台地址带上挂载前缀', async (t) => {
    await withSettingsHarness(async (h) => {
      h.server.relay = { remote: { origin: 'https://claw.example.com/advclaw', hasApiKey: true },
        sharing: { enabled: false, keys: [] }, authEnabled: true };
      window.ClawFW.settingsTab = 'claw-remote';
      await h.module.openSettings();
      await h.settle();
      const origin = h.trackingDocument.getElementById('claw-relay-origin');
      const key = h.trackingDocument.getElementById('claw-relay-remote-key');
      origin.value = 'https://claw.example.com/advclaw/';
      key.value = 'claw_fixture';
      let confirmed = 0;
      h.dialogs.confirm = () => { confirmed += 1; return true; };

      t.mock.timers.enable({ apis: ['setTimeout'] });
      window.ClawFW.actions.invoke('modelSettings.relayFieldChanged', origin, { type: 'input' });
      window.ClawFW.actions.invoke('modelSettings.relayFieldChanged', key, { type: 'input' });
      t.mock.timers.tick(1500);
      await h.settle();

      assert.equal(confirmed, 0, '只差一个结尾斜杠不算更换主机，不弹确认框');
      const call = h.server.calls.find((entry) => entry.url === '/protoclaw/model_relay/remote');
      assert.ok(call && call.method === 'PUT', '仍然提交远端连接');

      // 复制工作台地址：子路径部署要带上挂载前缀，否则使用端只拿到域名根
      window.location.origin = 'http://127.0.0.1:1420';
      window.__PROTOCLAW_BASE_PATH__ = '/advclaw';
      let copied = '';
      window.prompt = (_message, value) => { copied = value; return null; };
      window.ClawFW.actions.invoke('modelSettings.copyRelayAddress', {}, { type: 'click' });
      await h.settle();
      assert.equal(copied, 'http://127.0.0.1:1420/advclaw');
    });
  });

  it('自定义模型协议下拉只提供 OpenAI / Anthropic 两族协议', async () => {
    await withSettingsHarness(async (h) => {
      await seedCustomPreset(h);
      await openEditForm(h);

      const hostHtml = h.trackingDocument.elements.get('settings-overlay-host').innerHTML;
      assert.ok(hostHtml.includes('id="settings-preset-provider"'), '协议下拉存在');
      for (const option of ['value="anthropic"', 'value="openai"', 'value="openai-responses"']) {
        assert.ok(hostHtml.includes('<option ' + option), '协议下拉提供 ' + option);
      }
      // OpenCode 与 OpenAI Auth 有专门配置页，不再出现在自定义表单
      assert.ok(!hostHtml.includes('<option value="opencode"'), '协议下拉不含 OpenCode');
      assert.ok(!hostHtml.includes('<option value="openai-oauth"'), '协议下拉不含 OpenAI Auth (OAuth)');
    });
  });
});
