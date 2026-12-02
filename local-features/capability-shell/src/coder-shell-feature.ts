/**
 * CapabilityShellFeature — coder 领域 shell 与后台观察挂载（ADR-0031）
 *
 * 在 033 基座（管线四道检查点 + 工具工厂）上装配第一个领域 shell：
 * ProgrammingHelperAgent（main 身份）构造函数挂载，提供 `coder_shell`
 * 工具。CoderAgent 不挂（不自派工单，避免递归调度）。
 *
 * serverOrigin 解析参照 local-features/dispatch 的 runtimeIdentity 模式：
 * 显式配置 → PROTOCLAW_SERVER_ORIGIN → http://127.0.0.1:14200。
 */

import { fileURLToPath } from 'url';
import { BackgroundAccess, CoreLifecycle, Decision } from '@agentdevjs/core';
import type { AgentFeature, FeatureInitContext, CallStartContext, HookDeclarations, WakeupDeliver } from '@agentdevjs/core';
import { declareContinuity, GENERIC_CONTINUITY_PROTOCOL } from '../../continuity-participant/src/index.js';
import { internalAuthHeaders } from '../../shared/src/internal-auth.js';
import { FeatureCommunicationClient } from '../../shared/src/feature-communication.js';
import { AGENT_BACKGROUND_PRESENTATION } from '../../shared/src/background-panel.js';
import type { AgentBackgroundTask } from '../../shared/src/background-panel.js';
import { CoderMonitor } from './coder-monitor.js';
import type { CoderObservation, CoderSnapshot } from './coder-monitor.js';
import type { FetchLike } from './coder-shell.js';
import { createCapabilityShellTool } from './tool-factory.js';
import { createThreadsAdapters } from './coder-shell.js';
import { createCoderShellPolicy } from './coder-policy.js';
import type { CoderJobClient } from './coder-job-shell.js';

const __filename = fileURLToPath(import.meta.url);

export interface CapabilityShellFeatureConfig {
  /** 调度控制面 origin（缺省 runtime env → http://127.0.0.1:14200） */
  serverOrigin?: string;
  /** 覆盖工具默认超时（毫秒；超时唯一闸门 = Tool.timeout 契约） */
  timeoutMs?: number;
  /** 覆盖超时上限（缺省 600000） */
  maxTimeoutMs?: number;
  agentId?: string;
  sessionId?: string;
  fetchImpl?: FetchLike;
  deliver?: WakeupDeliver;
  pollIntervalMs?: number;
  jobs?: CoderJobClient;
  /** Optional Claw projection; observation and wakeup work without it. */
  panel?: boolean;
}

class CapabilityShellFeatureInner implements AgentFeature {
  static hooks: HookDeclarations = {
    registerBackground: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' as const },
    standby: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' as const, role: 'advisor' as const },
  };
  readonly name = 'claw-coder-dispatch';
  readonly source = __filename.replace(/\\/g, '/');
  readonly description = 'Claw coder 智能体调度：经受控命令管线创建 WorkThread、派发工单、监视落定与收口（coder_shell 工具）';

  private readonly serverOrigin: string;
  private readonly options: { timeoutMs?: number; maxTimeoutMs?: number };

  private access?: BackgroundAccess;
  private monitor?: CoderMonitor;
  private restored: CoderObservation[] = [];
  private restoredWarningPending = false;
  private viewerId?: string;
  private panelClient?: FeatureCommunicationClient;
  private panelDeclared = false;
  private destroyed = false;
  /**
   * 未交付的持久工单（jobId → 登记句柄）。ADR-0019 要求「后台还有任务在跑
   * 就是没做完」，因此每个未交付工单必须在 BackgroundAccess 里是真实登记，
   * 否则 pendingWakeups 恒空：轮次不会被改判 suspended、状态区不显示等待、
   * watch 的待命意图也消费不到（consumeStandbyRequest 要求 hasPendingWork）。
   * 释放对应「本会话不再欠这个结果」这一个事实：通知由运行时宿主直接交进
   * 会话输入队列，本 feature 不经手投递，所以在对账时（首轮 CallStart、待命
   * 判定前）按账本的未交付集合补齐释放。
   */
  private readonly jobWork = new Map<string, { release: () => void }>();
  private panelQueue = Promise.resolve();
  private readonly lostProjections = new Map<string, AgentBackgroundTask>();

