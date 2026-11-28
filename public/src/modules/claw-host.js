/**
 * claw-host.js — 前端宿主 API（插件化底座）
 *
 * 分层心智：系统提供基础组件，APP 在这之上完全自定义。
 *   - 基础组件（primitive）：宿主启动即注册，全生命周期可用，插件不可覆盖。
 *   - APP 组件（plugin）：插件在自己的装载时机注册，随卸载移除。
 * 两者寿命不同，注册表分开存，卸载只清 plugin 层。
 *
 * 三个命名空间：
 *   blocks   block 渲染器（type → renderer），替代 renderWorkspaceBlock 的 if 链
 *   panels   右栏面板（收编 right-panel-registry，注册行为不变）
 *   slots    底部槽位挂载（app-chat-input 模式泛化，按签名比对避免重建 DOM）
 *
 * 装载与卸载见 loadPlugin / unloadPlugin：插件模块约定导出
 *   { id, blocks?, refreshers?, actions?, panels?, mount?(host), unmount?() }
 * 模块装载后由宿主调用 mount(host)——host 是绑定该插件 owner 的 api（注册
 * 方法自动归属，另提供 host.effect(disposer) 登记副作用清理）；卸载前调用
 * unmount() 再按 owner 摘除其注册项与 effect 清单。
 */
