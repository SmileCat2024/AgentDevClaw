/**
 * Rail panels golden test — Phase C「右栏面板实现去全局化」的行为钉子。
 *
 * 钉什么：注册表里的面板全集与每个面板的元数据（when / label /
 * description / preserveOnReRender / title 双语）。注册代码搬家（中央注册
 * → 模块自注册）不许改变这份快照；增删面板或改元数据必须显式更新金样本。
 *
 * 刻意不钉注册顺序：三个消费方全部按 id 查找，不按注册顺序消费——
 * renderCurrentMainView 用 getAvailable 做可见性过滤（Set 成员判断）、
 * rail-customize 的清单成员判断与 label/description 元数据读取都是按 id。
 * 边栏按钮顺序来自 index.html 静态标记 + localStorage 配置
 * （rail-customize.js 的 CUSTOMIZABLE_PANEL_ORDER），与注册顺序无关。
 * 因此模块自注册导致的注册顺序变化不是用户可见行为变化。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFrontendSandbox, sourceBetween } from './helpers/frontend-vm.js';

function readModule(relPath) {
  return fs.readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
}

/**
 * 注册面住址登记：每个面板的注册代码住在哪个文件、如何提取与执行。
 * Phase C 迁移只改这里的住址（注册代码从 app-ui 中央块搬进实现模块时，
 * 在此登记新住址），金样本断言本身不变。
 */
const REGISTRATION_HOMES = [
  {
    id: 'app-ui 中央注册',
    file: 'public/src/app-ui.js',
    start: "registerFeaturePanel('files'",
    end: '// Sidebar Toggle + narrow-width drawer backdrop',
    // scenes 能力经模块顶部 import 的 filesSceneCapability 注入（files-scenes
    // 域）：金样本只执行注册块，按同语义给出沙箱内绑定（先例：bg-panel 的
    // getCurrentLanguage）。快照钉 scenes 在场，不展开其内部钩子。
    prefix: 'const filesSceneCapability = {};\n    registerFeaturePanel = (id, panel) => window.ClawPanels.register(id, panel);',
    suffix: '',
  },
  {
    id: '懒面板声明清单',
    file: 'public/src/modules/panel-plugins.js',
    start: 'const DECLARATIONS = [',
    end: null,
    prefix: 'const getCurrentLanguage = () => currentLanguage;',
    suffix: '',
  },
  {
    id: 'git 插件声明',
    file: 'public/src/panel-plugins/git.js',
    start: 'export default {',
    end: null, // 至文件尾
    esm: true, // export default → 赋值，panels 声明按 activatePlugin 同语义注册
    prefix: '',
    suffix: '',
  },
  {
    id: 'bg 自注册',
    file: 'public/src/modules/bg-panel.js',
    start: "window.ClawHost.panels.register('bg'",
    end: '// 启动徽标轮询',
    // bg-panel 已迁 ESM（P4 L3）：注册块的 title() 经模块顶部 import 的
    // getCurrentLanguage 取语言；金样本只执行注册块，按同语义给出沙箱内绑定。
    prefix: 'const getCurrentLanguage = () => currentLanguage;',
    suffix: '',
  },
  {
    id: 'workshop-preview 插件声明',
    file: 'public/src/panel-plugins/workshop-preview.js',
    start: "export default {",
    end: null,
    esm: true,
    activate: true,
    prefix: 'const mountBody = () => {}; const unmountBody = () => {}; const panels = new WeakMap(); const t = (zh, en) => currentLanguage === "zh" ? zh : en;',
    suffix: '',
  },
  {
    id: 'session-controls 插件声明',
    file: 'public/src/panel-plugins/session-controls.js',
    start: 'export default {',
    end: null, // 至文件尾
    esm: true, // export default → 赋值，panels 声明按 activatePlugin 同语义注册
    prefix: '',
    suffix: '',
  },
];

/** 在沙箱里执行全部注册面，返回序列化后的注册表快照。 */
function captureRegistrySnapshot() {
  const ctx = createFrontendSandbox({ t: (key) => `t:${key}` });
  ctx.loadSource('public/src/modules/claw-host.js');
  ctx.loadSource('public/src/modules/right-panel-registry.js');

  for (const home of REGISTRATION_HOMES) {
    let block = sourceBetween(readModule(home.file), home.start, home.end);
    if (home.esm) {
      // 插件形态：把静态声明转成沙箱可执行代码，再经宿主激活路径注册，
      // 让 register 与懒声明占位按生产规则合流。
      block = block
        .replace(/export\s*\{[^}]*\};?/gs, '')
        .replace(/export\s+const\s+/g, 'const ')
        .replace('export default', 'window.__pluginDecl =');
      block += home.activate
        ? `window.ClawHost.activatePlugin(window.__pluginDecl.id, window.__pluginDecl, '/src/panel-plugins/workshop-preview.js');`
        : `for (const [pid, p] of Object.entries(window.__pluginDecl.panels)) {
            window.ClawHost.panels.register(pid, p, window.__pluginDecl.id);
          }`;
    }
    ctx.run(`(() => { ${home.prefix}${block}${home.suffix} })()`);
  }

  return JSON.parse(ctx.run(`
    (() => {
      const panels = window.ClawPanels.getAll();
      const titles = (lang) => { currentLanguage = lang; return panels.map(p => String(p.title())); };
      const zh = titles('zh');
      const en = titles('en');
      return JSON.stringify(panels.map((p, i) => ({
        id: p.id,
        when: p.when,
        label: p.label ?? null,
        description: p.description ?? null,
        preserveOnReRender: p.preserveOnReRender === true,
        renderIsFunction: typeof p.render === 'function',
        mountBodyHas: typeof p.mountBody === 'function',
        unmountBodyHas: typeof p.unmountBody === 'function',
        scenesHas: p.scenes != null,
        onOpenHas: typeof p.onOpen === 'function',
        onCloseHas: typeof p.onClose === 'function',
        iconHas: typeof p.icon === 'string' && p.icon.includes('<svg'),
        order: p.order ?? null,
        titleZh: zh[i],
        titleEn: en[i],
      })));
    })()
  `));
}

