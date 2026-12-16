/**
 * ADR-0074 阶段一（Claw 侧回归）：
 * - 构造顺序：app 系统提示词 → 状态导入 → 基座 → 种子
 * - 新会话与接续的基座内容各恰好一份
 * - 分支只做状态导入，不重建基座
 * - 回退后基座不重建、不重复
 * - Claw protocol adapter（todo metadata）在交给框架 constructContext 前生效
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, CONTINUITY_PACKAGE_SCHEMA_VERSION, ContinuityProtocolRegistry, CoreLifecycle, HandoffSeedFeature, importContextContinuityStates } from '@agentdevjs/core';
import { buildHandoffSeedConfig } from '../server/shared/handoff-payload.js';
import { registerClawContinuityProtocols } from '../server/context-continuity/feature-continuity.js';
import { AgentDevFeature } from '../local-features/dist/agent-dev/src/index.js';

// 协议适配器按进程显式登记（框架注册表是进程内的），与各 runtime 入口的调用一致。
registerClawContinuityProtocols();

const PROBE_PROTOCOL = 'claw.adr-0074-probe.v1';
const TODO_PROTOCOL = 'claw.todo-continuity.v1';

function makeLLM() {
  return { modelName: 'stub', async chat() { return { content: 'ok' }; } };
}

function makePackage({ packageId, sourceSessionId, mode, seedMessages = [] }) {
  return {
    schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
    content: { seedMessages },
    states: [],
    identity: {
      ...(packageId ? { packageId } : {}),
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(mode ? { mode } : {}),
    },
  };
}

function contents(context) {
  return context.getAll().map((message) => String(message.content));
}

function countContaining(context, text) {
  return contents(context).filter((content) => content.includes(text)).length;
}

class BaseProbeFeature {
  static hooks = {
    contributeBase: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' },
  };

  name = 'base-probe';
  dependencies = [];
  events;
  baseCount = 0;
  baseContinuity = [];
  restored = null;
  restoreOrigins = [];

  constructor(events = []) {
    this.events = events;
  }

  getContinuityDescriptor() {
    return { protocol: PROBE_PROTOCOL, importMode: 'replace' };
  }

  captureState() {
    return {
      restored: this.restored,
      __agentdev_continuity__: { protocol: PROBE_PROTOCOL, importMode: 'replace' },
    };
  }

  restoreState(state, ctx) {
    this.restored = state ?? null;
    if (ctx?.origin) this.restoreOrigins.push(ctx.origin);
    this.events.push(`state-import:${ctx?.origin?.kind ?? 'none'}`);
  }

  async contributeBase(ctx) {
    this.baseCount += 1;
    this.baseContinuity.push(ctx.continuity);
    this.events.push('base');
    ctx.context.add({ role: 'system', content: 'CLAW_BASE_CONTENT' });
  }
}

function makeProbeAgent(feature, extra = {}) {
  const agent = new Agent({
    name: 'adr-0074-probe',
    maxTurns: 1,
    llm: makeLLM(),
    systemMessage: 'APP PROMPT',
    ...extra,
  });
  agent.use(feature);
  return agent;
}

describe('ADR-0074 Claw 侧构造序列回归', () => {
  it('接续：状态导入先于基座，基座在 prompt 与种子之间，各恰好一份', async () => {
    const events = [];
    const feature = new BaseProbeFeature(events);
    const agent = makeProbeAgent(feature);
    agent.use(new HandoffSeedFeature(buildHandoffSeedConfig(makePackage({
      packageId: 'pkg-order',
      sourceSessionId: 'source-order',
      mode: 'trim-transcript-with-summary',
      seedMessages: [{ role: 'user', content: 'SEED_PAYLOAD', turn: 2 }],
    }))));

    await agent.constructContext({
      continuity: {
        states: [{ featureName: 'base-probe', protocol: PROBE_PROTOCOL, state: { marker: 'from-source' } }],
        sourceSessionId: 'source-order',
        mode: 'trim-transcript-with-summary',
      },
    });

    assert.deepEqual(events, ['state-import:continuity-import', 'base']);
    assert.deepEqual(feature.restoreOrigins, [{
      kind: 'continuity-import',
      sourceSessionId: 'source-order',
      mode: 'trim-transcript-with-summary',
    }]);
    assert.deepEqual(feature.baseContinuity, [{
      kind: 'continuity-import',
      sourceSessionId: 'source-order',
      mode: 'trim-transcript-with-summary',
    }]);

    const all = contents(agent.getContext());
    const promptIndex = all.findIndex((content) => content.includes('APP PROMPT'));
    const baseIndex = all.findIndex((content) => content.includes('CLAW_BASE_CONTENT'));
    const seedIndex = all.findIndex((content) => content.includes('SEED_PAYLOAD'));
    assert.ok(promptIndex >= 0 && baseIndex > promptIndex && seedIndex > baseIndex);

    await agent.constructContext();
    await agent.onCall('continue');
    assert.equal(feature.baseCount, 1);
    assert.equal(countContaining(agent.getContext(), 'APP PROMPT'), 1);
    assert.equal(countContaining(agent.getContext(), 'CLAW_BASE_CONTENT'), 1);
    assert.equal(countContaining(agent.getContext(), 'SEED_PAYLOAD'), 1);
  });

  it('新会话：基座只一份，构造幂等且首次 onCall 不重复', async () => {
    const feature = new BaseProbeFeature();
    const agent = makeProbeAgent(feature);

    await agent.constructContext();
    assert.equal(agent.isContextConstructed(), true);
    await agent.constructContext();
    await agent.onCall('first');
    await agent.onCall('second');

    assert.equal(feature.baseCount, 1);
    assert.equal(countContaining(agent.getContext(), 'APP PROMPT'), 1);
    assert.equal(countContaining(agent.getContext(), 'CLAW_BASE_CONTENT'), 1);
  });

  it('分支：快照恢复后只补做 branch-import 状态导入，不重建基座', async () => {
    const sourceFeature = new BaseProbeFeature();
    const sourceAgent = makeProbeAgent(sourceFeature);
    await sourceAgent.constructContext();
    await sourceAgent.onCall('first');
    const snapshot = await sourceAgent.createSessionSnapshot('branch-source');

    const branchFeature = new BaseProbeFeature();
    const branchAgent = makeProbeAgent(branchFeature);
    await branchAgent.restoreSessionSnapshot(snapshot);

    await branchAgent.constructContext({
      continuity: {
        kind: 'branch-import',
        states: [{ featureName: 'base-probe', protocol: PROBE_PROTOCOL, state: { marker: 'branch-live' } }],
        sourceSessionId: 'branch-source',
        mode: 'branch',
      },
    });
    await branchAgent.onCall('after branch');

    assert.equal(branchFeature.baseCount, 0);
    assert.equal(branchFeature.restored?.marker, 'branch-live');
    assert.deepEqual(branchFeature.restoreOrigins.at(-1), {
      kind: 'branch-import',
      sourceSessionId: 'branch-source',
      mode: 'branch',
    });
    assert.equal(countContaining(branchAgent.getContext(), 'CLAW_BASE_CONTENT'), 1);
  });

  it('回退：基座不重建、内容不重复不丢失', async () => {
    const feature = new BaseProbeFeature();
    const agent = makeProbeAgent(feature);
    agent.use(new HandoffSeedFeature(buildHandoffSeedConfig(makePackage({
      packageId: 'pkg-rollback',
      seedMessages: [{ role: 'user', content: 'SEED_ROLLBACK' }],
    }))));

    await agent.constructContext();
    await agent.onCall('first');
    assert.equal(feature.baseCount, 1);
    assert.equal(countContaining(agent.getContext(), 'CLAW_BASE_CONTENT'), 1);
    assert.equal(countContaining(agent.getContext(), 'SEED_ROLLBACK'), 1);

    await agent.rollbackToCall(1);
    assert.equal(feature.baseCount, 1);
    assert.equal(countContaining(agent.getContext(), 'CLAW_BASE_CONTENT'), 1);
    assert.equal(countContaining(agent.getContext(), 'SEED_ROLLBACK'), 1);

    await agent.onCall('first edited');
    assert.equal(feature.baseCount, 1);
    assert.equal(countContaining(agent.getContext(), 'CLAW_BASE_CONTENT'), 1);
    assert.equal(countContaining(agent.getContext(), 'SEED_ROLLBACK'), 1);
  });

  it('protocol adapter 语义保留：todo importAdapter 的 metadata 随状态导入', async () => {
    let restored = null;
    const todoFeature = {
      name: 'todo',
      getContinuityDescriptor() {
        return { protocol: TODO_PROTOCOL, importMode: 'replace' };
      },
      restoreState(state) {
        restored = state;
      },
    };
    const agent = new Agent({ name: 'todo-probe', maxTurns: 1, llm: makeLLM() });
    agent.use(todoFeature);

    await agent.constructContext({
      continuity: {
        states: [{
          featureName: 'todo',
          protocol: TODO_PROTOCOL,
          state: { tasks: [{ id: '1', subject: 'carry me', status: 'in_progress' }], counter: 1 },
        }],
        sourceSessionId: 'session-source',
      },
    });
    assert.equal(restored.tasks[0].subject, 'carry me');
    assert.equal(restored.metadata.importedBy, 'claw-continuity');
    assert.equal(restored.metadata.sourceSessionId, 'session-source');
  });

  it('注册表是进程内的：未经 registerClawContinuityProtocols 登记的注册表不做 todo 装饰', async () => {
    // 对照上一条：适配器只存在于登记过的进程。prebuilt / one-shot 进程曾因从不
    // 导入登记模块而静默走透传，所以每个导入状态的进程都必须显式登记。
    let restored = null;
    const features = new Map([['todo', {
      name: 'todo',
      getContinuityDescriptor() {
        return { protocol: TODO_PROTOCOL, importMode: 'replace' };
      },
      restoreState(state) {
        restored = state;
      },
    }]]);
    const imported = await importContextContinuityStates(features, [{
      featureName: 'todo',
      protocol: TODO_PROTOCOL,
      state: { tasks: [{ id: '1', subject: 'carry me', status: 'in_progress' }], counter: 1 },
    }], { kind: 'continuity-import', sourceSessionId: 'session-source' }, { registry: new ContinuityProtocolRegistry() });

    assert.deepEqual(imported, ['todo']);
    assert.equal(restored.tasks[0].subject, 'carry me');
    assert.equal(restored.metadata, undefined);
  });

  it('agent-dev：工作区说明走 ContextConstruct 基座阶段，每轮模式提示留在 CallStart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'claw-adr-0074-agent-dev-'));
    try {
      const statePath = join(root, 'state.json');
      writeFileSync(statePath, JSON.stringify({ forms: {} }), 'utf8');
      const agent = new Agent({
        name: 'agent-dev-probe',
        maxTurns: 1,
        llm: makeLLM(),
        systemMessage: 'APP PROMPT',
      });
      agent.use(new AgentDevFeature({
        statePath,
        workspaceDir: root,
      }));

      await agent.constructContext();
      assert.equal(countContaining(agent.getContext(), '## Agent Creator 工作空间'), 1);
      assert.equal(countContaining(agent.getContext(), '## 当前工作模式'), 0);

      await agent.onCall('hello');
      assert.equal(countContaining(agent.getContext(), '## 当前工作模式'), 1);
      await agent.onCall('again');
      assert.equal(countContaining(agent.getContext(), '## Agent Creator 工作空间'), 1);
      assert.equal(countContaining(agent.getContext(), '## 当前工作模式'), 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
