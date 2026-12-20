/**
 * ui-prefs-client.js — `/api/feature-ui/ui-prefs` 的共享读取（首屏去重）。
 *
 * 服务端按工作空间存一份 prefs（presentation / layout / panelPrefs 三节），
 * 首屏有两个 ESM 消费方各自拉同一个 URL：rail-customize（呈现配置，模块求值期
 * 就按 home 拉一次）与 panel-layout-store（布局记录，主视图渲染时拉）。两者
 * 需要的是同一份 JSON，这里按 agentId 合并：在飞请求复用，已取回的结果短 TTL
 * 内复用；写入方（presentation / layout / panel-prefs 的 PUT）成功后调
 * invalidateUiPrefs(agentId) 作废缓存，下一次读取重新落网。
 *
 * 缓存按 window 分域（WeakMap）：缓存随页面生命周期走，测试里每个用例换一份
 * window 桩时互不串扰，不需要额外的重置钩子。
 *
 * claw-host 的 panelPrefs 也在读同一个 URL，但只在面板交互时触发，不在首屏
 * 路径上，暂不接入本客户端。
 */
const TTL_MS = 10_000;

// window → { entries: Map<agentId, { at, prefs }>, inflight: Map<agentId, Promise>, versions: Map<agentId, number> }
const realms = new WeakMap();

function realm() {
  const host = (typeof window !== 'undefined' && window) || globalThis;
  let state = realms.get(host);
  if (!state) {
    state = { entries: new Map(), inflight: new Map(), versions: new Map() };
    realms.set(host, state);
  }
  return state;
}

/**
 * 读一个工作空间的 prefs（`{ presentation?, layout?, panelPrefs? }`）。
 * 失败（非 2xx / 解析失败）以拒绝结束，与直接 fetch 的行为一致；失败不入缓存。
 */
export function fetchUiPrefs(agentId) {
  const id = String(agentId || '');
  const state = realm();
  const cached = state.entries.get(id);
  if (cached && Date.now() - cached.at < TTL_MS) return Promise.resolve(cached.prefs);
  const pending = state.inflight.get(id);
  if (pending) return pending;

  // 版本号在失效（一次写入落盘）时递增：失效之前发出的请求即使后到也不得写回缓存。
  const version = state.versions.get(id) || 0;
  const request = fetch('/api/feature-ui/ui-prefs?agentId=' + encodeURIComponent(id))
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error('HTTP ' + res.status))))
    .then((body) => {
      const prefs = (body && body.prefs) || {};
      if ((state.versions.get(id) || 0) === version) state.entries.set(id, { at: Date.now(), prefs });
      return prefs;
    });
  const tracked = request.finally(() => {
    if (state.inflight.get(id) === tracked) state.inflight.delete(id);
  });
  state.inflight.set(id, tracked);
  return tracked;
}

/** 该工作空间的 prefs 已被本页写改：作废缓存与在飞结果的可缓存资格。 */
export function invalidateUiPrefs(agentId) {
  const id = String(agentId || '');
  const state = realm();
  state.versions.set(id, (state.versions.get(id) || 0) + 1);
  state.entries.delete(id);
}

/** 测试用：清空当前 window 域的缓存。 */
export function __resetUiPrefsClientForTest() {
  const state = realm();
  state.entries.clear();
  state.inflight.clear();
  state.versions.clear();
}

export const __uiPrefsClientConstants = { TTL_MS };
