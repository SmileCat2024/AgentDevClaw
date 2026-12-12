import { fileURLToPath } from 'url';
import type { AgentFeature, FeatureInitContext, FeatureManifestDefinition, PackageInfo, RestoreContext } from '@agentdevjs/core';
import { CoreLifecycle, Decision, getPackageInfoFromSource } from '@agentdevjs/core';
import type { HookDeclarations } from '@agentdevjs/core';
import { internalAuthHeaders } from '../../shared/src/internal-auth.js';
import { declareContinuity } from '../../continuity-participant/src/index.js';

const __filename = fileURLToPath(import.meta.url);

/**
 * compressRatio 缺省值。权威在 server/shared/constants.js 的 DEFAULT_COMPRESS_RATIO；
 * local-features 不反向引用 server/（服务端自身加载 local-features/dist，反向引用会形成
 * 跨层环），这里保留一处镜像，由 test/model-defaults-guard.test.js 钉住与权威相等。
 */
const DEFAULT_COMPRESS_RATIO = 80;

/**
 * 接续打断的原因标识：经 Agent.interrupt(cause) → CallOutcome.interruptedBy
 * 透传到轮次终态；通知出口（server/routes/app-notification.js 的
 * isRotationHandoffFinish）据此把「接续打断」从用户关心的完成事实中排除
 * （避免桌面通知误导性的「已取消」）。框架只运输不解释；词汇归 Claw 所有，
 * 变更需两侧同步。
 */
export const CONTEXT_ROTATION_INTERRUPT_CAUSE = 'context_rotation';

/**
 * 守卫模式：
 * - off        全停（不观测、不打断、不拦截）；
 * - interrupt  一次性保险丝：过界打断本轮 + 拦截机器唤醒，直到人工输入
 *              （那条输入即「批准继续」），本次越界期间维持放行；
 * - rotate     过界打断本轮后立即上报接续事件，由服务端 thread-rotation
 *              执行线程接力（coder 的 ContextRotationTriggerFeature 同构；
 *              人工批准环节被「接续即处置」取代）。
 */
export type ContextGuardMode = 'off' | 'interrupt' | 'rotate';
/** 自动接续策略（与 coder 的 contextRotationStrategy 同一枚举）。 */
export type ContextRotationStrategy = 'adaptive' | 'trim' | 'summary';

/**
 * 装配事实（构造参数）。用户可配的 mode / strategy / attachSummary 不从
 * 这里进来：框架初始化 feature 时按其运行时名从 config.features 取出同名
 * 配置放进 ctx.featureConfig，feature 在 onInitiate 读它（ADR-0040 决策 8/9）。
 *
 * attachSummary 三层关系：配置是「新对话的初值」；快照是会话级选择，由
 * declareContinuity 包装器在 onInitiate 之后重放，优先于配置；会话内切换
 * （控制面 set）只影响当前会话。attachRecentUserInput 没有配置项，仍是纯
 * 会话级开关，只经控制面与快照流转。
 */
export interface ContextGuardConfig {
  /** 装配能力门控：线程宿主工作空间传 true 才开放 rotate 态（agent-studio 等纯会话工作空间不传）。 */
  allowRotation?: boolean;
  contextLength?: number | null;
  compressRatio?: number | null;
  /** 接续事件上报身份（rotate 态必需；与 ContextRotationTriggerFeature 同通道）。 */
  agentId?: string;
  sessionId?: string | null;
  serverOrigin?: string;
}

export interface ContextGuardTrip {
  at: number;
  thresholdTokens: number;
  inputTokens: number;
  reason: string;
  /** 触发时的模式快照：interrupt 触发的 trip 才有前端打断 toast；rotate 触发由线程接力承载。 */
  mode: ContextGuardMode;
}

export interface ContextGuardStatus {
  /** 当前模式（badge 循环点击的真值）：触发不改变它，只有用户手动切换或配置初值影响。 */
  mode: ContextGuardMode;
  strategy: ContextRotationStrategy;
  /**
   * 精简优先（trim）的增强开关：仅该策略下生效。新对话以配置项 attachSummary
   * 为初值，之后可被快照重放或会话内切换改写。
   */
  attachSummary: boolean;
  /** 摘要优先（summary）的增强开关：仅该策略下生效。 */
  attachRecentUserInput: boolean;
  /** 装配能力：false 时 rotate 不可选（badge 两态循环、面板无策略行）。 */
  allowRotation: boolean;
  /** 最近一次拦截事实；null 表示本会话从未触发。 */
  trip: ContextGuardTrip | null;
  thresholdTokens: number | null;
}

export interface ContextRotationTriggerConfig {
  contextLength?: number | null;
  compressRatio?: number | null;
  agentId?: string;
  sessionId?: string | null;
  serverOrigin?: string;
  /**
   * 进程内承接回调（plain agent 宿主模式）：过界事实同步交给宿主，
   * 由宿主在进程内执行 trim+摘要接力。与 HTTP 上报通道并存——
   * serverOrigin 等字段齐备时两者都会发生（如 plain agent 运行期同时
   * 连着 Claw server 的场景）；两者互不依赖，回调失败不影响上报。
   */
  onTrip?: (trip: { at: number; thresholdTokens: number; inputTokens: number; reason: string }) => void;
}

interface ThresholdCrossing {
  inputTokens: number;
  thresholdTokens: number;
}

