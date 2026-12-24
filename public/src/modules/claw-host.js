/**
 * claw-host.js — 前端宿主 API（插件化底座）
 *
 * 分层心智：系统提供基础组件，APP 在这之上完全自定义。
 *   - 基础组件（primitive）：宿主启动即注册，全生命周期可用，插件不可覆盖。
 *   - APP 组件（plugin）：插件在自己的装载时机注册，随卸载移除。
 * 两者寿命不同，注册表分开存，卸载只清 plugin 层。
 *
 * 四个命名空间：
 *   blocks   block 渲染器（type → renderer），替代 renderWorkspaceBlock 的 if 链
 *   panels   右栏面板（收编 right-panel-registry，注册行为不变）
 *   slots    底部槽位挂载（app-chat-input 模式泛化，按签名比对避免重建 DOM）
 *   widgets  首页桌面小组件注册表（两层：Claw 系统组件 / 工作空间组件，见该节头注）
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

  // ── 注册归属的两个维度 ────────────────────────────────────────────
  // owner：插件自报身份（mod.id）。对外语义保持不变——清单契约、浮层对账、
  //   面板落定认领都按它匹配，不能改。
  // scope：注册项实际的寿命边界。同一插件的两个版本（按工作空间各钉一版）
  //   同时在场时 owner 相同而 scope 不同（`owner|模块url`），卸载一个版本
  //   只摘自己那份。非懒加载的注册（内置面板、APP 插件）scope 就是 owner。
  function scopeOf(owner, instance) {
    const instanceKey = String(instance || '').trim();
    return instanceKey || String(owner || '').trim() || null;
  }

  // ── blocks ────────────────────────────────────────────────────────
  const primitives = new Map(); // type -> renderer（宿主，不可覆盖）
  const pluginBlocks = new Map(); // type -> { renderer, owner, scope }
  const refreshers = new Map(); // type -> { fn, owner, scope }（插件声明，随卸载移除）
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

  function registerBlock(type, renderer, owner, instance) {
    const key = String(type || '').trim();
    if (!key) throw new TypeError('block type is required');
    if (typeof renderer !== 'function') throw new TypeError(`block "${key}" needs a render function`);
    if (primitives.has(key)) {
      throw new Error(`block "${key}" 是宿主基础组件，插件不得覆盖`);
    }
    if (pluginBlocks.has(key)) {
      throw new Error(`block "${key}" 已被插件 "${pluginBlocks.get(key).owner}" 注册`);
    }
    pluginBlocks.set(key, { renderer, owner: owner || null, scope: scopeOf(owner, instance) });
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
      // 装载表按模块实例索引：任一实例在装载中都算「装载中」（APP 插件只有
      // 一份，语义与引入前一致）。
      if (pluginId && getPluginLoadState(pluginId) === 'loading') {
        return '<div class="workspace-block-loading">加载中…</div>';
      }
      console.error('[claw-host] 未注册的 block type：', type);
      return '<div class="workspace-block-error">未知区块类型：' + type.replace(/[<>&]/g, '') + '</div>';
    }
    return entry(agent, block) || '';
  }

  /**
   * 按寿命边界摘除。非懒加载注册的 scope 就是 owner（既有调用方传 owner 仍然
   * 生效）；懒加载模块的 scope 带模块 url，摘除范围因此精确到那一个版本。
   */
  function unregisterBlocksOf(scope) {
    let removed = 0;
    for (const [type, entry] of pluginBlocks) {
      if (entry.scope === scope) {
        pluginBlocks.delete(type);
        refreshers.delete(type);
        removed += 1;
      }
    }
    return removed;
  }

  /** refresher 可独立于 block 注册（refresher-only），摘除必须独立遍历，
   *  不能只依赖 unregisterBlocksOf 里按同名 block 的连带删除。 */
  function unregisterRefreshersOf(scope) {
    let removed = 0;
    for (const [type, entry] of refreshers) {
      if (entry.scope === scope) {
        refreshers.delete(type);
        removed += 1;
      }
    }
    return removed;
  }

  function registerRefresher(type, fn, owner, instance) {
    const key = String(type || '').trim();
    if (!key) throw new TypeError('block type is required');
    if (typeof fn !== 'function') throw new TypeError(`refresher for "${key}" must be a function`);
    if (refreshers.has(key)) throw new Error(`refresher for "${key}" is already registered`);
    refreshers.set(key, { fn, owner: owner || null, scope: scopeOf(owner, instance) });
    return fn;
  }

  function refresh(type) {
    const entry = refreshers.get(String(type || ''));
    if (!entry) return false;
    entry.fn();
    return true;
  }

  /**
   * 插件声明的事件处理器批量注册到分发器（ClawFW.actions）。分发器只有一维
   * owner 归属，这里传寿命边界（scope）：两个版本同时在场时各自可摘，互不
   * 误伤；非懒加载注册的 scope 即插件 id，语义不变。
   */
  function registerActions(actions, owner, instance) {
    const dispatcher = window.ClawFW?.actions;
    if (!dispatcher) {
      console.error('[claw-host] action 分发器未加载，插件交互不可用');
      return 0;
    }
    const scope = scopeOf(owner, instance);
    let count = 0;
    for (const [name, fn] of Object.entries(actions || {})) {
      dispatcher.register(name, fn, scope);
      count += 1;
    }
    return count;
  }

  function unregisterActionsOf(scope) {
    const dispatcher = window.ClawFW?.actions;
    if (!dispatcher || typeof dispatcher.unregisterOwner !== 'function') return 0;
    return dispatcher.unregisterOwner(scope);
  }

  // ── widgets ───────────────────────────────────────────────────────
  // 首页桌面小组件注册表（ADR-0043）。与 blocks 同构的两层注册表：primitive 是
  // Claw 自己的系统组件（宿主内置，不可覆盖、不可卸载）；plugin 是工作空间提供
  // 的组件，按提供方成组注册、成组摘除。注册表只管「有哪些组件、归谁、长什么样」；
  // 摆放（顺序 / 尺寸 / 显隐）是桌面壳（home-desktop.js）的事，不在这里。
  //
  // 提供方模块契约（public/src/widgets/<providerId>.js 的 default export）：
  //   { id: '<agentId | claw>', label: { zh, en }, icon?: '<图标名>', widgets: [widget, ...] }
  // widget 描述符：
  //   id            '<providerId>.<name>'，小写字母 / 数字 / 连字符
  //   title         { zh, en }；description 可选
  //   sizes         非空尺寸档数组（词表归桌面：sm / md / lg / wide），defaultSize 在其中
  //   refreshMs     可选；缺省按桌面默认 TTL 刷新，0 = 每次渲染重新取数
  //   load(ctx)     取数，可返回 Promise 或直接返回数据（廉价投影）
  //   render(data, ctx) → HTML 字符串；ctx 由桌面注入宿主能力
  //   actions       可选 { name: handler(el, event, ctx, ...dataArgs) }，经
  //                 ClawFW.actions 以 `<widgetId>.<name>` 注册，模板里用 data-action
  //                 声明；ctx 是桌面壳按 widget id 现取的宿主能力（与 render 的
  //                 ctx 同形），dataArgs 是元素 data-args 声明的参数
  //   open(ctx)     可选：卡片右上角「打开提供方」的动作；缺省时工作空间组件
  //                 导航到提供方，系统组件不显示该按钮
  //   onReorder(fromId, toId, ctx)  可选：组件内部条目拖动排序的落点（整理模式下
  //                 模板用 ctx.draggable(itemId) 标出可拖条目，桌面负责识别拖放）
  // 提供方的 widgets 动作单独挂在 `widget:<owner>` 这个寿命边界下：同一工作空间
  // 既是界面插件又是组件提供方时，摘组件不得误伤它的界面插件动作。
  const WIDGET_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
  const WIDGET_ID_RE = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/;
  const widgetPrimitives = new Map(); // id -> entry（Claw 系统组件）
  const widgetPlugins = new Map();    // id -> entry（工作空间组件，随提供方摘除）
  // entry = { def, providerId, providerLabel, owner, scope, primitive, index }
  // index 是描述符在提供方模块里的位置：桌面据此给未排过序的组件一个稳定默认序
  // （模块 import 完成的先后不确定，不能拿注册先后当默认序）。
  let widgetPreloader = null;
  // widgetId → ctx：桌面壳登记的解析器，让组件动作处理器拿到与 render 同形的宿主能力。
  let widgetActionContext = null;

  function isLocalizedLabel(value) {
    return Boolean(value) && typeof value === 'object'
      && typeof value.zh === 'string' && typeof value.en === 'string';
  }

  /** 校验并归一化一个 widget 描述符；不合法抛 TypeError（整组注册回滚由调用方保证）。 */
  function normalizeWidget(raw, providerId) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError('widget 描述符必须是对象');
    }
    const id = String(raw.id || '').trim();
    if (!WIDGET_ID_RE.test(id)) {
      throw new TypeError(`widget id 必须形如 <provider>.<name>（小写字母、数字、连字符）：${id || '(空)'}`);
    }
    if (!id.startsWith(`${providerId}.`)) {
      throw new TypeError(`widget "${id}" 的前缀必须是提供方 "${providerId}"`);
    }
    if (!isLocalizedLabel(raw.title)) throw new TypeError(`widget "${id}" 需要 title: { zh, en }`);
    if (raw.description !== undefined && !isLocalizedLabel(raw.description)) {
      throw new TypeError(`widget "${id}" 的 description 必须是 { zh, en }`);
    }
    const sizes = Array.isArray(raw.sizes)
      ? raw.sizes.map((size) => String(size || '').trim()).filter(Boolean)
      : [];
    if (sizes.length === 0) throw new TypeError(`widget "${id}" 至少声明一档尺寸`);
    if (!sizes.includes(raw.defaultSize)) {
      throw new TypeError(`widget "${id}" 的 defaultSize 必须在 sizes 之内`);
    }
    if (typeof raw.load !== 'function') throw new TypeError(`widget "${id}" 需要 load(ctx) 函数`);
    if (typeof raw.render !== 'function') throw new TypeError(`widget "${id}" 需要 render(data, ctx) 函数`);
    if (raw.refreshMs !== undefined && !(Number.isFinite(raw.refreshMs) && raw.refreshMs >= 0)) {
      throw new TypeError(`widget "${id}" 的 refreshMs 必须是非负有限数`);
    }
    if (raw.open !== undefined && typeof raw.open !== 'function') {
      throw new TypeError(`widget "${id}" 的 open 必须是函数`);
    }
    if (raw.onReorder !== undefined && typeof raw.onReorder !== 'function') {
      throw new TypeError(`widget "${id}" 的 onReorder 必须是函数`);
    }
    if (raw.actions !== undefined && (!raw.actions || typeof raw.actions !== 'object' || Array.isArray(raw.actions))) {
      throw new TypeError(`widget "${id}" 的 actions 必须是 { name: handler } 对象`);
    }
    for (const [name, handler] of Object.entries(raw.actions || {})) {
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(name) || typeof handler !== 'function') {
        throw new TypeError(`widget "${id}" 的动作 "${name}" 名字不合法或不是函数`);
      }
    }
    return { ...raw, id, sizes };
  }

  /** 校验提供方模块整体，产出全部归一化描述符；任一不合法整组抛错。 */
  function normalizeWidgetProvider(mod) {
    if (!mod || typeof mod !== 'object' || Array.isArray(mod)) {
      throw new TypeError('widget 提供方模块必须导出 { id, label: { zh, en }, widgets }');
    }
    const providerId = String(mod.id || '').trim();
    if (!WIDGET_PROVIDER_ID_RE.test(providerId)) {
      throw new TypeError(`widget 提供方 id 不合法（小写字母、数字、连字符）：${providerId || '(空)'}`);
    }
    if (!isLocalizedLabel(mod.label)) {
      throw new TypeError(`widget 提供方 "${providerId}" 需要 label: { zh, en }`);
    }
    if (!Array.isArray(mod.widgets) || mod.widgets.length === 0) {
      throw new TypeError(`widget 提供方 "${providerId}" 的 widgets 必须是非空数组`);
    }
    return {
      providerId,
      defs: mod.widgets.map((raw, index) => ({ ...normalizeWidget(raw, providerId), index })),
    };
  }

  /**
   * 注册一组 widget。同 id 重复注册只允许「同一提供方重注册」（幂等替换，热重载
   * 与测试复用模块实例时不出错）；不同提供方抢同一 id 直接抛错。先把整组校验
   * 完再写入，任一描述符不合法时注册表不留半组。
   */
  function registerWidgetProvider(mod, owner, instance, primitive) {
    const { providerId, defs } = normalizeWidgetProvider(mod);
    const providerOwner = String(owner || '').trim() || providerId;
    const scope = scopeOf(owner, instance) || providerOwner;
    for (const def of defs) {
      const taken = widgetPrimitives.get(def.id) || widgetPlugins.get(def.id);
      if (taken && (primitive ? !taken.primitive : taken.primitive || taken.scope !== scope)) {
        throw new Error(`widget "${def.id}" 已被提供方 "${taken.providerId}" 注册`);
      }
    }
    // 同一提供方重注册：动作按寿命边界整组挂在同一个 owner 下，必须先整组摘旧
    // 再逐条登记——分发器拒绝同名覆盖，若在循环里逐条摘，摘第二条时会把第一条
    // 刚登记的新动作一并摘掉。
    const staleScope = [...widgetPlugins.values()].some((entry) => entry.scope === scope && entry.providerId === providerId) ? scope : null;
    if (staleScope !== null) {
      const dispatcher = window.ClawFW?.actions;
      if (dispatcher && typeof dispatcher.unregisterOwner === 'function') {
        dispatcher.unregisterOwner(widgetActionOwner(staleScope));
      }
    }
    for (const def of defs) {
      const entry = {
        def, providerId, providerLabel: mod.label,
        providerIcon: typeof mod.icon === 'string' && mod.icon ? mod.icon : 'system',
        owner: providerOwner, scope, primitive: Boolean(primitive), index: def.index,
      };
      (primitive ? widgetPrimitives : widgetPlugins).set(def.id, entry);
      registerWidgetActions(entry);
    }
    return defs.length;
  }

  function registerPrimitiveWidgets(mod) {
    // owner / scope 都取提供方 id（系统组件没有装载它的插件，寿命就是宿主本身）
    return registerWidgetProvider(mod, null, null, true);
  }

  function registerWidgets(mod, owner, instance) {
    return registerWidgetProvider(mod, owner, instance, false);
  }

  function widgetActionOwner(scope) {
    return `widget:${scope}`;
  }

  function registerWidgetActions(entry) {
    const dispatcher = window.ClawFW?.actions;
    if (!dispatcher || typeof dispatcher.register !== 'function') return 0;
    let count = 0;
    for (const [name, handler] of Object.entries(entry.def.actions || {})) {
      // 分发器给 (el, event, ...data-args)；组件动作要的宿主能力（ctx）由桌面壳经
      // setActionContextResolver 提供，这里按 widget id 现取后作第三参传入，
      // data-args 原样跟在其后：处理器签名 (el, event, ctx, ...args)。
      dispatcher.register(`${entry.def.id}.${name}`, (el, event, ...args) => (
        handler(el, event, widgetActionContext ? widgetActionContext(entry.def.id) : null, ...args)
      ), widgetActionOwner(entry.scope));
      count += 1;
    }
    return count;
  }

  /** 按寿命边界摘除该提供方的全部 widget（只摘 plugin 层；系统组件不可卸载）。 */
  function unregisterWidgetsOf(scope) {
    let removed = 0;
    for (const [id, entry] of widgetPlugins) {
      if (entry.scope === scope) {
        widgetPlugins.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      const dispatcher = window.ClawFW?.actions;
      if (dispatcher && typeof dispatcher.unregisterOwner === 'function') {
        dispatcher.unregisterOwner(widgetActionOwner(scope));
      }
    }
    return removed;
  }

  function getWidget(id) {
    return widgetPrimitives.get(String(id || '')) || widgetPlugins.get(String(id || '')) || null;
  }

  function listWidgets() {
    return [...widgetPrimitives.values(), ...widgetPlugins.values()];
  }

  function isPrimitiveWidget(id) {
    return widgetPrimitives.has(String(id || ''));
  }

  // ── panels ────────────────────────────────────────────────────────
  // 收编 right-panel-registry 的既有语义（when 过滤、注册校验、Meta 元数据），
  // 不改变注册方行为；旧入口 window.ClawPanels 继续可用。
  //
  // 注册键 = 面板 id + 工作空间（ADR-0052 §10 收敛项）：插件可以按工作空间
  // 钉版本，界面也要各用各的实现。所以服务端下发的懒声明按 meta.when.agentIds
  // 里每个工作空间各登记一个占位，键为 `${panelId}@${agentId}`，各占位可以指向
  // 不同版本的模块；内置面板与 APP 插件（经 register 注册）继续用裸键 `${panelId}`，
  // 路径不变。对外接口仍按面板 id 寻址（get / has / getSettingsBinding /
  // getPanelStubInfo 先取当前工作空间那份，没有再回落裸键），getAll 每个 id 只
  // 给出一项——调用方不需要知道注册键的分层。
  const panels = new Map(); // mapKey -> entry（entry.id 恒为裸面板 id）

  // 懒面板声明（ADR-0044 P3）：清单侧先注册元数据占位（stub），rail 按钮与
  // 自定义清单立即可用；真实现（render/mountBody）随插件模块按需装载后
  // 经 registerPanel 替换 stub。插件卸载时 stub 恢复，可再次装载。
  // 键与 panels 同口径（panelId 与 agentId 另存），退场与更新按工作空间定位。
  const panelStubs = new Map(); // mapKey -> { meta, pluginId, url, panelId, agentId }

  /** 面板注册键：有工作空间时带后缀，否则就是裸 id。 */
  function panelKeyOf(id, agentId) {
    const panelId = String(id || '').trim();
    if (!panelId) return '';
    const scope = String(agentId || '').trim();
    return scope ? `${panelId}@${scope}` : panelId;
  }

  /**
   * 注册键所属的工作空间（裸键为空串）。优先读占位条目上的 agentId（登记时的
   * 原值，不依赖键字符串格式）；占位已不在时按键名还原——键由 panelKeyOf
   * 构造，后缀即工作空间。摘除钩子靠它告诉编排层「摘的是哪个工作空间那份」。
   */
  function agentIdOfPanelKey(key, panelId) {
    const stubEntry = panelStubs.get(key);
    if (stubEntry) return String(stubEntry.agentId || '');
    const prefix = `${panelId}@`;
    return key.startsWith(prefix) ? key.slice(prefix.length) : '';
  }

  /**
   * 当前工作空间：与 panelPrefs / rail-customize 同源（聚焦工作空间裸读，
   * classic 顶层 let 可被本 IIFE 解析到）。取不到时返回空串——此时只认裸键，
   * 不猜某个工作空间。
   */
  function currentPanelAgentId() {
    try {
      return String(focusedAgentId || '').trim();
    } catch (err) {
      return ''; // 未声明（加载顺序异常）：按无当前工作空间处理
    }
  }

  /** 按面板 id 定位注册键：先当前工作空间那份，再回落裸键。 */
  function resolvePanelKey(id) {
    const panelId = String(id || '').trim();
    if (!panelId) return '';
    const agentId = currentPanelAgentId();
    if (agentId && panels.has(panelKeyOf(panelId, agentId))) return panelKeyOf(panelId, agentId);
    if (panels.has(panelId)) return panelId;
    // 当前工作空间未知（启动早期聚焦未定）时不猜版本：只有该 id 的各工作空间
    // 实例都指向同一版本时才回落（此时取哪一份都不改变呈现，与引入注册键分层
    // 前的行为一致）；多版本并存时返回空——宁可不显示，也不把别的空间的版本
    // 当成当前这份显示出来。
    if (agentId) return '';
    // 版本指纹：懒面板取占位上的 url，真实现取寿命边界（懒加载带模块 url，
    // 非懒加载即 owner）。
    const versionOf = (panel) => (panel.stub ? String(panel.stub.url || '') : String(panel.scope || ''));
    const versions = new Set();
    let only = '';
    for (const [key, panel] of panels) {
      if (panel.id !== panelId) continue;
      versions.add(versionOf(panel));
      only = key;
    }
    return versions.size === 1 ? only : '';
  }

  /**
   * 找出该面板 id 下、本模块应当接管的全部占位。模块真实现落位时用它决定
   * 替换哪几条：同一个 panelId 可以按工作空间指向不同版本的模块，各版本只能
   * 替换指向自己的那几条。
   *
   * 给出模块 url（正常装载路径）：认所有 url 相等的占位——同一版本可以被多个
   * 工作空间共同钉住（服务端按身份并集下发的就是一条声明），这些工作空间共用
   * 这一份实现，只替换第一条会让其余工作空间的面板永远停在占位。
   * 未给出 url（直接 register / activatePlugin 的旧调用形态）：只有唯一一份
   * 占位认领本插件时才接管；有多份时无法判定是哪一版，回落到裸键（与引入
   * 注册键分层前一致），由调用方给出 url 才能精确接管。
   */
  function panelKeysForInstance(panelId, pluginId, url) {
    const wanted = String(url || '').trim();
    const keys = [];
    const sameOwner = [];
    for (const [key, entry] of panelStubs) {
      if (entry.panelId !== panelId) continue;
      if (wanted) {
        if (String(entry.url || '').trim() === wanted) keys.push(key);
        continue;
      }
      if (entry.pluginId === pluginId) sameOwner.push(key);
    }
    if (wanted) return keys;
    return sameOwner.length === 1 ? sameOwner : [];
  }

  /**
   * 未显式给出模块 url 时的实例身份推定：该插件被声明的版本唯一时采用它。
   * 真实现必须落回它服务的那些占位——实例键（loaded / scope）与占位 url 不
   * 一致会连带两处失效：声明退场卸不掉这个模块（loaded 残留让面板卡在
   * 「加载中」），真实现也替换不到占位（懒面板永远停在占位）。多版本并存时
   * 无法推定，保持空（旧单实例语义，由调用方给出 url）。
   */
  function declaredInstanceUrl(pluginId, owner) {
    const urls = new Set();
    for (const entry of panelStubs.values()) {
      if (entry.pluginId !== pluginId && entry.pluginId !== owner) continue;
      urls.add(String(entry.url || '').trim());
    }
    return urls.size === 1 ? [...urls][0] : '';
  }

  function normalizeValues(values) {
    if (values == null) return null;
    return (Array.isArray(values) ? values : [values]).map((value) => String(value));
  }

  // ── 归属级别声明（ADR-0059）─────────────────────────────────────
  // binding = { level }，回答「面板实例属于谁」；与 manifest ui.panels[]
  // 的 scope（装配建议，回答「哪里能用」）是两个维度，字段名因此不能沿用 scope。
  //   - { level: 'workspace' }                 工作空间级：每个工作空间一个实例，与对话无关
  //   - { level: 'conversation' }              对话级、跟随：只留当前对话的实例
  // 不写即未声明，按「对话级、跟随」对待；global 是预留档（ADR-0059 §8），暂不开放声明。
  // 返回三态：undefined = 未声明（沿用缺省语义，注册表不落 binding 键）；
  // null = 非法声明；对象 = 归一化结果。
  // 调用方按入参来源区分处理：register（模块作者自己的声明）非法即抛 TypeError；
  // declarePanel（服务端已校验的下发数据）非法丢弃并告警，不让一条坏声明拖垮整批懒声明。
  function normalizeBinding(raw) {
    if (raw == null) return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) return null;
    const level = typeof raw.level === 'string' ? raw.level.trim() : '';
    if (level !== 'workspace' && level !== 'conversation') return null;
    return { level };
  }

  function matches(values, actual) {
    return values === null || (actual != null && values.includes(String(actual)));
  }

  /** 面板声明的打开类型认领（register 与补登记采纳共用同一归一化口径）。 */
  function normalizeOpens(panel) {
    if (panel.opens == null) return [];
    return [...new Set((Array.isArray(panel.opens) ? panel.opens : [panel.opens]).map(String))];
  }

  /**
   * registerPanel 的单键写入体：把真实现按清单占位合流后写进一个注册键。
   * 单独拆出是因为「运行期补登记的占位采纳已装载实现」也要走同一套合流规则
   * （清单字段以 stub 为准、模块声明优先、可见范围恒为本键的那个工作空间）。
   */
  function writePanelEntry(panelId, key, panel, owner, url, moduleBinding, opens) {
    const when = panel.when || {};
    // 每条占位各自的适用范围与呈现声明：被同一模块接管的多个工作空间共用行为，
    // 但可见范围必须保留各自的那一份（各占位 when.agentIds 只含自己的空间）。
    const existing = panels.get(key);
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
    // 否则懒面板被实现替换后归属级别丢失。
    const binding = moduleBinding !== undefined ? moduleBinding : stub?.binding;
    const stubWhen = stub?.when || {};
    const entryAgentId = agentIdOfPanelKey(key, panelId);
    // 带工作空间后缀的注册只对该工作空间可见（本工单的核心不变量）。模块自己
    // 声明 when.agentIds 时不能把完整清单摊到每条键上，否则 coder 那条键上的
    // 真实现也会对编程小助手可见；模块清单不含本工作空间时为空数组（不可见，
    // 保留作者限制的语义）。裸键没有工作空间维度，保持原合流规则。
    let entryAgentIds;
    if (entryAgentId) {
      const moduleIds = normalizeValues(when.agentIds);
      entryAgentIds = (!moduleIds || moduleIds.includes(entryAgentId)) ? [entryAgentId] : [];
    } else {
      entryAgentIds = normalizeValues(when.agentIds ?? stubWhen.agentIds);
    }
    const { binding: _rawBinding, ...panelBody } = panel;
    panels.set(key, {
      ...panelBody,
      ...declared,
      // 对外身份恒为裸面板 id（注册键的 @工作空间 后缀是内部寻址细节）
      id: panelId,
      react: panel.react === 'shared' || stub?.react === 'shared' ? 'shared' : 'bundled',
      isolation: panel.isolation === 'shadow' || stub?.isolation === 'shadow' ? 'shadow' : 'legacy',
      opens,
      // 未声明时两侧都没有：不落 binding 键，与引入前一致
      ...(binding ? { binding } : {}),
      owner: owner || null,
      // 寿命边界：懒加载实现按模块实例（插件 id + 模块 url），其余即插件 id。
      // 卸载与回滚按它摘除，两个版本同时在场时只摘自己那份。
      scope: url ? moduleInstanceKey(owner, url) : scopeOf(owner),
      // surfaces 仍按模块优先、清单兜底合流。
      when: {
        agentIds: entryAgentIds,
        surfaces: normalizeValues(when.surfaces ?? stubWhen.surfaces),
      },
    });
    return panels.get(key);
  }

  /**
   * 注册真实现。注册键的选择决定「替换哪个占位」：
   *   - 有占位的 stub.url 等于实现模块的 url（调用方经 loaderUrl 给出）→ 替换
   *     指向该 url 的占位，键沿用占位键（各工作空间各用各的版本互不覆盖）；
   *   - 没有任何占位指向该 url → 沿用裸键（内置面板与 APP 插件路径不变）。
   * 同键已有真实现仍是冲突（两个插件抢同一面板）。
   */
  function registerPanel(id, panel, owner, loaderUrl) {
    const panelId = String(id || '').trim();
    if (!panelId) throw new TypeError('Panel ID is required');
    // 双轨渲染（ADR-0044 P2c）：render（HTML 字符串型）或
    // mountBody（容器型，body 渲染权移交面板）至少提供其一
    if (!panel
        || (typeof panel.render !== 'function' && typeof panel.mountBody !== 'function')) {
      throw new TypeError(`Panel "${panelId}" must provide a render or mountBody function`);
    }
    const url = typeof loaderUrl === 'string' ? loaderUrl.trim() : '';
    // 一个模块版本可能被多个工作空间的占位共同引用（按身份并集下发的声明），
    // 真实现要一次性接管指向它的每一条占位；一条都没有时沿用裸键。
    const claimed = panelKeysForInstance(panelId, owner ? String(owner) : '', url);
    const keys = claimed.length ? claimed : [panelId];
    for (const key of keys) {
      const existing = panels.get(key);
      if (!existing) continue;
      // stub → real 是唯一的受控替换路径：懒声明占位等到了它的实现。
      // real → real 仍是冲突（两个插件抢同一面板）。
      if (!existing.stub) throw new Error(`Panel "${panelId}" is already registered`);
      if (!panelStubs.has(key)) throw new Error(`Panel "${panelId}" has no lazy declaration`);
    }
    const opens = normalizeOpens(panel);
    if (opens.length && (typeof panel.mountBody !== 'function' || typeof panel.onNavigate !== 'function')) {
      throw new TypeError('Panel opens declaration requires mountBody and onNavigate');
    }
    for (const type of opens) {
      const claimant = Array.from(panels.values()).find((candidate) => candidate.id !== panelId && candidate.opens?.includes(type));
      if (claimant) throw new Error(`Panel open type ${type} is already claimed by ${claimant.id}`);
    }
    // modules 声明非法直接抛错：这是模块作者自己的声明，静默丢弃会掩盖笔误。
    const moduleBinding = normalizeBinding(panel.binding);
    if (moduleBinding === null) {
      throw new TypeError(`Panel "${panelId}" has an invalid binding (expected { level: 'workspace' | 'conversation' })`);
    }
    // 装载路径把模块登记过的面板定义记下来：运行期新登记的占位要采纳它
    // （见 adoptLoadedImplementation）。校验已全部通过，坏定义不会进入这张表。
    if (url) rememberPanelDefinition(owner, url, panelId, panel);
    let result = null;
    for (const key of keys) {
      const entry = writePanelEntry(panelId, key, panel, owner, url, moduleBinding, opens);
      if (!result) result = entry;
    }
    return result;
  }

  // ── 已装载模块的面板定义（运行期补登记占位时采纳用）──────────────
  // 一条占位如果指向的模块实例已经装载，装载路径不会再来一次（ensurePlugin 在
  // loaded 态直接返回），占位就会永久停在「加载中」，只有刷新页面才恢复。
  // 装载时把模块登记过的面板定义记下来（键 = 插件自报 id + 模块 url，与模块
  // 实例同一身份），新占位登记后立刻接上真实现——各工作空间各用各的版本这条
  // 不变量不变，采走的是 registerPanel 的完整校验与合流。
  const panelDefinitions = new Map(); // instanceKey -> Map(panelId -> panel)

  function rememberPanelDefinition(owner, url, panelId, panel) {
    const source = String(url || '').trim();
    if (!source) return; // 内置面板与 APP 插件没有版本实例，不参与采纳
    const instanceKey = moduleInstanceKey(owner, source);
    let defs = panelDefinitions.get(instanceKey);
    if (!defs) {
      defs = new Map();
      panelDefinitions.set(instanceKey, defs);
    }
    defs.set(panelId, panel);
  }

  function forgetPanelDefinitions(instanceKey) {
    panelDefinitions.delete(instanceKey);
  }

  /** 该（插件 id + 模块 url）的已装载实例条目；未装载返回 null。 */
  function loadedInstanceFor(pluginId, url) {
    const source = String(url || '').trim();
    if (!source) return null;
    const direct = loaded.get(moduleInstanceKey(pluginId, source));
    if (direct) return direct;
    // 模块自报 id 与清单 pluginId 不一致的历史形态：按 url 找，再看身份是否对得上
    for (const entry of loaded.values()) {
      if (entry.url !== source) continue;
      if (entry.pluginId === pluginId || entry.owner === pluginId) return entry;
    }
    return null;
  }

  /**
   * 新登记的占位采纳已装载的实现。模块实例已在场时不重新 import，直接用装载时
   * 记下的定义把指向该实例、且仍是占位的注册键替换成真实现。
   *
   * 不走 registerPanel：那会把「同一 url 的全部占位」都当作认领对象，其中已被
   * 替换成真实现的兄弟键会触发「两个插件抢同一面板」的冲突。这里只接管仍是
   * 占位的键，并复用同样的合流写入（writePanelEntry）。
   * 采不到（实例不在场 / 模块没登记过该面板）返回 false，占位保持原样等装载。
   */
  function adoptLoadedImplementation(panelId, pluginId, url) {
    const entry = loadedInstanceFor(pluginId, url);
    if (!entry) return false;
    const source = String(url || '').trim();
    const defs = panelDefinitions.get(moduleInstanceKey(entry.owner, source));
    const panel = defs?.get(panelId);
    if (!panel) return false;
    const moduleBinding = normalizeBinding(panel.binding);
    if (moduleBinding === null) return false; // 装载期已校验过，防御性短路
    const opens = normalizeOpens(panel);
    let adopted = false;
    for (const key of panelKeysForInstance(panelId, entry.owner, source)) {
      if (!panels.get(key)?.stub) continue; // 已是真实现的键不动
      writePanelEntry(panelId, key, panel, entry.owner, source, moduleBinding, opens);
      adopted = true;
    }
    return adopted;
  }

  /**
   * 懒面板声明：清单侧启动即调用，注册元数据占位（stub）。stub 不带
   * render/mountBody，按钮与显隐过滤照常工作；打开时由编排层触发
   * ensurePlugin 装载真实现，registerPanel 把 stub 替换为 real。
   * loader = { pluginId, url } 指明实现所在的插件模块。
   *
   * 声明里 meta.when.agentIds 的每个工作空间各登记一个占位（键
   * `${id}@${agentId}`，各自只对那一个工作空间可见），于是同一面板在不同
   * 工作空间可以指向不同版本的模块、互不覆盖；when.agentIds 为空或缺省时
   * 登记裸键（键就是面板 id）。返回第一个登记键的占位。
   */
  function declarePanel(id, meta, loader) {
    const panelId = String(id || '').trim();
    if (!panelId) throw new TypeError('Panel ID is required');
    if (!loader || !loader.pluginId || !loader.url) {
      throw new TypeError(`Panel "${panelId}" lazy declaration needs { pluginId, url }`);
    }
    const when = (meta && meta.when) || {};
    const agentIds = normalizeValues(when.agentIds) || [];
    // 已有裸键（例如内置 Git 面板）保留该 id，不允许工作空间声明盖住它。
    if (panels.has(panelId)) {
      throw new Error(`Panel "${panelId}" is already registered`);
    }
    // binding 归属级别（ADR-0059）：入参来自服务端已校验的下发数据，仍做防御性
    // 归一化——非法丢弃并告警，按未声明处理，不让一条坏声明拖垮整批懒声明。
    const { binding: rawBinding, ...restMeta } = meta || {};
    const binding = normalizeBinding(rawBinding);
    if (binding === null) {
      console.warn('[claw-host] 面板声明 binding 非法（已忽略，按未声明处理）：', panelId, rawBinding);
    }
    const pluginId = String(loader.pluginId);
    const surfaces = normalizeValues(when.surfaces);
    const keys = [];
    for (const agentId of (agentIds.length ? agentIds : [''])) {
      const key = panelKeyOf(panelId, agentId);
      if (panels.has(key)) {
        // 同键已有注册项：调用方应走 updateDeclaration / undeclare 先收场。
        // 空 when 的情形上面已单独报冲突；这里是重复声明，逐条跳过而不是让
        // 一条坏声明拖垮同批其余工作空间的登记。
        console.error('[claw-host] 面板声明重复（已跳过）：', key, pluginId, loader.url);
        continue;
      }
      const stub = {
        ...restMeta,
        // 对外身份恒为裸面板 id；when 只装这一个工作空间，即可见性判定与
        // getAvailable 无需理解注册键的分层
        id: panelId,
        react: meta?.react === 'shared' ? 'shared' : 'bundled',
        isolation: meta?.isolation === 'shadow' ? 'shadow' : 'legacy',
        // 合法才落键：未声明/非法都不写 binding，占位语义与引入前一致
        ...(binding ? { binding } : {}),
        owner: null,
        stub: { pluginId, url: loader.url },
        when: { agentIds: agentId ? [agentId] : null, surfaces },
      };
      panelStubs.set(key, {
        meta: stub, pluginId, url: stub.stub.url, panelId, agentId,
      });
      panels.set(key, stub);
      keys.push(key);
      // 该版本模块已装载时占位立刻接上实现：ensurePlugin 在 loaded 态不会再发起
      // 装载，不在这里采纳就会永久停在「加载中」（运行期补登记的场景）。
      adoptLoadedImplementation(panelId, pluginId, stub.stub.url);
    }
    if (keys.length === 0) throw new Error(`Panel "${panelId}" is already registered`);
    return panels.get(keys[0]);
  }

  /**
   * 占位键清单：省略 agentIds 时是该面板 id 的全部占位；给出时只取这些工作
   * 空间的占位，空数组表示「与工作空间无关的那条」（裸键）——声明里
   * when.agentIds 为空正是这种形态。
   */
  function stubKeysOf(panelId, agentIds) {
    let wanted = null;
    if (agentIds != null) {
      const list = Array.isArray(agentIds) ? agentIds : [agentIds];
      wanted = new Set(list.length ? list.map((value) => String(value)) : ['']);
    }
    const keys = [];
    for (const [key, entry] of panelStubs) {
      if (entry.panelId !== panelId) continue;
      if (wanted && !wanted.has(String(entry.agentId || ''))) continue;
      keys.push(key);
    }
    return keys;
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
   * agentIds 给出时只退这些工作空间的占位（省略 = 全部）。
   */
  function undeclarePanel(id, agentIds) {
    const panelId = String(id || '').trim();
    if (!panelId) return false;
    let changed = false;
    for (const key of stubKeysOf(panelId, agentIds)) {
      const stubEntry = panelStubs.get(key);
      panelStubs.delete(key);
      // 返回值语义：进入时该面板存在于任一注册表（real 或 stub）= 声明退场
      // 构成变化。必须在 fire unloadPlugin 之前采样：模块无 unmount 钩子时
      // unloadPlugin 会同步直通卸载兜底（unregisterPanelsOf + restorePanelStub），
      // 中间把 panels 里的 real 摘掉——外层再查 panels.has 会误报「从未存在」，
      // changed=false 导致 rail 孤儿按钮残留（2026-11-21 浏览器实测定位）。
      const existed = panels.has(key);
      changed = existed || changed;
      // 声明退场即卸载实现模块（该插件（含该版本模块）不再被任何面板声明引用时）：
      // loaded / loadState 残留会让重装后的 ensurePlugin 被 'loaded' 态拦截，
      // 面板永远卡在「加载中」，唯一恢复路径是刷新页面（2026-11-21 实测缺口）。
      // 卸载是异步收尾，不阻塞退场；unloadPlugin 幂等，多面板场景重复调用安全。
      // 只卸这一条声明指向的模块实例：同插件的另一版本可能仍在别的占位服役。
      const stillUsed = Array.from(panelStubs.values()).some(
        (entry) => entry.pluginId === stubEntry.pluginId && String(entry.url) === String(stubEntry.url),
      );
      if (!stillUsed) {
        unloadPlugin(stubEntry.pluginId, stubEntry.url).catch((err) => {
          console.error('[claw-host] 声明退场后的模块卸载失败（忽略）：', stubEntry.pluginId, stubEntry.url, err);
        });
      }
      if (!panels.has(key)) continue;
      panels.delete(key);
      // 只通知「这个工作空间那份」退场：别的空间里同名面板可能是打开状态，
      // 不能因为这份声明消失而被关闭或释放实例。
      teardownPanel(panelId, stubEntry.agentId);
    }
    return changed;
  }

  /**
   * 声明更新：meta.when.agentIds 变化时，新增的工作空间补占位、被移除的
   * 工作空间退场，其余就地改写元数据。agentIds 给出时只改这些工作空间的
   * 占位（省略 = 全部，额外出现的工作空间补登记）。返回是否发生构成变化。
   */
  function updateDeclaration(id, meta, agentIds) {
    const panelId = String(id || '').trim();
    if (!panelId) return false;
    const when = (meta && meta.when) || {};
    const targets = agentIds == null ? stubKeysOf(panelId) : stubKeysOf(panelId, agentIds);
    let changed = false;
    for (const key of targets) {
      const stubEntry = panelStubs.get(key);
      if (!stubEntry) continue;
      // 每条占位只对自己那个工作空间可见：agentIds 恒取该键当前生效的范围，
      // 不把声明里的并集摊到单条上——摊了就会让一个工作空间看到别的空间的版本。
      // 取当前值而不是直接写 [自己的工作空间]：模块作者的 when.agentIds 限制
      // 可能已把这条实现收窄为空数组（不可见），更新元数据不得把限制放开。
      // 范围缺失时才按「本键自己的工作空间」兜底。
      const currentWhen = panels.get(key)?.when || stubEntry.meta.when || {};
      const nextWhen = {
        agentIds: currentWhen.agentIds !== undefined
          ? currentWhen.agentIds
          : (stubEntry.agentId ? [stubEntry.agentId] : null),
        surfaces: when.surfaces === undefined ? (stubEntry.meta.when?.surfaces ?? null) : normalizeValues(when.surfaces),
      };
      const nextMeta = { ...meta, when: nextWhen };
      Object.assign(stubEntry.meta, nextMeta);
      const panel = panels.get(key);
      if (panel && panel !== stubEntry.meta) Object.assign(panel, nextMeta);
      changed = true;
    }
    // 只改指定工作空间的占位时，不做范围增删（那是整体声明的语义）。
    if (agentIds != null) return changed;
    // when.agentIds 变化：新增的工作空间补占位（插件 id / url 沿用该面板已有
    // 声明），被移除的工作空间退场；空数组表示回到与工作空间无关的裸键。
    const nextAgentIds = normalizeValues(when.agentIds) || [];
    const desired = nextAgentIds.length ? nextAgentIds : [''];
    const wanted = new Set(desired);
    const sample = panelStubs.get(stubKeysOf(panelId)[0]);
    for (const key of stubKeysOf(panelId)) {
      const entry = panelStubs.get(key);
      if (!wanted.has(String(entry.agentId || ''))) {
        changed = undeclarePanel(panelId, [entry.agentId || '']) || changed;
      }
    }
    for (const agentId of desired) {
      if (panelStubs.has(panelKeyOf(panelId, agentId))) continue;
      if (!sample) continue; // 一条占位都没有：更新不负责凭空声明
      try {
        declarePanel(
          panelId,
          { ...meta, when: { agentIds: agentId ? [agentId] : [], surfaces: when.surfaces } },
          { pluginId: sample.pluginId, url: sample.url },
        );
        changed = true;
      } catch (err) {
        console.error('[claw-host] 声明更新补占位失败：', panelId, agentId, err);
      }
    }
    return changed;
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

  /**
   * 通知编排层某个面板 id 已从注册表摘除。传的是裸面板 id 加第二参数
   * `{ agentId }`：编排层按 id 管理打开状态与登记实例，不认识注册键的
   * @工作空间 后缀——摘的是哪个工作空间那份由第二参数说明，编排层据此只
   * 释放该工作空间的实例，别的工作空间里同名面板照常打开。
   */
  function teardownPanel(panelId, agentId) {
    if (typeof panelTeardownHook !== 'function') return;
    try {
      // 第二参数告诉编排层「摘除的是哪个工作空间那一份」（裸键为空串）：
      // 各工作空间的实例互不相干，A 的声明退场不得连带关掉 B 里打开的面板。
      panelTeardownHook(panelId, { agentId: String(agentId || '') });
    } catch (err) {
      // 钩子异常不得阻断摘除：面板照样从注册表消失，只是编排层清理可能不完整。
      console.error('[claw-host] 面板摘除钩子异常（继续摘除）：', panelId, agentId, err);
    }
  }

  function unregisterPanel(id) {
    const panelId = String(id || '').trim();
    const key = resolvePanelKey(panelId);
    if (!key) return false;
    panels.delete(key);
    // 懒声明面板摘除 real 后恢复 stub 占位（按钮不消失，可再次装载）
    restorePanelStub(key);
    // 摘除的是当前工作空间解析出来的那份：钩子拿到它的工作空间。
    teardownPanel(panelId, agentIdOfPanelKey(key, panelId));
    return true;
  }

  /**
   * 按寿命边界摘除面板真实现（stub 不受影响：它属于声明，不随实现退场）。
   * 这是卸载与激活回滚共用的摘除维度——同插件的另一版本必须原样保留。
   */
  function unregisterPanelInstancesOf(scope) {
    const removed = [];
    for (const [key, panel] of panels) {
      if (panel.owner && panel.scope === scope) {
        // 工作空间要在删注册项之前取：占位条目还在时才读得到登记时的原值。
        removed.push({ key, panelId: panel.id, agentId: agentIdOfPanelKey(key, panel.id) });
        panels.delete(key);
      }
    }
    for (const { key, panelId, agentId } of removed) {
      restorePanelStub(key);
      teardownPanel(panelId, agentId);
    }
    return removed.length;
  }

  function getAvailablePanels(context = {}) {
    // 同一面板 id 的多个工作空间占位不会同时命中：每条占位的 when.agentIds 只
    // 含登记它的那一个工作空间，过滤后天然互斥。
    return Array.from(panels.values()).filter(
      (panel) => matches(panel.when.agentIds, context.agentId) && matches(panel.when.surfaces, context.surface),
    );
  }

  // ── slots ─────────────────────────────────────────────────────────
  // 槽位挂载：宿主提供位置，APP 决定放什么。按签名比对，语义不变不动 DOM，
  // 避免轮询重渲染重建正在输入的输入框。
  const slots = new Map(); // slotId -> { signature, html, owner, scope }

  function mountSlot(slotId, signature, render, owner, instance) {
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
    slots.set(key, { signature: sig, html: el.innerHTML, owner: owner || null, scope: scopeOf(owner, instance) });
    return true;
  }

  function clearSlot(slotId) {
    const key = String(slotId || '').trim();
    const el = document.getElementById(key);
    if (el) el.innerHTML = '';
    slots.delete(key);
  }

  /** 按插件的寿命边界摘除槽位：DOM 清空与记录删除一起做（卸载即界面消失）。 */
  function unregisterSlotsOf(scope) {
    const keys = [];
    for (const [key, entry] of slots) {
      if (entry.scope === scope) keys.push(key);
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

  function registerFloating(id, spec, owner, instance) {
    const key = String(id || '').trim();
    if (!key) throw new TypeError('floating component id is required');
    const label = spec && spec.label;
    if (typeof label !== 'string' && typeof label !== 'function') {
      throw new TypeError(`floating component "${key}" needs a label`);
    }
    if (floatingComponents.has(key)) throw new Error(`floating component "${key}" is already registered`);
    const component = { ...spec, owner: owner || null, scope: scopeOf(owner, instance) };
    // 注意：浮动的 owner 是插件 id（对账消费方按它匹配），scope 才是寿命边界
    floatingComponents.set(key, component);
    return () => {
      if (floatingComponents.get(key) !== component) return;
      closeFloating(key);
      floatingComponents.delete(key);
    };
  }

  /**
   * 按寿命边界摘除浮动组件。owner 仍对外给出插件 id（getFloatOwners 的对账
   * 消费方按它匹配），摘除用 scope——两个版本同时在场时只收自己那份。
   */
  function unregisterFloatingOf(scope) {
    const keys = [...floatingComponents].filter(([, item]) => item.scope === scope).map(([key]) => key);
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

  /**
   * 懒面板占位信息（pluginId + url），布局恢复据此提前装载。按当前工作空间
   * 取那份占位——不同工作空间的同一面板可能指向不同版本的模块，提前装载
   * 必须装的是这个工作空间实际用的那一版。
   */
  function getPanelStubInfo(panelId) {
    const key = resolvePanelKey(panelId);
    const entry = key ? panelStubs.get(key) : null;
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
  // 模块实例按「插件 id + 模块 url」各加载一份（ADR-0052 §10：同一个包可以按
  // 工作空间钉不同版本）。同一插件 id 的两个版本同时在场是常态，装载表因此
  // 以复合键索引；省略 url 的调用仍按 pluginId 寻址（保持原语义：任取该插件的
  // 一个已装载实例）。
  const loaded = new Map(); // instanceKey -> { module, owner, pluginId, url }
  // instanceKey -> 'loading' | 'loaded' | 'failed'。失败后不再自动重试：渲染是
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
  /**
   * 模块实例键：插件 id + 模块 url。url 缺省时退化为插件 id（单版本装载的
   * 旧调用形态）。两个版本同时在场时各占一个实例键，互不覆盖，也直接充当
   * 注册项的寿命边界（scope）。
   */
  function moduleInstanceKey(pluginId, url) {
    const key = String(pluginId || '').trim();
    const source = String(url || '').trim();
    return source ? `${key}|${source}` : key;
  }

  function makeOwnerBoundApi(owner, loaderUrl) {
    const scope = moduleInstanceKey(owner, loaderUrl);
    return {
      ...api,
      blocks: {
        ...api.blocks,
        register: (type, renderer, explicit) => registerBlock(type, renderer, explicit ?? owner, scope),
        registerRefresher: (type, fn, explicit) => registerRefresher(type, fn, explicit ?? owner, scope),
      },
      panels: {
        ...api.panels,
        // 模块 url 一并带下去：插件在 mount 里注册的真实现也要替换「指向本
        // 模块」的那份占位，而不是无条件写裸键。
        register: (id, panel, explicit) => registerPanel(id, panel, explicit ?? owner, loaderUrl),
      },
      slots: {
        ...api.slots,
        mount: (slotId, signature, render, explicit) =>
          mountSlot(slotId, signature, render, explicit ?? owner, scope),
      },
      floats: {
        ...api.floats,
        register: (id, spec, explicit) => registerFloating(id, spec, explicit ?? owner, scope),
      },
      // effect 清单也按寿命边界归属：两个版本各自登记、各自执行，不互相牵连。
      effect: (disposer) => registerEffect(scope, disposer),
    };
  }

  /** 按插件 id 取已装载实例：给出 url 时精确定位该实例，省略时任取其一。 */
  function findLoadedInstance(pluginId, url) {
    const key = String(pluginId || '').trim();
    const source = String(url || '').trim();
    if (source) return loaded.get(moduleInstanceKey(key, source)) || null;
    for (const entry of loaded.values()) {
      if (entry.pluginId === key) return entry;
    }
    return null;
  }

  async function activatePlugin(key, mod, url) {
    const pluginId = String(key || '').trim() || String(mod?.id || '').trim();
    // 对外身份（owner）保持插件自报的 mod.id：清单契约、浮层对账、落定认领
    // 都按它匹配。寿命边界（scope）按模块实例区分——同一插件的两个版本同时
    // 在场时各摘各的：否则卸载一个版本会把另一版本的注册项一起摘掉，而它
    // 的面板退回占位后 loadState 仍是 loaded，于是永远不再装载、面板卡死。
    const owner = mod.id || pluginId;
    // 未给 url 但该插件只被声明了一个版本：按那个版本算实例身份（见
    // declaredInstanceUrl）。否则实例身份与占位对不上，退场卸不掉模块、
    // 真实现也替换不到占位。
    const source = String(url || '').trim() || declaredInstanceUrl(pluginId, owner);
    const scope = moduleInstanceKey(owner, source);
    for (const [type, renderer] of Object.entries(mod.blocks || {})) {
      registerBlock(type, renderer, owner, scope);
    }
    for (const [type, fn] of Object.entries(mod.refreshers || {})) {
      registerRefresher(type, fn, owner, scope);
    }
    if (mod.actions) registerActions(mod.actions, owner, scope);
    if (mod.panels) {
      for (const [panelId, panel] of Object.entries(mod.panels)) {
        // 只替换指向本模块 url 的占位：同一面板在别的工作空间可能用另一版本，
        // 那是另一份占位、另一份实现，不能被本次装载覆盖。
        registerPanel(panelId, panel, owner, source);
      }
    }
    if (typeof mod.mount === 'function') {
      try {
        await mod.mount(makeOwnerBoundApi(owner, source));
      } catch (err) {
        // mount 抛错时回滚本轮注册项（声明式 + mount 内经绑定 api 动态注册的
        // 都带同一 scope，一并可摘）：半激活插件不在 loaded 表里，unloadPlugin
        // 够不着，不回滚就泄漏到刷新页面。
        unregisterBlocksOf(scope);
        unregisterRefreshersOf(scope);
        unregisterActionsOf(scope);
        unregisterSlotsOf(scope);
        unregisterFloatingOf(scope);
        await runEffectsOf(scope);
        // 面板按 scope 摘：不误伤同插件的其他版本
        unregisterPanelInstancesOf(scope);
        throw err;
      }
    }
    // 激活成功后浮动记录的对账（清掉已不再登记的组件对应条目）由
    // panel-layout-store 经 onPluginLoadSettled 钩子完成，宿主不再持浏览器记忆。
    // scope 随条目保存：模块自报 id 与清单 pluginId 不一致时（历史形态），
    // 卸载不能靠重算拼回同一个边界。
    loaded.set(moduleInstanceKey(pluginId, source), {
      module: mod, owner, pluginId, url: source, scope,
    });
    // mount 可以异步完成。期间新登记的占位查不到已装载实例，由激活提交补齐；
    // 已经接管的注册项不动，避免打断同版本其他工作空间的面板。
    for (const panelId of panelDefinitions.get(scope)?.keys() || []) {
      adoptLoadedImplementation(panelId, pluginId, source);
    }
    return mod;
  }

  async function loadPlugin(pluginId, url) {
    const key = String(pluginId || '').trim();
    if (!key) throw new TypeError('pluginId is required');
    const source = String(url || '').trim();
    const entry = findLoadedInstance(key, source);
    if (entry && source && entry.url === source) return entry.module;
    // 不带 url 的既有语义：该插件已有任一实例就直接返回它，不重新 import
    // （APP 插件只有一份；这是公开接口的既有行为，不能因为换成复合键而改变）。
    if (!source && entry) return entry.module;
    // 不同 url 是另一份实例：不卸载另一版本（两个工作空间各用各的版本，同时
    // 在场）。带 url 的新装载遇到「无 url 的旧实例」（APP 插件、直接
    // activatePlugin 留下的那一份）视为换版，先卸旧。
    for (const loadedEntry of Array.from(loaded.values())) {
      if (loadedEntry.pluginId !== key) continue;
      if (source && loadedEntry.url) continue; // 另一版本：同时在场，不卸
      await unloadPlugin(key, loadedEntry.url);
    }

    // 子路径部署收口（docs/plans/2026-11-14-frontend-basepath-unification.md）：
    // 清单声明的是应用内路径（相对站点根），动态 import 不经 window.fetch
    // patch，须在此统一过 base-path 映射，否则脱离部署前缀 404。
    const moduleUrl = window.__PROTOCLAW_APP_URL__?.(url) || url;
    const module = await import(moduleUrl);
    return activatePlugin(key, module.default || module, source);
  }

  /**
   * 渲染路径触发的幂等装载：同一模块实例在 loading / loaded / failed 时都不再
   * 发起。完成后回调通知（宿主据此重渲染，把占位或错误态换成真实内容）。
   * 返回是否本次真正发起了装载。
   */
  function ensurePlugin(pluginId, url) {
    const key = String(pluginId || '').trim();
    if (!key) return false;
    const source = String(url || '').trim();
    const instanceKey = moduleInstanceKey(key, source);
    const state = loadState.get(instanceKey);
    if (state === 'loading' || state === 'failed') return false;
    // 已装载同一实例：不再发起。不同 url 是另一份实例，下面照常装载。
    // 装载表里没有对应条目（异常收尾留下的残态）不算已装载，放行重装载。
    if (state === 'loaded' && loaded.has(instanceKey)) return false;
    loadState.set(instanceKey, 'loading');
    loadPlugin(key, source || undefined)
      .then(() => {
        // 落定时插件可能已被显式卸载（loadState 被清空）：过期落定不得回写，
        // 否则恢复的 stub 会被 failed/loaded 态拦截，懒面板卡死在占位。
        if (loadState.get(instanceKey) === 'loading') loadState.set(instanceKey, 'loaded');
        notifyLoadSettled(key);
      })
      .catch((err) => {
        if (loadState.get(instanceKey) === 'loading') loadState.set(instanceKey, 'failed');
        console.error('[claw-host] 插件装载失败：', key, source, err);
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

  /**
   * 装载状态。给出 url 时查该模块实例；省略时保持原语义（按插件 id：任取一个
   * 实例的状态，全部没有返回 null）。
   */
  function getPluginLoadState(pluginId, url) {
    const key = String(pluginId || '').trim();
    const source = String(url || '').trim();
    if (!source) {
      for (const [instanceKey, state] of loadState) {
        if (instanceKey === key || instanceKey.startsWith(`${key}|`)) return state;
      }
      return null;
    }
    return loadState.get(moduleInstanceKey(key, source)) || null;
  }

  /**
   * 卸载插件：先给插件自身清理机会（unmount），再由宿主按寿命边界摘除它注册的
   * 一切——blocks / refreshers / actions / panels / slots 与 effect 清单。
   * 摘除顺序：注册项先消失（DOM 面即刻撤下），effect 清单最后执行（定时器、
   * 订阅收尾）。插件忘记清理也不能留下悬空注册项——这是「随时挂上、卸载」
   * 承诺的兜底。
   *
   * url 给出时只卸那一个模块实例；省略时卸该插件 id 的全部实例（各版本
   * 同时在场时逐个卸，互不牵连）。
   */
  async function unloadPlugin(pluginId, url) {
    const key = String(pluginId || '').trim();
    const source = String(url || '').trim();
    const targets = source
      ? [loaded.get(moduleInstanceKey(key, source))].filter(Boolean)
      : Array.from(loaded.values()).filter((entry) => entry.pluginId === key);
    if (targets.length === 0) return false;
    for (const entry of targets) {
      try {
        if (typeof entry.module.unmount === 'function') await entry.module.unmount();
      } catch (err) {
        // 插件 unmount 抛错不得跳过宿主摘除：否则插件僵尸化——loaded 表与
        // 注册表都残留，重装同名 type 直接报错。记录后继续，清理必达。
        console.error('[claw-host] 插件 unmount 异常（继续摘除注册项）：', key, entry.url, err);
      }
      const instanceKey = moduleInstanceKey(key, entry.url);
      // 按寿命边界摘除：只摘本实例的注册项，另一版本原样保留。
      const scope = entry.scope || instanceKey;
      unregisterBlocksOf(scope);
      unregisterRefreshersOf(scope);
      unregisterActionsOf(scope);
      unregisterPanelInstancesOf(scope);
      unregisterSlotsOf(scope);
      unregisterFloatingOf(scope);
      await runEffectsOf(scope);
      loaded.delete(instanceKey);
      // 定义随实例寿命：实例卸载后新占位不应再采纳它的实现（否则绕过装载）。
      // 定义按 owner 记键（与 scope 同口径），另一版本的实例键不同、原样保留。
      forgetPanelDefinitions(scope);
      // 卸载后允许渲染路径重新拉起（懒面板 stub 恢复后再点开走 ensurePlugin）。
      // loadState 只拦幂等渲染触发，不影响 loadPlugin 的显式重装载路径。
      loadState.delete(instanceKey);
    }
    return true;
  }

  function isPluginLoaded(pluginId, url) {
    return Boolean(findLoadedInstance(pluginId, url));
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
    // 对外一律按面板 id 寻址（内部注册键带 @工作空间 后缀）：get / has /
    // getSettingsBinding 先取当前工作空间那份、没有再回落裸键；getAll 每个
    // id 只给出一项，调用方无需处理同一面板的多份声明。declare / undeclare /
    // updateDeclaration 的可选 agentIds 参数是按工作空间操作的扩展（省略 =
    // 全部），签名向后兼容。
    panels: {
      register: registerPanel,
      declare: declarePanel,
      getSettingsBinding: (id) => {
        const key = resolvePanelKey(id);
        return key ? panelStubs.get(key)?.meta.pluginSettings : undefined;
      },
      updateDeclaration,
      undeclare: undeclarePanel,
      unregister: unregisterPanel,
      get: (id) => {
        const key = resolvePanelKey(id);
        return key ? panels.get(key) : undefined;
      },
      /**
       * 每个面板 id 只给出一项，取值优先级：当前工作空间那份 > 裸键（内置面板 /
       * APP 插件）> 任一工作空间的那项。rail 按钮、自定义清单、类型认领这些
       * 消费方要的是「这个面板存在吗、它长什么样」，不该按工作空间分裂成多个
       * 按钮。
       */
      getAll: () => {
        // 取值优先级：当前工作空间那份 > 裸键（内置面板 / APP 插件）> 任一。
        // 「先插入的那份」不稳定：多版本并存时可能是别的工作空间的旧版本元数据
        // （icon / order / label 随版本变化），rail 自定义清单与打开类型认领
        // 会因此显示成别的版本的声明。没有当前工作空间时两者并列，保持原规则。
        const agentId = currentPanelAgentId();
        const byId = new Map(); // panelId -> { panel, key }
        const rankOf = (panelId, key) => {
          if (agentId && key === panelKeyOf(panelId, agentId)) return 2;
          return key === panelId ? 1 : 0;
        };
        for (const [key, panel] of panels) {
          const picked = byId.get(panel.id);
          if (!picked || rankOf(panel.id, key) > rankOf(panel.id, picked.key)) {
            byId.set(panel.id, { panel, key });
          }
        }
        return Array.from(byId.values(), (entry) => entry.panel);
      },
      getAvailable: getAvailablePanels,
      has: (id) => Boolean(resolvePanelKey(id)),
    },
    slots: { mount: mountSlot, clear: clearSlot },
    // 小组件注册表（ADR-0043）：registerPrimitive 登记 Claw 系统组件，register 登记
    // 工作空间组件（随提供方卸载 unregisterOwner 摘除）。preload 是启动链路的
    // 预载入口：桌面壳把「先装载提供方模块、再取一轮数据」登记进来，首屏
    // agent 快照加载时顺带触发，首页首开不必等渲染后才取数。
    widgets: {
      registerPrimitive: registerPrimitiveWidgets,
      register: registerWidgets,
      unregisterOwner: unregisterWidgetsOf,
      get: getWidget,
      list: listWidgets,
      isPrimitive: isPrimitiveWidget,
      setPreloader(fn) {
        if (fn !== null && typeof fn !== 'function') throw new TypeError('widgets 预载器必须是函数或 null');
        widgetPreloader = fn;
      },
      setActionContextResolver(fn) {
        if (fn !== null && typeof fn !== 'function') throw new TypeError('widgets 动作上下文解析器必须是函数或 null');
        widgetActionContext = fn;
      },
      preload() {
        if (typeof widgetPreloader !== 'function') return undefined;
        try {
          const result = widgetPreloader();
          return result && typeof result.catch === 'function' ? result.catch((err) => { console.error('[claw-host] widgets 预载失败：', err); }) : result;
        } catch (err) {
          console.error('[claw-host] widgets 预载失败：', err);
          return undefined;
        }
      },
    },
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
