/**
 * 回退后前端 UI 不刷新的根因回归：chat-renderer 的渲染签名去重
 * （_lastRenderedChatSig）必须始终描述容器实际呈现的消息列表。
 *
 * 历史 bug：appendNewMessages / updateLastMessage 走增量 DOM 变更但
 * 不推进签名 → 回退让消息列表「恰好回到上次全量渲染的指纹」时，
 * render() 的去重误判「DOM 已是该状态」而跳过重建，UI 停留在幽灵
 * 消息（数据层已回退，只有硬刷新才恢复）。
 *
 * 装载路线（P4 T2 批次）：chat-renderer 已迁 ESM，改真实 import
 * （withP2EsmCase + prepareClassicSandbox 提供 classic 宿主链）。夹具用最小
 * 行容器，以 innerHTML 重建计数观察去重行为；消息列表经 session-view-storage
 * 的 owner 模块写入（与本文件断言的消息来源是同一份状态）。
 *
 * 夹具容器同时支撑乐观临时行的真实路径（`pushOptimisticUserEcho` 建节点、
 * 摘掉 `.empty-state`、登记进渲染器）：临时行与正式 user 行共用同一套类名，
 * 只能经渲染器的登记表识别，因此「临时行不算历史行」「临时行可见时欢迎页
 * 不重建」这类用例必须走真实入口创建临时行，不能手造一行塞进容器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_UI_DOMAIN, prepareClassicSandbox, prepareEsmModules } from './p2-classic-hosts.js';

const CHAT_RENDERER = 'public/src/modules/chat-renderer.js';

// ── mini DOM：只支撑 render / appendNewMessages / updateLastMessage / echo ──
function makeRowEl() {
  return {
    className: 'message-row',
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    matches: () => false,
    querySelector(sel) {
      // updateLastMessage 的 user 正文替换路径
      if (typeof sel === 'string' && sel.includes('markdown-body')) {
        if (!this._contentEl) {
          this._contentEl = { _v: '', set innerHTML(v) { this._v = v; }, get innerHTML() { return this._v; } };
        }
        return this._contentEl;
      }
      return null;
    },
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
    // 欢迎页元素（.empty-state）：渲染器会按内容级去重决定是否重建。
    _emptyStates: [],
    rebuildCount: 0,
    lastHtml: '',
    listeners: {},
    set innerHTML(html) {
      const text = String(html);
      this.lastHtml = text;
      const chunks = text.split(/(?=<div class="message-row)/)
        .filter(chunk => chunk.startsWith('<div class="message-row'));
      this._rows = chunks.map(chunk => {
        const row = makeRowEl();
        row._msgId = /id="(msg-\d+)"/.exec(chunk)?.[1];
        row.isConnected = true;
        return row;
      });
      // 欢迎页 html 是 <div class="empty-state …">…</div>：按顶层元素登记，
      // 使「容器里只有一个 .empty-state」可断言。标记为登记表成员的节点才能
      // 报告 isConnected（渲染器据此判断欢迎页是否还在容器里）。
      const owner = this;
      this._emptyStates = /<div class="empty-state/.test(text) ? [{
        isConnected: true,
        remove() {
          this.isConnected = false;
          owner._emptyStates = owner._emptyStates.filter(item => item !== this);
        },
      }] : [];
      this.rebuildCount += 1;
    },
    get innerHTML() { return ''; },
    get lastElementChild() { return this._rows[this._rows.length - 1] || null; },
    querySelector(sel) {
      if (sel === '.empty-state') return this._emptyStates[0] || null;
      if (sel === '.empty-welcome, .chat-loading') return this._emptyStates[0] || null;
      if (sel === '.message-row') return this._rows[0] || null;
      const row = this._rows.find(row => '#' + row._msgId === sel);
      return row ? { closest: () => row } : null;
    },
    querySelectorAll(sel) {
      if (sel === '.message-row' || sel.endsWith('.message-row')) return [...this._rows];
      if (sel === '.empty-state' || sel.endsWith('.empty-state')) return [...this._emptyStates];
      return [];
    },
    // getChatViewportMetrics 用活集合数行（流式期间每帧调用，不分配列表）。
    getElementsByClassName(name) {
      return name === 'message-row' ? this._rows : [];
    },
    insertAdjacentHTML(_pos, html) {
      const count = (String(html).match(/<div class="message-row/g) || []).length;
      for (let i = 0; i < count; i += 1) {
        const row = makeRowEl();
        row.isConnected = true;
        this._rows.push(row);
      }
    },
    appendChild(node) {
      const owner = this;
      const isRow = String(node.className || '').includes('message-row');
      if (isRow) this._rows.push(node);
      // 真实 DOM 语义：append 进容器的节点 isConnected 为真，remove() 后为假。
      // 临时行是否「可见」正由这一对状态决定（渲染器不认类名）。
      node.isConnected = true;
      node.remove = function remove() {
        this.isConnected = false;
        if (isRow) owner._rows = owner._rows.filter(item => item !== this);
      };
      return node;
    },
    getElementsByTagName: () => [],
    // app-ui / chat-viewport 在装载期给容器注册 scroll / wheel 监听
    addEventListener(type, listener) { this.listeners[type] = listener; },
    removeEventListener(type) { delete this.listeners[type]; },
    scrollTop: 0,
    style: {},
    dataset: {},
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
  };
}

function makeDocument(container) {
  const generic = () => ({
    style: {}, dataset: {}, children: [], innerHTML: '', textContent: '', id: '', className: '',
    isConnected: true, parentNode: null, firstElementChild: null,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, appendChild() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, matches() { return false; }, remove() {},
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

/** 一个用例 = 真实 chat-renderer 模块 + 夹具容器（重建计数即去重观察面）。 */
async function withSignatureCase(fn) {
  const container = makeContainer();
  return withP2EsmCase({
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
      // app-ui（P4 T2 末件）已迁 ESM：渲染链其余宿主键由它在模块相注册，
      // classic 链不再提供（表面判定另由 workspace-surface-mode 具名 import）。
      prepareEsmModules(sandbox, APP_UI_DOMAIN);
    },
    globals: {
      document: makeDocument(container),
      // 过程显隐按钮的同步由 input-helpers 的桥键提供（生产经 p4-entry 装载）；
      // 本文件的观察面是渲染签名与行数，按钮同步按 no-op 桩提供。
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
  }, async (c) => fn({
    c,
    renderer: await c.load(CHAT_RENDERER),
    surface: c.window.createP2BootstrapChatSurfaceHost(),
    sandbox: c.window,
    container,
  }));
}

