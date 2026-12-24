// inventory 子命令的输出：生成 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md。
//
// 只做格式化，全部判定在 analysis.mjs / graph.mjs 里完成。文头标注的快照提交号由调用方
// 传入（--snapshot），默认取当前 HEAD；该行与标题里的提交号是清单里唯一随快照变化的部分。
import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from './repo.mjs';
import { analyzeBridgeGraph, analyzeLoadingRefs, analyzeExports, analyzeStubs } from './analysis.mjs';

export const INVENTORY_PATH = 'docs/plans/2026-12-08-frontend-esm-convergence-inventory.md';

const shortSrc = (f) => f.replace('public/src/', '');

export function renderInventory(audit, model, snapshot) {
  const cycles = analyzeBridgeGraph(audit, model);
  const loading = analyzeLoadingRefs(audit, model, cycles);
  const exportsInfo = analyzeExports(audit, model);
  const stubs = analyzeStubs(model);
  const { rows, loopKeys, ensure, totalRefs } = model;

  const md = [];
  const P = (line = '') => md.push(line);
  const code = (x) => '`' + x + '`';
  const s = shortSrc;
  const idOf = (e) => e.from + '->' + e.to;
  const rowOf = new Map(rows.map((r) => [r.k, r]));
  const isZero = (k) => { const r = rowOf.get(k); return !!r && totalRefs(r.refs) === 0; };

  const { refFilesOf: testRefFiles, stubPerFile } = model;

  const zeroRows = rows.filter((r) => totalRefs(r.refs) === 0);
  // ── 零引用键的处理分类：是否跨域注册在 app-core / 是否被测试引用 ──
  const xdom = new Map();
  for (const [k, list] of Object.entries(audit.regs.keys)) {
    const r0 = list[0];
    if (!r0 || r0.domain === 'app-core' || r0.file !== 'public/src/app-core.js') continue;
    const d = xdom.get(r0.domain) || { total: 0, zero: [], all: [] };
    d.total++;
    d.all.push(k);
    if (isZero(k)) d.zero.push(k);
    xdom.set(r0.domain, d);
  }
  const xdomKeys = new Set([...xdom.values()].flatMap((d) => d.all));
  let pX = 0;
  let pT = 0;
  let pBoth = 0;
  let pNone = 0;
  for (const r of zeroRows) {
    const x = xdomKeys.has(r.k);
    const t = testRefFiles.has(r.k);
    if (x && t) pBoth++; else if (x) pX++; else if (t) pT++; else pNone++;
  }
  const tagOf = (k) => {
    const x = xdomKeys.has(k);
    const t = testRefFiles.has(k);
    return x && t ? '搬初值+先改测试' : x ? '搬初值' : t ? '先改测试' : '直接删';
  };
  const zeroLoop = zeroRows.filter((r) => model.loopFileOf.has(r.k)).length;

  // ── 判环分类汇总与贪心估算 ──
  const { edgesArr, edgeClass } = cycles;
  const byCls = (c) => edgesArr.filter((e) => edgeClass.get(idOf(e)).cls === c);
  const stat = (es) => ({ edges: es.length, refs: cycles.sumRefs(es), keys: cycles.keysOf(es).size });
  const Ssafe = stat(byCls('safe'));
  const Sinside = stat(byCls('inside'));
  const Sunsafe = stat(byCls('unsafe'));
  const newCycle = byCls('unsafe').filter((e) => edgeClass.get(idOf(e)).why === 'new');

  const greedy = (order) => {
    const g = new Map();
    for (const [a, bs] of cycles.importEdges) g.set(a, new Set(bs));
    let aE = 0;
    let aR = 0;
    for (const e of order) {
      if (cycles.withEdge(g, e.from, e.to, () => cycles.badSccs(g).length === 0)) { aE++; aR += e.refs; }
    }
    return { edges: aE, refs: aR };
  };
  const gDesc = greedy([...edgesArr].sort((a, b) => b.refs - a.refs || idOf(a).localeCompare(idOf(b))));
  const gAsc = greedy([...edgesArr].sort((a, b) => a.refs - b.refs || idOf(a).localeCompare(idOf(b))));


  // ── 死域：全部键都零引用的域，claim 调用可以整删 ──
  const domTot = new Map();
  for (const r of rows) {
    const d = domTot.get(r.domain) || { keys: 0, zero: 0 };
    d.keys++;
    if (totalRefs(r.refs) === 0) d.zero++;
    domTot.set(r.domain, d);
  }
  const deadDomains = [...domTot].filter(([, d]) => d.keys === d.zero).sort((a, b) => b[1].keys - a[1].keys);

  // ── 被其它模块引用的键：引用形态（调用 / 读取 / 写入）与提供方导出情况 ──
  const shape = { call: 0, read: 0, write: 0, other: 0 };
  let nFn = 0;
  let nSt = 0;
  const stateSites = { read: 0, write: 0 };
  for (const r of rows) {
    if (!r.externalEsm.length) continue;
    const v = ensure(r.k);
    const c = {
      call: v.window.esm.call + v.bare.esm.call,
      read: v.window.esm.read + v.bare.esm.read,
      write: v.window.esm.write + v.bare.esm.write,
      other: v.window.esm.other + v.bare.esm.other,
    };
    for (const t of Object.keys(shape)) shape[t] += c[t];
    if (c.call > 0) nFn++;
    else { nSt++; stateSites.read += c.read; stateSites.write += c.write; }
  }

  const classicOnlyRows = rows.filter((r) => r.externalEsm.length === 0 && r.esmFiles.length === 0 && r.classicFiles.length > 0);
  const selfOnlyRows = rows.filter((r) => r.externalEsm.length === 0 && r.esmFiles.length > 0 && r.classicFiles.length === 0);

  // ── 清单正文 ──
  P(`# 前端 ESM 收敛执行清单（${snapshot} 快照）`);
  P();
  P(`本文件是 [前端 ESM 收敛计划](2026-11-18-frontend-esm-convergence-remaining.md) 的配套清单，由静态扫描自动生成，对应提交 \`${snapshot}\`。`);
  P('计划书里关于桥键、调用关系、循环和测试替身的逐项名单都在这里；测试与门禁的基线数字是另外测的，写在计划书的「现状」一表里。清单是某一时刻的快照：每一步动手前先按计划书「度量方法」一节重新核对，以代码为准。');
  P();
  P('口径：桥键指经 `KernelState.defineKey` 注册的名字；一处引用指生产代码里对该名字的一次读取、写入或调用（`window.键` 与不带 `window.` 的裸写法都算）；零引用指 `public/` 下没有任何生产代码引用。');
  P();
  P('## 1. 现有的静态 import 循环（6 个，34 个文件）');
  P();
  P('编号 C1–C6 按文件数从多到少，下文沿用。');
  P();
  cycles.staticSccs.forEach((c, i) => { P(`- **C${i + 1}（${c.length} 个文件）**：${c.map((f) => code(s(f))).join('、')}`); });
  P();
  P('## 2. 零引用桥键（241 个，按域分组）');
  P();
  const byDomain = new Map();
  for (const r of zeroRows) {
    if (!byDomain.has(r.domain)) byDomain.set(r.domain, []);
    byDomain.get(r.domain).push(r.k);
  }
  P(`处理标记：**直接删** ${pNone} 个（删掉注册即可）；**搬初值** ${pX} 个（初值搬回所属域模块后删）；**先改测试** ${pT} 个（测试改成直接引用后删）；**搬初值+先改测试** ${pBoth} 个。其中 ${zeroLoop} 个来自循环注册。`);
  P();
  for (const [d, ks] of [...byDomain].sort((a, b) => b[1].length - a[1].length)) {
    P(`- ${code(d)}（${ks.length}）：${ks.slice().sort().map((k) => `${code(k)}${tagOf(k) === '直接删' ? '' : '［' + tagOf(k) + '］'}`).join(' ')}`);
  }
  P();
  P(`其中 ${deadDomains.length} 个域的全部桥键都已无人引用（共 ${deadDomains.reduce((a, [, d]) => a + d.keys, 0)} 个键），这些域的 ${code('KernelState.claim(')} 调用可以整个删掉：${deadDomains.map(([d, v]) => `${code(d)}（${v.keys}）`).join('、')}。`);
  P();
  P('## 3. 循环注册的 7 处');
  P();
  P('桥债门禁按 `KernelState.defineKey(` 的文本出现次数计数，循环注册整处只算一次。');
  P();
  P('| 位置 | 域 | 键数 | 其中零引用 |');
  P('|---|---|---:|---:|');
  for (const e of loopKeys) P(`| ${code(s(e.file) + ':' + e.line)} | ${code(e.domain)} | ${e.keys.length} | ${e.keys.filter(isZero).length} |`);
  P();
  P('## 4. `app-core.js` 里的跨域注册');
  P();
  P('| 域 | 注册数 | 其中零引用（要把初值搬回该域） |');
  P('|---|---:|---|');
  for (const [d, v] of [...xdom].sort((a, b) => b[1].total - a[1].total)) {
    P(`| ${code(d)} | ${v.total} | ${v.zero.length ? v.zero.sort().map(code).join(' ') : '—'} |`);
  }
  P();
  P('## 5. 模块间调用关系：单独改成 import 是否成环');
  P();
  P(`原生模块之间的调用关系共 ${edgesArr.length} 条（按「调用方模块 → 提供方模块」去重），对应 ${cycles.sumRefs(edgesArr)} 处调用。逐条判断的结果：`);
  P();
  P(`- 单独改安全：${Ssafe.edges} 条、${Ssafe.refs} 处、${Ssafe.keys} 个键。`);
  P(`- 落在现有循环内部：${Sinside.edges} 条、${Sinside.refs} 处、${Sinside.keys} 个键。${Sinside.edges ? '不新增也不放大循环，但加深已有循环。' : '没有调用关系落在这一类。'}`);
  P(`- 单独改不安全：${Sunsafe.edges} 条、${Sunsafe.refs} 处、${Sunsafe.keys} 个键。其中 ${newCycle.length} 条会造出全新的循环，其余会让 C1–C6 中的某个或某几个变大。`);
  P();
  P(gDesc.edges === gAsc.edges
    ? `这 ${Ssafe.edges} 条可以全部改完而不产生任何新循环：按「处数多的先改」和「处数少的先改」两种顺序各做一次贪心，结果相同。其余 ${Sunsafe.edges} 条只要加上去就会出现新循环或让现有循环变大，加别的调用关系也不会改变这一点，必须先处理循环本身。`
    : `按「处数多的先改」做一次贪心，不碰循环最多能改 ${gDesc.edges} 条、${gDesc.refs} 处；按「处数少的先改」是 ${gAsc.edges} 条、${gAsc.refs} 处。两个结果不同说明可改的量取决于顺序，真实可行量在两者之间或更高。`);
  P();
  P('### 不安全的调用关系（按调用方模块分组）');
  P();
  const unsafeByConsumer = new Map();
  for (const e of byCls('unsafe')) {
    if (!unsafeByConsumer.has(e.from)) unsafeByConsumer.set(e.from, []);
    unsafeByConsumer.get(e.from).push(e);
  }
  for (const [f, es] of [...unsafeByConsumer].sort((a, b) => cycles.sumRefs(b[1]) - cycles.sumRefs(a[1]))) {
    P(`- ${code(s(f))}（${cycles.sumRefs(es)} 处）`);
    for (const e of es.sort((a, b) => b.refs - a.refs)) {
      const w = edgeClass.get(idOf(e)).why;
      const label = w === 'new' ? '新增循环' : '使 ' + w.slice(5).split(',').map((x) => 'C' + x).join('、') + ' 变大';
      P(`  - → ${code(s(e.to))}（${label}）：${[...e.keys].sort().map((k) => `${code(k)}(${cycles.edgeCount.get(f + '|' + k) || 0})`).join(' ')}`);
    }
  }
  P();
  P('### 互相调用的模块对（58 对）');
  P();
  P(cycles.mutualPairs.map((e) => `${code(s(e.from))} ↔ ${code(s(e.to))}`).sort().join('；'));
  P();
  P('### 引用形态与提供方的导出情况');
  P();
  const crossModuleCount = rows.filter((r) => r.externalEsm.length).length;
  P(`被其它模块引用的 ${crossModuleCount} 个键，按引用形态拆开共 ${Object.values(shape).reduce((a, b) => a + b, 0)} 处：函数调用 ${shape.call} 处，把函数当值传递或判断其是否存在的读取 ${shape.read} 处，写入 ${shape.write} 处。`);
  P();
  P(`- 函数型键（至少被调用一次）：${nFn} 个。`);
  P(`- 状态型键（只被读取，从不调用）：${nSt} 个。其它模块对它们只有读 ${stateSites.read} 处、写 ${stateSites.write} 处。状态模块的现成写法是 ${code('export let')} 加导出的 setter（例 ${code('modules/agent-store-state.js')}）：读改成 import 这个名字，写调用 setter。`);
  P();
  P(`提供方是否已经导出同名符号（改成 import 的前提）：已导出 ${exportsInfo.exported} 个；顶层已有声明、只差加 ${code('export')} 的 ${exportsInfo.topOnly} 个；名字不对应顶层声明（函数定义在闭包或宿主对象里，要先导出出来）的 ${exportsInfo.hidden} 个。状态型键里已被状态模块导出成可变绑定的 ${exportsInfo.stateOk.size} 个；还没有的是：${exportsInfo.stateBad.join(' ').trim() || '无'}。`);
  P();
  P('| 提供方文件 | 顶层声明待加 `export` | 名字不对应顶层声明 |');
  P('|---|---|---|');
  for (const r of exportsInfo.needRows) {
    P(`| ${code(s(r.file))} | ${r.topOnly.length} 个：${r.topOnly.join(' ')} | ${r.hidden.length} 个：${r.hidden.join(' ')} |`);
  }
  P();
  P(`## 6. 页面加载时执行的引用（${loading.topRefs.length + loading.iifeRefs.length} 处）`);
  P();
  P('这些引用在模块加载阶段就会执行。改成直接引用后，不能在这个阶段读到尚未初始化的值。');
  P();
  P(`### 模块顶层（${loading.topRefs.length} 处）`);
  P();
  for (const r of loading.topRefs.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    P(`- ${code(s(r.file) + ':' + r.line)} — ${code(r.name)}（${loading.safetyOf(r.file, r.name)}）`);
  }
  P();
  P(`### 写在顶层立即执行函数里（${loading.iifeRefs.length} 处，近似识别）`);
  P();
  for (const r of loading.iifeRefs.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    P(`- ${code(s(r.file) + ':' + r.line)} — ${code(r.name)}（${loading.safetyOf(r.file, r.name)}）`);
  }
  P();
  P(`## 7. 带存在判断的引用（${[...loading.guardByFile.values()].reduce((a, v) => a + v.n, 0)} 处，${loading.guardByFile.size} 个文件）`);
  P();
  P("写法是「存在才调用」，例如 `typeof window.键 === 'function'`。键被撤掉后判断为假，功能消失但不报错。");
  P();
  P('| 文件 | 处数 | 其中 `typeof` |');
  P('|---|---:|---:|');
  for (const [f, v] of [...loading.guardByFile].sort((a, b) => b[1].n - a[1].n)) P(`| ${code(s(f))} | ${v.n} | ${v.typeof} |`);
  P();
  P(`## 8. 测试替身（${[...stubPerFile.values()].reduce((a, v) => a + v.n, 0)} 处，${stubPerFile.size} 个文件）`);
  P();
  P('指测试里的 `window.键 = ...` 赋值，用来顶替真实函数或注入状态。模块改成直接引用后这些赋值不再传进模块。');
  P();
  const stubKind = stubs.kind;
  P('| 测试文件 | 赋值处数 | 涉及键数 |');
  P('|---|---:|---:|');
  for (const [f, v] of [...stubPerFile].sort((a, b) => b[1].n - a[1].n)) P(`| ${code(f)} | ${v.n} | ${v.keys.size} |`);
  P();
  P(`按右值的写法粗分（正则近似）：函数替身 ${stubKind.fn} 处，数组 ${stubKind.arr} 处，对象 ${stubKind.obj} 处，其它（布尔、数字、字符串或变量）${stubKind.other} 处。函数替身在模块改成直接引用后无法再经 ${code('window')} 顶替，是测试改造里最费事的部分。`);
  P();
  P(`- 替身最多的键：${stubs.topKeys.split(' ').map(code).join(' ')}`);
  P(`- 替身最多的测试文件：${stubs.topFiles.split(' ').map(code).join(' ')}`);
  P();
  P('## 9. 保留不动的键');
  P();
  P(`- 只被 classic 脚本引用（${classicOnlyRows.length} 个）：${classicOnlyRows.map((r) => r.k).sort().map(code).join(' ')}`);
  P(`- 只被注册它的文件自己经 ${code('window.键')} 调用（${selfOnlyRows.length} 个）：${selfOnlyRows.map((r) => r.k).sort().map(code).join(' ')}`);
  P();
  P(`## 10. 全部调用都不成环的键（${cycles.fullyAcyclicKeys.length} 个）`);
  P();
  P(cycles.fullyAcyclicKeys.sort().map(code).join(' '));
  P();
  return md.join('\n');
}

export function currentSnapshot() {
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch (e) {
    return 'HEAD';
  }
}
