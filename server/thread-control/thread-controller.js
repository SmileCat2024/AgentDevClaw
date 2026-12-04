/**
 * Thread Control — 框架 WorkThread + WorkThreadBoard 的 Claw 装配点
 *
 * 线程定位（悬置地基）：一个稳定、可寻址的连续性锚点——把一组先后
 * 接力的 Session 认定为同一项进行中的工作，并负责把「之后要做什么」
 * 送到当前承接的 Session。
 *
 * ticket 008：controller 核心调用改走框架（agentdev）双对象装配——
 *   - core（WorkThread）：连续性锚点 / 交接挡板 / 指令 Inbox / hold；
 *   - board（WorkThreadBoard）：执行调度看板（executionEvents /
 *     recordRuntimeEvent / resume / mode），经 workThreadId 关联 core，
 *     永不反写锚点状态。
 *
 * 本文件不再持有自研状态机；Claw 侧保留的是装配与宿主接线：
 *   - 数据目录（THREADS_ROOT，历史线程原地兼容，见 thread-store.js 薄壳）；
 *   - bridge 生产装配：enabled + runtime 真相源（listAgentRuntimes 扫描，
 *     running 且 selectedSessionId 匹配 head 时返回 viewerAgentId）；
 *   - 真实投递函数 submitUserTurn（框架 core 域不背 HTTP 依赖，必须注入）。
 *
 * 宿主接线层（integration / rotation / gateway / routes / CLI / 前端）
 * 留在 Claw，不经本层迁移。
 */

import {
  WorkThread,
  WorkThreadBoard,
  WorkThreadRuntimeBridge,
} from '@agentdevjs/core';
import { ThreadStore } from './thread-store.js';
import { ThreadArchiveIndex } from './thread-archive.js';
import { THREADS_ROOT } from '../shared/constants.js';
import { submitUserTurn } from '../shared/user-turn.js';
import { listAgentRuntimes, isManagedRuntimeRunning, managedAgents } from '../shared/agent-access.js';
import { sanitizeSessionFragment } from '../shared/string-helpers.js';

/**
 * 框架 bridge 参数契约 → Claw submitUserTurn 形参的显式适配。
 *
 * 键名映射必须显式：框架 bridge 的参数契约（metadata 键）与 submitUserTurn
 * 的形参（turnMetadata）不同名，直连会在解构处静默丢字段（历史事故：线程域
 * 会话引用投递即丢且误标已送达）。text 空串占位规范化为 ' '——appendCommand
 * 允许 metadata/images 携带的空文本指令，viewer user-turn 契约要求非空字符串。
 * 契约测试（test/thread-control.test.js）经本函数走真实 submitUserTurn，
 * 参数漂移当场炸出。
 */
export function bridgeParamsToSubmitTurnArgs(params) {
  return {
    agentId: params.agentId,
    text: params.text || ' ',
    source: params.source,
    sourceRef: params.sourceRef,
    commandIdentity: params.commandIdentity,
    sessionId: params.sessionId,
    // turn 身份透传（ADR-0024 决策 3）：command kind（WorkThreadCommandKind
    // 词表，bridge 读时缺省 user_message）→ user-turn kind（'reminder' 落地为
    // 带 source 的 system 消息，不响应输入租约、不冒充用户发言）。词汇表
    // 不同名，显式映射防静默丢身份。映射集：'reminder'（turn 身份槽位）与
    // 'system_continuation'（接续恢复指令，同为机器通报）；其余 kind
    // （user_message / external）与缺失以普通用户消息投递（user-turn 契约缺省）。
    ...((params.kind === 'reminder' || params.kind === 'system_continuation')
      ? { kind: 'reminder' }
      : {}),
    ...(Array.isArray(params.capabilityActivations) && params.capabilityActivations.length > 0
      ? { capabilityActivations: params.capabilityActivations }
      : {}),
    ...(Array.isArray(params.images) && params.images.length > 0
      // command 方言（string[] 路径）→ viewer 方言（ImageInput[] {path}）：
      // 框架 bridge 转发的 images 是入箱时的路径数组；submitUserTurn 的消费
      // 方（viewer → agent context → LLM 编译）期望对象形态，string 原样
      // 透传会被当作无 path 的 ImageInput 丢弃。已是对象形态的成员原样保留
      //（mediaType 兜底由 image-resolver 的 'image/png' 缺省承担，与 coder
      // 域投递现状一致）。
      ? { images: params.images.map((entry) => (typeof entry === 'string' ? { path: entry } : entry)) }
      : {}),
    ...(params.metadata && typeof params.metadata === 'object' && Object.keys(params.metadata).length > 0
      ? { turnMetadata: params.metadata }
      : {}),
  };
}

