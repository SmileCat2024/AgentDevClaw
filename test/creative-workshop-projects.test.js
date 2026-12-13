/**
 * 创意工坊项目（ADR-0070 Q20 / P1.2a）：创建、列表、按稳定 ID 查询。
 *
 * 验收边界：
 * - 只需名称：不绑定目录、不生成默认项目、没有其他 CRUD；
 * - 工坊独立数据区（workspaces/creative-workshop/projects.json），与 PH 项目表分轨；
 * - 落盘可重读（原子写后的文件就是权威副本），并发创建不互相吞记录；
 * - 空名称 400、未知 / 非法 ID 400/404、损坏数据 500 且原文件不被覆盖；
 * - 注册到服务：三个端点挂在 /protoclaw/creative_workshop/* 上。
 *
 * 全程隔离数据根（AGENTDEV_DATA_DIR），不读真实用户数据、不起服务。
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync,
  promises as fsPromises,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const DATA_ROOT = mkdtempSync(join(tmpdir(), 'claw-cw-projects-'));
process.env.AGENTDEV_DATA_DIR = DATA_ROOT;

// 先设 env 再 import：数据根在 constants.js 求值时解析。
const {
  createCreativeWorkshopProject,
  listCreativeWorkshopProjects,
  getCreativeWorkshopProject,
  getCreativeWorkshopProjectStorePath,
  isValidCreativeWorkshopProjectId,
  setupCreativeWorkshopProjectRoutes,
} = await import('../server/routes/creative-workshop-projects.js');
const { PREBUILT_WORKSPACES_ROOT } = await import('../server/shared/constants.js');

const STORE_PATH = getCreativeWorkshopProjectStorePath();

after(() => {
  rmSync(DATA_ROOT, { recursive: true, force: true });
});

function resetStore() {
  rmSync(STORE_PATH, { force: true });
}

function writeStoreRaw(content) {
  mkdirSync(dirname(STORE_PATH), { recursive: true });
  writeFileSync(STORE_PATH, content, 'utf8');
}

function readStoreRaw() {
  return readFileSync(STORE_PATH, 'utf8');
}

// ── 1. 创建 / 列表 / 重读 ────────────────────────────────────────────────────

describe('creative-workshop projects: 创建与列表', () => {
  test('存储落在工坊自己的数据区，与 PH 项目表分轨', () => {
    assert.equal(STORE_PATH, join(PREBUILT_WORKSPACES_ROOT, 'creative-workshop', 'projects.json'));
    assert.ok(STORE_PATH.startsWith(DATA_ROOT), `必须落在隔离数据根内：${STORE_PATH}`);
  });

  test('缺文件时列表为空集合，且不因此落盘', async () => {
    resetStore();
    assert.deepEqual(await listCreativeWorkshopProjects(), []);
    assert.equal(existsSync(STORE_PATH), false, '只读不得创建存储文件');
  });

  test('创建只写名称与稳定 ID，不绑定目录、不生成默认项目', async () => {
    resetStore();
    const project = await createCreativeWorkshopProject({ name: '  航天海报  ' });

    assert.match(project.id, /^cwp_[0-9a-f]{12}$/);
    assert.equal(project.name, '航天海报', '名称去首尾空白');
    assert.ok(Number.isFinite(Date.parse(project.createdAt)));
    assert.equal(project.updatedAt, project.createdAt);
    // 只命名：没有目录、没有归属推断字段。
    for (const key of ['workDirectory', 'directorySource', 'openDirectory', 'archived']) {
      assert.equal(key in project, false, `不应出现字段 ${key}`);
    }

    const listed = await listCreativeWorkshopProjects();
    assert.equal(listed.length, 1, '只创建一条，不额外生成默认项目');
    assert.deepEqual(listed[0], project);
  });

  test('多条项目按创建顺序列出，ID 稳定且互不相同', async () => {
    resetStore();
    const first = await createCreativeWorkshopProject({ name: '海报' });
    const second = await createCreativeWorkshopProject({ name: '片头' });

    assert.notEqual(first.id, second.id);
    const listed = await listCreativeWorkshopProjects();
    assert.deepEqual(listed.map((item) => item.name), ['海报', '片头']);
    assert.deepEqual(listed.map((item) => item.id), [first.id, second.id]);
  });

  test('落盘后可重读：磁盘文件即权威副本，不依赖进程内状态', async () => {
    resetStore();
    const created = await createCreativeWorkshopProject({ name: '可重读' });

    const doc = JSON.parse(readStoreRaw());
    assert.equal(doc.schemaVersion, 1);
    assert.deepEqual(doc.projects, [created]);

    // 每次读取都从磁盘重新解析（无进程内缓存）：手改文件后读到的就是新内容。
    const edited = [{ ...created, name: '外部改名' }];
    writeStoreRaw(JSON.stringify({ schemaVersion: 1, projects: edited }, null, 2));
    assert.deepEqual(await listCreativeWorkshopProjects(), edited);
  });
});

// ── 2. 按稳定 ID 查询 ────────────────────────────────────────────────────────

describe('creative-workshop projects: 按稳定 ID 查询', () => {
  test('命中返回同一条记录，供后续归属解析使用', async () => {
    resetStore();
    const created = await createCreativeWorkshopProject({ name: '给下一单用' });
    assert.deepEqual(await getCreativeWorkshopProject(created.id), created);
  });

  test('ID 格式契约：合法形态才接受', () => {
    assert.equal(isValidCreativeWorkshopProjectId('cwp_0123456789ab'), true);
    for (const bad of ['cwp_0123456789a', 'cwp_0123456789abc', 'prj_0123456789ab', '', null, undefined, 42]) {
      assert.equal(isValidCreativeWorkshopProjectId(bad), false, `应判非法：${String(bad)}`);
    }
  });

  test('未知 ID 404，非法 ID 400', async () => {
    resetStore();
    await createCreativeWorkshopProject({ name: '存在' });

    await assert.rejects(
      getCreativeWorkshopProject('cwp_ffffffffffff'),
      (error) => error.statusCode === 404 && /Unknown creative workshop project/.test(error.message),
    );
    await assert.rejects(
      getCreativeWorkshopProject('prj_0123456789ab'),
      (error) => error.statusCode === 400 && /Invalid projectId/.test(error.message),
    );
  });
});

// ── 3. 失败与损坏 ────────────────────────────────────────────────────────────

describe('creative-workshop projects: 失败路径', () => {
  test('空名称 / 纯空白 / 非字符串一律 400，且不落盘', async () => {
    resetStore();
    for (const name of ['', '   ', '\n\t', null, undefined, 42, {}]) {
      await assert.rejects(
        createCreativeWorkshopProject({ name }),
        (error) => error.statusCode === 400 && /name is required/.test(error.message),
        `应拒绝名称：${JSON.stringify(name)}`,
      );
    }
    assert.equal(existsSync(STORE_PATH), false, '被拒绝的创建不得产生存储文件');
    assert.deepEqual(await listCreativeWorkshopProjects(), []);
  });

  test('损坏的 JSON：读取与创建都 500，原文件字节不变', async () => {
    resetStore();
    const corrupted = '{ "schemaVersion": 1, "projects": [';
    writeStoreRaw(corrupted);

    await assert.rejects(
      listCreativeWorkshopProjects(),
      (error) => error.statusCode === 500 && /is corrupted/.test(error.message),
    );
    await assert.rejects(
      createCreativeWorkshopProject({ name: '别覆盖我' }),
      (error) => error.statusCode === 500 && /is corrupted/.test(error.message),
    );
    assert.equal(readStoreRaw(), corrupted, '损坏数据绝不能被空表或新记录覆盖');
  });

  test('结构不合法（schema 版本 / projects 非数组 / 记录非法 / ID 重复）同样按损坏处理', async () => {
    const cases = [
      { label: '根不是对象', doc: '[]' },
      { label: 'schemaVersion 不支持', doc: JSON.stringify({ schemaVersion: 2, projects: [] }) },
      { label: 'projects 非数组', doc: JSON.stringify({ schemaVersion: 1, projects: {} }) },
      {
        label: '记录缺名称',
        doc: JSON.stringify({ schemaVersion: 1, projects: [{ id: 'cwp_0123456789ab', name: '' }] }),
      },
      {
        label: '记录 ID 非法',
        doc: JSON.stringify({ schemaVersion: 1, projects: [{ id: 'prj_0123456789ab', name: 'x' }] }),
      },
      {
        label: 'ID 重复',
        doc: JSON.stringify({
          schemaVersion: 1,
          projects: [
            { id: 'cwp_0123456789ab', name: 'a' },
            { id: 'cwp_0123456789ab', name: 'b' },
          ],
        }),
      },
    ];

    for (const { label, doc } of cases) {
      resetStore();
      writeStoreRaw(doc);
      await assert.rejects(
        listCreativeWorkshopProjects(),
        (error) => error.statusCode === 500 && /is corrupted/.test(error.message),
        label,
      );
      assert.equal(readStoreRaw(), doc, `${label}：原文件必须保持不变`);
    }
  });

  test('前向兼容：未知字段在读写后原样保留', async () => {
    resetStore();
    const extra = {
      id: 'cwp_0123456789ab',
      name: '旧版本写的项目',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      futureField: { color: 'red' },
    };
    writeStoreRaw(JSON.stringify({ schemaVersion: 1, projects: [extra], extraTopLevel: true }));

    const created = await createCreativeWorkshopProject({ name: '新项目' });
    const doc = JSON.parse(readStoreRaw());
    assert.equal(doc.extraTopLevel, true, '表级未知字段同样不得被洗掉');
    assert.deepEqual(doc.projects[0], extra, '已有记录不得被洗掉未知字段');
    assert.equal(doc.projects[1].id, created.id);
  });
});

// ── 4. 存储失败保护 ──────────────────────────────────────────────────────────

describe('creative-workshop projects: 写失败不丢原表', () => {
  /** 本模块只写这两个名字：正式表 + `<store>.<pid>-<hex>.tmp`。 */
  const TMP_PATTERN = /\.tmp$/;

  function tmpFiles() {
    const dir = dirname(STORE_PATH);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => TMP_PATTERN.test(name));
  }

  /**
   * 定向注入 replace 失败：只替换 fs.promises.rename 一次，同时记录所有
   * unlink 目标，用来证明恢复路径没有碰正式表。
   */
  async function withRenameRejection(code, task) {
    const renameCalls = [];
    const unlinkTargets = [];
    const realRename = fsPromises.rename;
    const realUnlink = fsPromises.unlink;
    fsPromises.rename = async (from, to) => {
      renameCalls.push({ from, to });
      const error = new Error(`${code}: injected rename rejection`);
      error.code = code;
      throw error;
    };
    fsPromises.unlink = async (target) => {
      unlinkTargets.push(target);
      return realUnlink(target);
    };
    try {
      return await task({ renameCalls, unlinkTargets });
    } finally {
      fsPromises.rename = realRename;
      fsPromises.unlink = realUnlink;
    }
  }

  for (const code of ['EPERM', 'EACCES', 'ENOSPC']) {
    test(`${code}：原错误原样传播，原表字节不变，只清本次临时文件`, async () => {
      resetStore();
      const existing = await createCreativeWorkshopProject({ name: '已有项目' });
      const originalBytes = readStoreRaw();
      assert.deepEqual(tmpFiles(), []);

      await withRenameRejection(code, async ({ renameCalls, unlinkTargets }) => {
        await assert.rejects(
          createCreativeWorkshopProject({ name: '不该落盘' }),
          (error) => {
            assert.equal(error.code, code, '必须传播原始错误码');
            assert.match(error.message, new RegExp(code), '必须是注入的那条错误');
            return true;
          },
        );
        assert.equal(renameCalls.length, 1, `${code} 下只做一次替换尝试，不得先删表再重试`);
        assert.equal(renameCalls[0].to, STORE_PATH, '替换目标是正式表');
        assert.ok(
          !unlinkTargets.includes(STORE_PATH),
          `${code} 下恢复路径绝不删除正式表，实际 unlink：${JSON.stringify(unlinkTargets)}`,
        );
        assert.equal(unlinkTargets.length, 1, '只清本次临时文件');
        assert.match(unlinkTargets[0], TMP_PATTERN);
      });

      assert.equal(readStoreRaw(), originalBytes, '正式表字节必须完全不变');
      assert.deepEqual(tmpFiles(), [], '临时文件不得遗留');
      assert.deepEqual(await listCreativeWorkshopProjects(), [existing], '原项目仍可读');
    });
  }

  test('解除注入后可以继续创建：新项目追加在原项目之后', async () => {
    resetStore();
    const first = await createCreativeWorkshopProject({ name: '先有的' });

    await withRenameRejection('EPERM', async () => {
      await assert.rejects(createCreativeWorkshopProject({ name: '失败的那次' }));
    });
    assert.deepEqual(tmpFiles(), []);

    const second = await createCreativeWorkshopProject({ name: '解除后新建' });
    assert.notEqual(second.id, first.id);
    assert.deepEqual(
      (await listCreativeWorkshopProjects()).map((project) => project.name),
      ['先有的', '解除后新建'],
      '失败那次没有留下半条记录，成功的创建照常追加',
    );
    assert.deepEqual(tmpFiles(), [], '成功路径自己清理临时文件');
    assert.deepEqual(await getCreativeWorkshopProject(first.id), first);
  });

  test('无原表时首次创建失败：不留空表，也不留临时文件', async () => {
    resetStore();
    await withRenameRejection('EPERM', async ({ unlinkTargets }) => {
      await assert.rejects(
        createCreativeWorkshopProject({ name: '第一次就失败' }),
        (error) => error.code === 'EPERM',
      );
      assert.ok(!unlinkTargets.includes(STORE_PATH));
    });
    assert.equal(existsSync(STORE_PATH), false, '失败的首次创建不得产出存储文件');
    assert.deepEqual(tmpFiles(), []);
    assert.deepEqual(await listCreativeWorkshopProjects(), []);
  });
});

