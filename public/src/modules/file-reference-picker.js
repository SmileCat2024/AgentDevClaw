import { activeReferenceKey, composerCardFromEvent, notifyReferencePreviewChanged } from './reference-drop-targets.js';
import { readConversationVisit } from './conversation-visit.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { escapeHtml } from './markdown-utils.js';
import { ClawToast } from './toast-notify.js';
import { FILE_REF_MIME, fileReferenceIcon, fileReferenceLabel, normalizeFileReference } from './file-reference-format.js';

const drafts = new Map();
const desktopMessage = 'claw:file-reference-drop';
let pendingDrop = null;

export function peekFileReferences(key = activeReferenceKey()) {
  return (drafts.get(key) || []).slice();
}

export function consumeFileReferences(key = activeReferenceKey()) {
  const refs = peekFileReferences(key);
  drafts.delete(key);
  return refs;
}

export function restoreFileReferences(entries, key = activeReferenceKey()) {
  const refs = new Map(peekFileReferences(key).map(ref => [ref.path, ref]));
  const before = refs.size;
  for (const entry of entries) {
    const ref = normalizeFileReference(entry);
    if (ref) refs.set(ref.path, ref);
  }
  if (refs.size === before) return false;
  drafts.set(key, [...refs.values()]);
  notifyReferencePreviewChanged();
  return true;
}

export function fileReferenceChipsHtml() {
  const label = getCurrentLanguage() === 'zh' ? '移除引用' : 'Remove reference';
  return peekFileReferences().map((ref, index) =>
    '<div class="session-ref-chip file-ref-chip" title="' + escapeHtml(ref.path) + '">' + fileReferenceIcon(ref.kind)
    + '<span class="session-ref-chip-label">' + escapeHtml(fileReferenceLabel(ref.path)) + '</span>'
    + '<button type="button" class="session-ref-chip-remove" data-action="fileRef.removeChip" data-args="[' + index + ']"'
    + ' aria-label="' + label + '">×</button></div>').join('');
}

function dropTarget(event) {
  if (!readConversationVisit()) return null; // local, editable Programming Helper chat only
  const card = composerCardFromEvent(event);
  const input = card?.querySelector('#input-persistent');
  return input && !input.disabled && !input.readOnly ? { card, input } : null;
}

function warnMissingPaths(desktop) {
  const zh = getCurrentLanguage() === 'zh';
  ClawToast.show({ id: 'file-reference-drop', status: 'info', autoDismiss: 5000,
    title: desktop
      ? (zh ? '未取得可引用的本地文件路径' : 'No local file path to reference')
      : (zh ? '浏览器无法取得原文件路径，请从文件面板拖入' : 'Drag from the Files panel to reference the original file'),
  });
}

const webview = window.chrome?.webview;
webview?.addEventListener('message', event => {
  const data = event.data;
  if (!pendingDrop || data?.kind !== desktopMessage || data.id !== pendingDrop.id) return;
  const { visit, input } = pendingDrop;
  pendingDrop = null;
  if (readConversationVisit() !== visit) return;
  const refs = Array.isArray(data.references) ? data.references.map(normalizeFileReference).filter(Boolean) : [];
  if (refs.length === 0) { warnMissingPaths(true); return; }
  restoreFileReferences(refs, visit.key);
  input.focus();
});

function dropKind(event) {
  const types = Array.from(event.dataTransfer?.types || []);
  if (types.includes(FILE_REF_MIME)) return 'panel';
  return types.includes('Files') ? 'external' : null;
}

document.addEventListener('dragover', event => {
  const target = dropTarget(event);
  const kind = dropKind(event);
  if (!target || !kind) return;
  event.preventDefault(); // on the chat composer only; other file drop zones are unchanged
  const accepted = kind === 'panel' || !!webview?.postMessageWithAdditionalObjects;
  event.dataTransfer.dropEffect = accepted ? 'copy' : 'none';
  target.card.classList.toggle('session-ref-drop-target', accepted);
});

document.addEventListener('dragleave', event => {
  const card = composerCardFromEvent(event);
  if (card && !(event.relatedTarget instanceof Node && card.contains(event.relatedTarget))) {
    card.classList.remove('session-ref-drop-target');
  }
});

document.addEventListener('drop', event => {
  const target = dropTarget(event);
  const kind = dropKind(event);
  if (!target || !kind) return;
  event.preventDefault();
  target.card.classList.remove('session-ref-drop-target');
  if (kind === 'panel') {
    let ref;
    try { ref = normalizeFileReference(JSON.parse(event.dataTransfer.getData(FILE_REF_MIME))); } catch { return; }
    if (ref) {
      restoreFileReferences([ref]);
      target.input.focus();
    }
    return;
  }
  if (!webview?.postMessageWithAdditionalObjects) { warnMissingPaths(false); return; }
  // Chromium also supplies a File object for a dropped directory. Pass it as-is;
  // the shell classifies the path without opening or enumerating the directory.
  const files = Array.from(event.dataTransfer.files);
  if (!files.length) { warnMissingPaths(true); return; }
  const id = globalThis.crypto.randomUUID();
  pendingDrop = { id, visit: readConversationVisit(), input: target.input };
  try {
    // Wry's first listener requires a string. This is a separate WebMessage,
    // not a Tauri invoke; the native listener consumes the attached File objects.
    webview.postMessageWithAdditionalObjects(JSON.stringify({ kind: desktopMessage, id }), files);
  } catch {
    pendingDrop = null;
    warnMissingPaths(true);
  }
});

window.ClawFW.actions.registerMany({
  'fileRef.removeChip': (_el, _event, index) => {
    const key = activeReferenceKey();
    const refs = drafts.get(key);
    if (!refs || !Number.isInteger(index) || index < 0 || index >= refs.length) return;
    refs.splice(index, 1);
    if (!refs.length) drafts.delete(key);
    notifyReferencePreviewChanged();
  },
});
