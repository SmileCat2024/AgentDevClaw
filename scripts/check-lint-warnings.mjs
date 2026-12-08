#!/usr/bin/env node
// Lint 警告棘轮门禁（ratchet 模式，与 check-import-cycles.mjs / check-frontend-globals.mjs 同构）：
// 按 eslint.config.js 跑全仓 ESLint，错误必须为 0；警告按规则分别与 .lint-warnings-baseline.json
// 对比，任一规则的警告数超过基线（含基线里没有的规则）→ exit 1。
//
// 按规则封顶而不是只看总数：总数不变可以是「清掉一批 no-var、同时新进一批 no-empty」换出来的，
// 逐规则比较才保证每一类存量只减不增。
//
// 不挂 pretest（有意为之：全仓 lint 较慢），提交前或评审时手动运行。日常看报错细节用
// npm run lint（只报告、不拦截），两者共用同一份 eslint.config.js。
//
// 用法：
//   node scripts/check-lint-warnings.mjs                  检查（错误 > 0 或任一规则超基线 → exit 1）
//   node scripts/check-lint-warnings.mjs --update-baseline   显式固化/修剪基线（存在错误时拒绝）
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { relative, resolve, sep } from 'path';
import { pathToFileURL } from 'url';

export const projectRoot = resolve(import.meta.dirname, '..');
export const BASELINE_PATH = resolve(projectRoot, '.lint-warnings-baseline.json');

/** 未生效的 eslint-disable 指令在 ESLint 结果里 ruleId 为 null，基线中用这个键占位。 */
export const DIRECTIVE_KEY = '(unused-directive)';

const TAG = '[check-lint-warnings]';
const EOL = String.fromCharCode(10);
// 报错明细最多列这么多条，其余折叠成计数，避免刷屏。
const MAX_LISTED = 20;

// ── 纯函数（test/check-lint-warnings.test.js 直接复用） ─────────────────

/**
 * 把 ESLint 结果汇总为错误总数与按规则计数的警告数。没有警告的规则不占位。
 */
export function summarizeLintResults(results) {
  let errors = 0;
  const warnings = {};
  for (const result of results) {
    errors += result.errorCount;
    for (const message of result.messages) {
      if (message.severity !== 1) continue;
      const rule = message.ruleId ?? DIRECTIVE_KEY;
      warnings[rule] = (warnings[rule] ?? 0) + 1;
    }
  }
  return { errors, warnings };
}

/**
 * 对比基线与当前各规则的警告数。基线里没有的规则按 0 计：新规则一旦出现警告即超线。
 * 返回 { over, reduced }，每项为 { rule, baseline, current }，按规则名排序。
 */
export function compareWithBaseline(baseline, current) {
  const rules = [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort();
  const over = [];
  const reduced = [];
  for (const rule of rules) {
    const base = baseline[rule] ?? 0;
    const now = current[rule] ?? 0;
    if (now > base) over.push({ rule, baseline: base, current: now });
    else if (now < base) reduced.push({ rule, baseline: base, current: now });
  }
  return { over, reduced };
}

const totalOf = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);
const shortPath = (file) => relative(projectRoot, file).split(sep).join('/');

function listProblems(results, severity) {
  const out = [];
  for (const result of results) {
    for (const message of result.messages) {
      if (message.severity !== severity) continue;
      out.push({
        where: `${shortPath(result.filePath)}:${message.line}:${message.column}`,
        text: message.message,
        rule: message.ruleId ?? DIRECTIVE_KEY,
      });
    }
  }
  return out;
}

function readBaseline(baselinePath) {
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const shapeOk = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    && Object.values(parsed).every((count) => Number.isInteger(count) && count >= 0);
  if (!shapeOk) throw new Error('每个规则的警告数必须是非负整数');
  return parsed;
}

/** 真实全仓 lint。eslint 延迟导入：单测只覆盖纯函数与 CLI 决策，不该为加载 ESLint 付启动成本。 */
async function runLint() {
  const { ESLint } = await import('eslint');
  const eslint = new ESLint({ cwd: projectRoot });
  return eslint.lintFiles(['.']);
}

// ── CLI（import 本模块复用纯函数时不会触发） ────────────────────────────

/**
 * CLI 主流程，返回退出码（0 通过 / 1 失败）。lint、baselinePath 与输出流可注入：
 * 单测用假 lint 结果覆盖各分支，不跑真实的全仓 lint。
 */
export async function main({
  argv = process.argv,
  lint = runLint,
  baselinePath = BASELINE_PATH,
  log = console.log,
  error = console.error,
} = {}) {
  const updateBaseline = argv.includes('--update-baseline');
  const results = await lint();
  if (results.length === 0) {
    error(`${TAG} 没有扫描到任何文件：检查 eslint.config.js 的 ignores 是否把全部文件排除了。`);
    return 1;
  }

  const { errors, warnings } = summarizeLintResults(results);
  const warningTotal = totalOf(warnings);
  const baselineName = shortPath(baselinePath);

  if (errors > 0) {
    error(`${TAG} 存在 ${errors} 个错误（错误必须为 0，先修复再过门禁）：`);
    for (const problem of listProblems(results, 2).slice(0, MAX_LISTED)) {
      error(`  ${problem.where}  ${problem.text}  (${problem.rule})`);
    }
    if (errors > MAX_LISTED) error(`  …共 ${errors} 项`);
    return 1;
  }

  let baseline = {};
  if (existsSync(baselinePath)) {
    try {
      baseline = readBaseline(baselinePath);
    } catch (err) {
      error(`${TAG} 基线文件不可用：${baselineName}（${err.message}）。`);
      error(`删除该文件后运行 npm run check:lint -- --update-baseline 重新生成。`);
      return 1;
    }
  } else if (!updateBaseline) {
    error(`${TAG} 基线文件缺失：${baselineName}`);
    error('首次使用请运行 npm run check:lint -- --update-baseline');
    return 1;
  }

  if (updateBaseline) {
    const next = Object.fromEntries(Object.keys(warnings).sort().map((rule) => [rule, warnings[rule]]));
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}${EOL}`, 'utf8');
    log(`${TAG} 基线已更新：${Object.keys(next).length} 个规则，警告合计 ${warningTotal}。`);
    log(`${TAG} 下次检查起，任一规则的警告数超过该水位将直接报错。`);
    return 0;
  }

  const { over, reduced } = compareWithBaseline(baseline, warnings);
  if (over.length > 0) {
    error(`${TAG} 警告数超过基线（禁止）：每一类存量警告只减不增。`);
    error('确属必要请显式运行 npm run check:lint -- --update-baseline，并在提交说明中写明理由。');
    for (const { rule, baseline: base, current } of over) error(`  +${rule}  ${base} → ${current}`);
    return 1;
  }
  if (reduced.length > 0) {
    log(`${TAG} ${reduced.length} 个规则的警告数低于基线（好趋势），建议 --update-baseline 修剪基线：`);
    for (const { rule, baseline: base, current } of reduced) log(`  -${rule}  ${base} → ${current}`);
  }
  log(`${TAG} 通过：${results.length} 个文件，错误 0，警告 ${warningTotal}（基线 ${totalOf(baseline)}），无规则超线。`);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) process.exit(await main());
