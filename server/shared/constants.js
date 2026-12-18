import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

// server/shared/constants.js → 向上 2 级到项目根
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const rootRequire = createRequire(path.join(PROJECT_ROOT, 'package.json'));
export const APP_PORT = Number.parseInt(process.env.PORT || '14200', 10);
export const VIEWER_PORT = Number.parseInt(process.env.AGENTDEV_VIEWER_PORT || '2026', 10);
export const REMOTE_CONNECTION_PORT_RANGE = Object.freeze({ min: 22100, max: 22199 });
export const AGENTS_ROOT = path.join(PROJECT_ROOT, 'prebuilt-agents');
export const RUNTIME_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'run-prebuilt-agent.js');
export const ONE_SHOT_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'run-one-shot-agent.js');
export const AGENTDEV_ROOT = path.resolve(PROJECT_ROOT, '..', 'AgentDev');
export const AGENTDEV_CREATE_FEATURE_CLI = path.join(
  PROJECT_ROOT, 'node_modules', '@agentdevjs', 'create-feature', 'dist', 'cli.js'
);
export const VIEWER_ORIGIN = `http://127.0.0.1:${VIEWER_PORT}`;
// 数据根目录解析：AGENTDEV_DATA_DIR 仅用于多实例/测试场景（如本地双实例验证），
// 未设置时保持 ~/.agentdev/AgentDevClaw 不变。所有进程入口（server、scripts、
// 预制 agent、claw CLI）一律经由本函数解析，保证同一环境变量语义全局一致。
export function resolveUserDataDir(env = process.env) {
  const override = typeof env.AGENTDEV_DATA_DIR === 'string' ? env.AGENTDEV_DATA_DIR.trim() : '';
  return override ? path.resolve(override) : path.join(os.homedir(), '.agentdev', 'AgentDevClaw');
}

