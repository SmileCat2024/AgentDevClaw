/**
 * p2-esm-case.js — classic 沙箱 + 真实 ESM 图的「用例上下文」（P2 跨批测试地基）。
 *
 * 解决的是 P2 长尾批次测试改造里反复出现的一类结构：一个用例里既要跑
 * classic script（首屏/宿主工厂/classic 消费方），又要真实 import 迁出后的
 * ESM 模块，且**用例之间必须互不残留**。三套既有路线各自缺一块：
 *   - frontend-vm 的 `ctx.loadSource`：classic 专用（export 语法直接 SyntaxError）；
 *   - esm-module-loader 的 `loadModuleOnce`：只刷新入口，静态依赖跨用例共享
 *     （状态复用、桥键重复注册，见 test/p2-esm-case.test.js 的回归用例）；
 *   - load-esm-plugin：源码变换，不是真实模块图。
 * 本套不改任何一个既有 helper，而是把「一次用例 = 一份 window + 一张 ESM 图」
 * 组合出来：
 *
 *   await withP2EsmCase({ classic: (sandbox) => sandbox.loadSource(...), globals }, async (c) => {
 *     const mod = await c.load('public/src/modules/<域>.js'); // 真实 import
 *     c.expose('NavigationCore', mod);                        // 命名导出 → 注入 classic ctx
 *     c.read('NavigationCore.waitForRuntimeReady(...)');       // classic 侧（含词法绑定）
 *   });
 *
 * 语义：
 *   - `sandbox` 是 createFrontendSandbox 产出的**真实 vm 上下文**，`loadSource`
 *     仍然只用于 classic script；ESM 一律 `c.load`。
 *   - `c.window === sandbox`（沙箱全局对象）：ESM 里的 `window.X` 与 classic 的
 *     裸 `X`/`window.X` 读写的是同一个全局对象，`KernelState` 访问器桥两端语义
 *     不变，无需任何桥的副本。
 *   - classic 顶层 `let`/`const` 是词法绑定、不是 window 属性：ESM 侧要通过
 *     真实 host seam（classic 提供的 `createXHost()` 工厂）取值，或测试用
 *     `c.read('lexicalName')` 断言。本 helper 不把词法绑定偷偷搬到 window 上。
 *   - 每个 case 在 p2-esm-graph 里持有自己的图命名空间：同 case 内所有 ESM 模块
 *     （含静态依赖、静态循环）共享一代实例，下一 case 整图重新实例化。
 *   - `globals` 同时装进沙箱与主 realm（`globalThis`），覆盖 ESM 裸引用
 *     `fetch` / `document` / `localStorage` 这类平台全局；用例结束按原属性
 *     描述符恢复（原本不存在的键直接删除）。
 *   - 计时器（setTimeout/setInterval/rAF）按 case 记账，dispose 时全部取消，
 *     防止上一个用例的回调跑进下一个用例的 window。
 *
 * 并发约束（明确）：`globalThis` 与 `window` 是进程级单例，同一时刻只允许一个
 * case 激活。并发调用 `withP2EsmCase` 会**串行排队**（不是并行、也不是报错）；
 * 用例体内嵌套调用 `withP2EsmCase` 会直接报错（会自锁，且嵌套没有语义）。
 * 用例体必须 await 自己启动的异步工作：已发出的 promise 无法取消，未 await 的
 * 续体若在 dispose 之后才执行，只能保证「拿不到本 case 的 load/expose 面」
 * （抛错），不能保证它不去读此刻已换成下一个 case 的全局对象。
 */
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { pathToFileURL } from 'node:url';
import { createFrontendSandbox } from './frontend-vm.js';
import { beginCaseGraph, caseLoadedPaths, endCaseGraph } from './p2-esm-graph.js';
import {
  ESM_STATE_DOMAINS,
  applyStateDomainAccessors,
  captureSandboxDataProps,
  consumePendingClassicPrep,
  setSandboxBaseline,
  readDomainState,
  resolveStateDomain,
  writeDomainState,
} from '../p2-classic-hosts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const caseStorage = new AsyncLocalStorage();

const hostSetTimeout = globalThis.setTimeout;
const hostClearTimeout = globalThis.clearTimeout;
const hostSetInterval = globalThis.setInterval;
const hostClearInterval = globalThis.clearInterval;

/**
 * 平台全局白名单：ESM 模块里以裸标识符出现、且浏览器里来自 window 的键。
 * 只安装沙箱中确实存在的键（沙箱没有的能力保持主 realm 原样，调用方要用
 * 就显式经 `globals` 注入）。`window` 单独处理（就是沙箱本身）。
 */
