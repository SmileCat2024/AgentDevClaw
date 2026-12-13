import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { createWorkspaceSessionRequest } from '../public/src/modules/workspace-entry.js';

const metaPath = new URL('../prebuilt-agents/official/creative-workshop/metadata.json', import.meta.url);
const metadata = JSON.parse(await readFile(metaPath, 'utf8'));
const form = metadata.ui.home.blocks.find(block => block.id === 'startup-form');
const field = form.fields.find(item => item.name === 'workshop_project');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('工坊新建表单声明直属默认值、动态项目字段与双语文案', () => {
  assert.equal(form.submitAction.type, 'create_session');
  assert.equal(field.type, 'select');
  assert.equal(field.optionsProvider, 'creative-workshop-projects');
  assert.equal(field.options[0].value, '');
  assert.deepEqual(field.label, { zh: '项目归属', en: 'Project' });
  assert.deepEqual(field.options[0].label, { zh: '直属工坊', en: 'Workspace' });
});

test('项目列表请求异步完成后更新选项；旧响应不覆盖较新的工作空间结果', async () => {
  const first = deferred();
  const requests = [];
  const second = deferred();
  await withP2EsmCase({ globals: {
    fetch: (url) => {
      requests.push(url);
      return requests.length === 1 ? first.promise : second.promise;
    },
    console,
    renderCurrentMainView() {},
  } }, async (c) => {
    const module = await c.load('public/src/modules/workshop-project-options.js');
    const registry = await c.load('public/src/modules/workspace-form-providers.js');
    const provider = registry.getWorkspaceFormProvider('creative-workshop-projects');
    assert.ok(provider);
    const oldRequest = provider.refresh();
    assert.equal(requests[0], '/protoclaw/creative_workshop/projects');
    provider.setSelection('creative-workshop', 'cwp_aaaaaaaaaaaa');
    const nextRequest = provider.refresh();
    assert.equal(requests.length, 2, '刷新时发起新请求，旧响应不应占用新代次');
    second.resolve({ ok: true, json: async () => ({ projects: [{ id: 'cwp_aaaaaaaaaaaa', name: 'Newest' }] }) });
    await nextRequest;
    first.resolve({ ok: true, json: async () => ({ projects: [{ id: 'cwp_aaaaaaaaaaaa', name: 'Stale' }] }) });
    await oldRequest;
    assert.equal(provider.state().options[0].label, 'Newest');
    assert.equal(provider.getSelection('creative-workshop'), 'cwp_aaaaaaaaaaaa');
    assert.equal(typeof module, 'object');
    const agent = { id: metadata.id };
    const action = registry.decorateWorkspaceSubmitAction(agent, form.submitAction);
    assert.equal(action.workshopProjectId, 'cwp_aaaaaaaaaaaa');
    registry.notifyWorkspaceSessionCreated(agent, action);
    assert.equal(registry.decorateWorkspaceSubmitAction(agent, form.submitAction).workshopProjectId, undefined);
  });
});

test('冷启动历史列表按项目 ID 显示归属，目录相同不合并，项目缺失不冒充直属', async () => {
  const done = deferred();
  let loads = 0;
  await withP2EsmCase({ globals: {
    getCurrentAgentRecord: () => ({ id: metadata.id }), renderCurrentMainView: done.resolve,
    fetch: async () => {
      loads++;
      return { ok: true, json: async () => ({ projects: [{ id: 'a', name: '海报' }, { id: 'b', name: '动画' }] }) };
    },
  } }, async c => {
    const { workshopSessionLabel } = await c.load('public/src/modules/workshop-project-options.js');
    const label = workshopProjectId => workshopSessionLabel({ workshopProjectId, openDirectory: '/same' }, true);
    assert.equal(label(), '直属工坊');
    assert.equal(loads, 0);
    label('a');
    label('b');
    await done.promise;
    assert.equal(label('a'), '项目：海报');
    assert.equal(label('b'), '项目：动画');
    assert.match(label('missing'), /missing/);
    assert.equal(loads, 1);
  });
});

test('工坊默认、项目覆盖和单次另选目录分离；成功创建后清空本次选择', async () => {
  const agent = { id: metadata.id, workspace_state: { forms: { 'startup-form': { work_dir: '/base' } } } };
  await withP2EsmCase({ globals: {
    getCurrentAgentRecord: () => agent, renderCurrentMainView() {},
    document: { querySelector: () => null },
    fetch: async () => ({ ok: true, json: async () => ({ projects: [{ id: 'a', name: 'A', defaultDirectory: '/project' }] }) }),
  } }, async (c) => {
    const { workshopDirectory, pickWorkshopDirectory } = await c.load('public/src/modules/workshop-project-options.js');
    const registry = await c.load('public/src/modules/workspace-form-providers.js');
    const provider = registry.getWorkspaceFormProvider(field.optionsProvider);
    await provider.refresh();
    assert.equal(workshopDirectory(agent).directory, '/base');
    provider.setSelection(agent.id, 'a');
    assert.equal(workshopDirectory(agent).directory, '/project');
    await pickWorkshopDirectory(async command => {
      assert.equal(command, 'select_directory');
      return { path: '/once' };
    });
    assert.deepEqual(workshopDirectory(agent), { directory: '/once', firstChoice: false });
    registry.notifyWorkspaceSessionCreated(agent, form.submitAction);
    assert.equal(workshopDirectory(agent).directory, '/base');
    assert.equal(workshopDirectory({ id: agent.id }).firstChoice, true);
  });
});

