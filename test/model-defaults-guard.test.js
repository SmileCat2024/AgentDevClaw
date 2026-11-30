/**
 * 模型默认值守卫：compressRatio / contextLength 的默认值只在一处定义。
 *
 * 背景：`compressRatio` 默认 80、`contextLength` 默认 200000 曾手写散落在服务端、
 * 前端与 local-features 十余处；改默认值要逐处找，漏一处就出现两个口径。收敛结果：
 *   - 权威：server/shared/constants.js 的 DEFAULT_COMPRESS_RATIO / DEFAULT_CONTEXT_LENGTH。
 *   - 服务端与脚本直接 import 权威常量。
 *   - 浏览器（public/src）不能 import server/：public/src/modules/model-defaults.js
 *     保留一处镜像。
 *   - local-features(TS) 不反向引用 server/（服务端自身加载 local-features/dist，
 *     反向引用会形成跨层环）：local-features/context-guard/src/index.ts 保留一处镜像。
 *
 * 本文件钉住三件事：
 *   1. 两处镜像与权威常量相等——改一处不改另一处即失败。
 *   2. 非测试源码里，允许清单之外不得再出现这两个字段的手写默认值。
 *   3. 扫描器自身有效：对违规写法必须命中、对合法写法不得误报，并对真实源码做
 *      一次变异验证（把常量换回字面量必须被抓到）。
 *
 * 识别规则（去注释后匹配）：
 *   - 同行同现：一行里既有字段名（compress…ratio / context…length，大小写不敏感，
 *     含 HTML id 的连字符写法）又有对应字面量。字符串保留参与匹配，所以拼接出来的
 *     `placeholder="80"` 这类写法也看得见。
 *   - 跨行属性：`compressRatio:` 换行后紧跟字面量。
 *   - 函数体：函数名含字段名（如 getSessionCompressRatio）时，函数体内不得出现
 *     裸字面量（字符串内容不计）。这一条针对 `return 80;` 这类经别名回落、同行规则
 *     看不见的写法。
 *
 * 已知盲区（有意不处理，不追求完备）：
 *   - 经中间变量改名的字面量（`const d = 80; cr ?? d`）不在识别范围。
 *   - 不解析正则字面量：正则里的引号或 `//` 可能干扰注释 / 字符串识别。
 * 命中后优先改写法或改用常量；确需豁免的文件才进 ALLOWLIST，并写明理由。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 规则与范围 ──────────────────────────────────────────────────────

const RULES = [
  { field: 'compressRatio', name: /compress[\w-]*ratio/i, literal: /\b80\b/, literalSource: '80' },
  { field: 'contextLength', name: /context[\w-]*length/i, literal: /\b(?:200000|200_000|2e5)\b/, literalSource: '(?:200000|200_000|2e5)' },
];

/** 产品源码所在目录（相对仓库根）；测试、构建产物、依赖目录在遍历时跳过。 */
const SCAN_ROOTS = ['server', 'scripts', 'bin', 'public/src', 'local-features', 'prebuilt-agents', 'features'];
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', 'test', 'tests', '__tests__', 'fixtures', '__fixtures__', 'vendor']);

/** 允许出现字面量的文件，且只允许「常量定义」这一种形态；其余写法照常判违规。 */
const ALLOWLIST = [
  { file: 'server/shared/constants.js', form: /^export const DEFAULT_(?:COMPRESS_RATIO|CONTEXT_LENGTH) = \d+;$/, reason: '权威定义' },
  { file: 'public/src/modules/model-defaults.js', form: /^export const DEFAULT_(?:COMPRESS_RATIO|CONTEXT_LENGTH) = \d+;$/, reason: '浏览器侧镜像' },
  { file: 'local-features/context-guard/src/index.ts', form: /^const DEFAULT_COMPRESS_RATIO = \d+;$/, reason: 'local-features 侧镜像' },
];

const KEYWORDS_BEFORE_PAREN = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return']);

// ── 源码遍历 ────────────────────────────────────────────────────────

