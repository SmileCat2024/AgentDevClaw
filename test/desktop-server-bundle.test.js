import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundleDesktopServer } from '../scripts/bundle-desktop-server.mjs';

test('desktop server bundle preserves relocated module paths and CLI entry guards', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claw-server-bundle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'app');
  mkdirSync(join(app, 'scripts'), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  writeFileSync(join(app, 'resource.js'), 'export default "resource";');
  writeFileSync(join(app, 'scripts', 'probe.mjs'), `
    import { fileURLToPath } from 'node:url';
    if (process.argv[1] === fileURLToPath(import.meta.url)) throw new Error('Unexpected CLI execution');
    export const modulePath = fileURLToPath(import.meta.url);
    const specifier = '../resource.js';
    export const load = () => import(specifier);
  `);
  writeFileSync(join(app, 'server.js'), `
    import { modulePath, load } from './scripts/probe.mjs';
    console.log(JSON.stringify({ modulePath, value: (await load()).default }));
  `);
  await bundleDesktopServer(app);
  const relocated = join(dir, 'relocated app');
  renameSync(app, relocated);
  // The static module is merged; only the dynamically discovered resource stays on disk.
  rmSync(join(relocated, 'scripts', 'probe.mjs'));
  // Discovered code is loaded at runtime, from the relocated deployment tree.
  writeFileSync(join(relocated, 'resource.js'), 'export default "runtime resource";');
  const output = execFileSync(process.execPath, [join(relocated, 'server.js')], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), {
    modulePath: join(relocated, 'scripts', 'probe.mjs'),
    value: 'runtime resource',
  });
});
