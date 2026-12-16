/**
 * ConversationAnnotationsFeature — 会话标注（用户在对话内容上的高亮标注）
 *
 * 用户在前端选中文本创建标注，标注是用户注意力的显式记录。本 feature 是
 * 标注的权威持有方：
 * - 标注数组由内存持有，持久化完全交给
 *   框架会话快照（captureState / restoreState，随 callFinished / step
 *   auto-save / 进程退出落盘），不自建任何文件存储；
 * - trim / rotate 接续经 declareContinuity（GENERIC_CONTINUITY_PROTOCOL
 *   透传）随接续包 ContinuityPackage 流转，新会话 restoreState 时恢复；
 *   - trim 系 / branch：种子消息携带原 turn（编号空间连续），导入条目保持
 *     live，锚位继续有效；
 *   - summary 系（summarized-* 及未知形态）：transcript 被摘要替换、turn 从
 *     0 重新编号，导入条目一律降级为 dormant（前身会话标注，见
 *     AnnotationRecord.dormant）——面板可见、可删除，但不参与本会话的
 *     重放匹配 / 重叠合并 / 定位，杜绝旧 turn 碰撞到无关新消息的误高亮。
 *     判定依据是 restoreState ctx 的 origin.mode（宿主装配层
 *     run-prebuilt-agent 从 handoff 产物透传）；旧会话的检查点上界不参与新会话恢复；
 *     完整决策与取舍见 docs/adr/0048-annotation-anchor-semantics-across-continuation.md；
 * - branch 分支从切割点 checkpoint 复制 featureStates，标注自动继承到
 *   分支（机制的自然结果，非本 feature 特判）；
 * - rollback 合并按检查点捕获时实际存在的消息轮次过滤，而不是按执行 call
 *   序号过滤：同一个 call 可能已有多次插话，新标注也可能晚于检查点。
 *
 * 通信走 ADR-0018 feature-comms 通道（前端 <-> 本 feature 的唯一链路）：
 * - onHostRequest 请求面：list / create / remove（前端弹窗与面板调用）；
 * - 事件面：created / removed 尽力而为广播（发布失败静默——内存态与会话
 *   快照是真值，事件只是跨标签页镜像）。
 *
 * 模型读取面（annotations_recall 工具）按产品决策缓行；本 feature 只服务
 * 前端交互与状态持久化。
 */

import type { AgentFeature, Context, PackageInfo } from '@agentdevjs/core';
import { getPackageInfoFromSource } from '@agentdevjs/core';
import { fileURLToPath } from 'url';
import { randomUUID } from 'node:crypto';
import { FeatureCommunicationClient } from '../../shared/src/feature-communication.js';
import {
  CONTINUITY_FIELD_KEY,
  declareContinuity,
  GENERIC_CONTINUITY_PROTOCOL,
} from '../../continuity-participant/src/index.js';

/** 标注记录：锚定一条消息内的文本片段。 */
export interface AnnotationRecord {
  /** 稳定标识（randomUUID），删除与面板定位用。 */
  id: string;
  /** 目标消息的轮次号（call 序号，同会话内稳定；消息无稳定 id，这是唯一可靠锚位）。 */
  turn: number;
  /** 目标消息角色。v1 只允许 user / assistant 正文。 */
  role: 'user' | 'assistant';
  /** 标注的原文摘录（渲染文本的归一化空白形式）。 */
  quote: string;
  /** quote 在目标消息全文中的第几次出现（0 起），区分重复文本。 */
  occurrence: number;
  /** 创建时间（Date.now()）。 */
  createdAt: number;
  /**
   * 前身会话标注（summary 系接续导入）：turn 属于前身会话的编号空间，
   * 在本会话中永远不该参与匹配。缺省（undefined）即 live。
   */
  dormant?: true;
  /** dormant 条目的来源会话 id（尽量携带，供面板呈现与审计）。 */
  originSession?: string;
}

/** captureState / restoreState 流转的状态形状。 */
export interface AnnotationsState {
  annotations: AnnotationRecord[];
  /** 检查点的最高消息轮次，-1 表示还没有可标注的消息。旧快照无此字段。 */
  lastMessageTurn?: number;
}

