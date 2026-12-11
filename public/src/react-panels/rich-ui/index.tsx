import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { parseRichSpec } from './core/schema';
import { RichResponse } from './ui/RichResponse';
import richCss from './ui/rich-ui.css';
import primitiveCss from './ui/primitives/primitives.css';
import clawCss from './claw-theme.css';

const styles = new CSSStyleSheet();
styles.replaceSync(`${richCss}\n${primitiveCss}\n${clawCss}`);

const roots = new WeakMap<HTMLElement, Root>();
const attempted = new WeakSet<HTMLElement>();
const tag = 'claw-rich-ui';

// Claw can replace chat HTML from several surfaces. Release component effects
// even when leaving for a surface that does not run the chat renderer at all.
if (!customElements.get(tag)) customElements.define(tag, class extends HTMLElement {
  disconnectedCallback() {
    // Streaming patches can move an unchanged seat through a fragment.
    queueMicrotask(() => {
      if (this.isConnected) return;
      const root = roots.get(this);
      if (!root) return;
      roots.delete(this);
      attempted.delete(this);
      root.unmount();
    });
  }
});

class SourceFallback extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <slot /> : this.props.children; }
}

export function mountRichUi(seat: HTMLElement, persistenceKey?: string) {
  if (attempted.has(seat)) return false;
  attempted.add(seat);
  let spec;
  try {
    const source = seat.querySelector('pre > code')?.textContent;
    if (!source || source.length > 256_001) return false;
    spec = parseRichSpec(JSON.parse(source, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('Unsafe JSON key');
      return value;
    }));
  } catch {
    // Preserve the native code block and its copy action for malformed input.
    return false;
  }

  const shadow = seat.shadowRoot ?? seat.attachShadow({ mode: 'open' });
  shadow.adoptedStyleSheets = [styles];
  const body = document.createElement('div');
  shadow.replaceChildren(body);
  const root = createRoot(body);
  roots.set(seat, root);
  // Row layout and anchor recovery must see the real component, not an empty
  // placeholder that becomes taller after the host has measured the message.
  flushSync(() => root.render(
    <SourceFallback><RichResponse spec={spec} persistenceKey={persistenceKey} /></SourceFallback>,
  ));
  return true;
}
