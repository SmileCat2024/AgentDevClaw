/**
 * Plain agent 进程内上下文自接力 — thread-rotation 的单进程镜像
 *
 * workspace coder 的过界接力由 server 侧 thread-rotation 执行（handoff 包
 * 落盘 + successor runtime 启动 + head 推进 + 指令补投）；plain agent 是
 * CLI 单进程 runtime，同一套语义在进程内收敛：
 *
 *   1. context-rotation-trigger 过界打断当前轮（onTrip 回调）；
 *   2. saveSession 落盘源会话 → 读取快照；
 *   3. 框架权威组合变换 TrimTranscriptWithSummaryTransformation 产出
 *      SuccessorSeed（Claw 装配层 runTrimTranscriptWithSummary：快照 +
 *      continuity 装饰 + 模型预设注入，与 compact / summary 共享实现）；
 *   4. 组装 HandoffSeedPayload（不落 handoff 包文件——进程内接力没有
 *      跨进程传输需求，seed 直接交给新 agent 实例）；
 *   5. 退役旧 agent，构建 successor（新 LLM 实例 + 底座 + metadata
 *      features + HandoffSeedFeature + constructContext 状态导入），
 *      以框架 R3 恢复指令语义续跑原目标。
 *
 * 每轮接力 = 全新 agent 实例 + 全新模型实例，context-rotation-trigger 的
 * 一次性熔丝随实例重建（与 thread 接力的 successor 换代同一语义）。
 * 接力链路记录在 session index（parentSessionId / resumeMode），最终结果
 * 报告 head session。
 */

import { CONTINUITY_PACKAGE_SCHEMA_VERSION } from '@agentdevjs/core';
import { runTrimTranscriptWithSummary } from '../server/context-continuity/trim-appended-summary.js';
import { applyContinuityToolPolicy } from '../server/context-continuity/feature-continuity.js';

/**
 * 恢复指令。措辞逐字对齐框架 WorkThread 的 R3 官方默认
 * （core/workthread/core.ts DEFAULT_SUCCESSION_INSTRUCTION——dist 未在
 * core 公共入口 re-export，无法 import，故此处按源同步，措辞改动须两处
 * 同步）；plain 场景额外附带原目标，因为 plain 接力没有线程 Inbox 的
 * 指令暂存面，原目标需要显式随行。
 */
function composeSuccessionInstruction(initialGoal) {
  // R3 段落逐字对齐框架（core/workthread/core.ts join('') 连接）；plain
  // 场景无指令 Inbox，原目标以独立段落显式随行。
  const instruction = [
    '上下文已精简接续。继续工作前，请先审视当前任务状态：重新阅读仍然涉及的关键文件以确认其最新内容，',
    '回顾上文中的关键结论、约定与未完成事项，核对进度后再决定下一步动作。',
  ].join('');
  return initialGoal ? `${instruction}\n\n本次运行的原始任务：${initialGoal}` : instruction;
}