const PLATFORM_GLOBALS = [
  'document',
  'fetch',
  'localStorage',
  'location',
  'alert',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  // 模块相就触达的浏览器面（app-ui 顶层 ResizeObserver；渲染链 CSS.escape /
  // CSS.supports）。沙箱里由 frontend-vm 的 windowStub 提供同款 no-op 桩。
  'ResizeObserver',
  'CSS',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
];

let caseSeq = 0;

/** 串行闸：同一时刻只有一个 case 持有全局注入面。 */
let slotTail = Promise.resolve();
function acquireSlot() {
  const previous = slotTail;
  let release;
  slotTail = new Promise((resolve) => { release = resolve; });
  return previous.then(() => release);
}

function setGlobalDescriptor(key, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  if (descriptor && descriptor.configurable === false) {
    throw new Error(`p2-esm-case: 无法注入全局 ${key}（属性不可配置）`);
  }
  Object.defineProperty(globalThis, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: descriptor ? descriptor.enumerable : false,
  });
  return descriptor;
}

function restoreGlobalDescriptor(key, descriptor) {
  if (descriptor === undefined) {
    delete globalThis[key];
    return;
  }
  Object.defineProperty(globalThis, key, descriptor);
}

function resolveRepoFile(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) {
    throw new TypeError('p2-esm-case: load 需要仓库相对路径字符串');
  }
  const file = path.resolve(REPO_ROOT, relativePath);
  if (file !== REPO_ROOT && !file.startsWith(REPO_ROOT + path.sep)) {
    throw new Error(`p2-esm-case: ${relativePath} 解析后越出仓库根（${REPO_ROOT}）`);
  }
  return file;
}

/**
 * 建立一个用例上下文并执行 `fn`；用例结束（含抛错）后恢复全局、取消计时器、
 * 关闭图命名空间。
 *
 * @param {object|Function} [options]
 * @param {Function} [options.classic] `(sandbox) => void|Promise`：在沙箱里按真实
 *   加载序跑 classic script（通常调用 `sandbox.loadSource(...)`）。ESM 不走这里。
 * @param {object} [options.globals] 注入沙箱与 globalThis 的额外全局
 *   （如 `{ fetch, document, ClawFW }`）。值按引用原样注入，不深拷贝。
 * @param {string} [options.label] 用例标签（仅用于错误信息）。
 * @param {Function} fn `(p2case) => Promise<any>`；返回值原样透传。
 * @returns {Promise<any>}
 */