  private publishPanel(task?: AgentBackgroundTask): void {
    if (!this.panelClient || this.destroyed) return;
    this.panelQueue = this.panelQueue.then(async () => {
      if (this.destroyed) return;
      if (!this.panelDeclared) {
        await this.panelClient!.declareChannel({ title: 'Coder 执行', presentation: AGENT_BACKGROUND_PRESENTATION });
        this.panelDeclared = true;
      }
      if (task && !this.destroyed) await this.panelClient!.publishEvent('updated', task);
    }).catch(() => {});
  }

  async onHostRequest(requestType: string): Promise<Record<string, unknown>> {
    if (!this.config.panel || requestType !== 'list') return { ok: false, code: 'operation_unavailable' };
    const tasks = new Map(this.lostProjections);
    for (const task of this.monitor?.list() || []) tasks.set(task.id, task);
    if (this.config.jobs) {
      const statuses = { queued: 'submitted', running: 'executing', uncertain: 'cancelled',
        interrupted: 'cancelled', completed: 'completed', failed: 'failed', canceled: 'cancelled' } as const;
      try {
        for (const job of await this.config.jobs('list')) {
          const threadId = job.targetThreadId;
          const commandId = job.jobId;
          const taskId = `${threadId}/${commandId}`;
          tasks.set(taskId, { id: taskId, revision: 0, title: `Coder ${threadId}`, agentId: 'coder',
            threadId, commandId, status: statuses[job.state], startedAt: 0, updatedAt: 0,
            summary: job.state === 'uncertain' ? '执行中断，待核对' : job.state === 'interrupted' ? '执行中断，已核对' : '' });
        }
      } catch (error) {
        return { ok: false, code: (error as { code?: string })?.code ?? 'coder_status_unavailable' };
      }
    }
    return { ok: true, tasks: [...tasks.values()] };
  }

  constructor(private readonly config: CapabilityShellFeatureConfig = {}) {
    this.serverOrigin = config.serverOrigin
      || process.env.PROTOCLAW_SERVER_ORIGIN
      || 'http://127.0.0.1:14200';
    if (config.panel) {
      if (!config.agentId || !config.sessionId) throw new Error('面板投影要求显式 agentId/sessionId');
      this.panelClient = new FeatureCommunicationClient(this.serverOrigin, {
        agentId: config.agentId, sessionId: config.sessionId, featureId: this.name, channelId: 'coder-executions',
      });
      this.publishPanel();
    }
    this.options = {
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      ...(config.maxTimeoutMs !== undefined ? { maxTimeoutMs: config.maxTimeoutMs } : {}),
    };
  }

  private async request(path: string, init: RequestInit = {}, origin = this.serverOrigin): Promise<any> {
    const fetcher = this.config.fetchImpl ?? fetch;
    const response = await fetcher(`${origin.replace(/\/+$/, '')}${path}`, {
      ...init, headers: internalAuthHeaders({ 'Content-Type': 'application/json' }),
      signal: init.signal ?? AbortSignal.timeout(5_000),
    });
    const payload = await response.json() as any;
    if (!response.ok || !payload || payload.ok === false || payload.success === false) {
      throw Object.assign(new Error(payload?.message || payload?.error || `HTTP ${response.status}`), { status: response.status });
    }
    return payload;
  }