/** 消息列表写入：session-view-storage 的 owner 模块（生产同一入口）。 */
function setMessages(sandbox, messages) {
  sandbox.currentMessages = messages;
}

test('external Markdown links retain browser navigation after chat click delegation is installed', async () => {
  await withSignatureCase(({ renderer, container }) => {
    renderer.render([]); // production render installs the delegated click listener
    const externalLink = {
      closest(selector) {
        return selector === 'a[target="_blank"][rel~="noopener"]' ? this : null;
      },
    };
    const event = {
      target: externalLink,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };

    container.listeners.click(event);

    assert.equal(event.defaultPrevented, false, 'external links must keep the browser default navigation');
  });
});

test('first user append after a hidden system-only welcome retains the system prefix', async () => {
  await withSignatureCase(({ renderer, surface, sandbox, container }) => {
    surface.showChatProcess = false;
    const prefix = [
      { role: 'system', content: 'system prompt' },
      { role: 'system', content: 'system reminder' },
    ];
    setMessages(sandbox, prefix);
    renderer.render(prefix);
    assert.equal(container._rows.length, 0, 'system-only hidden process shows welcome instead of rows');

    const user = { role: 'user', content: 'first input' };
    setMessages(sandbox, [...prefix, user]);
    renderer.appendNewMessages([user], prefix.length);
    surface.showChatProcess = true;
    // Even requesting render cannot recover: append recorded a signature for
    // the entire transcript despite only putting the user row into the DOM.
    renderer.render(sandbox.currentMessages);
    assert.equal(container._rows.length, 3, 'show process must include both system messages above the first user');  });
});

