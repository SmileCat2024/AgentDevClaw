/**
 * sidebar-layout.js — 用户自有的侧栏布局（classic → ESM，P4 T2 批次）。
 *
 * 职责不变：布局投影、拖拽/键盘整理、持久化到
 * `/protoclaw/workspace_settings/sidebar_layout`。
 *
 * 迁移要点（R4 审计）：
 *   - 顶层语句只有状态初始化、`const root = document.getElementById('agent-list')`
 *     与事件注册。classic 相（解析末尾）与模块相（DOMContentLoaded 前）之间
 *     DOM 都已解析完毕，指针/键盘/窗口事件的监听对象与语义完全相同；用户不可
 *     能在这两个相位之间产生交互（浏览器事件循环尚未处理输入）。
 *   - `root` 的 DOM 引用改为在本模块求值期查询（等价重建）；dom-refs 域落地后
 *     改为 import。
 *   - 对外 API 仍是 `window.ClawSidebarLayout`（sidebar-render / 诊断面消费），
 *     经 KernelState 桥键注册，不自造 `window.X = ...`。
 *   - 列表落 DOM 走 sidebar-reconcile 的行级复用：条目按身份对齐，标记没变的
 *     行保留原节点；整理把手等渲染后才加的属性经 `prepareRow` 同样加到新行上。
 */
import { reconcileSidebarRows } from './sidebar-reconcile.js';

const folderIds = ['prebuilt-group', 'tool-group'];
const groupKeys = ['prebuilt', 'tool'];
const endpoint = '/protoclaw/workspace_settings/sidebar_layout';
let layout = null;
let loaded = false;
let loading = null;
let saving = false;
let gesture = null;
let suppressClickUntil = 0;
const root = document.getElementById('agent-list');
const clone = value => JSON.parse(JSON.stringify(value));
const zh = () => window.currentLanguage === 'zh';

function project(groups, saved = layout) {
  const next = saved ? clone(saved) : {
    version: 1,
    order: folderIds.map(id => `folder:${id}`),
    folders: folderIds.map(id => ({ id, apps: [], collapsed: false })),
    externalCollapsed: false,
  };
  const known = new Set(next.order.filter(id => id.startsWith('app:')).map(id => id.slice(4)));
  next.folders.forEach(folder => folder.apps.forEach(id => known.add(id)));
  groupKeys.forEach((key, index) => {
    for (const agent of groups[key] || []) {
      if (known.has(agent.id)) continue;
      next.folders.find(folder => folder.id === folderIds[index]).apps.push(agent.id);
      known.add(agent.id);
    }
  });
  return next;
}

function moved(value, source, target) {
  const next = clone(value);
  if (source.startsWith('folder:') && target.folderId) return next;
  if (source === target.before) return next;
  next.order = next.order.filter(id => id !== source);
  if (source.startsWith('app:')) {
    next.folders.forEach(folder => { folder.apps = folder.apps.filter(id => `app:${id}` !== source); });
  }
  const list = target.folderId ? next.folders.find(folder => folder.id === target.folderId)?.apps : next.order;
  if (!list) return clone(value);
  const item = target.folderId ? source.slice(4) : source;
  const anchor = target.folderId && target.before ? target.before.slice(4) : target.before;
  const index = anchor ? list.indexOf(anchor) : -1;
  list.splice(index < 0 ? list.length : index, 0, item);
  return next;
}

async function load(refresh = false) {
  if (loading || saving || gesture || (loaded && !refresh)) return loading;
  loading = (async () => {
    try {
      const response = await fetch(endpoint);
      const data = await response.json();
      if (!response.ok || data.ok !== true) throw new Error(data.error || 'Layout load failed');
      layout = data.sidebarLayout;
      loaded = true;
      window.renderAgentList();
    } catch (error) {
      loaded = false;
      console.warn('[sidebar-layout] load failed', error);
    } finally { loading = null; }
  })();
  return loading;
}

async function save(next) {
  if (!loaded || saving) return false;
  const previous = layout;
  layout = next;
  saving = true;
  window.renderAgentList();
  try {
    const response = await fetch(endpoint, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sidebarLayout: next }),
    });
    const data = await response.json();
    if (!response.ok || data.ok !== true) throw new Error(data.error || 'Layout save failed');
    layout = data.sidebarLayout;
    return true;
  } catch (error) {
    layout = previous;
    console.warn('[sidebar-layout] save failed', error);
    return false;
  } finally {
    saving = false;
    window.renderAgentList();
  }
}

