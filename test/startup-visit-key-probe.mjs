/**
 * 新建对话 / 冷启动后的「对话身份键」时序回归探针。
 *
 * 真实 Chromium 加载生产 public/ 与真实模块图，只把网络对端换成本地夹具。
 * 夹具按真实路由的 wire 形状应答，并用闸门固定并发读的先后：
 *   - GET /protoclaw/threads：全量线程聚合（真实服务上是重端点），发出后不等待
 *   - GET /protoclaw/runtime_status：轻量就绪探测，就绪即触发 switchAgent
 *   - GET /protoclaw/threads/<id>/presentation：线程级对话的呈现读，直接绑定运行时
 * switchAgent 给对话定键时读线程索引；索引里还没有该线程时，同一个对话会从
 * `thread:<id>` 被重新定成 `host:<app>|session:<id>`，而引用桶与输入草稿都按这个键分槽。
 *
 * 四条不变量（对应用户可见后果）：
 *   I1 启动落定后，打开的对话用的键 = 切走再切回时用的键
 *   I2 拖到「本对话左栏条目」的引用立即显示
 *   I3 拖到输入框的引用在切走再切回后仍显示
 *   I4 输入的草稿在切走再切回后仍在
 *
 * 进入对话的两种方式：A–E 新建对话（创建响应不带运行时条目，走延迟的二次导航）；
 * F 冷启动时恢复上次打开的对话；G 页面刚加载就点击侧栏里已在运行的对话。
 *
 * 用法：
 *   node test/startup-visit-key-probe.mjs             全部场景；任一不变量失败 exit 1
 *   node test/startup-visit-key-probe.mjs --case=B    只跑标签以 B 开头的场景
 *   node test/startup-visit-key-probe.mjs --verbose   附带键时间线、选择调用栈与网络时序
 * 对端使用本地夹具，不访问正在运行的 Claw，也不读用户数据。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { createHomeDashboardResponses } from './claw-home-dashboard-mocks.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const PH_METADATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'prebuilt-agents/official/programming-helper/metadata.json'), 'utf8'));
const VERBOSE = process.argv.includes('--verbose');

const VENDOR_MOUNTS = {
  '/vendor/marked/lib': 'marked/lib',
  '/vendor/hljs': '@highlightjs/cdn-assets',
  '/vendor/github-markdown-css': 'github-markdown-css',
  '/vendor/katex/dist': 'katex/dist',
  '/vendor/diff2html/bundles': 'diff2html/bundles',
};
const MIME = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

const HOST_ID = 'programming-helper';
const STORAGE_KEY = 'claw:conversationTarget';
const OLD = { runtime: 'rt-b', session: 's-old', thread: 'wt-old', title: 'Other conversation' };
const NEW = { runtime: 'rt-new', session: 's-new', thread: 'wt-new', title: 'New conversation' };
const SESSION_REF_MIME = 'application/x-claw-session-ref';
const FILE_REF_MIME = 'application/x-claw-file-ref';
const DRAFT = 'draft typed right after startup';

function sendJson(res, body, status = 200) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function serveFile(res, file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
  return true;
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
  });
}

/**
 * 网络夹具。ordering 固定并发读的先后：
 *   'threads-last'  线程列表读被扣住，直到探针确认 runtime 切换完成后才放行
 *   'threads-first' 就绪探测被扣住，直到创建后那次线程列表读已应答才放行（对照）
 * presentationLast=true 时，新线程的呈现读同样被扣到 runtime 切换完成之后。
 * holdFromBoot=true 时（冷启动场景），页面启动后的第一次线程列表读就被扣住。
 */
