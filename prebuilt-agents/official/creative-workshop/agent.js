/**
 * 创意工坊（creative-workshop）— 会话主导的外部创作能力工作空间（ADR-0070）
 *
 * 第一版（P1.1）只做「工作空间 + 默认 Agent 的最小装配」：
 *
 * - 普通能力照常给足（ADR-0070 D7）：文件读写编辑（opencode-basic）、Shell
 *   （bash / powershell / 后台任务）、技能载具、输出守卫。创作行为本来就是
 *   写源码、装依赖、处理素材，不为提高专用工具使用率而限制通用工具。
 * - 多对话形态（D1）：会话由宿主通用入口创建，本 Agent 不持有「唯一活动
 *   线程」这类业务状态；线程由 server 侧 thread-control 按 metadata
 *   `threadHost: true` 声明接线，agent 本身不感知。
 * - 标题由本应用持有（ADR-0041）：metadata `titlePolicy: 'app'` +
 *   AutoTitlePolicyFeature，壳层旧触发已硬屏蔽，漏装配就没有自动标题。
 * - 上下文守卫与编程小助手共用三态控制（ADR-0040），服务端负责线程接力。
 *
 * 专业工具经工坊服务调用，引擎生命周期不绑定本 Agent。
 */
import { workshopFeature } from './workshop-feature.js';

import { BasicAgent, TemplateComposer, UserInputFeature, OutputGuardFeature, SkillFeature } from '@agentdevjs/core';
import { ImageReaderFeature } from '@agentdevjs/image-reader-feature';
import { USER_DATA_ROOT } from '../../../server/shared/constants.js';
import { ShellFeature } from '@agentdevjs/shell-feature';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { ContinuityAwareOpencodeBasic } from '../../../local-features/dist/feature-wrappers/src/index.js';
import { ContextGuardFeature } from '../../../local-features/dist/context-guard/src/index.js';
import { ModelSelectionFeature } from '../../../local-features/dist/model-selection/src/index.js';
import { TimeAwarenessFeature } from '../../../local-features/dist/time-awareness/src/index.js';
import { AutoTitlePolicyFeature } from '../../../local-features/dist/auto-title-policy/src/index.js';
import { mountStaticFeatureManifest } from '../../../server/shared/static-assembly.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SYSTEM_PROMPT_PATH = join(__dirname, '.agentdev', 'prompts', 'system.md');
// 图片库（宿主受管目录）：read_image 的快照与工坊工具产出的图片都落在这里，
// 界面按文件名经 /protoclaw/images/ 取回（docs/protocols/image-attachments.md）。
const IMAGE_STORAGE_DIR = join(USER_DATA_ROOT, 'images');

/**
 * 创意工坊助手
 *
 * 静态装配由 staticFeatureManifest 清单驱动（ADR-0054）：构造即完整装配，
 * 不存在第二份需要同步的装配事实。
 */
export default class CreativeWorkshopAgent extends BasicAgent {
  constructor(config = {}) {
    const workspaceDir = config.workspaceDir || process.cwd();
    super({ ...config, workspaceDir });

    const runtime = config.runtime && typeof config.runtime === 'object' ? config.runtime : {};
    const runtimeIdentity = {
      agentId: runtime.agentId || process.env.PROTOCLAW_PREBUILT_AGENT_ID || 'creative-workshop',
      sessionId: runtime.sessionId ?? process.env.PROTOCLAW_PREBUILT_SESSION_ID ?? '',
      serverOrigin: runtime.serverOrigin || process.env.PROTOCLAW_SERVER_ORIGIN || 'http://127.0.0.1:14200',
    };

    mountStaticFeatureManifest(this, staticFeatureManifest, {
      workspaceDir,
      runtimeIdentity,
      merged: {},
      config,
    });
  }

