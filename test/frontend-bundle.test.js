import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BUNDLE_INDEX_FILE,
  BUNDLE_MANIFEST_FILE,
  BUNDLE_URLS,
  buildFrontendBundles,
  collectFirstPaintAssets,
  collectPluginSharedModules,
  createFrontendBundleService,
  resolveVendorFilePath,
  rewriteCssUrls,
  rewriteIndexHtml,
  rewritePluginSharedImports,
} from '../server/shared/frontend-bundle.js';

function makeTempDir(prefix = 'claw-frontend-bundle-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(dir, rel, content) {
  const file = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

const SAMPLE_HTML = [
  '<head>',
  '  <link rel="icon" href="./favicon.png">',
  '  <link rel="stylesheet" id="theme-css" href="./vendor/theme/dark.css">',
  '  <link rel="stylesheet" href="./vendor/katex/dist/katex.min.css">',
  '  <link rel="stylesheet" href="./vendor/diff2html/bundles/css/diff2html.min.css">',
  '  <script defer src="./vendor/marked/lib/marked.umd.js"></script>',
  '  <script defer src="./vendor/hljs/highlight.min.js"></script>',
  '  <script>window.inlineKeep = 1;</script>',
  '  <script src="./src/modules/claw-host.js"></script>',
  '  <script type="module" src="./src/app-core.js"></script>',
  '  <link rel="stylesheet" href="./styles/base.css">',
  '  <link rel="stylesheet" href="./flow-editor.css">',
  '  <script src="./src/modules/right-panel-registry.js"></script>',
  '  <script type="module" src="./src/modules/boot.js"></script>',
  '</head>',
].join('\n');

test('collectFirstPaintAssets 按文档顺序分类首屏资源，带 id 的 vendor 样式不参与合并', () => {
  const assets = collectFirstPaintAssets(SAMPLE_HTML);
  assert.deepEqual(assets.moduleEntries, ['./src/app-core.js', './src/modules/boot.js']);
  assert.deepEqual(assets.classicScripts, ['./src/modules/claw-host.js', './src/modules/right-panel-registry.js']);
  assert.deepEqual(assets.vendorScripts, ['./vendor/marked/lib/marked.umd.js', './vendor/hljs/highlight.min.js']);
  assert.deepEqual(assets.ownStyles, ['./styles/base.css', './flow-editor.css']);
  assert.deepEqual(assets.vendorStylesMerged, ['./vendor/katex/dist/katex.min.css', './vendor/diff2html/bundles/css/diff2html.min.css']);
});

test('rewriteIndexHtml 合并标签：单 module 入口、单 classic（落最后一条位置）、单 vendor 脚本、单自写样式，内联脚本与带 id 样式保留', () => {
  const out = rewriteIndexHtml(SAMPLE_HTML);
  const count = (needle) => out.split(needle).length - 1;
  assert.equal(count('<script type="module"'), 1);
  assert.ok(out.includes(`<script type="module" src="${BUNDLE_URLS.moduleEntry}"></script>`));
  assert.equal(count('<script src="./src/'), 0, '原始 classic 标签应被移除');
  assert.equal(count(`<script src="${BUNDLE_URLS.classicJs}"></script>`), 1);
  assert.equal(count(`<script defer src="${BUNDLE_URLS.vendorJs}"></script>`), 1);
  assert.equal(count(`<link rel="stylesheet" href="${BUNDLE_URLS.ownCss}">`), 1);
  assert.equal(count(`<link rel="stylesheet" href="${BUNDLE_URLS.vendorCss}">`), 1);
  // 带 id 的换肤样式表与内联脚本不动
  assert.ok(out.includes('id="theme-css" href="./vendor/theme/dark.css"'));
  assert.ok(out.includes('window.inlineKeep = 1;'));
  assert.ok(out.includes('<link rel="icon" href="./favicon.png">'));
  // 合并后的 classic 位于原最后一条 classic 标签的位置：在 module 主入口之后、</head> 之前
  const classicIndex = out.indexOf(BUNDLE_URLS.classicJs);
  assert.ok(classicIndex > out.indexOf(`<script type="module" src="${BUNDLE_URLS.moduleEntry}">`));
  assert.ok(classicIndex < out.indexOf('</head>'));
  assert.ok(out.indexOf('window.inlineKeep') < classicIndex);
});

test('resolveVendorFilePath 按 vendorMounts 最长前缀映射到 node_modules，未登记路径返回 null', () => {
  const vendorMounts = {
    '/vendor/hljs': '@highlightjs/cdn-assets',
    '/vendor/katex/dist': 'katex/dist',
  };
  const nodeModulesDir = path.join('C:', 'repo', 'node_modules');
  assert.equal(
    resolveVendorFilePath({ vendorMounts, nodeModulesDir, href: './vendor/katex/dist/katex.min.js' }),
    path.join(nodeModulesDir, 'katex/dist', 'katex.min.js'),
  );
  assert.equal(
    resolveVendorFilePath({ vendorMounts, nodeModulesDir, href: './vendor/hljs/highlight.min.js' }),
    path.join(nodeModulesDir, '@highlightjs/cdn-assets', 'highlight.min.js'),
  );
  assert.equal(resolveVendorFilePath({ vendorMounts, nodeModulesDir, href: './vendor/unknown/x.js' }), null);
  assert.equal(resolveVendorFilePath({ vendorMounts, nodeModulesDir, href: './src/modules/a.js' }), null);
});

test('rewriteCssUrls 把相对字体地址改写到合并产物目录下，data:/http/绝对路径保持原样', () => {
  const css = [
    '@font-face{src:url(fonts/KaTeX_Main.woff2) format("woff2")}',
    "a{background:url('./img/a.png')}",
    'b{background:url(data:image/png;base64,AAA)}',
    'c{background:url(https://example.com/x.png)}',
    'd{background:url(/abs/y.png)}',
    'e{background:url(#grad)}',
  ].join('\n');
  const out = rewriteCssUrls(css, { fromDir: '/vendor/katex/dist/', toDir: '/__claw_bundle/' });
  assert.ok(out.includes('url(../vendor/katex/dist/fonts/KaTeX_Main.woff2)'));
  assert.ok(out.includes("url('../vendor/katex/dist/img/a.png')"));
  assert.ok(out.includes('url(data:image/png;base64,AAA)'));
  assert.ok(out.includes('url(https://example.com/x.png)'));
  assert.ok(out.includes('url(/abs/y.png)'));
  assert.ok(out.includes('url(#grad)'));
});

test('collectPluginSharedModules 扫描插件子树自身的导入，外部解析目标进入共享集合', () => {
  const root = makeTempDir();
  const srcRoot = path.join(root, 'src');
  writeFile(srcRoot, 'modules/shared-state.js', 'export const s = 1;');
  const entry = writeFile(srcRoot, 'plugins/demo/index.js', [
    "import { helper } from './helper.js';",
    "import { s } from '../../modules/shared-state.js';",
    'console.log(helper, s);',
  ].join('\n'));
  writeFile(srcRoot, 'plugins/demo/helper.js', 'export const helper = 1;');

  const shared = collectPluginSharedModules({ srcRoot, pluginEntryFiles: [entry] });
  assert.deepEqual([...shared.values()], ['modules/shared-state.js']);
  assert.equal(shared.get(path.join(srcRoot, 'modules', 'shared-state.js')), 'modules/shared-state.js');
});

test('rewritePluginSharedImports 把共享导入改写成从注册表取绑定，插件内部导入保持不动', () => {
  const root = makeTempDir();
  const srcRoot = path.join(root, 'src');
  const entry = writeFile(srcRoot, 'plugins/demo/index.js', [
    "import { helper } from './helper.js';",
    "import { s as state, t } from '../../modules/shared-state.js';",
    "import def from '../../modules/def.js';",
    'console.log(helper, state, t, def);',
  ].join('\n'));
  writeFile(srcRoot, 'plugins/demo/helper.js', 'export const helper = 1;');
  const sharedState = writeFile(srcRoot, 'modules/shared-state.js', 'export const s = 1; export const t = 2;');
  const sharedDef = writeFile(srcRoot, 'modules/def.js', 'export default 3;');
  const shared = new Map([[sharedState, 'modules/shared-state.js'], [sharedDef, 'modules/def.js']]);
  const source = fs.readFileSync(entry, 'utf8');
  const out = rewritePluginSharedImports({ source, file: entry, srcRoot, sharedModules: shared });
  assert.ok(out.includes("import { helper } from './helper.js';"), '插件内部导入不动');
  assert.ok(out.includes('const { s: state, t } = window.__clawSharedModules["modules/shared-state.js"];'));
  assert.ok(out.includes('const def = window.__clawSharedModules["modules/def.js"].default;'));
  assert.ok(!out.includes('../../modules'));
});

test('createFrontendBundleService 源码工作树形态：按需构建、TTL 复用、签名变化重建、失败回落且同签名不重试', async () => {
  const root = makeTempDir();
  const publicDir = path.join(root, 'public');
  writeFile(publicDir, 'index.html', '<script type="module" src="./src/app.js"></script>');
  writeFile(publicDir, 'src/app.js', 'export const a = 1;');
  let builds = 0;
  let failNext = false;
  const buildImpl = async () => {
    builds += 1;
    if (failNext) throw new Error('boom');
    return {
      html: `<script type="module" src="./src/__bundle_main.js"></script><!--build:${builds}-->`,
      assets: new Map([['/src/__bundle_main.js', { body: Buffer.from(`bundle-${builds}`), contentType: 'text/javascript; charset=utf-8' }]]),
    };
  };
  const warnings = [];
  const service = createFrontendBundleService({
    publicDir,
    vendorMounts: {},
    ttlMs: 60_000,
    esbuildImport: async () => ({}),
    buildImpl,
    logger: { warn: (message) => warnings.push(message) },
  });

  const first = await service.render();
  assert.match(first, /build:1/);
  assert.equal(builds, 1);
  assert.equal(service.serve('/src/__bundle_main.js').body.toString(), 'bundle-1');
  assert.equal(service.serve('/src/not-built.js'), null);

  // TTL 内直接复用
  assert.match(await service.render(), /build:1/);
  assert.equal(builds, 1);

  // ttlMs=0：每次请求都核对签名；文件内容变化才重建
  const live = createFrontendBundleService({
    publicDir,
    vendorMounts: {},
    ttlMs: 0,
    esbuildImport: async () => ({}),
    buildImpl,
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.match(await live.render(), /build:2/);
  assert.equal(builds, 2);
  assert.match(await live.render(), /build:2/);
  assert.equal(builds, 2, '签名未变不重建');
  writeFile(publicDir, 'src/app.js', 'export const a = 22;');
  assert.match(await live.render(), /build:3/);
  assert.equal(builds, 3);
  assert.equal(live.serve('/src/__bundle_main.js').body.toString(), 'bundle-3');

  // 失败 → null，且同签名不再重试
  failNext = true;
  writeFile(publicDir, 'src/app.js', 'export const a = 333;');
  assert.equal(await live.render(), null);
  const afterFailure = builds;
  assert.equal(await live.render(), null);
  assert.equal(builds, afterFailure, '同签名下不重复重试失败构建');
  assert.equal(warnings.filter((m) => m.includes('构建失败')).length, 1);
});

test('createFrontendBundleService 发布树形态：读预生成 HTML 与 manifest，清单缺失整体回落', async () => {
  const root = makeTempDir();
  const publicDir = path.join(root, 'public');
  writeFile(publicDir, 'index.html', '<script type="module" src="./src/app.js"></script>');
  writeFile(root, BUNDLE_INDEX_FILE, '<script type="module" src="./src/__bundle_main.js"></script>');
  writeFile(publicDir, `${'__claw_bundle'}/${BUNDLE_MANIFEST_FILE}`, JSON.stringify({
    version: 1,
    assets: { '/src/__bundle_main.js': 'src/__bundle_main.js' },
  }));
  writeFile(publicDir, '__claw_bundle/src/__bundle_main.js', 'prebuilt-bundle');

  const service = createFrontendBundleService({
    publicDir,
    vendorMounts: {},
    esbuildImport: async () => {
      throw new Error('发布树不应加载 esbuild');
    },
  });
  assert.equal(await service.render(), '<script type="module" src="./src/__bundle_main.js"></script>');
  assert.equal(service.serve('/src/__bundle_main.js').body.toString(), 'prebuilt-bundle');
  assert.equal(service.serve('/src/other.js'), null);

  // 清单缺失：不返回打包 HTML，回落（这里用会抛错的 esbuild 模拟「无可用构建」）→ render 返回 null
  const brokenRoot = makeTempDir();
  writeFile(brokenRoot, 'public/index.html', '<script type="module" src="./src/app.js"></script>');
  writeFile(brokenRoot, BUNDLE_INDEX_FILE, '<script type="module" src="./src/__bundle_main.js"></script>');
  const broken = createFrontendBundleService({
    publicDir: path.join(brokenRoot, 'public'),
    vendorMounts: {},
    esbuildImport: async () => {
      throw new Error('no esbuild');
    },
    logger: { warn() {} },
  });
  assert.equal(await broken.render(), null);
  assert.equal(broken.serve('/src/__bundle_main.js'), null);

  // 禁用：都返回 null
  const disabled = createFrontendBundleService({ publicDir, vendorMounts: {}, enabled: false });
  assert.equal(await disabled.render(), null);
  assert.equal(disabled.serve('/src/__bundle_main.js'), null);
});

test('真实 esbuild 打包仓库 public：单 module 入口、无 chunk 文件、插件入口改写共享导入', async (t) => {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    t.skip('esbuild 不可用（发布环境不跑源码测试）');
    return;
  }
  const publicDir = path.join(process.cwd(), 'public');
  const vendorMounts = {
    '/vendor/marked/lib': 'marked/lib',
    '/vendor/hljs': '@highlightjs/cdn-assets',
    '/vendor/github-markdown-css': 'github-markdown-css',
    '/vendor/katex/dist': 'katex/dist',
    '/vendor/diff2html/bundles': 'diff2html/bundles',
  };
  const { html, assets } = await buildFrontendBundles({ publicDir, vendorMounts, esbuild, sourcemap: false });
  let moduleTags = 0;
  for (const line of html.split(/\r?\n/)) {
    if (/<script[^>]*\btype=["']module["']/.test(line)) moduleTags += 1;
  }
  assert.equal(moduleTags, 1, '改写后只保留一个 module 标签');

  const main = assets.get('/src/__bundle_main.js');
  assert.ok(main, '主 bundle 存在');
  // splitting 关闭：不存在 esbuild 生成的 chunk 文件
  const chunkFiles = [...assets.keys()].filter((urlPath) => /\/chunk-[\w-]+\.js$/.test(urlPath));
  assert.deepEqual(chunkFiles, []);
  // 动态导入的 React 面板包保持外部相对 URL（不内联进主包）
  const mainSource = main.body.toString('utf8');
  assert.ok(mainSource.includes('./react-panels-dist/rich-ui/index.js'), 'rich-ui 以外部相对 URL 动态加载');
  // 插件入口按原 URL 提供，且共享导入已改写为注册表访问
  assert.ok(assets.has('/src/plugins/memo/index.js'));
  assert.ok(assets.has('/src/panel-plugins/git.js'));
  const git = assets.get('/src/panel-plugins/git.js').body.toString('utf8');
  assert.ok(git.includes('window.__clawSharedModules'));
  // 合并产物齐备
  for (const url of [BUNDLE_URLS.ownCss, BUNDLE_URLS.classicJs, BUNDLE_URLS.vendorJs, BUNDLE_URLS.vendorCss]) {
    assert.ok(assets.has('/' + url.replace(/^\.\//, '')), `缺少 ${url}`);
  }
  const vendorCss = assets.get('/__claw_bundle/vendor.css').body.toString('utf8');
  assert.ok(vendorCss.includes('../vendor/katex/dist/fonts/'), 'katex 字体地址已改写');
});
