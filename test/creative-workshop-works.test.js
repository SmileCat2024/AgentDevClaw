import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rename, writeFile, rm, realpath, symlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

test('作品跟随磁盘改名、移动和项目默认目录，不接受任意路径',async t=>{
  const root = await mkdtemp(join(tmpdir(),'cw-works-'));
  process.env.AGENTDEV_DATA_DIR = root;
  t.after(()=>rm(root,{recursive:true,force:true}));
  const { setupWorkshopWorks } = await import('../server/creative-workshop/works.js');
  const {createCreativeWorkshopProject,setCreativeWorkshopProjectDirectory} = await import('../server/routes/creative-workshop-projects.js');
  const base = join(root,'base'), other = join(root,'other');
  for (const dir of [base,other,join(base,'素材')]) await mkdir(dir);
  await writeFile(join(base,'外来.png'),'external');
  await writeFile(join(base,'.partial-demo.mp4'),'partial');
  const app = express();
  setupWorkshopWorks(app,async()=>({forms:{'startup-form':{work_dir:base}}}));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const list = async (path='',project='') => (await fetch(`http://127.0.0.1:${server.address().port}/protoclaw/creative_workshop/works?${new URLSearchParams({path,project})}`)).json();
  const names = async (...args)=>(await list(...args)).items.map(i=>i.name);
  assert.deepEqual(await names(),['素材','外来.png']);
  await rename(join(base,'外来.png'),join(base,'素材','已改名.png'));
  assert.deepEqual(await names(),['素材']);
  assert.deepEqual(await names('素材'),['已改名.png']);
  const {id} = await createCreativeWorkshopProject({name:'海报'});
  assert.deepEqual(await names('',id),['素材']);
  await setCreativeWorkshopProjectDirectory(id,other);
  assert.deepEqual(await names('',id),[]);
  for (const path of ['../other','..\\other',other]) assert.equal((await list(path)).ok,false);
  assert.equal((await list('','unknown')).ok,false);
});

test('项目封面是创作目录里最近的图片：只看两层以内，跳过隐藏项、链接和 node_modules；没有图片就没有封面',async t=>{
  const root = await realpath(await mkdtemp(join(tmpdir(),'cw-cover-')));
  process.env.AGENTDEV_DATA_DIR = root;
  t.after(()=>rm(root,{recursive:true,force:true}));
  const { setupWorkshopWorks } = await import('../server/creative-workshop/works.js');
  const {createCreativeWorkshopProject,setCreativeWorkshopProjectDirectory} = await import('../server/routes/creative-workshop-projects.js');
  const base = join(root,'base'), other = join(root,'other'), empty = join(root,'empty');
  for (const dir of [base,join(base,'片头','out'),join(base,'片头','out','更深'),join(base,'node_modules','pkg'),other,empty]) await mkdir(dir,{recursive:true});
  const put = async (file, date) => { await writeFile(file, Buffer.from('89504e470d0a1a0a','hex')); await utimes(file, date, date); };
  await put(join(base,'海报.png'), new Date('2026-01-01'));
  await put(join(base,'片头','out','frame.png'), new Date('2026-03-01'));
  await put(join(base,'片头','out','更深','太深.png'), new Date('2026-08-01'));
  await put(join(base,'node_modules','pkg','包里的图.png'), new Date('2026-07-01'));
  await put(join(base,'.partial-abc.png'), new Date('2026-06-01'));
  await writeFile(join(base,'成片.mp4'), 'mp4');
  await put(join(other,'封面.jpg'), new Date('2026-02-01'));
  await symlink(other, join(base,'链接'), 'junction');
  const app = express();
  setupWorkshopWorks(app, async () => ({ forms: { 'startup-form': { work_dir: base } } }));
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const cover = async project => (await fetch(`http://127.0.0.1:${server.address().port}/protoclaw/creative_workshop/cover?${new URLSearchParams({ project })}`)).json();
  assert.deepEqual(await cover(''), { ok: true, path: '片头/out/frame.png' }, '默认项目取工坊目录里最近的图片');
  const { id } = await createCreativeWorkshopProject({ name: '片头' });
  assert.deepEqual(await cover(id), { ok: true, path: '片头/out/frame.png' }, '项目没有自己的目录时沿用工坊目录');
  await setCreativeWorkshopProjectDirectory(id, other);
  assert.deepEqual(await cover(id), { ok: true, path: '封面.jpg' }, '有自己目录的项目只看自己的目录');
  await setCreativeWorkshopProjectDirectory(id, empty);
  assert.deepEqual(await cover(id), { ok: true, path: null }, '没有图片就没有封面');
  assert.equal((await cover('unknown')).ok, false);
});

