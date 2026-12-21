/**
 * qqbot.js — IM 渠道向首页桌面提供的小组件
 *
 * 边界：只表达 IM 渠道工作空间自己的东西——接线员的线路与门户状态。模块只依赖
 * 注入的 ctx 与共用小件（widget-ui），不 import 桌面壳，也不 import IM 的界面
 * 模块；端点与数据归本模块：线路与渠道配置走 /protoclaw/im_workspace_bundle
 * （与 IM 工作空间页面同一份数据面）。首页只读：接线的写操作在 IM 工作空间里做。
 * 只读线路与门户接的渠道，不读 bundle 里的渠道凭证字段。
 */
import { dotHtml, escapeHtml } from '../modules/widget-ui.js';

const AGENT_ID = 'qqbot';
const LINES = 3;
// 渠道标签与 carrier 名对齐 server/shared/im-channels.js 的 IM_CHANNELS。
const CHANNEL_LABEL = {
  qq: { zh: 'QQ', en: 'QQ' },
  weixin: { zh: '微信', en: 'WeChat' },
  feishu: { zh: '飞书', en: 'Feishu' },
  wecom: { zh: '企业微信', en: 'WeCom' },
  rokid: { zh: 'Rokid 眼镜', en: 'Rokid' },
};

function channelLabel(carrier, zh) {
  const label = CHANNEL_LABEL[String(carrier || '').trim()];
  return label ? (zh ? label.zh : label.en) : '';
}

/** 门户渠道：接线员线路的 carrier（ADR-0042 决策 1）；接线员线路不存在即未接渠道。 */
function portalCarrier(workspaceConfig) {
  const operatorThreadId = String(workspaceConfig?.operatorThreadId || '').trim();
  if (!operatorThreadId) return '';
  const line = (Array.isArray(workspaceConfig?.lines) ? workspaceConfig.lines : [])
    .find((item) => String(item?.boundTarget?.threadId || '') === operatorThreadId && typeof item?.carrier === 'string' && item.carrier.trim());
  return line ? line.carrier.trim() : '';
}

/**
 * 卡片底部的渠道标签：门户代理接的渠道在前，其后按线路顺序取各线路配置的渠道，去重。
 * 只列在用的渠道——配置里填了凭证但没有线路在用的渠道不列。
 */
