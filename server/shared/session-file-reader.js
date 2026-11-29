import { readFile } from 'node:fs/promises';
import { decodeSessionSnapshot } from '@agentdevjs/core';

/**
 * 统一的「读取会话文件并展开」入口（会话快照格式 2.2 起）。
 *
 * 2.2 文件把 enrichedMessages 差量化（enrichedMessagesDelta 键）并去重思考
 * 文本（reasoning 与 thinkingBlocks 拼接相等时只留后者）。任何从磁盘解析
 * 会话文件的服务端代码都必须先经本模块展开成内存形态再消费，否则差量字段
 * 会静默读成空值。测试 test/session-file-reader-guard.test.js 以允许清单
 * 方式强制 server/ 下不再出现绕过本模块的直接解析。
 *
 * - readSessionSnapshotFile(filePath)：读文件 + 解析 + 解码，失败原样抛出
 *   （ENOENT 等由调用方按既有语义处理）。
 * - decodeSessionSnapshotRaw(rawText)：已持有原始文本（如分支路由需要对
 *   原文做 revision 哈希）时使用。
 * - decodeSessionSnapshot 来自 @agentdevjs/core，经本模块转发以收敛 import 面。
 */

export { decodeSessionSnapshot };

export async function readSessionSnapshotFile(filePath) {
  const raw = await readFile(filePath, 'utf8');
  return decodeSessionSnapshot(JSON.parse(raw));
}

export function decodeSessionSnapshotRaw(rawText) {
  return decodeSessionSnapshot(JSON.parse(rawText));
}
