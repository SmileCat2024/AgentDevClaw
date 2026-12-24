/**
 * 正式 user 行上的会话 / 主题引用药丸（chips）。
 *
 * 引用事实只存在于运行时写进对话记录的引用提醒系统消息里：写入端把结构化
 * 引用列表放进该消息的 tag（{ kind: 'session-reference' | 'topic-reference',
 * references: [...] }）。前端按位置归属读取紧邻 user 行之前的系统行 tag 来画
 * 药丸，全程不解析消息正文。本文件钉住的就是这条数据来源与归属规则。
 *
 * 装载路线：与 frontend-chat-render-signature.test.js 同款——classic 相跑
 * prepareClassicSandbox（真实宿主工厂链），ESM 相真实 import chat-renderer。
 * 容器是最小行容器：innerHTML / insertAdjacentHTML 收到的 HTML 字符串就是
 * 断言面，临时行由 pushOptimisticUserEcho 真实入口创建。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_UI_DOMAIN, prepareClassicSandbox, prepareEsmModules } from './p2-classic-hosts.js';

const CHAT_RENDERER = 'public/src/modules/chat-renderer.js';

// ── mini DOM：只支撑 render / appendNewMessages / pushOptimisticUserEcho ──
function makeRowEl() {
  return {
    className: 'message-row',
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    matches: () => false,
    querySelector(sel) {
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
    _emptyStates: [],
    /** 最近一次全量渲染写入的 HTML 字符串（断言面）。 */
    _renderedHtml: '',
    /** 增量追加收到的 HTML 字符串（断言面）。 */
    _appendedHtml: [],
    listeners: {},
    set innerHTML(html) {
      const text = String(html);
      this._renderedHtml = text;
      const chunks = text.split(/(?=<div class="message-row)/)
        .filter(chunk => chunk.startsWith('<div class="message-row'));
      this._rows = chunks.map(chunk => {
        const row = makeRowEl();
        row._chunk = chunk;
        row.isConnected = true;
        return row;
      });
      const owner = this;
      this._emptyStates = /<div class="empty-state/.test(text) ? [{
        isConnected: true,
        remove() {
          this.isConnected = false;
          owner._emptyStates = owner._emptyStates.filter(item => item !== this);
        },
      }] : [];
    },
    get innerHTML() { return ''; },
    get lastElementChild() { return this._rows[this._rows.length - 1] || null; },
    querySelector(sel) {
      if (sel === '.empty-state') return this._emptyStates[0] || null;
      if (sel === '.empty-welcome, .chat-loading') return this._emptyStates[0] || null;
      if (sel === '.message-row') return this._rows[0] || null;
      const row = this._rows.find(item => item._msgId && '#' + item._msgId === sel);
      return row ? { closest: () => row } : null;
    },
    querySelectorAll(sel) {
      if (sel === '.message-row' || sel.endsWith('.message-row')) return [...this._rows];
      if (sel === '.empty-state' || sel.endsWith('.empty-state')) return [...this._emptyStates];
      return [];
    },
    insertAdjacentHTML(_pos, html) {
      const text = String(html);
      this._appendedHtml.push(text);
      const count = (text.match(/<div class="message-row/g) || []).length;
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
      node.isConnected = true;
      node.remove = function remove() {
        this.isConnected = false;
        if (isRow) owner._rows = owner._rows.filter(item => item !== this);
      };
      return node;
    },
    getElementsByTagName: () => [],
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
    body: generic(), head: generic(), documentElement: {
      ...generic(), style: { setProperty() {}, removeProperty() {} },
    },
  };
}

/** 一个用例 = 真实 chat-renderer 模块 + HTML 录制容器。 */
async function withChipsCase(fn) {
  const container = makeContainer();
  return withP2EsmCase({
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
      // app-ui（P4 T2 末件）已迁 ESM：渲染链其余宿主键由它在模块相注册
      // （表面判定另由 workspace-surface-mode 具名 import）。
      prepareEsmModules(sandbox, APP_UI_DOMAIN);
    },
    globals: {
      document: makeDocument(container),
      // 过程显隐按钮同步由 input-helpers 桥键提供；本文件不断言它。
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
    const surface = c.window.createP2BootstrapChatSurfaceHost();
    surface.showChatProcess = true;
    surface.followLatestEnabled = false;
    return fn({ renderer, sandbox: c.window, container });
  });
}

