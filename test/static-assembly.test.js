import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { parseRichSpec } from '../public/src/react-panels/rich-ui/core/schema.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const dataRoot = mkdtempSync(join(tmpdir(), 'claw-static-assembly-'));
process.env.AGENTDEV_DATA_DIR = dataRoot;

after(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

const { mountStaticFeatureManifest } = await import('../server/shared/static-assembly.js');
const mainModule = await import('../prebuilt-agents/official/programming-helper/agent.js');
const coderModule = await import('../prebuilt-agents/official/coder/agent.js');

function agentOf(AgentClass) {
  return new AgentClass({ llm: { modelName: 'static-assembly-test' }, runtime: {} });
}

/**
 * 真实装配守护（ADR-0054）：构造真实 Agent，验证两层契约——
 * 1. features Map 键序与 staticFeatureManifest 一致（构造走清单，锁住
 *    挂载序语义与端到端可构造性：空配置层下每个工厂都能产出实例）；
 * 2. 文档化的装配取舍不被误改：coder 不挂 claw-dispatch / claw-coder-dispatch
 *    （不自派工单，防递归调度）、不挂 user-input / generative-ui-surface
 *    （无人值守场景交互 feature 永久 pending 会卡住线程）、两身份都保有
 *    opencode-basic（基础读写）。清单条目的增删是产品决策，本测试不钉
 *    全量快照（避免第二份需要同步的清单），只钉会被静默破坏的边界。
 */
describe('静态装配清单：真实装配与清单一致', () => {
  it('编程小助手 features Map 键序 === staticFeatureManifest', () => {
    const agent = agentOf(mainModule.default);
    assert.deepEqual(
      [...agent.features.keys()],
      mainModule.staticFeatureManifest.map((entry) => entry.name),
    );
    // 宿主挂载钩子依赖的装配事实通道保持存在
    assert.ok(agent.pendingFeatureMounts instanceof Map);
  });

  it('coder features Map 键序 === staticFeatureManifest', () => {
    const agent = agentOf(coderModule.default);
    assert.deepEqual(
      [...agent.features.keys()],
      coderModule.staticFeatureManifest.map((entry) => entry.name),
    );
    assert.ok(agent.pendingFeatureMounts instanceof Map);
  });

  it('仅 Coder 装配后台 Shell 收尾门禁', async () => {
    for (const [AgentClass, enabled] of [[mainModule.default, false], [coderModule.default, true]]) {
      const agent = agentOf(AgentClass);
      const shell = agent.features.get('shell');
      try {
        const tools = await shell.getAsyncTools({ agentId: agent.agentId,
          featureConfig: { bashPath: process.execPath, powershellEnabled: false },
        });
        const description = tools.find(tool => tool.name === 'bash_bg').description;
        assert.equal(description.includes('待命也不等于完成'), enabled);
      } finally {
        shell.getBgRegistry()?.dispose();
        await shell.onDestroy();
      }
    }
  });

  it('编程小助手只装配对话内 Rich UI，保留用于实际确认的选择工具', () => {
    const agent = agentOf(mainModule.default);
    assert.ok(agent.features.has('rich-ui'));
    assert.ok(!agent.features.has('generative-ui-surface'));
    assert.ok(agent.features.get('user-input').getTools().some((tool) => tool.name === 'ask_user_choice'));
    assert.ok(!agentOf(coderModule.default).features.has('rich-ui'));
  });

  it('首轮向模型公布 Rich UI 策略和技能；只有激活后才加载可渲染示例', async (t) => {
    const requests = [];
    const agent = new mainModule.default({
      workspaceDir: dataRoot,
      llm: {
        modelName: 'rich-ui-test',
        async chat(messages, tools) {
          requests.push({ messages: structuredClone(messages), names: tools.map((tool) => tool.name) });
          return requests.length === 1
            ? { content: '', stopReason: 'tool_calls', toolCalls: [{ id: 'rich-ui-test', name: 'invoke_skill', arguments: { skill: 'rich-ui' } }] }
            : { content: '试算说明', stopReason: 'stop' };
        },
      },
    });
    // 不探测外部服务或播放音频；真实提示词装配、工具调用和技能发现都保留。
    for (const name of ['mcp', 'websearch', 'audio-feedback', 'claw-dispatch']) agent.removeFeature(name);
    t.after(() => agent.dispose());
    await agent.onCall('做一个可调构建次数的费用计算器');
    assert.equal(requests.length, 2);
    const system = requests[0].messages.filter((message) => message.role === 'system')
      .map((message) => message.content).join('\n');
    assert.match(system, /### 富文本UI/);
    assert.match(system, /\*\*rich-ui\*\*[^\r\n]*带截图和来源的推荐/);
    assert.doesNotMatch(system, /ui_surface_|```rich-ui|references\/\S+-examples\.md/);
    assert.ok(requests[0].names.includes('ask_user_choice'));
    assert.ok(!requests[0].names.some((name) => name.startsWith('ui_surface_') || name === 'rich_ui_validate'));
    const toolResult = requests[1].messages.find((message) => message.role === 'tool');
    const skill = JSON.parse(toolResult.content);
    assert.equal(skill.success, true);
    const runtimeSkillDir = join(dirname(agent.features.get('rich-ui').source), 'skills', 'rich-ui');
    const references = [...skill.result.matchAll(/\]\((references\/[\w-]+\.md)\)/g)].map(([, path]) => path);
    assert.ok(references.includes('references/components.md'));
    assert.ok(references.some(path => path.endsWith('-examples.md')), 'the activated skill links to complete examples');
    const documented = new Set();
    const covered = new Set();
    const chartKinds = new Set();
    function visit(nodes) {
      for (const node of nodes) {
        covered.add(node.type);
        if (node.type === 'chart') chartKinds.add(node.kind);
        visit(node.children ?? []);
        visit(node.elseChildren ?? []);
        for (const tab of node.tabs ?? []) visit(tab.children);
      }
    }
    for (const path of ['SKILL.md', ...references]) {
      const document = path === 'SKILL.md' ? skill.result : readFileSync(join(runtimeSkillDir, path), 'utf8');
      if (path === 'references/components.md') {
        const componentTables = document.matchAll(/^\| `type` \|[^\r\n]*\r?\n\|[ -]+\|[^\r\n]*\r?\n((?:^\|[^\r\n]*\r?\n)+)/gm);
        for (const [, rows] of componentTables) {
          for (const [, types] of rows.matchAll(/^\| ([^|]+) \|/gm)) {
            for (const [, type] of types.matchAll(/`([\w-]+)`/g)) documented.add(type);
          }
        }
      }
      const examples = [...document.matchAll(/^```rich-ui\r?\n([\s\S]+?)\r?\n```$/gm)];
      assert.ok(examples.length, `${path} must contain a complete Rich UI example`);
      for (const [index, [, json]] of examples.entries()) {
        assert.doesNotThrow(() => visit(parseRichSpec(JSON.parse(json)).nodes), `${path}: example ${index + 1}`);
      }
    }
    assert.ok(documented.size > 0, 'the field reference lists component types');
    assert.deepEqual(covered, documented, 'examples cover every component in the field reference');
    assert.deepEqual(chartKinds, new Set(['bar', 'line', 'area', 'donut', 'scatter']));
  });

  it('装配取舍：coder 不挂调度桥与交互 feature，两身份保有基础读写', () => {
    const mainNames = new Set(mainModule.staticFeatureManifest.map((entry) => entry.name));
    const coderNames = new Set(coderModule.staticFeatureManifest.map((entry) => entry.name));

    assert.ok(mainNames.has('claw-coder-dispatch'), 'main 应挂 coder 领域 shell（调度入口）');
    assert.ok(!coderNames.has('claw-dispatch'), 'coder 不得挂调度桥（不自派工单）');
    assert.ok(!coderNames.has('claw-coder-dispatch'), 'coder 不得挂 coder 领域 shell（防递归调度）');
    assert.ok(!coderNames.has('user-input'), 'coder 不得挂 user-input（无人值守永久 pending）');
    assert.ok(!coderNames.has('generative-ui-surface'), 'coder 不得挂 generative-ui-surface');
    assert.ok(mainNames.has('opencode-basic') && coderNames.has('opencode-basic'), '两身份都应保有基础读写');
  });

  it('session-reference 的会话身份取宿主注入，不取进程环境变量（编程小助手、coder）', async () => {
    // 共用进程（shared-by-project）里 PROTOCLAW_PREBUILT_SESSION_ID 只属于进程启动时的
    // 首个会话，之后经 add-session 加入的会话若回落到它，session_myself 与
    // session_search 的自身排除就认到别的对话上，且不报错。
    const prev = process.env.PROTOCLAW_PREBUILT_SESSION_ID;
    process.env.PROTOCLAW_PREBUILT_SESSION_ID = 'session-first-of-process';
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true, status: 200, json: async () => ({ title: '后加入的会话', messages: [] }),
    });
    try {
      for (const [label, AgentClass] of [
        ['编程小助手', mainModule.default],
        ['coder', coderModule.default],
      ]) {
        const agent = new AgentClass({ llm: { modelName: 'static-assembly-test' }, runtime: { sessionId: 'session-joined' } });
        const feature = agent.features.get('session-reference');
        const tool = feature.getTools().find((item) => item.name === 'session_myself');
        const result = await tool.execute({});
        assert.equal(result?.sessionId, 'session-joined', `${label}: session_myself 应报宿主注入的会话号`);
      }
    } finally {
      globalThis.fetch = realFetch;
      if (prev !== undefined) process.env.PROTOCLAW_PREBUILT_SESSION_ID = prev;
      else delete process.env.PROTOCLAW_PREBUILT_SESSION_ID;
    }
  });
});

describe('mountStaticFeatureManifest fail-fast', () => {
  const stubAgent = () => ({
    features: new Map(),
    use(feature) {
      this.features.set(feature.name, feature);
      return this;
    },
  });
  const ctx = { workspaceDir: '.', runtimeIdentity: {}, merged: {}, config: {} };

  it('清单条目重名抛错（取代 use() 静默覆盖）', () => {
    const manifest = [
      { name: 'a', create: () => ({ name: 'a' }) },
      { name: 'a', create: () => ({ name: 'a' }) },
    ];
    assert.throws(() => mountStaticFeatureManifest(stubAgent(), manifest, ctx), /重名/);
  });

  it('工厂产出 name 与条目键不一致抛错', () => {
    const manifest = [{ name: 'a', create: () => ({ name: 'b' }) }];
    assert.throws(() => mountStaticFeatureManifest(stubAgent(), manifest, ctx), /不一致/);
  });

  it('条目缺 create 工厂抛错', () => {
    assert.throws(() => mountStaticFeatureManifest(stubAgent(), [{ name: 'a' }], ctx), /create/);
  });

  it('正常清单按数组序挂载', () => {
    const manifest = [
      { name: 'a', create: () => ({ name: 'a' }) },
      { name: 'b', create: () => ({ name: 'b' }) },
    ];
    const agent = stubAgent();
    mountStaticFeatureManifest(agent, manifest, ctx);
    assert.deepEqual([...agent.features.keys()], ['a', 'b']);
  });
});
