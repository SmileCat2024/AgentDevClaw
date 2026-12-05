/**
 * Thread Rotation — 线程宿主的上下文接力执行器
 *
 * context-rotation-trigger 事件（会话上下文到达阈值并打断当前轮）后，
 * 由被触发的会话定位其所属线程并执行 trim+摘要接力：
 *   1. beginSessionSuccession：原子写入交接挡板并播种接续恢复指令（R3，
 *      框架 beginSessionHandoff 同笔事务，幂等键绑移交易）；播种是自动
 *      接续专属——手动接续（compact_and_resume 路由）传
 *      seedContinuation=false 免播，变换完成后新 head 停住等真实输入；
 *      接力期间新指令保持 pending；
 *   2. 退役旧 head runtime：等待包含持久化结果的 session-exited 确认；成功保存后
 *      才允许读取 Session 快照，保存失败则接续失败；
 *   3. compactAndResumeCurrentSession：trim-transcript + 摘要 + 启动 successor
 *      （compact / summary / trim 共享的 successor 创建入口）；
 *   4. commitSuccession：接力提交点（thread-succession.js）——successor
 *      READY 才推进线程 head 并投递暂存指令，READY 失败落
 *      successor_runtime_not_ready；
 *   5. 追加接力恢复指令并投递给新 head。
 *
 * 判定基准：被触发的会话是否为某活跃线程的 head（findThreadByHeadSession）。
 * 处于线程环境（thread）则触发接力；纯 session 会话无线程，天然 no-op。
 * 与 agent 归属哪个工作空间无关——「哪些 workspace 自动建线程」是
 * integration 层的环境策略（THREAD_HOST_AGENT_IDS），不在本层判定。
 *
 * 门禁消费（K11/A9）：begin 未立挡板（closed / held / 在办移交 / head 换代 /
 * 存储失败）时零副作用退出——不退役 runtime、不写 rotation_failed；挡板
 * 归在办移交或归档事务属主，本流程没有失败记录的立卷资格。apply 的
 * applied:false 已由 integration 侧落 rotation_failed（K3 守卫拦截迟到失败），
 * 此处只退役旧 runtime（触发器已一次性消耗）并如实上报。
 *
 * 失败路径（T002）：退役旧 runtime，线程标记 rotation_failed 并落失败
 * 阶段（compact_or_successor / successor_runtime_not_ready 等）+ 挡板
 * 显式收敛；旧 head 保持有效，pending 工作归属不丢失，不重放原始指令。
 *
 * 依赖由 server.js 注入（sessionApi / stopManagedAgent）；线程侧只依赖
 * threadControl（core + board 装配，见 thread-controller.js）、
 * threadIntegration 与 threadSuccession（共享提交点），
 * 不含任何上层产品语义。
 */

import { isSuccessionGateFailure } from './thread-integration.js';
import { cleanSessionText } from '../shared/string-helpers.js';
import { ROTATION_KEEP_RECENT_TOOL_BATCHES } from '../context-continuity/handoff-package.js';