test('项目未就绪不提交，重新进入时丢弃旧目录选择器的迟到结果', async () => {
  const agent = { id: metadata.id, workspace_state: { forms: { 'startup-form': { work_dir: '/base' } } } };
  const picker = deferred();
  let ok = false;
  await withP2EsmCase({ globals: {
    getCurrentAgentRecord: () => agent, renderCurrentMainView() {},
    fetch: async () => ({ ok, json: async () => ({ projects: [] }) }),
  } }, async c => {
    const { workshopDirectory, pickWorkshopDirectory } = await c.load('public/src/modules/workshop-project-options.js');
    const registry = await c.load('public/src/modules/workspace-form-providers.js');
    const provider = registry.getWorkspaceFormProvider(field.optionsProvider);
    const loading = provider.refresh();
    assert.equal(workshopDirectory(agent).directory, '');
    await loading;
    assert.equal(provider.state().status, 'failed');
    assert.equal(workshopDirectory(agent).directory, '');
    ok = true;
    await provider.refresh();
    const pending = pickWorkshopDirectory(() => picker.promise);
    registry.notifyWorkspaceFormEntered(agent, form.id);
    picker.resolve({ path: '/late' });
    await pending;
    await provider.refresh();
    assert.equal(workshopDirectory(agent).directory, '/base');
  });
});

test('项目只需命名；保存目录失败不丢选择，清除后回到工坊默认', async () => {
  const agent = { id: metadata.id, workspace_state: { forms: { 'startup-form': { work_dir: '/base' } } } };
  const writes = [];
  await withP2EsmCase({ globals: {
    getCurrentAgentRecord: () => agent, renderCurrentMainView() {},
    fetch: async (url, init) => {
      if (!init) return { ok: true, json: async () => ({ projects: [] }) };
      const body = JSON.parse(init.body);
      writes.push(body);
      if (writes.length === 2) return { ok: false, json: async () => ({ error: 'disk full' }) };
      return { ok: true, json: async () => ({ ok: true, project: { id: 'a', name: '动画', defaultDirectory: body.defaultDirectory } }) };
    },
  } }, async c => {
    const { saveWorkshopProject, workshopDirectory, pickWorkshopDirectory } = await c.load('public/src/modules/workshop-project-options.js');
    const registry = await c.load('public/src/modules/workspace-form-providers.js');
    await registry.refreshWorkspaceFormProvider(field.optionsProvider);
    await saveWorkshopProject('create', '动画');
    assert.deepEqual(writes[0], { name: '动画' });
    assert.equal(registry.decorateWorkspaceSubmitAction(agent, form.submitAction).workshopProjectId, 'a');
    await pickWorkshopDirectory(async () => ({ path: '/chosen' }));
    await assert.rejects(saveWorkshopProject('set', '/chosen'), /disk full/);
    assert.equal(workshopDirectory(agent).directory, '/chosen');
    await saveWorkshopProject('set', '/chosen');
    assert.deepEqual(writes[2], { projectId: 'a', defaultDirectory: '/chosen' });
    await saveWorkshopProject('clear', null);
    assert.deepEqual(writes[3], { projectId: 'a', defaultDirectory: null });
    assert.equal(workshopDirectory(agent).directory, '/base');
  });
});

test('请求层原样传递显式归属，由服务端拒绝跨空间请求；直属省略', async () => {
  const bodies = [];
  const api = createWorkspaceSessionRequest({ fetch: async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ session: { id: 's' } }) };
  } });
  await api.openPrebuiltWorkspaceSession('creative-workshop', { type: 'create_session', workshopProjectId: 'cwp_aaaaaaaaaaaa' });
  await api.openPrebuiltWorkspaceSession('creative-workshop', { type: 'create_session' });
  await api.openPrebuiltWorkspaceSession('other-workspace', { type: 'create_session', workshopProjectId: 'cwp_aaaaaaaaaaaa' });
  assert.equal(bodies[0].workshopProjectId, 'cwp_aaaaaaaaaaaa');
  assert.equal(Object.hasOwn(bodies[1], 'workshopProjectId'), false);
  assert.equal(bodies[2].workshopProjectId, 'cwp_aaaaaaaaaaaa');
});
