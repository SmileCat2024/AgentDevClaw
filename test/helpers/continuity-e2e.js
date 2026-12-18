/**
 * 连续性端到端测试夹具（ADR-0074 验证）。
 *
 * 驱动真实链路：
 *   本地 OpenAI 兼容假模型服务（记录每次真实请求的 messages/tools，可按
 *   配置返回文本或工具调用）
 *     ← 真实 run-prebuilt-agent.js 子进程（真实 programming-helper 装配，
 *       真实 ViewerWorker，真实会话快照与 lease 输入协议）
 *     ← 测试经 Viewer HTTP 面投递 user-turn / lease 动作（回退、局部压缩）。
 *
 * 假模型服务同时响应 /protoclaw/* 的快速 404，避免 feature 的平台请求
 * 落到不可达端口或真实服务上。整个夹具只使用临时数据目录。
 */

import http from 'node:http';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeSessionSnapshot } from '@agentdevjs/core';
import { waitForChildStdout, waitForChildMessage, waitForChildExit, stopChild } from './test-child-process.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const PH_AGENT_DIR = path.join(REPO_ROOT, 'prebuilt-agents', 'official', 'programming-helper');
const RUNTIME_SCRIPT = path.join(REPO_ROOT, 'scripts', 'run-prebuilt-agent.js');
const MARKER_RE = /<<[A-Z0-9_]+>>/g;

