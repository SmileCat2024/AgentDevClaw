// 现场上下文来源：宿主层（app-ui.js 的 files 面板）在 mountBody 交给面板的容器上分发
// claw:files-scene-context，事件不冒泡。监听必须绑在同一个容器对象上——挂在 window 上
// 收不到；多实例并存时 window 级监听还会收到别的实例的事件。
// 监听在 React 渲染之前同步注册：事件先于组件订阅到达时先暂存最新一份，订阅时补投，不丢更新。

export type Identity = { agentId: string; sessionId: string };

export type PanelContext = {
  identity?: Identity;
  instanceKey?: string;
  pinned?: boolean;
  /** 恢复输入：壳层按布局记录创建实例时下发记录里的内容地址，否则 null（ADR-0060 决策 5）。 */
  address?: unknown;
  /** 向壳层报告本实例当前内容地址（ADR-0057 请求形状的普通对象），null 清除；壳层做同值合并。 */
  setAddress?: (next: unknown) => void;
};

export type SceneContextSource = {
  /** 订阅现场上下文；订阅前已到达过上下文时，先补投最新一份。返回取消订阅函数。 */
  subscribe: (listener: (next: PanelContext) => void) => () => void;
  /** 订阅打开请求；订阅前到达的请求按序保留，返回取消订阅函数。 */
  subscribeNavigation: (listener: (request: NavigationRequest) => void) => () => void;
  /** 卸载时摘除容器上的监听。 */
  dispose: () => void;
};

export type NavigationRequest = { target: { path: string }; params?: { line?: number } };

export function createSceneContextSource(host: EventTarget): SceneContextSource {
  let latest: PanelContext | null = null;
  let listener: ((next: PanelContext) => void) | null = null;
  const pendingNavigations: NavigationRequest[] = [];
  let navigationListener: ((request: NavigationRequest) => void) | null = null;
  const onNavigate = (event: Event) => {
    const request = (event as CustomEvent<NavigationRequest>).detail;
    if (!request) return;
    if (navigationListener) navigationListener(request);
    else {
      pendingNavigations.push(request);
      if (pendingNavigations.length > 32) pendingNavigations.shift();
    }
  };
  const onSceneContext = (event: Event) => {
    const next = (event as CustomEvent<PanelContext>).detail;
    if (!next) return;
    latest = next;
    listener?.(next);
  };
  host.addEventListener('claw:files-scene-context', onSceneContext);
  host.addEventListener('claw:files-navigate', onNavigate);
  return {
    subscribe(nextListener) {
      listener = nextListener;
      if (latest) nextListener(latest);
      return () => { listener = null; };
    },
    subscribeNavigation(nextListener) {
      navigationListener = nextListener;
      for (const pending of pendingNavigations.splice(0)) nextListener(pending);
      return () => { navigationListener = null; };
    },
    dispose() {
      listener = null;
      navigationListener = null;
      host.removeEventListener('claw:files-scene-context', onSceneContext);
      host.removeEventListener('claw:files-navigate', onNavigate);
    },
  };
}
