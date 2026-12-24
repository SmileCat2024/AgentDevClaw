/**
 * scroll-fade.js — 滚动容器边缘渐隐的状态维护
 *
 * 配方见 layout.css「滚动渐隐」：需要「下面 / 上面还有内容」提示的滚动容器加
 * data-scroll-fade，渐隐由 CSS mask 完成（只淡内容、露出容器自身底色，深浅主题
 * 都无缝）；本模块只按滚动位置维护三个状态类，内容不溢出时一个类都不加。
 *
 *   is-overflow      内容比容器高
 *   at-scroll-start  滚在顶端（或不溢出）
 *   at-scroll-end    滚在底端（或不溢出）
 *
 * 用法：const detach = attachScrollFade(el)；容器移除前调 detach()。
 * 容器内容变了但容器本身没换时，调 syncScrollFade(el) 重新量一次。
 */

const TOLERANCE = 2;

export function syncScrollFade(el) {
  if (!el || !el.classList) return;
  const overflow = el.scrollHeight - el.clientHeight > 1;
  el.classList.toggle('is-overflow', overflow);
  el.classList.toggle('at-scroll-start', !overflow || el.scrollTop <= TOLERANCE);
  el.classList.toggle('at-scroll-end', !overflow || el.scrollTop + el.clientHeight >= el.scrollHeight - TOLERANCE);
}

export function attachScrollFade(el) {
  if (!el || typeof el.addEventListener !== 'function') return () => {};
  const onScroll = () => syncScrollFade(el);
  el.addEventListener('scroll', onScroll, { passive: true });
  syncScrollFade(el);
  return () => el.removeEventListener('scroll', onScroll);
}
