import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs, loadModuleOnce } from './helpers/esm-module-loader.js';

const DOMAIN = 'render-entry';
const MODULE = 'public/src/modules/render-entry-state.js';
// 仍在桥上的键：初值来自 app-core 的注册行，claim 吸收 classic 相的早写。
const BRIDGED = {
  activeFeaturePanel: null,
};
// 纯模块状态：初值写在 owner 模块的声明里，窗口上没有产品桥访问器。
const MODULE_OWNED = {
  currentWorkspaceTab: null,
  shouldAnimateWorkspaceSurface: true,
  lastRenderedWorkspaceHtml: '',
  lastRenderedWorkspaceScrollKey: '',
  workspaceSurfaceScrollSaveRaf: 0,
  _lastRenderedChatSig: '',
  currentWorkspaceArtifactDetail: null,
  currentWorkspaceDocsetDetail: null,
  currentProjectDocsetOpen: false,
  currentProjectRequirementEdit: null,
  currentProjectDocsetPage: 'requirement',
  unitModePreferences: {},
};

async function setup() {
  const cleanup = installBrowserStubs();
  await loadModuleOnce('public/src/modules/kernel-state.js', { installGlobals: false });
  for (const [key, value] of Object.entries(BRIDGED)) window.KernelState.defineKey(DOMAIN, key, value);
  return { cleanup };
}

function cleanupKeys() {
  for (const key of Object.keys(BRIDGED)) delete window[key];
  delete window.KernelState;
}

test('render-entry claim absorbs early bridge values from app-core registration', async () => {
  const { cleanup } = await setup();
  try {
    window.activeFeaturePanel = 'workspace';
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    assert.equal(module.activeFeaturePanel, 'workspace');
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('render-entry module-owning keys keep declared initials and never appear on the bridge', async () => {
  const { cleanup } = await setup();
  try {
    for (const key of Object.keys(MODULE_OWNED)) {
      assert.equal(key in window, false, `${key} 不应再经 defineKey 注册`);
    }
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    assert.equal(module.currentWorkspaceTab, null);
    assert.equal(module.shouldAnimateWorkspaceSurface, true);
    assert.equal(module.lastRenderedWorkspaceHtml, '');
    assert.equal(module.lastRenderedWorkspaceScrollKey, '');
    assert.equal(module.workspaceSurfaceScrollSaveRaf, 0);
    assert.equal(module._lastRenderedChatSig, '');
    assert.equal(module.currentWorkspaceArtifactDetail, null);
    assert.equal(module.currentWorkspaceDocsetDetail, null);
    assert.equal(module.currentProjectDocsetOpen, false);
    assert.equal(module.currentProjectRequirementEdit, null);
    assert.equal(module.currentProjectDocsetPage, 'requirement');
    assert.deepEqual(module.unitModePreferences, {});
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('render-entry bridged key stays live across classic writes', async () => {
  const { cleanup } = await setup();
  try {
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    window.activeFeaturePanel = 'plan';
    assert.equal(module.activeFeaturePanel, 'plan');
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('render-entry module-owning keys read and write through module exports only', async () => {
  const { cleanup } = await setup();
  try {
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });

    const timer = setTimeout(() => {}, 10000);
    try {
      module.setWorkspaceSurfaceScrollSaveRaf(timer);
      assert.strictEqual(module.workspaceSurfaceScrollSaveRaf, timer);

      const detail = { revision: 2 };
      module.setCurrentWorkspaceDocsetDetail(detail);
      assert.strictEqual(module.currentWorkspaceDocsetDetail, detail);

      const preferences = { coder: 'threads' };
      module.setUnitModePreferences(preferences);
      assert.strictEqual(module.unitModePreferences, preferences);

      module.setLastRenderedWorkspaceHtml('<main>ready</main>');
      assert.equal(module.lastRenderedWorkspaceHtml, '<main>ready</main>');

      module.setCurrentWorkspaceTab('assembly');
      assert.equal(module.currentWorkspaceTab, 'assembly');
    } finally {
      clearTimeout(timer);
    }
    // 模块写不会在窗口上造出同名属性：纯模块状态没有镜像面。
    assert.equal('currentWorkspaceTab' in window, false);
    assert.equal('workspaceSurfaceScrollSaveRaf' in window, false);
  } finally {
    cleanupKeys();
    cleanup();
  }
});
