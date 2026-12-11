/**
 * 聊天阅读位置的浏览器回归脚本（真实前端 + 真实 Chromium）。
 *
 * 回归对象：切换对话离开再回来时，阅读位置必须回到离开时的同一行与同一偏移，
 * 且到达后不漂移。权威契约见 docs/adr/0064-chat-host-conversation-lifetime.md：
 * 阅读位置按对话键归属，只在记录它的那一代正文内有效；导航只做「离开提交、
 * 到达恢复」两个动作，视图缓存只承载会话正文。
 *
 * 被测对象是生产前端本身：真实 Chromium 加载真实 public/index.html，页面里的
 * fetch / 轮询 / 事件都是生产实现，只把网络对端换成本文件的模拟服务。模拟数据
 * 的形状逐字段对照 server/routes/agent-connected.js 的投影（主机记录 + child
 * 条目）与 server/thread-control/thread-routes.js 的线程 wire。
 *
 * 场景：编程小助手（processMode = shared-by-project）下两个目录各有两个运行中
 * 的对话。同目录对话共用进程号，跨目录进程号不同；主机记录镜像「最近启动」的
 * 运行时（对应 pickPrimaryAgentRuntime），workspace_sessions 按请求的归属参数切片。
 *
 * 驱动方式与真实用户一致：点左栏会话叶子、鼠标滚轮上滚。判据：回到某个对话时，
 * 「视口顶部第一条可见消息 + 它相对视口顶的偏移」必须与离开时一致；到达后持续
 * 采样（覆盖至少一次轮询），位置不得漂移。
 *
 * 隔离纪律：临时端口静态服务仓库根，不启动 Claw，不连 ViewerWorker，不读真实
 * 用户数据目录，不写仓库。
 *
 * 用法：node test/chat-reading-position-browser-check.mjs [--seq=a1,a2,a1] [--sse]
 *       [--primary=b2]        主机记录镜像的运行时
 *       [--pace=600]          滚动停止后再等多少毫秒才点下一个对话（手动滚动意图窗口 1500ms）
 *       [--latency-b=0]       目录 b 对话的运行时数据响应延迟（毫秒）
 *       [--same-heights]      四个对话的消息高度相同
 *       [--follow]            阴性对照：不上翻，停在底部（跟随最新）就切走
 *       [--process]           过程显隐场景（替代默认四序列）：消息带真实 reasoning，
 *                             A 显示 / B 隐藏来回各自保持、A 上翻位置精确恢复
 *       [--process-shown=a1]  --process 下选「显示过程」的对话
 *       [--process-hidden=b2] --process 下保持隐藏的对话
 * 退出码 0 = 所有回访的阅读位置与离开时一致，过程显隐各自保持，且没有页面异常。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const metadata = JSON.parse(fs.readFileSync(
  path.join(ROOT, 'prebuilt-agents/official/programming-helper/metadata.json'), 'utf8'));

const AGENT = 'programming-helper';
const AGENT_NAME = metadata.agents?.[0]?.displayName || '编程小助手';
const DIRS = { a: 'D:/probe/dir-a', b: 'D:/probe/dir-b' };
const MESSAGE_COUNT = 40;
const POLL_WATCH_MS = 3800;

/** 与 server.js 的 vendorMounts 同口径。 */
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

const argv = process.argv.slice(2);
const flag = (name) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) || '';
const config = {
  sse: argv.includes('--sse'),
  pace: Number(flag('pace')) || 600,
  latencyB: Number(flag('latency-b')) || 0,
  sameHeights: argv.includes('--same-heights'),
  follow: argv.includes('--follow'),
  richUi: argv.includes('--rich-ui'),
  // 过程显隐场景：消息带真实可显隐的 reasoning（过程内容），驱动
  // 「A 显示 / B 隐藏、来回各自保持、A 上翻位置精确恢复」。
  process: argv.includes('--process'),
};

// ── 场景数据 ───────────────────────────────────────────────────────────────
const T0 = Date.now() - 24 * 3600_000;
const CONVERSATIONS = ['a1', 'a2', 'b1', 'b2'].map((key, index) => {
  const dir = key[0];
  return {
    key, dir, index,
    sessionId: `s-${key}`, runtimeId: `rt-${key}`, threadId: `wt-${key}`,
    title: `Conv ${key.toUpperCase()}`,
    pid: dir === 'a' ? 4100 : 4200,
    createdAt: new Date(T0 + index * 60_000).toISOString(),
    startedAt: new Date(T0 + 3600_000 + index * 60_000).toISOString(),
    updatedAt: new Date(T0 + 7200_000 + index * 60_000).toISOString(),
  };
});
const byKey = new Map(CONVERSATIONS.map((c) => [c.key, c]));

// 默认每个对话的消息高度刻意不同：位置数值不可能在不同对话间「撞车」。
const LOREM = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod '
  + 'tempor incididunt ut labore et dolore magna aliqua. ';
