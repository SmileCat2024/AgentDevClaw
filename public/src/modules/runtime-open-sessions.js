// 已打开会话集合（侧栏叶子口径，ADR-0010）：child runtime（归属宿主 APP）+
// 宿主常驻 runtime，只算 connected。与 runtime-status.collectRuntimeEntriesForPrebuilt
// 同源同口径（child 过滤条件、sessionId=active_workspace_session_id、
// status=connected!==false），但不走那份带副作用与 window 全局依赖的完整派生——
// 消费方（会话列表绿灯、轮询存活集合签名）只需要 sessionId 投影。
// 宿主条目去重与侧栏一致（runtime-status.js 的 childRuntimeIds）：服务端在线
// 快照里宿主条目的 runtime_session_id 是在线子运行时 id 的镜像，子运行时条目
// 已代表该 runtime 时宿主条目不得再计入——否则宿主的 active_workspace_session_id
// （工作空间「上次激活」指针，不保证在线）会顶掉子条目真实在线的会话。第一遍
// 收集全部子条目 runtime id（不论 connected，与侧栏同规则），第二遍宿主条目
// 仅当其 runtime id 不在该集合时才计入。
// operation 占位条目不在此列：那是「正在打开」的秒级瞬态，真实 runtime 上线后
// 经 loadAgents 进入本集合。

/**
 * @param {Array<object>} agents - 全量 agent 快照（allAgents）
 * @param {string} hostAgentId - 宿主 APP id
 * @returns {Set<string>} 已打开（connected）会话的 sessionId 集合
 */
export function collectOpenSessionIds(agents, hostAgentId) {
  const ids = new Set();
  const host = String(hostAgentId || '').trim();
  if (!host) return ids;
  const list = Array.isArray(agents) ? agents : [];
  // 第一遍：子运行时条目。runtime id 不论 connected 都收进集合（与侧栏
  // childRuntimeIds 同规则：离线子条目仍代表该 runtime，宿主条目不得顶替）；
  // 在线的才计入已打开。
  const childRuntimeIds = new Set();
  for (const agent of list) {
    if (!agent || agent.source === 'prebuilt') continue;
    if (String(agent.parent_id || '').trim() !== host) continue;
    // sidebar_entry_id 是显式呈现归属，缺席即父 APP
    const entryId = String(agent.sidebar_entry_id || '').trim();
    if (entryId && entryId !== host) continue;
    const runtimeId = String(agent.runtime_session_id || agent.runtimeSessionId || agent.id || '').trim();
    if (runtimeId) childRuntimeIds.add(runtimeId);
    if (agent.connected === false) continue;
    const sessionId = String(agent.active_workspace_session_id || '').trim();
    if (sessionId) ids.add(sessionId);
  }
  // 第二遍：宿主常驻 runtime（synthetic entry 同条件：runtime id 存在且已连接，
  // 且未被子条目代表）。
  for (const agent of list) {
    if (!agent || agent.connected === false) continue;
    if (agent.source !== 'prebuilt' || String(agent.id || '').trim() !== host) continue;
    const runtimeId = String(agent.runtime_session_id || agent.runtimeSessionId || '').trim();
    if (!runtimeId || childRuntimeIds.has(runtimeId)) continue;
    const sessionId = String(agent.active_workspace_session_id || '').trim();
    if (sessionId) ids.add(sessionId);
  }
  return ids;
}
