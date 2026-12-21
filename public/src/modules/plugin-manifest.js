/**
 * plugin-manifest.js — APP 前端插件清单
 *
 * 宿主需要知道「哪个 APP 的界面在哪个模块里，才能按需装载」。插件文件本身
 * 无法在被加载之前声明自己，所以清单必须由宿主侧持有。
 *
 * 新增 APP 前端插件时在此登记一行；agentId 与 metadata.json 的 id 一致。
 *
 * ESM 迁移状态（P4 T3 批次）：**已转 ESM**，原 classic 标签删除。
 * 时序审计（R1–R4 + S）：本文件是纯声明（一张清单 + 一个纯解析函数），顶层
 * 无 DOM 查询、无事件注册、无网络、无状态写入——加载相 → 模块求值相不改变
 * 任何可观测行为；无 sloppy 依赖（无隐式全局、无 with、无顶层 this）。
 *
 * 桥键（domain `plugin-manifest`，注册相位 = 模块求值相）：
 *   - `resolveAgentPlugin` ← app-ui.js（classic）：`window.resolveAgentPlugin?.(agent.id)`
 *     与 `ClawHost.setPluginResolver(...)` 的闭包体。两处都是渲染 / 插件装载
 *     回调里的运行时调用，晚于模块求值，无 classic 相触达点。
 *   注销条件：app-ui 迁 ESM 并改具名 import 后注销本桥键。
 *
 * `ClawPluginManifest` 生产零外部读者（清单只经 resolveAgentPlugin 解析），
 * 按配方步 2 收敛为模块私有：不导出、不上桥。
 */

const ClawPluginManifest = {
  // url 相对站点根解析（不是相对某个模块文件），避免随调用点漂移
  memo: { id: 'memo', url: '/src/plugins/memo/index.js' },
  'claw-guide': { id: 'claw-guide', url: '/src/plugins/claw-guide/guide-docset.js' },
  'agent-studio': { id: 'agent-studio', url: '/src/plugins/agent-studio/index.js' },
  coder: { id: 'coder', url: '/src/plugins/coder/index.js' },
};

/** 返回该 agent 需要的插件描述，没有则返回 null。 */
export function resolveAgentPlugin(agentId) {
  const key = String(agentId || '');
  const entry = ClawPluginManifest[key];
  if (!entry) return null;
  return typeof entry === 'string' ? { id: key, url: entry } : { id: entry.id || key, url: entry.url };
}

// ── 首页桌面小组件提供方清单（ADR-0043）─────────────────────────────
// 与 APP 界面插件同理：提供方模块在加载前无法自荐，清单由宿主持有。key 是提供方
// id——工作空间的 agentId，或 `claw`（Claw 自己的系统组件）。一个工作空间要向
// 首页桌面提供小组件，就在自己的 `public/src/widgets/<agentId>.js` 里导出描述符，
// 并在这里登记一行；桌面壳按清单装载，不认识任何具体工作空间。
// 声明顺序 = 未自定义布局时桌面卡片的默认分组顺序（提供方内按模块声明顺序）：
// 先各工作空间自己的组件，Claw 的系统组件收尾（应用入口是宽卡，落在桌面底部，
// 像手机桌面的 Dock）。用户整理后以布局数据为准。
const ClawWidgetManifest = {
  'programming-helper': { id: 'programming-helper', url: '/src/widgets/programming-helper.js' },
  coder: { id: 'coder', url: '/src/widgets/coder.js' },
  memo: { id: 'memo', url: '/src/widgets/memo.js' },
  qqbot: { id: 'qqbot', url: '/src/widgets/qqbot.js' },
  'agent-studio': { id: 'agent-studio', url: '/src/widgets/agent-studio.js' },
  'creative-workshop': { id: 'creative-workshop', url: '/src/widgets/creative-workshop.js' },
  claw: { id: 'claw', url: '/src/widgets/claw.js' },
};

/** 全部小组件提供方，按清单声明顺序。 */
export function resolveWidgetProviders() {
  return Object.keys(ClawWidgetManifest).map((key) => {
    const entry = ClawWidgetManifest[key];
    return { id: entry.id || key, url: entry.url };
  });
}

const bridged = { resolveAgentPlugin };
window.KernelState.defineKey('plugin-manifest', 'resolveAgentPlugin', bridged.resolveAgentPlugin);
window.KernelState.claim('plugin-manifest', {
  get: (key) => bridged[key],
  set: (key, value) => { bridged[key] = value; },
});
