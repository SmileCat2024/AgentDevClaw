import { readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

// Preserve package instances shared with dynamically loaded Claw features, and
// leave optional/native dependencies and the process-wide HTTP dispatcher alone.
// `esbuild` is a build-time-only dependency: server/shared/frontend-bundle.js
// imports it lazily for source checkouts only, and it is absent from the pruned
// release tree, so it must stay external instead of being inlined here.
const external = ['@agentdevjs/*', 'dockerode', 'undici', '*.node', 'bufferutil', 'utf-8-validate', 'esbuild'];

export async function bundleDesktopServer(stagingDir) {
  const [{ build }, { default: ts }] = await Promise.all([import('esbuild'), import('typescript')]);
  const root = resolve(stagingDir);
  const entry = join(root, 'server.js');
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: entry,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    external,
    sourcemap: 'linked',
    sourcesContent: false,
    metafile: true,
    write: false,
    // esbuild's bundled CommonJS modules still need Node's require for builtins.
    banner: { js: "import { createRequire as __clawBundleCreateRequire } from 'node:module'; const require = __clawBundleCreateRequire(import.meta.url);" },
    plugins: [{
      name: 'claw-server-module-location',
      setup(build) {
        build.onLoad({ filter: /\.[cm]?js$/ }, async ({ path }) => {
          const rel = relative(root, path).split(sep).join('/');
          if (path === entry || isAbsolute(rel) || rel.startsWith('../') || rel.includes('node_modules/')) return undefined;
          const source = await readFile(path, 'utf8');
          if (!source.includes('import')) return undefined;
          // Runtime paths and CLI entry guards must still see the source module's
          // location in the published tree, not the location of the bundle.
          const moduleUrl = `new URL(${JSON.stringify(`./${rel}`)}, import.meta.url).href`;
          const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
          const edits = [];
          const visit = (node) => {
            if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
              const parent = node.parent;
              if (!ts.isPropertyAccessExpression(parent) || parent.name.text !== 'url') {
                throw new Error(`Unsupported import.meta in desktop service bundle: ${rel}`);
              }
              edits.push([parent.getStart(ast), parent.end, moduleUrl]);
              return;
            }
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
              const arg = node.arguments[0];
              if (arg && !ts.isStringLiteralLike(arg)) {
                // Computed relative imports (e.g. feature manifests) are not
                // resolved by esbuild. Keep resolving them from their original file.
                edits.push([arg.getStart(ast), arg.getStart(ast), '(specifier => typeof specifier === "string" && /^(?:\\.\\.?\\/)/.test(specifier) ? new URL(specifier, ' + moduleUrl + ').href : specifier)(']);
                edits.push([arg.end, arg.end, ')']);
              }
            }
            ts.forEachChild(node, visit);
          };
          visit(ast);
          if (!edits.length) return undefined;
          const contents = edits.sort((a, b) => b[0] - a[0] || b[1] - a[1]).reduce((text, [start, end, replacement]) => text.slice(0, start) + replacement + text.slice(end), source);
          return { contents, loader: 'js' };
        });
      },
    }],
  });
  const output = result.outputFiles.find((file) => file.path === entry);
  if (!output) throw new Error('Desktop service bundle did not produce server.js');
  for (const file of result.outputFiles) {
    if (file !== output) await writeFile(file.path, file.contents);
  }
  await writeFile(entry, output.contents);
  const imports = Object.values(result.metafile.outputs).flatMap((output) => output.imports.map(({ path }) => path));
  return {
    inputs: Object.keys(result.metafile.inputs).length,
    bytes: output.contents.byteLength,
    externalImports: [...new Set(imports.filter((name) => !isBuiltin(name)))].sort(),
  };
}