function createFixture(ordering, { presentationLast = false, holdFromBoot = false } = {}) {
  const f = {
    created: false, ordering, posts: [], unhandled: [],
    holdThreads: ordering === 'threads-last' ? [] : null,
    holdFromBoot,
    holdPresentation: presentationLast ? [] : null,
    threadsSentAfterCreate: false,
  };
  let markThreadsLanded = () => {};
  f.threadsLanded = new Promise((resolve) => { markThreadsLanded = resolve; });
  const host = () => ({
    id: HOST_ID, name: '编程小助手', source: 'prebuilt', kind: PH_METADATA.kind, ui: PH_METADATA.ui,
    threadHost: true, status: 'stopped', connected: false, parent_id: null,
    runtime_session_id: null, defaultAgentId: 'main', agents: [{ id: 'main', displayName: '编程小助手' }],
    workspace_sessions: { activeSessionId: null, sessions: [] },
    workspace_state: { forms: {}, openDirectory: '', updatedAt: null }, workspace_data: {},
    active_workspace_session_id: null, active_workspace_session_title: null,
    active_workspace_agent_name: null, active_workspace_display_name: null, active_workspace_session_dir: '',
    modelPresets: [], sidebar_threads: threads(), sidebarSessionsPolicy: 'visible', sessionOps: true,
    message_count: 0, pending_input_count: 0, connection_info: null, pid: null, created_at: null,
  });
  const entry = (c) => ({
    id: c.runtime, source: 'child', parent_id: HOST_ID, runtime_session_id: c.runtime, input_accepted: true,
    connected: true, status: 'running', active_workspace_session_id: c.session,
    active_workspace_session_title: c.title, name: c.title, message_count: 0, pid: 5321,
    workspace_sessions: { activeSessionId: c.session, sessions: [{ id: c.session, workspaceAgentId: 'main', title: c.title }] },
  });
  const thread = (c) => ({
    agentId: HOST_ID, threadId: c.thread, status: 'open', revision: 1,
    headSessionId: c.session, sessionIds: [c.session], headViewerAgentId: c.runtime,
  });
  const session = () => ({
    id: NEW.session, workspaceAgentId: 'main', title: NEW.title, message_count: 0,
    updated_at: '2026-12-11T03:00:00.000Z', createdAt: '2026-12-11T03:00:00.000Z', openDirectory: '',
  });
  const threads = () => [thread(OLD), ...(f.created ? [thread(NEW)] : [])];

  // 放行某类被扣住的读：清空队列（之后的同类读直接应答），延迟 60ms 让页面先处理完前一步。
  const release = (name) => {
    const waiters = f[name] || [];
    f[name] = null;
    for (const resolve of waiters) setTimeout(resolve, 60);
  };
  f.releaseThreads = () => release('holdThreads');
  f.releasePresentation = () => release('holdPresentation');

  f.respond = async ({ req, res, url, send }) => {
    const p = url.pathname;
    const m = req.method;
    if (p === '/protoclaw/get_connected_agents') {
      send([host(), entry(OLD), ...(f.created ? [entry(NEW)] : [])]);
      return true;
    }
    if (p === '/api/agents') {
      send({ agents: [
        { id: OLD.runtime, name: OLD.title, connected: true, messageCount: 0, pid: 5321 },
        ...(f.created ? [{ id: NEW.runtime, name: NEW.title, connected: true, messageCount: 0, pid: 6321 }] : []),
      ] });
      return true;
    }
    if (p === '/protoclaw/agent_detail') { send({ ok: true, agent: host() }); return true; }
    if (p === '/protoclaw/prebuilt_sessions' && m === 'POST') {
      const body = await readBody(req);
      f.posts.push({ at: Date.now(), path: p, body });
      f.created = true;
      send({
        protocolVersion: 2, operationId: body.operationId || 'op-create', revision: 2,
        threadId: NEW.thread, // 与真实路由同序：threadId 在 session 全量对象之前
        session: session(),
        sessionDelta: { revision: 2, activeSessionId: NEW.session, upsert: [session()], remove: [] },
        status: { selectedSessionId: NEW.session }, targetSessionId: NEW.session, targetStatus: 'running',
        agent: null, // 真实创建响应不带 runtime 条目
      });
      return true;
    }
    if (p === '/protoclaw/prebuilt_sessions' && m === 'GET') {
      send({ ok: true, sessions: f.created ? [session()] : [], activeSessionId: null,
        sessionTotal: f.created ? 1 : 0, mainTotal: f.created ? 1 : 0, archivedTotal: 0, revision: 2 });
      return true;
    }
    if (p === '/protoclaw/threads' && m === 'GET') {
      if (f.holdThreads && (f.created || f.holdFromBoot)) { await new Promise((resolve) => { f.holdThreads.push(resolve); }); }
      send({ ok: true, threads: threads() });
      if (f.created && !f.threadsSentAfterCreate) {
        f.threadsSentAfterCreate = true;
        setTimeout(markThreadsLanded, 80);
      }
      return true;
    }
    if (p === '/protoclaw/runtime_status' && m === 'GET') {
      const sid = url.searchParams.get('sessionId');
      const c = sid === NEW.session ? NEW : sid === OLD.session ? OLD : null;
      if (c === NEW && f.ordering === 'threads-first') await f.threadsLanded;
      if (c && (c !== NEW || f.created)) {
        send({ operationId: url.searchParams.get('operationId'), agentId: HOST_ID, sessionId: sid,
          lifecycle: 'ready', ready: true, viewerConnected: true, status: { selectedSessionId: sid },
          agent: { ...entry(c), connection_info: 'viewer://127.0.0.1:2026' } });
      } else send({ ready: false, lifecycle: 'missing' });
      return true;
    }
    if (p.startsWith('/protoclaw/threads/') && p.endsWith('/presentation') && m === 'GET') {
      const id = p.split('/')[3];
      const c = [OLD, NEW].find((item) => item.thread === id);
      if (c === NEW && f.created && f.holdPresentation) { await new Promise((resolve) => { f.holdPresentation.push(resolve); }); }
      send({ ok: true, thread: c ? thread(c) : null });
      return true;
    }
    if (p.startsWith('/protoclaw/threads/') && p.endsWith('/input') && m === 'POST') {
      await readBody(req);
      send({ ok: true, deliveryAttempt: { delivered: 0 } });
      return true;
    }
    if (p === '/protoclaw/prebuilt_sessions/activate' && m === 'POST') {
      const body = await readBody(req);
      f.posts.push({ at: Date.now(), path: p, body });
      const c = body.sessionId === NEW.session ? NEW : OLD;
      send({ protocolVersion: 2, operationId: body.operationId || 'op-activate', revision: 2, threadId: c.thread,
        session: { id: c.session, workspaceAgentId: 'main', title: c.title },
        sessionDelta: { revision: 2, activeSessionId: c.session, upsert: [], remove: [] },
        targetSessionId: c.session, agent: entry(c), target: { threadId: c.thread, sessionId: c.session } });
      return true;
    }
    if (p === '/protoclaw/prebuilt_sessions/session_messages' && m === 'GET') {
      const sid = url.searchParams.get('sessionId');
      send({ agentId: HOST_ID, sessionId: sid, snapshotAvailable: true, messages: [], timestamps: [] });
      return true;
    }
    const runtime = p.match(/^\/api\/agents\/([^/]+)\/([^/]+)$/);
    if (runtime) {
      const [, runtimeId, endpoint] = runtime;
      if (![OLD.runtime, ...(f.created ? [NEW.runtime] : [])].includes(runtimeId)) { send({ error: 'unknown runtime' }, 404); return true; }
      if (endpoint === 'message-sync') {
        const version = `fixture-${runtimeId}.1`;
        send(url.searchParams.get('from') === version
          ? { messageSync: { kind: 'unchanged', version } }
          : { messageSync: { kind: 'snapshot', version }, messages: [], timestamps: [] });
      } else if (endpoint === 'tools' || endpoint === 'input-requests' || endpoint === 'queued-inputs') send([]);
      else if (endpoint === 'notification') send({ ok: true });
      else if (endpoint === 'connection') send({ ok: true, connected: true });
      else send({});
      return true;
    }
    return false;
  };
  return f;
}

