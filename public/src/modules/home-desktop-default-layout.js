/**
 * home-desktop-default-layout.js — 首页桌面的系统默认布局（产品数据，没有逻辑）
 *
 * 存档里没有 desktop 节（首次打开）、「恢复默认布局」、读取失败的兜底都用这一份。
 * 单独成模块是为了守住一条边界：桌面壳（home-desktop.js）与布局存储
 * （home-desktop-store.js）是通用机制，不认识任何具体工作空间；而默认布局是产品
 * 定下的首屏编排，必然引用清单里带提供方前缀的组件 id——这些 id 只出现在这里和
 * plugin-manifest.js 的清单里（test/frontend-widget-manifest.test.js 守护）。
 *
 * 规则：
 *   order        引用小组件清单里的组件；清单里之后新增的组件不在这里，由
 *                resolveDesktopCards 按声明序追加，不用改这里
 *   sizes        只给「默认档不是想要的那一档」的组件写
 *   hidden       默认不上桌、但不是 defaultHidden 的组件
 *   widgetState  只放需要默认就生效的组件自管状态（应用入口的图标顺序；这里列的
 *                工作空间 id 取自工作空间清单，没列的排在后面）
 */
export function defaultDesktopLayout() {
  return {
    order: [
      'claw.hero',
      'claw.usage',
      'programming-helper.recent',
      'claw.apps',
      'memo.reminders',
      'creative-workshop.projects',
      'claw.usage-trend',
      'qqbot.lines',
      'claw.system',
      'claw.runtimes',
      'agent-studio.features',
    ],
    sizes: {
      'claw.usage': '2x2',
      'programming-helper.recent': '1x1',
      'memo.reminders': '1x1',
      'claw.apps': '2x1',
      'qqbot.lines': '1x1',
    },
    hidden: ['claw.clock'],
    added: [],
    widgetState: {
      'claw.apps': { order: ['claw-guide', 'agent-studio', 'programming-helper', 'creative-workshop', 'qqbot', 'memo'] },
    },
  };
}