// 实例唯一的 ViewerWorker IPC 管道名。默认管道是全局固定名，同机多实例
// （AGENTDEV_DATA_DIR 隔离数据目录时）必须各自派生独立管道，否则后启动实例的
// 运行时会注册进先启动实例的 ViewerWorker（已实测发生）。仅在解析结果为
// Claw 默认数据根时沿用历史全局名，保证既有单实例行为零变化。
export function resolveInstanceUdsPath(env = process.env) {
  const explicit = typeof env.AGENTDEV_UDS_PATH === 'string' ? env.AGENTDEV_UDS_PATH.trim() : '';
  if (explicit) return explicit;
  const legacy = process.platform === 'win32'
    ? '\\\\.\\pipe\\agentdev-viewer'
    : '/tmp/agentdev-viewer.sock';
  const dataRoot = resolveUserDataDir(env);
  if (dataRoot === path.join(os.homedir(), '.agentdev', 'AgentDevClaw')) return legacy;
  const suffix = crypto.createHash('sha1').update(dataRoot).digest('hex').slice(0, 10);
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\agentdev-viewer-${suffix}`
    : `/tmp/agentdev-viewer-${suffix}.sock`;
}

export const USER_DATA_ROOT = resolveUserDataDir();
// 框架数据目录约定：AGENTDEV_DATA_DIR 是框架约定的数据目录入口（全局技能目录等
// 路径按它解析），Claw 作为宿主遵从该约定——未显式设置时把解析出的数据根写入
// 进程环境，使运行在 Claw 进程内的 feature 与它派生的子进程继承同一数据根。
if (typeof process.env.AGENTDEV_DATA_DIR !== 'string' || process.env.AGENTDEV_DATA_DIR.trim() === '') {
  process.env.AGENTDEV_DATA_DIR = USER_DATA_ROOT;
}
export const REMOTE_CONNECTIONS_CONFIG_PATH = path.join(USER_DATA_ROOT, 'remote-connections.json');
// Application-owned writable settings share the existing Claw user data root.
export const APP_CONFIG_ROOT = USER_DATA_ROOT;
export const NO_SESSION_TOKEN = '__protoclaw-no-session__';
/**
 * 登录会话 Cookie 名（HTTPS / HTTP 两个入口各用一个，Cookie 不按端口隔离）：
 * - HTTP 入口（浏览器到站点这一跳是明文）：沿用历史名字 `claw_session`。
 * - HTTPS 入口（直连内置 TLS，或经反向代理终止 TLS 的部署）：`__Host-` 前缀 +
 *   Secure，避免同主机同名 Cookie 在浏览器里互相覆盖（同源判定按 scheme + host +
 *   port，Cookie 却只按 host 作用域；浏览器不允许明文来源用同名 Cookie 覆盖已存在
 *   的 Secure Cookie，共用名字会让 HTTP 入口的登录 Cookie 被丢弃、反复 401）。
 * 名字在这里集中定义，供 auth.js 与远程连接器（remote-auth.js）共用。
 */
export const SESSION_COOKIE_NAME = 'claw_session';
export const SECURE_SESSION_COOKIE_NAME = '__Host-claw_session';
export const PREBUILT_SESSIONS_ROOT = path.join(USER_DATA_ROOT, 'prebuilt-sessions');
export const PREBUILT_WORKSPACES_ROOT = path.join(USER_DATA_ROOT, 'workspaces');
export const AGENT_CONFIGS_ROOT = path.join(APP_CONFIG_ROOT, 'agent-configs');
export const AGENT_USER_CONFIG_PATH = (agentId) => path.join(AGENT_CONFIGS_ROOT, `${agentId}.json`);
export const APP_QQBOT_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'qqbot.config.json');
export const APP_WEIXIN_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'weixin-bot.config.json');
export const APP_FEISHU_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'feishu-bot.config.json');
export const APP_WECOM_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'wecom-bot.config.json');
export const APP_ROKID_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'rokid.config.json');
export const APP_IM_WORKSPACE_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'im-workspace.config.json');
export const FEATURE_REPOSITORY_ROOT = path.join(PROJECT_ROOT, 'resources', 'features');
export const USER_FEATURE_REPOSITORY_ROOT = path.join(USER_DATA_ROOT, 'user-features');
/**
 * 工作空间私有插件仓库（ADR-0046 空间级仓库）：与 feature-config 同址，
 * 存放只有该工作空间可见、可装配的 tgz。全局两个仓库仍是公共库存。
 */
export const workspaceFeatureRepositoryRoot = (agentId) => {
  // agentId 来自注册表 / metadata，非法字符仍按目录名安全化（与 runtime 环境
  // 目录同规则），避免拼出 `..` 之类越界路径
  const safeId = String(agentId || '').trim().replace(/[^a-zA-Z0-9_-]+/g, '-') || 'unknown';
  return path.join(USER_DATA_ROOT, 'workspaces', safeId, 'features');
};
export const AGENT_RUNTIME_ENVS_ROOT = path.join(USER_DATA_ROOT, 'runtime-envs');
export const USER_AGENT_REGISTRY_PATH = path.join(USER_DATA_ROOT, 'agent-registry.json');
export const FEATURE_MANIFEST_NAME = 'agentdev-feature.json';
export const THREADS_ROOT = path.join(USER_DATA_ROOT, 'threads');
// 会话以「工作空间目录」为运行位置的 APP 集合：决定 spawn cwd、会话 openDirectory
// 解析与 workspace state 读取（isWorkspaceSessionAgent）。创意工坊（ADR-0070）
// 属于这一类——会话必须在自己的创作目录里读文件、跑 Shell，而不是落到宿主桌面
// 或仓库根。注意这不等于 PH 风格：PH_STYLE_WORKSPACE_AGENT_IDS 才决定「项目绑定
// 目录」的语义，两集合不得合并。
export const WORKSPACE_SESSION_AGENT_IDS = new Set(['feature-creator', 'agent-creator', 'agent-studio', 'programming-helper', 'flow-workspace', 'coder', 'creative-workshop']);
// PH 风格工作区（项目列表 / 会话列表首页 / 空表单会话）：programming-helper 与 coder（线程版编程助手）
export const PH_STYLE_WORKSPACE_AGENT_IDS = new Set(['programming-helper']);
// Hidden workspaces remain discoverable by their stable ID for historical sessions and explicit routes.
export const HIDDEN_PREBUILT_AGENT_IDS = new Set(['agent-creator', 'feature-creator', 'feature-repository', 'flow-test', 'flow-workspace']);
export const PROJECT_DOCSET_SUBPATH = path.join('.agentdev', 'claw-workspace');
export const DEFAULT_MODEL_CONFIG_TEMPLATE_PATH = path.join(PROJECT_ROOT, 'config', 'default.example.json');
export const MODEL_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'default.json');
export const MODEL_PRESETS_PATH = path.join(APP_CONFIG_ROOT, 'presets.json');
export const MODEL_CONNECTIONS_PATH = path.join(APP_CONFIG_ROOT, 'model-connections.json');
export const MCP_GATEWAY_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'mcp-gateway.json');
export const REMOTE_CLAW_CONFIG_PATH = path.join(APP_CONFIG_ROOT, 'remote-claw.json');
export const APP_ORIGIN = `http://127.0.0.1:${APP_PORT}`;

// ── Timeout / Wait (ms) ──────────────────────────────────────────
export const MIRROR_SCRIPT_TIMEOUT_MS   = 120000;   // title / recap mirror 进程超时
export const SESSION_TRANSFORMATION_TIMEOUT_MS = 600000; // in-process summary / trim+summary 单次 attempt 超时（≥ 摘要实例 idle TRANSFORM_MODEL_TIMEOUT_MS；超时只中止当前 attempt，不吞掉后续重试预算）
export const SPAWN_AGENT_TIMEOUT_MS     = 300000;   // spawn one-shot / resume sub-agent 默认超时
export const CALL_EXECUTION_TIMEOUT_MS  = 300000;   // call 执行默认超时
export const SHELL_DEFAULT_TIMEOUT_MS   = 5 * 60 * 1000; // Shell 命令默认超时
export const DISPATCH_FIRED_TIMEOUT_MS  = 5 * 60 * 1000;  // fired schedule 超时阈值
export const PROCESS_EXIT_WAIT_MS       = 5000;    // 子进程退出等待
export const RUNTIME_READY_WAIT_MS      = 10000;   // runtime READY 等待超时
// 会话退役的持久化回执兜底：子进程收到 remove-session 后正常在秒级回执
// session-exited；本超时只在回执永不到达（IPC 断、子进程卡在关闭序列）时
// 兜底，把「无限挂起」变成可判定的失败。取值须显著大于大会话保存耗时，
// 否则会把仍在正常保存的退役误判为失败（后果是接续无谓失败，可重试）。
export const SESSION_PERSISTENCE_ACK_TIMEOUT_MS = 30000;
export const ASSEMBLY_EXIT_WAIT_MS      = 2500;     // assembly runtime 退出等待
export const TUNNEL_RECONNECT_INITIAL_MS = 1000;    // managed SSH 首次重连退避
export const TUNNEL_RECONNECT_MAX_MS     = 30000;   // managed SSH 重连退避上限
export const TUNNEL_STDERR_TAIL_LINES   = 20;      // managed SSH stderr 诊断尾部
export const REMOTE_HANDSHAKE_INTERVAL_MS = 5000;  // 远程连接周期握手间隔（秒级，对齐前端轮询量级）
export const REMOTE_HANDSHAKE_TIMEOUT_MS  = 3000;  // 握手单请求超时（间隔+超时 < 10s 收敛预算）
export const REMOTE_CONNECTION_FAILURE_THRESHOLD = 2;  // 慢断快收：连续可重试失败达此次数才呈现断线（握手状态机与目录聚合共用）
export const IM_IPC_MOUNT_RETRY_MS      = 1500;    // IM carrier IPC mount 重试延迟
export const WORKSPACE_CACHE_TTL_MS     = 5000;    // workspace 数据内存缓存 TTL
export const REQ_TIMEOUT_BUFFER_MS      = 10000;   // req.setTimeout 的额外 buffer

// ── Dispatch long-poll parameters ────────────────────────────────
export const LONG_POLL_DEFAULT_SEC = 25;
export const LONG_POLL_MAX_SEC     = 30;

// ── Call arbiter continuation budget ─────────────────────────────
export const CONTINUATION_BUDGET = {
  maxSegments: 20,
  maxCheckpoints: 5,
  maxRollbacks: 3,
};

// ── LLM limits ───────────────────────────────────────────────────
export const PREBUILT_AGENT_MAX_TOKENS_CAP = 8000; // 预制 agent / mirror runtime maxTokens 上限
// 下面两个默认值各有一处镜像（public/src/modules/model-defaults.js、
// local-features/context-guard/src/index.ts），由 test/model-defaults-guard.test.js
// 钉住与这里相等，并禁止其余代码再手写这两个字面量。
export const DEFAULT_COMPRESS_RATIO = 80;          // 上下文压缩触发比例默认值
export const DEFAULT_CONTEXT_LENGTH = 200000;      // 上下文窗口长度默认值（模型元数据缺失时使用）

// ── Dispatch defaults ────────────────────────────────────────────
export const DISPATCH_IDLE_THRESHOLD_DEFAULT_SEC = 300; // idle 触发默认阈值（秒）
export const DISPATCH_IDLE_POLL_MIN_MS           = 5000; // idle 检测最小轮询间隔

// ── Usage ledger ─────────────────────────────────────────────────
export const USAGE_MAX_INDEX_IDS = 20000;

// ── Session search ───────────────────────────────────────────────
export const SESSION_SEARCH_MAX_RESULTS = 50;
