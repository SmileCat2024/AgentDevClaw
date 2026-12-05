/**
 * coder 领域 shell 测试 — 动词表 + threads adapter（ticket 034）
 *
 * 覆盖工单验收要点：
 * - 动词表声明齐备（含接续恢复 resume-rotation），advance / resume 不入表且 unknown_verb 报文附结构化指引
 * - send 缺幂等键被参数校验道拒绝
 * - adapter 直调 /protoclaw/threads*（请求形态与参数参照 bin/claw.mjs）
 * - send 返回提交回执；监视与待命由 CoderMonitor/Feature 的独立测试覆盖
 *
 * fetch / sleep 全部注入，无真实网络与真实 sleep（遵守测试时长预算）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createCoderShellPolicy } from '../src/coder-policy.js';
import { createThreadsAdapters } from '../src/coder-shell.js';
import { runCapabilityShellPipeline, createCapabilityShellTool } from '../src/tool-factory.js';
import type { FetchLike } from '../src/coder-shell.js';
import type { CoderJobClient, CoderSupplementReceipt } from '../src/coder-job-shell.js';

const POLICY = createCoderShellPolicy();

/** 可编程 fetch stub：按 URL 谓词匹配，返回预设 payload。 */
function stubFetch(routes: Array<{ match: (url: string, init?: RequestInit) => boolean; body: any }>): FetchLike {
  return async (url, init) => {
    const route = routes.find((r) => r.match(url, init));
    if (!route) {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: `no route: ${url}` }) };
    }
    return { ok: true, status: 200, json: async () => route.body };
  };
}

describe('coder_shell 动词表（ticket 034/035）', () => {
  it('动词表含 runtime-policy 查询，并保留受限的派遣动词', () => {
    assert.deepEqual(
      Object.keys(POLICY.verbs).sort(),
      ['archive', 'create', 'deliver', 'list', 'new-session', 'result', 'resume-rotation', 'runtime-policy', 'send', 'show', 'unarchive', 'watch'],
    );
  });

  it('advance / resume 不入动词表', () => {
    assert.ok(!('advance' in POLICY.verbs));
    assert.ok(!('resume' in POLICY.verbs));
  });

  it('adapter 注册面与策略动词表逐一对齐（resume-rotation 断链回归）', () => {
    // 历史缺陷：策略声明了 resume-rotation（help 可见），但 createThreadsAdapters
    // 的 verbs 数组漏注册，执行时 fallback 到外部命令 spawn 报 ENOENT。本断言锁
    // 死两面同源：策略面新增动词而执行面漏注册时在此失败。
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test' });
    const registered = Object.keys(adapters).map((k) => k.replace(/^threads:/, '')).sort();
    assert.deepEqual(registered, Object.keys(POLICY.verbs).sort());
  });

  it('工具声明 parallelizable：派发语义批次可并发（同线程冲突由服务端 409 仲裁）', () => {
    const tool = createCapabilityShellTool(POLICY, {}, { });
    assert.equal(tool.parallelizable, true);
  });

  it('list 的 agentId 可选（ticket 035 审查修正）：裸 list 与 list <agentId> 均过参数道', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.endsWith('/protoclaw/threads') || u.includes('/protoclaw/threads?agentId='),
          body: { threads: [{ threadId: 'wt-1', status: 'open', lifeState: 'idle', failed: false }] },
        },
      ]),
    });
    for (const cmd of ['list', 'list coder']) {
      const r = await runCapabilityShellPipeline(POLICY, cmd, { adapters });
      assert.equal(r.ok, true, `应放行: ${cmd} → ${r.output}`);
    }
  });

  it('send 幂等键必填：缺失在参数校验道拒绝', async () => {
    // 缺幂等键：只有 threadId + text 两个参数（期望 3 个）
    const result = await runCapabilityShellPipeline(POLICY, "send wt-1 'do work'", {
      adapters: {}
    });
    assert.equal(result.ok, false);
    assert.equal(result.rejection?.code, 'arg_rejected');
    assert.equal(result.rejection.stage, 'args');
    assert.ok(result.output.includes('send'), result.output);
    assert.ok(result.output.includes('idempotencyKey'), '拒绝文案应含参数名');
  });

  it('越权动词（advance/resume/rm/curl）被拒绝且报文附结构化指引 / 动词清单', async () => {
    for (const verb of ['advance', 'resume', 'rm', 'curl']) {
      const r = await runCapabilityShellPipeline(POLICY, verb, {
        adapters: {}
      });
      assert.equal(r.ok, false, `应拒绝: ${verb}`);
      assert.equal(r.rejection?.code, 'unknown_verb');
      assert.ok(r.output.includes('可用动词'), r.output);
      if (verb === 'advance' || verb === 'resume') {
        assert.ok(
          r.output.includes('resume-rotation'),
          `advance/resume 指引应指向接续恢复动词 resume-rotation: ${r.output}`,
        );
      }
    }
  });

  it('show：pending 指令数随详情透出（commands=N (M pending)）', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.endsWith('/threads/wt-1') && !u.includes('/events'),
          body: {
            ok: true,
            thread: {
              threadId: 'wt-1', lifeState: 'idle', status: 'open', failed: false,
              commands: [{ status: 'pending' }, { status: 'pending' }, { status: 'delivered' }],
            },
          },
        },
        { match: (u) => u.includes('/events'), body: { ok: true, events: [], cursor: 0 } },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'show wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('commands=3 (2 pending)'), r.output);
  });

  it('show：接续失败带出 stage / reason / error（调度方要能判断卡在哪一步）', async () => {
    // 接续失败的事实只在锚点域 lifecycleEvents（handoff_failed），执行事件
    // 流不含它。只报「失败」不足以让调度方决策，因此 show 必须带出阶段。
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.endsWith('/threads/wt-1') && !u.includes('/events'),
          body: {
            ok: true,
            thread: {
              threadId: 'wt-1', lifeState: 'idle', status: 'rotation_failed', failed: true,
              commands: [],
              lifecycleEvents: [
                { type: 'handoff_started', status: 'rotating', at: 1 },
                {
                  type: 'handoff_failed',
                  status: 'rotation_failed',
                  at: 1700000000000,
                  stage: 'compact_or_successor',
                  reason: 'context_rotation_failed',
                  error: 'summary timed out',
                },
              ],
            },
          },
        },
        { match: (u) => u.includes('/events'), body: { ok: true, events: [], cursor: 0 } },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'show wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /stage=compact_or_successor/, r.output);
    assert.match(r.output, /reason=context_rotation_failed/, r.output);
    assert.match(r.output, /error=summary timed out/, r.output);
  });

  it('show：无接续失败时不多打失败行', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.endsWith('/threads/wt-1') && !u.includes('/events'),
          body: {
            ok: true,
            thread: {
              threadId: 'wt-1', lifeState: 'executing', status: 'open', failed: false,
              commands: [],
              lifecycleEvents: [{ type: 'handoff_started', status: 'rotating', at: 1 }],
            },
          },
        },
        { match: (u) => u.includes('/events'), body: { ok: true, events: [], cursor: 0 } },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'show wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.doesNotMatch(r.output, /接力失败/, r.output);
  });

  it('help：裸 help 输出策略声明的动词表用法（管线级，不占动词表）', async () => {
    const r = await runCapabilityShellPipeline(POLICY, 'help', { adapters: {} });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('coder_shell'), r.output);
    assert.ok(r.output.includes('watch <threadId> [threadId...]'), r.output);
    assert.ok(r.output.includes('result <threadId>'), r.output);
    assert.ok(r.output.includes('new-session'), r.output);
  });
});