test('welcome boundary append keeps the signature honest about the rendered DOM', async () => {
  await withSignatureCase(({ renderer, surface, sandbox, container }) => {
    surface.showChatProcess = false;
    const prefix = [{ role: 'system', content: 'system prompt' }];
    setMessages(sandbox, prefix);
    renderer.render(prefix);
    const all = [...prefix, { role: 'user', content: 'first input' }];
    setMessages(sandbox, all);
    renderer.appendNewMessages(all.slice(1), 1);
    assert.equal(container._rows.length, 2, 'upgraded full render materialises the system prefix');
    surface.showChatProcess = true;
    renderer.render(sandbox.currentMessages);
    assert.equal(container._rows.length, 2, 'identical data render dedups against the now-complete DOM');
    assert.equal(container.rebuildCount, 2, 'dedup means no extra rebuild after the boundary render');  });
});

test('optimistic echo bubble does not count as a history row at the welcome boundary', async () => {
  await withSignatureCase(({ renderer, surface, sandbox, container }) => {
    surface.showChatProcess = false;
    const prefix = [{ role: 'system', content: 'system prompt' }];
    setMessages(sandbox, prefix);
    renderer.render(prefix);
    // 用户从欢迎页直接发首条消息：真实入口先挂一条临时行，权威消息随后经
    // poll 抵达——临时行不能让增量路径误判「容器已有历史行」。临时行与正式
    // user 行类名完全相同，判定只认渲染器的登记表。
    const cancel = renderer.pushOptimisticUserEcho({ text: 'first input', fromIndex: prefix.length });
    assert.equal(typeof cancel, 'function', 'premise: the temporary row is painted through the real echo entry');
    const echoRow = container._rows[0];
    assert.ok(echoRow, 'premise: the temporary row is the only row in the container');
    assert.equal(container._emptyStates.length, 0, 'premise: mounting the row took the welcome page away');
    const all = [...prefix, { role: 'user', content: 'first input' }];
    setMessages(sandbox, all);
    renderer.appendNewMessages(all.slice(1), 1);
    surface.showChatProcess = true;
    renderer.render(sandbox.currentMessages);
    assert.equal(container._rows.length, 2,
      'echo-only container still upgrades to a full render materialising the system prefix');
    assert.equal(container._emptyStates.length, 0, 'the echoed welcome page is not resurrected');
    assert.equal(container._rows.includes(echoRow), false,
      'the temporary row is replaced by the authoritative transcript rows');
  });
});

const M = (i) => ({ role: 'user', content: `m${i}` });
const M5 = [M(1), M(2), M(3), M(4), M(5)];

test('render dedup still works for identical input (no over-fix)', async () => {
  await withSignatureCase(({ renderer, surface, sandbox, container }) => {
    setMessages(sandbox, M5);
    renderer.render(M5);
    assert.equal(container._rows.length, 5);
    assert.equal(container.rebuildCount, 1);
    renderer.render(M5);
    assert.equal(container.rebuildCount, 1, 'identical input must be deduped');  });
});

test('rollback after append rebuilds DOM (ghost-message regression)', async () => {
  await withSignatureCase(({ renderer, surface, sandbox, container }) => {
    // 1. 全量渲染 5 条（签名 = sig(M5)）
    setMessages(sandbox, M5);
    renderer.render(M5);
    assert.equal(container._rows.length, 5);

    // 2. append 增量渲染 2 条（真实路径：不经过 render()）
    const M7 = [...M5, M(6), M(7)];
    setMessages(sandbox, M7);
    renderer.appendNewMessages(M7.slice(5), 5);
    assert.equal(container._rows.length, 7);

    // 3. 回退：消息列表回到旧指纹 M5 —— render 必须重建而非去重跳过
    setMessages(sandbox, M5);
    renderer.render(M5);
    assert.equal(container.rebuildCount, 2, 'rollback fingerprint collision must rebuild');
    assert.equal(container._rows.length, 5, 'ghost rows must be removed');  });
});

