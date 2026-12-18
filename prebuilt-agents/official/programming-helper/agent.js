/**
 * 编程小助手 Agent - Claw 官方实现
 *
 * 专业的编程助手，擅长代码编写、调试和优化
 * 基于 ProtoClaw 当前内置的 npm agentdev 兼容层运行
 */

import { BasicAgent, TemplateComposer, UserInputFeature, LspFeature, OutputGuardFeature, SkillFeature, resolveFeatureConfig } from '@agentdevjs/core';
import { MCPFeature } from '@agentdevjs/mcp';
import { ControlledTodoFeature, ContinuityAwareOpencodeBasic, PanelShellFeature } from '../../../local-features/dist/feature-wrappers/src/index.js';
import { ForceContinuation } from '../../../features/force-continuation/dist/index.js';
// 模型轮转（step-rotating-model）已从编程小助手卸载：导入与装配注释保留，
// 恢复时取消本行与清单中的装配注释即可（会话控制面板的轮转 section
// 屏蔽开关在 public/src/modules/session-controls-panel.js）。
// import { StepRotatingModel } from '../../../features/step-rotating-model/dist/index.js';
import { StylizedOutput } from '../../../features/stylized-output/dist/index.js';
import { AudioFeedbackFeature } from '@agentdevjs/audio-feedback-feature';
import { MemoryFeature } from '@agentdevjs/memory-feature';
import { WebSearchFeature } from '@agentdevjs/websearch-feature';
import { ImageReaderFeature } from '@agentdevjs/image-reader-feature';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import os from 'os';
import { existsSync, readFileSync } from 'fs';
import { ClawDispatchFeature } from '../../../local-features/dist/dispatch/src/index.js';
import { ClawHelpFeature } from '../../../local-features/dist/claw-help/src/index.js';
import { ContextGuardFeature } from '../../../local-features/dist/context-guard/src/index.js';
import { RichUIFeature } from '../../../local-features/dist/rich-ui/src/index.js';
import { GitHubShellFeature } from '../../../local-features/dist/github/src/index.js';
import { SessionReferenceFeature } from '../../../local-features/dist/session-reference/src/index.js';
import { ConversationAnnotationsFeature } from '../../../local-features/dist/conversation-annotations/src/index.js';
import { TimeAwarenessFeature } from '../../../local-features/dist/time-awareness/src/index.js';
import { ModelSelectionFeature } from '../../../local-features/dist/model-selection/src/index.js';
import { AutoTitlePolicyFeature } from '../../../local-features/dist/auto-title-policy/src/index.js';
import { CraftAwarenessFeature } from '../../../local-features/dist/craft-awareness/src/index.js';
import { TopicManagementFeature } from '../../../local-features/dist/topic-management/src/index.js';
import { FileReferenceFeature } from '../../../local-features/dist/file-reference/src/index.js';
import { CapabilityShellFeature } from '../../../local-features/dist/capability-shell/src/index.js';
import { PlaywrightShellFeature } from '../../../local-features/dist/capability-shell/src/index.js';
import {
  readGlobalLayer,
  readAgentLayer,
  readDirLayer,
  readProjectLayer,
} from '../../../server/shared/feature-config-layers.js';
import { extractFeatureMounts, stripMountDeclarations } from '../../../server/shared/feature-mount.js';
import { splitPluginSettingsLayer } from '../../../server/feature-runtime/plugin-settings.js';
import { collapseAccumulatedFields } from '../../../server/shared/feature-config-accumulate.js';
import { resolveUserDataDir } from '../../../server/shared/constants.js';
import { mountStaticFeatureManifest } from '../../../server/shared/static-assembly.js';

const DEFAULT_EXCLUDED_MCP_SERVERS = ['crawl4ai-official'];
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROMPTS_DIR = join(__dirname, '.agentdev', 'prompts');
const SYSTEM_PROMPT_PATH = join(PROMPTS_DIR, 'system.md');
const TODO_REMINDER_PROMPT_PATH = join(PROMPTS_DIR, 'reminder-update-todo.md');
// 数据根同源解析（server/shared/constants.js），支持 AGENTDEV_DATA_DIR 多实例隔离
const USER_DATA_ROOT = resolveUserDataDir();
const WORKSPACE_STATE_PATH = join(USER_DATA_ROOT, 'workspaces', 'programming-helper', 'state.json');
const IMAGE_STORAGE_DIR = join(USER_DATA_ROOT, 'images');
// LSP 二进制缓存收敛进数据根（框架默认值在 ~/.agentdev/lsp-bin，绕过数据根）。
// feature 持久资产统一归数据根 assets/<feature>/ 分区（见 ADR-0015）。
const LSP_BIN_DIR = join(USER_DATA_ROOT, 'assets', 'lsp', 'bin');

