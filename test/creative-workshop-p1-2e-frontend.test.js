import assert from 'node:assert/strict';
import test from 'node:test';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { createWorkspaceSessionRequest } from '../public/src/modules/workspace-entry.js';

const project = { id: 'cwp_aaaaaaaaaaaa', name: 'Poster', defaultDirectory: '/art' };
const bare = { id: 'cwp_bbbbbbbbbbbb', name: 'Reels' }; // a project with no folder of its own
const agent = { id: 'creative-workshop', workspace_state: { forms: { 'startup-form': { work_dir: '/base' } } } };
const sessions = [
  { id: 'direct', title: 'Personal', openDirectory: '/base', updatedAt: '2026-03-01' },
  { id: 'work', title: 'Artwork', workshopProjectId: project.id, openDirectory: '/art', updatedAt: '2026-04-01' },
  { id: 'old', title: 'Earlier', workshopProjectId: project.id, openDirectory: '/old', updatedAt: '2026-02-01' },
];
const settle = () => new Promise(resolve => setImmediate(resolve));
const count = (html, part) => html.split(part).length - 1;

// 打开工坊：读到项目列表，随后每个项目看一次自己的创作目录有没有封面。
async function opened(state, check) {
  const actions = {}, sent = [], errors = [], asked = [], stored = [], created = [];
  const root = { isConnected: true, querySelectorAll: () => [] };
  const fetch = async (url, options = {}) => {
    const endpoint = url.replace(/^\/protoclaw\/(?:creative_workshop\/)?/, '');
    asked.push(endpoint);
    let data;
    if (endpoint === 'projects') data = state.ready ? { ok: true, projects: state.projects || [project, bare] } : { ok: false, error: 'offline' };
    else if (endpoint.startsWith('cover?')) data = { ok: true, path: state.covers?.[new URLSearchParams(endpoint.split('?')[1]).get('project')] ?? null };
    else if (endpoint === 'project_directory') data = { ok: true, project: { ...project, defaultDirectory: JSON.parse(options.body).defaultDirectory } };
    else if (endpoint === 'project_create') {
      const { name } = JSON.parse(options.body);
      created.push(name);
      const item = { id: 'cwp_' + created.length.toString(16).padStart(12, '0'), name };
      state.projects = [...(state.projects || [project, bare]), item];
      data = { ok: true, project: item };
    }
    else if (endpoint === 'select_directory') data = { path: state.path };
    else if (endpoint === 'prebuilt_sessions') sent.push(JSON.parse(options.body));
    else throw new Error(url);
    return { ok: true, json: async () => data };
  };
  await withP2EsmCase({ globals: {
    fetch, getCurrentAgentRecord: () => state.active || agent, renderCurrentMainView() {},
    ClawFW: { actions: { registerMany: map => Object.assign(actions, map) } },
    localStorage: { getItem: key => stored.push(key), setItem: key => stored.push(key) },
    alert: error => errors.push(error), prompt: () => state.answer ?? null,
    runWorkspaceAction: action => createWorkspaceSessionRequest({ fetch }).openPrebuiltWorkspaceSession(agent.id, action),
  } }, async c => {
    const mod = await c.load('public/src/modules/workshop-home.js');
    const render = () => mod.renderWorkshopHome(agent, sessions, {
      escapeHtml: state.escape || String, getSessionShortTime: () => '', renderSessionArchivedBadge: () => '',
    });
    const run = (op, id = '') => actions['workshop.run']({ dataset: { op, id }, closest: () => root });
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    render();
    await settle();
    render();
    await settle();
    await check({ render, run, state, sent, root, asked, stored, actions, created, settle, setLanguage: i18n.setCurrentLanguage });
    assert.deepEqual(errors, state.errors || [], '只有这个用例预期的原因会被提示');
    assert.deepEqual(stored.filter(key => !key.startsWith('agentdev-')), [], '首页与项目页不写本地存储');
  });
}

test('首页把每个项目列成一张卡片，对话只在项目页里；封面每个创作目录只看一次，停在哪一页不落存储', () => opened({ ready: true }, async ({ render, run, asked, stored }) => {
  assert.deepEqual(asked.filter(a => a.startsWith('cover?')), ['cover?project=', 'cover?project=cwp_aaaaaaaaaaaa', 'cover?project=cwp_bbbbbbbbbbbb'], '默认项目和每个项目各看一次');
  const home = render();
  assert.equal(count(home, 'class="cw-card"'), 3, '默认项目和两个项目各一张卡片');
  assert.equal(count(home, 'class="cw-card cw-new"'), 1, '另有一张新建项目');
  assert.equal(count(home, 'class="cw-cover cw-blank"'), 3, '创作目录里没有图片时封面留空');
  assert.doesNotMatch(home, /Artwork|Personal|Earlier/, '对话行不在首页');
  assert.deepEqual(stored.filter(key => !key.startsWith('agentdev-')), [], '停在哪一页只留在内存里，不写本地存储');
  await run('open', project.id);
  const page = render();
  assert.match(page, /Artwork/);
  assert.match(page, /\/old/, '用了别的目录的对话仍能认出来');
  assert.doesNotMatch(page, /Personal/);
  assert.equal(count(page, 'class="cw-card"'), 0, '项目页没有卡片');
  await run('home');
  render();
  render();
  assert.equal(asked.filter(a => a.startsWith('cover?')).length, 3, '一分钟内重渲染不再看目录');
  assert.equal(count(render(), 'class="cw-card"'), 3, '返回后仍是首页');
}));