function setMessages(sandbox, messages) {
  sandbox.currentMessages = messages;
}

/** 从整段渲染 HTML 里取最后一条 user 行。 */
function lastUserRowHtml(container) {
  const chunks = String(container._renderedHtml).split(/(?=<div class="message-row)/)
    .filter(chunk => chunk.startsWith('<div class="message-row user"'));
  return chunks[chunks.length - 1] || '';
}

/**
 * 平衡地取出一段 HTML 里所有引用药丸容器（两个 `.message-session-refs` 兄弟节点
 * 连续出现时一起取出），用于临时行与正式行的观感等价断言。
 */
function extractChipsHtml(html) {
  const text = String(html);
  const start = text.indexOf('<div class="message-session-refs">');
  if (start < 0) return '';
  const tagRe = /<div\b|<\/div>/g;
  tagRe.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = tagRe.exec(text))) {
    if (match[0] === '</div>') {
      depth -= 1;
      if (depth === 0) {
        const end = match.index + '</div>'.length;
        if (/^\s*<div class="message-session-refs">/.test(text.slice(end))) continue;
        return text.slice(start, end);
      }
    } else {
      depth += 1;
    }
  }
  return text.slice(start);
}

const sessionReminder = (references) => ({
  role: 'system',
  content: '[会话引用] 用户在本条消息中引用了以下会话',
  source: 'session-reference',
  tag: { kind: 'session-reference', references },
});
const topicReminder = (references) => ({
  role: 'system',
  content: '[主题引用] 用户在本条消息中引用了以下主题簇',
  source: 'topic-management',
  tag: { kind: 'topic-reference', references },
});
// 技能激活行由框架 skill feature 写入（Claw 不改写入端）：source 是 feature 名
// 'skill'，tag 带完整技能名。正文里有 [技能激活：…]，但前端只读 tag。
const skillReminder = (skill) => ({
  role: 'system',
  content: `[技能激活：${skill}]\n技能基础目录：\`/skills/${skill}\``,
  source: 'skill',
  tag: { kind: 'skill-activation', skill },
});

const SESSION_REF = {
  agentId: 'programming-helper', sessionId: 's-1', title: '修复登录超时',
  sessionType: 'main', availability: 'ok',
};
const TOPIC_REF = {
  agentId: 'programming-helper', topicId: 'relation_a', title: '前端 ESM 迁移', availability: 'ok',
};

test('full render paints session reference chips on the authoritative user row', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [sessionReminder([SESSION_REF]), { role: 'user', content: '看下这个会话' }];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.match(row, /message-session-refs/);
    assert.match(row, /session-ref-chip/);
    assert.match(row, /修复登录超时/);
  });
});

test('incremental append paints the same chips', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const history = [{ role: 'user', content: 'earlier' }];
    const messages = [...history, sessionReminder([SESSION_REF]), { role: 'user', content: '看下这个会话' }];
    setMessages(sandbox, history);
    renderer.render(history);
    setMessages(sandbox, messages);
    renderer.appendNewMessages(messages.slice(history.length), history.length);
    const appended = container._appendedHtml.join('\n');
    assert.match(appended, /session-ref-chip/);
    assert.match(appended, /修复登录超时/);
  });
});

test('ledger reminder with a string tag produces no chips', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      { role: 'system', content: '[会话引用账本] 之前引用过的会话', source: 'session-reference', tag: 'reminder' },
      { role: 'user', content: '接着做' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    assert.doesNotMatch(lastUserRowHtml(container), /message-session-refs/);
  });
});

test('an assistant row between the reminder and the user row breaks the association', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      sessionReminder([SESSION_REF]),
      { role: 'assistant', content: '收到引用' },
      { role: 'user', content: '继续' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    assert.doesNotMatch(lastUserRowHtml(container), /message-session-refs/);
  });
});

