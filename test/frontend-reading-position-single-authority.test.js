/**
 * 守卫测试：阅读位置只有一份记录，且只由视口模块持有（ADR-0064 实施注记）。
 *
 * 这些断言把「不变量」变成机器检查，防止后续改动把阅读位置重新分摊回视图缓存、
 * 或者重新引入一条并行的像素传递通道：
 *
 *   1. 视图缓存条目只承载会话正文（不含 followLatest / scrollAnchor / scrollTop），
 *      其宿主工厂也不暴露视口成员。
 *   2. 生产代码里不存在像素传递槽与编排域里的阅读位置槽
 *      （setPendingChatScrollRestore / consumePendingChatScrollRestore /
 *      _restoredScrollTop / restoredScrollTop），渲染端也不再把容器当前位置当作
 *      恢复值的兜底。
 *   3. chat-viewport 不再导出被撤除的旧锚点族对外接口；导航只用「离开提交、
 *      到达恢复」两个动作。
 *
 * 只读源码与真实模块导出面，不驱动 DOM。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { createRuntimeViewCache } from '../public/src/modules/runtime-view-cache.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'public', 'src');

function listJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function readSource(relativePath) {
  return readFileSync(path.join(SRC, relativePath), 'utf8');
}

/** 生产源码（public/src 全量）里是否出现某个标识符。 */
function sourceUses(identifier) {
  const pattern = new RegExp(`\\b${identifier}\\b`);
  return listJsFiles(SRC)
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(ROOT, file));
}

test('the view cache entry carries the session body only', () => {
  const cache = new Map();
  const saved = [];
  const host = {
    cache,
    capacity: 4,
    contextKey: () => 'host:h|session:a',
    readView: () => ({ messages: [{ role: 'user', content: 'a' }], inputRequests: [],
      toolRenderConfigs: {}, toolNames: {}, hookInspector: null, overview: null, todoPlan: null,
      sessionMeta: null, connected: true }),
    signatures: () => ({ hookInspector: '', overview: '', todo: undefined }),
    todoSignature: undefined,
    emptyTodo: () => null,
    activeCollapseContext: () => null,
    activateCollapse: () => {},
    forgetContext: () => {},
    normalizeIdentity: (identity) => identity,
    patch: (patch) => saved.push(patch),
    updatePlanBadge: () => {},
  };
  const viewCache = createRuntimeViewCache(host);
  viewCache.saveCurrentRuntimeToCache('rt', 'host:h|session:a');
  const entry = cache.get('host:h|session:a');
  assert.equal(entry.followLatest, undefined, 'follow mode is not cached');
  assert.equal(entry.scrollAnchor, undefined, 'the reading anchor is not cached');
  assert.equal(entry.scrollTop, undefined, 'a pixel position is not cached');

  viewCache.restoreRuntimeFromCache('rt', 'host:h|session:a');
  const patch = saved.at(-1);
  assert.equal(patch.messages.length, 1, 'the body is restored');
  for (const key of ['followLatest', 'scrollAnchor', 'scrollTop', 'anchor', 'restoredScrollTop']) {
    assert.equal(patch[key], undefined, `restore must not drive the viewport (${key})`);
  }
});

test('the view-cache host factory exposes no viewport members', () => {
  const source = readSource('app-core.js');
  const block = /function createRuntimeViewCacheHost\(\) \{[\s\S]*?\n\}/.exec(source);
  assert.ok(block, 'createRuntimeViewCacheHost must exist');
  const body = block[0];
  for (const member of ['followLatest', 'setFollowLatest', 'captureAnchor', 'scrollTop',
    'setRestoredScrollTop', 'restoreAnchor']) {
    assert.ok(!new RegExp(`\\b${member}\\b`).test(body),
      `createRuntimeViewCacheHost must not expose ${member}`);
  }
});

test('production code has no pixel channel and no orchestration reading-position slot', () => {
  for (const identifier of ['setPendingChatScrollRestore', 'consumePendingChatScrollRestore',
    '_restoredScrollTop', 'restoredScrollTop']) {
    assert.deepEqual(sourceUses(identifier), [], `${identifier} must be gone from public/src`);
  }
});

test('the renderer never falls back to the live collection position for a restore value', () => {
  const source = readSource('modules/chat-renderer.js');
  assert.ok(!source.includes('?? container.scrollTop'),
    'chat-renderer.js must not treat container.scrollTop as a restore value');
  assert.ok(!source.includes('legacyScrollTop'), 'the legacy pixel variable is removed');
});

test('chat-viewport no longer exports the retired anchor-store interface', () => {
  // chat-viewport 求值即触达 window，Node 里无法 import：断言文件自身的导出清单
  // （`export { … }` 块）与已注册的桥键集合，效果等价且不依赖浏览器环境。
  const source = readSource('modules/chat-viewport.js');
  const exportBlock = /export \{[^}]*\}/.exec(source);
  assert.ok(exportBlock, 'chat-viewport must have an explicit export block');
  for (const name of ['rememberChatViewportAnchorForContext', 'getRememberedChatViewportAnchorForContext',
    'forgetChatViewportAnchorForContext', 'setPendingChatScrollRestore', 'consumePendingChatScrollRestore']) {
    assert.ok(!exportBlock[0].includes(name), `${name} must not be exported`);
    assert.ok(!source.includes(`defineKey('chat-viewport', '${name}'`),
      `${name} must not be registered as a bridge key`);
  }
  // 两个导航动作是本模块的对外面（`export function` 声明即可）。
  for (const name of ['commitChatReadingPosition', 'openChatReadingPosition']) {
    assert.ok(source.includes(`export function ${name}(`),
      `${name} is the only navigation surface`);
  }
});

test('the navigation host wires exactly the two reading-position actions', () => {
  const source = readSource('app-main.js');
  const block = /function createRuntimeSwitchHost\(\) \{[\s\S]*?\n\}/.exec(source);
  assert.ok(block, 'createRuntimeSwitchHost must exist');
  assert.ok(block[0].includes('commitReadingPosition: () => window.commitChatReadingPosition()'));
  assert.ok(block[0].includes('openReadingPosition: (sessionId) => window.openChatReadingPosition(sessionId)'));
  assert.ok(!block[0].includes('setPendingScroll'), 'no pixel restore slot on the host');
});
