/**
 * 消息行请求计时展示（chat-renderer）：
 *   - getMessageTimingMetaHtml：首字 / 速度摘要 + 悬停明细，口径与框架 core readRequestTiming 一致：
 *       · 多段（streamSegments >= 2）：丢弃第一段，按字符占比估算后续段 token，
 *         用时取「第一段结束 → 完成」；首片段是正文时隐藏推理 token 先从分子扣除
 *       · 单段 / 旧数据无分段信息：整体吞吐下限 outputTokens ÷ 总耗时，展示加 > 前缀
 *   - 非流式请求（无首片段时刻）退化为总耗时
 *   - 渲染签名包含 timing（计时到达后的消息变化不会被去重跳过）
 *   - renderMessage 把计时摘要在 .message-meta 末尾产出
 *
 * 装载路线：与 frontend-chat-render-signature.test.js 同款夹具（真实 chat-renderer 模块，
 * 最小行容器只用于装载期依赖）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_UI_DOMAIN, prepareClassicSandbox, prepareEsmModules } from './p2-classic-hosts.js';

const CHAT_RENDERER = 'public/src/modules/chat-renderer.js';

function makeRowEl() {
  return {
    className: 'message-row',
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    insertAdjacentHTML() {},
    remove() {},
    dataset: {},
    style: {},
  };
}

function makeContainer() {
  return {
    _rows: [],
    listeners: {},
    set innerHTML(_v) {},
    get innerHTML() { return ''; },
    get lastElementChild() { return this._rows[this._rows.length - 1] || null; },
    querySelector() { return null; },
    querySelectorAll: () => [],
    getElementsByClassName: () => [],
    getElementsByTagName: () => [],
    insertAdjacentHTML() {},
    appendChild(node) { node.isConnected = true; return node; },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    removeEventListener(type) { delete this.listeners[type]; },
    scrollTop: 0,
    style: {},
    dataset: {},
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    clientHeight: 800,
    clientWidth: 1000,
    scrollHeight: 800,
  };
}

function makeDocument(container) {
  const generic = () => ({
    style: {}, dataset: {}, children: [], innerHTML: '', textContent: '', id: '', className: '',
    isConnected: true, parentNode: null, firstElementChild: null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, appendChild() {},
    querySelector() { return null; }, querySelectorAll: () => [],
    closest() { return null; }, matches: () => false, remove() {},
    insertAdjacentHTML() {},
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; },
  });
  return {
    addEventListener() {}, removeEventListener() {},
    getElementById: (id) => (id === 'chat-container' ? container : generic()),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => generic(),
    createTextNode: (text) => ({ textContent: text }),
    body: generic(), head: generic(), documentElement: { ...generic(), style: { setProperty() {}, removeProperty() {} } },
  };
}

async function withRendererCase(fn) {
  const container = makeContainer();
  return withP2EsmCase({
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
      prepareEsmModules(sandbox, APP_UI_DOMAIN);
    },
    globals: {
      document: makeDocument(container),
      updateChatProcessToggle: () => {},
      marked: {
        Renderer: class { constructor() {} },
        Parser: class { parse(tokens) { return tokens.map((token) => token.raw || '').join(''); } },
        lexer: (value) => [{ raw: String(value ?? '') }],
        setOptions() {}, parse: (value) => String(value ?? ''),
      },
      createPollCoordinatorHost: () => ({
        run: () => Promise.resolve(),
        fastInterval: () => 2000,
        setTimeout: (callback, delay) => setTimeout(callback, delay),
        clearTimeout: (id) => clearTimeout(id),
      }),
    },
  }, async (c) => {
    const renderer = await c.load(CHAT_RENDERER);
    const langState = await c.load('public/src/modules/i18n-environment-state.js');
    langState.setCurrentLanguage('zh');
    c.window.currentLanguage = 'zh';
    return fn({ renderer, sandbox: c.window });
  });
}

// 口径样本：请求 2.3s，首字 800ms（思考片段），输出 100（含推理 40）
const THINKING_MSG = {
  role: 'assistant',
  content: '最终回答',
  usage: { inputTokens: 50, outputTokens: 100, reasoningTokens: 40 },
  timing: {
    requestStartedAt: 1000,
    firstTokenAt: 1800,
    firstTokenKind: 'thinking',
    completedAt: 3300,
  },
};

test('formatTimingDuration 分档：毫秒 / 一位小数秒 / 整秒', async () => {
  await withRendererCase(({ renderer }) => {
    assert.equal(renderer.formatTimingDuration(250), '250ms');
    assert.equal(renderer.formatTimingDuration(800), '800ms');
    assert.equal(renderer.formatTimingDuration(1000), '1.0s');
    assert.equal(renderer.formatTimingDuration(999), '999ms');
    assert.equal(renderer.formatTimingDuration(12345), '12s');
  });
});

test('行内摘要为输出 token 总数 · 总耗时；单段整体吞吐下限（> 前缀）在悬停明细', async () => {
  await withRendererCase(({ renderer }) => {
    const html = renderer.getMessageTimingMetaHtml(THINKING_MSG);
    assert.match(html, /class="message-timing"/);
    // 行内摘要为 100 tok · 2.3s，不显示首字 / 速度
    assert.ok(html.includes('>100 tok · 2.3s</span>'), `unexpected summary: ${html}`);
    assert.ok(!/>首字/.test(html), `summary should not show ttft: ${html}`);
    // 单段：100 tok / 总耗时 2.3s = 43.5 → >43 tok/s（下限，含等待与推理时间）
    // 悬停明细：总耗时 / 首字（思考）/ 生成（整段到达）/ 输出 + 推理
    assert.ok(html.includes('总耗时 2.3s'));
    assert.ok(html.includes('首字 800ms（思考）'));
    assert.ok(html.includes('生成 整段到达 · 整体吞吐（下限） &gt;43 tok/s'));
    assert.ok(html.includes('输出 100 tok · 推理 40 tok'));
  });
});

test('多段：丢弃第一段，后续段按字符占比估算 token 与用时', async () => {
  await withRendererCase(({ renderer }) => {
    const msg = {
      role: 'assistant',
      content: 'ok',
      usage: { inputTokens: 50, outputTokens: 100, reasoningTokens: 40 },
      timing: {
        requestStartedAt: 1000,
        firstTokenAt: 1800,
        firstTokenKind: 'thinking',
        firstSegmentEndAt: 1900,
        firstSegmentChars: 200,
        streamChars: 400,
        streamSegments: 2,
        completedAt: 2500,
      },
    };
    const html = renderer.getMessageTimingMetaHtml(msg);
    // 行内摘要：100 tok · 1.5s（总耗时）
    assert.ok(html.includes('>100 tok · 1.5s</span>'), `unexpected summary: ${html}`);
    // 后续段 token = 100 × (200/400) = 50；用时 2500 - 1900 = 600ms → 83 tok/s（无 > 前缀）
    assert.ok(!html.includes('&gt;83'));
    assert.ok(html.includes('生成 600ms · 83 tok/s（估算：丢弃首段，取后 1 / 2 段）'), `unexpected detail: ${html}`);
  });
});

test('多段且首片段为正文：隐藏推理 token 先从分子扣除', async () => {
  await withRendererCase(({ renderer }) => {
    const msg = {
      role: 'assistant',
      content: 'ok',
      usage: { inputTokens: 50, outputTokens: 100, reasoningTokens: 40 },
      timing: {
        requestStartedAt: 1000,
        firstTokenAt: 2300,
        firstTokenKind: 'content',
        firstSegmentEndAt: 2400,
        firstSegmentChars: 200,
        streamChars: 400,
        streamSegments: 3,
        completedAt: 3000,
      },
    };
    const html = renderer.getMessageTimingMetaHtml(msg);
    // 行内摘要：100 tok · 2.0s
    assert.ok(html.includes('>100 tok · 2.0s</span>'), `unexpected summary: ${html}`);
    // 可见 token = 100 - 40 = 60；后续段 = 60 × (200/400) = 30；用时 600ms → 50 tok/s
    assert.ok(html.includes('生成 600ms · 50 tok/s（估算：丢弃首段，取后 2 / 3 段）'), `unexpected detail: ${html}`);
    assert.ok(!html.includes('（思考）'));
  });
});

test('非流式（无首片段时刻）：摘要只显示 token 总数与用时，无速度', async () => {
  await withRendererCase(({ renderer }) => {
    const msg = {
      role: 'assistant',
      content: 'ok',
      usage: { inputTokens: 10, outputTokens: 20 },
      timing: { requestStartedAt: 1000, completedAt: 2500 },
    };
    const html = renderer.getMessageTimingMetaHtml(msg);
    assert.ok(html.includes('>20 tok · 1.5s</span>'), `unexpected summary: ${html}`);
    assert.ok(!html.includes('tok/s'));
  });
});

test('重试次数进入悬停明细', async () => {
  await withRendererCase(({ renderer }) => {
    const msg = {
      ...THINKING_MSG,
      timing: { ...THINKING_MSG.timing, emptyRetries: 1, adapterRetries: 2 },
    };
    const html = renderer.getMessageTimingMetaHtml(msg);
    assert.ok(html.includes('重试 空响应 ×1 · 网络 ×2'), `unexpected detail: ${html}`);
  });
});

test('缺计时 / 非 assistant / 非法时刻：不产出计时元素', async () => {
  await withRendererCase(({ renderer }) => {
    assert.equal(renderer.getMessageTimingMetaHtml({ role: 'assistant', content: 'x' }), '');
    assert.equal(renderer.getMessageTimingMetaHtml({ role: 'user', content: 'x', timing: THINKING_MSG.timing }), '');
    assert.equal(renderer.getMessageTimingMetaHtml({ role: 'assistant', completion: 1, timing: { requestStartedAt: Number.NaN, completedAt: 5 } }), '');
  });
});

test('renderMessage 把计时摘要放在角色徽标与复制按钮之间（复制按钮在最后）', async () => {
  await withRendererCase(({ renderer }) => {
    const html = renderer.renderMessage(THINKING_MSG, 0);
    const metaMatch = /<div class="message-meta">([\s\S]*?)<\/div>\s*<div class="message-content"/.exec(html);
    assert.ok(metaMatch, 'message-meta block missing');
    const meta = metaMatch[1];
    assert.ok(meta.includes('class="message-timing"'));
    assert.ok(meta.includes('100 tok · 2.3s'));
    const roleIdx = meta.indexOf('role-badge');
    const timingIdx = meta.indexOf('class="message-timing"');
    const copyIdx = meta.indexOf('data-action="chat.copyMessage"');
    assert.ok(roleIdx >= 0 && timingIdx > roleIdx && copyIdx > timingIdx,
      `expected order role → timing → copy, got: ${meta}`);
  });
});

test('渲染签名包含 timing：计时到达的消息不被去重跳过', async () => {
  await withRendererCase(({ renderer }) => {
    const plain = [{ role: 'assistant', content: 'ok' }];
    const withTiming = [{ role: 'assistant', content: 'ok', timing: THINKING_MSG.timing }];
    assert.notEqual(
      renderer.buildChatRenderSignature(plain),
      renderer.buildChatRenderSignature(withTiming),
    );
  });
});