describe('coder_shell result 末轮回复', () => {
  it('M9-RESULT-TURN: 指定轮次取该轮最后一条报告，而非早期过程说明', async () => {
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl: stubFetch([
      { match: u => u.includes('/events'), body: { ok: true, events: [
        { sessionId: 's1', type: 'item.completed', item: { type: 'agent_message', turn: 0, text: '旧轮报告' } },
        { sessionId: 's1', type: 'item.completed', item: { type: 'agent_message', turn: 1, text: '正在检查' } },
        { sessionId: 's1', type: 'item.completed', item: { type: 'agent_message', turn: 1, text: '最终完整报告' } },
      ], cursor: 3, baseOffset: 0 } },
    ]) });
    const result = await runCapabilityShellPipeline(POLICY, 'result wt-1 --turn=1', { adapters });
    assert.equal(result.ok, true, result.output);
    assert.match(result.output, /最终完整报告/);
    assert.doesNotMatch(result.output, /正在检查/);
  });

  it('M9-WATCH-LATEST: 裸 watch 每线程只观察最新派发，历史命令仍可显式选取', async () => {
    const observed: string[] = [];
    let standbys = 0;
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test',
      fetchImpl: stubFetch([{ match: () => true, body: { ok: true, thread: { commands: [
        { commandId: 'old', source: 'coder_shell', createdAt: 1 },
        { commandId: 'latest', source: 'coder_shell', createdAt: 2 },
        { commandId: 'wake', source: 'shell', createdAt: 3 },
      ] } } }]),
      monitor: { observe: async identity => { observed.push(identity.commandId); return `observed ${identity.commandId}`; },
        isObserving: identity => identity.commandId === 'latest' } as any,
      access: { requestStandby: () => { standbys++; } } as any,
    });
    const result = await runCapabilityShellPipeline(POLICY, 'watch wt-1 wt-2', { adapters });
    assert.equal(result.ok, true, result.output);
    assert.deepEqual(observed, ['latest', 'latest']);
    assert.equal(standbys, 1);
    observed.length = 0;
    await runCapabilityShellPipeline(POLICY, 'watch wt-1 --command=old', { adapters });
    assert.deepEqual(observed, ['old']);
    assert.equal(standbys, 1);
  });
  it('取最后一个 agent_message 的全文，带 turn 与 chars', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.endsWith('/threads/wt-1/events'),
          body: {
            ok: true,
            events: [
              { type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } },
              { type: 'item.completed', item: { type: 'agent_message', turn: 1, text: '第一轮回复' } },
              { type: 'item.completed', item: { type: 'agent_message', turn: 2, text: '最终报告：全部通过' } },
            ],
            cursor: 30,
          },
        },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'result wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('turn=2'), r.output);
    assert.ok(r.output.includes('chars='), r.output);
    assert.ok(r.output.includes('最终报告：全部通过'), r.output);
    assert.ok(!r.output.includes('第一轮回复'), '只取末轮，不回放历史回复');
  });

  it('无 agent_message 事件 → 结构化提示（非错误）', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        { match: (u) => u.includes('/events'), body: { ok: true, events: [], cursor: 0 } },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'result wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('无末轮回复'), r.output);
  });

  it('超长回复不截断：全文透传（末轮回复是交接必读材料）', async () => {
    const longText = 'x'.repeat(5_000);
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.includes('/events'),
          body: { ok: true, events: [{ type: 'item.completed', item: { type: 'agent_message', turn: 1, text: longText } }], cursor: 1 },
        },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'result wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('chars=5000'), r.output);
    assert.ok(r.output.endsWith(longText), '全文应完整透传，不截断');
  });

  it('--turn=N 取指定轮全文；多轮时报文尾附轮次索引（turn + chars）', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.endsWith('/threads/wt-1/events'),
          body: {
            ok: true,
            events: [
              { type: 'item.completed', item: { type: 'agent_message', turn: 2, text: '第一份实质报告' } },
              { type: 'item.completed', item: { type: 'agent_message', turn: 4, text: '追问回答：已通过' } },
            ],
            cursor: 10,
          },
        },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'result wt-1 --turn=2', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('turn=2'), r.output);
    assert.ok(r.output.includes('第一份实质报告'), r.output);
    assert.ok(!r.output.includes('追问回答'), '只取指定轮，不混入其他轮文本');
    assert.ok(r.output.includes('本线程共 2 条回复'), r.output);
    assert.ok(r.output.includes('2(chars=7)'), r.output);
    assert.ok(r.output.includes('4(chars=8)'), r.output);
  });

  it('缺省取末轮时同样附轮次索引，索引只含轮次号与字符数、不含历史文本', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.includes('/events'),
          body: {
            ok: true,
            events: [
              { type: 'item.completed', item: { type: 'agent_message', turn: 1, text: '早期报告' } },
              { type: 'item.completed', item: { type: 'agent_message', turn: 2, text: '最终报告' } },
            ],
            cursor: 5,
          },
        },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'result wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('本线程共 2 条回复'), r.output);
    assert.ok(r.output.includes('1(chars=4)'), r.output);
    assert.ok(r.output.includes('--turn=<轮次>'), r.output);
    assert.ok(!r.output.includes('早期报告'), '索引不得回显历史轮文本');
  });

  it('报文头附 head session=（线程详情可查时；纯寻址字段）', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.endsWith('/threads/wt-1') && !u.includes('/events'),
          body: { ok: true, thread: { threadId: 'wt-1', headSessionId: 'session-head' } },
        },
        {
          match: (u) => u.includes('/events'),
          body: { ok: true, events: [{ type: 'item.completed', item: { type: 'agent_message', turn: 1, text: '报告' } }], cursor: 1 },
        },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'result wt-1', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('session=session-head'), r.output);
  });

  it('--turn 指向不存在的轮次：拒绝并列出可用轮次', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        {
          match: (u) => u.includes('/events'),
          body: {
            ok: true,
            events: [
              { type: 'item.completed', item: { type: 'agent_message', turn: 1, text: 'a' } },
              { type: 'item.completed', item: { type: 'agent_message', turn: 3, text: 'b' } },
            ],
            cursor: 5,
          },
        },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'result wt-1 --turn=9', { adapters });
    assert.equal(r.ok, false, r.output);
    assert.ok(r.output.includes('无 turn=9'), r.output);
    assert.ok(r.output.includes('可用轮次：1,3'), r.output);
  });

  it('--turn 非法值（负数/非整数）拒绝', async () => {
    for (const bad of ['--turn=-1', '--turn=abc']) {
      const adapters = createThreadsAdapters({
        serverOrigin: 'http://test',
        fetchImpl: stubFetch([
          { match: (u) => u.includes('/events'), body: { ok: true, events: [], cursor: 0 } },
        ]),
      });
      const r = await runCapabilityShellPipeline(POLICY, `result wt-1 ${bad}`, { adapters });
      assert.equal(r.ok, false, `${bad} 应被拒绝：${r.output}`);
      assert.ok(r.output.includes('result 拒绝'), r.output);
    }
  });
});

