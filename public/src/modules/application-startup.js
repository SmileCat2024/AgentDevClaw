import { markWorkbenchStartup } from './startup-report.js';

// Called only after the existing authentication promise settles. First paint
// and foreground listeners remain installed synchronously by classic bootstrap.
export function createApplicationStartup(host) {
  async function startApplication() {
    markWorkbenchStartup('startupBeginMs');
    await host.waitViewer();
    const templatesLoaded = await host.loadTemplates();
    // loadAgents 内部同步完成首屏带数据渲染（侧栏 renderList / 面板 renderPanel
    // 与 selectSurface → renderCurrentMainView），因此返回时刻即「首屏可用」：
    // 后续的桌面打开意图、MCP 与轮询都不影响用户此刻能操作什么。
    await host.loadAgents();
    host.reportInteractive();
    await host.consumeDesktopOpen();
    if (!templatesLoaded) {
      host.log('[Viewer] Retrying to load feature templates after agent loaded...');
      await host.reloadTemplates();
    }
    await host.loadMcp(false);
    host.poll();
  }
  return { startApplication };
}
