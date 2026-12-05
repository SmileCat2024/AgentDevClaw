/**
 * PH 装配 wiring：ContextGuardFeature 的两条装配层断点。
 *
 * 1. rotate 上报身份（2026-11-04 修复回归）。事故形态：装配处漏传
 *    runtimeIdentity（agentId / sessionId / serverOrigin），feature 的 rotate
 *    上报在身份缺失时静默跳过（reportRotationEvent 首行守卫），表现为「过界
 *    打断生效但轮转永不触发」——打断链路不依赖身份，上报链路依赖，feature 层
 *    单测自传身份因而全绿，断点只在装配层暴露。
 * 2. 用户配置送达（2026-12-04）。事故形态：装配工厂与配置面各取一个键名
 *    （`merged['context-guard']` vs 内联清单的 `contextGuard`），用户配置静默
 *    失效、守卫永远回落缺省档。现行约定：用户可配字段只经框架按名绑定送达
 *    （`ctx.featureConfig`），工厂只传装配事实。
 *
 * 防线：真实实例化 ProgrammingHelperAgent（构造期装配，无网络副作用），断言
 * 守卫收到完整身份三元组 + allowRotation，配置队列把会话注入以运行时名为键
 * 交给基类；再用框架 BasicAgent 建探针跑真实的按名绑定与守卫 onInitiate。
 * 探针只挂守卫一个 feature——编程小助手本类会初始化全部 feature（有网络与
 * 扫描副作用），超出单文件时长预算。全程隔离数据根，无真实模型请求。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BasicAgent } from '@agentdevjs/core';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-ph-guard-assembly-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

after(() => {
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

// 先设 env 再 import：agent.js 顶层数据根常量在 import 时解析
const { default: ProgrammingHelperAgent, staticFeatureManifest, assemblePhFeatureConfig } = await import(
  '../prebuilt-agents/official/programming-helper/agent.js'
);

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const RUNTIME_IDENTITY = {
  agentId: 'programming-helper',
  sessionId: 's-guard-assembly-1',
  serverOrigin: 'http://127.0.0.1:1420',
};

/** 会话注入的守卫配置：键名 = feature 运行时名（配置队列的顶层分桶键）。 */
const GUARD_OVERRIDES = { mode: 'interrupt', strategy: 'trim', attachSummary: true };