/**
 * 装配一套线程控制面。
 *
 * @param {object} [options]
 * @param {string} [options.rootDir] - 数据根目录（默认 THREADS_ROOT，测试注入临时目录）
 * @param {object} [options.bridge] - 桥实例（测试 stub）；缺省按生产装配构建
 * @returns {{ core: WorkThread, board: WorkThreadBoard, store: ThreadStore, archive: ThreadArchiveIndex }}
 */
export function createThreadControl({
  rootDir = THREADS_ROOT,
  bridge,
  commandJournal,
} = {}) {
  const store = new ThreadStore({ rootDir });
  const archive = new ThreadArchiveIndex({ rootDir });
  // runtime 真相：扫描该 host 的 managed runtimes，找「运行中且当前
  // 绑定会话 === 目标会话」的进程（shared-by-project 模式下注册键可能
  // 漂移，selectedSessionId 才是当前绑定事实）。routes 侧用它解析
  // head 会话的 viewer runtime id（供前端中断等操作路由）。
  const resolveSessionViewerId = (agentId, sessionId) => {
    const runtime = listAgentRuntimes(agentId).find(
      (r) => isManagedRuntimeRunning(r)
        && sanitizeSessionFragment(r.selectedSessionId) === sanitizeSessionFragment(sessionId),
    );
    return runtime?.viewerAgentId ?? null;
  };
  /**
   * 注册表快照 → 按 (agentId, sessionId) 分桶的查询函数。
   *
   * 列表端点对每个线程问两次「这个 head 会话有没有运行中的运行时」，而
   * resolveSessionViewerId 每次调用都 `Array.from(managedAgents.values())`
   * 复制全表再线性过滤——线程数 × 2 次全表扫描是主线程上的纯同步开销
   * （实测 2008 线程 / 21 条注册表占接口 250–337ms，且随注册表规模线性
   * 增长）。这里改成每请求扫一遍建索引，查询退化为两次 Map 查找。
   *
   * 等价性：分桶条件（agent、session）与原谓词相同，桶内保持注册表插入
   * 顺序；「是否运行中」仍在查询时刻判定（isManagedRuntimeRunning），所以
   * 建索引之后才退出的运行时两边都返回未运行。唯一差异窗口是请求进行中
   * 注册表被增删——新结果延后到下一次刷新，而这个接口的每个字段本来就有
   * 一个刷新间隔的陈旧上界（ADR-0032 轮询 + 事件强制刷新）。
   */
  const createRuntimeLookup = () => {
    const byAgent = new Map();
    for (const runtime of managedAgents.values()) {
      const agent = sanitizeSessionFragment(runtime.agentId || runtime.id);
      let bySession = byAgent.get(agent);
      if (!bySession) byAgent.set(agent, (bySession = new Map()));
      const session = sanitizeSessionFragment(runtime.selectedSessionId);
      let bucket = bySession.get(session);
      if (!bucket) bySession.set(session, (bucket = []));
      bucket.push(runtime);
    }
    return (agentId, sessionId) => {
      const bucket = byAgent.get(sanitizeSessionFragment(agentId))
        ?.get(sanitizeSessionFragment(sessionId));
      return bucket?.find(isManagedRuntimeRunning)?.viewerAgentId ?? null;
    };
  };

  const core = new WorkThread({
    store,
    commandJournal,
    // 会话身份归属不再需要真相源（ADR-0025）：归属即身份（coder APP 会话
    // → workspaceId=coder），框架成员不变量由 sessionChain 链记录保证。
      bridge: bridge
        || new WorkThreadRuntimeBridge({
        enabled: true,
        // 框架桥不带 HTTP 客户端：真实投递必须由宿主注入（viewer 原子
        // user-turn 契约，排队语义由 runtime 侧 CallArbiter 串行消费）。
        submitTurn: (params) => submitUserTurn(bridgeParamsToSubmitTurnArgs(params)),
        resolveRuntimeViewerId: resolveSessionViewerId,
      }),
  });
  const board = new WorkThreadBoard({ core, rootDir });
  return { core, board, store, archive, commandJournal, resolveSessionViewerId, createRuntimeLookup };
}

// ── 默认单例（server.js 装配）────────────────────────────────────

let _defaultControl = null;

/**
 * 默认控制面：数据落 USER_DATA_ROOT/threads（锚点）与 boards/（看板）。
 *
 * 注意：只有会话归属线程（当前仅 coder 工作空间经 thread-integration 创建）
 * 才会产生投递；无线程的工作空间（PH 等）完全不经过本控制面。
 */
export function getThreadControl(options) {
  if (!_defaultControl) {
    _defaultControl = createThreadControl(options);
  }
  return _defaultControl;
}
