// 由审计结果派生桥键模型：循环注册展开、桥键全集、逐键消费统计。
//
// 口径与 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md 文头一致：桥键指
// KernelState.defineKey 注册的名字；一处引用指生产代码对该名字的一次读取、写入或调用
// （window.键 与不带 window. 的裸写法都算）；零引用指 public/ 下没有任何生产代码引用。
import path from 'node:path';
import { REPO_ROOT, readSource, parse, walk, unwrap, listTestScripts, rel } from './repo.mjs';

// 展开循环注册：按 defineKey 调用所在行回找被遍历的对象字面量，逐个键当作独立注册
function expandLoopRegistrations(audit) {
  const loopKeys = []; // { file, line, domain, keys[], unresolved[] }
  for (const nl of audit.regs.nonLiteral) {
    const ast = parse(readSource(nl.file), 'module');
    let target = null;
    walk(ast, (n) => {
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' &&
        n.callee.property.name === 'defineKey' && n.loc.start.line === nl.line) target = n;
    });
    const entry = { file: nl.file, line: nl.line, domain: nl.domain, keys: [], unresolved: [] };
    if (!target) { entry.unresolved.push('call not found'); loopKeys.push(entry); continue; }
    // 向上找到迭代源（for...of 的右值，或 forEach 的回调参数）
    let node = target;
    let source = null;
    for (let i = 0; i < 12 && node; i++) {
      const p = node.parent;
      if (!p) break;
      if (p.type === 'ForOfStatement') { source = p.right; break; }
      if (p.type === 'CallExpression' && p.callee && p.callee.type === 'MemberExpression' && p.callee.property.name === 'forEach') {
        source = p.arguments[0];
        break;
      }
      node = p;
    }
    let objName = null;
    if (source && source.type === 'CallExpression' && source.callee.type === 'MemberExpression' &&
      source.callee.property.name === 'entries' && source.arguments[0]?.type === 'Identifier') objName = source.arguments[0].name;
    else if (source && source.type === 'CallExpression' && source.callee.type === 'MemberExpression' &&
      source.callee.property.name === 'keys' && source.arguments[0]?.type === 'Identifier') objName = source.arguments[0].name;
    else if (source && source.type === 'ObjectExpression') {
      for (const pr of source.properties) {
        if (pr.type === 'Property' && !pr.computed) entry.keys.push(pr.key.name ?? String(pr.key.value));
        else entry.unresolved.push(pr.type);
      }
    }
    if (objName) {
      let found = null;
      walk(ast, (n) => {
        if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.id.name === objName) {
          const init = unwrap(n.init);
          if (init && init.type === 'ObjectExpression') found = init;
        }
      });
      if (found) {
        for (const pr of found.properties) {
          if (pr.type === 'Property' && !pr.computed) entry.keys.push(pr.key.name ?? String(pr.key.value));
          else entry.unresolved.push(pr.type + (pr.type === 'SpreadElement' ? ':' + (pr.argument.name || pr.argument.type) : ''));
        }
      } else entry.unresolved.push(`object ${objName} not found`);
    }
    loopKeys.push(entry);
  }
  return loopKeys;
}

// 桥键全集与域归属：字面量注册在前，循环展开的键追加到已有域名之后
function buildKeyIndex(audit, loopKeys) {
  const keyDomain = new Map();
  for (const [k, list] of Object.entries(audit.regs.keys)) keyDomain.set(k, [...new Set(list.map((x) => x.domain))].join('+'));
  for (const e of loopKeys) {
    for (const k of e.keys) {
      if (keyDomain.has(k)) keyDomain.set(k, keyDomain.get(k) + '+' + e.domain);
      else keyDomain.set(k, e.domain);
    }
  }
  return { keyDomain, allKeys: new Set(keyDomain.keys()) };
}

// 一组计数字段的合计；refs 对象与各通道计数都用它降维
const totalRefs = (refs) => Object.values(refs).reduce((a, b) => a + b, 0);

const initCounter = () => ({
  window: { esm: { call: 0, read: 0, write: 0, other: 0 }, classic: { call: 0, read: 0, write: 0, other: 0 } },
  bare: { esm: { call: 0, read: 0, write: 0, other: 0 }, classic: { call: 0, read: 0, write: 0, other: 0 } },
  inline: { esm: 0, classic: 0 },
  files: new Map(),
});

