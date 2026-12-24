// 桥键分析的各段判定：调用关系判环、加载期引用与存在判断、提供方导出情况、测试替身。
//
// 数字口径与 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md 文头一致。
// 这些判定原先散落在临时脚本的多个 argv 模式里，现在收敛成函数；summary 与 inventory
// 两个子命令共用同一份结果。
import { GLOBAL_OBJECTS, readSource, parse, walk } from './repo.mjs';
import {
  buildImportGraph, buildEdgeCount, buildBridgeEdges, analyzeCycles, classifyEdges,
} from './graph.mjs';

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

// 调用关系判环：静态 import 图 + 桥接边，逐条判断单独加入是否成环。
// staticSccs 是静态 import 图单独的循环（清单里的 C1–Cn），edgeClass 是逐条桥接边的
// safe / inside / unsafe 判定，fullyAcyclicKeys 是全部调用点都不成环的键。
export function analyzeBridgeGraph(audit, model) {
  const importEdges = buildImportGraph(audit);
  const edgeCount = buildEdgeCount(audit, model.allKeys);
  const bridgeEdges = buildBridgeEdges(model.rows, model.ownerOf, edgeCount);
  const context = analyzeCycles(importEdges, bridgeEdges);
  const classification = classifyEdges(importEdges, bridgeEdges, context);
  const edgesArr = [...bridgeEdges.values()];
  const sumRefs = (es) => es.reduce((a, e) => a + e.refs, 0);
  const keysOf = (es) => new Set(es.flatMap((e) => [...e.keys]));

  const fullyAcyclicKeys = [...keysOf(edgesArr)].filter((k) => !keysOf(context.cyclic).has(k));
  const mutualPairs = edgesArr.filter((e) => e.from < e.to && bridgeEdges.has(e.to + '->' + e.from));
  return { importEdges, edgeCount, bridgeEdges, ...context, ...classification, edgesArr, sumRefs, keysOf, fullyAcyclicKeys, mutualPairs };
}

// 加载期执行的引用（模块顶层 / 顶层立即执行函数）与带存在判断的引用
export function analyzeLoadingRefs(audit, model, cycles) {
  const { allKeys, ownerOf } = model;
  const topRefs = [];
  const iifeRefs = [];
  const guardByFile = new Map();
  const isIife = (fn) => {
    let n = fn;
    for (let i = 0; i < 4 && n && n.parent; i++) {
      const p = n.parent;
      if (p.type === 'CallExpression' && p.callee === n) return true;
      if (p.type === 'UnaryExpression' || p.type === 'AwaitExpression') { n = p; continue; }
      return false;
    }
    return false;
  };

  for (const [file, info] of Object.entries(audit.perFile)) {
    if (info.kind !== 'esm') continue;
    let ast;
    try { ast = parse(readSource(file), 'module'); } catch (e) { continue; }
    walk(ast, (n) => {
      if (n.type !== 'MemberExpression' || !(n.object.type === 'Identifier' && GLOBAL_OBJECTS.has(n.object.name))) return;
      let name = null;
      if (!n.computed && n.property.type === 'Identifier') name = n.property.name;
      else if (n.computed && n.property.type === 'Literal' && typeof n.property.value === 'string') name = n.property.value;
      if (!name || !allKeys.has(name)) return;
      let fn = n.parent;
      while (fn && !FUNCTION_TYPES.has(fn.type)) fn = fn.parent;
      const line = n.loc.start.line;
      if (!fn) topRefs.push({ file, line, name });
      else if (isIife(fn)) iifeRefs.push({ file, line, name });
      const p = n.parent;
      const guard = (p.type === 'UnaryExpression' && p.operator === 'typeof') ? 'typeof'
        : (p.type === 'LogicalExpression' && p.left === n) ? 'logical'
          : (p.type === 'ConditionalExpression' && p.test === n) ? 'conditional'
            : (n.optional || (p.type === 'CallExpression' && p.callee === n && p.optional)) ? 'optional'
              : null;
      if (guard) {
        const g = guardByFile.get(file) || { n: 0, typeof: 0 };
        g.n++;
        if (guard === 'typeof') g.typeof++;
        guardByFile.set(file, g);
      }
    });
  }

  // 单个引用点的循环安全标注：本域 / 单独改安全 / 落在现有循环内 / 不安全
  const safetyOf = (file, name) => {
    const owner = ownerOf(name);
    if (owner === file) return '本域';
    const c = cycles.edgeClass.get(file + '->' + owner);
    if (!c) return '?';
    if (c.cls === 'safe') return '单独改安全';
    if (c.cls === 'inside') return '落在现有循环内';
    if (c.why === 'new') return '单独改会新增循环';
    return '单独改会让 C' + c.why.slice(5) + ' 变大';
  };

  return { topRefs, iifeRefs, guardByFile, safetyOf };
}

