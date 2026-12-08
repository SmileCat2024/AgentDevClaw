// 审计扫描：按语法树统计 KernelState 兼容桥的注册面与生产消费面。
//
// 输出一份内存对象（也是 `scan` 子命令写出的 JSON 形状）：
//   regs      defineKey / claim 的注册面（字面量键、循环注册、按域计数）
//   perFile   每个 public/ 脚本的类别（esm / classic）与对桥键的引用
//               windowRefs   window.<键> / globalThis.<键> 的引用处
//               unresolved   eslint-scope 判定为全局引用的裸写法（键|读/写/调用）
//               implicit     脚本里隐式创建的全局变量（同上形态）
//               inlineEvent  JS 字符串/模板里的内联事件属性写法
//   scriptTags  index.html 直接加载的 script 标签
// 统计口径见 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md 文头。
import path from 'node:path';
import { REPO_ROOT, GLOBAL_OBJECTS, espree, eslintScope, rel, readSource, listPublicScripts, parse, walk } from './repo.mjs';

const ESM_NODE_TYPES = new Set([
  'ImportDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration',
]);

// KernelState.defineKey / KernelState.claim 的被调对象；兼容 window.KernelState 写法
function kernelProperty(node) {
  if (!node || node.type !== 'MemberExpression' || node.computed) return null;
  const o = node.object;
  const direct = o.type === 'Identifier' && o.name === 'KernelState';
  const viaGlobal =
    o.type === 'MemberExpression' && !o.computed && o.property.name === 'KernelState' &&
    o.object.type === 'Identifier' && GLOBAL_OBJECTS.has(o.object.name);
  return direct || viaGlobal ? node.property.name : null;
}

const bump = (bag, k) => { bag[k] = (bag[k] || 0) + 1; };

// 模板字面量各段静态文本之间的占位符。属性值可能跨过插值（onclick="fn(${id})"），
// 逐段扫会漏掉，所以把各段接成一段再扫。
const INTERPOLATION = '${}';

