import { createHash } from 'node:crypto';

export function sessionSnapshotRevision(raw) {
  return createHash('sha256').update(raw).digest('hex');
}

function invalidBoundary(message) {
  return Object.assign(new Error(message), { code: 'branch_boundary_unavailable', status: 409, statusCode: 409 });
}

/**
 * 从 cutMsgIndexEnd 推导被保留的轮次号（ADR-0074 D10）：该切点所在轮次的
 * 用户消息 turn 即该轮 callIndex。切点落在轮内时用户消息仍在切片内。
 */
function resolveRoundTurn(messages, cutMsgIndexEnd) {
  const end = Math.min(cutMsgIndexEnd, messages.length - 1);
  for (let i = end; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'user' && typeof message.turn === 'number' && Number.isFinite(message.turn)) {
      return message.turn;
    }
  }
  return null;
}

/**
 * 保留到第 N 轮末尾 = 第 N+1 轮 checkpoint 的边界（该边界之前恰好是第 N 轮
 * 结束后的消息）。按 callIndex 取严格大于 N 的最小 checkpoint；插话锚点的
 * callIndex 为分数（N+1-2^-k），同样按此序落在正确位置。
 */
function findNextCheckpoint(checkpoints, roundTurn) {
  if (roundTurn == null) return null;
  let next = null;
  for (const checkpoint of checkpoints) {
    if (!checkpoint || typeof checkpoint.callIndex !== 'number' || !Number.isFinite(checkpoint.callIndex)) continue;
    if (checkpoint.callIndex <= roundTurn) continue;
    if (!next || checkpoint.callIndex < next.callIndex
      || (checkpoint.callIndex === next.callIndex
        && checkpoint.kind === 'context-boundary' && next.kind !== 'context-boundary')) {
      next = checkpoint;
    }
  }
  return next;
}

/** Copy a complete persisted boundary; never mix cut messages with pre-call state. */
export function buildBranchSnapshot(source, cutMsgIndexEnd, { sessionId, live = false } = {}) {
  const runtime = source?.runtime || {};
  const context = runtime.context || {};
  const messages = Array.isArray(context.messages) ? context.messages : [];
  const length = cutMsgIndexEnd + 1;
  if (!Number.isInteger(cutMsgIndexEnd) || length <= 0 || length > messages.length) {
    throw invalidBoundary('分支点已失效，请重新打开分支预览。');
  }
  const checkpoints = Array.isArray(source.rollbackHistory) ? source.rollbackHistory : [];
  const checkpoint = findNextCheckpoint(checkpoints, resolveRoundTurn(messages, cutMsgIndexEnd));
  let state;
  let branchContext;
  if (checkpoint?.kind === 'context-boundary') {
    const boundary = checkpoint.contextBoundary;
    if (!boundary
      || !Number.isInteger(boundary.messagesLength)
      || !Number.isInteger(boundary.enrichedMessagesLength)
      || boundary.messagesLength > length
      || boundary.messagesLength > messages.length
      || boundary.generation !== context.generation
      || boundary.enrichedMessagesLength > (context.enrichedMessages?.length || 0)) {
      throw invalidBoundary('历史分支点与当前快照不一致，请选择其他完整轮次。');
    }
    // 切片与运行态取自同一 checkpoint（ADR-0074 D10），不从请求切点另算一份。
    state = checkpoint.runtimeState;
    branchContext = { ...context, messages: messages.slice(0, boundary.messagesLength),
      enrichedMessages: (context.enrichedMessages || []).slice(0, boundary.enrichedMessagesLength),
      sequence: boundary.sequence };
  } else if (checkpoint?.runtime?.context) {
    // 旧版全量快照兼容：仍按 callIndex 锚点定位，快照自身的 context 就是边界。
    state = checkpoint.runtime;
    branchContext = state.context;
    if (branchContext.messages.length > length
      || JSON.stringify(branchContext.messages) !== JSON.stringify(messages.slice(0, branchContext.messages.length))) {
      throw invalidBoundary('历史分支点与当前快照不一致，请选择其他完整轮次。');
    }
  } else if (length === messages.length
    && (runtime.callState === 'idle' || (runtime.callState == null && !live))) {
    state = runtime;
    branchContext = context;
  } else {
    throw invalidBoundary('该分支点尚无完整快照，不能复制执行中的半轮状态；请等待本轮结束或选择已有检查点的历史轮次。');
  }
  if (!state || !Number.isFinite(state.callIndex)) throw invalidBoundary('分支点缺少可恢复的运行状态。');
  // 锚点保留规则与切点规则同源：以轮首边界为切点时，保留 callIndex 严格小于该边界的
  // 全部锚点——被保留轮次内的插话锚点（N.5）随之保留，分支里那条插话仍可回退；
  // 旧版全量快照与末尾空闲快照没有边界锚点，按运行态 callIndex 保留。
  const retainedCheckpoints = checkpoint?.kind === 'context-boundary'
    ? checkpoints.filter(cp => cp.callIndex < checkpoint.callIndex)
    : checkpoints.filter(cp => cp.callIndex <= state.callIndex);
  return {
    ...source, sessionId, savedAt: Date.now(),
    runtime: { ...state, context: branchContext, callState: 'idle' },
    rollbackHistory: retainedCheckpoints,
    // Named checkpoints keep meaning within the branched history; beyond the cut
    // they would dangle — same boundary policy as rollbackHistory.
    namedCheckpoints: (Array.isArray(source?.namedCheckpoints) ? source.namedCheckpoints : [])
      .filter(cp => typeof cp?.sourceCallIndex === 'number' && cp.sourceCallIndex <= state.callIndex),
  };
}
