// 桌面发布树运行期裁剪：只作用于 dist/desktop-staging 的 node_modules，
// 在 npm prune 与装饰文件剥离之后、服务端合包与冒烟之前执行，不改仓库源码。
//
// 每项规则都有运行期依据（改规则前先确认依据仍成立）：
// - highlight.js：diff2html 的可选依赖；前端代码高亮统一加载 /vendor/hljs 挂载的
//   @highlightjs/cdn-assets，Node 侧没有 import/require 它。
// - cpu-features：ssh2 的可选依赖；ssh2/lib/protocol/constants.js 用 try/catch
//   加载，缺失时只是拿不到 CPU 偏好提示。
// - node-liblzma：just-bash 动态加载的可选原生依赖，只保留运行文件——lib/lzma.js
//   经 node-gyp-build 加载 build/Release/node_lzma.node；编译中间产物与源码不进包。
// - @highlightjs/cdn-assets：index.html 与亮暗主题切换只引用三个文件。
// - katex：只引用 dist/katex.min.css、katex.min.js、contrib/auto-render.min.js
//   以及 katex.min.css 声明的字体。
import { existsSync, readdirSync, rmSync, rmdirSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

const KEEP_PREFIXES = ['license', 'licence', 'copying', 'notice'];

function isCommonRuntimeFile(rel) {
  const base = rel.split('/').pop().toLowerCase();
  return base === 'package.json' || KEEP_PREFIXES.some((prefix) => base.startsWith(prefix));
}

function countTree(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const p = join(current, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      files += 1;
      bytes += statSync(p).size;
    }
  };
  walk(dir);
  return { files, bytes };
}

function removePackage(stagingDir, packageName) {
  const pkgDir = join(stagingDir, 'node_modules', packageName);
  if (!existsSync(pkgDir)) return { packageName, action: 'missing', removedFiles: 0, removedBytes: 0 };
  const { files, bytes } = countTree(pkgDir);
  rmSync(pkgDir, { recursive: true, force: true });
  return { packageName, action: 'removed', removedFiles: files, removedBytes: bytes };
}

function trimPackage(stagingDir, packageName, keep) {
  const pkgDir = join(stagingDir, 'node_modules', packageName);
  if (!existsSync(pkgDir)) return { packageName, action: 'missing', removedFiles: 0, removedBytes: 0 };
  let removedFiles = 0;
  let removedBytes = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      const rel = relative(pkgDir, p).split(sep).join('/');
      if (isCommonRuntimeFile(rel) || keep(rel)) continue;
      removedBytes += statSync(p).size;
      rmSync(p, { force: true });
      removedFiles += 1;
    }
    if (dir !== pkgDir) {
      try {
        if (readdirSync(dir).length === 0) rmdirSync(dir);
      } catch { /* 非空或已被移除 */ }
    }
  };
  walk(pkgDir);
  return { packageName, action: 'trimmed', removedFiles, removedBytes };
}

export function slimNodeModulesForDesktop(stagingDir) {
  const modulesDir = join(stagingDir, 'node_modules');
  if (!existsSync(modulesDir)) throw new Error('staging 缺少 node_modules，无法裁剪');

  const report = [];
  report.push(removePackage(stagingDir, 'highlight.js'));
  report.push(removePackage(stagingDir, 'cpu-features'));
  if (existsSync(join(modulesDir, 'node-liblzma')) && !existsSync(join(modulesDir, 'node-gyp-build'))) {
    throw new Error('node-liblzma 保留运行文件需要顶层 node-gyp-build（缺失）');
  }
  report.push(trimPackage(stagingDir, 'node-liblzma', (rel) =>
    rel.startsWith('lib/') || rel === 'build/Release/node_lzma.node'));
  report.push(trimPackage(stagingDir, '@highlightjs/cdn-assets', (rel) =>
    rel === 'highlight.min.js' || rel === 'styles/github-dark.min.css' || rel === 'styles/github.min.css'));
  report.push(trimPackage(stagingDir, 'katex', (rel) =>
    rel === 'dist/katex.min.css' || rel === 'dist/katex.min.js'
    || rel === 'dist/contrib/auto-render.min.js' || rel.startsWith('dist/fonts/')));
  return report;
}
