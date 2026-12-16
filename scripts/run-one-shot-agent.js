#!/usr/bin/env node
/**
 * One-shot agent runner for blocking sub-agent execution.
 *
 * Unlike run-prebuilt-agent.js which starts an interactive loop connected
 * to ViewerWorker, this script executes exactly ONE agent.onCall(goal)
 * and exits with a structured result.
 *
 * Usage:
 *   node scripts/run-one-shot-agent.js <agent-dir> <agent-id> <session-id> <goal>
 *
 * Environment:
 *   PROTOCLAW_HANDOFF_PATH    - path to handoff JSON for context injection
 *   PROTOCLAW_SERVER_ORIGIN   - server URL for API calls
 */

// 无头日志契约前导：必须是第一个 import（env 设置 + console 桥须先于
// 一切依赖模块顶层执行，详见 headless-log-preamble.js）。
import './headless-log-preamble.js';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, join, resolve } from 'path';
import os from 'os';
import { mkdirSync, existsSync, readFileSync } from 'fs';
import { FileSessionStore, HandoffSeedFeature } from '@agentdevjs/core';
import { resolveAgentModelLLM, modelPresetResolver } from '../server/model-preset-resolver.js';
import { attachSessionEventOutput, emitFatalSessionError } from './headless-session-renderer.js';
import { WORKSPACE_SESSION_AGENT_IDS, resolveUserDataDir } from '../server/shared/constants.js';
import { registerSessionBundleAgentsFromScan, resolveSessionStoreDir } from '../server/shared/session-storage.js';
import { buildHandoffSeedConfig, parseHandoffContent } from '../server/shared/handoff-payload.js';
import { registerClawContinuityProtocols } from '../server/context-continuity/feature-continuity.js';
import { resolveWorkspaceAgent, resolveWorkspaceAgentClass, workspaceAgentDisplayName } from '../server/shared/workspace-agents.js';
import { resolveSessionRuntimeDirectory } from '../server/shared/session-project.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROTOCLAW_ROOT = resolve(__dirname, '..');
const SERVER_ORIGIN = cleanValue(process.env.PROTOCLAW_SERVER_ORIGIN) || 'http://127.0.0.1:14200';
const HANDOFF_PATH_ENV = 'PROTOCLAW_HANDOFF_PATH';
const HANDOFF_PAYLOAD_ENV = 'PROTOCLAW_HANDOFF_PAYLOAD';
// 权威集合来自 server/shared/constants.js（此处仅用于 workspace cwd 面判定；
// 会话存储位置已归 session-storage 按 sessionBundle 声明解析）
const WORKSPACE_BOUND_AGENT_IDS = WORKSPACE_SESSION_AGENT_IDS;
// 会话数据根同源解析，支持 AGENTDEV_DATA_DIR 多实例隔离
const USER_DATA_ROOT = resolveUserDataDir();
// 按 prebuilt-agents 的 sessionBundle 声明接线存储分区（与 server 启动派生同源）
registerSessionBundleAgentsFromScan(join(PROTOCLAW_ROOT, 'prebuilt-agents'));

function cleanValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function loadRuntimeHandoff() {
  const payloadText = cleanValue(process.env[HANDOFF_PAYLOAD_ENV]);
  if (payloadText) {
    return {
      source: HANDOFF_PAYLOAD_ENV,
      handoff: parseHandoffContent(payloadText, HANDOFF_PAYLOAD_ENV),
    };
  }

  const handoffPath = cleanValue(process.env[HANDOFF_PATH_ENV]);
  if (!handoffPath) return null;
  if (!existsSync(handoffPath)) {
    throw new Error(`handoff 文件不存在: ${handoffPath}`);
  }

  const fileContent = readFileSync(handoffPath, 'utf8');
  return {
    source: handoffPath,
    handoff: parseHandoffContent(fileContent, handoffPath),
  };
}

function sanitizeSessionFragment(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'default';
}

function getWorkspaceStatePath(agentId) {
  return join(USER_DATA_ROOT, 'workspaces', sanitizeSessionFragment(agentId), 'state.json');
}

function getSessionIndexPath(agentId) {
  const normalizedAgentId = sanitizeSessionFragment(agentId);
  const sessionRoot = resolveSessionStoreDir(normalizedAgentId, USER_DATA_ROOT);
  return join(sessionRoot, 'index.json');
}

function resolveSessionWorkspaceCwd(agentId, sessionId) {
  const normalizedSessionId = cleanValue(sessionId);
  if (!normalizedSessionId || normalizedSessionId === '__protoclaw-no-session__') return null;

  const indexPath = getSessionIndexPath(agentId);
  if (!existsSync(indexPath)) return null;

  let record = null;
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
    const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    record = sessions.find((session) => sanitizeSessionFragment(session?.id) === sanitizeSessionFragment(normalizedSessionId)) || null;
  } catch {
    return null;
  }
  // PH 项目会话（ticket 042）：运行目录由项目表当前记录解析，失败直接抛错
  // （main 的 catch 输出 Fatal 后以 exit 1 终止），不退回目录会话语义。
  const projectDirectory = resolveSessionRuntimeDirectory(record, { sessionId: normalizedSessionId });
  if (projectDirectory) return projectDirectory;
  const openDirectory = cleanValue(record?.openDirectory);
  if (!openDirectory || !existsSync(openDirectory)) return null;
  return openDirectory;
}

