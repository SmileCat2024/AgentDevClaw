import { getCurrentLanguage } from './i18n-environment-state.js';

// 工坊项目目录的唯一前端镜像（/protoclaw/creative_workshop/projects）。
// 工坊首页按它渲染卡片与项目页，侧栏按它把会话归入项目并解析项目名，
// 两处共用同一份数据，避免各自拉取导致侧栏标签停在旧名字。
const PROJECTS_ENDPOINT = '/protoclaw/creative_workshop/projects';

export const creativeWorkshopProjects = {
  loaded: false,
  loading: null,
  projects: null,
};

export function ensureCreativeWorkshopProjectsLoaded(force = false) {
  const store = creativeWorkshopProjects;
  if (!force && store.loaded) return Promise.resolve(store.projects);
  if (store.loading) return store.loading;
  store.loading = (async () => {
    try {
      const response = await fetch(PROJECTS_ENDPOINT);
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.ok !== true) {
        throw new Error(result?.error || `HTTP ${response.status}`);
      }
      if (!Array.isArray(result.projects)) {
        throw new Error(getCurrentLanguage() === 'zh' ? '项目列表无效' : 'Invalid projects');
      }
      store.projects = result.projects;
      store.loaded = true;
      return store.projects;
    } finally {
      store.loading = null;
    }
  })();
  return store.loading;
}

export function upsertCreativeWorkshopProject(project) {
  if (!project?.id) return;
  const current = Array.isArray(creativeWorkshopProjects.projects) ? creativeWorkshopProjects.projects : [];
  const exists = current.some((item) => item.id === project.id);
  creativeWorkshopProjects.projects = exists
    ? current.map((item) => (item.id === project.id ? project : item))
    : [...current, project];
  creativeWorkshopProjects.loaded = true;
}
