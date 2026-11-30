/**
 * Tests for session-token-refresh module extraction.
 *
 * TDD: written BEFORE the module is created to specify expected behavior.
 *
 * Covers:
 * 1. transformMessagesForTokenCount — pure message transformation logic
 * 2. setupTokenRefreshRoute — route registration
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const dataRoot = mkdtempSync(join(tmpdir(), 'claw-token-refresh-'));
process.env.AGENTDEV_DATA_DIR = dataRoot;
const { transformMessagesForTokenCount, setupTokenRefreshRoute } = await import('../server/routes/session-token-refresh.js');
const { MODEL_CONFIG_PATH, MODEL_PRESETS_PATH } = await import('../server/shared/constants.js');
const { writeSessionIndex, readSessionIndex, closeAllSessionDbs, getPrebuiltSessionFilePath } = await import('../server/shared/session-access.js');
const { readSessionSnapshotFile } = await import('../server/shared/session-file-reader.js');
after(() => {
  closeAllSessionDbs();
  rmSync(dataRoot, { recursive: true, force: true });
});

// ─── Mock helpers ──────────────────────────────────────────────────

function makeMockApp() {
  const routes = [];
  const app = {
    get: (p, ...h) => routes.push(`GET ${p}`),
    post: (p, ...h) => routes.push(`POST ${p}`),
    put: (p, ...h) => routes.push(`PUT ${p}`),
    delete: (p, ...h) => routes.push(`DELETE ${p}`),
  };
  app._routes = routes;
  return app;
}

// ─── 1. transformMessagesForTokenCount ─────────────────────────────

describe('transformMessagesForTokenCount', () => {
  it('should pass through simple user and assistant messages unchanged', () => {
    const input = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.deepEqual(result, [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
    ]);
  });

  it('should prepend system content to the first user message', () => {
    const input = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'What is 2+2?' },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].role, 'user');
    assert.equal(result[0].content, 'You are helpful.\n\nWhat is 2+2?');
  });

  it('should accumulate multiple system messages before the first user', () => {
    const input = [
      { role: 'system', content: 'Rule 1.' },
      { role: 'system', content: 'Rule 2.' },
      { role: 'user', content: 'Go' },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].role, 'user');
    assert.equal(result[0].content, 'Rule 1.\n\nRule 2.\n\nGo');
  });

  it('should change tool role to user', () => {
    const input = [
      { role: 'user', content: 'Run it' },
      { role: 'assistant', content: 'Calling tool' },
      { role: 'tool', content: 'Tool output here' },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result[2].role, 'user');
    assert.equal(result[2].content, 'Tool output here');
  });

  it('should prepend system to tool messages (tool becomes user first)', () => {
    const input = [
      { role: 'system', content: 'System prompt' },
      { role: 'tool', content: 'Tool result' },
    ];
    const result = transformMessagesForTokenCount(input);
    // tool → role changes to 'user' → then system prepend triggers
    assert.equal(result.length, 1);
    assert.equal(result[0].role, 'user');
    assert.equal(result[0].content, 'System prompt\n\nTool result');
  });

  it('should flatten array content blocks using .text', () => {
    const input = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'First part' },
          { type: 'text', text: 'Second part' },
        ],
      },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result[0].content, 'First part\nSecond part');
  });

  it('should JSON.stringify non-string content blocks without .text', () => {
    const input = [
      {
        role: 'user',
        content: [
          { type: 'image', data: 'base64...' },
        ],
      },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result[0].content, JSON.stringify({ type: 'image', data: 'base64...' }));
  });

  it('should JSON.stringify object content', () => {
    const input = [
      { role: 'assistant', content: { nested: 'value' } },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result[0].content, JSON.stringify({ nested: 'value' }));
  });

  it('should JSON.stringify system content that is not a string', () => {
    const input = [
      { role: 'system', content: { rules: ['a', 'b'] } },
      { role: 'user', content: 'Go' },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result[0].content, JSON.stringify({ rules: ['a', 'b'] }) + '\n\nGo');
  });

  it('should create synthetic user message when only system messages exist', () => {
    const input = [
      { role: 'system', content: 'Only system here' },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].role, 'user');
    assert.equal(result[0].content, 'Only system here');
  });

  it('should return empty array for empty input', () => {
    assert.deepEqual(transformMessagesForTokenCount([]), []);
  });

  it('should skip messages with null content', () => {
    const input = [
      { role: 'user', content: null },
      { role: 'assistant', content: 'Valid' },
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].content, 'Valid');
  });

  it('should skip null/undefined message entries', () => {
    const input = [
      null,
      { role: 'user', content: 'Hi' },
      undefined,
    ];
    const result = transformMessagesForTokenCount(input);
    assert.equal(result.length, 1);
    assert.equal(result[0].content, 'Hi');
  });

  it('should accumulate new system messages between user turns', () => {
    const input = [
      { role: 'system', content: 'Sys1' },
      { role: 'user', content: 'First' },
      { role: 'system', content: 'Sys2' },
      { role: 'user', content: 'Second' },
    ];
    const result = transformMessagesForTokenCount(input);
    // Trace: Sys1 accumulated → First gets 'Sys1\n\nFirst' (systemParts cleared)
    //         Sys2 accumulated → Second gets 'Sys2\n\nSecond'
    assert.equal(result.length, 2);
    assert.deepEqual(result, [
      { role: 'user', content: 'Sys1\n\nFirst' },
      { role: 'user', content: 'Sys2\n\nSecond' },
    ]);
  });
});

// ─── 2. setupTokenRefreshRoute ─────────────────────────────────────

describe('setupTokenRefreshRoute', () => {
  it('should register exactly one POST route', () => {
    const app = makeMockApp();
    setupTokenRefreshRoute(app, { json: () => (req, res, next) => next() });
    assert.equal(app._routes.length, 1);
    assert.ok(app._routes.includes('POST /protoclaw/refresh_session_token_count'));
  });

  it('刷新不在运行的会话后，文件和索引都反映新用量，且 revision 推进', async (t) => {
    const agentId = 'token-refresh-agent';
    const sessionId = 'offline-session';
    writeFileSync(MODEL_CONFIG_PATH, JSON.stringify({ defaultModel: {
      provider: 'anthropic', model: 'fixture', baseUrl: 'https://actual-model.invalid', apiKey: 'fixture-key',
    } }));
    writeFileSync(MODEL_PRESETS_PATH, JSON.stringify({
      providers: [{ name: 'mock', endpoints: { anthropic: 'https://example.invalid' } }],
      presets: [{ name: 'mock-preset', protocol: 'anthropic', providerName: 'mock', model: 'fixture' }],
    }));
    const filePath = getPrebuiltSessionFilePath(agentId, sessionId);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify({ runtime: { context: { messages: [{ role: 'user', content: 'hi' }] } } }));
    const { mtimeMs, size } = statSync(filePath);
    const date = '2026-01-01T00:00:00.000Z';
    await writeSessionIndex(agentId, { revision: 7, sessions: [{
      id: sessionId, title: 'Offline', updatedAt: date, fileMtimeMs: mtimeMs, fileSize: size,
      tokenUsage: { inputTokens: 12, outputTokens: 0, totalTokens: 12, lastRequestUsage: { inputTokens: 12 } },
    }] });
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ input_tokens: 42 })));

    let handler;
    setupTokenRefreshRoute({ post: (_path, _middleware, fn) => { handler = fn; } }, { json: () => null });
    let payload;
    await handler({ body: { agentId, sessionId } }, {
      status() { return this; }, json(value) { payload = value; },
    }, (error) => { throw error; });
    assert.deepEqual(payload, { success: true, tokenCount: 42 });
    assert.equal(fetchMock.mock.callCount(), 1);
    const [url, request] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, 'https://actual-model.invalid/v1/messages/count_tokens');
    assert.equal(request.headers['x-api-key'], 'fixture-key');
    assert.equal(JSON.parse(request.body).model, 'fixture');
    assert.equal((await readSessionSnapshotFile(filePath)).runtime.usageStats.lastRequestUsage.inputTokens, 42);
    const index = await readSessionIndex(agentId);
    assert.equal(index.sessions[0].tokenUsage.lastRequestUsage.inputTokens, 42);
    assert.equal(index.sessions[0].tokenUsage.totalTokens, 12, '手动刷新不应清除既有累计用量');
    assert.equal(index.sessions[0].updatedAt, date, '刷新计数不是新的对话活动');
    assert.equal(index.revision, 8);
  });

  it('should be a function', () => {
    assert.equal(typeof setupTokenRefreshRoute, 'function');
  });
});
