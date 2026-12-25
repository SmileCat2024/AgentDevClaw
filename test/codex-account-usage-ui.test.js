/**
 * Codex 账号列表用量展示（public/src/modules/oauth-flow.js）契约测试
 *
 * 覆盖：
 * - 账号列表渲染后，只对有 token 的账号请求 /usage，无 token 账号不发请求
 * - 用量结果按 v4 极简布局渲染：套餐 + 重置券在名称行右侧，用量行为固定列宽的
 *   标签 / 条 / 百分比 / 重置时间（数据落在对应的 data-usage-plan / data-usage-provider 槽位）
 * - 列表重渲染不重置：同一快照再次渲染不重建列表 HTML、不重复请求账号列表与用量
 * - 用量请求失败时显示「暂时无法获取用量 + 重试」，重试动作强制重新拉取并恢复
 *
 * 装载路线同 p2 设置域测试：真实 classic 宿主沙箱 + 真实 ESM 图。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { prepareClassicSandbox } from './p2-classic-hosts.js';

const OAUTH_FLOW = 'public/src/modules/oauth-flow.js';
const I18N_STATE = 'public/src/modules/i18n-environment-state.js';

/** 账号列表元素：innerHTML 赋值时抽出用量槽位（data-usage-provider）与套餐文字节点（data-usage-plan）。 */
function createUsageDocumentStub() {
  let slots = [];
  let planNodes = [];
  let innerHTMLSetCount = 0;
  const list = {
    _html: '',
    dataset: {},
    get innerHTML() { return this._html; },
    set innerHTML(html) {
      innerHTMLSetCount += 1;
      this._html = String(html);
      slots = [];
      planNodes = [];
      const re = /data-usage-provider="([^"]*)"/g;
      let match;
      while ((match = re.exec(this._html))) {
        const provider = match[1];
        slots.push({
          provider,
          innerHTML: '',
          getAttribute: (name) => (name === 'data-usage-provider' ? provider : null),
        });
      }
      const planRe = /data-usage-plan="([^"]*)"/g;
      while ((match = planRe.exec(this._html))) {
        const provider = match[1];
        planNodes.push({
          provider,
          textContent: '',
          getAttribute: (name) => (name === 'data-usage-plan' ? provider : null),
        });
      }
    },
    querySelectorAll: (selector) => {
      if (String(selector).includes('data-usage-provider')) return slots;
      if (String(selector).includes('data-usage-plan')) return planNodes;
      return [];
    },
  };
  const elements = new Map([['codex-accounts-list', list]]);
  const doc = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, { innerHTML: '', textContent: '', style: {}, dataset: {}, appendChild() {}, addEventListener() {} });
      }
      return elements.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ innerHTML: '', style: {}, dataset: {}, appendChild() {} }),
    addEventListener() {},
    body: { dataset: {} },
  };
  doc.list = list;
  doc.slot = (provider) => slots.find((slot) => slot.provider === provider) || null;
  doc.plan = (provider) => planNodes.find((node) => node.provider === provider) || null;
  doc.innerHTMLSetCount = () => innerHTMLSetCount;
  return doc;
}

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

function usagePayload() {
  return {
    providerName: 'codex-account-1',
    fetchedAt: new Date().toISOString(),
    planType: 'plus',
    rateLimit: {
      allowed: true,
      limitReached: false,
      primary: { usedPercent: 42, windowSeconds: 18000, resetAt: 1893456000 },
      secondary: { usedPercent: 5, windowSeconds: 604800, resetAt: 1894060800 },
    },
    rateLimitReachedType: null,
    resetCredits: { availableCount: 2 },
    credits: null,
  };
}

function accountsPayload() {
  return {
    activeProvider: 'codex-account-1',
    accounts: [
      { providerName: 'codex-account-1', displayName: '主号', hasToken: true, active: true, status: { loggedIn: true, expiresAt: '2027-01-04T12:05:00.000Z' } },
      { providerName: 'codex-account-2', displayName: '未登录号', hasToken: false, active: false, status: { loggedIn: false } },
    ],
  };
}

async function withOAuthFlow({ document, fetch }, fn) {
  return withP2EsmCase({
    globals: { document, fetch },
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
    },
  }, async (c) => {
    const i18n = await c.load(I18N_STATE);
    i18n.setCurrentLanguage('zh');
    const oauthFlow = await c.load(OAUTH_FLOW);
    return fn(oauthFlow, c);
  });
}

