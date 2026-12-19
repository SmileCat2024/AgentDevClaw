/**
 * git-panel.js — Git 源代码管理面板（VS Code SCM 交互 × Claw 面板语言）
 *
 * feature 无关的产品 Chrome 层面板：跟随当前查看的 workspace 会话的项目
 * 目录，经 /protoclaw/git/* 路由展示 git 状态，并提供 stage / unstage /
 * discard / branch 简单操作与图形化提交历史（SVG 泳道，
 * 算法在 git-graph.js）。
 *
 * 远程会话适配（R2-06，ADR-0008 #5 / ADR-0011）：请求体携带宿主级命名空间
 * 身份字段（agentId，当前焦点会话派生；本地身份原样带，服务端忽略），服务端
 * 识别 remote: 前缀后把请求转发到远程同名路由——dir 原样透传（远程会话目录
 * 取 catalog projectDir 同源的 sessionMeta 留档，是远程机本地路径），远程端
 * 自己 validateDir/resolveGitRoot。写操作携带幂等键（x-idempotency-key，
 * 既有 operationId 体系）；远程会话无 write 能力位时面板降级禁写（照能力
 * 矩阵既有形态），写能力齐备则与本地一致、不出现远程标识。
 *
 * 布局（上下双区，均可独立折叠 + 中间分隔条拖拽调高）：
 *   ┌────────────────────────────┐
 *   │ 更改与暂存  [⟳]            │ ← 上区：可折叠分区（暂存的更改 / 更改）
 *   ├───── ⟂ 可拖拽分隔条 ───────┤
 *   │ 图形  [分支选择▾] [⟳]      │ ← 下区：SVG 提交历史（分支过滤，
 *   │                            │    滚动到底自动加载更早提交）
 *   └────────────────────────────┘
 *
 * 刷新时机 = 进入面板 / 会话目录就绪（含重试，修复首次切入不加载）/
 * 会话目录变化 / 手动刷新 / 任一写操作后 / 图形区滚动到底（统一 loadAll
 * 单点拉取）；面板打开期间还有周期静默刷新（status/branches 常驻，
 * graph 探测到 HEAD 变化才补拉）。
 *
 * 交互模式对齐 todo-plan.js：featurePanelBody 事件委托 + data-gp-* 属性。
 *
 * ESM 面板插件（ADR-0044 P4，自 modules/git-panel.js 迁移）：宿主经
 * panel-plugins.js 清单懒装载（点开面板时 import）；常驻监听在 mount(host)
 * 集中挂载并经 host.effect 登记卸载；生命周期经注册表元数据分发。
 *
 * 依赖（全局，声明于 app-core.js / app-main.js / debug-panel-host.js / git-graph.js，
 * 模块函数体内裸引用，装载时已就绪）：
 *   - featurePanelBody, activeFeaturePanel, currentRuntimeAgentId, currentLanguage
 *   - renderFeaturePanel, escapeHtml, GitGraph
 *   - getRuntimeWorkspaceSessionId, getActiveWorkspaceSessionId, getCurrentAgentRecord,
 *     getCurrentRuntimeRecord
 *
 * 「在文件面板中打开」经 debug-panel-host 的 openPanelRequest 发起（面板打开的
 * 唯一寻址入口：场景选择 / 惰性装载 / 帧后投递都由它统一处理）。
 */
