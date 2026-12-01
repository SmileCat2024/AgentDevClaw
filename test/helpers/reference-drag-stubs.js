/**
 * reference-drag-stubs.js — 引用拖拽投放（会话引用 / 主题引用）的测试桩。
 *
 * 抽自 frontend-topic-reference.test.js：两类引用的投放目标判定共用
 * reference-drop-targets，投放契约的回归（往未打开的会话投放后打开可见）
 * 需要同一套 document 桩与合成 drag/drop 事件，故共享而非各写一份。
 *
 * 用法：
 *   import { FakeNode, makeDocumentStub, dispatch, makeDataTransfer,
 *            makeSidebarItem, makeComposerCard } from './helpers/reference-drag-stubs.js';
 *   await withP2EsmCase({ globals: { document, Node: FakeNode }, ... }, async (c) => { ... });
 *
 * Node 全局由用例注入（frontend-vm 沙箱无 Node；投放目标判定用
 * `instanceof Node`），事件为合成 drag/drop 事件，经 document 桩记录的
 * 委托监听器派发。
 */

/** 浏览器 Node 类的测试替身（globals 注入后 ESM 与事件目标共享同一类）。 */
export class FakeNode {}
export class FakeElement extends FakeNode {
  constructor(props = {}) {
    super();
    this.dataset = props.dataset || {};
    this.textContent = props.textContent ?? '';
    this.innerHTML = '';
    this.className = '';
    this.style = {};
    this._selectorMap = props.selectorMap || null;
    this._closestMap = props.closestMap || null;
    this._focused = false;
    this.classList = {
      add(cls) { (this._set ||= new Set()).add(cls); },
      remove(cls) { this._set?.delete(cls); },
      contains(cls) { return this._set?.has(cls) || false; },
    };
  }
  closest(selector) { return this._closestMap ? (this._closestMap[selector] || null) : null; }
  querySelector(selector) { return this._selectorMap ? (this._selectorMap[selector] || null) : null; }
  querySelectorAll() { return []; }
  appendChild(child) { return child; }
  addEventListener() {}
  setAttribute() {}
  focus() { this._focused = true; }
}

/** createElement 产物：querySelector 返回宽松子元素（toast 构建链需要
 *  closeBtn.addEventListener 等子面），不匹配选择器也不返回 null。 */
function makeLooseElement() {
  const el = new FakeElement();
  el.querySelector = () => makeLooseElement();
  return el;
}

/** document 桩：记录委托监听器（合成 drag/drop 事件的派发面），其余查询为空。 */
export function makeDocumentStub() {
  const listeners = new Map();
  const doc = {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
    getElementById() { return null; },
    createElement() { return makeLooseElement(); },
    createTextNode(text) { return { textContent: text }; },
    body: new FakeElement(),
    head: new FakeElement(),
    documentElement: new FakeElement(),
    readyState: 'complete',
    activeElement: null,
  };
  return doc;
}

export function dispatch(doc, type, event) {
  for (const fn of doc.listeners.get(type) || []) fn(event);
}

export function makeDataTransfer(types, data = {}) {
  const store = { ...data };
  return {
    types: [...types],
    dropEffect: null,
    setData(type, value) { store[type] = value; },
    getData(type) { return store[type] || ''; },
  };
}

/** 组装 Topic 看板卡片拖拽源（面板归属 → 卡片身份 → 标题元素的 closest 链）。 */
export function makeTopicCardSource({ topicId, title, agentId }) {
  const panel = new FakeElement({ dataset: { topicAgentId: agentId } });
  const titleEl = new FakeElement({ textContent: title });
  const card = new FakeElement({
    dataset: { topicId },
    selectorMap: { '.ph-topic-card-title': titleEl },
  });
  card._closestMap = { '.ph-topic-panel': panel };
  const inner = new FakeElement();
  inner._closestMap = { '.ph-topic-card': card };
  return { panel, card, inner };
}

/**
 * 组装侧栏运行中会话条目（投放目标）：dataset 与 sidebar-render 的模板
 * 同名（data-agent-id = runtimeId、data-ctx-ns = 宿主 agentId、
 * data-ctx-session-id = 当前会话），`data-thread-id` 只在传入时写入。
 */
export function makeSidebarItem({ runtimeId, agentId, sessionId, threadId = '', title = '' }) {
  const agentName = new FakeElement({ textContent: title });
  agentName.childNodes = [{ textContent: title }];
  const dataset = { agentId: runtimeId, ctxNs: agentId, ctxSessionId: sessionId };
  if (threadId) dataset.threadId = threadId;
  const item = new FakeElement({ dataset, selectorMap: { '.agent-name': agentName } });
  item._closestMap = { '.agent-runtime-item': item };
  return item;
}

/** 组装当前输入卡（投放目标）：目标是输入卡自身，内含 textarea。 */
export function makeComposerCard() {
  const textarea = new FakeElement();
  const card = new FakeElement({ selectorMap: { '.user-input-textarea': textarea } });
  card._closestMap = { '.user-input-card': card };
  return { card, textarea };
}
