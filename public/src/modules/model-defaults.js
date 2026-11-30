/**
 * model-defaults.js — 模型默认值在浏览器侧的唯一入口。
 *
 * 权威是 server/shared/constants.js 的 DEFAULT_COMPRESS_RATIO / DEFAULT_CONTEXT_LENGTH。
 * 浏览器代码不能 import server/，本模块是它的镜像：值必须与权威常量相等，改默认值时
 * 两处同改。test/model-defaults-guard.test.js 钉住相等，并禁止其余前端代码再手写这两个
 * 字面量——需要默认值时一律 import 这里。
 */

export const DEFAULT_COMPRESS_RATIO = 80;
export const DEFAULT_CONTEXT_LENGTH = 200000;