export interface ConversationAnnotationsConfig {
  agentId: string;
  sessionId: string;
  serverOrigin: string;
  /** 通道标题/描述（默认中文，宿主可覆盖）。 */
  title?: string;
  description?: string;
  /** 实例的当前消息上下文；快照捕获时读取，不缓存可能被回退替换的 Context。 */
  getContext?: () => Pick<Context, 'slice'>;
  /** 测试注入：替换内置通道 client。 */
  client?: AnnotationChannelClient;
}

/** 通道 client 最小面（FeatureCommunicationClient 的结构性子集，测试可注入）。 */
export interface AnnotationChannelClient {
  declareChannel(meta: { title?: string; description?: string; presentation?: unknown }): Promise<unknown>;
  publishEvent(eventType: string, data: unknown): Promise<unknown>;
}

const QUOTE_MAX_CHARS = 4_000;
const ANNOTATIONS_MAX = 2_000;

// 消息轮次不是执行计数：同一 call 内的插话可用 N.5、N.75 等有序锚点。
function isMessageTurn(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isAnnotationRecord(value: unknown): value is AnnotationRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  const { id, turn, role, quote, occurrence, createdAt, dormant, originSession } = record;
  return typeof id === 'string' && id.length > 0
    && isMessageTurn(turn)
    && (role === 'user' || role === 'assistant')
    && typeof quote === 'string' && quote.length > 0
    && typeof occurrence === 'number' && Number.isInteger(occurrence) && occurrence >= 0
    && typeof createdAt === 'number' && Number.isInteger(createdAt)
    && (dormant === undefined || dormant === true)
    && (originSession === undefined || typeof originSession === 'string');
}

/**
 * restoreState 的来源标记形态（第二参的本地视图）。
 *
 * kind / sourceSessionId / mode 都是框架 RestoreOrigin 的字段：mode 是接续
 * 形态（trim-transcript / summarized-nine-section / branch …），由框架从接续包
 * identity 透传；此处按结构读取并防御缺省。
 */
export interface AnnotationsRestoreOrigin {
  kind?: string;
  sourceSessionId?: string;
  /** handoff 产物形态（trim-transcript / summarized-nine-section / branch …）。 */
  mode?: string;
}

/**
 * turn 编号空间保持的接续形态：种子消息携带原 turn（trim 系 / branch），
 * 导入标注的锚位继续有效。其余形态（summarized-* 与未知值）一律按重编号
 * 处理——宁可把可匹配性降级为 dormant，也不让旧 turn 碰撞到无关新消息。
 */
function isTurnPreservingContinuity(mode: string | undefined): boolean {
  const value = String(mode || '');
  return value.startsWith('trim') || value === 'branch';
}

/** 从任意快照 JSON 防御性提取状态；完全不合法返回 null（restoreState 无操作）。 */
function normalizeState(snapshot: unknown): { annotations: AnnotationRecord[]; cutoff: number | null } | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const raw = snapshot as Record<string, unknown>;
  const rawList = Array.isArray(raw.annotations) ? raw.annotations : [];
  const annotations = rawList.filter(isAnnotationRecord);
  const cutoff = raw.lastMessageTurn === -1 || isMessageTurn(raw.lastMessageTurn)
    ? raw.lastMessageTurn
    : Number.isInteger(raw.lastCallIndex) && (raw.lastCallIndex as number) >= 0
      ? (raw.lastCallIndex as number)
      : null;
  return { annotations, cutoff };
}