function isSkippedDir(name) {
  return SKIP_DIR_NAMES.has(name) || name.startsWith('.') || name.endsWith('-dist');
}

function isSourceFile(name) {
  if (name.endsWith('.d.ts') || name.endsWith('.min.js')) return false;
  return /\.(?:[cm]?js|ts)$/.test(name);
}

function listSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!isSkippedDir(entry.name)) listSourceFiles(full, out);
    } else if (entry.isFile() && isSourceFile(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// ── 注释 / 字符串遮蔽 ───────────────────────────────────────────────

/**
 * 把注释替换成等长空白（行号不变）。默认保留字符串与模板字面量——HTML 拼接串里的
 * `placeholder="80"` 只有保留字符串时才看得见；dropStrings 模式连字符串内容一并
 * 遮蔽，供函数体规则使用。模板表达式 `${ … }` 内部始终按代码处理。
 */
function maskSource(source, { dropStrings = false } = {}) {
  const out = source.split('');
  const blank = (index, fallback = ' ') => {
    out[index] = source[index] === '\n' ? '\n' : fallback;
  };
  // 栈顶是当前模式：'code' | 'str' | 'tpl'；模板表达式内部回到 code，并用自己的花括号深度计数。
  const modes = [{ mode: 'code', braceDepth: 0 }];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    const top = modes[modes.length - 1];
    if (top.mode === 'code') {
      // 正则字面量里的转义（如 :\/\/）：跳过，避免把 \/ 后的 / 误判成行注释起点。
      if (ch === '\\' && next !== undefined) { i += 2; continue; }
      if (ch === '/' && next === '/') {
        while (i < source.length && source[i] !== '\n') { blank(i); i++; }
        continue;
      }
      if (ch === '/' && next === '*') {
        blank(i); blank(i + 1); i += 2;
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) { blank(i); i++; }
        if (i < source.length) { blank(i); blank(i + 1); i += 2; }
        continue;
      }
      if (ch === "'" || ch === '"') {
        modes.push({ mode: 'str', quote: ch });
        if (dropStrings) blank(i);
        i++;
        continue;
      }
      if (ch === '`') {
        modes.push({ mode: 'tpl' });
        if (dropStrings) blank(i);
        i++;
        continue;
      }
      if (ch === '{') { top.braceDepth++; i++; continue; }
      if (ch === '}') {
        if (top.braceDepth > 0) { top.braceDepth--; i++; continue; }
        if (modes.length > 1) { // 模板表达式的收尾大括号
          modes.pop();
          if (dropStrings) blank(i);
          i++;
          continue;
        }
      }
      i++;
      continue;
    }
    if (dropStrings) blank(i);
    if (ch === '\\') {
      if (dropStrings && next !== undefined) blank(i + 1);
      i += 2;
      continue;
    }
    if (top.mode === 'str') {
      if (ch === top.quote || ch === '\n') { modes.pop(); i++; continue; }
      i++;
      continue;
    }
    // 模板字面量
    if (ch === '`') { modes.pop(); i++; continue; }
    if (ch === '$' && next === '{') {
      if (dropStrings) blank(i + 1);
      modes.push({ mode: 'code', braceDepth: 0 });
      i += 2;
      continue;
    }
    i++;
  }
  return out.join('');
}

// ── 函数体定位 ──────────────────────────────────────────────────────

