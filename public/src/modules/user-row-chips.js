/**
 * user-row-chips.js — 一条 user 消息所属 chips 的结构化读取（叶模块，ESM）。
 *
 * 从 chat-renderer 原样迁出：回退草稿捕获（rollback-draft-restore）与聊天渲染
 * 两处消费同一份读取逻辑，而 chat-renderer 已经 import rollback-dialog-runtime，
 * 回退路径若经 chat-renderer 取 chips 会成值级环，故独立成无渲染依赖的叶。
 * 本模块只读对话记录里运行时写入的 tag，不读正文、不渲染。
 */
import { normalizeFileReference } from './file-reference-format.js';

/**
 * 会话引用的身份键（与会话引用选择器的去重键同源：`agentId/sessionId`）。
 * 任一字段缺失返回空串——畸形条目因此不参与去重。
 */
function sessionReferenceIdentity(ref) {
  const agentId = typeof ref.agentId === 'string' ? ref.agentId.trim() : '';
  const sessionId = typeof ref.sessionId === 'string' ? ref.sessionId.trim() : '';
  return agentId && sessionId ? agentId + '/' + sessionId : '';
}

/** 主题引用的身份键（`agentId/topicId`，与主题引用选择器的去重键同源）。 */
function topicReferenceIdentity(ref) {
  const agentId = typeof ref.agentId === 'string' ? ref.agentId.trim() : '';
  const topicId = typeof ref.topicId === 'string' ? ref.topicId.trim() : '';
  return agentId && topicId ? agentId + '/' + topicId : '';
}

/**
 * 一条 user 消息所属的 chips 数据（技能激活 / 会话引用 / 主题引用分开收集）。
 *
 * 三类事实都只存在于运行时写进对话记录的连续系统行里，写入端各自把结构化数据
 * 放进该行的 tag，正文另有一份给人或模型阅读的文本；这里只读 tag 与 source，
 * 不读取、不解析任何消息正文：
 *   - 技能激活：source 'skill' + tag { kind: 'skill-activation', skill }（框架已有，
 *     Claw 不改写入端）；source 'handoff-seed' 的行带同样 tag，但那是接续时重载的
 *     历史技能，不属于后面那条用户消息，必须排除；
 *   - 会话引用：tag { kind: 'session-reference', references }；
 *   - 主题引用：tag { kind: 'topic-reference', references }。
 *
 * 归属靠位置而非 turn：写入路径（CallStart 与运行中排队插话两个入口）都是先写
 * 技能激活与各功能的提醒消息、再写用户消息；插话路径下提醒与用户消息的 turn
 * 可以不同，因此不能用 turn 做关联键。
 *
 * 向前扫到角色不是 system 的行立即停止——越过一条对话消息就不再属于本行；
 * 其余系统行（字符串 tag 的账本提醒、时间感知等）跳过、不中断，它们可能夹在
 * 这些事实行与用户消息之间。
 *
 * 顺序 = 行内取 tag.references 的存储顺序（即发送时的顺序），行与行之间取对话
 * 顺序。扫描是倒序的，所以按**行**入列、收尾反转行序再摊平；先摊平再整体
 * reverse 会把同一行内部的引用也倒过来。
 *
 * 去重：同一条用户消息下按身份只保留对话顺序上的第一次出现。回退（rollback_to_call）
 * 的截断点落在提醒行之后、用户消息之前，旧提醒行会留在记录里；用户重新发送时若
 * 又挂了同一个引用，同一用户消息前就会出现两组提醒行，不去重会画出两个药丸。
 * 身份键与会话引用选择器一致（会话 agentId+sessionId、主题 agentId+topicId、
 * 技能用技能名）；身份键所需字段缺失的畸形条目不参与去重、原样保留。
 */
export function collectUserRowChips(messages, index) {
  const result = { skillActivations: [], sessionReferences: [], topicReferences: [], fileReferences: [] };
  if (!Array.isArray(messages) || !Number.isInteger(index)) return result;
  // 倒序扫描按行收集：每行的引用作为一个整体入列，行内数组保持存储顺序。
  const rows = [];
  for (let i = index - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'system') break;
    const tag = msg.tag;
    if (!tag || typeof tag !== 'object' || Array.isArray(tag)) continue;
    if (tag.kind === 'skill-activation') {
      // 接续截面重放的技能（handoff-seed）标签形状相同但不是本条消息触发的。
      const skill = typeof tag.skill === 'string' ? tag.skill.trim() : '';
      if (msg.source === 'skill' && skill) rows.push({ skills: [skill], session: [], topic: [] });
      continue;
    }
    if (!Array.isArray(tag.references)) continue;
    // tag 是从会话快照读回的 JSON，单个条目仍可能不是对象；药丸渲染按字段取用，
    // 非对象条目在这里滤掉，避免一行坏数据把整次渲染抛断。
    const refs = tag.references.filter(item => item && typeof item === 'object');
    if (refs.length === 0) continue;
    if (tag.kind === 'session-reference') rows.push({ skills: [], session: refs, topic: [] });
    else if (tag.kind === 'topic-reference') rows.push({ skills: [], session: [], topic: refs });
    else if (tag.kind === 'file-reference') rows.push({ skills: [], session: [], topic: [], files: refs });
  }
  rows.reverse(); // 行序回到对话顺序；行内数组原样不动

  const seen = { skills: new Set(), session: new Set(), topic: new Set(), files: new Set() };
  for (const row of rows) {
    for (const skill of row.skills) {
      if (seen.skills.has(skill)) continue;
      seen.skills.add(skill);
      result.skillActivations.push(skill);
    }
    for (const ref of row.session) {
      const key = sessionReferenceIdentity(ref);
      if (key && seen.session.has(key)) continue;
      if (key) seen.session.add(key);
      result.sessionReferences.push(ref);
    }
    for (const ref of row.topic) {
      const key = topicReferenceIdentity(ref);
      if (key && seen.topic.has(key)) continue;
      if (key) seen.topic.add(key);
      result.topicReferences.push(ref);
    }
    for (const value of row.files || []) {
      const ref = normalizeFileReference(value);
      if (!ref || seen.files.has(ref.path)) continue;
      seen.files.add(ref.path);
      result.fileReferences.push(ref);
    }
  }
  return result;
}
