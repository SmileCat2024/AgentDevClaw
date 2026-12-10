import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const STAMP_NAME = 'legacy-import-stamp.json';

/** (name, size, mtime) of every queued file, or null when any stat fails. Null
 * never matches a stamp, so a failed probe falls back to the full import. */
async function queueFingerprint(directory, files) {
  const entries = [];
  for (const file of files) {
    try {
      const { size, mtimeMs } = await stat(join(directory, file));
      entries.push([file, size, mtimeMs]);
    } catch {
      return null;
    }
  }
  return JSON.stringify(entries);
}

async function readStamp(stampPath) {
  try { return await readFile(stampPath, 'utf8'); } catch { return null; }
}

/** Best effort: a stamp that cannot be written only costs one full import on the
 * next boot, so it must never fail the startup path. */
async function writeStamp(stampPath, fingerprint) {
  const temporary = `${stampPath}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, fingerprint, 'utf8');
    await rename(temporary, stampPath);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** Read-only import. Keeping the old files makes interrupted upgrades retryable
 * and leaves evidence for inputs whose ownership or consumption are uncertain.
 *
 * The current runtime no longer writes this queue, so an unchanged directory
 * yields the same import every boot. Its fingerprint is stamped after a complete
 * pass and an unchanged fingerprint skips the reads. The fingerprint is taken
 * before the pass: anything that changes during or after it forces a full import
 * on the next boot. */
export async function importLegacyViewerInputs(root, { resolveOwner, admit, warn }) {
  const queueRoot = join(root, 'viewer-queued-inputs');
  const directory = join(queueRoot, 'queued-inputs');
  let files;
  try { files = await readdir(directory); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const jsonFiles = files.filter(name => name.endsWith('.json')).sort();
  const fingerprint = await queueFingerprint(directory, jsonFiles);
  const stampPath = join(queueRoot, STAMP_NAME);
  if (fingerprint !== null && fingerprint === await readStamp(stampPath)) return;

  for (const file of jsonFiles) {
    let state;
    try { state = JSON.parse(await readFile(join(directory, file), 'utf8')); } catch (error) {
      warn(file, 'unreadable');
      continue;
    }
    const terminal = new Set([
      ...(Array.isArray(state?.consumedSourceRefs) ? state.consumedSourceRefs : []),
      ...(Array.isArray(state?.cancelledCommandIds) ? state.cancelledCommandIds : []),
    ]);
    let held = 0;
    for (const item of Array.isArray(state?.items) ? state.items : []) {
      const { id, sessionId, commandIdentity, inputLease, sourceRef, text } = item ?? {};
      if (terminal.has(sourceRef) || terminal.has(commandIdentity?.commandId)) continue;
      if (typeof id !== 'string' || !id || id.length > 512 || typeof text !== 'string'
          || typeof sessionId !== 'string' || !sessionId || inputLease || item.kind === 'resume') {
        held++;
        continue;
      }
      // A thread command is imported from its Inbox record; this file is only
      // evidence that the legacy Viewer never issued a lease for it.
      const owner = await resolveOwner(sessionId, commandIdentity, sourceRef);
      if (!owner || (!owner.command && (commandIdentity || item.source === 'thread'))) { held++; continue; }
      const { text: content, kind, images, source, capabilityActivations, metadata, retainOnInterrupt } = item;
      admit(owner, { id, file, turn: { text: content, kind, images, source, sourceRef, capabilityActivations, metadata, retainOnInterrupt } });
    }
    if (held) warn(file, `${held} input(s) retained without replay: ownership or consumption not established`);
  }
  if (fingerprint !== null) await writeStamp(stampPath, fingerprint);
}
