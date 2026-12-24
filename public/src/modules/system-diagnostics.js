import { getCurrentLanguage } from './i18n-environment-state.js';
import { escapeHtml } from './markdown-utils.js';
import { readPanelDiagnostics } from './debug-panel-host.js';
import { BgPanel } from './bg-panel.js';
import { getVisibleRemoteEntries } from './remote-connections.js';

const INTERVAL_MS = 3000;
let activeDialog;
const text = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;
const time = value => Number.isFinite(value) ? new Date(value).toLocaleString() : '—';
const ms = value => Number.isFinite(value) ? `${value.toFixed(1)} ms` : '—';
const memory = value => Number.isFinite(value) ? `${(value / 1048576).toFixed(1)} MiB` : '—';
const cpu = value => Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';

const labels = {
  ready: ['就绪', 'Ready'], starting: ['启动中', 'Starting'], stopping: ['停止中', 'Stopping'],
  sampled: ['已采样', 'Sampled'], sampling: ['采样中', 'Sampling'], stale: ['读数过期或未更新', 'Stale or not refreshed'],
  'no-response': ['未收到读数', 'No sample received'], unavailable: ['未覆盖', 'Not covered'], disabled: ['采集已关闭', 'Collection disabled'],
  local: ['本机', 'Local'], container: ['容器', 'Container'], service: ['Claw 服务', 'Claw service'],
  desktop: ['桌面壳', 'Desktop shell'], workbench: ['工作台', 'Workbench'], runtime: ['运行实例', 'Runtime'],
  'new-process': ['新起进程', 'New process'], 'reuse-process': ['复用进程', 'Reused process'],
  'already-running': ['已在运行', 'Already running'], interactive: ['可交互', 'Interactive'],
  'interactive-observed': ['观察到可交互', 'Interactivity observed'], 'document-loaded': ['文档已加载', 'Document loaded'],
  'exited-before-ready': ['就绪前退出', 'Exited before readiness'], 'spawn-failed': ['进程启动失败', 'Spawn failed'],
  'readiness-timeout': ['未在等待窗口内就绪', 'Readiness wait expired'], failed: ['失败', 'Failed'],
  exit: ['服务退出', 'Service exited'], unreachable: ['服务失联', 'Service unreachable'], 'reachable-again': ['服务恢复可达', 'Service reachable again'],
  visible: ['右栏可见', 'Visible in rail'], hidden: ['隐藏、仍存活', 'Hidden, still alive'], floating: ['浮层可见', 'Visible as floating content'],
  'floating-component': ['独立浮动组件', 'Standalone floating component'], connected: ['已连接', 'Connected'], disconnected: ['已断开', 'Disconnected'],
};
const label = key => Object.hasOwn(labels, key) ? text(...labels[key]) : (key ?? '—');
const button = (action, title) => `<button type="button" class="settings-btn settings-btn-secondary" data-action="${action}">${title}</button>`;
const table = (headers, rows) => `<div class="md-table-wrap" tabindex="0"><table><thead><tr>${headers.map(h => `<th scope="col">${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${escapeHtml(String(cell ?? '—'))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const section = (title, html) => `<section class="settings-section"><h3 class="general-setting-label">${title}</h3>${html}</section>`;
const note = html => `<p class="general-setting-description">${html}</p>`;

function renderResources(data, error) {
  const status = error ? note(text('实时读取失败。下方若有数值，均为上一次的读数。', 'Live refresh failed. Any values below are from the last successful read.')) : '';
  const service = data?.service;
  const processes = data?.processes ?? [];
  const rows = service ? [{ ...service, scope: 'local', name: label('service'), detail: label(service.state) }, ...processes.map(row => ({
    ...row, name: row.runtimes.map(rt => rt.agentId).filter(Boolean).filter((id, index, ids) => ids.indexOf(id) === index).join(', ') || label('runtime'),
    detail: row.runtimes.map(rt => label(rt.state)).join(' · '),
  }))] : [];
  const panelRows = readPanelDiagnostics();
  const badges = BgPanel.readChannelDiagnostics();
  const remote = getVisibleRemoteEntries();
  return status + section(text('本机服务与托管进程', 'Local service and managed processes'),
    note(data ? text(`${processes.length} 个托管进程 · ${processes.reduce((sum, row) => sum + row.runtimes.length, 0)} 个运行实例`, `${processes.length} managed processes · ${processes.reduce((sum, row) => sum + row.runtimes.length, 0)} runtime instances`) : text('等待首份快照', 'Waiting for the first snapshot')) +
    (rows.length ? table([text('进程 / 工作空间', 'Process / workspace'), 'PID', text('运行状态', 'Runtime state'), 'CPU', 'RSS', text('近期 RSS 范围', 'Recent RSS range'), text('读数 / 时间', 'Sample / time')], rows.map(row => {
      const recent = row.trend.map(point => point.rssBytes);
      return [`${row.name} · ${label(row.scope)}`, row.pid, row.detail, row.status === 'sampled' && row.cpuPercent === null ? label('sampling') : cpu(row.cpuPercent), memory(row.rssBytes),
        recent.length > 1 ? `${memory(Math.min(...recent))} – ${memory(Math.max(...recent))}` : '—', `${label(row.status)} · ${time(row.sampledAt)}`];
    })) : '') + note(text('CPU 按本机可用逻辑核归一化；RSS 是进程驻留内存。每个进程只列一次，不含 Git、MCP 等下游进程。', 'CPU is normalized to available logical cores. RSS is resident memory. Each process is listed once; child processes such as Git and MCP are excluded.'))) +
    (remote.length ? section(text('已知远端运行实例', 'Known remote runtimes'), table([text('运行实例', 'Runtime'), text('连接状态', 'Connection'), text('资源', 'Resources')], remote.map(row => [row.runtimeId, label(row.status), label('unavailable')]))) : '') +
    section(text('当前窗口的右侧面板', 'Right-side panels in this window'),
      (panelRows.length ? table([text('面板 / 组件', 'Panel / component'), text('状态', 'State'), text('同步挂载耗时', 'Synchronous mount'), text('已观测的订阅', 'Observed subscriptions')], panelRows.map(row => [
        row.id, label(row.state), ms(row.mountMs), row.id === 'bg' && badges.panelOpen ? badges.subscriptions : '—',
      ])) : note(text('当前没有可见或保活的面板实例。', 'No visible or retained panel instances.'))) +
      (!badges.panelOpen && badges.subscriptions ? note(text(`后台任务徽标仍维持 ${badges.subscriptions} 个订阅；这是徽标活动，不是已卸载面板的泄漏。`, `The background-task badge retains ${badges.subscriptions} subscriptions. This is badge activity, not a leak from an unmounted panel.`)) : '') +
      note(text('挂载结束不等于内容可用。未接入的面板活动、共享渲染进程内存和逐面板内存暂未采集。', 'Mount completion is not content readiness. Uninstrumented activities and shared renderer or per-panel memory are not collected.')));
}

function renderHistory(data) {
  const starts = ['desktop', 'service', 'workbench', 'runtime'].map(kind => {
    const runs = data.starts.filter(row => row.kind === kind);
    if (!runs.length) return '';
    return section(escapeHtml(label(kind)), runs.map(row => `<details><summary>${[time(row.at), row.version, label(row.mode), row.agentId, label(row.outcome)].filter(value => value && value !== '—').map(escapeHtml).join(' · ')}</summary>${table(
      [text('阶段', 'Phase'), text('类型', 'Timing'), text('时间', 'Time')], row.phases.map(p => [label(p.name), p.nested ? text('进程内分段（已含在宿主耗时中）', 'In-process breakdown (included in host timing)') : p.offset ? text('累计偏移', 'Elapsed offset') : text('单段耗时', 'Phase duration'), ms(p.ms)]),
    )}</details>`).join(''));
  }).join('');
  const events = data.events.length ? section(text('Supervisor 故障与恢复记录', 'Supervisor exits and recovery'), table(
    [text('时间', 'Time'), text('事件', 'Event'), text('详情', 'Details')], data.events.map(row => [time(row.at), label(row.event), row.event === 'exit' ? `PID ${row.pid ?? '—'} · ${text('退出码', 'Exit code')} ${row.code} · ${ms(row.uptimeMs)}` : ms(row.downtimeMs)]),
  )) : '';
  return (data.incomplete || data.dropped ? note(text('部分证据未能读取或保存，以下为仍可取得的记录。', 'Some evidence could not be read or saved. Available records are shown below.')) : '') +
    (starts || events ? starts + events : note(text('当前没有可回看的启动或异常记录。', 'No saved startup or incident records.')));
}

async function request(view, signal) {
  const path = `/protoclaw/system-diagnostics/${view}`;
  const response = await fetch(window.__PROTOCLAW_APP_URL__?.(path) ?? path, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export function openSystemDiagnostics() {
  if (activeDialog) return;
  const previousFocus = document.activeElement;
  const root = document.createElement('div');
  root.className = 'feature-detail-overlay';
  root.innerHTML = `<section class="feature-detail-window system-diagnostics-window" role="dialog" aria-modal="true" aria-labelledby="system-diagnostics-title">
    <div class="feature-detail-head"><div><h2 class="feature-detail-title" id="system-diagnostics-title">${text('系统诊断', 'System diagnostics')}</h2>
      <p class="feature-detail-subtitle">${text('查看 Claw 的实时资源和本机启动证据。', 'Inspect Claw resources and local startup evidence.')}</p></div>
      <button type="button" class="feature-detail-close" data-action="systemDiagnostics.close" aria-label="${text('关闭', 'Close')}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m18 6-12 12M6 6l12 12"/></svg></button></div>
    <nav class="system-diagnostics-actions" aria-label="${text('诊断视图', 'Diagnostic views')}">
      ${button('systemDiagnostics.resources', text('实时资源', 'Live resources'))}${button('systemDiagnostics.history', text('启动回看', 'Startup history'))}${button('systemDiagnostics.check', text('运行只读自检', 'Run read-only check'))}
    </nav><p class="general-setting-description" role="status" data-check hidden></p><div class="system-diagnostics-content" data-content></div></section>`;
  const content = root.querySelector('[data-content]');
  const check = root.querySelector('[data-check]');
  const closeButton = root.querySelector('[data-action="systemDiagnostics.close"]');
  let view = 'resources';
  let timer;
  let pending;
  let checking;
  let lastResources;

  function renderContent(html) {
    const hadFocus = content.contains(document.activeElement);
    content.innerHTML = html;
    if (hadFocus) root.querySelector(`[data-action="systemDiagnostics.${view}"]`).focus({ preventScroll: true });
  }

  function pause() {
    clearTimeout(timer);
    timer = undefined;
    pending?.abort();
  }

  async function refresh() {
    if (pending || !root.isConnected || document.hidden) return;
    const currentView = view;
    const controller = new AbortController();
    pending = controller;
    try {
      const data = await request(currentView, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
      if (controller.signal.aborted) return;
      if (currentView === 'resources') lastResources = data;
      renderContent(currentView === 'resources' ? renderResources(data, false) : renderHistory(data));
    } catch {
      if (controller.signal.aborted) return;
      renderContent(currentView === 'resources' ? renderResources(lastResources, true) : note(text('无法读取启动记录。重新选择「启动回看」可重试。', 'Startup records could not be read. Select Startup history to retry.')));
    } finally {
      pending = undefined;
      if (root.isConnected && !document.hidden) {
        if (controller.signal.aborted) void refresh();
        else if (view === 'resources') timer = setTimeout(refresh, INTERVAL_MS);
      }
    }
  }

  function updateVisibility() {
    if (document.hidden) pause();
    else void refresh();
  }

  function setView(next) {
    pause();
    view = next;
    content.innerHTML = next === 'resources' && lastResources ? renderResources(lastResources, false) : note(text('正在读取…', 'Reading…'));
    for (const key of ['resources', 'history']) root.querySelector(`[data-action="systemDiagnostics.${key}"]`).setAttribute('aria-pressed', String(key === next));
    void refresh();
  }

  function close() {
    root.remove();
    pause();
    checking?.abort();
    document.removeEventListener('visibilitychange', updateVisibility);
    activeDialog = undefined;
    if (previousFocus?.isConnected) previousFocus.focus();
  }

  async function selfCheck() {
    if (checking) return;
    checking = new AbortController();
    const signal = checking.signal;
    const control = root.querySelector('[data-action="systemDiagnostics.check"]');
    control.setAttribute('aria-disabled', 'true');
    check.hidden = false;
    check.textContent = text('正在检查…', 'Checking…');
    try {
      const data = await request('self-check', AbortSignal.any([signal, AbortSignal.timeout(5000)]));
      if (signal.aborted) return;
      const missing = data.processes.filter(row => row.status !== 'sampled').length;
      check.textContent = text(`服务可达（${label(data.service.state)}）；服务读数：${label(data.service.status)}；${missing} 个托管进程没有新鲜读数。`,
        `Service reachable (${label(data.service.state)}); service sample: ${label(data.service.status)}; ${missing} managed processes lack fresh samples.`);
    } catch {
      if (!signal.aborted) check.textContent = text('自检未取得响应，无法确认服务状态。', 'The check could not confirm service state.');
    } finally { checking = undefined; control.removeAttribute('aria-disabled'); }
  }

  activeDialog = { close, setView, selfCheck };
  root.addEventListener('click', event => { if (event.target === root) close(); });
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
    if (event.key !== 'Tab') return;
    const controls = [...root.querySelectorAll('button:not(:disabled), summary, [tabindex="0"]')].filter(node => node.getClientRects().length);
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  });
  document.body.appendChild(root);
  document.addEventListener('visibilitychange', updateVisibility);
  closeButton.focus();
  setView('resources');
}

window.ClawFW.actions.registerMany({
  'systemDiagnostics.close': () => activeDialog?.close(),
  'systemDiagnostics.resources': () => activeDialog?.setView('resources'),
  'systemDiagnostics.history': () => activeDialog?.setView('history'),
  'systemDiagnostics.check': () => activeDialog?.selfCheck(),
});