const MESSAGES = new Map(CONVERSATIONS.map((c) => [c.key, Array.from({ length: MESSAGE_COUNT }, (_, i) => ({
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: `**${c.key} message ${i}**\n\n` + Array.from({ length: 5 + (config.sameHeights ? 0 : c.index) },
    (_, j) => `${c.key}-${i}-${j} ${LOREM.repeat(2)}`).join('\n\n'),
  // 过程显隐场景：assistant 行带 reasoning（真实过程内容），显示/隐藏会改变行高。
  ...(config.process && i % 2 === 1
    ? { reasoning: `${c.key}-${i}-reasoning ` + LOREM.repeat(3) }
    : {}),
}))]));


const world = {
  primary: flag('primary') || 'b2',
  openDirectory: DIRS.a,
  messageRevisions: new Map(),
};

// ── wire 投影（对照 agent-connected.js）───────────────────────────────────
const normalizeDir = (value) => String(value || '').replace(/\\/g, '/').toLowerCase();

/** session-helpers-pure.js buildLightPrebuiltSessionRecord + 列表行附加字段。 */
function sessionRow(c) {
  return {
    id: c.sessionId, title: c.title, featureName: '', agentName: '', taskTitle: '', taskType: '', goal: '',
    constraints: '', expectedOutput: '', targetFiles: '', referenceMaterials: '', sessionType: 'main',
    workspaceAgentId: 'main', status: '', archived: false, todo: false, metadata: {}, studioFeatureIds: [],
    formId: '', openDirectory: DIRS[c.dir], createdAt: c.createdAt, updatedAt: c.updatedAt, exists: true, bytes: 0,
    messageCount: MESSAGE_COUNT, preview: '', hasSummary: false,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, contextLength: null, compressRatio: 80,
    modelName: '', listBucket: 'main',
  };
}

/** thread-routes.js 列表端点的单线程 wire。 */
function threadWire(c) {
  return {
    agentId: AGENT, threadId: c.threadId, status: 'open', revision: 1, rootSessionId: c.sessionId,
    headSessionId: c.sessionId, sessionIds: [c.sessionId], headViewerAgentId: c.runtimeId, headStopTarget: null,
    headProjectDir: DIRS[c.dir], headProjectId: '', headSessionTitle: c.title, title: c.title,
    createdAt: c.createdAt, updatedAt: c.updatedAt, archivedAt: null,
  };
}

/** agent-connected.js managed runtime 的 child 投影。 */
function childEntry(c) {
  return {
    id: c.runtimeId, workspaceAgentId: 'main', sidebar_entry_id: AGENT, name: c.title, description: '',
    status: 'running', source: 'child', parent_id: AGENT,
    active_workspace_session_id: c.sessionId, active_workspace_session_form_id: null,
    active_workspace_session_title: c.title, active_workspace_agent_name: AGENT_NAME,
    active_workspace_display_name: AGENT_NAME,
    open_directory: DIRS[c.dir], project_id: '', source_session_id: '',
    connection_info: 'viewer://127.0.0.1:2026', pid: c.pid, runtime_session_id: c.runtimeId,
    message_count: MESSAGE_COUNT, pending_input_count: 0, created_at: c.createdAt, connected: true,
  };
}

/** 归属参数 → 会话切片（对应 buildPhProjectScopedSnapshot）。 */
function sliceFor(url) {
  const projectId = String(url.searchParams.get('projectId') || '').trim();
  const projectDir = projectId ? '' : (String(url.searchParams.get('projectDir') || '').trim() || world.openDirectory);
  const rows = projectId ? [] : CONVERSATIONS.filter((c) => normalizeDir(DIRS[c.dir]) === normalizeDir(projectDir))
    .map(sessionRow);
  return { projectId, projectDir, rows };
}

/** agent-connected.js 的 prebuilt 主机投影（PH 类），含运行态补丁段。 */
function hostRecord(url, { rich = false } = {}) {
  const { projectId, projectDir, rows } = sliceFor(url);
  const primary = byKey.get(world.primary) || null;
  const phProjects = [
    { id: `dir:${normalizeDir(DIRS.a)}`, type: 'directory', openDirectory: DIRS.a, name: 'dir-a' },
    { id: `dir:${normalizeDir(DIRS.b)}`, type: 'directory', openDirectory: DIRS.b, name: 'dir-b' },
  ];
  return {
    id: AGENT, name: metadata.name, base_name: metadata.name, description: metadata.description || '',
    kind: metadata.kind, launchMode: null, titlePolicy: 'app', sessionOps: true, processMode: 'shared-by-project',
    ui: metadata.ui, agents: metadata.agents, defaultAgentId: metadata.defaultAgentId, workspace: metadata.workspace || null,
    permissions: [], permissionDefaults: {}, visibility: 'persistent', host: null, sidebarGroup: null,
    sidebarSessionsPolicy: 'visible', sidebarSessionsUserOverride: null,
    workspace_sessions: {
      activeSessionId: primary?.sessionId ?? null,
      sessionProjectDir: projectId ? null : projectDir, sessionProjectId: projectId || null,
      sessionTotal: rows.length, sessionOffset: 0, sessionHasMore: false,
      mainTotal: rows.length, archivedTotal: 0, threadListVersion: 'v1', sessions: rows,
    },
    sidebar_threads: CONVERSATIONS.map(threadWire),
    workspace_data: {},
    workspace_state: rich
      ? { forms: {}, openDirectory: world.openDirectory, updatedAt: null, phProjects }
      : { forms: {}, openDirectory: '', updatedAt: null },
    active_workspace_session_id: primary?.sessionId ?? null,
    active_workspace_session_form_id: null, active_workspace_session_title: primary?.title ?? null,
    active_workspace_agent_name: AGENT_NAME, active_workspace_display_name: AGENT_NAME,
    active_workspace_session_dir: primary ? DIRS[primary.dir] : '', active_workspace_session_project_id: '',
    status: primary ? 'running' : 'stopped', source: 'prebuilt', parent_id: null, connection_info: null,
    pid: primary?.pid ?? null, runtime_session_id: primary?.runtimeId ?? null,
    message_count: 0, pending_input_count: null, created_at: null, modelPresets: [], connected: false,
  };
}

