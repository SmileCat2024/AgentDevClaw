/**
 * Tiny DOM harness for front-end rendering tests.
 *
 * It deliberately implements only the DOM surface used by Generative UI, but
 * preserves child trees and event listeners so tests verify user-visible
 * behavior rather than renderer internals.
 */

function classNames(element) {
  return new Set(String(element.className || '').split(/\s+/).filter(Boolean));
}

function matchesSelector(element, selector) {
  const classMatch = selector.match(/^\.([\w-]+)/);
  const idMatch = selector.match(/^#([\w-]+)$/);
  const dataMatch = selector.match(/\[data-([\w-]+)="([^"]*)"\]/);

  if (idMatch) return element.id === idMatch[1];
  if (classMatch && !classNames(element).has(classMatch[1])) return false;
  if (dataMatch) {
    const key = dataMatch[1].replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (element.dataset[key] !== dataMatch[2]) return false;
  }
  return Boolean(classMatch || dataMatch);
}

export function createDomHarness() {
  const elementsById = new Map();

  class TestElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.attributes = {};
      this.className = '';
      this.parentNode = null;
      this.listeners = new Map();
      // 与真实 DOM 同语义：父节点是元素时返回它，否则为 null。
      Object.defineProperty(this, 'parentElement', {
        get: () => this.parentNode,
        enumerable: true,
      });
      this._id = '';
      this._textContent = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.classList = {
        add: (...names) => {
          const namesSet = classNames(this);
          names.forEach((name) => namesSet.add(name));
          this.className = [...namesSet].join(' ');
        },
        remove: (...names) => {
          const namesSet = classNames(this);
          names.forEach((name) => namesSet.delete(name));
          this.className = [...namesSet].join(' ');
        },
        toggle: (name, force) => {
          const namesSet = classNames(this);
          const enabled = force === undefined ? !namesSet.has(name) : Boolean(force);
          if (enabled) namesSet.add(name);
          else namesSet.delete(name);
          this.className = [...namesSet].join(' ');
          return enabled;
        },
        contains: (name) => classNames(this).has(name),
      };
    }

    get id() { return this._id; }

    set id(value) {
      if (this._id) elementsById.delete(this._id);
      this._id = String(value || '');
      if (this._id) elementsById.set(this._id, this);
    }

    get textContent() { return this._textContent; }

    set textContent(value) {
      this._textContent = String(value ?? '');
      this.children = [];
    }

    get innerHTML() { return ''; }

    set innerHTML(value) {
      if (value === '') {
        this.children = [];
        this._textContent = '';
      }
    }

    // 与 insertBefore 同一套移动语义：节点已有父元素时先从原处摘除。
    appendChild(child) {
      return this.insertBefore(child, null);
    }

    insertBefore(child, reference) {
      // 与真实 DOM 一致的移动语义：先从旧位置摘除，再插入 reference 之前
      if (child.parentNode) {
        const oldIndex = child.parentNode.children.indexOf(child);
        if (oldIndex >= 0) child.parentNode.children.splice(oldIndex, 1);
      }
      const index = reference ? this.children.indexOf(reference) : -1;
      if (index >= 0) this.children.splice(index, 0, child);
      else this.children.push(child);
      child.parentNode = this;
      return child;
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) {
        this.children.splice(index, 1);
        child.parentNode = null;
      }
      return child;
    }

    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
      // 与真实 DOM 语义对齐：脱离文档后 getElementById 不再命中。
      // （重挂回文档不恢复 id 注册——现有测试无此消费路径。）
      if (this._id) elementsById.delete(this._id);
    }

    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    focus() {}

    get previousElementSibling() {
      if (!this.parentNode) return null;
      const index = this.parentNode.children.indexOf(this);
      return index > 0 ? this.parentNode.children[index - 1] : null;
    }

    closest(selector) {
      let current = this;
      while (current) {
        if (matchesSelector(current, selector)) return current;
        current = current.parentNode;
      }
      return null;
    }

    matches(selector) {
      // 逗号分隔的选择器列表：裸标签名按 tagName 比对，其余走 matchesSelector
      // 支持的简单选择器（类 / id / data 属性）。
      return selector.split(',').some((part) => {
        const simple = part.trim();
        if (/^[\w-]+$/.test(simple)) return this.tagName === simple.toUpperCase();
        return matchesSelector(this, simple);
      });
    }

    getBoundingClientRect() {
      const index = this.parentNode ? this.parentNode.children.indexOf(this) : 0;
      const height = 40;
      return { top: index * height, bottom: (index + 1) * height, height, left: 0, right: 40, width: 40 };
    }

    setPointerCapture() {}

    addEventListener(type, listener) {
      const listeners = this.listeners.get(type) || [];
      listeners.push(listener);
      this.listeners.set(type, listeners);
    }

    removeEventListener(type, listener) {
      const listeners = this.listeners.get(type);
      if (!listeners) return;
      const index = listeners.lastIndexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
      // SVG nodes set classes via attributes; keep className in sync so class
      // selectors keep working for chart rendering.
      if (name === 'class') this.className = String(value);
    }

    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name)
        ? this.attributes[name]
        : null;
    }

    removeAttribute(name) {
      delete this.attributes[name];
    }

    dispatch(type, event = {}) {
      const dispatched = {
        type,
        target: this,
        currentTarget: this,
        bubbles: true,
        preventDefault() {},
        stopPropagation() { this.bubbles = false; },
        ...event,
      };
      let current = this;
      while (current) {
        dispatched.currentTarget = current;
        for (const listener of current.listeners.get(type) || []) listener(dispatched);
        if (!dispatched.bubbles) break;
        current = current.parentNode;
      }
      return dispatched;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
      const matches = [];
      const visit = (element) => {
        for (const child of element.children) {
          if (matchesSelector(child, selector)) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }
  }

  const document = {
    createElement(tagName) { return new TestElement(tagName); },
    createElementNS(_namespace, tagName) { return new TestElement(tagName); },
    createTextNode(text) { return { textContent: String(text), children: [] }; },
    getElementById(id) { return elementsById.get(id) || null; },
    querySelector(selector) {
      return this.body.querySelector(selector) || this.head.querySelector(selector);
    },
    querySelectorAll(selector) {
      return [...this.body.querySelectorAll(selector), ...this.head.querySelectorAll(selector)];
    },
    addEventListener() {},
    removeEventListener() {},
    contains(node) {
      const visit = (element) => {
        if (element === node) return true;
        for (const child of element.children) {
          if (visit(child)) return true;
        }
        return false;
      };
      return visit(this.body) || visit(this.head) || visit(this.documentElement);
    },
    body: new TestElement('body'),
    head: new TestElement('head'),
    documentElement: new TestElement('html'),
    readyState: 'complete',
  };

  return {
    document,
    createMount(id) {
      const mount = document.createElement('div');
      mount.id = id;
      document.body.appendChild(mount);
      return mount;
    },
    findAll(root, selector) {
      const result = [];
      if (matchesSelector(root, selector)) result.push(root);
      return result.concat(root.querySelectorAll(selector));
    },
  };
}
