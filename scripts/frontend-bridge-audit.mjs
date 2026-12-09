// 前端桥键审计：统计 KernelState 兼容桥的注册面与生产消费面，并重新生成 ESM 收敛清单。
//
// 用途
//   这是 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md（下称「清单」）的
//   生成器。清单里的每个数字都来自这里的静态扫描，改口径等于改清单。
//
// 用法（入口固定为一条）
//   node scripts/frontend-bridge-audit.mjs summary   [--audit <json>]
//   node scripts/frontend-bridge-audit.mjs inventory [--out <md>] [--snapshot <sha>] [--audit <json>]
//   node scripts/frontend-bridge-audit.mjs scan      [--out <json>]
//
//   summary    打印摘要数字（桥键总数、零引用、调用关系与判环、测试替身等），输出到 stdout。
//   inventory  重新生成清单 markdown。--out 指定输出路径，缺省覆盖仓库里的清单；
//              --snapshot 指定文头标注的快照提交号，缺省取当前 HEAD 的前 8 位。
//   scan       只写出中间审计 JSON（路径见 --out），调试口径时用。
//
//   --audit <json>  复用已有的审计 JSON，跳过重新扫描。中间 JSON 默认写系统临时目录，
//                   不落在仓库里；--audit 与 scan 的 --out 都按此约定。
//
// 输出
//   summary  → stdout（console，符合 AGENT.md「统一日志契约」中 scripts/ 的约定）
//   inventory → 文件；--out 缺省为 docs/plans/2026-12-08-frontend-esm-convergence-inventory.md
//   scan     → 文件；--out 缺省为临时目录下的 frontend-bridge-audit.json
//
// 口径
//   桥键、一处引用、零引用、循环安全等定义见清单文头「口径」段与计划书
//   docs/plans/2026-11-18-frontend-esm-convergence-remaining.md 的「度量方法与口径」一节。
//   这里不做额外判定，只按那套口径统计。
//
// 依赖
//   espree 与 eslint-scope 不是 package.json 的直接依赖，随 ESLint 安装（node_modules/ 下
//   由 eslint 带入）；本脚本按仓库根解析它们，与 eslint.config.js 用同一份。
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './frontend-bridge/repo.mjs';
import { scan } from './frontend-bridge/scan.mjs';
import { buildModel } from './frontend-bridge/model.mjs';
import { summaryLines } from './frontend-bridge/report-summary.mjs';
import { renderInventory, currentSnapshot, INVENTORY_PATH } from './frontend-bridge/report-inventory.mjs';

const USAGE = `用法:
  node scripts/frontend-bridge-audit.mjs summary   [--audit <json>]
  node scripts/frontend-bridge-audit.mjs inventory [--out <md>] [--snapshot <sha>] [--audit <json>]
  node scripts/frontend-bridge-audit.mjs scan      [--out <json>]`;

// 每个子命令只接受用得到的参数：其余一律报用法错误，避免传了却被静默忽略
const COMMAND_FLAGS = new Map([
  ['summary', new Set(['--audit'])],
  ['inventory', new Set(['--out', '--snapshot', '--audit'])],
  ['scan', new Set(['--out'])],
]);

function usageError(message) {
  console.error(message ? `${message}\n${USAGE}` : USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command) usageError();
  const allowed = COMMAND_FLAGS.get(command);
  if (!allowed) usageError(`未知子命令: ${command}`);
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!allowed.has(arg)) usageError(`${command} 不接受参数: ${arg}`);
    const value = rest[i + 1];
    if (value === undefined) usageError(`${arg} 缺少取值`);
    flags[arg.slice(2)] = value;
    i++;
  }
  return { command, flags };
}

const defaultAuditPath = () => path.join(tmpdir(), 'frontend-bridge-audit.json');
const resolveOut = (p) => (path.isAbsolute(p) ? p : path.resolve(REPO_ROOT, p));

function loadAudit(flags) {
  if (!flags.audit) return scan();
  return JSON.parse(readFileSync(resolveOut(flags.audit), 'utf8'));
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === 'scan') {
    const out = resolveOut(flags.out || defaultAuditPath());
    const audit = scan();
    writeFileSync(out, JSON.stringify(audit));
    console.log(`audit written: ${out}`);
    return;
  }
  if (command === 'summary') {
    const audit = loadAudit(flags);
    for (const line of summaryLines(audit, buildModel(audit))) console.log(line);
    return;
  }
  if (command === 'inventory') {
    const audit = loadAudit(flags);
    const out = resolveOut(flags.out || INVENTORY_PATH);
    const md = renderInventory(audit, buildModel(audit), flags.snapshot || currentSnapshot());
    writeFileSync(out, md);
    console.log(`inventory written: ${out} (${md.split('\n').length} lines)`);
    return;
  }
  usageError(`未知子命令: ${command}`);
}

main();
