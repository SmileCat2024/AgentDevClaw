import express from 'express';
import compression from 'compression';
import zlib from 'node:zlib';
import { execFile } from 'child_process';
import { existsSync, readFileSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import process from 'process';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { ViewerWorker } from '@agentdevjs/viewer';
import {
  exportHistoryOnlyHandoffPackage,
  readHandoffPackage,
} from './server/context-continuity/handoff-package.js';
import { exportSummarizedHandoffPackage, writeSummarizedHandoffPackage } from './server/context-continuity/summarized-handoff.js';
import { loadSessionSnapshot } from './server/context-continuity/inprocess-summary.js';
import { ClawMCPServer } from './server/claw-mcp.js';
import { registerMCPGatewayRoutes } from './server/mcp-gateway/routes.js';
import { getGatewayManager } from './server/mcp-gateway/manager.js';
import {
  getRuntimeInboxSnapshot,
  getRuntimeExecutionState,
  listRuntimeExecutionStates,
  findEnvelopeById,
  findEnvelopesBySourceRef,
} from './server/runtime-call-envelope.js';
import { renderConversationHtml } from './server/conversation-renderer.js';
import { setupUsageRoutes } from './server/usage-ledger.js';
import {
  authMiddleware, registerAuthRoutes, getInternalAuthToken,
  requestHasSameOrigin, resolveRequestAuth, authenticateInternalToken,
} from './server/auth.js';
import { securityHeadersMiddleware } from './server/shared/security-headers.js';
import { createServiceLifecycle } from './server/service-lifecycle.js';
import { createManualStopService } from './server/manual-stop-service.js';
import { ensureAppPortAvailable } from './server/boot/port-recovery.js';
import { migrateLegacyAppConfig } from './server/app-config-migration.js';
import { runStudioFeatureMigration } from './server/routes/studio-feature-migration.js';
import { migrateLegacyCodexSlotName } from './server/codex-account-migration.js';
import { runCoderIdentityRetirement } from './server/routes/coder-identity-retirement.js';
import { runContextGuardConfigMigration } from './server/routes/context-guard-config-migration.js';
import { runPhLegacyThreadMigration, runPhThreadArchiveBackfill } from './server/thread-control/ph-legacy-migration.js';
import { ensureCoderFeaturePresets } from './server/routes/coder-feature-presets.js';

// ── Phase 0: shared infrastructure ────────────────────────────────
import {
  PROJECT_ROOT, rootRequire, APP_PORT, VIEWER_PORT,
  AGENTS_ROOT,
  THREADS_ROOT,
  PREBUILT_SESSIONS_ROOT,
  VIEWER_ORIGIN,
  USER_DATA_ROOT,
  PREBUILT_WORKSPACES_ROOT,
  APP_QQBOT_CONFIG_PATH, APP_WEIXIN_CONFIG_PATH,
  APP_FEISHU_CONFIG_PATH, APP_WECOM_CONFIG_PATH,
  APP_IM_WORKSPACE_CONFIG_PATH,
  FEATURE_REPOSITORY_ROOT, USER_FEATURE_REPOSITORY_ROOT,
  FEATURE_MANIFEST_NAME,
  WORKSPACE_SESSION_AGENT_IDS, HIDDEN_PREBUILT_AGENT_IDS,
  PROJECT_DOCSET_SUBPATH, APP_CONFIG_ROOT, DEFAULT_MODEL_CONFIG_TEMPLATE_PATH,
  MODEL_CONFIG_PATH, MODEL_PRESETS_PATH, REMOTE_CLAW_CONFIG_PATH,
  APP_ORIGIN, resolveInstanceUdsPath, resolveUserDataDir,
} from './server/shared/constants.js';
import { sanitizeSessionFragment, cleanSessionText, isWorkspaceSessionAgent, log, getAssemblyWorkspaceDir, normalizeClientAgentId, parseListField } from './server/shared/string-helpers.js';
import { createMemorySampler, resolveSampleIntervalMs } from './server/shared/memory-diagnostics.js';
import { createFirstPaintIndexRenderer } from './server/shared/modulepreload.js';
import { compareSemver, uniqueStrings } from './server/shared/feature-utils.js';
import { readJson, readJsonSafe, ensureDir } from './server/shared/fs-helpers.js';
import { openDirectoryInSystem } from './server/shared/system-opener.js';
import { createOperationTrace } from './server/shared/operation-trace.js';
import {
  managedAgents, assemblyRuntimeProcesses,
  getManagedRuntimeKey, listAgentRuntimes, pickPrimaryAgentRuntime,
  getAgentRuntime, getAssemblyRuntime, stopAssemblyRuntime, buildStatus,
  isChildProcessRunning, isManagedRuntimeRunning, getRuntimeByViewerAgentId,
} from './server/shared/agent-access.js';
import {
  getPrebuiltAgentSessionDir, getPrebuiltSessionFilePath, getPrebuiltSessionIndexPath,
  getPrebuiltWorkspaceDir, getPrebuiltWorkspaceStatePath, getPrebuiltWorkspaceArtifactsDir,
  getWorkspaceArtifactPath,
  getProjectDocsetDir, getProjectDocsetProjectPath, getProjectDocsetFormsDir,
  getProjectDocsetMaterialsDir, getProjectDocsetConversationsDir,
  readSessionIndex, readSessionIndexShared, resolvePrebuiltSessionType,
  writeSessionIndex, updateSessionIndex, migrateAllPrebuiltSessionIndexes, onSessionIndexCommitted,
  buildSessionTitle, normalizeSessionMetadata, readSessionIndexSync,
} from './server/shared/session-access.js';
import { sendIPCtoSession, requestRuntimeAck } from './server/shared/ipc.js';
import { proxyToViewer, setProxyConnectionLookup, setProxyRemoteAuthSessions } from './server/shared/proxy.js';
import { resolveRuntimeObservationTarget } from './server/shared/operation-target.js';
import { buildLocalFailureResponse, readOperationMetadata } from './server/shared/operation-contract.js';
import {
  initRecoveryCache,
  getRecoverySessions,
  consumeRecoverySession,
  dismissRecoverySessions,
} from './server/shared/open-sessions-tracker.js';

// ── Phase 1: domain route modules ────────────────────────────────
import { setupSystemFeatureConfigRoutes } from './server/routes/system-feature-config.js';
import { setupFeatureConfigRoutes } from './server/routes/feature-config.js';
import { validatePluginSettingsWrite } from './server/feature-runtime/plugin-settings-context.js';
import { setupPreflightRoutes } from './server/routes/preflight.js';
import { setupFsOperationsRoutes } from './server/routes/fs-operations.js';
import { setupWorkspaceFileRoutes } from './server/routes/workspace-files.js';
import { setupGitRoutes } from './server/routes/git.js';
import {
  setupModelConfigRoutes,
  readModelConfig, writeModelConfig,
  readModelPresets, writeModelPresetsFile,
  resolveSessionModelInfo,
} from './server/routes/model-config.js';
import {
  setupDispatchRoutes, getProjectAdapter, fireBootSchedules, prepareScheduledInputsOnBoot,
  restoreDispatchSchedulesOnBoot, reconcileScheduledInputs,
} from './server/routes/dispatch.js';
import { createSseEventsModule, createSseCompressionFilter, publishSessionIndexChanged } from './server/routes/sse-events.js';
import { setupAppNotificationRoutes, observeCallStatusSnapshot, observeThreadTurnFact } from './server/routes/app-notification.js';
import { setupRuntimeRegistrationRoutes } from './server/routes/runtime-registration.js';
import { setupFeatureCommunicationRoutes, featureCommunicationStore } from './server/routes/feature-communication.js';
import { setupIMRoutes, getPortalAgentDisplayName } from './server/routes/im.js';
import { createSessionHelpers } from './server/routes/session-helpers.js';
import { createSessionReconcile } from './server/routes/session-reconcile.js';
import { setupSessionRoutes } from './server/routes/session.js';
import { setupSessionRelationsRoutes } from './server/session-relations/routes.js';
import { warmRelationsProjection } from './server/session-relations/projection.js';
import { setupThreadTranscriptRoute } from './server/routes/thread-transcript.js';
import { setupThreadConversationSearchRoute } from './server/routes/thread-conversation-search.js';
import { setupThreadDirectoryRoute } from './server/routes/thread-directory.js';
import { setupSidebarDiagnosticsRoutes } from './server/routes/sidebar-diagnostics.js';
import { setupCapabilityRoutes } from './server/routes/capability.js';
import { setupContainerImagesRoutes } from './server/routes/container-images.js';
import { setupOAuthCodexRoutes } from './server/routes/oauth-codex.js';
import { setupModelRelayRoutes } from './server/routes/model-relay.js';
import { setupProxyConfigRoutes } from './server/routes/proxy-config.js';
import { setupWorkspaceSettingsRoutes, readWorkspaceResourcePolicies } from './server/routes/workspace-settings.js';
import { setupToolStateRoutes } from './server/routes/tool-state.js';
import { setupFeatureCatalogRoutes } from './server/routes/feature-catalog.js';
import { setupFeatureStoreRoutes } from './server/routes/feature-store.js';
import { setupFeatureAssetRoutes } from './server/routes/feature-assets.js';
import { setupFeatureUiPrefsRoutes } from './server/routes/feature-ui-prefs.js';
import { setupImageRoutes } from './server/routes/images.js';
import { getUISurfaceStore, setupUISurfaceRoutes } from './server/routes/ui-surfaces.js';
import { projectLayerPath } from './server/shared/feature-config-layers.js';
import { getThreadControl } from './server/thread-control/thread-controller.js';
import { getThreadIntegration, extractRetiredSnapshotConsumedRefs } from './server/thread-control/thread-integration.js';
import { onRuntimeReady } from './server/shared/runtime-hooks.js';
import { setupThreadRoutes } from './server/thread-control/thread-routes.js';
import { openCoderJobLedger } from './server/coder-job-ledger.js';
import { createCoderJobDispatch, createCoderJobDispatchIPC } from './server/coder-job-dispatch.js';
import { createCoderJobExecutor } from './server/coder-job-executor.js';
import { createCoderJobDelivery } from './server/coder-job-delivery.js';
import { registerThreadHostAgents, isThreadHostSession } from './server/thread-control/host-agents.js';
import { registerSessionBundleAgents, deriveSessionBundleAgentIds } from './server/shared/session-storage.js';
import { runSessionStoreMigration } from './server/shared/session-storage-migration.js';
import { IDENTITY_SCOPES, registerIdentityScopes } from './server/feature-runtime/install-service.js';
import { setupMemoAppRoutes } from './server/routes/memo-app.js';
import { setupIMOperatorThreadRoutes } from './server/routes/im-operator-thread.js';
import { readProjectIMWorkspaceConfig, withIMWorkspaceConfig } from './server/routes/im-config.js';
import { createThreadLifecycleService } from './server/thread-control/thread-lifecycle.js';
import { createThreadDeleteService } from './server/thread-control/thread-delete.js';
import { createThreadDeleteResources } from './server/thread-control/thread-delete-resources.js';
import { setupAcpRoutes } from './server/routes/acp.js';
import { countLiveRuntimesByAgentMap } from './server/routes/runtime-quota.js';
import { deliverUserInput } from './server/thread-control/input-gateway.js';
import { createThreadRotationService } from './server/thread-control/thread-rotation.js';
import { buildRotationStrategyResolver } from './server/context-continuity/rotation-strategy-resolver.js';
import {
  createThreadSuccessionService,
  createThreadRecoveryService,
} from './server/thread-control/thread-succession.js';
import { createThreadRestartResume } from './server/thread-control/thread-restart-resume.js';
import { markRuntimeForHostShutdown } from './server/thread-control/runtime-stop-intent.js';
import { submitUserTurn } from './server/shared/user-turn.js';
import { applyProxy } from './server/shared/proxy-manager.js';
import {
  setupFeatureRepositoryRoutes,
  summarizeFeatureRepository,
  mergeFeatureRepositoryPackages,
} from './server/routes/feature-repository.js';
import { setupFlowRoutes } from './server/routes/flow.js';
import {
  ensureAssemblyWorkspaceBase,
  resolveAssemblyFeatureArchives,
  ensureAssemblyWorkspaceDependencies,
} from './server/routes/assembly-helpers.js';
import {
  setupProjectDocsetRoutes,
  syncWorkspaceProjectDocset,
  summarizeProjectDocset,
} from './server/routes/project-docset.js';
import {
  setupWorkspaceRoutes,
  readWorkspaceState,
  writeWorkspaceState,
  resolveWorkspaceData,
  upsertWorkspacePhProject,
} from './server/routes/workspace.js';
import {
  setupPhProjectRoutes,
  resolvePhProjectDirectory,
} from './server/routes/ph-projects.js';
import { setupGuideRoutes } from './server/routes/guide.js';
import { setupSpeechStreamProxy } from './server/routes/speech-stream.js';
import { setupWorkspaceCreatorRoutes } from './server/routes/workspace-creators.js';
import { createAgentDiscoveryModule } from './server/routes/agent-discovery.js';
import { createAgentLifecycleModule } from './server/routes/agent-lifecycle.js';
import { startEmbeddedRemoteClawConnector } from './server/remote-claw/embedded-connector.js';
import { createTunnelManager } from './server/remote-connections/tunnel-manager.js';
import { createConnectionStore, ConnectionConfigError } from './server/remote-connections/connection-store.js';
import { createConnectionHealth } from './server/remote-connections/connection-health.js';
import { createRemoteAuthSessions } from './server/remote-connections/remote-auth.js';
import { createCatalogAggregator } from './server/remote-connections/catalog-aggregator.js';
import { PH_STYLE_WORKSPACE_AGENT_IDS } from './server/shared/constants.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const serviceLifecycle = createServiceLifecycle();
let httpServer = null;

// OOM 崩溃取证（2026-10 连续 exit 134 事故）：周期采样本进程内存与常驻结构
// 计数到 logs/memory-samples.jsonl（有界轮转）。崩溃后以 dump 头部 pid/uptime
// 对表 supervisor.log 与该文件即可还原增长轨迹。CLAW_MEM_SAMPLE_MS=0 关闭。
const memorySampler = createMemorySampler({
  intervalMs: resolveSampleIntervalMs(),
  counters: () => ({
    runtimes: managedAgents.size,
    assemblyRuntimes: assemblyRuntimeProcesses.size,
  }),
});
memorySampler.start();

const app = express();
// 不暴露 Express 指纹；所有响应统一携带安全头（含 CSP / 点击劫持防护）。
app.disable('x-powered-by');
// gzip 压缩挂在最前：同时覆盖直出 JSON、代理转发响应与静态资源。
// 上游（ViewerWorker / 远程 Claw）不压缩，压缩统一在出口完成，公网隧道段直接受益；
// 若反向代理剥离 Accept-Encoding 自行压缩，这里收到空 Accept-Encoding 会自动跳过，不会双重压缩。
// SSE 事件流（text/event-stream）必须排除：压缩缓冲会滞留事件帧。
// brotli：compression 1.8 起在客户端声明 br 时自动优先于 gzip，但默认 quality=4。
// 实测 4 个首屏文件的合计 gzip 147.7K / br(q4) 149.5K / br(q6) 130.3K / br(q9) 123.2K：
// 默认档在这批未压缩源码上反而比 gzip 大 1.2%，提到 6 才拿到 11.8% 的收益（9 再省 5 个点
// 但 CPU 明显更贵）。只对声明 br 的客户端生效，其余仍走 gzip，无额外回退逻辑。
app.use(compression({
  filter: createSseCompressionFilter(compression.filter),
  brotli: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } },
}));
app.use(securityHeadersMiddleware);
// 排队输入持久接管（ADR-0047 阶段 3a）：ViewerWorker 重启后排队输入与
// 已消费 sourceRef 记录从磁盘恢复，接收端按 sourceRef 幂等去重——
// 「已接收未消费」不再因 worker 崩溃丢失，「标记 delivered 前崩溃重试」
// 不再重复执行。目录随 AGENTDEV_DATA_DIR 隔离（与 UDS 管道同语义）。
const manualStop = createManualStopService(resolveUserDataDir());
const viewerWorker = new ViewerWorker(VIEWER_PORT, false, resolveInstanceUdsPath(), {
  queuedInputStoreDir: path.join(resolveUserDataDir(), 'viewer-queued-inputs'),
  resolveHostInputMailbox: manualStop.mailbox,
  readHostInputSubmission: manualStop.readSessionSubmission,
  resolveManualStopTarget: manualStop.target,
});
const threadControl = getThreadControl({ commandJournal: manualStop.commandJournal });
const threadIntegration = getThreadIntegration();
const clawMcp = new ClawMCPServer();
const tunnelManager = createTunnelManager();
let remoteClawConnector = null;
let remoteClawContext = null;
const REMOTE_CLAW_CONFIG_FILE = REMOTE_CLAW_CONFIG_PATH;
// 停机时 httpServer.close 对在途请求的收尾窗口：SSE 与 runtime 已先行收口，
// 超过此窗口的活跃连接由 closeAllConnections 强断，close() 的完成不依赖外部连接。
const HTTP_CLOSE_GRACE_MS = 2000;

