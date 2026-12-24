/**
 * SessionReferenceFeature — 通用会话内容读取（话题接续读取面）
 *
 * 会话内容的三级读取协议：发现（session_list）→ 概览（session_read_overview，
 * trim 投影视图）→ 某轮全量（session_read_turn）。纯读取视图：不落盘任何
 * 中间材料文件，每次调用对源会话快照现场投影。
 *
 * session_read_overview 双模寻址：sessionId 输入走会话概览（trim 投影）；
 * threadId 输入（wt- 前缀，线程全局唯一）走线程代际导航索引——线程是
 * "对话"的身份（ADR-0032），一条线程经接续产生多代会话，导航索引按代
 * 列出 sessionId/标题/时间/规模/接续方式，供 AI 定位要深入的会话；内容
 * 读取仍以会话为单位（选定代后回到 sessionId 输入）。
 *
 * session_myself：返回当前会话自身的寻址身份（agentId + sessionId，标题
 * best-effort）。供把"本会话"作为背景引用转述给其他 agent 的场景（如
 * coder_shell 工单引用主线对话）；身份不可得时返回可读错误，不伪造寻址。
 *
 * 输入框引用联动：user-turn 的 metadata['session-reference']（条目：
 * {agentId, sessionId, title?, sessionType?}）在 CallStart 注入一条
 * reminder，提示 AI 按三级读取协议消费被引用会话。引用随消息一次性流动。
 * 被引会话属于线程时，行身份升级为线程（wt-… 主身份 + 被引一代锚点）。
 * 引用 reminder 只携带被引对象自身的寻址信息——线程的引用关联（一跳
 * 邻居 + 关联群规模）不在此注入，后移到读取面：session_read_overview /
 * session_read_thread 的返回体附带 relations 字段与文末 [线程引用关联]
 * 提示，模型已决定读取该线程时才看到线索。历史版本曾在引用时追加关联
 * reminder，实测诱导模型读取未被引用的兄弟线程（overread），已退役。
 *
 * 引用账本（轮转接续）：用户引用与 AI 主动读取过的会话记入 feature 内存
 * 账本（上限条目、最新来源覆盖、lastSeenAt 滚动），经 declareContinuity
 * 随会话快照持久化、随 trim / rotate / branch 接续转移到新 runtime。上下文
 * 轮转（trim 折叠会吃掉 reminder 与工具调用参数）后，新代第一次 CallStart
 * 注入一条账本 reminder，把累计的会话寻址重新交还模型——引用的关键信息
 * 不依赖旧上下文存活。每个对话世代只注入一次：ledgerInjected 随快照
 * 持久化，仅接续 / 分支导入（进入新代）复位；同代会话恢复、热重载、回滚
 * 都不重复注入（此前 restoreState 一律复位，重开会话就再注入一份）。
 *
 * 数据访问走 Claw server：/protoclaw/session_directory（跨 agent 会话目录，
 * 只读各 agent 的 index.json 元数据 + threads/index.json 线程归属标注）与
 * /protoclaw/session_record（规范化消息，含远程命名空间转发；另带
 * title/goal/timestamps/archived 等背景字段与 threadId/threadTitle 线程
 * 归属（本地路径反查 threads/index.json，远程转发不带），概览头部据此
 * 补齐时空背景、session_myself 据此透出线程寻址）、
 * /protoclaw/threads/:threadId（线程详情 + 代际元数据）。投影复用框架
 * trim 引擎的纯函数 buildTrimmedSeedMessages（默认策略：对话骨架保留、
 * 工具活动折叠），与语境接续（handoff 落盘交接）共享投影逻辑、不共享
 * 任何链路。
 */

import type { AgentFeature, Tool } from '@agentdevjs/core';
import type { CallStartContext, Context, JsonValue } from '@agentdevjs/core';
import type { RestoreContext, RestoreOrigin } from '@agentdevjs/core';
import { CoreLifecycle, getPackageInfoFromSource } from '@agentdevjs/core';
import type { HookDeclarations, PackageInfo } from '@agentdevjs/core';
import { buildTrimmedSeedMessages, normalizeExportPolicy } from '@agentdevjs/core';
import { fileURLToPath } from 'url';
import { declareContinuity } from '../../continuity-participant/src/index.js';
import { internalAuthHeaders } from '../../shared/src/internal-auth.js';

const OVERVIEW_MAX_CHARS = 30_000;
// 概览正文档的单条消息内容上限：概览是定位用视图，超长正文由 read_turn 全量展开。
const OVERVIEW_LINE_CHAR_LIMIT = 1_200;
// 单轮全量正文的字符预算：超预算时首尾各半保留、中段省略并明示。
// 单轮内可能夹带巨型工具结果（实测单轮正文 45K+），无预算会直灌上下文。
const TURN_DETAIL_MAX_CHARS = 40_000;
// 会话目录里单条 preview 的展示上限。
const LIST_PREVIEW_CHAR_LIMIT = 120;
// todo 语义锚点里单条任务标题的展示上限。
const TODO_SUBJECT_CHAR_LIMIT = 60;
// 引用账本容量上限：超出时按 lastSeenAt 挤出最旧条目。账本是每代注入的
// 固定成本（每条约一行），上限保证注入体积有界。
const LEDGER_MAX_ENTRIES = 20;
// 概览头部 goal 字段的展示上限：goal 是会话目标声明，可能很长，超限截断。
const OVERVIEW_GOAL_CHAR_LIMIT = 300;

/**
 * 引用账本 continuity 协议名（claw.* 命名空间，协议字符串随 handoff 落盘，
 * 命名后不可改）。专用协议而非通用透传：为将来 schema 演进（如条目字段
 * 变化需要 export 清理）预留 server 侧 adapter 登记位。
 */
export const SESSION_REFERENCE_CONTINUITY_PROTOCOL = 'claw.session-reference-continuity.v1';

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * agentId 过滤参数归一化。工具签名统一声明 string（与寻址参数 agentId
 * 同名同心智，单值是主路径）；宽容数组形态——模型在相邻工具间携带参数
 * 习惯时可能传数组，若直接序列化会变成 '["xxx"]' 字符串被精确匹配漏掉，
 * 产生静默 0 条。归一化（去空去重）→ 逗号分隔串；server 端按逗号 split
 * 集合过滤，单值行为不变。无有效值返回空串（不过滤）。
 */
function normalizeAgentIdFilter(value: unknown): string {
  const raw = Array.isArray(value) ? value : [value];
  const cleaned = Array.from(new Set(raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean)));
  return cleaned.join(',');
}

interface SessionMessage {
  role?: string;
  turn?: number | null;
  content?: unknown;
  toolCalls?: Array<Record<string, unknown>>;
  toolCallId?: string;
  // unknown：兼容框架 trim 引擎返回的 SessionSeedMessage（tag 为 JsonValue），
  // 本文件对 tag 只做严格等值比较（'folded-tool-activity'），不做类型收窄。
  tag?: unknown;
}

function formatTurn(turn: unknown): string {
  return Number.isInteger(turn) ? `T${turn}` : 'T?';
}

/**
 * 概览正文行渲染。tag 为 folded-tool-activity 的注记消息是框架 trim 引擎
 * 生成的折叠摘要（首行为固定标记，后续行为去重后的工具调用摘要），
 * 压成单行呈现。
 */
function renderSeedLine(message: SessionMessage): string {
  const turn = formatTurn(message?.turn);
  const content = typeof message?.content === 'string' ? message.content : '';
  if (message?.tag === 'folded-tool-activity') {
    const detail = content.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim();
    return `[${turn}] (工具活动) ${detail || '(无工具调用摘要)'}`;
  }
  const role = cleanText(message?.role) || 'unknown';
  const clipped = content.length > OVERVIEW_LINE_CHAR_LIMIT
    ? `${content.slice(0, OVERVIEW_LINE_CHAR_LIMIT)}…(截断，read_turn 可读全文)`
    : content;
  return `[${turn}] ${role}: ${clipped}`;
}

interface CallGroup {
  turn: number | null;
  steps: SessionMessage[];
}

/**
 * 将 seed messages 按 call（turn）分组。turn 缺失的 step 归入前一个
 * call，保证分组永远落在 call 边界。
 */
function groupSeedByCall(seedMessages: SessionMessage[]): CallGroup[] {
  const calls: CallGroup[] = [];
  let currentTurn: number | null = null;
  let currentSteps: SessionMessage[] = [];
  for (const raw of Array.isArray(seedMessages) ? seedMessages : []) {
    const message = raw as SessionMessage;
    const turn = Number.isInteger(message?.turn) ? (message.turn as number) : currentTurn;
    if (currentSteps.length > 0 && turn !== currentTurn) {
      calls.push({ turn: currentTurn, steps: currentSteps });
      currentSteps = [];
    }
    currentSteps.push(message);
    currentTurn = turn;
  }
  if (currentSteps.length > 0) calls.push({ turn: currentTurn, steps: currentSteps });
  return calls;
}

const TODO_STATUS_VERBS: Record<string, string> = {
  pending: '置回待办',
  in_progress: '开始执行',
  completed: '完成',
  deleted: '取消',
};

interface TodoEvent {
  turn: number | null;
  verb: string;
}

interface TodoTaskEvent {
  subject: string;
  timeline: TodoEvent[];
}

/**
 * 从原始消息提取 todo 语义锚点：task_create / task_update 的调用参数在
 * trim 投影后已被折叠丢弃，因此必须对原始消息解析。按 taskId 聚合为
 * 任务生命周期（创建 → 开始执行 → 完成/取消），标注事件发生的 call 号。
 */