describe('coder_shell new-session 动词（ticket 035A）', () => {
  /** 记录请求的 fetch stub：按 URL 谓词返回预设 payload，同时捕获请求。 */
  function recordingFetch(routes: Array<{ match: (url: string, init?: RequestInit) => boolean; body: any }>) {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      requests.push({ url, init });
      const route = routes.find((r) => r.match(url, init));
      if (!route) {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: `no route: ${url}` }) };
      }
      return { ok: true, status: 200, json: async () => route.body };
    };
    return { fetchImpl, requests };
  }

  it('契约映射：POST /protoclaw/prebuilt_sessions，body 含 agentId=coder、openDirectory 与 title，无 sessionType', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/protoclaw/acp/coder/runtime-policy'), body: { runtimeMode: 'standard', allowedModes: ['standard'] } },
      // 配额预检 GET（ADR-0027）：无配额 → 放行
      {
        match: (u) => u.endsWith('/protoclaw/workspace_settings'),
        body: { workspaceVisibility: {}, resourcePolicy: {}, liveRuntimes: {} },
      },
      {
        match: (u, init) => u.endsWith('/protoclaw/prebuilt_sessions') && init?.method === 'POST',
        // threadId 在 session 对象之前（服务端为截断安全特意如此排列）
        body: { protocolVersion: 2, threadId: 'wt-new', session: { id: 'session-abc', title: 'T' }, targetSessionId: 'session-abc' },
      },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const targetDir = tmpdir();
    const r = await runCapabilityShellPipeline(POLICY, `new-session coder "${targetDir}" '工单035 标题' --runtime-mode=standard`, {
      adapters
    });
    assert.equal(r.ok, true, r.output);
    const posts = requests.filter((req) => req.url.endsWith('/protoclaw/prebuilt_sessions') && req.init?.method === 'POST');
    assert.equal(posts.length, 1, '应恰好发出一次 POST（预检 GET 不影响创建契约）');
    const body = JSON.parse(String(posts[0].init?.body));
    assert.equal(body.agentId, 'coder');
    // ADR-0025：coder 直接以 agentId=coder 寻址，不经 sessionType 投影
    //（服务端对 sessionType≠main 直接 400，误发即失败）
    assert.equal(body.sessionType, undefined, 'body 不得携带 sessionType（ADR-0025 后无此字段）');
    assert.equal(body.openDirectory, targetDir, 'body 必透传显式目录（服务端禁止目录回退默认）');
    assert.equal(body.runtimeMode, 'standard', '固定标准模式下派遣请求必须明确携带标准运行模式');
    assert.equal(body.title, '工单035 标题');
    // 响应解析：threadId 在 session 对象之前，输出两行
    assert.ok(r.output.includes('sessionId=session-abc'), r.output);
    assert.ok(r.output.includes('threadId=wt-new'), r.output);
  });

  it('域校验：new-session 传非 coder 的 agentId → 结构化拒绝，不发出任何请求（ADR-0025 防呆）', async () => {
    // 旧技能示例残留形态：宿主 APP id 当派遣目标（会把会话建进编程小助手
    // 名下，绕过目录闸门且不自动建线）——必须在本地即拒绝
    const { fetchImpl, requests } = recordingFetch([]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, `new-session programming-helper ${tmpdir()}`, {
      adapters
    });
    assert.equal(r.ok, false, r.output);
    assert.ok(r.output.includes('new-session 拒绝'), r.output);
    assert.ok(r.output.includes('agentId 必须是 coder'), r.output);
    assert.equal(requests.length, 0, '域校验拒绝不得发出任何 HTTP 请求');
  });

  it('目录参数缺失 → 本地结构化拒绝，不发出任何请求', async () => {
    const { fetchImpl, requests } = recordingFetch([]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const rMissing = await runCapabilityShellPipeline(POLICY, 'new-session coder', {
      adapters
    });
    assert.equal(rMissing.ok, false, rMissing.output);
    assert.ok(rMissing.output.includes('目标工作目录'), rMissing.output);
    assert.equal(requests.length, 0, '缺少目录参数时不得发出任何 HTTP 请求');
  });

  it('Windows 宿主绝对路径由 adapter 原样提交，不用容器本地路径规则预检', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/protoclaw/acp/coder/runtime-policy'), body: { runtimeMode: 'container' } },
      { match: (u) => u.endsWith('/protoclaw/workspace_settings'), body: { resourcePolicy: {}, liveRuntimes: {} } },
      {
        match: (u, init) => u.endsWith('/protoclaw/prebuilt_sessions') && init?.method === 'POST',
        body: { threadId: 'wt-windows-path', session: { id: 'session-windows-path' } },
      },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const hostDirectory = `D:${String.fromCharCode(92)}__claw_host_workspace_${process.pid}_${Date.now()}`;
    const result = await runCapabilityShellPipeline(
      POLICY,
      `new-session coder '${hostDirectory}' --runtime-mode=container`,
      { adapters },
    );

    assert.equal(result.ok, true, result.output);
    const post = requests.find((req) => req.url.endsWith('/protoclaw/prebuilt_sessions') && req.init?.method === 'POST');
    assert.ok(post, 'Windows 宿主路径应到达 Claw 创建端点，由服务端验证宿主文件系统');
    assert.equal(JSON.parse(String(post.init?.body)).openDirectory, hostDirectory);
  });

  it('响应解析：threadId 前置（session 缺失也能解析），null threadId 附手动建线提示', async () => {
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        { match: (u) => u.endsWith('/protoclaw/acp/coder/runtime-policy'), body: { runtimeMode: 'standard', allowedModes: ['standard'] } },
        {
          match: (u) => u.endsWith('/protoclaw/prebuilt_sessions'),
          body: { threadId: null, session: { id: 'session-null' }, targetSessionId: 'session-null' },
        },
      ]),
    });
    const r = await runCapabilityShellPipeline(POLICY, `new-session coder "${tmpdir()}" --runtime-mode=standard`, {
      adapters
    });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('sessionId=session-null'), r.output);
    assert.ok(r.output.includes('threadId=null'), r.output);
    assert.ok(r.output.includes('create'), '提示应含手动建线指引');
  });

  it('配额预检（ADR-0027）：满额 → 预检拒绝，不发出创建 POST', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/protoclaw/acp/coder/runtime-policy'), body: { runtimeMode: 'standard', allowedModes: ['standard'] } },
      {
        match: (u) => u.endsWith('/protoclaw/workspace_settings'),
        body: { resourcePolicy: { coder: { maxLiveThreads: 2 } }, liveRuntimes: { coder: 2 } },
      },
      {
        match: (u, init) => u.endsWith('/protoclaw/prebuilt_sessions') && init?.method === 'POST',
        body: { threadId: 'wt-should-not-exist', session: { id: 'session-x' } },
      },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, `new-session coder "${tmpdir()}" --runtime-mode=standard`, {
      adapters
    });
    assert.equal(r.ok, false, r.output);
    assert.ok(r.output.includes('预检拒绝'), r.output);
    assert.ok(r.output.includes('2/2'), r.output);
    assert.ok(r.output.includes('runtime'), '拒绝文案应明确拒绝的是 runtime');
    assert.ok(r.output.includes('等待运行中的 runtime'), '拒绝文案应给出等待 runtime 退出的建议');
    assert.ok(
      !requests.some((req) => req.url.endsWith('/protoclaw/prebuilt_sessions') && req.init?.method === 'POST'),
      '满额预检拒绝不得发出创建 POST',
    );
  });

  it('agent-choice 下可指定容器模式，创建请求明确携带该选择', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/protoclaw/acp/coder/runtime-policy'), body: { runtimeMode: 'agent-choice', allowedModes: ['standard', 'container'] } },
      { match: (u) => u.endsWith('/protoclaw/workspace_settings'), body: { workspaceVisibility: {}, resourcePolicy: {}, liveRuntimes: {} } },
      {
        match: (u, init) => u.endsWith('/protoclaw/prebuilt_sessions') && init?.method === 'POST',
        body: { threadId: 'wt-container', session: { id: 'session-container' }, targetSessionId: 'session-container' },
      },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, `new-session coder \"${tmpdir()}\" --runtime-mode=container`, { adapters });
    assert.equal(r.ok, true, r.output);
    const post = requests.find((req) => req.url.endsWith('/protoclaw/prebuilt_sessions') && req.init?.method === 'POST');
    assert.ok(post, '应创建 Coder 会话');
    assert.equal(JSON.parse(String(post.init?.body)).runtimeMode, 'container');
  });

  it('配额预检：未满额 → 放行，POST 正常发出', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/protoclaw/acp/coder/runtime-policy'), body: { runtimeMode: 'standard', allowedModes: ['standard'] } },
      {
        match: (u) => u.endsWith('/protoclaw/workspace_settings'),
        body: { resourcePolicy: { coder: { maxLiveThreads: 3 } }, liveRuntimes: { coder: 2 } },
      },
      {
        match: (u, init) => u.endsWith('/protoclaw/prebuilt_sessions') && init?.method === 'POST',
        body: { threadId: 'wt-ok', session: { id: 'session-ok' }, targetSessionId: 'session-ok' },
      },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, `new-session coder "${tmpdir()}" --runtime-mode=standard`, {
      adapters
    });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('threadId=wt-ok'), r.output);
    assert.ok(
      requests.some((req) => req.url.endsWith('/protoclaw/prebuilt_sessions') && req.init?.method === 'POST'),
      '未满额应发出创建 POST',
    );
  });

  it('固定标准策略拒绝容器请求，且不发出创建 POST', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/protoclaw/acp/coder/runtime-policy'), body: { runtimeMode: 'standard', allowedModes: ['standard'] } },
      { match: (u) => u.endsWith('/protoclaw/workspace_settings'), body: { workspaceVisibility: {}, resourcePolicy: {}, liveRuntimes: {} } },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, `new-session coder \"${tmpdir()}\" --runtime-mode=container`, { adapters });
    assert.equal(r.ok, false, r.output);
    assert.ok(r.output.includes('用户固定模式为 standard'), r.output);
    assert.equal(requests.some((req) => req.url.endsWith('/protoclaw/prebuilt_sessions') && req.init?.method === 'POST'), false);
  });

  it('用户模式查询失败时拒绝派遣且不发创建请求', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/protoclaw/workspace_settings'), body: { workspaceVisibility: {}, resourcePolicy: {}, liveRuntimes: {} } },
      // runtime-policy 未命中 → 无法确认授权；不能猜测模式并创建会话

      {
        match: (u, init) => u.endsWith('/protoclaw/prebuilt_sessions') && init?.method === 'POST',
        body: { threadId: 'wt-fallback', session: { id: 'session-fb' }, targetSessionId: 'session-fb' },
      },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, `new-session coder "${tmpdir()}" --runtime-mode=standard`, {
      adapters
    });
    assert.equal(r.ok, false, r.output);
    assert.ok(r.output.includes('无法核实用户批准的 Coder 运行模式'), r.output);
    assert.equal(requests.some((req) => req.url.endsWith('/protoclaw/prebuilt_sessions') && req.init?.method === 'POST'), false);
  });

  it('new-session 缺 agentId → 参数校验道拒绝（title 可选，2 参可过个数道）', async () => {
    // 0 参数：agentId 必填缺失
    const r0 = await runCapabilityShellPipeline(POLICY, 'new-session', { adapters: {} });
    assert.equal(r0.ok, false);
    assert.equal(r0.rejection?.code, 'arg_rejected');
    assert.ok(r0.output.includes('new-session coder'), r0.output);
    // 4 个参数（超限）同样拒绝
    const r4 = await runCapabilityShellPipeline(POLICY, 'new-session a b c d', { adapters: {} });
    assert.equal(r4.ok, false);
    assert.equal(r4.rejection?.code, 'arg_rejected');
  });
});