// Authentication routes are public only for status/login; every existing
// API/control endpoint is protected by the middleware below. Internal runtime
// calls use the process-scoped bearer token injected into child processes.
app.use(authMiddleware);
registerAuthRoutes(app, express);

// SSE 推送通道：ViewerWorker 会话事件 → 浏览器（cookie 鉴权随全局 authMiddleware）。
// 旧框架无事件总线时端点返回 501，前端保持轮询（见 docs/sse-migration-bcd-preparation.md §6.10）。
// playSoundOnServer 为提升的函数声明可直接传引用；_seenChoiceRequestIds
// 的 const 声明在下方（choice_alerts 路由区），须惰性取值避开 TDZ。
const sseEvents = createSseEventsModule({
  viewerWorker,
  playSound: playSoundOnServer,
  seenChoiceRequestIds: () => _seenChoiceRequestIds,
  // ADR-0030：runtime 状态类通知（完成/输入请求）在既有感知链上经统一
  // 出口判定权限并发布 app-notification 帧；requireAgentLight 提供
  // metadata 作者默认值（permissionDefaults，声明在下方解构，调用期取值）。
  // SSE 快照的 agentId 是 runtime 形态（agent-<n>-<pid>），而权限表与
  // metadata 按 prebuilt/workspace id 键控——判定前经 getRuntimeByViewerAgentId
  // 同步反查归一（进程内注册表，零 IO；未命中透传原值）。
  onCallStatusSnapshot: (kind, agentId, snapshot) => observeCallStatusSnapshot(kind, agentId, snapshot, {
    requireAgent: requireAgentLight,
    resolveAgentId: (runtimeId) => {
      const runtime = getRuntimeByViewerAgentId(runtimeId);
      return runtime?.agentId || runtimeId;
    },
    // 线程宿主的 finish 让位给线程轮次事实（ADR-0042 决策 4）：快照路径
    // 跳过 notification 分支，避免同一轮次双通知；input-requests 不受影响。
    isThreadHostAgentId: isThreadHostSession,
  }),
});
// 会话索引提交 → session-index 帧：提交点不认识传输层，经订阅反转依赖
// （server/shared/session-access.js 不得 import 本目录任何模块）。
onSessionIndexCommitted(publishSessionIndexChanged);
sseEvents.setupRoutes(app);
setupFeatureCommunicationRoutes(app, express, { communicationStore: featureCommunicationStore });

// ── Agent discovery + identity extracted to server/routes/agent-discovery.js ──
// sessionApi is a mutable reference filled after session-helpers is created,
// breaking the circular dependency (agent-discovery → session-helpers → agent-discovery).
const sessionApi = {};
// In-process ViewerWorker 快照（ga-slow 修复 2026-10-29）：ViewerWorker 与本
// server 同进程，per-runtime 的 input-requests / notification 查询走 HTTP
// self-fetch 会在事件循环上自排队、放大轮询端点 wall 时间；快照方法即各
// HTTP handler 的实现本体（同构语义，null 对齐 fetch 失败路径）。
const inProcessViewerInputRequests = (agentId) => {
  const snapshot = viewerWorker.getInputRequestsSnapshot?.(agentId);
  return snapshot === undefined ? null : snapshot;
};
const inProcessViewerNotification = (agentId) => {
  const snapshot = viewerWorker.getNotificationSnapshot?.(agentId);
  return snapshot === undefined ? null : snapshot;
};
const agentDiscoveryApi = createAgentDiscoveryModule({
  sessionApi,
  getInputRequestsSnapshot: inProcessViewerInputRequests,
});
const {
  discoverAgents, getAgentsLight, resolveAgentModelPresets, enrichAgent,
  getAgents, requireAgentLight, requireAgent,
  readViewerJson, getPendingInputCount,
  resolveActiveWorkspaceSessionMeta, resolveRuntimeDisplayName,
  readWorkspaceSessionSnapshot, readActiveWorkspaceSessionMeta,
  readWorkspaceSessionMeta,
} = agentDiscoveryApi;
// ADR-0030：APP 主动投递端点（internal 鉴权），requireAgentLight 校验
// agentId 为已知 prebuilt/workspace agent 并提供作者默认值。
setupAppNotificationRoutes(app, express, { requireAgent: requireAgentLight });
// 外部 runtime 平台注册协议（ADR-0037 决策 4）：机器通道无条件 Bearer；
// prebuilt 身份冲突拒绝复用发现模块的 agent 清单。
setupRuntimeRegistrationRoutes(app, express, {
  viewerOrigin: VIEWER_ORIGIN,
  getPrebuiltAgentIds: async () => (await getAgentsLight()).map((agent) => agent.id),
});
app.post('/protoclaw/runtime/turn-control', express.json({ limit: '2mb' }), (req, res, next) => {
  if (!authenticateInternalToken(req)) return res.status(401).json({ ok: false, code: 'AUTH_REQUIRED' });
  try {
    const result = manualStop.execution(req.body);
    return result === null ? res.status(409).json({ ok: false }) : res.json({ ok: true, result });
  } catch (error) { return next(error); }
});

// ── Project docset helpers extracted to server/routes/project-docset.js ──
// ── Session helpers extracted to server/routes/session-helpers.js ──
// ── FS operations extracted to server/routes/fs-operations.js ──
// ── Workspace creators extracted to server/routes/workspace-creators.js ──
// ── Agent Discovery + Identity → server/routes/agent-discovery.js ──

// 请求期从线程删除事务取成员，列表与连接快照共用同一事实。
const getInflightDeleteSessionIds = (agentId) => threadDelete.listInflightDeleteMemberSessions(agentId);

// ── Agent Lifecycle → server/routes/agent-lifecycle.js ──
const agentLifecycle = createAgentLifecycleModule({
  serviceLifecycle,
  manualStop,
  sessionApi,
  getAgents, getAgentsLight, enrichAgent, requireAgentLight,
  resolveRuntimeDisplayName,
  readActiveWorkspaceSessionMeta, readWorkspaceSessionMeta,
  readViewerJson, getPendingInputCount, resolveAgentModelPresets,
  getRuntimeNotification: inProcessViewerNotification,
  getInflightDeleteSessionIds,
  onCoderJobDispatch: (child, message) => coderJobDispatchIPC?.(child, message),
  beforeSessionStop: (runtime, options) => {
    coderJobDelivery?.retireRuntime(runtime);
    return coderJobExecutor?.retireRuntime(runtime, options);
  },
});
const {
  getConnectedAgents, waitForProcessExit,
  waitForManagedRuntimeReady, waitForAssemblyRuntimeReady,
  startManagedAgent, startAssemblyRuntime,
  stopManagedAgent,
} = agentLifecycle;

app.all('/protoclaw/claw-mcp', async (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, mcp-session-id, last-event-id');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    await clawMcp.handleRequest(req, res);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null }));
    }
  }
});
app.all('/protoclaw/claw-mcp/', async (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, mcp-session-id, last-event-id');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    await clawMcp.handleRequest(req, res);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null }));
    }
  }
});

// ── MCP Gateway: centrally hosted MCP servers for cross-session sharing ──
registerMCPGatewayRoutes(app);

// ── 会话索引对账（ADR-0062 决策 3 / 4：文件到索引的唯一补救通道）──
// 派生函数与回填 / 纠偏 / 登记只存在于该模块；读路径唯一的 await 点是它的
// 一次性回填（session-helpers 装配注入）。
const sessionReconcile = createSessionReconcile({ readWorkspaceState });

// ── Session helpers → server/routes/session-helpers.js ──
const sessionHelpers = createSessionHelpers({
  readWorkspaceState,
  writeWorkspaceState,
  discoverAgents,
  enrichAgent,
  startManagedAgent,
  waitForManagedRuntimeReady,
  // 启动期空会话清理的线程收口：head 会话被清理时关闭其线程（与 delete
  // 路由的 onSessionDeleted 同一事实；thread-integration 内部判定非 head /
  // 无线程为 no-op，纯会话零影响）
  onSessionDeleted: (agentId, sessionId) => getThreadIntegration().onSessionDeleted(agentId, sessionId),
  getInflightDeleteSessionIds,
  // 启动后首次读取触发的一次性回填（ADR-0062 决策 2/4）。
  ensureAgentListReady: (agentId) => sessionReconcile.ensureAgentListReady(agentId),
});
const {
  buildFeatureSessionTitle, buildNamedSessionTitle, getNextNewSessionTitle,
  buildLightPrebuiltSessionRecord,
  findSessionSummary, findSessionSummaryPath, extractToolCallLabel,
  buildSessionTrimPreview,
  getSearchIndexPath, loadPersistentSearchIndex, savePersistentSearchIndex,
  extractSessionSearchText, ensureSearchIndex, searchInText, searchSessionsContent,
  cleanupEmptySessions, listPrebuiltSessions,
  createPrebuiltSession, activatePrebuiltSession, deletePrebuiltSession,
  archivePrebuiltSession, tagPrebuiltSessionTodo, requirePrebuiltSessionRecord,
  findPrebuiltSessionRecordShared,
  readSessionSnapshotForContinuity,
  resolvePrebuiltSessionOwner, requirePrebuiltAgentForRuntime,
  exportContextHandoffForSession, createCompactedResumeFromHandoff,
  compactAndResumeCurrentSession, compactAndResumeFromProvidedSummary,
  exportProvidedSummaryHandoff, deletePrebuiltProject,
  resolveContextLength,
} = sessionHelpers;

// 打破 agent-discovery ↔ session-helpers 循环依赖
Object.assign(sessionApi, {
  listPrebuiltSessions,
  buildLightPrebuiltSessionRecord,
  findPrebuiltSessionRecordShared,
});

// 对账触发点之二（ADR-0062 决策 4）：runtime 结束（正常或异常）后核对它名下的
// 会话。挂在既有 runtime 退出权威面 onAgentExit 上，不另写进程存活判定。
agentLifecycle.onAgentExit((agentId, sessionId) => {
  sessionReconcile.onRuntimeExit(agentId, sessionId);
});

// T002：接力共享提交点（compact / summary / trim / rotation 共用）——
// successor READY 门禁 + T001 身份门 + 失败收敛 + 重启恢复。
const threadSuccession = createThreadSuccessionService({
  threadControl,
  threadIntegration,
  stopManagedAgent,
});
const threadRecovery = createThreadRecoveryService({
  threadControl,
  // 惰性取用：ensureHeadRuntime / adoptHeadIdentity（const）定义晚于本构造，
  // 直接传引用会 TDZ。
  getEnsureHeadRuntime: () => ensureHeadRuntime,
  // 条目在位形态的滞留对账（构造性复现钉住的死锁形态自愈）：强制重投 +
  // 身份采纳重试（与重启路径 spawn 注入收敛同构）。
  getForceDeliver: () => (threadId) => threadIntegration.tryDeliver(threadId, { force: true }),
  getHeadIdentityAdopter: () => adoptHeadIdentity,
});
const threadLifecycle = createThreadLifecycleService({
  control: threadControl,
  // T004：归档不再预先 interrupt head——已经开始的调用允许自然完成
  // （inflight drain），runtime 经 stopSession graceful 退役（remove-session
  // / SIGTERM → agent dispose 收敛），由归档的 hold 保证收尾后不再消费
  // 下一条 Inbox command。
  stopSession: stopManagedAgent,
  onArchive: thread => { if (thread.workspaceId === 'coder') coderJobLedger?.cancelQueuedForTarget(thread.threadId); },
});
// T005：线程直接删除与级联清理（带确认的破坏性操作，服务端是最终安全边界）。
// 运行中调用判定 = 锚点 in_flight 命令 + 看板 running（runtime turn 事件流
// 的真相，turn.completed 回写 idle）；调用收尾后成员 runtime 无条件经
// stopManagedAgent 幂等收敛（remove-session / SIGTERM，长活进程不绑已删会话）。
const threadDelete = createThreadDeleteService({
  control: threadControl,
  assertDeletable: ({ threadId }) => {
    if (coderJobLedger?.hasUnsettledThreadJobs(threadId)) {
      throw Object.assign(new Error('该线程仍有 Coder 指令或结果尚未处理，暂不能删除。可以先归档保留记录；结果仍归原调度线程。'),
        { code: 'thread_has_unsettled_coder_jobs', status: 409 });
    }
  },
  locateBySession: (agentId, sessionId) => threadLifecycle.findThreadBySession(agentId, sessionId),
  stopSession: stopManagedAgent,
  // drain 快速通道：成员全部无活 runtime 时，board running 必为陈旧观测
  // （turn.completed 未回写 / runtime 早已不在），跳过「等待自然完成」，
  // 消除空闲线程删除的 5s 白等（历史会话删除 7.9s 的主因）。
  hasLiveRuntime: (agentId, sessionId) => isManagedRuntimeRunning(getAgentRuntime(agentId, sessionId)),
  ...createThreadDeleteResources(),
});
const threadRotation = createThreadRotationService({
  sessionApi: sessionHelpers,
  stopManagedAgent,
  threadIntegration,
  threadControl,
  threadSuccession,
  // 接续策略解析（coder 三选一，声明驱动，设计定案 2026-10-18）：判定链
  // 与回退语义见 rotation-strategy-resolver.js（用户覆盖 > 作者默认 > null
  // → 组合 trim+摘要，未声明权限项的线程宿主如 memo 不受 coder 试验影响）。
  resolveRotationStrategy: buildRotationStrategyResolver({
    readPolicies: () => readWorkspaceResourcePolicies(),
    readDeclaredAgents: () => discoverAgents(AGENTS_ROOT),
  }),
});