// ── 5. 并发 ──────────────────────────────────────────────────────────────────

describe('creative-workshop projects: 并发创建', () => {
  test('并发创建不吞记录：ID 全唯一，磁盘与列表一致', async () => {
    resetStore();
    const names = Array.from({ length: 8 }, (_, index) => `并发项目-${index}`);
    const created = await Promise.all(names.map((name) => createCreativeWorkshopProject({ name })));

    const ids = created.map((project) => project.id);
    assert.equal(new Set(ids).size, names.length, '并发创建不得拿到重复 ID');

    const listed = await listCreativeWorkshopProjects();
    assert.equal(listed.length, names.length, '并发写不得互相覆盖');
    assert.deepEqual(new Set(listed.map((project) => project.name)), new Set(names));
    assert.deepEqual(new Set(listed.map((project) => project.id)), new Set(ids));

    const doc = JSON.parse(readStoreRaw());
    assert.deepEqual(new Set(doc.projects.map((project) => project.id)), new Set(ids));
  });

  test('并发读与写互不破坏：读到的始终是完整表', async () => {
    resetStore();
    await createCreativeWorkshopProject({ name: '基线' });
    const writers = Array.from({ length: 6 }, (_, index) => createCreativeWorkshopProject({ name: `写-${index}` }));
    const readers = Array.from({ length: 6 }, () => listCreativeWorkshopProjects());

    const results = await Promise.all([...writers, ...readers]);
    const readSizes = results.filter(Array.isArray).map((table) => table.length);
    assert.equal(readSizes.length, 6);
    for (const size of readSizes) {
      assert.ok(size >= 1 && size <= 7, `每次读到的都是完整表，实际 ${size}`);
    }
    assert.equal((await listCreativeWorkshopProjects()).length, 7);
  });
});

