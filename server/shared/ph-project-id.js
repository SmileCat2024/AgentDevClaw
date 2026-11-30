/**
 * PH 项目 ID 格式契约（ticket 041）。
 *
 * 单独成模块是为了让配置层读取（feature-config-layers.js）能校验 projectId
 * 而不拖入路由模块：ph-projects.js 连着会话索引、线程状态等进程内依赖，
 * agent runtime 侧只为读一个层文件不该把整条依赖链引进来。
 *
 * 本模块刻意不引入任何项目内依赖。
 */

/** 项目 ID 生成规则（041）的唯一权威：随机 12 位 hex 前缀 prj_。 */
export const PH_PROJECT_ID_PATTERN = /^prj_[0-9a-f]{12}$/;

export function isValidPhProjectId(projectId) {
  return typeof projectId === 'string' && PH_PROJECT_ID_PATTERN.test(projectId);
}
