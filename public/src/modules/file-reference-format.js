export const FILE_REF_MIME = 'application/x-claw-file-ref';
export const FILE_REF_METADATA_KEY = 'file-reference';

export function fileReferenceIcon(kind) {
  const shape = kind === 'directory'
    ? '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'
    : '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"/>';
  return '<svg aria-hidden="true" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + shape + '</svg>';
}

export function normalizeFileReference(value) {
  const path = value?.path;
  if (typeof path !== 'string' || path.includes('\0')) return null;
  const normalized = /^[A-Za-z]:[\\/]/.test(path) ? path.replace(/\\/g, '/') : path;
  if (!/^(?:[A-Za-z]:\/|\/(?!\/))/.test(normalized)) return null;
  if (value.kind === 'directory') {
    const directory = /^(?:[A-Za-z]:\/|\/)$/u.test(normalized) ? normalized : normalized.replace(/\/+$/, '');
    return { path: directory, kind: 'directory' };
  }
  return normalized.endsWith('/') ? null : { path: normalized };
}

export function fileReferenceLabel(path) {
  return path.slice(path.lastIndexOf('/') + 1) || path;
}