test('工坊内预览只读创作目录里的图片、视频和音频：支持分段读取，其余格式、隐藏项、链接和目录外路径都读不到',async t=>{
  const root = await realpath(await mkdtemp(join(tmpdir(),'cw-works-')));
  process.env.AGENTDEV_DATA_DIR = root;
  t.after(()=>rm(root,{recursive:true,force:true}));
  const { setupWorkshopWorks } = await import('../server/creative-workshop/works.js');
  const base = join(root,'base'), outside = join(root,'outside');
  for (const dir of [base,join(base,'成片'),outside]) await mkdir(dir);
  const png = Buffer.from('89504e470d0a1a0a0d0a','hex');
  const mp4 = Buffer.alloc(300000, 7);
  await writeFile(join(base,'海报.png'),png);
  await writeFile(join(base,'成片','demo.mp4'),mp4);
  await writeFile(join(base,'工程.pcraft'),'craft');
  await writeFile(join(base,'.隐藏.png'),'hidden');
  await writeFile(join(outside,'private.png'),'private');
  await symlink(outside,join(base,'链接'),'junction');
  const app = express();
  setupWorkshopWorks(app,async()=>({forms:{'startup-form':{work_dir:base}}}));
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const get = (path, headers={}) => fetch(`http://127.0.0.1:${server.address().port}/protoclaw/creative_workshop/work_file?${new URLSearchParams({path})}`,{headers});
  const image = await get('海报.png');
  assert.deepEqual([image.status, image.headers.get('content-type'), image.headers.get('content-disposition'), image.headers.get('cache-control')],
    [200,'image/png','inline','no-store']);
  assert.match(image.headers.get('content-security-policy'), /(?:^|; )sandbox(?:;|$)/, '作为页面单独打开时，文件在沙箱里运行');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),png);
  const listing = await (await fetch(`http://127.0.0.1:${server.address().port}/protoclaw/creative_workshop/works`)).json();
  assert.deepEqual(listing.items.map(i=>i.name),['成片','工程.pcraft','海报.png'],'列表仍不含隐藏项和链接');
  // A video is read in the pieces a player asks for, so playback starts before the whole file is loaded.
  const part = await get('成片/demo.mp4',{Range:'bytes=0-999'});
  assert.deepEqual([part.status, part.headers.get('content-type'), part.headers.get('content-range'), (await part.arrayBuffer()).byteLength],
    [206,'video/mp4',`bytes 0-999/${mp4.length}`,1000]);
  const whole = await get('成片/demo.mp4');
  assert.deepEqual([whole.status, (await whole.arrayBuffer()).byteLength],[200,mp4.length]);
  const missing = await get('成片/没有.mp3');
  assert.deepEqual([missing.status, (await missing.json()).ok],[404,false],'已不存在的文件给出可读的说明，不回传字节');
  for (const path of ['工程.pcraft','.隐藏.png','链接/private.png','../outside/private.png',outside,'']) {
    const refused = await get(path);
    assert.deepEqual([refused.status, (await refused.json()).ok],[400,false],path);
  }
});

const settle = () => new Promise(resolve => setImmediate(resolve));

// 界面部分：媒体地址必须落在工坊自己的只读路由上。写成相对地址会指到站点根，图片显示不出来。
test('查看作品：图片、视频、音频从工坊只读路由取文件，文件夹可进入和返回，其余格式复制路径',async()=>{
  const made = [], slots = new Map(), asked = [], copied = [];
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
  const items = [
    { name:'成片', folder:true, modified:4, size:0 },
    { name:'配乐.wav', modified:3, size:176478 },
    { name:'工程.pcraft', modified:2, size:19 },
    { name:'海报.png', modified:1, size:53713 },
  ];
  const request = async url => {
    asked.push(url);
    return { dir, items:url.endsWith('path=') ? items : [{ name:'片头.mp4', modified:1, size:827955 }] };
  };
  await withP2EsmCase({ globals:{ document:{ createElement:element, body:{ append(){} } },
    navigator:{ clipboard:{ writeText:async text=>copied.push(text) } } } },async c=>{
    const { showWorks } = await c.load('public/src/modules/workshop-works.js');
    showWorks('cwp_x',request,zh=>zh);
    await settle();
    const [dialog] = made, list = slots.get('.cw-works');
    assert.deepEqual([dialog.open, asked], [true, ['works?project=cwp_x&path=']]);
    list.children[0].onclick(); await settle();
    assert.equal(asked[1], 'works?project=cwp_x&path=%E6%88%90%E7%89%87');
    list.children[0].onclick();
    const video = list.children[0].children[0];
    assert.deepEqual([video.tagName, video.controls, video.src], ['VIDEO', true,
      '/protoclaw/creative_workshop/work_file?project=cwp_x&path=%E6%88%90%E7%89%87%2F%E7%89%87%E5%A4%B4.mp4']);
    slots.get('[data-up]').onclick(); await settle();
    list.children[3].onclick();
    const image = list.children[0].children[0];
    assert.deepEqual([image.tagName, image.alt, image.src], ['IMG', '海报.png',
      '/protoclaw/creative_workshop/work_file?project=cwp_x&path=%E6%B5%B7%E6%8A%A5.png']);
    assert.deepEqual([dialog.classList.has('cw-viewing'), slots.get('small').textContent], [true, `${dir}${bs}海报.png`]);
    slots.get('[data-back]').onclick(); await settle();
    list.children[1].onclick();
    const audio = list.children[0].children[0];
    assert.deepEqual([audio.tagName, audio.controls, audio.src], ['AUDIO', true,
      '/protoclaw/creative_workshop/work_file?project=cwp_x&path=%E9%85%8D%E4%B9%90.wav']);
    slots.get('[data-back]').onclick(); await settle();
    assert.equal(dialog.classList.has('cw-viewing'), false);
    list.children[2].onclick(); await settle();
    assert.deepEqual([copied, list.children[2].children[0].textContent], [[`${dir}${bs}工程.pcraft`], '路径已复制']);
    assert.equal(asked.length, 5);
  });
});
