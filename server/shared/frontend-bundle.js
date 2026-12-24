import fs from 'node:fs';
import path from 'node:path';

/**
 * 首屏前端资源打包（首屏请求瘦身）。
 *
 * 覆盖四类此前各以独立文件请求的首屏资源：
 *
 * - ESM 模块图：以 index.html 中 module 标签的文档顺序为虚拟入口交给 esbuild，
 *   打成单个主文件；按需装载的插件 / 面板入口作为额外 entry，通过主图暴露的
 *   共享模块注册表拿到同一份模块实例（状态模块不能被求值第二次）。
 * - 自写 CSS、自写 classic 脚本（必须保持非模块脚本语义，靠全局函数承载）、
 *   vendor 脚本、vendor CSS（不含带 id 的换肤目标样式表）各自合并成单文件。
 *
 * URL 约定：esbuild 产物沿用 `/src/...` 同形 URL——插件 / 面板入口的 URL 与源码
 * 路径完全相同，宿主按原 URL 动态 import 即命中打包产物；其余合并产物落在
 * `/__claw_bundle/` 下。
 *
 * 两种运行形态：
 * - 桌面发布树：打包期（scripts/pack-desktop.mjs）预构建落盘到
 *   `public/__claw_bundle/` 并写 manifest.json 与 `index.bundle.html`，运行期不
 *   需要 esbuild。
 * - 源码工作树：首个 HTML 请求时在内存里构建，按 public 目录 mtime 签名失效。
 *
 * 语义边界：这是纯传输层优化，不改变模块求值顺序（虚拟入口按 module 标签的
 * 文档顺序 import 全部入口；esbuild splitting 关闭的原因见「插件入口共享模块」）。
 * 构建失败时 render() 返回 null，调用方回落到 modulepreload / 静态直出，页面行为不变。
 */

export const BUNDLE_DIR = '__claw_bundle';
export const BUNDLE_INDEX_FILE = 'index.bundle.html';
export const BUNDLE_MANIFEST_FILE = 'manifest.json';

/** 动态装载的插件 / 面板入口（相对 public/src）：与首屏主图共享 chunk。 */
export const PLUGIN_ENTRY_PATHS = [
  'plugins/memo/index.js',
  'plugins/coder/index.js',
  'plugins/agent-studio/index.js',
  'plugins/claw-guide/guide-docset.js',
  'panel-plugins/git.js',
  'panel-plugins/session-controls.js',
  'panel-plugins/workshop-preview.js',
];

/**
 * /vendor 白名单：仅暴露前端实际引用的包目录（精确到子目录，避免整包 README/bin
 * 一并可读）。server.js 的静态挂载与打包时的 vendor 读取共用同一份映射，前端新增
 * vendor 引用时在此同步登记。
 */
export const FRONTEND_VENDOR_MOUNTS = {
  '/vendor/marked/lib': 'marked/lib',
  '/vendor/hljs': '@highlightjs/cdn-assets',
  '/vendor/github-markdown-css': 'github-markdown-css',
  '/vendor/katex/dist': 'katex/dist',
  '/vendor/diff2html/bundles': 'diff2html/bundles',
};

/** 改写后 HTML 引用的打包产物 URL（相对站点根的 "./..." 形式，与 <base> 兼容）。 */
export const BUNDLE_URLS = {
  moduleEntry: './src/__bundle_main.js',
  ownCss: `./${BUNDLE_DIR}/app.css`,
  classicJs: `./${BUNDLE_DIR}/classic.js`,
  vendorJs: `./${BUNDLE_DIR}/vendor.js`,
  vendorCss: `./${BUNDLE_DIR}/vendor.css`,
};

const VIRTUAL_MAIN_ID = 'claw:first-paint-entry';
const VIRTUAL_MAIN_OUT = '__bundle_main';

const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export function contentTypeFor(urlPath) {
  return CONTENT_TYPES[path.posix.extname(urlPath).toLowerCase()] || 'application/octet-stream';
}

// ── HTML 标签扫描 ────────────────────────────────────────────────

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(attrText))) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attrs;
}

function scanTags(html) {
  const tags = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const linkRe = /<link\b([^>]*?)\/?>/gi;
  let match;
  while ((match = scriptRe.exec(html))) {
    tags.push({ kind: 'script', start: match.index, end: match.index + match[0].length, attrs: parseAttributes(match[1] || '') });
  }
  while ((match = linkRe.exec(html))) {
    tags.push({ kind: 'link', start: match.index, end: match.index + match[0].length, attrs: parseAttributes(match[1] || '') });
  }
  return tags.sort((a, b) => a.start - b.start);
}