function render(groups) {
  const focusId = document.activeElement?.dataset?.layoutHandle;
  const next = project(groups);
  const agents = new Map(groupKeys.flatMap(key => groups[key] || []).map(agent => [agent.id, agent]));
  const labels = zh() ? ['系统空间', '工具与效率'] : ['System spaces', 'Tools & productivity'];
  for (const folder of next.folders) {
    const el = document.getElementById(folder.id);
    const header = el.querySelector('.agent-group-header');
    const items = el.querySelector('.agent-group-items');
    const entries = folder.apps.map(id => agents.get(id)).filter(Boolean);
    window.renderAgentGroup(items, el, el.querySelector('.agent-group-count'), entries, { prebuilt: true, prepareRow: decorateRow });
    // Empty folders remain available as destinations after their last app moves out.
    el.style.display = '';
    el.dataset.layoutId = `folder:${folder.id}`;
    header.dataset.layoutHandle = `folder:${folder.id}`;
    header.setAttribute('role', 'button');
    header.setAttribute('tabindex', '0');
    header.setAttribute('aria-expanded', String(!folder.collapsed));
    header.title = zh() ? '长按拖动排序；键盘空格整理、方向键选择位置、回车确认' : 'Hold to reorder; Space to arrange, arrows to choose, Enter to confirm';
    header.querySelector('.agent-group-header-label > span:last-child').textContent = labels[folderIds.indexOf(folder.id)];
    el.classList.toggle('collapsed', folder.collapsed);
  }
  // 顶层 APP：外层容器按身份复用，标记没变的条目保留原节点（悬停、焦点不丢）。
  const wrappers = new Map([...root.querySelectorAll(':scope > .sidebar-root-app')].map(el => [el.dataset.layoutId, el]));
  const ordered = [];
  for (const id of next.order) {
    if (id.startsWith('folder:')) {
      const folderEl = document.getElementById(id.slice(7));
      if (folderEl) ordered.push(folderEl);
      continue;
    }
    const agent = agents.get(id.slice(4));
    if (!agent) continue;
    let el = wrappers.get(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'sidebar-root-app';
      el.dataset.layoutId = id;
      root.appendChild(el);
      wrappers.set(id, el);
    }
    reconcileSidebarRows(el, window.renderAgentItems([agent], { prebuilt: true }), { prepare: decorateRow });
    ordered.push(el);
  }
  wrappers.forEach((el, id) => { if (!ordered.includes(el)) el.remove(); });
  const external = document.getElementById('external-group');
  // 只在顺序不符时移动节点：移动等于移除后重新插入，会打断被移动行上的悬停。
  for (let index = 0; index < ordered.length; index += 1) {
    const slot = root.children[index];
    if (slot !== ordered[index]) root.insertBefore(ordered[index], slot === external || slot === undefined ? null : slot);
  }
  if (root.lastElementChild !== external) root.appendChild(external);
  external.classList.toggle('collapsed', next.externalCollapsed);
  if (focusId) [...root.querySelectorAll('[data-layout-handle]')].find(el => el.dataset.layoutHandle === focusId)?.focus({ preventScroll: true });
}

/** 把渲染出的工作空间条目变成整理把手；entry 是直接包住 `.agent-item` 的那一层。 */
function decorateRow(entry) {
  const el = entry.firstElementChild;
  el.dataset.layoutHandle = `app:${el.dataset.agentId}`;
  el.setAttribute('tabindex', '0');
  el.setAttribute('role', 'button');
  el.title = zh() ? '点击打开；长按拖动整理，或按空格整理' : 'Click to open; hold or press Space to arrange';
  entry.dataset.layoutId = el.dataset.layoutHandle;
}

function current() { return project(window.groupConnectedAgents(window.allAgents)); }
function handleFrom(target) { return target.closest('[data-layout-handle]'); }
function clearMarks() {
  root.querySelectorAll('.layout-drop-before, .layout-drop-after, .layout-drop-inside').forEach(el => {
    el.classList.remove('layout-drop-before', 'layout-drop-after', 'layout-drop-inside');
  });
  if (gesture) { gesture.target = null; gesture.mark = null; }
}

function mark(target, el, kind) {
  if (kind === 'inside') el = document.getElementById(target.folderId);
  if (gesture.mark?.el === el && gesture.mark.kind === kind
    && gesture.target?.folderId === target.folderId && gesture.target?.before === target.before) return;
  clearMarks();
  gesture.target = target;
  gesture.mark = { el, kind };
  el?.classList.add(`layout-drop-${kind}`);
}