// 被其它模块引用的键：提供方是否已导出同名符号；状态型键是否已导出成可变绑定
export function analyzeExports(audit, model) {
  const { rows, ensure, keyDomain } = model;
  const claimFile = new Map();
  for (const c of audit.regs.claimCalls) if (!claimFile.has(c.domain)) claimFile.set(c.domain, c.file);
  const cache = new Map();
  const infoOf = (file) => {
    if (cache.has(file)) return cache.get(file);
    const info = { exported: new Set(), topLevel: new Set(), err: null };
    try {
      const ast = parse(readSource(file), 'module');
      for (const n of ast.body) {
        const addDecl = (d) => {
          if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) info.topLevel.add(d.id.name);
          else if (d.type === 'VariableDeclaration') for (const x of d.declarations) if (x.id.type === 'Identifier') info.topLevel.add(x.id.name);
        };
        if (n.type === 'ExportNamedDeclaration') {
          if (n.declaration) {
            addDecl(n.declaration);
            if (n.declaration.type === 'FunctionDeclaration' || n.declaration.type === 'ClassDeclaration') info.exported.add(n.declaration.id.name);
            else if (n.declaration.type === 'VariableDeclaration') for (const x of n.declaration.declarations) if (x.id.type === 'Identifier') info.exported.add(x.id.name);
          }
          for (const s of n.specifiers || []) info.exported.add(s.exported.name || s.exported.value);
        } else if (n.type === 'ExportDefaultDeclaration') info.exported.add('default');
        else if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration' || n.type === 'VariableDeclaration') addDecl(n);
      }
    } catch (e) { info.err = String(e.message).slice(0, 60); }
    cache.set(file, info);
    return info;
  };

  const crossModuleKeys = rows.filter((r) => r.externalEsm.length > 0);
  let exported = 0;
  let topOnly = 0;
  let hidden = 0;
  const needByFile = new Map();
  const stateOk = new Set();
  const stateBad = [];
  for (const r of crossModuleKeys) {
    const registrant = (audit.regs.keys[r.k] || [])[0]?.file || model.loopKeys.find((e) => e.keys.includes(r.k))?.file;
    const claimer = claimFile.get(keyDomain.get(r.k));
    const candidates = [...new Set([registrant, claimer].filter(Boolean))];
    if (!candidates.length) continue;
    let cls = 'hidden';
    for (const f of candidates) {
      const i = infoOf(f);
      if (i.exported.has(r.k)) { cls = 'exported'; break; }
      if (i.topLevel.has(r.k)) cls = 'topOnly';
    }
    const v = ensure(r.k);
    const isState = (v.window.esm.call + v.bare.esm.call) === 0;
    if (isState) {
      const claimerInfo = claimer ? infoOf(claimer) : null;
      if (claimerInfo && claimerInfo.exported.has(r.k)) stateOk.add(r.k);
      else stateBad.push(r.k + (claimerInfo ? (claimerInfo.topLevel.has(r.k) ? '(顶层未导出)' : '(非顶层声明)') : '(无认领模块)'));
    }
    if (cls === 'exported') exported++;
    else {
      if (cls === 'topOnly') topOnly++; else hidden++;
      const f = registrant || claimer;
      if (!needByFile.has(f)) needByFile.set(f, { topOnly: [], hidden: [] });
      needByFile.get(f)[cls].push(r.k);
    }
  }

  const needRows = [...needByFile]
    .sort((a, b) => (b[1].topOnly.length + b[1].hidden.length) - (a[1].topOnly.length + a[1].hidden.length))
    .map(([f, v]) => ({ file: f, topOnly: v.topOnly, hidden: v.hidden }));
  return { exported, topOnly, hidden, stateOk, stateBad, needRows };
}

// 测试里的 window.<桥键> = ... 赋值，按右值写法粗分（正则近似）
export function analyzeStubs(model) {
  const { allKeys, stubPerFile } = model;
  const kind = { fn: 0, arr: 0, obj: 0, other: 0 };
  const byKey = new Map();
  const byFile = new Map();
  for (const file of stubPerFile.keys()) {
    const src = readSource(file);
    for (const m of src.matchAll(/(?:window|globalThis)\.([A-Za-z_$][\w$]*)\s*=[^=]/g)) {
      const k = m[1];
      if (!allKeys.has(k)) continue;
      const rhs = src.slice(m.index + m[0].length, m.index + m[0].length + 120);
      let t = 'other';
      if (/^\s*(async\b|function\b|\)\s*=>|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(rhs)) t = 'fn';
      else if (/^\s*\[/.test(rhs)) t = 'arr';
      else if (/^\s*\{/.test(rhs)) t = 'obj';
      kind[t]++;
      byKey.set(k, (byKey.get(k) || 0) + 1);
      byFile.set(file, (byFile.get(file) || 0) + 1);
    }
  }
  const total = Object.values(kind).reduce((a, b) => a + b, 0);
  const topKeys = [...byKey].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, n]) => `${k}(${n})`).join(' ');
  const topFiles = [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 15)
    .map(([f, n]) => `${f}(${n})`).join(' ');
  return { kind, total, topKeys, topFiles, stubPerFile };
}