describe('coder_shell create 会话预校验（ticket 035B）', () => {
  /** 组装带请求记录的 adapters。 */
  function makeAdapters(routes: Array<{ match: (url: string, init?: RequestInit) => boolean; body: any }>) {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      requests.push({ url, init });
      const route = routes.find((r) => r.match(url, init));
      if (!route) {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: `no route: ${url}` }) };
      }
      return { ok: true, status: 200, json: async () => route.body };
    };
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    return { adapters, requests };
  }

  it('会话不存在 → 结构化拒绝，不产生任何 POST /protoclaw/threads 请求', async () => {
    const { adapters, requests } = makeAdapters([
      // 会话列表：目标 sessionId 不在列表
      { match: (u) => u.includes('/protoclaw/prebuilt_sessions?agentId='), body: { sessions: [{ id: 'session-other' }] } },
    ]);
    const r = await runCapabilityShellPipeline(POLICY, "create coder session-missing '工单'", {
      adapters
    });
    assert.equal(r.ok, false, r.output);
    assert.equal(r.rejection?.code, 'dispatch_failed');
    assert.ok(r.output.includes('session-missing'), r.output);
    assert.ok(r.output.includes('new-session'), '拒绝文案应指引先用 new-session');
    assert.ok(
      !requests.some((req) => req.url.endsWith('/protoclaw/threads')),
      '拒绝路径不得发出建线 POST（无僵尸线程）',
    );
  });

  it('域校验：create 传非 coder 的 agentId → 结构化拒绝，不发出任何请求（ADR-0025 防呆）', async () => {
    const { adapters, requests } = makeAdapters([]);
    const r = await runCapabilityShellPipeline(POLICY, 'create programming-helper session-ok', {
      adapters
    });
    assert.equal(r.ok, false, r.output);
    assert.ok(r.output.includes('create 拒绝'), r.output);
    assert.ok(r.output.includes('agentId 必须是 coder'), r.output);
    assert.equal(requests.length, 0, '域校验拒绝不得发出任何 HTTP 请求');
  });

  it('会话存在 → 预校验通过，正常建线', async () => {
    const { adapters, requests } = makeAdapters([
      { match: (u) => u.includes('/protoclaw/prebuilt_sessions?agentId=coder'), body: { sessions: [{ id: 'session-ok', agentId: 'coder' }] } },
      { match: (u, init) => u.endsWith('/protoclaw/threads') && init?.method === 'POST', body: { thread: { threadId: 'wt-1', lifeState: 'idle', status: 'open', failed: false } } },
    ]);
    const r = await runCapabilityShellPipeline(POLICY, 'create coder session-ok', {
      adapters
    });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('threadId=wt-1'), r.output);
    assert.equal(requests.filter((req) => req.url.endsWith('/protoclaw/threads')).length, 1);
  });

  it('会话查询失败（server 错误）不阻塞建线，响应注明会话未验证', async () => {
    const { adapters, requests } = makeAdapters([
      // 列表查询 500：不阻塞建线
      { match: (u) => u.includes('/protoclaw/prebuilt_sessions?'), body: { ok: false, error: 'internal error' } },
      { match: (u, init) => u.endsWith('/protoclaw/threads') && init?.method === 'POST', body: { thread: { threadId: 'wt-2', lifeState: 'idle', status: 'open', failed: false } } },
    ]);
    const r = await runCapabilityShellPipeline(POLICY, 'create coder session-ok', {
      adapters
    });
    assert.ok(r.output.includes('threadId=wt-2'), '查询失败不阻塞建线');
    assert.ok(r.output.includes('未验证'), `响应应注明会话未验证: ${r.output}`);
    // 列表 GET（1 次，失败）+ 建线 POST 都发出
    const postThreads = requests.filter((req) => req.url.endsWith('/protoclaw/threads') && req.init?.method === 'POST');
    assert.equal(postThreads.length, 1, '查询失败不阻塞建线 POST');
  });
});