function createMockServer(fixture) {
  const homeDashboard = createHomeDashboardResponses({ sessions: [], activeSessionId: null });
  const sendSse = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': connected\n\n');
  };
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const send = (body, status) => sendJson(res, body, status);
    try {
      if (await fixture.respond({ req, res, url, send })) return;
      if (p === '/' || p === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        res.end(INDEX_HTML);
        return;
      }
      if (p === '/protoclaw/auth/status') return sendJson(res, { enabled: false, configured: false, authenticated: true });
      if (p === '/api/templates/feature') return sendJson(res, {});
      if (p === '/protoclaw/workspace_settings/sidebar_layout') return sendJson(res, { ok: true });
      if (p === '/protoclaw/remote_catalog') return sendJson(res, { ok: true, sections: [] });
      if (p === '/protoclaw/ph_project/projects') return sendJson(res, { projects: [] });
      if (homeDashboard({ pathname: p, method: req.method, url, sendJson: (body) => sendJson(res, body) })) return;
      if (p === '/protoclaw/app_info') return sendJson(res, { ok: true, version: '9.9.9-probe', frameworkVersion: '9.9.9-probe', links: [] });
      if (p === '/api/mcp-info') return sendJson(res, { ok: true, servers: [] });
      if (p === '/api/feature-ui/declarations') return sendJson(res, { ok: true, declarations: [] });
      if (p === '/api/feature-ui/ui-prefs') return sendJson(res, { ok: true, prefs: {} });
      if (p === '/api/feature-ui/layout') {
        if (req.method === 'PUT') await readBody(req);
        return sendJson(res, { ok: true, layout: {} });
      }
      if (p === '/protoclaw/model_config') return sendJson(res, { presets: [] });
      if (p === '/protoclaw/model_connections' || p === '/protoclaw/speech_model_config') return sendJson(res, {});
      if (p === '/protoclaw/choice_alerts') return sendJson(res, { ok: true, alerts: [] });
      if (p === '/protoclaw/feature-comms/channels') return sendJson(res, { ok: true, channels: [] });
      if (p === '/protoclaw/feature-comms/request') return sendJson(res, { ok: true, requestType: 'unknown', payload: {} });
      if (p === '/protoclaw/feature-comms/stream' || p === '/protoclaw/events') return sendSse(res);
      if (/^\/protoclaw\/agents\/[^/]+\/ui-surfaces$/.test(p)) return sendJson(res, { ok: true, revision: 1, surfaces: [] });
      if (p === '/protoclaw/commands') return sendJson(res, { ok: true, commands: [] });
      if (p === '/protoclaw/im_workspace_bundle') return sendJson(res, { workspaceConfig: { lines: [] } });
      if (p === '/protoclaw/startup-report' || p === '/protoclaw/sidebar_diagnostics/events') {
        if (req.method === 'POST') await readBody(req);
        return sendJson(res, { ok: true });
      }
      for (const [prefix, packagePath] of Object.entries(VENDOR_MOUNTS)) {
        if (!p.startsWith(`${prefix}/`)) continue;
        if (serveFile(res, path.join(ROOT, 'node_modules', packagePath, p.slice(prefix.length + 1)))) return;
      }
      if (serveFile(res, path.join(PUBLIC, p))) return;
      fixture.unhandled.push(`${req.method} ${req.url}`);
      sendJson(res, { error: 'not mocked', path: p }, 404);
    } catch (error) {
      sendJson(res, { error: String(error?.message || error) }, 500);
    }
  });
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 页面脚本启动前注入的记录器（冷启动场景的启动导航也必须被覆盖）。
 * - 每次对话选择都会把目标写进 sessionStorage：包一层记下调用栈，定位是哪处代码定的键
 * - 每 4ms 采样打开的对话与当前运行时，记录变化
 * - boot=true：预置「上次打开的对话」（线程级目标）与上次聚焦的运行时，模拟带着对话冷启动
 */