/**
 * 共享检测核心：阈值 = 当前模型元数据（contextLength × compressRatio）的纯函数，
 * 换模型即重算，不持久化阈值本身。
 */
class ContextGuardCore {
  private thresholdTokens: number | null = null;

  constructor(contextLength?: number | null, compressRatio?: number | null) {
    this.updateThreshold(contextLength ?? null, compressRatio ?? null);
  }

  getThresholdTokens(): number | null {
    return this.thresholdTokens;
  }

  updateThreshold(contextLength: number | null, compressRatio: number | null): void {
    const cl = Number(contextLength);
    const cr = Number(compressRatio ?? DEFAULT_COMPRESS_RATIO);
    this.thresholdTokens = Number.isFinite(cl) && cl > 0
      && Number.isFinite(cr) && cr > 0
      ? Math.floor(cl * Math.min(100, cr) / 100)
      : null;
  }

  /** 过线返回用量事实，未过线或无阈值返回 null。 */
  evaluate(usage: unknown): ThresholdCrossing | null {
    if (!this.thresholdTokens) return null;
    const inputTokens = Number((usage as { inputTokens?: unknown } | null)?.inputTokens);
    if (!Number.isFinite(inputTokens) || inputTokens <= 0 || inputTokens < this.thresholdTokens) return null;
    return { inputTokens: Math.round(inputTokens), thresholdTokens: this.thresholdTokens };
  }
}

/**
 * 包装 agent.llm.chat，在每个响应返回后观察 usage。幂等：同一 llm 只包装一次，
 * 热切换模型（setLLM 替换整个 llm 引用）后由 onLLMSwap 立即重装——不能等
 * 下一次 CallStart：单轮 ReAct 会话（coder 工单）中途没有 CallStart。
 */
function installChatObserver(agent: any, observer: (usage: any) => void): void {
  const llm = agent?.llm;
  if (!llm || typeof llm.chat !== 'function' || llm.__clawContextGuardInstalled) return;
  const originalChat = llm.chat.bind(llm);
  llm.chat = async function guardedChat(...args: any[]) {
    const response = await originalChat(...args);
    try {
      observer(response?.usage);
    } catch { /* observation must never break the call */ }
    return response;
  };
  llm.__clawContextGuardInstalled = true;
}

function tripReason(crossing: ThresholdCrossing): string {
  return `Context threshold reached: ${crossing.inputTokens} input tokens (limit ${crossing.thresholdTokens}).`;
}

function normalizeGuardMode(value: unknown): ContextGuardMode | null {
  return value === 'off' || value === 'interrupt' || value === 'rotate' ? value : null;
}

function normalizeGuardStrategy(value: unknown): ContextRotationStrategy | null {
  return value === 'adaptive' || value === 'trim' || value === 'summary' ? value : null;
}

/**
 * 交互式工作空间的上下文过界守卫（三态：off / interrupt / rotate）。
 *
 * 过界（inputTokens ≥ 压缩阈值）时退回排队消息并挂起打断，已发出的工具调用
 * 先执行完、结果写入上下文（StepFinish guard），此时才中断本轮——打断时机
 * 不落在工具执行中途（终态语义与立即打断一致：cancelled，以最后一条
 * assistant 正文收尾）。interrupt 与 rotate 共用这一触发时机。
 *
 * interrupt（一次性保险丝）：触发后拦截机器唤醒（reminder 类 call），直到
 * 人工输入——那条输入本身就是「人批准继续」的表达，放行并解除拦截；此后
 * 本次越界期间不再打断、不再拦截。上下文用量回落到阈值下方后，越界事件
 * 结束，再次越界会重新触发一轮完整尽职。
 *
 * rotate（自动接续，coder 同构）：触发后同样拦截机器唤醒（接力窗口内的
 * 保护；接力成功则 runtime 被换代，拦截自然终结），本轮完全结束（CallFinish）
 * 时上报接续事件（载荷携带会话级策略），由服务端 thread-rotation 执行
 * trim+摘要接力。接续失败时线程落 rotation_failed 信号、挡板收敛回旧 head，
 * 下一次人工输入重启 runtime 后的首次过界观测会再次上报重试——重试节奏
 * 由人工输入节流，不存在无人值守的自动重试循环。
 *
 * mode 是用户选择（badge 循环点击 + 会话控制面板策略行）：触发不改变它；
 * 手动切换即复位本轮尽职状态（闩锁 / 拦截 / 待上报），新模式从下一次过界
 * 观测重新开始。allowRotation 是装配能力（线程宿主工作空间才传 true），
 * 非线程工作空间不提供 rotate 选项、运行时钳制为 interrupt。新对话的初值：
 * 构造期缺省档随装配能力（线程宿主 rotate，其余 interrupt），随后用户配置
 * 经框架按名绑定在 onInitiate 送达并覆盖初值；会话内切换经快照随会话持久
 * 化，快照是会话级选择，优先于配置。
 *
 * {mode, strategy} 经 declareContinuity 随会话快照持久化、随 trim / rotate
 * 接续与 branch 注入流转（同 model-selection 模式）；触发事实 / 闩锁 /
 * 拦截状态不迁移，successor runtime 天然开启新一轮尽职。
 */
export class ContextGuardFeatureInner implements AgentFeature {

