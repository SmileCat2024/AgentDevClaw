/**
 * app-info.js — 左上角品牌版本标签 + 点击名片（ESM）
 * 从 /protoclaw/app_info 拉取版本与仓库信息：
 *   - 标题右侧版本 chip（数据就绪后才显示）
 *   - 点击 sidebar 标题展开名片（版本 / 框架 / GitHub 仓库），点击外部或 Esc 关闭
 *
 * 依赖（ESM 直接 import）：
 *   getCurrentLanguage（i18n 状态域）、escapeHtml（markdown-utils 域）
 * 导出：
 *   renderBrandCard（KernelState 桥键：theme-lang 语言切换时重填文案）
 * DOM 引用:
 *   #brand-version-chip / #brand-card 及其子节点（index.html sidebar-header）
 */
import { getCurrentLanguage } from './i18n-environment-state.js';
import { escapeHtml } from './markdown-utils.js';

let _appInfo = null;

function _githubIconSvg() {
  return '<svg class="brand-card-repo-icon" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"></path></svg>';
}

function _externalLinkSvg() {
  return '<svg class="brand-card-repo-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M7 7h10v10"></path></svg>';
}

export function renderBrandCard() {
  if (!_appInfo) return;
  const isZh = getCurrentLanguage() === 'zh';

  const chip = document.getElementById('brand-version-chip');
  if (chip) chip.textContent = 'v' + (_appInfo.version || '—');

  const desc = document.getElementById('brand-card-desc');
  if (desc) desc.textContent = isZh
    ? '可视化、可扩展的 AI Agent 工作台'
    : 'A visual, extensible AI agent workspace';

  const versionLabel = document.getElementById('brand-card-version-label');
  if (versionLabel) versionLabel.textContent = isZh ? '版本' : 'Version';
  const versionValue = document.getElementById('brand-card-version');
  if (versionValue) versionValue.textContent = 'v' + (_appInfo.version || '—');

  const frameworkLabel = document.getElementById('brand-card-framework-label');
  if (frameworkLabel) frameworkLabel.textContent = isZh ? '框架' : 'Framework';
  const frameworkValue = document.getElementById('brand-card-framework');
  if (frameworkValue) frameworkValue.textContent = 'AgentDev ' + (_appInfo.framework?.version || '—');

  const links = document.getElementById('brand-card-links');
  if (links) {
    const entries = [
      { key: 'app', name: 'AgentDevClaw', url: _appInfo.repos?.app },
      { key: 'framework', name: 'AgentDev', url: _appInfo.repos?.framework },
    ];
    links.innerHTML = entries
      .filter((entry) => entry.url)
      .map((entry) =>
        '<a class="brand-card-repo" href="' + escapeHtml(entry.url) + '" target="_blank" rel="noopener noreferrer">'
        + _githubIconSvg()
        + '<span>' + escapeHtml(entry.name) + '</span>'
        + _externalLinkSvg()
        + '</a>'
      ).join('');
  }
}

/**
 * 拉取品牌信息并填充名片 / 版本 chip。
 * 不参与首屏渲染（chip 默认隐藏），由启动链在首屏可用之后调用：提前发出只会
 * 和首屏关键数据请求抢 HTTP/1.1 连接。
 */
export async function initAppInfo() {
  try {
    const response = await fetch('/protoclaw/app_info');
    const payload = await response.json();
    if (!payload?.ok || !payload.version) return;
    _appInfo = payload;
    renderBrandCard();
    const chip = document.getElementById('brand-version-chip');
    if (chip) chip.hidden = false;
    const card = document.getElementById('brand-card');
    if (card) card.hidden = false;
  } catch {
    // 接口不可用时保持 chip 与名片隐藏，不影响其余 UI
  }
}

/* 名片触发：点击 brand-area 切换（原为悬停展开，滑过标题即误触）。
   点击卡片内部不关闭（便于复制版本号、点仓库链接）；点击外部或 Esc 关闭。
   名片是独立浮层：挂到 body 下（.sidebar 的 backdrop-filter 会为 fixed 后代建
   包含块、overflow:hidden 还会裁边，留在侧栏内宽度会被左栏宽度束缚），打开时
   按 brand-area / sidebar-header 的视口坐标写 left/top。 */
const _brandArea = document.querySelector('.brand-area');
const _brandCard = document.getElementById('brand-card');

if (_brandCard && document.body && _brandCard.parentElement !== document.body) {
  document.body.appendChild(_brandCard);
}

function _placeBrandCard() {
  if (!_brandCard || !_brandArea) return;
  const areaRect = _brandArea.getBoundingClientRect();
  const header = typeof _brandArea.closest === 'function' ? _brandArea.closest('.sidebar-header') : null;
  const headerRect = header ? header.getBoundingClientRect() : areaRect;
  const margin = 12;
  const width = _brandCard.offsetWidth;
  const left = Math.max(margin, Math.min(areaRect.left, window.innerWidth - width - margin));
  _brandCard.style.left = Math.round(left) + 'px';
  _brandCard.style.top = Math.round(headerRect.bottom - 1) + 'px';
}

function _setBrandCardOpen(open) {
  if (!_brandCard) return;
  if (open) _placeBrandCard();
  _brandCard.classList.toggle('open', open);
}

if (_brandArea && _brandCard) {
  _brandArea.addEventListener('click', (event) => {
    event.stopPropagation();
    _setBrandCardOpen(!_brandCard.classList.contains('open'));
  });
  document.addEventListener('click', (event) => {
    if (!_brandCard.classList.contains('open')) return;
    if (_brandCard.contains(event.target)) return;
    _setBrandCardOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') _setBrandCardOpen(false);
  });
  // 窗口尺寸变化（含窄屏自动收起左栏）时收起：fixed 浮层不随侧栏收起一起隐藏，
  // 留着会悬在已收起的左栏原地
  window.addEventListener('resize', () => {
    if (_brandCard.classList.contains('open')) _setBrandCardOpen(false);
  });
}

// ── 兼容桥（ESM 域 claim）───────────────────────────────────────────
// renderBrandCard 仍有 classic 消费方（theme-lang.js 的 applyLanguage 裸读，
// i18n/theme 域收敛时改 import 后注销本桥）。域内其它键零消费面，保持私有。
const bridged = { renderBrandCard };
window.KernelState.defineKey('app-info', 'renderBrandCard', bridged.renderBrandCard);
window.KernelState.claim('app-info', {
  get: (key) => bridged[key],
  set: (key, value) => { bridged[key] = value; },
});