function probeInit({ boot, target }) {
  const probe = (window.__probe = { events: [], last: '' });
  const events = probe.events;
  const now = () => Math.round(performance.now());
  const open = () => { try { return JSON.parse(window.sessionStorage.getItem('claw:conversationTarget')); } catch { return null; } };
  const snap = () => [
    open() ? `visit=${open().kind}:${window.SessionReference?.activeKey?.()}` : 'visit=-',
    `rt=${window.readCurrentSessionViewState?.()?.runtimeId ?? ''}`,
  ].join(' ');
  const tick = () => {
    const current = snap();
    if (current !== probe.last) { probe.last = current; events.push(`${now()} ${current}`); }
    if (!probe.stop) setTimeout(tick, 4);
  };
  const storage = window.sessionStorage;
  const rawSet = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    if (key === 'claw:conversationTarget') {
      const stack = String(new Error().stack).split('\n').slice(2, 9)
        .map((line) => line.trim().replace(/^at\s+/, '').replace(/https?:\/\/[^/]+/, '').replace(/\?[^:)]*/, ''))
        .filter((line) => !line.includes('conversation-visit.js') && !line.includes('probeInit'))
        .slice(0, 4).join(' <- ');
      events.push(`${now()} SELECT ${value} @ ${stack}`);
    }
    return rawSet(key, value);
  };
  window.addEventListener('claw:session-view-changed', () => { events.push(`${now()} session-view-changed`); });
  if (boot) {
    rawSet('claw:conversationTarget', JSON.stringify({ kind: 'thread', agentId: 'programming-helper', threadId: target.thread, sessionId: target.session }));
    try { localStorage.setItem('claw:lastFocusedRuntimeId', target.runtime); } catch { /* storage unavailable */ }
  }
  tick();
}

