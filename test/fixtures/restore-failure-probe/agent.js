import { BasicAgent } from '@agentdevjs/core';

export const PROBE_FEATURE_NAME = 'probe-continuity';
export const PROBE_PROTOCOL = 'claw.probe-continuity.v1';

/**
 * 回归夹具 feature（快照恢复失败覆盖原文件，test/prebuilt-agent-restore-failure.test.js）。
 *
 * - restoreState 遇 snapshot.poison 抛错：驱动 loadSession 的"部分恢复失败"
 *   （context 已恢复、featureStates 恢复中断）。
 * - 自声明 continuity 协议：驱动 continuity 导入路径（handoff states 命中
 *   本 feature 时导入成功并触发显式 saveSession）。
 * - captureState 回显 restored：测试从落盘快照读 restored 字段即可判定
 *   导入是否发生过。
 */
class ProbeContinuityFeature {
  name = PROBE_FEATURE_NAME;
  restored = null;

  getContinuityDescriptor() {
    return { protocol: PROBE_PROTOCOL, importMode: 'replace' };
  }

  captureState() {
    return {
      restored: this.restored,
      __agentdev_continuity__: { protocol: PROBE_PROTOCOL, importMode: 'replace' },
    };
  }

  async restoreState(state) {
    if (state && state.poison) throw new Error('probe-continuity restoreState poisoned');
    this.restored = state ?? null;
  }
}

export default class RestoreFailureProbeAgent extends BasicAgent {
  constructor(options) {
    super({ ...options, llm: { modelName: 'fixture', async onCall() { throw new Error('Fixture must not call a model'); } } });
    this.use(new ProbeContinuityFeature());
  }

  async onDestroy() {
    if (process.env.FIXTURE_VERIFY_RUNTIME_DRAIN !== '1') return;
    // Exercise the successful Fetch path just before runtime shutdown. On
    // Windows, forcing process.exit here can abort Node's native teardown.
    for (let i = 0; i < 4; i++) {
      const response = await fetch(`http://127.0.0.1:${process.env.AGENTDEV_VIEWER_PORT}/api/agents`);
      if (!response.ok) throw new Error(`Viewer probe failed: ${response.status}`);
      await response.json();
    }
    console.log('FIXTURE_FETCH_DRAINED');
  }
}

if (process.env.FIXTURE_VERIFY_RUNTIME_DRAIN === '1') {
  process.once('beforeExit', () => console.log('FIXTURE_NATURAL_EXIT'));
}
