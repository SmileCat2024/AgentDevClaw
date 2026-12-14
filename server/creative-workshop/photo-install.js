import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

// Pin archive and extracted programs together. Never execute a discovered binary to identify it.
const version = '0.24.6';
const url = `https://github.com/storytold/photocraft/releases/download/v${version}/photocraft-${version}-windows-x64-portable.zip`;
const size = 216408913;
const digest = '1ea07afe59fc0e750f3d6bc529fce1834fe36f7985e214e160e84cbe6300b5eb';
const programs = {
  'photocraft-cli.exe': 'd8f8418cd896618dda44d313d6ab6deaf95a17c90aaedcbfacebf10b586f5849',
  'photocraft.exe': '677b6d07ea683637ebbde76a8f05372c5915aeb2ea89d27c76533de640844003',
};
async function matches(path, expected) {
  const hash = createHash('sha256');
  try { for await (const chunk of createReadStream(path)) hash.update(chunk); }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  return hash.digest('hex') === expected;
}
async function verified(dir) {
  for (const [name, expected] of Object.entries(programs)) if (!await matches(join(dir,name),expected)) return false;
  return true;
}

export function photoInstaller(runs, root, { env = process.env, download = fetch } = {}) {
  const target = join(root, `photocraft-${version}`);
  const supported = process.platform === 'win32' && process.arch === 'x64';
  let pending;
  async function discover() {
    const file = env.CLAW_PHOTOCRAFT_CLI;
    if (file) {
      if (!isAbsolute(file) || !(await stat(file)).isFile()) throw new Error('设置里的 PhotoCraft 程序路径不是有效的文件：请在创意工坊设置的「创作引擎」页更正，或清空这一项改用工坊托管的程序');
      return { file, source: 'configured' };
    }
    if (!supported) return null;
    const candidates = [target];
    if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA,'Programs','PhotoCraft'));
    if (env.ProgramFiles) candidates.push(join(env.ProgramFiles,'PhotoCraft'));
    for (const dir of candidates) if (await verified(dir)) return { file: join(dir,'photocraft-cli.exe'), source: dir === target ? 'managed' : 'installed', version };
    return null;
  }
  // The download and the unpacking are one task: the download is what the task
  // waits on, so the panel shows what a tool call is waiting for.
  async function fetchArchive(stage) {
    const archive = join(stage,'release.zip');
    // Observed on a network where GitHub is not always reachable: the request
    // itself fails after a connect timeout. That is not a verdict on the
    // archive, so the person is told what to do instead of "fetch failed".
    let response;
    try { response = await download(url,{ signal: AbortSignal.timeout(300000) }); }
    catch (e) { throw new Error(`PhotoCraft 下载失败（${e.cause?.code || e.name}）：无法连接 GitHub。可以稍后重试，或请用户在创意工坊首页点「下载」重试`, { cause: e }); }
    if (!response.ok) throw new Error(`PhotoCraft download HTTP ${response.status}`);
    let count = 0;
    await pipeline(response.body, async function* (stream) {
      for await (const chunk of stream) {
        count += chunk.length;
        if (count > size) throw new Error('Unexpected archive size');
        yield chunk;
      }
    }, createWriteStream(archive,{flags:'wx'}));
    if (count !== size || !await matches(archive,digest)) throw new Error('PhotoCraft archive verification failed');
    return archive;
  }
  async function install(sessionId = 'creative-workshop') {
    const found = await discover();
    if (found) return found;
    if (!supported) throw new Error('这台机器不能自动下载 PhotoCraft（只支持 Windows x64）：请用户安装 PhotoCraft 后，在创意工坊设置的「创作引擎」页填写 PhotoCraft 命令行程序的路径');
    await mkdir(root,{ recursive:true });
    const stage = await mkdtemp(join(root,'.install-'));
    try {
      const unpacked = join(stage,'unpacked');
      await mkdir(unpacked);
      const job = runs.start({ sessionId, kind:'photo-install', cwd: stage, waiting: '下载 PhotoCraft（约 216 MB）',
        file: join(env.SystemRoot,'System32','tar.exe'), before: fetchArchive(stage), args: archive => ['-xf',archive,'-C',unpacked] });
      const result = await job.done;
      if (result.state === 'cancelled') throw new Error('PhotoCraft 下载已取消');
      if (result.state !== 'completed') throw new Error(result.error || result.state);
      if (!await verified(unpacked)) throw new Error('PhotoCraft program verification failed');
      await rename(unpacked,target);
      return { source:'managed', version, file:join(target,'photocraft-cli.exe') };
    } finally { await rm(stage,{recursive:true,force:true}); }
  }
  return { discover, version, supported, prepare: (options) => pending ??= install(options?.sessionId).finally(() => { pending = null; }) };
}
