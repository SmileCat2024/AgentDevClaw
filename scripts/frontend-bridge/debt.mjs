// 桥债指标计数：public/src 下 KernelState.defineKey / KernelState.claim 的真实调用点数，
// 排除桥实现 kernel-state.js 自身（它定义协议，不持有业务键）。
//
// 按语法树识别调用而不是按文本匹配：注释、字符串里出现的 `KernelState.defineKey(`
// 不是调用，文本匹配会把它们算成债（app-core.js 的头注就踩过）。
//
// 两个使用方必须共用这一份：test/kernel-bridge-debt-gate.test.js（门禁，与
// .kernel-bridge-baseline.json 对照）和 test/p2-production-boot-browser-check.mjs
// （静态口径，与运行时 stats() 并列输出）。改口径等于改基线的量纲，两处要一起变。
import path from 'node:path';
import { GLOBAL_OBJECTS, listPublicScripts, parse, readSource, walk } from './repo.mjs';

const BRIDGE_IMPL = path.join('public', 'src', 'modules', 'kernel-state.js');

export function countBridgeCalls(scanRoot = path.join('public', 'src')) {
  const implPath = path.normalize(BRIDGE_IMPL);
  const counts = { registered: 0, claimed: 0 };
  for (const file of listPublicScripts(path.resolve(scanRoot))) {
    if (path.relative(process.cwd(), file).split(path.sep).join('/') === implPath) continue;
    const source = readSource(file);
    let ast;
    try {
      ast = parse(source, 'module');
    } catch {
      ast = parse(source, 'script');
    }
    walk(ast, (node) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
      const callee = node.callee;
      if (callee.computed || callee.property.type !== 'Identifier') return;
      if (callee.property.name !== 'defineKey' && callee.property.name !== 'claim') return;
      const object = callee.object;
      const direct = object.type === 'Identifier' && object.name === 'KernelState';
      const throughGlobal = object.type === 'MemberExpression'
        && !object.computed
        && object.property.type === 'Identifier'
        && object.property.name === 'KernelState'
        && object.object.type === 'Identifier'
        && GLOBAL_OBJECTS.has(object.object.name);
      if (!direct && !throughGlobal) return;
      if (callee.property.name === 'defineKey') counts.registered += 1;
      else counts.claimed += 1;
    });
  }
  return counts;
}