// 逐键消费统计：window.键 / 裸写法 / 内联事件 三条通道 × esm / classic 两类消费方
function buildConsumption(audit, allKeys) {
  const perKey = {};
  const consumerFiles = new Map(); // file -> { kind, keys:Set, refs }
  const ensure = (k) => (perKey[k] ||= initCounter());
  const addFile = (k, file, kind) => {
    const c = consumerFiles.get(file) || { kind, keys: new Set(), refs: 0 };
    c.keys.add(k);
    c.refs++;
    consumerFiles.set(file, c);
    ensure(k).files.set(file, kind);
  };

  for (const [file, info] of Object.entries(audit.perFile)) {
    const kind = info.kind;
    for (const r of info.windowRefs || []) {
      if (!allKeys.has(r.name)) continue;
      const k = ensure(r.name);
      if (r.kind === 'call') k.window[kind].call++;
      else if (r.kind === 'read') k.window[kind].read++;
      else if (r.kind === 'write') k.window[kind].write++;
      else k.window[kind].other++;
      addFile(r.name, file, kind);
    }
    const bag = { ...info.unresolved };
    for (const [nk, c] of Object.entries(info.implicit || {})) bag[nk] = (bag[nk] || 0) + c;
    for (const [nk, c] of Object.entries(bag)) {
      const i = nk.lastIndexOf('|');
      const name = nk.slice(0, i);
      const t = nk.slice(i + 1);
      if (!allKeys.has(name)) continue;
      const k = ensure(name);
      // c 是该 (文件, 键, 读/写类型) 的引用处数，必须乘上
      if (t === 'call') k.bare[kind].call += c;
      else if (t === 'read') k.bare[kind].read += c;
      else if (t === 'write') k.bare[kind].write += c;
      else k.bare[kind].other += c;
      for (let n = 0; n < c; n++) addFile(name, file, kind);
    }
    for (const [name, c] of Object.entries(info.inlineEvent || {})) {
      if (!allKeys.has(name)) continue;
      ensure(name).inline[kind] += c;
      for (let n = 0; n < c; n++) addFile(name, file, kind);
    }
  }

  // index.html 的内联引用记为 html 类消费方
  const html = readSource('public/index.html');
  const htmlHits = [];
  for (const m of html.matchAll(/(?:window|globalThis)\.([A-Za-z_$][\w$]*)/g)) if (allKeys.has(m[1])) htmlHits.push(m[1]);
  for (const m of html.matchAll(/\bon[a-z]+\s*=\s*["']([^"']*)["']/g)) {
    for (const mm of m[1].matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) if (allKeys.has(mm[1])) htmlHits.push(mm[1] + ' (inline-event)');
  }
  for (const h of htmlHits) {
    const name = h.split(' ')[0];
    ensure(name);
    addFile(name, 'public/index.html', 'html');
  }

  const loadedClassic = new Set(audit.scriptTags.filter((t) => t.src && !t.module).map((t) => 'public/' + t.src.replace(/^\.\//, '')));
  const loadedModule = new Set(audit.scriptTags.filter((t) => t.src && t.module).map((t) => 'public/' + t.src.replace(/^\.\//, '')));
  return { perKey, ensure, consumerFiles, htmlHits, loadedClassic, loadedModule };
}

// test/ 下对桥键的引用：键 → 引用它的测试文件；测试文件 → window.<键> = 替身赋值处数
function scanTestReferences(allKeys) {
  const files = listTestScripts(path.join(REPO_ROOT, 'test'));
  const refFilesOf = new Map();
  const stubPerFile = new Map();
  for (const f of files) {
    const file = rel(f);
    const src = readSource(file);
    for (const m of src.matchAll(/(?:window|globalThis)\.([A-Za-z_$][\w$]*)/g)) {
      if (!allKeys.has(m[1])) continue;
      if (!refFilesOf.has(m[1])) refFilesOf.set(m[1], new Set());
      refFilesOf.get(m[1]).add(file);
    }
    let n = 0;
    const keys = new Set();
    for (const m of src.matchAll(/(?:window|globalThis)\.([A-Za-z_$][\w$]*)\s*=[^=]/g)) {
      if (!allKeys.has(m[1])) continue;
      n++;
      keys.add(m[1]);
    }
    if (n) stubPerFile.set(file, { n, keys });
  }
  return { testFileCount: files.length, refFilesOf, stubPerFile };
}

// 逐键汇总行：各通道引用处数 + 消费文件清单（externalEsm 排除注册文件自身）
function buildRows(audit, keyDomain, allKeys, consumption) {
  const { ensure, htmlHits } = consumption;
  return [...allKeys].map((k) => {
    const v = ensure(k);
    const esmFiles = [...v.files].filter(([, kind]) => kind === 'esm').map(([f]) => f);
    const classicFiles = [...v.files].filter(([, kind]) => kind === 'classic').map(([f]) => f);
    const selfFile = (audit.regs.keys[k] || [])[0]?.file || null;
    return {
      k,
      domain: keyDomain.get(k),
      refs: {
        wEsm: totalRefs(v.window.esm),
        wCl: totalRefs(v.window.classic),
        bEsm: totalRefs(v.bare.esm),
        bCl: totalRefs(v.bare.classic),
        inl: v.inline.esm + v.inline.classic,
        html: htmlHits.filter((h) => h.split(' ')[0] === k).length,
      },
      esmFiles,
      classicFiles,
      selfFile,
      externalEsm: esmFiles.filter((f) => f !== selfFile),
    };
  });
}

// 桥键模型：注册面（loopKeys / keyDomain / allKeys）、逐键消费（rows / perKey /
// consumerFiles / htmlHits）、提供方归属（ownerOf / loopFileOf）与测试侧引用（refFilesOf /
// stubPerFile）。summary 与 inventory 都从这里取数。
export function buildModel(audit) {
  const loopKeys = expandLoopRegistrations(audit);
  const { keyDomain, allKeys } = buildKeyIndex(audit, loopKeys);
  const consumption = buildConsumption(audit, allKeys);
  const rows = buildRows(audit, keyDomain, allKeys, consumption);

  // 循环注册的键归属注册所在文件；认领该域的模块优先
  const loopFileOf = new Map();
  for (const e of loopKeys) for (const k of e.keys) loopFileOf.set(k, e.file);
  const claimFileOf = new Map();
  for (const c of audit.regs.claimCalls) if (!claimFileOf.has(c.domain)) claimFileOf.set(c.domain, c.file);
  const ownerOf = (k) => claimFileOf.get(keyDomain.get(k)) || (audit.regs.keys[k] || [])[0]?.file || loopFileOf.get(k);

  const testRefs = scanTestReferences(allKeys);

  return { loopKeys, keyDomain, allKeys, ...consumption, rows, totalRefs, ownerOf, loopFileOf, ...testRefs };
}