// ── System Feature Config API → server/routes/system-feature-config.js ──
setupSystemFeatureConfigRoutes(app, express);

// ── Feature Config Queue API (resolved / layer) → server/routes/feature-config.js ──
setupFeatureConfigRoutes(app, express, { validatePluginSettingsWrite });

// ── Assembly Preflight API → server/routes/preflight.js ──
setupPreflightRoutes(app, express);

// ── Dispatch API → server/routes/dispatch.js ──
setupDispatchRoutes(app, express, {
  getScheduledInputBinding(agentId, sessionId) {
    const runtime = getAgentRuntime(agentId, sessionId);
    return isManagedRuntimeRunning(runtime) ? runtime.stopBinding : null;
  },
  submitScheduledInput(binding, turn) {
    const result = viewerWorker.submitUserTurn(binding.viewerId, { ...turn, sessionId: binding.sessionId });
    if (!result.success || !result.id) throw new Error(result.error || 'Schedule input was not admitted');
  },
  readScheduledInput: manualStop.inputResult,
  cancelScheduledInput: manualStop.cancelPendingInput,
  cancelUnlinkedLegacyDispatchInputs: manualStop.cancelUnlinkedLegacyDispatchInputs,
  readWorkspaceState,
  writeWorkspaceState,
  readProjectIMWorkspaceConfig,
  listPrebuiltSessions,
  requirePrebuiltAgentForRuntime,
  createPrebuiltSession,
  startManagedAgent,
  waitForManagedRuntimeReady,
  activatePrebuiltSession,
});

// ── Runtime Inbox observation API (read-only) ──────────────────

app.get('/protoclaw/runtime/inbox', (req, res) => {
  try {
    const { agentId, sessionId } = resolveRuntimeObservationTarget(req.query);
    const runtimeKey = getManagedRuntimeKey(agentId, sessionId);
    res.json(getRuntimeInboxSnapshot(runtimeKey));
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message, code: error.code });
  }
});

app.get('/protoclaw/runtime/execution_state', (req, res) => {
  try {
    const { agentId, sessionId } = resolveRuntimeObservationTarget(req.query);
    const runtimeKey = getManagedRuntimeKey(agentId, sessionId);
    res.json(getRuntimeExecutionState(runtimeKey));
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message, code: error.code });
  }
});

app.get('/protoclaw/runtime/execution_states', (_req, res) => {
  res.json({ states: listRuntimeExecutionStates() });
});

app.get('/protoclaw/runtime/envelope', (req, res) => {
  const envelopeId = req.query.envelopeId;
  if (!envelopeId) return res.status(400).json({ error: 'envelopeId required' });
  const envelope = findEnvelopeById(envelopeId);
  if (!envelope) return res.status(404).json({ error: 'envelope not found' });
  res.json(envelope);
});

app.get('/protoclaw/runtime/envelopes_by_source', (req, res) => {
  const sourceRef = req.query.sourceRef;
  if (!sourceRef) return res.status(400).json({ error: 'sourceRef required' });
  res.json({ envelopes: findEnvelopesBySourceRef(sourceRef) });
});

// Runtime observation routes are session-scoped; collection diagnostics remain
// separate and do not derive a target from the page's focused Agent.

// ── End Runtime Inbox observation API ───────────────────────────

// ── Agent Status & Lifecycle API → server/routes/agent-lifecycle.js ──
agentLifecycle.setupRoutes(app, express);
setupSidebarDiagnosticsRoutes(app, express);

// ── Capability control plane (slash / feature command registry transport) ──
setupCapabilityRoutes(app, express);

setupContainerImagesRoutes(app, express);

// ── Sessions → server/routes/session.js ─────────────────────────────────────
setupThreadTranscriptRoute(app, {
  threadsRoot: THREADS_ROOT,
  getSessionFilePath: getPrebuiltSessionFilePath,
  readSessionIndex: readSessionIndexShared,
  readHandoff: (agentId, handoffId) => readHandoffPackage({ userDataRoot: USER_DATA_ROOT, agentId, handoffId })
    .then((result) => result.handoff)
    .catch(() => null),
});
setupThreadConversationSearchRoute(app, {
  discoverAgents: () => discoverAgents(AGENTS_ROOT),
  readSessionIndex: readSessionIndexShared,
  getAgentSessionDir: getPrebuiltAgentSessionDir,
  threadsRoot: THREADS_ROOT,
  getSessionFilePath: getPrebuiltSessionFilePath,
  readHandoff: (agentId, handoffId) => readHandoffPackage({ userDataRoot: USER_DATA_ROOT, agentId, handoffId })
    .then((result) => result.handoff)
    .catch(() => null),
});
setupThreadDirectoryRoute(app, {
  threadsRoot: THREADS_ROOT,
  discoverAgents: () => discoverAgents(AGENTS_ROOT),
  readSessionIndex: readSessionIndexShared,
});

setupSessionRoutes(app, express, {
  // Session helpers
  ...sessionHelpers,
  // Agent lifecycle
  requireAgentLight,
  // session_directory 数据面（session-reference feature 的发现入口）：
  // 消费端在 session.js ctx 解构中，此注参缺失只在运行期以
  // "discoverAgents is not a function" 暴露（历史事故：S3 摘注后 24f18ba
  // 接回消费端），务必保持两侧成对
  discoverAgents,
  startManagedAgent,
  stopManagedAgent,
  waitForManagedRuntimeReady,
  // 创建就绪闸门回滚用（冷 spawn 超时残留进程的退出等待）
  waitForProcessExit,
  // Group chat lineage callback
  clearUISurfaces: (viewerAgentId) => getUISurfaceStore().clearAgent(viewerAgentId),
  threadRotation,
  threadLifecycle,
  threadSuccession,
  threadDelete,
});

// 线程关联查询（session-reference 关联注入的数据面，只读派生投影）
setupSessionRelationsRoutes(app);