import { openPanelRequest } from '../modules/debug-panel-host.js';

  const state = {
    dir: '',            // 当前会话绑定目录（面板视图身份）
    agentId: '',        // 宿主级命名空间身份（请求时派生，与 dir 联动重置）
    isRepo: true,
    repoMiss: 0,        // isRepo=false 的连续确认计数（防偶发误判）
    // 会话目录非仓库时的仓库发现（discover 端点）：repos=null 表示尚未
    // 扫描；activeRepoRoot 非空表示正在查看某个子仓库（所有 git 请求的
    // dir 改用它，视图身份仍是会话目录 + agentId）。自动选中规则：持久化
    // 默认仓库优先（服务端 workspace state），失效或无记录时取列表第一个；
    // 用户在下拉中主动选择时写回服务端持久化
    repos: null,
    reposLoading: false,
    reposError: '',
    discoverFailedAt: 0, // discover 失败时刻（失败冷却计时基准）
    activeRepoRoot: '',
    repoRoot: '',       // status 响应的仓库根（复制绝对路径的基址）
    // 本轮会话身份内被 status 双确认否决过的仓库根（discover 认、status
    // 不认的半损坏形态）：自动选中时跳过，防止"选中→否决→重扫→再选中"
    // 的无限振荡；用户主动选择会清除否决（给一次重试机会，真坏会再加回）
    rejectedRoots: new Set(),
    status: null,       // 序列化后的 StatusResult
    graph: [],          // 提交历史（新→旧，含 lane）
    aheadHashes: [],    // 未推送提交哈希集合（「传出的更改」分组依据）
    branches: null,     // { locals, remotes, current }
    stash: [],          // [{ ref, desc }]（Stash 已从 UI 移除，保留字段以兼容旧布局缓存）
    error: '',
    errors: {},         // 分端点错误：{ status, graph, branches }——失败必须可见，禁止静默
    loading: false,
    busy: false,
    loadTried: false,     // 当前目录身份是否已发起过加载（防 render 周期兜底自激励）
    ensureAttempts: 0,    // 目录就绪重试累计（render 周期调用不重置）
    expandedCommit: '', // 展开文件清单的提交 hash
    commitFiles: {},    // hash -> [{path, added, removed}] 懒加载缓存
    branch: '',         // 图形区分支过滤（'' = 当前分支）
    graphLimit: 120,    // 图形区加载条数（「加载更多」递增）
    // 布局状态（localStorage 持久化）
    zoneFold: { changes: false, graph: false },
    subFold: { staged: true, changes: true },
    topH: 0,            // 上区像素高度（0 = 默认比例）
    changesScroll: 0,
    graphScroll: 0,
  };

  const LS_KEY = 'claw:git:layout';

  function saveLayout() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        zoneFold: state.zoneFold, subFold: state.subFold, topH: state.topH,
      }));
    } catch (_) { /* 隐私模式等场景忽略 */ }
  }

  function loadLayout() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      const d = JSON.parse(raw) || {};
      if (d.zoneFold) state.zoneFold = { ...state.zoneFold, ...d.zoneFold };
      if (d.subFold) state.subFold = { ...state.subFold, ...d.subFold };
      if (typeof d.topH === 'number' && d.topH > 0) state.topH = d.topH;
    } catch (_) { /* 损坏数据忽略 */ }
  }
  loadLayout();

  function esc(value) {
    return typeof escapeHtml === 'function'
      ? escapeHtml(String(value ?? ''))
      : String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function zh(zhText, enText) {
    return currentLanguage === 'zh' ? zhText : enText;
  }

  // ── 会话目录解析（跟随当前查看的 workspace 会话）─────────────────

  function currentSessionId() {
    return typeof getRuntimeWorkspaceSessionId === 'function' && currentRuntimeAgentId
      ? getRuntimeWorkspaceSessionId(currentRuntimeAgentId)
        || (typeof getActiveWorkspaceSessionId === 'function' ? getActiveWorkspaceSessionId() : '')
      : '';
  }

  function currentSessionDir() {
    const sid = currentSessionId();
    if (sid) {
      const agent = typeof getCurrentAgentRecord === 'function' ? getCurrentAgentRecord() : null;
      const sessions = Array.isArray(agent?.workspace_sessions?.sessions)
        ? agent.workspace_sessions.sessions
        : [];
      const session = sessions.find((s) => String(s?.id || '').trim() === sid);
      const dir = String(session?.openDirectory || '').trim();
      if (dir) return dir;
      // PH 类 wire 投影把 sessions 按"workspace 当前打开的项目目录"切片
      // （首屏 60 条），当前查看的会话可能不在切片里（属于其他项目 /
      // 排名超出首屏）——落空时按会话身份从 record 上的活跃会话目录兜底：
      //   - 焦点 runtime 条目的 open_directory（服务端按该 runtime 的
      //     selectedSession 从索引解析，per-runtime 真源）
      //   - 宿主 record 的 active_workspace_session_dir（宿主活跃会话目录，
      //     同样取自会话记录）。两者都只在会话 id 与查询的 sid 一致时
      //     采信，避免把别的会话的目录套给当前会话。
      const runtimeRecord = typeof getCurrentRuntimeRecord === 'function' ? getCurrentRuntimeRecord() : null;
      if (runtimeRecord && String(runtimeRecord.active_workspace_session_id || '').trim() === sid) {
        const runtimeDir = String(runtimeRecord?.open_directory || '').trim();
        if (runtimeDir) return runtimeDir;
      }
      if (String(agent?.active_workspace_session_id || '').trim() === sid) {
        const hostDir = String(agent?.active_workspace_session_dir || '').trim();
        if (hostDir) return hostDir;
      }
    }
    // 远程会话（R2-06）：远程条目不在 allAgents（无 workspace_sessions 记录），
    // 目录取当前会话富元数据留档——agent_detail 经服务端命名空间分支转发返回
    // 的 openDirectory（远程机本地路径，与 catalog projectDir 同源）。非远程
    // 焦点不进入该兜底（本地空目录语义字节级不动）。
    if (isRemoteFocus()) {
      const viewState = typeof readCurrentSessionViewState === 'function' ? readCurrentSessionViewState() : null;
      return String(viewState?.sessionMeta?.openDirectory || '').trim();
    }
    return '';
  }

  // ── 远程适配（R2-06，ADR-0008 #5 / ADR-0011 能力矩阵）──────────────

  function isRemoteNamespaceId(agentId) {
    return typeof agentId === 'string' && agentId.startsWith('remote:');
  }

  function isRemoteFocus() {
    // 远程焦点：目录条目命名空间身份。focusedAgentId 是 switchAgent 收敛后的
    // 宿主级命名空间 id（如 remote:conn:host）；currentRuntimeAgentId 是命名
    // 空间运行时引用，两者任一携带 remote: 前缀即远程会话视图。
    const focused = typeof focusedAgentId === 'string' ? focusedAgentId : '';
    const runtimeId = typeof currentRuntimeAgentId === 'string' ? currentRuntimeAgentId : '';
    return isRemoteNamespaceId(focused) || isRemoteNamespaceId(runtimeId);
  }

  /**
   * 宿主级命名空间身份字段（ADR-0008 #5）：远程会话 = switchAgent 已收敛的
   * 宿主级命名空间 id（remote:<connId>:<hostId>），服务端据此解析连接并转发；
   * 本地会话原样带宿主 agentId——服务端只识别 remote: 前缀，非命名空间身份
   * 被忽略，本地分支字节级不动。
   */
  function currentHostAgentId() {
    return typeof focusedAgentId === 'string' ? focusedAgentId.trim() : '';
  }

  /**
   * 能力门控（ADR-0011 能力矩阵）：git 写操作属 host 写能力。远程会话 write
   * 能力位为 false（旧远程/断开）时禁写；写能力齐备则与本地一致、不出现
   * 远程标识。本地身份恒可写。capabilityFor 未挂载（测试沙箱/集成窗）时按
   * 身份判定：本地默认可写，远程命名空间保守禁写。
   */
  function canWriteGit() {
    const agentId = currentHostAgentId();
    if (isRemoteNamespaceId(agentId)) {
      const capabilityFor = (typeof window !== 'undefined' && window.RemoteConnections?.capabilityFor) || null;
      return typeof capabilityFor === 'function' ? capabilityFor(agentId, 'write') === true : false;
    }
    return true;
  }

  // ── 服务端调用 ────────────────────────────────────────────────────

  // 请求超时：git 在大仓库上偶发挂起（无超时会让 loading 永久卡死，
  // 后续刷新全部被守卫吞掉，表现为"狂点刷新没反应"）
  const TIMEOUT_MS = { graph: 20000, default: 10000 };

  // 写端点集合（幂等键强制；读端点 status/graph/branches/commit_files/discover 不带）。
  // default_repo 是偏好写（非仓库内容写），但服务端将其归入写幂等键契约，
  // 前端集合必须同步，否则远程会话下持久化请求被 400 拒绝且静默失败
  const WRITE_OPS = new Set(['stage', 'unstage', 'commit', 'discard', 'branch', 'stash', 'default_repo']);

  // 幂等键（ADR-0011，既有 operationId 体系）：写类提交统一携带
  // x-idempotency-key（本地忽略、远程强制）；与各模块同款本地实现。
  function newIdempotencyKey() {
    const cryptoObj = (typeof crypto !== 'undefined') ? crypto : null;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID();
    }
    return `key-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function api(op, body) {
    // R2-06：请求体补宿主级命名空间身份字段（当前会话派生；本地身份原样带，
    // 服务端忽略非命名空间身份）；写操作补幂等键（既有 operationId 体系，
    // 经 x-idempotency-key 头传递，本地忽略、远程强制）。
    const payload = { ...(body || {}), agentId: currentHostAgentId() };
    const headers = { 'Content-Type': 'application/json' };
    if (WRITE_OPS.has(op)) headers['x-idempotency-key'] = newIdempotencyKey();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS[op] || TIMEOUT_MS.default);
    try {
      const res = await fetch('/protoclaw/git/' + op, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true) {
        const detail = String(data?.message || data?.error || ('HTTP ' + res.status));
        // 失败留痕：UI 呈现之外，Console 同步记录便于定位环境问题
        console.warn('[GitPanel] ' + op + ' failed: ' + detail + ' (dir=' + String(payload?.dir || '') + ')');
        throw new Error(detail);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  function repaint() {
    if (typeof activeFeaturePanel !== 'undefined'
      && activeFeaturePanel === 'git'
      && typeof renderFeaturePanel === 'function') {
      renderFeaturePanel();
    }
  }

  /**
   * 全量拉取：status + graph + branches 并行（graph 按当前分支过滤）。
   *
   * 并发策略：loading 期间的新请求不是丢弃而是标记 pending，完成后自动
   * 补跑一次——狂点刷新不会"没反应"，也不会产生响应错序。
   * isRepo 粘性：true→false 需连续两次确认，防止 rev-parse 偶发失败
   * 把仓库误判成"不是 git 仓库"闪空态。
   */
  /**
   * 当前视图操作的目录：查看子仓库时用选中仓库根，否则用会话目录。
   * 所有 git 请求与 stale check 都经它——服务端按目录自行解析仓库根。
   */
  function activeDir() {
    return state.activeRepoRoot || state.dir;
  }

  let loadSeq = 0;
  let pendingLoad = false;
  async function loadAll() {
    const dir = state.dir || currentSessionDir();
    if (!dir) return;
    if (state.loading) { pendingLoad = true; return; }
    state.loadTried = true;
    const seq = ++loadSeq;
    const view = activeDir();
    state.loading = true;
    state.error = '';
    try {
      // 各端点独立容错：一个失败不清空整个面板，错误落到对应分区展示
      const errors = {};
      const safe = (key, p) => p.catch((e) => { errors[key] = String(e?.message || e); return null; });
      const [status, graph, branches] = await Promise.all([
        safe('status', api('status', { dir: view })),
        safe('graph', api('graph', { dir: view, limit: state.graphLimit, branch: state.branch })),
        safe('branches', api('branches', { dir: view })),
      ]);
      // 过期响应丢弃：会话已切走或又有更新的加载发起时，不应用本次结果
      if (seq !== loadSeq || (state.dir || currentSessionDir()) !== dir || activeDir() !== view) return;
      if (status) {
        if (status.isRepo === false) {
          handleRepoMiss();
        } else {
          state.repoMiss = 0;
          state.isRepo = true;
        }
        if (typeof status.root === 'string' && status.root) state.repoRoot = status.root;
        state.status = status.status || state.status;
      }
      // 端点本次失败（null）时保留上次成功值，避免刷新一次失败就把记录图/状态清空
      if (graph) {
        state.graph = Array.isArray(graph.commits) ? graph.commits : [];
        state.aheadHashes = Array.isArray(graph.aheadHashes) ? graph.aheadHashes : [];
      }
      if (branches) state.branches = branches;
      state.errors = errors;
      state.error = errors.status || '';
      state.expandedCommit = state.expandedCommit
        && state.graph.some((c) => c.hash === state.expandedCommit)
        ? state.expandedCommit : '';
      // 确认非仓库（未选中子仓库时）→ 发起子目录仓库发现
      ensureDiscover();
    } catch (e) {
      state.error = String(e?.message || e || 'status failed');
    } finally {
      state.loading = false;
      if (pendingLoad) {
        pendingLoad = false;
        loadAll();
      } else {
        repaint();
      }
    }
  }

  const refresh = loadAll;

  /**
   * status 返回 isRepo:false 的收敛处理（loadAll / silentRefresh 共用）：
   * 连续两次才确认；确认后若正处于子仓库视图，说明选中仓库已失效
   * （点击后被删 / .git 损坏）——退出选中态并强制重扫：discover 响应会
   * 重新自动选中（持久化默认仓库若还在列表中则回到它，否则第一个）。
   */
  function handleRepoMiss() {
    state.repoMiss = (state.repoMiss || 0) + 1;
    if (state.repoMiss < 2) return;
    state.isRepo = false;
    state.repoRoot = '';
    if (state.activeRepoRoot) {
      // 记忆否决：重扫结果若仍含该仓库（discover 只看 .git 存在，status
      // 的 rev-parse 不认半损坏形态），自动选中必须跳过它，否则振荡
      state.rejectedRoots.add(state.activeRepoRoot);
      state.activeRepoRoot = '';
      state.repos = null;
      state.status = null;
      state.graph = [];
      state.aheadHashes = [];
      state.branches = null;
      state.error = '';
      state.errors = {};
      discoverRepos(true);
    }
  }

  // ── 子目录仓库发现与切换（会话目录非仓库时的降级路径）─────────────

  // discover 失败冷却：持续失败场景（旧版远程无该路由等）下静默轮询的
  // ensureDiscover 不得每周期重试打转；手动「重新扫描」不受冷却限制
  const DISCOVER_RETRY_COOLDOWN_MS = 60 * 1000;

  /** 确认非仓库且尚未扫描过时发起发现（loadAll / silentRefresh 收敛点） */
  function ensureDiscover() {
    if (state.isRepo || state.activeRepoRoot || state.repos != null
      || state.reposLoading || !state.dir) return;
    if (state.reposError && Date.now() - (state.discoverFailedAt || 0) < DISCOVER_RETRY_COOLDOWN_MS) return;
    discoverRepos();
  }

  async function discoverRepos(force) {
    if (state.reposLoading) return;
    const dir = state.dir;
    const agentId = currentHostAgentId();
    state.reposLoading = true;
    state.reposError = '';
    if (force) state.repos = null; // 手动重扫：立即回到扫描中视图
    repaint();
    try {
      const data = await api('discover', { dir, force: force === true });
      // 会话已切走（目录或命名空间身份变化，watchDir 已重置过状态）则丢弃
      if (state.dir !== dir || currentHostAgentId() !== agentId) return;
      state.repos = Array.isArray(data.repos) ? data.repos : [];
      state.discoverFailedAt = 0;
      pickInitialRepo(data.defaultRepo);
    } catch (e) {
      if (state.dir === dir && currentHostAgentId() === agentId) {
        state.reposError = String(e?.message || e);
        state.discoverFailedAt = Date.now();
      }
    } finally {
      if (state.dir === dir && currentHostAgentId() === agentId) state.reposLoading = false;
      repaint();
    }
  }

  /**
   * 扫描完成后的自动选中：持久化默认仓库优先（仍在列表中且未被否决才
   * 采信），失效或无记录时取列表第一个（按 relPath 排序，服务端已保证
   * 稳定序）。自动选中不回写偏好——用户上次的显式选择不应被 fallback
   * 覆盖。列表全被否决时不选中，由空态呈现。
   */
  function pickInitialRepo(defaultRepo) {
    const repos = (state.repos || []).filter((r) => !state.rejectedRoots.has(r.root));
    if (!repos.length) return;
    const preferred = defaultRepo && repos.some((r) => r.root === defaultRepo)
      ? defaultRepo
      : repos[0].root;
    selectRepo(preferred, { persist: false });
  }

  /** 仓库的显示名：优先发现结果里的相对路径，回退目录名 */
  function repoLabel(root) {
    if (!root) return '';
    const hit = (state.repos || []).find((r) => r.root === root);
    if (hit) return hit.relPath || '.';
    const parts = String(root).split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || root;
  }

  /**
   * 切换到某个子仓库视图：重置视图数据后按选中目录全量加载。
   * isRepo 乐观置 true（发现结果已确认是仓库），status 响应会再确认。
   * persist=true（用户下拉主动选择）时写回服务端默认仓库偏好；写失败
   * 只留 Console 痕迹，不打断 UI——偏好持久化失败不是可操作的错误态。
   */
  function selectRepo(root, options) {
    if (!root || root === state.activeRepoRoot) return;
    state.activeRepoRoot = root;
    state.repoRoot = '';
    // 用户显式选择：清除否决记忆（半损坏可能是暂态，给一次重试机会）
    if (options && options.persist) state.rejectedRoots.delete(root);
    state.loadTried = false;
    state.ensureAttempts = 0;
    state.status = null;
    state.graph = [];
    state.aheadHashes = [];
    state.branches = null;
    state.stash = [];
    state.error = '';
    state.errors = {};
    state.isRepo = true;
    state.repoMiss = 0;
    state.expandedCommit = '';
    state.commitFiles = {};
    state.branch = '';
    state.graphLimit = 120;
    if (options && options.persist) {
      // 远程 write 能力位为 false 时不发注定失败的写请求；本地身份恒可写。
      // 偏好写失败本身无害（catch 静默），此门控只为避免无谓请求与噪音
      if (canWriteGit()) {
        api('default_repo', { dir: state.dir, repoRoot: root })
          .catch((e) => console.warn('[GitPanel] persist default repo failed: ' + (e?.message || e)));
      }
    }
    loadAll();
  }

  /**
   * 静默自动刷新：面板打开期间周期性地轻量重拉 status + branches（graph
   * 较重，不做无条件轮询）。不触碰 loading/busy/错误态，不打断输入；数据
   * 未变时 renderFeaturePanel 的 HTML 签名缓存会跳过 DOM 替换，无闪烁。
   *
   * graph 新鲜度探测：status 带 head（当前 HEAD 完整哈希），与图形顶端提交
   * 不一致（面板外提交 / checkout / push 后 ahead 归零）才补拉 graph，否则
   * 图形区在面板外变化后永远停留旧图。分支过滤视图的顶端不等于 HEAD，不
   * 参与探测；对端响应无 head 字段（旧版远程）时同样跳过，行为同旧版。
   *
   * graph 自愈：上次 graph 端点失败（errors.graph 粘滞）时，本轮顺带重拉
   * graph，失败提示最多挂一个轮询周期后自动恢复，不再常驻。
   */
  const AUTO_MS = 5000;
  const autoOk = (p) => p.then((d) => d).catch(() => null);
  let autoTimer = null;
  async function silentRefresh() {
    const dir = currentSessionDir();
    if (!dir || state.loading || state.busy || state.dir !== dir) return;
    const view = activeDir();
    const wantGraph = Boolean(state.errors.graph) && state.graph.length > 0;
    const jobs = [autoOk(api('status', { dir: view })), autoOk(api('branches', { dir: view }))];
    if (wantGraph) jobs.push(autoOk(api('graph', { dir: view, limit: state.graphLimit, branch: state.branch })));
    const [status, branches, graph] = await Promise.all(jobs);
    if (state.dir !== dir || state.loading || activeDir() !== view) return;
    // refs 配色键（泳道配色 + 分支标签的数据源）应用前快照：变化需全量重绘
    const prevCurrent = state.status?.current || '';
    const prevTracking = state.status?.tracking || '';
    let structural = false;   // isRepo 翻转等结构性视图变化
    let graphApplied = false; // 本轮拉取并应用了新图形数据
    if (status && status.ok) {
      if (status.isRepo === false) {
        handleRepoMiss();
        structural = true;
      } else {
        state.repoMiss = 0;
        state.isRepo = true;
      }
      ensureDiscover();
      if (typeof status.root === 'string' && status.root) state.repoRoot = status.root;
      state.status = status.status || state.status;
      // 错误自愈：status 恢复成功即清除顶部错误与 status 分区错误，
      // 瞬时故障的提示最多挂一个轮询周期（~5s），无需手动刷新
      if (state.error) state.error = '';
      if (state.errors.status) delete state.errors.status;
      // 图形区新鲜度探测（见函数注释）：graph 空时以空串为基准，仓库从空
      // 变为有提交同样被捕捉；graph 请求失败的自愈走 errors.graph 粘滞路径
      const headHash = typeof status.head === 'string' ? status.head : null;
      if (!state.branch && !state.errors.graph && headHash !== null) {
        const known = state.graph.length ? state.graph[0].fullHash : '';
        if (known !== headHash
          || (known !== '' && state.aheadHashes.length !== Number(status.status?.ahead ?? 0))) {
          const g = await autoOk(api('graph', { dir: view, limit: state.graphLimit, branch: state.branch }));
          if (state.dir !== dir || state.loading || activeDir() !== view) return;
          if (g && g.ok) {
            state.graph = Array.isArray(g.commits) ? g.commits : [];
            state.aheadHashes = Array.isArray(g.aheadHashes) ? g.aheadHashes : [];
            delete state.errors.graph;
            graphApplied = true;
          }
        }
      }
    }
    if (branches && branches.ok) {
      state.branches = branches;
      if (state.errors.branches) delete state.errors.branches;
    }
    if (wantGraph && graph && graph.ok) {
      state.graph = Array.isArray(graph.commits) ? graph.commits : [];
      state.aheadHashes = Array.isArray(graph.aheadHashes) ? graph.aheadHashes : [];
      delete state.errors.graph;
      graphApplied = true;
    }
    // 收尾分诊：图形数据 / 结构 / refs 配色变化 → 全量重绘；仅 status 内容
    // 变化（agent 干活的常态）→ 定向替换上区，跳过 ~600KB 图形区重解析
    const refsChanged = (state.status?.current || '') !== prevCurrent
      || (state.status?.tracking || '') !== prevTracking;
    if (structural || graphApplied || refsChanged) {
      repaint();
    } else {
      patchChangesZone();
    }
  }
  function stopAutoRefresh() {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  }
  function startAutoRefresh() {
    stopAutoRefresh();
    autoTimer = setInterval(() => {
      if (typeof activeFeaturePanel === 'undefined' || activeFeaturePanel !== 'git') {
        stopAutoRefresh();
        return;
      }
      silentRefresh();
    }, AUTO_MS);
  }


  /**
   * 首次切入不加载的修复：切入面板时会话数据（agent record 的
   * workspace_sessions）可能尚未就绪，currentSessionDir() 暂时返回空。
   * 这里带退避重试轮询目录就绪，面板切走即停。
   *
   * 防自激励：render() 每个轮询周期都会调到这里——若无条件兜底
   * loadAll，会形成 loadAll→repaint→render→loadAll 的无限循环（git
   * 命令风暴打满服务端）。loadTried 保证每个目录身份只兜底一次；
   * 重试计数用 state 持续累计，不被周期调用重置。
   */
  let retryTimer = null;
  function ensureLoaded(attempt) {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (typeof activeFeaturePanel === 'undefined' || activeFeaturePanel !== 'git') return;
    const dir = currentSessionDir();
    if (dir) {
      state.ensureAttempts = 0;
      if (state.dir !== dir) {
        watchDir();
      } else if (!state.loadTried && !state.loading) {
        loadAll();
      }
      return;
    }
    if (attempt >= 12) return; // ~6s 后放弃，显示空态指引
    const next = state.ensureAttempts + 1;
    state.ensureAttempts = next;
    retryTimer = setTimeout(() => ensureLoaded(next), 500);
  }

  /**
   * render 周期里的目录监视：会话切换（dir 变化）触发一次异步刷新。
   *
   * 目录粘性：agent record 在每次轮询中被整体替换，workspace_sessions
   * 存在暂态为空的瞬间——空目录直接忽略，保留已加载的状态，否则面板
   * 会周期性崩到空态再恢复（"刷新几次全页面炸了、过几秒又好了"）。
   * 只有解析到确认的新非空目录才切换视图身份。
   */
  function watchDir() {
    const dir = currentSessionDir();
    if (!dir) return;
    // 视图身份 =（目录，宿主级命名空间身份）：目录来自目录数据源（本地
    // workspace_sessions / 远程 sessionMeta 留档），身份随焦点会话派生。
    // 身份变化（如跨连接同路径目录）同样切换视图身份，否则面板会拿旧连接
    // 的仓库数据冒充新会话状态。
    const agentId = currentHostAgentId();
    if (dir === state.dir && agentId === state.agentId) return;
    state.dir = dir;
    state.agentId = agentId;
    state.loadTried = false;
    state.ensureAttempts = 0;
    state.status = null;
    state.graph = [];
    state.aheadHashes = [];
    state.branches = null;
    state.stash = [];
    state.error = '';
    state.errors = {};
    state.isRepo = true;
    state.repoMiss = 0;
    state.repos = null;
    state.reposLoading = false;
    state.reposError = '';
    state.activeRepoRoot = '';
    state.repoRoot = '';
    state.rejectedRoots = new Set();
    state.expandedCommit = '';
    state.commitFiles = {};
    state.branch = '';
    state.graphLimit = 120;
    loadAll();
  }

  // ── 更改分组与徽标 ────────────────────────────────────────────────
  // 简化模型：文件按「暂存的更改 / 更改」两组展示。重命名（R）属于暂存侧；
  // 未跟踪（??）与合并冲突（含 U / AA / DD 状态）归入更改组，徽标显示 U。

  function splitGroups(files) {
    const staged = [];
    const changes = [];
    for (const f of files) {
      const x = String(f?.index || '');
      const y = String(f?.working_dir || '');
      if (x !== ' ' && x !== '?') {
        staged.push(f);
      } else {
        // U / AA / DD 等冲突状态文件同样并入更改组，保持可见
        changes.push(f);
      }
    }
    return { staged, changes };
  }

  function badgeFor(file, group) {
    const x = String(file?.index || '');
    const y = String(file?.working_dir || '');
    if (group === 'staged') return { letter: x || 'M', cls: x || 'M' };
    if (y === 'M' || y === 'D') return { letter: y, cls: y };
    if (x === 'R') return { letter: 'R', cls: 'R' };
    return { letter: 'U', cls: 'U' };
  }

  function displayPath(file) {
    return file?.from ? `${file.path} ← ${file.from}` : String(file?.path || '');
  }

  /** 文件类型图标（短文本徽标）：json 用 {}，其余取扩展名大写 */
  function fileTypeIcon(path) {
    const base = String(path || '').split('/').pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot < 0 || dot === base.length - 1) return { label: '—', known: false };
    const ext = base.slice(dot + 1).toLowerCase();
    if (ext === 'json') return { label: '{}', known: true };
    if (ext === 'md') return { label: 'M↓', known: true };
    const label = ext.slice(0, 4).toUpperCase();
    return { label, known: true };
  }

  // ── 渲染：文件行 / 分组 ───────────────────────────────────────────

  function renderFileRow(file, group) {
    const badge = badgeFor(file, group);
    const menuActive = activeFileMenuPath && String(file?.path || '') === activeFileMenuPath;
    const path = displayPath(file);
    const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    const dir = slash >= 0 ? path.slice(0, slash) : '';
    const icon = fileTypeIcon(path);
    // 行内操作：悬停显隐的图标按钮（+ 暂存 / − 取消暂存 / ↺ 丢弃）
    // 能力门控（ADR-0011）：无写能力（远程 write 位 false）时禁用写按钮
    const writable = canWriteGit();
    const actions = [
      group === 'staged'
        ? '<button class="git-file-action" data-gp-action="unstage" data-gp-file="' + esc(file.path) + '"' + (writable ? '' : ' disabled') + ' title="' + esc(zh('取消暂存', 'Unstage')) + '">&#8722;</button>'
        : '<button class="git-file-action" data-gp-action="stage" data-gp-file="' + esc(file.path) + '"' + (writable ? '' : ' disabled') + ' title="' + esc(zh('暂存', 'Stage')) + '">+</button>',
      '<button class="git-file-action is-danger" data-gp-action="discard" data-gp-file="' + esc(file.path) + '"' + (writable ? '' : ' disabled') + ' title="' + esc(zh('丢弃改动（不可恢复）', 'Discard changes (cannot be undone)')) + '">&#8634;</button>',
    ].join('');
    return [
      '<div class="git-file' + (menuActive ? ' is-menu-active' : '') + '" data-gp-path="' + esc(file.path) + '"' + (file.from ? ' data-gp-from="' + esc(file.from) + '"' : '') + ' title="' + esc(path) + '">',
      '<span class="git-file-icon">' + esc(icon.label) + '</span>',
      '<span class="git-file-name">' + esc(name) + '</span>',
      (dir ? '<span class="git-file-dir">' + esc(dir) + '</span>' : ''),
      '<span class="git-file-actions">' + actions + '</span>',
      '<span class="git-file-badge st-' + esc(badge.cls) + '">' + esc(badge.letter) + '</span>',
      '</div>',
    ].join('');
  }

  function renderFilesList(files, group) {
    return files.map((f) => renderFileRow(f, group)).join('');
  }

  /** 上区内部可折叠分区（summary 点击 → subFold 状态 → 重绘，不经原生 details） */
  function subSection(key, title, count, bodyHtml, toolsHtml, open) {
    return [
      '<div class="git-sub' + (open ? ' is-open' : '') + '" data-gp-sub="' + key + '">',
      '<div class="git-sub-head">',
      '<span class="git-sub-chev" aria-hidden="true"></span>',
      '<span class="git-sub-title">' + esc(title) + '</span>',
      (count > 0 ? '<span class="git-sub-count">' + count + '</span>' : ''),
      '<span class="git-sub-tools">' + (toolsHtml || '') + '</span>',
      '</div>',
      (open ? '<div class="git-sub-body">' + (bodyHtml || '') + '</div>' : ''),
      '</div>',
    ].join('');
  }

  // ── 渲染：消息条（操作错误反馈）──────────────────────────────────

  function renderMessage() {
    if (!state.error) return '';
    return '<div class="git-msg is-error">' + esc(state.error) + '</div>';
  }

  // ── 渲染：图形区（SVG 泳道 + 行文本叠加 + 分支过滤）───────────────

  function refLabel(ref) {
    const name = String(ref?.name || '');
    if (!name) return '';
    if (ref.type === 'head') {
      return '<span class="git-ref is-head"><span class="git-ref-icon">&#9678;</span>' + esc(name) + '</span>';
    }
    if (ref.type === 'remote') {
      return '<span class="git-ref is-remote"><span class="git-ref-icon">&#972;</span>' + esc(name) + '</span>';
    }
    if (ref.type === 'tag') {
      return '<span class="git-ref is-tag">' + esc(name) + '</span>';
    }
    return '<span class="git-ref is-local">' + esc(name) + '</span>';
  }

  // VS Code scmHistory 在历史项上显示延迟 hover；Claw 的自有浮层将缩写提交号
  // （完整号可一键复制）、作者、时间、说明和引用放在行侧，避免原生 title 只能
  // 展示纯文本且会截断。
  let commitHoverTimer = null;
  let commitHoverCloseTimer = null;
  let commitHover = null;
  let activeCommitHoverRow = null;
  // 移入走廊：指针离开当前弹窗对应的提交行之前最后所在的位置（顶点），与
  // 弹窗朝向指针那一侧的上、下角围成的三角区域。指针在区域内时不计时关闭，
  // 途经其他提交行也不切换弹窗——从提交行斜向移向弹窗角点必然越过相邻行。
  let commitHoverCorridor = null;        // { x, y } 三角形顶点；null 表示没有走廊（如离开弹窗本身）
  let commitHoverPointerListening = false; // 指针离开行 / 弹窗后，文档级 pointermove 跟踪是否挂载
  let commitHoverSuppressedRow = null;   // 区域内被忽略 pointerover 的提交行
  let commitHoverAnchor = null;          // 指针在提交行上的最后位置 { row, x, y }
  // 弹窗紧贴提交行列表块放置（间隔 2px），行还带 4px 负外边距：指针从一个跨到另一个
  // 时采样点可能落在缝里。判断指针是否已离开两者时，把两块各向外放宽这么多再比较。
  const COMMIT_HOVER_EDGE_TOLERANCE = 8;
  function endCommitHoverCorridor() {
    commitHoverCorridor = null;
    commitHoverSuppressedRow = null;
    if (commitHoverPointerListening) {
      document.removeEventListener('pointermove', onCommitHoverPointerMove);
      commitHoverPointerListening = false;
    }
  }
  function closeCommitHover() {
    if (commitHoverTimer) { clearTimeout(commitHoverTimer); commitHoverTimer = null; }
    if (commitHoverCloseTimer) { clearTimeout(commitHoverCloseTimer); commitHoverCloseTimer = null; }
    if (commitHover) { commitHover.remove(); commitHover = null; }
    endCommitHoverCorridor();
    if (activeCommitHoverRow) {
      activeCommitHoverRow.removeAttribute?.('aria-describedby');
      activeCommitHoverRow = null;
    }
  }
  // 点击提交行后的悬停抑制：点击提交行（展开或折叠）时悬浮卡立即关闭，且在指针
  // 离开该条目区域之前不再启动悬停打开判定——光标必须移出再进来才会重新计时。
  // 指针在区域内移动、重绘后浏览器重新通告指针下的行，都不算重新进入。条目区域
  // = 提交行 + 其后紧邻的展开文件清单（折叠后只剩行）。面板重绘会替换行元素，
  // 所以抑制按提交 hash 记录，行元素在 pointerover / 区域判定时按需解析。
  let commitHoverMute = null;             // { hash, row }：被抑制的提交条目
  let commitHoverMuteListening = false;   // 文档级 pointermove 跟踪是否挂载
  function endCommitHoverMute() {
    commitHoverMute = null;
    if (commitHoverMuteListening) {
      document.removeEventListener('pointermove', onCommitHoverMutePointerMove);
      commitHoverMuteListening = false;
    }
  }
  function muteCommitHover(hash) {
    commitHoverMute = { hash: hash, row: null };
    if (!commitHoverMuteListening) {
      document.addEventListener('pointermove', onCommitHoverMutePointerMove);
      commitHoverMuteListening = true;
    }
  }
  function isCommitHoverMuted(row) {
    const mute = commitHoverMute;
    return !!mute && mute.hash === (row?.dataset?.gpCommit || '');
  }
  // 条目区域 = 提交行与其后紧邻的展开文件清单的外接矩形（清单尚未加载或已折叠时
  // 只有行）。行不在 DOM 中（列表刷新后该提交已不在当前列表、面板已切走）即没有
  // 条目可言，返回 null 由调用方结束抑制。
  function commitHoverMuteRect() {
    const mute = commitHoverMute;
    let row = mute.row;
    if (!row || !row.isConnected) {
      row = mute.row = document.querySelector('.git-history-row[data-gp-commit="' + mute.hash + '"]');
    }
    if (!row) return null;
    const rect = row.getBoundingClientRect();
    const files = row.nextElementSibling;
    if (typeof files?.matches !== 'function' || !files.matches('.git-commit-files')) return rect;
    const filesRect = files.getBoundingClientRect();
    return {
      top: Math.min(rect.top, filesRect.top),
      bottom: Math.max(rect.bottom, filesRect.bottom),
      left: Math.min(rect.left, filesRect.left),
      right: Math.max(rect.right, filesRect.right),
    };
  }
  function onCommitHoverMutePointerMove(e) {
    if (!commitHoverMute) { endCommitHoverMute(); return; }
    if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
    const rect = commitHoverMuteRect();
    if (!rect) { endCommitHoverMute(); return; }
    const slack = 2; // 行缘的亚像素误差
    if (e.clientX < rect.left - slack || e.clientX > rect.right + slack
      || e.clientY < rect.top - slack || e.clientY > rect.bottom + slack) {
      endCommitHoverMute();
    }
  }
  function onCommitRowPointerMove(e) {
    const row = e.target.closest?.('[data-gp-commit]');
    if (row && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      commitHoverAnchor = { row, x: e.clientX, y: e.clientY };
    }
  }
  function pointInTriangle(point, a, b, c) {
    const cross = (p1, p2, p3) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
    // 边线算在区域内；插值产生的浮点误差不应把贴边移动判成出界。
    const epsilon = 1e-6;
    const d1 = cross(point, a, b);
    const d2 = cross(point, b, c);
    const d3 = cross(point, c, a);
    const hasNegative = d1 < -epsilon || d2 < -epsilon || d3 < -epsilon;
    const hasPositive = d1 > epsilon || d2 > epsilon || d3 > epsilon;
    return !(hasNegative && hasPositive);
  }
  // 三角形的底边取弹窗靠近指针那一侧的边缘：弹窗在行左侧时是右边缘，反之是左边缘。
  function inCommitHoverCorridor(x, y) {
    if (!commitHoverCorridor || !commitHover || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    const rect = commitHover.getBoundingClientRect();
    const edgeX = rect.left >= commitHoverCorridor.x ? rect.left : rect.right;
    return pointInTriangle(
      { x, y },
      commitHoverCorridor,
      { x: edgeX, y: rect.top },
      { x: edgeX, y: rect.bottom },
    );
  }
  function clearCommitHoverClose() {
    if (commitHoverCloseTimer) { clearTimeout(commitHoverCloseTimer); commitHoverCloseTimer = null; }
  }
  function pointNearElement(element, x, y) {
    if (typeof element?.getBoundingClientRect !== 'function') return false;
    const rect = element.getBoundingClientRect();
    return x >= rect.left - COMMIT_HOVER_EDGE_TOLERANCE && x <= rect.right + COMMIT_HOVER_EDGE_TOLERANCE
      && y >= rect.top - COMMIT_HOVER_EDGE_TOLERANCE && y <= rect.bottom + COMMIT_HOVER_EDGE_TOLERANCE;
  }
  // 指针是否已经离开「提交行列表块 + 弹窗」这一整块：既不在弹窗旁边，也不在当前提交行
  // 及其所在行列表的旁边。列表块用当前行和它的父容器表示：行带负外边距，父容器只盖住
  // 行内侧 4px，两者取并集才是完整的列表范围。
  function commitHoverPointerLeft(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (pointNearElement(commitHover, x, y)) return false;
    if (pointNearElement(activeCommitHoverRow, x, y)) return false;
    return !pointNearElement(activeCommitHoverRow?.parentElement, x, y);
  }
  // 指针（或焦点）回到弹窗 / 弹窗对应的提交行上：取消关闭计时，结束移入走廊。
  function keepCommitHoverOpen() {
    clearCommitHoverClose();
    endCommitHoverCorridor();
  }
  function onCommitHoverPointerMove(e) {
    if (!commitHoverPointerListening || !commitHover) return;
    if (inCommitHoverCorridor(e.clientX, e.clientY)) {
      clearCommitHoverClose();
      return;
    }
    const suppressedRow = commitHoverSuppressedRow;
    if (suppressedRow && typeof suppressedRow.matches === 'function' && suppressedRow.matches(':hover')) {
      // 指针离开区域时停在途经的提交行上：按悬停该行处理，弹窗切换过去。
      closeCommitHover();
      showCommitHover(suppressedRow, false);
      return;
    }
    // 既不在提交行列表块旁边，也不在弹窗旁边（回到聊天区、移出面板、移到面板的
    // 其他区域）：立即关闭，不等宽限。
    if (commitHoverPointerLeft(e.clientX, e.clientY)) {
      closeCommitHover();
      return;
    }
    // 仍在列表块与弹窗之间：区域内取消过关闭计时，离开区域后从此刻重新计时。
    if (!commitHoverCloseTimer) armCommitHoverClose();
  }
  // 指针离开提交行或弹窗后开始跟踪指针轨迹。apex 是移入走廊的顶点；离开弹窗本身
  // 没有走廊，传 null。
  function beginCommitHoverTracking(apex) {
    commitHoverCorridor = apex ? { x: apex.x, y: apex.y } : null;
    if (!commitHoverPointerListening) {
      document.addEventListener('pointermove', onCommitHoverPointerMove);
      commitHoverPointerListening = true;
    }
  }
  function armCommitHoverClose() {
    if (commitHoverCloseTimer) clearTimeout(commitHoverCloseTimer);
    commitHoverCloseTimer = setTimeout(() => {
      commitHoverCloseTimer = null;
      closeCommitHover();
    }, 900);
  }
  // 头行时间前的时钟图标：沿用时长胶囊的时钟图标配方（persistent-input.js）。
  const COMMIT_CLOCK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>';
  /**
   * 提交正文 → 列表 / 段落 HTML。提交说明基本按 Markdown 习惯书写：以
   * - * + • 开头的行是列表项（悬挂缩进，折行与项首文字对齐），其后紧随的
   * 非空行视为该项的续行；空行分段；**粗体** 生效。其余内容原样保留（含
   * 缩进，pre-wrap）。不做完整的 Markdown 渲染：弹窗里的链接、图片等外链
   * 内容不应被激活，这是悬浮卡与对话正文的边界。
   */
  function renderCommitBody(body) {
    const blocks = [];
    String(body || '').split('\n').forEach((raw) => {
      if (!raw.trim()) {
        if (blocks.length && blocks[blocks.length - 1].type !== 'gap') blocks.push({ type: 'gap' });
        return;
      }
      const bullet = /^ {0,3}[-*+•][ \t]+(.*)$/.exec(raw);
      if (bullet) { blocks.push({ type: 'li', lines: [bullet[1]] }); return; }
      const last = blocks[blocks.length - 1];
      if (last && last.type !== 'gap') last.lines.push(raw.trimStart());
      else blocks.push({ type: 'p', lines: [raw] });
    });
    const inline = (text) => esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    const lines = (block) => block.lines.map(inline).join('<br>');
    let html = '';
    let listOpen = false;
    blocks.forEach((block) => {
      if (block.type === 'gap') return;
      if (block.type === 'li') {
        if (!listOpen) { html += '<ul class="git-commit-hover-list">'; listOpen = true; }
        html += '<li>' + lines(block) + '</li>';
        return;
      }
      if (listOpen) { html += '</ul>'; listOpen = false; }
      html += '<p class="git-commit-hover-p">' + lines(block) + '</p>';
    });
    if (listOpen) html += '</ul>';
    return html;
  }
  function showCommitHover(row, immediate) {
    closeCommitHover();
    const hash = row?.dataset?.gpCommit || '';
    const commit = state.graph.find((item) => item.hash === hash);
    if (!commit || typeof document === 'undefined' || !document.body) return;
    const show = () => {
      if (!row.isConnected) return;
      const refs = (commit.refs || []).map(refLabel).join('');
      const popup = document.createElement('div');
      popup.className = 'git-commit-hover';
      popup.id = 'git-commit-hover';
      row.setAttribute('aria-describedby', popup.id);
      activeCommitHoverRow = row;
      popup.setAttribute('role', 'group');
      popup.setAttribute('aria-label', zh('提交详情', 'Commit details'));
      popup.addEventListener('pointerenter', keepCommitHoverOpen);
      // 离开弹窗同样跟踪指针：去往列表块方向则等行决定去留，移到别处立即关闭。
      popup.addEventListener('pointerleave', () => { beginCommitHoverTracking(null); armCommitHoverClose(); });
      popup.addEventListener('focusin', keepCommitHoverOpen);
      popup.addEventListener('focusout', armCommitHoverClose);
      popup.addEventListener('click', async (event) => {
        const button = event.target.closest?.('[data-gp-copy-hash]');
        if (!button) return;
        const status = popup.querySelector('.git-commit-hover-copy-status');
        try {
          const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
          if (!clipboard?.writeText) throw new Error('Clipboard API unavailable');
          await clipboard.writeText(button.dataset.gpCopyHash || '');
          button.classList.add('copied');
          if (status) status.textContent = zh('已复制提交号', 'Commit hash copied');
          button.focus?.();
          setTimeout(() => button.classList.remove('copied'), 1200);
        } catch (_) {
          if (status) status.textContent = zh('复制失败，请检查剪贴板权限', 'Copy failed; check clipboard permission');
        }
      });
      const copyLabel = zh('复制提交号', 'Copy commit hash');
      // 头行时间 = 相对时间 + (绝对时间，精确到分)；无效日期不显示。
      const authorDate = commit.authorDate ? new Date(commit.authorDate) : null;
      const dateText = authorDate && !Number.isNaN(authorDate.getTime())
        ? authorDate.toLocaleString(undefined, {
          year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        })
        : '';
      const timeText = [commit.relTime, dateText ? '(' + dateText + ')' : ''].filter(Boolean).join(' ');
      const avatarChar = String(commit.author || '?').trim().charAt(0).toUpperCase() || '?';
      // 头行单行：空间不足时「作者 邮箱」整体省略号截断，完整内容放在 title。
      const authorTitle = commit.authorEmail ? ' title="' + esc(commit.author + ' <' + commit.authorEmail + '>') + '"' : '';
      // 页脚显示缩写提交号；完整提交号保留在提示里，复制按钮仍复制完整号。
      const fullHash = commit.fullHash || commit.hash;
      // 版式按提交的阅读顺序：头行（头像 / 作者与邮箱 / 时间，单行）→ 标题 → 正文 →
      // 变更统计 → 分隔线 → 页脚（缩写提交号 + 复制 / 引用 / 复制状态）。
      popup.innerHTML = [
        '<div class="git-commit-hover-head">',
        '<span class="git-commit-hover-avatar" aria-hidden="true">' + esc(avatarChar) + '</span>',
        '<span class="git-commit-hover-author"' + authorTitle + '>' + esc(commit.author)
          + (commit.authorEmail ? ' <span class="git-commit-hover-email">' + esc(commit.authorEmail) + '</span>' : '') + '</span>',
        (timeText ? '<span class="git-commit-hover-time">' + COMMIT_CLOCK_SVG + '<span>' + esc(timeText) + '</span></span>' : ''),
        '</div>',
        '<div class="git-commit-hover-subject">' + esc(commit.subject) + '</div>',
        (commit.body ? '<div class="git-commit-hover-body">' + renderCommitBody(commit.body) + '</div>' : ''),
        '<div class="git-commit-hover-stats">' + esc(zh('正在读取变更统计…', 'Loading change statistics…')) + '</div>',
        '<div class="git-commit-hover-foot">',
        '<div class="git-commit-hover-hash-row"><code class="git-commit-hover-hash" title="' + esc(fullHash) + '">' + esc(commit.hash) + '</code>'
          + '<button type="button" class="message-icon-action is-icon-copy git-commit-copy" data-gp-copy-hash="' + esc(fullHash) + '" aria-label="' + esc(copyLabel) + '" title="' + esc(copyLabel) + '"></button></div>',
        (refs ? '<div class="git-commit-hover-refs">' + refs + '</div>' : ''),
        '<div class="git-commit-hover-copy-status" aria-live="polite"></div>',
        '</div>',
      ].join('');
      document.body.appendChild(popup);
      const statsRequest = state.commitFiles[commit.hash]
        ? Promise.resolve(state.commitFiles[commit.hash])
        : api('commit_files', { dir: activeDir(), hash: commit.hash })
          .then((data) => {
            state.commitFiles[commit.hash] = Array.isArray(data.files) ? data.files : [];
            return state.commitFiles[commit.hash];
          });
      statsRequest.then((files) => {
        if (commitHover !== popup) return;
        const additions = files.reduce((sum, file) => sum + Number(file.added || 0), 0);
        const deletions = files.reduce((sum, file) => sum + Number(file.removed || 0), 0);
        const stats = popup.querySelector('.git-commit-hover-stats');
        if (stats) stats.innerHTML = [
          '<span class="git-commit-hover-file-count">' + files.length + ' ' + esc(zh('个文件变更', 'files changed')) + '</span>',
          (additions ? '<span class="git-num is-add">+' + additions + ' ' + esc(zh('新增', 'insertions')) + '</span>' : ''),
          (deletions ? '<span class="git-num is-del">-' + deletions + ' ' + esc(zh('删除', 'deletions')) + '</span>' : ''),
        ].filter(Boolean).join(' ');
      }).catch(() => {
        if (commitHover === popup) {
          const stats = popup.querySelector('.git-commit-hover-stats');
          if (stats) stats.textContent = zh('变更统计不可用', 'Change statistics unavailable');
        }
      });
      const rect = row.getBoundingClientRect();
      const width = popup.offsetWidth || 320;
      const height = Math.min(popup.offsetHeight || 100, Math.max(0, window.innerHeight - 16));
      popup.style.maxHeight = Math.max(0, window.innerHeight - 16) + 'px';
      let left = rect.right + 2;
      if (left + width > window.innerWidth - 8) left = Math.max(8, rect.left - width - 2);
      const top = Math.max(8, Math.min(rect.top, window.innerHeight - height - 8));
      popup.style.left = left + 'px';
      popup.style.top = top + 'px';
      commitHover = popup;
    };
    if (immediate) show();
    else commitHoverTimer = setTimeout(() => {
      commitHoverTimer = null;
      // The pointer may leave the row without a delegated pointerout reaching
      // this panel (for example, when moving through an overlay's future area).
      if (typeof row.matches === 'function' && !row.matches(':hover')) return;
      show();
    }, 450);
  }
  function onCommitHoverIn(e) {
    const row = e.target.closest?.('[data-gp-commit]');
    if (!row || (e.relatedTarget && row.contains(e.relatedTarget))) return;
    if (e.type === 'focusin') {
      // 只有键盘聚焦（:focus-visible 成立）才立即打开。鼠标按下行带来的焦点不算：
      // 打开与否交给悬停计时与点击抑制——否则点击提交行时会先在按下瞬间开一张卡。
      const keyboard = typeof row.matches !== 'function' || row.matches(':focus-visible');
      if (!keyboard) return;
    } else if (isCommitHoverMuted(row)) {
      // 展开后指针仍在条目区域内：不启动悬停打开判定，记下行供区域判定。
      commitHoverMute.row = row;
      return;
    }
    if (commitHover && row === activeCommitHoverRow) {
      // 指针回到弹窗对应的提交行：保持弹窗，本次移入结束。
      keepCommitHoverOpen();
      return;
    }
    if (commitHover && inCommitHoverCorridor(e.clientX, e.clientY)) {
      // 指针在移入走廊内途经其他提交行：不切换弹窗。
      commitHoverSuppressedRow = row;
      clearCommitHoverClose();
      return;
    }
    showCommitHover(row, e.type === 'focusin');
  }
  function onCommitHoverOut(e) {
    const row = e.target.closest?.('[data-gp-commit]');
    if (!row || row.contains(e.relatedTarget)) return;
    // 弹窗打开期间，离开途经的其他提交行不影响弹窗：去留由移入走廊决定。
    if (commitHover && row !== activeCommitHoverRow) return;
    if (!commitHover) {
      // 弹窗尚未打开就离开行：直接取消待打开。触屏点按后 :hover 会停留在行上，打开
      // 前的悬停检查拦不住；关闭宽限又长于打开延迟，不能指望关闭计时先到。
      closeCommitHover();
      return;
    }
    if (e.type !== 'pointerout') {
      // 键盘焦点离开行：没有指针轨迹，只按宽限计时关闭。
      armCommitHoverClose();
      return;
    }
    // 移入走廊只跟随指针离开行。顶点取指针在该行上的最后位置；没有记录（如指针
    // 未在行上移动过就离开）时退到离开事件的位置。
    const anchor = commitHoverAnchor?.row === row ? commitHoverAnchor : null;
    beginCommitHoverTracking(anchor || (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
      ? { x: e.clientX, y: e.clientY } : null));
    armCommitHoverClose();
  }

  async function ensureCommitFiles(hash) {
    if (state.commitFiles[hash]) return;
    try {
      const data = await api('commit_files', { dir: activeDir(), hash });
      state.commitFiles[hash] = Array.isArray(data.files) ? data.files : [];
      repaint();
    } catch (e) {
      state.commitFiles[hash] = [];
      state.error = String(e?.message || e);
      repaint();
    }
  }

  // 展开提交详情时，泳道必须跟随文字列一起下移（否则错位）。
  // 这里在渲染前按"每行 ROW_H + 展开详情高度"算出每行圆心的绝对 y。
  const DATASET_ROW_H = 26;  // 与 git-graph.js ROW_H 严格一致
  const FILE_LINE_H = 23;     // 与 CSS .git-commit-file 行高一致
  const DETAIL_FLOW_V = 14;   // 详情容器垂直留白（padding 2+6 + margin-bottom 6）
  function commitDetailHeight(hash) {
    const files = state.commitFiles[hash];
    const n = Array.isArray(files) ? files.length : 0;
    return DETAIL_FLOW_V + Math.max(1, n) * FILE_LINE_H;
  }
  function computeRowTops(commits, leading) {
    const tops = [];
    // 顶部「传出的更改」标签行占一个行高（估算值，度量重绘会修正）
    let cursor = leading ? DATASET_ROW_H : 0;
    commits.forEach((c) => {
      tops.push(cursor);
      cursor += DATASET_ROW_H;
      if (state.expandedCommit === c.hash) cursor += commitDetailHeight(c.hash);
    });
    return tops;
  }

  // DOM 度量重绘：上面的行高是估算值，而「传出的更改」分隔行、展开详情
  // 的真实高度只有布局后才知道——估算与真实 DOM 一旦有出入，下方所有
  // 泳道点整体错位（历史缺陷：展开详情后图形中间断裂）。挂载后实测每行
  // offsetTop 重绘 SVG（单一真相 = 真实 DOM），任何流式内容变化都自愈。
  let graphModel = null; // 最近一次成功计算的泳道模型（度量重绘复用）
  // 度量重绘的 no-op 守卫：画布元素身份 + 泳道模型身份 + 行几何 + outgoing
  // 标记全部未变时跳过 SVG 重建与 canvas 替换。历史上每个 render 周期（静默
  // 刷新 / 轮询 repaint）都会全量重建并替换数千个 SVG 节点，大历史上这是
  // 面板拖垮页面的主因。画布随 body/zone innerHTML 替换而重建（元素身份
  // 变化），自然触发一次真实重绘，守卫不影响正确性。
  const graphSyncState = { canvas: null, lanes: null, outgoing: null, tops: [] };
  function sameRowTops(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  function scheduleGraphSync() {
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => {
      try {
        syncGraphGeometry();
      } catch (_) { /* 度量失败保留估算版图形 */ }
    });
  }
  function syncGraphGeometry() {
    if (!graphModel || typeof document === 'undefined') return;
    const root = document.querySelector('.git-history');
    const rowEls = document.querySelectorAll('.git-history-row');
    if (!root || !rowEls.length) return;
    const canvas = root.querySelector('.git-history-canvas');
    if (!canvas) return;
    const tops = [];
    for (let i = 0; i < rowEls.length; i++) tops.push(rowEls[i].offsetTop);
    const outgoing = graphModel.marks ? Boolean(graphModel.marks.outgoing) : false;
    if (graphSyncState.canvas === canvas && graphSyncState.lanes === graphModel.lanes
      && graphSyncState.outgoing === outgoing && sameRowTops(tops, graphSyncState.tops)) {
      return;
    }
    const svg = window.GitGraph.buildGraphSvg(graphModel.lanes, tops, graphModel.marks);
    graphSyncState.canvas = canvas;
    graphSyncState.lanes = graphModel.lanes;
    graphSyncState.outgoing = outgoing;
    graphSyncState.tops = tops;
    canvas.innerHTML = svg.svg;
  }

  // 泳道模型 memo：commits 数组身份 + 分支配色键不变时直接复用。state.graph
  // 只在真实数据变化时整体替换（loadAll / HEAD 探测补拉 / 加载更多 / 分支
  // 切换），数组身份可靠；renderFeaturePanel 的签名求值每周期都会走
  // renderGraphBody，大历史上重复 computeLanes 是纯浪费。
  let lanesMemo = { commits: null, current: '', tracking: '', lanes: null };
  function getLanes(commits) {
    const current = state.status?.current || '';
    const tracking = state.status?.tracking || '';
    if (lanesMemo.commits !== commits || lanesMemo.current !== current
      || lanesMemo.tracking !== tracking) {
      lanesMemo = {
        commits,
        current,
        tracking,
        // refs 配色表：当前分支=主色、上游跟踪分支=副色（VS Code 同款叙事）
        lanes: window.GitGraph.computeLanes(commits, {
          currentBranch: current,
          trackingBranch: tracking,
        }),
      };
    }
    return lanesMemo.lanes;
  }

  // 图形区 memo：轮询驱动的重复 render（git 数据未变）直接复用整段 HTML
  // （含 ~345KB SVG 字符串），跳过 computeLanes/buildGraphSvg/行构建。
  let graphMemo = { key: '', html: '' };
  function renderGraphBody() {
    const expandedFiles = state.expandedCommit ? state.commitFiles[state.expandedCommit] : null;
    const key = [
      objToken(state.graph), objToken(state.aheadHashes), state.expandedCommit,
      objToken(expandedFiles || null), state.branch,
      state.status?.current || '', state.status?.tracking || '',
      state.errors.graph || '', currentLanguage,
    ].join('\u0001');
    if (graphMemo.key === key) return graphMemo.html;
    const html = buildGraphBodyHtml();
    graphMemo.key = key;
    graphMemo.html = html;
    return html;
  }

  function buildGraphBodyHtml() {
    const commits = state.graph;
    if (state.errors.graph) {
      graphModel = null;
      return '<div class="git-empty-desc">' + esc(zh('历史加载失败：', 'Failed to load history: ')) + esc(state.errors.graph) + '</div>';
    }
    if (!commits.length) {
      graphModel = null;
      return '<div class="git-empty-desc">' + esc(zh('暂无提交', 'No commits yet')) + '</div>';
    }

    // 「传出的更改」（VS Code outgoing-changes 节点）：存在未推送提交时
    // 置于列表顶部，虚线环节点由 SVG 画在主线泳道上（marks.outgoing）；
    // 仅在查看当前分支（branch 未过滤）时有意义
    const showOutgoing = !state.branch && state.aheadHashes.length > 0;

    // 泳道算法与 SVG 构建受保护：任何异常都降级为错误提示，绝不让整个
    // 面板空白（刷新/展开等场景偶发异常不应清空视图）。
    let lanes;
    let svg;
    try {
      lanes = getLanes(commits);
      const rowTops = computeRowTops(commits, showOutgoing);
      svg = window.GitGraph.buildGraphSvg(lanes, rowTops, { outgoing: showOutgoing });
      graphModel = { lanes: lanes, marks: { outgoing: showOutgoing } };
      scheduleGraphSync();
    } catch (err) {
      graphModel = null;
      return '<div class="git-empty-desc">' + esc(zh('历史渲染失败：', 'Failed to render history: ')) + esc(String(err?.message || err)) + '</div>';
    }

    // 标签行文本列偏移跟随首行；节点图形由 SVG 承载，行内只有文字
    const outgoingRow = showOutgoing
      ? '<div class="git-outgoing-row" style="--git-row-w:' + window.GitGraph.rowWidth(lanes, 0) + 'px">'
        + '<span class="git-outgoing-label">' + esc(zh('传出的更改', 'Outgoing Changes')) + '</span>'
        + '<span class="git-outgoing-branch">' + esc(state.status?.current || '') + '</span></div>'
      : '';

    const rows = outgoingRow + commits.map((c, row) => {
      const isHead = row === 0; // log 新→旧，第一行即所选分支顶端
      const refs = (c.refs || []).map(refLabel).join('');
      // 每行文本列偏移 = 该行自身泳道宽度（VS Code 同款：浅行靠左，深行右移）
      const rowW = window.GitGraph.rowWidth(lanes, row);
      const files = state.expandedCommit === c.hash
        ? renderCommitFiles(c.hash, rowW)
        : '';
      return [
        '<div class="git-history-row' + (isHead ? ' is-head' : '') + (state.expandedCommit === c.hash ? ' is-expanded' : '') + '" style="--git-row-w:' + rowW + 'px" data-gp-commit="' + esc(c.hash) + '" role="button" tabindex="0" aria-label="' + esc(c.subject + ', ' + c.author + ', ' + (c.fullHash || c.hash)) + '">',
        '<span class="git-history-text">',
        '<span class="git-history-subject">' + esc(c.subject) + '</span>',
        refs,
        '</span>',
        '</div>',
        files,
      ].join('');
    }).join('');

    return [
      '<div class="git-history" style="--git-canvas-w:' + svg.width + 'px">',
      '<div class="git-history-canvas">' + svg.svg + '</div>',
      '<div class="git-history-rows">' + rows + '</div>',
      '</div>',
    ].join('');
  }

  function renderCommitFiles(hash, rowW) {
    const cached = state.commitFiles[hash];
    const rowStyle = Number.isFinite(rowW) ? ' style="--git-row-w:' + rowW + 'px"' : '';
    if (!cached) {
      return '<div class="git-commit-files"' + rowStyle + '><div class="git-commit-files-loading"><span class="git-spinner git-spinner-sm" aria-hidden="true"></span>' + esc(zh('加载中', 'Loading')) + '</div></div>';
    }
    if (!cached.length) {
      return '<div class="git-commit-files"' + rowStyle + '><div class="git-commit-files-loading">' + esc(zh('无文件变更', 'No file changes')) + '</div></div>';
    }
    return [
      '<div class="git-commit-files"' + rowStyle + '>',
      cached.map((f) => [
        '<div class="git-commit-file" role="button" tabindex="0" data-gp-commit-file="' + esc(f.path) + '" data-gp-commit-hash="' + esc(hash) + '"' + (f.from ? ' data-gp-commit-from="' + esc(f.from) + '"' : '') + ' title="' + esc(f.from ? f.from + ' → ' + f.path : f.path) + '">',
        '<span class="git-commit-file-path">' + esc(f.from ? f.from + ' → ' + f.path : f.path) + '</span>',
        (f.added ? '<span class="git-num is-add">+' + f.added + '</span>' : ''),
        (f.removed ? '<span class="git-num is-del">-' + f.removed + '</span>' : ''),
        '</div>',
      ].join('')).join(''),
      '</div>',
    ].join('');
  }

  /** 图形区分支切换：输入框模型切换同款交互（触发按钮 + ccb 式弹层） */
  function renderBranchTrigger() {
    if (!state.branches) return '';
    return [
      '<button class="git-branch-trigger" data-gp-action="branch-menu" title="' + esc(zh('按分支查看历史', 'Filter history by branch')) + '">',
      '<span class="git-branch-trigger-name">' + esc(branchTriggerLabel()) + '</span>',
      '<svg class="git-branch-trigger-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>',
      '</button>',
    ].join('');
  }

  function branchTriggerLabel() {
    if (!state.branch) {
      const current = state.branches?.current || state.status?.current || '';
      return zh('当前分支', 'Current') + (current ? ' · ' + current : '');
    }
    return state.branch;
  }

  function renderBranchMenu() {
    const b = state.branches;
    const item = (name, label, hint) => [
      '<div class="git-bm-item' + (state.branch === name ? ' active' : '') + '" data-gp-branch="' + esc(name) + '">',
      '<span class="git-bm-left"><span class="git-bm-name">' + esc(label) + '</span></span>',
      (hint ? '<span class="git-bm-right"><span class="git-bm-hint">' + esc(hint) + '</span></span>' : ''),
      '</div>',
    ].join('');
    const current = b.current || state.status?.current || '';
    const locals = (b.locals || []).filter((x) => !x.current).map((x) => item(x.name, x.name, x.relTime));
    const remotes = (b.remotes || [])
      .filter((r) => r.name !== 'origin/HEAD')
      .map((r) => item(r.name, r.name, r.relTime));
    return [
      '<div class="git-bm-group-title">' + esc(zh('查看', 'View')) + '</div>',
      item('', zh('当前分支', 'Current') + (current ? ' · ' + current : '')),
      locals.length ? '<div class="git-bm-group-title">' + esc(zh('本地分支', 'Local branches')) + '</div>' + locals.join('') : '',
      remotes.length ? '<div class="git-bm-group-title">' + esc(zh('远程分支', 'Remote branches')) + '</div>' + remotes.join('') : '',
    ].join('');
  }

  function closeBranchMenu() {
    const menu = document.getElementById('git-branch-menu');
    if (menu) menu.remove();
    document.removeEventListener('mousedown', onBranchMenuOutside, true);
  }

  function onBranchMenuOutside(e) {
    const menu = document.getElementById('git-branch-menu');
    if (menu && !menu.contains(e.target)
      && !(e.target.closest && e.target.closest('[data-gp-action="branch-menu"]'))) {
      closeBranchMenu();
    }
  }

  function toggleBranchMenu(e) {
    const btn = e.target.closest('[data-gp-action="branch-menu"]');
    if (!btn) return;
    e.stopPropagation();
    if (document.getElementById('git-branch-menu')) { closeBranchMenu(); return; }
    const rect = btn.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.id = 'git-branch-menu';
    menu.className = 'git-branch-menu';
    menu.innerHTML = renderBranchMenu();
    menu.style.left = Math.max(8, rect.left) + 'px';
    menu.style.top = (rect.bottom + 6) + 'px';
    document.body.appendChild(menu);
    document.addEventListener('mousedown', onBranchMenuOutside, true);
  }

  // ── 仓库切换下拉（会话目录非仓库、查看子仓库时）──────────────────
  // 与分支下拉同一视觉配方（输入框模型切换同款）；用户主动选择经
  // selectRepo({persist:true}) 写回服务端默认仓库偏好
  function renderRepoTrigger() {
    const repos = state.repos || [];
    if (!state.activeRepoRoot || !repos.length) return '';
    return [
      '<button class="git-repo-trigger" data-gp-action="repo-menu" title="' + esc(zh('切换仓库', 'Switch repository')) + '">',
      '<span class="git-repo-trigger-name">' + esc(repoLabel(state.activeRepoRoot)) + '</span>',
      '<svg class="git-repo-trigger-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>',
      '</button>',
    ].join('');
  }

  function renderRepoMenu() {
    const items = (state.repos || []).map((r) => [
      '<div class="git-rm-item' + (r.root === state.activeRepoRoot ? ' active' : '') + '" data-gp-root="' + esc(r.root) + '" title="' + esc(r.root) + '">',
      '<span class="git-rm-left"><span class="git-rm-name">' + esc(r.relPath || '.') + '</span></span>',
      '</div>',
    ].join(''));
    return '<div class="git-bm-group-title">' + esc(zh('仓库', 'Repositories')) + '</div>' + items.join('');
  }

  function closeRepoMenu() {
    const menu = document.getElementById('git-repo-menu');
    if (menu) menu.remove();
    document.removeEventListener('mousedown', onRepoMenuOutside, true);
  }

  function onRepoMenuOutside(e) {
    const menu = document.getElementById('git-repo-menu');
    if (menu && !menu.contains(e.target)
      && !(e.target.closest && e.target.closest('[data-gp-action="repo-menu"]'))) {
      closeRepoMenu();
    }
  }

  function toggleRepoMenu(e) {
    const btn = e.target.closest('[data-gp-action="repo-menu"]');
    if (!btn) return;
    e.stopPropagation();
    if (document.getElementById('git-repo-menu')) { closeRepoMenu(); return; }
    const rect = btn.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.id = 'git-repo-menu';
    menu.className = 'git-repo-menu';
    menu.innerHTML = renderRepoMenu();
    menu.style.left = Math.max(8, rect.left) + 'px';
    menu.style.top = (rect.bottom + 6) + 'px';
    document.body.appendChild(menu);
    document.addEventListener('mousedown', onRepoMenuOutside, true);
  }

  // ── 文件条目右键菜单（在文件面板中打开 / 复制路径）────────────────

  // 菜单弹出期间保持对应文件行的高亮选中（指针移到菜单上后行 :hover 消失，
  // 高亮仍指出菜单作用于哪个文件）；重绘时由 renderFileRow 按此路径复原。
  let activeFileMenuPath = '';
  let activeFileMenuRow = null;

  function clearFileMenuHighlight() {
    activeFileMenuPath = '';
    activeFileMenuRow?.classList?.remove?.('is-menu-active');
    activeFileMenuRow = null;
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      document.querySelectorAll('.git-file.is-menu-active').forEach((el) => el.classList?.remove?.('is-menu-active'));
    }
  }

  function repoRootForPaths() {
    return state.repoRoot || activeDir();
  }

  function toPosixPath(value) {
    return String(value || '').replace(/\\/g, '/');
  }

  function joinAbsolutePath(root, relPath) {
    const rawBase = String(root || '');
    const base = rawBase.replace(/[\\/]+$/, '') || (rawBase.startsWith('/') ? '/' : '');
    const rel = toPosixPath(relPath).replace(/^\/+/, '');
    if (!base) return rel;
    if (base === '/') return '/' + rel;
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
    return base + sep + rel.replace(/\//g, sep);
  }

  /** 绝对路径位于 dir 之下时返回相对路径（斜杠归一），否则返回空串。 */
  function relativeToDir(dir, absolutePath) {
    let base = toPosixPath(dir).replace(/\/+$/, '');
    if (!base && toPosixPath(dir).startsWith('/')) base = '/';
    const target = toPosixPath(absolutePath);
    if (!base || !target) return '';
    if (base === '/') {
      return target.startsWith('/') ? target.replace(/^\/+/, '') : '';
    }
    const caseInsensitive = /^[A-Za-z]:\//.test(base);
    const b = caseInsensitive ? base.toLowerCase() : base;
    const t = caseInsensitive ? target.toLowerCase() : target;
    if (!t.startsWith(b + '/')) return '';
    return target.slice(base.length + 1);
  }

  function absoluteFilePath(relPath) {
    return joinAbsolutePath(repoRootForPaths(), relPath);
  }

  function renderFileMenu() {
    return [
      '<div class="git-fm-item" data-gp-file-action="view-diff">' + esc(zh('查看变更', 'View changes')) + '</div>',
      '<div class="git-fm-item" data-gp-file-action="open">' + esc(zh('在文件面板中打开', 'Open in Files panel')) + '</div>',
      '<div class="git-fm-item" data-gp-file-action="copy-path">' + esc(zh('复制文件路径', 'Copy file path')) + '</div>',
      '<div class="git-fm-item" data-gp-file-action="copy-relative-path">' + esc(zh('复制文件相对路径', 'Copy relative path')) + '</div>',
    ].join('');
  }

  function closeFileMenu() {
    const menu = document.getElementById('git-file-menu');
    if (menu) menu.remove();
    document.removeEventListener('mousedown', onFileMenuOutside, true);
    clearFileMenuHighlight();
  }

  function onFileMenuOutside(e) {
    const menu = document.getElementById('git-file-menu');
    if (menu && !menu.contains(e.target)) closeFileMenu();
  }

  function openFileMenu(e, path, row, from) {
    closeBranchMenu();
    closeRepoMenu();
    closeFileMenu();
    activeFileMenuPath = path;
    activeFileMenuRow = row || null;
    activeFileMenuRow?.classList?.add?.('is-menu-active');
    const menu = document.createElement('div');
    menu.id = 'git-file-menu';
    menu.className = 'git-repo-menu git-file-menu';
    menu.dataset.gpPath = path;
    if (from) menu.dataset.gpFrom = from;
    menu.innerHTML = renderFileMenu();
    document.body.appendChild(menu);
    const viewportW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 0;
    const viewportH = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 0;
    const menuW = menu.offsetWidth || 220;
    const menuH = menu.offsetHeight || 120;
    const x = viewportW > 0 ? Math.max(8, Math.min(e.clientX || 0, viewportW - menuW - 8)) : Math.max(8, e.clientX || 0);
    const y = viewportH > 0 ? Math.max(8, Math.min(e.clientY || 0, viewportH - menuH - 8)) : Math.max(8, e.clientY || 0);
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
    document.addEventListener('mousedown', onFileMenuOutside, true);
  }

  async function copyTextWithToast(text, okTitle) {
    let ok = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
    }
    if (!ok && typeof document !== 'undefined' && document.body) {
      // 非安全上下文（局域网 http 访问）无 navigator.clipboard 时的降级路径
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        if (typeof ta.select === 'function') ta.select();
        ok = typeof document.execCommand === 'function' && document.execCommand('copy');
        if (typeof ta.remove === 'function') ta.remove();
      } catch { ok = false; }
    }
    window.ClawToast?.show?.({
      id: 'git-file-path-copy',
      status: ok ? 'success' : 'error',
      autoDismiss: 3000,
      title: ok ? okTitle : zh('复制失败', 'Copy failed'),
      description: ok ? text : undefined,
    });
  }

  async function openFileInPanel(relPath) {
    const view = typeof window !== 'undefined' && typeof window.getCurrentSessionViewIdentity === 'function'
      ? window.getCurrentSessionViewIdentity() : null;
    const agentId = String(view?.agentId || '').trim();
    const sessionId = String(view?.sessionId || '').trim();
    if (!agentId || !sessionId) {
      window.ClawToast?.show?.({
        id: 'git-file-open', status: 'error', autoDismiss: 3000,
        title: zh('无法在文件面板中打开文件', 'Cannot open file in Files panel'),
      });
      return;
    }
    const absPath = absoluteFilePath(relPath);
    // 文件面板以会话目录为根：能算出会话内相对路径时用它（与文件树页签同一身份），
    // 仓库根不在会话目录内（会话目录是仓库子目录）时退回绝对路径（read 端点支持）。
    const targetPath = relativeToDir(state.dir, absPath) || absPath;
    try {
      const result = await openPanelRequest({
        type: 'file',
        identity: { agentId, sessionId },
        target: { path: targetPath },
      });
      if (result?.ok === false) console.warn('[GitPanel] open file failed: ' + String(result.reason || ''));
    } catch (e) {
      console.warn('[GitPanel] open file failed: ' + (e?.message || e));
    }
  }

  /**
   * 在文件面板打开 diff 页签。diff 描述交给文件面板/服务端独立取数：
   * dir 是仓库根（仓库内相对路径的基准），commit 缺省 = 工作区对 HEAD，
   * 提供 = 该提交相对父提交；from 是改名前的旧路径（git 识别改名的依据）。
   */
  async function openDiffInPanel(relPath, options = {}) {
    const view = typeof window !== 'undefined' && typeof window.getCurrentSessionViewIdentity === 'function'
      ? window.getCurrentSessionViewIdentity() : null;
    const agentId = String(view?.agentId || '').trim();
    const sessionId = String(view?.sessionId || '').trim();
    if (!agentId || !sessionId) {
      window.ClawToast?.show?.({
        id: 'git-file-diff', status: 'error', autoDismiss: 3000,
        title: zh('无法在文件面板中查看变更', 'Cannot view changes in Files panel'),
      });
      return;
    }
    const normalizedPath = toPosixPath(relPath);
    const diff = { dir: repoRootForPaths(), path: normalizedPath };
    const from = toPosixPath(options.from || '');
    if (from) diff.from = from;
    const commit = String(options.commit || '').trim();
    if (commit) diff.commit = commit;
    try {
      const result = await openPanelRequest({
        type: 'file',
        identity: { agentId, sessionId },
        target: { path: normalizedPath },
        params: { diff },
      });
      if (result?.ok === false) console.warn('[GitPanel] open diff failed: ' + String(result.reason || ''));
    } catch (e) {
      console.warn('[GitPanel] open diff failed: ' + (e?.message || e));
    }
  }

  function onPanelBodyContextMenu(e) {
    const row = e.target.closest && e.target.closest('.git-file');
    if (!row) return;
    const path = row.dataset?.gpPath || '';
    if (!path) return;
    e.preventDefault();
    openFileMenu(e, path, row, row.dataset?.gpFrom || '');
  }

  // 文件菜单项点击（菜单挂在 body 上，面板委托覆盖不到，独立监听）
  function onFileMenuClick(e) {
    const item = e.target.closest && e.target.closest('#git-file-menu [data-gp-file-action]');
    if (!item) return;
    e.preventDefault();
    const menu = item.closest && item.closest('#git-file-menu');
    const path = menu?.dataset?.gpPath || '';
    const action = item.dataset?.gpFileAction || '';
    closeFileMenu();
    if (!path) return;
    if (action === 'view-diff') {
      void openDiffInPanel(path, { from: menu?.dataset?.gpFrom || '' });
    } else if (action === 'open') {
      void openFileInPanel(path);
    } else if (action === 'copy-path') {
      void copyTextWithToast(absoluteFilePath(path), zh('已复制文件路径', 'File path copied'));
    } else if (action === 'copy-relative-path') {
      void copyTextWithToast(path, zh('已复制文件相对路径', 'Relative path copied'));
    }
  }

  // ── 渲染：双区骨架 ────────────────────────────────────────────────

  // ── 渲染缓存（三层：全量 → 分区）─────────────────────────────────
  // 轮询驱动的 renderFeaturePanel（agent 活动期 hooks 签名变化，最高
  // ~3 次/秒）在 git 状态未变时只需返回同一 HTML 串供宿主签名对比——
  // 重复构建 MB 级字符串（2000 文件 + 1000 提交时 ~1.7MB/次）是纯浪费。
  // 分区 memo 让 status 变化轮只重建上区、图形区字符串直接复用。
  //
  // 键策略：大对象（status/graph/branches/repos/展开文件缓存）用 WeakMap
  // 身份 token——它们只在真实数据变化时整体替换；静默刷新每轮都会更换
  // status/branches 身份，因此任何遗漏依赖的陈旧窗口最多一个刷新周期
  // （~5s）自愈。
  const objTokenMap = new WeakMap();
  let objTokenSeq = 0;
  function objToken(v) {
    if (!v || typeof v !== 'object') return String(v);
    let t = objTokenMap.get(v);
    if (t === undefined) { t = ++objTokenSeq; objTokenMap.set(v, t); }
    return String(t);
  }

  /**
   * 上区（更改与暂存）body 内容：消息条 + 两个子分区。buildHtml 与
   * patchChangesZone 共用单一来源，保证定向替换与全量渲染字节一致。
   */
  let changesMemo = { key: '', html: '' };
  function renderChangesBody() {
    const key = [
      objToken(state.status), state.error,
      state.subFold.staged, state.subFold.changes,
      canWriteGit(), currentLanguage, activeFileMenuPath,
    ].join('\u0001');
    if (changesMemo.key === key) return changesMemo.html;
    const status = state.status || { files: [] };
    const { staged, changes } = splitGroups(status.files || []);
    // 能力门控（ADR-0011）：无写能力时组级写动作一并禁用（照能力矩阵既有
    // 形态），只读查看不受影响
    const writable = canWriteGit();
    const html = [
      renderMessage(),
      subSection('staged', zh('暂存的更改', 'Staged Changes'), staged.length,
        renderFilesList(staged, 'staged'),
        staged.length ? '<button class="git-group-action" data-gp-action="unstage-all"' + (writable ? '' : ' disabled') + '>' + esc(zh('全部取消', 'Unstage All')) + '</button>' : '',
        state.subFold.staged),
      subSection('changes', zh('更改', 'Changes'), changes.length,
        renderFilesList(changes, 'changes'),
        changes.length ? '<button class="git-group-action" data-gp-action="stage-all"' + (writable ? '' : ' disabled') + '>' + esc(zh('全部暂存', 'Stage All')) + '</button>' : '',
        state.subFold.changes),
    ].join('');
    changesMemo.key = key;
    changesMemo.html = html;
    return html;
  }

  /**
   * 静默刷新的定向更新：仅 status 内容变化（agent 干活改文件，每几秒一次）
   * 时不做全量 body 替换——大历史上全量替换要重新解析整个图形区
   * （~600KB HTML / 上万节点），是"偶尔卡一下"的来源。只替换上区 body
   * （小 DOM，滚动容器自身保留），并同步宿主签名缓存，使后续轮询
   * renderFeaturePanel 的签名对比视为未变而跳过替换（patchGraphZone 同款
   * 模式）。结构性变化（isRepo 翻转、图形数据/refs 配色变化）仍走全量。
   */
  function patchChangesZone() {
    if (typeof document === 'undefined') return;
    // 面板未挂载或正处于回退视图（非双区布局）：定向替换无从谈起，
    // 全量渲染呈现当前状态
    if (!document.querySelector('.git-panel')) { repaint(); return; }
    // 上区折叠时 body 不在 DOM，无内容可换；同步缓存避免之后的一次
    // 多余全量替换
    if (state.zoneFold.changes) {
      if (typeof syncPanelBodyHtmlCache === 'function') syncPanelBodyHtmlCache();
      return;
    }
    const zone = document.querySelector('.git-zone-body[data-zone-body="changes"]');
    if (!zone) { repaint(); return; }
    // 内容未变跳过 DOM 写入：上区文件行可达数千行（~1MB HTML），无条件
    // 替换会让每轮静默刷新都白付一次全量解析（历史缺陷：status 未变时
    // 仍每 5s 重解析整个文件列表）
    const html = renderChangesBody();
    if (zone.__gpHtml === html) {
      if (typeof syncPanelBodyHtmlCache === 'function') syncPanelBodyHtmlCache();
      return;
    }
    zone.__gpHtml = html;
    zone.innerHTML = html;
    if (typeof syncPanelBodyHtmlCache === 'function') syncPanelBodyHtmlCache();
  }

  function zoneBar(zone, titleHtml, toolsHtml, folded) {
    return [
      '<div class="git-zone-bar" data-gp-zone-bar="' + zone + '">',
      '<span class="git-zone-chev' + (folded ? '' : ' is-open') + '" aria-hidden="true"></span>',
      '<span class="git-zone-title">' + titleHtml + '</span>',
      '<span class="git-zone-tools">' + (toolsHtml || '') + '</span>',
      '</div>',
    ].join('');
  }

  // 面板级空态/加载态卡片：取「交互页面」空态（.gen-ui-empty）同款视觉配方
  // （虚线卡片 + 图标块 + 标题 + 描述）。opts.loading 用旋转环替代图标块，
  // opts.extra 追加卡片内动作按钮（如重试 / 重新扫描）。
  function renderEmpty(title, desc, opts) {
    const o = opts || {};
    return [
      '<div class="git-empty-card">',
      o.loading
        ? '<div class="git-spinner git-empty-spinner" role="status" aria-label="' + esc(title) + '"></div>'
        : '<div class="git-empty-icon" aria-hidden="true">'
          // 图形取自右侧 rail「Source Control」按钮（index.html），currentColor 随图标块着色
          + '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">'
          + '<circle cx="6" cy="6" r="2.6"></circle>'
          + '<circle cx="6" cy="18" r="2.6"></circle>'
          + '<circle cx="18" cy="8" r="2.6"></circle>'
          + '<path d="M6 8.6v6.8"></path>'
          + '<path d="M18 10.6c0 4-4.5 3.4-8 4.5"></path>'
          + '</svg></div>',
      '<div class="git-empty-title">' + esc(title) + '</div>',
      desc ? '<div class="git-empty-desc">' + esc(desc) + '</div>' : '',
      o.extra || '',
      '</div>',
    ].join('');
  }

  /**
   * 会话目录非仓库且尚无选中仓库时的过渡视图：扫描中 / 扫描失败（可重试）/
   * 无仓库（空态文案）。扫出仓库后 pickInitialRepo 直接进入仓库视图，
   * 不再有中间列表页。
   */
  function renderRepoFallback() {
    if (state.reposLoading) {
      return renderEmpty(zh('正在扫描子目录仓库', 'Scanning subdirectories for repositories'));
    }
    if (state.reposError) {
      return renderEmpty(state.reposError, null, {
        extra: '<button class="git-zone-btn" data-gp-action="rediscover">' + esc(zh('重试', 'Retry')) + '</button>',
      });
    }
    const usable = (state.repos || []).filter((r) => !state.rejectedRoots.has(r.root));
    if (!usable.length && (state.repos || []).length) {
      return renderEmpty(
        zh('子目录仓库不可用', 'Subdirectory repositories unavailable'),
        zh('发现的子目录仓库均无法读取（可能已损坏），可尝试重新扫描。', 'The discovered subdirectory repositories cannot be read (possibly corrupted). Try rescanning.'),
        {
          extra: '<button class="git-zone-btn" data-gp-action="rediscover">' + esc(zh('重新扫描', 'Rescan')) + '</button>',
        }
      );
    }
    return renderEmpty(
      zh('不是 git 仓库', 'Not a git repository'),
      zh('当前会话目录未纳入 git 管理，其下也未发现子目录仓库。', 'The current session directory is not under git, and no repository was found in its subdirectories.')
    );
  }

  function buildHtml() {
    if (!state.dir) {
      return renderEmpty(
        zh('当前会话未绑定项目目录', 'Current session has no project directory'),
        zh('打开一个绑定了项目目录的会话后，这里会显示它的 git 状态。', 'Open a session bound to a project directory to see its git status here.')
      );
    }
    if (!state.isRepo && !state.activeRepoRoot) {
      return renderRepoFallback();
    }
    if (!state.status && !state.error) {
      return renderEmpty(zh('正在读取 Git 状态', 'Loading Git status'), null, { loading: true });
    }

    // 能力门控（ADR-0011）：无写能力时组级写动作一并禁用（照能力矩阵既有
    // 形态），只读查看不受影响——上区内容经 renderChangesBody() 内部门控

    // ── 上区：更改与暂存 ──
    // 查看子仓库时，标题后跟仓库切换下拉（多仓库场景的位置指示与切换入口）
    const refreshBtn = '<button class="git-zone-btn' + (state.loading ? ' is-loading' : '') + '" data-gp-action="refresh" title="'
      + esc(zh('刷新', 'Refresh')) + '" ' + (state.loading || state.busy ? 'disabled' : '') + '>&#8635;</button>';
    const changesTools = renderRepoTrigger() + refreshBtn;
    const changesTitle = esc(zh('更改与暂存', 'Changes'));

    const changesBodyHtml = renderChangesBody();

    // ── 下区：图形 ──
    const graphTools = renderBranchTrigger()
      + '<button class="git-zone-btn' + (state.loading ? ' is-loading' : '') + '" data-gp-action="refresh" title="'
        + esc(zh('刷新', 'Refresh')) + '" ' + (state.loading || state.busy ? 'disabled' : '') + '>&#8635;</button>';

    const topFolded = state.zoneFold.changes;
    const graphFolded = state.zoneFold.graph;

    return [
      '<div class="git-panel" style="' + (state.topH ? '--git-top-h:' + state.topH + 'px' : '') + '">',
      '<section class="git-zone' + (topFolded ? ' is-folded' : '') + '" data-zone="changes">',
      zoneBar('changes', changesTitle, changesTools, topFolded),
      topFolded ? '' : '<div class="git-zone-body" data-zone-body="changes">' + changesBodyHtml + '</div>',
      '</section>',
      topFolded || graphFolded ? '' : '<div class="git-splitter" data-gp-splitter title="' + esc(zh('拖拽调整高度', 'Drag to resize')) + '"></div>',
      '<section class="git-zone' + (graphFolded ? ' is-folded' : '') + '" data-zone="graph">',
      zoneBar('graph', esc(zh('图形', 'Graph')), graphTools, graphFolded),
      graphFolded ? '' : '<div class="git-zone-body git-graph-scroll" data-zone-body="graph">' + renderGraphBody() + '</div>',
      '</section>',
      '</div>',
    ].join('');
  }

  // ── 滚动位置保持（repaint 重建 DOM 后恢复各区滚动）────────────────

  function captureScroll() {
    const c = document.querySelector('.git-zone-body[data-zone-body="changes"]');
    const g = document.querySelector('.git-zone-body[data-zone-body="graph"]');
    if (c) state.changesScroll = c.scrollTop;
    if (g) state.graphScroll = g.scrollTop;
  }

  function restoreScroll() {
    requestAnimationFrame(() => {
      const c = document.querySelector('.git-zone-body[data-zone-body="changes"]');
      const g = document.querySelector('.git-zone-body[data-zone-body="graph"]');
      if (c) c.scrollTop = state.changesScroll || 0;
      if (g) g.scrollTop = state.graphScroll || 0;
    });
  }

  // 全量 HTML memo：命中时零构建零分配地返回同一字符串，宿主签名对比
  // 视为未变而跳过 DOM 替换。键覆盖 buildHtml 的全部输入（骨架字段 +
  // 大对象身份 token）；分区 memo 未覆盖的骨架字段在此兜底。
  let htmlMemo = { key: '', html: '' };
  function buildHtmlCached() {
    const expandedFiles = state.expandedCommit ? state.commitFiles[state.expandedCommit] : null;
    const key = [
      state.dir, state.agentId, state.isRepo, state.activeRepoRoot,
      state.loading, state.busy, state.error,
      state.errors.status || '', state.errors.graph || '', state.errors.branches || '',
      state.zoneFold.changes, state.zoneFold.graph, state.subFold.staged, state.subFold.changes,
      state.topH, state.branch, state.expandedCommit,
      objToken(state.status), objToken(state.graph), objToken(state.aheadHashes),
      objToken(state.branches), objToken(state.repos), objToken(expandedFiles || null),
      state.reposLoading, state.reposError, state.rejectedRoots.size,
      currentLanguage, canWriteGit(), activeFileMenuPath,
    ].join('\u0001');
    if (htmlMemo.key === key) return htmlMemo.html;
    const html = buildHtml();
    htmlMemo.key = key;
    htmlMemo.html = html;
    return html;
  }

  function render() {
    captureScroll();
    watchDir();
    // 首次切入时会话数据可能未就绪：启动带退避的目录就绪轮询
    if (!state.dir || (!state.status && !state.loading && !state.error)) {
      ensureLoaded(0);
    }
    const html = buildHtmlCached();
    restoreScroll();
    return html;
  }

  // ── 操作 ─────────────────────────────────────────────────────────

  async function runAction(fn) {
    if (state.busy) return;
    // 能力门控兜底（ADR-0011）：无写能力时写操作在提交前拦截，显式报错
    // 不静默；主渲染门控在按钮 disabled（renderFileRow / stage-all /
    // unstage-all）。
    if (!canWriteGit()) {
      state.error = zh('远程连接未启用写能力，无法执行该操作', 'Remote connection has no write capability; operation is disabled');
      repaint();
      return;
    }
    state.busy = true;
    repaint();
    try {
      await fn();
    } catch (e) {
      state.error = String(e?.message || e || 'operation failed');
    } finally {
      state.busy = false;
      repaint();
    }
  }

  async function doStage(files) {
    await runAction(async () => {
      await api('stage', files ? { dir: activeDir(), files } : { dir: activeDir() });
      await loadAll();
    });
  }

  async function doUnstage(files) {
    await runAction(async () => {
      await api('unstage', files ? { dir: activeDir(), files } : { dir: activeDir() });
      await loadAll();
    });
  }

  async function doDiscard(path) {
    const confirmed = window.confirm(
      zh('丢弃「' + path + '」的改动？\n\n此操作不可恢复。', 'Discard changes to "' + path + '"?\n\nThis cannot be undone.')
    );
    if (!confirmed) return;
    await runAction(async () => {
      await api('discard', { dir: activeDir(), files: [path] });
      await loadAll();
    });
  }

  function toggleCommit(hash, row) {
    const expanding = state.expandedCommit !== hash;
    state.expandedCommit = expanding ? hash : '';
    // 点击提交行（展开或折叠）后悬浮卡关闭，且指针离开该条目区域之前不再悬停
    // 打开——光标必须移出再进来才会重新计时（见 commitHoverMute）。指针此刻停在
    // 该行上才需要抑制；指针在别处时（键盘操作）下一次移入本身就是重新进入，
    // 照常计时。
    closeCommitHover();
    if (row && typeof row.matches === 'function' && row.matches(':hover')) muteCommitHover(hash);
    if (expanding) ensureCommitFiles(hash);
    repaint();
  }

  // ── 分隔条拖拽（上下区高度调节）───────────────────────────────────

  function onSplitterDown(e) {
    const splitter = e.target.closest('[data-gp-splitter]');
    if (!splitter) return;
    const panel = document.querySelector('.git-panel');
    if (!panel) return;
    e.preventDefault();
    const rect = panel.getBoundingClientRect();
    const minY = 140;
    const maxY = Math.max(minY + 100, rect.height - 160);
    function move(ev) {
      const h = Math.max(minY, Math.min(maxY, ev.clientY - rect.top));
      state.topH = Math.round(h);
      panel.style.setProperty('--git-top-h', state.topH + 'px');
    }
    function up() {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      saveLayout();
    }
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  // ── 事件委托（对齐 todo-plan.js 的 featurePanelBody 模式）────────
  // 常驻监听统一在 mount(host) 挂载并经 host.effect 登记卸载（ADR-0044 P4）。

  // 图形区滚动到底自动加载更早提交（无限滚动）。scroll 不冒泡，用捕获阶段
  // 委托；面板 DOM 每次 repaint 重建，监听必须挂在宿主上而非滚动容器。
  // "还有更早内容"的判定与历史行为一致：返回条数达到 limit 上限才可能
  // 有更多（少于 limit = 已到仓库底部）。
  function onGraphScroll(e) {
    const el = e.target;
    if (!el.classList || !el.classList.contains('git-graph-scroll')) return;
    if (loadingMore || state.loading || state.busy) return;
    if (!state.graph.length || state.graph.length < state.graphLimit) return;
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 120) return;
    doLoadMore();
  }

  // ── 滚动加载：原地追加，不打断滚轮 ───────────────────────────────
  // 追加更早提交不走 repaint 全量重建——面板 DOM 整体替换会打断进行中的
  // 滚轮滚动（动量随旧 DOM 一起丢失，表现为"加载后必须重新滚动"）。这里
  // 只拉 graph 端点，成功后原地替换图形区内容（滚动容器本身不动），并同步
  // 宿主的 HTML 签名缓存，使下一次 repaint 的签名对比视为未变而跳过替换。
  let loadingMore = false;
  async function doLoadMore() {
    if (loadingMore || state.loading || state.busy) return;
    if (!state.graph.length || state.graph.length < state.graphLimit) return;
    const view = activeDir();
    const seq = loadSeq; // 期间发起 loadAll（手动刷新/写操作）则本次响应作废
    loadingMore = true;
    state.graphLimit += 120;
    try {
      const data = await api('graph', { dir: view, limit: state.graphLimit, branch: state.branch });
      if (seq !== loadSeq || activeDir() !== view) return;
      if (Array.isArray(data?.commits)) {
        state.graph = data.commits;
        state.aheadHashes = Array.isArray(data.aheadHashes) ? data.aheadHashes : [];
        delete state.errors.graph;
      }
      patchGraphZone();
    } catch (e) {
      // 失败可见（图形区内提示），不留静默；自愈走 silentRefresh 的
      // errors.graph 粘滞重拉路径，无需滚动重试
      state.errors.graph = String(e?.message || e || 'graph failed');
      patchGraphZone();
    } finally {
      loadingMore = false;
    }
  }

  /** 原地替换图形区内容：滚动容器不重建，滚轮动量保持。 */
  function patchGraphZone() {
    const zone = document.querySelector('.git-zone-body[data-zone-body="graph"]');
    if (!zone) return; // 面板已切走/折叠：state 已更新，下次全量渲染自然呈现
    zone.innerHTML = renderGraphBody();
    if (typeof syncPanelBodyHtmlCache === 'function') syncPanelBodyHtmlCache();
  }

  function onCommitRowKeydown(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const commitFile = e.target.closest?.('.git-commit-file');
    if (commitFile) {
      e.preventDefault();
      void openDiffInPanel(commitFile.dataset.gpCommitFile || '', {
        commit: commitFile.dataset.gpCommitHash || '',
        from: commitFile.dataset.gpCommitFrom || '',
      });
      return;
    }
    const row = e.target.closest?.('[data-gp-commit]');
    if (!row || e.target.closest?.('[data-gp-copy-hash]')) return;
    e.preventDefault();
    toggleCommit(row.dataset.gpCommit || '', row);
  }

  function onPanelBodyClick(e) {
    // 分区头折叠（自管状态，不经原生 details）
    const subHead = e.target.closest('.git-sub-head');
    if (subHead && !e.target.closest('button')) {
      const key = subHead.closest('[data-gp-sub]')?.dataset.gpSub || '';
      if (key in state.subFold) {
        state.subFold[key] = !state.subFold[key];
        saveLayout();
        repaint();
      }
      return;
    }
    // 大区标题栏折叠（点工具按钮/选择器除外）
    const zoneBarEl = e.target.closest('[data-gp-zone-bar]');
    if (zoneBarEl && !e.target.closest('button, select')) {
      const zone = zoneBarEl.dataset.gpZoneBar || '';
      if (zone in state.zoneFold) {
        state.zoneFold[zone] = !state.zoneFold[zone];
        saveLayout();
        repaint();
      }
      return;
    }

    const btn = e.target.closest('[data-gp-action]');
    if (!btn) {
      // 提交文件清单行：点击直接查看该提交中此文件的差异（不触发提交行折叠）
      const commitFile = e.target.closest('.git-commit-file');
      if (commitFile) {
        e.preventDefault();
        void openDiffInPanel(commitFile.dataset.gpCommitFile || '', {
          commit: commitFile.dataset.gpCommitHash || '',
          from: commitFile.dataset.gpCommitFrom || '',
        });
        return;
      }
      const commitRow = e.target.closest('[data-gp-commit]');
      if (commitRow && !e.target.closest('.git-commit-files')) {
        e.preventDefault();
        toggleCommit(commitRow.dataset.gpCommit || '', commitRow);
      }
      return;
    }
    const action = btn.dataset.gpAction || '';
    const file = btn.dataset.gpFile || '';
    if (action === 'refresh') {
      state.error = '';
      loadAll();
    } else if (action === 'stage') {
      doStage([file]);
    } else if (action === 'stage-all') {
      doStage(null);
    } else if (action === 'unstage') {
      doUnstage([file]);
    } else if (action === 'unstage-all') {
      doUnstage(null);
    } else if (action === 'discard') {
      doDiscard(file);
    } else if (action === 'branch-menu') {
      toggleBranchMenu(e);
    } else if (action === 'repo-menu') {
      toggleRepoMenu(e);
    } else if (action === 'rediscover') {
      state.rejectedRoots.clear(); // 用户显式重扫：清否决记忆，坏仓库给重试机会
      discoverRepos(true);
    }
  }

  // 分支弹层菜单项点击（菜单挂在 body 上，面板委托覆盖不到，独立监听）
  function onBranchMenuClick(e) {
    const item = e.target.closest('#git-branch-menu [data-gp-branch]');
    if (!item) return;
    e.preventDefault();
    state.branch = item.dataset.gpBranch || '';
    state.graphLimit = 120;
    state.graphScroll = 0;
    state.expandedCommit = '';
    closeBranchMenu();
    loadAll();
  }

  // 仓库弹层菜单项点击（同上，body 级独立监听）；主动选择写回默认仓库偏好
  function onRepoMenuClick(e) {
    const item = e.target.closest('#git-repo-menu [data-gp-root]');
    if (!item) return;
    e.preventDefault();
    const root = item.dataset.gpRoot || '';
    closeRepoMenu();
    if (root) selectRepo(root, { persist: true });
  }

  // 面板打开时刷新当前会话目录的仓库状态（生命周期经注册表元数据分发，
  // ADR-0044 P2；与命名导出的 onOpen 共用同一函数引用）。
  function onOpen() {
    ensureLoaded(0);
    startAutoRefresh();
    if (state.dir && !state.loading) loadAll();
  }

  // 插件挂载：常驻监听集中登记（ADR-0044 P4，host.effect 保障卸载即净）。
  function mountPanel(host) {
    featurePanelBody.addEventListener('mousedown', onSplitterDown);
    featurePanelBody.addEventListener('scroll', onGraphScroll, true);
    featurePanelBody.addEventListener('click', onPanelBodyClick);
    featurePanelBody.addEventListener('keydown', onCommitRowKeydown);
    featurePanelBody.addEventListener('pointerover', onCommitHoverIn);
    featurePanelBody.addEventListener('pointermove', onCommitRowPointerMove);
    featurePanelBody.addEventListener('pointerout', onCommitHoverOut);
    featurePanelBody.addEventListener('focusin', onCommitHoverIn);
    featurePanelBody.addEventListener('focusout', onCommitHoverOut);
    featurePanelBody.addEventListener('contextmenu', onPanelBodyContextMenu);
    document.body.addEventListener('click', onBranchMenuClick);
    document.body.addEventListener('click', onRepoMenuClick);
    document.body.addEventListener('click', onFileMenuClick);
    host.effect(() => {
      featurePanelBody.removeEventListener('mousedown', onSplitterDown);
      featurePanelBody.removeEventListener('scroll', onGraphScroll, true);
      featurePanelBody.removeEventListener('click', onPanelBodyClick);
      featurePanelBody.removeEventListener('keydown', onCommitRowKeydown);
      featurePanelBody.removeEventListener('pointerover', onCommitHoverIn);
      featurePanelBody.removeEventListener('pointermove', onCommitRowPointerMove);
      featurePanelBody.removeEventListener('pointerout', onCommitHoverOut);
      featurePanelBody.removeEventListener('focusin', onCommitHoverIn);
      featurePanelBody.removeEventListener('focusout', onCommitHoverOut);
      featurePanelBody.removeEventListener('contextmenu', onPanelBodyContextMenu);
      closeCommitHover();
      endCommitHoverMute();
      commitHoverAnchor = null;
      closeFileMenu();
      document.body.removeEventListener('click', onBranchMenuClick);
      document.body.removeEventListener('click', onRepoMenuClick);
      document.body.removeEventListener('click', onFileMenuClick);
    });
  }

// 命名导出：测试与宿主侧诊断入口（原 window.GitPanel 的公共面）。
export { render, onOpen, refresh };

// 面板插件声明（ADR-0044 P4）：宿主经 panel-plugins 清单懒装载，mount 时
// 挂常驻监听（host.effect 登记卸载），生命周期经注册表元数据分发。
export default {
  // id 必须与清单（panel-plugins.js）声明的 pluginId 一致：宿主 activatePlugin
  // 以 mod.id 作为注册项 owner，装载落定回调按 owner === pluginId 匹配后才会
  // 重渲染——不一致时首开永远卡在 loading 占位（历史事故，测试钉住该契约）。
  id: 'panel-git',
  // 惰性引用：金样本沙箱只执行声明块，mountPanel 定义在块外（与 onOpen 同款约束）
  mount(host) { return mountPanel(host); },
  panels: {
    git: {
      when: { surfaces: ['chat'] },
      title: () => currentLanguage === 'zh' ? '源代码管理' : 'Source Control',
      label: { zh: '源代码管理', en: 'Source Control' },
      description: { zh: 'Git 状态与操作', en: 'Git status and actions' },
      // 全幅面板（容器无留白契约）：上下双区自带 --git-edge 边距体系，不吃内容层 padding
      fullBleed: true,
      render: () => render(),
      // 惰性引用：金样本沙箱只执行声明块，onOpen 定义在块外（与 render 同款约束）
      onOpen: () => onOpen(),
      icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <circle cx="6" cy="6" r="2.6"></circle> <circle cx="6" cy="18" r="2.6"></circle> <circle cx="18" cy="8" r="2.6"></circle> <path d="M6 8.6v6.8"></path> <path d="M18 10.6c0 4-4.5 3.4-8 4.5"></path> </svg>',
      order: 30,
    },
  },
};
