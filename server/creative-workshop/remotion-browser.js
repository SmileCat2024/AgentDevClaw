import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

// One render browser for every work, owned by the workshop. Remotion resolves
// its download folder from the working directory (nearest package.json, then its
// node_modules/.remotion), so `browser ensure` only needs a package.json here to
// land in the managed folder instead of one copy per work.
export function createRemotionBrowser(runs, root, { version, platform = process.platform, execPath = process.execPath } = {}) {
  const dir = join(root, `remotion-browser-${version}`);
  const revisions = join(dir, 'node_modules', '.remotion', 'chrome-headless-shell');
  const executable = platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  async function find(path, depth) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth >= 2) continue;
        const hit = await find(join(path, entry.name), depth + 1);
        if (hit) return hit;
      } else if (entry.isFile() && entry.name === executable) return join(path, entry.name);
    }
    return null;
  }
  // Same readiness test as the engine: a VERSION marker beside the platform
  // folder and the executable. An interrupted download must not look ready.
  async function discover() {
    let list;
    try { list = await readdir(revisions); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const found = [];
    for (const revision of list) {
      const base = join(revisions, revision);
      if (!(await stat(join(base, 'VERSION')).then(s => s.isFile(), () => false))) continue;
      const file = await find(base, 0);
      if (file) found.push(file);
    }
    if (found.length > 1) throw new Error(`托管渲染浏览器不唯一，请删除 ${dir} 后重新准备`);
    return found[0] ?? null;
  }
  let pending;
  async function download({ cli, sessionId }) {
    await mkdir(dir, { recursive: true });
    const manifest = join(dir, 'package.json');
    if (!(await stat(manifest).then(s => s.isFile(), () => false))) {
      await writeFile(manifest, JSON.stringify({ name: 'creative-workshop-remotion-browser', private: true }, null, 2));
    }
    const run = runs.start({ file: execPath, cwd: dir, sessionId, kind: 'remotion-browser', args: [cli, 'browser', 'ensure'],
      onLine: line => stripVTControlCharacters(line).trim() || undefined });
    const result = await run.done;
    if (result.state === 'completed') {
      const file = await discover();
      if (file) return file;
      result.error = '下载结束后没有找到可用的渲染浏览器';
    }
    await rm(join(dir, 'node_modules'), { recursive: true, force: true }); // A partial download is not a browser.
    throw new Error(result.state === 'cancelled' ? '渲染浏览器下载已取消'
      : `渲染浏览器下载失败：${result.error || result.state}`);
  }
  return { dir, discover, prepare: input => pending ??= download(input).finally(() => { pending = null; }) };
}