function sortByCreatedAt(list: AnnotationRecord[]): AnnotationRecord[] {
  return [...list].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

function dedupeById(list: AnnotationRecord[]): AnnotationRecord[] {
  const seen = new Set<string>();
  const result: AnnotationRecord[] = [];
  for (const item of list) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

export class ConversationAnnotationsFeatureInner implements AgentFeature {
  readonly name = 'conversation-annotations';
  readonly source = fileURLToPath(import.meta.url);

  private readonly client: AnnotationChannelClient;
  private readonly channelTitle: string;
  private readonly channelDescription: string;
  private declared = false;

  private annotations: AnnotationRecord[] = [];
  private readonly getContext?: ConversationAnnotationsConfig['getContext'];
  /**
   * 本实例是否已持有有效状态（restoreState 或本地 create 过）。
   * 区分 fresh instance（会话恢复 / continuity 导入 / feature 重载：权威替换）
   * 与 live instance（rollback：按消息边界合并）。会话恢复不是回退，不做过滤。
   */
  private hydrated = false;

  constructor(config: ConversationAnnotationsConfig) {
    this.getContext = config.getContext;
    this.channelTitle = config.title || '会话标注';
    this.channelDescription = config.description || '对话内容高亮标注（用户选中文本创建）';
    this.client = config.client
      ?? new FeatureCommunicationClient(config.serverOrigin, {
        agentId: config.agentId,
        sessionId: config.sessionId,
        // featureId 必须等于 feature name：IPC 分发按 agent.features.get(featureId) 查实例。
        featureId: this.name,
        channelId: 'annotations',
      });
    this.declare().catch(() => {});
  }

  getPackageInfo(): PackageInfo | null {
    return getPackageInfoFromSource(this.source);
  }

  captureState(): AnnotationsState & Record<string, unknown> {
    const messages = this.getContext?.().slice();
    let lastMessageTurn = -1;
    for (const message of messages ?? []) {
      if ((message.role === 'user' || message.role === 'assistant') && isMessageTurn(message.turn)) {
        lastMessageTurn = Math.max(lastMessageTurn, message.turn);
      }
    }
    return {
      annotations: this.annotations.map((item) => ({ ...item })),
      ...(messages ? { lastMessageTurn } : {}),
    };
  }

  async restoreState(
    snapshot: Record<string, unknown>,
    ctx?: { origin?: AnnotationsRestoreOrigin },
  ): Promise<void> {
    const incoming = normalizeState(snapshot);
    if (!incoming) return;
    if (!this.hydrated) {
      // fresh instance（会话恢复 / continuity 导入 / feature 重载）：快照权威，整体替换。
      // continuity 导入且 handoff 形态重编号（summary 系）时，条目降级为 dormant
      // （turn 属于前身会话的编号空间）。
      const origin = ctx?.origin;
      const renumbered = origin?.kind === 'continuity-import'
        && !isTurnPreservingContinuity(origin?.mode);
      this.annotations = sortByCreatedAt(renumbered
        ? incoming.annotations.map((item) => ({
          ...item,
          dormant: true as const,
          originSession: String(origin?.sourceSessionId || '').trim() || undefined,
        }))
        : incoming.annotations);
      this.hydrated = true;
      return;
    }
    // continuity 包装可能在 onInitiate 重放已恢复状态，不要当成用户回退来过滤。
    const kind = ctx?.origin?.kind;
    if (kind && kind !== 'rollback') return;
    // 回退时保留 turn ≤ cutoff 的并集。旧快照无边界时不丢用户标注；
    // dormant 的轮次不属于本会话，一律豁免。
    const cutoff = incoming.cutoff;
    const merged = dedupeById([...incoming.annotations, ...this.annotations]);
    this.annotations = sortByCreatedAt(cutoff == null
      ? merged
      : merged.filter((item) => item.dormant === true || item.turn <= cutoff));
  }

  /** 面板 / 弹窗请求面（server /protoclaw/feature-comms/request → runtime IPC → 此处）。 */
  async onHostRequest(requestType: string, payload: unknown): Promise<Record<string, unknown>> {
    const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    switch (requestType) {
      case 'list':
        return { ok: true, annotations: this.annotations.map((item) => ({ ...item })) };
      case 'create':
        return this.createAnnotation(body);
      case 'remove': {
        const id = typeof body.id === 'string' ? body.id : '';
        if (!id) return { ok: false, code: 'invalid_payload', error: 'id is required' };
        const before = this.annotations.length;
        this.annotations = this.annotations.filter((item) => item.id !== id);
        if (this.annotations.length === before) {
          return { ok: false, code: 'annotation_not_found', error: `No such annotation: ${id}` };
        }
        this.hydrated = true;
        void this.publishQuiet('removed', { id });
        return { ok: true };
      }
      default:
        return { ok: false, code: 'operation_unavailable', error: `Unknown requestType: ${requestType}` };
    }
  }

  private createAnnotation(body: Record<string, unknown>): Record<string, unknown> {
    const turn = body.turn;
    const role = body.role;
    const quote = body.quote;
    const occurrence = body.occurrence;
    if (!isMessageTurn(turn)) {
      return { ok: false, code: 'invalid_payload', error: 'turn must be a finite non-negative number' };
    }
    if (role !== 'user' && role !== 'assistant') {
      return { ok: false, code: 'invalid_payload', error: 'role must be user or assistant' };
    }
    if (typeof quote !== 'string' || quote.trim().length === 0) {
      return { ok: false, code: 'invalid_payload', error: 'quote must be a non-empty string' };
    }
    if (quote.length > QUOTE_MAX_CHARS) {
      return { ok: false, code: 'invalid_payload', error: `quote exceeds ${QUOTE_MAX_CHARS} chars` };
    }
    if (!Number.isInteger(occurrence) || (occurrence as number) < 0) {
      return { ok: false, code: 'invalid_payload', error: 'occurrence must be a non-negative integer' };
    }
    // 重叠合并（supersedeIds）：feature 没有消息全文，判不了区间重叠——前端在
    // DOM 文本模型上判定选区与既有标注相交并算好并集锚位（quote / occurrence），
    // 此处只做原子替换：删除被并入条目 + 入账并集条目，事件面 created / removed 齐发。
    const supersedeRaw = Array.isArray(body.supersedeIds) ? body.supersedeIds : [];
    const supersedeIds = [...new Set(supersedeRaw.filter((id): id is string =>
      typeof id === 'string' && id.length > 0))];
    // 幂等：同锚位重复提交返回已有条目（弹窗双击防抖），不重复入账、不发事件。
    // 被并入的其他条目仍要清理（并集锚位恰好与既有条目相同 = 合并收敛到它）。
    // dormant 条目不参与幂等匹配：其 turn 属于前身会话的编号空间，与当前
    // 选区的同值 turn 只是数字巧合，不该吞掉用户的新标注。
    const existing = this.annotations.find((item) => item.dormant !== true
      && item.turn === turn && item.role === role && item.quote === quote && item.occurrence === occurrence);
    if (existing) {
      this.applySupersedes(supersedeIds.filter((id) => id !== existing.id));
      return { ok: true, annotation: { ...existing }, duplicate: true };
    }

    // 先替换腾位再查上限：被并入条目释放的名额可供合并条目使用。
    this.applySupersedes(supersedeIds);
    if (this.annotations.length >= ANNOTATIONS_MAX) {
      return { ok: false, code: 'annotations_full', error: `annotations exceed ${ANNOTATIONS_MAX}` };
    }
    const record: AnnotationRecord = {
      id: randomUUID(),
      turn: turn as number,
      role,
      quote,
      occurrence: occurrence as number,
      createdAt: Date.now(),
    };
    this.annotations = sortByCreatedAt([...this.annotations, record]);
    this.hydrated = true;
    void this.publishQuiet('created', { ...record });
    return { ok: true, annotation: { ...record } };
  }

  /** 删除被并入（supersede）的条目，逐条尽力发布 removed 事件；未知 id 静默忽略。 */
  private applySupersedes(supersedeIds: string[]): void {
    if (!supersedeIds.length) return;
    const doomed = new Set(supersedeIds);
    const before = this.annotations;
    this.annotations = before.filter((item) => !doomed.has(item.id));
    for (const id of supersedeIds) {
      if (before.some((item) => item.id === id)) void this.publishQuiet('removed', { id });
    }
  }

  private async declare(): Promise<void> {
    await this.client.declareChannel({ title: this.channelTitle, description: this.channelDescription });
    this.declared = true;
  }

  private async publishQuiet(eventType: string, data: unknown): Promise<void> {
    try {
      if (!this.declared) await this.declare();
      await this.client.publishEvent(eventType, data);
    } catch {
      // 镜像面尽力而为：内存态与会话快照是真值。
    }
  }
}

/**
 * continuity 自声明包装：标注随 trim / rotate 接续与 branch 复制流转
 * （GENERIC_CONTINUITY_PROTOCOL 通用透传，importMode replace——restoreState
 * 自身已实现合并语义）。
 */
export const ConversationAnnotationsFeature = declareContinuity(ConversationAnnotationsFeatureInner, {
  protocol: GENERIC_CONTINUITY_PROTOCOL,
  importMode: 'replace',
});

export { CONTINUITY_FIELD_KEY };
