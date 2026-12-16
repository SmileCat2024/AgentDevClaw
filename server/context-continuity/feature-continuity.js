/**
 * Claw 侧 continuity 协议装配（ADR-0074 D7/D8）。
 *
 * 协议层归框架（@agentdevjs/core）：描述符校验、状态条目导出（exportContinuityStates）、
 * 状态导入（importContextContinuityStates）与按 protocol 注册的适配器注册表都在
 * 框架 `continuity/protocol`。本模块只保留一件宿主职责：向框架协议注册表登记
 * Claw 的协议适配器（`claw.todo-continuity.v1`：任务状态规范化与导入 metadata
 * 装饰）。未登记的 protocol（含 Claw 通用协议）在框架侧走通用透传，无需登记。
 *
 * 注册表是进程内的：状态导出发生在 server 进程，状态导入发生在 runtime 进程，
 * 需要适配器的进程必须在启动时显式调用 `registerClawContinuityProtocols()`
 * （server.js、run-prebuilt-agent.js、run-one-shot-agent.js、run-plain-agent.js）。
 */

import {
  registerContinuityProtocolAdapter,
  stripContinuityField,
} from '@agentdevjs/core';

const TODO_PROTOCOL = 'claw.todo-continuity.v1';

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
 * 向框架协议注册表登记 Claw 的协议适配器。幂等：重复调用以同一适配器覆盖。
 */
export function registerClawContinuityProtocols() {
  registerContinuityProtocolAdapter(TODO_PROTOCOL, {
    exportAdapter: normalizeTodoExportState,
    importAdapter: decorateTodoImportState,
  });
}
