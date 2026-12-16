/**
 * Feature Continuity Protocol (Claw 侧装配)
 *
 * 用于在会话精简（trim-transcript）与摘要（summarized-nine-section）时
 * 把源会话的 Feature 内存状态转移到新 runtime。
 *
 * ADR-0074 D8 后协议层归框架（@agentdevjs/core）：描述符校验、状态条目
 * 导出、按 protocol 注册的适配器注册表都在框架 `continuity/protocol`。
 * 本模块只保留 Claw 两件宿主职责：
 * - 向框架协议注册表登记 Claw 的协议适配器（`claw.todo-continuity.v1`：
 *   任务状态规范化与导入 metadata 装饰）；
 * - 快照描述符读取的旧字段兼容（`__claw_continuity__` → 新 key，见
 *   continuity-participant），以及 Claw 通用协议的 protocol 名保持不变
 *   （protocol 字符串是持久化数据的一部分）。
 *
 * 导入端（状态导入到新 runtime）由框架 `importContextContinuityStates`
 * 按 descriptor 校验并经协议注册表适配器执行，Claw 不再重复实现校验/匹配。
 */

import {
  CONTINUITY_FIELD_KEY,
  GENERIC_CONTINUITY_PROTOCOL,
  readContinuityDescriptor,
  stripContinuityField,
} from '../../local-features/dist/continuity-participant/src/index.js';
import {
  defaultContinuityProtocolRegistry,
  registerContinuityProtocolAdapter,
} from '@agentdevjs/core';

const TODO_PROTOCOL = 'claw.todo-continuity.v1';
const TODO_FEATURE_NAME = 'todo';
const DEFAULT_IMPORT_MODE = 'replace';

// 不再保护 Todo 工具历史重放：Todo state 完全由 continuity 恢复，
// 旧的工具调用和结果不再需要跨 trim/compact 保留。
const TODO_PROTECTED_TOOLS = [];

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

// 与框架 features/todo 的 TASK_KINDS（含 other 兜底）同步；server 侧不 import
// 框架 feature 层，按 viewer normalizeTodoPlan 同样模式内联白名单
const TODO_TASK_KINDS = ['investigate', 'design', 'implement', 'fix', 'verify', 'other'];

function normalizeTodoTask(task) {
  if (!task || typeof task !== 'object') return null;
  const id = cleanText(task.id);
  if (!id) return null;
  const status = ['pending', 'in_progress', 'completed', 'deleted'].includes(task.status)
    ? task.status
    : 'pending';
  return {
    id,
    subject: cleanText(task.subject),
    description: cleanText(task.description),
    deliver: cleanText(task.deliver) || undefined,
    kind: typeof task.kind === 'string' && TODO_TASK_KINDS.includes(task.kind)
      ? task.kind
      : undefined,
    status,
    metadata: task.metadata && typeof task.metadata === 'object' ? cloneJson(task.metadata) : undefined,
    createdAt: typeof task.createdAt === 'number' ? task.createdAt : 0,
    updatedAt: typeof task.updatedAt === 'number' ? task.updatedAt : 0,
  };
}

/**
 * Todo protocol 的 export 适配器：
 * - 从 raw snapshot 中剥离 continuity descriptor 字段后做 schema 规范化
 * - tasks 为空时返回 null，表示当前无可转移状态
 */
function normalizeTodoExportState(rawSnapshot) {
  const stripped = stripContinuityField(rawSnapshot) || {};
  const tasks = Array.isArray(stripped.tasks)
    ? stripped.tasks.map(normalizeTodoTask).filter(Boolean)
    : [];
  if (tasks.length === 0) return null;
  return {
    tasks,
    counter: typeof stripped.counter === 'number'
      ? stripped.counter
      : tasks.reduce((max, task) => Math.max(max, Number.parseInt(task.id, 10) || 0), 0),
    reminderContent: typeof stripped.reminderContent === 'string' ? stripped.reminderContent : undefined,
    consecutiveNoTodoTurns: 0,
    reminderInjected: false,
  };
}

