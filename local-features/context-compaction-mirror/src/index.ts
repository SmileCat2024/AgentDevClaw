import { fileURLToPath } from 'url';
import type {
  AgentFeature,
  ContextConstructContext,
  FeatureInitContext,
  HookDeclarations,
} from '@agentdevjs/core';
import { CoreLifecycle } from '@agentdevjs/core';

const __filename = fileURLToPath(import.meta.url);

export class ContextCompactionMirrorFeature implements AgentFeature {

  static hooks: HookDeclarations = {
    disableAllToolsOnConstruct: { lifecycle: CoreLifecycle.ContextConstruct, kind: 'observe' as const },
  };
  readonly name = 'context-compaction-mirror';
  readonly dependencies: string[] = [];
  readonly source = __filename.replace(/\\/g, '/');
  readonly description = 'Disables all LLM-visible tools when a mirror compaction context is constructed while preserving tool visibility for cache-friendly prompt shape.';

  private logger?: FeatureInitContext['logger'];

  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    this.logger = ctx.logger;
    this.logger?.info('Context compaction mirror feature initiated');
  }

  /**
   * 基座阶段（每个 context 一次）：工具对 LLM 不可见但保留在注册表里，
   * 提示词形状与正常会话一致（缓存友好）。注册表的 disable 本身幂等。
   */
  async disableAllToolsOnConstruct(ctx: ContextConstructContext): Promise<void> {
    const toolRegistry = typeof (ctx.agent as any)?.getTools === 'function'
      ? (ctx.agent as any).getTools()
      : null;
    const entries = toolRegistry?.getEntries?.() || [];
    let disabledCount = 0;

    for (const entry of entries) {
      const toolName = typeof entry?.tool?.name === 'string' ? entry.tool.name : '';
      if (!toolName) continue;
      if (toolRegistry.disable(toolName)) {
        disabledCount += 1;
      }
    }

    this.logger?.info('Disabled all tools for mirror compaction runtime', {
      disabledCount,
      toolCount: entries.length,
    });
  }
}
