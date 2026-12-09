/**
 * ctx-menu-view.js — 通用右键菜单（#ctx-menu）的呈现面。
 *
 * 菜单打开时记录动作目标，关闭时一并清空。呈现与目标共享同一生命周期，
 * 事件处理器通过 getCtxMenuTarget() 读取，不另存副本。
 * dom-refs.js 持有 index.html 的静态菜单元素；条目数据与动作分发由
 * ctx-menu-items.js 负责，本模块不依赖分发层。
 */
import { domRefs } from './dom-refs.js';

let ctxTarget = null;

/** 当前菜单的动作目标（未打开时为 null）。 */
export function getCtxMenuTarget() {
  return ctxTarget;
}

function escapeHtmlCtx(s) {
  const d = document.createElement('div');
  d.textContent = String(s);
  return d.innerHTML;
}

function renderCtxItems(items) {
  return items.map((item) => {
    if (item.type === 'separator') return '<div class="ctx-menu-sep"></div>';
    if (item.submenu) {
      const actionAttrs = item.action
        ? ' data-ctx-action="' + escapeHtmlCtx(item.action) + '" role="menuitem" tabindex="0"'
          + ' aria-haspopup="true" aria-expanded="false"'
        : '';
      return '<div class="ctx-menu-item has-submenu"' + actionAttrs + '>'
        + escapeHtmlCtx(item.label)
        + '<span class="ctx-menu-arrow">›</span>'
        + '<div class="ctx-sub">' + renderCtxItems(item.submenu) + '</div>'
        + '</div>';
    }
    const cls = ['ctx-menu-item'];
    if (item.danger) cls.push('danger');
    if (item.disabled) cls.push('disabled');
    return '<button class="' + cls.join(' ') + '" type="button" data-ctx-action="' + escapeHtmlCtx(item.action) + '">'
      + escapeHtmlCtx(item.label)
      + '</button>';
  }).join('');
}

export function showCtxMenu(x, y, items, target) {
  ctxTarget = target;
  domRefs.ctxMenu.innerHTML = renderCtxItems(items);
  domRefs.ctxMenu.classList.add('open');
  domRefs.ctxMenu.style.left = '0px';
  domRefs.ctxMenu.style.top = '0px';
  const rect = domRefs.ctxMenu.getBoundingClientRect();
  const margin = 8;
  const maxLeft = window.innerWidth - rect.width - margin;
  const maxTop = window.innerHeight - rect.height - margin;
  domRefs.ctxMenu.style.left = Math.max(margin, Math.min(x, maxLeft)) + 'px';
  domRefs.ctxMenu.style.top = Math.max(margin, Math.min(y, maxTop)) + 'px';

  // Flip submenus to the left when there's not enough space on the right
  const submenuWidth = 160;
  const placedRect = domRefs.ctxMenu.getBoundingClientRect();
  if (placedRect.right + submenuWidth > window.innerWidth - margin) {
    domRefs.ctxMenu.classList.add('flip-submenu');
  } else {
    domRefs.ctxMenu.classList.remove('flip-submenu');
  }
}

export function closeCtxMenu() {
  domRefs.ctxMenu.classList.remove('open');
  domRefs.ctxMenu.classList.remove('flip-submenu');
  domRefs.ctxMenu.innerHTML = '';
  ctxTarget = null;
}
