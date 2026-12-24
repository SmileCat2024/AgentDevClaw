import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  extractSearchableMessages,
  searchThreadConversations,
  setupThreadConversationSearchRoute,
} from '../server/routes/thread-conversation-search.js';
import { closeThreadConversationSearchStores } from '../server/shared/thread-conversation-search-store.js';
import { readSessionSnapshotFile } from '../server/shared/session-file-reader.js';
import { segmentGeneration } from '../server/routes/thread-transcript.js';

const FIXTURE_MESSAGES = [
  { role: 'user', text: 'find repeated input', turn: 1, messageIndex: 4 },
  { role: 'tool-call', kind: 'tool-call', text: 'grep {"pattern":"repeated input"}', turn: 2, messageIndex: 8 },
];

test('domain conversation matches user/assistant text only, tooling matches tool rows only', () => {
  const records = [
    { agentId: 'ph', sessionId: 's1', threadId: 'wt-1', title: 'one', updatedAt: '2026-11-01', messages: [
      ...FIXTURE_MESSAGES,
      { role: 'tool', text: 'repeated input was detected', turn: 3, messageIndex: 2 },
      { role: 'assistant', text: 'repeated only', turn: 4, messageIndex: 7 },
    ] },
  ];
  const conversation = searchThreadConversations(records, 'repeated input', { domain: 'conversation' });
  assert.equal(conversation.total, 1);
  assert.deepEqual(conversation.results[0].matches.map((match) => match.role), ['user']);
  const tooling = searchThreadConversations(records, 'repeated input', { domain: 'tooling' });
  assert.equal(tooling.total, 1);
  assert.deepEqual(tooling.results[0].matches.map((match) => match.role), ['tool-call', 'tool']);
  assert.deepEqual(tooling.results[0].matches[0].source, { agentId: 'ph', sessionId: 's1', turn: 2, messageIndex: 8 });
});

test('replayed rows are skipped so a trim successor does not duplicate hits already findable in its predecessor', () => {
  const records = [
    { agentId: 'ph', sessionId: 's1', threadId: 'wt-1', updatedAt: '2026-11-01', messages: [
      { role: 'user', text: 'dedupe me', turn: 1, messageIndex: 0 },
    ] },
    { agentId: 'ph', sessionId: 's2', threadId: 'wt-1', updatedAt: '2026-11-02', messages: [
      { role: 'user', text: 'dedupe me', turn: 1, messageIndex: 2, replayed: true },
      { role: 'user', text: 'new words dedupe me', turn: 3, messageIndex: 5 },
    ] },
  ];
  const result = searchThreadConversations(records, 'dedupe me', { domain: 'conversation' });
  assert.equal(result.total, 1);
  const matches = result.results[0].matches;
  assert.equal(matches.length, 2);
  assert.ok(matches.every((match) => match.source.sessionId === 's1' || match.source.messageIndex === 5));
});

test('search filters by inclusive date bounds before grouping and enforces 50-result cap', () => {
  const records = Array.from({ length: 60 }, (_, index) => ({
    agentId: 'a', sessionId: `s-${index}`, threadId: `wt-${index}`,
    updatedAt: `2026-11-${String(index < 30 ? '08' : '09')}T12:00:00Z`,
    messages: [{ role: 'user', text: 'needle', messageIndex: 0 }],
  }));
  const ranged = searchThreadConversations(records, 'needle', { domain: 'conversation', from: '2026-11-09', to: '2026-11-09' });
  assert.equal(ranged.total, 30);
  assert.ok(ranged.results.every((entry) => entry.updatedAt.startsWith('2026-11-09')));
  const capped = searchThreadConversations(records, 'needle', { domain: 'conversation', limit: 100 });
  assert.equal(capped.total, 60);
  assert.equal(capped.results.length, 50);
});

test('search applies archived-scope filters', () => {
  const records = [
    { agentId: 'a', sessionId: 's1', threadId: 'wt-live', archived: false, messages: [{ role: 'user', text: 'needle', messageIndex: 0 }] },
    { agentId: 'a', sessionId: 's2', threadId: 'wt-archived', archived: true, messages: [{ role: 'assistant', text: 'needle', messageIndex: 0 }] },
  ];
  assert.equal(searchThreadConversations(records, 'needle', { domain: 'conversation', scope: 'main' }).results[0].threadId, 'wt-live');
  assert.equal(searchThreadConversations(records, 'needle', { domain: 'conversation', scope: 'archived' }).results[0].threadId, 'wt-archived');
  assert.equal(searchThreadConversations(records, 'needle light').total, 0);
});