/** 目录 b 对话的运行时数据是否延迟应答（模拟跨进程取数更慢）。 */
function latencyFor(url) {
  if (!config.latencyB) return 0;
  const slow = /\/api\/agents\/rt-b\d\/[^/]+$/.test(url.pathname)
    || (/\/protoclaw\/prebuilt_sessions\/session_messages$/.test(url.pathname)
      && /^s-b\d$/.test(url.searchParams.get('sessionId') || ''))
    || /\/protoclaw\/threads\/wt-b\d\/presentation$/.test(url.pathname);
  return slow ? config.latencyB : 0;
}

function createMockServer() {
  const unhandled = [];
  const sseConnections = new Set();
  const sendJson = (res, body, status = 200) => {
    if (res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const sendSse = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': connected\n\n');
    sseConnections.add(res);
    res.on('close', () => sseConnections.delete(res));
  };
  const serveFile = (res, file) => {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
    return true;
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const { pathname } = url;
    try {
      const latency = latencyFor(url);
      if (latency) await new Promise((resolve) => setTimeout(resolve, latency));
      if (res.writableEnded) return;
      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
        res.end(INDEX_HTML);
        return;
      }
      // ── 认证与启动链 ──
      if (pathname === '/protoclaw/auth/status') return sendJson(res, { enabled: false, configured: false, authenticated: true });
      if (pathname === '/protoclaw/get_connected_agents') {
        return sendJson(res, [hostRecord(url), ...CONVERSATIONS.map(childEntry)]);
      }
      if (pathname === '/protoclaw/agent_detail') return sendJson(res, { ok: true, agent: hostRecord(url, { rich: true }) });
      if (pathname === '/protoclaw/get_prebuilt_agents') return sendJson(res, []);
      if (pathname === '/protoclaw/get_agents_status') return sendJson(res, []);
      if (pathname === '/api/agents') {
        return sendJson(res, { agents: CONVERSATIONS.map((c) => ({
          id: c.runtimeId, name: c.title, connected: true, messageCount: MESSAGE_COUNT, pid: c.pid,
          createdAt: c.createdAt, parentAgentId: AGENT,
        })) });
      }
      if (pathname === '/protoclaw/prebuilt_sessions') {
        const { projectId, projectDir, rows } = sliceFor(url);
        return sendJson(res, {
          ok: true, revision: 1, activeSessionId: byKey.get(world.primary)?.sessionId ?? null, sessions: rows,
          sessionProjectId: projectId, sessionProjectDir: projectId ? '' : projectDir,
          sessionTotal: rows.length, mainTotal: rows.length, archivedTotal: 0,
        });
      }
      if (pathname === '/protoclaw/prebuilt_sessions/session_messages') {
        const c = CONVERSATIONS.find((item) => item.sessionId === url.searchParams.get('sessionId'));
        const messages = MESSAGES.get(c?.key) || [];
        return sendJson(res, { agentId: AGENT, sessionId: c?.sessionId || '', snapshotAvailable: true,
          messages, timestamps: messages.map(() => null) });
      }
      // ── 线程看板 ──
      if (pathname === '/protoclaw/threads') {
        const threads = CONVERSATIONS.map(threadWire);
        const contentHash = createHash('sha1').update(JSON.stringify(threads)).digest('hex');
        if (url.searchParams.get('sinceContentHash') === contentHash) return sendJson(res, { ok: true, unchanged: true, contentHash });
        return sendJson(res, { ok: true, threads, contentHash });
      }
      const presentation = pathname.match(/^\/protoclaw\/threads\/([^/]+)\/presentation$/);
      if (presentation) {
        const c = CONVERSATIONS.find((item) => item.threadId === presentation[1]);
        return c ? sendJson(res, { ok: true, thread: threadWire(c) }) : sendJson(res, { ok: false, code: 'thread_not_found' }, 404);
      }
      if (pathname === '/protoclaw/workspace_state') {
        return sendJson(res, { openDirectory: world.openDirectory, forms: {}, updatedAt: null });
      }
      if (pathname === '/api/templates/feature') return sendJson(res, {});
      if (pathname === '/protoclaw/workspace_settings/sidebar_layout') return sendJson(res, { ok: true });
      if (pathname === '/protoclaw/remote_catalog') return sendJson(res, { ok: true, sections: [] });
      if (pathname === '/protoclaw/ph_project/projects') return sendJson(res, { projects: [] });
      if (pathname === '/protoclaw/app_info') {
        return sendJson(res, { ok: true, version: '9.9.9-test', frameworkVersion: '9.9.9-test', links: [] });
      }
      if (pathname === '/api/mcp-info') return sendJson(res, { ok: true, servers: [] });
      if (pathname === '/api/logs') {
        return sendJson(res, { scope: 'current', selectedAgentId: null, total: 0, logs: [], truncation: null });
      }
      if (pathname === '/api/feature-ui/declarations') return sendJson(res, { ok: true, declarations: [] });
      if (pathname === '/api/feature-ui/ui-prefs') return sendJson(res, { ok: true, prefs: {} });
      if (pathname === '/protoclaw/model_config') return sendJson(res, { presets: [] });
      if (pathname === '/protoclaw/model_connections' || pathname === '/protoclaw/speech_model_config') return sendJson(res, {});
      if (pathname === '/protoclaw/choice_alerts') return sendJson(res, { ok: true, alerts: [] });
      if (pathname === '/protoclaw/commands') return sendJson(res, { ok: true, commands: [] });
      if (pathname === '/protoclaw/usage/summary') {
        return sendJson(res, { totals: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requests: 0 }, groups: [] });
      }
      if (pathname === '/protoclaw/im_workspace_bundle') return sendJson(res, { workspaceConfig: { lines: [] } });
      if (pathname === '/protoclaw/feature-comms/channels') return sendJson(res, { ok: true, channels: [] });
      if (pathname === '/protoclaw/feature-comms/request') return sendJson(res, { ok: true, requestType: 'unknown', payload: {} });
      if (pathname === '/protoclaw/feature-comms/stream') return sendSse(res);
      if (pathname === '/protoclaw/events') return sendSse(res);
      if (/^\/protoclaw\/agents\/[^/]+\/ui-surfaces$/.test(pathname)) {
        return sendJson(res, { ok: true, agentId: AGENT, revision: 1, surfaces: [] });
      }
      // ── 运行时数据面（/api/agents/<runtimeId>/<endpoint>）──
      const runtimeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/([^/]+)$/);
      if (runtimeMatch) {
        const [, runtimeId, endpoint] = runtimeMatch;
        const c = CONVERSATIONS.find((item) => item.runtimeId === runtimeId);
        if (!c) return sendJson(res, { error: 'unknown runtime' }, 404);
        if (endpoint === 'message-sync') {
          const messages = MESSAGES.get(c.key);
          const revision = world.messageRevisions.get(c.key) ?? 1;
          const version = `${c.key}.${revision}`;
          const from = url.searchParams.get('from');
          if (from === version) return sendJson(res, { messageSync: { kind: 'unchanged', version } });
          if (revision > 1 && from === `${c.key}.${revision - 1}`) {
            return sendJson(res, {
              messageSync: { kind: 'patch', version, base: from, keep: messages.length - 1 },
              messages: messages.slice(-1), timestamps: [null],
            });
          }
          return sendJson(res, { messageSync: { kind: 'snapshot', version }, messages, timestamps: messages.map(() => null) });
        }
        if (endpoint === 'tools' || endpoint === 'input-requests' || endpoint === 'queued-inputs') return sendJson(res, []);
        if (endpoint === 'notification') return sendJson(res, { ok: true, callActive: false });
        if (endpoint === 'connection') return sendJson(res, { ok: true, connected: true });
        return sendJson(res, {});
      }
      // ── 静态资产（真实 public/ + vendor mounts）──
      for (const [prefix, packagePath] of Object.entries(VENDOR_MOUNTS)) {
        if (!pathname.startsWith(`${prefix}/`)) continue;
        if (serveFile(res, path.join(ROOT, 'node_modules', packagePath, pathname.slice(prefix.length + 1)))) return;
      }
      if (req.method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/protoclaw/')
        && serveFile(res, path.join(PUBLIC, pathname))) return;
      unhandled.push(`${req.method} ${req.url}`);
      return sendJson(res, { error: 'not mocked', path: pathname }, 404);
    } catch (error) {
      return sendJson(res, { error: String(error?.stack || error) }, 500);
    }
  });
  return { server, unhandled, close: async () => {
    for (const res of sseConnections) res.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  } };
}