export function inUseChannels(carrier, lines) {
  const seen = new Set();
  const out = [];
  for (const id of [carrier, ...(Array.isArray(lines) ? lines : []).map((line) => line?.carrier)]) {
    const value = String(id || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

async function loadLines(ctx) {
  const res = await fetch('/protoclaw/im_workspace_bundle');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bundle = await res.json();
  const workspaceConfig = bundle?.workspaceConfig || {};
  const carrier = portalCarrier(workspaceConfig);
  const lines = (Array.isArray(workspaceConfig.lines) ? workspaceConfig.lines : [])
    .filter((line) => line && (line.id || line.label))
    .map((line) => ({
      id: String(line.id || ''),
      label: String(line.label || line.id || ''),
      carrier: String(line.carrier || ''),
      bound: line.boundTarget && line.boundTarget.agentId && line.boundTarget.threadId
        ? { agentId: String(line.boundTarget.agentId), threadId: String(line.boundTarget.threadId) }
        : null,
    }));
  return {
    connected: Boolean(ctx.isAgentConnected(AGENT_ID)),
    carrier,
    lines,
    channels: inUseChannels(carrier, lines),
  };
}

/** 线路绑到哪：工作空间名 › 线程标题（线程清单未就绪时退回 threadId）。 */
function boundLabel(bound, ctx) {
  const workspaceName = ctx.workspaces().find((item) => item.id === bound.agentId)?.name || bound.agentId;
  const thread = ctx.thread(bound.threadId);
  const threadTitle = String(thread?.title || thread?.headSessionTitle || '').trim() || bound.threadId;
  return `${workspaceName} › ${threadTitle}`;
}

function lineRow(line, ctx) {
  const zh = ctx.isZh;
  const carrier = channelLabel(line.carrier, zh);
  if (!line.bound) {
    return `<div class="hd-row"><span class="hd-row-label">${escapeHtml(line.label)}</span>`
      + `<span class="hd-row-main"><span class="hd-row-title">${escapeHtml(zh ? '空闲' : 'Idle')}</span></span>`
      + `<span class="hd-meta">${escapeHtml(carrier)}</span></div>`;
  }
  return `<button class="hd-row" type="button" data-action="${ctx.action('openLine')}" data-thread="${escapeHtml(line.bound.threadId)}" data-agent="${escapeHtml(line.bound.agentId)}">`
    + `<span class="hd-row-label">${escapeHtml(line.label)}</span>`
    + `<span class="hd-row-main"><span class="hd-row-title">${escapeHtml(boundLabel(line.bound, ctx))}</span></span>`
    + `<span class="hd-meta">${escapeHtml(carrier)}</span>`
    + '</button>';
}

function portalStatusHtml(data, zh) {
  const portal = data?.carrier ? channelLabel(data.carrier, zh) : '';
  return `<h3 class="hd-title"><span class="hd-status">${dotHtml(data?.connected ? 'on' : 'bad')}${escapeHtml(data?.connected
    ? (portal ? (zh ? `${portal} 门户运行中` : `${portal} portal running`) : (zh ? '门户运行中' : 'Portal running'))
    : (zh ? '门户未启动' : 'Portal stopped'))}</span></h3>`;
}

function renderLines(data, ctx) {
  const zh = ctx.isZh;
  const lines = Array.isArray(data?.lines) ? data.lines : [];
  const status = portalStatusHtml(data, zh);
  const chips = (Array.isArray(data?.channels) ? data.channels : [])
    .map((id) => `<span class="hd-chip">${escapeHtml(channelLabel(id, zh))}</span>`).join('');
  if (ctx.span.cols === 1) {
    const bound = lines.filter((line) => line.bound).length;
    const count = bound === 0
      ? (zh ? `${lines.length} 条线路，均空闲` : `${lines.length} lines, all idle`)
      : bound === lines.length
        ? (zh ? `${lines.length} 条线路，均已接线` : `${lines.length} lines, all wired`)
        : (zh ? `${lines.length} 条线路 · ${bound} 条已接线` : `${lines.length} lines · ${bound} wired`);
    return status + `<div class="hd-sub">${escapeHtml(count)}</div>` + `<div class="hd-foot">${chips}</div>`;
  }
  const rows = lines.length
    ? lines.slice(0, LINES).map((line) => lineRow(line, ctx)).join('')
    : `<div class="hd-sub">${escapeHtml(zh ? '还没有线路。' : 'No lines yet.')}</div>`;
  return status + `<div class="hd-list">${rows}</div>` + (chips ? `<div class="hd-foot">${chips}</div>` : '');
}

const linesWidget = {
  id: 'qqbot.lines',
  title: { zh: '线路', en: 'Lines' },
  description: { zh: '接线员的线路与门户状态', en: 'Operator lines and portal status' },
  sizes: ['1x1', '2x1'],
  defaultSize: '2x1',
  refreshMs: 15000,
  load: loadLines,
  render: renderLines,
  actions: {
    openLine: (el, event, ctx) => {
      const threadId = String(el?.dataset?.thread || '');
      const agentId = String(el?.dataset?.agent || '');
      if (threadId && agentId && ctx) return ctx.openThread(agentId, threadId);
      return undefined;
    },
  },
};

// ── 线路 · 色块（同一份线路数据的状态色块形态；默认不上桌，由用户在「添加组件」里加）──

function lineTile(line, ctx) {
  const zh = ctx.isZh;
  const carrier = channelLabel(line.carrier, zh) || line.carrier || '—';
  const target = line.bound ? boundLabel(line.bound, ctx) : (zh ? '空闲' : 'Idle');
  const inner = `<span class="hd-tile-top"><span class="hd-tile-ch">${escapeHtml(carrier)}</span>${dotHtml(line.bound ? 'on' : 'idle')}</span>`
    + `<b class="hd-tile-name">${escapeHtml(line.label)}</b>`
    + `<small class="hd-tile-sub">${escapeHtml(target)}</small>`;
  if (!line.bound) return `<div class="hd-tile is-idle">${inner}</div>`;
  return `<button class="hd-tile" type="button" data-action="${ctx.action('openLine')}" data-thread="${escapeHtml(line.bound.threadId)}" data-agent="${escapeHtml(line.bound.agentId)}" title="${escapeHtml(line.label + ' → ' + target)}">${inner}</button>`;
}

function renderLineTiles(data, ctx) {
  const zh = ctx.isZh;
  const lines = Array.isArray(data?.lines) ? data.lines : [];
  const tiles = lines.length
    ? lines.slice(0, 4).map((line) => lineTile(line, ctx)).join('')
    : `<div class="hd-sub">${escapeHtml(zh ? '还没有线路。' : 'No lines yet.')}</div>`;
  return `<div class="hd-tiles is-2">${tiles}</div>`;
}

const lineTilesWidget = {
  id: 'qqbot.line-tiles',
  title: { zh: '线路 · 色块', en: 'Lines · tiles' },
  description: { zh: '线路的状态色块：渠道、目标、状态一眼扫', en: 'The same lines as status tiles: channel, target and state at a glance' },
  sizes: ['2x1'],
  defaultSize: '2x1',
  defaultHidden: true,
  refreshMs: 15000,
  load: loadLines,
  render: renderLineTiles,
  actions: {
    openLine: (el, event, ctx) => {
      const threadId = String(el?.dataset?.thread || '');
      const agentId = String(el?.dataset?.agent || '');
      if (threadId && agentId && ctx) return ctx.openThread(agentId, threadId);
      return undefined;
    },
  },
};

export default {
  id: AGENT_ID,
  label: { zh: 'IM 渠道', en: 'IM Channels' },
  icon: 'bot',
  widgets: [linesWidget, lineTilesWidget],
};

// 仅测试引用
export const __qqbotWidgets = { linesWidget, lineTilesWidget, portalCarrier, inUseChannels, renderLines, renderLineTiles };