test('consecutive system rows are scanned through: both kinds render, session first', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      sessionReminder([{ ...SESSION_REF, sessionId: 's-a', title: '会话A' }]),
      { role: 'system', content: '[时间感知] 当前时间', source: 'time-awareness', tag: 'time-context' },
      sessionReminder([{ ...SESSION_REF, sessionId: 's-b', title: '会话B' }]),
      topicReminder([TOPIC_REF]),
      { role: 'user', content: '两个都看' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    const sessionLabelA = row.indexOf('会话A');
    const sessionLabelB = row.indexOf('会话B');
    const topicLabel = row.indexOf('前端 ESM 迁移');
    assert.ok(sessionLabelA >= 0 && sessionLabelB >= 0, 'both session reminders contribute chips');
    assert.ok(topicLabel >= 0, 'the topic reminder contributes a chip');
    assert.ok(sessionLabelA < sessionLabelB, 'session chips keep transcript order');
    assert.ok(sessionLabelB < topicLabel, 'session chips come before topic chips');
    assert.match(row, /topic-ref-chip/);
  });
});

test('a topic-only reference renders a topic chip', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [topicReminder([TOPIC_REF]), { role: 'user', content: '看下这个主题' }];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.match(row, /topic-ref-chip/);
    assert.match(row, /前端 ESM 迁移/);
    // 会话药丸的 title 是 `<agentId>/<sessionType> · <sessionId>`，主题药丸的不是——
    // 用它区分「只有主题引用」时没有混入会话药丸。
    assert.doesNotMatch(row, /title="programming-helper\/main/);
  });
});

test('the temporary row and the authoritative row produce identical chip markup', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    setMessages(sandbox, []);
    renderer.pushOptimisticUserEcho({
      text: '带引用的消息',
      sessionReferences: [SESSION_REF],
      topicReferences: [TOPIC_REF],
      fromIndex: 0,
    });
    const echoRow = container._rows.find(node => node.className === 'message-row user');
    assert.ok(echoRow && typeof echoRow.innerHTML === 'string', 'premise: the echo row is painted through the real entry');
    const echoChips = extractChipsHtml(echoRow.innerHTML);
    assert.notEqual(echoChips, '', 'premise: the echo carries chips');

    const messages = [sessionReminder([SESSION_REF]), topicReminder([TOPIC_REF]), { role: 'user', content: '带引用的消息' }];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const formalChips = extractChipsHtml(lastUserRowHtml(container));
    assert.equal(formalChips, echoChips, 'replacing the temporary row must not change how the chips look');
  });
});

test('malformed tags degrade to no chips without throwing', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      { role: 'system', content: 'refs not an array', tag: { kind: 'session-reference', references: 'nope' } },
      { role: 'system', content: 'tag is an array', tag: [{ kind: 'session-reference', references: [SESSION_REF] }] },
      { role: 'system', content: 'unknown kind', tag: { kind: 'skill-activation', skill: 'grill' } },
      { role: 'system', content: 'unknown reference kind', tag: { kind: 'why', references: [SESSION_REF] } },
      { role: 'user', content: '照常显示' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    assert.doesNotMatch(lastUserRowHtml(container), /message-session-refs/);
  });
});

test('a non-object entry inside references is dropped without breaking the row', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    // tag 是从会话快照读回的 JSON，历史或被手工编辑的数据里可能出现 null 条目；
    // 一条坏数据不能让整个聊天区渲染抛断。
    const messages = [
      sessionReminder([null, SESSION_REF]),
      { role: 'user', content: '照常显示' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.match(row, /修复登录超时/);
    assert.equal((row.match(/class="session-ref-chip is-echo"/g) || []).length, 1);
  });
});

// ── 技能激活药丸（框架写入行，Claw 只消费 tag）────────────────────────────

