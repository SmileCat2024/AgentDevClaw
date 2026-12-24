/** 按需装载仍为 classic 的 IM、编排脚本；首屏空闲时只预取 IM。 */

// 站点根：document.baseURI 已按 app-base-bootstrap 注入的 <base href> 带上部署子路径。
// 不用 import.meta.url——打包后本模块来自 /src/__bundle_main.js，那些相对路径会算错。
function siteBaseHref() {
  const fromDocument = globalThis.document?.baseURI;
  if (typeof fromDocument === 'string' && fromDocument) return fromDocument;
  const fromLocation = globalThis.location?.href;
  if (typeof fromLocation === 'string' && fromLocation) return fromLocation;
  return 'http://localhost/';
}

const SITE_BASE = siteBaseHref();
const MODULE_BASE = new URL('./src/modules/', SITE_BASE);
const FLOW_EDITOR_URL = new URL('./flow-editor.js', SITE_BASE).href;

const DOMAINS = {
  im: {
    // dispatch-* 被 im-ui 消费（调度概览），与 IM 界面同批。
    scripts: ['dispatch-ui.js', 'dispatch-actions.js', 'im-ui.js', 'im-actions.js'],
    ready: () => typeof window.isIMWorkspaceConfigEditor === 'function',
  },
  flow: {
    scripts: [FLOW_EDITOR_URL],
    ready: () => Boolean(window.ClawFlowEditor),
  },
};

/** agentId → 懒装载域。home 的 dashboard、其它工作空间仍在首屏图里，不在此列。 */
const AGENT_DOMAIN = {
  qqbot: 'im',
};

const PREFETCH_DOMAINS = ['im'];

/** 已发起的装载（按域去重）；失败后清空以便下次重试。 */
const inFlight = new Map();

function scriptUrl(script) {
  if (!script) return null;
  return script.startsWith('http') || script.startsWith('/') ? script : new URL(script, MODULE_BASE).href;
}

function injectScript(url) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = url;
    el.async = false; // script-inserted 脚本按插入顺序执行
    el.onload = () => resolve(true);
    el.onerror = () => reject(new Error(`[lazy-domains] 脚本装载失败：${url}`));
    document.head.append(el);
  });
}

export function domainForAgent(agentId) {
  const id = String(agentId || '').trim();
  return AGENT_DOMAIN[id] || null;
}

export function isLoaded(domain) {
  const spec = DOMAINS[domain];
  return spec ? spec.ready() : true;
}

/**
 * 确保某域脚本已装载。
 * @param {string} domain
 * @returns {Promise<boolean>} true=就绪（本次装载或原本就绪），false=域不存在或失败
 */
export function ensure(domain) {
  const spec = DOMAINS[domain];
  if (!spec) return Promise.resolve(false);
  if (spec.ready()) return Promise.resolve(true);
  if (inFlight.has(domain)) return inFlight.get(domain);

  // 串行注入：同一域内的脚本有顺序依赖，并行插入会打乱执行序。
  // 逐个注入而不按 ready() 短路——域内靠后的脚本可能不改变 ready 谓词的判定
  // （例如 im-actions / resources-viewer），短路会让它们整批漏装。
  const task = spec.scripts
    .map(scriptUrl)
    .reduce((chain, url) => chain.then(() => injectScript(url)), Promise.resolve(true))
    .then(() => spec.ready())
    .catch((error) => {
      console.warn(error?.message || error);
      inFlight.delete(domain);
      return false;
    })
    .finally(() => {
      if (spec.ready()) inFlight.delete(domain);
    });
  inFlight.set(domain, task);
  return task;
}

/**
 * 首屏渲染后的空闲预取：
 * 首屏不受影响是前提——因此走 requestIdleCallback（无该 API 时退化为定时器）。
 */
export function schedulePrefetch({ delayMs = 2000, timeoutMs = 6000, fallbackDelayMs = 800 } = {}) {
  const run = () => {
    for (const domain of PREFETCH_DOMAINS) {
      if (!isLoaded(domain)) ensure(domain);
    }
  };
  // 先让首屏自己的数据请求走完：预取挤在同一窗口会和它们抢连接（首屏时间才是本专项
  // 的目标）。用户在这之前进入对应界面时，ensure 由按需路径触发，不会漏。
  window.setTimeout(() => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: timeoutMs });
    } else {
      window.setTimeout(run, fallbackDelayMs);
    }
  }, delayMs);
}

/** 测试用：清空装载记录（不改已注入的脚本）。 */
export function __resetForTest() {
  inFlight.clear();
}

export const __domains = DOMAINS;