test('search excludes the current thread and current standalone session', () => {
  const records = [
    { agentId: 'a', sessionId: 'current', threadId: 'wt-current', updatedAt: '2026-11-23', messages: [{ role: 'user', text: 'shared needle' }] },
    { agentId: 'a', sessionId: 'prior', threadId: 'wt-current', updatedAt: '2026-11-22', messages: [{ role: 'user', text: 'shared needle from prior generation' }] },
    { agentId: 'b', sessionId: 'other', threadId: 'wt-other', updatedAt: '2026-11-21', messages: [{ role: 'user', text: 'shared needle elsewhere' }] },
  ];
  const threadFiltered = searchThreadConversations(records, 'shared needle', { excludeThreadId: 'wt-current' });
  assert.equal(threadFiltered.total, 1);
  assert.equal(threadFiltered.results[0].threadId, 'wt-other');
  const sessionFiltered = searchThreadConversations([
    { ...records[0], threadId: '', sessionId: 'standalone' }, records[2],
  ], 'shared needle', { excludeSession: { agentId: 'a', sessionId: 'standalone' } });
  assert.equal(sessionFiltered.total, 1);
  assert.equal(sessionFiltered.results[0].threadId, 'wt-other');
});

test('extraction clips oversized message text by role and flags truncation', () => {
  const rows = extractSearchableMessages([
    { role: 'user', turn: 1, content: 'u'.repeat(20000) },
    { role: 'tool', turn: 1, toolCallId: 'c1', content: 't'.repeat(5000) },
    { role: 'assistant', turn: 2, content: '', toolCalls: [{ name: 'grep', args: { pattern: 'x'.repeat(5000) } }] },
    { role: 'system', turn: 3, content: 'sys'.repeat(1000) },
  ], [{ timestamp: 10 }, { timestamp: 11 }, { timestamp: 12 }, { timestamp: 13 }]);
  const userRow = rows.find((row) => row.role === 'user');
  assert.ok(userRow.text.endsWith('…[truncated 20000]'));
  assert.equal(userRow.text.length, 8000 + '…[truncated 20000]'.length);
  const toolRow = rows.find((row) => row.role === 'tool');
  assert.ok(toolRow.text.endsWith('…[truncated 5000]'));
  assert.equal(toolRow.text.length, 1200 + '…[truncated 5000]'.length);
  const callRow = rows.find((row) => row.role === 'tool-call');
  assert.ok(callRow.text.startsWith('grep {"pattern":"xxxx'));
  assert.ok(callRow.text.includes('…[truncated '));
  // system 行会被抽取（重放标记需要它），但不在任何搜索域里。
  assert.ok(rows.some((row) => row.role === 'system'));
  assert.equal(rows[0].timestamp, 10);
});

// ── 等价性：新路径（SQLite 候选筛选 + 纯函数）与「抽取输出直接交给纯函数」 ──
//
// 参照实现刻意不依赖新存储层：抽取用路由导出的 extractSearchableMessages，
// 重放标记用 segmentGeneration 就地复刻旧实现那三行，再走未改动的纯函数。
// 两边都命中同一批语料，结果必须逐字段相同。

const CORPUS_ROOT_NAME = 'thread-search-equivalence-';

function markReplayedInTest(rows, messages, handoff) {
  if (!handoff) return rows;
  const seg = segmentGeneration({ messages, handoff });
  if (seg.boundary !== 'accounted') return rows;
  for (const row of rows) {
    if (row.messageIndex >= seg.offset && row.messageIndex < seg.seedEnd) row.replayed = true;
  }
  return rows;
}

function sessionFile(messages, enrichedImages = []) {
  return JSON.stringify({ runtime: { context: { messages, enrichedMessages: enrichedImages } } });
}

