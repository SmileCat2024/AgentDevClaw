/**
 * 编程小助手「新建对话」入口的运行模式右键菜单。
 *
 * 交互契约：
 * - 右键入口立即展开锚定菜单（普通模式 / 容器模式），并阻止浏览器默认
 *   菜单；键盘在入口上触发 contextmenu（Shift+F10 / 菜单键）同样可用，
 *   展开后焦点落在第一个菜单项。左键点击入口仍是既有创建路径，不携带
 *   runtimeMode（服务端维持现状默认）。
 * - 鼠标移出菜单不收起（与原生上下文菜单一致）；Esc、Tab、窗口失焦、
 *   点击页面其他位置收起；菜单内部再次右键只阻止默认菜单，不收起。
 * - 选中菜单项时把 runtimeMode 注入按钮自带的 data-workspace-action
 *   后走统一 runWorkspaceAction；创建语义与其余字段全部复用原动作。
 * - 锚点失活防线：打开对话伴随视图切换，入口按钮随重渲染被移除时，
 *   浏览器不会为 detached 元素派发任何指针事件，菜单挂在 body 上收不起、
 *   detached 按钮的全零 rect 还会把定位甩到视口角落。因此：pointerdown
 *   后校验锚点仍在文档内才打开；已展开菜单在锚点失活后由任一 pointerover
 *   或滚动/resize 直接收起。
 *
 * 语言判断说明：currentLanguage 已由 i18n-environment-state 接管（P1），
 * 这里直接 import getCurrentLanguage()。不要改回 window.currentLanguage
 * 裸读——那是桥接面，消费方应走模块导出。
 *
 * 本模块无跨文件导出键：行为全部是 document/window 级委托监听，模块顶层
 * 执行时注册（ESM 首次执行时相 = 首个 import 它的模块执行时，仍早于
 * DOMContentLoaded 与一切 boot/交互入口）。
 */

import { escapeHtml } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';

const MENU_CLASS = 'ph-runtime-mode-menu';
const MENU_ITEM_SELECTOR = '.ph-runtime-mode-item';
const ENTRY_SELECTOR = '[data-runtime-mode-entry]';

let menu = null;          // 当前菜单元素
let anchorButton = null;  // 菜单锚定的入口按钮

function onViewportChange() {
  if (!menu || !anchorButton) return;
  // 锚点已被视图重渲染移除时 rect 全零，重定位会把菜单甩到视口角落——直接收起。
  if (!anchorButton.isConnected) { closeMenu(); return; }
  positionMenu(anchorButton);
}

function isZh() {
  const language = getCurrentLanguage();
  return language === undefined || language === 'zh';
}

function closeMenu() {
  if (menu) { menu.remove(); menu = null; }
  anchorButton = null;
  document.removeEventListener('keydown', onMenuKeydown, true);
  document.removeEventListener('scroll', onViewportChange, true);
  window.removeEventListener('resize', onViewportChange);
}

function positionMenu(button) {
  if (!menu || !button) return;
  const rect = button.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  // 菜单挂在 body 下，以文档坐标定位；滚动时重新测量锚点，
  // 让它像普通下拉框一样随滚动容器移动，而不是停在首次打开的位置。
  let left = rect.right - menuRect.width;
  if (left < 12) left = 12;
  if (left + menuRect.width > window.innerWidth - 12) left = Math.max(12, window.innerWidth - 12 - menuRect.width);
  let top = rect.bottom + 6;
  if (top + menuRect.height > window.innerHeight - 12) top = rect.top - menuRect.height - 6;
  if (top < 12) top = Math.min(12, window.innerHeight - menuRect.height - 12);
  menu.style.left = (left + window.scrollX) + 'px';
  menu.style.top = (top + window.scrollY) + 'px';
}