/**
 * Todo protocol 的 import 适配器：保留原有 metadata 注入语义。
 * 不重新 normalize（export 端已 normalize；旧数据未 normalize 时按原样交给
 * feature.restoreState，由 feature 自己处理兼容性）。
 */
function decorateTodoImportState(state, options) {
  return {
    ...state,
    metadata: {
      importedBy: 'claw-continuity',
      sourceSessionId: cleanText(options.sourceSessionId),
      importedAt: new Date().toISOString(),
    },
  };
}

/**
 * 向框架协议注册表登记 Claw 的协议适配器。
 *
 * 未登记的 protocol（含 GENERIC_CONTINUITY_PROTOCOL）在框架侧走通用透传：
 * state 原样进出。第三方 feature 用 declareContinuity + 通用协议即可参与
 * continuity，无需在此登记。
 */
registerContinuityProtocolAdapter(TODO_PROTOCOL, {
  exportAdapter: normalizeTodoExportState,
  importAdapter: decorateTodoImportState,
});

export function getContinuityToolPolicy() {
  return {
    preserveToolNames: [...TODO_PROTECTED_TOOLS],
  };
}

export function applyContinuityToolPolicy(rawPolicy = {}) {
  const existing = Array.isArray(rawPolicy?.preserveToolNames) ? rawPolicy.preserveToolNames.map(String) : [];
  return {
    ...rawPolicy,
    preserveToolNames: [...new Set([...existing, ...getContinuityToolPolicy().preserveToolNames])],
  };
}

/**
 * 从 sessionSnapshot 导出所有自声明 continuity 的 feature 状态条目。
 *
 * 遍历 runtime.featureStates，逐个检查 snapshot 内是否注入了 continuity descriptor。
 * 仅采集显式声明 descriptor 的 feature；未声明（即未通过 declareContinuity 包装）
 * 的 feature 一律不参与，框架自带的 captureState 不会被自动消费。
 *
 * 返回框架规范的 SessionContinuityEntry[]（直接作为接续包 states）。
 * 描述符读取走 Claw participant 的旧字段兼容（__claw_continuity__ 读旧写新）；
 * 适配器应用走框架协议注册表。
 */
export function exportFeatureContinuity(sessionSnapshot, options = {}) {
  const mode = cleanText(options.mode) || 'handoff';
  const states = [];

  const checkpoints = Array.isArray(sessionSnapshot?.runtime?.featureStates)
    ? sessionSnapshot.runtime.featureStates
    : [];

  for (const checkpoint of checkpoints) {
    const featureName = cleanText(checkpoint?.featureName);
    if (!featureName) continue;

    const rawSnapshot = checkpoint?.snapshot;
    const descriptor = readContinuityDescriptor(rawSnapshot);
    if (!descriptor) continue;

    const adapter = defaultContinuityProtocolRegistry.get(descriptor.protocol);
    const state = adapter?.exportAdapter
      ? defaultContinuityProtocolRegistry.exportState(descriptor.protocol, rawSnapshot)
      : cloneJson(stripContinuityField(rawSnapshot));

    // adapter 返回 null/undefined 表示当前无可转移状态（如 todo tasks 为空）
    if (state === null || state === undefined) continue;

    states.push({
      featureName,
      protocol: descriptor.protocol,
      state,
      mode,
      importMode: descriptor.importMode === 'merge' ? 'merge' : DEFAULT_IMPORT_MODE,
    });
  }

  return states;
}

export function hasFeatureContinuity(states) {
  return Array.isArray(states) && states.length > 0;
}

// 兼容性再导出：让 server 模块可以从这里统一拿到字段名常量
export { CONTINUITY_FIELD_KEY, GENERIC_CONTINUITY_PROTOCOL };