// ── 页面驱动 ───────────────────────────────────────────────────────────────
const readState = (page) => page.evaluate(() => {
  const el = document.getElementById('chat-container');
  const view = window.readCurrentSessionViewState?.() || {};
  const top = el.getBoundingClientRect().top;
  let first = null;
  for (const row of el.querySelectorAll('.message-row')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top + 1) {
      const header = /([ab]\d) message (\d+)/.exec(row.innerText || '');
      first = { text: header ? `${header[1]}#${header[2]}` : (row.innerText || '').split('\n')[0].slice(0, 32),
        offset: Math.round(rect.top - top) };
      break;
    }
  }
  // 键只作诊断用：对话键与运行时上下文键不是同一套（线程对话是 thread:<id>）。
  let key = null;
  try {
    key = typeof window.getRuntimeContextKey === 'function' ? window.getRuntimeContextKey() : null;
  } catch { /* 诊断字段，读不到就留空 */ }
  return {
    sessionId: view.identity?.sessionId ?? null,
    rows: el.querySelectorAll('.message-row').length,
    scrollTop: Math.round(el.scrollTop),
    gap: Math.round(el.scrollHeight - el.clientHeight - el.scrollTop),
    first, key,
  };
});

/** 等滚动位置、行数、会话身份三者都稳定一段时间；返回稳定后的状态。 */
async function settle(page, { stableMs = 400, timeoutMs = 15000 } = {}) {
  const start = Date.now();
  let last = await readState(page);
  let stableSince = Date.now();
  while (Date.now() - start < timeoutMs) {
    await page.waitForTimeout(60);
    const next = await readState(page);
    if (next.scrollTop !== last.scrollTop || next.rows !== last.rows || next.sessionId !== last.sessionId) stableSince = Date.now();
    last = next;
    if (Date.now() - stableSince >= stableMs) return next;
  }
  return last;
}