test('rollback after updateLastMessage rebuilds DOM', async () => {
  await withSignatureCase(({ renderer, surface, sandbox, container }) => {
    const M5a = [...M5];
    setMessages(sandbox, M5a);
    renderer.render(M5a);
    assert.equal(container.rebuildCount, 1);

    // 同长度、末条内容变化（compact + summary reminder 场景）：在位 patch
    const M5b = [...M5.slice(0, 4), { role: 'user', content: 'm5-edited' }];
    setMessages(sandbox, M5b);
    renderer.updateLastMessage(M5b[4]);
    assert.equal(container.rebuildCount, 1, 'in-place patch must not rebuild');

    // 回退到编辑前指纹：render 必须重建
    setMessages(sandbox, M5a);
    renderer.render(M5a);
    assert.equal(container.rebuildCount, 2, 'signature must reflect patched DOM state');  });
});

test('continuation transcript (system + assistant, no user) renders content in hide mode', async () => {
  await withSignatureCase(({ renderer, surface, sandbox, container }) => {
    surface.showChatProcess = false;
    // 自动接续会话：上下文以 system 消息注入（handoff seed / 摘要 / reminder），
    // 助手已输出多轮正文，用户从未发言——隐藏过程模式下必须显示正文而非欢迎页。
    const transcript = [
      { role: 'system', content: '## 上下文交接摘要\n继续同一任务。' },
      { role: 'assistant', content: '正在继续处理任务。' },
      { role: 'assistant', content: '第一步已完成。' },
    ];
    setMessages(sandbox, transcript);
    renderer.render(transcript);
    assert.equal(container._rows.length, 3,
      'hide mode must render assistant replies as content, not the welcome page');  });
});

test('a template that arrives after the first render invalidates the cached tool HTML', async () => {
  await withSignatureCase(async ({ c, renderer, sandbox, container }) => {
    const engine = await c.load('public/src/modules/template-engine.js');
    c.read("currentRuntimeAgentId = 'runtime-a'");
    const templateUrl = 'data:text/javascript,export default {'
      + ' call: (args) => `<div class="repaired-call">${args.pattern}</div>`,'
      + ' result: (data) => `<div class="repaired-result">${data.count}</div>` }';
    sandbox.FEATURE_TEMPLATE_MAP = { grep: templateUrl };
    sandbox.toolRenderConfigs = { grep: { name: 'grep', render: { call: 'grep', result: 'grep' } } };
    const messages = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'grep', arguments: { pattern: 'needle' } }] },
      { role: 'tool', toolCallId: 'call-1', content: JSON.stringify({ success: true, result: { count: 7 } }) },
    ];
    setMessages(sandbox, messages);
    sandbox.renderCurrentMainView = () => renderer.render(sandbox.currentMessages);

    // 首屏：模板尚未装载 → 工具调用/结果回退内置 JSON（写入全量 HTML 缓存）
    renderer.render(messages);
    assert.ok(container.lastHtml.includes('code-read-container'), 'premise: tools fall back to JSON before templates load');
    assert.equal(container.lastHtml.includes('repaired-result'), false);
    const rebuildsBefore = container.rebuildCount;

    // 模板装载完成 → 模板代次推进 → 渲染去重签名与 HTML 缓存同时失效 → 修复重建
    engine.warmTemplatesInBackground(['grep'], 'runtime-a');
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(container.lastHtml.includes('code-read-container'), false,
      'the cached JSON HTML must not be reused after the real template loads');
    assert.ok(container.lastHtml.includes('repaired-call'), 'tool call card uses the loaded template');
    assert.ok(container.lastHtml.includes('repaired-result'), 'tool result body uses the loaded template');
    assert.equal(container.rebuildCount, rebuildsBefore + 1);

    // 同状态再次渲染仍由签名去重跳过（缓存机制本身保持有效）
    renderer.render(messages);
    assert.equal(container.rebuildCount, rebuildsBefore + 1);
  });
});