export function extractTodoEvents(messages: SessionMessage[]): TodoTaskEvent[] {
  const toolResultById = new Map<string, unknown>();
  for (const message of Array.isArray(messages) ? messages : []) {
    if (cleanText(message?.role) === 'tool' && cleanText(message?.toolCallId)) {
      toolResultById.set(cleanText(message.toolCallId), message?.content);
    }
  }
  const ordered: TodoTaskEvent[] = [];
  const byKey = new Map<string, TodoTaskEvent>();
  const findOrCreate = (key: string, subject: string): TodoTaskEvent => {
    let event = byKey.get(key);
    if (!event) {
      event = { subject, timeline: [] };
      byKey.set(key, event);
      ordered.push(event);
    }
    return event;
  };

  for (const message of Array.isArray(messages) ? messages : []) {
    const calls = Array.isArray(message?.toolCalls) ? message.toolCalls : [];
    if (calls.length === 0) continue;
    const turn = Number.isInteger(message?.turn) ? (message.turn as number) : null;
    for (const call of calls) {
      const name = cleanText(call?.name);
      if (name !== 'task_create' && name !== 'task_update' && name !== 'task_clear') continue;
      const args = (call?.args ?? call?.arguments ?? {}) as Record<string, unknown>;
      if (name === 'task_create') {
        const subject = truncateText(cleanText(args?.subject) || '(未命名任务)', TODO_SUBJECT_CHAR_LIMIT);
        let taskId = '';
        const result = toolResultById.get(cleanText(call?.id));
        if (typeof result === 'string') {
          try { taskId = cleanText(JSON.parse(result)?.taskId); } catch { /* 结果非 JSON 时忽略 */ }
        }
        const event = findOrCreate(taskId || `subject:${subject}`, subject);
        event.timeline.push({ turn, verb: '创建' });
      } else if (name === 'task_update') {
        const taskId = cleanText(args?.taskId);
        const status = cleanText(args?.status);
        const subject = cleanText(args?.subject);
        const verb = TODO_STATUS_VERBS[status] || `状态→${status || 'unknown'}`;
        const event = byKey.get(taskId)
          ?? findOrCreate(taskId || `subject:${subject || 'unknown'}`, subject || `任务 ${taskId || 'unknown'}`);
        if (subject) event.subject = truncateText(subject, TODO_SUBJECT_CHAR_LIMIT);
        event.timeline.push({ turn, verb });
      } else {
        const event = findOrCreate('task_clear', '(任务列表)');
        event.timeline.push({ turn, verb: '清空列表' });
      }
    }
  }
  return ordered.filter((event) => event.timeline.length > 0);
}

function renderTodoTimeline(events: TodoTaskEvent[]): string[] {
  if (events.length === 0) return [];
  const lines = ['## 任务事件（todo 语义锚点，T<N> = 事件发生的 call）'];
  for (const event of events) {
    const timeline = event.timeline
      .map((step) => `${step.verb}${step.turn === null ? '' : ` T${step.turn}`}`)
      .join(' → ');
    lines.push(`- 「${event.subject}」 ${timeline}`);
  }
  return lines;
}

/**
 * call 的单行速览形态（概览预算不足时的降级粒度）：
 * 轮次号 + step 数 + 首条 user 意图 + 最后一条 assistant 结论摘要。
 */
function renderCallOneLiner(group: CallGroup): string {
  const turn = formatTurn(group.turn);
  let userHead = '';
  let assistantTail = '';
  let toolNoteCount = 0;
  for (const step of group.steps) {
    const content = typeof step?.content === 'string' ? step.content : '';
    if (step?.tag === 'folded-tool-activity') {
      toolNoteCount += 1;
      continue;
    }
    const role = cleanText(step?.role);
    if (role === 'user' && !userHead) {
      userHead = truncateText(content.replace(/\s+/g, ' ').trim(), 60);
    }
    if (role === 'assistant') {
      assistantTail = truncateText(content.replace(/\s+/g, ' ').trim(), 80);
    }
  }
  const parts: string[] = [];
  if (userHead) parts.push(userHead);
  if (assistantTail) parts.push(`结论: ${assistantTail}`);
  if (toolNoteCount > 0) parts.push(`工具活动 ×${toolNoteCount}`);
  return `[${turn}] (${group.steps.length} 条) ${parts.join(' ｜ ') || '(空轮次)'}`;
}

/**
 * 概览头部的会话背景元数据（来自 session_record 响应，均可选——旧会话
 * 或远端旧版可能缺字段，渲染时按存在性省略）。时间锚为消息时间戳的
 * 首末有效值（毫秒）。
 */
export interface SessionOverviewMeta {
  agentId: string;
  sessionId: string;
  title?: string;
  goal?: string;
  sessionType?: string;
  archived?: boolean;
  messageCount?: number;
  firstAt?: number | null;
  lastAt?: number | null;
}

/**
 * 从 session_record 的 timestamps（与 messages 平行的毫秒数组）提取时间
 * 范围：首个与最后一个有效值。全空（旧会话无时间锚）返回 null。
 */
export function extractTimeRange(timestamps: unknown): { firstAt: number | null; lastAt: number | null } | null {
  if (!Array.isArray(timestamps)) return null;
  const valid = timestamps.filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > 0);
  if (valid.length === 0) return null;
  return { firstAt: valid[0], lastAt: valid[valid.length - 1] };
}

/**
 * trim 视图概览：todo 语义锚点（从原始消息提取——trim 投影会丢掉工具参数）
 * + 按 call 分组的转录。头部先给会话时空背景（标题/目标/时间范围/归档态/
 * 消息数——模型据此判断会话新旧与语境），概览必须覆盖全部轮次（read_turn
 * 需要轮次号寻址，丢轮等于丢入口）：正文总长超预算时，从最老的轮次开始
 * 降级为单行速览，最新轮次保持正文；全部降级仍装不下时才允许省略并明示。
 */
export function renderSeedOverview(
  rawMessages: SessionMessage[],
  seedMessages: SessionMessage[],
  meta: SessionOverviewMeta,
): { text: string; truncated: boolean } {
  const header: string[] = [
    `[会话转录概览] ${meta.agentId}/${meta.sessionId}${cleanText(meta.title) ? `「${truncateText(cleanText(meta.title), 80)}」` : ''}`,
  ];
  const facts: string[] = [];
  if (cleanText(meta.sessionType)) facts.push(`类型: ${cleanText(meta.sessionType)}`);
  if (meta.archived === true) facts.push('已归档');
  if (Number.isFinite(Number(meta.messageCount))) facts.push(`原始消息 ${Number(meta.messageCount)} 条`);
  const first = formatTimestamp(meta.firstAt);
  const last = formatTimestamp(meta.lastAt);
  if (first || last) facts.push(`${first || 'unknown'} ~ ${last || '进行中'}`);
  if (facts.length > 0) header.push(facts.join(' ｜ '));
  const goal = cleanText(meta.goal);
  if (goal) header.push(`目标: ${truncateText(goal, OVERVIEW_GOAL_CHAR_LIMIT)}`);
  header.push('（trim 视图：对话保留、工具活动折叠为摘要；轮次号 T<N> 用于 session_read_turn 深入）');

  const body: string[] = [...header];
  let used = header.join('\n').length;
  let truncated = false;

  const todoLines = renderTodoTimeline(extractTodoEvents(rawMessages));
  if (todoLines.length > 0) {
    const block = ['──────────────────', ...todoLines];
    body.push(...block);
    used += block.join('\n').length + 1;
  }

  const callGroups = groupSeedByCall(seedMessages);
  const proseTexts = callGroups.map((group) => group.steps.map(renderSeedLine).join('\n'));
  const oneLinerTexts = callGroups.map(renderCallOneLiner);

  // 贪心降级：从最老的轮次开始，把超出预算的轮次从正文形态换成单行速览，
  // 直到总长装进预算。降级的是老轮次，最近轮次保留正文（现状优先）。
  let total = used + proseTexts.reduce((sum, text) => sum + text.length + 2, 0);
  let degradeCount = 0;
  while (degradeCount < callGroups.length && total > OVERVIEW_MAX_CHARS) {
    total -= proseTexts[degradeCount].length + 2;
    total += oneLinerTexts[degradeCount].length + 1;
    degradeCount += 1;
  }

  if (degradeCount > 0) {
    truncated = true;
    body.push('──────────────────', `## 前段轮次（单行速览，细节用 session_read_turn 展开）`);
    for (let index = 0; index < degradeCount; index++) {
      body.push(oneLinerTexts[index]);
    }
  }

  for (let index = degradeCount; index < callGroups.length; index++) {
    body.push('──────────────────', proseTexts[index]);
  }
  return { text: body.join('\n'), truncated };
}

function renderToolCallsInline(toolCalls: Array<Record<string, unknown>>): string[] {
  const lines: string[] = [];
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    const name = cleanText(call?.name) || 'unknown';
    const args = call?.args ?? call?.arguments ?? {};
    let argsText: string;
    try {
      argsText = JSON.stringify(args);
    } catch {
      argsText = '[unserializable]';
    }
    lines.push(`  → 调用 ${name}(${argsText})`);
  }
  return lines;
}

/**
 * 某轮全量展开：按 turn 过滤原始消息（含完整工具调用与结果）。单轮正文
 * 超出 TURN_DETAIL_MAX_CHARS 预算时首尾各半保留、中段省略并明示——首部
 * 是用户意图，尾部是本轮结论，中段通常是巨型工具结果。
 * timestamps（可选，与 messages 平行的毫秒数组）用于头部时间锚：模型读
 * 单轮详情时知道这轮发生在什么时候。
 * 返回 null 表示该轮不存在（或消息未标注 turn）。
 */