/** 二次导航经 window.switchAgent 进入 ESM 事务；记录入参与调用前后的运行时/键/返回值。 */
function armSwitchAgentLog() {
  const state = window.__probe;
  const rawSwitch = window.switchAgent;
  if (typeof rawSwitch !== 'function') return;
  window.switchAgent = function (id, options) {
    const rt = () => window.readCurrentSessionViewState?.()?.runtimeId ?? '';
    const before = rt();
    const stamp = Math.round(performance.now());
    let out;
    try { out = rawSwitch.apply(this, arguments); } catch (error) {
      state.events.push(`${stamp} switchAgent(${id}, ${JSON.stringify(options || {})}) threw ${error}`);
      throw error;
    }
    Promise.resolve(out).then(
      (result) => { state.events.push(`${stamp} switchAgent(${id}, ${JSON.stringify(options || {})}) rt ${before || '-'}→${rt() || '-'} key=${window.SessionReference?.activeKey?.()} → ${JSON.stringify(result)}`); },
      (error) => { state.events.push(`${stamp} switchAgent(${id}) rejected ${error}`); },
    );
    return out;
  };
}

/** 页面内可观察面：对话目标（kind）、对话键（引用桶与草稿共用的键）、草稿缓存、药丸。在页面里求值，参数经传入。 */
function readScene({ step, threadKey, sessionKey, sessionId }) {
  const open = () => { try { return JSON.parse(window.sessionStorage.getItem('claw:conversationTarget')); } catch { return null; } };
  const ta = document.getElementById('input-persistent');
  const preview = document.querySelector('[data-attachment-preview]');
  const cache = window._sessionInputCache || {};
  return {
    step,
    kind: open()?.kind ?? null,
    key: window.SessionReference?.activeKey?.() ?? null,
    runtime: window.readCurrentSessionViewState?.()?.runtimeId ?? '',
    threadIdx: window.getThreadForSession?.('programming-helper', sessionId)?.threadId ?? null,
    composerKey: ta?.dataset?.sessionKey ?? null,
    composerShown: !!ta && ta.offsetParent !== null && !ta.disabled,
    text: ta?.value ?? null,
    sessionChips: preview ? preview.querySelectorAll('.session-ref-chip:not(.file-ref-chip):not(.topic-ref-chip)').length : 0,
    fileChips: preview ? preview.querySelectorAll('.file-ref-chip').length : 0,
    sessionRefs: {
      [threadKey]: (window.SessionReference?.peek?.(threadKey) || []).length,
      [sessionKey]: (window.SessionReference?.peek?.(sessionKey) || []).length,
    },
    drafts: Object.fromEntries(Object.entries(cache).filter(([name]) => name === threadKey || name === sessionKey)),
  };
}

function describe(scene) {
  return `${scene.kind ?? '无对话'} → ${scene.key}（线程索引：${scene.threadIdx || '无'}）`;
}

