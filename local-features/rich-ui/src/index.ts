import { fileURLToPath } from 'node:url';
import type { AgentFeature } from '@agentdevjs/core';

/** The framework discovers the bundled skill beside the built source. */
export class RichUIFeature implements AgentFeature {
  readonly name = 'rich-ui';
  readonly source = fileURLToPath(import.meta.url).replace(/\\/g, '/');
  readonly description = '消息内 Rich UI 用法技能：图表、对比、流程和本地试算。';
}