  static hooks: HookDeclarations = {
    installUsageGuard: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' as const },
    tripAtStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' as const, role: 'advisor' as const },
    admitAfterTrip: { lifecycle: CoreLifecycle.PreCallStart, kind: 'guard' as const },
    reportRotationOnCallFinish: { lifecycle: CoreLifecycle.CallFinish, kind: 'observe' as const },
  };
  readonly name = 'context-guard';
  readonly dependencies: string[] = [];
  readonly source = __filename.replace(/\\/g, '/');
  readonly description = '接近上下文上限时决定会话如何继续：不干预、打断一次等待人工输入，或自动整理并接续到新会话。';

  private readonly core: ContextGuardCore;
  private mode: ContextGuardMode;
  private strategy: ContextRotationStrategy;
  private attachSummary: boolean;
  private attachRecentUserInput: boolean;
  private readonly allowRotation: boolean;
  private readonly agentId: string;
  private readonly sessionId: string;
  private readonly serverOrigin: string;
  private trip: ContextGuardTrip | null = null;
  /** 过界已挂起、待 StepFinish（本轮已发出的工具结果落地后）触发的打断；值是打断原因 */
  private pendingTripInterrupt: string | null = null;
  /** 触发后拦截机器唤醒；interrupt 态由人工输入解除（= 批准继续），rotate 态由接力换代终结。 */
  private holdMachineWakeups = false;
  /**
   * 越界事件闩锁：本次越界已触发过完整尽职（打断 + 拦截唤醒）。同一事件内
   * （人工批准后维持不拦截）不再重复触发；usage 回落阈值下方时复位，下一次
   * 越界重新触发。mode 不因触发改变——它只属于用户选择。
   */
  private overageHandled = false;
  /** rotate 态待 CallFinish（本轮完全结束）上报的过界事实；null 表示无需上报 */
  private pendingReport: { crossing: ThresholdCrossing; reason: string } | null = null;
  private logger?: FeatureInitContext['logger'];
  private packageInfo: PackageInfo | null = null;
  private callArbiter: any = null;
  private _agent: any = null;

  constructor(config: ContextGuardConfig = {}) {
    this.core = new ContextGuardCore(config.contextLength, config.compressRatio);
    this.allowRotation = config.allowRotation === true;
    // 缺省档按装配能力自适应：线程宿主（allowRotation）默认自动接续（ADR-0040
    // 修订），非线程宿主保持自动打断。用户配置不在这里，由 onInitiate 的
    // ctx.featureConfig 覆盖（按名绑定，ADR-0040 决策 8）。
    this.mode = this.allowRotation ? 'rotate' : 'interrupt';
    this.strategy = 'adaptive';
    this.attachSummary = false;
    this.attachRecentUserInput = false;
    this.agentId = typeof config.agentId === 'string' ? config.agentId.trim() : '';
    this.sessionId = typeof config.sessionId === 'string' ? config.sessionId.trim() : '';
    this.serverOrigin = typeof config.serverOrigin === 'string'
      ? config.serverOrigin.replace(/\/$/, '')
      : '';
  }

  getPackageInfo(): PackageInfo | null {
    if (!this.packageInfo) this.packageInfo = getPackageInfoFromSource(this.source);
    return this.packageInfo;
  }

  getTemplateNames(): string[] {
    return [];
  }

  /**
   * 静态声明（ADR-0040 决策 8）：内容不随构造参数变化。装配能力只约束运行时
   * 行为——未开放 rotate 的实例在构造 / onInitiate / setMode / restoreState
   * 钳制为 interrupt，声明文案已说明。
   */
  getFeatureManifest(): FeatureManifestDefinition {
    return {
      schemaVersion: 1,
      settings: {
        properties: {
          mode: {
            type: 'select',
            title: '接近上限时',
            description: '关闭：不监控也不打断；自动打断：接近上限时打断当前轮，等你输入后继续；自动接续：自动整理当前会话并延续到新会话，无需确认。默认为自动接续；装配未开放接续能力时按自动打断处理。',
            default: 'rotate',
            options: [
              { label: '关闭', value: 'off' },
              { label: '自动打断', value: 'interrupt' },
              { label: '自动接续', value: 'rotate' },
            ],
          },
          strategy: {
            type: 'select',
            title: '接续策略',
            description: '自动接续时如何整理上下文：自适应在精简和摘要之间自动选择，并保留一份摘要；精简优先只裁剪旧内容，默认不额外调用模型；摘要优先压成一份摘要。可在会话内切换，下一次接续生效。',
            default: 'adaptive',
            options: [
              { label: '自适应', value: 'adaptive' },
              { label: '精简优先', value: 'trim' },
              { label: '摘要优先', value: 'summary' },
            ],
            showWhen: { property: 'mode', values: ['rotate'] },
          },
          attachSummary: {
            type: 'boolean',
            title: '精简优先附带摘要',
            description: '仅接续策略为「精简优先」时生效：精简时附一份摘要，接续后不必重读调查过程，每次接续多一次模型调用。这是新对话的默认设置，会话控制面板里可以单独切换。',
            default: false,
            showWhen: { property: 'strategy', values: ['trim'] },
          },
        },
        sections: [{
          id: 'guard',
          title: '上下文接续',
          properties: ['mode', 'strategy', 'attachSummary'],
        }],
      },
    };
  }