function classifyTag(tag) {
  const { kind, attrs } = tag;
  if (kind === 'script') {
    const src = attrs.src;
    if (!src) return null; // 内联脚本原样保留
    if (String(attrs.type || '').toLowerCase() === 'module') return { role: 'module', src };
    if (src.startsWith('./vendor/')) return { role: 'vendorJs', src };
    if (src.startsWith('./src/')) return { role: 'classic', src };
    return null;
  }
  if (String(attrs.rel || '').toLowerCase() !== 'stylesheet') return null;
  const href = attrs.href || '';
  if (!href) return null;
  if (href.startsWith('./vendor/')) {
    // 带 id 的 vendor 样式是运行期换肤目标（i18n-environment-state.setThemeStylesheet
    // 按 id 换 href），必须保留独立标签。
    return attrs.id ? { role: 'vendorCssKept', href } : { role: 'vendorCssMerged', href };
  }
  if (href.startsWith('./') && href.endsWith('.css')) return { role: 'ownCss', href };
  return null;
}

/** 收集 index.html 中首屏需要打包的资源（保持文档顺序）。 */
export function collectFirstPaintAssets(indexHtml) {
  const result = { moduleEntries: [], classicScripts: [], vendorScripts: [], ownStyles: [], vendorStylesMerged: [] };
  for (const tag of scanTags(indexHtml)) {
    const classified = classifyTag(tag);
    if (!classified) continue;
    switch (classified.role) {
      case 'module': result.moduleEntries.push(classified.src); break;
      case 'classic': result.classicScripts.push(classified.src); break;
      case 'vendorJs': result.vendorScripts.push(classified.src); break;
      case 'ownCss': result.ownStyles.push(classified.href); break;
      case 'vendorCssMerged': result.vendorStylesMerged.push(classified.href); break;
      default: break;
    }
  }
  return result;
}

/**
 * 把 index.html 里分散的资源标签替换为合并后的单标签。
 * - module 标签：第一条换成主 bundle，其余删除（入口顺序已编码进虚拟入口的 import 序）。
 * - classic 脚本：合并产物放在最后一条 classic 标签的位置（解析到该处时 body 已基本就绪，
 *   与原最后一条的时序最接近），其余删除。
 * - vendor 脚本（defer）：合并产物放第一条，其余删除。
 * - 自写 CSS：合并产物放第一条，其余删除；vendor CSS（无 id）同理。
 */
export function rewriteIndexHtml(indexHtml, urls = BUNDLE_URLS) {
  const tags = scanTags(indexHtml);
  const roles = tags.map(classifyTag);
  const indexesByRole = new Map();
  roles.forEach((classified, index) => {
    if (!classified) return;
    const list = indexesByRole.get(classified.role) || [];
    list.push(index);
    indexesByRole.set(classified.role, list);
  });

  const replacements = new Map();
  const replaceAt = (role, template, keep) => {
    const list = indexesByRole.get(role);
    if (!list || !list.length) return;
    const keepIndex = keep === 'last' ? list[list.length - 1] : list[0];
    for (const index of list) replacements.set(index, index === keepIndex ? template : '');
  };
  replaceAt('module', `<script type="module" src="${urls.moduleEntry}"></script>`, 'first');
  replaceAt('classic', `<script src="${urls.classicJs}"></script>`, 'last');
  replaceAt('vendorJs', `<script defer src="${urls.vendorJs}"></script>`, 'first');
  replaceAt('ownCss', `<link rel="stylesheet" href="${urls.ownCss}">`, 'first');
  replaceAt('vendorCssMerged', `<link rel="stylesheet" href="${urls.vendorCss}">`, 'first');

  let output = '';
  let cursor = 0;
  tags.forEach((tag, index) => {
    if (!replacements.has(index)) return;
    output += indexHtml.slice(cursor, tag.start) + replacements.get(index);
    cursor = tag.end;
  });
  return output + indexHtml.slice(cursor);
}

// ── vendor 资源与 CSS url 重写 ──────────────────────────────────

/**
 * `./vendor/...` 的站点 URL 映射到 node_modules 实体文件（按 server.js 的
 * vendorMounts 白名单最长前缀匹配）。找不到返回 null。
 */