  async getAsyncTools(ctx: FeatureInitContext) {
    this.viewerId = ctx.agentId;
    if (!this.access) {
      const sessionId = this.config.sessionId ?? process.env.PROTOCLAW_PREBUILT_SESSION_ID;
      // 会话通知通道：把一条唤醒通知投进本会话的 Viewer 输入队列。只服务监视器；
      // 账本续办的通知由运行时宿主直接投递，不经本 feature。
      const deliverNotice: WakeupDeliver = this.config.deliver ?? (async (event) => {
        if (!event.sessionId || !ctx.agentId) throw new Error('Coder 通知缺少显式收件会话');
        await this.request(`/api/agents/${encodeURIComponent(ctx.agentId)}/user-turn`, {
          method: 'POST', body: JSON.stringify({
            text: event.text, source: this.name, sourceRef: event.eventId, kind: 'reminder',
            sessionId: event.sessionId, metadata: { [this.name]: { workIds: event.workIds } },
          }),
        }, `http://127.0.0.1:${process.env.AGENTDEV_VIEWER_PORT || '2026'}`);
      });
      this.access = new BackgroundAccess({ source: this.name, sessionId, deliver: deliverNotice });
      this.monitor = new CoderMonitor({
        access: this.access, intervalMs: this.config.pollIntervalMs,
        onUpdate: (task) => {
          this.restored = this.restored.filter(identity => `${identity.threadId}/${identity.commandId}` !== task.id);
          this.lostProjections.delete(task.id);
          this.publishPanel(task);
        },
        read: async (threadId, after, signal): Promise<CoderSnapshot> => {
          const path = `/protoclaw/threads/${encodeURIComponent(threadId)}`;
          const bounded = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
          // Commands are read after events so a newly observed wakeup cannot precede
          // its Inbox identity in this snapshot.
          const stream = await this.request(`${path}/events?after=${after}`, { signal: bounded });
          const detail = await this.request(path, { signal: bounded });
          if (!detail.thread || !Array.isArray(stream.events) || !Number.isInteger(stream.cursor)
            || !Number.isInteger(stream.baseOffset)) throw new Error('监视响应缺少执行关联契约，请更新 server');
          return { thread: detail.thread, events: stream.events, cursor: stream.cursor, baseOffset: stream.baseOffset };
        },
      });
    }
    const adapters = createThreadsAdapters({ serverOrigin: this.serverOrigin,
      fetchImpl: this.config.fetchImpl, monitor: this.monitor, access: this.access, jobs: this.config.jobs,
      holdJob: (jobId) => { this.holdJob(jobId); } });
    return [
      createCapabilityShellTool(
        createCoderShellPolicy(),
        adapters,
        // 只等待控制面提交与快照，不在工具中等 Coder 执行。
        {
          timeoutMs: this.options.timeoutMs ?? 120_000,
          maxTimeoutMs: this.options.maxTimeoutMs ?? 600_000,
        },
      ),
    ];
  }

  registerBackground(ctx: CallStartContext): void {
    // CallStart 清残留：上一轮遗留的待命意图不得让本轮空等（ADR-0019 决策 2
    // 的消费纪律由 BackgroundAccess 定义——待命是一次性的）。
    this.access?.consumeStandbyRequest();
    // 先挂接申报通道，再对账：否则本轮的 pendingWakeups 看不到登记。
    if (this.access) this.access.attachAgent(ctx.agent);
    // 新建/恢复后首次进入轮次时，把上一轮遗留的未交付工单补登记。
    // 会话恢复时内存登记为空，但账本里仍有未交付结果——不补登记就会
    // 把「还有活没交」当成做完了（ADR-0019 决策 2）。
    // 不阻塞 CallStart：账本读失败时既有登记照旧，下一轮 standby 会再对账。
    void this.reconcileJobs();
    if (this.restoredWarningPending && this.restored.length) {
      ctx.context.addSystemMessage(
        '[Coder 监视未恢复] 此前监视资源已失效；请先查询并重新 watch，勿重发原任务。\n'
        + this.restored.map((i) => `watch ${i.threadId} --command=${i.commandId}`).join('\n'),
        ctx.agent?._callIndex ?? 0, this.name, 'reminder',
      );
      this.restoredWarningPending = false;
    }
  }

