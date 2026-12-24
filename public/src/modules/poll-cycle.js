// Global maintenance precedes the focused/no-focus branch exactly as before.
export function createPollCycle(host) {
  async function runPollCycle() {
    try {
      if (host.switching()) { host.schedule(host.fastInterval()); return; }
      if (!host.sseActive() && host.now() - host.lastChoiceCheck() > 3000) {
        host.setChoiceCheck(host.now());
        host.checkChoices().catch(error => host.warn(error));
      }
      host.refreshRemote();
      // 模板链路有待处理项（映射未就绪，或映射给了 URL 但模块装载失败）才重试；
      // 判据由 template-engine 持有（hasPendingTemplateLoads），不再只看映射是否
      // 为空——单模板 import 失败也要能自愈。
      if (host.templatesPending() && host.now() - host.lastTemplateReload() > 3000) {
        host.setTemplateReload(host.now());
        await host.reloadTemplates();
      }
      if (!host.runtimeId()) {
        await host.noFocus();
        host.schedule(host.interval());
        return;
      }
      await host.runtime();
    } catch (error) {
      host.warn('Polling failed, keeping last known connection state:', error);
      host.schedule(host.interval());
    }
  }
  return { runPollCycle };
}
