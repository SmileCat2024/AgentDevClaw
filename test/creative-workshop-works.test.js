import test from 'node:test';
import assert from 'node:assert/strict';
import { listenHttp } from '../local-features/http-test-listener.mjs';
import { mkdir, mkdtemp, rm, realpath, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

// 作品与封面（ADR-0073）：项目页的作品来自产出记录（账本），封面是人选定的一张图，
// 没选定就是账上最新的一张图。账本和项目表都是持久存储：整个文件共用一个数据目录，
// 每条用例各用一本账，账本放在创作目录旁边，不落在里面。
const data = await realpath(await mkdtemp(join(tmpdir(), 'cw-works-')));
process.env.AGENTDEV_DATA_DIR = data;
const { setupWorkshopWorks } = await import('../server/creative-workshop/works.js');
const { createWorkshopLedger } = await import('../server/creative-workshop/ledger.js');
const { createCreativeWorkshopProject, setCreativeWorkshopProjectDirectory } = await import('../server/routes/creative-workshop-projects.js');
test.after(async () => {
  // Windows 下打开的 db 句柄会让 rm 报 EBUSY（「最近项目」用例写了会话索引）
  (await import('../server/shared/session-access.js')).closeAllSessionDbs();
  await rm(data, { recursive: true, force: true });
});

const png = Buffer.from('89504e470d0a1a0a0d0a', 'hex');
const mp4 = Buffer.alloc(300000, 7);
const own = name => createWorkshopLedger({ file: join(data, `book-${name}`, 'works.json'), shots: join(data, `book-${name}`, 'shots') });
// A call with the internal token is a tool's, whatever headers it carries.
const asTool = { 'X-Workshop-Consent': 'works', Authorization: `Bearer ${process.env.PROTOCLAW_INTERNAL_TOKEN}` };

// The workshop's routes over one creation folder (the workshop's default), with their own book.
async function serve(t, work_dir, ledger) {
  const app = express();
  setupWorkshopWorks(app, async () => ({ forms: { 'startup-form': { work_dir } } }), express, { ledger });
  const server = await listenHttp(app);
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}/protoclaw/creative_workshop/`;
  return {
    origin,
    get: (route, query = {}) => fetch(`${origin}${route}?${new URLSearchParams(query)}`),
    post: (route, body, headers = { 'X-Workshop-Consent': 'works' }) => fetch(origin + route,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }),
  };
}

test('作品页按账列出成品和工程：成品新的在前，文件确认不在的条目不显示并从账上去掉；没经过官方工具的文件不列，也没有收录的接口', async t => {
  const base = join(data, 'list'), other = join(data, 'other');
  for (const dir of [join(base, '片头', 'out'), join(base, 'node_modules', 'pkg'), other]) await mkdir(dir, { recursive: true });
  for (const [file, bytes] of [['海报.png', png], ['海报.pcraft', 'craft'], ['片头/out/frame.png', png], ['片头/out/film.mp4', mp4], ['片头/out/poster.png', png],
    ['片头/out/更早的抽帧.png', png], ['素材.jpg', 'jpg'], ['.partial-x.png', 'partial'], ['node_modules/pkg/包里的图.png', 'x']]) await writeFile(join(base, file), bytes);
  await writeFile(join(other, '封面.jpg'), 'jpg');
  const ledger = own('list');
  // What the tools recorded, oldest first. 「被删掉的.png」 was exported once and is gone.
  const gone = await ledger.record('', { kind: 'export', tool: 'photo', file: '被删掉的.png', dir: base, work: '海报.pcraft', at: 1 });
  await ledger.record('', { kind: 'export', tool: 'photo', file: '海报.png', dir: base, work: '海报.pcraft', at: 2 });
  await ledger.record('', { kind: 'still', tool: 'remotion', work: '片头', file: '片头/out/frame.png', dir: base, at: 3 });
  const film = await ledger.record('', { kind: 'render', tool: 'remotion', work: '片头', file: '片头/out/film.mp4', dir: base, at: 4 });
  await ledger.attach('', film.id, { poster: '片头/out/poster.png' });
  await ledger.record('', { kind: 'work', tool: 'remotion', name: '片头', file: '片头', dir: base, at: 4 });
  await ledger.record('', { kind: 'work', tool: 'photo', name: '海报.pcraft', file: '海报.pcraft', dir: base, at: 2 });
  const page = await serve(t, base, ledger);
  const listed = await (await page.get('works')).json();
  assert.deepEqual([listed.ok, 'others' in listed, (await page.post('works_add', { path: '海报.png' })).status], [true, false, 404], '目录里没入账的素材不列，也不能收录');
  assert.deepEqual(listed.outputs.map(output => [output.kind, output.file, output.work, output.image, output.video, output.poster]), [
    ['render', '片头/out/film.mp4', '片头', false, true, true],
    ['still', '片头/out/frame.png', '片头', true, false, false],
    ['export', '海报.png', '海报.pcraft', true, false, false]], '成品新的在前，带着它是图、是视频、有没有配图；被删掉的那张不在');
  assert.deepEqual(listed.works.map(work => [work.tool, work.name, work.shot, work.outputs]), [['remotion', '片头', false, 2], ['photo', '海报.pcraft', false, 1]], '工程按最近使用在前，各数出名下的成品');
  assert.ok(!(await ledger.section('')).items.some(item => item.id === gone.id), '读过一次，确认不在的条目从账上去掉');

  // A project with a folder of its own has works of its own.
  const { id } = await createCreativeWorkshopProject({ name: '片头' });
  await setCreativeWorkshopProjectDirectory(id, other);
  const mine = await (await page.get('works', { project: id })).json();
  assert.deepEqual([mine.outputs, mine.works, mine.cover], [[], [], { ok: true, source: 'auto', path: '封面.jpg', stale: null }], '有自己目录的项目，看到的是自己目录里的东西');
  assert.deepEqual([(await page.get('works', { project: 'unknown' })).status, (await page.get('works', { project: 'cwp_short' })).status], [400, 400]);
});

test('首页的最近作品：跨项目读账，新的在前，带项目名；limit 小于总数时截断、大于总数时全列；只列成品，不核对文件', async t => {
  const ledger = own('recent');
  const project = await createCreativeWorkshopProject({ name: '纪录片' });
  const dir = join(data, 'recent');
  await ledger.record('', { kind: 'work', tool: 'photo', name: '海报.pcraft', file: '海报.pcraft', dir, at: 1 });
  await ledger.record(project.id, { kind: 'work', tool: 'remotion', name: '片头', file: '片头', dir, at: 3 });
  await ledger.record('', { kind: 'work', tool: 'photo', name: '第二张.pcraft', file: '第二张.pcraft', dir, at: 2 });
  await ledger.record('', { kind: 'export', tool: 'photo', file: '旧图.png', dir, work: '海报.pcraft', at: 9 });
  const page = await serve(t, dir, ledger);
  const two = await (await page.get('recent_works', { limit: 2 })).json();
  assert.deepEqual([two.ok, two.works.map(work => [work.name, work.project, work.projectName, work.tool])], [true,
    [['片头', project.id, '纪录片', 'remotion'], ['第二张.pcraft', '', '', 'photo']]], '新的在前，成品带所在项目与项目名，产出不列');
  const capped = await (await page.get('recent_works', { limit: 99 })).json();
  assert.deepEqual([capped.works.length, Object.keys(capped.works[0]).sort()], [3, ['at', 'dir', 'file', 'id', 'name', 'project', 'projectName', 'tool']]);
});

test('首页的最近项目：按最近活动排——对话更新、产出、项目记录三者取最晚；含「默认」；各带封面来源；limit 截断', async t => {
  const base = join(data, 'projects'), other = join(data, 'projects-other'), bare = join(data, 'projects-bare');
  for (const dir of [base, other, bare]) await mkdir(dir, { recursive: true });
  await writeFile(join(base, '海报.png'), png);
  await writeFile(join(other, '封面.jpg'), 'jpg');
  const ledger = own('projects');
  const { writeSessionIndex } = await import('../server/shared/session-access.js');
  // Four cards, each "last used" at a different moment: 有产出 / 默认有产出 / 只有对话 / 刚建好（没有图片）。
  const before = Date.now();
  const made = await createCreativeWorkshopProject({ name: '有产出' });
  await setCreativeWorkshopProjectDirectory(made.id, other);
  const chatted = await createCreativeWorkshopProject({ name: '只有对话' });
  const fresh = await createCreativeWorkshopProject({ name: '刚建好' });
  await setCreativeWorkshopProjectDirectory(fresh.id, bare);
  const now = Date.now();
  await ledger.record(made.id, { kind: 'export', tool: 'photo', file: '封面.jpg', dir: other, work: '海报.pcraft', at: now + 20000 });
  await ledger.record('', { kind: 'export', tool: 'photo', file: '海报.png', dir: base, work: '海报.pcraft', at: now + 10000 });
  const session = (project, at) => ({ id: `s-${project || 'default'}`, title: '对话', updatedAt: new Date(at).toISOString(),
    ...(project ? { workshopProjectId: project } : {}) });
  await writeSessionIndex('creative-workshop', { revision: 1, activeSessionId: null, sessions: [session(chatted.id, now + 5000)] });
  const page = await serve(t, base, ledger);
  const listed = await (await page.get('recent_projects')).json();
  assert.deepEqual([listed.ok, listed.projects.map(p => [p.id, p.name, p.cover])], [true,
    [[made.id, '有产出', 'auto'], ['', '', 'auto'], [chatted.id, '只有对话', 'auto'], [fresh.id, '刚建好', 'none']]],
    '产出最晚的在前，其次有产出的「默认」，再是只有对话的（沿用工坊目录，有图），刚建好且目录里没图的垫底');
  assert.deepEqual(Object.keys(listed.projects[0]).sort(), ['at', 'cover', 'id', 'name', 'stale']);
  assert.deepEqual(listed.projects.map(p => p.at), [now + 20000, now + 10000, now + 5000, listed.projects[3].at], 'at 是三者取最晚；刚建好的取项目记录的时间');
  assert.ok(listed.projects[3].at >= before, '刚建好的项目按自己的记录时间排');
  assert.equal((await (await page.get('recent_projects', { limit: 2 })).json()).projects.length, 2, 'limit 截断');
  // A chat newer than anything made brings its card to the front; a chat with no project is the Default's.
  await writeSessionIndex('creative-workshop', { revision: 2, activeSessionId: null, sessions: [session(chatted.id, now + 5000), session(fresh.id, now + 30000), session('', now + 25000)] });
  const after = (await (await page.get('recent_projects')).json()).projects.map(p => p.id);
  assert.deepEqual(after, [fresh.id, '', made.id, chatted.id], '对话更新比产出更晚的项目排到最前，直属对话算「默认」的');
});

test('封面：人选定的图优先；没选定取账上最新的一张图；账上没有图，退回目录里最新的图片；选定的图没了或卡片换了目录，回到自动并说明原因', async t => {
  const base = join(data, 'cover'), other = join(data, 'cover-other'), bare = join(data, 'cover-bare');
  for (const dir of [join(base, '片头', 'out'), join(base, '片头', 'out', '更深'), join(base, 'node_modules', 'pkg'), other, bare]) await mkdir(dir, { recursive: true });
  const put = async (file, date) => { await writeFile(file, png); await utimes(file, date, date); };
  await put(join(base, '海报.png'), new Date('2026-01-01'));
  await put(join(base, '片头', 'out', 'frame.png'), new Date('2026-03-01'));
  await put(join(base, '片头', 'out', '更深', '太深.png'), new Date('2026-08-01'));
  await put(join(base, 'node_modules', 'pkg', '包里的图.png'), new Date('2026-07-01'));
  await put(join(base, '.partial-abc.png'), new Date('2026-06-01'));
  await writeFile(join(base, '成片.mp4'), 'mp4');
  await put(join(other, '封面.jpg'), new Date('2026-02-01'));
  await symlink(other, join(base, '链接'), 'junction');
  const ledger = own('cover');
  const page = await serve(t, base, ledger);
  const cover = async (project = '') => (await page.get('cover', { project })).json();

  // Nothing recorded yet: the newest picture in the folder, as before there was a book.
  assert.deepEqual(await cover(), { ok: true, source: 'auto', path: '片头/out/frame.png', stale: null }, '两层以内最新的图片；更深的、依赖里的、隐藏的和链接里的都不看');
  const { id } = await createCreativeWorkshopProject({ name: '片头' });
  assert.deepEqual(await cover(id), { ok: true, source: 'auto', path: '片头/out/frame.png', stale: null }, '项目没有自己的目录时沿用工坊目录');
  await setCreativeWorkshopProjectDirectory(id, other);
  assert.deepEqual(await cover(id), { ok: true, source: 'auto', path: '封面.jpg', stale: null }, '有自己目录的项目只看自己的目录');
  const { id: quiet } = await createCreativeWorkshopProject({ name: '没有图' });
  await setCreativeWorkshopProjectDirectory(quiet, bare);
  assert.deepEqual([await cover(quiet), (await page.get('cover_file', { project: quiet })).status], [{ ok: true, source: 'none', stale: null }, 404], '没有图片就没有封面');

  // Recorded outputs: the newest picture among them stands for the card.
  await writeFile(join(base, '导出.png'), png);
  await writeFile(join(base, '抽帧.png'), png);
  await writeFile(join(base, '自选.png'), png);
  await writeFile(join(base, '稿子.pcraft'), 'craft');
  const exported = await ledger.record('', { kind: 'export', tool: 'photo', file: '导出.png', dir: base, at: 1 });
  const frame = await ledger.record('', { kind: 'still', tool: 'remotion', work: '片头', file: '抽帧.png', dir: base, at: 2 });
  const draft = await ledger.record('', { kind: 'work', tool: 'photo', name: '稿子.pcraft', file: '稿子.pcraft', dir: base, at: 1 });
  assert.deepEqual(await cover(), { ok: true, source: 'auto', item: frame.id, stale: null }, '账上最新的那张图');
  assert.deepEqual(await (await page.post('project_cover', { item: exported.id })).json(), { ok: true, source: 'pinned', item: exported.id, stale: null }, '人选定一张，就不再跟着新产出变');
  assert.deepEqual((await (await page.get('works')).json()).cover, { ok: true, source: 'pinned', item: exported.id, stale: null });
  await page.post('project_cover', { clear: true });
  assert.deepEqual(await cover(), { ok: true, source: 'auto', item: frame.id, stale: null }, '恢复自动');
  await page.post('project_cover', { item: exported.id });
  await rm(join(base, '导出.png'));
  assert.deepEqual(await cover(), { ok: true, source: 'auto', item: frame.id, stale: 'missing' }, '选定的图没了：回到自动，并说明原因');
  await page.post('project_cover', { path: '自选.png' });
  assert.deepEqual(await cover(), { ok: true, source: 'pinned', path: '自选.png', stale: null }, '自动封面取自目录时，也可以把目录里的这张图固定下来');
  const file = await page.get('cover_file');
  assert.deepEqual([file.status, file.headers.get('content-type'), Buffer.from(await file.arrayBuffer())], [200, 'image/png', png], '封面取回的就是那张图');
  for (const body of [{ item: draft.id }, { path: '成片.mp4' }, { path: '链接/封面.jpg' }, { path: '../cover-other/封面.jpg' }, {}]) {
    assert.equal((await page.post('project_cover', body)).status, 400, JSON.stringify(body), '不是图的条目、视频和链接里的文件都不能做封面');
  }

  // A chosen picture belongs to the card's folder: when the card moves to another folder it no longer counts.
  await writeFile(join(base, '导出.png'), png);
  const { id: second } = await createCreativeWorkshopProject({ name: '第二张' });
  await setCreativeWorkshopProjectDirectory(second, base);
  const ownExport = await ledger.record(second, { kind: 'export', tool: 'photo', file: '导出.png', dir: base, at: 5 });
  await page.post('project_cover', { project: second, item: ownExport.id });
  assert.deepEqual(await cover(second), { ok: true, source: 'pinned', item: ownExport.id, stale: null });
  await setCreativeWorkshopProjectDirectory(second, bare);
  assert.deepEqual([await cover(second), await cover()], [{ ok: true, source: 'auto', stale: 'moved', item: ownExport.id }, { ok: true, source: 'pinned', path: '自选.png', stale: null }],
    '卡片换了目录：选定的那张不再算数，回到账上最新的图（账跟着卡片走，不跟着目录），并说明原因；别的卡片不受影响');
  // A screenshot is the workshop's own picture: it is not tied to a folder, so choosing it survives a move.
  await writeFile(join(bare, '稿子.pcraft'), 'craft');
  const shot = await ledger.shot(second, { tool: 'photo', name: '稿子.pcraft', dir: bare }, { mime: 'image/png', data: png.toString('base64') });
  await page.post('project_cover', { project: second, item: shot.id });
  await setCreativeWorkshopProjectDirectory(second, other);
  assert.deepEqual(await cover(second), { ok: true, source: 'pinned', item: shot.id, stale: null }, '工程截图是工坊自己的图，不随创作目录走');

  for (const headers of [{}, { 'X-Workshop-Consent': 'settings' }, asTool]) {
    assert.equal((await page.post('project_cover', { clear: true }, headers)).status, 403, '选封面是人的操作：要页面自己的同意头，且不是工具的调用');
  }
  assert.deepEqual(await cover(), { ok: true, source: 'pinned', path: '自选.png', stale: null }, '被拒绝的调用没有改动封面');
});

test('读取文件：只认账上的条目，按编号取；成片支持分段读取，配图和工程截图按条目取；条目还在而文件没了给出可读的说明；按路径固定封面只认目录里的普通图片', async t => {
  const base = join(data, 'files'), outside = join(data, 'outside');
  for (const dir of [join(base, '成片'), outside]) await mkdir(dir, { recursive: true });
  await writeFile(join(base, '海报.png'), png);
  await writeFile(join(base, '成片', 'demo.mp4'), mp4);
  await writeFile(join(base, '工程.pcraft'), 'craft');
  await writeFile(join(base, '.隐藏.png'), 'hidden');
  await writeFile(join(outside, 'private.png'), 'private');
  await symlink(outside, join(base, '链接'), 'junction');
  const ledger = own('files');
  const exported = await ledger.record('', { kind: 'export', tool: 'photo', file: '海报.png', dir: base, at: 1 });
  await ledger.record('', { kind: 'work', tool: 'photo', name: '工程.pcraft', file: '工程.pcraft', dir: base, at: 1 });
  const work = await ledger.shot('', { tool: 'photo', name: '工程.pcraft', dir: base }, { mime: 'image/png', data: png.toString('base64') });
  const draft = await ledger.record('', { kind: 'work', tool: 'photo', name: '草稿.pcraft', file: '草稿.pcraft', dir: base, at: 1 });
  const lost = await ledger.record('', { kind: 'export', tool: 'photo', file: '后来删掉的.png', dir: base, at: 3 });
  const page = await serve(t, base, ledger);
  const get = (query, headers = {}) => fetch(`${page.origin}work_file?${new URLSearchParams(query)}`, { headers });

  const image = await get({ item: exported.id });
  assert.deepEqual([image.status, image.headers.get('content-type'), image.headers.get('content-disposition'), image.headers.get('cache-control')], [200, 'image/png', 'inline', 'no-store']);
  assert.match(image.headers.get('content-security-policy'), /(?:^|; )sandbox(?:;|$)/, '作为页面单独打开时，文件在沙箱里运行');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  // A player reads a film in the pieces it asks for, so playback starts before the whole file is loaded.
  const film = await ledger.record('', { kind: 'render', tool: 'remotion', work: '成片', file: '成片/demo.mp4', dir: base, at: 2 });
  const part = await get({ item: film.id }, { Range: 'bytes=0-999' });
  assert.deepEqual([part.status, part.headers.get('content-type'), part.headers.get('content-range'), (await part.arrayBuffer()).byteLength], [206, 'video/mp4', `bytes 0-999/${mp4.length}`, 1000]);
  const missing = await get({ item: lost.id });
  assert.deepEqual([missing.status, (await missing.json()).ok], [404, false], '条目还在、文件已经没了：给出可读的说明，不回传字节');
  // An entry's id is the only way in: without one there is no file.
  assert.equal((await get({})).status, 400, '不带条目编号就不给文件');
  assert.equal((await get({ item: 'wko_000000000000' })).status, 404, '账上没有的条目是找不到');
  assert.equal((await get({ item: draft.id })).status, 404, '没看过画面的工程没有截图可取');
  assert.equal((await get({ item: film.id, picture: '1' })).status, 404, '还没有配图的成片没有可取的图');
  // The picture that stands for an entry: a film's poster frame, a work's screenshot.
  await writeFile(join(base, '成片', 'demo.png'), png);
  await ledger.attach('', film.id, { poster: '成片/demo.png' });
  const bytes = async query => { const response = await get(query); return [response.status, Buffer.from(await response.arrayBuffer())]; };
  assert.deepEqual(await bytes({ item: film.id, picture: '1' }), [200, png], '成片的配图');
  assert.deepEqual(await bytes({ item: work.id }), [200, png], '工程取回的是它的截图');
  // Fixing a folder picture as the cover goes by its path there: an ordinary
  // picture in the folder, never a link, a way out, a hidden entry or a film.
  for (const path of ['工程.pcraft', '.隐藏.png', '链接/private.png', '../outside/private.png', '成片/demo.mp4']) {
    assert.equal((await page.post('project_cover', { path })).status, 400, path);
  }
  assert.equal((await page.post('project_cover', { path: '海报.png' })).status, 200);
});

const settle = () => new Promise(resolve => setImmediate(resolve));

// 界面部分：预览的媒体地址必须落在工坊自己的只读路由上、按条目编号取。写成相对地址会指到站点根，
// 图片显示不出来；接受任意路径则绕开了账。
test('预览一件作品：图片、视频、音频按条目编号从工坊只读路由取，视频带配图；路径按系统的分隔符拼出来，可复制；设为封面和恢复自动交给页面去做，被拒绝时留在预览里说明原因', async () => {
  const made = [], slots = new Map(), copied = [], chosen = [];
  const bs = String.fromCharCode(92), dir = ['C:', 'art'].join(bs); // Windows 路径分隔符
  const element = tag => {
    const names = new Set();
    const node = { tagName:tag.toUpperCase(), children:[], dataset:{}, open:false,
      classList:{ add:name=>names.add(name), remove:name=>names.delete(name), has:name=>names.has(name) },
      append(...nodes){ this.children.push(...nodes); }, replaceChildren(...nodes){ this.children = nodes; },
      setAttribute(){}, remove(){}, showModal(){ this.open = true; }, close(){ this.open = false; this.onclose?.(); },
      querySelector:selector=>{ if(!slots.has(selector)) slots.set(selector,element('div')); return slots.get(selector); } };
    made.push(node);
    return node;
  };
  const route = '/protoclaw/creative_workshop/work_file?project=cwp_x&item=';
  const base = { kind: 'export', file: '海报.png', dir, at: 1, size: 53713, image: true, video: false, audio: false, poster: false };
  let refuse = false;
  const page = { text: zh => zh, onCover: async body => { chosen.push(body); if (refuse) throw new Error('这张图不能做封面'); } };
  await withP2EsmCase({ globals:{ document:{ createElement:element, body:{ append(){} } },
    navigator:{ clipboard:{ writeText:async text=>copied.push(text) } } } },async c=>{
    const { showWork, fullPath } = await c.load('public/src/modules/workshop-works.js');
    assert.deepEqual([fullPath(dir, '成片/demo.mp4'), fullPath('/art', '成片/demo.mp4')], [`${dir}${bs}成片${bs}demo.mp4`, '/art/成片/demo.mp4'],
      '文件夹保持系统给的写法，里面的路径按系统的分隔符接上');
    // 查询节点时夹具也会造桩元素，弹窗按标签名找。
    const dialogs = () => made.filter(node => node.tagName === 'DIALOG');
    const media = () => slots.get('.cw-stage').children.at(-1);
    const part = name => slots.get(`[data-${name}]`);
    // 一张导出的图。
    showWork('cwp_x', { ...base, id: 'wko_aaaaaaaaaaaa' }, { source: 'auto', item: 'wko_ffffffffffff', stale: null }, page);
    assert.deepEqual([dialogs().at(-1).open, media().tagName, media().alt, media().src], [true, 'IMG', '海报.png', route + 'wko_aaaaaaaaaaaa']);
    assert.deepEqual([slots.get('#cw-view-name').textContent, slots.get('[data-path]').textContent, part('facts').textContent.endsWith(' · 52 KB')],
      ['海报.png', `${dir}${bs}海报.png`, true], '名字、完整路径和大小');
    part('copy').onclick(); await settle();
    assert.deepEqual([copied, part('note').textContent], [[`${dir}${bs}海报.png`], '路径已复制']);
    assert.deepEqual([part('cover').hidden, part('cover').textContent], [false, '设为封面'], '是图，就能做封面');
    part('cover').onclick(); await settle();
    assert.deepEqual([chosen, dialogs().at(-1).open], [[{ item: 'wko_aaaaaaaaaaaa' }], false], '请页面把这一张设为封面，然后关掉预览');
    // 一部成片：先顶上为它配的那一帧，播的是成片本身。
    showWork('cwp_x', { ...base, id: 'wko_bbbbbbbbbbbb', kind: 'render', file: '成片/demo.mp4', size: 827955, image: false, video: true, poster: true },
      { source: 'pinned', item: 'wko_bbbbbbbbbbbb', stale: null }, page);
    assert.deepEqual([media().tagName, media().controls, media().poster, media().src],
      ['VIDEO', true, route + 'wko_bbbbbbbbbbbb&picture=1', route + 'wko_bbbbbbbbbbbb']);
    assert.equal(part('cover').textContent, '恢复自动封面', '为它配的那一帧正是选定的封面：这时给的是恢复自动');
    part('cover').onclick(); await settle();
    assert.deepEqual(chosen.at(-1), { clear: true });
    // 一段音频：没有画面，就没有「设为封面」。
    showWork('cwp_x', { ...base, id: 'wko_cccccccccccc', file: '配乐.wav', image: false, audio: true }, { source: 'none', stale: null }, page);
    assert.deepEqual([media().tagName, media().controls, media().src, part('cover').hidden], ['AUDIO', true, route + 'wko_cccccccccccc', true]);
    // 页面拒绝：预览留着并说明原因，按钮可以再点。
    refuse = true;
    showWork('cwp_x', { ...base, id: 'wko_aaaaaaaaaaaa' }, { source: 'auto', stale: null }, page);
    part('cover').onclick(); await settle();
    assert.deepEqual([dialogs().at(-1).open, part('note').textContent, part('cover').disabled], [true, '这张图不能做封面', false]);
  });
});
