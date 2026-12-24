/**
 * frontend-foreground-sync-owner.test.js — 前台同步链路的所有权契约。
 *
 * 背景（P4 T2 收尾批次改变了引擎相位）：app-main 的 visibilitychange 处理器
 * 仍以裸标识符调用两条同步链路：
 *   - `refreshAgentCallStates(allAgents, ...)`：唯一实例现在是 ESM 模块
 *     `modules/agent-call-states-engine.js`（原 app-main 顶层 IIFE 逐字搬出），
 *     桥键 `agent-call-states` 在模块相注册；解析相（模块图未求值）的
 *     visibilitychange 由处理器的 typeof 守卫跳过——与 `currentRuntimeAgentId`
 *     的 null 不变量同款，模块就绪后的轮询事件补齐这一跳。
 *   - `refreshCurrentRuntimeStatus(currentRuntimeAgentId)`：ESM-only，靠
 *     `currentRuntimeAgentId` 在模块相之前恒 null 不被求值。
 *
 * 本文件用真实 classic 链（test/p2-classic-hosts.js）+ 真实侧栏域 ESM 钉住契约：
 *   1. 监听器在 classic 相注册，引擎桥键在模块相就位（相位事实）；
 *   2. 容器/锁/默认读取是同一份引用（无双存储，含 B4/B5 两处 seam）；
 *   3. 模块相前的 visibilitychange 被守卫跳过，模块相后同一条链跑完整并发真实请求；
 *   4. 适配器缺 owner 时响亮失败，不静默跳过。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, APP_MAIN_DOMAIN, CLASSIC_BOOTSTRAP, prepareClassicSandbox, prepareEsmModules } from './p2-classic-hosts.js';

/**
 * 每个用例：真实 classic 先行链（app-main 注册 visibilitychange、app-core 交出
 * 容器）+ 侧栏域模块相（runtime-status / sidebar-render / 引擎）。
 */
function withForegroundCase(fn, { beforeDomain, afterClassic } = {}) {
  const listeners = [];
  const fetched = [];
  let registrationSnapshot = null;
  return withP2EsmCase({
    globals: {
      fetch: async (url) => {
        fetched.push(String(url));
        return { ok: true, status: 200, json: async () => ({ callActive: false }) };
      },
    },
    classic: (sandbox) => {
      sandbox.setInterval = () => 0;
      // 沙箱 document 的 addEventListener 是桩：包装它记录 visibilitychange
      // 处理器与「注册瞬间」的引擎可用性。
      const doc = sandbox.document;
      const originalAdd = doc.addEventListener;
      doc.addEventListener = function (type, handler) {
        if (type === 'visibilitychange') {
          if (!registrationSnapshot) {
            registrationSnapshot = {
              accessor: typeof sandbox.refreshAgentCallStates,
              status: typeof sandbox.refreshCurrentRuntimeStatus,
            };
          }
          listeners.push(handler);
        }
        return originalAdd.call(this, type, handler);
      };
      prepareClassicSandbox(sandbox);
      if (beforeDomain) beforeDomain(sandbox);
      if (afterClassic) afterClassic(sandbox, { listeners });
    },
  }, async (c) => fn({
    sandbox: c.window,
    listeners,
    fetched,
    getRegistrationSnapshot: () => registrationSnapshot,
  }));
}