describe('PH context-guard 装配 wiring（rotate 上报身份）', () => {
  /** @type {any} guard feature 实例 */
  let guard;

  before(() => {
    const agent = new ProgrammingHelperAgent({
      workspaceDir: tmpdir(),
      runtime: { ...RUNTIME_IDENTITY },
    });
    guard = agent.getFeature('context-guard');
    assert.ok(guard, 'context-guard feature 应已被装配');
  });

  test('无会话宿主 runtime 不创建需要会话寻址的面板投影', () => {
    assert.doesNotThrow(() => new ProgrammingHelperAgent({
      workspaceDir: tmpdir(),
      runtime: { agentId: 'programming-helper', serverOrigin: 'http://127.0.0.1:14200' },
    }));
  });

  test('装配传入身份三元组：agentId / sessionId / serverOrigin（缺失即上报静默跳过）', () => {
    assert.equal(guard.agentId, RUNTIME_IDENTITY.agentId);
    assert.equal(guard.sessionId, RUNTIME_IDENTITY.sessionId);
    assert.equal(guard.serverOrigin, RUNTIME_IDENTITY.serverOrigin);
  });

  test('装配声明线程宿主能力（allowRotation: true）', () => {
    assert.equal(guard.allowRotation, true);
  });

  test('缺省档（ADR-0040 修订）：新对话无快照无配置时默认自动接续', () => {
    // 构造期不传 mode、配置队列无 context-guard 键（未 initiate，配置尚未
    // 按名绑定送达），初值由装配能力决定：allowRotation: true → rotate。这是
    // 「新对话默认自动接续」的装配层验收点；用户配置覆盖与快照继承分别由
    // 本文件的按名绑定用例与 feature 层测试覆盖。
    assert.equal(guard.getStatus().mode, 'rotate');
    assert.equal(guard.getStatus().strategy, 'adaptive');
  });

  test('行为层：rotate 态过界上报携带完整身份与会话级策略（fetch 可达验证）', async () => {
    // 经真实控制面切到 rotate（上报的 mode 守卫只放行 rotate 态——默认
    // interrupt 下被拦截不是缺陷，是 mode 守卫语义，此处前置为 rotate）
    const switched = await guard.onHostRequest('set', { mode: 'rotate' });
    assert.equal(switched.ok, true);

    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return { ok: true };
    };
    try {
      // 私有方法直调（继承包装下运行时可访问）：等价于 CallFinish 上报路径
      guard.reportRotationEvent(
        { inputTokens: 99000, thresholdTokens: 98000 },
        'Context threshold reached: 99000 input tokens (limit 98000).',
      );
      // 上报是 void fetch（fire-and-forget），让微任务队列冲洗一次
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(calls.length, 1, '上报应恰好发出一次（身份齐备时不静默跳过）');
      assert.equal(calls[0].url, `${RUNTIME_IDENTITY.serverOrigin}/protoclaw/context_guard_event`);
      const { body } = calls[0];
      assert.equal(body.agentId, RUNTIME_IDENTITY.agentId);
      assert.equal(body.sessionId, RUNTIME_IDENTITY.sessionId);
      assert.ok(['adaptive', 'trim', 'summary'].includes(body.strategy), '策略载荷应为合法枚举值');
      assert.equal(body.contextGuard?.blocked, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('PH context-guard 用户配置送达（按名绑定）', () => {
  /** 会话注入后的编程小助手实例（探针与本组用例共用） */
  let agent;
  /** 与装配一致的 create ctx */
  let manifestCtx;

  before(() => {
    const workspaceDir = tmpdir();
    agent = new ProgrammingHelperAgent({
      workspaceDir,
      runtime: { ...RUNTIME_IDENTITY, config: { featureOverrides: { 'context-guard': GUARD_OVERRIDES } } },
    });
    const assembled = assemblePhFeatureConfig({
      workspaceDir,
      sessionConfig: { 'context-guard': GUARD_OVERRIDES },
    });
    manifestCtx = {
      workspaceDir,
      runtimeIdentity: { ...RUNTIME_IDENTITY },
      merged: assembled.merged,
      config: { contextGuard: { contextLength: 1000, compressRatio: 80 } },
    };
  });

  test('会话注入以运行时名为键合并进 agent 配置，交给基类的 features', () => {
    // 配置队列的合并结果就是传给基类的 features：键名必须与 feature 运行时名
    // 一致，框架的按名绑定才能取到它。
    assert.deepEqual(agent.config.features['context-guard'], GUARD_OVERRIDES);
  });

  test('装配工厂产出：构造参数只含装配事实（不读用户配置键）', () => {
    const entry = staticFeatureManifest.find((item) => item.name === 'context-guard');
    assert.ok(entry, '清单应含 context-guard 条目');
    const instance = entry.create(manifestCtx);
    // 构造期不落用户配置：mode 取缺省档、strategy 取缺省值、attachSummary 取缺省初值
    assert.equal(instance.getStatus().mode, 'rotate');
    assert.equal(instance.getStatus().strategy, 'adaptive');
    assert.equal(instance.getStatus().attachSummary, false);
    assert.equal(instance.getStatus().allowRotation, true);
  });

  test('框架按名绑定 + 守卫 onInitiate：BasicAgent 探针读到注入值', async () => {
    const entry = staticFeatureManifest.find((item) => item.name === 'context-guard');
    // features 配置带全部名单，探针只挂守卫：initSingleFeature 逐个 feature
    // 用 config.features[name] 填 ctx.featureConfig，其余条目不在本 Agent
    // 上初始化，因此没有网络与扫描副作用。
    const probe = new BasicAgent({ features: agent.config.features });
    const guard = entry.create(manifestCtx);
    probe.use(guard);

    await probe.ensureFeatureTools();

    const status = guard.getStatus();
    assert.equal(status.mode, GUARD_OVERRIDES.mode);
    assert.equal(status.strategy, GUARD_OVERRIDES.strategy);
    // 新对话的初值来自配置：这条链路经过真实的配置队列、清单工厂、框架绑定
    // 与守卫 onInitiate
    assert.equal(status.attachSummary, GUARD_OVERRIDES.attachSummary);
  });
});

describe('源码锚点：用户配置不再经装配工厂手写取键', () => {
  const files = {
    'programming-helper': join(REPO_ROOT, 'prebuilt-agents/official/programming-helper/agent.js'),
    'agent-studio': join(REPO_ROOT, 'prebuilt-agents/official/agent-studio/agent.js'),
  };

  for (const [label, filePath] of Object.entries(files)) {
    test(`${label}/agent.js 不再出现守卫手写取键`, () => {
      const source = readFileSync(filePath, 'utf8');
      assert.equal(source.includes("merged['context-guard']"), false);
      assert.equal(source.includes("systemFeatureConfig['context-guard']"), false);
    });
  }

  test('ContextGuardConfig 只剩装配事实', () => {
    const source = readFileSync(join(REPO_ROOT, 'local-features/context-guard/src/index.ts'), 'utf8');
    const body = source.match(/export interface ContextGuardConfig \{([\s\S]*?)\n\}/);
    assert.ok(body, '应能找到 ContextGuardConfig 接口定义');
    for (const field of ['enabled', 'mode', 'strategy', 'attachSummary', 'attachRecentUserInput']) {
      assert.equal(new RegExp(`^\\s*${field}\\??:|^\\s*${field}:`, 'm').test(body[1]), false,
        `ContextGuardConfig 不应含 ${field} 字段（用户配置经 ctx.featureConfig 送达）`);
    }
  });
});