export function waitFor(condition, { timeoutMs = 8000, intervalMs = 8, label = 'condition' } = {}) {
  const startedAt = Date.now();
  return (async () => {
    let lastError = null;
    while (Date.now() - startedAt < timeoutMs) {
      try {
        const value = await condition();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    const suffix = lastError ? ` (last error: ${lastError.message})` : '';
    throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
  })();
}

function collectMarkers(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
  const found = text.match(MARKER_RE) ?? [];
  return [...new Set(found)];
}

function messageContents(messages = []) {
  return messages.map((message) => {
    if (typeof message?.content === 'string') return message.content;
    if (Array.isArray(message?.content)) {
      return message.content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('\n');
    }
    return '';
  });
}

/** 真实 LLM 请求的扁平文本（用于断言模型实际看到了什么）。 */
export function requestVisibleText(request) {
  return JSON.stringify(request?.body ?? {}).replace(/\\n/g, '\n');
}

function isSummaryTextRequest(body) {
  if (Array.isArray(body?.tools) && body.tools.length > 0) return false;
  const systemText = messageContents(body?.messages).join('\n');
  return systemText.includes('你的任务是为当前对话创建一份详细摘要')
    || systemText.includes('为当前对话创建一份详细摘要');
}

function isPartialCompactRequest(body) {
  return Array.isArray(body?.tools)
    && body.tools.some((tool) => tool?.function?.name === 'record_compaction_context');
}

function defaultSpecFor(body) {
  if (isPartialCompactRequest(body)) {
    const messages = body?.messages ?? [];
    const markerAt = messages.findIndex((message) => String(message?.content ?? '').includes('[PARTIAL_COMPACT_START]'));
    const summarized = markerAt >= 0 ? messages.slice(markerAt) : messages;
    const markers = collectMarkers(summarized);
    return {
      toolCalls: [{
        id: `call_partial_${Date.now()}`,
        name: 'record_compaction_context',
        arguments: {
          summary: `PARTIAL_SUMMARY(${markers.join(',')})`,
          important_files: [],
          important_skills: [],
        },
      }],
    };
  }
  if (isSummaryTextRequest(body)) {
    const markers = collectMarkers(body?.messages ?? []);
    return { text: `<analysis>test analysis</analysis><summary>SUMMARY(${markers.join(',')})</summary>` };
  }
  const messages = body?.messages ?? [];
  const nonSystem = messages.filter((message) => message?.role !== 'system');
  const lastUser = [...nonSystem].reverse().find((message) => message?.role === 'user');
  const markers = collectMarkers(lastUser?.content ?? []);
  const marker = markers.at(-1) ?? collectMarkers(messages).at(-1) ?? 'NO_MARKER';
  return { text: `REPLY(${marker})` };
}

function writeSseResponse(req, res, body, spec) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const id = `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body?.model || 'fake-model' };
  const emit = (delta, finishReason = null) => {
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
  };
  emit({ role: 'assistant' });
  const toolCalls = Array.isArray(spec?.toolCalls) ? spec.toolCalls : [];
  if (toolCalls.length > 0) {
    toolCalls.forEach((call, index) => {
      emit({
        tool_calls: [{
          index,
          id: call.id || `call_${index}`,
          type: 'function',
          function: {
            name: call.name,
            arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
          },
        }],
      });
    });
    emit({}, 'tool_calls');
  } else {
    const text = spec?.text ?? '';
    if (text) emit({ content: text });
    emit({}, 'stop');
  }
  res.write(`data: ${JSON.stringify({
    ...base,
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * OpenAI 兼容假模型服务。记录每个真实请求；测试可用 enqueue 排入下一次
 * 请求的脚本化响应（文本或工具调用），未脚本化的请求按标记确定性回复。
 */
export async function startFakeModelServer() {
  const requests = [];
  const scripted = [];
  let defaultResponder = (request) => defaultSpecFor(request.body);
  let platformHandler = null;
  let requestSeq = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body;
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          res.writeHead(400);
          res.end('invalid json');
          return;
        }
        requestSeq += 1;
        const request = { seq: requestSeq, url: req.url, body, messages: body.messages ?? [], tools: body.tools ?? [] };
        requests.push(request);
        try {
          const script = scripted.length > 0 ? scripted.shift() : null;
          const rawSpec = script ? script(request) : defaultResponder(request);
          Promise.resolve(rawSpec).then((spec) => writeSseResponse(req, res, body, spec ?? {})).catch((error) => {
            res.writeHead(500);
            res.end(String(error?.message || error));
          });
        } catch (error) {
          res.writeHead(500);
          res.end(String(error?.message || error));
        }
        return;
      }
      // 其他平台请求（MCP 网关、标题生成、usage 同步、会话/主题数据等）：
      // 默认快速 404，避免 feature 等待真实服务的长超时；测试可注册处理器。
      if (platformHandler) {
        try {
          const parsed = new URL(req.url, 'http://localhost');
          const handled = platformHandler(parsed.pathname, parsed.searchParams, req.method);
          if (handled) {
            res.writeHead(handled.status ?? 200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(handled.body ?? {}));
            return;
          }
        } catch (error) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: String(error?.message || error) }));
          return;
        }
      }
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not found', path: req.url }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    port,
    requests,
    enqueue(specOrFn) {
      scripted.push(typeof specOrFn === 'function' ? specOrFn : () => specOrFn);
    },
    setDefault(fn) {
      defaultResponder = fn;
    },
    setPlatformHandler(fn) {
      platformHandler = fn;
    },
    reset() {
      requests.length = 0;
      scripted.length = 0;
      defaultResponder = (request) => defaultSpecFor(request.body);
      platformHandler = null;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * 创建隔离的数据根、工作目录与真实 ViewerWorker。调用前必须已设置
 * AGENTDEV_DATA_DIR（server 模块常量在首次加载时固定）。
 *
 * @param {object} options
 * @param {string} options.root    临时数据根（同时作为 UserDataRoot）
 * @param {string} options.workspaceDir 会话工作目录（真实 PH 会话必需）
 * @param {string} options.modelOrigin 假模型/平台 stub origin
 */
export async function createContinuityHarness({ root, workspaceDir, modelOrigin }) {
  mkdirSync(root, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  // 内联默认模型指向假模型服务；agent 无预设配置时启动链与摘要链都回退到这里。
  writeFileSync(path.join(root, 'default.json'), JSON.stringify({
    defaultModel: {
      provider: 'openai',
      apiSurface: 'chat',
      model: 'fake-model',
      baseUrl: `${modelOrigin}/v1`,
      apiKey: 'test-key',
      temperature: 0,
      maxTokens: 4096,
      contextLength: 100000,
      compressRatio: 50,
      vision: false,
    },
    agent: { maxTurns: 8, temperature: 0 },
  }, null, 2), 'utf8');

  const { startRuntimeViewer } = await import('./runtime-viewer.js');
  const { viewer, env } = await startRuntimeViewer(root, {
    PROTOCLAW_SERVER_ORIGIN: modelOrigin,
    PROTOCLAW_SESSION_WORKSPACE_CWD: workspaceDir,
  });
  const viewerPort = viewer.server.address().port;
  const viewerOrigin = `http://127.0.0.1:${viewerPort}`;
  const sessionAccess = await import('../../server/shared/session-access.js');
  const sessionsDir = path.join(root, 'workspaces', 'programming-helper', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const runtimes = new Map();

  function snapshotPath(sessionId) {
    return sessionAccess.getPrebuiltSessionFilePath('programming-helper', sessionId);
  }

  function readSnapshot(sessionId) {
    const file = snapshotPath(sessionId);
    if (!existsSync(file)) return null;
    try {
      return decodeSessionSnapshot(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      return null;
    }
  }

  async function seedSession(sessionId, record = {}) {
    await sessionAccess.updateSessionIndex('programming-helper', (index) => {
      const sessions = index.sessions.filter((item) => item.id !== sessionId);
      sessions.push({
        id: sessionId,
        title: record.title ?? sessionId,
        openDirectory: record.openDirectory ?? workspaceDir,
        workspaceAgentId: record.workspaceAgentId ?? 'main',
        sessionType: 'main',
        archived: false,
        hasSummary: false,
        metadata: record.metadata ?? {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...record,
      });
      return { ...index, activeSessionId: sessionId, sessions };
    });
    return { agentId: 'programming-helper', sessionId };
  }

  function collectOutput(child) {
    let output = '';
    const onData = (chunk) => { output += String(chunk); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    return () => output;
  }

  async function spawnSession(sessionId, { handoffPath, handoffPayload, timeoutMs = 15000 } = {}) {
    const childEnv = { ...env, PROTOCLAW_SESSION_WORKSPACE_CWD: workspaceDir };
    if (handoffPath) childEnv.PROTOCLAW_HANDOFF_PATH = handoffPath;
    if (handoffPayload) childEnv.PROTOCLAW_HANDOFF_PAYLOAD = handoffPayload;
    const child = fork(RUNTIME_SCRIPT, [
      'prebuilt-agents/official/programming-helper', 'programming-helper', '编程小助手', sessionId,
    ], { cwd: REPO_ROOT, env: childEnv, silent: true });
    const getOutput = collectOutput(child);
    try {
      await waitForChildStdout(child, `READY session=${sessionId}`, `runtime READY for ${sessionId}`, timeoutMs);
    } catch (error) {
      await stopChild(child, `startup cleanup ${sessionId}`).catch(() => {});
      throw new Error(`${error.message}\n--- runtime output tail ---\n${getOutput().slice(-4000)}`, { cause: error });
    }
    let agentId = null;
    const match = getOutput().match(/Viewer Agent ID: (agent-\d+-\d+)/);
    if (match) agentId = match[1];
    if (!agentId) {
      const listed = await (await fetch(`${viewerOrigin}/api/agents`)).json();
      const entry = (listed.agents ?? []).find((item) => item.connected);
      agentId = entry?.id;
    }
    if (!agentId) throw new Error(`Unable to resolve viewer agentId for ${sessionId}: ${getOutput().slice(-2000)}`);
    const closed = new Promise((resolve) => child.once('close', () => resolve(true)));
    const runtime = { sessionId, agentId, child, getOutput, closed };
    runtimes.set(sessionId, runtime);
    return runtime;
  }

  async function stopSession(runtime) {
    if (!runtime?.child || runtime.child.exitCode !== null) return;
    const exited = waitForChildMessage(
      runtime.child,
      (msg) => msg.type === 'session-exited' && msg.sessionId === runtime.sessionId,
      `session-exited ${runtime.sessionId}`,
      8000,
    );
    runtime.child.send({ type: 'remove-session', sessionId: runtime.sessionId });
    const receipt = await exited;
    // 持久化回执已确认落盘；会话退出后部分 feature 仍可能持有定时器，
    // 不必等运行时的自然退出超时，缩短测试收尾时间。
    await waitForChildExit(runtime.child, `runtime exit ${runtime.sessionId}`, 120).catch(async () => {
      try { runtime.child.kill('SIGKILL'); } catch { /* 已退出时忽略 */ }
      await waitForChildExit(runtime.child, `runtime exit ${runtime.sessionId} after SIGKILL`, 3000).catch(() => {});
    });
    // 子进程已退出并确认持久化；释放测试进程持有的 stdio 管道与 IPC 通道，
    // 等 close 事件（exit + 所有 stdio 关闭）后才算真正收尾，避免 node:test
    // worker 被残留句柄拖住无法自然退出。
    try { if (runtime.child.connected) runtime.child.disconnect(); } catch { /* 已断开 */ }
    for (const stream of [runtime.child.stdin, runtime.child.stdout, runtime.child.stderr]) {
      try { stream?.destroy(); } catch { /* 已销毁 */ }
    }
    let closeTimer = null;
    try {
      await Promise.race([
        runtime.closed,
        new Promise((resolve) => { closeTimer = setTimeout(resolve, 2000); }),
      ]);
    } finally {
      if (closeTimer) clearTimeout(closeTimer);
    }
    runtimes.delete(runtime.sessionId);
    return receipt;
  }

  async function sendTurn(runtime, text, { capabilityActivations, metadata, timeoutMs = 12000, requireIdle = true } = {}) {
    if (requireIdle) await waitForInputLease(runtime, { timeoutMs: 5000 });
    const response = await fetch(`${viewerOrigin}/api/agents/${encodeURIComponent(runtime.agentId)}/user-turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: runtime.sessionId,
        text,
        ...(Array.isArray(capabilityActivations) && capabilityActivations.length > 0 ? { capabilityActivations } : {}),
        ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.success !== true) {
      throw new Error(`user-turn rejected (${response.status}): ${JSON.stringify(payload)}`);
    }
    const snapshot = await waitFor(() => {
      const current = readSnapshot(runtime.sessionId);
      const messages = current?.runtime?.context?.messages ?? [];
      const userIndex = messages.findIndex((message) => message.role === 'user' && message.content === text);
      if (userIndex < 0) return null;
      if (current.runtime.callState && current.runtime.callState !== 'idle') return null;
      const hasAssistant = messages.slice(userIndex + 1).some((message) => message.role === 'assistant');
      return hasAssistant ? current : null;
    }, { timeoutMs, label: `turn completion "${text}"` });
    return { payload, snapshot };
  }

  async function waitForInputLease(runtime, { timeoutMs = 8000 } = {}) {
    return waitFor(async () => {
      const response = await fetch(`${viewerOrigin}/api/agents/${encodeURIComponent(runtime.agentId)}/input-requests`);
      if (!response.ok) return null;
      const requests = await response.json();
      if (!Array.isArray(requests) || requests.length === 0) return null;
      const lease = requests[0];
      return lease?.requestId ? lease : null;
    }, { timeoutMs, label: `input lease for ${runtime.sessionId}` });
  }

  async function submitLeaseAction(runtime, actionId, payload, { timeoutMs = 10000 } = {}) {
    const lease = await waitForInputLease(runtime, { timeoutMs });
    const response = await fetch(`${viewerOrigin}/api/agents/${encodeURIComponent(runtime.agentId)}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: lease.requestId,
        input: '',
        response: { kind: 'action', actionId, payload },
      }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(`input action ${actionId} rejected (${response.status}): ${JSON.stringify(result)}`);
    }
    return lease;
  }

  async function rollback(runtime, callIndex, options = {}) {
    await submitLeaseAction(runtime, 'rollback_to_call', { callIndex }, options);
    return waitFor(() => {
      const snapshot = readSnapshot(runtime.sessionId);
      if (!snapshot) return null;
      const runtimeState = snapshot.runtime ?? {};
      const remaining = (snapshot.rollbackHistory ?? []).filter((entry) => typeof entry?.callIndex === 'number');
      const callIndexOk = runtimeState.callIndex === callIndex - 1;
      const filteredOk = remaining.every((entry) => entry.callIndex < callIndex);
      return callIndexOk && filteredOk ? snapshot : null;
    }, { timeoutMs: options.timeoutMs ?? 8000, label: `rollback to call ${callIndex}` });
  }

  async function partialCompact(runtime, callIndex, feedback = '', { timeoutMs = 12000 } = {}) {
    await submitLeaseAction(runtime, 'compact_from_call', { callIndex, ...(feedback ? { feedback } : {}) }, { timeoutMs });
    return waitFor(() => {
      const snapshot = readSnapshot(runtime.sessionId);
      if (!snapshot) return null;
      const messages = snapshot.runtime?.context?.messages ?? [];
      const reminder = messages.at(-1);
      if (reminder?.source !== 'partial-compact') return null;
      return snapshot;
    }, { timeoutMs, label: `partial compact from call ${callIndex}` });
  }

  async function cleanup() {
    const active = [...runtimes.values()];
    for (const runtime of active) {
      await stopSession(runtime).catch(() => stopChild(runtime.child, 'cleanup runtime').catch(() => {}));
    }
    await viewer?.stop().catch(() => {});
    try {
      sessionAccess.closeAllSessionDbs?.();
    } catch { /* 已关闭 */ }
  }

  return {
    root,
    workspaceDir,
    viewer,
    env,
    viewerOrigin,
    viewerPort,
    snapshotPath,
    readSnapshot,
    seedSession,
    spawnSession,
    stopSession,
    sendTurn,
    waitForInputLease,
    submitLeaseAction,
    rollback,
    partialCompact,
    cleanup,
  };
}