async function writeCorpus(root) {
  const sessionsRoot = path.join(root, 'sessions');
  const threadsRoot = path.join(root, 'threads');
  await fs.mkdir(path.join(sessionsRoot, 'a'), { recursive: true });
  await fs.mkdir(path.join(sessionsRoot, 'b'), { recursive: true });
  await fs.mkdir(path.join(threadsRoot, 'threads'), { recursive: true });

  // a-s1 / a-s2 同线程：合起来超过每线程 12 条命中，截断必须两边一致。
  const threadHits = Array.from({ length: 9 }, (_, i) => ({ role: 'user', turn: i + 1, content: `alpha needle hit ${i}` }));
  await fs.writeFile(path.join(sessionsRoot, 'a', 'a-s1.json'), sessionFile(threadHits, threadHits.map((_, i) => ({ timestamp: 100 + i }))));
  await fs.writeFile(path.join(sessionsRoot, 'a', 'a-s2.json'), sessionFile(
    Array.from({ length: 7 }, (_, i) => ({ role: 'assistant', turn: 20 + i, content: `alpha needle more ${i}` })),
  ));
  // 独立会话（无线程）：中英文、标点、大小写、长文本截断、工具行与工具调用行。
  await fs.writeFile(path.join(sessionsRoot, 'a', 'a-s3.json'), sessionFile([
    { role: 'system', turn: 0, content: 'system prompt needle' },
    { role: 'user', turn: 1, content: '中文检索：needle，with,commas. 混合 NEEDLE 大小写' },
    { role: 'assistant', turn: 1, content: 'İstanbul NEEDLE 回答', toolCalls: [{ name: 'grep', args: { pattern: 'needle' } }] },
    { role: 'tool', turn: 2, toolCallId: 'c1', content: 'needle tool result 工具结果' },
    { role: 'user', turn: 3, content: `长文本 ${'long '.repeat(4000)}needle tail` },
    { role: 'user', turn: 4, content: '   ' },
    { role: 'assistant', turn: 5, content: [{ type: 'text', text: 'array content needle' }, { type: 'image', url: 'x' }] },
  ], [{ timestamp: 1 }, { timestamp: 2 }, { timestamp: 3 }, { timestamp: 4 }, { timestamp: 5 }, { timestamp: 6 }, { timestamp: 7 }]));
  // 已归档会话。
  await fs.writeFile(path.join(sessionsRoot, 'a', 'a-s4.json'), sessionFile([
    { role: 'user', turn: 1, content: 'archived needle note' },
    { role: 'tool', turn: 2, toolCallId: 'c2', content: 'archived needle tool result' },
  ]));
  // 重放会话：种子段来自 handoff 账目，重放行不得参与命中。
  await fs.writeFile(path.join(sessionsRoot, 'a', 'a-s5.json'), sessionFile([
    { role: 'user', turn: 1, content: 'seed line needle' },
    { role: 'assistant', turn: 1, content: 'seed answer needle' },
    { role: 'user', turn: 5, content: 'fresh line needle' },
  ]));
  // 另一 agent 的线程会话。
  await fs.writeFile(path.join(sessionsRoot, 'b', 'b-s1.json'), sessionFile([
    { role: 'user', turn: 1, content: 'alpha needle from b' },
    { role: 'tool', turn: 2, toolCallId: 'c9', content: 'needle tool from b' },
  ]));

  const sessionsByAgent = {
    a: [
      { id: 'a-s1', fileMtimeMs: 1000, fileSize: 1000, title: 'alpha thread one', updatedAt: '2026-11-01T10:00:00Z' },
      { id: 'a-s2', fileMtimeMs: 1000, fileSize: 1000, title: 'alpha thread two', updatedAt: '2026-11-02T10:00:00Z' },
      { id: 'a-s3', fileMtimeMs: 1000, fileSize: 1000, title: 'standalone', updatedAt: '2026-11-03T10:00:00Z' },
      { id: 'a-s4', fileMtimeMs: 1000, fileSize: 1000, title: 'archived', updatedAt: '2026-11-04T10:00:00Z', archived: true },
      { id: 'a-s5', fileMtimeMs: 1000, fileSize: 1000, title: 'replay', updatedAt: '2026-11-05T10:00:00Z', metadata: { handoffId: 'h-1' } },
    ],
    b: [
      { id: 'b-s1', fileMtimeMs: 1000, fileSize: 1000, title: 'b thread', updatedAt: '2026-11-06T10:00:00Z' },
    ],
  };
  const threadIndex = { threads: [
    { agentId: 'a', threadId: 'wt-alpha', title: 'Alpha Thread', sessionIds: ['a-s1', 'a-s2'] },
    { agentId: 'a', threadId: 'wt-replay', title: 'Replay Thread', sessionIds: ['a-s5'] },
    { agentId: 'b', threadId: 'wt-b', title: 'B Thread', sessionIds: ['b-s1'] },
  ] };
  await fs.writeFile(path.join(threadsRoot, 'index.json'), JSON.stringify(threadIndex));
  return {
    sessionsRoot,
    threadsRoot,
    sessionsByAgent,
    handoffs: {
      'h-1': {
        schemaVersion: 2,
        content: {
          seedMessages: [
            { role: 'user', turn: 1, content: 'seed line needle' },
            { role: 'assistant', turn: 1, content: 'seed answer needle' },
          ],
          seedBoundary: { seedMessageCount: 2, appendedInjection: [] },
        },
        states: [],
        identity: {},
        bookkeeping: { seedKind: 'trim+seed' },
      },
    },
    agentIds: ['a', 'b'],
  };
}

/** 参照实现：会话索引里每个可读会话抽取出的行，按旧记录形状交给纯函数。 */
async function referenceResult(corpus, query, { agents, domain, scope, from, to, excludeThreadId, excludeSession, limit, offset }) {
  const records = [];
  for (const agentId of agents || corpus.agentIds) {
    for (const session of corpus.sessionsByAgent[agentId]) {
      const snapshot = await readSessionSnapshotFile(
        path.join(corpus.sessionsRoot, agentId, `${session.id}.json`),
      );
      const context = snapshot.runtime.context || {};
      const messages = Array.isArray(context.messages) ? context.messages : [];
      const rows = extractSearchableMessages(messages, Array.isArray(context.enrichedMessages) ? context.enrichedMessages : []);
      const handoff = session.metadata?.handoffId ? corpus.handoffs[session.metadata.handoffId] : null;
      const thread = threadOf(corpus, agentId, session.id);
      records.push({
        agentId,
        sessionId: session.id,
        threadId: thread.threadId || null,
        threadTitle: thread.title || '',
        title: (session.title || '').trim(),
        updatedAt: (session.updatedAt || '').trim(),
        archived: session.archived === true,
        messages: markReplayedInTest(rows, messages, handoff),
      });
    }
  }
  return searchThreadConversations(records, query, { domain, scope, from, to, excludeThreadId, excludeSession, limit, offset });
}

