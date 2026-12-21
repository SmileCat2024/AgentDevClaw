/**
 * agent-studio.js — Agent Studio 向首页桌面提供的小组件
 *
 * 边界：只表达 Agent Studio 自己的东西——feature 注册表里的 feature 与其状态。
 * 模块只依赖注入的 ctx 与共用小件（widget-ui），不 import 桌面壳，也不 import
 * Studio 的界面插件；端点与数据归本模块：feature 清单走 workspace_state 的
 * studioFeatures 投影（服务端从注册表 features.json 读出，与 Studio 首页同一份）。
 * 首页只读：状态由运行证据推进，不在首页改。
 */
import { escapeHtml } from '../modules/widget-ui.js';

const AGENT_ID = 'agent-studio';

function updatedAtOf(feature) {
  const n = Number(feature?.updatedAt);
  return Number.isFinite(n) ? n : Date.parse(feature?.updatedAt) || 0;
}

/** feature 按最近更新倒序。 */
function featuresOf(list) {
  return (Array.isArray(list) ? list : [])
    .filter((feature) => feature && feature.id)
    .sort((a, b) => updatedAtOf(b) - updatedAtOf(a));
}

async function loadFeatures() {
  const res = await fetch(`/protoclaw/workspace_state?agentId=${AGENT_ID}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const state = await res.json();
  return { features: featuresOf(state?.studioFeatures) };
}

function renderFeatures(data, ctx) {
  const zh = ctx.isZh;
  const features = Array.isArray(data?.features) ? data.features : [];
  const live = features.filter((feature) => feature.directoryExists !== false);
  const verified = live.filter((feature) => feature.status === 'verified' || feature.status === 'snapshotted').length;
  // 只声明 1×1 一档：计数 + 已验证数量；打开 Studio 走卡头右上角的悬停按钮（缺省导航到提供方）。
  return `<div class="hd-stat"><strong>${live.length}</strong><small>${escapeHtml(zh ? '个 feature' : 'features')}</small></div>`
    + `<div class="hd-sub">${escapeHtml(zh ? `${verified} 个已验证` : `${verified} verified`)}</div>`;
}

const featuresWidget = {
  id: 'agent-studio.features',
  title: { zh: 'Feature', en: 'Features' },
  description: { zh: '注册表里的 feature 与状态', en: 'Features in the registry and their state' },
  sizes: ['1x1'],
  defaultSize: '1x1',
  refreshMs: 30000,
  load: loadFeatures,
  render: renderFeatures,
};

export default {
  id: AGENT_ID,
  label: { zh: 'Agent Studio', en: 'Agent Studio' },
  icon: 'layers',
  widgets: [featuresWidget],
};

// 仅测试引用
export const __agentStudioWidgets = { featuresWidget, featuresOf, renderFeatures };