function resolveWorkspaceCwd(agentId, sessionId = '') {
  if (!WORKSPACE_BOUND_AGENT_IDS.has(sanitizeSessionFragment(agentId))) return null;

  if (process.env.PROTOCLAW_ASSEMBLY_RUNTIME === '1') {
    const assemblyCwd = process.env.PROTOCLAW_ASSEMBLY_WORKSPACE;
    if (assemblyCwd) {
      mkdirSync(assemblyCwd, { recursive: true });
      return assemblyCwd;
    }
    const statePath = getWorkspaceStatePath(agentId);
    if (existsSync(statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
        const assemblyName = parsed?.forms?.['assembly-form']?.assembly_name;
        if (assemblyName && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(assemblyName)) {
          const fallbackCwd = join(os.homedir(), '.agentdev', 'agent-dev', assemblyName);
          mkdirSync(fallbackCwd, { recursive: true });
          return fallbackCwd;
        }
      } catch {}
    }
    return null;
  }

  const sessionCwd = resolveSessionWorkspaceCwd(agentId, sessionId);
  if (sessionCwd) return sessionCwd;

  const statePath = getWorkspaceStatePath(agentId);
  if (!existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    const openDirectory = typeof parsed?.openDirectory === 'string' ? parsed.openDirectory.trim() : '';
    if (!openDirectory || !existsSync(openDirectory)) return null;
    return openDirectory;
  } catch {
    return null;
  }
}

// ========== Main ==========

// --format jsonl：stdout 输出会话事件 JSONL 流（替代 ONE_SHOT_RESULT 行）
const rawArgs = process.argv.slice(2);
const hasJsonlFlag = rawArgs.includes('--format') && rawArgs[rawArgs.indexOf('--format') + 1] === 'jsonl';
const positionalArgs = hasJsonlFlag
  ? rawArgs.filter((arg, i) => arg !== '--format' && rawArgs[i - 1] !== '--format')
  : rawArgs;

const [agentDir, agentId, sessionIdArg, ...goalParts] = positionalArgs;
const goal = goalParts.join(' ');

if (!agentDir || !agentId || !sessionIdArg || !goal) {
  console.error('用法: node scripts/run-one-shot-agent.js <agent-dir> <agent-id> <session-id> <goal>');
  process.exit(1);
}

const agentPath = resolve(PROTOCLAW_ROOT, agentDir);
const agentJsPath = join(agentPath, 'agent.js');
const sessionStoreDir = resolveSessionStoreDir(agentId, USER_DATA_ROOT);
mkdirSync(sessionStoreDir, { recursive: true });

const sessionStore = new FileSessionStore(sessionStoreDir);
const sessionId = sessionIdArg && sessionIdArg !== '__protoclaw-no-session__'
  ? sanitizeSessionFragment(sessionIdArg)
  : null;

function outputResult(result) {
  // jsonl 模式下 stdout 只承载会话事件流，不追加结果行；成败由 exit code 表达
  if (hasJsonlFlag) return;
  console.log('ONE_SHOT_RESULT:' + JSON.stringify(result));
}

