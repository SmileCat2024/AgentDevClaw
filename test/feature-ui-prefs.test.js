/**
 * feature-ui-prefs 测试 — 呈现配置与面板偏好的服务端持久化（ADR-0046 决策 3）
 *
 * 覆盖：
 * 1. sanitize* — sparse 形态校验（非法 panelId / 非法字段剔除，值原样保留）
 * 2. sanitizeLayout — 布局记录校验（openPage / instances / scope / float）
 * 3. readUiPrefs — 文件缺失 / 损坏降级、正常读取（root 注入隔离）
 * 4. 路由 — GET / PUT presentation / PUT panel-prefs / PUT layout 的行为与错误码
 *    （makeHttpApp + 内存 Map IO 注入，不触碰真实用户数据目录）
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import {
  sanitizePresentation,
  sanitizePanelPrefs,
  sanitizeLayout,
  sanitizeDesktopLayout,
  readUiPrefs,
  setupFeatureUiPrefsRoutes,
} from '../server/routes/feature-ui-prefs.js';

const EMPTY_DESKTOP = { order: [], sizes: {}, hidden: [], added: [], widgetState: {} };

// ── 路由测试设施（真实 Express + 随机端口；IO 注入内存 Map） ────────

function makeHttpApp() {
  const app = express();
  const store = new Map(); // agentId -> prefs 对象（测试隔离的"文件系统"）
  setupFeatureUiPrefsRoutes(app, express, {
    readFile: (agentId) => store.get(agentId) || { presentation: {}, panelPrefs: {}, layout: { openPage: null, instances: {} } },
    writeFile: (agentId, prefs) => { store.set(agentId, JSON.parse(JSON.stringify(prefs))); },
  });
  const server = http.createServer(app);
  return {
    app,
    store,
    listen: () => listenHttp(server).then(() => server.address().port),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// （身份校验为路径安全语义，无注册表依赖，无需身份预注册）

// ── sanitize ──────────────────────────────────────────────────────

describe('sanitizePresentation', () => {
  it('保留合法形态（visible 布尔 + order 有限数），剔除未知字段', () => {
    const clean = sanitizePresentation({
      'panel-a': { visible: false, order: 2, rogue: 'x' },
      'panel-b': { visible: true },
      'panel-c': { order: 0 },
    });
    assert.deepEqual(clean, {
      'panel-a': { visible: false, order: 2 },
      'panel-b': { visible: true },
      'panel-c': { order: 0 },
    });
  });

  it('剔除非法条目：空/含分隔符 panelId、非对象项、全空字段', () => {
    const clean = sanitizePresentation({
      '': { visible: false },
      'a/b': { visible: false },
      'ok-panel': 'not-an-object',
      'hollow': { visible: 'yes', order: '3' },
    });
    assert.deepEqual(clean, {});
  });

  it('非对象输入返回空对象', () => {
    assert.deepEqual(sanitizePresentation(null), {});
    assert.deepEqual(sanitizePresentation([]), {});
    assert.deepEqual(sanitizePresentation('x'), {});
  });
});

describe('sanitizePanelPrefs', () => {
  it('键原样保留任意 JSON 值（含嵌套对象与 null）', () => {
    const clean = sanitizePanelPrefs({
      'panel-a': { pageSize: 20, view: { mode: 'grid' }, note: null },
    });
    assert.deepEqual(clean, { 'panel-a': { pageSize: 20, view: { mode: 'grid' }, note: null } });
  });

  it('剔除非法 panelId 与非法键', () => {
    const clean = sanitizePanelPrefs({
      '': { a: 1 },
      'p/q': { a: 1 },
      'panel-a': { '': 1, 'k/l': 2, ok: 3 },
    });
    assert.deepEqual(clean, { 'panel-a': { ok: 3 } });
  });
});

// ── sanitizeLayout（ADR-0060 决策 6 的布局记录） ──────────────────

describe('sanitizeLayout', () => {
  it('保留合法形态：openPage、instances（panelId/scope/float），旧 address 字段被丢弃', () => {
    const clean = sanitizeLayout({
      openPage: { page: 'thread:ph:t1', panel: 'files' },
      instances: {
        'files@ws:ph': {
          panelId: 'files',
          scope: { level: 'workspace', agentId: 'ph' },
          float: { component: 'cat', left: 120.5, top: 80 },
          address: { type: 'open-file', target: { path: 'a.txt' } },
        },
        'files@thread:ph:t1': {
          panelId: 'files',
          scope: { level: 'conversation', agentId: 'ph', threadId: 't1', sessionId: 's1' },
        },
      },
    });
    assert.deepEqual(clean, {
      openPage: { page: 'thread:ph:t1', panel: 'files' },
      instances: {
        'files@ws:ph': {
          panelId: 'files',
          scope: { level: 'workspace', agentId: 'ph' },
          float: { component: 'cat', left: 120.5, top: 80 },
        },
        'files@thread:ph:t1': {
          panelId: 'files',
          scope: { level: 'conversation', agentId: 'ph', threadId: 't1', sessionId: 's1' },
        },
      },
    });
    assert.equal('address' in clean.instances['files@ws:ph'], false, 'address 通道已移除，旧字段被丢弃');
  });

  it('openPage：合法 page 与合法 panel 保留；panel 非法或缺失置 null', () => {
    assert.deepEqual(sanitizeLayout({ openPage: { page: 'thread:ph:t1', panel: 'files' } }).openPage,
      { page: 'thread:ph:t1', panel: 'files' });
    assert.deepEqual(sanitizeLayout({ openPage: { page: 'ws:ph', panel: null } }).openPage,
      { page: 'ws:ph', panel: null });
    assert.deepEqual(sanitizeLayout({ openPage: { page: 'ws:ph' } }).openPage, { page: 'ws:ph', panel: null });
    assert.deepEqual(sanitizeLayout({ openPage: { page: 'ws:ph', panel: 'a/b' } }).openPage,
      { page: 'ws:ph', panel: null });
    assert.deepEqual(sanitizeLayout({ openPage: { page: 'ws:ph', panel: '' } }).openPage,
      { page: 'ws:ph', panel: null });
  });

  it('openPage：page 非字符串 / 空 / 含分隔符 / 超长 → 整条丢弃为 null', () => {
    assert.equal(sanitizeLayout({ openPage: { page: '', panel: 'files' } }).openPage, null);
    assert.equal(sanitizeLayout({ openPage: { page: '   ', panel: 'files' } }).openPage, null);
    assert.equal(sanitizeLayout({ openPage: { page: 'ws/../../evil', panel: 'files' } }).openPage, null);
    assert.equal(sanitizeLayout({ openPage: { page: 42, panel: 'files' } }).openPage, null);
    assert.equal(sanitizeLayout({ openPage: { page: 'x'.repeat(257), panel: 'files' } }).openPage, null);
    assert.equal(sanitizeLayout({ openPage: 'ws:ph' }).openPage, null);
    assert.equal(sanitizeLayout({ openPage: [] }).openPage, null);
  });

  it('合法 page 的最大长度压线保留', () => {
    const page = 'p'.repeat(256);
    assert.deepEqual(sanitizeLayout({ openPage: { page, panel: null } }).openPage, { page, panel: null });
  });

  it('旧字段 activePanel 被丢弃，不折算成 openPage（ADR-0067）', () => {
    assert.equal(sanitizeLayout({ activePanel: 'files', instances: {} }).openPage, null);
  });

  it('非法条目整条丢弃：坏键、坏 panelId、坏 scope（level 白名单 / 缺 agentId）', () => {
    const clean = sanitizeLayout({
      openPage: { page: 'a/b', panel: 'files' },
      instances: {
        'bad/key': { panelId: 'p', scope: { level: 'workspace', agentId: 'ph' } },
        'ok-key': { panelId: 'p/q', scope: { level: 'workspace', agentId: 'ph' } },
        'ok-key2': { panelId: 'p', scope: { level: 'global', agentId: 'ph' } },
        'ok-key3': { panelId: 'p', scope: { level: 'workspace', agentId: '' } },
        'ok-key4': { panelId: 'p', scope: null },
        'ok-key5': 'not-an-object',
      },
    });
    assert.deepEqual(clean, { openPage: null, instances: {} });
  });

  it('非法 float 剔除 float 保留条目；left/top 必须是有限数', () => {
    const clean = sanitizeLayout({
      openPage: { page: 'ws:ph', panel: 'p' },
      instances: {
        'k1': { panelId: 'p', scope: { level: 'workspace', agentId: 'ph' }, float: { component: 'c', left: 'x', top: 1 } },
        'k2': { panelId: 'p', scope: { level: 'workspace', agentId: 'ph' }, float: { component: 'c/x', left: 1, top: 2 } },
        'k3': { panelId: 'p', scope: { level: 'workspace', agentId: 'ph' }, float: { component: 'c', left: Number.NaN, top: 2 } },
        'k4': { panelId: 'p', scope: { level: 'workspace', agentId: 'ph' }, float: { component: 'c', left: 1.25, top: 2.5 } },
      },
    });
    assert.equal(clean.instances.k1.float, undefined);
    assert.equal(clean.instances.k2.float, undefined);
    assert.equal(clean.instances.k3.float, undefined);
    assert.deepEqual(clean.instances.k4.float, { component: 'c', left: 1.25, top: 2.5 });
  });

  it('损坏与非对象输入按空处理；条目数超上限截断', () => {
    assert.deepEqual(sanitizeLayout(null), { openPage: null, instances: {} });
    assert.deepEqual(sanitizeLayout('x'), { openPage: null, instances: {} });
    assert.deepEqual(sanitizeLayout([]), { openPage: null, instances: {} });
    const many = {};
    for (let i = 0; i < 210; i++) {
      many[`k${i}`] = { panelId: 'p', scope: { level: 'workspace', agentId: 'ph' } };
    }
    const clean = sanitizeLayout({ openPage: null, instances: many });
    assert.equal(Object.keys(clean.instances).length <= 200, true);
  });
});

describe('sanitizeDesktopLayout（首页桌面布局节，ADR-0043）', () => {
  it('非法形态按空处理；id 去重且不含路径分隔符；尺寸只认列×行六档（旧命名档换算成新名）；added 同 hidden 规则；widgetState 过大整条丢弃', () => {
    assert.deepEqual(sanitizeDesktopLayout(null), EMPTY_DESKTOP);
    assert.deepEqual(sanitizeDesktopLayout('junk'), EMPTY_DESKTOP);
    const clean = sanitizeDesktopLayout({
      order: ['claw.apps', 'claw.apps', 'bad/id', '', 'memo.reminders'],
      sizes: { 'claw.apps': '4x1', 'claw.usage': '3x2', 'memo.reminders': 'xl', 'x/y': '1x1', 'qqbot.lines': 'md' },
      hidden: ['claw.usage', 'claw.usage'],
      added: ['qqbot.line-tiles', 'qqbot.line-tiles', 'bad/id'],
      widgetState: {
        'claw.apps': { order: ['memo', 'coder'] },
        'memo.reminders': 'x'.repeat(20 * 1024),
        bad: undefined,
      },
    });
    assert.deepEqual(clean, {
      order: ['claw.apps', 'memo.reminders'],
      sizes: { 'claw.apps': '4x1', 'claw.usage': '3x2', 'qqbot.lines': '2x1' },
      hidden: ['claw.usage'],
      added: ['qqbot.line-tiles'],
      widgetState: { 'claw.apps': { order: ['memo', 'coder'] } },
    });
  });
});

// ── readUiPrefs（真实文件路径经 root 注入隔离） ────────────────────

describe('readUiPrefs', () => {
  it('文件缺失返回空形态且不带 desktop 节（没有自定义过，前端套系统默认布局）；正常文件读取后 sanitize（含 layout 节）', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const root = mkdtempSync(join(tmpdir(), 'ui-prefs-test-'));
    try {
      const missing = readUiPrefs('nobody', { root });
      assert.deepEqual(missing, { presentation: {}, panelPrefs: {}, layout: { openPage: null, instances: {} } });
      assert.equal('desktop' in missing, false, 'desktop 节缺席时不补空布局');
      const dir = join(root, 'workspaces', 'nobody', 'feature-config');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'ui-prefs.json'), JSON.stringify({
        presentation: { p: { visible: false, order: 1 } },
        panelPrefs: { p: { pageSize: 10 } },
        layout: { openPage: { page: 'ws:nobody', panel: 'files' }, instances: { 'files@ws:nobody': { panelId: 'files', scope: { level: 'workspace', agentId: 'nobody' } } } },
        desktop: { order: ['claw.apps', 'memo.reminders'], sizes: { 'claw.apps': 'wide' }, hidden: [], added: ['qqbot.line-tiles'], widgetState: { 'claw.apps': { order: ['memo', 'coder'] } } },
      }));
      assert.deepEqual(readUiPrefs('nobody', { root }), {
        presentation: { p: { visible: false, order: 1 } },
        panelPrefs: { p: { pageSize: 10 } },
        layout: {
          openPage: { page: 'ws:nobody', panel: 'files' },
          instances: { 'files@ws:nobody': { panelId: 'files', scope: { level: 'workspace', agentId: 'nobody' } } },
        },
        // 文件里的旧命名档 'wide' 读入即换算成列×行
        desktop: { order: ['claw.apps', 'memo.reminders'], sizes: { 'claw.apps': '4x1' }, hidden: [], added: ['qqbot.line-tiles'], widgetState: { 'claw.apps': { order: ['memo', 'coder'] } } },
      });
    } finally {
      const { rmSync } = await import('fs');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('损坏 JSON 降级为空形态（偏好数据不阻塞渲染）', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const root = mkdtempSync(join(tmpdir(), 'ui-prefs-test-'));
    try {
      const dir = join(root, 'workspaces', 'broken', 'feature-config');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'ui-prefs.json'), '{not-json');
      const broken = readUiPrefs('broken', { root });
      assert.deepEqual(broken, { presentation: {}, panelPrefs: {}, layout: { openPage: null, instances: {} } });
      assert.equal('desktop' in broken, false);
      // desktop 节存在但不是对象：视同没有，不返回该键
      writeFileSync(join(dir, 'ui-prefs.json'), JSON.stringify({ desktop: 'junk' }));
      assert.equal('desktop' in readUiPrefs('broken', { root }), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── 路由（真实 HTTP） ─────────────────────────────────────────────

describe('feature-ui-prefs routes', () => {
  it('GET 返回该空间的 prefs；任意可聚焦工作空间身份可用，危险字符 400', async () => {
    const httpApp = makeHttpApp();
    try {
      const port = await httpApp.listen();

      const okRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=home`);
      assert.equal(okRes.status, 200);
      assert.deepEqual((await okRes.json()).prefs, { presentation: {}, panelPrefs: {}, layout: { openPage: null, instances: {} } });

      const badRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=../evil`);
      assert.equal(badRes.status, 400);
      const badRes2 = await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=a%2Fb`);
      assert.equal(badRes2.status, 400);
    } finally {
      await httpApp.close();
    }
  });

  it('PUT presentation 整块覆写且 sanitize 生效；GET 读回同值', async () => {
    const httpApp = makeHttpApp();
    try {
      const port = await httpApp.listen();
      const putRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: 'ui-prefs-test',
          presentation: { 'panel-a': { visible: false, order: 1, junk: 1 }, 'bad/id': { visible: false } },
        }),
      });
      assert.equal(putRes.status, 200);
      assert.deepEqual((await putRes.json()).presentation, { 'panel-a': { visible: false, order: 1 } });

      const getRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=ui-prefs-test`);
      assert.deepEqual((await getRes.json()).prefs.presentation, { 'panel-a': { visible: false, order: 1 } });
    } finally {
      await httpApp.close();
    }
  });

  it('PUT presentation 覆写保留同文件的面板偏好（两份数据互不覆盖）', async () => {
    const httpApp = makeHttpApp();
    try {
      const port = await httpApp.listen();
      await fetch(`http://127.0.0.1:${port}/api/feature-ui/panel-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'ui-prefs-test', panelId: 'panel-a', prefs: { pageSize: 30 } }),
      });
      await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'ui-prefs-test', presentation: { 'panel-a': { visible: false } } }),
      });
      const prefs = (await (await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=ui-prefs-test`)).json()).prefs;
      assert.deepEqual(prefs, {
        presentation: { 'panel-a': { visible: false } },
        panelPrefs: { 'panel-a': { pageSize: 30 } },
        layout: { openPage: null, instances: {} },
      });
    } finally {
      await httpApp.close();
    }
  });

  it('PUT layout 整节覆写且 sanitize 生效；保留 presentation 与 panelPrefs；非法身份 400', async () => {
    const httpApp = makeHttpApp();
    try {
      const port = await httpApp.listen();
      // 先放一节 presentation，验证 layout 覆写不丢相邻节
      await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'layout-test', presentation: { 'panel-a': { visible: true } } }),
      });
      const putRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: 'layout-test',
          layout: {
            openPage: { page: 'ws:layout-test', panel: 'files' },
            instances: {
              'files@ws:layout-test': {
                panelId: 'files',
                scope: { level: 'workspace', agentId: 'layout-test' },
                float: { component: 'cat', left: 10, top: 20 },
              },
              'bad/key': { panelId: 'x', scope: { level: 'workspace', agentId: 'layout-test' } },
            },
          },
        }),
      });
      assert.equal(putRes.status, 200);
      const layout = (await putRes.json()).layout;
      assert.deepEqual(layout.openPage, { page: 'ws:layout-test', panel: 'files' });
      assert.deepEqual(Object.keys(layout.instances), ['files@ws:layout-test']);

      const prefs = (await (await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=layout-test`)).json()).prefs;
      assert.deepEqual(prefs.presentation, { 'panel-a': { visible: true } });
      assert.deepEqual(prefs.layout.openPage, { page: 'ws:layout-test', panel: 'files' });

      const badRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: '../evil', layout: { openPage: null, instances: {} } }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await httpApp.close();
    }
  });

  it('PUT desktop-layout 整节覆写并回读；相邻 layout 节覆写不抹掉它；危险身份 400', async () => {
    const httpApp = makeHttpApp();
    try {
      const port = await httpApp.listen();
      const put = (agentId, desktop) => fetch(`http://127.0.0.1:${port}/api/feature-ui/desktop-layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId, desktop }),
      });
      const okRes = await put('desktop-test', {
        order: ['claw.apps', 'claw.usage', 'claw.usage'],
        sizes: { 'claw.apps': '4x1', 'claw.usage': 'huge' },
        hidden: ['memo.reminders'],
        added: ['qqbot.line-tiles', 'qqbot.line-tiles'],
        widgetState: { 'claw.apps': { order: ['coder', 'memo'] } },
      });
      assert.equal(okRes.status, 200);
      assert.deepEqual((await okRes.json()).desktop, {
        order: ['claw.apps', 'claw.usage'],
        sizes: { 'claw.apps': '4x1' },
        hidden: ['memo.reminders'],
        added: ['qqbot.line-tiles'],
        widgetState: { 'claw.apps': { order: ['coder', 'memo'] } },
      });
      // 另一节的编排层整节覆写：desktop 节必须原样保留
      const layoutRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/layout`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'desktop-test', layout: { openPage: null, instances: {} } }),
      });
      assert.equal(layoutRes.status, 200);
      const prefs = (await (await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=desktop-test`)).json()).prefs;
      assert.deepEqual(prefs.desktop.order, ['claw.apps', 'claw.usage']);
      assert.deepEqual(prefs.layout, { openPage: null, instances: {} });
      assert.equal((await put('../evil', EMPTY_DESKTOP)).status, 400);
    } finally {
      await httpApp.close();
    }
  });

  it('PUT panel-prefs 按 panelId 覆写；空 prefs 删除该条目；非法 panelId 400', async () => {
    const httpApp = makeHttpApp();
    try {
      const port = await httpApp.listen();
      await fetch(`http://127.0.0.1:${port}/api/feature-ui/panel-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'ui-prefs-test', panelId: 'panel-a', prefs: { pageSize: 30, junk: undefined } }),
      });

      const badRes = await fetch(`http://127.0.0.1:${port}/api/feature-ui/panel-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'ui-prefs-test', panelId: 'a/b', prefs: { x: 1 } }),
      });
      assert.equal(badRes.status, 400);

      // 空对象 = 清空该面板偏好
      await fetch(`http://127.0.0.1:${port}/api/feature-ui/panel-prefs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'ui-prefs-test', panelId: 'panel-a', prefs: {} }),
      });
      const prefs = (await (await fetch(`http://127.0.0.1:${port}/api/feature-ui/ui-prefs?agentId=ui-prefs-test`)).json()).prefs;
      assert.deepEqual(prefs.panelPrefs, {});
    } finally {
      await httpApp.close();
    }
  });
});