export async function withP2EsmCase(options, fn) {
  if (typeof options === 'function') {
    fn = options;
    options = {};
  }
  if (typeof fn !== 'function') throw new TypeError('withP2EsmCase: 需要用例函数');
  if (caseStorage.getStore()) {
    throw new Error('p2-esm-case: 不支持嵌套 withP2EsmCase（用例体内直接用当前 case 对象）');
  }

  const { classic, globals = {}, label = '' } = options || {};
  if (globals.window !== undefined) {
    throw new Error('p2-esm-case: globals.window 不可覆盖——window 就是本 case 的沙箱全局对象');
  }

  const release = await acquireSlot();
  const id = `p2c${++caseSeq}`;
  const pendingTimers = new Map(); // timer id → 'timeout' | 'interval'
  const savedGlobals = [];
  let sandbox = null;
  let disposed = false;

  const trackedSetTimeout = (callback, delay, ...args) => {
    if (typeof callback !== 'function') return hostSetTimeout(callback, delay, ...args);
    let timerId;
    timerId = hostSetTimeout(() => {
      pendingTimers.delete(timerId);
      callback(...args);
    }, delay);
    pendingTimers.set(timerId, 'timeout');
    return timerId;
  };
  const trackedClearTimeout = (timerId) => {
    pendingTimers.delete(timerId);
    hostClearTimeout(timerId);
  };
  const trackedSetInterval = (callback, delay, ...args) => {
    if (typeof callback !== 'function') return hostSetInterval(callback, delay, ...args);
    const timerId = hostSetInterval(() => callback(...args), delay);
    pendingTimers.set(timerId, 'interval');
    return timerId;
  };
  const trackedClearInterval = (timerId) => {
    pendingTimers.delete(timerId);
    hostClearInterval(timerId);
  };
  const cancelPendingTimers = () => {
    for (const [timerId, kind] of pendingTimers) {
      if (kind === 'interval') hostClearInterval(timerId); else hostClearTimeout(timerId);
    }
    pendingTimers.clear();
  };

  const moduleCache = new Map();
  let activeStore = null;

  /**
   * 真实 import 仓库内一个 ESM 模块（相对仓库根），本 case 内同路径返回同一实例。
   * 不带 assertActive：classic 回调（`sandbox.loadEsm`）在 case 体之前就要用它。
   */
  async function loadModuleInCase(relativePath) {
    const file = resolveRepoFile(relativePath);
    const cached = moduleCache.get(file);
    if (cached) return cached;
    const pending = import(pathToFileURL(file).href).catch((error) => {
      moduleCache.delete(file);
      throw error;
    });
    moduleCache.set(file, pending);
    const namespace = await pending;
    await syncStateDomainAccessors();
    return namespace;
  }

  // ── 沙箱状态访问器通道 ──────────────────────────────────────────────────
  // 用例把生产代码切片当普通脚本跑时，切片按裸名读写状态键（`currentMessages`、
  // `currentTodoPlan` 之类）。这些键没有窗口访问器，裸写会静默落到沙箱的普通属性
  // 上，切片读到的还是初值。这里的做法：状态域 owner 一旦进入本 case 的模块图，
  // 就给沙箱上同名属性装 getter / setter，转发到真实模块（`bindStateDomain`）。
  //
  // 接的时机是「owner 进图」，不看沙箱此刻有没有同名属性：classic 切片既可能在
  // 装载前写（早写，需要absorbed 进模块），也可能在装载后才第一次写（那时若没有
  // 访问器，裸写就落到普通属性上，静默分叉——正是要避免的那种失败）。
  //
  // 于是沙箱上会出现这些名字，但它们不是产品桥：断言「窗口上没有产品桥访问器」
  // 的用例要用 `hasBridgeAccessor` 区分（它按 `isStateAccessorBound` 排除本通道）。
  const boundStateDomains = new Set();
  let binding = false;

  /**
   * 把已进图、尚未接通道的状态域接上。
   *
   * 判据只有一条：owner 模块已在本 case 的图里（`caseLoadedPaths`，静态依赖也算）。
   * 接之前先取模块命名空间——图内已求值过，这里是缓存命中，不会重新求值。
   */
  async function syncStateDomainAccessors() {
    if (!sandbox || binding) return;
    binding = true;
    try {
      const loaded = caseLoadedPaths();
      for (const [domain, spec] of Object.entries(ESM_STATE_DOMAINS)) {
        if (boundStateDomains.has(domain) || !loaded.has(spec.module)) continue;
        const namespace = await loadModuleInCase(spec.module);
        applyStateDomainAccessors(namespace, domain, sandbox);
        boundStateDomains.add(domain);
      }
    } finally {
      binding = false;
    }
  }

  /** 兜底：owner 已进图却没接通道，说明有裸读写会绕过模块。 */
  function assertStateDomainsBound() {
    if (!sandbox) return;
    const loaded = caseLoadedPaths();
    const unbound = Object.entries(ESM_STATE_DOMAINS)
      .filter(([domain, spec]) => !boundStateDomains.has(domain) && loaded.has(spec.module))
      .map(([domain]) => domain);
    if (unbound.length === 0) return;
    throw new Error(
      `p2-esm-case: 状态域 owner 已装载但没有接访问器：${unbound.join('；')}。`
      + '沙箱里的裸读写不会进入模块。',
    );
  }

  const p2case = {
    id,
    get window() { return sandbox; },
    get document() { return sandbox.document; },
    get sandbox() { return sandbox; },

    /**
     * 在真实 classic 沙箱里求值（表达式或语句）：唯一能读到 classic 顶层
     * let/const 的入口，也可用于断言 classic 侧对注入面的可见性。
     */
    read(expression) {
      assertActive();
      return sandbox.run(expression);
    },

    /**
     * 真实 import 仓库内一个 ESM 模块（相对仓库根），返回其命名空间。
     * 同一 case 内重复调用同一路径返回同一实例（模块图身份）；不同 case 之间
     * 是不同实例。classic script 不得走这里——继续用 `sandbox.loadSource`。
     */
    async load(relativePath) {
      assertActive();
      return loadModuleInCase(relativePath);
    },

    /**
     * 把 ESM 导出面注入 classic 沙箱：`window[name] = value`。
     * 生产里的兼容桥（KernelState 访问器）由模块自身建立，无需本方法；这里
     * 面向「classic 消费方经 window.X 命名空间调用」的既有协议与测试夹具。
     */
    expose(name, value) {
      assertActive();
      sandbox[name] = value;
      return value;
    },

    /**
     * 经 owner 模块注入一个域状态键（用例侧的 `window.键 = 值` 不再到达模块）。
     *
     * 域 / 键不在装载表里、模块没有对应 setter，一律抛错——拼错的名字不会静默失效。
     * 「模块此刻装载了没有」由本方法统一处理：按需 `load` 本 case 的模块实例，
     * 与用例之后 `c.load(...)` 拿到的是同一份（case 内模块缓存），因此用例不必
     * 判断「现在写还是等装载后写」，也不存在第二次写入的时序差。
     *
     * @param {string} domain 域（`ESM_STATE_DOMAINS` 的键，如 'agent-store'）
     * @param {string} key 键名（`export let` 的可变绑定名）
     * @param {*} value 要写入的值
     * @returns {Promise<void>} 刻意不返回写入值（它会是被 await 掉，见体内注释）
     */
    async injectState(domain, key, value) {
      assertActive();
      const resolved = resolveStateDomain(domain, key);
      const namespace = await loadModuleInCase(resolved.module);
      writeDomainState(namespace, domain, key, value);
      // 不回传注入值：写进这个键的正是「在飞请求」这类 promise，async 方法
      // 返回它会把它 await 掉——用例本来就要自己控制它何时结算。
      return undefined;
    },

    /**
     * 经 owner 模块读取一个域状态键（可变绑定，读到的是当前值）。
     * 读取前同样按需装载；域 / 键 / 导出名缺席都抛错。
     *
     * @param {string} domain 域
     * @param {string} key 键名
     * @returns {Promise<*>}
     */
    async readState(domain, key) {
      assertActive();
      const resolved = resolveStateDomain(domain, key);
      const namespace = await loadModuleInCase(resolved.module);
      return readDomainState(namespace, domain, key);
    },

    /** 本 case 尚未触发的计时器数量（隔离证据/诊断用）。 */
    timerCount() {
      return pendingTimers.size;
    },
  };

  function assertActive() {
    if (disposed) {
      throw new Error(`p2-esm-case ${id}${label ? `(${label})` : ''} 已结束：不能再 load/expose/read`);
    }
    if (caseStorage.getStore() !== activeStore) {
      throw new Error('p2-esm-case: case 方法必须在 withP2EsmCase 的用例体内（或其异步续体）调用');
    }
  }

  try {
    sandbox = createFrontendSandbox({
      ...globals,
      setTimeout: trackedSetTimeout,
      clearTimeout: trackedClearTimeout,
      setInterval: trackedSetInterval,
      clearInterval: trackedClearInterval,
      requestAnimationFrame: (callback) => trackedSetTimeout(() => callback(Date.now()), 0),
      cancelAnimationFrame: (timerId) => trackedClearTimeout(timerId),
    });

    beginCaseGraph(id);
    // classic 回调里的 ESM 装载入口（classic 相之后的模块相）。
    sandbox.loadEsm = loadModuleInCase;

    // classic 相开始前的沙箱默认面：供提供方域的「夹具覆盖回放」区分夹具写入与
    // createFrontendSandbox 的默认值（默认值不参与回放——迁移前它们同样会被
    // provider 的注册行覆盖）。
    const classicBaseline = captureSandboxDataProps(sandbox);
    setSandboxBaseline(sandbox, classicBaseline);
    if (typeof classic === 'function') await classic(sandbox);

    // 主 realm 注入：window 是沙箱本身；平台键取沙箱现值；调用方 globals 覆盖。
    // 相位在 classic 回调之**后**：classic 相是这些全局的第一个消费者（也可能
    // 整体替换 fetch / document），注入面必须取替换后的实现。
    const installMap = { window: sandbox };
    for (const key of PLATFORM_GLOBALS) {
      if (key in sandbox) installMap[key] = sandbox[key];
    }
    for (const [key, value] of Object.entries(globals)) installMap[key] = value;
    for (const [key, value] of Object.entries(installMap)) {
      savedGlobals.push([key, setGlobalDescriptor(key, value)]);
    }

    // classic 链夹具（p2-classic-hosts 的 prepareClassicSandbox /
    // installForegroundSyncOwner）会在 classic 相之后发起本域的 ESM 装载；
    // 历史调用形态不 await 返回值，这里统一收口（契约见 p2-classic-hosts）。
    const pendingPrep = consumePendingClassicPrep(classicBaseline);
    if (pendingPrep) await pendingPrep;
    // classic 相写下的裸名值此时还只是沙箱普通属性；已有 owner 进图的域在这里
    // 一并接上访问器（把早写吸收进模块）。
    await syncStateDomainAccessors();
    activeStore = { caseId: id };
    const result = await caseStorage.run(activeStore, () => fn(p2case));
    // 只在用例正常走完时检查：用例自己抛错时保留原错误。
    assertStateDomainsBound();
    return result;
  } finally {
    disposed = true;
    // classic 链夹具发起、但用例在消费点之前就抛错的 ESM 装载：等它收尾，
    // 避免注入面已拆除后模块求值抛 "window is not defined" 变成未处理拒绝。
    const leftoverPrep = consumePendingClassicPrep();
    if (leftoverPrep) await leftoverPrep.catch(() => {});
    endCaseGraph(id);
    cancelPendingTimers();
    for (const [key, descriptor] of savedGlobals.reverse()) {
      restoreGlobalDescriptor(key, descriptor);
    }
    sandbox = null;
    release();
  }
}