test('a skill activation row paints one chip labelled with tag.skill', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [skillReminder('grill-me'), { role: 'user', content: '帮我审一下方案' }];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.match(row, /skill-ref-chip/);
    // 标签是 /完整技能名，与输入框上方的技能 pill 同写法。
    assert.match(row, />\/grill-me</);
    assert.equal((row.match(/skill-ref-chip/g) || []).length, 1);
  });
});

test('several skill activations paint one chip each, in transcript order', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      skillReminder('grill-me'),
      skillReminder('clear-technical-writing'),
      { role: 'user', content: '两个技能一起用' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    const first = row.indexOf('/grill-me');
    const second = row.indexOf('/clear-technical-writing');
    assert.ok(first >= 0 && second >= 0, 'both skills contribute a chip');
    assert.ok(first < second, 'skill chips keep transcript order');
    assert.equal((row.match(/skill-ref-chip/g) || []).length, 2);
  });
});

test('a handoff-seed row with the same tag produces no chip', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    // 接续时 handoff-seed 重放上一代被标记为重要的技能，tag 形状完全相同，
    // 但它不是后面那条用户消息触发的——判定必须同时看 source。
    const messages = [
      {
        role: 'system',
        source: 'handoff-seed',
        content: '以下技能在此会话的前一轮中被标记为重要',
        tag: { kind: 'skill-activation', skill: 'grill-me' },
      },
      { role: 'user', content: '继续' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.doesNotMatch(row, /skill-ref-chip/);
    assert.doesNotMatch(row, />\/grill-me</);
  });
});

test('malformed skill tags degrade to no chip without throwing', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      { role: 'system', source: 'skill', content: 'tag is a string', tag: 'skill-activation' },
      { role: 'system', source: 'skill', content: 'tag is an array', tag: [{ kind: 'skill-activation', skill: 'a' }] },
      { role: 'system', source: 'skill', content: 'no skill field', tag: { kind: 'skill-activation' } },
      { role: 'system', source: 'skill', content: 'blank skill name', tag: { kind: 'skill-activation', skill: '   ' } },
      { role: 'system', source: 'skill', content: 'non-string skill', tag: { kind: 'skill-activation', skill: 42 } },
      { role: 'user', content: '照常显示' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.doesNotMatch(row, /skill-ref-chip/);
    assert.match(row, /照常显示/);
  });
});

test('skill, session and topic chips appear in the fixed order skill → session → topic', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    // 写入顺序即能力激活 → user-turn 元数据提醒 → 用户消息；扫描是向前收集再
    // 翻回对话顺序，所以三类在行内的相对位置由 renderUserRowChips 的装配顺序定。
    const messages = [
      skillReminder('grill-me'),
      sessionReminder([SESSION_REF]),
      topicReminder([TOPIC_REF]),
      { role: 'user', content: '三类都有' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    const skillAt = row.indexOf('/grill-me');
    const sessionAt = row.indexOf('修复登录超时');
    const topicAt = row.indexOf('前端 ESM 迁移');
    assert.ok(skillAt >= 0 && sessionAt >= 0 && topicAt >= 0, 'all three kinds contribute chips');
    assert.ok(skillAt < sessionAt, 'skill chips come before session chips');
    assert.ok(sessionAt < topicAt, 'session chips come before topic chips');
    assert.match(row, /skill-ref-chip/);
    assert.match(row, /session-ref-chip is-echo/);
    assert.match(row, /topic-ref-chip/);
  });
});

test('the temporary row carries the same skill chips as the authoritative row', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    setMessages(sandbox, []);
    renderer.pushOptimisticUserEcho({
      text: '带技能的消息',
      skillActivations: ['grill-me', 'clear-technical-writing'],
      fromIndex: 0,
    });
    const echoRow = container._rows.find(node => node.className === 'message-row user');
    assert.ok(echoRow && typeof echoRow.innerHTML === 'string', 'premise: the echo row is painted through the real entry');
    const echoChips = extractChipsHtml(echoRow.innerHTML);
    assert.notEqual(echoChips, '', 'premise: the echo carries skill chips');
    assert.match(echoChips, /skill-ref-chip/);

    const messages = [
      skillReminder('grill-me'),
      skillReminder('clear-technical-writing'),
      { role: 'user', content: '带技能的消息' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const formalChips = extractChipsHtml(lastUserRowHtml(container));
    assert.equal(formalChips, echoChips, 'replacing the temporary row must not change how the skill chips look');
  });
});

