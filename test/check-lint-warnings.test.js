// scripts/check-lint-warnings.mjs 单测：纯函数 + 注入假 lint 的 CLI 决策（不跑真实全仓 lint）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIRECTIVE_KEY, compareWithBaseline, main, summarizeLintResults } from '../scripts/check-lint-warnings.mjs';

// ESLint 结果的最小形状：errorCount / warningCount 与 messages 的严重级别保持一致。
const linted = (filePath, messages) => ({
  filePath,
  errorCount: messages.filter((m) => m.severity === 2).length,
  warningCount: messages.filter((m) => m.severity === 1).length,
  messages,
});
const warn = (ruleId) => ({ severity: 1, ruleId, line: 1, column: 1, message: `${ruleId} 报告` });
const fail = (ruleId, line = 1) => ({ severity: 2, ruleId, line, column: 1, message: `${ruleId} 报错` });
const lintOf = (results) => async () => results;

// 在系统临时目录里放一份基线文件，用例结束后清理；不碰仓库里的真实基线。
// baseline 为 null 表示基线缺失，为字符串表示按原样写入（构造损坏的 JSON）。
async function withBaseline(baseline, run) {
  const dir = mkdtempSync(join(tmpdir(), 'claw-lint-ratchet-'));
  const baselinePath = join(dir, 'baseline.json');
  try {
    if (baseline !== null) {
      writeFileSync(baselinePath, typeof baseline === 'string' ? baseline : JSON.stringify(baseline), 'utf8');
    }
    return await run(baselinePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function recorder() {
  const lines = { log: [], error: [] };
  return { lines, log: (line) => lines.log.push(line), error: (line) => lines.error.push(line) };
}

const NO_VAR = [linted('/repo/a.js', [warn('no-var')]), linted('/repo/b.js', [warn('no-var')])];

describe('summarizeLintResults', () => {
  it('错误计入总数；警告按规则计数，同规则跨文件累加', () => {
    const summary = summarizeLintResults([
      linted('/repo/a.js', [warn('no-var'), warn('no-var'), fail('no-undef')]),
      linted('/repo/b.js', [warn('no-empty')]),
    ]);
    assert.equal(summary.errors, 1);
    assert.deepEqual(summary.warnings, { 'no-empty': 1, 'no-var': 2 });
  });

  it('未生效的 eslint-disable 指令（ruleId 为 null）归入占位键', () => {
    const summary = summarizeLintResults([linted('/repo/a.js', [warn(null)])]);
    assert.deepEqual(summary.warnings, { [DIRECTIVE_KEY]: 1 });
  });
});

describe('compareWithBaseline', () => {
  it('各规则与基线持平：无超线、无减少', () => {
    assert.deepEqual(compareWithBaseline({ 'no-var': 2, 'no-empty': 0 }, { 'no-var': 2 }), { over: [], reduced: [] });
  });

  it('规则超过基线 → over；基线里没有的规则按 0 计', () => {
    const { over } = compareWithBaseline({ 'no-var': 1 }, { 'no-var': 2, 'no-debugger': 1 });
    assert.deepEqual(over, [
      { rule: 'no-debugger', baseline: 0, current: 1 },
      { rule: 'no-var', baseline: 1, current: 2 },
    ]);
  });

  it('规则低于基线（含降到 0）→ reduced', () => {
    const { reduced } = compareWithBaseline({ 'no-var': 5, 'no-empty': 3 }, { 'no-var': 2 });
    assert.deepEqual(reduced, [
      { rule: 'no-empty', baseline: 3, current: 0 },
      { rule: 'no-var', baseline: 5, current: 2 },
    ]);
  });

  it('总数持平但规则间此消彼长仍判超线（只看总数会漏掉的情况）', () => {
    const { over, reduced } = compareWithBaseline({ 'no-var': 3, 'no-empty': 1 }, { 'no-var': 1, 'no-empty': 3 });
    assert.deepEqual(over, [{ rule: 'no-empty', baseline: 1, current: 3 }]);
    assert.deepEqual(reduced, [{ rule: 'no-var', baseline: 3, current: 1 }]);
  });
});

// main 的断言只锁定使用者需要看清的内容——失败原因、哪条规则、基线数与当前数及其先后——
// 不锁定标点装饰；并检查副作用：失败时基线文件必须原样保留。
describe('main（注入假 lint 的 CLI 决策）', () => {
  it('各规则不超过基线 → exit 0，通过行给出当前总数与基线总数', () => withBaseline({ 'no-var': 2 }, async (baselinePath) => {
    const io = recorder();
    const code = await main({ argv: [], lint: lintOf(NO_VAR), baselinePath, ...io });
    assert.equal(code, 0);
    assert.deepEqual(io.lines.error, []);
    assert.match(io.lines.log.at(-1), /通过/);
    assert.match(io.lines.log.at(-1), /警告[^0-9]+2[^0-9]+基线[^0-9]+2/);
  }));

  it('规则超过基线 → exit 1，指出规则与前后数量，且不改基线', () => withBaseline({ 'no-var': 1 }, async (baselinePath) => {
    const io = recorder();
    const code = await main({ argv: [], lint: lintOf(NO_VAR), baselinePath, ...io });
    assert.equal(code, 1);
    assert.ok(io.lines.error.some((line) => /no-var[^0-9]+1[^0-9]+2/.test(line)));
    assert.equal(readFileSync(baselinePath, 'utf8'), JSON.stringify({ 'no-var': 1 }));
  }));

  it('基线里没有的规则出现警告 → exit 1，该规则基线按 0 计', () => withBaseline({}, async (baselinePath) => {
    const io = recorder();
    const code = await main({ argv: [], lint: lintOf(NO_VAR), baselinePath, ...io });
    assert.equal(code, 1);
    assert.ok(io.lines.error.some((line) => /no-var[^0-9]+0[^0-9]+2/.test(line)));
  }));

  it('存在错误 → exit 1 并列出位置；带 --update-baseline 也不写基线', () => withBaseline({ 'no-var': 1 }, async (baselinePath) => {
    const before = readFileSync(baselinePath, 'utf8');
    const io = recorder();
    const code = await main({ argv: ['--update-baseline'], lint: lintOf([linted('/repo/a.js', [fail('no-undef', 4)])]), baselinePath, ...io });
    assert.equal(code, 1);
    assert.ok(io.lines.error.some((line) => line.includes('a.js:4:1')));
    assert.equal(readFileSync(baselinePath, 'utf8'), before);
  }));

  it('--update-baseline：按规则名排序写出，exit 0', () => withBaseline(null, async (baselinePath) => {
    const io = recorder();
    const results = [linted('/repo/a.js', [warn('z-rule'), warn('a-rule')])];
    const code = await main({ argv: ['--update-baseline'], lint: lintOf(results), baselinePath, ...io });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(readFileSync(baselinePath, 'utf8')), { 'a-rule': 1, 'z-rule': 1 });
    assert.ok(io.lines.log.some((line) => line.includes('警告合计 2')));
  }));

  it('基线缺失且未要求更新 → exit 1，提示首次固化命令', () => withBaseline(null, async (baselinePath) => {
    const io = recorder();
    const code = await main({ argv: [], lint: lintOf(NO_VAR), baselinePath, ...io });
    assert.equal(code, 1);
    assert.ok(io.lines.error.some((line) => line.includes('基线文件缺失')));
    assert.equal(existsSync(baselinePath), false);
  }));

  it('基线内容损坏 → exit 1，--update-baseline 也不覆盖', () => withBaseline('{"no-var": -1}', async (baselinePath) => {
    const io = recorder();
    const code = await main({ argv: ['--update-baseline'], lint: lintOf(NO_VAR), baselinePath, ...io });
    assert.equal(code, 1);
    assert.ok(io.lines.error.some((line) => line.includes('基线文件不可用')));
    assert.equal(readFileSync(baselinePath, 'utf8'), '{"no-var": -1}');
  }));

  it('没有扫描到任何文件 → exit 1（ignores 误配时不能静默放行）', () => withBaseline({}, async (baselinePath) => {
    const io = recorder();
    const code = await main({ argv: [], lint: lintOf([]), baselinePath, ...io });
    assert.equal(code, 1);
    assert.ok(io.lines.error.some((line) => line.includes('没有扫描到任何文件')));
  }));

  it('警告低于基线 → exit 0，并提示修剪基线', () => withBaseline({ 'no-var': 5 }, async (baselinePath) => {
    const io = recorder();
    const code = await main({ argv: [], lint: lintOf(NO_VAR), baselinePath, ...io });
    assert.equal(code, 0);
    assert.ok(io.lines.log.some((line) => /no-var[^0-9]+5[^0-9]+2/.test(line)));
    assert.ok(io.lines.log.some((line) => line.includes('--update-baseline')));
  }));
});
