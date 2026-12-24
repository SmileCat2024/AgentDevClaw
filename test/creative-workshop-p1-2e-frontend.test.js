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

// 打开工坊：读到项目列表，随后每张卡片看一次自己有没有封面；进了项目页再读一次它的作品。
async function opened(state, check) {
  const actions = {}, sent = [], errors = [], asked = [], stored = [], created = [], wrote = [], copied = [];
  const root = { isConnected: true, querySelectorAll: () => [] };
  const projectOf = endpoint => new URLSearchParams(endpoint.split('?')[1]).get('project');
  const fetch = async (url, options = {}) => {
    const endpoint = url.replace(/^\/protoclaw\/(?:creative_workshop\/)?/, '');
    asked.push(endpoint);
    let data;
    if (endpoint === 'projects') data = state.ready ? { ok: true, projects: state.projects || [project, bare] } : { ok: false, error: 'offline' };
    // The picture itself comes from another route; what the page asks for is only whether there is one.
    else if (endpoint.startsWith('cover?')) data = { ok: true, source: state.covers?.[projectOf(endpoint)] ? 'auto' : 'none' };
    else if (endpoint.startsWith('works?')) {
      const entry = state.works?.[projectOf(endpoint)];
      data = typeof entry === 'function' ? entry() : entry ?? { ok: true, works: [], outputs: [], cover: { ok: true, source: 'none', stale: null } };
    }
    else if (endpoint === 'project_cover') {
      const body = JSON.parse(options.body);
      wrote.push({ body, consent: options.headers['X-Workshop-Consent'] });
      data = state.coverReply ? state.coverReply(body) : { ok: true, source: 'none', stale: null };
    }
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
    __PROTOCLAW_APP_URL__: url => state.basePath ? state.basePath + url : url,
    localStorage: { getItem: key => stored.push(key), setItem: key => stored.push(key) },
    alert: error => errors.push(error), prompt: () => state.answer ?? null,
    navigator: { clipboard: { writeText: async text => copied.push(text) } },
    runWorkspaceAction: action => createWorkspaceSessionRequest({ fetch }).openPrebuiltWorkspaceSession(agent.id, action),
  } }, async c => {
    const mod = await c.load('public/src/modules/workshop-home.js');
    const workshopProjects = await c.load('public/src/modules/workshop-projects.js');
    const render = () => mod.renderWorkshopHome(agent, sessions, {
      escapeHtml: state.escape || String, getSessionShortTime: () => '', renderSessionArchivedBadge: () => '',
    });
    const run = (op, id = '') => actions['workshop.run']({ dataset: { op, id }, closest: () => root });
    const i18n = await c.load('public/src/modules/i18n-environment-state.js');
    render();
    await settle();
    render();
    await settle();
    await check({ render, run, state, sent, root, asked, stored, actions, created, wrote, copied, settle, workshopProjects, setLanguage: i18n.setCurrentLanguage });
    // 进了项目页就会去读作品：等这次读取回来，再拆掉页面给它的全局对象。
    await settle();
    await settle();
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

test('卡片有封面时，图片从工坊的封面路由按卡片取：是哪一张由工坊决定，共用一个目录的两张卡片才能各有各的封面', () => opened({ ready: true, projects: [project],
  covers: { '': true, [project.id]: true },
  escape: s => String(s).replaceAll('&', '&amp;').replaceAll('"', '&quot;') }, async ({ render }) => {
  const home = render();
  assert.match(home, /<img class="cw-cover" src="\/protoclaw\/creative_workshop\/cover_file\?project="/, '「默认」卡片按自己的编号取');
  assert.match(home, /<img class="cw-cover" src="\/protoclaw\/creative_workshop\/cover_file\?project=cwp_aaaaaaaaaaaa"/);
  assert.equal(count(home, '<img class="cw-cover"'), 2);
  assert.equal(count(home, 'class="cw-cover cw-blank"'), 0);
}));

test('子路径部署下封面图地址带部署前缀（<img src> 不经 fetch 补丁与 <base>）', () => opened({ ready: true, projects: [project], covers: { [project.id]: true }, basePath: '/advclaw',
  escape: s => String(s).replaceAll('&', '&amp;').replaceAll('"', '&quot;') }, async ({ render }) => {
  const home = render();
  assert.match(home, /<img class="cw-cover" src="\/advclaw\/protoclaw\/creative_workshop\/cover_file\?project=cwp_aaaaaaaaaaaa"/);
}));

test('从项目页新建对话带上该项目和它的目录：只有这一个入口，没有「到别的目录新建」的说法；没有自己目录的项目沿用工坊目录', () => opened({ ready: true, path: '/once' }, async ({ render, run, sent, asked, state }) => {
  await run('open', project.id);
  const page = render();
  assert.equal(count(page, 'data-op="create"'), 1, '新建对话是一个按钮');
  assert.match(page, /class="cw-new-chat">[^]*?New chat<\/button>/, '不再是蓝色的分裂按钮');
  assert.doesNotMatch(page, /data-op="once"|another directory|更多新建方式|More creation options|cw-split/, '没有「在其他目录新建对话」');
  await run('create');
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
    [project.id, '/art'], [project.id, '/new'], [bare.id, '/base'],
  ], '对话都在这个项目自己的目录里，换了目录就跟着换');
  await run('home');
  await run('open', project.id);
  assert.match(render(), /class="cw-other" title="\/old">\/old<\/span>/, '在别的目录里跑过的旧对话，列表里照实标出来');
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
  await run('set');
  state.path = '/other';
  const pending = run('set');
  root.isConnected = false;
  await pending;
  assert.deepEqual(sent, []);
}));

