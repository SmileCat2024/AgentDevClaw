/**
 * SessionReferenceFeature 单测：概览渲染（call 边界截断 / todo 语义锚点）、
 * 某轮全量渲染、引用注入 reminder（纯函数 + hook 行为，HTTP 面 mock fetch）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  renderSeedOverview,
  extractTodoEvents,
  renderTurnDetail,
  renderReferenceReminder,
  renderLedgerReminder,
  renderThreadRelationsNote,
  renderThreadOverview,
  extractTimeRange,
  isThreadId,
  SessionReferenceFeature,
  SESSION_REFERENCE_CONTINUITY_PROTOCOL,
  type VerifiedSessionReference,
  type VerifiedLedgerEntry,
} from '../src/index.js';

// ── renderSeedOverview（trim 视图概览） ───────────────────────────

describe('renderSeedOverview', () => {
  it('renders dialogue lines with turn tags and folded tool notes in one line', () => {
    const seedMessages = [
      { role: 'user', content: '帮我修一个 bug', turn: 1 },
      { role: 'assistant', content: '我先看一下目录结构。', turn: 2 },
      {
        role: 'system',
        content: '[Folded tool activity]\nassistant tool calls: Read(a.ts); Bash(npm test) ×2',
        turn: 3,
        tag: 'folded-tool-activity',
      },
      { role: 'user', content: '测试过了吗', turn: 4 },
    ];
    const { text, truncated } = renderSeedOverview(seedMessages as any, seedMessages as any, {
      agentId: 'programming-helper',
      sessionId: 'session-1',
    });
    assert.equal(truncated, false);
    assert.match(text, /\[会话转录概览\] programming-helper\/session-1/);
    assert.match(text, /\[T1\] user: 帮我修一个 bug/);
    assert.match(text, /\[T2\] assistant: 我先看一下目录结构。/);
    // 折叠注记压成单行，保留去重后的工具摘要
    assert.match(text, /\[T3\] \(工具活动\) assistant tool calls: Read\(a\.ts\); Bash\(npm test\) ×2/);
    assert.match(text, /\[T4\] user: 测试过了吗/);
    assert.doesNotMatch(text, /\[Folded tool activity\]/);
    assert.doesNotMatch(text, /任务事件/);
  });

  it('renders todo semantic anchors from raw messages when present', () => {
    const rawMessages = [
      { role: 'user', content: '开工', turn: 0 },
      { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'c1', name: 'task_create', args: { subject: '勘察链路' } }] },
      { role: 'tool', content: JSON.stringify({ ok: true, taskId: '1', status: 'pending' }), turn: 0, toolCallId: 'c1' },
      { role: 'assistant', content: '', turn: 2, toolCalls: [{ id: 'c2', name: 'task_update', args: { taskId: '1', status: 'in_progress' } }] },
      { role: 'assistant', content: 'done', turn: 6, toolCalls: [{ id: 'c3', name: 'task_update', args: { taskId: '1', status: 'completed' } }] },
    ];
    const { text } = renderSeedOverview(rawMessages as any, rawMessages as any, {
      agentId: 'a', sessionId: 's',
    });
    assert.match(text, /## 任务事件（todo 语义锚点/);
    assert.match(text, /「勘察链路」 创建 T0 → 开始执行 T2 → 完成 T6/);
  });

  it('covers all calls: overflow calls degrade to one-liner, never dropped', () => {
    // 40 个 call × 3 step（每 step 约 920 字符）——正文只装得下前几个，
    // 其余必须降级为单行速览；全部 40 个 turn 必须出现在概览里（无静默丢轮）。
    const seedMessages: any[] = [];
    for (let turn = 0; turn < 40; turn++) {
      for (let step = 0; step < 3; step++) {
        seedMessages.push({ role: 'user', content: `c${turn} step${step} ${'x'.repeat(900)}`, turn });
      }
    }
    const { text, truncated } = renderSeedOverview(seedMessages as any, seedMessages as any, {
      agentId: 'a', sessionId: 's',
    });
    assert.equal(truncated, true);
    assert.match(text, /前段轮次（单行速览/);
    // 每个已收录 call 的 step 行数完整（3 行），未被收录的为 0——不存在半轮
    const includedCounts = new Map<number, number>();
    for (const line of text.split('\n')) {
      const match = line.match(/^\[T(\d+)\]/);
      if (match) includedCounts.set(Number(match[1]), (includedCounts.get(Number(match[1])) ?? 0) + 1);
    }
    assert.ok(includedCounts.size > 0, '至少收录一个完整 call');
    // 正文档的 turn = 3 行完整；速览档 = 1 行；不存在半轮
    for (const [turn, count] of includedCounts) {
      assert.ok(count === 3 || count === 1, `T${turn} 行数 ${count}`);
    }
    // 全部 40 个 turn 都必须出现在概览里（无静默丢轮）
    for (let turn = 0; turn < 40; turn++) {
      assert.ok(includedCounts.has(turn), `T${turn} 缺失于概览`);
    }
  });

  it('skips messages without role gracefully', () => {
    const messages = [{ role: '', content: 'x', turn: 1 }, { role: 'user', content: 'hi', turn: 1 }];
    const { text } = renderSeedOverview(messages as any, messages as any, { agentId: 'a', sessionId: 's' });
    assert.match(text, /\[T1\] unknown: /);
  });
});

// ── extractTodoEvents ─────────────────────────────────────────────

describe('extractTodoEvents', () => {
  const rawMessages = [
    { role: 'user', content: '开工', turn: 0 },
    {
      role: 'assistant', content: '', turn: 0,
      toolCalls: [{ id: 'c1', name: 'task_create', args: { subject: '勘察链路' } }],
    },
    { role: 'tool', content: JSON.stringify({ ok: true, taskId: '1', status: 'pending' }), turn: 0, toolCallId: 'c1' },
    { role: 'assistant', content: '', turn: 2, toolCalls: [{ id: 'c2', name: 'task_update', args: { taskId: '1', status: 'in_progress' } }] },
    { role: 'assistant', content: 'done', turn: 6, toolCalls: [{ id: 'c3', name: 'task_update', args: { taskId: '1', status: 'completed' } }] },
    // 无关工具不产生事件
    { role: 'assistant', content: '', turn: 6, toolCalls: [{ id: 'c4', name: 'bash', args: { command: 'ls' } }] },
  ];

  it('aggregates lifecycle events per taskId across calls', () => {
    const events = extractTodoEvents(rawMessages as any);
    assert.equal(events.length, 1);
    assert.equal(events[0].subject, '勘察链路');
    assert.deepEqual(
      events[0].timeline.map((step) => `${step.verb} T${step.turn}`),
      ['创建 T0', '开始执行 T2', '完成 T6'],
    );
  });

  it('falls back to subject key when create result lacks taskId', () => {
    const messages = [
      { role: 'assistant', content: '', turn: 0, toolCalls: [{ id: 'c1', name: 'task_create', args: { subject: '写报告' } }] },
      { role: 'assistant', content: '', turn: 1, toolCalls: [{ id: 'c2', name: 'task_update', args: { taskId: '9', status: 'completed' } }] },
    ];
    const events = extractTodoEvents(messages as any);
    // update 在 create 之前到达（taskId 无法关联）时各自独立成条
    assert.equal(events.length, 2);
  });

  it('maps deleted to cancellation and bare updates to placeholder subjects', () => {
    const messages = [
      { role: 'assistant', content: '', turn: 1, toolCalls: [{ id: 'c1', name: 'task_update', args: { taskId: '7', status: 'deleted' } }] },
    ];
    const events = extractTodoEvents(messages as any);
    assert.equal(events.length, 1);
    assert.equal(events[0].subject, '任务 7');
    assert.equal(events[0].timeline[0].verb, '取消');
  });
});

// ── renderTurnDetail（某轮全量展开） ──────────────────────────────

describe('renderTurnDetail', () => {
  const messages = [
    { role: 'user', content: '第一轮', turn: 0 },
    { role: 'assistant', content: '第一轮回复', turn: 1, toolCalls: [{ id: 'c1', name: 'read', args: { filePath: '/x' } }] },
    { role: 'tool', content: '文件内容全文', turn: 1, toolCallId: 'c1' },
    { role: 'assistant', content: '第二轮回复', turn: 2 },
  ];

  it('returns all messages of the requested turn unclipped within budget', () => {
    const detail = renderTurnDetail(messages as any, 1, { agentId: 'ph', sessionId: 's' });
    assert.equal(detail!.truncated, false);
    assert.match(detail!.text, /全量，共 2 条消息/);
    assert.match(detail!.text, /\[T1\] assistant: 第一轮回复/);
    assert.match(detail!.text, /→ 调用 read\(\{"filePath":"\/x"\}\)/);
    assert.match(detail!.text, /\[T1\] tool 结果\(c1\): 文件内容/);
  });

  it('keeps head and tail with an explicit marker when a turn exceeds the budget', () => {
    // 单轮正文超出预算：首尾各半保留、中段省略并明示，避免巨型工具结果直灌上下文。
    const head = '意图'.padEnd(200, '前');
    const tail = '结论'.padStart(200, '后');
    const long = `${head}${'x'.repeat(80_000)}${tail}`;
    const detail = renderTurnDetail(
      [{ role: 'tool', content: long, turn: 0, toolCallId: 'c1' }] as any,
      0,
      { agentId: 'a', sessionId: 's' },
    );
    assert.equal(detail!.truncated, true);
    assert.ok(detail!.omittedChars > 0);
    assert.match(detail!.text, /中段省略 \d+ 字符/);
    // 首部（用户意图侧）与尾部（结论侧）都在，中段巨型内容被省略：
    // 原文 80_000 个 x，保留的首尾合计不超过预算
    assert.ok(detail!.text.includes(head));
    assert.ok(detail!.text.includes(tail));
    const keptX = detail!.text.split('x').length - 1;
    assert.ok(keptX < 45_000, `保留的 x 数量应收敛到预算内，实际 ${keptX}`);
    // 正文体量收敛到预算附近，而不是原始 80K+
    assert.ok(detail!.text.length < 45_000);
  });

  it('returns null for an unknown turn', () => {
    assert.equal(renderTurnDetail(messages as any, 99, { agentId: 'a', sessionId: 's' }), null);
    assert.equal(renderTurnDetail([] as any, 0, { agentId: 'a', sessionId: 's' }), null);
  });
});

// ── renderReferenceReminder（引用注入 reminder） ─────────────────

describe('renderReferenceReminder', () => {
  it('renders id + title + agentId(verbatim)/sessionType with the AI-title disclaimer', () => {
    const references: VerifiedSessionReference[] = [
      { agentId: 'programming-helper', sessionId: 'session-1789456315259-15c389', title: '修复登录超时', sessionType: 'main', availability: 'ok' },
      { agentId: 'agent-studio', sessionId: 'session-1789431188614-41ceab', title: '重构导出逻辑', sessionType: 'main', availability: 'ok' },
    ];
    const text = renderReferenceReminder(references);
    assert.match(text, /^\[会话引用\] 用户在本条消息中引用了以下会话/);
    assert.match(text, /标题由 AI 自动生成，仅供参考，不能代表会话真实内容与方向/);
    assert.match(text, /- session-1789456315259-15c389「修复登录超时」 — agentId: programming-helper（身份: main）/);
    assert.match(text, /- session-1789431188614-41ceab「重构导出逻辑」 — agentId: agent-studio（身份: main）/);
    assert.match(text, /session_read_overview/);
    assert.match(text, /session_read_turn/);
    // 契约：agentId 标注必须是可原样填参的纯值，禁止复合 token（历史 bug：
    // `agent: xxx/main` 被 AI 整串当 agentId 传入导致下游 404）
    for (const ref of references) {
      assert.ok(text.includes(`agentId: ${ref.agentId}（`), `agentId 标注应原样包含纯 agentId: ${ref.agentId}`);
    }
    assert.doesNotMatch(text, /agent: /);
    assert.doesNotMatch(text, /agentId: [^（\s]+\/[^\s）]/);
  });

  it('marks missing sessions explicitly instead of silently dropping them', () => {
    const text = renderReferenceReminder([
      { agentId: 'a', sessionId: 's-1', title: '', sessionType: 'main', availability: 'missing' },
    ]);
    assert.match(text, /- s-1 — agentId: a（身份: main） — 已不存在/);
  });

  it('distinguishes unverified availability from missing', () => {
    const text = renderReferenceReminder([
      { agentId: 'a', sessionId: 's-2', title: 't', sessionType: 'main', availability: 'unknown' },
    ]);
    assert.match(text, /读取入口暂不可用/);
    assert.doesNotMatch(text, /已不存在/);
  });
});

// ── injectSessionReferences（CallStart hook 行为） ────────────────

describe('injectSessionReferences', () => {
  const realFetch = globalThis.fetch;

  it('injects one reminder for metadata references and consumes them once', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ messages: [] }) } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      // tag 形状已从字符串升级为结构化对象（前端正式行据此画药丸），mock 放宽为 unknown。
      const injected: Array<{ content: string; turn: number; source?: string; tag?: unknown }> = [];
      const ctx: any = {
        metadata: {
          'session-reference': [
            { agentId: 'programming-helper', sessionId: 's-1', title: '修复登录超时', sessionType: 'main' },
            { agentId: 'agent-studio', sessionId: 's-2' },
          ],
        },
        agent: { _callIndex: 3 },
        context: {
          addSystemMessage(content: string, turn: number, source?: string, tag?: unknown) {
            injected.push({ content, turn, source, tag });
          },
        },
      };

      await feature.injectSessionReferences(ctx);

      assert.equal(injected.length, 1);
      assert.equal(injected[0].turn, 3);
      assert.equal(injected[0].source, 'session-reference');
      // 结构化 tag：kind 标识引用类型，references 逐项保留身份字段
      const tag = injected[0].tag as any;
      assert.equal(tag.kind, 'session-reference');
      assert.ok(Array.isArray(tag.references));
      assert.deepEqual(
        tag.references.map((ref: any) => [ref.agentId, ref.sessionId, ref.title]),
        [
          ['programming-helper', 's-1', '修复登录超时'],
          ['agent-studio', 's-2', ''],
        ],
      );
      assert.match(injected[0].content, /s-1「修复登录超时」 — agentId: programming-helper（身份: main）/);
      assert.match(injected[0].content, /s-2 — agentId: agent-studio（身份: main）/);
      // 每个引用验证一次存在性
      assert.equal(calls.filter((url) => url.includes('session_record')).length, 2);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('is a no-op when the turn carries no references', async () => {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    let added = 0;
    const ctx: any = {
      metadata: { 'something-else': [1, 2] },
      agent: {},
      context: { addSystemMessage() { added += 1; } },
    };
    await feature.injectSessionReferences(ctx);
    assert.equal(added, 0);
  });

  it('marks 404 references as missing and tolerates fetch failures', async () => {
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('s-gone')) {
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) } as any;
      }
      throw new Error('network down');
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const injected: string[] = [];
      const ctx: any = {
        metadata: {
          'session-reference': [
            { agentId: 'a', sessionId: 's-gone' },
            { agentId: 'a', sessionId: 's-net' },
            { agentId: 'a' },
          ],
        },
        agent: {},
        context: { addSystemMessage(content: string) { injected.push(content); } },
      };

      await feature.injectSessionReferences(ctx);

      assert.equal(injected.length, 1);
      assert.match(injected[0], /s-gone.*已不存在/);
      assert.match(injected[0], /s-net.*读取入口暂不可用/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('onTurnMetadata injects the reminder at the in-call dispatch point (same shape as CallStart)', async () => {
    // call 内注入入口（agent 忙时排队的消息经 dispatchTurnMetadata 派发）：
    // 注入产物与 CallStart 路径完全一致，两个入口共享同一注入逻辑。
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({ messages: [] }) })) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const injected: Array<{ content: string; turn: number; source?: string; tag?: unknown }> = [];
      const context: any = {
        addSystemMessage(content: string, turn: number, source?: string, tag?: unknown) {
          injected.push({ content, turn, source, tag });
        },
      };

      await feature.onTurnMetadata(
        [{ agentId: 'programming-helper', sessionId: 's-1', title: '运行中追加', sessionType: 'main' }],
        { context, agent: { _callIndex: 5 } },
      );

      assert.equal(injected.length, 1);
      assert.equal(injected[0].turn, 5);
      assert.equal(injected[0].source, 'session-reference');
      const tag = injected[0].tag as any;
      assert.equal(tag.kind, 'session-reference');
      assert.deepEqual(
        tag.references.map((ref: any) => [ref.agentId, ref.sessionId, ref.title]),
        [['programming-helper', 's-1', '运行中追加']],
      );
      assert.match(injected[0].content, /s-1「运行中追加」/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('onTurnMetadata is a no-op for non-array payloads', async () => {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    let added = 0;
    const context: any = { addSystemMessage() { added += 1; } };
    await feature.onTurnMetadata('not-an-array', { context });
    await feature.onTurnMetadata(null, { context });
    assert.equal(added, 0);
  });
});

// ── 读取工具契约：双模寻址（sessionId 必填；agentId 仅会话输入必填） ──

describe('read tools address sessions by the (agentId, sessionId) pair', () => {
  const realFetch = globalThis.fetch;

  it('requires sessionId in the schema; agentId is runtime-checked per input mode', () => {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    const tools = new Map(feature.getTools().map((tool) => [tool.name, tool]));
    // 双模后 agentId 从 schema 必填降为运行时校验：sessionId 输入必填
    // （下方用例覆盖），threadId 输入无需提供（线程全局唯一）。
    assert.deepEqual(tools.get('session_read_overview')!.parameters!.required, ['sessionId']);
    assert.deepEqual(tools.get('session_read_turn')!.parameters!.required, ['sessionId', 'turn', 'agentId']);
  });

  it('rejects reads without an explicit agentId before any request goes out', async () => {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    const tools = new Map(feature.getTools().map((tool) => [tool.name, tool]));
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched += 1;
      return { ok: true, status: 200, json: async () => ({ messages: [] }) } as any;
    }) as any;
    try {
      const overview = await (tools.get('session_read_overview')!.execute as any)({ sessionId: 's-1' });
      assert.match(String(overview?.error), /agentId is required/);
      const turn = await (tools.get('session_read_turn')!.execute as any)({ sessionId: 's-1', turn: 1 });
      assert.match(String(turn?.error), /agentId is required/);
      assert.equal(fetched, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ── 读取工具执行层：按轮取回、空结果回退、翻页 ─────────────────────

describe('read tools transport and paging', () => {
  const realFetch = globalThis.fetch;

  function makeTools() {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    return new Map(feature.getTools().map((tool) => [tool.name, tool]));
  }

  it('read_turn requests the turn-scoped endpoint and returns that turn only', async () => {
    const tools = makeTools();
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ role: 'assistant', content: 'T2 回复', turn: 2 }] }),
      } as any;
    }) as any;
    try {
      const result = await (tools.get('session_read_turn')!.execute as any)({
        agentId: 'ph', sessionId: 's-1', turn: 2,
      });
      assert.equal(urls.length, 1);
      assert.match(urls[0], /session_record\?agentId=ph&sessionId=s-1&turn=2/);
      assert.match(result.text, /T2 回复/);
      assert.equal(result.messageCount, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('read_turn falls back to a full fetch once when the turn is missing (keeps availableTurns)', async () => {
    const tools = makeTools();
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      // 首次（按轮取回）为空 → 回退全量；全量里也没有 T9
      if (String(url).includes('turn=9')) {
        return { ok: true, status: 200, json: async () => ({ messages: [] }) } as any;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          messages: [
            { role: 'user', content: 'q', turn: 0 },
            { role: 'assistant', content: 'a', turn: 1 },
          ],
        }),
      } as any;
    }) as any;
    try {
      const result = await (tools.get('session_read_turn')!.execute as any)({
        agentId: 'ph', sessionId: 's-1', turn: 9,
      });
      assert.equal(urls.length, 2);
      assert.match(urls[0], /turn=9/);
      assert.ok(!urls[1].includes('turn='));
      assert.match(String(result.error), /轮次 9 不存在/);
      assert.deepEqual(result.availableTurns, [0, 1]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('session_list caps oversized requests, forwards date filters and tells the model to page', async () => {
    const tools = makeTools();
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => ({
        sessions: [{ agentId: 'ph', sessionId: 's-1', title: 'match', updatedAt: '2026-11-09T10:00:00Z' }],
        total: 60, requestedLimit: 50, maxResults: 50, limitCapped: true,
      }) } as any;
    }) as any;
    try {
      const result = await (tools.get('session_list')!.execute as any)({ limit: 100, offset: 50, from: '2026-11-09', to: '2026-11-09' });
      assert.match(urls[0], /session_directory\?limit=50&offset=50/);
      assert.match(urls[0], /from=2026-11-09/);
      assert.match(urls[0], /to=2026-11-09/);
      assert.equal(result.limitCapped, true);
      assert.equal(result.total, 60);
      assert.match(result.text, /最多展示 50 条/);
      assert.match(result.text, /offset 继续翻页/);
    } finally { globalThis.fetch = realFetch; }
  });

  it('session_list passes offset through and marks the range in the text', async () => {
    const tools = makeTools();
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [{ agentId: 'ph', sessionId: 's-9', title: 't', updatedAt: '2026-10-08T00:00:00Z', messageCount: 1 }],
        }),
      } as any;
    }) as any;
    try {
      const result = await (tools.get('session_list')!.execute as any)({ limit: 5, offset: 10 });
      assert.equal(urls.length, 1);
      assert.match(urls[0], /session_directory\?limit=5&offset=10/);
      assert.match(result.text, /第 11 条起/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('session_list forwards the agentId filter to narrow the directory to one workspace', async () => {
    const tools = makeTools();
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ sessions: [], total: 0 }) } as any;
    }) as any;
    try {
      await (tools.get('session_list')!.execute as any)({ agentId: 'programming-helper' });
      assert.equal(urls.length, 1);
      assert.match(urls[0], /agentId=programming-helper/);
      // 缺省不带 agentId 参数：保持跨 agent 全目录语义
      await (tools.get('session_list')!.execute as any)({});
      assert.equal(urls.length, 2);
      assert.doesNotMatch(urls[1], /agentId=/);
      // 宽容通道：模型跨工具携带数组形态时归一化（去空去重 → 逗号串），
      // 而不是被序列化成 JSON 字符串后精确匹配落空（历史：静默 0 条）。
      // URLSearchParams 编码逗号为 %2C，server 端 query 解码后 split。
      await (tools.get('session_list')!.execute as any)({ agentId: ['programming-helper', ' coder ', '', 'programming-helper'] });
      assert.equal(urls.length, 3);
      assert.match(urls[2], /agentId=programming-helper%2Ccoder/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('session_search filter is named agentId (string) and forwards to the shared agentId query', async () => {
    const tools = makeTools();
    // 契约：与寻址参数同名同心智（agentId），不再以 agents 数组形态出现——
    // 相邻工具同名不同形会让模型在工具间携带错误形态（实测七次传错）。
    const schema = (tools.get('session_search')!.parameters as any).properties;
    assert.equal(schema.agentId?.type, 'string');
    assert.equal(schema.agents, undefined);
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ results: [], indexCoverage: [] }) } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ agentId: 'ph', sessionId: 'self-session', serverOrigin: 'http://server.test' });
      const ownTools = new Map(feature.getTools().map((tool) => [tool.name, tool]));
      await (ownTools.get('session_search')!.execute as any)({ query: 'k', domain: 'conversation', agentId: 'ph' });
      assert.equal(urls.length, 1);
      assert.match(urls[0], /search_conversations\?[^]*agentId=ph/);
      assert.match(urls[0], /excludeAgentId=ph/);
      assert.match(urls[0], /excludeSessionId=self-session/);
      // 数组形态同样走归一化宽容通道（与 session_list 同一 normalizeAgentIdFilter）
      await (ownTools.get('session_search')!.execute as any)({ query: 'k', domain: 'conversation', agentId: ['ph', 'coder'] });
      assert.equal(urls.length, 2);
      assert.match(urls[1], /agentId=ph%2Ccoder/);
      assert.match(urls[1], /excludeSessionId=self-session/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('session_search reports how many sessions are still being indexed (R4)', async () => {
    const tools = makeTools();
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        results: [],
        totalThreads: 0,
        indexCoverage: [{ agentId: 'programming-helper', pendingSessions: 42, indexedChars: 1000 }],
      }),
    })) as any;
    try {
      const result = await (tools.get('session_search')!.execute as any)({ query: 'needle', domain: 'conversation' });
      assert.match(result.text, /\[索引提示\]/);
      assert.match(result.text, /programming-helper 还有 42 个会话尚未建入搜索索引/);
      assert.match(result.text, /本次结果可能不完整/);
      // 旧口径的三个计数已从响应里删除，不得再出现在提示里。
      assert.doesNotMatch(result.text, /丢工具结果行|丢工具调用行|跳过最旧会话|分级降级/);
    } finally { globalThis.fetch = realFetch; }
  });

  it('session_search stays silent when the response carries no coverage (R4)', async () => {
    const tools = makeTools();
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ results: [], totalThreads: 0, indexCoverage: [] }),
    })) as any;
    try {
      const result = await (tools.get('session_search')!.execute as any)({ query: 'needle', domain: 'conversation' });
      assert.doesNotMatch(result.text, /索引提示/);
    } finally { globalThis.fetch = realFetch; }
  });
});

// ── session_myself（自身会话身份，供转述给其他 agent） ────────────

describe('session_myself', () => {
  const realFetch = globalThis.fetch;

  it('returns own addressing identity with best-effort title', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ title: '调度链路调研', messages: [] }) } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({
        agentId: 'programming-helper', sessionId: 'session-9', serverOrigin: 'http://server.test',
      });
      const tool = feature.getTools().find((t) => t.name === 'session_myself')!;
      const result = await (tool.execute as any)({});
      // self-fetch 走 session_record，寻址二元组是有效载荷
      assert.equal(urls.length, 1);
      assert.match(urls[0], /session_record\?agentId=programming-helper&sessionId=session-9/);
      assert.equal(result.agentId, 'programming-helper');
      assert.equal(result.sessionId, 'session-9');
      assert.equal(result.title, '调度链路调研');
      assert.match(result.text, /agentId: programming-helper/);
      assert.match(result.text, /session-9「调度链路调研」/);
      // 普通会话（无线程归属）：不出现线程字段，text 不带所属行
      assert.ok(!('threadId' in result));
      assert.doesNotMatch(result.text, /所属线程/);
    } finally { globalThis.fetch = realFetch; }
  });

  it('surfaces thread ownership when the session belongs to a thread', async () => {
    globalThis.fetch = (async () => ({
      ok: true, status: 200,
      json: async () => ({
        title: '工单 #42', threadId: 'wt-demo', threadTitle: '修复调度链路', messages: [],
      }),
    })) as any;
    try {
      const feature = new SessionReferenceFeature({
        agentId: 'coder', sessionId: 'session-t', serverOrigin: 'http://server.test',
      });
      const tool = feature.getTools().find((t) => t.name === 'session_myself')!;
      const result = await (tool.execute as any)({});
      // 线程宿主会话：threadId/threadTitle 透出，text 提示可读代际导航
      assert.equal(result.threadId, 'wt-demo');
      assert.equal(result.threadTitle, '修复调度链路');
      assert.match(result.text, /所属线程: wt-demo「修复调度链路」/);
      assert.match(result.text, /session_read_overview/);
    } finally { globalThis.fetch = realFetch; }
  });

  it('returns bare identity when the title self-fetch fails', async () => {
    globalThis.fetch = (async () => { throw new Error('network down'); }) as any;
    try {
      const feature = new SessionReferenceFeature({
        agentId: 'coder', sessionId: 'session-7', serverOrigin: 'http://server.test',
      });
      const tool = feature.getTools().find((t) => t.name === 'session_myself')!;
      const result = await (tool.execute as any)({});
      // 标题失败不影响身份返回：寻址二元组照常给出，不因网络问题报错
      assert.equal(result.agentId, 'coder');
      assert.equal(result.sessionId, 'session-7');
      assert.ok(!('title' in result));
      assert.match(result.text, /session-7/);
    } finally { globalThis.fetch = realFetch; }
  });

  it('errors readably without sessionId; the process env is not a session identity source', async () => {
    const prev = process.env.PROTOCLAW_PREBUILT_SESSION_ID;
    // 共用进程里该环境变量只属于进程启动时的首个会话：后加入的会话若回落到它，
    // session_myself 会报出一个真实存在、却属于别的对话的寻址，而且不报错。
    process.env.PROTOCLAW_PREBUILT_SESSION_ID = 'session-first-of-process';
    try {
      const bare = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const missing = await (bare.getTools().find((t) => t.name === 'session_myself')!.execute as any)({});
      assert.match(missing.error, /身份不可得/);
      assert.equal(missing.sessionId, undefined);
    } finally {
      if (prev !== undefined) process.env.PROTOCLAW_PREBUILT_SESSION_ID = prev;
      else delete process.env.PROTOCLAW_PREBUILT_SESSION_ID;
      globalThis.fetch = realFetch;
    }
  });
});

// ── 线程双模：threadId 输入 → 代际导航索引 ─────────────────────────

describe('thread directory', () => {
  const realFetch = globalThis.fetch;

  function makeTools() {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    return new Map(feature.getTools().map((tool) => [tool.name, tool]));
  }

  it('calls thread_directory with date/page filters and surfaces the server cap', async () => {
    const tools = makeTools();
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return { ok: true, status: 200, json: async () => ({
        threads: [{ threadId: 'wt-1', agentId: 'coder', title: 'topic', generationCount: 3, updatedAt: '2026-11-09T10:00:00Z' }],
        total: 72, requestedLimit: 100, maxResults: 50, limitCapped: true,
      }) } as any;
    }) as any;
    try {
      const result = await (tools.get('thread_list')!.execute as any)({ limit: 100, offset: 50, agentId: 'coder', from: '2026-11-09', to: '2026-11-09' });
      assert.match(urls[0], /thread_directory\?/);
      assert.match(urls[0], /limit=50/);
      assert.match(urls[0], /offset=50/);
      assert.match(urls[0], /agentId=coder/);
      assert.match(urls[0], /from=2026-11-09/);
      assert.match(urls[0], /to=2026-11-09/);
      assert.equal(result.limitCapped, true);
      assert.equal(result.total, 72);
      assert.match(result.text, /最多展示 50 条/);
    } finally { globalThis.fetch = realFetch; }
  });
});

describe('thread navigation (dual-mode session_read_overview)', () => {
  const realFetch = globalThis.fetch;

  function makeTools() {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    return new Map(feature.getTools().map((tool) => [tool.name, tool]));
  }

  it('isThreadId distinguishes thread ids from session ids by the wt- prefix', () => {
    assert.equal(isThreadId('wt-4fbff1b4-d88a-4285-8bcd-78b23fee35a8'), true);
    assert.equal(isThreadId('session-1791714788565-3ec628'), false);
    assert.equal(isThreadId(''), false);
  });

  it('renders the generation chain with head/root marks and verbatim agentId labels', () => {
    const thread = {
      threadId: 'wt-x',
      agentId: 'coder',
      // ADR-0041：对话标题取 head Session 的索引标题；线程记录的 title
      // 不再参与展示，这里让它与 headSessionTitle 不同以证明前者不被读取。
      headSessionTitle: '审查最近更改',
      title: '线程记录的旧标题不参与展示',
      lifeState: 'archived',
      rootSessionId: 's-1',
      headSessionId: 's-3',
      createdAt: 1791714788613,
      updatedAt: 1791718001021,
    };
    // sessionChainMeta 契约：服务端按代倒序（最新在前），每代合并索引元数据
    const chainMeta = [
      { sessionId: 's-3', title: 'head 代标题', startedAt: 1791716209735, endedAt: null, endKind: null, messageCount: 12, archived: false },
      { sessionId: 's-2', title: '第 2 代标题', startedAt: 1791716138277, endedAt: 1791716209735, endKind: 'trim', messageCount: 8, archived: false },
      { sessionId: 's-1', title: '起始代标题', startedAt: 1791714788565, endedAt: 1791716138277, endKind: 'trim', messageCount: 20, archived: true },
    ];
    const text = renderThreadOverview(thread as any, chainMeta as any);
    assert.match(text, /\[线程导航\] wt-x「审查最近更改」/);
    assert.match(text, /agent: coder ｜ 状态: 已归档/);
    assert.match(text, /共 3 代/);
    // head 代：最新标记 + 进行中（无 endedAt）+ agentId 纯值可原样填参
    assert.match(text, /- \[第 3 代·最新\] s-3「head 代标题」 \(12 条消息, [^)]+~ 进行中\) — agentId: coder/);
    // 中间代：接续方式透出
    assert.match(text, /- \[第 2 代\] s-2「第 2 代标题」 \([^)]*接续: trim[^)]*\)/);
    // 起始代：root 标记 + 归档态
    assert.match(text, /- \[第 1 代·起始\] s-1「起始代标题」 \([^)]*会话已归档[^)]*\) — agentId: coder/);
    assert.match(text, /阅读策略：最新代承载当前结论/);
  });

  it('falls back to the thread record sessionChain (reversed) when sessionChainMeta is absent', () => {
    const thread = {
      threadId: 'wt-y',
      agentId: 'coder',
      title: '接力线程',
      headSessionId: 's-b',
      // 线程记录的 sessionChain 为正序（最老在前），导航视图必须倒序呈现
      sessionChain: [
        { sessionId: 's-a', role: 'predecessor', startedAt: 1, endedAt: 2, endKind: 'trim' },
        { sessionId: 's-b', role: 'head', startedAt: 2, endedAt: null, endKind: null },
      ],
    };
    const text = renderThreadOverview(thread as any);
    assert.match(text, /共 2 代/);
    assert.match(text, /- \[第 2 代·最新\] s-b \(/);
    assert.ok(text.indexOf('s-b') < text.indexOf('s-a'), '最新代应排在最老代之前');
  });

  it('renders an explicit empty note when the chain has no entries', () => {
    const text = renderThreadOverview({ threadId: 'wt-z', agentId: 'a' } as any, []);
    assert.match(text, /无线程代际记录/);
  });

  it('routes wt- input to the thread detail endpoint without requiring agentId', async () => {
    const tools = makeTools();
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          thread: { threadId: 'wt-live', agentId: 'coder', title: 'T', headSessionId: 's-9' },
          sessionChainMeta: [
            { sessionId: 's-9', title: 'head', startedAt: 5, endedAt: null, messageCount: 3 },
          ],
        }),
      } as any;
    }) as any;
    try {
      const result = await (tools.get('session_read_overview')!.execute as any)({ sessionId: 'wt-live' });
      // 线程详情恰好一次；另有一次并发的关联查询（读取面附带，2026-11-18 后移）
      const detailCalls = urls.filter(u => /\/protoclaw\/threads\/wt-live$/.test(u));
      assert.equal(detailCalls.length, 1);
      assert.equal(urls.filter(u => u.includes('thread_relations')).length, 1);
      // 无 agentId 也不触碰会话反查路径
      assert.ok(!urls.some(u => u.includes('session_record')));
      assert.match(result.text, /\[线程导航\] wt-live/);
      assert.equal(result.threadId, 'wt-live');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('turns a thread 404 into a readable error that guides back to session ids', async () => {
    const tools = makeTools();
    globalThis.fetch = (async () => ({
      ok: false,
      status: 404,
      json: async () => ({ message: 'Thread not found' }),
    })) as any;
    try {
      const result = await (tools.get('session_read_overview')!.execute as any)({ sessionId: 'wt-none' });
      assert.match(String(result.error), /线程不存在: wt-none/);
      assert.match(String(result.error), /sessionId/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('session_list annotates thread ownership per entry and leaves plain sessions unannotated', async () => {
    const tools = makeTools();
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        sessions: [
          { agentId: 'coder', sessionId: 's-3', title: 'head 代', updatedAt: '2026-10-11T20:00:00Z', messageCount: 5, threadId: 'wt-abc', threadTitle: '审查最近更改' },
          { agentId: 'ph', sessionId: 's-7', title: '普通会话', updatedAt: '2026-10-10T10:00:00Z', messageCount: 2 },
        ],
      }),
    })) as any;
    try {
      const result = await (tools.get('session_list')!.execute as any)({});
      assert.match(result.text, /— 线程 wt-abc「审查最近更改」/);
      const plainLine = result.text.split('\n').find((line: string) => line.includes('s-7'))!;
      assert.ok(plainLine, '普通会话条目应存在');
      assert.doesNotMatch(plainLine, /— 线程/, '无线程归属的条目不应带线程标注');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ── 引用账本（轮转接续） ───────────────────────────────────────────

describe('reference ledger (rotation continuity)', () => {
  const realFetch = globalThis.fetch;

  function okFetch() {
    globalThis.fetch = (async () => ({
      ok: true, status: 200, json: async () => ({ messages: [] }),
    })) as any;
  }

  function makeCallStartContext(metadata: Record<string, unknown> | undefined, injected: Array<{ content: string; turn?: number }>) {
    return {
      metadata,
      agent: { _callIndex: 1 },
      context: {
        addSystemMessage(content: string, turn: number) { injected.push({ content, turn }); },
      },
    } as any;
  }

  it('recordLedger dedupes by (agentId, sessionId) and rolls forward the latest interaction', () => {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    feature.recordLedger({ agentId: 'a', sessionId: 's-1', title: '', sessionType: 'main' }, 'agent-read');
    feature.recordLedger({ agentId: 'a', sessionId: 's-1', title: '补齐的标题', sessionType: 'main' }, 'user-reference');
    const references = (feature.captureState() as any).references;
    assert.equal(references.length, 1, '同一会话重复交互只保留一条');
    assert.equal(references[0].origin, 'user-reference', '来源滚动到最近一次交互');
    assert.equal(references[0].title, '补齐的标题', '新元数据覆盖旧值');
  });

  it('recordLedger evicts the least recently seen entry beyond the cap', () => {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    for (let index = 0; index <= 20; index++) {
      feature.recordLedger({ agentId: 'a', sessionId: `s-${index}` }, 'agent-read');
    }
    const references = (feature.captureState() as any).references;
    assert.equal(references.length, 20, '账本条目数封顶');
    assert.ok(!references.some((entry: any) => entry.sessionId === 's-0'), '最早交互的条目被挤出');
    assert.ok(references.some((entry: any) => entry.sessionId === 's-20'), '最新条目存活');
  });

  it('CallStart injects the ledger once per generation, excluding entries referenced this turn', async () => {
    okFetch();
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      feature.recordLedger({ agentId: 'a', sessionId: 's-old', title: '历史引用', sessionType: 'main' }, 'agent-read');
      const injected: Array<{ content: string; turn: number }> = [];

      // 第一次 CallStart：本条消息引用 s-new（有自己的专属 reminder），
      // 账本 reminder 只列 s-old（同轮不双份）。
      await feature.injectSessionReferences(makeCallStartContext(
        { 'session-reference': [{ agentId: 'a', sessionId: 's-new', title: '本条引用' }] },
        injected,
      ));
      assert.equal(injected.length, 2, '账本 reminder + 本条引用 reminder 各一条');
      assert.match(injected[0].content, /^\[会话引用账本\]/);
      assert.ok(injected[0].content.includes('s-old'), '账本列出历史条目');
      assert.ok(!injected[0].content.includes('s-new'), '本条刚引用的会话不与账本重复');
      assert.match(injected[1].content, /^\[会话引用\]/);
      assert.ok(injected[1].content.includes('s-new'));

      // 第二次 CallStart（本代已注入过）：不再重复注入账本。
      await feature.injectSessionReferences(makeCallStartContext(undefined, injected));
      assert.equal(injected.length, 2, '同代不重复注入账本');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  /** 注入结果里的账本 reminder（不含本条消息的专属引用 reminder）。 */
  function ledgerReminders(injected: Array<{ content: string }>): string[] {
    return injected.map((item) => item.content).filter((content) => content.startsWith('[会话引用账本]'));
  }

  /**
   * 造一个"本代已注入过一次账本"的会话，返回经 JSON 往返的落盘快照
   * （模拟 saveSession → 新 runtime loadSession 的持久化形态）。
   */
  async function sessionWithLedgerInjected() {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    feature.recordLedger({ agentId: 'a', sessionId: 's-1', title: '历史引用', sessionType: 'main' }, 'agent-read');
    assert.equal((feature.captureState() as any).ledgerInjected, false, '未注入前快照标志为 false');
    const injected: Array<{ content: string }> = [];
    await feature.injectSessionReferences(makeCallStartContext(undefined, injected));
    assert.equal(ledgerReminders(injected).length, 1, '前置：本代第一次 CallStart 注入一份账本');
    return JSON.parse(JSON.stringify(feature.captureState()));
  }

  /** 把快照恢复进新实例并跑两次 CallStart，返回期间注入的账本 reminder。 */
  async function ledgerAfterRestore(snapshot: unknown, origin?: unknown): Promise<string[]> {
    const revived = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    await revived.restoreState(snapshot, origin === undefined ? undefined : { origin } as any);
    const injected: Array<{ content: string }> = [];
    await revived.injectSessionReferences(makeCallStartContext(undefined, injected));
    await revived.injectSessionReferences(makeCallStartContext(undefined, injected));
    return ledgerReminders(injected);
  }

  it('快照持久化"本代已注入"标志，并随账本条目一起落盘', async () => {
    okFetch();
    try {
      const snapshot = await sessionWithLedgerInjected();
      assert.equal(snapshot.ledgerInjected, true);
      assert.equal(snapshot.references.length, 1, '账本条目照常随快照转移');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('接续导入（continuity-import）：新代注入一次，之后直到再次接续都不注入', async () => {
    okFetch();
    try {
      const snapshot = await sessionWithLedgerInjected();
      const reminders = await ledgerAfterRestore(
        snapshot,
        { kind: 'continuity-import', sourceSessionId: 's-prev' },
      );
      assert.equal(reminders.length, 1, '新代注入恰好一次（第二次 CallStart 不再注入）');
      assert.match(reminders[0], /s-1/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('分支导入（branch-import）：新对话起点注入一次', async () => {
    okFetch();
    try {
      const snapshot = await sessionWithLedgerInjected();
      const reminders = await ledgerAfterRestore(
        snapshot,
        { kind: 'branch-import', sourceSessionId: 's-src' },
      );
      assert.equal(reminders.length, 1, '分支的第一代注入恰好一次');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('重开会话（session-revive）：同代不重复注入，首次 call 前的恢复重放也不复位', async () => {
    okFetch();
    try {
      const snapshot = await sessionWithLedgerInjected();
      const reopened = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      await reopened.restoreState(snapshot, { origin: { kind: 'session-revive' } });
      // declareContinuity 包装在首次 call 的 onInitiate 里重放已恢复状态。
      await (reopened as any).onInitiate({});
      const injected: Array<{ content: string }> = [];
      await reopened.injectSessionReferences(makeCallStartContext(undefined, injected));
      assert.equal(injected.length, 0, '上一份账本 reminder 还在恢复出来的上下文里');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('热重载（hot-reload）与未带来源的恢复：保持已注入', async () => {
    okFetch();
    try {
      const snapshot = await sessionWithLedgerInjected();
      assert.deepEqual(await ledgerAfterRestore(snapshot, { kind: 'hot-reload' }), []);
      assert.deepEqual(await ledgerAfterRestore(snapshot, undefined), []);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('回滚（rollback）：恢复检查点时刻的值', async () => {
    okFetch();
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      feature.recordLedger({ agentId: 'a', sessionId: 's-1', title: '', sessionType: 'main' }, 'agent-read');
      const beforeInjection = JSON.parse(JSON.stringify(feature.captureState()));
      await feature.injectSessionReferences(makeCallStartContext(undefined, []));
      const afterInjection = JSON.parse(JSON.stringify(feature.captureState()));

      // 回到注入之后的检查点：那份 reminder 随上下文一起恢复，不再注入。
      assert.deepEqual(await ledgerAfterRestore(afterInjection, { kind: 'rollback' }), []);

      // 回到注入之前的检查点：上下文里没有账本 reminder，下一次 CallStart 注入。
      assert.equal((await ledgerAfterRestore(beforeInjection, { kind: 'rollback' })).length, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('旧快照（无 ledgerInjected 字段）按未注入处理：升级后补注入一次', async () => {
    okFetch();
    try {
      const snapshot = await sessionWithLedgerInjected();
      const legacy = { ...snapshot };
      delete legacy.ledgerInjected;
      const reminders = await ledgerAfterRestore(legacy, { kind: 'session-revive' });
      assert.equal(reminders.length, 1, '多注入一次好过账本丢失，且仅此一次');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('missing references are excluded from the ledger (no re-read value)', async () => {
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('s-gone')) {
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) } as any;
      }
      return { ok: true, status: 200, json: async () => ({ messages: [] }) } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const injected: Array<{ content: string }> = [];
      await feature.injectSessionReferences(makeCallStartContext(
        { 'session-reference': [{ agentId: 'a', sessionId: 's-gone' }] },
        injected,
      ));
      assert.match(injected[0].content, /s-gone.*已不存在/, 'reminder 标注已删除');
      assert.equal((feature.captureState() as any).references.length, 0, '已删除的会话不入账本');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('read tools record agent-read ledger entries; thread navigation does not', async () => {
    const sessionRecord = {
      messages: [{ role: 'user', content: 'q', turn: 0 }],
      title: '被读会话',
      sessionType: 'main',
      timestamps: [Date.UTC(2026, 9, 1)],
    };
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('/protoclaw/threads/')) {
        return {
          ok: true, status: 200,
          json: async () => ({ thread: { threadId: 'wt-x', agentId: 'a', title: 'T' }, sessionChainMeta: [{ sessionId: 's-9', messageCount: 1 }] }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => sessionRecord } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const tools = new Map(feature.getTools().map((tool) => [tool.name, tool]));

      // 线程导航：定位视图，不产生会话账目。
      await (tools.get('session_read_overview')!.execute as any)({ sessionId: 'wt-x' });
      assert.equal((feature.captureState() as any).references.length, 0, '线程导航不入账');

      // 会话读取：成功读取即入账，携带 server 返回的真实标题。
      await (tools.get('session_read_overview')!.execute as any)({ agentId: 'a', sessionId: 's-1' });
      const references = (feature.captureState() as any).references;
      assert.equal(references.length, 1);
      assert.equal(references[0].origin, 'agent-read');
      assert.equal(references[0].title, '被读会话');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('ledger reminder renders verbatim agentId, origin labels and the disclaimer', () => {
    const entries: VerifiedLedgerEntry[] = [
      { agentId: 'programming-helper', sessionId: 's-1', title: '修复登录超时', sessionType: 'main', origin: 'user-reference', lastSeenAt: '2026-10-01T00:00:00Z', availability: 'ok' },
      { agentId: 'agent-studio', sessionId: 's-2', title: '', sessionType: 'main', origin: 'agent-read', lastSeenAt: '2026-10-02T00:00:00Z', availability: 'missing' },
    ];
    const text = renderLedgerReminder(entries);
    assert.match(text, /^\[会话引用账本\]/);
    // 契约沿用 renderReferenceReminder：agentId 标注是可原样填参的纯值（历史
    // bug：复合 token 被 AI 整串当 agentId 传入导致下游 404）。
    assert.ok(text.includes('agentId: programming-helper（'));
    assert.ok(text.includes('agentId: agent-studio（'));
    assert.doesNotMatch(text, /agentId: [^（\s]+\/[^\s）]/);
    assert.match(text, /s-1「修复登录超时」.*用户引用/);
    assert.match(text, /s-2.*已读取.*已不存在/);
    assert.match(text, /标题由 AI 自动生成/);
  });

  it('declareContinuity wrapper keeps hooks and exposes the continuity descriptor', () => {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    // importFeatureContinuity 按 protocol 匹配转移账本：descriptor 与静态
    // hooks（CallStart 消费入口）都不能因包装丢失。
    assert.equal(
      (feature as any).getContinuityDescriptor().protocol,
      SESSION_REFERENCE_CONTINUITY_PROTOCOL,
    );
    const state = feature.captureState() as Record<string, any>;
    assert.equal(state.__agentdev_continuity__.protocol, SESSION_REFERENCE_CONTINUITY_PROTOCOL);
    assert.ok((SessionReferenceFeature as any).hooks.injectSessionReferences);
  });
});

// ── 概览背景元数据（session_record 响应补齐） ──────────────────────

describe('overview background metadata', () => {
  it('extractTimeRange picks first/last valid timestamps and rejects empty input', () => {
    assert.deepEqual(extractTimeRange([null, 5, undefined, 10]), { firstAt: 5, lastAt: 10 });
    assert.equal(extractTimeRange([]), null);
    assert.equal(extractTimeRange([null]), null);
    assert.equal(extractTimeRange('not-array'), null);
  });

  it('header includes title/goal/time range/archived/type/message count when present', () => {
    const { text } = renderSeedOverview([], [], {
      agentId: 'ph', sessionId: 's-1',
      title: '修复登录超时',
      goal: '修复生产环境登录超时问题',
      sessionType: 'main',
      archived: true,
      messageCount: 47,
      firstAt: Date.UTC(2026, 8, 30, 6, 22),
      lastAt: Date.UTC(2026, 9, 2, 1, 15),
    });
    assert.match(text, /\[会话转录概览\] ph\/s-1「修复登录超时」/);
    assert.match(text, /类型: main/);
    assert.match(text, /已归档/);
    assert.match(text, /原始消息 47 条/);
    // 时间范围渲染为本地友好格式（具体值随时区漂移，锁定形态与区间语义）。
    assert.match(text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2} ~ \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    assert.match(text, /目标: 修复生产环境登录超时问题/);
  });

  it('header omits absent background fields (old sessions without metadata)', () => {
    const { text } = renderSeedOverview(
      [{ role: 'user', content: 'hi', turn: 1 }] as any,
      [{ role: 'user', content: 'hi', turn: 1 }] as any,
      { agentId: 'a', sessionId: 's' },
    );
    assert.match(text, /\[会话转录概览\] a\/s\n/);
    assert.doesNotMatch(text, /类型:|已归档|原始消息|目标:|~|\d{4}-\d{2}-\d{2}/);
    assert.match(text, /（trim 视图：/);
  });

  it('renderTurnDetail includes the turn time anchor from aligned timestamps', () => {
    const messages = [
      { role: 'user', content: '第一轮', turn: 0 },
      { role: 'assistant', content: '第二轮', turn: 1 },
    ];
    const detail = renderTurnDetail(
      messages as any, 1, { agentId: 'a', sessionId: 's' },
      [Date.UTC(2026, 9, 1, 6, 30), Date.UTC(2026, 9, 1, 6, 35)],
    );
    assert.match(detail!.text, /T1（全量，共 1 条消息 ｜ \d{4}-\d{2}-\d{2} \d{2}:\d{2}）/);
  });

  it('session_list renders friendly local timestamps instead of raw ISO strings', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true, status: 200,
      json: async () => ({
        sessions: [{ agentId: 'ph', sessionId: 's-1', title: 't', updatedAt: '2026-10-08T00:00:00Z', messageCount: 1 }],
      }),
    })) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const tools = new Map(feature.getTools().map((tool) => [tool.name, tool]));
      const result = await (tools.get('session_list')!.execute as any)({});
      assert.doesNotMatch(result.text, /T00:00:00Z/, 'ISO 原文不应直接出现');
      assert.match(result.text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ── 线程化引用与关联注入（thread identity + relations） ──────────

describe('renderReferenceReminder thread identity', () => {
  it('upgrades thread-owned references to wt- identity with the anchor generation', () => {
    const text = renderReferenceReminder([
      { agentId: 'ph', sessionId: 's-gen3', title: '被引一代标题', sessionType: 'main', availability: 'ok', threadId: 'wt-x', threadTitle: '线程标题', threadGenerations: 3 },
      { agentId: 'ph', sessionId: 's-plain', title: '普通会话', sessionType: 'main', availability: 'ok' },
    ]);
    // 线程行：首 token 是线程号，括注保留被引一代锚点与代数
    assert.match(text, /- wt-x「线程标题」 — agentId: ph（身份: main，线程对话 · 被引一代: s-gen3「被引一代标题」，共 3 代）/);
    // 非线程引用保持旧形态（混合引用互不干扰）
    assert.match(text, /- s-plain「普通会话」 — agentId: ph（身份: main）/);
    // 有线程引用时给出线程号读取引导
    assert.match(text, /以线程号作 session_read_overview 输入读代际导航/);
  });

  it('omits the thread guide when no reference is thread-owned', () => {
    const text = renderReferenceReminder([
      { agentId: 'a', sessionId: 's-1', title: '', sessionType: 'main', availability: 'ok' },
    ]);
    assert.doesNotMatch(text, /代际导航/);
  });
});

describe('renderThreadRelationsNote', () => {
  const base = { threadId: 'wt-x', componentSize: 3 };

  it('returns null without neighbors（孤立线程 / 降级时无提示节）', () => {
    assert.equal(renderThreadRelationsNote({ ...base, neighbors: [] }), null);
  });

  it('renders neighbors with direction labels, counts and component size', () => {
    const text = renderThreadRelationsNote({
      ...base,
      neighbors: [
        { threadId: 'wt-y', title: '邻居一', agentId: 'ph', direction: 'references' as const, count: 2, lastSeenAt: '2026-11-14T10:00:00.000Z' },
        { threadId: 'wt-z', title: '邻居二', agentId: 'ph', direction: 'referenced-by' as const, count: 1 },
        { threadId: 'wt-w', agentId: 'ph', direction: 'both' as const, count: 5 },
      ],
    });
    assert.match(text!, /\[线程引用关联\] wt-x 的上下游（所在关联群共 3 条线程，含传递关联）：/);
    assert.match(text!, /wt-y「邻居一」 — 该线程引用过（2 次/);
    assert.match(text!, /wt-z「邻居二」 — 引用过该线程（1 次）/);
    assert.match(text!, /wt-w — 双向引用（5 次）/);
    assert.match(text!, /session_read_overview/);
    assert.doesNotMatch(text!, /投影未完全就绪/);
  });

  it('marks partial projections（投影未完全就绪时明示列表可能不全）', () => {
    const text = renderThreadRelationsNote({
      threadId: 'wt-x',
      componentSize: 2,
      partial: true,
      neighbors: [{ threadId: 'wt-y', agentId: 'ph', direction: 'references' as const, count: 1 }],
    });
    assert.match(text!, /投影未完全就绪、列表可能不全/);
  });

  it('caps neighbor lines at the budget with an explicit remainder note', () => {
    const neighbors = Array.from({ length: 10 }, (_, i) => ({
      threadId: `wt-n${i}`, agentId: 'ph', direction: 'references' as const, count: 1,
    }));
    const text = renderThreadRelationsNote({ threadId: 'wt-x', componentSize: 11, neighbors });
    const neighborLines = text!.split('\n').filter(line => line.startsWith('· wt-n'));
    assert.equal(neighborLines.length, 8);
    assert.match(text!, /其余 2 条关联略/);
  });
});

describe('injectSessionReferences thread identity（HTTP 面 mock）', () => {
  const realFetch = globalThis.fetch;
  const relationsPayload = {
    threadId: 'wt-x',
    resolvedThreadId: 'wt-x',
    resolvedThreadTitle: '线程标题',
    generations: 3,
    found: true,
    partial: false,
    neighbors: [{ threadId: 'wt-y', title: '邻居', agentId: 'ph', direction: 'references', count: 2, lastSeenAt: '2026-11-14T10:00:00.000Z' }],
    component: { size: 2, memberThreadIds: ['wt-x', 'wt-y'] },
  };

  function makeCtx(refs: unknown[]) {
    const injected: Array<{ content: string }> = [];
    return {
      ctx: {
        metadata: { 'session-reference': refs },
        agent: {},
        context: { addSystemMessage(content: string) { injected.push({ content }); } },
      } as any,
      injected,
    };
  }

  it('upgrades thread-owned references without injecting relations（关联信息后移到读取面，防 overread）', async () => {
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('thread_relations')) {
        return { ok: true, status: 200, json: async () => relationsPayload } as any;
      }
      return { ok: true, status: 200, json: async () => ({ messages: [] }) } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const { ctx, injected } = makeCtx([{ agentId: 'ph', sessionId: 's-1', title: '被引代', sessionType: 'main' }]);
      await feature.injectSessionReferences(ctx);
      // 契约：只注入一条引用 reminder；兄弟线程的寻址不得出现在其中
      assert.equal(injected.length, 1);
      assert.match(injected[0].content, /- wt-x「线程标题」 — agentId: ph（身份: main，线程对话 · 被引一代: s-1「被引代」，共 3 代）/);
      assert.doesNotMatch(injected[0].content, /\[线程引用关联\]/);
      assert.doesNotMatch(injected[0].content, /wt-y/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('injects a single reference reminder when two references resolve to the same thread', async () => {
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('thread_relations')) {
        return { ok: true, status: 200, json: async () => relationsPayload } as any;
      }
      return { ok: true, status: 200, json: async () => ({ messages: [] }) } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const { ctx, injected } = makeCtx([
        { agentId: 'ph', sessionId: 's-1', title: 'a', sessionType: 'main' },
        { agentId: 'ph', sessionId: 's-2', title: 'b', sessionType: 'main' },
      ]);
      await feature.injectSessionReferences(ctx);
      // 单条引用 reminder：两条引用行都升级到同一线程身份，锚点各自保留
      assert.equal(injected.length, 1);
      assert.match(injected[0].content, /被引一代: s-1「a」/);
      assert.match(injected[0].content, /被引一代: s-2「b」/);
      assert.doesNotMatch(injected[0].content, /wt-y/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('falls back to session identity when the endpoint fails', async () => {
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('thread_relations')) throw new Error('relations down');
      return { ok: true, status: 200, json: async () => ({ messages: [] }) } as any;
    }) as any;
    try {
      const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
      const { ctx, injected } = makeCtx([{ agentId: 'ph', sessionId: 's-1', title: 't', sessionType: 'main' }]);
      await feature.injectSessionReferences(ctx);
      assert.equal(injected.length, 1);
      assert.match(injected[0].content, /- s-1「t」 — agentId: ph（身份: main）/);
      assert.doesNotMatch(injected[0].content, /wt-x/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('read tools attach thread relations（HTTP 面 mock）', () => {
  const realFetch = globalThis.fetch;
  const relationsPayload = {
    threadId: 'wt-x',
    resolvedThreadId: 'wt-x',
    resolvedThreadTitle: '线程标题',
    generations: 3,
    found: true,
    partial: false,
    neighbors: [{ threadId: 'wt-y', title: '邻居', agentId: 'ph', direction: 'references', count: 2, lastSeenAt: '2026-11-14T10:00:00.000Z' }],
    component: { size: 2, memberThreadIds: ['wt-x', 'wt-y'] },
  };

  function toolMap() {
    const feature = new SessionReferenceFeature({ serverOrigin: 'http://server.test' });
    return new Map(feature.getTools().map((tool) => [tool.name, tool]));
  }

  it('session_read_overview (threadId 输入) attaches relations field and note', async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes('thread_relations')) return { ok: true, status: 200, json: async () => relationsPayload } as any;
      if (u.includes('/protoclaw/threads/')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            thread: { threadId: 'wt-x', agentId: 'ph', headSessionTitle: '标题' },
            sessionChainMeta: [{ sessionId: 's-1', title: '第一代', messageCount: 2 }],
          }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => ({}) } as any;
    }) as any;
    try {
      const tools = toolMap();
      const result = await (tools.get('session_read_overview')!.execute as any)({ sessionId: 'wt-x' });
      assert.equal(result.threadId, 'wt-x');
      assert.match(result.text, /\[线程导航\] wt-x「标题」/);
      assert.match(result.text, /\[线程引用关联\] wt-x 的上下游（所在关联群共 2 条线程，含传递关联）：/);
      assert.match(result.text, /wt-y「邻居」 — 该线程引用过（2 次/);
      assert.equal(result.relations.threadId, 'wt-x');
      assert.equal(result.relations.componentSize, 2);
      assert.equal(result.relations.neighbors.length, 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('session_read_overview (sessionId 输入) attaches relations when the session belongs to a thread', async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes('thread_relations')) return { ok: true, status: 200, json: async () => relationsPayload } as any;
      if (u.includes('session_record')) {
        return {
          ok: true, status: 200,
          json: async () => ({ title: '会话标题', messages: [{ role: 'user', content: 'hi', turn: 1 }], timestamps: [] }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => ({}) } as any;
    }) as any;
    try {
      const tools = toolMap();
      const result = await (tools.get('session_read_overview')!.execute as any)({ sessionId: 's-1', agentId: 'ph' });
      assert.equal(result.error, undefined);
      assert.match(result.text, /\[线程引用关联\] wt-x 的上下游/);
      assert.equal(result.relations.neighbors[0].threadId, 'wt-y');
      assert.equal(result.relations.neighbors[0].direction, 'references');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('session_read_thread attaches relations field and note', async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes('thread_relations')) return { ok: true, status: 200, json: async () => relationsPayload } as any;
      if (u.includes('thread_transcript')) {
        return { ok: true, status: 200, json: async () => ({ title: '线程标题', events: [], generations: [] }) } as any;
      }
      return { ok: true, status: 200, json: async () => ({}) } as any;
    }) as any;
    try {
      const tools = toolMap();
      const result = await (tools.get('session_read_thread')!.execute as any)({ threadId: 'wt-x' });
      assert.match(result.text, /\[线程连续对话\] wt-x「线程标题」/);
      assert.match(result.text, /\[线程引用关联\] wt-x 的上下游/);
      assert.match(result.text, /wt-y「邻居」 — 该线程引用过（2 次/);
      assert.equal(result.relations.threadId, 'wt-x');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('omits relations silently when the endpoint fails（读取不受关联降级影响）', async () => {
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      if (u.includes('thread_relations')) throw new Error('relations down');
      if (u.includes('/protoclaw/threads/')) {
        return {
          ok: true, status: 200,
          json: async () => ({ thread: { threadId: 'wt-x', agentId: 'ph', headSessionTitle: '标题' }, sessionChainMeta: [] }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => ({}) } as any;
    }) as any;
    try {
      const tools = toolMap();
      const result = await (tools.get('session_read_overview')!.execute as any)({ sessionId: 'wt-x' });
      assert.equal(result.threadId, 'wt-x');
      assert.equal(result.relations, undefined);
      assert.doesNotMatch(result.text, /线程引用关联/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