function newPlainSessionId() {
  return `plain-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export { newPlainSessionId };

function failureResult({ sessionId, initialSessionId, successions, outcome, error, status, saveError, indexError }) {
  // initialSessionId 由调用点显式传入（所有失败收敛路径都必须携带，
  // 与成功返回的契约一致）；sessionId 必须是已落盘会话（persistedHead），
  // result 的消费者要能据 sessionId 加载会话文件。
  return {
    ok: false,
    status: status || 'failed',
    response: outcome?.response || null,
    sessionId,
    initialSessionId,
    successions,
    error,
    callOutcome: outcome,
    ...(saveError ? { saveError } : {}),
    ...(indexError ? { indexError } : {}),
  };
}

/**
 * 进程内执行一次带上下文自接力的 agent 调用。
 *
 * @param {object} params
 * @param {string} params.initialGoal - 原始目标（--goal）
 * @param {string} params.initialSessionId
 * @param {import('@agentdevjs/core').FileSessionStore} params.sessionStore
 * @param {object} params.trimSource - 组合变换的模型解析定位（server 装配层入参）
 * @param {string} params.trimSource.agentRelativeDir - agent 目录（绝对路径可直传）
 * @param {string} params.trimSource.projectRoot
 * @param {string} params.trimSource.agentId
 * @param {(opts: { sessionId: string, handoff: object|null, onContextTrip: () => void }) => Promise<object>} params.buildAgent
 *   每轮构造全新 agent 实例（新 LLM 实例 + 底座 + metadata features）；
 *   handoff 非空时负责挂载 HandoffSeedFeature 与 continuity 导入。
 * @param {Function} [params.runTrim=runTrimTranscriptWithSummary]
 *   组合变换装配层（默认权威实现）；测试注入桩。
 * @param {(record: object) => void} [params.upsertIndex]
 *   session index 更新钩子（successor 会话的接力链路落 index.json）
 * @param {number} [params.maxSuccessions=8]
 * @param {(...args: any[]) => void} [params.log] - stderr 过程日志
 * @returns {Promise<{ ok: boolean, status: string, response: (string|null), sessionId: string,
 *   initialSessionId: string, successions: number, error: (string|null), callOutcome: object|null }>}
 */
export async function executePlainCallWithRotation({
  initialGoal,
  initialSessionId,
  sessionStore,
  trimSource,
  buildAgent,
  runTrim = runTrimTranscriptWithSummary,
  upsertIndex = null,
  maxSuccessions = 8,
  log = () => {},
}) {
  let sessionId = initialSessionId;
  let prompt = initialGoal;
  // prompt 的身份：首轮 initialGoal 是用户目标（user）；接力轮换上的恢复
  // 指令是机器通报（reminder——落地为带 source 的 system 消息，与 thread
  // 接力的恢复指令投递形态一致，不冒充用户发言）。
  let promptIsMachine = false;
  let handoff = null;
  let successions = 0;
  let persistedHead = initialSessionId; // 最后一个已落盘的会话（所有收敛路径都报它，不指向未落盘的 successor）
  let registeredHead = initialSessionId; // index 登记推进到的会话（successor 首次落盘成功后才登记）
  let saveError = null; // 首次 saveSession 失败事实（该轮内容已不可逆缺席 seed；后续轮成功不重置）
  let indexError = null; // 发现层（index.json）写失败事实——不阻断执行，随 result 携带
  let outcome = null;
  let callError = null;

  while (true) {
    let tripped = false;
    let currentAgent;
    try {
      currentAgent = await buildAgent({
        sessionId,
        handoff,
        onContextTrip: () => { tripped = true; },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return failureResult({ sessionId: persistedHead, initialSessionId, successions, outcome, error: `agent build failed: ${message}`, status: 'failed' });
    }

    // successor 构建成功：接力计数在此刻成立（build 失败不计入——不存在
    // 的 successor 不算一次接力）。index 登记不在此处——登记必须以
    // "会话文件已落盘"为前提（见下方 saveSession 成功分支）。
    if (handoff) {
      successions += 1;
    }
    outcome = null;
    callError = null;
    try {
      // onCallDetailed 是框架标准（CallOutcome 终态元数据）；非 BasicAgent
      // 子类的兼容实现只有 onCall（response-only），按 completed 归一
      //（兼容路径无身份参数，恢复指令退回 user 形态落地）。
      if (typeof currentAgent.onCallDetailed === 'function') {
        outcome = await currentAgent.onCallDetailed(
          prompt,
          undefined,
          undefined,
          undefined,
          promptIsMachine ? { kind: 'reminder', source: 'plain-rotation' } : undefined,
        );
      } else {
        outcome = { status: 'completed', response: await currentAgent.onCall(prompt) };
      }
    } catch (err) {
      callError = err instanceof Error ? err.message : String(err);
      log(`[PlainRotation] onCall 异常: ${callError}`);
    }

    try {
      await currentAgent.saveSession(sessionId, sessionStore);
      persistedHead = sessionId;
      // index 登记在首次落盘成功后——登记必须以"会话文件存在"为前提，
      // build 失败 / save 失败都不会留下指向不存在会话文件的孤儿记录。
      // upsertIndex 属发现层：写失败不阻断执行（接力语义不受影响），
      // 事实随 result 携带。
      if (handoff && registeredHead !== sessionId) {
        registeredHead = sessionId;
        try {
          await upsertIndex?.({
            id: sessionId,
            goal: initialGoal,
            sessionType: 'plain',
            source: 'cli',
            resumeMode: 'auto-rotation',
            parentSessionId: handoff?.identity?.sourceSessionId || persistedHead,
            rotationRound: successions,
          });
        } catch (err) {
          indexError = err instanceof Error ? err.message : String(err);
          log(`[PlainRotation] index 登记失败（发现层，不阻断执行）: ${indexError}`);
        }
      }
    } catch (err) {
      // 接力仍会进行，但基于磁盘上的旧快照——最新一轮内容缺席 successor
      // seed（不可逆），事实随 result 携带（saveError），不只留日志。
      // 首次失败为准：后续轮 save 成功不重置（更早轮的内容损失已是事实）。
      if (!saveError) {
        saveError = err instanceof Error ? err.message : String(err);
        log(`[PlainRotation] saveSession 失败（snapshot 可能落后于最新一轮）: ${saveError}`);
      }
    }

    // 正常完成（或不可接力场景）即收敛；过界打断才进入接力。
    // 两个竞态分支一并说明：
    //   - completed 竞态：过界观测在响应返回之后，最后一轮刚好完成且过线
    //     → 按 completed 收敛，目标已达成不轮换；
    //   - callError 与过界同轮：打断本身引起异常是主路径（guard interrupt），
    //     语义按 tripped 优先——异常事实随 callError 停留在 stderr/日志。
    if (!tripped || (outcome?.status === 'completed' && !callError)) {
      return {
        ok: !callError && outcome?.status === 'completed',
        status: callError ? 'failed' : (outcome?.status || 'completed'),
        response: outcome?.response || null,
        sessionId: persistedHead,
        initialSessionId,
        successions,
        error: callError,
        callOutcome: outcome,
        ...(saveError ? { saveError } : {}),
        ...(indexError ? { indexError } : {}),
      };
    }

    // ── 过界 → 进程内接力 ──────────────────────────────────────────
    if (successions >= maxSuccessions) {
      return failureResult({
        sessionId: persistedHead,
        initialSessionId,
        successions,
        outcome,
        error: `context rotation limit reached (${maxSuccessions} successions)`,
        saveError,
        indexError,
      });
    }

    let snapshot = null;
    try {
      snapshot = await sessionStore.load(persistedHead);
    } catch (err) {
      return failureResult({
        sessionId: persistedHead,
        initialSessionId,
        successions,
        outcome,
        error: `rotation aborted: source session snapshot unavailable (${err?.message || err})`,
        saveError,
        indexError,
      });
    }

    const messages = snapshot?.runtime?.context?.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return failureResult({
        sessionId: persistedHead,
        initialSessionId,
        successions,
        outcome,
        error: 'rotation aborted: source session has no messages to trim',
        status: outcome?.status || 'failed',
        saveError,
        indexError,
      });
    }

    let seed = null;
    try {
      seed = await runTrim({
        agentRelativeDir: trimSource.agentRelativeDir,
        projectRoot: trimSource.projectRoot,
        agentId: trimSource.agentId,
        sessionId: persistedHead, // 快照真身：save 失败窗口内与 sessionId 可能不同
        sourceSessionSnapshot: snapshot,
        // 摘要 LLM 由 runner 以工厂注入（每轮新实例，OAuth 凭证不冻结在
        // 启动时刻）；缺省时 runTrim 落回 agentDir 预设解析。continuity
        // 工具装饰与工作区 compact 路径同参（runTrim docstring 的调用方契约）。
        ...(typeof trimSource.llm === 'function' ? { llm: trimSource.llm() } : {}),
        policy: applyContinuityToolPolicy({}),
      });
    } catch (err) {
      return failureResult({
        sessionId: persistedHead,
        initialSessionId,
        successions,
        outcome,
        error: `context rotation failed: ${err instanceof Error ? err.message : String(err)}`,
        saveError,
        indexError,
      });
    }

    const successorId = newPlainSessionId();
    // 框架权威组合变换直接产出规范接续包（ContinuityPackage，ADR-0074 D7）：
    // content / states / identity / bookkeeping 四段同构，plain 进程内接力
    // 只补包身份（packageId、源会话 id），不再手拼旧 handoff payload。
    handoff = {
      schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
      content: seed?.content && typeof seed.content === 'object'
        ? seed.content
        : { seedMessages: [] },
      states: Array.isArray(seed?.states) ? seed.states : [],
      identity: {
        ...(seed?.identity && typeof seed.identity === 'object' ? seed.identity : {}),
        packageId: `plain-handoff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        sourceSessionId: sessionId,
        mode: (seed?.identity?.mode) || 'trim-transcript-with-summary',
      },
      ...(seed?.bookkeeping && typeof seed.bookkeeping === 'object' ? { bookkeeping: seed.bookkeeping } : {}),
    };

    log(`[PlainRotation] context tripped — rotating round ${successions + 1}: ${sessionId} -> ${successorId} (seed=${handoff.content.seedMessages?.length ?? 0} messages)`);

    try { await currentAgent.dispose(); } catch { /* 旧实例释放失败不阻断接力 */ }

    sessionId = successorId;
    prompt = composeSuccessionInstruction(initialGoal);
    promptIsMachine = true;
  }
}
