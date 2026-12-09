/**
 * chat-process-preference.js — 可编辑对话的「显示过程」选择（ESM 域）。
 *
 * 归属（ADR-0064 §2 编辑状态属于对话）：过程显隐偏好按**可编辑对话键**归属，
 * 键就是导航选定的 `activeVisit.key`（线程对话跨代同键，独立 Session 各自成键），
 * 不以视图缓存、目录或 runtime 作键。读取发生在导航选定之后、正文渲染与阅读锚点
 * 应用之前，因此到达时的第一帧就是该对话上次的显隐状态。
 *
 * 记录缺席即隐藏：新对话（以及从未切换过的对话）默认隐藏过程，保留欢迎态。
 * 只有用户显式切换时写入本模块，导航、轮询与渲染回放都不写。
 *
 * 其他视图（只读浏览、未迁移的工作空间）没有可编辑对话键，读写调用方提供的
 * 全局回退值——沿用原「单一全局偏好」语义，不触碰任何对话的记录。
 *
 * 记录只在页面内有效（不跨刷新持久化）；容量 {@link MAX_VISIBLE_CONVERSATIONS}
 * 条，按写入时间淘汰最旧：被淘汰的对话回到默认（隐藏）。读取是一次 Map 命中，
 * 不扫描记录，高频读取路径不承担额外开销。
 */
import { readConversationVisit } from './conversation-visit.js';

// 只存「显示过程」的对话：隐藏是缺席（默认值），所以记录量取决于用户实际展开
// 过几个对话。容量与视图缓存 / 阅读位置同一量级。
const MAX_VISIBLE_CONVERSATIONS = 8;
const visibleConversations = new Map();

/** 当前可编辑对话的键；没有可编辑对话（只读浏览、工作空间首页等）返回 null。 */
export function activeProcessPreferenceKey() {
  return readConversationVisit()?.key || null;
}

/** 该对话是否显式选择了显示过程。 */
export function isConversationProcessVisible(conversationKey) {
  return visibleConversations.has(conversationKey);
}

/** 写入一个对话的显式选择（用户切换时唯一入口）；false 即删除记录回到默认。 */
export function setConversationProcessVisible(conversationKey, visible) {
  if (!conversationKey) return;
  visibleConversations.delete(conversationKey);
  if (!visible) return;
  visibleConversations.set(conversationKey, true);
  while (visibleConversations.size > MAX_VISIBLE_CONVERSATIONS) {
    visibleConversations.delete(visibleConversations.keys().next().value);
  }
}
