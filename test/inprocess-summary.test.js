import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSummaryPrompt } from '@agentdevjs/core';
import { scanFilesAndSkills } from '../server/context-continuity/claude-compact-prompts.js';

// 数据隔离：AGENTDEV_DATA_DIR 指向临时目录，必须先于 inprocess-summary（经
// model-preset-resolver 读数据目录）import 设置。「无模型」错误路径的前提因此是
// 隔离目录里既无工作空间预设、也无 default.json（Claw 默认模型），不随开发机
// 配置变化，也不会对真实模型发请求。
const DATA_DIR = mkdtempSync(join(tmpdir(), 'claw-inprocess-summary-'));
process.env.AGENTDEV_DATA_DIR = DATA_DIR;

const {
  buildSummaryPromptForSession,
  resolveSummaryLLM,
  runInProcessSummary,
} = await import('../server/context-continuity/inprocess-summary.js');

after(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

it('Claw summary scanning recognizes structured slash activation without reading document text', () => {
  const scanned = scanFilesAndSkills([
    { role: 'system', source: 'skill', tag: { kind: 'skill-activation', skill: 'slash-only' }, content: 'opaque document' },
    { role: 'user', content: '[技能激活：fake]' },
  ]);
  assert.deepEqual(scanned.skills, ['slash-only']);
});

describe('buildSummaryPromptForSession', () => {
  it('uses the official base prompt for ordinary sessions', () => {
    const prompt = buildSummaryPromptForSession({ sessionType: '', trimAppended: false });
    assert.equal(prompt, buildSummaryPrompt({}));
  });

  it('uses the official trim-appended prompt when trimAppended is set', () => {
    const prompt = buildSummaryPromptForSession({ sessionType: '', trimAppended: true });
    assert.equal(prompt, buildSummaryPrompt({ trimAppended: true }));
  });

  it('forwards additionalInstructions to the official builder', () => {
    const prompt = buildSummaryPromptForSession({
      sessionType: '',
      trimAppended: false,
      additionalInstructions: '保留迁移细节',
    });
    assert.ok(prompt.includes('## 额外压缩指令'));
    assert.ok(prompt.includes('保留迁移细节'));
  });

  it('non-main sessionTypes use the official base prompt', () => {
    const prompt = buildSummaryPromptForSession({ sessionType: 'sub', trimAppended: false });
    assert.equal(prompt, buildSummaryPrompt({}));
  });
});

describe('resolveSummaryLLM', () => {
  it('resolves the Claw default model for a workspace that configures no preset', () => {
    // 工作空间开箱即用的形态（如创意工坊）：metadata 无 modelPresets，用户也没配
    // agent-configs/<id>.json。对话模型（default 角色）靠 Claw 默认模型起得来，
    // 摘要用的 system 角色必须同样解析得出，否则「能对话、不能接续」。
    // default.json 没有测试缝，写入隔离数据目录；地址不可达，但本用例不发起请求。
    const clawDefaultPath = join(DATA_DIR, 'default.json');
    writeFileSync(clawDefaultPath, JSON.stringify({ defaultModel: {
      provider: 'anthropic',
      model: 'fixture-default-model',
      baseUrl: 'https://fixture-default.example/api',
      apiKey: 'fixture-default-key',
    } }));
    try {
      const resolved = resolveSummaryLLM({
        agentRelativeDir: 'prebuilt-agents/official/creative-workshop',
        projectRoot: process.cwd(),
        agentId: 'creative-workshop',
        sessionId: 'session-fixture',
      });
      assert.equal(resolved.modelName, 'fixture-default-model');
      assert.ok(resolved.llm);
    } finally {
      rmSync(clawDefaultPath, { force: true });
    }
  });
});

describe('runInProcessSummary error paths', () => {
  // 前置状态：隔离数据目录内无工作空间预设、无 default.json —— 三级回退全部落空。
  it('throws when the session snapshot cannot be loaded', async () => {
    await assert.rejects(
      runInProcessSummary({
        agentRelativeDir: 'prebuilt-agents/official/no-such-agent',
        projectRoot: process.cwd(),
        agentId: 'no-such-agent',
        sessionId: 'no-such-session',
      }),
      /Session snapshot not found/,
    );
  });

  it('throws when the session snapshot has no messages', async () => {
    await assert.rejects(
      runInProcessSummary({
        agentRelativeDir: 'prebuilt-agents/official/whatever',
        projectRoot: process.cwd(),
        agentId: 'whatever',
        sessionId: 'whatever',
        sourceSessionSnapshot: { runtime: { context: { messages: [] } } },
      }),
      /no messages/,
    );
  });

  it('throws a descriptive error when no model preset resolves', async () => {
    await assert.rejects(
      runInProcessSummary({
        agentRelativeDir: 'prebuilt-agents/official/no-such-agent',
        projectRoot: process.cwd(),
        agentId: 'no-such-agent',
        sessionId: 'session',
        sourceSessionSnapshot: { runtime: { context: { messages: [{ role: 'user', content: 'hi' }] } } },
      }),
      /No model preset resolved.*role=system/,
    );
  });
});
