import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Read-only import. Keeping the old files makes interrupted upgrades retryable
 * and leaves evidence for inputs whose ownership or consumption is uncertain. */
export async function importLegacyViewerInputs(root, { resolveOwner, admit, warn }) {
  const directory = join(root, 'viewer-queued-inputs', 'queued-inputs');
  let files;
  try { files = await readdir(directory); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const file of files.filter(name => name.endsWith('.json')).sort()) {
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
}