  /**
   * 用户配置经框架按名绑定送达（ctx.featureConfig = config.features['context-guard']）。
   * 配置是新对话的初值来源：合法的 mode / strategy / attachSummary 覆盖构造期
   * 缺省档；rotate 在装配未开放时钳制为 interrupt（与 setMode / restoreState
   * 同一规则）；非法或缺省字段保持初值。快照是会话级选择，由
   * declareContinuity 包装器在本方法之后重放，优先于配置；会话内切换只影响
   * 当前会话。
   */
  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    this.logger = ctx.logger;
    const config = ctx.featureConfig;
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      const record = config as Record<string, unknown>;
      const configuredMode = normalizeGuardMode(record.mode);
      if (configuredMode) {
        this.mode = configuredMode === 'rotate' && !this.allowRotation ? 'interrupt' : configuredMode;
      }
      const configuredStrategy = normalizeGuardStrategy(record.strategy);
      if (configuredStrategy) this.strategy = configuredStrategy;
      if (typeof record.attachSummary === 'boolean') this.attachSummary = record.attachSummary;
    }
    this.logger?.info('Context guard initiated', {
      mode: this.mode,
      strategy: this.strategy,
      attachSummary: this.attachSummary,
      allowRotation: this.allowRotation,
      thresholdTokens: this.core.getThresholdTokens(),
    });
  }

  setCallArbiter(arbiter: any): void {
    this.callArbiter = arbiter;
  }

  getStatus(): ContextGuardStatus {
    return {
      mode: this.mode,
      strategy: this.strategy,
      attachSummary: this.attachSummary,
      attachRecentUserInput: this.attachRecentUserInput,
      allowRotation: this.allowRotation,
      trip: this.trip ? { ...this.trip } : null,
      thresholdTokens: this.core.getThresholdTokens(),
    };
  }

  /**
   * 手动切换（badge 循环点击 / 会话控制面板）：全停 ⇄ 保险丝 ⇄ 自动接续。切换即
   * 复位本轮尽职状态（闩锁 / 拦截 / 待上报）——新模式从下一次过界观测重新
   * 开始。rotate 在当前装配未开放时钳制为 interrupt（能力是装配事实）。
   */
  setMode(mode: ContextGuardMode): void {
    const normalized = normalizeGuardMode(mode);
    this.mode = normalized === 'rotate' && !this.allowRotation ? 'interrupt' : (normalized ?? 'interrupt');
    this.holdMachineWakeups = false;
    this.overageHandled = false;
    this.pendingReport = null;
  }

  /**
   * 会话控制面板请求面（宿主通用 feature-comms-request 分支投递；server
   * agent-lifecycle 路由的本地路径发此消息形态，远程保持 ADR-0011 转发）。
   * 旧宿主专用 IPC 分支（context-guard-control / -status）已收编退役。
   */
  async onHostRequest(requestType: string, payload: unknown): Promise<Record<string, unknown>> {
    const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    switch (requestType) {
      case 'status':
        return { ok: true, status: this.getStatus() };
      case 'set': {
        if ('mode' in body) {
          const nextMode = normalizeGuardMode(body.mode);
          if (!nextMode) {
            return { ok: false, code: 'invalid_payload', error: 'mode must be one of off | interrupt | rotate' };
          }
          if (nextMode === 'rotate' && !this.allowRotation) {
            return { ok: false, code: 'rotation_unavailable', error: 'rotation is not enabled for this workspace' };
          }
          this.setMode(nextMode);
        }
        if ('strategy' in body) {
          const nextStrategy = normalizeGuardStrategy(body.strategy);
          if (!nextStrategy) {
            return { ok: false, code: 'invalid_payload', error: 'strategy must be one of adaptive | trim | summary' };
          }
          this.strategy = nextStrategy;
        }
        if ('attachSummary' in body) {
          if (typeof body.attachSummary !== 'boolean') {
            return { ok: false, code: 'invalid_payload', error: 'attachSummary must be a boolean' };
          }
          this.attachSummary = body.attachSummary;
        }
        if ('attachRecentUserInput' in body) {
          if (typeof body.attachRecentUserInput !== 'boolean') {
            return { ok: false, code: 'invalid_payload', error: 'attachRecentUserInput must be a boolean' };
          }
          this.attachRecentUserInput = body.attachRecentUserInput;
        }
        if (!('mode' in body) && !('strategy' in body) && !('attachSummary' in body) && !('attachRecentUserInput' in body)) {
          return { ok: false, code: 'invalid_payload', error: 'mode, strategy or an attach option is required' };
        }
        return { ok: true, status: this.getStatus() };
      }
      default:
        return { ok: false, code: 'operation_unavailable', error: `Unknown requestType: ${requestType}` };
    }
  }

  /**
   * 阈值锚定到当前 LLM 的活元数据：挂载注入值只是初值，每个 CallStart
   * 重算一次。这覆盖两类漂移——会话首轮调用前热切换模型（onLLMSwap 时
   * _agent 尚未捕获）、以及 runtime 启动预设与会话实际模型不一致。
   * meta 缺 contextLength 时保留现值（不做破坏性清空）。
   */
  private syncThresholdFromLiveMeta(agent: any): void {
    const meta = agent?.getLLMMeta?.();
    const cl = Number(meta?.contextLength);
    const cr = Number(meta?.compressRatio);
    if (Number.isFinite(cl) && cl > 0) {
      this.updateThreshold(cl, Number.isFinite(cr) && cr > 0 ? cr : null);
    }
  }

  async installUsageGuard(ctx: any): Promise<void> {
    const agent = ctx?.agent;
    if (!agent) return;
    if (!this._agent) this._agent = agent;
    this.pendingTripInterrupt = null;
    this.syncThresholdFromLiveMeta(agent);
    if (this.mode === 'off') return;
    installChatObserver(agent, (usage) => this.observeUsage(usage, agent));
    this.logger?.info('Context guard is observing LLM usage', {
      mode: this.mode,
      thresholdTokens: this.core.getThresholdTokens(),
    });
  }

  observeUsage(usage: any, agent?: any): boolean {
    // 兜底捕获：真实链路 agent 总是在场（CallStart 已存），直接调用 observeUsage
    // 的路径也能让稍后的 StepFinish 打断拿到 agent 引用。
    if (!this._agent && agent) this._agent = agent;
    if (this.mode === 'off') return false;
    const crossing = this.core.evaluate(usage);
    if (!crossing) {
      // 用量回落到阈值下方：本次越界事件结束，闩锁复位——下一次越界会
      // 重新触发一轮完整尽职。无读数或无阈值时没有新事实，不动闩锁。
      const inputTokens = Number((usage as { inputTokens?: unknown } | null)?.inputTokens);
      const thresholdTokens = this.core.getThresholdTokens();
      if (this.overageHandled && thresholdTokens !== null
        && Number.isFinite(inputTokens) && inputTokens > 0 && inputTokens < thresholdTokens) {
        this.overageHandled = false;
      }
      return false;
    }
    // 同一越界事件已尽职过（人工已批准或接力已处置）：维持不拦截，不再触发。
    if (this.overageHandled) return false;

    this.overageHandled = true;
    this.holdMachineWakeups = true;
    this.trip = {
      at: Date.now(),
      thresholdTokens: crossing.thresholdTokens,
      inputTokens: crossing.inputTokens,
      reason: tripReason(crossing),
      mode: this.mode,
    };
    this.logger?.warn?.('Context guard tripped — deferring interrupt until in-flight tool results land', {
      mode: this.mode,
      inputTokens: crossing.inputTokens,
      thresholdTokens: crossing.thresholdTokens,
    });
    // 排队消息立即退回；打断延后到 StepFinish，避免把本轮已发出的工具调用
    // 中途 abort 成无结果调用。mode 不变：它只属于用户选择（badge 恒显示）。
    // 这里不能调仲裁器的 interruptActive：它会立刻撤销本轮继续权并中止在途
    // 执行段（ADR-0066），本步已发出的工具调用就不会执行。被退回的消息带上
    // 接续原因，观察者才能把接续清扫和普通取消区分开（ADR-0063）。
    const cause = this.mode === 'rotate' ? CONTEXT_ROTATION_INTERRUPT_CAUSE : undefined;
    this.callArbiter?.clearQueued?.(this.trip.reason, cause ? { cause } : undefined);
    this.pendingTripInterrupt = this.trip.reason;
    // rotate 态：本轮完全结束（CallFinish）后上报接续事件，服务端 thread-rotation
    // 执行线程接力（coder 的 ContextRotationTriggerFeature 同构时机）。
    if (this.mode === 'rotate') {
      this.pendingReport = { crossing, reason: this.trip.reason };
    }
    return true;
  }

  /**
   * PreCallStart guard：超限后阻止机器唤醒，人工输入是接管边界。
   * StepFinish guard：过界打断的触发点。此刻本轮 step 已发出的工具调用均已
   * 执行完毕、结果已写入上下文。触发 interrupt 后由下一个 step 头部的信号
   * 检查收尾（终态 cancelled）；若本步本就是无工具调用的自然收尾步，信号
   * 不被消费、本轮照常自然结束（与既有过界竞态行为一致）。
   */
  async admitAfterTrip(ctx: any): Promise<Decision> {
    if (!this.holdMachineWakeups) return Decision.Continue;
    const kind = ctx?.options?.kind;
    if (kind === 'reminder') {
      return Decision.Deny;
    }
    // A user input is the explicit handoff boundary: after it is admitted,
    // the user owns the decision whether to continue despite the context size.
    if (kind !== 'resume') this.holdMachineWakeups = false;
    return Decision.Continue;
  }

  async tripAtStepFinish(_ctx: any): Promise<Decision> {
    const reason = this.pendingTripInterrupt;
    if (!reason) return Decision.Continue;
    this.pendingTripInterrupt = null;
    this.logger?.info?.('Context guard: interrupting the call after tool results landed');
    // rotate 态的打断是接续移交的一部分：申报原因供观察者区分「用户手动打断」
    // 与「接续打断」（interrupt 态是等待人工的暂停，不申报。轮次终态对用户
    // 而言确实停在那里，「已取消」反馈是诚实的）。
    const cause = this.mode === 'rotate' ? CONTEXT_ROTATION_INTERRUPT_CAUSE : undefined;
    // 仲裁器在场时经它撤销本轮继续权，排队消息的清扫与 interrupted 通知随这次
    // 调用发出。随后的 agent.interrupt 对已撤销的轮不做任何事，留给没有仲裁器
    // 的装配打断本轮。
    this.callArbiter?.interruptActive?.(reason, cause ? { cause } : undefined);
    if (typeof this._agent?.interrupt === 'function') {
      this._agent.interrupt(cause);
    }
    return Decision.Continue;
  }

  /**
   * CallFinish：rotate 态本轮完全结束后上报接续事件（同
   * ContextRotationTriggerFeature 的通道与时机——此刻上下文已定稿，服务端
   * 接力退役 runtime 触发的 flush 读到的是完整快照）。载荷携带会话级策略，
   * thread-rotation 有载荷用载荷、无载荷回落 APP 级判定链（coder / memo 不变）。
   */
  async reportRotationOnCallFinish(_ctx: any): Promise<void> {
    const pending = this.pendingReport;
    if (!pending) return;
    this.pendingReport = null;
    this.reportRotationEvent(pending.crossing, pending.reason);
  }

  private reportRotationEvent(crossing: ThresholdCrossing, reason: string): void {
    if (this.mode !== 'rotate' || !this.serverOrigin || !this.agentId || !this.sessionId || typeof fetch !== 'function') {
      return;
    }
    void fetch(`${this.serverOrigin}/protoclaw/context_guard_event`, {
      method: 'POST',
      headers: internalAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        agentId: this.agentId,
        sessionId: this.sessionId,
        strategy: this.strategy,
        attachSummary: this.attachSummary,
        attachRecentUserInput: this.attachRecentUserInput,
        contextGuard: {
          blocked: true,
          blockedAt: Date.now(),
          thresholdTokens: crossing.thresholdTokens,
          inputTokens: crossing.inputTokens,
          reason,
        },
      }),
    }).catch((error) => {
      this.logger?.warn?.('Context guard rotation event sync failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * continuity 白名单：模式、策略与两个增强开关迁移（快照随会话持久化、
   * 接续 / 分支读旧写新）；触发事实 / 闩锁 / 拦截状态不迁移——successor
   * runtime 天然开启新一轮尽职。
   */
  captureState(): {
    schemaVersion: number;
    mode: ContextGuardMode;
    strategy: ContextRotationStrategy;
    attachSummary: boolean;
    attachRecentUserInput: boolean;
  } {
    return {
      schemaVersion: 1,
      mode: this.mode,
      strategy: this.strategy,
      attachSummary: this.attachSummary,
      attachRecentUserInput: this.attachRecentUserInput,
    };
  }

  /**
   * 按 origin 区分恢复（ADR-0034 决策 2 链级当前状态原则，同 model-selection）：
   * rollback 保留当前值；接续 / 分支导入按快照入账。rotate 在当前装配未开放
   * 时钳制为 interrupt——能力是装配事实，快照不能越权。非法或缺省字段保持
   * 当前值（防御性读取，不因坏快照打断恢复链路）。
   */
  async restoreState(snapshot: unknown, ctx?: RestoreContext): Promise<void> {
    if (!snapshot || typeof snapshot !== 'object') return;
    if (ctx?.origin?.kind === 'rollback') return;
    const raw = snapshot as Record<string, unknown>;
    const mode = normalizeGuardMode(raw.mode);
    if (mode) {
      this.mode = mode === 'rotate' && !this.allowRotation ? 'interrupt' : mode;
    }
    const strategy = normalizeGuardStrategy(raw.strategy);
    if (strategy) this.strategy = strategy;
    if (typeof raw.attachSummary === 'boolean') this.attachSummary = raw.attachSummary;
    if (typeof raw.attachRecentUserInput === 'boolean') this.attachRecentUserInput = raw.attachRecentUserInput;
  }

  /**
   * 换模型（热切换）后按新模型元数据重算阈值。
   */
  updateThreshold(contextLength: number | null, compressRatio: number | null): void {
    this.core.updateThreshold(contextLength, compressRatio);
    this.logger?.info('Context guard threshold updated', { thresholdTokens: this.core.getThresholdTokens() });
  }

  /**
   * 换模型（热切换）后按新模型元数据重算阈值，并把 usage observer 重装到
   * 新 llm 上：setLLM 替换整个 agent.llm 引用，旧对象上的 chat 包装随之
   * 作废；单轮 ReAct 会话中途不会再有 CallStart 重装窗口，不在此刻重装
   * 触发器将对 swap 之后的全部用量失明。
   */
  onLLMSwap(_newLLM: any, _oldLLM: any): void {
    const meta = this._agent?.getLLMMeta?.();
    if (meta) {
      this.updateThreshold(
        typeof meta.contextLength === 'number' ? meta.contextLength : null,
        typeof meta.compressRatio === 'number' ? meta.compressRatio : null,
      );
    }
    if (this.mode !== 'off') {
      installChatObserver(this._agent, (usage) => this.observeUsage(usage, this._agent));
    }
  }
}

/**
 * continuity 自声明包装：{mode, strategy, attachSummary, attachRecentUserInput}
 * 随会话快照持久化、随 trim / rotate
 * 接续与 branch 注入流转（protocol 'claw.context-guard-continuity.v1'，
 * importMode replace——restoreState 自身按 origin / allowRotation 区分语义）。
 * 协议在 server/context-continuity/feature-continuity.js 的 PROTOCOL_ADAPTERS
 * 不登记（通用透传）。
 */
export const ContextGuardFeature = declareContinuity(ContextGuardFeatureInner, {
  protocol: 'claw.context-guard-continuity.v1',
  importMode: 'replace',
});

/**
 * 线程宿主（coder）的自动接力触发器。
 *
 * 过界时退回排队消息并挂起打断；本轮已发出的工具调用执行完、结果写入上下文
 * （StepFinish guard）后再中断本轮，本轮完全结束（CallFinish）时上报
 * /protoclaw/context_guard_event，由服务端 thread-rotation 执行 trim+摘要接力。
 * 上报时机会话上下文已是完整快照——服务端退役 runtime 触发的 flush 不会截走
 * 工具结果，摘要不会基于失真的中间状态生成。装配即确定，无配置——它的存在
 * 本身就是「该工作空间的上下文管理方式是自动接力」这一装配决策的表达。
 *
 * triggered 一次性锁定是设计语义而非缺陷，逐场景论证（不要当 bug「修」成
 * 自动重武装）：
 *   - begin 被 thread_held 拒绝 → 归档窗口，线程即将终局，重试无对象；
 *   - 被 handoff_in_progress / head_mismatch 拒绝 → 竞争者正在/已完成接力，
 *     successor 换代后是全新 runtime + 全新 feature 实例（triggered 天然复位）；
 *   - 存储失败 → server 侧问题，立即重试同样失败；
 *   - apply/compact 失败 → 旧 runtime 已退役，触发器随 runtime 终止；
 *   - 上报 fetch 失败 → server 不可达，此刻一切托管机制均已失效。
 * 若改为按轮重置，上下文持续超阈时每一轮都会被打断去重试一次注定失败的
 * 接力（每轮打断的 UX 代价远大于残留风险）。唯一残留：非归档的手动
 * setHold 解冻后旧 head 不再有自动接力——行政冻结本就是宿主亲自手续，
 * 善后责任在宿主；批次三 R2 恢复管线落地后由恢复管线接管死活判定。
 */
export class ContextRotationTriggerFeature implements AgentFeature {

  static hooks: HookDeclarations = {
    installUsageObserver: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' as const },
    tripAtStepFinish: { lifecycle: CoreLifecycle.StepFinish, kind: 'guard' as const, role: 'advisor' as const },
    reportRotationOnCallFinish: { lifecycle: CoreLifecycle.CallFinish, kind: 'observe' as const },
  };
  readonly name = 'context-rotation-trigger';
  readonly dependencies: string[] = [];
  readonly source = __filename.replace(/\\/g, '/');
  readonly description = '线程宿主会话接近上下文上限时自动打断本轮并触发接力，无需人工确认。';

  private readonly core: ContextGuardCore;
  private readonly agentId: string;
  private readonly sessionId: string;
  private readonly serverOrigin: string;
  private readonly onTrip: ContextRotationTriggerConfig['onTrip'];
  private triggered = false;

  /** 过界已挂起、待 StepFinish（本轮已发出的工具结果落地后）触发的打断；值是打断原因 */
  private pendingTripInterrupt: string | null = null;
  /** 待 CallFinish（本轮完全结束）上报的过界事实；null 表示无需上报 */
  private pendingReport: { crossing: ThresholdCrossing; reason: string } | null = null;
  private logger?: FeatureInitContext['logger'];
  private packageInfo: PackageInfo | null = null;
  private callArbiter: any = null;
  private _agent: any = null;

  constructor(config: ContextRotationTriggerConfig = {}) {
    this.core = new ContextGuardCore(config.contextLength, config.compressRatio);
    this.agentId = typeof config.agentId === 'string' ? config.agentId.trim() : '';
    this.sessionId = typeof config.sessionId === 'string' ? config.sessionId.trim() : '';
    this.serverOrigin = typeof config.serverOrigin === 'string'
      ? config.serverOrigin.replace(/\/$/, '')
      : '';
    this.onTrip = typeof config.onTrip === 'function' ? config.onTrip : undefined;
  }

  getPackageInfo(): PackageInfo | null {
    if (!this.packageInfo) this.packageInfo = getPackageInfoFromSource(this.source);
    return this.packageInfo;
  }

  getTemplateNames(): string[] {
    return [];
  }

  async onInitiate(ctx: FeatureInitContext): Promise<void> {
    this.logger = ctx.logger;
    this.logger?.info('Context rotation trigger initiated', {
      thresholdTokens: this.core.getThresholdTokens(),
      agentId: this.agentId || null,
      sessionId: this.sessionId || null,
    });
  }

  setCallArbiter(arbiter: any): void {
    this.callArbiter = arbiter;
  }

  /** 阈值锚定到当前 LLM 的活元数据，语义同交互壳的 syncThresholdFromLiveMeta。 */
  private syncThresholdFromLiveMeta(agent: any): void {
    const meta = agent?.getLLMMeta?.();
    const cl = Number(meta?.contextLength);
    const cr = Number(meta?.compressRatio);
    if (Number.isFinite(cl) && cl > 0) {
      this.updateThreshold(cl, Number.isFinite(cr) && cr > 0 ? cr : null);
    }
  }

  async installUsageObserver(ctx: any): Promise<void> {
    const agent = ctx?.agent;
    if (!agent) return;
    if (!this._agent) this._agent = agent;
    this.syncThresholdFromLiveMeta(agent);
    if (this.triggered) return;
    installChatObserver(agent, (usage) => this.observeUsage(usage, agent));
    this.logger?.info('Context rotation trigger is observing LLM usage', {
      thresholdTokens: this.core.getThresholdTokens(),
    });
  }

  observeUsage(usage: any, agent?: any): boolean {
    // 兜底捕获，语义同交互壳 ContextGuardFeature.observeUsage。
    if (!this._agent && agent) this._agent = agent;
    if (this.triggered) return false;
    const crossing = this.core.evaluate(usage);
    if (!crossing) return false;

    this.triggered = true;
    const reason = tripReason(crossing);
    this.logger?.warn?.('Context rotation trigger fired — deferring interrupt until in-flight tool results land', {
      inputTokens: crossing.inputTokens,
      thresholdTokens: crossing.thresholdTokens,
      agentId: this.agentId || null,
      sessionId: this.sessionId || null,
    });
    // 排队消息立即退回；打断延后到 StepFinish（工具结果落地后），上报延后到
    // CallFinish（本轮完全结束），此时服务端接力退役 runtime 触发的 flush 读到
    // 的是完整上下文快照。
    // 这里不能调仲裁器的 interruptActive：它会立刻撤销本轮继续权并中止在途
    // 执行段（ADR-0066），本步已发出的工具调用就不会执行。
    this.callArbiter?.clearQueued?.(reason, { cause: CONTEXT_ROTATION_INTERRUPT_CAUSE });
    this.pendingTripInterrupt = reason;
    this.pendingReport = { crossing, reason };
    return true;
  }

  /**
   * StepFinish guard：过界打断的触发点（语义同交互壳 ContextGuardFeature）。
   * 此刻本轮 step 已发出的工具调用均已执行完毕、结果已写入上下文。
   */
  async tripAtStepFinish(_ctx: any): Promise<Decision> {
    const reason = this.pendingTripInterrupt;
    if (!reason) return Decision.Continue;
    this.pendingTripInterrupt = null;
    this.logger?.info?.('Context rotation trigger: interrupting the call after tool results landed', {
      agentId: this.agentId || null,
      sessionId: this.sessionId || null,
    });
    // 触发器本身就是「该会话的上下文管理方式是自动接力」的装配表达，打断恒
    // 申报接续原因（观察者据此区分用户手动打断）。
    // 仲裁器在场时经它撤销本轮继续权，排队消息的清扫与 interrupted 通知随这次
    // 调用发出。随后的 agent.interrupt 对已撤销的轮不做任何事，留给没有仲裁器
    // 的装配打断本轮。
    this.callArbiter?.interruptActive?.(reason, { cause: CONTEXT_ROTATION_INTERRUPT_CAUSE });
    if (typeof this._agent?.interrupt === 'function') {
      this._agent.interrupt(CONTEXT_ROTATION_INTERRUPT_CAUSE);
    }
    return Decision.Continue;
  }

  /**
   * CallFinish：本轮完全结束后上报接力事件（onTrip 回调 + HTTP）。此时会话
   * 上下文已定稿，服务端 thread-rotation 退役 runtime 触发的 flush 不会
   * 截走工具结果。
   */
  async reportRotationOnCallFinish(_ctx: any): Promise<void> {
    const pending = this.pendingReport;
    if (!pending) return;
    this.pendingReport = null;
    // 进程内承接（plain agent 宿主模式）：回调失败不吞掉 HTTP 上报。
    try {
      this.onTrip?.({
        at: Date.now(),
        thresholdTokens: pending.crossing.thresholdTokens,
        inputTokens: pending.crossing.inputTokens,
        reason: pending.reason,
      });
    } catch (error) {
      this.logger?.warn?.('Context rotation onTrip callback failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    this.reportRotationEvent(pending.crossing, pending.reason);
  }

  private reportRotationEvent(crossing: ThresholdCrossing, reason: string): void {
    if (!this.serverOrigin || !this.agentId || !this.sessionId || typeof fetch !== 'function') return;
    void fetch(`${this.serverOrigin}/protoclaw/context_guard_event`, {
      method: 'POST',
      headers: internalAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        agentId: this.agentId,
        sessionId: this.sessionId,
        contextGuard: {
          blocked: true,
          blockedAt: Date.now(),
          thresholdTokens: crossing.thresholdTokens,
          inputTokens: crossing.inputTokens,
          reason,
        },
      }),
    }).catch((error) => {
      this.logger?.warn?.('Context rotation event sync failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  updateThreshold(contextLength: number | null, compressRatio: number | null): void {
    this.core.updateThreshold(contextLength, compressRatio);
    this.logger?.info('Context rotation threshold updated', { thresholdTokens: this.core.getThresholdTokens() });
  }

  /**
   * 换模型（热切换）后按新模型元数据重算阈值，并重装 usage observer
   * （语义同交互壳 ContextGuardFeature.onLLMSwap：单轮 ReAct 会话中途
   * 没有 CallStart 重装窗口，swap 后不重装即失明）。
   */
  onLLMSwap(_newLLM: any, _oldLLM: any): void {
    const meta = this._agent?.getLLMMeta?.();
    if (meta) {
      this.updateThreshold(
        typeof meta.contextLength === 'number' ? meta.contextLength : null,
        typeof meta.compressRatio === 'number' ? meta.compressRatio : null,
      );
    }
    if (!this.triggered) {
      installChatObserver(this._agent, (usage) => this.observeUsage(usage, this._agent));
    }
  }
}