/** 到达后持续采样，记录位置是否漂移。 */
async function watch(page, ms) {
  const start = Date.now();
  const tops = [];
  const firsts = new Set();
  while (Date.now() - start < ms) {
    const state = await readState(page);
    tops.push(state.scrollTop);
    firsts.add(state.first?.text ?? '');
    await page.waitForTimeout(120);
  }
  return { min: Math.min(...tops), max: Math.max(...tops), firsts: [...firsts] };
}

async function openConversation(page, key) {
  await page.locator(`[data-agent-id="rt-${key}"]`).click();
  await page.waitForFunction((sid) => window.readCurrentSessionViewState?.().identity?.sessionId === sid, `s-${key}`);
  await page.waitForFunction((count) => document.querySelectorAll('#chat-container .message-row').length >= count, MESSAGE_COUNT - 2);
  return settle(page);
}

async function scrollUp(page, px) {
  await page.locator('#chat-container').hover();
  await page.mouse.wheel(0, -px);
  const state = await settle(page);
  await page.waitForTimeout(config.pace); // 锚点保存有 150ms 去抖；手动滚动意图窗口 1500ms
  return { state, final: await readState(page) };
}

const fmt = (state) => state.first
  ? `top=${state.scrollTop} gap=${state.gap} first="${state.first.text}"@${state.first.offset}`
  : `top=${state.scrollTop} gap=${state.gap} first=-`;

const sameReadingPosition = (a, b) => a.first?.text === b.first?.text
  && Math.abs((a.first?.offset ?? NaN) - (b.first?.offset ?? NaN)) <= 1
  && Math.abs(a.scrollTop - b.scrollTop) <= 1;

// ── 过程显隐场景 ───────────────────────────────────────────────────────────
// 回归对象：A 对话选「显示过程」、B 对话保持隐藏，左栏来回各自保持；回到 A 时
// 布局按显示过程展开，阅读位置回到离开时的同一行与同一偏移。判据看真实的
// 过程节点（.reasoning-block 是否有布局矩形）、行高与 scrollHeight，不只看按钮。
const readProcessState = (page) => page.evaluate(() => {
  const el = document.getElementById('chat-container');
  const button = document.getElementById('chat-process-toggle');
  const blocks = [...el.querySelectorAll('.assistant .reasoning-block')];
  return {
    toggleActive: Boolean(button?.classList.contains('active')),
    toggleLabel: String(button?.textContent || '').trim(),
    reasoningBlocks: blocks.length,
    visibleReasoningBlocks: blocks.filter((block) => block.getClientRects().length > 0).length,
    assistantRowHeights: [...el.querySelectorAll('.message-row.assistant')]
      .slice(0, 3).map((row) => Math.round(row.getBoundingClientRect().height)),
    scrollHeight: el.scrollHeight,
  };
});

/** 等过程节点布局与按钮态同时到达期望状态，再等视口稳定。 */
async function setProcessVisible(page, shown) {
  const state = await readProcessState(page);
  if (state.toggleActive === shown) return settle(page);
  await page.locator('#chat-process-toggle').click();
  await page.waitForFunction((visible) => {
    const container = document.getElementById('chat-container');
    const blocks = [...container.querySelectorAll('.assistant .reasoning-block')];
    const laidOut = blocks.filter((block) => block.getClientRects().length > 0).length;
    const active = Boolean(document.getElementById('chat-process-toggle')?.classList.contains('active'));
    return active === visible && (visible ? laidOut === blocks.length && blocks.length > 0 : laidOut === 0);
  }, shown);
  return settle(page);
}

