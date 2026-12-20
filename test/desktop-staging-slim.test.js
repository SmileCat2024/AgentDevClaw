import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { slimNodeModulesForDesktop } from '../scripts/desktop-staging-slim.mjs';

function writeFiles(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(rootDir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

test('desktop staging slim removes unused packages and keeps only runtime files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claw-staging-slim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    'node_modules/node-gyp-build/package.json': '{}',
    'node_modules/highlight.js/package.json': '{}',
    'node_modules/highlight.js/lib/index.js': 'module.exports = {};',
    'node_modules/cpu-features/package.json': '{}',
    'node_modules/cpu-features/build/Release/cpufeatures.node': 'binary',
    'node_modules/node-liblzma/package.json': '{"main":"./lib/lzma.js"}',
    'node_modules/node-liblzma/LICENSE': 'MIT',
    'node_modules/node-liblzma/lib/lzma.js': 'export {};',
    'node_modules/node-liblzma/lib/errors.js': 'export {};',
    'node_modules/node-liblzma/lib/cli/run.js': 'export {};',
    'node_modules/node-liblzma/build/Release/node_lzma.node': 'binary',
    'node_modules/node-liblzma/build/Release/node_lzma.pdb': 'debug',
    'node_modules/node-liblzma/build/obj/node_lzma.obj': 'obj',
    'node_modules/node-liblzma/deps/xz/src/lzma.c': 'c source',
    'node_modules/node-liblzma/deps/xz/COPYING': 'GPL',
    'node_modules/node-liblzma/src/binding.cc': 'cc source',
    'node_modules/@highlightjs/cdn-assets/package.json': '{}',
    'node_modules/@highlightjs/cdn-assets/LICENSE': 'BSD',
    'node_modules/@highlightjs/cdn-assets/highlight.min.js': 'js',
    'node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css': 'css',
    'node_modules/@highlightjs/cdn-assets/styles/github.min.css': 'css',
    'node_modules/@highlightjs/cdn-assets/styles/agate.min.css': 'css',
    'node_modules/@highlightjs/cdn-assets/languages/rust.min.js': 'js',
    'node_modules/@highlightjs/cdn-assets/es/core.min.js': 'js',
    'node_modules/katex/package.json': '{}',
    'node_modules/katex/LICENSE': 'MIT',
    'node_modules/katex/dist/katex.min.css': 'css',
    'node_modules/katex/dist/katex.min.js': 'js',
    'node_modules/katex/dist/katex.js': 'js',
    'node_modules/katex/dist/contrib/auto-render.min.js': 'js',
    'node_modules/katex/dist/contrib/copy-tex.min.js': 'js',
    'node_modules/katex/dist/fonts/KaTeX_Main-Regular.woff2': 'font',
    'node_modules/katex/dist/fonts/KaTeX_Main-Regular.ttf': 'font',
    'node_modules/katex/src/katex.ts': 'ts',
  });

  const report = slimNodeModulesForDesktop(dir);
  const byPkg = Object.fromEntries(report.map((item) => [item.packageName, item]));
  assert.equal(byPkg['highlight.js'].action, 'removed');
  assert.equal(byPkg['cpu-features'].action, 'removed');
  assert.equal(byPkg['node-liblzma'].action, 'trimmed');
  assert.equal(byPkg['@highlightjs/cdn-assets'].action, 'trimmed');
  assert.equal(byPkg.katex.action, 'trimmed');
  assert.equal(byPkg['highlight.js'].removedFiles, 2);

  const has = (rel) => existsSync(join(dir, rel));
  assert.equal(has('node_modules/highlight.js'), false);
  assert.equal(has('node_modules/cpu-features'), false);

  assert.equal(has('node_modules/node-liblzma/package.json'), true);
  assert.equal(has('node_modules/node-liblzma/LICENSE'), true);
  assert.equal(has('node_modules/node-liblzma/lib/lzma.js'), true);
  assert.equal(has('node_modules/node-liblzma/build/Release/node_lzma.node'), true);
  assert.equal(has('node_modules/node-liblzma/build/Release/node_lzma.pdb'), false);
  assert.equal(has('node_modules/node-liblzma/deps/xz/src/lzma.c'), false);
  assert.equal(has('node_modules/node-liblzma/deps/xz/COPYING'), true);
  assert.equal(has('node_modules/node-liblzma/build/obj'), false);
  assert.equal(has('node_modules/node-gyp-build/package.json'), true);

  assert.equal(has('node_modules/@highlightjs/cdn-assets/highlight.min.js'), true);
  assert.equal(has('node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css'), true);
  assert.equal(has('node_modules/@highlightjs/cdn-assets/styles/github.min.css'), true);
  assert.equal(has('node_modules/@highlightjs/cdn-assets/styles/agate.min.css'), false);
  assert.equal(has('node_modules/@highlightjs/cdn-assets/languages'), false);

  assert.equal(has('node_modules/katex/dist/katex.min.css'), true);
  assert.equal(has('node_modules/katex/dist/katex.min.js'), true);
  assert.equal(has('node_modules/katex/dist/contrib/auto-render.min.js'), true);
  assert.equal(has('node_modules/katex/dist/fonts/KaTeX_Main-Regular.woff2'), true);
  assert.equal(has('node_modules/katex/dist/fonts/KaTeX_Main-Regular.ttf'), true);
  assert.equal(has('node_modules/katex/dist/katex.js'), false);
  assert.equal(has('node_modules/katex/dist/contrib/copy-tex.min.js'), false);
  assert.equal(has('node_modules/katex/src'), false);

  assert.equal(byPkg['cpu-features'].removedFiles, 2);
  assert.equal(byPkg['node-liblzma'].removedFiles, 4);
  assert.equal(byPkg['@highlightjs/cdn-assets'].removedFiles, 3);
  assert.equal(byPkg.katex.removedFiles, 3);
  const removedTotal = report.reduce((sum, item) => sum + item.removedFiles, 0);
  assert.equal(removedTotal, 14);
});

test('desktop staging slim skips absent optional packages and requires node-gyp-build for node-liblzma', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claw-staging-slim-missing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    'node_modules/node-liblzma/package.json': '{}',
    'node_modules/node-liblzma/lib/lzma.js': 'export {};',
    'node_modules/node-liblzma/build/Release/node_lzma.node': 'binary',
  });
  assert.throws(() => slimNodeModulesForDesktop(dir), /node-gyp-build/);

  writeFiles(dir, { 'node_modules/node-gyp-build/package.json': '{}' });
  const report = slimNodeModulesForDesktop(dir);
  assert.equal(report.find((item) => item.packageName === 'highlight.js').action, 'missing');
  assert.equal(report.find((item) => item.packageName === 'cpu-features').action, 'missing');
  assert.equal(report.find((item) => item.packageName === 'katex').action, 'missing');
  assert.equal(report.find((item) => item.packageName === 'node-liblzma').action, 'trimmed');
});