async function main() {
  // Claw 的 todo 协议适配器登记到框架进程内注册表（导入侧）：未登记则状态导入走透传。
  registerClawContinuityProtocols();
  console.error(`[OneShot] Starting agent=${agentId} session=${sessionId || '(new)'} goal="${goal.slice(0, 80)}"`);

  // 会话事件流输出：jsonl 模式写 stdout，其余模式渲染 human 可读行到 stderr
  attachSessionEventOutput({
    format: hasJsonlFlag ? 'jsonl' : 'human',
    threadId: sessionId || agentId,
  });

  // 1. Resolve workspace
  const workspaceCwd = resolveWorkspaceCwd(agentId, sessionId);

  // 2. Load handoff
  const runtimeHandoff = loadRuntimeHandoff();

  // 3. Import and instantiate agent class
  const agentModule = await import(pathToFileURL(agentJsPath).href);
  const metadata = JSON.parse(readFileSync(join(agentPath, 'metadata.json'), 'utf8'));
  let boundAgentId;
  let sessionProjectId = '';
  if (sessionId) {
    const index = JSON.parse(readFileSync(getSessionIndexPath(agentId), 'utf8'));
    const record = index.sessions.find((entry) => entry.id === sessionId);
    if (!record) throw new Error(`Session index record not found: ${sessionId}`);
    boundAgentId = record.workspaceAgentId === undefined ? 'main' : record.workspaceAgentId;
    // PH 项目会话归属（ticket 043）：逐实例注入，agent 构造据此选项目配置层
    sessionProjectId = cleanValue(record?.projectId);
  }
  const declaration = resolveWorkspaceAgent(metadata, boundAgentId);
  const AgentClass = resolveWorkspaceAgentClass(agentModule, declaration.id);

  const modelPresetRole = cleanValue(process.env.PROTOCLAW_MODEL_PRESET_ROLE) || 'sub';
  // 角色预设 → default 预设 → Claw 默认模型，回退在 resolveAgentModelLLM 内。
  const resolved = resolveAgentModelLLM(agentPath, modelPresetRole);
  const agent = new AgentClass({
    name: workspaceAgentDisplayName(declaration),
    projectRoot: PROTOCLAW_ROOT,
    workspaceDir: workspaceCwd || PROTOCLAW_ROOT,
    ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
    ...(resolved ? { llm: resolved.llm } : {}),
    // 装配同一批 Feature：运行时模型切换（agent.setModel）与主宿主同源
    modelResolver: modelPresetResolver,
  });
  if (resolved) {
    console.error(`[OneShot] Using model preset role="${modelPresetRole}" => ${resolved.modelName}`);
    try {
      const ctx = typeof agent.getSystemContext === 'function' ? agent.getSystemContext() : agent._systemContext;
      if (ctx) ctx.SYSTEM_CURRENT_MODEL = resolved.modelName;
    } catch {}
  }

  // 4. Mount handoff seed feature (same as run-prebuilt-agent.js)
  // 框架标准 handoff seed feature（原 Claw context-handoff-seed 已下沉，见 docs/tickets/008）

  // Only mount handoff seed if handoff data exists
  if (runtimeHandoff?.handoff && (runtimeHandoff.handoff.content?.sourceSummary || runtimeHandoff.handoff.content?.seedMessages?.length)) {
    agent.use(new HandoffSeedFeature(buildHandoffSeedConfig(runtimeHandoff.handoff)));
    console.error(`[OneShot] 已挂载 handoff seed (${runtimeHandoff.source})`);
  }

  // 5. prepareRuntime hook
  if (typeof agent.prepareRuntime === 'function') {
    await agent.prepareRuntime();
  }

  if (workspaceCwd) {
    console.error(`[OneShot] Workspace-bound agent environment => ${workspaceCwd}`);
  }
  console.error(`[OneShot] Agent 实例已创建: ${agentId}`);

  // 6. Load or create session
  if (sessionId) {
    try {
      await agent.loadSession(sessionId, sessionStore);
      console.error(`[OneShot] 已恢复会话: ${sessionId}`);
    } catch {
      console.error(`[OneShot] 创建新会话: ${sessionId}`);
    }
  }

  // 7. Execute ONE onCall
  const startTime = Date.now();
  let response;
  let error = null;
  let callOutcome = null;

  try {
    console.error('[OneShot] 开始执行 agent.onCall()...');
    if (typeof agent.onCallDetailed === 'function') {
      callOutcome = await agent.onCallDetailed(goal);
      response = callOutcome.response;
    } else {
      response = await agent.onCall(goal);
    }
    console.error(`[OneShot] agent.onCall() 完成，响应长度=${(response || '').length}`);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    console.error(`[OneShot] agent.onCall() 失败: ${error}`);
  }

  const durationMs = Date.now() - startTime;

  // 终态判定：CLI 成功 == call outcome.status === 'completed'。
  // 模型请求失败 / 用户中断 / 步数上限等终态不会抛异常，只体现在
  // outcome.status 中——不能以"onCall 没有抛异常"当作成功。
  const status = error ? 'failed' : (callOutcome?.status || 'completed');
  if (!error && status !== 'completed') {
    error = callOutcome?.error?.message
      || `call terminated: ${callOutcome?.reason || status}`;
    console.error(`[OneShot] call 未完成: status=${status} reason=${callOutcome?.reason || ''} ${error}`);
  }

  // 8. Save session
  if (sessionId) {
    try {
      await agent.saveSession(sessionId, sessionStore);
      console.error(`[OneShot] 会话已保存: ${sessionId}`);
    } catch (err) {
      console.error('[OneShot] saveSession 失败:', err);
    }
  }

  // 9. Dispose
  try {
    await agent.dispose();
  } catch (err) {
    console.error('[OneShot] dispose 失败:', err);
  }

  // 10. Output structured result
  const result = {
    ok: status === 'completed',
    status,
    ...(callOutcome?.reason ? { reason: callOutcome.reason } : {}),
    response: response || null,
    error: error || null,
    ...(callOutcome?.error ? { errorDetail: callOutcome.error } : {}),
    sessionId: sessionId || null,
    durationMs,
    timestamp: new Date().toISOString(),
  };

  outputResult(result);
  process.exit(status === 'completed' ? 0 : 1);
}

main().catch((error) => {
  console.error('[OneShot] Fatal:', error);
  emitFatalSessionError(error instanceof Error ? error.message : String(error));
  outputResult({
    ok: false,
    status: 'failed',
    response: null,
    error: error instanceof Error ? error.message : String(error),
    sessionId: sessionId || null,
    durationMs: 0,
    timestamp: new Date().toISOString(),
  });
  process.exit(1);
});
