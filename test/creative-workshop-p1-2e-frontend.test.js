import assert from 'node:assert/strict';
import test from 'node:test';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { createWorkspaceSessionRequest } from '../public/src/modules/workspace-entry.js';

const project = { id: 'cwp_aaaaaaaaaaaa', name: 'Poster', defaultDirectory: '/art' };
const agent = { id: 'creative-workshop', workspace_state: { forms: { 'startup-form': { work_dir: '/base' } } } };
const sessions = [
  { id: 'direct', title: 'Personal', openDirectory: '/base' },
  { id: 'work', title: 'Artwork', workshopProjectId: project.id, openDirectory: '/art' },
  { id: 'old', title: 'Earlier', workshopProjectId: project.id, openDirectory: '/old' },
];

async function homeCase(check) {
  const actions = {}, sent = [], errors = [], saved = new Map();
  const root = { isConnected: true, querySelectorAll: () => [] };
  const state = { path: '/once', ready: true, active: agent };
  const fetch = async (url, options) => {
    let data;
    if (url.endsWith('/projects')) data = state.ready ? { ok: true, projects: [project] } : { ok: false, error: 'offline' };
    else if (url.endsWith('/select_directory')) data = { path: state.path };
    else if (url.endsWith('/prebuilt_sessions')) sent.push(JSON.parse(options.body));
    else throw new Error(url);
    return { ok: true, json: async () => data };
  };
  await withP2EsmCase({ globals: {
    fetch, getCurrentAgentRecord: () => state.active, renderCurrentMainView() {},
    ClawFW: { actions: { registerMany: map => Object.assign(actions, map) } },
    localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    alert: error => errors.push(error),
    runWorkspaceAction: action => createWorkspaceSessionRequest({ fetch }).openPrebuiltWorkspaceSession(agent.id, action),
  } }, async c => {
    const mod = await c.load('public/src/modules/workshop-home.js');
    const render = () => mod.renderWorkshopHome(agent, sessions, {
      escapeHtml: String, getSessionShortTime: () => '', renderSessionArchivedBadge: () => '',
    });
    const run = (op, id = '') => actions['workshop.run']({ dataset: { op, id }, closest: () => root });
    await check({ render, run, state, sent, root, saved });
    assert.deepEqual(errors, []);
  });
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('项目切换同步改变列表、默认目录和创建请求，旧目录仍能辨认', () => homeCase(async ({ render, run, sent, saved }) => {
  assert.doesNotMatch(render(), /data-op="create"/);
  await settle();
  assert.equal(render().match(/data-op="create"/g).length, 1);
  assert.match(render(), /Personal/);
  assert.doesNotMatch(render(), /Artwork/);
  await run('select', project.id);
  assert.ok([...saved.values()].includes(project.id));
  assert.match(render(), /Artwork/);
  assert.match(render(), /\/old/);
  assert.doesNotMatch(render(), /Personal/);
  await run('create');
  await run('once');
  await run('create');
  await run('select');
  await run('create');
  assert.deepEqual(sent.map(s => [s.workshopProjectId, s.openDirectory]), [
    [project.id, '/art'], [project.id, '/once'], [project.id, '/art'], [undefined, '/base'],
  ]);
  assert.ok(!('workshopProjectId' in sent[3]));
}));

test('加载失败时不能创建，显式重试恢复；取消选目录或离开首页不创建', () => homeCase(async ({ render, run, state, sent, root }) => {
  state.ready = false;
  render();
  await settle();
  assert.match(render(), /offline/);
  assert.doesNotMatch(render(), /data-op="create"/);
  state.ready = true;
  await run('retry');
  assert.match(render(), /data-op="create"/);
  state.path = '';
  await run('once');
  state.path = '/other';
  const pending = run('once');
  root.isConnected = false;
  await pending;
  assert.deepEqual(sent, []);
}));
