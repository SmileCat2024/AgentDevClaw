// summary 子命令的输出：把审计与桥键模型打印成一屏摘要（注册面、消费方分类、通道明细、
// 模块间调用关系与判环、测试替身）。
//
// 数字口径见 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md 文头；这里只
// 做格式化，不做额外判定。验收要核对的各项数字都出现在这段输出里，当前值以清单为准。
import { analyzeBridgeGraph, analyzeStubs } from './analysis.mjs';

export function summaryLines(audit, model) {
  const { loopKeys, allKeys, rows, perKey, consumerFiles, htmlHits, loadedClassic, loadedModule } = model;
  const out = [];
  const P = (line = '') => out.push(line);
  const kinds = Object.values(audit.perFile);

  P(`JS files scanned: ${audit.fileCount}; esm=${kinds.filter((v) => v.kind === 'esm').length} classic=${kinds.filter((v) => v.kind === 'classic').length}`);
  P(`defineKey calls: ${audit.regs.defineKeyCalls} (literal ${audit.regs.literal}, loop ${audit.regs.nonLiteral.length}); claim calls: ${audit.regs.claimCalls.length}; domains: ${Object.keys(audit.regs.byDomain).length}`);
  for (const e of loopKeys) {
    P(`  loop ${e.file}:${e.line} [${e.domain}] keys=${e.keys.length}${e.unresolved.length ? ' UNRESOLVED=' + JSON.stringify(e.unresolved) : ''}`);
  }
  P(`distinct bridge keys (literal + loop-expanded): ${allKeys.size}`);
  P(`index.html: classic src tags=${loadedClassic.size}, module src tags=${loadedModule.size}; inline refs to bridge keys=${htmlHits.length}`);
  P();

  let zero = 0;
  let onlyClassic = 0;
  let hasEsmExt = 0;
  let onlySelf = 0;
  let onlyInline = 0;
  const tot = { wEsm: 0, wCl: 0, bEsm: 0, bCl: 0, inl: 0, html: 0 };
  const zeroList = [];
  for (const r of rows) {
    for (const t of Object.keys(tot)) tot[t] += r.refs[t];
    const total = model.totalRefs(r.refs);
    if (total === 0) { zero++; zeroList.push(r); continue; }
    if (r.externalEsm.length > 0) hasEsmExt++;
    else if (r.esmFiles.length > 0 && r.classicFiles.length === 0 && r.refs.inl === 0 && r.refs.html === 0) onlySelf++;
    else if (r.classicFiles.length > 0 && r.refs.inl === 0 && r.refs.html === 0) onlyClassic++;
    else onlyInline++;
  }

  P('\n== keys by consumer type ==');
  P(`zero production reference: ${zero}`);
  P(`referenced by other ESM modules: ${hasEsmExt}`);
  P(`referenced ONLY through the registering file itself (window.<key> self-call): ${onlySelf}`);
  P(`referenced ONLY by classic scripts (no ESM/inline): ${onlyClassic}`);
  P(`other (inline-event / html only or mixed without ESM): ${onlyInline}`);
  P('\n== reference counts by channel ==');
  P(JSON.stringify(tot));

  P('\n== zero-reference keys by domain ==');
  const zeroByDomain = {};
  for (const r of zeroList) zeroByDomain[r.domain] = (zeroByDomain[r.domain] || []).concat(r.k);
  for (const [d, ks] of Object.entries(zeroByDomain).sort((a, b) => b[1].length - a[1].length)) {
    P(`  ${String(ks.length).padStart(3)}  ${d}`);
  }

  P('\n== channel detail (call/read/write/delete) ==');
  const channel = {};
  for (const v of Object.values(perKey)) {
    for (const kind of ['esm', 'classic']) {
      for (const [t, c] of Object.entries(v.window[kind])) channel[`window.${t}.${kind}`] = (channel[`window.${t}.${kind}`] || 0) + c;
      for (const [t, c] of Object.entries(v.bare[kind])) channel[`bare.${t}.${kind}`] = (channel[`bare.${t}.${kind}`] || 0) + c;
    }
  }
  P(JSON.stringify(channel));

  P('\n== index.html inline refs ==', JSON.stringify(htmlHits));

  P('\n== classic scripts (file: loaded-by-index.html? keys referenced, refs) ==');
  for (const [f, c] of [...consumerFiles].filter(([, c]) => c.kind === 'classic').sort((a, b) => b[1].refs - a[1].refs)) {
    P(`  ${f} loaded=${loadedClassic.has(f)} keys=${c.keys.size} refs=${c.refs}`);
  }

  P('\n== classic scripts NOT loaded by index.html and not referencing bridge keys ==');
  for (const [f, info] of Object.entries(audit.perFile)) {
    if (info.kind === 'classic' && !consumerFiles.has(f)) P(`  ${f} loaded=${loadedClassic.has(f)}`);
  }

  P('\n== top 30 consumers ==');
  for (const [f, c] of [...consumerFiles].sort((a, b) => b[1].refs - a[1].refs).slice(0, 30)) {
    P(`  ${String(c.refs).padStart(5)} refs ${String(c.keys.size).padStart(3)} keys  ${c.kind.padEnd(7)} ${f}`);
  }
  const byKind = (k) => [...consumerFiles.values()].filter((c) => c.kind === k).length;
  P(`\nconsumer files: esm=${byKind('esm')} classic=${byKind('classic')} html=${byKind('html')}`);

  // 模块间调用关系与判环
  const cycles = analyzeBridgeGraph(audit, model);
  const big = cycles.merged.filter((c) => c.length > 1);
  const byClass = (c) => cycles.edgesArr.filter((e) => cycles.edgeClass.get(e.from + '->' + e.to).cls === c);
  const stat = (es) => ({ edges: es.length, refs: cycles.sumRefs(es), keys: cycles.keysOf(es).size });
  P('\n== cross-module bridge calls (caller module -> provider module) ==');
  P(`bridge edges=${cycles.edgesArr.length} refs=${cycles.sumRefs(cycles.edgesArr)} keys=${cycles.keysOf(cycles.edgesArr).size}`);
  P(`static import graph alone: cycles=${cycles.staticSccs.length} files=${cycles.staticSccs.reduce((a, c) => a + c.length, 0)}; after adding bridge edges: cycles=${big.length} files=${big.reduce((a, c) => a + c.length, 0)}`);
  P(`converted one edge at a time: safe=${JSON.stringify(stat(byClass('safe')))} inside-existing-cycle=${JSON.stringify(stat(byClass('inside')))} unsafe=${JSON.stringify(stat(byClass('unsafe')))}`);

  // 测试替身
  const stubs = analyzeStubs(model);
  P('\n== test stubs (window.<bridgeKey> = ... in test/) ==');
  P(`stub assignments=${stubs.total} in files=${stubs.stubPerFile.size} (of ${model.testFileCount} test files); by right-hand side: ${JSON.stringify(stubs.kind)}`);
  return out;
}