describe('coder_shell send --dispatch-only（只派发不等落定）', () => {
  function recordingFetch(routes: Array<{ match: (url: string, init?: RequestInit) => boolean; body: any }>) {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      requests.push({ url, init });
      const route = routes.find((r) => r.match(url, init));
      if (!route) {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: `no route: ${url}` }) };
      }
      return { ok: true, status: 200, json: async () => route.body };
    };
    return { fetchImpl, requests };
  }

  it('--dispatch-only：投递确认即返回，不进落定轮询（无 events/thread 轮询请求）', async () => {
    const { fetchImpl, requests } = recordingFetch([
      { match: (u) => u.endsWith('/threads/wt-1/commands'), body: { ok: true, command: { commandId: 'cmd-9' }, duplicate: false, delivery: { delivered: 1 } } },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, "send wt-1 ticket-9 'long work' --dispatch-only", {
      adapters
    });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('sent cmd-9'), r.output);
    assert.ok(r.output.includes('dispatch-only：未登记监视'), r.output);
    assert.ok(r.output.includes('显式 watch'), '应说明需要时显式监视');
    assert.equal(requests.length, 1, '--dispatch-only 只发一次 POST，不得进入落定轮询');
  });

  it('--dispatch-only + runtimeWake 失败：如实透出唤起失败，不进落定等待', async () => {
    const { fetchImpl } = recordingFetch([
      {
        match: (u) => u.endsWith('/threads/wt-1/commands'),
        body: { ok: true, command: { commandId: 'cmd-x' }, duplicate: false, delivery: { delivered: 0 }, runtimeWake: { ok: false, code: 'head_session_missing', message: 'head session gone' } },
      },
    ]);
    const adapters = createThreadsAdapters({ serverOrigin: 'http://test', fetchImpl });
    const r = await runCapabilityShellPipeline(POLICY, "send wt-1 ticket-x 'work' --dispatch-only", {
      adapters
    });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('runtimeWake=failed (head_session_missing)'), r.output);
  });

  it('未声明的尾随 flag 按位置参数计数 → 参数道拒绝', async () => {
    const r = await runCapabilityShellPipeline(POLICY, "send wt-1 k 'text' --async", {
      adapters: {}
    });
    assert.equal(r.ok, false);
    assert.equal(r.rejection?.code, 'arg_rejected');
    assert.ok(r.output.includes('--dispatch-only'), '拒绝文案应含正确用法');
  });

  it('help 报文含 send [--dispatch-only] 用法', async () => {
    const r = await runCapabilityShellPipeline(POLICY, 'help', { adapters: {} });
    assert.ok(r.output.includes("[--dispatch-only]"), r.output);
  });
});

