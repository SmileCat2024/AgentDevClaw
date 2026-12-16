/**
 * 接续包解析（server/shared/handoff-payload.js）— ADR-0074 D7。
 *
 * 单一 schema（ContinuityPackage，schemaVersion 2）：content / states / identity /
 * bookkeeping。消费端读取规范结构，不存在字段名回退链，纯文本兜底已退役；
 * 存量 v1 包只在 normalizeHandoffPackage 的版本分支经框架
 * parseLegacyContinuityPackage 这一个显式入口兼容读取。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { parseHandoffContent, normalizeHandoffPackage } from '../server/shared/handoff-payload.js';

describe('parseHandoffContent 接续包单一 schema', () => {
  test('解析 v2 规范包：content / states / identity / bookkeeping 各归其位', () => {
    const raw = JSON.stringify({
      schemaVersion: 2,
      content: {
        seedMessages: [{ role: 'user', content: '裁剪历史', turn: 0 }],
        seedBoundary: { seedMessageCount: 1, appendedInjection: [] },
        sourceSummary: '摘要正文',
        importantFiles: ['a.js'],
        importantSkills: ['deploy'],
        fileRanges: { 'a.js': '1-10' },
        appendix: { kind: 'recent-user-input', content: '用户最近输入原文' },
      },
      states: [{ featureName: 'todo', protocol: 'claw.todo-continuity.v1', state: { tasks: [] } }],
      identity: {
        packageId: 'handoff-x',
        sourceSessionId: 'src-1',
        mode: 'trim-transcript-with-summary',
        sourceCallIndex: 4,
      },
      bookkeeping: { createdAt: '2026-01-01T00:00:00.000Z', seedKind: 'message-replay' },
    });
    const parsed = parseHandoffContent(raw, '/fake/path.json');
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(parsed.content.sourceSummary, '摘要正文');
    assert.deepEqual(parsed.content.importantFiles, ['a.js']);
    assert.deepEqual(parsed.content.importantSkills, ['deploy']);
    assert.deepEqual(parsed.content.fileRanges, { 'a.js': '1-10' });
    assert.deepEqual(parsed.content.appendix, { kind: 'recent-user-input', content: '用户最近输入原文' });
    assert.equal(parsed.content.seedMessages.length, 1);
    assert.equal(parsed.identity.mode, 'trim-transcript-with-summary');
    assert.equal(parsed.identity.packageId, 'handoff-x');
    assert.equal(parsed.identity.sourceSessionId, 'src-1');
    assert.equal(parsed.identity.sourceCallIndex, 4);
    assert.equal(parsed.states.length, 1);
    assert.equal(parsed.states[0].featureName, 'todo');
    assert.equal(parsed.bookkeeping.seedKind, 'message-replay');
  });

  test('branch 导入包（无 seed / 摘要，只有 states 与 identity）可解析', () => {
    const raw = JSON.stringify({
      schemaVersion: 2,
      content: { seedMessages: [] },
      states: [{
        featureName: 'model-selection',
        protocol: 'generic',
        state: { presetName: 'current-choice' },
      }],
      identity: { sourceSessionId: 'source-session', mode: 'branch' },
    });
    const parsed = parseHandoffContent(raw, '/fake/branch-continuity.json');
    assert.equal(parsed.identity.mode, 'branch');
    assert.equal(parsed.identity.sourceSessionId, 'source-session');
    assert.equal(parsed.states.length, 1);
    assert.deepEqual(parsed.states[0].state, { presetName: 'current-choice' });
    assert.deepEqual(parsed.content.seedMessages, []);
    assert.equal(parsed.content.sourceSummary, undefined);
  });

  test('当前版本不匹配直接拒绝（不做迁移、不静默降级）', () => {
    assert.throws(
      () => parseHandoffContent(JSON.stringify({
        schemaVersion: 99,
        content: { seedMessages: [] },
        states: [],
        identity: {},
      }), '/fake/path.json'),
      /解析 handoff 内容失败.*Unsupported continuity package schemaVersion/,
    );
  });

  test('未知字段直接拒绝（严格 schema，无字段名回退链）', () => {
    assert.throws(
      () => parseHandoffContent(JSON.stringify({
        schemaVersion: 2,
        content: { seedMessages: [] },
        states: [],
        identity: {},
        unexpectedField: true,
      }), '/fake/path.json'),
      /解析 handoff 内容失败.*unknown field/,
    );
  });

  test('v1 存量包只在版本分支经单一传统入口兼容读取（归一化为 v2）', () => {
    const raw = JSON.stringify({
      schemaVersion: 1,
      handoffId: 'handoff-x',
      mode: 'trim-transcript-with-summary',
      sourceSessionId: 'src-1',
      sourceSummary: 'Task: 概览头', // 顶层只是 Task/Goal 概览
      seedMessages: [{ role: 'user', content: '裁剪历史', turn: 0 }],
      appendedSummary: {
        summaryText: '真实摘要',
        importantFiles: ['a.js', 'b.js'],
        importantSkills: ['deploy'],
        fileRanges: { 'a.js': '1-10' },
      },
      featureContinuity: {
        states: [{ featureName: 'x', protocol: 'generic', state: { marker: 1 } }],
      },
    });
    const parsed = parseHandoffContent(raw, '/fake/path.json');
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(parsed.content.sourceSummary, '真实摘要');
    assert.deepEqual(parsed.content.importantFiles, ['a.js', 'b.js']);
    assert.deepEqual(parsed.content.importantSkills, ['deploy']);
    assert.deepEqual(parsed.content.fileRanges, { 'a.js': '1-10' });
    assert.equal(parsed.states.length, 1);
    assert.deepEqual(parsed.states[0].state, { marker: 1 });
    assert.equal(parsed.content.seedMessages.length, 1);
    assert.equal(parsed.identity.mode, 'trim-transcript-with-summary');
    assert.equal(parsed.identity.packageId, 'handoff-x');
    assert.equal(parsed.identity.sourceSessionId, 'src-1');
  });

  test('v1 存量包（nine-section）：compactOutput 字段被归一化读取', () => {
    const raw = JSON.stringify({
      schemaVersion: 1,
      handoffId: 'handoff-y',
      mode: 'summarized-nine-section',
      sourceSessionId: 'src-y',
      sourceSummary: '九段摘要全文',
      seedMessages: [],
      compactOutput: {
        sessionTitle: '标题',
        importantFiles: ['c.js'],
        importantSkills: [],
        fileRanges: { 'c.js': '3-4' },
      },
    });
    const parsed = parseHandoffContent(raw, '/fake/path.json');
    assert.equal(parsed.content.sourceSummary, '九段摘要全文');
    assert.deepEqual(parsed.content.importantFiles, ['c.js']);
    assert.deepEqual(parsed.content.fileRanges, { 'c.js': '3-4' });
    // sessionTitle 是宿主簿记（侧栏标题回退、摘要上传对话框读取），不能随 compactOutput 容器一起丢失
    assert.equal(parsed.bookkeeping.sessionTitle, '标题');
  });

  test('升级前写出的无版本号分支注入文件经传统入口兼容读取', () => {
    // ADR-0074 之前 session.js 写分支注入文件时不带 schemaVersion：
    // { mode: 'branch', sourceSessionId, featureContinuity: [...] }
    const raw = JSON.stringify({
      mode: 'branch',
      sourceSessionId: 'src-branch',
      featureContinuity: [{
        featureName: 'todo',
        protocol: 'claw.todo-continuity.v1',
        state: { tasks: [{ id: '1', subject: 't', status: 'pending' }] },
        mode: 'branch',
      }],
    });
    const parsed = parseHandoffContent(raw, '/fake/branch.json');
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(parsed.identity.mode, 'branch');
    assert.equal(parsed.identity.sourceSessionId, 'src-branch');
    assert.deepEqual(parsed.content.seedMessages, []);
    assert.equal(parsed.states.length, 1);
    assert.equal(parsed.states[0].featureName, 'todo');
    assert.equal(parsed.states[0].state.tasks[0].subject, 't');
  });

  test('无版本号且没有 v1 专属容器的对象仍被严格拒绝', () => {
    assert.throws(
      () => normalizeHandoffPackage({ content: { seedMessages: [] }, states: [], identity: {} }),
      /schemaVersion is required/,
    );
  });

  test('纯文本 payload 被拒绝（纯文本兜底已退役）', () => {
    assert.throws(
      () => parseHandoffContent('不是 JSON 的摘要文本', 'PROTOCLAW_HANDOFF_PAYLOAD'),
      /解析 handoff 内容失败/,
    );
  });

  test('文件形态的损坏 JSON 抛错', () => {
    assert.throws(() => parseHandoffContent('{broken', '/fake/path.json'), /解析 handoff 内容失败/);
  });

  test('附录缺失时按无附录处理', () => {
    const without = parseHandoffContent(JSON.stringify({
      schemaVersion: 2,
      content: { seedMessages: [] },
      states: [],
      identity: {},
    }), '/fake/path.json');
    assert.equal(without.content.appendix, undefined);
  });

  test('normalizeHandoffPackage 拒绝非对象输入', () => {
    assert.throws(() => normalizeHandoffPackage(null), /must be a JSON object/);
    assert.throws(() => normalizeHandoffPackage([]), /must be a JSON object/);
  });
});
