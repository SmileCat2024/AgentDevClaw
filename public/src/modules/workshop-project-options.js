import { registerWorkspaceFormProvider } from './workspace-form-providers.js';

const WORKSHOP = 'creative-workshop';
const state = { status: 'idle', options: [], error: '' };
let projectId = '';
let chosenDirectory = '';
let generation = 0;

export function workshopDirectory(agent) {
  const workspace = agent?.workspace_state?.forms?.['startup-form']?.work_dir || '';
  const project = state.options.find(item => item.value === projectId);
  return {
    directory: state.status === 'ready' ? chosenDirectory || project?.directory || workspace : '',
    firstChoice: !workspace && !project?.directory,
  };
}

export async function pickWorkshopDirectory(pick) {
  const token = generation;
  const result = await pick('select_directory');
  if (token !== generation || window.getCurrentAgentRecord()?.id !== WORKSHOP
    || result?.cancelled || !result?.path) return;
  chosenDirectory = result.path;
  window.renderCurrentMainView();
}

export async function saveWorkshopProject(change, value) {
  if (state.status !== 'ready') return;
  const creating = change === 'create';
  if (!creating && !projectId) return;
  const token = generation;
  const body = creating ? { name: value.trim() } : { projectId, defaultDirectory: value };
  const endpoint = creating ? 'project_create' : 'project_directory';
  state.status = 'saving';
  try {
    const response = await fetch(`/protoclaw/creative_workshop/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => null);
    if (token !== generation) return;
    if (!response.ok || !result?.ok || !result.project?.id) throw new Error(result?.error || `HTTP ${response.status}`);
    const project = result.project;
    const option = projectOption(project);
    if (creating) {
      state.options = [...state.options, option];
      projectId = option.value;
    } else {
      state.options = state.options.map(item => item.value === option.value ? option : item);
      chosenDirectory = '';
    }
    generation++;
    state.status = 'ready';
    if (window.getCurrentAgentRecord()?.id === WORKSHOP) window.renderCurrentMainView();
  } finally {
    if (token === generation) {
      state.status = 'ready';
      if (window.getCurrentAgentRecord()?.id === WORKSHOP) window.renderCurrentMainView();
    }
  }
}

// 冷启动直接进入历史列表时，表单可能从未打开。只加载一次，失败不在轮询中重试。
export function workshopSessionLabel(session, zh) {
  if (!session.workshopProjectId) return zh ? '直属工坊' : 'Workspace';
  if (state.status === 'idle') void provider.refresh();
  const name = state.options.find(item => item.value === session.workshopProjectId)?.label;
  if (name) return (zh ? '项目：' : 'Project: ') + name;
  if (state.status === 'loading') return zh ? '正在加载项目…' : 'Loading project…';
  return (zh ? '项目名称不可用：' : 'Project name unavailable: ') + session.workshopProjectId;
}

function projectOption(item) {
  return { value: String(item.id), label: String(item.name), directory: item.defaultDirectory || '' };
}

function resetSelection() {
  generation++;
  chosenDirectory = '';
  projectId = '';
}

const provider = {
  state: () => ({ ...state, options: [...state.options] }),
  getSelection: agentId => agentId === WORKSHOP ? projectId : '',
  setSelection(agentId, value) {
    if (agentId === WORKSHOP) projectId = String(value || '');
  },
  async refresh() {
    const token = ++generation;
    state.status = 'loading';
    state.error = '';
    try {
      const response = await fetch('/protoclaw/creative_workshop/projects');
      const result = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(result?.projects)) throw new Error(result?.error || `HTTP ${response.status}`);
      if (token !== generation) return;
      state.options = result.projects.map(projectOption);
      if (!state.options.some(item => item.value === projectId)) projectId = '';
      state.status = 'ready';
    } catch (error) {
      if (token !== generation) return;
      state.status = 'failed';
      state.error = error?.message || String(error);
    } finally {
      if (token === generation && window.getCurrentAgentRecord?.()?.id === WORKSHOP) window.renderCurrentMainView?.();
    }
  },
  decorate(agent, action) {
    if (agent?.id !== WORKSHOP || action?.type !== 'create_session'
      || action?.formId !== 'startup-form' || action.sessionId || action.sourceSessionId) return action;
    return projectId ? { ...action, workshopProjectId: projectId } : action;
  },
  onCreated(agent, action) {
    if (agent?.id === WORKSHOP && action?.type === 'create_session') resetSelection();
  },
  onFormEntered(agent, blockId) {
    if (agent?.id === WORKSHOP && blockId === 'startup-form') {
      resetSelection();
      void this.refresh();
    }
  },
};

registerWorkspaceFormProvider('creative-workshop-projects', provider);
