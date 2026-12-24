// 模块依赖图与判环：把桥接调用还原成「调用方 → 提供方」的边，与静态 import 图
// 合并后求强连通分量（Tarjan），再逐条判断单独加一条边会不会成环。
//
// 口径与 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md 文头一致：在现有
// 静态 import 图上单独加一条调用关系，成员集合出现新结果就算不安全。
import path from 'node:path';
import { REPO_ROOT, abs, readSource, parse, walk } from './repo.mjs';

// 静态 import / export-from 边。判环只认这几类运行时依赖，动态 import 不参与
export function buildImportGraph(audit) {
  const importEdges = new Map();
  const addEdge = (a, b) => {
    if (!importEdges.has(a)) importEdges.set(a, new Set());
    importEdges.get(a).add(b);
  };
  for (const [file, info] of Object.entries(audit.perFile)) {
    if (info.kind !== 'esm') continue;
    const ast = parse(readSource(file), 'module');
    const add = (spec) => {
      if (!spec || !/^\.\.?\//.test(spec)) return;
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs(file)), spec)).split(path.sep).join('/');
      addEdge(file, target);
    };
    walk(ast, (n) => {
      if (n.type === 'ImportDeclaration') add(n.source.value);
      else if (n.type === 'ExportAllDeclaration') add(n.source?.value);
      else if (n.type === 'ExportNamedDeclaration' && n.source) add(n.source.value);
    });
  }
  return importEdges;
}

// 每个 (消费文件, 桥键) 的引用处数：windowRefs 逐处、裸写法按记录数累加
export function buildEdgeCount(audit, allKeys) {
  const edgeCount = new Map();
  for (const [file, info] of Object.entries(audit.perFile)) {
    const add = (k, n = 1) => { edgeCount.set(file + '|' + k, (edgeCount.get(file + '|' + k) || 0) + n); };
    for (const r of info.windowRefs || []) if (allKeys.has(r.name)) add(r.name);
    for (const [nk, c] of Object.entries(info.unresolved || {})) {
      const k = nk.slice(0, nk.lastIndexOf('|'));
      if (allKeys.has(k)) add(k, c);
    }
    for (const [nk, c] of Object.entries(info.implicit || {})) {
      const k = nk.slice(0, nk.lastIndexOf('|'));
      if (allKeys.has(k)) add(k, c);
    }
  }
  return edgeCount;
}

// 桥接调用还原成模块边：消费方模块 → 该键的提供方模块（同文件调用不计边）
export function buildBridgeEdges(rows, ownerOf, edgeCount) {
  const bridgeEdges = new Map(); // "from->to" -> { from, to, keys:Set, refs }
  for (const r of rows) {
    for (const f of r.esmFiles) {
      const o = ownerOf(r.k);
      if (!o) continue;
      if (f === o) continue;
      const id = f + '->' + o;
      if (!bridgeEdges.has(id)) bridgeEdges.set(id, { from: f, to: o, keys: new Set(), refs: 0 });
      const e = bridgeEdges.get(id);
      e.keys.add(r.k);
      e.refs += edgeCount.get(f + '|' + r.k) || 0;
    }
  }
  return bridgeEdges;
}

export const bigComponents = (comps) => comps.filter((c) => c.length > 1);

// Tarjan 强连通分量；只看 nodes 集合内的节点（与静态图 + 桥接边端点全集一致）
export function tarjan(nodes, edgesOf) {
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const on = new Set();
  const st = [];
  const comps = [];
  const visit = (v) => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    st.push(v);
    on.add(v);
    for (const w of edgesOf(v) || []) {
      if (!nodes.has(w)) continue;
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const c = [];
      let w;
      do { w = st.pop(); on.delete(w); c.push(w); } while (w !== v);
      comps.push(c);
    }
  };
  for (const v of nodes) if (!idx.has(v)) visit(v);
  return comps;
}

// 循环上下文：静态图单独的 SCC、加入桥接边后的 SCC、以及每条桥接边落在哪个分量
export function analyzeCycles(importEdges, bridgeEdges) {
  // 节点插入顺序决定 Tarjan 的分量产出顺序，进而决定清单里 C1–Cn 的编号：
  // 先桥接边的端点（消费方行序），再静态 import 边的端点。
  const nodes = new Set();
  for (const e of bridgeEdges.values()) { nodes.add(e.from); nodes.add(e.to); }
  for (const [a, bs] of importEdges) { nodes.add(a); for (const b of bs) nodes.add(b); }

  const importOnly = tarjan(nodes, (v) => importEdges.get(v) || []);
  const merged = tarjan(nodes, (v) => new Set([
    ...(importEdges.get(v) || []),
    ...[...bridgeEdges.values()].filter((e) => e.from === v).map((e) => e.to),
  ]));
  const compOf = new Map();
  for (const c of merged) for (const v of c) compOf.set(v, c);

  const inSameComponent = (from, to) => !!(compOf.get(from) && compOf.get(from) === compOf.get(to));
  const cyclic = [...bridgeEdges.values()].filter((e) => inSameComponent(e.from, e.to));
  return { nodes, importOnly, merged, compOf, cyclic };
}

// 逐条边判断：单独加入静态图后是否产新环 / 放大现有环。供「单独改安全」分类与贪心估算使用
export function classifyEdges(importEdges, bridgeEdges, context) {
  const { nodes, importOnly } = context;
  const staticSccs = bigComponents(importOnly).map((c) => [...c].sort());
  const fingerprint = (c) => c.join('|');
  const baseFingerprints = new Set(staticSccs.map(fingerprint));
  const sccNumber = new Map();
  staticSccs.sort((a, b) => b.length - a.length).forEach((c, i) => { for (const v of c) sccNumber.set(v, i + 1); });

  const withEdge = (g, a, b, fn) => {
    const prev = g.get(a);
    if (prev) prev.add(b); else g.set(a, new Set([b]));
    const out = fn();
    if (prev) prev.delete(b); else g.delete(a);
    return out;
  };
  const badSccs = (g) => bigComponents(tarjan(nodes, (v) => g.get(v) || []))
    .map((c) => [...c].sort())
    .filter((c) => !baseFingerprints.has(fingerprint(c)));

  const edgeClass = new Map(); // "from->to" -> { cls, why }
  for (const e of bridgeEdges.values()) {
    const bad = withEdge(importEdges, e.from, e.to, () => badSccs(importEdges));
    let cls = 'safe';
    let why = '';
    if (bad.length) {
      cls = 'unsafe';
      const base = new Set();
      for (const m of bad.flat()) if (sccNumber.has(m)) base.add(sccNumber.get(m));
      why = base.size ? 'grow:' + [...base].sort().join(',') : 'new';
    } else if (sccNumber.has(e.from) && sccNumber.get(e.from) === sccNumber.get(e.to)) cls = 'inside';
    edgeClass.set(e.from + '->' + e.to, { cls, why });
  }
  return { staticSccs, sccNumber, badSccs, withEdge, edgeClass };
}
