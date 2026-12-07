/**
 * proxy-panel-model.js — 网络代理面板的状态模型（纯逻辑，不触 DOM）
 *
 * 网络代理面板没有保存按钮：开关拨动、地址提交（离开输入框 / 回车）、重试
 * 都经 createProxyAutoSave 发出；状态条显示什么由 deriveProxyStrip 从
 * 「服务端快照 + 最近一次保存结果」推出。视图 proxy-overlay.js 只负责采集
 * 草稿、调用这两者、把结果画出来。
 */

/** 草稿与服务端配置统一成 { enabled, url }，地址去掉两端空白。 */
export function normalizeProxyConfig(config) {
  return {
    enabled: !!config?.enabled,
    url: typeof config?.url === 'string' ? config.url.trim() : '',
  };
}

export function sameProxyConfig(left, right) {
  const a = normalizeProxyConfig(left);
  const b = normalizeProxyConfig(right);
  return a.enabled === b.enabled && a.url === b.url;
}

/**
 * 自动保存协调器。
 *
 * 一次保存（PUT /protoclaw/proxy_config）在服务端是一整套动作：写入配置、
 * 替换 Claw 自身的网络出口、通知所有运行中的本地 Agent 进程并等它们确认。
 * 所以这里保证同一时刻只有一个请求在途；在途期间到达的新变更合并成收尾时
 * 的一次补发，且以补发时的最新草稿为准。
 *
 * @param {{ send: Function, onSaving?: Function }} options
 *   send(config) 发出一次保存，返回 { ok, status, data }（HTTP 层结果）；
 *   onSaving(config) 在每次真正发出前调用一次。
 * @returns {{ setConfirmed: Function, request: Function }}
 *   request(config, { force }) 返回整轮保存的结果（含补发），kind 取值：
 *     invalid      启用但缺地址，没有发出
 *     unchanged    与最近确认的配置相同，没有发出（force 时不走这条）
 *     saved        已保存，所有本地 Agent 进程已确认
 *     unconfirmed  配置已落盘，但有本地 Agent 进程未确认（HTTP 503）
 *     rejected     服务端拒绝（4xx / 5xx）
 *     failed       请求没有发到，或没有拿到响应
 */
export function createProxyAutoSave({ send, onSaving } = {}) {
  let confirmed = null;
  let busy = false;
  let round = null;
  let queued = null;

  async function saveIfNeeded(config, force) {
    if (config.enabled && !config.url) return { kind: 'invalid', config };
    if (!force && sameProxyConfig(confirmed, config)) return { kind: 'unchanged', config };
    onSaving?.(config);
    let reply;
    try {
      reply = await send(config);
    } catch (error) {
      return { kind: 'failed', config, error };
    }
    if (reply.ok) {
      confirmed = reply.data?.config ? normalizeProxyConfig(reply.data.config) : config;
      return { kind: 'saved', config, active: reply.data?.active || null };
    }
    // 503：配置已写入，只是有进程没确认。记为已确认；重试靠 force 绕过「相同不发」。
    if (reply.status === 503) {
      confirmed = config;
      return { kind: 'unconfirmed', config };
    }
    return { kind: 'rejected', config, status: reply.status, error: reply.data?.error || '' };
  }

  function request(config, { force = false } = {}) {
    const draft = normalizeProxyConfig(config);
    if (busy) {
      queued = { config: draft, force: force || queued?.force === true };
      return round;
    }
    busy = true;
    round = (async () => {
      let outcome = { kind: 'unchanged', config: draft };
      let next = { config: draft, force };
      try {
        while (next) {
          outcome = await saveIfNeeded(next.config, next.force);
          next = queued;
          queued = null;
        }
      } finally {
        busy = false;
        round = null;
      }
      return outcome;
    })();
    return round;
  }

  return {
    setConfirmed(config) { confirmed = normalizeProxyConfig(config); },
    request,
  };
}

/**
 * 状态条的色调与是否提供重试。
 *
 * tone：loading 快照未到｜off 直连｜on 代理已生效｜saving 应用中｜
 *       warning 已启用却未生效，或有进程未确认｜error 未能应用
 *
 * outcome 是最近一次保存的结果；saved / unchanged / invalid 之后视图会把它
 * 清空，状态条于是回到服务端快照的投影。
 */
export function deriveProxyStrip(snapshot, outcome) {
  if (!snapshot) return { tone: 'loading', retryable: false };
  if (outcome) {
    if (outcome.kind === 'saving') return { tone: 'saving', retryable: false };
    if (outcome.kind === 'unconfirmed') return { tone: 'warning', retryable: true };
    if (outcome.kind === 'rejected' || outcome.kind === 'failed') {
      // 400 是地址本身不合法，重发同一份没有意义；其余失败重试可能成功。
      return { tone: 'error', retryable: outcome.kind === 'failed' || outcome.status !== 400 };
    }
  }
  const { config, active } = snapshot;
  if (config.enabled && !active?.applied) return { tone: 'warning', retryable: true };
  return { tone: active?.applied && active.url ? 'on' : 'off', retryable: false };
}
