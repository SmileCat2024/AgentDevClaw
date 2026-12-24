// Manual check for a workshop-created test project. Run with a standalone Node installation.
import { mkdtemp, cp, readFile, stat, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const source = process.argv[2];
assert.ok(source, 'Pass the generated smoke project directory');
const cwd = await mkdtemp(join(tmpdir(), 'cw-standalone-'));
console.log('Clean delivery:', cwd);
const bin = dirname(process.execPath);
const windows = process.platform === 'win32';
const env = { HOME: cwd, TEMP: cwd, TMP: cwd, TMPDIR: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd, APPDATA: cwd,
  PATH: windows ? `${bin};${process.env.SystemRoot}\\System32` : `${bin}:/usr/bin:/bin`,
  npm_config_cache: join(cwd, 'fresh-cache'), npm_config_maxsockets: '4' };
if (windows) Object.assign(env, { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec });
for (const item of ['src','public','README.md','package.json','package-lock.json']) {
  await cp(join(source,item), join(cwd,item), { recursive:true });
}
const scene = join(cwd,'src/Root.tsx');
const original = await readFile(scene,'utf8');
assert.match(original, />(Creative Workshop|Final cut)<\/div>/);
await writeFile(scene, original.replace(/>(Creative Workshop|Final cut)<\/div>/, '>Studio Revision 2</div>'));
const lock = JSON.parse(await readFile(join(cwd, 'package-lock.json')));
for (const p of Object.values(lock.packages)) {
  assert.ok(!p.link);
  if (p.resolved) assert.equal(new URL(p.resolved).origin, 'https://registry.npmjs.org');
}
const bundled = join(bin,'npm/bin/npm-cli.js');
const npm = windows && await stat(bundled).then(s=>s.isFile(),e=>{if(e.code!=='ENOENT') throw e; return false;})
  ? bundled : join(bin, windows ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
for (const args of [['ci','--no-audit','--no-fund','--ignore-scripts'], ['run','still'], ['run','render']]) {
  const proc = spawn(process.execPath,[npm,...args],{env,cwd,stdio:'inherit'});
  assert.equal((await once(proc,'close'))[0],0,args.join(' '));
}
for (const file of ['out/frame.png','out/video.mp4']) {
  const { size } = await stat(join(cwd,file));
  assert.ok(size > 1024);
  console.log(file,size);
}