function threadOf(corpus, agentId, sessionId) {
  for (const thread of corpus.threads) {
    if (thread.agentId !== agentId || !thread.sessionIds.includes(sessionId)) continue;
    return { threadId: thread.threadId, title: thread.title };
  }
  return {};
}

/** 与路由同口径的参数归一化（这部分逻辑本工单未改，参照实现复用）。 */
function searchOptions(query) {
  const excludeAgentId = typeof query.excludeAgentId === 'string' ? query.excludeAgentId.trim() : '';
  const excludeSessionId = typeof query.excludeSessionId === 'string' ? query.excludeSessionId.trim() : '';
  return {
    domain: query.domain,
    scope: query.scope === 'main' || query.scope === 'archived' ? query.scope : 'all',
    from: typeof query.from === 'string' ? query.from : undefined,
    to: typeof query.to === 'string' ? query.to : undefined,
    excludeSession: excludeAgentId && excludeSessionId ? { agentId: excludeAgentId, sessionId: excludeSessionId } : undefined,
    limit: Number(query.limit) || 50,
    offset: Number(query.offset) || 0,
  };
}

function excludedThreadIdFor(corpus, query) {
  const agentId = typeof query.excludeAgentId === 'string' ? query.excludeAgentId.trim() : '';
  const sessionId = typeof query.excludeSessionId === 'string' ? query.excludeSessionId.trim() : '';
  if (!agentId || !sessionId) return undefined;
  return threadOf(corpus, agentId, sessionId).threadId || undefined;
}

