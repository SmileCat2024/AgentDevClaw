/**
 * Continuity Participant（Claw 消费层）
 *
 * 实现本体在框架（@agentdevjs/core）：declareContinuity、descriptor 读写与校验。
 * 本模块只保留一件 Claw 侧事务：Claw 协议命名空间（claw.*）。协议字符串是
 * 持久化数据的一部分（会话快照 descriptor 与接续包 states[].protocol 两处落盘），
 * 换成框架 agentdev.* 会让已落盘数据的 protocol 匹配失效。
 */

import { CONTINUITY_FIELD_KEY, declareContinuity } from '@agentdevjs/core';

export { CONTINUITY_FIELD_KEY, declareContinuity };

/**
 * 通用 continuity 协议：无 schema 适配，state 原样进出。
 */
export const GENERIC_CONTINUITY_PROTOCOL = 'claw.feature-continuity.v1';

/**
 * OpencodeBasic 的专用 continuity 协议。
 *
 * 接续状态走通用透传：readFiles（先读后写授权）与 readDedupState
 * （edit/write 的 mtime 基线）都随快照迁移。mtime 是文件系统事实，
 * 不依赖旧上下文是否保留了 Read 工具结果。
 */
export const OPENCODE_BASIC_CONTINUITY_PROTOCOL = 'claw.opencode-basic-continuity.v1';