// Resolve against layout rectangles, including gaps, rather than hit DOM descendants.
function locate(x, y) {
  if (!gesture?.active) return;
  const bounds = root.getBoundingClientRect();
  if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) {
    clearMarks(); return;
  }
  const nodes = [...root.children].filter(node => node.dataset.layoutId && node.style.display !== 'none');
  const node = nodes.find(item => { const rect = item.getBoundingClientRect(); return y >= rect.top && y <= rect.bottom; });
  if (node?.dataset.layoutId === gesture.source
    || (gesture.source.startsWith('app:') && [...(node?.querySelectorAll('.agent-group-items > [data-layout-id]') || [])]
      .some(item => item.dataset.layoutId === gesture.source && y >= item.getBoundingClientRect().top && y <= item.getBoundingClientRect().bottom))) {
    clearMarks(); return;
  }
  if (gesture.source.startsWith('app:') && node?.classList.contains('agent-group') && x > bounds.left + 28) {
    const header = node.querySelector('.agent-group-header');
    if (y <= header.getBoundingClientRect().bottom || node.classList.contains('collapsed')) {
      mark({ folderId: node.id, before: null }, header, 'inside'); return;
    }
    const entries = [...node.querySelector('.agent-group-items').children].filter(item => item.dataset.layoutId);
    const before = entries.find(item => { const rect = item.getBoundingClientRect(); return y < rect.top + rect.height / 2; });
    if (before) mark({ folderId: node.id, before: before.dataset.layoutId }, before, 'before');
    else if (entries.length) mark({ folderId: node.id, before: null }, entries[entries.length - 1], 'after');
    else mark({ folderId: node.id, before: null }, header, 'inside');
    return;
  }
  const before = nodes.find(item => { const rect = item.getBoundingClientRect(); return y < rect.top + rect.height / 2; });
  const external = document.getElementById('external-group');
  const end = external.style.display !== 'none' ? external : nodes[nodes.length - 1];
  mark({ before: before?.dataset.layoutId || null }, before || end, before || end === external ? 'before' : 'after');
}

function begin(handle, pointerId = null) {
  if (!loaded || saving || loading) return false;
  gesture = { source: handle.dataset.layoutHandle, handle, pointerId, active: true, target: null, timer: 0 };
  root.classList.add('layout-arranging');
  handle.classList.add('layout-picked');
  handle.setAttribute('aria-pressed', 'true');
  if (pointerId !== null) root.setPointerCapture(pointerId);
  return true;
}

function finish(commit) {
  if (!gesture) return;
  const old = gesture;
  clearTimeout(old.timer);
  gesture = null;
  clearMarks();
  root.classList.remove('layout-arranging');
  old.handle.classList.remove('layout-picked');
  old.handle.removeAttribute('aria-pressed');
  if (old.pointerId !== null && root.hasPointerCapture(old.pointerId)) root.releasePointerCapture(old.pointerId);
  if (old.active) suppressClickUntil = Date.now() + 400;
  if (commit && old.active && old.target) {
    const value = current();
    const next = moved(value, old.source, old.target);
    if (JSON.stringify(value) !== JSON.stringify(next)) void save(next);
    else window.renderAgentList();
  } else renderAfterGesture();
}

// 按压结束后的补渲染推迟到当前输入任务之后。浏览器在 pointerup 的监听器跑完
// 后才派发 click：此刻同步重渲若移动或移除了被按住的条目，按下与松开就落在
// 不同节点上，click 不再产生，短按导航丢失——按压期间到达的轮询 / SSE 更新
// 是触发条件。行级复用已保证内容变化的条目不被换掉，这里兜住顺序变化与条目
// 移除。必须是宏任务：微任务会在 pointerup 与 click 之间执行。renderAgentList
// 自带签名去重与交互态守卫，多调一次没有副作用。
function renderAfterGesture() {
  setTimeout(() => window.renderAgentList(), 0);
}