describe('foreground visibilitychange: sync owner contract (P4 T2 相位)', () => {
  it('registers the listener in classic phase; engine bridge lands in module phase', async () => {
    await withForegroundCase(async (env) => {
      const snapshot = env.getRegistrationSnapshot();
      assert.ok(snapshot, 'app-main 必须注册 visibilitychange 监听器');
      assert.equal(snapshot.accessor, 'undefined',
        '解析相引擎尚未装载（桥键在模块相注册）——处理器因此要守卫');
      assert.equal(snapshot.status, 'undefined', 'refreshCurrentRuntimeStatus 在 classic 相不存在（null 不变量的前提）');
      assert.equal(typeof env.sandbox.refreshAgentCallStates, 'function', '模块相后桥键就位');
      assert.equal(env.sandbox.refreshAgentCallStates, env.sandbox.ClawFW?.CallStates?.refreshAgentCallStates,
        'classic 桥键与 ClawFW.CallStates 协议面是同一实现');
    });
  });

  it('shares one container set / engine lock with the sidebar host factory (B4/B5 seams)', async () => {
    await withForegroundCase(async (env) => {
      const { sandbox } = env;
      const host = sandbox.__esmDomain.sidebarRender.createAgentCallStatesHost();
      assert.equal(host.calling, sandbox.__esmDomain.appCore._agentCallActive);
      // B4：`_agentSuspended` 是 runtime-status 的模块私有 Map（具名导出同一引用）。
      assert.equal(host.suspended, sandbox.__esmDomain.runtimeStatus._agentSuspended);
      // B5：`_interruptSuppression` 经 app-core 的 callActivity seam 按引用交出。
      assert.equal(host.interrupting, sandbox.__esmDomain.appCore._interruptSuppression);
      assert.equal(host.finished, sandbox.run('_recentlyFinishedRuntimes'));
      assert.equal(host.agents(), sandbox.run('allAgents'));
      assert.equal(sandbox.__esmDomain.appCore.createCallInterruptHost().pending,
        sandbox.__esmDomain.appCore._interruptSuppression,
        'call-interrupt owner 与 app-core 导出的容器是同一 Map');
      // KernelState 桥键是访问器（唯一注册制的产物），不是裸值属性。
      assert.equal(Object.getOwnPropertyDescriptor(sandbox, 'refreshAgentCallStates')?.get !== undefined, true);
      assert.equal(Object.getOwnPropertyDescriptor(sandbox, 'markInterruptPending')?.get !== undefined, true);
    });
  });

  it('a foreground event before the engine bridge exists is skipped; after it the chain runs for real', async () => {
    // 相位事实（P4 T3 收尾）：监听器现在随编排域（app-main）在**模块相**注册，
    // 而引擎桥键由 kernel-entry 图（本用例里是显式装载的 sidebar 域）更晚注册。
    // 本用例把这个窗口显式造出来：只装编排域 → 派发前台事件（守卫跳过）→
    // 装引擎 → 再派发（同一条链跑完整并发真实请求）。
    const listeners = [];
    const fetched = [];
    await withP2EsmCase({
      globals: {
        fetch: async (url) => {
          fetched.push(String(url));
          return { ok: true, status: 200, json: async () => ({ callActive: false }) };
        },
      },
      classic: (sandbox) => {
        sandbox.setInterval = () => 0;
        const doc = sandbox.document;
        const originalAdd = doc.addEventListener;
        doc.addEventListener = function (type, handler) {
          if (type === 'visibilitychange') listeners.push(handler);
          return originalAdd.call(this, type, handler);
        };
        // 真实先行链（BOOT_NEUTRALIZER 同款：认证永不放行、周期排程关掉）
        sandbox.run(`
          window.__clawAuthReady = new Promise(() => {});
          applyTheme = () => {};
          applyLanguage = () => {};
        `);
        for (const file of CLASSIC_BOOTSTRAP) sandbox.loadSource(file);
        // 只装首屏核心域 + 编排域：引擎（sidebar 域）留到用例体里显式装载。
        // app-core（P4 T5 起 ESM）必须先于 app-main——后者的求值期就要它的宿主工厂。
        prepareEsmModules(sandbox, APP_CORE_DOMAIN);
        prepareEsmModules(sandbox, APP_MAIN_DOMAIN);
      },
    }, async (c) => {
      const sandbox = c.window;
      assert.equal(listeners.length, 1, '编排域求值后必须已注册前台监听器');
      sandbox.run(`allAgents = [{ id: 'rt-seed', connected: true, runtime_session_id: 'rt-seed', source: 'external' }];`);
      sandbox.__esmDomain.appCore._agentCallActive.set('rt-seed', true);
      assert.equal(typeof sandbox.refreshAgentCallStates, 'undefined',
        '引擎桥键尚未注册（kernel-entry 图还没求值到 sidebar 域）');

      // 窗口内的真实事件：守卫跳过，不发任何请求。
      for (const handler of listeners) handler();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(fetched, [], '引擎未就位时的前台事件不触达 call 状态链（typeof 守卫）');
      assert.equal(sandbox.run('currentRuntimeAgentId'), null, '启动事务未开始，runtime 态恒 null');
      assert.equal(sandbox.run('typeof refreshCurrentRuntimeStatus'), 'undefined');

      // 引擎进图（与生产同一份模块）后：同一条链跑完整并发真实请求。
      await c.load('public/src/modules/agent-call-states-engine.js');
      assert.equal(typeof sandbox.refreshAgentCallStates, 'function', '引擎桥键就位');
      for (const handler of listeners) handler();
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(fetched.includes('/api/agents/rt-seed/notification'),
        `前台事件必须发出真实 notification 请求（实际 ${JSON.stringify(fetched)}）`);
      assert.equal(sandbox.run('allAgents.find((agent) => agent.id === "rt-seed").callActive'), false,
        '通知结果回收进 agent 记录');
      assert.deepEqual([...sandbox.__esmDomain.appCore._agentCallActive.keys()], [],
        '共享容器被同一引擎清理');
      assert.equal(fetched.some((url) => url.endsWith('/connection')), false,
        'call 状态对账不得触达 runtime 状态链路');
    });
  });

  it('ESM adapters and the classic bridge keys share one engine: same window, same Map, same lock', async () => {
    await withForegroundCase(async (env) => {
      const { sandbox } = env;
      const callStates = await import('../public/src/modules/agent-call-states-host.js?foreground-owner');
      const interrupt = await import('../public/src/modules/call-interrupt-host.js?foreground-owner');
      // 同一 window：classic 桥键与 ESM 适配器读到的是同一个函数对象。
      assert.equal(sandbox.refreshAgentCallStates, sandbox.ClawFW.CallStates.refreshAgentCallStates);

      // 共享锁：classic 访问器与 ESM 适配器并发只发一次请求。
      sandbox.run(`
        allAgents = [{ id: 'rt-shared', connected: true, runtime_session_id: 'rt-shared', source: 'external' }];
      `);
      await Promise.all([
        sandbox.refreshAgentCallStates(sandbox.allAgents, { force: true }),
        callStates.refreshAgentCallStates(sandbox.allAgents, { force: true }),
      ]);
      assert.equal(env.fetched.filter((url) => url === '/api/agents/rt-shared/notification').length, 1,
        'classic 访问器与 ESM 适配器共享同一个 in-flight 锁');

      // 共享 Map：ESM 适配器写入的抑制状态，classic 访问器立即看见；反之亦然。
      interrupt.markInterruptPending('rt-shared', 500);
      assert.equal(sandbox.isInterruptSuppressed('rt-shared', 500), true,
        'ESM 写入的 interrupt 状态落在 classic 容器的同一 Map');
      assert.equal(sandbox.__esmDomain.appCore._interruptSuppression.has('rt-shared'), true,
        '容器就是 app-core 模块导出的 Map');
      sandbox.markInterruptPending('rt-shared-2', 600);
      assert.equal(interrupt.isInterruptSuppressed('rt-shared-2', 600), true,
        'classic 写入经适配器同样可见');
      assert.equal(sandbox.clearInterruptSuppression('rt-shared'), undefined);
      assert.equal(interrupt.isInterruptSuppressed('rt-shared', 500), false);
    });
  });

  it('adapter fails loudly when the engine owner is absent (no silent skip)', async () => {
    await withP2EsmCase({ classic: () => {} }, async () => {
      // 只有 window 桩、没有引擎桥键：适配器必须在调用点响亮失败。
      const callStates = await import('../public/src/modules/agent-call-states-host.js?foreground-owner-bare');
      await assert.rejects(
        async () => callStates.refreshAgentCallStates([], { force: true }),
        /classic sync owner is not initialized/,
      );
    });
  });
});
