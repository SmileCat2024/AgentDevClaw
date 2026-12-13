import { mkdir, readFile, writeFile, realpath, open, link, unlink, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { PROJECT_ROOT } from '../shared/constants.js';

const dependencies = { remotion: '4.0.549', '@remotion/cli': '4.0.549', '@remotion/player': '4.0.549', react: '19.3.1', 'react-dom': '19.3.1' };
export const REMOTION_VERSION = dependencies.remotion;
async function scaffold(root) {
  await mkdir(root); // Never merge a template into an existing directory.
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'public'));
  const scripts = { studio: 'remotion studio src/index.ts', still: 'remotion still src/index.ts Main out/frame.png', render: 'remotion render src/index.ts Main out/video.mp4' };
  await writeFile(join(root,'package.json'), JSON.stringify({ name:'workshop-video', private:true, scripts, dependencies }, null, 2));
  await writeFile(join(root,'src/index.ts'), "import {registerRoot} from 'remotion';\nimport {Root} from './Root';\nregisterRoot(Root);\n");
  await writeFile(join(root,'src/Root.tsx'), `import React from 'react';
import {AbsoluteFill, Composition, useCurrentFrame} from 'remotion';
export function Video() {
  const frame = useCurrentFrame();
  return <AbsoluteFill style={{background:'#182135',color:'white',justifyContent:'center',alignItems:'center',fontSize:60}}>
    <div style={{opacity:Math.min(1,frame/30)}}>Creative Workshop</div>
  </AbsoluteFill>;
}
export const composition = {id:'Main', component:Video, width:1280, height:720, fps:30, durationInFrames:150};
export const Root = () => <Composition {...composition}/>;
`);
  await writeFile(join(root,'README.md'), '# Remotion\n\nNode.js 24 + npm 11. Run `npm ci` (first setup without a lockfile: `npm install`), then `npm run studio`, `npm run still` or `npm run render`. First render may download a browser. Include package-lock.json, src and public when sharing.\n');
}

async function npmPath() {
  for (const file of [join(PROJECT_ROOT,'runtime/npm/bin/npm-cli.js'),join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js'),join(dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js')]) {
    if (await stat(file).then(s => s.isFile(), () => false)) return file;
  }
  throw new Error('找不到随附 npm，请在工程中执行 npm install');
}

async function publish(stage, output, still) {
  const fd = await open(stage, 'r');
  try {
    const header = Buffer.alloc(12);
    await fd.read(header);
    if ((await fd.stat()).size < 32 || (still ? header.readUInt32BE() !== 0x89504e47 : header.toString('ascii',4,8) !== 'ftyp')) throw new Error('Invalid render output');
  } finally { await fd.close(); }
  await link(stage, output); // atomic, no replacing another render
  return output;
}

// host.browsers: the workshop-owned shared render browser; host.cache: the
// workshop-owned npm cache. Both are fallbacks for unset settings.
export async function videoTask(runs, sessionId, cwd, op, input = {}, env = process.env, host = {}) {
  const { project, id, frame = 0, composition = 'Main' } = input;
  if (op === 'status' || op === 'cancel') {
    const tasks = runs.list().filter(r => r.sessionId === sessionId && r.kind.startsWith('remotion-'));
    if (op === 'status') return tasks;
    if (!tasks.some(r => r.id === id)) throw new Error('Unknown render task');
    return runs.cancel(id);
  }
  if (!['create','install','still','render','preview'].includes(op) || typeof project !== 'string' || !/^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,99}$/u.test(project) || project.endsWith(' ')) throw new Error('Use a single project folder name');
  const root = join(cwd, project);
  if (op === 'create') { await scaffold(root); return { root, next:'remotion_install' }; }
  if (await realpath(root) !== root) throw new Error('Choose the actual project directory');
  const pkg = JSON.parse(await readFile(join(root,'package.json'),'utf8'));
  for (const [key,value] of Object.entries(dependencies)) if (pkg.dependencies?.[key] !== value) throw new Error(`Expected ${key}@${value}`);
  const spec = { file: process.execPath, cwd: root, sessionId, kind: `remotion-${op}`, onLine: line => {
    const message = stripVTControlCharacters(line).trim();
    return message.includes('.partial-') ? undefined : message || undefined;
  } };
  if (op === 'install') {
    const cache = env.CLAW_REMOTION_NPM_CACHE || host.cache;
    const task = runs.start({ ...spec, args:[await npmPath(),'install','--ignore-scripts','--no-audit','--no-fund','--maxsockets=4', ...(cache ? ['--cache', resolve(cache), '--prefer-offline'] : ['--prefer-online'])], verify: () => realpath(join(root,'package-lock.json')) });
    return { id: task.id, root };
  }
  if (!Number.isSafeInteger(frame) || frame < 0 || typeof composition !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(composition)) throw new Error('Invalid frame or composition');
  const cli = join(root,'node_modules/@remotion/cli/remotion-cli.js');
  await stat(cli);
  for (const key of Object.keys(dependencies)) {
    const installed = JSON.parse(await readFile(join(root,'node_modules',key,'package.json'),'utf8'));
    if (installed.version !== dependencies[key]) throw new Error(`Dependency mismatch: ${key}. Check package-lock.json.`);
  }
  if (op === 'preview') return {root,state:'selected'};
  const still = op === 'still';
  const ext = still ? '.png' : '.mp4';
  const dir = join(root,'out');
  await mkdir(dir,{recursive:true});
  if (await realpath(dir) !== dir) throw new Error('Invalid output directory');
  const key = randomUUID();
  const output = join(dir,`${composition}-${key}${ext}`);
  const stage = join(dir,`.partial-${key}${ext}`);
  const args = [cli,op,'src/index.ts',composition,stage,'--concurrency=2'];
  if (still) args.push(`--frame=${frame}`);
  const browserOption = path => `--browser-executable=${path}`;
  let before;
  const own = env.CLAW_REMOTION_BROWSER;
  if (own) args.push(browserOption(await realpath(resolve(own))));
  else {
    // No browser of the user's own: the shared one serves every work. Downloading
    // it is a one-time step the user allows in the settings, not something an
    // agent decides; without that permission nothing is downloaded.
    const hosted = host.browsers ? await host.browsers.discover() : null;
    if (hosted) args.push(browserOption(hosted));
    else if (env.CLAW_REMOTION_ALLOW_BROWSER_DOWNLOAD !== '1') throw new Error('渲染浏览器未就绪：请允许下载渲染浏览器（工坊共享引擎设置，或 CLAW_REMOTION_ALLOW_BROWSER_DOWNLOAD=1），或填写浏览器路径');
    else if (host.browsers) before = host.browsers.prepare({ cli, sessionId });
  }
  const task = runs.start({ ...spec, args: before ? path => [...args, browserOption(path)] : args, before, waiting: '等待渲染浏览器下载',
    verify: () => publish(stage,output,still) });
  task.done.then(r => { if (r.released) return unlink(stage).catch(() => {}); });
  return { id:task.id, root, output, state:'submitted' };
}