test('SQLite candidate filtering returns exactly the pure-function results', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), CORPUS_ROOT_NAME));
  try {
    const corpus = await writeCorpus(root);
    corpus.threads = JSON.parse(await fs.readFile(path.join(corpus.threadsRoot, 'index.json'), 'utf8')).threads;
    const routes = new Map();
    setupThreadConversationSearchRoute({ get: (route, handler) => routes.set(route, handler) }, {
      discoverAgents: async () => corpus.agentIds.map((id) => ({ id })),
      readSessionIndex: async (agentId) => ({ revision: 7, sessions: corpus.sessionsByAgent[agentId] }),
      getAgentSessionDir: (agentId) => path.join(corpus.sessionsRoot, agentId),
      threadsRoot: corpus.threadsRoot,
      getSessionFilePath: (agentId, sessionId) => path.join(corpus.sessionsRoot, agentId, `${sessionId}.json`),
      readHandoff: async (agentId, handoffId) => corpus.handoffs[handoffId] || null,
    }, { warmupDelayMs: 0 });
    const call = async (query) => {
      let body;
      const res = { status() { return this; }, json(value) { body = value; return this; } };
      let nextError;
      await routes.get('/protoclaw/search_conversations')({ query }, res, (error) => { nextError = error; });
      assert.equal(nextError, undefined, `route failed: ${nextError?.message || ''}`);
      return body;
    };

    // Count actual text comparisons by SQLite; keep the real route, database and query.
    const prepare = DatabaseSync.prototype.prepare;
    const instrumented = new WeakSet();
    const comparedTexts = [];
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (!instrumented.has(this)) {
        instrumented.add(this);
        this.function('instr', (text, term) => {
          comparedTexts.push(text);
          return text.includes(term) ? 1 : 0;
        });
      }
      return prepare.call(this, sql);
    });
    await call({ q: 'needle', domain: 'tooling', agentId: 'a' });
    assert.ok(comparedTexts.includes('archived needle tool result'), 'the unfiltered search sees the archived tool text');
    comparedTexts.length = 0;
    const scoped = await call({ q: 'needle', domain: 'tooling', agentId: 'a', from: '2026-11-03', to: '2026-11-03' });
    assert.equal(scoped.total, 1);
    assert.ok(comparedTexts.includes('needle tool result 工具结果'), 'the filtered search still matches in-range tool text');
    assert.ok(!comparedTexts.includes('archived needle tool result'), 'out-of-range tool text must not be compared');
    comparedTexts.length = 0;
    assert.equal((await call({ q: 'needle', domain: 'tooling', agentId: 'a', scope: 'archived' })).total, 1);
    assert.deepEqual(comparedTexts, ['archived needle tool result'], 'only archived tool text is compared');
    comparedTexts.length = 0;
    assert.equal((await call({ q: 'needle', domain: 'tooling', from: '2026-11-07' })).total, 0);
    assert.deepEqual(comparedTexts, [], 'an empty date range has no tool text to compare');
    t.mock.restoreAll();
    closeThreadConversationSearchStores(); // Reopen with SQLite's built-in instr for result equivalence.

    const queries = [
      { q: 'alpha needle', domain: 'conversation' },
      { q: 'needle', domain: 'conversation' },
      { q: 'needle', domain: 'tooling' },
      { q: 'needle', domain: 'tooling', scope: 'archived', from: '2026-11-04', to: '2026-11-04' },
      { q: 'needle', domain: 'tooling', from: '2026-11-03T18:00:00+08:00', to: '2026-11-06', limit: '1', offset: '1' },
      { q: 'alpha needle hit', domain: 'conversation', from: '2026-11-01', to: '2026-11-02' },
      { q: 'NEEDLE', domain: 'conversation' },
      { q: '中文检索', domain: 'conversation' },
      { q: 'needle,with', domain: 'conversation' },
      { q: 'İstanbul', domain: 'conversation' },
      { q: 'needle tail', domain: 'conversation' },
      { q: 'n', domain: 'conversation' },
      { q: '  alpha   needle  ', domain: 'conversation' },
      { q: 'alpha needle', domain: 'conversation', from: '2026-11-02' },
      { q: 'alpha needle', domain: 'conversation', to: '2026-11-02' },
      { q: 'alpha needle', domain: 'conversation', from: '2026-11-01', to: '2026-11-02' },
      { q: 'needle', domain: 'conversation', scope: 'main' },
      { q: 'needle', domain: 'conversation', scope: 'archived' },
      { q: 'needle', domain: 'conversation', excludeAgentId: 'a', excludeSessionId: 'a-s1' },
      { q: 'needle', domain: 'conversation', excludeAgentId: 'b', excludeSessionId: 'b-s1' },
      { q: 'alpha needle', domain: 'conversation', agentId: 'a' },
      { q: 'alpha needle', domain: 'conversation', limit: '2' },
      { q: 'alpha needle', domain: 'conversation', limit: '1', offset: '1' },
      { q: 'alpha needle', domain: 'conversation', limit: '500' },
      { q: 'alpha needle', domain: 'conversation', scope: 'all', limit: '3', offset: '2' },
    ];

    const envelope = (result) => ({
      total: result.total,
      results: result.results,
      offset: result.offset,
      requestedLimit: result.requestedLimit,
      maxResults: result.maxResults,
      limitCapped: result.limitCapped,
    });

    for (const query of queries) {
      const body = await call(query);
      assert.equal(body.indexCoverage, undefined, `unexpected coverage for ${JSON.stringify(query)}`);
      const expected = await referenceResult(corpus, query.q, {
        ...searchOptions(query),
        agents: query.agentId ? query.agentId.split(',').map((id) => id.trim()) : corpus.agentIds,
        excludeThreadId: excludedThreadIdFor(corpus, query),
      });
      assert.deepEqual(envelope(body), envelope(expected), `mismatch for ${JSON.stringify(query)}`);
    }

    // 语料自检：线程截断确实触发（9 + 7 条命中只留下 12 条）。
    const threadBody = await call({ q: 'alpha needle', domain: 'conversation', agentId: 'a', scope: 'all' });
    const alphaThread = threadBody.results.find((entry) => entry.threadId === 'wt-alpha');
    assert.equal(alphaThread.matches.length, 12);
    // 重放行（种子段，messageIndex 0/1）不入库，只剩后继新消息（2）参与命中。
    const replayBody = await call({ q: 'needle', domain: 'conversation' });
    const replayThread = replayBody.results.find((entry) => entry.threadId === 'wt-replay');
    assert.deepEqual(replayThread.matches.map((match) => match.source.messageIndex), [2]);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('search route requires domain, honors agentId filter, and returns grouped matches', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-route-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const threadsRoot = path.join(root, 'threads');
    await fs.mkdir(path.join(sessionsRoot, 'a'), { recursive: true });
    await fs.mkdir(path.join(sessionsRoot, 'b'), { recursive: true });
    await fs.mkdir(path.join(threadsRoot, 'threads'), { recursive: true });
    await fs.writeFile(path.join(sessionsRoot, 'a', 's1.json'), JSON.stringify({ runtime: { context: { messages: [
      { role: 'user', turn: 1, content: 'handoff issue needle' },
      { role: 'assistant', turn: 1, content: 'I see the handoff issue' },
    ], enrichedMessages: [{ timestamp: 10 }, { timestamp: 11 }] } } }));
    await fs.writeFile(path.join(sessionsRoot, 'b', 's1.json'), JSON.stringify({ runtime: { context: { messages: [
      { role: 'user', turn: 1, content: 'handoff issue from other agent' },
    ], enrichedMessages: [{ timestamp: 10 }] } } }));
    await fs.writeFile(path.join(threadsRoot, 'index.json'), JSON.stringify({ threads: [
      { agentId: 'a', workspaceId: 'b', threadId: 'wt-current', title: 'current', sessionIds: ['s1'] },
      { agentId: 'b', threadId: 'wt-other', title: 'other', sessionIds: ['s1'] },
    ] }));
    const routes = new Map();
    setupThreadConversationSearchRoute({ get: (route, handler) => routes.set(route, handler) }, {
      discoverAgents: async () => [{ id: 'a' }, { id: 'b' }],
      readSessionIndex: async (agentId) => ({ revision: 1, sessions: agentId === 'a'
        ? [{ id: 's1', fileMtimeMs: 1, fileSize: 100, title: 'session', updatedAt: '2026-11-09' }]
        : [{ id: 's1', fileMtimeMs: 1, fileSize: 100, title: 'other', updatedAt: '2026-11-08' }] }),
      getAgentSessionDir: (agentId) => path.join(root, 'sessions', agentId),
      threadsRoot,
      getSessionFilePath: (agentId, sessionId) => path.join(root, 'sessions', agentId, `${sessionId}.json`),
      readHandoff: async () => null,
    }, { warmupDelayMs: 0 });
    const call = async (query) => {
      let body;
      let statusCode = 200;
      const res = { status(code) { statusCode = code; return this; }, json(value) { body = value; return this; } };
      let nextError;
      await routes.get('/protoclaw/search_conversations')({ query }, res, (error) => { nextError = error; });
      return { body, statusCode, nextError };
    };
    // domain 缺省 → 400（分流必须显式指定）。
    const missing = await call({ q: 'handoff issue' });
    assert.equal(missing.statusCode, 400);
    // agentId 过滤（与寻址参数同名，值可逗号分隔多值）：只搜工作空间 a，b 的会话不参与。
    const filtered = await call({ q: 'handoff issue', domain: 'conversation', agentId: 'a' });
    assert.equal(filtered.nextError, undefined);
    assert.equal(filtered.statusCode, 200);
    assert.equal(filtered.body.total, 1);
    assert.equal(filtered.body.results[0].matches[0].source.agentId, 'a');
    assert.deepEqual(filtered.body.results[0].matches[0].source, { agentId: 'a', sessionId: 's1', turn: 1, messageIndex: 0 });
    // 无 agentId → 全空间。
    const all = await call({ q: 'handoff issue', domain: 'conversation' });
    assert.equal(all.body.total, 2);
    const excludingCurrentThread = await call({
      q: 'handoff issue', domain: 'conversation', excludeAgentId: 'a', excludeSessionId: 's1',
    });
    assert.equal(excludingCurrentThread.nextError, undefined);
    assert.equal(excludingCurrentThread.body.total, 1);
    assert.equal(excludingCurrentThread.body.results[0].threadId, 'wt-other');
    // 多值（宽容通道）：a,b 并集 = 全空间（两空间各有命中）。
    // split 语义退化为整串精确匹配时此断言会失败（'a,b' 匹配不到任何空间 → 0）。
    const multi = await call({ q: 'handoff issue', domain: 'conversation', agentId: 'a,b' });
    assert.equal(multi.body.total, all.body.total);
    // 响应外壳字段保持不变。
    assert.equal(all.body.totalThreads, all.body.total);
    assert.equal(all.body.maxResults, 50);
    assert.equal(all.body.requestedLimit, 50);
    assert.equal(all.body.limitCapped, false);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a session that cannot be read contributes metadata but no matches and is not reported as pending (R3)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-unreadable-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const threadsRoot = path.join(root, 'threads');
    await fs.mkdir(path.join(sessionsRoot, 'a'), { recursive: true });
    await fs.mkdir(path.join(threadsRoot, 'threads'), { recursive: true });
    await fs.writeFile(path.join(sessionsRoot, 'a', 'ok.json'), JSON.stringify({ runtime: { context: { messages: [
      { role: 'user', turn: 1, content: 'readable needle' },
    ], enrichedMessages: [] } } }));
    const routes = new Map();
    setupThreadConversationSearchRoute({ get: (route, handler) => routes.set(route, handler) }, {
      discoverAgents: async () => [{ id: 'a' }],
      readSessionIndex: async () => ({ revision: 1, sessions: [
        { id: 'ok', fileMtimeMs: 1, fileSize: 10, title: 'ok', updatedAt: '2026-11-01' },
        { id: 'gone', fileMtimeMs: 2, fileSize: 10, title: 'gone', updatedAt: '2026-11-02' },
      ] }),
      getAgentSessionDir: () => path.join(sessionsRoot, 'a'),
      threadsRoot,
      getSessionFilePath: (agentId, sessionId) => path.join(sessionsRoot, 'a', `${sessionId}.json`),
      readHandoff: async () => null,
    }, { warmupDelayMs: 0 });
    let body;
    await routes.get('/protoclaw/search_conversations')(
      { query: { q: 'needle', domain: 'conversation' } },
      { status() { return this; }, json(value) { body = value; return this; } },
      (error) => { throw error; },
    );
    assert.equal(body.total, 1);
    assert.deepEqual(body.results[0].matches.map((match) => match.source.sessionId), ['ok']);
    // 返修 R3：读不到的会话每次同步都会重试，不计入 pendingSessions，也不进覆盖信息——
    // 否则一个文件已不存在的会话会让每一次搜索都被标成降级。
    assert.equal(body.indexCoverage, undefined, 'no coverage block when nothing is pending');
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an agent without a session directory is skipped instead of failing the whole search (R7)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-nodir-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const threadsRoot = path.join(root, 'threads');
    // 只有 a 有会话目录；b 是全新安装 / 新加入的 agent（无目录、无库文件）。
    await fs.mkdir(path.join(sessionsRoot, 'a'), { recursive: true });
    await fs.mkdir(path.join(threadsRoot, 'threads'), { recursive: true });
    await fs.writeFile(path.join(sessionsRoot, 'a', 's1.json'), JSON.stringify({ runtime: { context: { messages: [
      { role: 'user', turn: 1, content: 'readable needle' },
    ], enrichedMessages: [] } } }));
    const missingDir = path.join(sessionsRoot, 'b');
    const indexReads = [];
    const routes = new Map();
    setupThreadConversationSearchRoute({ get: (route, handler) => routes.set(route, handler) }, {
      discoverAgents: async () => [{ id: 'a' }, { id: 'b' }],
      readSessionIndex: async (agentId) => {
        indexReads.push(agentId);
        return { revision: 1, sessions: agentId === 'a'
          ? [{ id: 's1', fileMtimeMs: 1, fileSize: 10, title: 'ok', updatedAt: '2026-11-01' }]
          : [] };
      },
      getAgentSessionDir: (agentId) => path.join(sessionsRoot, agentId),
      threadsRoot,
      getSessionFilePath: (agentId, sessionId) => path.join(sessionsRoot, agentId, `${sessionId}.json`),
      readHandoff: async () => null,
    }, { warmupDelayMs: 0 });
    let body;
    let statusCode = 200;
    let nextError;
    await routes.get('/protoclaw/search_conversations')(
      { query: { q: 'needle', domain: 'conversation' } },
      { status(code) { statusCode = code; return this; }, json(value) { body = value; return this; } },
      (error) => { nextError = error; },
    );
    // 不能 500：没有会话目录的 agent 只是不参与，其余 agent 照常出结果。
    assert.equal(nextError, undefined, `route failed: ${nextError?.message || ''}`);
    assert.equal(statusCode, 200);
    assert.equal(body.total, 1);
    assert.deepEqual(body.results[0].matches.map((match) => match.source.agentId), ['a']);
    assert.equal(body.indexCoverage, undefined);
    // 连会话索引都不读：它在读取时会把目录建出来（ensureDir），之后就分不清
    // 「本来没有目录」和「刚被建出来」。
    assert.deepEqual(indexReads, ['a']);
    // 不为它建目录，也不建库文件。
    await assert.rejects(() => fs.stat(missingDir), { code: 'ENOENT' });
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('coverage reports pending sessions with only the new response shape (R3)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-coverage-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const threadsRoot = path.join(root, 'threads');
    await fs.mkdir(path.join(sessionsRoot, 'a'), { recursive: true });
    await fs.mkdir(path.join(threadsRoot, 'threads'), { recursive: true });
    // 默认预算 100 个会话：给 101 个，必然留下 1 个没轮到重建。每个会话一行正文，
    // 便于断言 indexedChars。
    const sessions = [];
    for (let i = 0; i < 101; i++) {
      await fs.writeFile(path.join(sessionsRoot, 'a', `s${i}.json`), JSON.stringify({ runtime: { context: { messages: [
        { role: 'user', turn: 1, content: 'readable needle' },
      ], enrichedMessages: [] } } }));
      sessions.push({ id: `s${i}`, fileMtimeMs: i + 1, fileSize: 10, title: `t${i}`, updatedAt: '2026-11-01' });
    }
    const routes = new Map();
    setupThreadConversationSearchRoute({ get: (route, handler) => routes.set(route, handler) }, {
      discoverAgents: async () => [{ id: 'a' }],
      readSessionIndex: async () => ({ revision: 1, sessions }),
      getAgentSessionDir: () => path.join(sessionsRoot, 'a'),
      threadsRoot,
      getSessionFilePath: (agentId, sessionId) => path.join(sessionsRoot, 'a', `${sessionId}.json`),
      readHandoff: async () => null,
    }, { warmupDelayMs: 0 });
    let body;
    await routes.get('/protoclaw/search_conversations')(
      { query: { q: 'needle', domain: 'conversation' } },
      { status() { return this; }, json(value) { body = value; return this; } },
      (error) => { throw error; },
    );
    assert.equal(body.indexCoverage.length, 1);
    // 返修 R3：每项只有这三个字段，旧的 droppedToolRows / droppedCallRows / skippedSessions / degraded 已删除。
    assert.deepEqual(Object.keys(body.indexCoverage[0]).sort(), ['agentId', 'indexedChars', 'pendingSessions']);
    assert.equal(body.indexCoverage[0].agentId, 'a');
    assert.equal(body.indexCoverage[0].pendingSessions, 1, 'only the session the budget did not reach');
    // indexedChars 是已存行的 text 长度之和（建好的 100 个会话各一行）。
    assert.equal(body.indexCoverage[0].indexedChars, 'readable needle'.length * 100);
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('date bound validation failures reach next() instead of returning a partial result', async () => {
  const routes = new Map();
  setupThreadConversationSearchRoute({ get: (route, handler) => routes.set(route, handler) }, {
    discoverAgents: async () => [],
    readSessionIndex: async () => ({ revision: 0, sessions: [] }),
    getAgentSessionDir: (agentId) => path.join(os.tmpdir(), `no-such-dir-${agentId}`),
    threadsRoot: path.join(os.tmpdir(), 'no-such-threads'),
    getSessionFilePath: () => '',
    readHandoff: async () => null,
  }, { warmupDelayMs: 0 });
  let nextError;
  await routes.get('/protoclaw/search_conversations')(
    { query: { q: 'needle', domain: 'conversation', from: 'not-a-date' } },
    { status() { return this; }, json() { throw new Error('should not respond'); } },
    (error) => { nextError = error; },
  );
  assert.ok(nextError instanceof TypeError);
});

test('search works before warmup; an explicit post-ready start schedules background indexing once', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-search-warmup-'));
  try {
    const sessionsRoot = path.join(root, 'sessions');
    const threadsRoot = path.join(root, 'threads');
    await fs.mkdir(path.join(sessionsRoot, 'a'), { recursive: true });
    await fs.mkdir(path.join(threadsRoot, 'threads'), { recursive: true });
    await fs.writeFile(path.join(sessionsRoot, 'a', 's1.json'), JSON.stringify({ runtime: { context: { messages: [
      { role: 'user', turn: 1, content: 'warm needle' },
    ], enrichedMessages: [] } } }));
    let reads = 0;
    const s1 = { id: 's1', fileMtimeMs: 1, fileSize: 10, title: 't', updatedAt: '2026-11-01' };
    let sessionIndex = { revision: 1, sessions: [s1] };
    const deps = {
      discoverAgents: async () => [{ id: 'a' }],
      readSessionIndex: async () => sessionIndex,
      getAgentSessionDir: () => path.join(sessionsRoot, 'a'),
      threadsRoot,
      getSessionFilePath: (agentId, sessionId) => { reads += 1; return path.join(sessionsRoot, 'a', `${sessionId}.json`); },
      readHandoff: async () => null,
    };
    const buildRoutes = (options) => {
      const routes = new Map();
      const scheduleIndexWarmup = setupThreadConversationSearchRoute(
        { get: (route, handler) => routes.set(route, handler) }, deps, options);
      return { routes, scheduleIndexWarmup };
    };
    const search = async (routes) => {
      let body;
      await routes.get('/protoclaw/search_conversations')(
        { query: { q: 'needle', domain: 'conversation' } },
        { status() { return this; }, json(value) { body = value; return this; } },
        (error) => { throw error; },
      );
      return body;
    };

    const scheduled = [];
    let unrefCalls = 0;
    const scheduleWarmup = (fn, delay) => {
      scheduled.push({ fn, delay });
      return { unref() { unrefCalls += 1; } };
    };
    const { routes, scheduleIndexWarmup } = buildRoutes({ warmupDelayMs: 25, scheduleWarmup });
    assert.equal(scheduled.length, 0, 'registering routes must not start the warmup clock');
    assert.equal(reads, 0);
    assert.equal((await search(routes)).total, 1, 'an explicit search can index on demand before warmup');
    assert.equal(reads, 1);
    assert.equal(scheduled.length, 0);

    const disabled = buildRoutes({ warmupDelayMs: 0, scheduleWarmup });
    disabled.scheduleIndexWarmup();
    assert.equal(scheduled.length, 0);

    scheduleIndexWarmup();
    scheduleIndexWarmup();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 25);
    assert.equal(unrefCalls, 1);

    const secondPath = path.join(sessionsRoot, 'a', 's2.json');
    await fs.writeFile(secondPath, await fs.readFile(path.join(sessionsRoot, 'a', 's1.json')));
    sessionIndex = { revision: 2, sessions: [s1, { ...s1, id: 's2' }] };
    await scheduled[0].fn();
    assert.equal(reads, 2, 'warmup indexes the new session without rereading the existing one');
    assert.equal((await search(disabled.routes)).total, 2);
    assert.equal(reads, 2, 'the query reuses both index entries');
  } finally {
    closeThreadConversationSearchStores();
    await fs.rm(root, { recursive: true, force: true });
  }
});