test('an incremental append paints the skill chip too', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const history = [{ role: 'user', content: 'earlier' }];
    const messages = [...history, skillReminder('grill-me'), { role: 'user', content: '带技能的消息' }];
    setMessages(sandbox, history);
    renderer.render(history);
    setMessages(sandbox, messages);
    renderer.appendNewMessages(messages.slice(history.length), history.length);
    assert.match(container._appendedHtml.join('\n'), /skill-ref-chip/);
  });
});

test('the skill-activation row in the malformed-tag case is ignored, not misread as a reference', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    // 既有用例里的这条技能行没有 source（旧数据 / 手工数据）：不出技能药丸，
    // 也不能因为 tag.kind 不是引用 kind 而抛错或中断扫描。
    const messages = [
      { role: 'system', content: 'unknown kind', tag: { kind: 'skill-activation', skill: 'grill' } },
      sessionReminder([SESSION_REF]),
      { role: 'user', content: '照常显示' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.doesNotMatch(row, /skill-ref-chip/);
    assert.match(row, /修复登录超时/);
  });
});

// ── 行内顺序与跨行去重（返修：同一提醒行多个引用 / 回退留下的重复提醒行）──

test('chips inside one reminder row keep tag.references order, and rows keep transcript order', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    // 一条提醒行带多个引用时，行内顺序必须等于存储（= 发送时）顺序；跨行则按
    // 对话顺序。向前倒序扫描 + 摊平 + 整体 reverse 会把行内数组一起倒过来。
    const messages = [
      sessionReminder([
        { ...SESSION_REF, sessionId: 's-first', title: '被引用的对话' },
        { ...SESSION_REF, sessionId: 's-second', title: '药丸持久化 · 历史记录验证' },
        { ...SESSION_REF, sessionId: 's-third', title: '第三个引用' },
      ]),
      topicReminder([
        { ...TOPIC_REF, topicId: 'topic-first', title: '第一个主题' },
        { ...TOPIC_REF, topicId: 'topic-second', title: '第二个主题' },
      ]),
      sessionReminder([{ ...SESSION_REF, sessionId: 's-later', title: '后一行提醒的会话' }]),
      { role: 'user', content: '一次挂了多个引用' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    const at = (label) => {
      const pos = row.indexOf(label);
      assert.ok(pos >= 0, `premise: chip "${label}" is rendered`);
      return pos;
    };
    // 行内顺序 = tag.references 顺序
    assert.ok(at('被引用的对话') < at('药丸持久化 · 历史记录验证'), 'references inside one row keep their stored order');
    assert.ok(at('药丸持久化 · 历史记录验证') < at('第三个引用'), 'the last reference stays last');
    assert.ok(at('第一个主题') < at('第二个主题'), 'topic references inside one row keep their stored order');
    // 跨行顺序 = 对话顺序：前一条会话提醒行的三个引用都排在后一条提醒行的引用之前
    assert.ok(at('第三个引用') < at('后一行提醒的会话'), 'rows keep transcript order');
    assert.equal((row.match(/class="session-ref-chip is-echo"/g) || []).length, 4, 'four session chips in total');
    assert.equal((row.match(/topic-ref-chip/g) || []).length, 2, 'two topic chips in total');
  });
});