export function renderTurnDetail(
  messages: SessionMessage[],
  turn: number,
  meta: { agentId: string; sessionId: string },
  timestamps?: Array<number | null>,
): { text: string; truncated: boolean; omittedChars: number } | null {
  const list = Array.isArray(messages) ? messages : [];
  const selected = list
    .map((message, index) => ({ message, index }))
    .filter((item) => item.message?.turn === turn);
  if (selected.length === 0) return null;
  const timeAnchors = Array.isArray(timestamps) ? timestamps : [];
  const turnTime = selected.reduce((found, item) => {
    if (found) return found;
    return formatTimestamp(timeAnchors[item.index]);
  }, '');
  const lines: string[] = [
    `[会话轮次详情] ${meta.agentId}/${meta.sessionId} ${formatTurn(turn)}`
    + `（全量，共 ${selected.length} 条消息${turnTime ? ` ｜ ${turnTime}` : ''}）`,
  ];
  for (const { message } of selected) {
    const content = typeof message?.content === 'string' ? message.content : '';
    if (cleanText(message?.role) === 'tool') {
      lines.push(`[${formatTurn(turn)}] tool 结果(${cleanText(message?.toolCallId) || 'unknown'}): ${content}`);
      continue;
    }
    lines.push(`[${formatTurn(turn)}] ${cleanText(message?.role) || 'unknown'}: ${content}`);
    for (const callLine of renderToolCallsInline(message?.toolCalls ?? [])) {
      lines.push(callLine);
    }
  }
  const full = lines.join('\n');
  if (full.length <= TURN_DETAIL_MAX_CHARS) {
    return { text: full, truncated: false, omittedChars: 0 };
  }
  const keep = Math.floor(TURN_DETAIL_MAX_CHARS / 2);
  const omittedChars = full.length - keep * 2;
  const marker = `……（中段省略 ${omittedChars} 字符：单轮正文超出 ${TURN_DETAIL_MAX_CHARS} 预算，首尾各保留一半，被省略的通常是巨型工具结果中段）`;
  return {
    text: `${full.slice(0, keep)}\n${marker}\n${full.slice(full.length - keep)}`,
    truncated: true,
    omittedChars,
  };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

/**
 * 线程 ID 判别：线程全局 ID 固定 wt- 前缀（generateWorkThreadId），与会话
 * ID（session- 前缀）格式天然可辨，双模输入按前缀分流、零歧义。
 */
export function isThreadId(id: string): boolean {
  return id.startsWith('wt-');
}

function formatTimestamp(ms: unknown): string {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** ISO 字符串（目录条目 updatedAt 等）→ 本地友好格式；非法输入返回空串。 */
function formatIsoTimestamp(iso: unknown): string {
  if (typeof iso !== 'string' || !iso.trim()) return '';
  const ms = Date.parse(iso.trim());
  return Number.isFinite(ms) ? formatTimestamp(ms) : '';
}

/** 线程代际链条目（sessionChainMeta 形态：链事实 + 会话索引合并元数据）。 */
export interface ThreadChainEntry {
  sessionId?: string;
  role?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  endKind?: string | null;
  title?: string | null;
  updatedAt?: string | null;
  messageCount?: number | null;
  archived?: boolean;
}

/** 线程详情记录（GET /protoclaw/threads/:threadId 响应的 thread 字段子集）。 */
export interface ThreadDetailRecord {
  threadId?: string;
  agentId?: string;
  /** head Session 的索引标题（ADR-0041：线程记录自身的 title 不再消费）。 */
  headSessionTitle?: string | null;
  title?: string;
  status?: string;
  lifeState?: string;
  rootSessionId?: string;
  headSessionId?: string;
  sessionChain?: ThreadChainEntry[];
  createdAt?: number;
  updatedAt?: number;
}

const THREAD_LIFE_STATE_LABELS: Record<string, string> = {
  archived: '已归档',
  executing: '执行中',
  'pending-commands': '待投递指令',
  idle: '空闲',
  closed: '已关闭',
};

/**
 * 线程代际导航索引（threadId 输入的概览形态）：线程元信息 + 按代列出的
 * 会话链。这是定位视图不是内容视图——每代给出 sessionId（含可原样填参的
 * agentId 纯值标注）、标题、时间与规模、接续方式，AI 据此选定要深入的
 * 代，再以 sessionId 输入读会话概览。
 *
 * 代际链数据源：优先 sessionChainMeta（服务端已合并会话索引元数据——
 * 标题/规模/归档态，按代倒序最新在前）；缺省时退化为线程记录自带的
 * sessionChain（正序，无索引合并字段）。
 */
export function renderThreadOverview(
  thread: ThreadDetailRecord,
  sessionChainMeta?: ThreadChainEntry[],
): string {
  const threadId = cleanText(thread.threadId);
  const agentId = cleanText(thread.agentId);
  // ADR-0041：对话标题只取当前 head Session 的索引标题。线程记录里的 title
  // 是历史实现残留（也仍可能存在于旧数据里），不作为对话名称使用。
  const title = cleanText(thread.headSessionTitle) || '(无标题)';
  const lifeState = cleanText(thread.lifeState);
  const lifeLabel = THREAD_LIFE_STATE_LABELS[lifeState] || lifeState || cleanText(thread.status) || 'unknown';

  let chain: ThreadChainEntry[];
  if (Array.isArray(sessionChainMeta) && sessionChainMeta.length > 0) {
    chain = sessionChainMeta;
  } else {
    chain = [...(Array.isArray(thread.sessionChain) ? thread.sessionChain : [])].reverse();
  }

  const lines = [
    `[线程导航] ${threadId}「${title}」`,
    `agent: ${agentId || 'unknown'} ｜ 状态: ${lifeLabel} ｜ 创建: ${formatTimestamp(thread.createdAt) || 'unknown'} ｜ 更新: ${formatTimestamp(thread.updatedAt) || 'unknown'} ｜ 共 ${chain.length} 代`,
    '（线程是代际导航索引：同一对话经接续产生的各代会话按时间在此列出；选定代后用 session_read_overview 以该代 sessionId + agentId 深入，最终内容读取仍以会话为单位）',
  ];
  if (chain.length === 0) {
    lines.push('（无线程代际记录）');
    return lines.join('\n');
  }

  lines.push('──────────────────', '## 代际链（最新在前）');
  const total = chain.length;
  chain.forEach((entry, index) => {
    const sessionId = cleanText(entry.sessionId) || '(unknown)';
    const generation = total - index; // 倒序下标 0 = 最新代
    const marks = [`第 ${generation} 代`];
    if (sessionId === cleanText(thread.headSessionId)) marks.push('最新');
    if (sessionId === cleanText(thread.rootSessionId)) marks.push('起始');
    const facts: string[] = [];
    if (Number.isFinite(Number(entry.messageCount))) facts.push(`${Number(entry.messageCount)} 条消息`);
    const started = formatTimestamp(entry.startedAt);
    const ended = formatTimestamp(entry.endedAt);
    if (started) facts.push(`${started}${ended ? ` ~ ${ended}` : ' ~ 进行中'}`);
    if (cleanText(entry.endKind)) facts.push(`接续: ${cleanText(entry.endKind)}`);
    if (entry.archived === true) facts.push('会话已归档');
    const entryTitle = cleanText(entry.title);
    lines.push(
      `- [${marks.join('·')}] ${sessionId}${entryTitle ? `「${truncateText(entryTitle, 60)}」` : ''}`
      + ` (${facts.join(', ') || '无元数据'}) — agentId: ${agentId || 'unknown'}`,
    );
  });

  lines.push(
    '──────────────────',
    '阅读策略：最新代承载当前结论与状态、早期代含任务起源与背景；与任务相关的是哪一代就深入哪一代，无需逐代通读。',
  );
  return lines.join('\n');
}

/**
 * 取回线程详情（GET /protoclaw/threads/:threadId，线程全局唯一寻址不依赖
 * agentId）。404 返回 null（线程不存在，调用方转译为可读错误）；其他失败
 * 抛错由调用方捕获。
 */
async function fetchThreadDetail(
  serverOrigin: string,
  threadId: string,
): Promise<{ thread?: ThreadDetailRecord; sessionChainMeta?: ThreadChainEntry[] } | null> {
  const resp = await fetch(`${serverOrigin}/protoclaw/threads/${encodeURIComponent(threadId)}`, {
    headers: internalAuthHeaders(),
  });
  if (resp.status === 404) return null;
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    const message = (data as { message?: unknown; error?: unknown } | null);
    throw new Error(cleanText(message?.message) || cleanText(message?.error) || `threads 详情请求失败 (${resp.status})`);
  }
  return data as { thread?: ThreadDetailRecord; sessionChainMeta?: ThreadChainEntry[] } | null;
}

/**
 * 已验证的会话引用条目（injectSessionReferences 的注入输入）。
 * threadId / threadTitle / threadGenerations 可空：被引会话属于线程时由
 * 关联端点反查补齐（引用注入线程化的主身份升级）；非线程会话缺省，
 * 行格式与旧版一致。
 */
export interface VerifiedSessionReference {
  agentId: string;
  sessionId: string;
  title: string;
  sessionType: string;
  availability: 'ok' | 'missing' | 'unknown';
  threadId?: string;
  threadTitle?: string;
  threadGenerations?: number;
}

/**
 * 渲染引用注入 reminder。只陈述引用事实（每条会话的寻址身份），不讲解
 * 工具用法——读取工具的 agentId 是必填参数，AI 填参时从行内标注取值即可。
 * agentId 标注必须是可原样填参的纯值，禁止与 sessionType 等其他字段拼接
 * 成复合 token——历史上 `agent: xxx/main` 的写法会被 AI 整串当 agentId
 * 传入，下游 404（sessionType 不参与寻址，仅是元数据）。
 * 标题由 AI 自动生成，仅供定位参考——文案明确提示不能代表会话真实内容
 * 与方向，以 session_read_overview 实际内容为准。
 *
 * 线程身份行（threadId 非空）：首 token 为线程号（wt-…，可作
 * session_read_overview 输入读代际导航），括注内保留被引一代锚点与代数。
 * 行形态变化须与 server/session-relations/projection.js 的
 * parseReferenceLine 保持兼容（首 token 即寻址身份的骨架不变）。
 */
export function renderReferenceReminder(references: VerifiedSessionReference[]): string {
  const hasThreadRef = references.some(ref => Boolean(ref.threadId));
  const lines = references.map((ref) => {
    let head: string;
    if (ref.threadId) {
      const threadTitle = ref.threadTitle ? `「${truncateText(ref.threadTitle, 80)}」` : '';
      const anchorTitle = ref.title ? `「${truncateText(ref.title, 80)}」` : '';
      const generations = ref.threadGenerations ? `，共 ${ref.threadGenerations} 代` : '';
      head = `- ${ref.threadId}${threadTitle} — agentId: ${ref.agentId}（身份: ${ref.sessionType}，线程对话 · 被引一代: ${ref.sessionId}${anchorTitle}${generations}）`;
    } else {
      head = `- ${ref.sessionId}${ref.title ? `「${truncateText(ref.title, 80)}」` : ''} — agentId: ${ref.agentId}（身份: ${ref.sessionType}）`;
    }
    if (ref.availability === 'missing') return `${head} — 已不存在，无法读取，请告知用户该引用已失效`;
    if (ref.availability === 'unknown') return `${head} — 读取入口暂不可用，尝试读取失败时请告知用户`;
    return head;
  });
  const threadGuide = hasThreadRef
    ? '；标注线程身份（wt-…）的行可以线程号作 session_read_overview 输入读代际导航（一条线程的各代会话），选定代后回到 sessionId 深入'
    : '';
  return [
    '[会话引用] 用户在本条消息中引用了以下会话（标题由 AI 自动生成，仅供参考，不能代表会话真实内容与方向，请以实际读取内容为准）：',
    ...lines,
    `建议先用 session_read_overview 阅读概览，按需用 session_read_turn 深入相关轮次${threadGuide}；与当前任务无关的内容可忽略。`,
  ].join('\n');
}

/**
 * 引用账本条目（captureState 持久化数据，schema 随协议版本管理）。
 * origin 记最近一次交互来源（用户引用 / AI 读取），重复引用或读取时滚动
 * 更新 lastSeenAt 与元数据，不产生重复条目。
 */
export interface LedgerEntry {
  agentId: string;
  sessionId: string;
  title: string;
  sessionType: string;
  origin: 'user-reference' | 'agent-read';
  /** 最近一次引用/读取时刻（ISO 字符串）。 */
  lastSeenAt: string;
}

/** 账本注入 reminder 的条目形态：账本条目 + 注入时的存在性校验结果。 */
export type VerifiedLedgerEntry = LedgerEntry & { availability: 'ok' | 'missing' | 'unknown' };

const LEDGER_ORIGIN_LABELS: Record<LedgerEntry['origin'], string> = {
  'user-reference': '用户引用',
  'agent-read': '已读取',
};

/**
 * 渲染账本注入 reminder。与 renderReferenceReminder 同规则：agentId 标注
 * 必须是可原样填参的纯值（禁止复合 token），标题保留 AI 生成免责声明。
 * 每条带来源与最后交互时间——跨代后模型据此判断引用的新旧与语境。
 */
export function renderLedgerReminder(entries: VerifiedLedgerEntry[]): string {
  const lines = entries.map((entry) => {
    const time = formatTimestamp(Date.parse(entry.lastSeenAt));
    const head = `- ${entry.sessionId}${entry.title ? `「${truncateText(entry.title, 80)}」` : ''}`
      + ` — agentId: ${entry.agentId}（身份: ${entry.sessionType}，${LEDGER_ORIGIN_LABELS[entry.origin] ?? entry.origin}`
      + `${time ? `，${time}` : ''}）`;
    if (entry.availability === 'missing') return `${head} — 已不存在，无法读取`;
    if (entry.availability === 'unknown') return `${head} — 读取入口暂不可用`;
    return head;
  });
  return [
    '[会话引用账本] 本对话（含精简或接续之前的历史段）累计引用或读取过以下会话；轮转后如需回看内容，按行内寻址用 session_read_overview / session_read_turn 读取：',
    ...lines,
    '（标题由 AI 自动生成，仅供参考，不能代表会话真实内容与方向，请以实际读取内容为准；与当前任务无关的条目可忽略。）',
  ].join('\n');
}

/**
 * 按恢复来源决定恢复后的"账本已注入"标志。
 *
 * 接续 / 分支导入进入新的对话世代：上下文经过折叠或从分叉点重建，上一份
 * 账本 reminder 未必还在，复位后新代第一次 CallStart 注入一次（分支注入
 * 文件由宿主一次性消费，分支会话重启走 session-revive，不会重复复位）。
 * 其余来源都在同一代内，上一份 reminder 仍在上下文里，一律沿用快照时刻
 * 的值：session-revive（重开会话 / runtime 重启）、hot-reload（重载
 * feature）保持已注入，rollback 回到检查点时刻。未带来源的调用同此处理。
 *
 * 旧快照没有该字段时按未注入处理：升级后多注入一次，好过账本丢失。
 */
function resolveLedgerInjected(snapshotValue: unknown, origin?: RestoreOrigin): boolean {
  const kind = origin?.kind;
  if (kind === 'continuity-import' || kind === 'branch-import') return false;
  return snapshotValue === true;
}

/** 关联邻居（关联端点返回体的邻居条目形态）。 */
export interface ThreadRelationNeighbor {
  threadId: string;
  title?: string;
  agentId?: string;
  direction: 'references' | 'referenced-by' | 'both';
  count: number;
  lastSeenAt?: string;
}

/** 关联查询结果（/protoclaw/thread_relations 返回体的消费形态）。 */
export interface ThreadRelationsResult {
  resolvedThreadId: string;
  resolvedThreadTitle?: string;
  generations?: number;
  neighbors: ThreadRelationNeighbor[];
  component: { size: number; memberThreadIds?: string[] };
  partial?: boolean;
}

/** 读取返回附带的线程引用关联（session_read_overview / session_read_thread 的 relations 字段形态）。 */
export interface ThreadRelationsPayload {
  threadId: string;
  neighbors: ThreadRelationNeighbor[];
  componentSize: number;
  /** 投影未完全就绪时为 true（邻居列表可能不全）。 */
  partial?: boolean;
}

/** 读取返回关联提示的邻居行上限（单线程场景，克制提示体积）。 */
const READ_RELATION_NEIGHBOR_LINE_LIMIT = 8;

const RELATION_DIRECTION_LABELS: Record<ThreadRelationNeighbor['direction'], string> = {
  references: '该线程引用过',
  'referenced-by': '引用过该线程',
  both: '双向引用',
};

/** 端点返回体 → 读取返回的瘦 payload（读取场景主数据已在 text 中，只留关联事实）。 */
function toRelationsPayload(relations: ThreadRelationsResult): ThreadRelationsPayload {
  return {
    threadId: relations.resolvedThreadId,
    neighbors: Array.isArray(relations.neighbors) ? relations.neighbors : [],
    componentSize: relations.component?.size || 1,
    partial: relations.partial === true,
  };
}

/**
 * 渲染读取返回内的线程引用关联提示（附在 session_read_overview /
 * session_read_thread 返回 text 的尾部）。无邻居返回 null（无提示节）。
 *
 * 防误抽说明：该文本进入工具结果而非 system reminder，投影抽取的
 * content 门（source === 'session-reference' 且以「[会话引用]」开头，
 * 见 server/session-relations/projection.js）不可能命中工具结果；
 * 行前缀沿用「·」是惯例延续，非硬约束。
 */
export function renderThreadRelationsNote(relations: ThreadRelationsPayload): string | null {
  if (!relations.neighbors || relations.neighbors.length === 0) return null;
  const lines: string[] = [];
  let budget = READ_RELATION_NEIGHBOR_LINE_LIMIT;
  for (const neighbor of relations.neighbors) {
    if (budget <= 0) break;
    const title = neighbor.title ? `「${truncateText(neighbor.title, 60)}」` : '';
    const time = neighbor.lastSeenAt ? `，最近 ${formatTimestamp(Date.parse(neighbor.lastSeenAt))}` : '';
    const label = RELATION_DIRECTION_LABELS[neighbor.direction] || String(neighbor.direction);
    lines.push(`· ${neighbor.threadId}${title} — ${label}（${neighbor.count || 1} 次${time}）`);
    budget--;
  }
  const omitted = relations.neighbors.length - lines.length;
  if (omitted > 0) lines.push(`·（其余 ${omitted} 条关联略，可用 thread_list / 会话目录检索）`);
  const partialNote = relations.partial ? '，投影未完全就绪、列表可能不全' : '';
  return [
    `· [线程引用关联] ${relations.threadId} 的上下游（所在关联群共 ${relations.componentSize || 1} 条线程，含传递关联${partialNote}）：`,
    ...lines,
    '· 需要时以行内线程号（wt-…）作 session_read_overview 输入读代际导航；与当前任务无关的关联可忽略。',
  ].join('\n');
}

function formatDirectoryEntryText(entry: Record<string, unknown>): string[] {
  const title = cleanText(entry.title);
  const agentId = cleanText(entry.agentId);
  const sessionId = cleanText(entry.sessionId);
  const openDirectory = cleanText(entry.openDirectory);
  // updatedAt 是 ISO 原文，渲染为本地友好格式；非法值回退原文（不吞数据）。
  const updatedAt = formatIsoTimestamp(entry.updatedAt) || cleanText(entry.updatedAt);
  const messageCount = typeof entry.messageCount === 'number' ? entry.messageCount : 0;
  const sessionType = cleanText(entry.sessionType) || 'main';
  const preview = truncateText(cleanText(entry.preview), LIST_PREVIEW_CHAR_LIMIT);
  // 线程归属标注（可空）：同线程的多代条目共享同一 threadId，AI 可据此
  // 识别"这几条是同一对话的几代"并按 threadId 输入读代际导航。
  const threadId = cleanText(entry.threadId);
  const threadTitle = cleanText(entry.threadTitle);
  const threadNote = threadId ? ` — 线程 ${threadId}${threadTitle ? `「${truncateText(threadTitle, 40)}」` : ''}` : '';
  const lines = [
    `[${agentId}] ${sessionId} "${title}" (${sessionType}, ${messageCount}条, ${updatedAt})${openDirectory ? ` @ ${openDirectory}` : ''}${threadNote}`,
  ];
  if (preview) {
    lines.push(`    摘要: ${preview}`);
  }
  return lines;
}

class SessionReferenceFeatureInner implements AgentFeature {
  readonly name = 'session-reference';
  readonly source = fileURLToPath(import.meta.url).replace(/\\/g, '/');

  private _packageInfo: PackageInfo | null = null;

  getPackageInfo(): PackageInfo | null {
    if (!this._packageInfo) {
      this._packageInfo = getPackageInfoFromSource(this.source);
    }
    return this._packageInfo;
  }

  getTemplateNames(): string[] {
    return ['session-list', 'session-read', 'thread-transcript', 'session-search'];
  }

  /**
   * 输入框引用联动的消费入口：CallStart 读 metadata['session-reference']
   * 并注入 reminder。observe 语义——注入失败不阻断用户消息。
   */
  static hooks: HookDeclarations = {
    injectSessionReferences: { lifecycle: CoreLifecycle.CallStart, kind: 'observe' as const },
  };

  private readonly agentId: string;
  private readonly sessionId: string;
  private readonly serverOrigin: string;

  /** 引用账本：本会话（含接续前身）引用/读取过的会话寻址，随 continuity 转移。 */
  private ledger: LedgerEntry[] = [];
  /**
   * 账本注入的世代标志：本代的注入名额已消费（第一次 CallStart 评估后
   * 置位；账本为空、或条目全部属于本条消息而不产生 reminder 时同样置位），
   * 之后不再注入。随 captureState 持久化，restoreState 按恢复来源处理
   * （见 resolveLedgerInjected）。
   */
  private ledgerInjected = false;

  constructor(config: { agentId?: string; sessionId?: string; serverOrigin?: string } = {}) {
    this.agentId = cleanText(config.agentId)
      || process.env.PROTOCLAW_PREBUILT_AGENT_ID
      || 'programming-helper';
    // sessionId 无默认值：身份不可得时 session_myself 给出可读错误，而不是伪造寻址。
    // 不回落进程环境变量 PROTOCLAW_PREBUILT_SESSION_ID——共用进程（shared-by-project）
    // 里它只属于进程启动时的首个会话，后加入的会话回落过去会认到别的对话上，且因
    // 那是真实会话而不报错。会话身份只能由宿主逐会话注入（装配层 runtimeIdentity）。
    this.sessionId = cleanText(config.sessionId);
    this.serverOrigin = cleanText(config.serverOrigin)
      || process.env.PROTOCLAW_SERVER_ORIGIN
      || 'http://127.0.0.1:14200';
  }

  // ── 引用账本（captureState / restoreState 经 declareContinuity 持久化） ──

  /**
   * 记账：按 (agentId, sessionId) 去重，重复交互滚动更新来源与时间；
   * 超上限时按 lastSeenAt 挤出最旧条目。missing 的引用不记（账本价值在
   * 回看寻址，已删除的会话没有回看价值；存在性在每次注入时重新校验）。
   */
  recordLedger(
    ref: { agentId: string; sessionId: string; title?: string; sessionType?: string },
    origin: LedgerEntry['origin'],
  ): void {
    const agentId = cleanText(ref.agentId);
    const sessionId = cleanText(ref.sessionId);
    if (!agentId || !sessionId) return;
    const title = cleanText(ref.title);
    const sessionType = cleanText(ref.sessionType) || 'main';
    const now = new Date().toISOString();
    const existing = this.ledger.find((e) => e.agentId === agentId && e.sessionId === sessionId);
    if (existing) {
      existing.origin = origin;
      existing.lastSeenAt = now;
      if (title) existing.title = title;
      existing.sessionType = sessionType;
      return;
    }
    this.ledger.push({ agentId, sessionId, title, sessionType, origin, lastSeenAt: now });
    if (this.ledger.length > LEDGER_MAX_ENTRIES) {
      // 挤出最旧：lastSeenAt 最小者。并列（同毫秒批量记账）时取数组中
      // 更靠前的——push 序即插入序，先记的算更旧。不用排序截断：降序
      // 排序的稳定序在并列时会错误地把最新 push 的留在尾部被砍。
      let oldestIndex = 0;
      for (let index = 1; index < this.ledger.length; index++) {
        if (Date.parse(this.ledger[index].lastSeenAt) < Date.parse(this.ledger[oldestIndex].lastSeenAt)) {
          oldestIndex = index;
        }
      }
      this.ledger.splice(oldestIndex, 1);
    }
  }

  captureState(): unknown {
    return {
      schemaVersion: 1,
      references: this.ledger.map((entry) => ({ ...entry })),
      ledgerInjected: this.ledgerInjected,
    };
  }

  async restoreState(state: unknown, ctx?: RestoreContext): Promise<void> {
    const record = state && typeof state === 'object'
      ? (state as { references?: unknown; ledgerInjected?: unknown })
      : null;
    const refs = record?.references;
    this.ledger = (Array.isArray(refs) ? refs : [])
      .filter((entry): entry is Record<string, unknown> =>
        !!entry && typeof entry === 'object'
        && cleanText((entry as Record<string, unknown>).agentId) !== ''
        && cleanText((entry as Record<string, unknown>).sessionId) !== '')
      .slice(0, LEDGER_MAX_ENTRIES)
      .map((entry) => ({
        agentId: cleanText(entry.agentId),
        sessionId: cleanText(entry.sessionId),
        title: cleanText(entry.title),
        sessionType: cleanText(entry.sessionType) || 'main',
        origin: entry.origin === 'agent-read' ? 'agent-read' as const : 'user-reference' as const,
        lastSeenAt: cleanText(entry.lastSeenAt) || new Date().toISOString(),
      }));
    this.ledgerInjected = resolveLedgerInjected(record?.ledgerInjected, ctx?.origin);
  }

  /**
   * 解析并注入本条消息携带的会话引用（metadata['session-reference']），
   * 同时执行每代一次的账本注入（轮转后寻址接续的确定性通道）。
   *
   * 消费入口两个且互斥：call 边界（本 CallStart 钩子）与 call 内注入
   * （onTurnMetadata，agent 正忙时排队的消息经 dispatchTurnMetadata 派发）。
   * 账本注入只在 CallStart 路径：忙时追加的引用有自己的 reminder，账本
   * 在下一次 CallStart（若本代尚未注入过）补齐。
   */
  async injectSessionReferences(ctx: CallStartContext): Promise<void> {
    const entries = this.parseReferenceEntries(
      (ctx.metadata as Record<string, unknown> | undefined)?.['session-reference'],
    );
    const turn = typeof (ctx.agent as any)?._callIndex === 'number'
      ? (ctx.agent as any)._callIndex
      : 0;
    if (!this.ledgerInjected) {
      await this.injectLedgerOnce(ctx.context, turn, entries);
      // 注入完成才置位：中途异常（observe 钩子不阻断用户消息）时名额不被
      // 消费，下一次 CallStart 补注入。
      this.ledgerInjected = true;
    }
    if (entries.length === 0) return;
    await this.verifyAndInjectReferences(entries, ctx.context, turn);
  }

  /**
   * call 内注入点的消费入口：运行中追加的带引用消息不再等待 call 结束，
   * reminder 随注入点落位（与 CallStart 路径共享引用注入逻辑）。
   */
  async onTurnMetadata(
    value: unknown,
    { context, agent }: { context: Context; agent?: unknown },
  ): Promise<void> {
    const entries = this.parseReferenceEntries(value);
    if (entries.length === 0) return;
    const turn = typeof (agent as any)?._callIndex === 'number'
      ? (agent as any)._callIndex
      : 0;
    await this.verifyAndInjectReferences(entries, context, turn);
  }

  /** 解析 metadata 引用条目：非对象数组与缺 sessionId 的条目一律剔除。 */
  private parseReferenceEntries(raw: unknown): Array<Record<string, unknown>> {
    return Array.isArray(raw)
      ? raw.filter((item): item is Record<string, unknown> =>
          !!item && typeof item === 'object' && cleanText((item as Record<string, unknown>).sessionId) !== '')
      : [];
  }

  /**
   * 每代一次的账本注入：把累计引用/读取过的会话寻址重新交还模型。本条
   * 消息刚引用的会话有自己的专属 reminder，从账本注入中排除（同轮不双份）。
   */
  private async injectLedgerOnce(
    context: Context,
    turn: number,
    currentEntries: Array<Record<string, unknown>>,
  ): Promise<void> {
    const exclude = new Set(currentEntries.map((entry) =>
      `${cleanText(entry.agentId) || this.agentId}/${cleanText(entry.sessionId)}`));
    const candidates = this.ledger
      .filter((entry) => !exclude.has(`${entry.agentId}/${entry.sessionId}`))
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
    if (candidates.length === 0) return;
    const verified: VerifiedLedgerEntry[] = await Promise.all(candidates.map(async (entry) => ({
      ...entry,
      availability: await this.checkAvailability(entry.agentId, entry.sessionId),
    })));
    context.addSystemMessage(renderLedgerReminder(verified), turn, this.name, 'reminder');
  }

  /**
   * 校验存在性 → 反查线程身份（best-effort）→ 注入引用 reminder → 记账
   * （missing 不入账本）。
   *
   * 线程身份来自 /protoclaw/thread_relations 的会话反查路径：失败/超时
   * 静默降级——引用行回退会话身份（与旧版一致），主注入路径不被补充
   * 信息阻塞。同一响应里的引用关联（邻居/关联群）不在此消费——关联
   * 信息已后移到读取面（session_read_overview / session_read_thread
   * 返回附带），引用注入只携带被引对象自身的信息，防 overread。
   */
  private async verifyAndInjectReferences(
    entries: Array<Record<string, unknown>>,
    context: Context,
    turn: number,
  ): Promise<void> {
    const verified: VerifiedSessionReference[] = await Promise.all(entries.map(async (entry) => {
      const agentId = cleanText(entry.agentId) || this.agentId;
      const sessionId = cleanText(entry.sessionId);
      const availability = await this.checkAvailability(agentId, sessionId);
      return {
        agentId,
        sessionId,
        title: cleanText(entry.title),
        sessionType: cleanText(entry.sessionType) || 'main',
        availability,
      };
    }));
    const relationsByKey = new Map<string, ThreadRelationsResult>();
    await Promise.all(verified
      .filter(ref => ref.availability === 'ok')
      .map(async ref => {
        const relations = await this.fetchThreadRelationsSafe({ agentId: ref.agentId, sessionId: ref.sessionId });
        if (relations?.resolvedThreadId) relationsByKey.set(`${ref.agentId}/${ref.sessionId}`, relations);
      }));
    const enriched: VerifiedSessionReference[] = verified.map(ref => {
      const relations = relationsByKey.get(`${ref.agentId}/${ref.sessionId}`);
      if (!relations) return ref;
      return {
        ...ref,
        threadId: relations.resolvedThreadId,
        threadTitle: cleanText(relations.resolvedThreadTitle),
        threadGenerations: relations.generations || 0,
      };
    });
    // tag 不是给模型看的注解，而是引用事实的结构化副本：前端正式 user 行按位置
    // 归属（紧邻其前的系统行）读它来画引用药丸，不解析正文。形状契约：
    // { kind: 'session-reference', references: VerifiedSessionReference[] }，
    // 每项字段与正文渲染用的 enriched 完全一致。账本提醒（injectLedgerOnce）
    // 仍是字符串 'reminder'——它是累计清单，不属于某一条消息。
    // 改正文行形态须与 server/session-relations/projection.js 的 parseReferenceLine 兼容
    // （首 token 即寻址身份的骨架不变）。
    context.addSystemMessage(renderReferenceReminder(enriched), turn, this.name, {
      kind: 'session-reference',
      // 条目是纯 string / number / 数组的结构化数据；接口本身不带 JsonValue 的索引签名，故转一次。
      references: enriched as unknown as JsonValue,
    });
    for (const ref of verified) {
      if (ref.availability === 'missing') continue;
      this.recordLedger(ref, 'user-reference');
    }
  }

  /**
   * 线程关联查询：threadId 直连（wt- 全局唯一）或 agentId+sessionId 反查
   * 所属线程。8s 超时：冷启动投影首建分钟级（服务侧有启动预热），超时
   * 返回 null 走降级路径。消费方两个：引用注入（反查线程身份）与读取
   * 工具（返回附带 relations，按 threadId 直连）。
   */
  private async fetchThreadRelationsSafe(
    query: { threadId: string } | { agentId: string; sessionId: string },
  ): Promise<ThreadRelationsResult | null> {
    const params = new URLSearchParams(query as Record<string, string>);
    try {
      const resp = await fetch(`${this.serverOrigin}/protoclaw/thread_relations?${params}`, {
        headers: internalAuthHeaders(),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) return null;
      const data = await resp.json().catch(() => null);
      return data as ThreadRelationsResult | null;
    } catch {
      return null;
    }
  }

  /**
   * 端点结果 → 读取返回附带的 payload：无线程归属（非线程会话 / 查询
   * 失败降级）或无邻居（孤立线程）时返回 null，读取返回不附带 relations。
   */
  private resolveRelationsPayload(relations: ThreadRelationsResult | null): ThreadRelationsPayload | null {
    if (!relations?.resolvedThreadId) return null;
    const payload = toRelationsPayload(relations);
    return payload.neighbors.length > 0 ? payload : null;
  }

  /**
   * 引用目标的存在性验证。404 → 'missing'（reminder 中明示）；其他失败
   * （网络 / 服务错误）→ 'unknown'，不把基础设施故障误报为会话不存在。
   */
  private async checkAvailability(agentId: string, sessionId: string): Promise<'ok' | 'missing' | 'unknown'> {
    const params = new URLSearchParams({ agentId, sessionId });
    try {
      const resp = await fetch(`${this.serverOrigin}/protoclaw/session_record?${params}`, {
        headers: internalAuthHeaders(),
      });
      if (resp.ok) return 'ok';
      if (resp.status === 404) return 'missing';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  getTools(): Tool[] {
    return [
      {
        name: 'session_myself',
        parallelizable: true,
        render: { call: 'session-read', result: 'session-read' },
        description:
          '返回当前会话自身的寻址身份（agentId + sessionId，标题尽力附带）。' +
          '需要把"本会话"作为背景信息告知其他 agent 时使用——例如经 coder_shell 派工单时，'
          + '在工单里写明背景会话寻址，让子代理用 session_read_overview / session_read_turn '
          + '按址读取你的对话，复用你已有的探索结论而不必从零调研。标题仅供参考，不代表会话真实内容。',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          if (!this.sessionId) {
            return {
              error: '当前会话身份不可得（runtime 未注入 sessionId）：无法把本会话寻址告知其他 agent。'
                + '可改用 session_list 按更新时间定位本会话。',
            };
          }
          // 标题 best-effort：self-fetch 失败（服务不可达 / 索引未落）不影响身份返回，
          // 寻址二元组才是引用给其他 agent 的有效载荷。threadId / threadTitle
          // （可空）来自 session_record 的线程归属反查：本会话属于线程时一并
          // 返回，其他 agent 可直接以 threadId 读代际导航。
          let title = '';
          let threadId = '';
          let threadTitle = '';
          try {
            const record = await fetchSessionRecord(this.serverOrigin, this.agentId, this.sessionId);
            title = cleanText(record?.title);
            threadId = cleanText(record?.threadId);
            threadTitle = cleanText(record?.threadTitle);
          } catch { /* 标题缺省，身份照常返回 */ }
          const titleNote = title ? `「${truncateText(title, 80)}」` : '';
          const threadNote = threadId
            ? `\n所属线程: ${threadId}${threadTitle ? `「${truncateText(threadTitle, 40)}」` : ''}（可作为 session_read_overview 的输入读代际导航；本会话是该线程的其中一代）`
            : '';
          return {
            text: `当前会话身份：agentId: ${this.agentId} ｜ sessionId: ${this.sessionId}${titleNote}${threadNote}\n`
              + '（把本会话作为背景引用给其他 agent 时，转述上面两个寻址值即可；标题仅供参考）',
            agentId: this.agentId,
            sessionId: this.sessionId,
            ...(title ? { title } : {}),
            ...(threadId ? { threadId, ...(threadTitle ? { threadTitle } : {}) } : {}),
          };
        },
      },
      {
        name: 'session_list',
        parallelizable: true,
        render: { call: 'session-list', result: 'session-list' },
        description:
          '列出可参考的历史会话目录（跨 agent 聚合，可用 agentId 收敛到单个工作空间）。返回每个会话的 agentId、sessionId、标题、摘要、工作目录与更新时间；'
          + '属于线程宿主工作空间的条目带线程归属标注（— 线程 wt-…「线程标题」）：同一线程的多代条目共享同一 threadId，'
          + '线程 ID 可直接作为 session_read_overview 的输入读代际导航。'
          + '先找到目标会话的 agentId 与 sessionId（会话按二元组寻址），再用 session_read_overview 查看其概览。',
        parameters: {
          type: 'object',
          properties: {
            limit: {
              type: 'number',
              description: '最多返回的会话条数（可选，默认 50，按更新时间倒序）',
            },
            offset: {
              type: 'number',
              description: '跳过前 N 条，与 limit 配合翻页（可选，默认 0）',
            },
            agentId: {
              type: 'string',
              description: '限定工作空间 agentId（可选；只列该 agent 的会话，如寻找某个主代理的对话时收敛检索范围）',
            },
            includeArchived: {
              type: 'boolean',
              description: '是否包含已归档会话（可选，默认不包含）',
            },
            from: { type: 'string', description: '更新时间起点（ISO 日期/时间；仅包含该时刻及之后）' },
            to: { type: 'string', description: '更新时间终点（ISO 日期/时间；仅包含该时刻及之前；只给日期时包含整天）' },
          },
        },
        execute: async (args: any) => {
          const requestedLimit = typeof args?.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50;
          const limit = requestedLimit;
          const offset = typeof args?.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
          const params = new URLSearchParams({ limit: String(Math.min(limit, 50)) });
          if (offset > 0) params.set('offset', String(offset));
          const agentFilter = normalizeAgentIdFilter(args?.agentId);
          if (agentFilter) params.set('agentId', agentFilter);
          if (args?.includeArchived === true) params.set('includeArchived', '1');
          if (typeof args?.from === 'string' && args.from.trim()) params.set('from', args.from.trim());
          if (typeof args?.to === 'string' && args.to.trim()) params.set('to', args.to.trim());
          try {
            const resp = await fetch(`${this.serverOrigin}/protoclaw/session_directory?${params}`, {
              headers: internalAuthHeaders(),
            });
            const data = await resp.json().catch(() => null);
            if (!resp.ok) {
              return { error: data?.error || `session_directory 请求失败 (${resp.status})` };
            }
            const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
            const limitCapped = requestedLimit > 50 || data?.limitCapped === true;
            const capNote = limitCapped ? `请求 ${requestedLimit} 条，单次最多展示 ${data?.maxResults ?? 50} 条；可用 offset 继续翻页。` : '';
            if (sessions.length === 0) {
              return { text: `没有可参考的会话。${capNote}`, total: data.total ?? 0, sessions, requestedLimit, maxResults: data?.maxResults ?? 50, limitCapped };
            }
            const lines = sessions.flatMap(formatDirectoryEntryText);
            const rangeNote = offset > 0 ? `，第 ${offset + 1} 条起` : '';
            return {
              text: `共 ${data.total ?? sessions.length} 个会话（按更新时间倒序${rangeNote}）。${capNote}\n${lines.join('\n')}`,
              total: data.total ?? sessions.length,
              sessions,
              requestedLimit,
              maxResults: data?.maxResults ?? 50,
              limitCapped,
            };
          } catch (err: any) {
            return { error: `会话目录获取失败: ${err?.message || err}` };
          }
        },
      },
      {
        name: 'thread_list',
        parallelizable: true,
        render: { call: 'session-list', result: 'session-list' },
        description: '按更新时间倒序列出线程，每条线程只出现一次。支持时间范围、工作空间和归档过滤；最多返回 50 条，超出请求会明确标注上限，可用 offset 继续翻页。',
        parameters: {
          type: 'object',
          properties: {
            agentId: { type: 'string', description: '限定工作空间 agentId（可选）' },
            from: { type: 'string', description: '更新时间起点（ISO 日期/时间；包含起点）' },
            to: { type: 'string', description: '更新时间终点（ISO 日期/时间；只给日期时包含整天）' },
            includeArchived: { type: 'boolean', description: '是否包含已归档线程（默认不包含）' },
            limit: { type: 'number', description: '最多返回线程数，默认 50，单次上限 50' },
            offset: { type: 'number', description: '跳过前 N 条，用于翻页' },
          },
        },
        execute: async (args: any) => {
          const requestedLimit = typeof args?.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50;
          const params = new URLSearchParams({ limit: String(Math.min(requestedLimit, 50)) });
          for (const key of ['from', 'to'] as const) {
            if (typeof args?.[key] === 'string' && args[key].trim()) params.set(key, args[key].trim());
          }
          const agentFilter = normalizeAgentIdFilter(args?.agentId);
          if (agentFilter) params.set('agentId', agentFilter);
          if (Number.isFinite(args?.offset) && args.offset > 0) params.set('offset', String(Math.floor(args.offset)));
          if (args?.includeArchived === true) params.set('includeArchived', '1');
          try {
            const resp = await fetch(`${this.serverOrigin}/protoclaw/thread_directory?${params}`, { headers: internalAuthHeaders() });
            const data = await resp.json().catch(() => null);
            if (!resp.ok) return { error: data?.error || `thread_directory 请求失败 (${resp.status})` };
            const threads = Array.isArray(data?.threads) ? data.threads : [];
            const note = requestedLimit > 50 || data?.limitCapped
              ? `请求 ${requestedLimit} 条，单次最多展示 ${data?.maxResults ?? 50} 条；可用 offset 继续翻页。`
              : '';
            const lines = threads.map((thread: any) =>
              `[${thread.agentId}] ${thread.threadId}「${thread.title || '(无标题)'}」(${thread.generationCount} 代, ${thread.updatedAt || '时间未知'}${thread.archived ? ', 已归档' : ''}) head=${thread.headSessionId || '?'}`);
            const limitCapped = requestedLimit > 50 || data?.limitCapped === true;
            return {
              text: threads.length ? `共 ${data.total ?? threads.length} 个线程，展示 ${threads.length} 个。${note}\\n${lines.join('\\n')}` : `没有匹配的线程。${note}`,
              threads,
              total: data.total ?? threads.length,
              requestedLimit,
              maxResults: data?.maxResults ?? 50,
              limitCapped,
            };
          } catch (err: any) { return { error: `线程目录获取失败: ${err?.message || err}` }; }
        },
      },
      {
        name: 'session_read_thread',
        parallelizable: true,
        render: { call: 'thread-transcript', result: 'thread-transcript' },
        description: '读取线程聚合后的连续对话时间线（账目驱动）：每代附代卡（标题/时间/消息数/接续方式）；Trim 重放的前代对话按 handoff 账目折叠为单行，接续注记与摘要显式呈现；用户与助手正文保留、系统注入与工具活动折叠为一行。每条消息带来源 sessionId/turn/messageIndex，原文用 session_read_turn 回读。线程存在引用关联时，返回附 relations 字段与文末 [线程引用关联] 提示（同 session_read_overview）。',
        parameters: {
          type: 'object',
          properties: { threadId: { type: 'string', description: '线程 ID（wt- 前缀）' } },
          required: ['threadId'],
        },
        execute: async (args: any) => {
          const threadId = cleanText(args?.threadId);
          if (!isThreadId(threadId)) return { error: 'threadId 必须是 wt- 前缀的线程 ID' };
          try {
            // 关联查询与时间线并发：读取该线程时附带引用关联（防 overread 的读取面）。
            const relationsPromise = this.fetchThreadRelationsSafe({ threadId });
            const params = new URLSearchParams({ threadId });
            const resp = await fetch(`${this.serverOrigin}/protoclaw/thread_transcript?${params}`, { headers: internalAuthHeaders() });
            const data = await resp.json().catch(() => null);
            if (!resp.ok) return { error: data?.error || `thread_transcript 请求失败 (${resp.status})` };
            // ── 渲染分级（账目驱动）──
            // 锚点（代卡/接续边界/重放折叠行/注入项/用户消息）优先保留；
            // 助手/工具/系统消息为可压缩项。预算从尾部（最新代）向前分配，
            // 早期代在剩余预算内回捞锚点：最新状态完整、旧代脉络骨架在场。
            const fmtTime = (ts: any) => {
              const n = Number(ts);
              if (!Number.isFinite(n) || n <= 0) return '?';
              const d = new Date(n);
              const pad = (v: number) => String(v).padStart(2, '0');
              return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
            };
            const clip = (text: unknown, max: number) => {
              const s = String(text ?? '');
              return s.length > max ? `${s.slice(0, max)}…（共 ${s.length} 字，已截断）` : s;
            };
            const argSummary = (call: any) => clip(JSON.stringify(call?.args ?? call?.arguments ?? {}), 160);
            const addr = (source: any) => `${source?.sessionId || '?'} / T${source?.turn ?? '?'} / 消息 ${source?.messageIndex ?? '?'}`;
            const BOUNDARY_NOTE_CN: Record<string, string> = {
              'handoff-missing': '无接续账目',
              'seed-empty': '账目种子为空',
              'seed-not-located': '账目与快照不匹配',
              'injection-undeclared': '注入项未声明',
            };
            type Item = { text: string; anchor: boolean; gen: number };
            const items: Item[] = [];
            let gen = 0;
            for (const event of data.events || []) {
              if (event.kind === 'generation-header') {
                gen += 1;
                const notes: string[] = [];
                if (event.replayCount > 0) notes.push(`重放 ${event.replayCount} 条已折叠`);
                if (event.boundary === 'unknown') {
                  const rawNotes = (Array.isArray(event.notes) ? event.notes : []).map((n: string) => BOUNDARY_NOTE_CN[n] || n);
                  notes.push(`边界未知${rawNotes.length ? `（${rawNotes.join('、')}）` : ''}：种子与新增未区分`);
                }
                const noteText = notes.length ? ` · ${notes.join(' · ')}` : '';
                items.push({
                  anchor: true,
                  gen,
                  text: `═══ 第 ${gen} 代「${cleanText(event.title) || '(无标题)'}」${fmtTime(event.startedAt)} ~ ${event.endedAt ? fmtTime(event.endedAt) : '进行中'} · 消息 ${event.messageCount ?? '?'}${noteText} ═══`,
                });
              } else if (event.kind === 'succession') {
                items.push({ anchor: true, gen, text: `── 接续：${cleanText(event.endKind) || '?'}（${event.fromSessionId} → ${event.toSessionId}）──` });
              } else if (event.kind === 'replay') {
                items.push({ anchor: true, gen, text: `[重放｜${event.sessionId} 消息 ${event.fromMessageIndex}..${event.toMessageIndex}] 上代经接续保留的 ${event.count} 条对话已折叠，原文按此地址回读` });
              } else if (event.kind === 'injection') {
                const label = event.injectionKind === 'summary' ? '接续摘要' : event.injectionKind === 'trim-notice' ? '接续注记' : `接续注入·${event.injectionKind}`;
                const limit = event.injectionKind === 'summary' ? 4000 : 2000;
                items.push({ anchor: true, gen, text: `[${label}｜${addr(event.source)}] ${clip(event.content, limit)}` });
              } else if (event.kind === 'generation-unavailable') {
                items.push({ anchor: true, gen, text: `[该代记录暂不可读｜${event.sessionId}] ${event.reason}` });
              } else if (event.kind === 'message') {
                const a = addr(event.source);
                if (event.role === 'user') {
                  items.push({ anchor: true, gen, text: `[用户｜${a}] ${clip(event.content, 2000)}` });
                } else if (event.role === 'assistant') {
                  let text = `[助手｜${a}] ${clip(event.content, 2000)}`;
                  for (const call of event.toolCalls || []) text += `\n  → 调用 ${cleanText(call.name) || 'unknown'}(${argSummary(call)})`;
                  items.push({ anchor: false, gen, text });
                } else if (event.role === 'tool') {
                  items.push({ anchor: false, gen, text: `[工具结果｜${a}] ${clip(event.content, 120)}` });
                } else {
                  items.push({ anchor: false, gen, text: `[系统注入｜${a}] ${String(event.content ?? '').length} 字（身份/技能/风格/提醒类注入，原文回读见地址）` });
                }
              }
            }

            const TOTAL_BUDGET = 26_000;
            const TAIL_SHARE = 0.8;
            let tailUsed = 0;
            let cut = 0;
            for (let i = items.length - 1; i >= 0; i--) {
              const cost = items[i].text.length + 1;
              if (tailUsed + cost > TOTAL_BUDGET * TAIL_SHARE) { cut = i + 1; break; }
              tailUsed += cost;
            }
            const rescued: string[] = [];
            const skippedByGen = new Map<number, number>();
            let rescueUsed = 0;
            if (cut > 0) {
              for (let i = cut - 1; i >= 0; i--) {
                const item = items[i];
                if (!item.anchor) { skippedByGen.set(item.gen, (skippedByGen.get(item.gen) || 0) + 1); continue; }
                const cost = item.text.length + 1;
                if (rescueUsed + cost > TOTAL_BUDGET - tailUsed) break;
                rescueUsed += cost;
                rescued.unshift(item.text);
              }
            }
            const tailCount = items.length - cut;
            const omitted = items.length - rescued.length - tailCount;
            const lines: string[] = [`[线程连续对话] ${threadId}${cleanText(data?.title) ? `「${cleanText(data.title)}」` : ''} · ${gen} 代 · ${data.events?.length || 0} 条事件`];
            lines.push(...rescued);
            if (skippedByGen.size) {
              const skipNotes = [...skippedByGen.entries()].sort((a, b) => a[0] - b[0])
                .map(([g, n]) => `第 ${g} 代省略 ${n} 条`);
              lines.push(`[早期代的过程消息已折叠：${skipNotes.join('、')}；回读见各行地址]`);
            }
            if (omitted > 0) {
              lines.push(`[为控制篇幅，前段另有 ${omitted} 条事件未展开；可按代卡与各行地址用 session_read_turn 回读]`);
            }
            lines.push(...items.slice(cut).map((item) => item.text));
            const payload = this.resolveRelationsPayload(await relationsPromise);
            const note = payload ? renderThreadRelationsNote(payload) : null;
            if (note) lines.push(note);
            return {
              text: lines.join('\n'),
              threadId,
              eventCount: data.events?.length || 0,
              omittedEvents: omitted,
              generations: data.generations || [],
              ...(note ? { relations: payload } : {}),
            };
          } catch (err: any) {
            return { error: `线程对话读取失败: ${err?.message || err}` };
          }
        },
      },
      {
        name: 'session_search',
        parallelizable: true,
        render: { call: 'session-search', result: 'session-search' },
        description: '搜索历史对话内容，自动排除当前对话（含同一线程的其他代），跨工作空间按线程聚合，按域分流：搜对话正文（用户/助手消息）或搜工具调用（工具名+参数、工具结果）。空格分隔多词 AND。接续重放副本不重复命中（前代索引已可搜）。结果带原始消息来源地址（agentId/sessionId/T轮次/消息号），可用 session_read_turn 回读全文。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '查询词；多个词以空格分隔，所有词都须命中同一条消息' },
            domain: { type: 'string', enum: ['conversation', 'tooling'], description: '搜索域，必传分流：conversation=对话正文（用户/助手消息），tooling=工具调用（工具名+参数与工具结果）' },
            agentId: { type: 'string', description: '限定工作空间 agentId（可选；缺省搜全部工作空间）' },
            scope: { type: 'string', enum: ['all', 'main', 'archived'], description: '会话范围，默认 all' },
            from: { type: 'string', description: '更新时间起点（ISO 日期/时间）' },
            to: { type: 'string', description: '更新时间终点（ISO 日期/时间）' },
            limit: { type: 'number', description: '最多返回线程数，默认 50，单次上限 50' },
            offset: { type: 'number', description: '跳过前 N 条，用于翻页' },
          },
          required: ['query', 'domain'],
        },
        execute: async (args: any) => {
          const query = cleanText(args?.query);
          if (!query) return { error: 'query is required' };
          const domain = args?.domain === 'conversation' || args?.domain === 'tooling' ? args.domain : null;
          if (!domain) return { error: 'domain is required (conversation|tooling)' };
          try {
            const params = new URLSearchParams({ q: query, domain });
            // 排除当前对话，避免把正在生成的上下文再次作为搜索证据注入模型。
            // 服务端会将会话身份提升到所属线程后过滤整条对话（含旧代）。
            if (this.agentId && this.sessionId) {
              params.set('excludeAgentId', this.agentId);
              params.set('excludeSessionId', this.sessionId);
            }
            const agentFilter = normalizeAgentIdFilter(args?.agentId);
            if (agentFilter) params.set('agentId', agentFilter);
            if (args?.scope === 'main' || args?.scope === 'archived') params.set('scope', args.scope);
            const requestedLimit = Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 50;
            params.set('limit', String(Math.min(requestedLimit, 50)));
            if (Number.isFinite(args?.offset) && args.offset > 0) params.set('offset', String(Math.floor(args.offset)));
            if (typeof args?.from === 'string' && args.from.trim()) params.set('from', args.from.trim());
            if (typeof args?.to === 'string' && args.to.trim()) params.set('to', args.to.trim());
            const resp = await fetch(`${this.serverOrigin}/protoclaw/search_conversations?${params}`, { headers: internalAuthHeaders() });
            const data = await resp.json().catch(() => null);
            if (!resp.ok) return { error: data?.error || `search_conversations 请求失败 (${resp.status})` };
            const groups = Array.isArray(data?.results) ? data.results : [];
            const coverage = Array.isArray(data?.indexCoverage) ? data.indexCoverage : [];
            // 服务端只在「还有会话没建完」时给出覆盖信息，每项为
            // `{ agentId, pendingSessions, indexedChars }`。旧服务端（重启前）可能是别的形状，
            // 那种情况只给中性提示——旧形状里的 droppedToolRows / droppedCallRows /
            // skippedSessions 只统计「本次新丢弃的行」，恒为 0，照着说会误导模型。
            const coverageParts = coverage.map((cov: any) => {
              const agentId = cleanText(cov?.agentId) || '未知工作空间';
              const pending = Number(cov?.pendingSessions);
              return Number.isFinite(pending) && pending > 0
                ? `${agentId} 还有 ${pending} 个会话尚未建入搜索索引（通常是刚发生过变化的会话），本次结果可能不完整；稍后重试可得到完整结果。`
                : `${agentId} 的搜索索引不完整，工具调用域的结果可能不全。`;
            });
            const coverageNote = coverageParts.length ? `[索引提示] ${coverageParts.join('；')}` : '';
            const capped = requestedLimit > 50 || data?.limitCapped === true;
            const capNote = capped ? `请求 ${requestedLimit} 个结果，单次最多展示 ${data?.maxResults ?? 50} 个线程；可用 offset 翻页或缩小范围。` : '';
            const cappedTotal = data.totalThreads ?? data.total ?? 0;
            const total = data.totalThreads !== undefined ? cappedTotal : Math.max(cappedTotal, groups.length);
            if (groups.length === 0) return { text: `${coverageNote ? `${coverageNote}` : ''}没有找到匹配“${query}”的对话。${capNote}`, total, results: [], requestedLimit, maxResults: data?.maxResults ?? 50, limitCapped: capped };
            const lines = [`[对话搜索] “${query}” 命中 ${total} 个线程（展示 ${groups.length} 个）。${capNote}`];
            if (coverageNote) lines.push(coverageNote);
            for (const group of groups) {
              lines.push(`\\n## ${group.threadId || '(非线程会话)'}${group.title ? `「${group.title}」` : ''} — agentId: ${group.agentId}`);
              for (const match of group.matches || []) {
                const source = match.source || {};
                lines.push(`- [${match.role}${match.kind ? `/${match.kind}` : ''}] ${match.snippet}\\n  来源: ${source.agentId}/${source.sessionId} T${source.turn ?? '?'} 消息 ${source.messageIndex ?? '?'}`);
              }
            }
            return { text: lines.join('\\n'), total, results: groups, requestedLimit, maxResults: data?.maxResults ?? 50, limitCapped: capped };
          } catch (err: any) {
            return { error: `对话搜索失败: ${err?.message || err}` };
          }
        },
      },
      {
        name: 'session_read_overview',
        parallelizable: true,
        render: { call: 'session-read', result: 'session-read' },
        description:
          '读取概览，输入双模：sessionId 输入返回该会话的 trim 视图概览；threadId 输入（wt- 前缀，线程全局唯一）返回线程的代际导航索引。' +
          '会话概览：头部为会话背景（标题、目标、时间范围、归档态、消息数，缺省字段自动省略）与任务事件时间线（todo 语义锚点），' +
          '正文为按 call 分组的对话骨架（用户/AI 消息保留，工具活动折叠为单行摘要），每行标注轮次号 T<N>；' +
          '轮次过多时未入正文的轮次以单行速览收录（概览覆盖全部轮次）。' +
          '线程导航：线程元信息 + 代际链（每代的 sessionId、标题、时间与规模、接续方式），用于定位要深入的会话——选定代后仍以该代 sessionId + agentId 调用本工具读会话概览。' +
          '阅读策略：仅对与当前任务相关的轮次/代际深入，不要逐轮通读——概览是索引不是全文；' +
          '用户意图不明确时，先复述概览脉络与用户确认关注点再下钻。' +
          '所属线程存在引用关联时，返回附 relations 字段与文末 [线程引用关联] 提示（一跳邻居与关联群规模，显式引用重建），供按需追踪关联对话，与当前任务无关可忽略。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: {
              type: 'string',
              description: '要读取的会话 ID，或线程 ID（wt- 前缀）',
            },
            agentId: {
              type: 'string',
              description: '会话所属的 agent ID（session_list 条目或会话引用 reminder 行内 agentId 标注的值）；sessionId 输入时必填，threadId 输入时无需提供（线程全局唯一）',
            },
          },
          required: ['sessionId'],
        },
        execute: async (args: any) => {
          const sessionId = cleanText(args?.sessionId);
          const agentId = cleanText(args?.agentId);
          if (!sessionId) {
            return { error: 'sessionId is required' };
          }
          try {
            if (isThreadId(sessionId)) {
              // 关联查询与线程详情并发：读取该线程时才提示邻居线索（防 overread）。
              const relationsPromise = this.fetchThreadRelationsSafe({ threadId: sessionId });
              const detail = await fetchThreadDetail(this.serverOrigin, sessionId);
              if (detail === null) {
                return {
                  error: `线程不存在: ${sessionId}（线程按全局 ID 寻址；若要读的是对话，请改用 sessionId 输入）`,
                };
              }
              const thread = detail?.thread;
              if (!thread || !cleanText(thread.threadId)) {
                return { error: '线程详情响应缺少 thread 记录' };
              }
              const chainMeta = Array.isArray(detail?.sessionChainMeta) ? detail.sessionChainMeta : undefined;
              const text = renderThreadOverview(thread, chainMeta);
              const payload = this.resolveRelationsPayload(await relationsPromise);
              const note = payload ? renderThreadRelationsNote(payload) : null;
              return {
                text: note ? `${text}\n${note}` : text,
                threadId: cleanText(thread.threadId),
                ...(note ? { relations: payload } : {}),
              };
            }
            if (!agentId) {
              return { error: 'agentId is required（会话按 (agentId, sessionId) 二元组寻址，不能省略；线程 ID 输入时无需 agentId）' };
            }
            // 关联查询与会话记录并发：会话属于线程时读取返回附带引用关联。
            const relationsPromise = this.fetchThreadRelationsSafe({ agentId, sessionId });
            const record = await fetchSessionRecord(this.serverOrigin, agentId, sessionId);
            const messages = Array.isArray(record?.messages) ? record.messages : [];
            if (messages.length === 0) {
              return { error: `会话没有消息: ${agentId}/${sessionId}` };
            }
            // AI 主动读取同样入账（agent-read 来源）：轮转后账本持有全部
            // 寻址，不依赖旧上下文里的工具调用参数存活。
            this.recordLedger({
              agentId,
              sessionId,
              title: cleanText(record?.title),
              sessionType: cleanText(record?.sessionType),
            }, 'agent-read');
            const policy = normalizeExportPolicy();
            const { seedMessages } = buildTrimmedSeedMessages(messages, policy);
            const timeRange = extractTimeRange(record?.timestamps);
            const { text, truncated } = renderSeedOverview(messages, seedMessages, {
              agentId,
              sessionId,
              title: cleanText(record?.title),
              goal: cleanText(record?.goal),
              sessionType: cleanText(record?.sessionType),
              archived: record?.archived === true,
              messageCount: messages.length,
              firstAt: timeRange?.firstAt ?? null,
              lastAt: timeRange?.lastAt ?? null,
            });
            const payload = this.resolveRelationsPayload(await relationsPromise);
            const note = payload ? renderThreadRelationsNote(payload) : null;
            return {
              text: note ? `${text}\n${note}` : text,
              truncated,
              messageCount: messages.length,
              ...(note ? { relations: payload } : {}),
            };
          } catch (err: any) {
            return { error: `会话概览读取失败: ${err?.message || err}` };
          }
        },
      },
      {
        name: 'session_read_turn',
        parallelizable: true,
        render: { call: 'session-read', result: 'session-read' },
        description:
          '读取指定会话某一轮的完整原始内容（含完整的工具调用与工具结果；单轮正文超出预算时保留首尾、中段省略并明示）。' +
          '轮次号来自 session_read_overview 概览中的 T<N> 标注。',
        parameters: {
          type: 'object',
          properties: {
            sessionId: {
              type: 'string',
              description: '要读取的会话 ID',
            },
            turn: {
              type: 'number',
              description: '轮次号（session_read_overview 输出中的 T<N>）',
            },
            agentId: {
              type: 'string',
              description: '会话所属的 agent ID（session_list 条目或会话引用 reminder 行内 agentId 标注的值）',
            },
          },
          required: ['sessionId', 'turn', 'agentId'],
        },
        execute: async (args: any) => {
          const sessionId = cleanText(args?.sessionId);
          const turn = Number(args?.turn);
          const agentId = cleanText(args?.agentId);
          if (!sessionId) {
            return { error: 'sessionId is required' };
          }
          if (!agentId) {
            return { error: 'agentId is required（会话按 (agentId, sessionId) 二元组寻址，不能省略）' };
          }
          if (!Number.isInteger(turn) || turn < 0) {
            return { error: 'turn 必须是非负整数（来自概览中的 T<N> 标注）' };
          }
          try {
            const record = await fetchSessionRecord(this.serverOrigin, agentId, sessionId, turn);
            let messages = Array.isArray(record?.messages) ? record.messages : [];
            let timestamps = Array.isArray(record?.timestamps) ? record.timestamps : undefined;
            if (messages.length === 0) {
              // 按轮取回为空：轮次不存在，或远端旧版忽略 turn 参数后该轮确实无消息。
              // 回退全量取回一次，保证「轮次不存在」错误里 availableTurns 提示可用。
              const full = await fetchSessionRecord(this.serverOrigin, agentId, sessionId);
              messages = Array.isArray(full?.messages) ? full.messages : [];
              timestamps = Array.isArray(full?.timestamps) ? full.timestamps : undefined;
            }
            const detail = renderTurnDetail(messages, turn, { agentId, sessionId }, timestamps);
            if (detail === null) {
              const availableTurns = collectTurns(messages);
              return {
                error: `轮次 ${turn} 不存在`,
                availableTurns,
                hint: '可先用 session_read_overview 获取有效的轮次标注',
              };
            }
            // 成功读取入账（agent-read 来源）。
            this.recordLedger({
              agentId,
              sessionId,
              title: cleanText(record?.title),
              sessionType: cleanText(record?.sessionType),
            }, 'agent-read');
            return {
              text: detail.text,
              turn,
              truncated: detail.truncated,
              omittedChars: detail.omittedChars,
              messageCount: messages.filter((m) => m?.turn === turn).length,
            };
          } catch (err: any) {
            return { error: `会话轮次读取失败: ${err?.message || err}` };
          }
        },
      },
    ];
  }
}