describe('coder_shell 超长输出自动落盘（与 bash 工具同实现）', () => {
  it('超过 30k 字符：完整内容落盘 <workdir>/.agentdev/temp/，返回头尾截断 + 落盘路径', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'capshell-'));
    try {
      const long = 'y'.repeat(40_000);
      const policy = createCoderShellPolicy();
      // 借 list 动词回放长输出：adapter 直接返回长文本
      const adapters: Record<string, unknown> = { 'threads:list': async () => long };
      const tool = createCapabilityShellTool(policy, adapters as any, { workdir: tmp });
      const out = await tool.execute({ command: 'list' }, {} as any);
      const text = String(out);
      assert.ok(text.includes('saved to:'), `应含落盘路径提示: ${text.slice(0, 200)}`);
      assert.ok(text.includes('[truncated: omitted'), '应含截断标记');
      const match = /saved to: (.+?)[\]\r\n]/.exec(text);
      assert.ok(match, '落盘路径可解析');
      const savedPath = match![1].trim();
      assert.ok(existsSync(savedPath), `完整输出应已落盘: ${savedPath}`);
      assert.equal(readFileSync(savedPath, 'utf-8').length, 40_000, '落盘内容为完整输出');
      assert.ok(basename(savedPath).startsWith('coder_shell-output-'), '文件名带 shell 前缀便于溯源');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('短输出原样返回，不落盘', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'capshell-'));
    try {
      const policy = createCoderShellPolicy();
      const adapters: Record<string, unknown> = { 'threads:list': async () => 'short output' };
      const tool = createCapabilityShellTool(policy, adapters as any, { workdir: tmp });
      const out = await tool.execute({ command: 'list' }, {} as any);
      assert.equal(String(out), 'short output');
      assert.ok(!existsSync(join(tmp, '.agentdev', 'temp')), '短输出不产生落盘文件');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('coder_shell list 检索语法（默认 10 条 + 过滤 flag）', () => {
  /** 造一条列表线程快照（字段形态 = server 列表响应）。 */
  function thread(overrides: Record<string, any> = {}) {
    return {
      threadId: 'wt-x',
      title: '工单025 工具进度UI',
      status: 'open',
      lifeState: 'idle',
      failed: false,
      headSessionId: 'session-x',
      headProjectDir: '/repo/a',
      lastEventAt: 1_000,
      createdAt: 900,
      commands: [],
      ...overrides,
    };
  }

  function listAdapters(threads: any[]) {
    return createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([{ match: () => true, body: { threads } }]),
    });
  }

  it('默认只显示最近 10 条非终态线程（最近活动倒序 + 总量与截断提示）', async () => {
    const threads = Array.from({ length: 15 }, (_, i) => thread({
      threadId: `wt-${i}`,
      lastEventAt: i + 1, // wt-14 最新 … wt-0 最旧
      createdAt: i,
    }));
    threads.push(thread({ threadId: 'wt-arch', lifeState: 'archived' }));
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([{ match: () => true, body: { threads } }]),
    });
    const r = await runCapabilityShellPipeline(POLICY, 'list', { adapters });
    assert.equal(r.ok, true, r.output);
    const rows = r.output.split('\n').filter((line) => line.includes('threadId=wt-'));
    assert.equal(rows.length, 10, `默认只显示 10 行: ${r.output}`);
    assert.ok(r.output.startsWith('Threads (10/15)'), `总量=非终态数 15: ${r.output.split('\n')[0]}`);
    assert.ok(r.output.includes('threadId=wt-14'), '最新线程应排最前');
    assert.ok(!r.output.includes('wt-4 '), '第 11 新（wt-4）应被截断');
    assert.ok(r.output.includes('-n=0'), '截断时附 -n=0 指引');
    assert.ok(r.output.includes('已归档/已关闭'), '终态隐藏量应透明');
  });

  it('行信息全面：标题 / 目录 / 创建与最近活动时间 / pending 指令数；异常标记按需出现', async () => {
    const adapters = listAdapters([
      thread({ threadId: 'wt-a', title: '审查远程图片修复', lifeState: 'executing', headProjectDir: '/home/dev/AgentDevClaw', lastEventAt: 86_400_000, createdAt: 3_600_000 }),
      thread({ threadId: 'wt-b', title: '', lifeState: 'pending-commands', failed: true, status: 'rotation_failed', commands: [{ status: 'pending' }] }),
    ]);
    const r = await runCapabilityShellPipeline(POLICY, 'list', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('title=审查远程图片修复'), r.output);
    assert.ok(r.output.includes('title=(无标题)'), r.output);
    assert.ok(r.output.includes('dir=/home/dev/AgentDevClaw'), r.output);
    assert.ok(r.output.includes('created='), '应含创建时间');
    assert.ok(r.output.includes('upd='), '应含最近活动时间');
    assert.ok(r.output.includes('pending=1'), 'pending>0 应可见');
    assert.ok(r.output.includes('failed=true'), '失败标记应透出');
    assert.ok(r.output.includes('status=rotation_failed'), '非 open 状态应透出');
    assert.ok(!r.output.includes('failed=false'), '正常行不打印 failed 标记');
  });

  it('--status 过滤；点名终态覆盖默认隐藏；未知值派发侧拒绝', async () => {
    const adapters = listAdapters([
      thread({ threadId: 'wt-run', lifeState: 'executing' }),
      thread({ threadId: 'wt-arch', lifeState: 'archived' }),
    ]);
    const onlyRunning = await runCapabilityShellPipeline(POLICY, 'list --status=executing', { adapters });
    assert.equal(onlyRunning.ok, true, onlyRunning.output);
    assert.ok(onlyRunning.output.includes('wt-run'), '应只剩 executing 线程');
    assert.ok(!onlyRunning.output.includes('wt-arch'), '非 executing 不应出现');
    // 显式点名终态：覆盖默认隐藏
    const archivedOnly = await runCapabilityShellPipeline(POLICY, 'list --status=archived', { adapters });
    assert.equal(archivedOnly.ok, true, archivedOnly.output);
    assert.ok(archivedOnly.output.includes('wt-arch'), archivedOnly.output);
    // 未知 lifeState → 派发侧结构化拒绝（附可用值）
    const bad = await runCapabilityShellPipeline(POLICY, 'list --status=running', { adapters });
    assert.equal(bad.ok, false);
    assert.equal(bad.rejection?.code, 'dispatch_failed');
    assert.ok(bad.output.includes('executing,pending-commands'), bad.output);
  });

  it('--dir 目录归属过滤：相等或子目录命中；大小写与反斜杠归一', async () => {
    const adapters = listAdapters([
      thread({ threadId: 'wt-in', headProjectDir: '/Home/Dev/AgentDevClaw' }),
      thread({ threadId: 'wt-sub', headProjectDir: '\\home\\dev\\AgentDevClaw\\sub' }),
      thread({ threadId: 'wt-out', headProjectDir: '/home/dev/other' }),
      thread({ threadId: 'wt-nodir', headProjectDir: null }),
    ]);
    const r = await runCapabilityShellPipeline(POLICY, 'list --dir=/home/dev/agentdevclaw', { adapters });
    assert.equal(r.ok, true, r.output);
    assert.ok(r.output.includes('wt-in'), r.output);
    assert.ok(r.output.includes('wt-sub'), '子目录线程应归属命中');
    assert.ok(!r.output.includes('wt-out'), '无关目录不应命中');
    assert.ok(!r.output.includes('wt-nodir'), '无目录线程不命中 dir 过滤');
  });

  it('--title 大小写不敏感子串匹配；--failed 只看失败线程', async () => {
    const adapters = listAdapters([
      thread({ threadId: 'wt-hit', title: 'Ticket-025 工具进度UI' }),
      thread({ threadId: 'wt-miss', title: '无关工单' }),
      thread({ threadId: 'wt-failed', title: '工单 999', lifeState: 'executing', failed: true }),
    ]);
    const byTitle = await runCapabilityShellPipeline(POLICY, 'list --title=TICKET-025', { adapters });
    assert.equal(byTitle.ok, true, byTitle.output);
    assert.ok(byTitle.output.includes('wt-hit'), byTitle.output);
    assert.ok(!byTitle.output.includes('wt-miss'), '不匹配标题应被过滤');
    const failedOnly = await runCapabilityShellPipeline(POLICY, 'list --failed', { adapters });
    assert.equal(failedOnly.ok, true, failedOnly.output);
    assert.ok(failedOnly.output.includes('wt-failed'), failedOnly.output);
    assert.ok(!failedOnly.output.includes('wt-hit'), '非失败线程应被过滤');
  });

  it('-n 覆盖默认条数，-n=0 不限制；截断时附 -n=0 指引', async () => {
    const many = Array.from({ length: 6 }, (_, i) => thread({ threadId: `wt-${i}`, lastEventAt: i, createdAt: i }));
    const adapters = listAdapters(many);
    const two = await runCapabilityShellPipeline(POLICY, 'list -n=2', { adapters });
    assert.equal(two.ok, true, two.output);
    assert.ok(two.output.includes('Threads (2/6)'), two.output);
    assert.ok(two.output.includes('只显示最近 2 条'), two.output);
    const unlimited = await runCapabilityShellPipeline(POLICY, 'list -n=0', { adapters });
    assert.equal(unlimited.ok, true, unlimited.output);
    assert.ok(unlimited.output.includes('Threads (6/6)'), unlimited.output);
  });

  it('flag 任意位置识别；--all 含终态线程且无隐藏提示', async () => {
    const adapters = listAdapters([
      thread({ threadId: 'wt-arch', lifeState: 'archived' }),
      thread({ threadId: 'wt-live', lifeState: 'idle' }),
    ]);
    const withAll = await runCapabilityShellPipeline(POLICY, 'list --all', { adapters });
    assert.equal(withAll.ok, true, withAll.output);
    assert.ok(withAll.output.includes('wt-arch'), '--all 应含归档线程');
    assert.ok(!withAll.output.includes('另有'), '--all 下无隐藏终态提示');
    // flag 与位置参数混排：flag 任意位置剥离，agentId 仍过参数道与 URL 转发
    const adaptersWithAgent = createThreadsAdapters({
      serverOrigin: 'http://test',
      fetchImpl: stubFetch([
        { match: (u) => u.includes('agentId=coder'), body: { threads: [thread({ threadId: 'wt-ph' })] } },
      ]),
    });
    const anywhere = await runCapabilityShellPipeline(POLICY, 'list --all coder', { adapters: adaptersWithAgent });
    assert.equal(anywhere.ok, true, anywhere.output);
    assert.ok(anywhere.output.includes('wt-ph'), anywhere.output);
  });

  it('未知 flag（= 形态）派发侧拒绝；裸 --dir 在参数道拒绝', async () => {
    const unknown = await runCapabilityShellPipeline(POLICY, 'list --nope=1', { adapters: listAdapters([]) });
    assert.equal(unknown.ok, false);
    assert.ok(unknown.output.includes('--nope'), unknown.output);
    const bareFlag = await runCapabilityShellPipeline(POLICY, 'list --dir /some/path', { adapters: {} });
    assert.equal(bareFlag.ok, false);
    assert.equal(bareFlag.rejection?.code, 'arg_rejected', `裸 --dir 应在参数道拒绝: ${bareFlag.rejection?.code}`);
  });
});