// 一段文本里的内联事件属性（onclick="fn()" 等），把属性值里调用的名字记进 bag。
// 引号必须先进捕获组，反向引用才指向引号；放进非捕获组时 \1 指向属性值自身，
// 属性值恒为空串，整条通道等于关闭。弯引号写的属性不被识别，这是对的：浏览器同样不把它当属性。
export function scanInlineHandlers(text, bag) {
  const attrRe = /\bon[a-z]+\s*=\s*(\\?["'])([\s\S]*?)\1/g;
  let m;
  while ((m = attrRe.exec(text))) {
    const body = m[2];
    // 同一个属性值里，裸调用与 window. 前缀两种写法指向同一个名字时只记一次
    const names = new Set();
    for (const mm of body.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) names.add(mm[1]);
    for (const mm of body.matchAll(/(?:window|globalThis)\.([A-Za-z_$][\w$]*)/g)) names.add(mm[1]);
    for (const name of names) bump(bag, name);
  }
}

// 字符串字面量与模板字面量里的内联事件属性
export function collectInlineEvent(node, bag) {
  if (node.type === 'Literal') {
    if (typeof node.value === 'string' && /\bon[a-z]+\s*=/.test(node.value)) scanInlineHandlers(node.value, bag);
    return;
  }
  if (node.type === 'TemplateLiteral') {
    const text = node.quasis.map((q) => (q.value && typeof q.value.cooked === 'string' ? q.value.cooked : '')).join(INTERPOLATION);
    if (/\bon[a-z]+\s*=/.test(text)) scanInlineHandlers(text, bag);
  }
}

function scanFile(file, regs) {
  const src = readSource(file);
  let ast;
  let isModule = false;
  try {
    ast = parse(src, 'module');
    isModule = ast.body.some((n) => ESM_NODE_TYPES.has(n.type));
    if (!isModule) ast = parse(src, 'script');
  } catch (e1) {
    try { ast = parse(src, 'script'); } catch (e2) {
      return { kind: 'error', error: String(e2.message).slice(0, 200) };
    }
  }
  const info = { kind: isModule ? 'esm' : 'classic', unresolved: {}, implicit: {}, windowRefs: [], inlineEvent: {} };

  walk(ast, (n) => {
    if (n.type === 'CallExpression') {
      const prop = kernelProperty(n.callee);
      if (prop === 'defineKey') {
        regs.defineKeyCalls++;
        const d = n.arguments[0];
        const k = n.arguments[1];
        const domain = d && d.type === 'Literal' ? String(d.value) : '<dynamic>';
        if (k && k.type === 'Literal' && typeof k.value === 'string') {
          regs.literal++;
          bump(regs.byDomain, domain);
          (regs.keys[k.value] ||= []).push({ file: rel(file), line: n.loc.start.line, domain });
        } else {
          regs.nonLiteral.push({
            file: rel(file), line: n.loc.start.line, domain,
            keyNodeType: k ? k.type : null,
            keyName: k && k.type === 'Identifier' ? k.name : null,
          });
        }
      } else if (prop === 'claim') {
        const d = n.arguments[0];
        regs.claimCalls.push({
          file: rel(file), line: n.loc.start.line,
          domain: d && d.type === 'Literal' ? String(d.value) : '<dynamic>',
        });
      }
      return;
    }
    if (n.type === 'MemberExpression') {
      const isGlobalObj = n.object.type === 'Identifier' && GLOBAL_OBJECTS.has(n.object.name);
      if (!isGlobalObj) return;
      let name = null;
      if (!n.computed && n.property.type === 'Identifier') name = n.property.name;
      else if (n.computed && n.property.type === 'Literal' && typeof n.property.value === 'string') name = n.property.value;
      if (!name) return;
      const p = n.parent;
      let kind = 'read';
      if (p && p.type === 'CallExpression' && p.callee === n) kind = 'call';
      else if (p && p.type === 'AssignmentExpression' && p.left === n && p.operator === '=') kind = 'write';
      else if (p && p.type === 'AssignmentExpression' && p.left === n) kind = 'read+write';
      else if (p && p.type === 'UpdateExpression') kind = 'read+write';
      else if (p && p.type === 'UnaryExpression' && p.operator === 'delete') kind = 'delete';
      info.windowRefs.push({ name, kind, line: n.loc.start.line });
      return;
    }
    collectInlineEvent(n, info.inlineEvent);
  });

  const sm = eslintScope.analyze(ast, {
    ecmaVersion: espree.latestEcmaVersion || 2024,
    sourceType: isModule ? 'module' : 'script',
    ignoreEval: true,
    optimistic: true,
    childVisitorKeys: espree.VisitorKeys,
    fallback: (obj) => Object.keys(obj).filter((k) => k !== 'parent'),
  });
  const tag = (ref) => {
    const id = ref.identifier;
    const p = id.parent;
    if (p && p.type === 'CallExpression' && p.callee === id) return 'call';
    if (ref.isWrite()) return ref.isRead() ? 'read+write' : 'write';
    return 'read';
  };
  const gs = sm.globalScope;
  for (const ref of gs.through) bump(info.unresolved, `${ref.identifier.name}|${tag(ref)}`);
  for (const v of gs.implicit?.variables || []) for (const ref of v.references) bump(info.implicit, `${v.name}|${tag(ref)}`);
  return info;
}

// index.html：直接加载的 script 标签
function scanScriptTags() {
  const html = readSource('public/index.html');
  return [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => {
    const attrs = m[1];
    const src = (attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/) || [])[1] || null;
    return {
      src,
      module: /\btype\s*=\s*["']module["']/.test(attrs),
      id: (attrs.match(/\bid\s*=\s*["']([^"']+)["']/) || [])[1] || null,
    };
  });
}

export function scan() {
  // 遍历结果保持绝对路径：下面的 perFile 键与 regs 里的 file 都经 rel() 归一成仓库相对路径，
  // 只在这里做一次转换；提前转成相对路径再 rel() 会按当前工作目录重新解析，换目录运行即失效。
  const files = listPublicScripts(path.join(REPO_ROOT, 'public'));
  const perFile = {};
  const regs = { defineKeyCalls: 0, literal: 0, nonLiteral: [], claimCalls: [], byDomain: {}, keys: {} };
  for (const file of files) perFile[rel(file)] = scanFile(file, regs);
  return { generatedAt: new Date().toISOString(), fileCount: files.length, regs, scriptTags: scanScriptTags(), perFile };
}