  /**
   * 登记一个尚未交付的持久工单。重复调用是幂等的（同 jobId 只登记一次）。
   * 登记身份用 `coder-job:<jobId>`，与监视器的观察键（`<threadId>/<commandId>`）
   * 不同域，不会互相覆盖；账本续办通知的 workIds 用同一口径。
   */
  private holdJob(jobId: string): void {
    if (!this.access || this.jobWork.has(jobId)) return;
    try {
      this.jobWork.set(jobId, this.access.registerWork({ id: `coder-job:${jobId}`, summary: `Coder job ${jobId}` }));
    } catch {
      // 同 id 已登记（实例复用）时不覆盖：既有登记同样表达了「未完成」。
    }
  }

  /** 释放一个工单的登记：本会话不再欠这个结果，轮次可自然收尾。 */
  private releaseJob(jobId: string): void {
    const handle = this.jobWork.get(jobId);
    if (!handle) return;
    this.jobWork.delete(jobId);
    handle.release();
  }

  /** 释放已交付工单的登记。账本说它交付了，就不再欠本条会话一个结果。 */
  private settleJobs(undelivered: ReadonlySet<string>): void {
    for (const jobId of this.jobWork.keys()) {
      if (!undelivered.has(jobId)) this.releaseJob(jobId);
    }
  }

  /**
   * 账本对账：按当前交付状态维护登记集合。失败不改动既有登记（事实不丢）。
   *
   * 只在 CallStart 调用一次：这里是「会话新开或恢复」的唯一时点——内存登记
   * 为空但账本可能仍有欠账，同时上一代留下的登记也在这里统一收口。不能放进
   * standby（StepFinish 热路径）：那是每个 step 都走的本地判断，跨进程查
   * 账本会给每一步加上 IPC 往返，账本不可达时还会拖慢每个 step。
   *
   * 判定口径取自账本的 undelivered，不在 feature 侧按状态枚举另算一遍。
   */
  private async reconcileJobs(): Promise<void> {
    if (!this.access || !this.config.jobs) return;
    let undelivered: ReadonlyArray<{ jobId: string; state: string }>;
    try {
      undelivered = await this.config.jobs('undelivered');
    } catch {
      // 读不到账本时保留既有登记：宁可多显示一次等待，也不能谎称已交付。
      return;
    }
    const pending = new Set(undelivered.map((job) => job.jobId));
    for (const jobId of pending) this.holdJob(jobId);
    this.settleJobs(pending);
  }

  async standby() {
    // 只消费框架的一次性待命意图，不做 IPC：意图由 watch 经 access.requestStandby
    // 登记（consumeStandbyRequest 要求 hasPendingWork，该前提正由 watch 先行的
    // holdJob 登记提供），CallStart 清残留。监视器与账本工单共用这一个机制。
    return this.access?.consumeStandbyRequest() ? Decision.Deny : Decision.Continue;
  }

  captureState() {
    return { observations: [...this.restored, ...(this.monitor?.identities() || [])] };
  }

  restoreState(snapshot: any): void {
    this.restored = Array.isArray(snapshot?.observations)
      ? snapshot.observations.filter((i: any) => typeof i?.threadId === 'string' && typeof i?.commandId === 'string')
        .map((i: CoderObservation) => ({ threadId: i.threadId, commandId: i.commandId })) : [];
    this.restoredWarningPending = this.restored.length > 0;
    this.lostProjections.clear();
    for (const identity of this.restored) {
      const task: AgentBackgroundTask = { id: `${identity.threadId}/${identity.commandId}`, revision: 1, ...identity,
        agentId: 'coder', title: `Coder ${identity.threadId}`, status: 'monitor_lost',
        summary: '此前监视未恢复；请查询并重新 watch，勿重发原任务', startedAt: 0, updatedAt: Date.now() };
      this.lostProjections.set(task.id, task);
      this.publishPanel(task);
    }
  }

  async onDestroy(): Promise<void> {
    this.destroyed = true;
    await this.monitor?.dispose();
    this.access?.dispose();
  }
}

export const CapabilityShellFeature = declareContinuity(CapabilityShellFeatureInner, {
  protocol: GENERIC_CONTINUITY_PROTOCOL, importMode: 'replace',
});