test('the temporary row and the authoritative row agree when one reminder carries several references', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const sessionRefs = [
      { ...SESSION_REF, sessionId: 's-first', title: '被引用的对话' },
      { ...SESSION_REF, sessionId: 's-second', title: '药丸持久化 · 历史记录验证' },
    ];
    setMessages(sandbox, []);
    renderer.pushOptimisticUserEcho({ text: '两个引用', sessionReferences: sessionRefs, fromIndex: 0 });
    const echoRow = container._rows.find(node => node.className === 'message-row user');
    assert.ok(echoRow && typeof echoRow.innerHTML === 'string', 'premise: the echo row is painted through the real entry');
    const echoChips = extractChipsHtml(echoRow.innerHTML);
    assert.match(echoChips, /被引用的对话[\s\S]*药丸持久化 · 历史记录验证/,
      'premise: the echo shows the send-time order');

    const messages = [sessionReminder(sessionRefs), { role: 'user', content: '两个引用' }];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const formalChips = extractChipsHtml(lastUserRowHtml(container));
    assert.equal(formalChips, echoChips, 'the authoritative row must not swap the two chips');
  });
});

test('duplicate reminders left behind by a rollback collapse to one chip per identity', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    // 回退（rollback_to_call）的截断点在提醒行之后、用户消息之前：编辑重发时
    // 旧提醒行留在记录里，新的一组紧跟其后。两组的身份相同 → 各只留一个药丸。
    const messages = [
      skillReminder('grill-me'),
      sessionReminder([{ ...SESSION_REF, sessionId: 's-dup', title: '被引用的对话' }]),
      skillReminder('grill-me'),
      sessionReminder([{ ...SESSION_REF, sessionId: 's-dup', title: '被引用的对话' }]),
      { role: 'user', content: '编辑后重新发送' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.equal((row.match(/skill-ref-chip/g) || []).length, 1, 'the same skill appears once');
    assert.equal((row.match(/class="session-ref-chip is-echo"/g) || []).length, 1, 'the same session reference appears once');
  });
});

test('duplicate topic reminders collapse per agentId+topicId, and distinct identities with equal titles stay separate', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      topicReminder([{ ...TOPIC_REF, topicId: 'topic-dup', title: '同名主题' }]),
      // 身份不同（topicId 不同）但标题相同：不能合并
      sessionReminder([
        { ...SESSION_REF, sessionId: 's-keep-a', title: '同名会话' },
        { ...SESSION_REF, sessionId: 's-keep-b', title: '同名会话' },
      ]),
      topicReminder([{ ...TOPIC_REF, topicId: 'topic-dup', title: '同名主题' }]),
      { role: 'user', content: '同名不同物' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.equal((row.match(/topic-ref-chip/g) || []).length, 1, 'the same topic appears once');
    assert.equal((row.match(/class="session-ref-chip is-echo"/g) || []).length, 2,
      'two references with the same title but different ids are both kept');
  });
});

test('references missing the identity fields bypass deduplication', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    // 畸形数据（缺 agentId / sessionId）没有身份，不参与去重、原样保留——否则
    // 一条残数据会把另一条真正不同的引用吞掉。
    const messages = [
      sessionReminder([{ title: '缺身份甲', sessionType: 'main', availability: 'ok' }]),
      sessionReminder([{ title: '缺身份乙', sessionType: 'main', availability: 'ok' }]),
      { role: 'user', content: '畸形数据照常显示' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.equal((row.match(/class="session-ref-chip is-echo"/g) || []).length, 2, 'both identity-less entries survive');
  });
});

test('a plain user message gains no extra container', async () => {
  await withChipsCase(({ renderer, sandbox, container }) => {
    const messages = [
      { role: 'system', content: 'system prompt', tag: 'reminder' },
      { role: 'user', content: '普通消息' },
    ];
    setMessages(sandbox, messages);
    renderer.render(messages);
    const row = lastUserRowHtml(container);
    assert.doesNotMatch(row, /message-session-refs/);
    assert.equal((row.match(/message-row user/g) || []).length, 1);
    // 没有引用时不引入任何多余 markup：chips 以零宽度拼接在 renderUserImages
    // 输出之后，空串拼接让行尾与改动前逐字节一致（图片位是模板原有的空行）。
    assert.ok(
      row.endsWith('<div class="message-content markdown-body" id="msg-1">普通消息</div>\n'
        + '        \n      </div>\n    '),
      `unexpected trailing markup: ${JSON.stringify(row.slice(-60))}`,
    );
  });
});