// Audio feedback is presentation-only. Awaiting the OS media process inside
// the CallFinish hook delays AgentDev's authoritative call.finish event and
// therefore extends the visible interrupting interval. Keep the inherited
// static hooks declarations, but let playback finish in the background.
class NonBlockingAudioFeedbackFeature extends AudioFeedbackFeature {
  async playAudioOnCallFinish(ctx) {
    void super.playAudioOnCallFinish(ctx).catch((error) => {
      console.warn('[ProgrammingHelper] audio feedback failed:', error);
    });
  }
}

function cleanValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readProgrammingWorkspaceState() {
  if (!existsSync(WORKSPACE_STATE_PATH)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(WORKSPACE_STATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * PH 配置队列组装（ticket 00/03 + 043 的唯一实现）。
 *
 * 两条正式链按显式运行时身份二选一，互不继承（契约：项目不继承同路径目录配置）：
 * - 目录会话（无 projectId）：[全局层, agent 层, 目录层(workspaceDir), 会话注入]；
 * - 项目会话（宿主逐实例注入 projectId）：[全局层, agent 层, 项目层(按项目 ID),
 *   会话注入]——项目层文件由项目 ID 寻址，与 workspaceDir 无关（同目录的项目
 *   A/B 与目录会话各读各的层）。
 *
 * projectId 是显式注入的实例身份（宿主从 Session 索引逐实例传入），不做进程级
 * 缓存——同进程多 session 各自构造，互不沿用。$mount 装配声明先于 merge 提取
 * （允许层：global/agent；目录层、项目层与会话注入拒绝，见
 * shared/feature-mount.js），剔除后的纯配置层再进 merge；累加型多值字段
 * （skill.extraDirs 等）进 merge 前跨层叠加。导出供装配测试直接消费，避免
 * 测试复刻队列逻辑漂移。
 *
 * defaultMounts（默认装配源 opt-in，ADR-0046 2026-11-19 修订）：宿主按
 * metadata 声明注入（config.defaultMounts）。声明时 global 层的 $mount
 * （默认装配源）参与提取；未声明时剥离 $mount 进队列——全局层的 feature
 * 配置默认值照常参与 merge，默认装配源对 PH 不可见。
 */
export function assemblePhFeatureConfig({ projectId, workspaceDir, sessionConfig, defaultMounts } = {}) {
  const acceptsDefaultMounts = defaultMounts === true;
  const globalLayerConfig = readGlobalLayer();
  const normalizedProjectId = cleanValue(projectId);
  const ownershipLayer = normalizedProjectId
    ? { id: 'project', config: readProjectLayer(normalizedProjectId) }
    : { id: 'dir', config: readDirLayer(workspaceDir) };
  const layers = [
    { id: 'global', config: acceptsDefaultMounts ? globalLayerConfig : stripMountDeclarations(globalLayerConfig) },
    { id: 'agent', config: readAgentLayer() },
    ownershipLayer,
    { id: 'session', config: sessionConfig && typeof sessionConfig === 'object' ? sessionConfig : {} },
  ];
  const { mounts, configLayers } = extractFeatureMounts(layers);
  const split = configLayers.map(splitPluginSettingsLayer);
  const { merged, warnings } = resolveFeatureConfig(collapseAccumulatedFields(split.map((layer) => layer.features)));
  return { mounts, merged, warnings, layerIds: layers.map((layer) => layer.id),
    pluginSettingsLayers: split.slice(0, -1).map((layer) => layer.settings) };
}

/**
 * 编程小助手 Agent
 *
 * 专业的编程助手，擅长代码编写、调试和优化
 * 继承 BasicAgent 获得所有基础设施能力；静态装配由 staticFeatureManifest
 * 清单驱动（ADR-0054），构造即完整装配。
 */
export default class ProgrammingHelperAgent extends BasicAgent {
  constructor(config = {}) {
    const workspaceDir = config.workspaceDir || process.cwd();
    const runtime = config.runtime && typeof config.runtime === 'object' ? config.runtime : {};

    // 配置队列见 assemblePhFeatureConfig 注释（构造函数内组装——同进程多
    // session 可能对应不同归属，禁止进程级缓存）。会话注入（featureOverrides）
    // 不落盘。装配事实挂到 pendingFeatureMounts，由宿主（run-prebuilt-agent）
    // 构造完成后消费。
    const { mounts: featureMounts, merged, pluginSettingsLayers } = assemblePhFeatureConfig({
      projectId: config.projectId,
      workspaceDir,
      sessionConfig: runtime.config && typeof runtime.config === 'object'
        ? (runtime.config.featureOverrides || {})
        : {},
      defaultMounts: config.defaultMounts,
    });

    super({
      ...config,
      features: merged,
    });

    // 用户装配的 feature（$mount 声明）。宿主挂载钩子在构造完成后、
    // prepareRuntime 前走 catalog→provisioner→loader 链动态挂载（runtime
    // 创建时解析，运行中不热更新）。
    this.pendingFeatureMounts = featureMounts;
    this.pluginSettingsLayers = pluginSettingsLayers;

    const runtimeIdentity = {
      agentId: runtime.agentId || process.env.PROTOCLAW_PREBUILT_AGENT_ID || 'programming-helper',
      sessionId: runtime.sessionId ?? process.env.PROTOCLAW_PREBUILT_SESSION_ID ?? '',
      serverOrigin: runtime.serverOrigin || process.env.PROTOCLAW_SERVER_ORIGIN || 'http://127.0.0.1:14200',
    };

    // 静态装配清单（ADR-0054）：数组序即挂载序（钩子注册序与上下文注入器序
    // 有语义），清单即装配的执行来源；商店枚举底座直接读清单导出，不构造
    // Agent。BasicAgent 已纯基类化（框架 a5fe117 / ticket 009），零内置装配，
    // 全部产品能力都在清单里显式声明。
    mountStaticFeatureManifest(this, staticFeatureManifest, {
      workspaceDir,
      runtimeIdentity,
      merged,
      config,
      getContext: () => this.getContext(),
    });
  }

  /**
   * 宿主在 CallArbiter 就绪后转交轮次事件总线（ADR-0041 决策 3）。
   * 总线由宿主创建，本 Agent 只负责把它转交给需要订阅的应用 Feature——
   * 订阅什么、收到后做什么由 Feature 自己的策略决定，Agent 不介入判定。
   */
  setTurnEventBus(bus) {
    this.turnEventBus = bus;
    for (const feature of this.features?.values?.() ?? []) {
      if (typeof feature?.setTurnEventBus === 'function') {
        feature.setTurnEventBus(bus);
      }
    }
  }

  async onInitiate(ctx) {
    await super.onInitiate(ctx);

    const workspaceState = readProgrammingWorkspaceState();
    const openDirectory = cleanValue(workspaceState?.openDirectory);

    const composer = new TemplateComposer()
      .add({ file: SYSTEM_PROMPT_PATH });

    composer
      .add('\n\n## 技能（Skills）\n\n')
      .add('当用户要求你执行任务时，检查是否有任何可用的技能匹配。技能提供专门的能力和领域知识。你拥有如下技能，可使用 invoke_skill 工具激活，以展开技能的详细介绍。\n')
      .add({ skills: '- **{{name}}**: {{description}}' })
      .add('\n\n## MCP 工具\n\n')
      .add('除了标准工具外，你还可以使用通过 MCP (Model Context Protocol) 接入的外部工具。默认自动挂载的工具通常以 `mcp_` 开头，而业务功能内部封装的工具可能使用业务前缀命名。\n');

    this.setSystemPrompt(composer);
  }
}

/**
 * 静态装配清单（ADR-0054）：数组序即挂载序；create(ctx) 工厂内聚该条目的
 * 配置编织（ctx = { workspaceDir, runtimeIdentity, merged, config }）。清单即
 * 装配的执行来源——改装配就是改清单，不存在第二份需要同步的事实。
 */
export const staticFeatureManifest = [
  {
    // MCPFeature：连接 Claw 共享 MCP 网关 + 扫描 .agentdev/mcps，排除 crawl4ai
    // 等系统 server。
    name: 'mcp',
    create: ({ config }) => new MCPFeature(undefined, {
      excludeServers: Array.from(new Set([
        ...(config.excludeMcpServers ?? []),
        ...DEFAULT_EXCLUDED_MCP_SERVERS,
      ])),
      storageDir: IMAGE_STORAGE_DIR,
    }),
  },
  {
    // SkillFeature：invoke_skill 工具 + skills 上下文注入，默认扫描
    // workspaceDir/.agentdev/skills 与 .agents/skills，以及数据目录下的全局
    // skills/。feature-setup.json 中的 skill 配置（scanGlobalDir/scanAgentdevDir/
    // scanAgentsDir/scanClaudeDir/scanCodexDir/extraDirs 等）会覆盖默认值。
    name: 'skill',
    create: ({ merged }) => new SkillFeature(
      merged.skill && typeof merged.skill === 'object' ? merged.skill : undefined,
    ),
  },
  {
    // 带 Claw continuity 声明的包装版 OpencodeBasic（BasicAgent 纯基类化后
    // 显式补装，恢复被框架移除的基础读写能力）。包装类让 readFiles 状态在
    // trim/summary 时随 continuity 协议转移到新 runtime，避免精简后会话内
    // "先读后写"保护重置导致 write 工具被错误拦截。
    name: 'opencode-basic',
    create: ({ workspaceDir }) => new ContinuityAwareOpencodeBasic({ workspaceDir }),
  },
  {
    name: 'claw-dispatch',
    create: ({ runtimeIdentity }) => new ClawDispatchFeature(runtimeIdentity),
  },
  {
    // 时间感知：CallStart 按节奏注入系统时间（>4h 未汇报才汇报），距上一轮
    // call >24h 时额外提示长间隔。状态经框架会话快照（captureState）持久化。
    name: 'time-awareness',
    create: () => new TimeAwarenessFeature(),
  },
  {
    // 会话标题策略（ADR-0041）：订阅轮次事件，在首次成功交付后自动起名。
    // 触发时机、提示词、模型都由本应用决定；Claw 只提供生成能力与事件面。
    // 标题文本不再由前端轮询推断（旧 auto-title.js 触发路径已移除）。
    name: 'auto-title-policy',
    create: ({ runtimeIdentity }) => new AutoTitlePolicyFeature({
      serverOrigin: runtimeIdentity.serverOrigin,
      agentId: runtimeIdentity.agentId,
    }),
  },
  {
    // 会话级模型选择（ADR-0034）：链级当前状态（快照 + continuity 流转），
    // 输入框切换控件的后端（feature-comms selection 通道）。
    name: 'model-selection',
    create: ({ runtimeIdentity }) => new ModelSelectionFeature(runtimeIdentity),
  },
  {
    // 工程素养提醒：首次写出成规模文档（write ≥30 行 / edit 的 markdown/txt
    // 文件）后注入读者视角写法标准，每会话一次。状态经框架会话快照持久化。
    name: 'craft-awareness',
    create: () => new CraftAwarenessFeature(),
  },
  {
    name: 'file-reference',
    create: () => new FileReferenceFeature(),
  },
  {
    // 主题簇管理（Topic 看板的工具面）：主题由会话引用关系客观形成，agent
    // 只能列出、读取与逐个更新标注（topic_list / topic_get / topic_update →
    // server topic-notes 与投影存储），不创建、删除或重组主题；并经 CallStart
    // 钩子承接输入框主题引用（metadata['topic-management']，指针式元信息注入）。
    name: 'topic-management',
    create: ({ runtimeIdentity }) => new TopicManagementFeature({
      agentId: runtimeIdentity.agentId,
      serverOrigin: runtimeIdentity.serverOrigin,
    }),
  },
  {
    // 过界守卫（三态 badge：关闭 / 自动打断 / 自动接续）：上边栏 badge 循环
    // 点击实时切换（触发不翻转它）。interrupt = 按越界事件的一次性保险丝：
    // 触发后拦截机器唤醒直到人工输入——那条输入即视为批准继续，本次越界
    // 期间维持放行；rotate = coder 同构的自动接续：过界打断后经服务端
    // thread-rotation 执行线程接力（策略随事件载荷送达）。
    // 本工厂只传装配事实：用户可配的 mode / strategy / attachSummary 由框架
    // 按运行时名经 ctx.featureConfig 送达，feature 在 onInitiate 读它（ADR-0040
    // 决策 8/9），不在工厂里手写取键。allowRotation 是装配能力声明（编程小助手
    // 是线程宿主）；config.contextGuard 是宿主注入的阈值种子（启动预设的窗口期
    // 快照，阈值真相是当前模型的 live meta）。
    // runtimeIdentity（rotate 上报必需）：缺失时 feature 在上报处静默跳过，
    // 表现为「过界打断但不轮转」。
    name: 'context-guard',
    create: ({ runtimeIdentity, config }) => new ContextGuardFeature({
      ...(config.contextGuard && typeof config.contextGuard === 'object'
        ? config.contextGuard : {}),
      ...runtimeIdentity,
      allowRotation: true,
    }),
  },
  {
    // 工具输出安全网：截断超限的工具结果，防止上下文溢出。
    // 放在业务 feature 之前挂载，确保 ToolResultTransform 钩子在 feature
    // 注册顺序中靠前（但执行顺序由 hooks registry 决定）。
    name: 'output-guard',
    create: ({ workspaceDir }) => new OutputGuardFeature({ workdir: workspaceDir }),
  },
  {
    name: 'todo',
    create: ({ config }) => new ControlledTodoFeature({
      reminderTemplate: TODO_REMINDER_PROMPT_PATH,
      reminderThresholdWithTasks: config.reminderThresholdWithTasks,
      reminderThresholdWithoutTasks: config.reminderThresholdWithoutTasks,
    }),
  },
  {
    name: 'force-continuation',
    create: ({ merged, config }) => new ForceContinuation({
      ...(merged['force-continuation'] && typeof merged['force-continuation'] === 'object'
        ? merged['force-continuation'] : {}),
      ...(config.features?.['force-continuation'] && typeof config.features['force-continuation'] === 'object'
        ? config.features['force-continuation'] : {}),
    }),
  },
  // 模型轮转（step-rotating-model）已卸载，装配注释保留待恢复（见文件头部说明）。
  // {
  //   name: 'step-rotating-model',
  //   create: ({ merged, config }) => new StepRotatingModel({
  //     ...(merged['step-rotating-model'] && typeof merged['step-rotating-model'] === 'object'
  //       ? merged['step-rotating-model'] : {}),
  //     ...(config.features?.['step-rotating-model'] && typeof config.features['step-rotating-model'] === 'object'
  //       ? config.features['step-rotating-model'] : {}),
  //   }),
  // },
  {
    // 输出风格（stylized-output）：风格发现自 feature 内置目录与工作区
    // .agentdev/output-style/（重名时工作区优先）；默认风格经配置层
    // defaultStyle 声明（workspaces/programming-helper/feature-config/agent.json），
    // 会话未选择且未显式清除时自动启用。选中后每次最终回复须通过确认签名
    // 门禁（StepFinish guard），未选择时完全旁路。
    name: 'stylized-output',
    create: ({ workspaceDir, merged, config }) => new StylizedOutput({
      workspaceDir,
      ...(merged['stylized-output'] && typeof merged['stylized-output'] === 'object'
        ? merged['stylized-output'] : {}),
      ...(config.features?.['stylized-output'] && typeof config.features['stylized-output'] === 'object'
        ? config.features['stylized-output'] : {}),
    }),
  },
  {
    name: 'audio-feedback',
    create: () => new NonBlockingAudioFeedbackFeature(),
  },
  {
    name: 'websearch',
    create: () => new WebSearchFeature(),
  },
  {
    name: 'memory',
    create: ({ workspaceDir }) => new MemoryFeature({ workspaceDir }),
  },
  {
    // 后台任务实时面板（feature-comms 通道首个接入）：PanelShellFeature
    // 继承 ShellFeature 内建 shell-bg 通道镜像（继承替换，同 ControlledTodoFeature
    // 模式），面板经 /protoclaw/feature-comms 订阅 + onHostRequest 请求。
    name: 'shell',
    create: ({ workspaceDir, runtimeIdentity }) => new PanelShellFeature({
      workspaceDir,
      ...runtimeIdentity,
    }),
  },
  {
    name: 'image-reader',
    create: ({ workspaceDir }) => new ImageReaderFeature({ workspaceDir, storageDir: IMAGE_STORAGE_DIR }),
  },
  {
    name: 'user-input',
    create: () => new UserInputFeature(),
  },
  {
    name: 'rich-ui',
    create: () => new RichUIFeature(),
  },
  {
    name: 'github',
    create: () => new GitHubShellFeature(),
  },
  {
    // 使用帮助技能载具（agentdevclaw-help）：无工具无钩子，唯一职责是
    // 经框架 collectFeatureSkills 投递技能文档（终端用户使用问答）。
    name: 'claw-help',
    create: () => new ClawHelpFeature(),
  },
  {
    // 会话内容分级读取（发现 → trim 概览 → 某轮全量）：话题接续的读取面，
    // 纯视图不落盘，agentId 可选参数支持跨 agent 会话参考。sessionId 驱动
    // session_myself 与 session_search 的自身排除，必须取宿主逐会话注入的身份：
    // 共用进程里进程环境变量只属于首个会话。
    name: 'session-reference',
    create: ({ runtimeIdentity }) => new SessionReferenceFeature({
      agentId: runtimeIdentity.agentId,
      sessionId: runtimeIdentity.sessionId,
      serverOrigin: runtimeIdentity.serverOrigin,
    }),
  },
  {
    // 会话标注（用户选中文本的高亮标注）：内存态经框架快照契约持久化
    // （captureState/restoreState，rollback 按消息边界合并），前端经
    // feature-comms annotations 通道读写（annotations.js）。
    name: 'conversation-annotations',
    create: ({ runtimeIdentity, getContext }) => new ConversationAnnotationsFeature({ ...runtimeIdentity, getContext }),
  },
  {
    // coder 领域 shell（ticket 034）：线程调度收编为受管线约束的 feature 工具。
    // 仅 main 身份挂载；CoderAgent 不挂（不自派工单，避免递归调度）。
    // runtimeIdentity 模式同 ClawDispatchFeature（serverOrigin 三级解析）。
    // 无会话宿主 runtime（例如点击工作空间入口时的启动占位）没有稳定的
    // feature-comms 寻址，不能创建要求 agentId/sessionId 的面板投影；明确会话
    // 仍保持原有实时面板行为。
    name: 'claw-coder-dispatch',
    create: ({ runtimeIdentity, config }) => new CapabilityShellFeature({
      ...runtimeIdentity,
      jobs: config.runtime?.coderJobDispatch,
      panel: Boolean(runtimeIdentity.sessionId),
    }),
  },
  // playwright 领域 shell（ticket 036）已改为官方可选插件：不进静态清单，
  // 经 $mount kind:'builtin' 声明后由宿主钩子按 builtinOptionalFeatures
  // 工厂挂载（见文件尾部导出）。浏览器资产与登录档案仍按 ADR-0016 经装配
  // 注入数据根分区。
];

/** LSP 插件工厂（二进制缓存按数据根分区，见 LSP_BIN_DIR）。 */
function createLspPlugin() {
  return {
    create: (config = {}, context = {}) => new LspFeature({
      workdir: context.workspaceDir || config.workspaceDir || process.cwd(),
      binDir: LSP_BIN_DIR,
      ...config,
    }),
  };
}

/** playwright-shell 插件工厂（资产与档案路径按数据根分区；coder APP 自带同名工厂）。 */
function createPlaywrightShellPlugin() {
  return {
    create: (config = {}, context = {}) => new PlaywrightShellFeature({
      workdir: context.workspaceDir || config.workspaceDir || process.cwd(),
      browsersPath: join(USER_DATA_ROOT, 'assets', 'playwright-shell', 'browsers'),
      profilesPath: join(USER_DATA_ROOT, 'playwright-shell', 'profiles'),
      ...config,
    }),
  };
}

/**
 * 官方可选插件工厂表（$mount kind:'builtin' 的装配权威）。
 * 键 = runtime feature name（与配置树键一致）；值工厂以（层配置值, 宿主
 * context）构造 feature 实例。宿主钩子（run-prebuilt-agent.js）在静态装配
 * 完成后按此表挂载；商店货架（server/routes/feature-store.js）import 本表
 * 后由工厂实例的 name / description 自加载展示元数据，无需另处维护。
 */
export const builtinOptionalFeatures = {
  'playwright-shell': createPlaywrightShellPlugin(),
  'lsp': createLspPlugin(),
};