const FUNCTION_DECLS = [
  // function foo(
  /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g,
  // const foo = () => / async (…) => / function (…) =>
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\((?:[^()]|\([^()]*\))*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g,
  // 类方法 / 对象简写方法（可带 TS 修饰符与返回类型）
  /(^|\n)[ \t]*(?:(?:public|private|protected|static|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{;\n]+)?\{/g,
];

function findClosing(code, openIndex, open, close) {
  let depth = 0;
  for (let i = openIndex; i < code.length; i++) {
    if (code[i] === open) depth++;
    else if (code[i] === close && --depth === 0) return i;
  }
  return -1;
}

/** 在已去注释、去字符串的源码里，找出函数名匹配 namePattern 的函数体区间。 */
function* iterateFunctionBodies(code, namePattern) {
  for (const decl of FUNCTION_DECLS) {
    decl.lastIndex = 0;
    let match;
    while ((match = decl.exec(code))) {
      const name = match[2] ?? match[1];
      if (!name || KEYWORDS_BEFORE_PAREN.has(name) || !namePattern.test(name)) continue;
      let bodyStart = -1;
      if (decl === FUNCTION_DECLS[0]) {
        const paramsEnd = findClosing(code, match.index + match[0].length - 1, '(', ')');
        if (paramsEnd !== -1) bodyStart = code.indexOf('{', paramsEnd);
      } else if (decl === FUNCTION_DECLS[1]) {
        const rest = code.slice(match.index + match[0].length);
        bodyStart = /^\s*\{/.test(rest) ? match.index + match[0].length + rest.match(/^\s*/)[0].length : -1;
      } else {
        bodyStart = match.index + match[0].length - 1;
      }
      if (bodyStart === -1) continue;
      const bodyEnd = findClosing(code, bodyStart, '{', '}');
      if (bodyEnd !== -1) yield { name, bodyStart, bodyEnd };
    }
  }
}

// ── 违规判定 ────────────────────────────────────────────────────────

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * @param {string} source 文件原文
 * @param {string} relPath 相对仓库根的路径（正斜杠），用于对照允许清单
 * @returns {Array<{line: number, text: string, field: string}>}
 */
export function findViolations(source, relPath) {
  const code = maskSource(source);
  const codeNoStrings = maskSource(source, { dropStrings: true });
  const found = [];

  for (const rule of RULES) {
    // 同行同现
    const lines = code.split('\n');
    for (let n = 0; n < lines.length; n++) {
      if (rule.name.test(lines[n]) && rule.literal.test(lines[n])) {
        found.push({ line: n + 1, text: lines[n].trim(), field: rule.field, kind: 'inline' });
      }
    }
    // 跨行属性
    const acrossLines = new RegExp(`${rule.name.source}\\s*:\\s*\\n\\s*${rule.literalSource}`, 'gi');
    for (const match of code.matchAll(acrossLines)) {
      found.push({ line: lineOf(code, match.index), text: match[0].trim(), field: rule.field, kind: 'inline' });
    }
    // 函数体内裸字面量
    for (const fn of iterateFunctionBodies(codeNoStrings, rule.name)) {
      const body = codeNoStrings.slice(fn.bodyStart, fn.bodyEnd);
      for (const match of body.matchAll(new RegExp(rule.literal.source, 'g'))) {
        found.push({
          line: lineOf(codeNoStrings, fn.bodyStart + match.index),
          text: `${fn.name}() 函数体内出现 ${match[0]}`,
          field: rule.field,
          kind: 'function-body',
        });
      }
    }
  }

  return found.filter((violation) => {
    const entry = ALLOWLIST.find((item) => item.file === relPath);
    const tolerated = entry && violation.kind === 'inline' && entry.form.test(violation.text);
    return !tolerated;
  });
}

function describeViolation(relPath, violation) {
  const hint = violation.kind === 'function-body'
    ? '改用常量'
    : violation.field === 'compressRatio' ? '改用 DEFAULT_COMPRESS_RATIO' : '改用 DEFAULT_CONTEXT_LENGTH';
  return `${relPath}:${violation.line}: [${violation.field}] ${violation.text}  ← ${hint}`;
}

// ── 测试 ────────────────────────────────────────────────────────────

describe('模型默认值守卫', () => {
  it('两处镜像与权威常量相等', async () => {
    const authority = await import('../server/shared/constants.js');
    const browser = await import('../public/src/modules/model-defaults.js');
    assert.equal(browser.DEFAULT_COMPRESS_RATIO, authority.DEFAULT_COMPRESS_RATIO, '浏览器侧镜像与权威不等');
    assert.equal(browser.DEFAULT_CONTEXT_LENGTH, authority.DEFAULT_CONTEXT_LENGTH, '浏览器侧镜像与权威不等');
    // 镜像模块只承载这两个默认值：它在允许清单里，不能借它藏别的字面量。
    assert.deepEqual(Object.keys(browser).sort(), ['DEFAULT_COMPRESS_RATIO', 'DEFAULT_CONTEXT_LENGTH']);

    const tsSource = readFileSync(path.join(PROJECT_ROOT, 'local-features/context-guard/src/index.ts'), 'utf8');
    const tsMirror = /const DEFAULT_COMPRESS_RATIO = (\d+);/.exec(tsSource);
    assert.ok(tsMirror, 'local-features/context-guard/src/index.ts 应保留一处 DEFAULT_COMPRESS_RATIO 镜像');
    assert.equal(Number(tsMirror[1]), authority.DEFAULT_COMPRESS_RATIO, 'local-features 侧镜像与权威不等');
  });

  it('允许清单之外不再出现手写默认值', () => {
    const files = SCAN_ROOTS.flatMap((root) => listSourceFiles(path.join(PROJECT_ROOT, root)));
    assert.ok(files.length > 500, `扫描范围异常：只找到 ${files.length} 个源文件`);
    const mentionsField = new RegExp(RULES.map((rule) => rule.name.source).join('|'), 'i');
    const mentionsLiteral = new RegExp(RULES.map((rule) => rule.literalSource).join('|'));

    const hits = [];
    for (const file of files) {
      const raw = readFileSync(file, 'utf8');
      if (!mentionsField.test(raw) || !mentionsLiteral.test(raw)) continue;
      const rel = path.relative(PROJECT_ROOT, file).replaceAll('\\', '/');
      for (const violation of findViolations(raw, rel)) hits.push(describeViolation(rel, violation));
    }
    assert.deepEqual(hits, [], [
      'compressRatio / contextLength 的默认值只能来自 DEFAULT_COMPRESS_RATIO / DEFAULT_CONTEXT_LENGTH：',
      '服务端与脚本 import server/shared/constants.js，前端 import public/src/modules/model-defaults.js。',
      ...hits,
    ].join('\n'));
  });

  it('允许清单只放行常量定义这一种形态', () => {
    const cases = [
      ['server/shared/constants.js', 'export const DEFAULT_COMPRESS_RATIO = 80;', false],
      ['server/shared/constants.js', 'export const DEFAULT_CONTEXT_LENGTH = 200000;', false],
      ['server/shared/constants.js', 'const UI_WIDTH = { compressRatio: 80 };', true],
      ['public/src/modules/model-defaults.js', 'export const DEFAULT_CONTEXT_LENGTH = 200000;', false],
      ['public/src/modules/model-defaults.js', 'const preset = { compressRatio: 80 };', true],
      ['local-features/context-guard/src/index.ts', 'const DEFAULT_COMPRESS_RATIO = 80;', false],
      ['local-features/context-guard/src/index.ts', 'const DEFAULT_CONTEXT_LENGTH = 200000;', true],
      ['local-features/context-guard/src/index.ts', 'function getCompressRatio() { return 80; }', true],
    ];
    for (const [relPath, source, shouldFlag] of cases) {
      assert.equal(findViolations(source, relPath).length > 0, shouldFlag, `${relPath}: ${source}`);
    }
  });

  it('扫描器自检：违规写法必须命中', () => {
    const mustFlag = [
      ['对象属性', 'const a = { compressRatio: 80 };'],
      ['空值合并', 'compressRatio: x ?? 80'],
      ['或运算回落', 'compressRatio: x || 80'],
      ['三元回落', 'let cr = ok ? d.compressRatio : 80;'],
      ['行尾注释旁边的真实字面量', 'compressRatio: 80, // default'],
      ['跨行对象属性', 'const a = {\n  compressRatio:\n    80,\n};'],
      ['别名 return（函数体规则）', 'function getSessionCompressRatio(s) {\n  const cr = s?.x;\n  return 80;\n}'],
      ['箭头函数体（函数体规则）', 'const getCompressRatio = (s) => {\n  return 80;\n};'],
      ['HTML 输入框的回落与占位', '\'<input id="settings-preset-compress-ratio" value="\' + (p.compressRatio ?? 80) + \'" placeholder="80">\','],
      ['模板字符串里的回落', 'label = `${compressRatio ?? 80}`;'],
      ['上下文长度或运算回落', 'contextLength: x || 200000'],
      ['上下文长度下划线写法', 'contextLength: x ?? 200_000'],
      ['上下文长度别名 return', 'function getSessionContextLength(s) {\n  return 2e5;\n}'],
      ['TS 非空回落', 'const cr = Number(compressRatio ?? 80);'],
    ];
    for (const [label, source] of mustFlag) {
      assert.notDeepEqual(findViolations(source, 'probe.js'), [], `未命中：${label}`);
    }
  });

  it('扫描器自检：合法写法不得误报', () => {
    const clean = [
      ['引用常量', 'compressRatio: x ?? DEFAULT_COMPRESS_RATIO'],
      ['import 常量', "import { DEFAULT_COMPRESS_RATIO } from './model-defaults.js';"],
      ['纯注释', '// compressRatio: 80\n/* contextLength: 200000 */'],
      ['说明文字里的比例', "const hint = 'compression falls short: above 80% keeps the summary only';"],
      ['与这两个字段无关的数字', 'const box = { width: 80, height: 200000 };'],
      ['字段存在但值来自变量', 'compressRatio: cr, contextLength: cl'],
      ['函数体内字符串里的数字', 'function renderCompressRatio() {\n  return \'<i style="width:80%"></i>\';\n}'],
      ['名字相近但不是这两个字段的函数', 'function compressDelta() {\n  return 80;\n}'],
    ];
    for (const [label, source] of clean) {
      assert.deepEqual(findViolations(source, 'probe.js'), [], `误报：${label}`);
    }
  });

  it('对真实源码的变异验证：把常量换回字面量必须被抓到', () => {
    // 锚点必须落在「使用点」上。只写常量名时首次命中的往往是 import 语句，改坏 import
    // 不是一种会发生的回退写法，扫描器不报是对的。
    const mutations = [
      ['server/routes/session-reconcile.js', 'compressRatio: DEFAULT_COMPRESS_RATIO', 'compressRatio: 80'],
      ['server/routes/session-helpers-pure.js', 'fallbackModelInfo.compressRatio || DEFAULT_COMPRESS_RATIO', 'fallbackModelInfo.compressRatio || 80'],
      ['server/remote-claw/embedded-connector.js', '? session.compressRatio : DEFAULT_COMPRESS_RATIO', '? session.compressRatio : 80'],
      ['server/zen-helpers.js', 'contextLength: DEFAULT_CONTEXT_LENGTH', 'contextLength: 200000'],
      ['public/src/modules/session-ui.js', 'return DEFAULT_COMPRESS_RATIO;', 'return 80;'],
      ['public/src/modules/chat-context-bar.js', 'd.compressRatio : DEFAULT_COMPRESS_RATIO', 'd.compressRatio : 80'],
      ['public/src/modules/model-settings.js', '?? DEFAULT_COMPRESS_RATIO', '?? 80'],
      ['local-features/context-guard/src/index.ts', 'compressRatio ?? DEFAULT_COMPRESS_RATIO', 'compressRatio ?? 80'],
    ];
    for (const [relPath, anchor, literal] of mutations) {
      const source = readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
      assert.ok(source.includes(anchor), `${relPath}: 变异锚点不存在（${anchor}），源码已变，需同步变异夹具`);
      assert.deepEqual(findViolations(source, relPath), [], `${relPath}: 未变异的源码应当干净`);
      const mutated = source.replace(anchor, literal);
      assert.notDeepEqual(findViolations(mutated, relPath), [], `${relPath}: 变异后应被抓到`);
    }
  });
});
