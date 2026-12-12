/**
 * panel-instance-identity.js — 面板实例的身份计算（ADR-0059 §4）
 *
 * 实例的身份 = 单元 + 归属范围，由壳层统一计算，面板不再自己给出实例键。
 * 本模块是那个唯一的计算点：读面板声明里的归属级别（binding），结合「当前
 * 工作空间 / 当前对话」的只读事实，产出稳定的实例身份。
 *
 * 只读边界：本模块只读（对话访问 + 线程索引 + window 上的当前视图事实），不 import
 * debug-panel-host / files-scenes / claw-host——后三者是面板机制的实施方，
 * 反向依赖会构成 import 环。线程索引经 window 桥晚绑定读取（thread-store
 * 已把 getThreadForSession defineKey 成 window 访问器，读到的是同一份模块
 * 活绑定）：thread-store 的模块相带周期刷新计时器，本模块被面板宿主的
 * 装载链静态拉进，静态 import 会把那两个计时器带进每一条无关链（debug 域
 * 测试有「用例零残留计时器」契约），晚绑定让身份计算只发生在调用期。
 *
 * 当前归属范围（ADR-0059 §2）：对话的范围以线程为准——有线程的对话按线程算，
 * 没线程的退化为按会话算；分支是另一条线程（另一个范围），接续不换线程
 * （不换范围）。取不到当前工作空间或当前会话时没有对话级范围（返回 null）。
 */

import { readConversationVisit } from './conversation-visit.js';

// ── 声明解析 ──────────────────────────────────────────────────────

/**
 * 未声明时的缺省归属：对话级、跟随（ADR-0059 §3：存量单元没有声明的，
 * 按「对话级，跟随」处理）。
 */
export function defaultBinding() {
  return { level: 'conversation', pin: false };
}

/**
 * 面板声明是否显式写明了归属级别。判定与 claw-host 的 normalizeBinding 同规则
 * （两处独立实现：claw-host 是 classic 脚本不可 import，否则构成环）——
 * binding 是非数组对象、level ∈ { workspace, conversation }（global 预留档
 * 不算声明过）、pin（若存在）是布尔值。
 *
 * 实例登记要靠它分流：声明过 binding 的面板走实例登记表（ADR-0060 的寿命与
 * 状态归属），未声明的走存量旧路径——存量面板的行为必须不变。
 */
export function isBindingDeclared(panel) {
  const raw = panel?.binding;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (raw.level !== 'workspace' && raw.level !== 'conversation') return false;
  if (raw.pin !== undefined && typeof raw.pin !== 'boolean') return false;
  return true;
}

/**
 * 面板的归属级别：{ level, pin }。未声明（或声明非法——注册表入口已拦截，
 * 此处再兜一层）按「对话级，跟随」返回缺省值。
 *
 * 选择理由：不采用「未声明返回 null、另给缺省值函数」的形状——调用方几乎
 * 总是要「这个面板按什么归属对待」，让 resolveBinding 直接给出可用值（未声明
 * 即缺省），调用方不需要处处写 `resolveBinding(p) || defaultBinding()`；
 * 「是否显式声明过」由 isBindingDeclared 单独回答，两个问题两个入口，语义
 * 不混在一起。
 */
export function resolveBinding(panel) {
  if (!isBindingDeclared(panel)) return defaultBinding();
  const { level } = panel.binding;
  // pin 只在对话级有意义（可固定是对话级的形态）：工作空间级恒 false，
  // 与 claw-host / 服务端的归一化口径一致
  return { level, pin: level === 'conversation' ? panel.binding.pin === true : false };
}

// ── 当前归属范围 ──────────────────────────────────────────────────

/**
 * 当前工作空间。取值来源与现状一致（files-scenes 的 currentIdentity /
 * debug-panel-host 的 pluginPanelContext 同款）：宿主记录优先、聚焦兜底。
 * 取不到当前工作空间时返回 null。
 */
export function currentWorkspaceScope() {
  const agentId = window.getCurrentHostAgentRecord?.()?.id || window.focusedAgentId || '';
  if (!agentId) return null;
  return { level: 'workspace', agentId };
}

/**
 * 当前对话的范围：{ level: 'conversation', agentId, threadId, sessionId }。
 * 有线程按线程（threadId 非空；接续换代不换线程，所以不换范围），
 * 没有线程退化为按会话（threadId 空串，此时不跟随接续——head 无从解析，
 * 与 files-scenes 现行规则一致）。取不到当前工作空间或当前会话时返回 null
 * （没有当前对话就没有对话级范围）。
 */
export function currentConversationScope() {
  const agentId = currentWorkspaceScope()?.agentId;
  const view = window.getCurrentSessionViewIdentity?.();
  if (!agentId || view?.agentId !== agentId || !view.sessionId) return null;
  const sessionId = String(view.sessionId);
  // ADR-0064：访问决定页面归属，已提交的正文决定会话地址。换代时运行时可空，
  // 且新正文可能先于线程索引到达。未迁移的页面仍要求有运行时，不能拿残留视图当对话。
  const visit = readConversationVisit();
  if (visit) {
    if (visit.agentId !== agentId || (visit.kind === 'session' && visit.sessionId !== sessionId)) return null;
  } else if (!window.currentRuntimeAgentId) return null;
  const threadId = visit?.threadId || window.getThreadForSession?.(agentId, sessionId)?.threadId || '';
  return { level: 'conversation', agentId, threadId, sessionId };
}

// ── 身份键 ────────────────────────────────────────────────────────

/**
 * 归属范围的键。字符串格式是壳层内部约定（ADR-0059 §4：身份由壳层计算），
 * 面板代码不应依赖它：
 *   - 工作空间级：      `ws:${agentId}`
 *   - 对话级 · 按线程：  `thread:${agentId}:${threadId}`
 *   - 对话级 · 按会话：  `session:${agentId}:${sessionId}`
 * 三种前缀互不相同，所以工作空间级、按线程、按会话三种范围键互不冲突；
 * agentId 相同时靠前缀区分，线程与会话 id 不相干也不会撞。范围不完整
 * （缺 agentId，或对话级两者皆缺）返回 null——无法定位的范围没有键。
 */
export function scopeKey(scope) {
  if (!scope || typeof scope !== 'object') return null;
  const agentId = String(scope.agentId || '').trim();
  if (!agentId) return null;
  if (scope.level === 'workspace') return `ws:${agentId}`;
  if (scope.level !== 'conversation') return null;
  const threadId = String(scope.threadId || '').trim();
  if (threadId) return `thread:${agentId}:${threadId}`;
  const sessionId = String(scope.sessionId || '').trim();
  if (!sessionId) return null;
  return `session:${agentId}:${sessionId}`;
}

/**
 * 实例的身份键：单元 + 归属范围。同一范围重复计算结果稳定（纯字符串拼接，
 * 无随机与时间成分）；panelId 或范围无法成键时返回 null。
 */
export function instanceKeyOf(panelId, scope) {
  const key = String(panelId || '').trim();
  if (!key) return null;
  const keyOfScope = scopeKey(scope);
  return keyOfScope ? `${key}@${keyOfScope}` : null;
}