async function runProcessScenario(browser, url) {
  const [shownKey, hiddenKey] = [flag('process-shown') || 'a1', flag('process-hidden') || 'b2'];
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const failures = [];
  const check = (label, ok, detail) => {
    console.log(`     ${ok ? 'OK  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failures.push(label);
  };
  try {
    await page.goto(`${url}/?${config.sse ? '' : 'sse=0'}`);
    await page.waitForFunction((keys) => keys.every((key) => document
      .querySelector(`[data-agent-id="rt-${key}"]`)?.dataset.threadId), CONVERSATIONS.map((c) => c.key));

    console.log(`\n== 过程显隐: ${shownKey} 显示 / ${hiddenKey} 隐藏，来回保持 + A 位置恢复`);

    // 1. A 到达：新对话默认隐藏，过程节点不占布局。
    const arrivalA = await openConversation(page, shownKey);
    const beforeA = await readProcessState(page);
    console.log(`  1. open ${shownKey}（默认）: blocks=${beforeA.reasoningBlocks} visible=${beforeA.visibleReasoningBlocks}`
      + ` active=${beforeA.toggleActive} h=${beforeA.scrollHeight} ${fmt(arrivalA)}`);
    check('A 默认隐藏过程', beforeA.reasoningBlocks > 0 && beforeA.visibleReasoningBlocks === 0
      && beforeA.toggleActive === false, `visible=${beforeA.visibleReasoningBlocks} active=${beforeA.toggleActive}`);

    // 2. A 显式选择显示过程：布局必须真的展开（过程节点可测、行高与总高增加）。
    await setProcessVisible(page, true);
    const shownA = await readProcessState(page);
    console.log(`     show ${shownKey}: visible=${shownA.visibleReasoningBlocks}/${shownA.reasoningBlocks}`
      + ` rowH=${shownA.assistantRowHeights.join(',')} h=${shownA.scrollHeight}`);
    check('A 显示过程后布局展开', shownA.visibleReasoningBlocks === shownA.reasoningBlocks
      && shownA.toggleActive === true && shownA.scrollHeight > beforeA.scrollHeight,
      `visible=${shownA.visibleReasoningBlocks} h=${beforeA.scrollHeight}→${shownA.scrollHeight}`);

    // 3. A 上翻到中途阅读位置，然后离开。
    const { final: leftA } = await scrollUp(page, 2600);
    console.log(`     leave ${shownKey}: ${fmt(leftA)}`);

    // 4. B 到达：独立对话，保持默认隐藏；覆盖一次轮询不得被 A 的选择带偏。
    const arrivalB = await openConversation(page, hiddenKey);
    const beforeB = await readProcessState(page);
    await watch(page, POLL_WATCH_MS);
    const afterB = await readProcessState(page);
    console.log(`  2. open ${hiddenKey}: blocks=${beforeB.reasoningBlocks} visible=${afterB.visibleReasoningBlocks}`
      + ` active=${afterB.toggleActive} h=${afterB.scrollHeight} ${fmt(arrivalB)}`);
    check('B 保持隐藏（到达即轮询后）', beforeB.reasoningBlocks > 0
      && beforeB.visibleReasoningBlocks === 0 && afterB.visibleReasoningBlocks === 0
      && afterB.toggleActive === false, `visible=${beforeB.visibleReasoningBlocks}/${afterB.visibleReasoningBlocks}`);

    // 5. B 也上翻并离开，再回 A：A 必须仍显示过程，且阅读位置精确恢复。
    const { final: leftB } = await scrollUp(page, 2400);
    console.log(`     leave ${hiddenKey}: ${fmt(leftB)}`);

    const arrivalA2 = await openConversation(page, shownKey);
    const arrivalProcess = await readProcessState(page);
    await watch(page, POLL_WATCH_MS);
    const afterA2 = await settle(page);
    const afterProcess = await readProcessState(page);
    console.log(`  3. revisit ${shownKey}: visible=${arrivalProcess.visibleReasoningBlocks}/${arrivalProcess.reasoningBlocks}`
      + ` active=${arrivalProcess.toggleActive} h=${arrivalProcess.scrollHeight}`);
    console.log(`     arrival: ${fmt(arrivalA2)}`);
    console.log(`     expect : ${fmt(leftA)}`);
    check('A 回访到达即显示过程（布局已展开）', arrivalProcess.visibleReasoningBlocks > 0
      && arrivalProcess.toggleActive === true, `visible=${arrivalProcess.visibleReasoningBlocks}`);
    check('A 阅读位置恢复（行 + 偏移 + scrollTop）', sameReadingPosition(arrivalA2, leftA)
      && sameReadingPosition(afterA2, leftA), `arrival=${fmt(arrivalA2)}`);
    check('A 回访后过程保持显示（轮询后）', afterProcess.visibleReasoningBlocks > 0
      && afterProcess.toggleActive === true, `visible=${afterProcess.visibleReasoningBlocks}`);

    // 6. 再回 B：B 仍隐藏，且不受 A 显示状态影响。
    const arrivalB2 = await openConversation(page, hiddenKey);
    const processB2 = await readProcessState(page);
    console.log(`  4. revisit ${hiddenKey}: visible=${processB2.visibleReasoningBlocks}/${processB2.reasoningBlocks}`
      + ` active=${processB2.toggleActive} ${fmt(arrivalB2)}`);
    check('B 回访保持隐藏', processB2.visibleReasoningBlocks === 0 && processB2.toggleActive === false,
      `visible=${processB2.visibleReasoningBlocks} active=${processB2.toggleActive}`);
    check('B 阅读位置恢复', sameReadingPosition(arrivalB2, leftB), `arrival=${fmt(arrivalB2)}`);

    if (errors.length) console.log(`  pageerrors: ${JSON.stringify(errors)}`);
    console.log(`  [${failures.length === 0 && errors.length === 0 ? 'PASS' : 'FAIL'}] 过程显隐场景`);
  } finally {
    await page.close();
  }
  return { failures, errors };
}

async function runSequence(browser, url, label, seq) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const leave = new Map();
  const report = [];
  try {
    await page.goto(`${url}/?${config.sse ? '' : 'sse=0'}`);
    await page.waitForFunction((keys) => keys.every((key) => document
      .querySelector(`[data-agent-id="rt-${key}"]`)?.dataset.threadId), CONVERSATIONS.map((c) => c.key));
    for (let i = 0; i < seq.length; i += 1) {
      const key = seq[i];
      const arrival = await openConversation(page, key);
      const timeline = await watch(page, POLL_WATCH_MS);
      const after = await settle(page);
      const expected = leave.get(key);
      const row = { step: i + 1, key, revisit: Boolean(expected), arrival: fmt(arrival), after: fmt(after),
        keyCtx: after.key,
        drift: timeline.max - timeline.min, expected: expected ? fmt(expected) : '' };
      if (expected) {
        row.ok = sameReadingPosition(after, expected);
        row.arrivalOk = sameReadingPosition(arrival, expected);
      } else if (config.follow) {
        leave.set(key, after);
        row.leftAt = fmt(after);
      } else {
        const { final } = await scrollUp(page, 2600 + byKey.get(key).index * 900);
        leave.set(key, final);
        row.leftAt = fmt(final);
      }
      report.push(row);
    }
  } finally {
    await page.close();
  }
  const mismatches = report.filter((row) => row.revisit && !row.ok);
  console.log(`\n== ${label}: ${seq.join(' → ')}  [${mismatches.length === 0 ? 'PASS' : 'FAIL'}]`);
  for (const row of report) {
    console.log(`  ${row.step}. open ${row.key}${row.revisit ? ' (revisit)' : ''}`);
    console.log(`     cacheKey=${row.keyCtx}`);
    console.log(`     arrival: ${row.arrival}`);
    if (row.revisit) {
      console.log(`     expect: ${row.expected}  → ${row.ok ? 'OK' : 'MISMATCH'}`
        + ` (arrival ${row.arrivalOk ? 'OK' : 'MISMATCH'}, drift ${row.drift}px)`);
    } else console.log(`     leave : ${row.leftAt}`);
    if (row.drift > 1) console.log(`     ! position drifted ${row.drift}px within ${POLL_WATCH_MS}ms after arrival`);
  }
  if (errors.length) console.log(`  pageerrors: ${JSON.stringify(errors)}`);
  return { label, report, mismatches, errors };
}

// Use the real renderer and navigation even when the fixture drives a last-row
// update directly. Hold the first bundle response to force the async geometry case.
async function runRichUiScenario(browser, url) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.text().includes('rich-ui')) console.log(message.text()); });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const source = JSON.stringify({ version: 1, title: '预算试算', initialState: { spend: 1200 }, nodes: [
    { type: 'slider', stateKey: 'spend', label: '月支出', min: 100, max: 5000, step: 100 },
    { type: 'computed', label: '年支出', expr: { op: 'mul', args: [{ state: 'spend' }, 12] } },
    { type: 'button', label: '发送到对话', action: { type: 'send-message', text: 'not sent' } },
    { type: 'entity-list', entityIds: ['example'] },
  ], entities: [{ id: 'example', kind: '示例', title: '详情条目' }] });
  const openFence = '```rich-ui\n' + source;
  const fence = openFence + '\n```';
  const place = (chat, index, text) => { MESSAGES.get(chat)[index].content += '\n\n' + text; };
  place('a1', 1, fence);
  place('a1', 39, openFence);
  place('a2', 38, fence); // user content remains ordinary code
  place('a2', 39, '```rich-ui\n{"version":9,"nodes":[]}\n```');
  try {
    await page.route('**/react-panels-dist/rich-ui/index.js', async (route) => { await gate; await route.continue(); });
    await page.goto(`${url}/?sse=0`);
    await page.waitForFunction(() => document.querySelector('[data-agent-id="rt-a1"]')?.dataset.threadId);
    const initial = await openConversation(page, 'a1');
    await page.locator('.rail-button[data-panel="plan"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.rail-button[data-panel="genui"]').count(), 0, 'retired panel has no rail button');
    assert.equal(await page.evaluate(() => Boolean(window.ClawPanels.get('genui'))), false,
      'retired panel is absent from the registry used by rail customization');
    assert.ok(initial.gap <= 1, fmt(initial));
    const reading = (await scrollUp(page, 2600)).final;
    assert.ok(reading.gap > 100, fmt(reading));
    release();
    const older = page.locator('#msg-1 claw-rich-ui');
    try {
      await older.locator('.rich-ui').waitFor({ state: 'attached', timeout: 3000 });
    } catch (error) {
      console.log('Rich UI mount evidence:', await page.evaluate(() => ({
        older: document.querySelector('#msg-1')?.textContent.slice(-700),
        seats: [...document.querySelectorAll('claw-rich-ui')].map((seat) => [seat.closest('.message-content')?.id, !!seat.shadowRoot]),
        assets: performance.getEntriesByType('resource').filter((item) => item.name.includes('react-panels-dist')).map((item) => [item.name, item.responseStatus]),
      })), errors);
      throw error;
    }
    const mounted = await settle(page);
    assert.equal(mounted.first?.text, reading.first?.text);
    assert.ok(Math.abs(mounted.first.offset - reading.first.offset) <= 1, `${fmt(reading)} → ${fmt(mounted)}`);
    assert.equal(await page.locator('#msg-39 claw-rich-ui').count(), 0, 'unclosed fence');
    await openConversation(page, 'a2');
    assert.equal(await page.locator('#msg-38 claw-rich-ui').count(), 0);
    assert.equal(await page.locator('#msg-39 claw-rich-ui .rich-ui').count(), 0);
    assert.equal(await page.locator('#msg-39 .md-code-block:visible').count(), 1);
    const returned = await openConversation(page, 'a1');
    assert.ok(sameReadingPosition(mounted, returned), `${fmt(mounted)} → ${fmt(returned)}`);
    const patchTail = async (suffix) => {
      const messages = MESSAGES.get('a1');
      messages.at(-1).content += suffix;
      world.messageRevisions.set('a1', (world.messageRevisions.get('a1') ?? 1) + 1);
      await page.waitForFunction((text) => window.readCurrentSessionViewState().messages.at(-1)?.content === text,
        messages.at(-1).content);
    };
    await page.locator('#follow-latest-btn').click();
    await patchTail('\n```');
    const tail = page.locator('#msg-39 claw-rich-ui');
    const slider = tail.getByRole('slider', { name: '月支出' });
    await slider.waitFor({ state: 'attached' });
    let bottom = await settle(page);
    assert.ok(bottom.gap <= 1, fmt(bottom));
    assert.equal(await slider.count(), 1, JSON.stringify(await page.evaluate(() => ({
      tail: document.querySelector('#msg-39')?.textContent.slice(-650),
      seats: document.querySelector('#msg-39')?.querySelectorAll('claw-rich-ui').length,
      source: window.readCurrentSessionViewState().messages.at(-1)?.content.slice(-650),
    }))));
    await slider.focus();
    await slider.press('ArrowRight');
    assert.equal(await slider.inputValue(), '1300');
    assert.match(await tail.locator('.rich-ui').innerText(), /15,600/);
    assert.equal(await tail.getByRole('button', { name: '发送到对话' }).isDisabled(), true);
    const sliderHasFocus = () => slider.evaluate((el) => el.getRootNode().activeElement === el);
    assert.equal(await sliderHasFocus(), true);
    await patchTail('\n\n文字继续流式输出。');
    assert.equal(await slider.inputValue(), '1300');
    assert.equal(await sliderHasFocus(), true);
    bottom = await settle(page);
    assert.ok(bottom.gap <= 1, fmt(bottom));
    const colors = await tail.locator('.rich-ui').evaluate((el) => {
      const orig = document.body.getAttribute('data-theme');
      const pair = ['dark', 'light'].map((theme) => {
        document.body.dataset.theme = theme;
        return getComputedStyle(el).color;
      });
      if (orig === null) document.body.removeAttribute('data-theme');
      else document.body.dataset.theme = orig;
      return pair;
    });
    assert.notEqual(...colors);
    await page.setViewportSize({ width: 420, height: 760 });
    await tail.getByRole('button', { name: /details: 详情条目/i }).click();
    await tail.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await tail.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(await page.locator('body').evaluate((el) => el.style.overflow), '');
    assert.deepEqual(errors, []);
    console.log('PASS: delayed first mount preserves row and offset; switch/return restores reading position; closed fence, local controls, streaming patch, follow, theme and details validated');
  } finally {
    release();
    await page.close();
  }
}

async function run() {
  const seqArg = flag('seq');
  const mock = createMockServer();
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  let browser = null;
  let failed = false;
  try {
    const port = mock.server.address().port;
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    if (config.richUi) {
      await runRichUiScenario(browser, `http://127.0.0.1:${port}`);
      return;
    }
    const sequences = config.process
      ? []
      : (seqArg
        ? [['custom', seqArg.split(',').map((s) => s.trim()).filter(Boolean)]]
        : [
          ['同目录', ['a1', 'a2', 'a1']],
          ['跨目录', ['a1', 'b1', 'a1']],
          ['跨目录二', ['a1', 'b1', 'b2', 'a1']],
          ['同跨混合', ['a1', 'a2', 'b1', 'b2', 'a1']],
        ]);
    console.log(`world: dirs=${JSON.stringify(DIRS)} primary=${world.primary} openDirectory=${world.openDirectory}`
      + ` config=${JSON.stringify(config)}`);
    for (const [label, seq] of sequences) {
      const result = await runSequence(browser, `http://127.0.0.1:${port}`, label, seq);
      if (result.mismatches.length > 0 || result.errors.length > 0) failed = true;
    }
    if (config.process) {
      const result = await runProcessScenario(browser, `http://127.0.0.1:${port}`);
      if (result.failures.length > 0 || result.errors.length > 0) failed = true;
    }
    const unhandledSeen = [...new Set(mock.unhandled)];
    if (unhandledSeen.length) console.log(`\nunhandled requests (${mock.unhandled.length}): \n  ${unhandledSeen.slice(0, 40).join('\n  ')}`);
    // --process 替代默认序列，汇报的是那个场景而不是「四个序列」。
    console.log(failed
      ? `\nRESULT: FAIL — ${config.process ? '过程显隐场景' : '至少一次回访的阅读位置'}与期望不一致，或有页面异常`
      : `\nRESULT: PASS — ${config.process ? '过程显隐场景' : '四个序列的回访位置'}与离开时一致，无页面异常`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await mock.close();
  }
}

await run();