// 下载与设置不属于任何一个项目：它们在首页标题行，设置走宿主通用的工作空间设置弹窗
// （同一个动作、指定落到创作引擎页）。项目页的目录菜单只放这个目录自己的事。
test('首页有下载和工作空间设置入口；项目页的目录菜单只有目录自己的事，作品是页面上的一区', () => opened({ ready: true }, async ({ render, run, actions, setLanguage, asked }) => {
  assert.equal(typeof actions['workshop.download'], 'function');
  const home = render();
  assert.match(home, /class="settings-btn settings-btn-secondary" data-action="workshop\.download"/);
  assert.match(home, /class="ph-model-settings" data-action="sessions\.openWorkspaceSettings" data-tab="workshop-engine" aria-label="Settings"/);
  await setLanguage('zh');
  assert.match(render(), /data-tab="workshop-engine" aria-label="设置"/);
  await setLanguage('en');
  await run('open', project.id);
  render();
  await settle();
  const page = render();
  const menu = /<div class="cw-menu" id="cw-directory"[^>]*>([\s\S]*?)<\/div>/.exec(page)?.[1] || '';
  assert.deepEqual([...menu.matchAll(/data-op="([a-z-]+)"/g)].map(m => m[1]).sort(), ['clear', 'set'], '目录菜单只有目录自己的事：更改、恢复沿用默认');
  assert.doesNotMatch(menu, /settings|prepare|tasks|grant|ModelSettings|WorkspaceSettings|PhotoCraft/i, '授权不是目录菜单里的一项：它在选目录的时候问过一次');
  assert.equal(count(page, 'data-action="workshop.menu"'), 1, '项目页只有目录一个菜单');
  assert.doesNotMatch(page, /openWorkspaceSettings|workshop\.download"/, '下载与设置不在项目页重复出现');
  // The page reads its works, then shows them above the chats.
  assert.deepEqual(asked.filter(a => a.startsWith('works?')), ['works?project=cwp_aaaaaaaaaaaa'], '作品是进了项目页才读的，首页不读');
  assert.match(page, /<p class="cw-empty cw-empty-works">No works yet\./, '两类都没有时只说还没有作品，不出切换器');
  assert.doesNotMatch(page, /cw-tabs|data-op="cover"/, '没有作品就没有切换器和封面标记');
  assert.match(page, /No works yet\./);
  assert.match(page, /<p class="cw-empty cw-empty-works">No works yet\.[^]*?<div class="cw-heading"><b>Chats/, '作品的位置在对话上面');
}));

test('新建项目：输入名称后创建并进入这个项目的页面；名称已被占用或叫「默认」时说明原因、不创建；取消不创建', () => opened({ ready: true, errors: ['Name already in use.', 'Name already in use.'] }, async ({ render, run, state, created, workshopProjects }) => {
  state.answer = null;
  await run('add');
  assert.deepEqual(created, [], '取消不创建');
  for (const taken of ['Poster', 'Default']) { state.answer = taken; await run('add'); }
  assert.deepEqual(created, [], '重名和「默认」都不创建');
  state.answer = '  Reels Two  ';
  await run('add');
  assert.deepEqual(created, ['Reels Two'], '去掉首尾空格后创建');
  assert.ok(workshopProjects.creativeWorkshopProjects.projects.some((item) => item.name === 'Reels Two'),
    '新建项目进入共享项目列表，侧栏分组随之可用');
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

// ── 作品与封面 ──────────────────────────────────────────────────────────────
// 一件成品在页面手里的样子（工坊按它的产出记录读出来的字段）。
const bs = String.fromCharCode(92);
const folder = ['C:', 'art'].join(bs);
const output = (id, extra = {}) => ({ id, kind: 'export', file: '海报.png', dir: folder, at: 1, work: '海报.pcraft', size: 53713,
  image: true, video: false, audio: false, poster: false, ...extra });
// One tile of the works grid, whole: from where it opens to where its name ends.
const tile = (page, op, id) => { const at = page.indexOf(`data-op="${op}" data-id="${id}"`); if (at < 0) return ''; const body = page.indexOf('<span class="cw-work-body">', at); return page.slice(page.lastIndexOf('<div class="cw-work', at), page.indexOf('</span></div>', body) + 15); };

test('项目页的作品区：成品新的在前；图片显示自己，成片显示为它配的那一帧并带播放标记，没有画面的显示图标；是当前封面的那一张有标记；工程列在下面，点一下复制完整路径；超过十二件先给十二件', () => opened({ ready: true,
  works: { [project.id]: { ok: true,
    cover: { ok: true, source: 'pinned', item: 'wko_bbbbbbbbbbbb', stale: null },
    outputs: [
      output('wko_aaaaaaaaaaaa', { kind: 'render', file: '片头/out/film.mp4', at: 30, image: false, video: true, poster: true }),
      output('wko_bbbbbbbbbbbb', { at: 20 }),
      output('wko_cccccccccccc', { kind: 'render', file: '配乐.wav', at: 10, image: false, audio: true }),
    ],
    works: [{ id: 'wko_111111111111', tool: 'photo', name: '海报.pcraft', file: '海报.pcraft', dir: folder, at: 5, shot: false, outputs: 1 }],
  } } }, async ({ render, run, copied, state }) => {
  await run('open', project.id);
  render();
  await settle();
  const page = render();
  assert.match(page, /<div class="cw-heading"><div class="cw-tabs" role="tablist">[^]*?<span class="cw-cover-ctl">(?:<button[^]*?data-op="works-(?:all|fold)"[^]*?<\/button>)?<\/span><\/div><div class="cw-works">/,
    '选定了封面时，这一行只有切换器和「显示全部」：关于封面的事都在图片上');
  assert.doesNotMatch(page, /cover-pin|cover-auto/, '没有「固定当前封面」「恢复自动封面」按钮');
  const order = ['wko_aaaaaaaaaaaa', 'wko_bbbbbbbbbbbb', 'wko_cccccccccccc'].map(id => page.indexOf(`data-op="work" data-id="${id}"`));
  assert.ok(order.every(at => at > 0) && order.every((at, i) => i === 0 || at > order[i - 1]), '三件成品都在，新的在前');
  const route = '/protoclaw/creative_workshop/work_file?project=cwp_aaaaaaaaaaaa&item=';
  assert.ok(tile(page, 'work', 'wko_aaaaaaaaaaaa').includes(`<img class="cw-thumb" src="${route}wko_aaaaaaaaaaaa&picture=1" alt="" loading="lazy"><span class="cw-play"><svg`),
    '成片显示为它而配的那一帧，带播放标记');
  assert.ok(tile(page, 'work', 'wko_bbbbbbbbbbbb').includes(`<img class="cw-thumb" src="${route}wko_bbbbbbbbbbbb" alt="" loading="lazy"><button type="button" class="cw-badge cw-badge-now" data-action="workshop.run" data-op="cover" data-id="wko_bbbbbbbbbbbb"`),
    '图片显示自己；是当前封面的那一张带「封面」标记，标记压在缩略图上、是自己的一个按钮');
  assert.match(tile(page, 'work', 'wko_aaaaaaaaaaaa'), /class="cw-badge" data-action="workshop\.run" data-op="cover" data-id="wko_aaaaaaaaaaaa" aria-label="Cover：Use as cover"/, '其他有画面的那一张，标记写的是「固定为封面」');
  assert.doesNotMatch(tile(page, 'work', 'wko_cccccccccccc'), /cw-badge/, '没有画面的没有封面标记');
  assert.match(tile(page, 'work', 'wko_cccccccccccc'), /<span class="cw-thumb cw-blank cw-wash-\d cw-shape-\d" aria-hidden="true"><svg[^>]*><path d="M4 9v6h4l5 4V5L8 9H4z/, '没有画面的显示图标，不取文件');
  assert.ok([['wko_aaaaaaaaaaaa', 'Film'], ['wko_bbbbbbbbbbbb', 'Export']].every(([id, made]) => tile(page, 'work', id).includes(` · ${made}</small>`)), '每一件说明它是怎么做出来的');
  assert.match(page, /<button type="button" class="cw-tab"[^]*?data-id="works">Project files<small>1<\/small><\/button>/, '工程是切换器里的另一项，不和成品同时铺开');
  assert.doesNotMatch(page, /data-op="copy"/, '作品这一栏里没有工程');
  await run('tab', 'works');
  const files = render();
  assert.match(files, /aria-selected="true"[^>]*data-id="works"/, '切到了工程');
  assert.doesNotMatch(files, /data-op="work" /, '工程这一栏里没有成品');
  const craft = tile(files, 'copy', 'wko_111111111111');
  assert.ok(craft.includes(`title="${folder}${bs}海报.pcraft"`) && craft.includes('PhotoCraft · 1 outputs</small>') && craft.includes('<small>Copy path</small>'),
    '工程：是什么工具的、名下有几件成品；复制路径的提示自己占一行，不被挤掉；鼠标停上去能看到完整路径');
  await run('copy', 'wko_111111111111');
  assert.deepEqual(copied, [`${folder}${bs}海报.pcraft`], '复制的是按系统分隔符拼出的完整路径');
  assert.match(render(), /PhotoCraft · 1 outputs<\/small><small>Path copied</, '复制之后在原来的位置说明已复制');
  // 两行放得下：没有标记说收起了什么，也没有「显示全部」。
  state.works[project.id] = { ok: true, works: [], cover: { ok: true, source: 'none', stale: null },
    outputs: Array.from({ length: 6 }, (_, i) => output(`wko_${i.toString(16).padStart(12, '0')}`, { at: i })) };
  await run('tab', 'outputs');
  await run('works-retry');
  render();
  await settle();
  const few = render();
  assert.equal(count(few, 'data-op="work"'), 6);
  // 放不放得下跟着宽度走：六件在两列时放不下、三列以上放得下，所以标着「五件以上」而不标「七件以上」，没有全显示的标记。
  assert.match(few, /<div class="cw-block cw-many-3 cw-many-5">/, '六件：标着两列放不下、三列以上放得下');
  assert.doesNotMatch(few, /cw-many-7|cw-many-9|cw-all/, '不标更宽的档，也没有全显示的标记');
  // 「显示全部」按钮始终在页面上，显不显示由样式表按宽度定（上面的 cw-many-* 就是给它的），页面不重复判断。
  // 两行放不下：每一件都在页面上，由样式表按宽度收起后面的；容器标着有多少件、
  // 没标「全显示」，按钮给的是「显示全部 13 个」。
  state.works[project.id] = { ok: true, works: [], cover: { ok: true, source: 'none', stale: null },
    outputs: Array.from({ length: 13 }, (_, i) => output(`wko_${i.toString(16).padStart(12, '0')}`, { at: i })) };
  await run('works-retry');
  render();
  await settle();
  const folded = render();
  assert.equal(count(folded, 'data-op="work"'), 13, '十三件都在页面上，收起是样式表按宽度做的');
  assert.match(folded, /<div class="cw-block cw-many-3 cw-many-5 cw-many-7 cw-many-9">/, '标着有九件以上：最窄到最宽的每档宽度都放不下');
  assert.match(folded, /data-op="works-all" class="cw-more">Show all 13</);
  await run('works-all');
  const all = render();
  assert.match(all, /<div class="cw-block cw-all cw-many-3 cw-many-5 cw-many-7 cw-many-9">/, '展开后标着全显示');
  assert.match(all, /data-op="works-fold" class="cw-more">Show fewer</);
  await run('works-fold');
  assert.match(render(), /<div class="cw-block cw-many-3 cw-many-5 cw-many-7 cw-many-9">/);
  await run('tab', 'works');
  assert.doesNotMatch(render(), /cw-all/, '换一栏就回到收起');
}));

test('封面：图片上的「固定为封面」把这一张定下来，定了之后同一处变回「恢复自动」；封面取自目录时按路径固定；选定的图不再算数时说明原因；请求带页面自己的同意头，工坊的答复直接用在页面上，被拒绝时说明原因且页面不变', () => {
  const book = { outputs: [output('wko_bbbbbbbbbbbb'), output('wko_cccccccccccc', { at: 5 })], cover: { ok: true, source: 'auto', item: 'wko_bbbbbbbbbbbb', stale: null } };
  return opened({ ready: true, covers: { [project.id]: true },
    works: { [project.id]: () => ({ ok: true, works: [], outputs: book.outputs, cover: book.cover }) },
    coverReply: body => {
      book.cover = body.clear ? { ok: true, source: 'auto', item: book.outputs[0]?.id, stale: null }
        : { ok: true, source: 'pinned', ...(body.item ? { item: body.item } : { path: body.path }), stale: null };
      return book.cover;
    } }, async ({ render, run, wrote, asked, state }) => {
    // The whole opening tag of one tile's cover pill, by the entry it is for.
    const coverPill = (page, id) => { const at = page.indexOf(`data-op="cover" data-id="${id}"`); if (at < 0) return ''; const start = page.lastIndexOf('<button', at); return page.slice(start, page.indexOf('>', at)); };
    await run('open', project.id);
    render();
    await settle();
    let page = render();
    // 自动：最新的一张带着「封面」，另一张的标记写的是「固定为封面」。
    assert.match(coverPill(page, 'wko_bbbbbbbbbbbb'), /class="cw-badge cw-badge-now"[^>]*aria-label="Cover：Use as cover"/, '正在当封面的那一张带「封面」');
    assert.match(coverPill(page, 'wko_cccccccccccc'), /class="cw-badge"[^>]*aria-label="Cover：Use as cover"/, '另一张图片可以固定为封面');
    await run('cover', 'wko_cccccccccccc');
    assert.deepEqual(wrote, [{ body: { project: project.id, item: 'wko_cccccccccccc' }, consent: 'works' }], '固定的是点的那一张，请求说的是这张卡片，带页面自己的同意头');
    page = render();
    assert.match(coverPill(page, 'wko_cccccccccccc'), /class="cw-badge cw-badge-now"[^>]*aria-label="Cover：Use the newest"/, '定了之后它的标记还是「封面」，点下去是恢复自动');
    assert.match(coverPill(page, 'wko_bbbbbbbbbbbb'), /class="cw-badge"[^>]*aria-label="Cover：Use as cover"/, '原来那张回到「固定为封面」');
    assert.equal(asked.filter(a => a.startsWith('works?')).length, 1, '工坊的答复直接用在页面上，不重读');
    await run('cover', 'wko_cccccccccccc');
    assert.deepEqual(wrote.at(-1), { body: { project: project.id, clear: true }, consent: 'works' });
    assert.match(coverPill(render(), 'wko_bbbbbbbbbbbb'), /cw-badge-now[^>]*aria-label="Cover：Use as cover"/, '恢复自动：最新的一张重新当封面');
    // 首页：只有封面变过的那张卡片重新问一次。
    await run('cover', 'wko_cccccccccccc');
    await run('home');
    render();
    await settle();
    render();
    await settle();
    assert.deepEqual(['cover?project=', 'cover?project=cwp_aaaaaaaaaaaa', 'cover?project=cwp_bbbbbbbbbbbb'].map(ask => asked.filter(a => a === ask).length),
      [1, 2, 1], '首页只重新问封面变过的卡片');
    // 账上还没有图、封面取自目录：没有图片就没有封面标记，页面上没有可以固定的东西
    //（工坊仍接受按路径固定，只是这里不再有入口）。选定的图不再算数时说明原因。
    book.outputs = [];
    book.cover = { ok: true, source: 'auto', path: '海报/成稿.png', stale: null };
    await run('open', project.id);
    await run('works-retry');
    render();
    await settle();
    assert.match(render(), /No works yet\./, '账上没有图：只说还没有作品，没有封面标记');
    book.outputs = [output('wko_bbbbbbbbbbbb')];
    for (const [stale, said] of [['missing', 'The chosen cover is gone; the newest picture is shown again.'],
      ['moved', 'The folder changed, so the chosen cover no longer counts; the newest picture is shown.']]) {
      book.cover = { ok: true, source: 'auto', item: 'wko_bbbbbbbbbbbb', stale };
      await run('works-retry');
      render();
      await settle();
      assert.ok(render().includes(`<span class="cw-note">${said}</span>`), stale);
    }
    // 工坊拒绝：说明原因，页面不变。
    book.outputs = [output('wko_bbbbbbbbbbbb')];
    book.cover = { ok: true, source: 'pinned', item: 'wko_bbbbbbbbbbbb', stale: null };
    state.coverReply = () => ({ ok: false, error: 'not yours' });
    state.errors = ['not yours'];
    await run('works-retry');
    render();
    await settle();
    const before = render();
    assert.match(coverPill(before, 'wko_bbbbbbbbbbbb'), /cw-badge-now[^>]*aria-label="Cover：Use the newest"/, '被拒绝前：这一张是定下来的封面');
    await run('cover', 'wko_bbbbbbbbbbbb');
    assert.deepEqual(wrote.at(-1), { body: { project: project.id, clear: true }, consent: 'works' }, '点下去是请求恢复自动');
    assert.equal(render(), before, '被拒绝后页面不变');
  });
});
