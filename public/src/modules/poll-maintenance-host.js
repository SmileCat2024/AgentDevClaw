import { createPollMaintenance } from './poll-maintenance.js';
import { allAgents, focusedAgentId, lastAgentListRefreshAt, setLastAgentListRefreshAt } from './agent-store-state.js';
import { activeFeaturePanel } from './render-entry-state.js';
import { currentHookInspectorSignature } from './session-view-storage.js';
import { isSessionViewTokenCurrent, commitSessionViewState, commitSessionViewPatch } from './session-view-commit-host.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { refreshAgentCallStates } from './agent-call-states-host.js';
import { saveCurrentRuntimeToCache } from './runtime-view-cache-host.js';
import { reconcileDisplayedSessionFacts } from './conversation-exit.js';

const maintenance = createPollMaintenance({
  ...window.createPollMaintenanceHost(),
  agents: () => allAgents,
  reconcileDisplayedConversation: (record) => {
    reconcileDisplayedSessionFacts(record?.id, record?.workspace_sessions);
  },
  focused: () => focusedAgentId,
  lastAgentRefresh: () => lastAgentListRefreshAt,
  setAgentRefresh: setLastAgentListRefreshAt,
  panel: () => activeFeaturePanel,
  currentHookSignature: () => currentHookInspectorSignature,
  isCurrent: isSessionViewTokenCurrent,
  commit: commitSessionViewState,
  patch: commitSessionViewPatch,
  loadAgents,
  refreshCalls: refreshAgentCallStates,
  saveCache: saveCurrentRuntimeToCache,
  // 会话列表降频闸门：能力声明属于 SSE 客户端（它认得 hello 帧），宿主工厂
  // 在 app-main、不承载 SSE 知识，所以在装配层补这个谓词。
  sessionIndexPushSupported: () => window.ClawFW?.SseClient?.sessionIndexPushSupported?.() === true,
});

// ── SSE 推送 → 立即刷新接线 ─────────────────────────────────────────
// 两类事件都按帧里的 agentId 调用 refreshWorkspaceNow（绕过节流立即刷新）：
//   - session-index：会话索引提交（新建 / 删除 / 归档 / 标题 / 归属……）；
//   - thread.*：线程清单变化（新线程、交接开始、换头、归档、删除）。线程标题
//     与状态来自线程清单、不经过会话索引提交，会话列表轮询降到 30s 兜底之后
//     靠这条保持及时。
//
// 订阅是惰性的：本模块在 kernel-entry 的宿主图里求值，sse-client 在同一入口
// 更靠后的 P2 段，装载期 `window.ClawFW.SseClient` 尚不存在；而 sse-client 又
// 不能反过来 import 本域。订阅点因此放在轮询入口（首个轮询周期必然在首屏
// 之后、SSE 建连之后），只建一次。首个轮询前的窗口没有订阅不会漏数据：启动
// 时 lastWorkspaceRefresh 为 0，第一轮 refreshWorkspace 一定走真实请求。
let sseSubscribed = false;

function ensureSseSubscriptions() {
  if (sseSubscribed) return;
  const client = window.ClawFW?.SseClient;
  if (typeof client?.subscribeSessionIndexEvents !== 'function') return;
  sseSubscribed = true;
  client.subscribeSessionIndexEvents(({ agentId }) => { void maintenance.refreshWorkspaceNow(agentId); });
  if (typeof client.subscribeThreadEvents === 'function') {
    // '*': 线程清单是发现式的（新线程建立前无从订阅），与 thread-store 的
    // 侧栏发现订阅同参数，复用同一条连接、不触发重建。
    client.subscribeThreadEvents('*', (event) => {
      const agentId = event?.payload?.agentId;
      if (agentId) void maintenance.refreshWorkspaceNow(agentId);
    });
  }
  // 全量对账（重连 / resync / 看门狗）后的会话列表补刷：降频到 30s 兜底后，
  // 盲窗期间的变化要在重连那一刻补上，不能等下一个兜底周期。
  if (typeof client.subscribeFullReconcile === 'function') {
    client.subscribeFullReconcile(() => { void maintenance.refreshWorkspaceNow(focusedAgentId); });
  }
}

// 桥键暴露面：轮询入口在此包一层订阅建立（claim 后 window 访问器读这里）。
const exposed = {
  refreshUnfocusedPoll: () => { ensureSseSubscriptions(); return maintenance.refreshUnfocusedPoll(); },
  _runPollTailLowFrequency: (token) => { ensureSseSubscriptions(); return maintenance._runPollTailLowFrequency(token); },
};
export const { refreshUnfocusedPoll, _runPollTailLowFrequency } = exposed;
window.KernelState.defineKey('poll-maintenance', 'refreshUnfocusedPoll', refreshUnfocusedPoll);
window.KernelState.defineKey('poll-maintenance', '_runPollTailLowFrequency', _runPollTailLowFrequency);
window.KernelState.claim('poll-maintenance', {
  get: (key) => exposed[key],
  set: (key, value) => { exposed[key] = value; },
});