async function runScenario(browser, label, options) {
  const { ordering, presentationLast = false, boot = false, from, entry = '' } = options;
  // 被测对话：冷启动时是启动前已打开的那个，侧栏点击时是已在运行的那个，否则是新建的那个
  const target = boot || entry === 'sidebar-click' ? OLD : NEW;
  const threadKey = `thread:${target.thread}`;
  const sessionKey = `host:${HOST_ID}|session:${target.session}`;
  const fixture = createFixture(ordering, { presentationLast,
    holdFromBoot: ordering === 'threads-last' && (boot || entry === 'sidebar-click') });
  const server = createMockServer(fixture);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  const net = [];
  const t0 = Date.now();
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
  page.on('request', (request) => {
    const p = new URL(request.url()).pathname;
    if (/\/prebuilt_sessions$|\/threads$|runtime_status|\/presentation$|get_connected_agents/.test(p)) net.push(`${String(Date.now() - t0).padStart(5)}ms ${request.method()} ${p}`);
  });
  await page.addInitScript(probeInit, { boot, target });
  const scene = (step) => page.evaluate(readScene, { step, threadKey, sessionKey, sessionId: target.session });
  const bound = (runtime, timeout = 15000) => page.waitForFunction((id) => window.readCurrentSessionViewState?.()?.runtimeId === id, runtime, { timeout });
  const indexed = () => page.waitForFunction(({ sessionId, threadId }) => window.getThreadForSession?.('programming-helper', sessionId)?.threadId === threadId,
    { sessionId: target.session, threadId: target.thread });
  // 聊天页已可输入：对话目标已写入、composer 可见且可用
  const chatPageShown = () => page.waitForFunction(({ key, sessionId }) => {
    const ta = document.getElementById('input-persistent');
    const opened = JSON.parse(window.sessionStorage.getItem(key));
    return opened?.sessionId === sessionId && !!ta && ta.offsetParent !== null && !ta.disabled;
  }, { key: STORAGE_KEY, sessionId: target.session });
  let entryHadThread = null; // 场景 G：点击时侧栏条目是否带 data-thread-id
  const steps = {};
  try {
    await page.goto(`${origin}/?sse=0`);
    if (entry === 'sidebar-click') {
      // 线程列表仍被扣住。侧栏条目来自运行时目录（不依赖线程列表）：等它出现后点击打开。
      await page.waitForSelector(`.agent-runtime-item[data-agent-id="${OLD.runtime}"]`);
      await page.evaluate(armSwitchAgentLog);
      entryHadThread = await page.evaluate((runtime) => document.querySelector(`.agent-runtime-item[data-agent-id="${runtime}"]`)?.hasAttribute('data-thread-id') ?? null, OLD.runtime);
      await page.locator(`[data-agent-id="${OLD.runtime}"]`).first().click();
      await chatPageShown();
      steps.firstShown = await scene('chat page first shown by clicking the sidebar entry');
      await bound(target.runtime);
      await settle(300);
      steps.afterSwitch = await scene('runtime bound, thread list still in flight');
    } else if (boot) {
      // The remembered thread must become usable while the board is still held.
      await chatPageShown();
      await bound(target.runtime, 4000);
      steps.firstShown = steps.afterSwitch = await scene('boot navigation done, thread list still in flight');
    } else {
      await page.waitForFunction(() => window.getThreadForSession?.('programming-helper', 's-old')?.threadId === 'wt-old');
      if (from === 'home') {
        await page.locator(`[data-agent-id="${HOST_ID}"]`).first().click();
        await page.waitForFunction(({ id, key }) => !window.sessionStorage.getItem(key) && window.getCurrentAgentRecord?.()?.id === id,
          { id: HOST_ID, key: STORAGE_KEY });
      } else {
        await page.locator(`[data-agent-id="${OLD.runtime}"]`).first().click();
        await page.waitForFunction((needle) => String(window.SessionReference?.activeKey?.() || '').includes(needle), OLD.thread);
      }
      await page.evaluate(armSwitchAgentLog);
      await page.evaluate(() => { void window.runWorkspaceAction({ type: 'create_session' }); });
      await chatPageShown();
      steps.firstShown = await scene('chat page first shown');
      await bound(target.runtime);
      await settle(300);
      steps.afterSwitch = await scene('runtime bound, thread list still in flight');
    }
    if (ordering === 'threads-last') fixture.releaseThreads();
    fixture.releasePresentation();
    await indexed();
    await settle(400);
    steps.settled = await scene('startup settled');

    // ── 用户动作 1：把一个会话引用拖到「本对话的左栏条目」上 ──
    const sidebarDrop = await page.evaluate(({ mime, runtime }) => {
      const item = document.querySelector(`.agent-runtime-item[data-agent-id="${runtime}"]`);
      if (!item) return 'no sidebar entry';
      const transfer = new DataTransfer();
      transfer.setData(mime, JSON.stringify({ agentId: 'programming-helper', sessionId: 's-external', sessionType: 'main', title: 'External session' }));
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer });
      item.dispatchEvent(event);
      return event.defaultPrevented ? 'accepted' : 'not handled';
    }, { mime: SESSION_REF_MIME, runtime: target.runtime });
    await settle(200);
    steps.afterSidebarDrop = await scene('after drop on LEFT-BAR entry of this conversation');

    // ── 用户动作 2：把文件引用拖到输入框，并输入一段草稿 ──
    const composerDrop = await page.evaluate(({ mime }) => {
      const input = document.getElementById('input-persistent');
      const transfer = new DataTransfer();
      transfer.setData(mime, JSON.stringify({ path: 'D:/work/notes.md' }));
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer });
      input.dispatchEvent(event);
      return event.defaultPrevented ? 'accepted' : 'not handled';
    }, { mime: FILE_REF_MIME });
    await page.locator('#input-persistent').fill(DRAFT);
    await settle(200);
    steps.afterComposerDrop = await scene('after drop on COMPOSER + typing');

    // ── 切走，再切回本对话 ──
    if (boot || target === OLD) {
      // 冷启动 / 侧栏点击场景里，被测的就是那个已在运行的对话：切到工作空间首页再切回来
      await page.locator(`[data-agent-id="${HOST_ID}"]`).first().click();
      await page.waitForFunction((key) => !window.sessionStorage.getItem(key), STORAGE_KEY, { timeout: 4000 }).catch(() => {});
    } else {
      await page.locator(`[data-agent-id="${OLD.runtime}"]`).first().click();
      await bound(OLD.runtime);
    }
    steps.away = await scene('switched away');
    await page.locator(`[data-agent-id="${target.runtime}"]`).first().click();
    await bound(target.runtime);
    await chatPageShown();
    steps.returned = await scene('after switching away and back');

    const checks = [
      ['I1 对话键稳定', [steps.afterSwitch, steps.settled, steps.returned].every(step => step.key === threadKey)
        && (ordering !== 'threads-last' || !steps.afterSwitch.threadIdx),
        `列表放行前 ${describe(steps.afterSwitch)} / 落定后 ${steps.settled.key} / 切回后 ${steps.returned.key}`],
      ['I2 左栏引用可见', sidebarDrop === 'accepted' && steps.afterSidebarDrop.sessionChips === steps.settled.sessionChips + 1,
        `${sidebarDrop}，药丸 ${steps.settled.sessionChips}→${steps.afterSidebarDrop.sessionChips}`],
      ['I3 输入框引用保留', composerDrop === 'accepted' && steps.afterComposerDrop.fileChips >= 1 && steps.returned.fileChips === steps.afterComposerDrop.fileChips,
        `拖入后 ${steps.afterComposerDrop.fileChips} / 切回后 ${steps.returned.fileChips}`],
      ['I4 草稿保留', steps.afterComposerDrop.text === DRAFT && steps.returned.text === DRAFT,
        steps.returned.text === DRAFT ? '切回后草稿仍在' : `切回后输入框为 ${JSON.stringify(steps.returned.text)}`],
    ];
    const failed = checks.filter(([, pass]) => !pass).length;
    console.log(`\n===== ${label} =====`);
    console.log(`  首次打开：${describe(steps.firstShown)}   落定后：${describe(steps.settled)}   切回后：${describe(steps.returned)}`);
    if (entry === 'sidebar-click') console.log(`  点击时侧栏条目带 data-thread-id：${entryHadThread ? '是' : '否'}`);
    for (const [name, pass, detail] of checks) console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}：${detail}`);
    if (failed && !VERBOSE) {
      console.log(`  草稿缓存（落定时）${JSON.stringify(steps.settled.drafts)}；（切回后）${JSON.stringify(steps.returned.drafts)}；会话引用桶（切回后）${JSON.stringify(steps.returned.sessionRefs)}`);
    }
    if (VERBOSE) {
      console.log('  --- 快照 ---');
      for (const name of ['firstShown', 'afterSwitch', 'settled', 'afterSidebarDrop', 'afterComposerDrop', 'away', 'returned']) {
        const s = steps[name];
        if (!s || (name === 'afterSwitch' && s === steps.firstShown)) continue;
        console.log(`     [${s.step}] ${describe(s)} composer=${s.composerKey} text=${JSON.stringify(s.text)}`
          + ` 会话药丸=${s.sessionChips} 文件药丸=${s.fileChips} 引用桶=${JSON.stringify(s.sessionRefs)} 草稿=${JSON.stringify(s.drafts)}`);
      }
      console.log('  --- 键时间线（每次对话选择的调用栈）---');
      for (const line of await page.evaluate(() => { window.__probe.stop = true; return window.__probe.events; })) console.log(`     ${line}`);
      console.log('  --- 网络时序 ---');
      for (const line of net) console.log(`     ${line}`);
      console.log(`  页面错误=${JSON.stringify(errors)}  未 mock=${JSON.stringify(fixture.unhandled)}`);
    }
    return failed;
  } catch (error) {
    // 探针自身没跑完：把现场打出来（卡在哪一步、页面此刻的身份键、未 mock 的请求），按失败计。
    const live = await page.evaluate(readScene, { step: 'at failure', threadKey, sessionKey, sessionId: target.session }).catch((evalError) => ({ evalError: String(evalError) }));
    console.log(`\n===== ${label} ===== 探针未跑完`);
    console.log(JSON.stringify({ message: error?.message, live, net, errors: errors.slice(0, 12), unhandled: fixture.unhandled.slice(0, 30) }, null, 2));
    return 1;
  } finally {
    fixture.releaseThreads();
    fixture.releasePresentation();
    await page.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function launch() {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  try {
    return await chromium.launch({ executablePath });
  } catch (error) {
    if (executablePath) throw error;
    return chromium.launch({ channel: 'msedge' });
  }
}

async function main() {
  const only = process.argv.find((arg) => arg.startsWith('--case='))?.slice(7);
  const cases = [
    ['A 从首页新建 · 线程列表先到（对照）', { ordering: 'threads-first', from: 'home' }],
    ['B 从首页新建 · 线程列表后到', { ordering: 'threads-last', from: 'home' }],
    ['C 在别的对话里新建 · 线程列表后到、呈现读先返回', { ordering: 'threads-last', from: 'conversation' }],
    ['D 在别的对话里新建 · 线程列表先到（对照）', { ordering: 'threads-first', from: 'conversation' }],
    ['E 在别的对话里新建 · 线程列表与呈现读都后到', { ordering: 'threads-last', presentationLast: true, from: 'conversation' }],
    ['F 带着已打开的对话冷启动 · 线程列表后到', { ordering: 'threads-last', boot: true }],
    ['G 页面刚加载就点侧栏里运行中的对话 · 线程列表后到', { ordering: 'threads-last', entry: 'sidebar-click' }],
  ].filter(([label]) => !only || label.startsWith(only));
  if (!cases.length) throw new Error(`No scenario matches --case=${only}`);
  const browser = await launch();
  let failed = 0;
  try {
    for (const [label, options] of cases) failed += await runScenario(browser, label, options);
  } finally {
    await browser.close();
  }
  console.log(failed ? `\nRED：${failed} 项不变量失败` : '\nGREEN：全部不变量通过');
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