describe('Codex 账号列表用量展示', () => {
  it('只查询有 token 的账号，并把用量与套餐文字填进对应槽位', async () => {
    const document = createUsageDocumentStub();
    const accountCalls = [];
    const usageCalls = [];
    const fetch = async (url) => {
      const target = String(url);
      if (target === '/protoclaw/oauth/codex/accounts') {
        accountCalls.push(target);
        return { ok: true, json: async () => accountsPayload() };
      }
      if (target.endsWith('/usage')) {
        usageCalls.push(target);
        return { ok: true, json: async () => usagePayload() };
      }
      throw new Error(`unexpected request: ${target}`);
    };

    await withOAuthFlow({ document, fetch }, async (oauthFlow) => {
      oauthFlow.renderCodexAccountsList();
      await settle();

      assert.deepEqual(usageCalls, ['/protoclaw/oauth/codex/accounts/codex-account-1/usage'],
        '只有有 token 的账号请求用量；无 token 账号不请求');
      assert.match(document.list.innerHTML, /主号/, '账号行照常渲染');
      assert.match(document.list.innerHTML, /codex-current-tag[^>]*>当前</, '当前账号带蓝色当前标签');
      assert.equal(document.slot('codex-account-2'), null, '无 token 账号没有用量槽位');

      assert.equal(document.plan('codex-account-1').textContent, 'Plus 方案 · 重置券 2 张');
      const html = document.slot('codex-account-1').innerHTML;
      assert.match(html, /codex-usage-bars/);
      assert.match(html, /5 小时/);
      assert.match(html, /42%/);
      assert.match(html, /每周/);
      assert.match(html, /5%/);
      assert.doesNotMatch(html, /正在获取|codex-usage-skeleton/);
    });
  });

  it('同一快照重渲染不重建列表、不重复请求（避免刷新导致的闪动与重置）', async () => {
    const document = createUsageDocumentStub();
    let accountCalls = 0;
    let usageCalls = 0;
    const fetch = async (url) => {
      const target = String(url);
      if (target === '/protoclaw/oauth/codex/accounts') {
        accountCalls += 1;
        return { ok: true, json: async () => accountsPayload() };
      }
      if (target.endsWith('/usage')) {
        usageCalls += 1;
        return { ok: true, json: async () => usagePayload() };
      }
      throw new Error(`unexpected request: ${target}`);
    };

    await withOAuthFlow({ document, fetch }, async (oauthFlow) => {
      oauthFlow.renderCodexAccountsList();
      await settle();
      assert.equal(accountCalls, 1);
      assert.equal(usageCalls, 1);
      // 首次加载两次写入：加载态一次 + 数据到达后一次
      const setCountAfterLoad = document.innerHTMLSetCount();
      assert.equal(setCountAfterLoad, 2, '首次加载：加载态 + 数据到达各写一次');
      assert.match(document.slot('codex-account-1').innerHTML, /42%/);

      // 模拟设置弹窗内的多次重渲染（快照未变化）
      oauthFlow.renderCodexAccountsList();
      oauthFlow.renderCodexAccountsList();
      await settle();

      assert.equal(accountCalls, 1, '快照新鲜时不重复请求账号列表');
      assert.equal(usageCalls, 1, '用量在 TTL 内不重复请求');
      assert.equal(document.innerHTMLSetCount(), setCountAfterLoad, '快照未变不重写列表 HTML（不重置 DOM）');
      assert.match(document.slot('codex-account-1').innerHTML, /42%/, '已填内容保持不动');
    });
  });

  it('用量失败显示不可用提示，重试动作强制重新拉取并恢复', async () => {
    const document = createUsageDocumentStub();
    let failUsage = true;
    let usageCalls = 0;
    const fetch = async (url) => {
      const target = String(url);
      if (target === '/protoclaw/oauth/codex/accounts') {
        return { ok: true, json: async () => accountsPayload() };
      }
      if (target.endsWith('/usage')) {
        usageCalls += 1;
        if (failUsage) return { ok: false, status: 502, json: async () => ({ error: 'Codex usage request failed: 502' }) };
        return { ok: true, json: async () => usagePayload() };
      }
      throw new Error(`unexpected request: ${target}`);
    };

    await withOAuthFlow({ document, fetch }, async (oauthFlow, c) => {
      oauthFlow.renderCodexAccountsList();
      await settle();

      assert.match(document.list.innerHTML, /主号/, '用量失败不影响账号行渲染');
      const failedHtml = document.slot('codex-account-1').innerHTML;
      assert.match(failedHtml, /暂时无法获取用量/);
      assert.match(failedHtml, /data-action="oauthFlow\.retryUsage"/);
      assert.equal(usageCalls, 1);

      failUsage = false;
      c.window.ClawFW.actions.invoke('oauthFlow.retryUsage', { dataset: { provider: 'codex-account-1' } }, { type: 'click' });
      await settle();

      assert.equal(usageCalls, 2, '重试绕过失败冷却，再请求一次');
      assert.match(document.slot('codex-account-1').innerHTML, /42%/);
      assert.equal(document.plan('codex-account-1').textContent, 'Plus 方案 · 重置券 2 张');
    });
  });
});