  /**
   * 宿主在 CallArbiter 就绪后转交轮次事件总线（ADR-0041）。
   * 与 coder / memo 同构：Agent 只转交，订阅与判定在 Feature 内部。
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

    const composer = new TemplateComposer()
      .add({ file: SYSTEM_PROMPT_PATH });

    composer
      .add('\n\n## 技能（Skills）\n\n')
      .add('当用户要求你执行任务时，检查是否有任何可用的技能匹配。技能提供专门的能力和领域知识。你拥有如下技能，可使用 invoke_skill 工具激活，以展开技能的详细介绍。\n')
      .add({ skills: '- **{{name}}**: {{description}}' });

    this.setSystemPrompt(composer);
  }
}

/**
 * 静态装配清单（ADR-0054）：数组序即挂载序；create(ctx) 工厂内聚该条目的
 * 配置编织（ctx = { workspaceDir, runtimeIdentity, merged, config }）。
 */
export const staticFeatureManifest = [
  {
    // 工具产出的预览图入图片库后再引用；read_image 的快照写进同一个库。
    name: 'workshop-engines',
    create: ({ runtimeIdentity }) => workshopFeature({ ...runtimeIdentity, imagesDir: IMAGE_STORAGE_DIR }),
  },
  {
    name: 'image-reader',
    create: ({ workspaceDir }) => new ImageReaderFeature({ workspaceDir, storageDir: IMAGE_STORAGE_DIR }),
  },
  {
    // 合并工坊 Feature 携带的技能与用户目录内的技能。
    name: 'skill',
    create: () => new SkillFeature(),
  },
  {
    // 基础文件能力：read / write / edit / batch_replace / ls / glob / grep。
    // 包装版让「先读后写」状态随 trim / summary 接续转移，避免精简后写工具
    // 被错误拦截（与 coder 同一取舍）。
    name: 'opencode-basic',
    create: ({ workspaceDir }) => new ContinuityAwareOpencodeBasic({ workspaceDir }),
  },
  {
    // Shell：bash / powershell + 后台任务族。创作里的装依赖、批量转码、跑引擎
    // 都是正常命令行行为（ADR-0070 D7），不做额外限制。
    name: 'shell',
    create: ({ workspaceDir }) => new ShellFeature({ workspaceDir }),
  },
  {
    // 面板输入：创意工坊是交互式工作空间，用户输入是常态输入形态。
    name: 'user-input',
    create: () => new UserInputFeature(),
  },
  {
    // 工具输出安全网：截断超限的工具结果，防止上下文溢出。
    name: 'output-guard',
    create: ({ workspaceDir }) => new OutputGuardFeature({ workdir: workspaceDir }),
  },
  {
    name: 'time-awareness',
    create: () => new TimeAwarenessFeature(),
  },
  {
    // 会话级模型选择（ADR-0034）：输入框切换控件的后端，选择随接续流转。
    name: 'model-selection',
    create: ({ runtimeIdentity }) => new ModelSelectionFeature(runtimeIdentity),
  },
  {
    // 顶栏三态与会话控制面板均消费同一个交互守卫，不再叠加无人值守触发器。
    name: 'context-guard',
    create: ({ runtimeIdentity, config }) => new ContextGuardFeature({
      ...(config.contextGuard && typeof config.contextGuard === 'object'
        ? config.contextGuard : {}),
      ...runtimeIdentity,
      allowRotation: true,
    }),
  },
  {
    // 会话标题策略（ADR-0041）：创意工坊是多对话 APP，标题是用户在列表里区分
    // 不同创作线程的唯一线索，规则由本应用给出。
    name: 'auto-title-policy',
    create: ({ runtimeIdentity }) => new AutoTitlePolicyFeature({
      serverOrigin: runtimeIdentity.serverOrigin,
      agentId: runtimeIdentity.agentId,
      instructions: [
        '这是创意工坊里的创作对话，标题应体现正在做的作品本身：',
        '做什么（海报、插图、短视频、动画等）、主题或内容、给谁用或什么用途。',
        '用用户自己的说法命名，不要改写成工程任务名；不要臆测用户没提到的内容。',
        '避免「开始创作」「处理素材」这类无法区分并行对话的表述。',
      ].join('\n'),
    }),
  },
];