/**
 * continuity 自声明包装：引用账本随 trim / rotate / branch 接续与快照恢复
 * 流转（专用协议，importMode replace——restoreState 恢复的是账本全集，
 * 新代继续滚动记账）。装配方（prebuilt agent.js）继续 import 同名导出，
 * 包装对构造签名与静态 hooks 透明。
 */
export const SessionReferenceFeature = declareContinuity(SessionReferenceFeatureInner, {
  protocol: SESSION_REFERENCE_CONTINUITY_PROTOCOL,
  importMode: 'replace',
});

/**
 * 取回会话记录。带 turn 时请求按轮过滤（server 只回该轮消息，省去大体积
 * 全量传输）；远端旧版不认识 turn 参数会回全量，由调用方按 turn 自行过滤，
 * 行为兼容。
 */
async function fetchSessionRecord(serverOrigin: string, agentId: string, sessionId: string, turn?: number) {
  const params = new URLSearchParams({ agentId, sessionId });
  if (Number.isInteger(turn)) params.set('turn', String(turn));
  const resp = await fetch(`${serverOrigin}/protoclaw/session_record?${params}`, {
    headers: internalAuthHeaders(),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new Error(data?.error || `session_record 请求失败 (${resp.status})`);
  }
  return data;
}

function collectTurns(messages: SessionMessage[]): number[] {
  const turns = new Set<number>();
  for (const message of messages) {
    if (Number.isInteger(message?.turn)) {
      turns.add(message.turn as number);
    }
  }
  return [...turns].sort((a, b) => a - b);
}