export function resolveVendorFilePath({ vendorMounts, nodeModulesDir, href }) {
  const normalized = String(href || '').replace(/^\.\//, '');
  if (!normalized.startsWith('vendor/')) return null;
  const urlPath = '/' + normalized;
  let bestKey = null;
  for (const key of Object.keys(vendorMounts)) {
    if (urlPath === key || urlPath.startsWith(key + '/')) {
      if (!bestKey || key.length > bestKey.length) bestKey = key;
    }
  }
  if (!bestKey) return null;
  return path.join(nodeModulesDir, vendorMounts[bestKey], urlPath.slice(bestKey.length));
}

/**
 * 合并 CSS 时把相对 url(...)（如 katex 的 fonts/）改写成从合并产物所在目录
 * 出发可解析的相对地址。data: / http(s): / 协议相对 / 根相对 / 片段引用原样保留。
 */
export function rewriteCssUrls(css, { fromDir, toDir }) {
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (match, quote, raw) => {
    const target = raw.trim();
    if (!target || /^(?:data:|https?:|\/\/|#|\/)/i.test(target)) return match;
    const resolvedPath = new URL(target, `http://site.invalid${fromDir}`).pathname;
    const relative = path.posix.relative(toDir, resolvedPath);
    return `url(${quote}${relative}${quote})`;
  });
}

function sitePathOf(href) {
  return '/' + String(href || '').replace(/^\.\//, '');
}

function dirOfSitePath(sitePath) {
  const dir = path.posix.dirname(sitePath);
  return dir.endsWith('/') ? dir : dir + '/';
}

// ── 构建 ────────────────────────────────────────────────────────

function normalizeEsbuild(module) {
  if (module && typeof module.build === 'function') return module;
  if (module && module.default && typeof module.default.build === 'function') return module.default;
  throw new Error('esbuild API 不可用');
}

function readPublicFile(publicDir, href) {
  const rel = String(href || '').replace(/^\.\//, '');
  return fs.readFileSync(path.join(publicDir, ...rel.split('/')), 'utf8');
}

function toUrlPath(relFromPublic) {
  return '/' + relFromPublic.split(path.sep).join('/');
}

// ── 插件入口共享模块 ────────────────────────────────────────────
//
// 插件 / 面板入口与首屏主图是两个独立的 esbuild 入口文件。主图里求值过的状态模块
// （KernelState 域）不能再求值第二次——defineKey 重复注册会抛错。以前靠 esbuild
// splitting 共享 chunk，但 splitting 会改写求值顺序：共享 chunk 的 import 被提升到
// 入口体之前，主图里「app-main 提供 window 工厂、kernel-entry 图求值期取用」的
// 文档序约定被打破（实测 TypeError: window.createPollCoordinatorHost is not a function）。
// 因此主图不启用 splitting（单文件、顺序与源码模块图一致），插件入口对主图模块的
// 导入改写成从主图暴露的注册表取命名空间对象，拿到的是同一份模块实例。

const SHARED_REGISTRY_KEY = '__clawSharedModules';

function packageRelPath(srcRoot, absFile) {
  return path.relative(srcRoot, absFile).split(path.sep).join('/');
}

function toAbsPath(srcRoot, rel) {
  return path.join(srcRoot, ...rel.split('/'));
}

/** 插件入口所属的子树根（plugins/<name> 或 panel-plugins）；不是插件文件返回 null。 */
function pluginRootOf(srcRoot, absFile) {
  const rel = packageRelPath(srcRoot, absFile);
  const parts = rel.split('/');
  if (parts[0] === 'plugins' && parts.length >= 2) return toAbsPath(srcRoot, `plugins/${parts[1]}`);
  if (parts[0] === 'panel-plugins') return toAbsPath(srcRoot, 'panel-plugins');
  return null;
}

function isInsideDir(dir, file) {
  const rel = path.relative(dir, file);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const RELATIVE_FROM_RE = /(?:^|[\r\n])\s*(?:import|export)\b[^;\n]*?\bfrom\s*['"](\.[^'"]+)['"]/g;
const RELATIVE_SIDE_EFFECT_RE = /(?:^|[\r\n])\s*import\s*['"](\.[^'"]+)['"]/g;

function collectRelativeImportSpecifiers(source) {
  const specs = new Set();
  for (const re of [RELATIVE_FROM_RE, RELATIVE_SIDE_EFFECT_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(source))) specs.add(match[1]);
  }
  return [...specs];
}

/** 沿插件子树扫描导入，收集需要从主图共享的模块（绝对路径 → 相对 src 的 id）。 */
export function collectPluginSharedModules({ srcRoot, pluginEntryFiles, readFile = fs.readFileSync }) {
  const shared = new Map();
  const visited = new Set();
  const queue = [...pluginEntryFiles];
  while (queue.length) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    let source;
    try {
      source = readFile(file, 'utf8');
    } catch {
      continue;
    }
    const root = pluginRootOf(srcRoot, file);
    for (const spec of collectRelativeImportSpecifiers(source)) {
      const target = path.resolve(path.dirname(file), spec);
      if (root && isInsideDir(root, target)) {
        if (fs.existsSync(target)) queue.push(target);
        continue;
      }
      if (!fs.existsSync(target)) continue;
      if (!shared.has(target)) shared.set(target, packageRelPath(srcRoot, target));
    }
  }
  return shared;
}

function emitSharedBindings(clause, sharedId) {
  const ref = `window.${SHARED_REGISTRY_KEY}[${JSON.stringify(sharedId)}]`;
  let text = clause.trim();
  const statements = [];
  if (text.startsWith('*')) {
    const match = text.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
    if (!match) throw new Error(`无法改写的插件共享导入（命名空间）：${clause}`);
    return `const ${match[1]} = ${ref};`;
  }
  if (!text.startsWith('{')) {
    const comma = text.indexOf(',');
    const namePart = (comma === -1 ? text : text.slice(0, comma)).trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(namePart)) throw new Error(`无法改写的插件共享导入（默认导入）：${clause}`);
    statements.push(`const ${namePart} = ${ref}.default;`);
    text = comma === -1 ? '' : text.slice(comma + 1).trim();
  }
  if (text) {
    if (!text.startsWith('{') || !text.endsWith('}')) throw new Error(`无法改写的插件共享导入：${clause}`);
    const destructure = text.slice(1, -1).split(',').map((item) => item.trim()).filter(Boolean).map((item) => {
      const match = item.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (!match) throw new Error(`无法改写的插件共享导入（具名导入项）：${item}`);
      return match[2] ? `${match[1]}: ${match[2]}` : match[1];
    }).join(', ');
    statements.push(`const { ${destructure} } = ${ref};`);
  }
  return statements.join(' ');
}

/** 把插件源码里指向主图模块的静态导入改写成从共享注册表取绑定的 const 声明。 */
export function rewritePluginSharedImports({ source, file, srcRoot, sharedModules }) {
  const root = pluginRootOf(srcRoot, file);
  if (!root) return source;
  const importRe = /^[ \t]*import\s+([\s\S]*?)\s+from\s+(["'])(\.[^"']+)\2\s*;?[ \t]*$/gm;
  return source.replace(importRe, (match, clause, _quote, spec) => {
    const target = path.resolve(path.dirname(file), spec);
    if (isInsideDir(root, target) || !sharedModules.has(target)) return match;
    return emitSharedBindings(clause, sharedModules.get(target));
  });
}

function buildVirtualMainSource({ moduleEntries, sharedModules }) {
  const lines = moduleEntries.map((spec) => `import ${JSON.stringify(spec)};`);
  const sharedList = [...sharedModules.values()];
  sharedList.forEach((id, index) => {
    lines.push(`import * as __clawShared${index} from ${JSON.stringify(`./src/${id}`)};`);
  });
  if (sharedList.length) {
    const entries = sharedList.map((id, index) => `${JSON.stringify(id)}: __clawShared${index}`).join(', ');
    lines.push(`window.${SHARED_REGISTRY_KEY} = Object.assign(window.${SHARED_REGISTRY_KEY} || {}, { ${entries} });`);
  }
  return lines.join('\n');
}

async function buildEsmBundles({ esbuild, publicDir, moduleEntries, sourcemap, logger = null }) {
  const srcRoot = path.join(publicDir, 'src');
  const pluginEntries = [];
  const pluginEntryFiles = [];
  for (const rel of PLUGIN_ENTRY_PATHS) {
    const absolute = toAbsPath(srcRoot, rel);
    if (!fs.existsSync(absolute)) {
      logger?.warn?.(`[frontend-bundle] 插件入口不存在，跳过：${rel}`);
      continue;
    }
    pluginEntries.push({ in: absolute, out: rel.replace(/\.js$/i, '') });
    pluginEntryFiles.push(absolute);
  }
  const sharedModules = collectPluginSharedModules({ srcRoot, pluginEntryFiles });
  const virtualMainSource = buildVirtualMainSource({ moduleEntries, sharedModules });

  const result = await esbuild.build({
    absWorkingDir: publicDir,
    entryPoints: [{ in: VIRTUAL_MAIN_ID, out: VIRTUAL_MAIN_OUT }, ...pluginEntries],
    bundle: true,
    // splitting 必须关闭：它把共享 chunk 的 import 提升到入口体之前，打乱依赖文档序的
    // 求值约定（见上方「插件入口共享模块」注释）。动态 import 会被内联进单文件并以
    // lazy init 保留按需求值；react-panels-dist 的可选面板包另行外部化（保持按需 URL）。
    splitting: false,
    write: false,
    outdir: srcRoot,
    outbase: srcRoot,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    // 源码工作树保留 linked sourcemap（调试用，只在内存里）；发布树关闭以省安装包体积。
    sourcemap: sourcemap ? 'linked' : false,
    logLevel: 'silent',
    plugins: [{
      name: 'claw-virtual-first-paint-entry',
      setup(build) {
        build.onResolve({ filter: /^claw:first-paint-entry$/ }, () => ({ path: VIRTUAL_MAIN_ID, namespace: 'claw-virtual' }));
        build.onLoad({ filter: /.*/, namespace: 'claw-virtual' }, () => ({ contents: virtualMainSource, loader: 'js', resolveDir: publicDir }));
      },
    }, {
      // React 面板包（rich-ui）是自带的独立进程式包，不共享主图状态、原本就是按 URL
      // 动态装载（app-ui 的 panelUrl 同形）。外部化成相对 URL 字符串，保持按需加载，
      // 不把 600KB+ 的 React 包塞进首屏主包。
      name: 'claw-external-react-panels',
      setup(build) {
        build.onResolve({ filter: /react-panels-dist\// }, (args) => {
          if (args.namespace !== 'file' || !args.path.startsWith('.')) return undefined;
          const absolute = path.resolve(path.dirname(args.importer), args.path);
          if (!fs.existsSync(absolute)) return undefined;
          if (!isInsideDir(srcRoot, absolute)) return undefined;
          return { path: `./${packageRelPath(srcRoot, absolute)}`, external: true };
        });
      },
    }, {
      name: 'claw-plugin-shared-imports',
      setup(build) {
        build.onLoad({ filter: /\.js$/ }, (args) => {
          if (!pluginRootOf(srcRoot, args.path)) return undefined;
          const source = fs.readFileSync(args.path, 'utf8');
          const code = rewritePluginSharedImports({ source, file: args.path, srcRoot, sharedModules });
          if (code === source) return undefined;
          return { contents: code, loader: 'js', resolveDir: path.dirname(args.path) };
        });
      },
    }],
  });
  const assets = new Map();
  for (const file of result.outputFiles) {
    const rel = path.relative(srcRoot, file.path);
    const urlPath = toUrlPath(path.join('src', rel));
    assets.set(urlPath, { body: Buffer.from(file.contents), contentType: contentTypeFor(urlPath) });
  }
  return assets;
}

async function buildCssBundle({ esbuild, publicDir, ownStyles }) {
  const merged = ownStyles.map((href) => readPublicFile(publicDir, href)).join('\n');
  try {
    const minified = await esbuild.transform(merged, { loader: 'css', minify: true, legalComments: 'none' });
    return minified.code;
  } catch {
    return merged;
  }
}

function buildClassicBundle({ publicDir, classicScripts }) {
  return classicScripts.map((src) => readPublicFile(publicDir, src)).join('\n;\n');
}

function buildVendorScriptsBundle({ vendorMounts, nodeModulesDir, vendorScripts }) {
  const parts = [];
  for (const src of vendorScripts) {
    const file = resolveVendorFilePath({ vendorMounts, nodeModulesDir, href: src });
    if (!file) throw new Error(`无法解析 vendor 脚本路径：${src}`);
    parts.push(fs.readFileSync(file, 'utf8'));
  }
  return parts.join('\n;\n');
}

function buildVendorCssBundle({ vendorMounts, nodeModulesDir, vendorStyles, targetUrl }) {
  const toDir = dirOfSitePath(sitePathOf(targetUrl));
  const parts = [];
  for (const href of vendorStyles) {
    const file = resolveVendorFilePath({ vendorMounts, nodeModulesDir, href });
    if (!file) throw new Error(`无法解析 vendor 样式路径：${href}`);
    const css = fs.readFileSync(file, 'utf8');
    parts.push(rewriteCssUrls(css, { fromDir: dirOfSitePath(sitePathOf(href)), toDir }));
  }
  return parts.join('\n');
}

/**
 * 构建全部首屏打包产物（不落盘）。
 * @returns {Promise<{ html: string, assets: Map<string, { body: Buffer, contentType: string }> }>}
 */
export async function buildFrontendBundles({
  publicDir,
  vendorMounts,
  esbuild: esbuildModule,
  indexFile = path.join(publicDir, 'index.html'),
  sourcemap = true,
  logger = null,
}) {
  const esbuild = normalizeEsbuild(esbuildModule);
  const nodeModulesDir = path.join(publicDir, '..', 'node_modules');
  const indexHtml = fs.readFileSync(indexFile, 'utf8');
  const collected = collectFirstPaintAssets(indexHtml);

  const assets = new Map();
  const put = (urlPath, body, contentType = contentTypeFor(urlPath)) => {
    assets.set(urlPath, { body: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'), contentType });
  };

  for (const [urlPath, asset] of await buildEsmBundles({ esbuild, publicDir, moduleEntries: collected.moduleEntries, sourcemap, logger })) {
    assets.set(urlPath, asset);
  }
  if (collected.ownStyles.length) {
    put(sitePathOf(BUNDLE_URLS.ownCss), await buildCssBundle({ esbuild, publicDir, ownStyles: collected.ownStyles }));
  }
  if (collected.classicScripts.length) {
    put(sitePathOf(BUNDLE_URLS.classicJs), buildClassicBundle({ publicDir, classicScripts: collected.classicScripts }));
  }
  if (collected.vendorScripts.length) {
    put(sitePathOf(BUNDLE_URLS.vendorJs), buildVendorScriptsBundle({
      vendorMounts, nodeModulesDir, vendorScripts: collected.vendorScripts,
    }));
  }
  if (collected.vendorStylesMerged.length) {
    put(sitePathOf(BUNDLE_URLS.vendorCss), buildVendorCssBundle({
      vendorMounts, nodeModulesDir, vendorStyles: collected.vendorStylesMerged, targetUrl: BUNDLE_URLS.vendorCss,
    }));
  }

  const html = rewriteIndexHtml(indexHtml, BUNDLE_URLS);
  return { html, assets };
}

/**
 * 打包期调用：把产物写进 staging 的 public/__claw_bundle/ 并生成 manifest 与
 * index.bundle.html。发布树运行期只读这些文件，不再需要 esbuild。
 */
export async function writePackagedFrontendBundle(stagingDir, { vendorMounts, esbuild: esbuildModule, logger = null } = {}) {
  const publicDir = path.join(stagingDir, 'public');
  const { html, assets } = await buildFrontendBundles({ publicDir, vendorMounts, esbuild: esbuildModule, sourcemap: false, logger });
  const bundleDir = path.join(publicDir, BUNDLE_DIR);
  fs.rmSync(bundleDir, { recursive: true, force: true });
  const manifest = { version: 1, assets: {} };
  for (const [urlPath, asset] of assets) {
    const rel = urlPath.replace(/^\/+/, '');
    const target = path.join(bundleDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, asset.body);
    manifest.assets[urlPath] = rel;
  }
  fs.writeFileSync(path.join(bundleDir, BUNDLE_MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(publicDir, '..', BUNDLE_INDEX_FILE), html, 'utf8');
  return { fileCount: assets.size, htmlBytes: Buffer.byteLength(html) };
}

// ── 运行期服务 ───────────────────────────────────────────────────

function walkFiles(dir, base = dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

/**
 * 首屏打包服务。
 *
 * - `render()` → 打包后的 HTML（发布树读预生成文件；源码树按需内存构建），
 *   失败 / 未启用返回 null，由调用方回落。
 * - `serve(urlPath)` → 命中打包产物时返回 `{ body, contentType }`，否则 null。
 */
export function createFrontendBundleService({
  publicDir,
  vendorMounts,
  enabled = true,
  ttlMs = 1500,
  indexFile = path.join(publicDir, 'index.html'),
  packagedIndexFile = path.join(publicDir, '..', BUNDLE_INDEX_FILE),
  packagedAssetDir = path.join(publicDir, BUNDLE_DIR),
  packagedManifestFile = path.join(publicDir, BUNDLE_DIR, BUNDLE_MANIFEST_FILE),
  esbuildImport = () => import('esbuild'),
  buildImpl = buildFrontendBundles,
  logger = null,
} = {}) {
  let packaged; // undefined=未检查 / null=不存在或不可用 / { html, assets: Map<urlPath, absFile> }
  let cache = null; // { html, assets, signature, checkedAt }
  let inFlight = null;
  let esbuildPromise = null;
  let failedSignature = null;

  function loadPackaged() {
    if (packaged !== undefined) return;
    packaged = null;
    let html;
    try {
      html = fs.readFileSync(packagedIndexFile, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') logger?.warn?.(`[frontend-bundle] 读取预生成 HTML 失败：${error.message}`);
      return;
    }
    const assets = new Map();
    try {
      const manifest = JSON.parse(fs.readFileSync(packagedManifestFile, 'utf8'));
      for (const [urlPath, rel] of Object.entries(manifest.assets || {})) {
        assets.set(urlPath, path.join(packagedAssetDir, ...String(rel).split('/')));
      }
    } catch (error) {
      // 清单缺失/损坏时打包产物不自洽（HTML 引用了打包 URL 但无映射）：整体放弃，
      // 回落 modulepreload / 静态直出，而不是让插件 URL 退回源码造成重复实例。
      logger?.warn?.(`[frontend-bundle] 预生成产物清单不可用，回落：${error.message}`);
      return;
    }
    if (!assets.size) return;
    packaged = { html, assets };
  }

  function publicSignature() {
    const files = walkFiles(publicDir).filter((rel) => /\.(?:js|css|html)$/i.test(rel)).sort();
    let signature = '';
    for (const rel of files) {
      try {
        const stat = fs.statSync(path.join(publicDir, ...rel.split('/')));
        signature += `${rel}:${stat.size}:${stat.mtimeMs};`;
      } catch {
        signature += `${rel}:missing;`;
      }
    }
    return signature;
  }

  async function getEsbuild() {
    if (!esbuildPromise) {
      esbuildPromise = Promise.resolve(esbuildImport()).catch((error) => {
        esbuildPromise = null;
        throw error;
      });
    }
    return esbuildPromise;
  }

  async function rebuild(signature, now) {
    const esbuild = await getEsbuild();
    const { html, assets } = await buildImpl({ publicDir, vendorMounts, esbuild, indexFile, logger });
    cache = { html, assets, signature, checkedAt: now };
    failedSignature = null;
    return html;
  }

  return {
    async render() {
      if (!enabled) return null;
      loadPackaged();
      if (packaged) return packaged.html;

      const now = Date.now();
      if (cache && now - cache.checkedAt < ttlMs) return cache.html;
      if (inFlight) return inFlight;
      const pending = (async () => {
        const signature = publicSignature();
        if (cache && cache.signature === signature) {
          cache.checkedAt = now;
          return cache.html;
        }
        if (failedSignature === signature) return null;
        try {
          return await rebuild(signature, now);
        } catch (error) {
          failedSignature = signature;
          logger?.warn?.(`[frontend-bundle] 构建失败，回落未打包资源：${error?.message || error}`);
          return null;
        }
      })();
      inFlight = pending;
      try {
        return await pending;
      } finally {
        if (inFlight === pending) inFlight = null;
      }
    },

    serve(urlPath) {
      if (!enabled) return null;
      loadPackaged();
      if (packaged) {
        const file = packaged.assets.get(urlPath);
        if (!file) return null;
        try {
          return { body: fs.readFileSync(file), contentType: contentTypeFor(urlPath) };
        } catch {
          return null;
        }
      }
      const asset = cache?.assets?.get(urlPath);
      return asset || null;
    },

    /** 服务就绪后后台预热（不阻塞启动）：把首次请求的构建成本挪到启动后空闲期。 */
    warm() {
      if (!enabled) return Promise.resolve();
      return this.render().catch(() => null);
    },

    /** 测试用：丢弃内存缓存与预生成判定。 */
    invalidate() {
      cache = null;
      packaged = undefined;
      inFlight = null;
      failedSignature = null;
    },
  };
}
