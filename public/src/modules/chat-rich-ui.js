// The Markdown parser opts in only for assistant prose. The lazy renderer gets
// an explicit seat; it never searches for or claims ordinary code blocks.
const SEAT = 'claw-rich-ui[data-claw-rich-ordinal]';
const MAX_SOURCE_LENGTH = 256_000;
let renderer;
let loading;

export function createRichUiFenceRenderer() {
  let ordinal = 0;
  return (token, renderCode) => {
    if (token?.lang?.trim().toLowerCase() !== 'rich-ui') return undefined;
    const index = ordinal++;
    const raw = token.raw;
    if (!raw || !token.text || token.text.length > MAX_SOURCE_LENGTH) return undefined;
    const opener = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(raw);
    if (!opener) return undefined;
    const trimmed = raw.trimEnd();
    const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
    const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lastLine);
    // Marked also emits a code token for an open streaming fence. A closing
    // run must be on its own line, use the same character, and be long enough.
    if (!closer || closer[1][0] !== opener[1][0] || closer[1].length < opener[1].length) return undefined;
    return `<claw-rich-ui data-claw-rich-ordinal="${index}">${renderCode()}</claw-rich-ui>\n`;
  };
}

/** Mount synchronously when the module is ready. The first import hands its
 * geometry-changing commit back to the chat owner, never to an observer. */
export function mountChatRichUi(scope, owner, commitDeferred) {
  const seats = scope?.querySelectorAll(SEAT);
  if (!seats?.length) return;
  const mount = (module) => {
    for (const seat of seats) {
      if (!seat.isConnected) continue;
      const row = seat.closest('.message-row.assistant');
      const message = row?.querySelector('.message-content');
      const key = owner && message?.id
        ? JSON.stringify(['claw', owner, message.id, seat.dataset.clawRichOrdinal]) : undefined;
      module.mountRichUi(seat, key);
    }
  };
  if (renderer) {
    mount(renderer);
    return;
  }
  loading ??= import('../react-panels-dist/rich-ui/index.js').then((module) => {
    renderer = module;
    return module;
  }, (error) => {
    // Code remains readable even if the optional bundle failed to load.
    console.warn('[chat rich-ui] Renderer could not be loaded', error);
    return null;
  });
  void loading.then((module) => {
    if (module && Array.from(seats).some((seat) => seat.isConnected)) {
      commitDeferred(() => mount(module));
    }
  });
}

export function hasChatRichUi(scope) {
  return !!scope.querySelector(SEAT);
}

// A completed fence often precedes more streaming prose. Reuse exactly the
// same seat by ordinal *and* source, so typing below it doesn't reset controls.
export function updateAssistantRichUiBody(body, html) {
  if (!html.includes('<claw-rich-ui ') || !hasChatRichUi(body)) {
    body.innerHTML = html;
    return;
  }
  const template = body.ownerDocument.createElement('template');
  template.innerHTML = html;
  const previous = new Map(Array.from(body.querySelectorAll(SEAT), (seat) => [seat.dataset.clawRichOrdinal, seat]));
  const oldNodes = Array.from(body.childNodes);
  const nextSeats = Array.from(template.content.querySelectorAll(SEAT));
  body.append(template.content);
  for (const seat of nextSeats) {
    const existing = previous.get(seat.dataset.clawRichOrdinal);
    if (!existing || existing.querySelector('pre > code').textContent !== seat.querySelector('pre > code').textContent) continue;
    const parent = seat.parentNode;
    // State-preserving moves also retain browser focus and an open <dialog>.
    if (typeof parent.moveBefore === 'function') {
      parent.moveBefore(existing, seat);
      seat.remove();
    } else {
      seat.replaceWith(existing);
    }
    const oldIndex = oldNodes.indexOf(existing);
    if (oldIndex >= 0) oldNodes[oldIndex] = null;
  }
  for (const node of oldNodes) node?.remove();
}
