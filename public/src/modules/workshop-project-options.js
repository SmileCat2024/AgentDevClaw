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
      state.options = result.projects.map(item => ({ value: String(item.id), label: String(item.name), directory: item.defaultDirectory || '' }));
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