root.addEventListener('pointerdown', event => {
  suppressClickUntil = 0;
  if (event.button !== 0 || event.isPrimary === false || gesture) return;
  const handle = handleFrom(event.target);
  if (!handle || event.target.closest('button, input, a') || !loaded || saving || loading) return;
  const press = { handle, source: handle.dataset.layoutHandle, pointerId: event.pointerId, x: event.clientX, y: event.clientY, active: false };
  gesture = press;
  press.timer = setTimeout(() => {
    if (gesture !== press) return;
    gesture = null;
    begin(handle, event.pointerId);
  }, 350);
});
document.addEventListener('pointermove', event => {
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  if (!gesture.active) {
    if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 8) finish(false);
    return;
  }
  event.preventDefault();
  const bounds = root.getBoundingClientRect();
  if (event.clientY < bounds.top + 32) root.scrollTop -= 12;
  if (event.clientY > bounds.bottom - 32) root.scrollTop += 12;
  locate(event.clientX, event.clientY);
}, { passive: false });
document.addEventListener('pointerup', event => {
  if (gesture?.pointerId === event.pointerId) finish(true);
});
document.addEventListener('pointercancel', () => finish(false));
root.addEventListener('lostpointercapture', () => finish(false));
root.addEventListener('contextmenu', event => {
  if (gesture?.active) { event.preventDefault(); event.stopImmediatePropagation(); }
}, true);
root.addEventListener('click', event => {
  if (Date.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); }
}, true);
root.addEventListener('touchmove', event => {
  if (gesture?.active) event.preventDefault();
}, { passive: false });
root.addEventListener('dragstart', event => {
  if (handleFrom(event.target)) event.preventDefault();
});

function keyboardTargets(source) {
  const result = [];
  for (const node of [...root.children].filter(el => el.dataset.layoutId && el.style.display !== 'none')) {
    const id = node.dataset.layoutId;
    if (id !== source) result.push({ target: { before: id }, el: node, kind: 'before' });
    if (source.startsWith('app:') && id.startsWith('folder:')) {
      const folderId = id.slice(7);
      for (const child of node.querySelectorAll('.agent-group-items > [data-layout-id]')) {
        if (child.dataset.layoutId !== source) result.push({ target: { folderId, before: child.dataset.layoutId }, el: child, kind: 'before' });
      }
      result.push({ target: { folderId, before: null }, el: node.querySelector('.agent-group-header'), kind: 'inside' });
    }
  }
  result.push({ target: { before: null }, el: document.getElementById('external-group'), kind: 'before' });
  return result;
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && gesture) { event.preventDefault(); finish(false); }
});
root.addEventListener('keydown', event => {
  const handle = handleFrom(event.target);
  if (event.key === 'Escape' && gesture) { event.preventDefault(); finish(false); return; }
  if (!handle) return;
  if (!gesture && event.key === ' ') {
    event.preventDefault();
    if (begin(handle)) gesture.keyboardIndex = -1;
  } else if (gesture?.active && gesture.pointerId === null) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const targets = keyboardTargets(gesture.source);
      gesture.keyboardIndex = (gesture.keyboardIndex + (event.key === 'ArrowDown' ? 1 : -1) + targets.length) % targets.length;
      const choice = targets[gesture.keyboardIndex];
      mark(choice.target, choice.el, choice.kind);
    } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); finish(true); }
  } else if (event.key === 'Enter') { event.preventDefault(); handle.click(); }
});
window.addEventListener('blur', () => finish(false));
window.addEventListener('focus', () => { void load(true); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) finish(false);
  else void load(true);
});

/** 对外 API（sidebar-render 与诊断面经 window.ClawSidebarLayout 取用）。 */
const api = {
  project, moved, load, render,
  signature: () => JSON.stringify({ layout, loaded, saving }),
  isInteracting: () => !!gesture,
  toggle(folderId) {
    if (!loaded || saving || loading) return;
    const next = current();
    if (folderId === 'external-group') next.externalCollapsed = !next.externalCollapsed;
    else {
      const folder = next.folders.find(item => item.id === folderId);
      if (!folder) return;
      folder.collapsed = !folder.collapsed;
    }
    void save(next);
  },
};

export { project, moved, load, render, api as ClawSidebarLayout };

// 桥接期：sidebar-render（仍 classic）与诊断面裸读 window.ClawSidebarLayout。
// 收敛条件：sidebar-render 改为 import 后注销（消费面 grep 归零为准）。
const bridgeState = { ClawSidebarLayout: api };
window.KernelState.defineKey('sidebar-layout', 'ClawSidebarLayout', bridgeState.ClawSidebarLayout);
window.KernelState.claim('sidebar-layout', {
  get: (key) => bridgeState[key],
  set: (key, value) => { bridgeState[key] = value; },
});