export function createThreadRotationService({
  sessionApi,
  stopManagedAgent,
  threadIntegration,
  threadControl,
  threadSuccession,
  resolveRotationStrategy,
} = {}) {
  if (!sessionApi || typeof sessionApi.updateSessionIndex !== 'function'
    || typeof sessionApi.compactAndResumeCurrentSession !== 'function'
    || typeof stopManagedAgent !== 'function' || !threadIntegration || !threadControl) {
    throw new Error('createThreadRotationService requires session and thread dependencies');
  }
  const threadCore = threadControl.core;
  // T002：commit 走共享提交点；未注入（旧装配/测试 stub）时保持既有
  // apply/fail 路径，行为不变。
  const commitHead = threadSuccession && typeof threadSuccession.commitSuccession === 'function'
    ? threadSuccession.commitSuccession.bind(threadSuccession)
    : null;
  const failHandoff = threadSuccession && typeof threadSuccession.failSuccession === 'function'
    ? threadSuccession.failSuccession.bind(threadSuccession)
    : null;

  /** 同一 session 的接力防重入（guard 事件可能随 call 结束多次上报） */
  const inflight = new Map();

  /**
   * 退役过阈旧 runtime（无屏障温和停机）。失败不阻断接续结果，但必须留痕：
   * 退役失败的 runtime 会作为僵尸 head 存活，继续接收注定超限/前提为假的
   * 投递（wt-58471cd9 链），静默吞错会让僵尸来源无从排查。
   */
  async function retireRuntime(agentId, sessionId) {
    try {
      await stopManagedAgent(agentId, sessionId);
    } catch (error) {
      console.error(`[thread-rotation] failed to retire over-threshold runtime ${agentId}::${sessionId}:`, error?.message || error);
    }
  }

  /** 策略解析包装：未注入解析器（旧装配/测试 stub）按未声明（组合语义）。 */
  async function resolveRotationStrategyOption(agentId) {
    if (typeof resolveRotationStrategy !== 'function') return null;
    try {
      return await resolveRotationStrategy(agentId);
    } catch (error) {
      console.warn('[thread-rotation] rotation strategy resolve failed (falling back to combined):', error?.message || error);
      return null;
    }
  }

  /**
   * 策略 → handoff 调用面（policy + appendSummary + includeRecentUserInput）。
   *
   * 两个增强开关由会话控制面板按当前策略提供，只在对应策略下生效：
   * - 纯精简 + attachSummary：复用组合变换（裁剪 + 摘要追加），等价于
   *   appendSummary 路径，不新增变换。
   * - 纯摘要 + attachRecentUserInput：摘要包附带用户最近输入提醒块（appendix），
   *   由 runtime 以 system reminder 注入，不改 seed 骨架。
   */
  function buildRotationHandoffOptions(strategy, rotationOptions = {}) {
    const attachSummary = rotationOptions?.attachSummary === true;
    const attachRecentUserInput = rotationOptions?.attachRecentUserInput === true;
    if (strategy === 'trim') {
      return {
        policy: { strategy: 'trim-transcript', keepRecentToolBatches: ROTATION_KEEP_RECENT_TOOL_BATCHES },
        appendSummary: attachSummary,
      };
    }
    if (strategy === 'summary') {
      return {
        policy: { strategy: 'summarized-nine-section' },
        appendSummary: false,
        includeRecentUserInput: attachRecentUserInput,
      };
    }
    if (strategy === 'adaptive') {
      return { policy: { strategy: 'adaptive' }, appendSummary: false };
    }
    // 组合 trim+追加摘要（现状语义）：mode trim-transcript-with-summary，
    // 摘要 system message 追加到 seed 尾部。
    return { policy: { strategy: 'trim-transcript' }, appendSummary: true };
  }

  /**
   * 会话级接续策略载荷（context_guard_event 携带）：仅接受三个枚举值，
   * 其他值（含 undefined / 旧版未携带）一律视为未声明，回落 APP 级判定链。
   */
  function normalizeSessionStrategy(strategy) {
    return strategy === 'trim' || strategy === 'summary' || strategy === 'adaptive' ? strategy : null;
  }

  async function rotate(agentId, sessionId, sessionStrategy = null, rotationOptions = {}) {
    const thread = await threadCore.findThreadByHeadSession(agentId, sessionId);
    if (!thread || thread.status === 'closed') return null;
    // T005：删除中的线程不启动接力（与 integration.beginSessionSuccession /
    // succession.commitSuccession 的 thread_deleting 预检同源）。deleting
    // 窗口（begin 后 / seal 前）线程未 closed，若此处放行会启动接力并
    // 产生孤儿 successor。
    if (thread.deleting === true) return null;

    // 声明档在接力开始时解析：begin 事件与产物构造共用它。此处只知道配置
    // 声明了什么，还不知道 adaptive 会定档到哪一档（那要等试探结果），所以
    // begin 事件记声明档。'combined' 表示未声明的组合语义。
    // 解析只读工作空间配置（readWorkspaceResourcePolicies 有内存缓存），不触碰
    // 线程状态；挡板（beginSessionSuccession）仍是所有线程副作用之前的唯一闸口。
    const resolvedStrategy = normalizeSessionStrategy(sessionStrategy) ?? await resolveRotationStrategyOption(agentId);
    const declaredReason = resolvedStrategy || 'combined';

    const begun = await threadIntegration.beginSessionSuccession({ agentId, sessionId, reason: declaredReason });
    if (!begun?.applied) {
      // 挡板未立（gate 拒绝 / 无线程竞态 / 存储失败）：本流程未开始，
      // 零副作用退出。gate 场景在办状态归其属主，退役 runtime 或写
      // rotation_failed 都是对别人的移交/归档事务的破坏。
      return {
        applied: false,
        reason: isSuccessionGateFailure(begun) ? 'begin_rejected' : (begun?.reason || 'begin_rejected'),
        error: begun?.error || null,
      };
    }

    try {
      await stopManagedAgent(agentId, sessionId, { waitForPersistence: true, forSuccession: true });
      const result = await sessionApi.compactAndResumeCurrentSession({
        preferredAgentId: agentId,
        sessionId,
        // 接续策略（设计定案 2026-10-18，声明驱动三选一）：
        //   'trim'     → 纯精简（保最近五批工具调用与结果，无 LLM 开销）
        //   'summary'  → 九段式纯摘要
        //   'adaptive' → 自适应阶梯（试探 trim 定档，见 adaptive-rotation.js）
        //   null（未声明，如 memo 等未声明权限项的线程宿主）→ 维持组合
        //   trim+追加摘要（现状语义，试验不波及其他宿主）。
        // 策略每次接力现读：会话级载荷（交互守卫的自动接续态随事件上报）优先，
        // 无载荷回落 APP 级判定链（用户覆盖 > 作者默认），改配置对下一次接力即时生效。
        ...buildRotationHandoffOptions(resolvedStrategy, rotationOptions),
        startRuntime: true,
      });
      const nextSessionId = cleanSessionText(result?.session?.id);
      if (!nextSessionId) {
        throw Object.assign(
          new Error('Trim compaction did not create a successor session'),
          { code: 'compact_or_successor' },
        );
      }
      // 实际执行档位：adaptive 由试探结果定档（adaptive.tier，取
      // trim-summary / summary），其余档声明即实际。endKind 记的是「这一棒
      // 以什么方式结束」，所以这里必须是实际档而非声明档——否则 adaptive
      // 定档到 trim-summary 的接力会被记成 adaptive，审计看不出真正走了哪条路径。
      const executedTier = cleanSessionText(result?.adaptive?.tier) || resolvedStrategy || 'combined';
      // T002 接力提交点：successor READY（result.agent 为 ready 证据）
      // 之前不得成为有效 head；失败由提交点落阶段与原因。
      const commit = commitHead
        ? await commitHead({
          agentId,
          fromSessionId: sessionId,
          toSessionId: nextSessionId,
          reason: executedTier,
          successorReady: result?.agent != null,
          allowJobResume: true,
        })
        : await threadIntegration.applySessionSuccession({
          agentId,
          fromSessionId: sessionId,
          toSessionId: nextSessionId,
          reason: executedTier,
          // 自动接续（默认 true，显式声明）：unresolved 清单强制进后继首轮
          seedContinuation: true,
        });
      if (!commit.applied) {
        // 提交失败（未 READY / 身份门 / 并发 void）：线程未推进，本棒
        // 不追加恢复指令、不做补投递——pending 工作归属留在旧 head。
        // 旧 runtime 上下文已过阈值（且触发器已一次性消耗），同样退役：
        // 与生成阶段失败同语义，留着只会接收注定超限的后续投递。
        await retireRuntime(agentId, sessionId);
        return {
          applied: false,
          threadId: thread.threadId,
          reason: commit.reason || 'handoff_failed',
          stage: commit.stage,
          error: commit.error || 'succession commit was not applied',
        };
      }
      // 恢复指令由框架 beginSessionHandoff 在 begin 时同笔播种（R3），
      // 提交点只负责推进 head 与补投递，不再二次追加。
      await threadIntegration.tryDeliver(thread.threadId);
      return { applied: true, threadId: thread.threadId, headSessionId: nextSessionId };
    } catch (error) {
      // 接力失败时同样退役旧 runtime：其上下文已过阈值且触发器已一次性
      // 消耗，留着只会接收注定超限的后续投递。
      await retireRuntime(agentId, sessionId);
      // T002：失败阶段取错误 code（生成阶段 compact_or_successor 等），
      // 经共享失败收敛落盘并收敛挡板。
      const stage = error.code || 'compact_or_successor';
      const failCall = failHandoff
        ? failHandoff({
          agentId,
          fromSessionId: sessionId,
          reason: 'context_rotation_failed',
          stage,
          error: error instanceof Error ? error.message : String(error),
        })
        : threadIntegration.failSessionSuccession({
          agentId,
          sessionId,
          reason: 'context_rotation_failed',
          stage,
          error: error instanceof Error ? error.message : String(error),
        });
      await failCall.catch((failure) => {
        console.error('[thread-rotation] failed to persist rotation_failed:', failure?.message || failure);
      });
      return { applied: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * context guard 事件入口：被阻断的会话是某活跃线程的 head 时执行接力。
   * 纯 session 会话（无线程）：no-op，保持纯会话语义不变。
   * sessionStrategy：会话级接续策略载荷（交互守卫的自动接续态上报），
   * 有效值优先于 APP 级判定链，无效/未携带回落。
   */
  async function handleContextGuard(agentId, sessionId, sessionStrategy = null, rotationOptions = {}) {
    const normalizedAgentId = String(agentId || '').trim();
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedAgentId || !normalizedSessionId) return null;

    if (inflight.has(normalizedSessionId)) return inflight.get(normalizedSessionId);
    const task = rotate(normalizedAgentId, normalizedSessionId, sessionStrategy, rotationOptions)
      .finally(() => inflight.delete(normalizedSessionId));
    inflight.set(normalizedSessionId, task);
    return task;
  }

  /**
   * 手动恢复入口：对一条接续失败的线程重做一次接力。
   *
   * 执行体就是 rotate() 本身——恢复与自动接续走同一条链路（同一份
   * beginSessionSuccession / compactAndResumeCurrentSession / commitSuccession），
   * 策略解析链也一致（会话级载荷 → 用户覆盖 → 作者默认 → 组合语义），
   * 因此「手动触发一次」产生的行为与自动接续完全相同。
   *
   * 不引入状态复位语义：框架 beginSessionHandoff 的守卫只拦 closed 与
   * head_mismatch，不拦 rotation_failed；失败路径已由 abortPendingSuccession
   * 清掉挡板。所以 rotation_failed → rotating → open 这条路径本就通，
   * 重试成功经 handoff_completed 自然把 status 带回 open，失败事实保留在
   * lifecycleEvents 供审计。
   *
   * 前置条件只有一项：旧 head runtime 必须可被退役。失败路径已把旧 head
   * 退役，此时 stopManagedAgent({waitForPersistence:true}) 会抛
   * 「runtime is unavailable before persistence confirmation」。自动接续
   * 天然具备的前置在这里补上——先经 ensureHeadRuntime 拉起旧 head（与
   * /commands、重启恢复共用同一闸），再走 rotate()。
   *
   * @param {object} opts
   * @param {string} opts.agentId
   * @param {string} opts.sessionId - 线程当前 head 会话
   * @param {string|null} [opts.strategy] - 会话级策略载荷（同自动接续语义）
   * @param {Function} [opts.ensureHeadRuntime] - head runtime 就绪闸
   */
  async function resumeRotation({ agentId, sessionId, strategy = null, rotationOptions = {}, ensureHeadRuntime } = {}) {
    const normalizedAgentId = String(agentId || '').trim();
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedAgentId || !normalizedSessionId) {
      return { applied: false, reason: 'invalid_session' };
    }
    // 同一线程的接力进行中：不重复发起（手点两次 / 与自动接续竞态）。
    if (inflight.has(normalizedSessionId)) {
      return { applied: false, reason: 'rotation_in_flight' };
    }
    if (typeof ensureHeadRuntime === 'function') {
      const wake = await ensureHeadRuntime(normalizedAgentId, normalizedSessionId)
        .catch((error) => ({ ok: false, code: 'runtime_wake_failed', message: error?.message || String(error) }));
      if (wake && wake.ok === false) {
        return {
          applied: false,
          reason: 'head_runtime_unavailable',
          code: wake.code || 'runtime_wake_failed',
          error: wake.message || null,
        };
      }
    }
    return handleContextGuard(normalizedAgentId, normalizedSessionId, normalizeSessionStrategy(strategy), rotationOptions);
  }

  return { handleContextGuard, resumeRotation };
}