test('创作目录里有图片时，卡片封面从工坊的只读文件路由取', () => opened({ ready: true, projects: [project],
  covers: { '': '海报/成稿.png', [project.id]: 'out/frame.png' },
  escape: s => String(s).replaceAll('&', '&amp;').replaceAll('"', '&quot;') }, async ({ render }) => {
  const home = render();
  assert.match(home, /<img class="cw-cover" src="\/protoclaw\/creative_workshop\/work_file\?project=&amp;path=%E6%B5%B7%E6%8A%A5\/%E6%88%90%E7%A8%BF\.png"/,
    '路径里的目录分隔符保持原样，服务端按目录层级核对');
  assert.match(home, /<img class="cw-cover" src="\/protoclaw\/creative_workshop\/work_file\?project=cwp_aaaaaaaaaaaa&amp;path=out\/frame\.png"/);
  assert.equal(count(home, '<img class="cw-cover"'), 2);
  assert.equal(count(home, 'class="cw-cover cw-blank"'), 0);
}));

test('从项目页新建对话带上该项目和它的目录；没有自己目录的项目沿用工坊目录', () => opened({ ready: true, path: '/once' }, async ({ render, run, sent, asked, state }) => {
  await run('open', project.id);
  assert.equal(count(render(), 'data-op="create"'), 1);
  await run('create');
  await run('once');
  state.path = '/new';
  await run('set');
  assert.ok(asked.includes('project_directory'), '更改的是这个项目的目录');
  assert.match(render(), /\/new/);
  await run('create');
  await run('home');
  await run('open', bare.id);
  assert.match(render(), /No conversations yet/);
  await run('create');
  assert.deepEqual(sent.map(s => [s.workshopProjectId, s.openDirectory]), [
    [project.id, '/art'], [project.id, '/once'], [project.id, '/new'], [bare.id, '/base'],
  ]);
}));

test('项目读不出来时说明原因、不给新建项目；重试恢复；取消选目录或离开页面都不创建对话', () => opened({ ready: false, path: '' }, async ({ render, run, state, sent, root }) => {
  const failed = render();
  assert.match(failed, /offline/);
  assert.doesNotMatch(failed, /data-op="add"|data-op="create"|cw-card/);
  state.ready = true;
  await run('retry');
  await settle();
  assert.match(render(), /data-op="add"/, '重试后回到首页');
  await run('open', project.id);
  state.path = '';
  await run('once');
  state.path = '/other';
  const pending = run('once');
  root.isConnected = false;
  await pending;
  assert.deepEqual(sent, []);
}));

// 下载与设置不属于任何一个项目：它们在首页标题行，设置走宿主通用的工作空间设置弹窗
// （同一个动作、指定落到创作引擎页）。项目页的目录菜单只放这个目录自己的事。
test('首页有下载和工作空间设置入口；项目页的目录菜单只有目录自己的事', () => opened({ ready: true }, async ({ render, run, actions, setLanguage }) => {
  assert.equal(typeof actions['workshop.download'], 'function');
  const home = render();
  assert.match(home, /class="settings-btn settings-btn-secondary" data-action="workshop\.download"/);
  assert.match(home, /class="ph-model-settings" data-action="sessions\.openWorkspaceSettings" data-tab="workshop-engine" aria-label="Settings"/);
  await setLanguage('zh');
  assert.match(render(), /data-tab="workshop-engine" aria-label="设置"/);
  await setLanguage('en');
  await run('open', project.id);
  const page = render();
  const menu = /<div class="cw-menu" id="cw-directory"[^>]*>([\s\S]*?)<\/div>/.exec(page)?.[1] || '';
  assert.deepEqual([...menu.matchAll(/data-op="([a-z]+)"/g)].map(m => m[1]).sort(), ['clear', 'grant', 'set', 'works']);
  assert.doesNotMatch(menu, /settings|prepare|tasks|ModelSettings|WorkspaceSettings/i);
  assert.equal(count(page, 'data-action="workshop.menu"'), 2, '项目页只有目录和更多新建方式两个菜单');
  assert.doesNotMatch(page, /openWorkspaceSettings|workshop\.download"/, '下载与设置不在项目页重复出现');
}));

test('新建项目：输入名称后创建并进入这个项目的页面；名称已被占用或叫「默认」时说明原因、不创建；取消不创建', () => opened({ ready: true, errors: ['Name already in use.', 'Name already in use.'] }, async ({ render, run, state, created }) => {
  state.answer = null;
  await run('add');
  assert.deepEqual(created, [], '取消不创建');
  for (const taken of ['Poster', 'Default']) { state.answer = taken; await run('add'); }
  assert.deepEqual(created, [], '重名和「默认」都不创建');
  state.answer = '  Reels Two  ';
  await run('add');
  assert.deepEqual(created, ['Reels Two'], '去掉首尾空格后创建');
  const page = render();
  assert.match(page, /<h1 class="cw-name">Reels Two<\/h1>/, '创建后进入这个项目');
  assert.match(page, /No conversations yet/);
  assert.match(page, /\/base/, '没有自己目录的新项目沿用工坊目录');
  await run('home');
  assert.equal(render().split('class="cw-card"').length - 1, 4, '首页多了一张卡片');
}));

test('点「默认」卡片进入默认项目页，和别的项目一样能返回首页；默认项目页只列没有归属项目的对话', () => opened({ ready: true }, async ({ render, run }) => {
  run('open', '');
  const page = render();
  assert.match(page, /<h1 class="cw-name">Default<\/h1>/, '停在了默认项目页，而不是原样回到首页');
  assert.equal(count(page, 'class="cw-card"'), 0, '项目页没有卡片');
  assert.match(page, /Personal/, '没有归属项目的对话在这里');
  assert.doesNotMatch(page, /Artwork|Earlier/, '归了项目的对话不在默认项目页');
  run('home');
  assert.equal(count(render(), 'class="cw-card"'), 3, '返回后是首页');
}));
