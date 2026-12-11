/**
 * T007 真实本地运行链：coder successor 的提示词、工具没有退回 main。
 *
 * 既有测试（agent-lifecycle.test.js）覆盖的是「投影」层——coder 会话的
 * 侧栏投影条目与子进程路由；本文件覆盖「装配」层：真实 import 两个 APP
 * 的生产 agent 模块（coder APP 直载 coder/agent.js，ADR-0025）、真实实例化
 * Agent 类、strict 初始化全部 feature、渲染真实系统提示词、读回真实
 * 工具表。子进程 probe（fixtures/t007-coder-assembly-probe.mjs）HOME
 * 隔离，不触碰真实用户数据目录。
 *
 * 断言三层：
 * 1. APP 装配：coder APP → CoderAgent；编程小助手 APP → ProgrammingHelperAgent；
 * 2. 提示词：coder 提示词含 coder 身份标记、不含 main 身份标记（互斥，
 *    防止装配退回 main 时两个标记同时出现或互换）；
 * 3. 工具：coder 不装配 ask_user_choice 或 MCP；两侧均不装配旧交互页面工具，
 *    coder 保留专属的 tickets_flow_skill——
 *    两侧工具集存在真实差异即证明装配没有共用同一实例。
 *
 * 竞态/时序：spawn 子进程 + 120s 硬超时兜底（probe 实测 <2s；超时视为
 * 装配挂起，确定性失败而非 sleep 猜测）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE_PATH = path.join(REPO_ROOT, 'test', 'fixtures', 't007-coder-assembly-probe.mjs');

function runProbe() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROBE_PATH], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`probe timeout (120s): assembly hung\nstderr:\n${stderr.slice(-4000)}`));
    }, 120_000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`probe exited ${code}\nstderr:\n${stderr.slice(-4000)}`));
        return;
      }
      // stdout 只应有一行 JSON（probe 纪律）；框架日志走 stderr
      const lastLine = stdout.trim().split('\n').pop();
      try {
        resolve(JSON.parse(lastLine));
      } catch (err) {
        reject(new Error(`probe output not JSON: ${err.message}\nstdout:\n${stdout.slice(-2000)}`));
      }
    });
  });
}

describe('T007 真实运行链：coder 身份装配（提示词 + 工具未退回 main）', () => {
  let assembly;

  describe('probe 结果（真实 import + 真实实例化 + strict 装配）', { timeout: 130_000 }, () => {
    it('两个 APP 各自装配自己的 Agent 类（无 sessionType 分派）', async () => {
      assembly = await runProbe();
      assert.equal(assembly.coder.className, 'CoderAgent', 'coder 会话装配 CoderAgent');
      assert.equal(assembly.main.className, 'ProgrammingHelperAgent', 'main 会话装配 ProgrammingHelperAgent');
      assert.notEqual(assembly.coder.className, assembly.main.className);
    });

    it('提示词：coder 与 main 身份标记互斥（装配未退回 main）', async () => {
      const { coder, main } = assembly || (assembly = await runProbe());
      assert.equal(coder.hasCoderPrompt, true, 'coder 提示词含 coder 身份标记');
      assert.equal(coder.hasMainPrompt, false, 'coder 提示词不含 main 身份标记（未退回）');
      assert.equal(main.hasMainPrompt, true, 'main 提示词含 main 身份标记');
      assert.equal(main.hasCoderPrompt, false, 'main 提示词不含 coder 身份标记');
      assert.notEqual(coder.promptLen, main.promptLen, '两套提示词真实不同（非同一模板）');
    });

    it('工具集：coder 不含 main 交互工具，且保留 coder 专属构建流程工具', async () => {
      const { coder, main } = assembly || (assembly = await runProbe());
      const coderTools = new Set(coder.tools);
      const mainTools = main.tools; // 数组（保留顺序供 filter）
      const mainToolSet = new Set(mainTools);

      assert.ok(mainToolSet.has('ask_user_choice'), 'main 保留真实用户选择入口');
      assert.ok(!coderTools.has('ask_user_choice'), 'coder 无人值守，不等待用户选择');
      for (const toolNames of [mainTools, coder.tools]) {
        assert.deepEqual(toolNames.filter((name) => name.startsWith('ui_surface_')), [], '旧交互页面工具已下线');
      }
      // MCP：coder 刻意不挂 MCPFeature（无人值守），无论环境如何都成立。
      // main 侧挂载 MCPFeature，但 mcp_* 工具需真实 MCP server 配置才注册，
      // probe HOME 隔离环境没有，故不对 main 做环境依赖的硬断言。
      const mcpInCoder = coder.tools.filter((n) => n.startsWith('mcp_'));
      assert.equal(mcpInCoder.length, 0, 'coder 不装配 MCP 工具');

      // coder 专属：tickets-build-flow 构建流程规范（implement / tdd / code-review）
      assert.ok(coderTools.has('tickets_flow_skill'), 'coder 装配 tickets_flow_skill');
      assert.ok(!mainToolSet.has('tickets_flow_skill'), 'main 不装配 tickets_flow_skill');

      // 执行类工具链共享底座：两侧都有核心读写/命令工具
      for (const name of ['read', 'write', 'edit', 'bash', 'glob', 'grep']) {
        assert.ok(coderTools.has(name) && mainToolSet.has(name), `共享底座工具 ${name} 两侧齐备`);
      }
    });
  });
});
