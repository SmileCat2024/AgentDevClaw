/**
 * Pure-function tests for session display derivation.
 *
 * Covers three pure helpers that feed the session list read model:
 * 1. extractTokenUsage — pure token usage extraction from parsed session
 * 2. extractLastMessagePreview — pure preview text extraction
 * 3. resolveSessionModelFromRecord — persisted model fields take priority
 *
 * 派生函数的集成路径（快/慢/占位）在 test/session-reconcile.test.js——ADR-0062
 * 把重算逻辑整体搬到对账模块后，本文件只留纯函数。
 *
 * Uses node:test format per project convention (test/*.test.js).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractTokenUsage,
  extractLastMessagePreview,
  resolveSessionModelFromRecord,
} from '../server/routes/session-helpers.js';

// ── 1. extractTokenUsage ──────────────────────────────────────────

describe('extractTokenUsage', () => {
  it('extracts all fields from a well-formed session object', () => {
    const parsed = {
      runtime: {
        usageStats: {
          totalUsage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
          lastRequestUsage: { inputTokens: 200, outputTokens: 100 },
        },
      },
    };
    const result = extractTokenUsage(parsed);
    assert.equal(result.inputTokens, 1000);
    assert.equal(result.outputTokens, 500);
    assert.equal(result.totalTokens, 1500);
    assert.deepEqual(result.lastRequestUsage, { inputTokens: 200, outputTokens: 100 });
  });

  it('returns zeros when runtime.usageStats is missing', () => {
    const result = extractTokenUsage({});
    assert.equal(result.inputTokens, 0);
    assert.equal(result.outputTokens, 0);
    assert.equal(result.totalTokens, 0);
    assert.equal(result.lastRequestUsage, null);
  });

  it('returns zeros when totalUsage is null', () => {
    const parsed = { runtime: { usageStats: { totalUsage: null } } };
    const result = extractTokenUsage(parsed);
    assert.equal(result.inputTokens, 0);
    assert.equal(result.outputTokens, 0);
    assert.equal(result.totalTokens, 0);
  });

  it('handles partial totalUsage (some fields zero/missing)', () => {
    const parsed = {
      runtime: {
        usageStats: {
          totalUsage: { inputTokens: 300 },
        },
      },
    };
    const result = extractTokenUsage(parsed);
    assert.equal(result.inputTokens, 300);
    assert.equal(result.outputTokens, 0);
    assert.equal(result.totalTokens, 0);
    assert.equal(result.lastRequestUsage, null);
  });

  it('passes through lastRequestUsage even when totalUsage is empty', () => {
    const lastReq = { model: 'glm-5.1', inputTokens: 50 };
    const parsed = {
      runtime: {
        usageStats: {
          lastRequestUsage: lastReq,
        },
      },
    };
    const result = extractTokenUsage(parsed);
    assert.deepEqual(result.lastRequestUsage, lastReq);
  });

  it('handles null input gracefully', () => {
    const result = extractTokenUsage(null);
    assert.equal(result.inputTokens, 0);
    assert.equal(result.outputTokens, 0);
    assert.equal(result.totalTokens, 0);
    assert.equal(result.lastRequestUsage, null);
  });
});

// ── 2. extractLastMessagePreview ──────────────────────────────────

describe('extractLastMessagePreview', () => {
  it('extracts last non-system message content', () => {
    const messages = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
    ];
    assert.equal(extractLastMessagePreview(messages), 'Hi there');
  });

  it('skips system messages', () => {
    const messages = [
      { role: 'user', content: 'Question' },
      { role: 'assistant', content: 'Answer' },
      { role: 'system', content: 'system prompt' },
    ];
    assert.equal(extractLastMessagePreview(messages), 'Answer');
  });

  it('returns empty string for empty message array', () => {
    assert.equal(extractLastMessagePreview([]), '');
  });

  it('returns empty string when only system messages exist', () => {
    const messages = [{ role: 'system', content: 'sys' }];
    assert.equal(extractLastMessagePreview(messages), '');
  });

  it('returns empty string when messages have no string content', () => {
    const messages = [
      { role: 'user', content: null },
      { role: 'assistant', content: 42 },
    ];
    assert.equal(extractLastMessagePreview(messages), '');
  });

  it('collapses whitespace in preview', () => {
    const messages = [
      { role: 'user', content: 'line1\n\n  line2\t\tend' },
    ];
    assert.equal(extractLastMessagePreview(messages), 'line1 line2 end');
  });

  it('truncates to 140 characters', () => {
    const longText = 'A'.repeat(200);
    const messages = [{ role: 'user', content: longText }];
    const result = extractLastMessagePreview(messages);
    assert.equal(result.length, 140);
    assert.equal(result, 'A'.repeat(140));
  });

  it('handles null input gracefully', () => {
    assert.equal(extractLastMessagePreview(null), '');
  });
});

// ── 3. resolveSessionModelFromRecord fast-path regression guard ───

describe('resolveSessionModelFromRecord — fast-path regression guard', () => {
  // This test directly guards against the bug where the fast path variable
  // was renamed from sType to sTypeFP but the return object still referenced
  // the old name, causing a ReferenceError that was silently caught.
  it('correctly resolves sessionType for main sessions', () => {
    const record = { modelName: 'glm-5.1', contextLength: 200000 };
    const result = resolveSessionModelFromRecord(record, { default: { modelName: 'fallback' } }, 'main', {});
    assert.equal(result.modelName, 'glm-5.1');
    assert.equal(result.contextLength, 200000);
  });

  it('defaults to main role when sessionType is empty and no metadata hint', () => {
    const record = {};
    const map = { default: { modelName: 'default-model', contextLength: 200000 } };
    const result = resolveSessionModelFromRecord(record, map, '', {});
    assert.equal(result.modelName, 'default-model');
  });
});