// ── Open Sessions Recovery → open-sessions-tracker ──────────────────────────
app.get('/protoclaw/open_sessions', async (req, res, next) => {
  try {
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId.trim() : '';
    if (!agentId) {
      res.status(400).json({ error: 'agentId is required' });
      return;
    }
    const sessions = await getRecoverySessions(agentId);
    res.json({ sessions });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/open_sessions/restore', express.json(), async (req, res, next) => {
  try {
    const agentId = typeof req.body.agentId === 'string' ? req.body.agentId.trim() : '';
    if (!agentId) {
      res.status(400).json({ error: 'agentId is required' });
      return;
    }
    const sessionIds = Array.isArray(req.body.sessionIds) ? req.body.sessionIds.filter((id) => typeof id === 'string' && id) : [];
    if (sessionIds.length === 0) {
      res.status(400).json({ error: 'sessionIds is required' });
      return;
    }

    const agent = await requireAgentLight(agentId);
    const results = [];

    for (const sessionId of sessionIds) {
      try {
        const session = await activatePrebuiltSession(agent.id, sessionId, { returnSummary: false });
        const status = await startManagedAgent(agent, session.id);
        await waitForManagedRuntimeReady(agent.id, 10000, session.id);
        results.push({ sessionId, ok: true, status });
        consumeRecoverySession(agent.id, sessionId);
      } catch (err) {
        results.push({ sessionId, ok: false, error: String(err.message || err) });
      }
    }

    res.json({ results });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/open_sessions/dismiss', express.json(), (req, res) => {
  const agentId = typeof req.body.agentId === 'string' ? req.body.agentId.trim() : '';
  if (!agentId) {
    res.status(400).json({ error: 'agentId is required' });
    return;
  }
  dismissRecoverySessions(agentId);
  res.json({ ok: true });
});


setupWorkspaceRoutes(app, express);

// PH 独立项目（ticket 041）：存储与基本管理端点，与上方目录 ph_project 路由分轨。
// ticket 046：注入改绑/删除所需的运行时生命周期依赖（精确单会话停止 + busy
// 探测 + 复用单会话删除清理链）。projectLayerPath 经注入传递而非 import：
// feature-config-layers 已依赖本路由模块，直接反向 import 会成环。
setupPhProjectRoutes(app, express, {
  getAgentRuntime,
  isManagedRuntimeRunning,
  stopManagedAgent,
  readViewerJson,
  deletePrebuiltSession,
  clearUISurfaces: (viewerAgentId) => getUISurfaceStore().clearAgent(viewerAgentId),
  readWorkspaceState,
  projectLayerPath,
  // 线程域 busy 判定（ticket 048 / ADR-0032 决策 5）：会话移动与项目改绑
  // 在会话域 probe 外补线程域活跃态（接续窗口 / Inbox 待投递）。每次调用
  // 解析 integration 实例，规避装配期初始化时序；方法为闭包实现，无 this 依赖。
  findThreadBySession: (agentId, sessionId) => getThreadIntegration().findThreadBySession(agentId, sessionId),
});

setupProjectDocsetRoutes(app, express);

// ── AgentDevClaw 指南 → server/routes/guide.js ────────────────────────────────
setupGuideRoutes(app, express);

// ── IM Workspace → server/routes/im.js ────────────────────────────────────────
setupIMRoutes(app, express, {
  stopManagedAgent,
  requireAgentLight,
  startManagedAgent,
  waitForProcessExit,
  getAgentsLight,
  readViewerJson,
});


// ── Model Config ──────────────────────────────────────────────────────────────
// ── resolveContextLength extracted to server/routes/session-helpers.js ──
app.post('/protoclaw/shutdown', async (req, res) => {
  // Agent runtimes share the internal API token, but that token must not grant
  // host lifecycle control. Only same-origin user/desktop requests may ask the
  // service to close itself.
  if (resolveRequestAuth(req)?.kind === 'internal') {
    return res.status(403).json({ ok: false, error: 'Internal agent callers cannot shut down the service' });
  }
  if (!requestHasSameOrigin(req)) {
    return res.status(403).json({ ok: false, error: 'Same-origin request required' });
  }
  res.json({ ok: true });
  setTimeout(() => void shutdown(0), 200);
});

// ── Model Config / Speech / ASR / Agent Presets → server/routes/model-config.js ──
setupModelConfigRoutes(app, express);
setupOAuthCodexRoutes(app, express);
setupModelRelayRoutes(app, express);
setupProxyConfigRoutes(app, express);
setupWorkspaceSettingsRoutes(app, express, {
  // runtime 并发上限的现状投影（ADR-0027 修订二）：设置面板「当前 N」与
  // coder_shell 预检共用本端点；计数闭包在装配层组合（workspace-settings
  // 不依赖线程控制面）。
  countLiveRuntimesByAgent: () => countLiveRuntimesByAgentMap(),
  // 侧栏会话区写入预检（ADR-0050）：作者默认值从名册发现结果读取
  // （discoverAgents 已归一：'visible' | 'hidden' | null），未声明能力的
  // APP 由 workspace-settings 侧拒绝写入。名册走短 TTL 缓存，预检非热路径。
  readAgentSidebarSessionsDefault: async (agentId) => {
    const agents = await discoverAgents(AGENTS_ROOT);
    const agent = agents.find((item) => sanitizeSessionFragment(item.id) === sanitizeSessionFragment(String(agentId || '').trim()));
    return agent?.sidebarSessions === 'visible' || agent?.sidebarSessions === 'hidden'
      ? agent.sidebarSessions
      : null;
  },
});
setupToolStateRoutes(app);
setupFeatureCatalogRoutes(app);
setupFeatureStoreRoutes(app, express);
setupFeatureAssetRoutes(app);
setupFeatureUiPrefsRoutes(app, express);
setupFeatureRepositoryRoutes(app, express);
// 插件数据面挂载（ADR-0045 P2）：server 面随装配事实挂载到
// /protoclaw/plugin/<prefix>/*；导入/装配/禁用变化经 plugin-server-bus
// 自动重建（手动 remount 端点保留作调试入口）。
{
  const { mountPluginServerRoutes, remountPluginServerRoutes } = await import('./server/feature-runtime/plugin-server.js');
  const { onPluginServerDirty } = await import('./server/shared/plugin-server-bus.js');
  const mountResult = await mountPluginServerRoutes(app);
  if (mountResult.mounted.length > 0 || mountResult.warnings.length > 0) {
    console.log(`[plugin-server] 数据面挂载：${mountResult.mounted.map((m) => `${m.packageName}→/${m.prefix}`).join(', ') || '无'}${mountResult.warnings.length > 0 ? `（警告 ${mountResult.warnings.length} 条）` : ''}`);
  }
  // 自动重建：串行链防并发 remount 竞态（mountedRouteRegistry 无锁），
  // 失败不阻断链路后续通知，也不拖垮触发它的路由响应
  let remountChain = Promise.resolve();
  onPluginServerDirty((reason) => {
    remountChain = remountChain
      .then(() => remountPluginServerRoutes(app))
      .then((result) => {
        console.log(`[plugin-server] 装配/导入变更（${reason}）数据面已重建：${result.mounted.length} 个前缀`);
      })
      .catch((error) => {
        console.warn('[plugin-server] 数据面自动重建失败（下次变更重试）：', error?.message || error);
      });
  });
  app.post('/protoclaw/plugin/remount', async (_req, res, next) => {
    try {
      const result = await remountPluginServerRoutes(app);
      res.json({ ok: true, mounted: result.mounted, warnings: result.warnings });
    } catch (error) {
      next(error);
    }
  });
}
setupFlowRoutes(app, express, { readWorkspaceState, resolveAssemblyFeatureArchives });
setupUsageRoutes(app, express);
setupUISurfaceRoutes(app, express);

// ── Work Threads → server/thread-control/（coder 宿主已启用线程承接）──
// head runtime 就绪闸：head runtime 消失（进程退出 / server 重启清表）后，
// 既有投递触发点（append / succession / runtime-ready）全部依赖"runtime
// 会 ready"的事件，而进程死亡后不会再有该事件——指令只会永久滞留。
// commands 入箱前经此唤起 head runtime（复用 startManagedAgent 链路），
// runtime-ready 钩子随后自动补投；调用方无需知道"要先激活会话"。
// C2 重启自动恢复共用同一闸（commands 唤起与恢复拉起是同一条链路）。
const ensureHeadRuntime = async (agentId, sessionId) => {
  if (isManagedRuntimeRunning(getAgentRuntime(agentId, sessionId))) {
    return { ok: true };
  }
  const record = await requirePrebuiltSessionRecord(agentId, sessionId).catch(() => null);
  if (!record) {
    return {
      ok: false,
      code: 'head_session_missing',
      message: `head session ${sessionId} not found in session index`,
    };
  }
  await startManagedAgent(await requireAgentLight(agentId), sessionId);
  const ready = await waitForManagedRuntimeReady(agentId, 20000, sessionId);
  if (!ready) {
    return {
      ok: false,
      code: 'runtime_ready_timeout',
      message: `head runtime not READY after wake (session=${sessionId})`,
    };
  }
  return { ok: true };
};

// ADR-0047 阶段 5 换头身份采纳：successor 在 READY 门前拉起时不是 head，
// ADR-0063: pause new admission independently of persisted execution and delivery.
let coderJobExecutor = null;
let coderJobDelivery = null;
let coderJobLedger = null;
let coderJobDispatchIPC = null;
let coderJobDispatch = null;
const coderJobWorkspace = path.join(USER_DATA_ROOT, 'workspaces', 'coder');
// Admission can be paused independently of execution and delivery.
function connectedJobRuntime(agentId, sessionId) {
  const runtime = getAgentRuntime(agentId, sessionId);
  return isManagedRuntimeRunning(runtime) && runtime.process.connected === true && runtime.viewerAgentId ? runtime : null;
}
function assembleCoderJobExecutor() {
  const ledger = openCoderJobLedger(coderJobWorkspace);
  coderJobLedger = ledger;
  coderJobDispatch = createCoderJobDispatch({ ledger, core: threadControl.core, archive: threadControl.archive,
    deliver: threadId => threadIntegration.tryDeliver(threadId),
    isCurrentRuntime: runtime => connectedJobRuntime(runtime.agentId, runtime.selectedSessionId) === runtime,
    isAccepting: () => process.env.CLAW_CODER_JOB_ADMISSION_PAUSED !== '1',
    supportsTransport: async (_source, target) => {
      const record = await findPrebuiltSessionRecordShared('coder', target.headSessionId);
      const runtime = getAgentRuntime('coder', target.headSessionId);
      if (!record || record.archived) return false;
      if (record.metadata?.runtimeMode === 'container' || (isManagedRuntimeRunning(runtime) && runtime.process.__isContainerRuntime)) return 'container';
      return (record.metadata?.runtimeMode || 'standard') === 'standard';
    },
  });
  coderJobDispatchIPC = createCoderJobDispatchIPC({ dispatch: coderJobDispatch,
    resolveRuntime: sessionId => connectedJobRuntime('programming-helper', sessionId),
    resolveExecutor: sessionId => connectedJobRuntime('coder', sessionId),
    registerReport: (runtime, report) => coderJobExecutor.registerReport(runtime, report),
    onError: error => console.warn('[coder-job-dispatch]', error?.message || error),
  });
  coderJobDelivery = createCoderJobDelivery({ ledger, core: threadControl.core, archive: threadControl.archive,
    getRuntime: connectedJobRuntime,
    onError: (error, threadId) => console.warn(`[coder-job-delivery] ${threadId}:`, error?.message || error),
    onRetry: (threadId, jobId) => console.warn(`[coder-job-delivery] ${threadId}: notice channel unavailable for job ${jobId}; will retry`),
  });
  return createCoderJobExecutor({
    ledger,
    core: threadControl.core,
    archive: threadControl.archive,
    getRuntime: (sessionId) => connectedJobRuntime('coder', sessionId),
    wakeRuntime: (sessionId) => ensureHeadRuntime('coder', sessionId),
    onError: (error, threadId) => console.warn(`[coder-job] ${threadId}:`, error?.message || error),
  });
}

const adoptHeadIdentity = async (agentId, sessionId, { threadId, headGeneration } = {}) => {
  const runtime = getAgentRuntime(agentId, sessionId);
  if (!runtime || !isManagedRuntimeRunning(runtime)) {
    // No live registration needs rebinding (branch/import paths can anchor a
    // thread before the session runtime exists). The next spawn resolves the
    // committed thread and injects its identity in the normal startup path.
    return { ok: true, skipped: true };
  }
  // 冷启动竞态（新会话建线路径）：isManagedRuntimeRunning 在 spawn 后即为 true，
  // 但框架 adopt 契约要求 viewer 注册已激活——启动序列走到 withViewer 完成前到
  // 达的 adopt 会被拒绝（viewer registration inactive）。READY 是宿主侧 viewer
  // 激活信号，先等它再采纳；换头路径 runtime 已 READY，此等待 no-op。进程构造
  // 期崩溃等场景由 waitForManagedRuntimeReady 的退出快返路径兜住，不白等窗口。
  const ready = await waitForManagedRuntimeReady(agentId, 10000, sessionId);
  if (!ready) {
    return { ok: false, error: 'runtime not READY before adopt-thread-head' };
  }
  // 等待窗口内 runtime 可能被替换（崩溃重启）：按最新引用投递，旧引用 IPC 已死
  const liveRuntime = getAgentRuntime(agentId, sessionId) ?? runtime;
  const current = await threadControl.core.getThread(threadId);
  if (current?.headSessionId !== sessionId || threadControl.core.headGeneration(current) !== headGeneration
      || liveRuntime !== getAgentRuntime(agentId, sessionId) || !isManagedRuntimeRunning(liveRuntime)) {
    return { ok: false, error: 'thread head changed before runtime adoption' };
  }
  const stopBinding = manualStop.bind(liveRuntime, liveRuntime.stopBinding?.runtimeInstanceId, { threadId, headGeneration });
  liveRuntime.stopBinding = stopBinding;
  return requestRuntimeAck(liveRuntime, {
    type: 'adopt-thread-head',
    stopBinding,
    threadId,
    headGeneration,
    sessionId,
  }, 'adopt-thread-head-result', { timeoutMs: 5000 });
};
threadIntegration.setHeadIdentityAdopter(adoptHeadIdentity);

// ADR-0047 实施修订：换头证据补全的快照读取器——退役会话已落盘快照里的
// 消费事实在换头提交前并入证据（rotate 的持久化屏障保证读取时已落盘），
// 已进入上下文的忙时输入不再被误判未结清。loader 抛错 / 返回 null 时不
// 影响换头（augmentEvidenceWithRetiredSnapshot 收敛）。loadSessionSnapshot
// 读 getPrebuiltSessionFilePath 并解析，失败返回 null——换头入口复用同一
// 读取器（setupThreadRoutes 注入），证据口径同一。
threadIntegration.setRetiredSessionSnapshotLoader(loadSessionSnapshot);

// C2 重启自动恢复：未完成事实判定（pending 指令 / 看板 running 残留）
// → 拉起 +（后者）kind='resume' 空消息续跑。启动时挂接续收敛之后执行。
const ownsDurableCoderExecution = (thread) => Boolean(coderJobLedger && (
  thread.workspaceId === 'coder' && coderJobLedger.activeExecution(thread.threadId)
));
const coderJobHeadGate = {
  authorizeHeadCommit: (commit) => coderJobExecutor.authorizeHeadCommit(commit),
  sealRecipientHead: (commit) => coderJobDelivery.sealRecipientHead(commit),
  fenceRetiringHead: manualStop.fenceRetiringHead,
  abandonHeadCommit: (commit) => coderJobExecutor.abandonHeadCommit(commit),
};
threadIntegration.setCoderJobHandoff(coderJobHeadGate, ownsDurableCoderExecution);

const threadRestartResume = createThreadRestartResume({
  control: threadControl,
  hasPendingInput: manualStop.commandJournal.hasPending,
  suppressUnprovenResume: manualStop.suppressUnprovenResume,
  ensureHeadRuntime,
  submitUserTurn,
  ownsDurableExecution: ownsDurableCoderExecution,
});

setupThreadRoutes(app, express, {
  control: threadControl,
  lifecycle: threadLifecycle,
  resolveStopTarget: viewerId => inProcessViewerNotification(viewerId)?.stopTarget ?? null,

  // commands 端点的即时投递走 integration 的 consumer 消费面（退避 / 水位同源）
  tryDeliver: (threadId) => threadIntegration.tryDeliver(threadId),
  // 轮次终态事实订阅（ADR-0042 决策 4）：SSE 事实帧（thread.turn-*）由
  // thread-routes 落板后直接发布；此处接 OS 通知出口——非 IM 首订阅者，
  // 证明该事实面是通用线程能力。fire-and-forget（订阅方自捕获错误），
  // 不阻塞 runtime 的上报响应。
  onTurnTerminalFact: (fact) => {
    observeThreadTurnFact(fact, {
      requireAgent: requireAgentLight,
      // 会话粒度定位与标题（呈现素材）：fact 只带框架 sessionId，前端呈现
      // 器按 viewer runtime id 定位会话。进程内注册表解析，失败不阻塞投递。
      resolveRuntimeAgentId: (agentId, sessionId) => {
        const runtime = getAgentRuntime(agentId, sessionId)
          || listAgentRuntimes(agentId).find((rt) => isManagedRuntimeRunning(rt) && rt.selectedSessionId === sessionId)
          || null;
        return runtime?.viewerAgentId || null;
      },
      resolveSessionTitle: async (agentId, sessionId) => {
        const record = await findPrebuiltSessionRecordShared(agentId, sessionId);
        return cleanSessionText(record?.title) || null;
      },
    });
  },
  ensureHeadRuntime,
  adoptHeadIdentity,
  // 手动换头端点退役旧 head runtime（P1-5：旧 runtime 身份自洽，不停会在
  // 换头后继续 claim 其 Viewer 队列指令，事后执行已分类 unresolved 的项）
  stopManagedAgent,
  // ADR-0047 实施修订：手动换头端点与 applySessionSuccession 共用同一
  // 快照证据补全（augmentEvidenceWithRetiredSnapshot），证据口径同一。
  retiredSessionSnapshotLoader: loadSessionSnapshot,
  coderJobHandoff: coderJobHeadGate,
  appendCoderDispatch: input => coderJobDispatch.appendLegacy(input),
  coderCommandCounts: threadId => coderJobLedger.commandCounts(threadId),
  deliverCoderCommands: async (threadId) => {
    if (!coderJobLedger.commandCounts(threadId).pending) return null;
    // The ordinary Inbox can also contain ACP / Web commands. Drain it first;
    // a durable dispatch uses the same runtime and must wait for its own slot.
    const inbox = await threadIntegration.tryDeliver(threadId, { force: true });
    if (inbox.attempted) return inbox;
    return await coderJobExecutor.tick(threadId) ?? { attempted: 0, delivered: 0, reason: 'pending' };
  },
  rotationService: threadRotation,
  threadDelete,
  // head 会话 → 项目目录（PH 项目卡片 coder tab 的线程归属）；会话不存在时返回 null。
  // 线程列表逐线程调用（~百线程 × 5s/20s 轮询）：走共享只读索引查询，
  // 避免 structuredClone 数 MB 索引 × 线程数打满事件循环。
  resolveSessionOpenDirectory: async (agentId, sessionId) => {
    const record = await findPrebuiltSessionRecordShared(agentId, sessionId);
    return cleanSessionText(record?.openDirectory) || null;
  },
  // head 会话标题（侧栏线程条目跟随换代的真相源）：与目录解析同源的
  // 共享只读索引查询。
  resolveSessionTitle: async (agentId, sessionId) => {
    const record = await findPrebuiltSessionRecordShared(agentId, sessionId);
    return cleanSessionText(record?.title) || null;
  },
  // 列表端点批量变体（热路径）：一次共享索引读建 Map，替代逐线程两次
  // findPrebuiltSessionRecordShared。PH 线程化后列表有 1400+ 线程，逐线程
  // 路径每请求会产生近 3000 次 ensureDir + stat 与两次全表 Map 构建，
  // 是 GET /protoclaw/threads 秒级延迟的主要组成。返回 Map<sessionId, fields>。
  resolveHeadSessionFields: async (agentId, sessionIds) => {
    const index = await readSessionIndexShared(agentId);
    const recordsById = new Map(index.sessions.map((session) => [session.id, session]));
    const fields = new Map();
    for (const sessionId of sessionIds || []) {
      const wanted = cleanSessionText(sessionId);
      if (!wanted) continue;
      const record = recordsById.get(wanted) || null;
      fields.set(wanted, {
        openDirectory: cleanSessionText(record?.openDirectory) || null,
        projectId: cleanSessionText(record?.projectId),
        title: cleanSessionText(record?.title) || null,
      });
    }
    return fields;
  },
  // 代际元数据批量解析（ticket 050 历史存档面板）：共享只读索引一次读全
  // 部代，缺省字段收敛为 null（索引查不到的代只保留链事实）。
  resolveSessionChainMeta: async (agentId, sessionIds) => Promise.all(
    (sessionIds || []).map(async (sessionId) => {
      const record = await findPrebuiltSessionRecordShared(agentId, sessionId);
      if (!record) return null;
      return {
        sessionId,
        title: cleanSessionText(record.title) || null,
        updatedAt: cleanSessionText(record.updatedAt) || null,
        messageCount: Number.isFinite(Number(record.messageCount)) ? Number(record.messageCount) : null,
        archived: record.archived === true,
      };
    }),
  ),
});

// ── ACP 支撑路由（coder 原子创建 + 精确中断 + list/resume，ticket 018）──
setupAcpRoutes(app, express, {
  cancelPrompt: manualStop.cancelPrompt,
  requireAgentLight,
  createPrebuiltSession,
  deletePrebuiltSession,
  startManagedAgent,
  stopManagedAgent,
  waitForManagedRuntimeReady,
  threadIntegration,
  threadControl,
  threadDelete,
  requirePrebuiltSessionRecord,
  readSessionSnapshotForContinuity,
});

// ── Agentero 数据面（只读，ADR-0044 P6 对接样本）──

// ── Memo APP 对话事务（单活动线程 + 新建换代归档，ADR-0024 APP 业务状态）──
const memoAppController = setupMemoAppRoutes(app, express, {
  requireAgentLight,
  createPrebuiltSession,
  deletePrebuiltSession,
  startManagedAgent,
  stopManagedAgent,
  waitForManagedRuntimeReady,
  threadControl,
  threadIntegration,
  threadLifecycle,
  threadDelete,
});
// ── IM 接线员线程事务（ADR-0042：唯一接线员线程，memo 单对话事务同构）──
// 配置读写注入 im-workspace.config.json 的共享串行器，与线路模型同文件互斥。
const imOperatorController = setupIMOperatorThreadRoutes(app, express, {
  requireAgentLight,
  createPrebuiltSession,
  startManagedAgent,
  stopManagedAgent,
  waitForManagedRuntimeReady,
  threadControl,
  threadIntegration,
  threadLifecycle,
  threadDelete,
  readConfig: readProjectIMWorkspaceConfig,
  mutateConfig: withIMWorkspaceConfig,
  // ADR-0042 决策 6：换代时归档旧 receptionist 会话（只读保留，不换算线程）
  archiveLegacySession: (agentId, sessionId, archived) =>
    archivePrebuiltSession(agentId, sessionId, archived, { includeSessions: false }),
});
// runtime 就绪补投：succession 时刻 runtime 未就绪而保持 pending 的指令，
// 在 head runtime 真正 ready 时重试（设计 §5 的最后一个投递触发点）。
onRuntimeReady((agentId, sessionId) => {
  getThreadIntegration().handleRuntimeReady(agentId, sessionId);
});



app.post('/protoclaw/assembly_environment/create', express.json(), async (req, res, next) => {
  try {
    const agentId = sanitizeSessionFragment(String(req.body?.agentId || 'agent-creator').trim());
    const assemblyName = sanitizeSessionFragment(String(req.body?.assemblyName || '').trim());
    const force = req.body?.force === true;
    const selectedFeatures = uniqueStrings(Array.isArray(req.body?.selectedFeatures)
      ? req.body.selectedFeatures.map((value) => String(value || '').trim()).filter(Boolean)
      : parseListField(req.body?.selectedFeatures));
    if (!assemblyName || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(assemblyName)) {
      res.status(400).json({ error: 'Invalid assembly name' });
      return;
    }
    const envDir = getAssemblyWorkspaceDir(assemblyName);
    const existed = existsSync(envDir);
    if (existed && !force) {
      res.status(409).json({
        error: 'Assembly environment already exists',
        code: 'ASSEMBLY_ENV_EXISTS',
        directory: envDir,
        existed: true,
      });
      return;
    }
    await ensureAssemblyWorkspaceBase(envDir, assemblyName);
    const installResult = await ensureAssemblyWorkspaceDependencies(envDir, selectedFeatures);
    const currentState = await readWorkspaceState(agentId).catch(() => ({ forms: {}, openDirectory: '', updatedAt: null }));
    const assemblyForm = currentState?.forms?.['assembly-form'] || {};
    const assemblyConfigs = Array.isArray(currentState?.assemblyConfigs)
      ? currentState.assemblyConfigs.map((item) => {
          if (cleanSessionText(item?.id) !== assemblyName) {
            return item;
          }
          return {
            ...item,
            envDir,
            envConfiguredName: assemblyName,
            envConfiguredFeatures: selectedFeatures,
            envStatus: 'ready',
            envStatusMessage: existed ? 'Environment dependencies refreshed in the existing directory.' : 'Environment directory created and dependencies installed.',
            updatedAt: new Date().toISOString(),
          };
        })
      : [];
    await writeWorkspaceState(agentId, {
      forms: {
        ...currentState.forms,
        'assembly-form': {
          ...assemblyForm,
          assembly_name: assemblyName,
          env_created: '1',
          env_dir: envDir,
          env_configured_name: assemblyName,
          env_configured_features: selectedFeatures.join('\n'),
          env_status: 'ready',
          env_status_message: existed ? 'Environment dependencies refreshed in the existing directory.' : 'Environment directory created and dependencies installed.',
          target_dir: assemblyForm.target_dir || path.dirname(envDir),
        },
      },
      openDirectory: envDir,
      assemblyConfigs,
    });
    res.json({ directory: envDir, created: !existed, existed, installedPackages: installResult.installedPackages });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/assembly_runtime/start', express.json(), async (req, res, next) => {
  const _t0 = Date.now();
  try {
    const requestedSessionId = cleanSessionText(req.body?.sessionId);
    const requestedAgentId = normalizeClientAgentId(req.body?.agentId);
    if (!requestedAgentId) {
      return res.status(400).json({ error: 'agentId is required' });
    }
    const agent = await requirePrebuiltAgentForRuntime(requestedAgentId);
    console.log(`[PERF] /assembly_runtime/start BEGIN agentId=${agent.id} sessionId=${requestedSessionId || '(new)'}`);
    const session = requestedSessionId
      ? await activatePrebuiltSession(agent.id, requestedSessionId)
      : await createPrebuiltSession(agent.id, {
          formId: 'assembly-form',
          agentName: req.body?.agentName,
          openDirectory: req.body?.openDirectory,
          targetDir: req.body?.targetDir,
        });
    console.log(`[PERF] /assembly_runtime/start session ready (${Date.now() - _t0}ms)`);
    const wsState = await readWorkspaceState(agent.id).catch(() => ({ forms: {}, openDirectory: '', updatedAt: null }));
    await startAssemblyRuntime(session.id, agent.id, session, wsState);
    console.log(`[PERF] /assembly_runtime/start startAssemblyRuntime done (${Date.now() - _t0}ms)`);
    const connected = await waitForAssemblyRuntimeReady(session.id);
    console.log(`[PERF] /assembly_runtime/start waitForReady done (${Date.now() - _t0}ms)`);
    // 索引记录即响应面（ADR-0062 决策 2）：不再为回读而重扫会话文件。
    const latestSession = session;
    console.log(`[PERF] /assembly_runtime/start COMPLETE (${Date.now() - _t0}ms total)`);
    res.json({ session: latestSession, runtime: connected });
  } catch (error) {
    console.error(`[PERF] /assembly_runtime/start FAILED (${Date.now() - _t0}ms):`, error.message);
    next(error);
  }
});

app.post('/protoclaw/assembly_runtime/stop', express.json(), async (req, res, next) => {
  try {
    const sessionId = cleanSessionText(req.body?.sessionId);
    if (!sessionId) {
      res.status(400).json({ error: 'sessionId is required' });
      return;
    }
    res.json(await stopAssemblyRuntime(sessionId));
  } catch (error) {
    next(error);
  }
});


app.post('/protoclaw/ph_project/open', express.json(), async (req, res, next) => {
  try {
    const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId.trim() : 'programming-helper';
    if (!PH_STYLE_WORKSPACE_AGENT_IDS.has(agentId)) {
      return res.status(400).json({ error: `agentId is not supported for ph_project: ${agentId}` });
    }
    const rawDirectory = typeof req.body?.openDirectory === 'string' ? req.body.openDirectory.trim() : '';
    if (!rawDirectory) {
      return res.status(400).json({ error: 'openDirectory is required' });
    }
    // Resolve actual filesystem casing so display matches the real directory name.
    // On Windows the directory picker may return a lowercased path.
    const openDirectory = await resolvePhProjectDirectory(rawDirectory);
    const timestamp = new Date().toISOString();
    const state = await readWorkspaceState(agentId);
    // Add to phProjects if not already there
    const nextState = upsertWorkspacePhProject(state, { openDirectory }, timestamp);
    // Set as active project
    nextState.openDirectory = openDirectory;
    await writeWorkspaceState(agentId, nextState);
    res.json({ ok: true, state: nextState });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/ph_project/switch', express.json(), async (req, res, next) => {
  try {
    const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId.trim() : 'programming-helper';
    if (!PH_STYLE_WORKSPACE_AGENT_IDS.has(agentId)) {
      return res.status(400).json({ error: `agentId is not supported for ph_project: ${agentId}` });
    }
    const projectId = typeof req.body?.projectId === 'string' ? req.body.projectId.trim() : '';
    if (!projectId || !projectId.startsWith('dir:')) {
      return res.status(400).json({ error: 'Valid projectId (dir:...) is required' });
    }
    const rawDirectory = projectId.slice(4);
    const timestamp = new Date().toISOString();
    const state = await readWorkspaceState(agentId);
    // Prefer the stored openDirectory (preserves original casing) over the
    // ID-derived path (which is always lowercased).
    const stored = Array.isArray(state.phProjects)
      ? state.phProjects.find((p) => p?.id === projectId)
      : null;
    let openDirectory = stored?.openDirectory || rawDirectory;
    // Resolve actual filesystem casing for paths that were stored lowercased;
    // reject paths that no longer exist (the switch fallback is id-derived and
    // lowercased — never invent a project directory that is not on disk).
    openDirectory = await resolvePhProjectDirectory(openDirectory);
    // Ensure the project exists in phProjects
    const nextState = upsertWorkspacePhProject(state, { openDirectory }, timestamp);
    nextState.openDirectory = openDirectory;
    await writeWorkspaceState(agentId, nextState);
    res.json({ ok: true, state: nextState });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/ph_project/add', express.json(), async (req, res, next) => {
  try {
    const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId.trim() : 'programming-helper';
    if (!PH_STYLE_WORKSPACE_AGENT_IDS.has(agentId)) {
      return res.status(400).json({ error: `agentId is not supported for ph_project: ${agentId}` });
    }
    const rawDirectory = typeof req.body?.openDirectory === 'string' ? req.body.openDirectory.trim() : '';
    if (!rawDirectory) {
      return res.status(400).json({ error: 'openDirectory is required' });
    }
    const openDirectory = await resolvePhProjectDirectory(rawDirectory);
    const timestamp = new Date().toISOString();
    const state = await readWorkspaceState(agentId);
    const nextState = upsertWorkspacePhProject(state, { openDirectory }, timestamp);
    await writeWorkspaceState(agentId, nextState);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/ph_project/open_in_explorer', express.json(), async (req, res, next) => {
  try {
    const dirPath = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    if (!dirPath) {
      return res.status(400).json({ error: 'path is required' });
    }
    const { existsSync } = await import('fs');
    if (!existsSync(dirPath)) {
      return res.status(404).json({ error: 'Directory not found' });
    }
    const result = await openDirectoryInSystem(dirPath);
    if (!result.opened) {
      console.warn(`[server] open in explorer skipped: ${result.reason}`);
    }
    res.json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/prebuilt_project/delete', express.json(), async (req, res, next) => {
  const trace = createOperationTrace({
    operationId: req.body?.operationId,
    operation: 'delete_project',
    agentId: req.body?.agentId,
  });
  trace.mark('server_received');
  try {
    const agent = await requireAgentLight(req.body.agentId);
    if (typeof req.body.projectId !== 'string' || !req.body.projectId) {
      res.status(400).json({ error: 'projectId is required' });
      return;
    }

    const deleted = await deletePrebuiltProject(agent.id, req.body.projectId, {
      includeSessions: req.body.responseMode !== 'delta',
    });
    trace.mark('index_committed', { revision: deleted.revision, removedCount: deleted.deletedSessionIds.length });
    const runtimesToStop = listAgentRuntimes(agent.id).filter((runtime) => deleted.deletedSessionIds.includes(runtime?.selectedSessionId));
    let connected = null;

    if (runtimesToStop.length > 0) trace.mark('source_stop_requested', { runtimeCount: runtimesToStop.length });
    for (const runtime of runtimesToStop) {
      await stopManagedAgent(agent.id, runtime.selectedSessionId);
    }

    res.json({
      deleted,
      agent: connected,
      operationId: trace.operationId,
    });
    trace.mark('response_sent', { revision: deleted.revision });
  } catch (error) {
    trace.mark('failed', { errorCode: error?.code || 'delete_project_failed' });
    next(error);
  }
});


setupFsOperationsRoutes(app);
setupWorkspaceFileRoutes(app, { requireAgentLight });

setupGitRoutes(app, express);

setupWorkspaceCreatorRoutes(app, express);


// ── Server-side audio feedback for choice input requests ───────────────────

const _seenChoiceRequestIds = new Set();

/**
 * Play an audio file on the server machine via WPF MediaPlayer + Dispatcher.
 * Uses the same proven pattern as AudioFeedbackFeature._playSound to avoid
 * the MCI reliability issues (silent failures, codec/device registration gaps)
 * that plagued the previous play-sound.ps1 approach.
 *
 * Fire-and-forget (callback style) — does not block the response.
 */
function playSoundOnServer(soundFile) {
  const soundPath = path.join(__dirname, 'public', 'sounds', soundFile);
  const escapedPath = soundPath.replace(/'/g, "''");
  const psScript = [
    'Add-Type -AssemblyName PresentationCore',
    'Add-Type -AssemblyName WindowsBase',
    '$p = New-Object System.Windows.Media.MediaPlayer',
    '$frame = New-Object System.Windows.Threading.DispatcherFrame',
    '$timer = New-Object System.Windows.Threading.DispatcherTimer',
    '$timer.Interval = [TimeSpan]::FromMilliseconds(5000)',
    '$timer.Add_Tick({ $frame.Continue = $false })',
    '$p.Add_MediaOpened({ $frame.Continue = $false })',
    "$p.Open('" + escapedPath + "')",
    '$timer.Start()',
    '[System.Windows.Threading.Dispatcher]::PushFrame($frame)',
    '$timer.Stop()',
    '$p.Volume = 1.0',
    '$p.Play()',
    '$dur = 2',
    'try { if ($p.NaturalDuration.HasTimeSpan) { $dur = $p.NaturalDuration.TimeSpan.TotalSeconds } } catch {}',
    'Start-Sleep -Seconds ([math]::Ceiling([math]::Max($dur, 0.5)))',
    '$p.Stop()',
    '$p.Close()',
  ].join('; ');

  execFile('powershell', ['-NoProfile', '-Command', psScript], {
    timeout: 15000,
    windowsHide: true,
  }, (err) => {
    if (err) console.error('[choice-bell] Playback failed:', err.message);
  });
}

/**
 * Global choice-request alerts: scan ALL connected agents for pending
 * choice-type input requests (not just the currently focused one).
 * Plays a terminal bell for any newly seen requests and returns the
 * full list of active choice alerts so the frontend can show toasts.
 */
// Global collection query: scans all connected Viewer runtimes; it is not a
// focused-Agent read and must not be narrowed by page state.
app.get('/protoclaw/choice_alerts', async (_req, res, next) => {
  try {
    const agentsRes = await fetch(`${VIEWER_ORIGIN}/api/agents`);
    if (!agentsRes.ok) {
      res.json({ alerts: [] });
      return;
    }
    const agentsData = await agentsRes.json();
    const agents = Array.isArray(agentsData?.agents) ? agentsData.agents : [];
    const connected = agents.filter((a) => a.connected !== false);

    const alerts = [];
    await Promise.all(connected.map(async (agent) => {
      try {
        const reqRes = await fetch(
          `${VIEWER_ORIGIN}/api/agents/${encodeURIComponent(agent.id)}/input-requests`
        );
        if (!reqRes.ok) return;
        const requests = await reqRes.json();
        if (!Array.isArray(requests)) return;
        for (const r of requests) {
          const isChoice = r && r.mode === 'choices'
            && Array.isArray(r.questions) && r.questions.length > 0
            && typeof r.requestId === 'string';
          if (isChoice) {
            alerts.push({
              requestId: r.requestId,
              agentId: agent.id,
              agentName: agent.name || agent.id,
            });
          }
        }
      } catch { /* skip individual agent errors */ }
    }));

    // Play terminal bell for newly discovered choice requests
    for (const alert of alerts) {
      if (!_seenChoiceRequestIds.has(alert.requestId)) {
        if (_seenChoiceRequestIds.size > 500) _seenChoiceRequestIds.clear();
        _seenChoiceRequestIds.add(alert.requestId);
        playSoundOnServer('terminal-bell.mp3');
        break; // one bell per cycle
      }
    }

    res.json({ alerts });
  } catch (err) {
    next(err);
  }
});

// ViewerWorker 代理：API 接口 + /res/ 资源读取协议资产（URL 由 worker 从注册事实生成）
// + /r/<connId>/ 远程静态资产前缀路由（proxy.js 内解析转发）
app.get(/^\/(api|res|r)(\/.*)?$/, (req, res, next) => {
  proxyToViewer(req, res).catch(next);
});

app.post('/api/agents/:agentId/input', (req, res, next) => {
  proxyToViewer(req, res).catch(next);
});

// 用户输入统一网关：线程交接窗口（coder 宿主）转入 Thread Inbox 暂存，
// 其余原样直投 viewer（含排队语义）。所有输入源（聊天框 / 语音 / 交互
// 面板 / 未来 IM 路由）的 user-turn 投递必经此点。
// body 必须在此解析：本文件无全局 express.json()，漏挂会让 req.body 恒为
// undefined（text 归一为空串）——直投路径报 text must be a non-empty string，
// 交接路径误报 image-only。
app.post('/api/agents/:agentId/user-turn', express.json(), async (req, res, next) => {
  try {
    const metadata = readOperationMetadata(req);
    const key = req.body?.idempotencyKey ?? req.query?.idempotencyKey ?? req.headers['x-idempotency-key'];
    const { sessionId } = req.body ?? {};
    if (key !== undefined && (typeof key !== 'string' || !key.trim() || key.trim().length > 256)) {
      return res.status(400).json(buildLocalFailureResponse({ status: 400, code: 'invalid_input', message: 'Invalid input idempotency key' }));
    }
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256)) {
      return res.status(400).json(buildLocalFailureResponse({ status: 400, code: 'invalid_input', message: 'Invalid target session' }));
    }
    const result = await deliverUserInput({
      viewerAgentId: req.params.agentId,
      sessionId,
      text: typeof req.body?.text === 'string' ? req.body.text : '',
      images: Array.isArray(req.body?.images) ? req.body.images : undefined,
      source: typeof req.body?.source === 'string' ? req.body.source : undefined,
      sourceRef: typeof req.body?.sourceRef === 'string' ? req.body.sourceRef : undefined,
      ...(Array.isArray(req.body?.capabilityActivations)
        ? { capabilityActivations: req.body.capabilityActivations.filter((a) => typeof a === 'string') }
        : {}),
      // 随消息流动的自由元数据（user-turn 契约的 metadata 字段），与上面的
      // metadata（操作元数据）无关：框架只透传不解释
      ...(req.body?.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata)
        ? { turnMetadata: req.body.metadata }
        : {}),
      ...metadata,
    });
    res.json({ ...result, ...metadata, operationId: metadata.operationId || null });
  } catch (err) {
    const failure = buildLocalFailureResponse(err, readOperationMetadata(req));
    res.status(err?.status || 502).json({ ...failure, ...(err?.inputId ? { inputId: err.inputId } : {}) });
  }
});

app.get('/api/agents/:agentId/queued-inputs', (req, res, next) => {
  proxyToViewer(req, res).catch(next);
});

app.post('/api/agents/:agentId/manual-stop', (req, res, next) => {
  if (req.params.agentId.startsWith('remote:')) return proxyToViewer(req, res).catch(next);
  return next();
}, express.json({ limit: '16kb' }), (req, res, next) => {
  const { operationId, target, query = false, turnOnly = false } = req.body ?? {};
  if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 512
      || typeof target?.turnId !== 'string' || !target.turnId.trim() || target.turnId.length > 512) {
    return res.status(400).json({ ok: false, code: 'invalid_stop_request' });
  }
  try {
    const viewerId = req.params.agentId;
    const receipt = query ? manualStop.read(viewerId, operationId, target)
      : manualStop.submit(viewerId, operationId, target, turnOnly === true ? 'turn-only' : 'manual');
    if (!receipt) return res.status(404).json({ ok: false, code: 'stop_target_or_receipt_not_found' });
    return res.json({ ok: true, receipt });
  } catch (error) {
    if (error.code === 'stop_operation_conflict') return res.status(409).json({ ok: false, code: error.code });
    return next(error);
  }
});

app.get('/api/agents/:agentId/running', (req, res, next) => {
  proxyToViewer(req, res).catch(next);
});

app.delete('/api/agents/:agentId', (req, res, next) => {
  proxyToViewer(req, res).catch(next);
});

// ── Image attachment storage ───────────────────────────────────────
// Host-scoped global resource: images are persisted under the local user data
// root and never selected by page focus or an Agent identity. Remote-namespace
// uploads are forwarded to the remote host's own store (routes/images.js).
setupImageRoutes(app, { imagesDir: path.join(USER_DATA_ROOT, 'images') });

app.get('/protoclaw/remote_claw/config', async (_req, res) => {
  const config = await readRemoteClawConfig();
  res.json({
    ok: true,
    config: sanitizeRemoteClawConfig(config),
    runtime: {
      enabled: remoteClawConnector?.enabled === true,
      appOrigin: APP_ORIGIN,
      lanUrls: getLanRelayCandidates(config.relayUrl),
    },
  });
});

app.get('/protoclaw/remote_claw/devices', async (_req, res, next) => {
  try {
    const config = await readRemoteClawConfig();
    if (!config?.relayUrl || !config?.connectorToken) return res.json({ ok: true, devices: [] });
    const data = await relayGet(config.relayUrl, '/api/devices', config.connectorToken);
    res.json({ ok: true, devices: data.devices || [] });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/remote_claw/connect', express.json(), async (req, res, next) => {
  try {
    const relayUrl = cleanRemoteUrl(req.body?.relayUrl);
    if (!relayUrl) return res.status(400).json({ ok: false, error: 'relayUrl is required' });
    const workspaceName = String(req.body?.workspaceName || 'AgentDevClaw').trim() || 'AgentDevClaw';
    const currentConfig = await readRemoteClawConfig();
    const installationId = String(currentConfig?.installationId || `claw_${randomUUID()}`);
    if (currentConfig?.connectorToken && cleanRemoteUrl(currentConfig.relayUrl) === relayUrl) {
      const config = { ...currentConfig, enabled: true, workspaceName, installationId };
      await writeRemoteClawConfig(config);
      restartRemoteClawConnector();
      return res.json({ ok: true, config: sanitizeRemoteClawConfig(config), reusedDevice: true });
    }
    const registerResp = await relayPost(relayUrl, '/api/devices/register', null, {
      schemaVersion: 1,
      type: 'connector',
      name: workspaceName,
      installationId,
    });
    const connectorToken = registerResp?.deviceToken;
    if (!connectorToken) return res.status(502).json({ ok: false, error: 'relay did not return connector token' });
    const config = {
      enabled: true,
      relayUrl,
      connectorToken,
      installationId,
      workspaceName,
      heartbeatMs: positiveInt(req.body?.heartbeatMs, 15_000),
      snapshotMs: positiveInt(req.body?.snapshotMs, 5_000),
      commandMs: positiveInt(req.body?.commandMs, 2_000),
    };
    await writeRemoteClawConfig(config);
    restartRemoteClawConnector();
    res.json({ ok: true, config: sanitizeRemoteClawConfig(config), deviceId: registerResp.deviceId, userId: registerResp.userId });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/remote_claw/pairing', express.json(), async (req, res, next) => {
  try {
    const config = await readRemoteClawConfig();
    if (!config?.enabled || !config?.relayUrl || !config?.connectorToken) {
      return res.status(400).json({ ok: false, error: 'Remote Claw is not connected' });
    }
    const mobileRelayUrl = cleanRemoteUrl(req.body?.mobileRelayUrl) || pickMobileRelayUrl(config.relayUrl);
    const data = await relayPost(config.relayUrl, '/api/pairings', config.connectorToken, {
      schemaVersion: 1,
      relayUrl: config.relayUrl,
      mobileRelayUrl,
      workspaceName: config.workspaceName || 'AgentDevClaw',
      name: `Connect ${os.hostname()} phone`,
    });
    res.json({ ok: true, pairing: data, mobileRelayUrl });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/remote_claw/disconnect', express.json(), async (_req, res, next) => {
  try {
    const config = await readRemoteClawConfig();
    await writeRemoteClawConfig({ ...config, enabled: false });
    restartRemoteClawConnector();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.delete('/protoclaw/remote_claw/registration', async (_req, res, next) => {
  try {
    const config = await readRemoteClawConfig();
    if (config?.relayUrl && config?.connectorToken) {
      await relayDelete(config.relayUrl, '/api/me', config.connectorToken);
    }
    await writeRemoteClawConfig({ enabled: false, installationId: config?.installationId || `claw_${randomUUID()}` });
    restartRemoteClawConnector();
    res.json({ ok: true, removed: true });
  } catch (error) {
    next(error);
  }
});

// ── ADR-0008 远程连接：工作空间目录聚合（R1-05）──
const connectionStore = createConnectionStore();
setProxyConnectionLookup(connectionStore);
// 远程开启单密码访问保护时，握手与转发经该会话表自动登录（凭据见连接配置
// 的 auth 字段）；未配置密码的连接不受影响。
const remoteAuthSessions = createRemoteAuthSessions();
setProxyRemoteAuthSessions(remoteAuthSessions);
const connectionHealth = createConnectionHealth({ tunnelManager, authSessions: remoteAuthSessions });
connectionHealth.start();

// 密码不出服务进程：连接管理 API 只回传 configured 形态，明文仅用于出站登录。
function redactConnectionAuth(connection) {
  return {
    ...connection,
    auth: connection?.auth?.password ? { configured: true } : null,
  };
}

// 健康探测与托管隧道共用同一份连接真值：幂等 diff 同步，增删改 / enable
// 开关即时生效（managed 隧道随 enabled 自动起停，R1-02 生命周期接线）。
async function syncRemoteConnectionInfrastructure(connections) {
  connectionHealth.syncConnections(connections);
  await tunnelManager.syncConnections(connections);
}

void connectionStore.load()
  .then((connections) => syncRemoteConnectionInfrastructure(connections))
  .catch((error) => {
    console.warn('[remote-connections] 初始化失败，remote_catalog 将返回空列表：', error?.message || error);
  });

const remoteCatalogAggregator = createCatalogAggregator({
  remoteFetch: (connection, url, init) => remoteAuthSessions.fetchWithAuth(connection, url, init),
  listConnections: async () => {
    await connectionStore.ensureLoaded();
    const connections = connectionStore.listConnections();
    await syncRemoteConnectionInfrastructure(connections);
    return connections;
  },
  getStatus: (connectionId) => connectionHealth.getStatus(connectionId),
  // 短 TTL 快照：get_connected_agents 高频轮询读取目录支撑投影条目合成，
  // 不放大远程拉取；前端 remote_catalog 拉取（4s 节流）基本命中重拉边界，
  // 新鲜度无感知差异。
  snapshotTtlMs: 3000,
});

app.get('/protoclaw/remote_catalog', async (_req, res, next) => {
  try {
    res.json(await remoteCatalogAggregator.aggregate());
  } catch (error) {
    next(error);
  }
});

// ── ADR-0008 远程连接管理 API（R1-07 连接管理 UI 的宿主端点）──
// 校验与持久化在 ConnectionStore（R1-01 schema），本层只做薄壳；
// 写路径同步健康探测与隧道生命周期，全部不重启生效。

function sendRemoteConnectionFailure(res, req, error, fallbackStatus = 500) {
  const status = error instanceof ConnectionConfigError ? 400 : fallbackStatus;
  res.status(status).json(buildLocalFailureResponse(error, readOperationMetadata(req)));
}

app.get('/protoclaw/remote_connections', async (_req, res, next) => {
  try {
    await connectionStore.ensureLoaded();
    const connections = connectionStore.listConnections();
    await syncRemoteConnectionInfrastructure(connections);
    const tunnels = {};
    for (const status of tunnelManager.listStatuses()) {
      tunnels[status.id] = status;
    }
    res.json({
      ok: true,
      connections: connections.map(redactConnectionAuth),
      statuses: connectionHealth.listStatuses(),
      tunnels,
    });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/remote_connections', express.json(), async (req, res, next) => {
  try {
    const connection = await connectionStore.upsertConnection(req.body || {});
    await syncRemoteConnectionInfrastructure(connectionStore.listConnections());
    remoteCatalogAggregator.invalidate();
    res.json({ ok: true, connection: redactConnectionAuth(connection) });
  } catch (error) {
    if (error instanceof ConnectionConfigError) {
      sendRemoteConnectionFailure(res, req, error, 400);
      return;
    }
    next(error);
  }
});

app.delete('/protoclaw/remote_connections/:id', async (req, res, next) => {
  try {
    const removed = await connectionStore.deleteConnection(req.params.id);
    remoteAuthSessions.forget(removed.id);
    await syncRemoteConnectionInfrastructure(connectionStore.listConnections());
    remoteCatalogAggregator.invalidate();
    res.json({ ok: true, removed });
  } catch (error) {
    if (error instanceof ConnectionConfigError) {
      sendRemoteConnectionFailure(res, req, error, 404);
      return;
    }
    next(error);
  }
});

app.post('/protoclaw/remote_connections/:id/handshake', async (req, res, next) => {
  try {
    await connectionStore.ensureLoaded();
    if (!connectionStore.getConnection(req.params.id)) {
      res.status(404).json({ ok: false, error: '未找到远程连接' });
      return;
    }
    const status = await connectionHealth.runHandshake(req.params.id);
    remoteCatalogAggregator.invalidate();
    res.json({ ok: true, status });
  } catch (error) {
    next(error);
  }
});

// no-cache（而非 no-store）：仍强制每次使用前协商，ETag 未变返回 304，
// 杜绝陈旧内容的同时避免每次刷新全量重拉静态资源。
const staticCacheHeaders = {
  setHeaders(res, filePath) {
    if (/\.(?:html|css|js)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
};
// /vendor 白名单：仅暴露前端实际引用的包目录（精确到子目录，避免整包
// 的 README/bin/package.json 一并可读），防止整个 node_modules 未登录可读。
// 例外：cdn-assets 与 github-markdown-css 本身是纯前端资产包（根目录即
// css/js 资产），挂包根。前端新增 vendor 引用时在此同步登记。
const vendorMounts = {
  '/vendor/marked/lib': 'marked/lib',
  '/vendor/hljs': '@highlightjs/cdn-assets',
  '/vendor/github-markdown-css': 'github-markdown-css',
  '/vendor/katex/dist': 'katex/dist',
  '/vendor/diff2html/bundles': 'diff2html/bundles',
};
for (const [urlPath, packagePath] of Object.entries(vendorMounts)) {
  app.use(urlPath, express.static(path.join(__dirname, 'node_modules', packagePath), staticCacheHeaders));
}
// 首屏 modulepreload 注入（首屏加载专项）：按实时 import 图预取整张首屏模块图，
// 消掉“逐层发现”的瀑布。只在根路径与 /index.html 生效；禁用（CLAW_MODULEPRELOAD=0）
// 或生成失败时静默回落 express.static 直出——preload 只是提示，落空不影响页面行为。
const firstPaintIndex = createFirstPaintIndexRenderer({
  publicDir: path.join(__dirname, 'public'),
  enabled: process.env.CLAW_MODULEPRELOAD !== '0',
});
app.get(['/', '/index.html'], (req, res, next) => {
  let html = null;
  try {
    html = firstPaintIndex.render();
  } catch (error) {
    log('modulepreload 注入失败，回落静态直出：', error?.message || error);
  }
  if (!html) {
    next();
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(html);
});
app.use(express.static(path.join(__dirname, 'public'), staticCacheHeaders));

app.use((error, req, res, _next) => {
  // Local failures expose a stable machine contract while retaining `error` for
  // existing clients. The server never retries or queues an uncertain write.
  const status = error.statusCode || error.status || 500;
  res.status(status).json(buildLocalFailureResponse(error, readOperationMetadata(req)));
});

async function readRemoteClawConfig() {
  try {
    return await readJsonSafe(REMOTE_CLAW_CONFIG_FILE, {});
  } catch {
    return {};
  }
}

async function writeRemoteClawConfig(config) {
  await ensureDir(path.dirname(REMOTE_CLAW_CONFIG_FILE));
  await fs.writeFile(REMOTE_CLAW_CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function sanitizeRemoteClawConfig(config = {}) {
  return {
    enabled: config.enabled === true,
    relayUrl: config.relayUrl || '',
    workspaceName: config.workspaceName || 'AgentDevClaw',
    hasConnectorToken: Boolean(config.connectorToken),
    heartbeatMs: config.heartbeatMs || 15_000,
    snapshotMs: config.snapshotMs || 5_000,
    commandMs: config.commandMs || 2_000,
  };
}

function restartRemoteClawConnector() {
  remoteClawConnector?.stop?.();
  remoteClawConnector = remoteClawContext ? startEmbeddedRemoteClawConnector(remoteClawContext) : null;
}

async function relayPost(relayUrl, pathname, token, body) {
  const response = await fetch(`${cleanRemoteUrl(relayUrl)}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body || {}),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.ok === false) {
    const message = json?.error?.message || json?.error || `Relay HTTP ${response.status}`;
    const error = new Error(message);
    error.statusCode = response.ok ? 502 : response.status;
    throw error;
  }
  return json.data || json;
}

async function relayGet(relayUrl, pathname, token) {
  const response = await fetch(`${cleanRemoteUrl(relayUrl)}${pathname}`, {
    headers: { 'Authorization': `Bearer ${token}`, 'X-Remote-Claw-Protocol': '1' },
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.ok === false) throw new Error(json?.error?.message || json?.error || `Relay HTTP ${response.status}`);
  return json.data || json;
}

async function relayDelete(relayUrl, pathname, token) {
  const response = await fetch(`${cleanRemoteUrl(relayUrl)}${pathname}`, {
    method: 'DELETE',
    headers: {
      'Authorization': `Bearer ${token}`,
      'X-Remote-Claw-Protocol': '1',
    },
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.ok === false) throw new Error(json?.error?.message || json?.error || `Relay HTTP ${response.status}`);
  return json.data || json;
}

function cleanRemoteUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getLanRelayCandidates(relayUrl) {
  const cleaned = cleanRemoteUrl(relayUrl);
  const candidates = [];
  if (cleaned && !/\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(cleaned)) candidates.push(cleaned);
  let parsed = null;
  try { parsed = cleaned ? new URL(cleaned) : null; } catch { parsed = null; }
  const port = parsed?.port || (parsed?.protocol === 'https:' ? '443' : '8080');
  const protocol = parsed?.protocol || 'http:';
  for (const [interfaceName, iface] of Object.entries(os.networkInterfaces())) {
    if (/docker|vethernet|wsl|vmware|virtualbox|loopback/i.test(interfaceName)) continue;
    for (const addr of iface || []) {
      if (addr.family !== 'IPv4' || addr.internal || /^169\.254\./.test(addr.address)) continue;
      candidates.push(`${protocol}//${addr.address}${port ? `:${port}` : ''}`);
    }
  }
  return [...new Set(candidates)];
}

function pickMobileRelayUrl(relayUrl) {
  const candidates = getLanRelayCandidates(relayUrl);
  return candidates.find((url) => !/\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(url)) || candidates[0] || relayUrl;
}

async function shutdown(exitCode = 0) {
  try {
    await serviceLifecycle.shutdown(async () => {
      // OOM 取证采样收尾：落最后一行（有序停机标记）并停表，排空写队列
      memorySampler.record();
      await memorySampler.stop();
      remoteClawConnector?.stop?.();
      connectionHealth.stop();
      await Promise.all([
        tunnelManager.stopAll(),
        getGatewayManager().dispose(),
      ]);

      // Stop accepting requests and close long-lived streams before terminating runtimes.
      sseEvents.closeAll();

      // 先送走自己人，再关外门：runtime 的轮询/桥接连接是活跃长连接，若排在
      // httpServer.close 之后清理，close 会死等这些连接自然断开，而断开又依赖
      // runtime 被 kill——循环等待（实测复现：POST /protoclaw/shutdown 后主端口
      // 停听但进程不死，ViewerWorker 端口持续占用）。
      const runtimes = [...managedAgents.values(), ...assemblyRuntimeProcesses.values()];
      const children = runtimes.map((runtime) => runtime.process)
        .filter((child, index, all) => isChildProcessRunning(child) && all.indexOf(child) === index);
      for (const runtime of runtimes) {
        if (isChildProcessRunning(runtime.process)) {
          // 整个宿主关闭不等于用户停止对话：保留 board=running，让下次启动
          // 的 threadRestartResume 能识别中断轮次并继续恢复。
          markRuntimeForHostShutdown(runtime);
        }
      }
      for (const child of children) child.kill('SIGTERM');
      await Promise.all(children.map(async (child) => {
        await waitForProcessExit(child);
        if (isChildProcessRunning(child)) child.kill('SIGKILL');
      }));

      if (httpServer?.listening) {
        // SSE 已收口、runtime 已终结，剩余活跃连接只剩外部客户端的挂起请求与
        // keep-alive：空闲者即刻收口，在途请求给短收尾窗口，超时强断——close()
        // 的完成不再依赖任何外部连接的自觉。
        httpServer.closeIdleConnections?.();
        await new Promise((resolve) => {
          const forceTimer = setTimeout(() => httpServer.closeAllConnections?.(), HTTP_CLOSE_GRACE_MS);
          httpServer.close(() => {
            clearTimeout(forceTimer);
            resolve();
          });
        });
      }

      await viewerWorker.stop();
      manualStop.close();
    });
  } catch (error) {
    console.error('[server] shutdown cleanup failed:', error);
    exitCode ||= 1;
  }
  process.exit(exitCode);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

/**
 * 启动分段计时（纯观测）。时基取 performance.now()：Node 中它相对进程启动，
 * 因此记录到的偏移就是「从进程启动算起」的偏移。入口偏移在构造时就地取一次
 * （本函数被 main() 开头调用，等价于模块加载完成、入口开始时的偏移），各阶段
 * 由 markPhase() 记录开始偏移与耗时，就绪时汇总输出一行 JSON。
 *
 * 契约：只读时间，不改变启动顺序 / 并发 / 错误处理 / 返回值——record 不包
 * try/catch，阶段内的异常照原样抛出。
 */
function createStartupTimer() {
  const round = (ms) => Math.round(ms * 10) / 10;
  // 入口点：main() 一开始就取，等于「模块加载完成、入口开始」时的偏移。
  const entryMs = performance.now();
  const phases = [];
  return {
    now: () => performance.now(),
    record(name, startedAt) {
      phases.push({ name, startMs: round(startedAt), durationMs: round(performance.now() - startedAt) });
    },
    summary() {
      return { entryMs: round(entryMs), readyMs: round(performance.now()), phases };
    },
  };
}

async function main() {
  const startup = createStartupTimer();
  let phaseStart = startup.now();
  // 结束当前阶段并开启下一段：名称需能对回下方代码位置。
  const markPhase = (name) => {
    startup.record(name, phaseStart);
    phaseStart = startup.now();
  };

  // 启动前只检查端口。已有 listener 时明确报冲突并停止启动；当前实例
  // 无权判断对方归属，更不能请求对方关机或终止其进程树。
  await ensureAppPortAvailable({ port: APP_PORT });

  // Establish the outbound proxy before any startup hook, Viewer initialization,
  // or runtime recovery can spawn a child. applyProxy() mutates process.env for
  // child inheritance and installs the server's global Undici dispatcher; leaving
  // it until the end of startup creates a race where a runtime is born without
  // HTTPS_PROXY and then keeps making direct external calls for its lifetime.
  applyProxy();

  // Move legacy app settings before any runtime or route can read the new paths.
  try {
    const migration = await migrateLegacyAppConfig({ legacyRoot: PROJECT_ROOT, userDataRoot: USER_DATA_ROOT });
    for (const label of migration.migrated) {
      log('server', `Migrated legacy app config: ${label}`);
    }
    for (const label of migration.skipped) {
      log('server', `Kept existing user app config: ${label}`);
    }
    for (const { label, error } of migration.errors) {
      log('server', `Failed to migrate legacy app config ${label}: ${error.message}`, 'warn');
    }
  } catch (err) {
    log('server', `Legacy app config migration failed: ${err.message}`, 'warn');
  }

  await viewerWorker.start();

  // 端口检查、出站代理落地、旧配置搬移与 ViewerWorker 启动合并为一段：
  // 它们是「进程能开始提供任何服务」之前的准备动作。
  markPhase('port-and-viewer-worker');

  // Initialize user-owned settings from the immutable application template.
  try {
    await ensureDir(APP_CONFIG_ROOT);
    if (!existsSync(MODEL_CONFIG_PATH)) {
      const example = await readJsonSafe(DEFAULT_MODEL_CONFIG_TEMPLATE_PATH, null);
      await writeModelConfig(example || { defaultModel: {}, agent: {} });
      log('server', `Created ${MODEL_CONFIG_PATH} from template`);
    }
    if (!existsSync(MODEL_PRESETS_PATH)) {
      await writeModelPresetsFile({ providers: [], presets: [] });
      log('server', `Created ${MODEL_PRESETS_PATH}`);
    }
  } catch (err) {
    log('server', `config init failed: ${err.message}`, 'warn');
  }
  markPhase('config-init');

  // coder 身份投影退役搬移（ADR-0025，幂等 + fail-hard）：coder 侧全部
  // 现存数据一次性遗弃搬移，任何一步失败拒绝启动（回滚以遗弃目录为基础
  // 人工整体还原）。
  await runCoderIdentityRetirement();
  coderJobExecutor = assembleCoderJobExecutor();
  markPhase('coder-identity-retirement');

  // coder 工作空间 feature 预设一次性出厂预填（agent.json 不存在时写入，
  // 已存在不动——用户配置优先）。失败告警不阻断启动。
  try {
    const result = ensureCoderFeaturePresets();
    if (result.created) log('server', `coder feature presets initialized: ${result.layerPath}`);
  } catch (err) {
    console.warn('[coder-presets] init failed:', err.message);
  }

  // 上下文守卫存量配置迁移（ADR-0040 决策 8，幂等）：层文件旧键 contextGuard
  // 并入 context-guard、旧布尔 enabled 丢弃。失败只告警、下次启动重试。
  try {
    const result = await runContextGuardConfigMigration();
    if (result.migrated > 0) {
      log('server', `context-guard config migrated: ${result.migrated} file(s), backup ${result.backupDir}`);
    }
    for (const entry of result.files.filter((item) => item.action === 'skip')) {
      log('server', `context-guard config not migrated (needs manual handling): ${entry.path} — ${entry.reason}`, 'warn');
    }
  } catch (err) {
    log('server', `context-guard config migration failed: ${err.message}`, 'warn');
  }

  // Agent Studio「项目 → feature」模型迁移（ADR-0022，幂等）：注册表 + 会话
  // 重绑定 + 删 projects.json。失败只告警，不阻断启动。
  try {
    await runStudioFeatureMigration();
  } catch (err) {
    console.warn('[studio-migration] startup migration failed:', err.message);
  }

  // Codex OAuth 存量槽位名迁移（'OpenAI Auth' → codex-account-N，幂等）：
  // token 文件 + 账号簿 + model-config 引用一致换名。失败只告警，下次启动重试。
  try {
    const result = await migrateLegacyCodexSlotName();
    if (!result.skipped) {
      log('server', `codex slot migrated: OpenAI Auth -> ${result.newName}${result.tokenRenamed === false ? ' (book only)' : ''}`);
    }
  } catch (err) {
    console.warn('[codex-slot-migration] startup migration failed:', err.message);
  }

  // 编程小助手旧 Session 血缘迁移（ADR-0032）：干净链自动建线，歧义分量
  // 保持原样跳过；失败只告警、不阻断服务启动，计划与备份保留供下次恢复。
  try {
    const result = await runPhLegacyThreadMigration();
    if (!result.skipped) console.log('[ph-thread-migration] completed:', result.summary);
  } catch (err) {
    console.warn('[ph-thread-migration] startup migration failed:', err.message);
  }

  // v2 归档补记（ADR-0032「已归档 = 线程归档」）：v1 建线时 head 已归档的
  // 线程补写归档索引；失败只告警不阻断（与 v1 同模式）。
  try {
    const result = await runPhThreadArchiveBackfill();
    if (!result.skipped) console.log('[ph-thread-archive-backfill] completed:', result.summary);
  } catch (err) {
    console.warn('[ph-thread-archive-backfill] startup migration failed:', err.message);
  }

  // 会话索引 SQLite 化启动自迁移（ADR-0036）：把遗留 index.json 收敛为
  // index.db + index.migrated.json 留档。单工作空间失败告警不阻断（保持
  // JSON 原状，访问时兜底重试）。置于裸读 index.json 的历史迁移（coder
  // 退役 / PH 血缘建线）之后、一切索引 API 消费者之前。
  try {
    const migratedIndexes = migrateAllPrebuiltSessionIndexes();
    if (migratedIndexes.length > 0) {
      console.log(`[session-index] migrated to index.db: ${migratedIndexes.join(', ')}`);
    }
  } catch (err) {
    console.warn('[session-index] startup migration failed:', err.message);
  }
  // coder 预设预填 / context-guard 配置 / studio / codex 槽位 / PH 血缘 /
  // 归档补记 / 会话索引七组启动期迁移连续执行，合并为一段。
  markPhase('startup-migrations');

  // 线程宿主集合按 metadata 声明派生注册（ADR-0024 可拔插约束：公共代码
  // 不按 APP ID 硬编码；coder / memo 等宿主在各自 metadata 声明 threadHost）。
  // 注册先于任何会话创建 / 线程恢复，保证 onSessionCreated 与 input-gateway
  // 的宿主闸门从首个请求起即按声明集合判定。
  let declaredAgents = [];
  try {
    declaredAgents = await discoverAgents(AGENTS_ROOT);
    registerThreadHostAgents(declaredAgents
      .filter((agent) => agent?.threadHost === true && agent?.enabled !== false)
      .map((agent) => agent.id));
    // 会话存储分区同样按 metadata 声明派生（ADR-0016 修订：sessionBundle 声明化，
    // 模式与 threadHost 同构）。注册先于会话读写，保证存储路径解析从首个请求起
    // 即按声明集合判定；未注册前 session-storage 以声明化前的现役集合兜底。
    registerSessionBundleAgents(deriveSessionBundleAgentIds(declaredAgents));
    // 声明化归位与清壳（幂等）：memo 等声明 sessionBundle 的 agent 首次启动
    // 自动从旧仓 rename 归位；prebuilt-sessions 下空目录残骸移除。失败告警
    // 不阻断（ADR-0016 迁移原则），且发生在任何 runtime 拉起之前。
    try {
      const migrationActions = runSessionStoreMigration({
        bundleAgentIds: deriveSessionBundleAgentIds(declaredAgents),
        log: (message) => console.log(message),
      });
      if (migrationActions.relocated.length > 0 || migrationActions.cleanedEmptyDirs > 0) {
        console.log(`[session-store-migration] relocated=${migrationActions.relocated.join(',') || '-'} cleanedEmptyDirs=${migrationActions.cleanedEmptyDirs}`);
      }
      for (const conflict of migrationActions.conflicts) {
        console.warn(`[session-store-migration] 冲突保留: ${conflict.agentId}（新旧位置均有数据，需人工处置）`);
      }
    } catch (err) {
      console.warn('[session-store-migration] failed:', err.message);
    }
  } catch (err) {
    console.warn('[thread-host] register from metadata failed:', err.message);
  }

  // 装配身份按 metadata 声明派生注册（ADR-0045：声明 `featureMounts: true`
  // 的 APP 可成为 $mount 装配目标；main/coder 兼容键在 install-service
  // 缺省注册，此处按发现补新身份并刷新 defaultMounts 声明，identity 主键
  // = agentId）。defaultMounts（ADR-0046 2026-11-19 修订）：声明时该身份
  // 合并默认装配源（global 层 $mount），未声明视其为纯配置层。
  try {
    const mountable = declaredAgents
      .filter((agent) => agent?.featureMounts === true && agent?.enabled !== false && agent?.id);
    if (mountable.length > 0) {
      const registered = Object.values(IDENTITY_SCOPES);
      const refreshed = Object.entries(IDENTITY_SCOPES).map(([identity, scope]) => {
        const meta = mountable.find((agent) => agent.id === scope.agentId);
        return { identity, ...scope, ...(meta ? { defaultMounts: meta.defaultMounts === true } : {}) };
      });
      const extra = mountable
        .filter((agent) => !registered.some((scope) => scope.agentId === agent.id))
        .map((agent) => ({ identity: agent.id, agentId: agent.id, layerId: 'agent', defaultMounts: agent.defaultMounts === true }));
      registerIdentityScopes([...refreshed, ...extra]);
      if (extra.length > 0) {
        console.log(`[install-service] featureMounts identities registered: ${extra.map((e) => e.identity).join(', ')}`);
      }
    }
  } catch (err) {
    console.warn('[install-service] register featureMounts identities failed:', err.message);
  }
  // 线程宿主 / 会话存储分区 / featureMounts 身份三项声明式注册合并为一段。
  markPhase('host-and-mount-registration');

  // Finish interrupted archive decisions and repair cancelled Inbox mirrors
  // before any startup path can offer inputs to a replacement runtime.
  await threadLifecycle.reconcileArchivesOnStartup();

  // Before cleanup or runtime startup, take over only legacy inputs that have
  // both a durable conversation owner and evidence of remaining in the old queue.
  let legacySessionOwners;
  const legacyConsumedRefs = new Map();
  await manualStop.importLegacyInputs({
    async resolveOwner(sessionId, identity, sourceRef) {
      legacySessionOwners ??= Promise.all(declaredAgents.map(async agent => [agent.id, await readSessionIndexShared(agent.id)]));
      const matches = (await legacySessionOwners).flatMap(([agentId, index]) =>
        index.sessions.filter(session => session.id === sessionId).map(session => ({ agentId, session })));
      if (matches.length !== 1 || matches[0].session.archived) return null;
      const { agentId } = matches[0];
      const thread = await threadControl.core.findThreadBySession(agentId, sessionId);
      if (thread && (thread.headSessionId !== sessionId || thread.status === 'closed' || thread.deleting
          || await threadControl.archive.isArchived(thread.threadId))) return null;
      if (identity && (!thread || identity.threadId !== thread.threadId || identity.commandId !== sourceRef
          || identity.headGeneration !== threadControl.core.headGeneration(thread))) return null;
      if (sourceRef) {
        const key = JSON.stringify([agentId, sessionId]);
        if (!legacyConsumedRefs.has(key)) {
          const snapshot = await loadSessionSnapshot(agentId, sessionId);
          legacyConsumedRefs.set(key, snapshot ? new Set(extractRetiredSnapshotConsumedRefs(snapshot, sessionId)) : null);
        }
        const refs = legacyConsumedRefs.get(key);
        if (!refs || refs.has(sourceRef)) return null;
      }
      const command = identity && thread.commands.find(entry => entry.commandId === identity.commandId
        && ['pending', 'delivered'].includes(entry.status));
      if (identity && !command) return null;
      return { agentId, sessionId, threadId: thread?.threadId, command };
    },
    warn: (file, reason) => console.warn('[manual-stop-migration]', file, reason),
  });

  // Cancel expired/orphaned dispatch inputs before any replacement can claim them.
  prepareScheduledInputsOnBoot();
  // 启动期归档对账 + legacy 输入接管 + 到期调度输入取消合并为一段。
  markPhase('startup-archive-and-legacy-input');

  // One-time cleanup of stale empty sessions from previous runs.
  // Only runs at startup — never during normal operation.
  for (const agentId of WORKSPACE_SESSION_AGENT_IDS) {
    try {
      await cleanupEmptySessions(agentId, { preserveInput: sessionId => manualStop.hasPendingSessionInput(agentId, sessionId) });
    } catch (err) {
      console.warn(`[sessions] startup cleanup failed for ${agentId}:`, err.message);
    }
  }
  markPhase('empty-session-cleanup');

  // 初始化 crash recovery 缓存：读取上次异常关闭时的 open-sessions → 内存，然后清空文件
  for (const agentId of WORKSPACE_SESSION_AGENT_IDS) {
    try {
      await initRecoveryCache(agentId);
    } catch (err) {
      console.warn(`[open-sessions] initRecoveryCache failed for ${agentId}:`, err.message);
    }
  }
  markPhase('recovery-cache-init');

  // T002 接力恢复：按落盘状态收敛上次进程崩溃时被打断的交接
  // （pendingSuccession 非空 = prepare 完成、commit 未完成）。状态判定，
  // 不依赖时间（TTL）；无残留时 no-op。启动收敛是崩溃残留的第一收敛点，
  // 瞬时 IO 失败（Windows 文件占用等）立即重试一次；仍失败不阻断启动——
  // 残留交下方运行期幽灵扫描兜底，收敛不依赖用户交互触发。
  const runStartupConvergence = async () => {
    try {
      return await threadRecovery.convergeInterruptedSuccessions();
    } catch (err) {
      console.warn('[thread-recovery] startup convergence failed, retrying once:', err.message);
      try {
        return await threadRecovery.convergeInterruptedSuccessions();
      } catch (retryErr) {
        console.warn('[thread-recovery] startup convergence retry failed:', retryErr.message);
        return null;
      }
    }
  };
  const convergence = await runStartupConvergence();
  await manualStop.reconcileStartupHeads(threadControl.core);
  if (convergence) {
    if (convergence.converged.length > 0) {
      console.log(`[thread-recovery] converged ${convergence.converged.length} interrupted succession(s):`, convergence.converged);
    }
    if (convergence.skipped.length > 0) {
      console.warn(`[thread-recovery] ${convergence.skipped.length} thread(s) left unconverged:`, convergence.skipped);
    }
  }
  // 接力收敛（含 manual-stop head 对账）到此结束；下方是监听前的定时器装配。
  markPhase('succession-convergence');

  // 运行期幽灵挡板兜底：status='rotating' 但本进程无编排在办
  // （rotation-registry 事实判定，非 TTL——慢接续不误杀）。覆盖启动收敛
  // 被跳过 / 单线程收敛失败的残留路径，把「等待接续」锁定气泡的自愈上限
  // 压到扫描间隔 + 前端轮询周期。摘要预筛后健康线程零记录级开销。
  // unref：janitor 不阻止进程退出。
  setInterval(() => {
    threadRecovery.convergePhantomRotating().then((report) => {
      if (report.converged.length > 0) {
        console.warn(`[thread-recovery] converged ${report.converged.length} phantom rotation barrier(s):`, report.converged);
      }
    }).catch((err) => console.warn('[thread-recovery] phantom sweep failed:', err.message));
    // 滞留 pending 兜底：唤醒/补投链断掉（如共享进程会话错位、拉起反复
    // 失败）时，线程输入会无限暂存且无重试点。重发唤醒让 add-session 对账
    // 与 runtime-ready 补投既有机制接管。
    threadRecovery.requeueStalledPendingThreads().then((report) => {
      if (report.requeued.length > 0) {
        console.warn(`[thread-recovery] requeued ${report.requeued.length} stalled pending thread(s):`, report.requeued);
      }
    }).catch((err) => console.warn('[thread-recovery] stalled requeue sweep failed:', err.message));
  }, 15_000).unref();

  httpServer = app.listen(APP_PORT);
  // 流式语音识别 WS 代理：接管 /protoclaw/speech_stream 的 HTTP upgrade
  setupSpeechStreamProxy(httpServer);
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      httpServer.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.removeListener('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
  });
  // 监听就绪：httpServer 已 resolve listening（含语音 WS 代理装配）。
  markPhase('http-listen-ready');

  // The boot migrations may have run long enough for more inputs to expire.
  reconcileScheduledInputs({ deferRearm: true });
  // Runtime registration and turn permits use the host HTTP listener. Run
  // crash recovery only after it is reachable, even for a local child process.
  try {
    const report = await threadRestartResume.resumeInterruptedThreads();
    if (report.resumed.length) console.log('[thread-recovery] resumed:', report.resumed);
    if (report.failed.length) console.warn('[thread-recovery] failed to resume:', report.failed);
  } catch (error) {
    console.warn('[thread-recovery] startup resume scan failed:', error.message);
  }
  markPhase('interrupted-thread-resume');
  // 本段覆盖：监听就绪后重跑一次调度输入对账（启动期迁移可能让更多输入
  // 到期），以及依赖 HTTP 监听可用的中断线程恢复扫描——runtime 注册与轮次
  // 许可都要经宿主 listener。到此启动序列结束，汇总输出各段耗时。
  console.log('[startup-timing]', JSON.stringify(startup.summary()));
  serviceLifecycle.markReady();
  if (coderJobExecutor) {
    let scanning = false;
    const scan = async () => {
      if (scanning || serviceLifecycle.getState() !== 'ready') return;
      scanning = true;
      try {
        const scans = await Promise.allSettled([coderJobExecutor.scan(), coderJobDelivery.scan()]);
        for (const result of scans) if (result.status === 'rejected') {
          console.warn('[coder-job] scan:', result.reason?.message || result.reason);
        }
      }
      catch (error) { console.warn('[coder-job] scan:', error?.message || error); }
      finally { scanning = false; }
    };
    setInterval(scan, 500).unref();
    void scan();
  }
  log('server', `product ui: http://127.0.0.1:${APP_PORT}`);
  log('server', `viewer worker: ${VIEWER_ORIGIN}`);
  remoteClawContext = {
    submitManualStop: manualStop.submit,
    getAgentsLight,
    getConnectedAgents,
    listPrebuiltSessions,
    requireAgentLight,
    activatePrebuiltSession,
    startManagedAgent,
    waitForManagedRuntimeReady,
  };
  restartRemoteClawConnector();
  setInterval(() => {
    if (serviceLifecycle.getState() !== 'ready') return;
    try { reconcileScheduledInputs(); }
    catch (error) { console.warn('[dispatch] reconcile:', error.message); }
  }, 500).unref();
  void restoreDispatchSchedulesOnBoot().catch(error => console.warn('[dispatch] recover:', error.message));
  fireBootSchedules();
  // 投影后台预热：服务就绪（markReady）后再触发，避免首建/增量刷新与启动
  // 步骤共享事件循环拖慢就绪（真实数据上全量首建分钟级）。请求侧超时降级，
  // 预热完成后自然命中；失败只在函数内记日志，不影响启动。
  warmRelationsProjection();
  // memo boot 自启（工单 039）：定时器住 runtime，是提醒刚性的前提。
  // 内部自捕获失败（尽力而为，不阻断服务就绪）。
  memoAppController.bootMemoAppOnServerReady();
  // IM 接线员 boot 自启（ADR-0042）：引用存在才唤起（IM gateway 常驻前提），
  // 无引用不凭空建会话（按需拉起，见 im-operator-thread.js 头注）。
  imOperatorController.bootIMOperatorOnServerReady();
}

main().catch(async (error) => {
  serviceLifecycle.markFailed();
  log('server', error.stack || error.message, 'error');
  // 启动失败同样要走资源清理：viewerWorker 可能已 bind 了 UDS（如 HTTP 端口
  // 冲突前），直接退出会在路径上留下无 listener 的死 sock，令既有实例与
  // runtime 的 IPC 通道永久失联。
  await shutdown(1);
});
