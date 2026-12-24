import { BasicAgent, TemplateComposer, TodoFeature, UserInputFeature, SkillFeature } from '@agentdevjs/core';
import { ShellFeature } from '@agentdevjs/shell-feature';
import { WebSearchFeature } from '@agentdevjs/websearch-feature';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { AgentStudioFeature } from '../../../local-features/dist/agent-studio/src/index.js';
import { ContextGuardFeature } from '../../../local-features/dist/context-guard/src/index.js';
import { ModelSelectionFeature } from '../../../local-features/dist/model-selection/src/index.js';
import { ForceContinuation } from '../../../features/force-continuation/dist/index.js';
// 全局层读取单一来源（feature-config-layers.js），数据根经 server/shared/constants.js
// 同源解析（支持 AGENTDEV_DATA_DIR 多实例隔离）。
import { readGlobalLayer } from '../../../server/shared/feature-config-layers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROTOCLAW_ROOT = join(__dirname, '..', '..', '..');
const SYSTEM_PROMPT_PATH = join(__dirname, '.agentdev', 'prompts', 'system.md');
const DEFAULT_EXCLUDED_MCP_SERVERS = ['crawl4ai-official'];

export class AgentStudioAgent extends BasicAgent {
  constructor(config = {}) {
    const projectRoot = config.projectRoot ?? PROTOCLAW_ROOT;
    const workspaceDir = config.workspaceDir ?? PROTOCLAW_ROOT;
    const systemFeatureConfig = readGlobalLayer();

    super({
      ...config,
      features: {
        ...(config.features || {}),
        ...systemFeatureConfig,
      },
      projectRoot,
      workspaceDir,
      excludeMcpServers: Array.from(new Set([
        ...(config.excludeMcpServers ?? []),
        ...DEFAULT_EXCLUDED_MCP_SERVERS,
      ])),
    });

    this.workspaceDir = workspaceDir;
    // 会话级模型选择（ADR-0034）：dev agent 会话视图有持久输入框，
    // 切换控件后端走 feature-comms selection 通道。
    this.use(new ModelSelectionFeature({
      agentId: config.runtime?.agentId || process.env.PROTOCLAW_PREBUILT_AGENT_ID || 'agent-studio',
      sessionId: config.runtime?.sessionId ?? process.env.PROTOCLAW_PREBUILT_SESSION_ID ?? '',
      serverOrigin: config.runtime?.serverOrigin || process.env.PROTOCLAW_SERVER_ORIGIN || 'http://127.0.0.1:14200',
    }));
    this.use(new TodoFeature({
      reminderThresholdWithTasks: config.reminderThresholdWithTasks,
      reminderThresholdWithoutTasks: config.reminderThresholdWithoutTasks,
    }));
    this.use(new ForceContinuation({
      ...(systemFeatureConfig['force-continuation'] && typeof systemFeatureConfig['force-continuation'] === 'object'
        ? systemFeatureConfig['force-continuation'] : {}),
      ...(config.features?.['force-continuation'] && typeof config.features['force-continuation'] === 'object'
        ? config.features['force-continuation'] : {}),
    }));
    // 过界守卫（badge 关闭 / 自动打断 / 自动接续；agent-studio 会话非线程
    // 宿主，装配不声明 allowRotation，运行时把 rotate 钳制为 interrupt，
    // manifest 恒为静态三态声明）：badge 循环点击实时切换；触发后拦截机器
    // 唤醒直到人工输入（= 批准继续）。用户配置不在这里手写取键——super()
    // 已把全局层合并进 features，框架按运行时名经 ctx.featureConfig 送达，
    // 由 feature 在 onInitiate 读它（ADR-0040 决策 8）。config.contextGuard
    // 是宿主注入的阈值种子。
    this.use(new ContextGuardFeature({
      ...(config.contextGuard && typeof config.contextGuard === 'object'
        ? config.contextGuard : {}),
    }));
    this.use(new WebSearchFeature({ workspaceDir }));
    this.use(new ShellFeature({ workspaceDir, resourceRoot: workspaceDir }));
    this.use(new AgentStudioFeature({
      workspaceDir,
      // 宿主注入的会话身份：studio_create_feature / studio_add_feature 据此回写会话绑定（ADR-0022）
      ...(config.agentId ? { agentId: config.agentId } : {}),
      ...(config.sessionId ? { sessionId: config.sessionId } : {}),
      ...(config.serverOrigin ? { serverOrigin: config.serverOrigin } : {}),
    }));
    // SkillFeature：dev agent 的权威技能（agent-studio-workflow / agentdev-agent-assembly /
    // agentdev-feature-guide / agentdev-feature-packaging）随 AgentStudioFeature 构建产物携带，
    // 由框架按"feature source 同级 skills/ 目录"约定经 collectFeatureSkills 自动投递；
    // workspaceDir/.agentdev/skills（Studio 项目目录）可追加或同名覆盖。
    // feature-setup.json 的 skill 配置（scanGlobalDir/scanAgentdevDir/scanAgentsDir/scanClaudeDir/scanCodexDir/extraDirs 等）可覆盖默认值。
    this.use(new SkillFeature(
      systemFeatureConfig.skill && typeof systemFeatureConfig.skill === 'object'
        ? systemFeatureConfig.skill
        : undefined
    ));
    this.use(new UserInputFeature());
  }

  async onInitiate(ctx) {
    await super.onInitiate(ctx);
    this.setSystemPrompt(new TemplateComposer()
      .add({ file: SYSTEM_PROMPT_PATH })
      .add('\n\n## 当前工作目录\n\n')
      .add(`当前工作目录为：\`${this.workspaceDir}\``)
      .add('\n\n## 可用技能（Skills）\n\n')
      .add('当用户请求与你拥有的技能匹配时，主动使用 invoke_skill。以下是可用技能：\n')
      .add({ skills: '- **{{name}}**: {{description}}' }));
  }
}