// ── 6. 注册到服务 ────────────────────────────────────────────────────────────

describe('creative-workshop projects: 路由注册', () => {
  function createFakeApp() {
    const routes = [];
    const app = {
      get(path, ...handlers) { routes.push({ method: 'get', path, handlers }); },
      post(path, ...handlers) { routes.push({ method: 'post', path, handlers }); },
    };
    const express = { json: () => ({ jsonParser: true }) };
    return { app, express, routes };
  }

  function handlerOf(routes, method, path) {
    const route = routes.find((item) => item.method === method && item.path === path);
    assert.ok(route, `未注册 ${method.toUpperCase()} ${path}`);
    return route.handlers[route.handlers.length - 1];
  }

  function createFakeRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
  }

  test('项目读写端点挂在 /protoclaw/creative_workshop/*，写入口带 json 解析', () => {
    const { app, express, routes } = createFakeApp();
    setupCreativeWorkshopProjectRoutes(app, express);

    assert.deepEqual(
      routes.map((route) => `${route.method} ${route.path}`).sort(),
      [
        'get /protoclaw/creative_workshop/project',
        'get /protoclaw/creative_workshop/projects',
        'post /protoclaw/creative_workshop/project_create',
        'post /protoclaw/creative_workshop/project_directory',
      ],
    );
    for (const route of routes.filter((item) => item.method === 'post')) {
      assert.deepEqual(route.handlers[0], { jsonParser: true });
    }
  });

  test('项目目录写入后可读，非法修改保留原值，只有 null 撤销覆盖', async () => {
    resetStore();
    const { app, express, routes } = createFakeApp();
    setupCreativeWorkshopProjectRoutes(app, express);
    const { id } = await createCreativeWorkshopProject({ name: '测试目录' });
    const update = handlerOf(routes, 'post', '/protoclaw/creative_workshop/project_directory');
    const set = async (defaultDirectory) => {
      const res = createFakeRes();
      await update({ body: { projectId: id, defaultDirectory } }, res, (error) => { throw error; });
      return res.body.project;
    };
    assert.equal((await set(DATA_ROOT)).defaultDirectory, DATA_ROOT);
    for (const invalid of [undefined, '', 'relative', STORE_PATH, join(DATA_ROOT, 'missing')]) {
      await assert.rejects(set(invalid), { statusCode: 400 });
    }
    assert.equal((await getCreativeWorkshopProject(id)).defaultDirectory, DATA_ROOT);
    await set(null);
    assert.equal((await getCreativeWorkshopProject(id)).defaultDirectory, undefined);
  });

  test('创建 → 列表 → 按 ID 查询：HTTP 面与存储面一致', async () => {
    resetStore();
    const { app, express, routes } = createFakeApp();
    setupCreativeWorkshopProjectRoutes(app, express);

    const createRes = createFakeRes();
    await handlerOf(routes, 'post', '/protoclaw/creative_workshop/project_create')(
      { body: { name: '从 HTTP 建' } }, createRes, assert.fail,
    );
    assert.equal(createRes.statusCode, 200);
    assert.equal(createRes.body.ok, true);
    assert.equal(createRes.body.project.name, '从 HTTP 建');

    const listRes = createFakeRes();
    await handlerOf(routes, 'get', '/protoclaw/creative_workshop/projects')({}, listRes, assert.fail);
    assert.deepEqual(listRes.body.projects, [createRes.body.project]);

    const getRes = createFakeRes();
    await handlerOf(routes, 'get', '/protoclaw/creative_workshop/project')(
      { query: { projectId: createRes.body.project.id } }, getRes, assert.fail,
    );
    assert.deepEqual(getRes.body, { ok: true, project: createRes.body.project });
  });

  test('HTTP 面错误交给 next（由全局错误处理出 400/404/500）', async () => {
    resetStore();
    const { app, express, routes } = createFakeApp();
    setupCreativeWorkshopProjectRoutes(app, express);

    const forwarded = [];
    const next = (error) => { forwarded.push(error); };

    await handlerOf(routes, 'post', '/protoclaw/creative_workshop/project_create')(
      { body: { name: '   ' } }, createFakeRes(), next,
    );
    assert.equal(forwarded.at(-1).statusCode, 400);

    await handlerOf(routes, 'get', '/protoclaw/creative_workshop/project')({ query: {} }, createFakeRes(), next);
    assert.equal(forwarded.at(-1).statusCode, 400);

    await handlerOf(routes, 'get', '/protoclaw/creative_workshop/project')(
      { query: { projectId: 'cwp_ffffffffffff' } }, createFakeRes(), next,
    );
    assert.equal(forwarded.at(-1).statusCode, 404);
  });
});
