/**
 * 工作空间会话目录声明（metadata `sessionDirectory`）。
 *
 * 有些工作空间的会话必须有明确的工作目录，而目录是用户在界面上选出来的：
 * 创意工坊（ADR-0070 Q21）首次由用户选择创作目录，之后作为工作空间默认值
 * 复用。选择动作写进 workspace state 的表单字段（现成的 directory-picker
 * 机制），本模块把那处字段读成新会话的目录。
 *
 * 边界：
 * - 只回答「用户为这个工作空间选的目录是哪个」，不建目录、不猜目录。
 *   目录不存在或为空一律当作没选，由调用方决定是拒绝还是留空。
 * - 优先级由调用方编排：显式 openDirectory 与来源会话继承都在这里之前，
 *   本模块只在两者都没有时提供工作空间默认值。
 * - 不参与项目归属：写进会话索引的仍是目录语义，不产生 projectId
 *   （见 server/shared/session-project.js）。
 * - 未声明该字段的工作空间得到 null，调用方行为不变。
 */

import { cleanSessionText } from './string-helpers.js';

/**
 * 读取并校验工作空间的会话目录声明。
 *
 * @param {object|null} workspace discoverAgents 返回的工作空间记录
 * @returns {{ formId: string, field: string, required: boolean }|null}
 */
export function readSessionDirectoryPolicy(workspace) {
  const declared = workspace?.sessionDirectory;
  if (!declared || typeof declared !== 'object') return null;
  const formId = cleanSessionText(declared.formId);
  const field = cleanSessionText(declared.field);
  if (!formId || !field) return null;
  return { formId, field, required: declared.required === true };
}

/**
 * 从 workspace state 的表单字段读出用户选定的目录。
 *
 * @param {object|null} workspaceState readWorkspaceState 的结果
 * @param {{ formId: string, field: string }|null} policy
 * @returns {string} 绝对/相对路径原样返回（是否有效由调用方判定）；未选返回空串
 */
export function resolveDeclaredSessionDirectory(workspaceState, policy) {
  if (!policy) return '';
  const form = workspaceState?.forms?.[policy.formId];
  if (!form || typeof form !== 'object') return '';
  return cleanSessionText(form[policy.field]);
}