(function () {
  'use strict';

  const VERSION = '1.0';

  // ── blocks ────────────────────────────────────────────────────────
  const primitives = new Map(); // type -> renderer（宿主，不可覆盖）
  const pluginBlocks = new Map(); // type -> { renderer, owner }
  const refreshers = new Map(); // type -> refresh fn（插件声明，随卸载移除）
  // 面板偏好内存缓存：agentId -> Map(panelId -> prefs 对象)；
  // 同页面会话内 get 免二次请求，set 乐观更新 + 整块 PUT（幂等自愈）
  const panelPrefsCacheByAgent = new Map();

  function registerPrimitive(type, renderer) {
    const key = String(type || '').trim();
    if (!key) throw new TypeError('block type is required');
    if (typeof renderer !== 'function') throw new TypeError(`block "${key}" needs a render function`);
    if (pluginBlocks.has(key)) {
      throw new Error(`block "${key}" 已被插件注册，宿主组件不得沿用同名 type`);
    }
    primitives.set(key, renderer);
    return renderer;
  }

  function registerBlock(type, renderer, owner) {
    const key = String(type || '').trim();
    if (!key) throw new TypeError('block type is required');
    if (typeof renderer !== 'function') throw new TypeError(`block "${key}" needs a render function`);
    if (primitives.has(key)) {
      throw new Error(`block "${key}" 是宿主基础组件，插件不得覆盖`);
    }
    if (pluginBlocks.has(key)) {
      throw new Error(`block "${key}" 已被插件 "${pluginBlocks.get(key).owner}" 注册`);
    }
    pluginBlocks.set(key, { renderer, owner: owner || null });
    return renderer;
  }

  function renderBlock(agent, block) {
    const type = String(block?.type || '');
    const entry = primitives.get(type) || pluginBlocks.get(type)?.renderer;
    if (!entry) {
      // 显式失败态而非静默空串：装载失败与「该 APP 没内容」必须可区分。
      // 该 APP 的插件仍在装载中时显示占位，避免把正常装载期间报成错误；
      // 是否「装载中」由本模块持有的状态判定，不依赖宿主注入。
      const pluginId = ownerOfAgent?.(agent);
      if (pluginId && loadState.get(pluginId) === 'loading') {
        return '<div class="workspace-block-loading">加载中…</div>';
      }
      console.error('[claw-host] 未注册的 block type：', type);
      return '<div class="workspace-block-error">未知区块类型：' + type.replace(/[<>&]/g, '') + '</div>';
    }
    return entry(agent, block) || '';
  }

  function unregisterBlocksOf(owner) {
    let removed = 0;
    for (const [type, entry] of pluginBlocks) {
      if (entry.owner === owner) {
        pluginBlocks.delete(type);
        refreshers.delete(type);
        removed += 1;
      }
    }
    return removed;
  }

  /** refresher 可独立于 block 注册（refresher-only），摘除必须独立遍历，
   *  不能只依赖 unregisterBlocksOf 里按同名 block 的连带删除。 */
  function unregisterRefreshersOf(owner) {
    let removed = 0;
    for (const [type, entry] of refreshers) {
      if (entry.owner === owner) {
        refreshers.delete(type);
        removed += 1;
      }
    }
    return removed;
  }

  function registerRefresher(type, fn, owner) {
    const key = String(type || '').trim();
    if (!key) throw new TypeError('block type is required');
    if (typeof fn !== 'function') throw new TypeError(`refresher for "${key}" must be a function`);
    if (refreshers.has(key)) throw new Error(`refresher for "${key}" is already registered`);
    refreshers.set(key, { fn, owner: owner || null });
    return fn;
  }

  function refresh(type) {
    const entry = refreshers.get(String(type || ''));
    if (!entry) return false;
    entry.fn();
    return true;
  }

  /** 插件声明的事件处理器批量注册到分发器（ClawFW.actions），带 owner 以便卸载摘除。 */
  function registerActions(actions, owner) {
    const dispatcher = window.ClawFW?.actions;
    if (!dispatcher) {
      console.error('[claw-host] action 分发器未加载，插件交互不可用');
      return 0;
    }
    let count = 0;
    for (const [name, fn] of Object.entries(actions || {})) {
      dispatcher.register(name, fn, owner);
      count += 1;
    }
    return count;
  }

  function unregisterActionsOf(owner) {
    const dispatcher = window.ClawFW?.actions;
    if (!dispatcher || typeof dispatcher.unregisterOwner !== 'function') return 0;
    return dispatcher.unregisterOwner(owner);
  }

  // ── panels ────────────────────────────────────────────────────────
  // 收编 right-panel-registry 的既有语义（when 过滤、注册校验、Meta 元数据），
  // 不改变注册方行为；旧入口 window.ClawPanels 继续可用。
  const panels = new Map();

  // 懒面板声明（ADR-0044 P3）：清单侧先注册元数据占位（stub），rail 按钮与
  // 自定义清单立即可用；真实现（render/mountBody）随插件模块按需装载后
  // 经 registerPanel 替换 stub。插件卸载时 stub 恢复，可再次装载。
  const panelStubs = new Map(); // panelId -> { meta, pluginId, url }

  function normalizeValues(values) {
    if (values == null) return null;
    return (Array.isArray(values) ? values : [values]).map((value) => String(value));
  }

  // ── 归属级别声明（ADR-0059）─────────────────────────────────────
  // binding = { level, pin }，回答「面板实例属于谁」；与 manifest ui.panels[]
  // 的 scope（装配建议，回答「哪里能用」）是两个维度，字段名因此不能沿用 scope。
  //   - { level: 'workspace' }                 工作空间级：每个工作空间一个实例，与对话无关
  //   - { level: 'conversation' }              对话级、跟随：只留当前对话的实例（pin 缺省 false）
  //   - { level: 'conversation', pin: true }   对话级、可固定：被固定的对话各留一个实例
  // 不写即未声明，按「对话级、跟随」对待；global 是预留档（ADR-0059 §8），暂不开放声明。
  // 返回三态：undefined = 未声明（沿用缺省语义，注册表不落 binding 键）；
  // null = 非法声明；对象 = 归一化结果（workspace 恒 pin:false，pin 只在对话级有意义）。
  // 调用方按入参来源区分处理：register（模块作者自己的声明）非法即抛 TypeError；
  // declarePanel（服务端已校验的下发数据）非法丢弃并告警，不让一条坏声明拖垮整批懒声明。
  function normalizeBinding(raw) {
    if (raw == null) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) return null;
    const level = typeof raw.level === 'string' ? raw.level.trim() : '';
    if (level !== 'workspace' && level !== 'conversation') return null;
    if (raw.pin !== undefined && typeof raw.pin !== 'boolean') return null;
    return { level, pin: level === 'conversation' ? raw.pin === true : false };
  }

  function matches(values, actual) {
    return values === null || (actual != null && values.includes(String(actual)));
  }

  function registerPanel(id, panel, owner) {
    const key = String(id || '').trim();
    if (!key) throw new TypeError('Panel ID is required');
    // 双轨渲染（ADR-0044 P2c）：render（HTML 字符串型）或
    // mountBody（容器型，body 渲染权移交面板）至少提供其一
    if (!panel
        || (typeof panel.render !== 'function' && typeof panel.mountBody !== 'function')) {
      throw new TypeError(`Panel "${key}" must provide a render or mountBody function`);
    }
    const existing = panels.get(key);
    if (existing) {
      // stub → real 是唯一的受控替换路径：懒声明占位等到了它的实现。
      // real → real 仍是冲突（两个插件抢同一面板）。
      if (!existing.stub) throw new Error(`Panel "${key}" is already registered`);
      if (!panelStubs.has(key)) throw new Error(`Panel "${key}" has no lazy declaration`);
    }
    const when = panel.when || {};
    const opens = panel.opens == null ? [] : [...new Set((Array.isArray(panel.opens) ? panel.opens : [panel.opens]).map(String))];
    if (opens.length && (typeof panel.mountBody !== 'function' || typeof panel.onNavigate !== 'function')) {
      throw new TypeError('Panel opens declaration requires mountBody and onNavigate');
    }
    for (const type of opens) {
      const claimant = Array.from(panels.values()).find((candidate) => candidate.id !== key && candidate.opens?.includes(type));
      if (claimant) throw new Error(`Panel open type ${type} is already claimed by ${claimant.id}`);
    }
    // 懒声明替换是清单声明与实现模块的合流处（ADR-0056 §2 §4）：外部包把声明写在
    // manifest，模块未重复声明时沿用 stub 上的值。
    const stub = existing?.stub ? existing : null;
    const declared = {};
    if (stub) {
      // label / icon / order / description 以清单为准：运行期的声明更新同样写回这里。
      for (const field of ['label', 'icon', 'order', 'description']) {
        if (stub[field] != null) declared[field] = stub[field];
      }
      // title 可以是模块自带的、随状态变化的函数：模块没有时才沿用清单的。
      if (panel.title == null && stub.title != null) declared.title = stub.title;
    }
    // binding 归属级别（ADR-0059）与 when 同口径合流：模块声明的优先，没声明的
    // 沿用清单占位。register 是重建对象写入注册表，占位上的 binding 必须显式带上，
    // 否则懒面板被实现替换后归属级别丢失。模块声明非法直接抛错：这是模块作者
    // 自己的声明，静默丢弃会掩盖笔误。
    const { binding: rawModuleBinding, ...panelBody } = panel;
    const moduleBinding = normalizeBinding(rawModuleBinding);
    if (moduleBinding === null) {
      throw new TypeError(`Panel "${key}" has an invalid binding (expected { level: 'workspace' | 'conversation', pin?: boolean })`);
    }
    // 占位上的 binding 已由 declarePanel 归一化：要么合法对象要么不存在
    const binding = moduleBinding !== undefined ? moduleBinding : stub?.binding;
    const stubWhen = stub?.when || {};
    panels.set(key, {
      ...panelBody,
      ...declared,
      id: key,
      react: panel.react === 'shared' || stub?.react === 'shared' ? 'shared' : 'bundled',
      isolation: panel.isolation === 'shadow' || stub?.isolation === 'shadow' ? 'shadow' : 'legacy',
      opens,
      // 未声明时两侧都没有：不落 binding 键，与引入前一致
      ...(binding ? { binding } : {}),
      owner: owner || null,
      // when 逐字段合流：模块声明的字段优先，没声明的沿用清单。
      when: {
        agentIds: normalizeValues(when.agentIds ?? stubWhen.agentIds),
        surfaces: normalizeValues(when.surfaces ?? stubWhen.surfaces),
      },
    });
    return panels.get(key);
  }

  /**
   * 懒面板声明：清单侧启动即调用，注册元数据占位（stub）。stub 不带
   * render/mountBody，按钮与显隐过滤照常工作；打开时由编排层触发
   * ensurePlugin 装载真实现，registerPanel 把 stub 替换为 real。
   * loader = { pluginId, url } 指明实现所在的插件模块。
   */
  function declarePanel(id, meta, loader) {
    const key = String(id || '').trim();
    if (!key) throw new TypeError('Panel ID is required');
    if (!loader || !loader.pluginId || !loader.url) {
      throw new TypeError(`Panel "${key}" lazy declaration needs { pluginId, url }`);
    }
    if (panels.has(key)) throw new Error(`Panel "${key}" is already registered`);
    const when = (meta && meta.when) || {};
    // binding 归属级别（ADR-0059）：入参来自服务端已校验的下发数据，仍做防御性
    // 归一化——非法丢弃并告警，按未声明处理，不让一条坏声明拖垮整批懒声明。
    const { binding: rawBinding, ...restMeta } = meta || {};
    const binding = normalizeBinding(rawBinding);
    if (binding === null) {
      console.warn('[claw-host] 面板声明 binding 非法（已忽略，按未声明处理）：', key, rawBinding);
    }
    const stub = {
      ...restMeta,
      id: key,
      react: meta?.react === 'shared' ? 'shared' : 'bundled',
      isolation: meta?.isolation === 'shadow' ? 'shadow' : 'legacy',
      // 合法才落键：未声明/非法都不写 binding，占位语义与引入前一致
      ...(binding ? { binding } : {}),
      owner: null,
      stub: { pluginId: String(loader.pluginId), url: loader.url },
      when: { agentIds: normalizeValues(when.agentIds), surfaces: normalizeValues(when.surfaces) },
    };
    panelStubs.set(key, { meta: stub, pluginId: stub.stub.pluginId, url: stub.stub.url });
    panels.set(key, stub);
    return stub;
  }

  /** real 摘除后恢复对应 stub（若该面板有懒声明），面板可再次按需装载。 */
  function restorePanelStub(key) {
    const stubEntry = panelStubs.get(key);
    if (!stubEntry) return false;
    if (!panels.has(key)) panels.set(key, stubEntry.meta);
    return true;
  }

  /**
   * declarePanel 的逆操作：懒声明本身退场（stub 与注册项一起移除）。
   * 用于动态声明源（feature-ui-registry）：插件卸载/禁用后 server 不再
   * 下发该面板声明时，把按钮占位一并撤掉。已装载的 real 面板同样摘除。
   */
  function undeclarePanel(id) {
    const key = String(id || '').trim();
    const stubEntry = panelStubs.get(key);
    panelStubs.delete(key);
    // 返回值语义：进入时该面板存在于任一注册表（real 或 stub）= 声明退场
    // 构成变化。必须在 fire unloadPlugin 之前采样：模块无 unmount 钩子时
    // unloadPlugin 会同步直通卸载兜底（unregisterPanelsOf + restorePanelStub），
    // 中间把 panels 里的 real 摘掉——外层再查 panels.has 会误报「从未存在」，
    // changed=false 导致 rail 孤儿按钮残留（2026-11-21 浏览器实测定位）。
    const existed = panels.has(key) || Boolean(stubEntry);
    // 声明退场即卸载实现模块（该插件不再被任何面板声明引用时）：
    // loaded / loadState 残留会让重装后的 ensurePlugin 被 'loaded' 态拦截，
    // 面板永远卡在「加载中」，唯一恢复路径是刷新页面（2026-11-21 实测缺口）。
    // 卸载是异步收尾，不阻塞退场；unloadPlugin 幂等，多面板场景重复调用安全。
    if (stubEntry) {
      const stillUsed = Array.from(panelStubs.values()).some((entry) => entry.pluginId === stubEntry.pluginId);
      if (!stillUsed) {
        unloadPlugin(stubEntry.pluginId).catch((err) => {
          console.error('[claw-host] 声明退场后的模块卸载失败（忽略）：', stubEntry.pluginId, err);
        });
      }
    }
    if (!panels.has(key)) return existed;
    panels.delete(key);
    teardownPanel(key);
    return true;
  }

  /**
   * 面板摘除钩子：宿主编排层（debug-panel-host）注入。面板从注册表消失时
   * 若它正打开，需要走一次空面板渲染把 body 清空、按钮态复位——注册表
   * 不知道打开状态，这个清理只能由编排层完成（对齐 setPluginResolver 的注入模式）。
   */
  let panelTeardownHook = null;
  function setPanelTeardownHook(fn) {
    panelTeardownHook = typeof fn === 'function' ? fn : null;
  }

  function teardownPanel(key) {
    if (typeof panelTeardownHook !== 'function') return;
    try {
      panelTeardownHook(key);
    } catch (err) {
      // 钩子异常不得阻断摘除：面板照样从注册表消失，只是编排层清理可能不完整。
      console.error('[claw-host] 面板摘除钩子异常（继续摘除）：', key, err);
    }
  }

  function unregisterPanel(id) {
    const key = String(id || '').trim();
    if (!panels.has(key)) return false;
    panels.delete(key);
    // 懒声明面板摘除 real 后恢复 stub 占位（按钮不消失，可再次装载）
    restorePanelStub(key);
    teardownPanel(key);
    return true;
  }

  function unregisterPanelsOf(owner) {
    const removed = [];
    for (const [key, panel] of panels) {
      if (panel.owner === owner) {
        panels.delete(key);
        removed.push(key);
      }
    }
    for (const key of removed) {
      restorePanelStub(key);
      teardownPanel(key);
    }
    return removed.length;
  }

  function getAvailablePanels(context = {}) {
    return Array.from(panels.values()).filter(
      (panel) => matches(panel.when.agentIds, context.agentId) && matches(panel.when.surfaces, context.surface),
    );
  }

  // ── slots ─────────────────────────────────────────────────────────
  // 槽位挂载：宿主提供位置，APP 决定放什么。按签名比对，语义不变不动 DOM，
  // 避免轮询重渲染重建正在输入的输入框。
  const slots = new Map(); // slotId -> { signature, html, owner }

  function mountSlot(slotId, signature, render, owner) {
    const key = String(slotId || '').trim();
    if (!key) throw new TypeError('slotId is required');
    if (typeof render !== 'function') throw new TypeError(`slot "${key}" needs a render function`);
    const el = document.getElementById(key);
    if (!el) {
      console.error('[claw-host] 槽位元素不存在：', key);
      return false;
    }
    const sig = String(signature ?? '');
    const prev = slots.get(key);
    if (prev && prev.signature === sig) return false;
    el.innerHTML = render() || '';
    slots.set(key, { signature: sig, html: el.innerHTML, owner: owner || null });
    return true;
  }

  function clearSlot(slotId) {
    const key = String(slotId || '').trim();
    const el = document.getElementById(key);
    if (el) el.innerHTML = '';
    slots.delete(key);
  }

  /** 按插件摘除槽位：DOM 清空与记录删除一起做（卸载即界面消失）。 */
  function unregisterSlotsOf(owner) {
    const keys = [];
    for (const [key, entry] of slots) {
      if (entry.owner === owner) keys.push(key);
    }
    for (const key of keys) clearSlot(key);
    return keys.length;
  }

  // ── 全局浮动插件组件 ──────────────────────────────────────────────
  // 插件把面板里的一个节点交给宿主，宿主把它移进页面级浮层：按住拖动移动，
  // 放回时移回原来的位置。节点始终是同一个实例（React 面板交出自己的根容器
  // 同样适用），拖出、放回都不丢状态。浮层由宿主持有而非当前面板，切换右栏
  // 不影响它。坐标记录在服务端布局（panel-layout-store 经 getFloatLayoutState
  // 读出并写回 layout 节，ADR-0060 决策 6），刷新后由 store 编排恢复：按记录
  // 创建实例后调 restoreFloatComponent 取节点，再 openFloating 到记录坐标；
  // 本文件不再读浏览器存储。插件卸载与 mount 失败回滚按 owner 收回。
  // 节点要自带样式：面板 Shadow DOM 里的 <style> 不会跟着节点走。
  // 拖动：在浮层上按下只是记下起点，原地松开是一次点击；指针移动超过阈值才
  // 进入拖动，那时才把指针捕获到外壳上。按下到进入拖动之间，指针事件由挂在
  // 文档层的临时监听跟踪，指针快速划出浮层也不会丢掉这次拖动。
  const floatingComponents = new Map(); // id -> { owner, label, panel, restore, onReturn, onDetach, onFloat, onSettle, onLanguageChange }
  const floatingInstances = new Map();  // id -> { key, component, node, home, anchor, placeholder, drag, shell, body }
  // 动作钮悬在外壳右上角外侧：给视口留出这段距离，按钮才不会被裁掉。
  const FLOAT_ACTION_INSET = 14;
  // 按下后指针至少移动这么远才算拖动。
  const FLOAT_DRAG_THRESHOLD = 4;
  // 按在这些元素上不触发拖动，控件照常响应。
  const FLOAT_INTERACTIVE = 'button, input, textarea, select, a, label, summary, [contenteditable]:not([contenteditable="false"]), [data-floats-static]';
  const FLOAT_ICON_RETURN = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/><path d="M7 12h5m0 0-2-2m2 2-2 2"/></svg>';
  const FLOAT_ICON_CLOSE = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  // 占位元素会落进面板的 Shadow DOM，页面样式表够不着，样式只能内联；
  // 颜色只用 token：自定义属性能跨 Shadow 边界继承，双主题随之成立。
  const FLOAT_PLACEHOLDER_CSS = '.claw-float-placeholder{display:flex;align-items:center;justify-content:center;gap:8px;min-height:56px;padding:8px 12px;border:1px dashed var(--glass-border);border-radius:12px;color:var(--text-secondary);font-size:12px;line-height:1.5;font-family:inherit;box-sizing:border-box}.claw-float-placeholder__return{font-family:inherit;font-size:12px;line-height:1.5;color:var(--text-primary);background:var(--hover-bg);border:0;border-radius:999px;padding:4px 11px;cursor:pointer}';
  let floatReturnZone = null;
  let floatReturnZoneLabel = null;

  function floatText(zh, en) {
    return (typeof currentLanguage === 'string' ? currentLanguage : 'zh') === 'zh' ? zh : en;
  }

  // ── 布局钩子（panel-layout-store 订阅：浮层集合或坐标变化 → 重建记录）──
  let floatLayoutHook = null;
  function setFloatLayoutHook(fn) {
    floatLayoutHook = typeof fn === 'function' ? fn : null;
  }
  function notifyFloatLayout() {
    if (!floatLayoutHook) return;
    try { floatLayoutHook(); }
    catch (err) { console.error('[claw-host] float layout hook failed:', err); }
  }

  function floatLabelOf(component, key) {
    const label = typeof component.label === 'function' ? component.label() : component.label;
    return String(label || key);
  }

  function createFloatAction(icon) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'feature-detail-close claw-float__action';
    button.innerHTML = icon;
    return button;
  }

  /**
   * 外壳上宿主自己的文案：无障碍名称与两个动作钮的提示。创建时写一遍，
   * 界面语言切换后由 refreshFloatingTexts 按新语言重写。
   */
  function applyFloatShellTexts(instance) {
    const label = floatLabelOf(instance.component, instance.key);
    const separator = floatText('：', ': ');
    instance.shell.setAttribute('aria-label', label);
    for (const [button, text] of [
      [instance.returnButton, floatText('放回面板', 'Return to panel')],
      [instance.closeButton, floatText('收起', 'Dismiss')],
    ]) {
      button.title = text;
      button.setAttribute('aria-label', `${text}${separator}${label}`);
    }
  }

  function createFloatShell(key, component) {
    const shell = document.createElement('section');
    shell.className = 'claw-float';
    shell.dataset.float = key;
    shell.setAttribute('role', 'region');
    const actions = document.createElement('div');
    actions.className = 'claw-float__actions';
    const returnButton = createFloatAction(FLOAT_ICON_RETURN);
    const closeButton = createFloatAction(FLOAT_ICON_CLOSE);
    const bodyHost = document.createElement('div');
    bodyHost.className = 'claw-float__body';
    actions.appendChild(returnButton);
    actions.appendChild(closeButton);
    shell.appendChild(actions);
    shell.appendChild(bodyHost);
    return { key, component, shell, returnButton, closeButton, bodyHost, body: mountFloatBody(bodyHost) };
  }

  function mountFloatBody(bodyHost) {
    // 没有 Shadow DOM 时退化为普通子树，功能不缺，只是没有样式隔离。
    if (typeof bodyHost.attachShadow !== 'function') return bodyHost;
    return bodyHost.attachShadow({ mode: 'open' });
  }

  /** 面板原位的占位文案；创建时写一遍，界面语言切换后由 refreshFloatingTexts 重写。 */
  function applyFloatPlaceholderTexts(instance) {
    const label = floatLabelOf(instance.component, instance.key);
    instance.placeholderText.textContent = floatText(`「${label}」已在页面上`, `${label} is floating on the page`);
    instance.placeholderButton.textContent = floatText('放回', 'Return');
  }

  function createFloatPlaceholder(key) {
    const placeholder = document.createElement('div');
    placeholder.className = 'claw-float-placeholder';
    placeholder.dataset.floatPlaceholder = key;
    const style = document.createElement('style');
    style.textContent = FLOAT_PLACEHOLDER_CSS;
    const text = document.createElement('span');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'claw-float-placeholder__return';
    button.addEventListener('click', () => returnFloating(key));
    placeholder.appendChild(style);
    placeholder.appendChild(text);
    placeholder.appendChild(button);
    return { element: placeholder, text, button };
  }

  function floatSize(shell) {
    const rect = shell.getBoundingClientRect();
    return { width: rect.width || shell.offsetWidth || 0, height: rect.height || shell.offsetHeight || 0 };
  }

  function clampFloatPosition(instance, left, top) {
    const { width, height } = floatSize(instance.shell);
    return {
      left: Math.max(0, Math.min(window.innerWidth - width - FLOAT_ACTION_INSET, left)),
      top: Math.max(FLOAT_ACTION_INSET, Math.min(window.innerHeight - height, top)),
    };
  }

  function placeFloat(instance, left, top) {
    instance.shell.style.left = `${Math.round(left)}px`;
    instance.shell.style.top = `${Math.round(top)}px`;
  }

  function defaultFloatPosition(shell) {
    // 默认落在主内容列的右上角：不压底部输入条，也不钻进右栏。
    const anchor = document.getElementById('chat-container');
    const rect = anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null;
    const { width } = floatSize(shell);
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
      return { left: window.innerWidth - width - 16, top: FLOAT_ACTION_INSET };
    }
    return { left: rect.right - width - 16, top: rect.top + 16 };
  }

  function ensureFloatReturnZone() {
    if (floatReturnZone) return floatReturnZone;
    const zone = document.createElement('div');
    zone.className = 'claw-float-return-zone';
    zone.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'claw-float-return-zone__label';
    label.textContent = floatText('松手放回面板', 'Drop here to return to the panel');
    zone.appendChild(label);
    document.body.appendChild(zone);
    floatReturnZone = zone;
    floatReturnZoneLabel = label;
    return zone;
  }

  function showFloatReturnZone() {
    const zone = ensureFloatReturnZone();
    // 右栏展开时整块面板都算落点，收起时只是右侧一条。
    const workspace = document.querySelector('.right-workspace');
    const rect = workspace && typeof workspace.getBoundingClientRect === 'function' ? workspace.getBoundingClientRect() : null;
    const stripLeft = window.innerWidth - Math.min(260, window.innerWidth * 0.4);
    const left = rect && rect.width > 0 ? Math.min(rect.left, stripLeft) : stripLeft;
    zone.style.left = `${Math.max(0, Math.round(left))}px`;
    zone.classList.add('is-visible');
    return zone;
  }

  function hideFloatReturnZone() {
    floatReturnZone?.classList.remove('is-visible', 'is-active');
  }

  function isFloatOverReturnZone(instance) {
    if (!floatReturnZone) return false;
    const rect = instance.shell.getBoundingClientRect();
    const zone = floatReturnZone.getBoundingClientRect();
    return rect.left + rect.width / 2 >= zone.left;
  }

  function isInteractivePress(event, shell) {
    // 事件从浮层内容区的 Shadow DOM 冒出来时 target 被重定向成外壳，只有
    // composedPath 能看到真实按下点。
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const end = path.indexOf(shell);
    for (let index = 0; index <= end; index += 1) {
      const node = path[index];
      if (node && typeof node.matches === 'function' && node.matches(FLOAT_INTERACTIVE)) return true;
    }
    return false;
  }

  /**
   * 按下时记下抓取点，并把这次按压期间的指针事件接到文档层：指针快速划出浮层，
   * 这次按压也不会跟丢。此时不接管指针，浮层里的内容照常收到按下之后的移动与
   * 松开。engaged 为 true 时直接进入拖动（从面板里拉出时指针早已在拖动中）。
   */
  function pressFloat(instance, event, { engaged = false } = {}) {
    if (!event || !event.buttons) return false;
    // 上一次按压的松开没有送达（例如按住时切走了窗口）：以这次新的按下为准。
    if (instance.drag) endFloatDrag(instance, { released: false });
    const rect = instance.shell.getBoundingClientRect();
    const drag = {
      pointerId: event.pointerId,
      // 抓取点：按下的位置相对浮层左上角的偏移，拖动期间保持不变。
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      startX: event.clientX,
      startY: event.clientY,
      engaged: false,
      returnZoneArmed: false,
    };
    const onEnd = (endEvent) => {
      if (endEvent.pointerId === drag.pointerId) {
        // pointercancel 是浏览器/系统取消这次指针流，不是用户主动松手；结束拖动，
        // 但不得把浮层当前所在位置解释成用户选择了放回区域。
        endFloatDrag(instance, { released: endEvent.type === 'pointerup' });
      }
    };
    drag.listeners = [
      ['pointermove', (moveEvent) => dragFloat(instance, moveEvent)],
      ['pointerup', onEnd],
      ['pointercancel', onEnd],
    ];
    for (const [type, listener] of drag.listeners) document.addEventListener(type, listener, true);
    instance.drag = drag;
    if (engaged) engageFloatDrag(instance);
    return true;
  }

  function engageFloatDrag(instance) {
    const drag = instance.drag;
    drag.engaged = true;
    // 捕获到外壳上：指针移出浮层、移出窗口，事件仍送到外壳。
    try { instance.shell.setPointerCapture(drag.pointerId); }
    catch { /* 捕获不了也不影响：文档层的监听照样跟得到这次拖动。 */ }
    instance.shell.classList.add('is-dragging');
    showFloatReturnZone();
  }

  function dragFloat(instance, event) {
    const drag = instance.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.engaged) {
      // 还没移动够一段距离：不算拖动，浮层不动。
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < FLOAT_DRAG_THRESHOLD) return;
      engageFloatDrag(instance);
    }
    const placed = clampFloatPosition(instance, event.clientX - drag.offsetX, event.clientY - drag.offsetY);
    placeFloat(instance, placed.left, placed.top);
    const overReturnZone = isFloatOverReturnZone(instance);
    // 面板自己可能就在放回区域里（撸猫面板位于右栏）：浮出时若直接松手，
    // 不能把初始位置误认为用户执行了“拖回”。必须先离开放回区，再重新拖入。
    if (!overReturnZone) drag.returnZoneArmed = true;
    if (floatReturnZone) floatReturnZone.classList.toggle('is-active', overReturnZone && drag.returnZoneArmed);
  }

  /**
   * 这次按压结束：用户松手、被系统取消，或浮层被收回。released 为 false 表示不是
   * 用户松手而是浮层被收回：不保存位置，也不触发放回。
   */
  function endFloatDrag(instance, { released = true } = {}) {
    const drag = instance.drag;
    if (!drag) return;
    instance.drag = null;
    for (const [type, listener] of drag.listeners) document.removeEventListener(type, listener, true);
    if (!drag.engaged) return;
    instance.shell.classList.remove('is-dragging');
    // Read the drop target before hiding it: display:none collapses its rect to zero,
    // which otherwise makes every released float appear to overlap the return zone.
    const shouldReturn = released && drag.returnZoneArmed && isFloatOverReturnZone(instance);
    hideFloatReturnZone();
    if (!released) return;
    notifyFloatLayout(); // 拖动结束：坐标变化 → 布局记录同步
    if (shouldReturn) returnFloating(instance.key);
  }

  function attachFloatDrag(instance) {
    const { shell } = instance;
    const onPointerDown = (event) => {
      if (event.button !== 0 || isInteractivePress(event, shell)) return;
      // 取消按下的默认行为（选中文本、拖动图片等）；click 照常派发。
      event.preventDefault?.();
      pressFloat(instance, event);
    };
    const onResize = () => {
      const placed = clampFloatPosition(instance, Number.parseFloat(shell.style.left) || 0, Number.parseFloat(shell.style.top) || 0);
      placeFloat(instance, placed.left, placed.top);
    };
    const onReturn = () => returnFloating(instance.key);
    const onClose = () => closeFloating(instance.key);
    instance.returnButton.addEventListener('click', onReturn);
    instance.closeButton.addEventListener('click', onClose);
    shell.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('resize', onResize, { passive: true });
    instance.dispose = () => {
      instance.returnButton.removeEventListener('click', onReturn);
      instance.closeButton.removeEventListener('click', onClose);
      shell.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onResize);
      endFloatDrag(instance, { released: false });
      shell.remove();
    };
  }

  function settleFloatNode(instance) {
    // 节点回到原位返回 true（同一实例，状态不丢）；原位已不在页面上时丢弃节点。
    const { node, home, anchor } = instance;
    if (instance.placeholder) instance.placeholder.remove();
    instance.placeholder = null;
    if (!home || !home.isConnected) {
      node.remove();
      return false;
    }
    home.insertBefore(node, anchor && anchor.parentNode === home ? anchor : null);
    return true;
  }

  function runFloatCallback(component, name, node) {
    if (typeof component[name] !== 'function') return;
    try { component[name](node); }
    catch (err) { console.error(`[claw-host] 浮动组件 ${name} 回调失败：`, component.owner, err); }
  }

  /** 放回时打开浮层所属的面板：组件登记时用 panel 指定面板 id，没指定时与组件 id 相同。 */
  function openPanelForFloat(key, component) {
    if (typeof component.onReturn === 'function') {
      runFloatCallback(component, 'onReturn');
      return;
    }
    const panelId = String(component.panel || key).trim();
    const button = document.querySelector(`.rail-button[data-panel="${panelId}"]`);
    if (button && window.activeFeaturePanel !== panelId) button.click();
  }

  function openFloating(id, node, options = {}) {
    const key = String(id || '').trim();
    const component = floatingComponents.get(key);
    if (!component || !node) return false;
    const current = floatingInstances.get(key);
    // 一个浮动组件同一时刻只持有一个节点。
    if (current) {
      if (current.node === node) return true;
      dismissFloating(key);
    }
    const home = node.parentNode || null;
    const anchor = node.nextSibling || null;
    let created;
    try { created = createFloatShell(key, component); }
    catch (err) {
      console.error('[claw-host] 浮动组件外壳创建失败：', key, err);
      return false;
    }
    // 拉出前节点在屏幕上的矩形：浮层据此落在节点原来的位置上。
    const before = options.before || null;
    const instance = { key, component, node, home, anchor, placeholder: null, drag: null, ...created };
    floatingInstances.set(key, instance);
    applyFloatShellTexts(instance);
    document.body.appendChild(instance.shell);
    instance.body.appendChild(node);
    if (home && home.isConnected) {
      const placeholder = createFloatPlaceholder(key);
      instance.placeholder = placeholder.element;
      instance.placeholderText = placeholder.text;
      instance.placeholderButton = placeholder.button;
      applyFloatPlaceholderTexts(instance);
      home.insertBefore(instance.placeholder, anchor && anchor.parentNode === home ? anchor : null);
    }
    // 先通知插件节点已浮出，再量尺寸：插件常在这一步把节点换成紧凑外观。
    runFloatCallback(component, 'onFloat', node);
    // 坐标只看调用方：恢复流程传记录坐标，页内拖出由 before 矩形算；都没有
    // （显式 open 无坐标）时落默认位，经 clampFloatPosition 钳制。
    let left = Number.isFinite(options.left) ? options.left : null;
    let top = Number.isFinite(options.top) ? options.top : null;
    if (before) {
      left = before.left - (instance.bodyHost.getBoundingClientRect().left - instance.shell.getBoundingClientRect().left);
      top = before.top - (instance.bodyHost.getBoundingClientRect().top - instance.shell.getBoundingClientRect().top);
      const after = options.grab ? node.getBoundingClientRect() : null;
      if (after && before.width > 0 && before.height > 0 && after.width > 0 && after.height > 0) {
        // 有指针按着（从面板里拉出）：抓取点留在节点上的同一相对位置。节点浮出后
        // 缩成紧凑外观时，缩小的是抓取点四周，指针仍在手里抓的那个点上。
        left += (before.width - after.width) * ((options.grab.clientX - before.left) / before.width);
        top += (before.height - after.height) * ((options.grab.clientY - before.top) / before.height);
      }
    }
    if (!Number.isFinite(left) || !Number.isFinite(top)) {
      ({ left, top } = defaultFloatPosition(instance.shell));
    }
    const placed = clampFloatPosition(instance, left, top);
    placeFloat(instance, placed.left, placed.top);
    notifyFloatLayout(); // 浮出 → 布局记录同步（含坐标）
    attachFloatDrag(instance);
    return true;
  }

  function tearOffFloating(id, node, event) {
    const key = String(id || '').trim();
    const existing = floatingInstances.get(key);
    // 已在页面上：后续拖动由外壳接管，这里不再重复接管指针。
    if (existing && existing.node === node) return true;
    const rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    // 传入的指针仍按着才由浮层接上这次拖动；没有按键时只是浮出，停在原处。
    const pressed = Boolean(event && event.buttons);
    if (!openFloating(key, node, rect ? { before: rect, grab: pressed ? event : null } : {})) return false;
    if (pressed) pressFloat(floatingInstances.get(key), event, { engaged: true });
    return true;
  }

  function dismissFloating(id, { reopen = false, notify = true } = {}) {
    const key = String(id || '').trim();
    const instance = floatingInstances.get(key);
    if (!instance) return false;
    floatingInstances.delete(key);
    instance.dispose?.();
    const returned = settleFloatNode(instance);
    notifyFloatLayout(); // 收起/放回：浮动集合变化 → 布局记录同步（float 记录清掉）
    // 插件卸载时不再回调：插件自身已在收尾。
    if (!notify) return true;
    if (returned) runFloatCallback(instance.component, 'onSettle', instance.node);
    else runFloatCallback(instance.component, 'onDetach', instance.node);
    if (reopen) openPanelForFloat(key, instance.component);
    return true;
  }

  function returnFloating(id) {
    return dismissFloating(id, { reopen: true });
  }

  function closeFloating(id) {
    return dismissFloating(id);
  }

  /**
   * 布局恢复取节点（panel-layout-store 编排，ADR-0060 决策 6）：实例已创建后
   * 由 store 调用，参数 (bodyEl, context)——bodyEl 是该实例交给面板回调的同一
   * 个节点。返回节点或解析为节点的 Promise（React 渲染异步提交）；null /
   * undefined / 抛错由 store 处理（清 float 记录，不重试）。不再在 register
   * 时调用——旧「register 即自恢复」路径已随浏览器存储一起删除。
   *
   * restore 的返回节点契约：应返回实例体内已挂载的节点（挂在该实例的 DOM
   * 子树下）——放回面板时同一节点回原位，现场与状态都保留。返回游离节点
   *（未挂进实例体内）也可以浮出，但那是「无家」的节点：放回时节点会被
   * 丢弃（settleFloatNode 走丢弃分支、只打开面板），面板需自行重建内容。
   */
  function restoreFloatComponent(componentId, bodyEl, context) {
    const key = String(componentId || '').trim();
    const component = floatingComponents.get(key);
    if (!component || typeof component.restore !== 'function') return Promise.resolve(null);
    return Promise.resolve().then(() => component.restore(bodyEl, context));
  }

  function registerFloating(id, spec, owner) {
    const key = String(id || '').trim();
    if (!key) throw new TypeError('floating component id is required');
    const label = spec && spec.label;
    if (typeof label !== 'string' && typeof label !== 'function') {
      throw new TypeError(`floating component "${key}" needs a label`);
    }
    if (floatingComponents.has(key)) throw new Error(`floating component "${key}" is already registered`);
    const component = { ...spec, owner: owner || null };
    floatingComponents.set(key, component);
    return () => {
      if (floatingComponents.get(key) !== component) return;
      closeFloating(key);
      floatingComponents.delete(key);
    };
  }

  function unregisterFloatingOf(owner) {
    const keys = [...floatingComponents].filter(([, item]) => item.owner === owner).map(([key]) => key);
    for (const key of keys) {
      dismissFloating(key, { notify: false });
      floatingComponents.delete(key);
    }
    return keys.length;
  }

  /**
   * 界面语言切换后调用（i18n-environment-state 的 applyLanguage）：浮层外壳、面板
   * 占位与落点提示里宿主自己的文案按新语言重写。浮层里节点内的文案由插件负责：
   * 登记了 onLanguageChange 的组件收到通知，参数是它的节点。
   */
  function refreshFloatingTexts() {
    for (const instance of floatingInstances.values()) {
      applyFloatShellTexts(instance);
      if (instance.placeholder) applyFloatPlaceholderTexts(instance);
      runFloatCallback(instance.component, 'onLanguageChange', instance.node);
    }
    if (floatReturnZoneLabel) {
      floatReturnZoneLabel.textContent = floatText('松手放回面板', 'Drop here to return to the panel');
    }
  }

  // ── 布局查询面（panel-layout-store 消费；只读，不做任何写）──────────
  /** 浮动实例清单：id、宿主节点（浮出前的父）、当前坐标。 */
  function getFloatLayoutState() {
    const result = [];
    for (const [id, instance] of floatingInstances) {
      const left = Number.parseFloat(instance.shell.style.left);
      const top = Number.parseFloat(instance.shell.style.top);
      result.push({
        id,
        component: id,
        home: instance.home || null,
        left: Number.isFinite(left) ? left : null,
        top: Number.isFinite(top) ? top : null,
      });
    }
    return result;
  }

  /** 已登记的浮动组件清单（id + 所属插件），对账用。 */
  function getFloatOwners() {
    return [...floatingComponents].map(([id, component]) => ({ id, owner: component.owner || null }));
  }

  /** 懒面板占位信息（pluginId + url），布局恢复据此提前装载。 */
  function getPanelStubInfo(panelId) {
    const entry = panelStubs.get(String(panelId || '').trim());
    return entry ? { pluginId: entry.pluginId, url: entry.url } : null;
  }

  // ── effect 撤销面 ─────────────────────────────────────────────────
  // 插件在 mount 里把超出注册面的副作用清理（定时器、事件源、observer）登记
  // 进来；卸载与激活失败回滚时宿主统一执行。注册面兜底由此升级为对任意
  // 副作用的契约（ADR-0044 决策 3）。effect 只在绑定 owner 的 api 上暴露
  // （makeOwnerBoundApi），无主 effect 无人执行，顶层不提供。
  const effects = new Map(); // owner -> Set<disposer>

  function registerEffect(owner, disposer) {
    if (typeof disposer !== 'function') return false;
    let set = effects.get(owner);
    if (!set) {
      set = new Set();
      effects.set(owner, set);
    }
    set.add(disposer);
    return true;
  }

  async function runEffectsOf(owner) {
    const set = effects.get(owner);
    if (!set) return 0;
    effects.delete(owner); // 先取走清单再执行：disposer 重入登记的进下一轮，天然幂等
    for (const dispose of set) {
      try {
        const result = dispose();
        if (result && typeof result.then === 'function') await result;
      } catch (err) {
        // 单个 disposer 抛错不得阻断其余清理（与 unmount 抛错误摘除必达同语义）。
        console.error('[claw-host] effect 清理异常（继续其余清理）：', owner, err);
      }
    }
    return set.size;
  }

  // ── 插件装载与卸载 ─────────────────────────────────────────────────
  const loaded = new Map(); // pluginId -> { module, owner }
  // pluginId -> 'loading' | 'loaded' | 'failed'。失败后不再自动重试：渲染是
  // 高频路径，重试会造成请求风暴；恢复手段是刷新页面。
  const loadState = new Map();
  const loadCallbacks = [];
  // agent → pluginId 的解析由宿主清单提供（claw-host 不认识 APP 清单格式）。
  let ownerOfAgent = null;
  function setPluginResolver(fn) {
    ownerOfAgent = typeof fn === 'function' ? fn : null;
  }

  /**
   * 按模块对象完成注册（block / refresher / action）。
   * 与动态 import 分开，是因为注册步骤本身不依赖模块来源；
   * loadPlugin 取到模块后即调用它。
   */
  /**
   * 绑定 owner 的宿主 api：插件 mount(host) 拿到的是这份——其中的注册方法
   * （blocks / panels / slots / effect）自动带上当前插件 owner，插件不必显式
   * 传参，宿主内部也无「当前激活插件」可变全局（async mount 交织下会串）。
   * 显式传 owner 参数的调用方优先（宿主内部与测试）。
   */
  function makeOwnerBoundApi(owner) {
    return {
      ...api,
      blocks: {
        ...api.blocks,
        register: (type, renderer, explicit) => api.blocks.register(type, renderer, explicit ?? owner),
        registerRefresher: (type, fn, explicit) => api.blocks.registerRefresher(type, fn, explicit ?? owner),
      },
      panels: {
        ...api.panels,
        register: (id, panel, explicit) => api.panels.register(id, panel, explicit ?? owner),
      },
      slots: {
        ...api.slots,
        mount: (slotId, signature, render, explicit) => api.slots.mount(slotId, signature, render, explicit ?? owner),
      },
      floats: {
        ...api.floats,
        register: (id, spec, explicit) => api.floats.register(id, spec, explicit ?? owner),
      },
      effect: (disposer) => registerEffect(owner, disposer),
    };
  }

  async function activatePlugin(key, mod, url) {
    const owner = mod.id || key;
    for (const [type, renderer] of Object.entries(mod.blocks || {})) {
      registerBlock(type, renderer, owner);
    }
    for (const [type, fn] of Object.entries(mod.refreshers || {})) {
      registerRefresher(type, fn, owner);
    }
    if (mod.actions) registerActions(mod.actions, owner);
    if (mod.panels) {
      for (const [panelId, panel] of Object.entries(mod.panels)) {
        registerPanel(panelId, panel, owner);
      }
    }
    if (typeof mod.mount === 'function') {
      try {
        await mod.mount(makeOwnerBoundApi(owner));
      } catch (err) {
        // mount 抛错时回滚本轮注册项（声明式 + mount 内经绑定 api 动态注册的
        // 都带 owner，一并可摘）：半激活插件不在 loaded 表里，unloadPlugin
        // 够不着，不回滚就泄漏到刷新页面。
        unregisterBlocksOf(owner);
        unregisterRefreshersOf(owner);
        unregisterActionsOf(owner);
        unregisterPanelsOf(owner);
        unregisterSlotsOf(owner);
        unregisterFloatingOf(owner);
        await runEffectsOf(owner);
        throw err;
      }
    }
    // 激活成功后浮动记录的对账（清掉已不再登记的组件对应条目）由
    // panel-layout-store 经 onPluginLoadSettled 钩子完成，宿主不再持浏览器记忆。
    loaded.set(key, { module: mod, owner, url });
    return mod;
  }

  async function loadPlugin(pluginId, url) {
    const key = String(pluginId || '').trim();
    if (!key) throw new TypeError('pluginId is required');
    const entry = loaded.get(key);
    if (entry && (!url || entry.url === url)) return entry.module;
    // 同 pluginId 换 url（换版重声明）：旧模块先卸载再装新，否则短路命中
    // 旧 entry，面板永远展示上一版实现。
    if (entry) await unloadPlugin(key);
    // 子路径部署收口（docs/plans/2026-11-14-frontend-basepath-unification.md）：
    // 清单声明的是应用内路径（相对站点根），动态 import 不经 window.fetch
    // patch，须在此统一过 base-path 映射，否则脱离部署前缀 404。
    const moduleUrl = window.__PROTOCLAW_APP_URL__?.(url) || url;
    const module = await import(moduleUrl);
    return activatePlugin(key, module.default || module);
  }

  /**
   * 渲染路径触发的幂等装载：同一插件在 loading / loaded / failed 时都不再发起。
   * 完成后回调通知（宿主据此重渲染，把占位或错误态换成真实内容）。
   * 返回是否本次真正发起了装载。
   */
  function ensurePlugin(pluginId, url) {
    const key = String(pluginId || '').trim();
    if (!key) return false;
    const state = loadState.get(key);
    if (state === 'loading' || state === 'failed') return false;
    if (state === 'loaded') {
      const entry = loaded.get(key);
      // 换版重声明（url 变了）不算已装载：放行走重新装载，loadPlugin 内部
      // 先卸旧模块再 import 新 url。
      if (!url || !entry || entry.url === url) return false;
    }
    loadState.set(key, 'loading');
    loadPlugin(key, url)
      .then(() => {
        // 落定时插件可能已被显式卸载（loadState 被清空）：过期落定不得回写，
        // 否则恢复的 stub 会被 failed/loaded 态拦截，懒面板卡死在占位。
        if (loadState.get(key) === 'loading') loadState.set(key, 'loaded');
        notifyLoadSettled(key);
      })
      .catch((err) => {
        if (loadState.get(key) === 'loading') loadState.set(key, 'failed');
        console.error('[claw-host] 插件装载失败：', key, url, err);
        notifyLoadSettled(key);
      });
    return true;
  }

  function notifyLoadSettled(pluginId) {
    for (const cb of loadCallbacks) {
      try { cb(pluginId); } catch (err) { console.error('[claw-host] 装载回调异常：', err); }
    }
  }

  /** 注册装载落定回调（宿主用于重渲染），返回取消函数。 */
  function onPluginLoadSettled(cb) {
    if (typeof cb !== 'function') return () => {};
    loadCallbacks.push(cb);
    return () => {
      const index = loadCallbacks.indexOf(cb);
      if (index >= 0) loadCallbacks.splice(index, 1);
    };
  }

  function getPluginLoadState(pluginId) {
    return loadState.get(String(pluginId || '').trim()) || null;
  }

  /**
   * 卸载插件：先给插件自身清理机会（unmount），再由宿主按 owner 摘除它注册的
   * 一切——blocks / refreshers / actions / panels / slots 与 effect 清单。
   * 摘除顺序：注册项先消失（DOM 面即刻撤下），effect 清单最后执行（定时器、
   * 订阅收尾）。插件忘记清理也不能留下悬空注册项——这是「随时挂上、卸载」
   * 承诺的兜底。
   */
  async function unloadPlugin(pluginId) {
    const key = String(pluginId || '').trim();
    const entry = loaded.get(key);
    if (!entry) return false;
    try {
      if (typeof entry.module.unmount === 'function') await entry.module.unmount();
    } catch (err) {
      // 插件 unmount 抛错不得跳过宿主摘除：否则插件僵尸化——loaded 表与
      // 注册表都残留，重装同名 type 直接报错。记录后继续，清理必达。
      console.error('[claw-host] 插件 unmount 异常（继续摘除注册项）：', key, err);
    }
    unregisterBlocksOf(entry.owner);
    unregisterRefreshersOf(entry.owner);
    unregisterActionsOf(entry.owner);
    unregisterPanelsOf(entry.owner);
    unregisterSlotsOf(entry.owner);
    unregisterFloatingOf(entry.owner);
    await runEffectsOf(entry.owner);
    loaded.delete(key);
    // 卸载后允许渲染路径重新拉起（懒面板 stub 恢复后再点开走 ensurePlugin）。
    // loadState 只拦幂等渲染触发，不影响 loadPlugin 的显式重装载路径。
    loadState.delete(key);
    return true;
  }

  function isPluginLoaded(pluginId) {
    return loaded.has(String(pluginId || '').trim());
  }

  const api = {
    version: VERSION,
    blocks: {
      registerPrimitive,
      register: registerBlock,
      render: renderBlock,
      has: (type) => primitives.has(String(type)) || pluginBlocks.has(String(type)),
      isPrimitive: (type) => primitives.has(String(type)),
      unregisterOwner: unregisterBlocksOf,
      registerRefresher,
      refresh,
    },
    panels: {
      register: registerPanel,
      declare: declarePanel,
      getSettingsBinding: (id) => panelStubs.get(id)?.meta.pluginSettings,
      updateDeclaration(id, meta) {
        const stub = panelStubs.get(id);
        if (!stub) return false;
        const when = { agentIds: normalizeValues(meta.when?.agentIds), surfaces: normalizeValues(meta.when?.surfaces) };
        Object.assign(stub.meta, meta, { when });
        const panel = panels.get(id);
        if (panel && panel !== stub.meta) Object.assign(panel, meta, { when });
        return true;
      },
      undeclare: undeclarePanel,
      unregister: unregisterPanel,
      get: (id) => panels.get(String(id)),
      getAll: () => Array.from(panels.values()),
      getAvailable: getAvailablePanels,
      has: (id) => panels.has(String(id)),
    },
    slots: { mount: mountSlot, clear: clearSlot },
    floats: {
      register: registerFloating,
      tearOff: tearOffFloating,
      open: openFloating,
      returnToPanel: returnFloating,
      close: closeFloating,
      getAll: () => [...floatingComponents.keys()],
      isOpen: (id) => floatingInstances.has(String(id || '').trim()),
      unregisterOwner: unregisterFloatingOf,
    },
    // 界面语言切换后重写浮层外壳、占位与落点提示的文案（i18n-environment-state 调用）。
    refreshFloatingTexts,
    // 面板偏好（ADR-0046 决策 3）：按 panelId 命名空间的服务端 KV，随工作空间走。
    // 面板作者经 host.panelPrefs(panelId) 拿 { get, set }；存储与多空间隔离由宿主
    // 负责（api：/api/feature-ui/panel-prefs，与呈现配置同一份工作空间文件）。
    panelPrefs(panelId) {
      const id = String(panelId || '').trim();
      if (!id) throw new Error('panelPrefs(panelId): panelId 不能为空');
      // 聚焦工作空间（顶层 let 裸读，与 workspace.focusedRuntimeId 同模式）；
      // 无聚焦时落主空间。读发生在面板交互时（非渲染关键路径），暂态空值可接受。
      const prefsAgentId = () => (String(focusedAgentId || '').trim() || 'programming-helper');
      // 面板级内存缓存：同页面会话内 get 免二次请求；set 合并整块 PUT（幂等）
      const cache = () => {
        panelPrefsCacheByAgent.set(prefsAgentId(), panelPrefsCacheByAgent.get(prefsAgentId()) || new Map());
        return panelPrefsCacheByAgent.get(prefsAgentId());
      };
      const ensureLoaded = () => {
        const agentCache = cache();
        if (agentCache.has(id)) return Promise.resolve(agentCache.get(id));
        return fetch('/api/feature-ui/ui-prefs?agentId=' + encodeURIComponent(prefsAgentId()))
          .then((res) => (res.ok ? res.json() : Promise.reject(new Error('HTTP ' + res.status))))
          .then((body) => {
            const prefs = (body?.prefs?.panelPrefs && body.prefs.panelPrefs[id]) || {};
            agentCache.set(id, prefs);
            return prefs;
          })
          .catch(() => { agentCache.set(id, {}); return {}; });
      };
      return {
        get(key) {
          return ensureLoaded().then((prefs) => prefs[key]);
        },
        set(key, value) {
          const agentId = prefsAgentId();
          return ensureLoaded().then((prefs) => {
            const next = { ...prefs, [String(key)]: value };
            cache().set(id, next);
            return fetch('/api/feature-ui/panel-prefs', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ agentId, panelId: id, prefs: next }),
            }).then((res) => {
              if (!res.ok) throw new Error('HTTP ' + res.status);
            }).catch((err) => {
              // 落盘失败保留乐观态，下次 set 整块重 PUT 自愈
              console.warn('[claw-host] panelPrefs.set 落盘失败（下次写入重试）：', err);
            });
          });
        },
      };
    },
    // 工作空间动作：插件不该直接引用宿主全局函数（runWorkspaceAction 等），
    // 统一经此入口调用。宿主实现变更时只改这里，插件不受影响。
    workspace: {
      runAction(rawAction, triggerButton) {
        return window.runWorkspaceAction(rawAction, triggerButton);
      },
      // 当前选中的 agent 记录（宿主封装；插件不直接依赖该全局实现）
      currentAgent() {
        return typeof getCurrentAgentRecord === 'function' ? getCurrentAgentRecord() : null;
      },
      // 当前聚焦会话的 runtime 寻址键（user-turn 等会话输入 API 的路径参数）；
      // 无运行中会话时返回 ''。同步读取（stale check 同源 currentRuntimeAgentId）。
      focusedRuntimeId() {
        return String(currentRuntimeAgentId || '').trim();
      },
      // 按 id 查 agent 条目（含 workspace_sessions 投影；找不到返回 null）
      agentById(agentId) {
        const id = String(agentId || '');
        if (!id || !Array.isArray(allAgents)) return null;
        return allAgents.find((item) => item?.id === id) || null;
      },
      // 整屏重渲染（插件改了自己的导航状态后由宿主重建视图）
      rerender() {
        if (typeof renderCurrentMainView === 'function') renderCurrentMainView();
      },
      // 切换首页/对话等视图模式（setPreferredUnitMode 是 app-ui 的顶层函数，
      // 插件不裸引用：宿主签名变更时只改此处）
      setUnitMode(mode, agent) {
        if (typeof setPreferredUnitMode === 'function') setPreferredUnitMode(mode, agent);
      },
      // 工作空间状态（服务端下发的 workspace_state，插件按需读取）
      workspaceState(agent) {
        return typeof getAgentWorkspaceState === 'function' ? getAgentWorkspaceState(agent) : null;
      },
      // 该工作空间的会话列表（按目录/项目聚合，插件做只读投影）
      sessions(agent) {
        return typeof getWorkspaceSessions === 'function' ? getWorkspaceSessions(agent) : [];
      },
      // Feature 仓库数据（宿主侧多处复用：配置面板、装配台、Studio 首页）
      featureRepository(agent, block) {
        return typeof getFeatureRepositoryData === 'function'
          ? getFeatureRepositoryData(agent, block)
          : null;
      },
    },
    // 宿主能力统一经注入暴露，插件避免绑定到宿主内部符号名。
    // 顶层 let/const 可由模块按裸标识符解析，但不会成为 window 属性；
    // 注入面使宿主改名或替换实现时只需调整此处。
    env: {
      get language() {
        return (typeof currentLanguage === 'string' ? currentLanguage : 'zh');
      },
      isZh() {
        return (typeof currentLanguage === 'string' ? currentLanguage : 'zh') === 'zh';
      },
      escapeHtml(value) {
        return window.escapeHtml ? window.escapeHtml(value) : String(value ?? '');
      },
      // KaTeX 排版增强（指南正文用；对话页同款）
      enhanceMathInElement(el) {
        return typeof enhanceMathInElement === 'function' ? enhanceMathInElement(el) : undefined;
      },
      // 图片缩放层（指南正文里点击图片复用对话页行为）
      openImageZoom(src) {
        return typeof openImageZoom === 'function' ? openImageZoom(src) : undefined;
      },
      // 工作空间日期格式化（统一口径，避免插件各写一份）
      formatDate(value) {
        return typeof formatWorkspaceDate === 'function' ? formatWorkspaceDate(value) : '';
      },
      // 幂等键（与宿主请求通道同一生成实现；coder 插件的 interrupt 等直连请求用）。
      // 自足实现：原先裸引用 window.newIdempotencyKey（靠 wg-threads-panel 的 classic
      // 顶层声明提供），该脚本改按需装载（lazy-domains）后未装载期恒为 undefined，
      // typeof 守卫静默退化为空键；内联后行为不再依赖其它脚本的装载时点。
      newIdempotencyKey() {
        const cryptoObj = (typeof crypto !== 'undefined') ? crypto : null;
        if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
          return cryptoObj.randomUUID();
        }
        return `key-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      },
      markdown: {
        render: (text) => (window.renderMarkdown ? window.renderMarkdown(text) : String(text ?? '')),
        splitBlocks: (text) => (window.splitMarkdownBlocks ? window.splitMarkdownBlocks(text) : []),
        isEditableBlock: (block) => (window.isEditableMarkdownBlock ? window.isEditableMarkdownBlock(block) : false),
        replaceBlock: (src, idx, text) => (window.replaceMarkdownBlock
          ? window.replaceMarkdownBlock(src, idx, text)
          : src),
      },
    },
    loadPlugin,
    // 已取得的模块对象直接激活（不重新 import）：供宿主内部与测试复用同一注册路径
    activatePlugin,
    ensurePlugin,
    onPluginLoadSettled,
    getPluginLoadState,
    setPluginResolver,
    setPanelTeardownHook,
    unloadPlugin,
    isPluginLoaded,
    // 浮层布局面（panel-layout-store 编排 ADR-0060 决策 6 用）
    setFloatLayoutHook,
    getFloatLayoutState,
    getFloatOwners,
    getPanelStubInfo,
    restoreFloatComponent,
  };

  window.ClawHost = api;
})();