function openMenu(button) {
  closeMenu();
  anchorButton = button;
  const zh = isZh();
  menu = document.createElement('div');
  menu.className = MENU_CLASS;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', zh ? '选择运行模式' : 'Choose runtime mode');
  const items = [
    {
      mode: 'standard',
      title: zh ? '普通模式' : 'Standard',
      desc: zh ? '直接在当前主机运行' : 'Run directly on this host',
      icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
    },
    {
      mode: 'container',
      title: zh ? '容器模式（Beta）' : 'Container (Beta)',
      desc: zh ? '在隔离容器中运行' : 'Run in an isolated container',
      icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 8v8a2 2 0 0 1-1 1.73l-7 4a2 2 0 0 1-2 0l-7-4A2 2 0 0 1 3 16V8a2 2 0 0 1 1-1.73l7-4a2 2 0 0 1 2 0l7 4A2 2 0 0 1 21 8z"/><path d="M3.3 7 12 12l8.7-5M12 22V12"/></svg>',
    },
  ];
  let firstItem = null;
  for (const item of items) {
    const el = document.createElement('div');
    el.className = 'ph-runtime-mode-item';
    el.setAttribute('role', 'menuitem');
    el.tabIndex = 0;
    el.dataset.runtimeMode = item.mode;
    el.innerHTML = '<span class="ph-runtime-mode-item-icon">' + item.icon + '</span>'
      + '<span class="ph-runtime-mode-item-body">'
      + '<span class="ph-runtime-mode-item-title">' + escapeHtml(item.title) + '</span>'
      + '<span class="ph-runtime-mode-item-desc">' + escapeHtml(item.desc) + '</span>'
      + '</span>';
    el.addEventListener('click', () => choose(button, item.mode));
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        choose(button, item.mode);
      }
    });
    menu.appendChild(el);
    firstItem ??= el;
  }
  document.body.appendChild(menu);
  positionMenu(button);
  // 右键菜单是点按的显式动作：打开即把焦点交给菜单，方向键 / 回车可直接选择。
  if (firstItem) firstItem.focus({ preventScroll: true });
  document.addEventListener('keydown', onMenuKeydown, true);
  // 捕获所有滚动容器的 scroll：菜单在 body 下，必须主动重测锚点，
  // 否则主内容区滚动时浮窗会残留在原视口坐标。
  document.addEventListener('scroll', onViewportChange, true);
  window.addEventListener('resize', onViewportChange);
}

function onMenuKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMenu();
    return;
  }
  // Tab 离开菜单项序列：像原生菜单一样收起，焦点按浏览器默认顺序继续移动。
  if (event.key === 'Tab') {
    closeMenu();
    return;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const items = menu ? [...menu.querySelectorAll(MENU_ITEM_SELECTOR)] : [];
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    const next = event.key === 'ArrowDown'
      ? items[(index + 1 + items.length) % items.length]
      : items[(index - 1 + items.length) % items.length];
    next.focus();
  }
}

function choose(button, mode) {
  closeMenu();
  const raw = button.dataset.workspaceAction;
  // 桥接期：runWorkspaceAction 定义于 workspace-actions.js（window 属性），
  // 编排/操作域收敛后改为 import。
  if (!raw || typeof window.runWorkspaceAction !== 'function') return;
  let action;
  try { action = JSON.parse(raw); } catch { return; }
  action.runtimeMode = mode;
  window.runWorkspaceAction(JSON.stringify(action), button);
}

// 右键入口展开。delegation 在 document 上（入口按钮随会话列表重渲染）。
document.addEventListener('contextmenu', (event) => {
  const target = event.target;
  const inMenu = !!(menu && target && target.closest && target.closest('.' + MENU_CLASS));
  if (inMenu) {
    // 菜单内部右键：不弹浏览器默认菜单，也不收起当前菜单。
    event.preventDefault();
    return;
  }
  const button = target && target.closest ? target.closest(ENTRY_SELECTOR) : null;
  if (!button) {
    // 别处右键 = 注意力转移，与点击其他位置同义：收起当前菜单，默认菜单照常。
    if (menu) closeMenu();
    return;
  }
  // 入口上的右键一律接管（含禁用态：禁用按钮不应既弹不出选择又弹浏览器菜单）。
  event.preventDefault();
  if (button.disabled || !button.isConnected) { if (menu) closeMenu(); return; }
  openMenu(button);
});
document.addEventListener('pointerover', (event) => {
  // 锚点已被视图重渲染移除：detached 元素收不到指针事件，常规收起路径
  // 失效。鼠标一动就收，菜单不随页面切换残留。
  if (menu && anchorButton && !anchorButton.isConnected) closeMenu();
});
// 点击页面其他位置（含其他控件）时自然收起，不吞事件。
document.addEventListener('pointerdown', (event) => {
  if (!menu) return;
  // 右键交给 contextmenu 裁决（入口上重开、别处关闭、菜单内保持）：Windows
  // 在松开右键时才派发 contextmenu，按下就收起会先关后开地闪一下。
  if (event.button === 2) return;
  if (event.target.closest && event.target.closest('.' + MENU_CLASS)) return;
  closeMenu();
}, true);
window.addEventListener('blur', closeMenu);