/**
 * ADR-0063 §1「追加指令」：目标线程上有本会话尚未结束的工单时，指令作为该工单
 * 的追加指令并入，不新建工单。回执要让模型知道并入了哪张工单、何时生效。
 */
describe('coder_shell send 追加指令回执', () => {
  const appended = (overrides: Partial<CoderSupplementReceipt['appended']> = {}): CoderSupplementReceipt => ({
    appended: { supplementId: 'supp-1', jobId: 'job-1', mode: 'input', duplicate: false, ...overrides },
  });
  const submitReturning = (receipt: CoderSupplementReceipt) =>
    (async () => receipt) as unknown as CoderJobClient;

  it('默认派发 + 执行中并入：说明并入哪张工单、下一步骤边界生效，并按所属工单登记等待', async () => {
    const held: string[] = [];
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      jobs: submitReturning(appended()),
      holdJob: (jobId) => { held.push(jobId); },
      fetchImpl: async () => assert.fail('an appended receipt is never sent over HTTP again'),
    });
    const r = await runCapabilityShellPipeline(POLICY, "send wt-1 fix-002 'also handle retries'", { adapters });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /^appended supp-1 jobId=job-1 mode=input duplicate=false$/m, '首行是稳定可解析的 key=value');
    assert.match(r.output, /monitoring threadId=wt-1 commandId=job-1/, '按所属工单号登记等待');
    assert.match(r.output, /并入工单 job-1，没有新工单/);
    assert.match(r.output, /工单执行中，将在下一个步骤边界并入/);
    assert.match(r.output, /结果随该工单通知，不另开工单/);
    assert.doesNotMatch(r.output, /重复追加/, '首次受理不应提到同键重试');
    assert.deepEqual(held, ['job-1'], '等待登记用所属工单号');
  });

  it('默认派发 + 尚未开始：说明随工单一起下发', async () => {
    const held: string[] = [];
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      jobs: submitReturning(appended({ mode: 'batch' })),
      holdJob: (jobId) => { held.push(jobId); },
      fetchImpl: async () => assert.fail('an appended receipt is never sent over HTTP again'),
    });
    const r = await runCapabilityShellPipeline(POLICY, "send wt-1 fix-003 'extra scope'", { adapters });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /^appended supp-1 jobId=job-1 mode=batch duplicate=false$/m);
    assert.match(r.output, /工单尚未开始，将随工单一起下发/);
    assert.match(r.output, /结果随该工单通知，不另开工单/);
    assert.deepEqual(held, ['job-1']);
  });

  it('--dispatch-only + 执行中：不登记等待，并说明结果仍会自动通知', async () => {
    const held: string[] = [];
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      jobs: submitReturning(appended()),
      holdJob: (jobId) => { held.push(jobId); },
      fetchImpl: async () => assert.fail('an appended receipt is never sent over HTTP again'),
    });
    const r = await runCapabilityShellPipeline(POLICY, "send wt-1 fix-004 'more' --dispatch-only", { adapters });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /并入工单 job-1，没有新工单/);
    assert.match(r.output, /dispatch-only：本轮不等待；结果出来后随该工单自动通知/);
    assert.doesNotMatch(r.output, /monitoring/, 'dispatch-only does not start a wait');
    assert.deepEqual(held, [], 'dispatch-only 不登记等待');
  });

  it('同键重试：回执说明没有重复追加，用所属工单号登记', async () => {
    const held: string[] = [];
    const adapters = createThreadsAdapters({
      serverOrigin: 'http://test',
      jobs: submitReturning(appended({ duplicate: true })),
      holdJob: (jobId) => { held.push(jobId); },
      fetchImpl: async () => assert.fail('an appended receipt is never sent over HTTP again'),
    });
    const r = await runCapabilityShellPipeline(POLICY, "send wt-1 fix-005 'more'", { adapters });
    assert.equal(r.ok, true, r.output);
    assert.match(r.output, /^appended supp-1 jobId=job-1 mode=input duplicate=true$/m);
    assert.match(r.output, /同键重试：此前已受理这条追加指令，本次没有重复追加/);
    assert.deepEqual(held, ['job-1']);
  });
});
