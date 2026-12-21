/**
 * agent-icons.js — 预制工作空间（APP）图标映射：agentId → images/agent-icons/<file>
 *
 * 纯函数、无宿主依赖。侧栏（sidebar-render）与首页桌面的应用入口组件共用同一
 * 张表，避免两处各维护一份图标名。未登记的 id 返回空串（调用方决定怎么回退）。
 */
const AGENT_ICONS = {
  'home': 'home.svg',
  'claw-guide': 'claw-guide.svg',
  'flow-workspace': 'flow-workspace.svg',
  'feature-repository': 'feature-repository.svg',
  'feature-creator': 'feature-creator.svg',
  'agent-studio': 'programming-helper.svg',
  'qqbot': 'qqbot.svg',
  'programming-helper': 'programming-helper.svg',
  'coder': 'programming-helper.svg',
  'memo': 'memo.svg',
  'creative-workshop': 'creative-workshop.svg',
};

export function getAgentIconHtml(agentId) {
  const iconFile = AGENT_ICONS[agentId];
  if (!iconFile) return '';
  return `<img class="agent-icon" src="images/agent-icons/${iconFile}" alt="" draggable="false" />`;
}

export const __agentIconIds = Object.keys(AGENT_ICONS);