const byId = (a, b) => a.id.localeCompare(b.id);

test('rail panel registry matches the golden snapshot', () => {
  const actual = captureRegistrySnapshot().sort(byId);
  assert.deepEqual(actual, [...GOLDEN_SNAPSHOT].sort(byId));
});

test('every rail button in index.html maps to a registered panel', () => {
  // P2b 起 rail 面板按钮由 syncRailButtons 按注册表生成，index.html 不再
  // 手写 data-panel 按钮。此断言转为守门：静态手写按钮一旦回归即拒绝
  // （它们绕过注册表元数据，icon/order/生命周期都会漂移）。
  const html = readModule('public/index.html');
  const buttonIds = [...html.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(buttonIds, [], 'rail panel buttons must be generated from the registry, not hand-written in index.html');
});

const GOLDEN_SNAPSHOT = [
  { id: 'files', when: { agentIds: ['programming-helper', 'creative-workshop'], surfaces: ['chat'] }, label: { zh: '文件', en: 'Files' }, description: { zh: '浏览当前会话工作目录', en: 'Browse the current session directory' }, preserveOnReRender: false, renderIsFunction: false, mountBodyHas: true, unmountBodyHas: true, scenesHas: true, iconHas: true, order: 5, onOpenHas: false, onCloseHas: false, titleZh: '文件', titleEn: '文件' },
  { id: 'workshop-preview', when: { agentIds: ['creative-workshop'], surfaces: ['chat'] }, label: { zh: '创作预览', en: 'Creative preview' }, description: { zh: '当前画面与渲染任务', en: 'Current work and renders' }, preserveOnReRender: false, renderIsFunction: false, mountBodyHas: true, unmountBodyHas: true, scenesHas: false, iconHas: true, order: 15, onOpenHas: false, onCloseHas: false, titleZh: '创作预览', titleEn: 'Creative preview' },
  { id: 'workspace', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '文件结构', en: 'Structure' }, description: { zh: '项目文件树', en: 'Project file tree' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: null, onOpenHas: false, onCloseHas: false, titleZh: 't:panel_structure', titleEn: 't:panel_structure' },
  { id: 'plan', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '计划', en: 'Plan' }, description: { zh: '任务与计划列表', en: 'Tasks and plan list' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: 10, onOpenHas: false, onCloseHas: false, titleZh: 't:panel_plan', titleEn: 't:panel_plan' },
  { id: 'git', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '源代码管理', en: 'Source Control' }, description: { zh: 'Git 状态与操作', en: 'Git status and operations' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: 30, onOpenHas: true, onCloseHas: false, titleZh: '源代码管理', titleEn: 'Source Control' },
  { id: 'bg', when: { agentIds: ['programming-helper'], surfaces: ['chat'] }, label: { zh: '后台任务', en: 'Background' }, description: { zh: 'bash_bg 后台任务实时状态', en: 'Live bash_bg task status' }, preserveOnReRender: false, renderIsFunction: false, mountBodyHas: true, unmountBodyHas: true, scenesHas: false, iconHas: true, order: 40, onOpenHas: true, onCloseHas: true, titleZh: '后台任务', titleEn: 'Background' },
  { id: 'monitor', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '监控', en: 'Monitor' }, description: { zh: '运行状态监控', en: 'Runtime status monitor' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: null, onOpenHas: false, onCloseHas: false, titleZh: 't:panel_monitor', titleEn: 't:panel_monitor' },
  { id: 'hooks', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '功能', en: 'Features' }, description: { zh: 'Feature 功能面板', en: 'Feature panel' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: 60, onOpenHas: false, onCloseHas: false, titleZh: 't:panel_features', titleEn: 't:panel_features' },
  { id: 'inspector', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '反向钩子', en: 'Reverse Hooks' }, description: { zh: 'Hook 检查器', en: 'Hook inspector' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: 70, onOpenHas: false, onCloseHas: false, titleZh: 't:panel_reverse_hooks', titleEn: 't:panel_reverse_hooks' },
  { id: 'logs', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '日志', en: 'Logs' }, description: { zh: '运行日志', en: 'Runtime logs' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: 80, onOpenHas: true, onCloseHas: false, titleZh: 't:panel_logs', titleEn: 't:panel_logs' },
  { id: 'preflight', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '装配预检', en: 'Preflight' }, description: null, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: false, order: null, onOpenHas: false, onCloseHas: false, titleZh: '装配预检', titleEn: '装配预检' },
  { id: 'mcp', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: 'MCP', en: 'MCP' }, description: { zh: 'MCP 服务端', en: 'MCP servers' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: null, onOpenHas: true, onCloseHas: false, titleZh: 't:panel_mcp', titleEn: 't:panel_mcp' },
  { id: 'session-controls', when: { agentIds: null, surfaces: ['chat'] }, label: { zh: '会话控制', en: 'Session Controls' }, description: { zh: 'API 重试与输出风格', en: 'API retries and output styles' }, preserveOnReRender: false, renderIsFunction: true, mountBodyHas: false, unmountBodyHas: false, scenesHas: false, iconHas: true, order: 20, onOpenHas: false, onCloseHas: false, titleZh: '会话控制', titleEn: 'Session Controls' },
];
