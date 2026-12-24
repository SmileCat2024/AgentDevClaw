// 仓库定位、AST 解析与文件遍历：桥键审计各模块共用的底座。
//
// 仓库根从本文件位置推导（scripts/frontend-bridge/ 的上两级），不写死绝对路径。
// espree / eslint-scope 不是 package.json 的直接依赖，随 ESLint 安装，这里按仓库
// 根解析，与 eslint.config.js 使用的解析器保持同一份。
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

const require = createRequire(path.join(REPO_ROOT, 'package.json'));
export const espree = require('espree');
export const eslintScope = require('eslint-scope');

// window.<键> 与裸写法的判定都基于这三个全局对象名
export const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self']);

// 仓库相对路径（正斜杠），输出与跨文件比对统一用这一种形态。
// 入参可以是绝对路径，也可以已经是仓库相对路径——相对路径按仓库根解析，不按当前工作目录。
export const rel = (file) => path.relative(REPO_ROOT, abs(file)).split(path.sep).join('/');
export const abs = (file) => (path.isAbsolute(file) ? file : path.join(REPO_ROOT, file));
export const readSource = (file) => readFileSync(abs(file), 'utf8');

// public/ 下按语法树审计的脚本；跳过第三方构建产物目录
export function listPublicScripts(dir) {
  const out = [];
  const walkDir = (current) => {
    for (const e of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, e.name);
      if (e.isDirectory()) {
        if (e.name === 'vendor' || e.name === 'react-panels-dist' || e.name === 'node_modules') continue;
        walkDir(full);
      } else if (e.isFile() && /\.(js|mjs)$/.test(e.name)) out.push(full);
    }
  };
  walkDir(dir);
  return out;
}

// test/ 下的测试脚本（含 ts），不做目录跳过
export function listTestScripts(dir) {
  const out = [];
  const walkDir = (current) => {
    for (const e of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, e.name);
      if (e.isDirectory()) walkDir(full);
      else if (/\.(js|mjs|ts)$/.test(e.name)) out.push(full);
    }
  };
  walkDir(dir);
  return out;
}

// espree 11 不给节点设 parent；统一补上，供读写/调用判定与循环注册展开使用
export function parse(src, sourceType) {
  const ast = espree.parse(src, {
    ecmaVersion: 'latest',
    sourceType,
    loc: true,
    range: true,
  });
  const stack = [ast];
  const keysOf = (n) => espree.VisitorKeys?.[n.type] || Object.keys(n).filter((k) => k !== 'parent');
  while (stack.length) {
    const n = stack.pop();
    for (const key of keysOf(n)) {
      const v = n[key];
      if (Array.isArray(v)) {
        for (const c of v) if (c && typeof c.type === 'string') { c.parent = n; stack.push(c); }
      } else if (v && typeof v.type === 'string') { v.parent = n; stack.push(v); }
    }
  }
  return ast;
}

export function walk(node, visit) {
  const stack = [node];
  const keysOf = (n) => espree.VisitorKeys?.[n.type] || Object.keys(n).filter((k) => k !== 'parent');
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n.type !== 'string') continue;
    visit(n);
    const keys = keysOf(n);
    for (let i = keys.length - 1; i >= 0; i--) {
      const v = n[keys[i]];
      if (Array.isArray(v)) {
        for (let j = v.length - 1; j >= 0; j--) {
          if (v[j] && typeof v[j].type === 'string') stack.push(v[j]);
        }
      } else if (v && typeof v.type === 'string') {
        stack.push(v);
      }
    }
  }
}

// 剥掉 CallExpression 包装（Object.keys(...) / ...entries() 之外）后再看是不是对象字面量
export const unwrap = (n) => {
  while (n && n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.arguments.length &&
    n.callee.property.name !== 'entries' && n.callee.property.name !== 'keys') n = n.arguments[0];
  return n;
};
