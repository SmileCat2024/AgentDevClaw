/**
 * 版本戳缓存（按版本失效，无 TTL）。
 *
 * 为什么不是 TTL：被缓存的是会话 / 线程 / 运行时投影这类**状态**数据，
 * TTL 过期窗口内会下发旧状态（例如运行时刚停、侧栏还显示运行中）。版本戳
 * 让「数据真变了」与「缓存失效」严格同刻发生，命中不会掩盖状态变化。
 *
 * 契约：
 *   - 键是调用方给的稳定字符串，值只与 `version` 绑定；同一键只保留最新一份
 *     （写入即淘汰该键的旧值），键数上限 `maxEntries`，超出按插入顺序淘汰
 *     最旧的键（Map 迭代序 = 插入序）。
 *   - `get(key, version)` 版本不同一律 miss——因此**每次命中都要经过一次版本
 *     比对**，调用方的一致性检查（例如 readSidebarSnapshot 的两次读比对）
 *     不会被缓存绕过。
 *   - 缓存值按共享只读契约返回（对齐 readSessionIndexShared 的模式）：调用方
 *     不得就地修改。缓存值不得为 `undefined`（`undefined` 表示 miss）。
 *   - `enabled: false` 时一律 miss 且不写入：等价性对照用的测试缝。
 */

/**
 * 对象身份 → 单调递增的短 token。
 *
 * 用途：把「某个对象还是原来那个」编码进字符串版本。会话索引读缓存的
 * `revision` 只覆盖经 API 的写入，外部直连 db 的写入由 `PRAGMA data_version`
 * 兜底——后者不出现在返回值里，只能靠 `readSessionIndexShared` 换对象来表达。
 * 用对象身份作版本，等于同时钉住了 revision 与 data_version，且取版本本身
 * 仍然只是那一次已有的便宜读取。
 *
 * WeakMap 键控：对象被回收后 token 一并释放；token 号只增不复用，不会因为
 * 新对象恰好落在同一槽位而误判「还是同一个」。
 *
 * @param {unknown} value
 * @returns {number} 非对象返回 0
 */
const identityTokens = new WeakMap();
let identitySequence = 0;
export function objectVersionToken(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return 0;
  let token = identityTokens.get(value);
  if (token === undefined) {
    identitySequence += 1;
    token = identitySequence;
    identityTokens.set(value, token);
  }
  return token;
}

/**
 * @param {{ enabled?: boolean, maxEntries?: number }} [options]
 */
export function createVersionStampedMemo({ enabled = true, maxEntries = 32 } = {}) {
  const entries = new Map();
  // 开关是活属性：测试缝可以在同一实例上随时关掉缓存做等价性对照。
  const state = { enabled: enabled !== false };
  const stats = { hits: 0, misses: 0 };
  return {
    get enabled() {
      return state.enabled;
    },
    set enabled(value) {
      state.enabled = value !== false;
      if (!state.enabled) entries.clear();
    },
    stats,
    /**
     * @param {string} key
     * @param {string|number} version
     * @returns {unknown} 命中返回缓存值；未命中或版本不符返回 undefined
     */
    get(key, version) {
      if (!state.enabled) return undefined;
      const entry = entries.get(key);
      if (entry && entry.version === version) {
        stats.hits += 1;
        return entry.value;
      }
      stats.misses += 1;
      return undefined;
    },
    /**
     * @param {string} key
     * @param {string|number} version
     * @param {unknown} value
     * @returns {unknown} 原样返回 value（便于 `return memo.set(...)`）
     */
    set(key, version, value) {
      if (!state.enabled) return value;
      // 先删后插：Map 迭代序即最近写入序，淘汰最旧键时语义明确。
      entries.delete(key);
      entries.set(key, { version, value });
      while (entries.size > maxEntries) {
        entries.delete(entries.keys().next().value);
      }
      return value;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
